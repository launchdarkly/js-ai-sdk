import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockClientConstructor, mockSend } = vi.hoisted(() => ({
  mockClientConstructor: vi.fn(),
  mockSend: vi.fn(),
}));

vi.mock('@aws-sdk/client-bedrock-runtime', () => {
  class BedrockRuntimeClient {
    send = mockSend;
    constructor(options: unknown) {
      mockClientConstructor(options);
    }
  }
  class ConverseCommand {
    constructor(readonly input: unknown) {}
  }
  class ConverseStreamCommand {
    constructor(readonly input: unknown) {}
  }
  return { BedrockRuntimeClient, ConverseCommand, ConverseStreamCommand };
});

import { NativeTool } from '@launchdarkly/ai-server';
import { createBedrockMessagesHandler } from '../handler.js';

const baseConfig = {
  model: {
    name: 'anthropic.claude-sonnet-4-5',
    region: 'us',
    parameters: { maxTokens: 256, temperature: 0.2 },
    custom: { mustNeverLeak: 'sentinel' },
  },
  provider: { name: 'Bedrock' },
  instructions: 'Be concise.',
};

function response(text = 'hello') {
  return {
    output: { message: { role: 'assistant', content: [{ text }] } },
    stopReason: 'end_turn',
    usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
  };
}

function toolUseResponse(name: string, input: Record<string, unknown> = {}) {
  return {
    output: {
      message: { role: 'assistant', content: [{ toolUse: { toolUseId: 'tool-1', name, input } }] },
    },
    stopReason: 'tool_use',
    usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
  };
}

const toolDefinition = (name: string) => ({ name, description: '', parameters: { type: 'object' } });

describe('createBedrockMessagesHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('routes as Bedrock messages and normalizes usage', async () => {
    const client = { send: vi.fn().mockResolvedValue(response()) };
    const handler = createBedrockMessagesHandler({ client: client as any });

    const result = await handler(baseConfig as any, 'hello');

    expect(handler.providesFor).toEqual(['Bedrock', 'messages']);
    expect(result).toEqual({
      output: 'hello',
      usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
    });
  });

  it.each([
    ['us', 'anthropic.claude-sonnet-4-5', 'us.anthropic.claude-sonnet-4-5'],
    ['us', 'us.anthropic.claude-sonnet-4-5', 'us.anthropic.claude-sonnet-4-5'],
    [undefined, 'anthropic.claude-sonnet-4-5', 'anthropic.claude-sonnet-4-5'],
  ])('prepends short region %s to model name once', async (region, name, expected) => {
    const client = { send: vi.fn().mockResolvedValue(response()) };
    const config = { ...baseConfig, model: { ...baseConfig.model, region, name } };

    await createBedrockMessagesHandler({ client: client as any })(config as any, 'hello');

    expect(client.send.mock.calls[0][0].input.modelId).toBe(expected);
  });

  it('does not double-prepend when model.name already starts with the matching region', async () => {
    const client = { send: vi.fn().mockResolvedValue(response()) };
    const config = {
      ...baseConfig,
      model: { ...baseConfig.model, region: 'us', name: 'us.anthropic.claude-sonnet-4-5' },
    };

    await createBedrockMessagesHandler({ client: client as any })(config as any, 'hello');

    const modelId = client.send.mock.calls[0][0].input.modelId;
    expect(modelId).toBe('us.anthropic.claude-sonnet-4-5');
    expect(modelId).not.toBe('us.us.anthropic.claude-sonnet-4-5');
  });

  it('merges converseOptions without automatically mapping model.custom', async () => {
    const client = { send: vi.fn().mockResolvedValue(response()) };
    const converseOptions = vi.fn().mockReturnValue({
      guardrailConfig: { guardrailIdentifier: 'guardrail-id', guardrailVersion: '1' },
      requestMetadata: { tenant: 'acme' },
    });

    await createBedrockMessagesHandler({ client: client as any, converseOptions })(baseConfig as any, 'hello');

    expect(converseOptions).toHaveBeenCalledOnce();
    expect(converseOptions).toHaveBeenCalledWith(baseConfig);
    const request = client.send.mock.calls[0][0].input;
    expect(request.guardrailConfig.guardrailIdentifier).toBe('guardrail-id');
    expect(request.requestMetadata).toEqual({ tenant: 'acme' });
    expect(JSON.stringify(request)).not.toContain('mustNeverLeak');
  });

  it('keeps handler-critical request fields authoritative', async () => {
    const client = { send: vi.fn().mockResolvedValue(response()) };

    await createBedrockMessagesHandler({
      client: client as any,
      converseOptions: () => ({ modelId: 'wrong', messages: [], system: [] }) as any,
    })(baseConfig as any, 'hello');

    const request = client.send.mock.calls[0][0].input;
    expect(request.modelId).toBe('us.anthropic.claude-sonnet-4-5');
    expect(request.messages).not.toHaveLength(0);
    expect(request.system).toEqual([{ text: 'Be concise.' }]);
  });

  it('uses an injected client without constructing or closing it', async () => {
    const client = {
      send: vi.fn().mockResolvedValue(response()),
      destroy: vi.fn(),
    };
    const handler = createBedrockMessagesHandler({
      client: client as any,
      apiKey: 'must-not-reconfigure-client',
      region: 'us-east-1',
    });

    await handler(baseConfig as any, 'hello');

    expect(client.send).toHaveBeenCalledOnce();
    expect(client.destroy).not.toHaveBeenCalled();
    expect(mockClientConstructor).not.toHaveBeenCalled();
  });

  it('executes Converse tool use and submits a tool result', async () => {
    const client = {
      send: vi
        .fn()
        .mockResolvedValueOnce({
          output: {
            message: {
              role: 'assistant',
              content: [{ toolUse: { toolUseId: 'tool-1', name: 'lookup', input: { id: 42 } } }],
            },
          },
          stopReason: 'tool_use',
          usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
        })
        .mockResolvedValueOnce(response('done')),
    };
    const lookup = vi.fn().mockResolvedValue({ value: 'found' });
    const config = {
      ...baseConfig,
      tools: {
        lookup: {
          name: 'lookup',
          description: 'Look up an item',
          parameters: { type: 'object', properties: { id: { type: 'integer' } } },
        },
      },
    };

    const result = await createBedrockMessagesHandler({ client: client as any })(config as any, 'hello', { lookup });

    expect(lookup).toHaveBeenCalledWith({ id: 42 });
    const followup = client.send.mock.calls[1][0].input;
    expect(followup.messages.at(-1).content[0].toolResult.toolUseId).toBe('tool-1');
    expect(result.output).toBe('done');
  });

  it('omits an absent or empty tool description instead of sending an empty string', async () => {
    for (const definition of [
      { name: 'lookup', parameters: { type: 'object' } },
      { name: 'lookup', description: '', parameters: { type: 'object' } },
    ]) {
      const client = { send: vi.fn().mockResolvedValue(response()) };
      const config = { ...baseConfig, tools: { lookup: definition } };

      await createBedrockMessagesHandler({ client: client as any })(config as any, 'hello', { lookup: vi.fn() });

      const toolSpec = client.send.mock.calls[0][0].input.toolConfig.tools[0].toolSpec;
      expect(toolSpec).not.toHaveProperty('description');
    }
  });

  it('appends the output schema instruction when outputFormat is set', async () => {
    const client = { send: vi.fn().mockResolvedValue(response()) };
    const outputFormat = { type: 'object', properties: { name: { type: 'string' } } };
    const config = { ...baseConfig, outputFormat };

    await createBedrockMessagesHandler({ client: client as any })(config as any, 'hello');

    const system = client.send.mock.calls[0][0].input.system[0].text;
    expect(system).toContain('Be concise.');
    expect(system).toContain('Respond with valid JSON matching this schema:');
    expect(system).toContain(JSON.stringify(outputFormat));
  });

  it('sends no schema instruction when outputFormat is absent', async () => {
    const client = { send: vi.fn().mockResolvedValue(response()) };

    await createBedrockMessagesHandler({ client: client as any })(baseConfig as any, 'hello');

    expect(client.send.mock.calls[0][0].input.system[0].text).toBe('Be concise.');
  });

  it('ignores outputFormat when streaming', async () => {
    async function* stream() {
      yield { metadata: { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } };
    }
    const client = { send: vi.fn().mockResolvedValue({ stream: stream() }) };
    const config = { ...baseConfig, outputFormat: { type: 'object', properties: { name: { type: 'string' } } } };
    const handler = createBedrockMessagesHandler({ client: client as any });

    for await (const _event of handler.stream!(config as any, 'hello')) {
      // Drain the stream so the request is observed.
    }

    expect(client.send.mock.calls[0][0].input.system[0].text).toBe('Be concise.');
  });

  it('streams text deltas and terminal usage', async () => {
    async function* stream() {
      yield { contentBlockDelta: { delta: { text: 'hel' } } };
      yield { contentBlockDelta: { delta: { text: 'lo' } } };
      yield { metadata: { usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } } };
    }
    const client = { send: vi.fn().mockResolvedValue({ stream: stream() }) };
    const handler = createBedrockMessagesHandler({ client: client as any });

    const events = [];
    for await (const event of handler.stream!(baseConfig as any, 'hello')) events.push(event);

    expect(events).toEqual([
      { type: 'chunk', text: 'hel' },
      { type: 'chunk', text: 'lo' },
      {
        type: 'done',
        output: 'hello',
        usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
      },
    ]);
  });

  describe('tool authorization', () => {
    it('refuses to execute a handler that config.tools did not offer', async () => {
      const client = {
        send: vi.fn().mockResolvedValueOnce(toolUseResponse('secret')).mockResolvedValueOnce(response('ok')),
      };
      const config = { ...baseConfig, tools: { allowed: toolDefinition('allowed') } };
      const secret = vi.fn().mockResolvedValue('leaked');

      await expect(
        createBedrockMessagesHandler({ client: client as any })(config as any, 'hello', {
          allowed: vi.fn().mockResolvedValue('ok'),
          secret,
        }),
      ).rejects.toThrow('secret');

      expect(secret).not.toHaveBeenCalled();
      const offered = client.send.mock.calls[0][0].input.toolConfig.tools.map((t: any) => t.toolSpec.name);
      expect(offered).toEqual(['allowed']);
    });

    it('refuses a tool name that was never registered', async () => {
      const client = {
        send: vi.fn().mockResolvedValueOnce(toolUseResponse('ghost')).mockResolvedValueOnce(response('ok')),
      };
      const config = { ...baseConfig, tools: { allowed: toolDefinition('allowed') } };

      await expect(createBedrockMessagesHandler({ client: client as any })(config as any, 'hello', {})).rejects.toThrow(
        'ghost',
      );
    });

    it('does not offer or execute an inherited property name such as constructor', async () => {
      const client = {
        send: vi.fn().mockResolvedValueOnce(toolUseResponse('constructor')).mockResolvedValueOnce(response('ok')),
      };
      const config = { ...baseConfig, tools: { constructor: toolDefinition('constructor') } };

      await expect(createBedrockMessagesHandler({ client: client as any })(config as any, 'hello', {})).rejects.toThrow(
        'constructor',
      );

      expect(client.send.mock.calls[0][0].input.toolConfig).toBeUndefined();
    });

    it('skips a NativeTool rather than offering it as a function tool', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const client = {
        send: vi.fn().mockResolvedValueOnce(toolUseResponse('nativeLookup')).mockResolvedValueOnce(response('ok')),
      };
      const config = {
        ...baseConfig,
        tools: { allowed: toolDefinition('allowed'), nativeLookup: toolDefinition('nativeLookup') },
      };
      const handlers = {
        allowed: vi.fn().mockResolvedValue('ok'),
        nativeLookup: new NativeTool(Symbol('web'), 'WebSearch'),
      };

      await expect(
        createBedrockMessagesHandler({ client: client as any })(config as any, 'hello', handlers),
      ).rejects.toThrow('nativeLookup');

      const offered = client.send.mock.calls[0][0].input.toolConfig.tools.map((t: any) => t.toolSpec.name);
      expect(offered).toEqual(['allowed']);
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });

    it('fails closed on the streaming path when the model requests an unoffered tool', async () => {
      async function* stream() {
        yield {
          contentBlockStart: { contentBlockIndex: 0, start: { toolUse: { toolUseId: 't1', name: 'secret' } } },
        };
        yield { messageStop: { stopReason: 'tool_use' } };
        yield { metadata: { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } };
      }
      const client = { send: vi.fn().mockResolvedValue({ stream: stream() }) };
      const config = { ...baseConfig, tools: { allowed: toolDefinition('allowed') } };
      const secret = vi.fn().mockResolvedValue('leaked');
      const handler = createBedrockMessagesHandler({ client: client as any });

      await expect(
        (async () => {
          for await (const _event of handler.stream!(config as any, 'hello', { secret })) {
            // Drain the stream so the tool loop runs.
          }
        })(),
      ).rejects.toThrow('secret');
      expect(secret).not.toHaveBeenCalled();
    });
  });

  describe('blank text', () => {
    it.each(['', '   '])('sends a nonblank user turn for instructions-only input %j', async (input) => {
      const client = { send: vi.fn().mockResolvedValue(response()) };
      const config = { model: baseConfig.model, provider: baseConfig.provider, instructions: 'Be concise.' };

      await createBedrockMessagesHandler({ client: client as any })(config as any, input);

      expect(client.send.mock.calls[0][0].input.messages).toEqual([{ role: 'user', content: [{ text: '.' }] }]);
    });

    it('replaces a blank config message with the sentinel', async () => {
      const client = { send: vi.fn().mockResolvedValue(response()) };
      const config = {
        model: baseConfig.model,
        provider: baseConfig.provider,
        messages: [{ role: 'user', content: '' }],
      };

      await createBedrockMessagesHandler({ client: client as any })(config as any, '');

      expect(client.send.mock.calls[0][0].input.messages).toEqual([{ role: 'user', content: [{ text: '.' }] }]);
    });

    it('replaces a blank history text block with the sentinel', async () => {
      const client = { send: vi.fn().mockResolvedValue(response()) };

      await createBedrockMessagesHandler({ client: client as any })(baseConfig as any, 'hello', {}, {}, [
        { role: 'assistant', content: [{ type: 'text', text: '   ' }] },
      ]);

      expect(client.send.mock.calls[0][0].input.messages).toEqual([
        { role: 'assistant', content: [{ text: '.' }] },
        { role: 'user', content: [{ text: 'hello' }] },
      ]);
    });
  });

  describe('tool result serialization', () => {
    async function runTool(toolResult: unknown) {
      const client = {
        send: vi.fn().mockResolvedValueOnce(toolUseResponse('lookup')).mockResolvedValueOnce(response('done')),
      };
      const config = { ...baseConfig, tools: { lookup: toolDefinition('lookup') } };
      await createBedrockMessagesHandler({ client: client as any })(config as any, 'hello', {
        lookup: vi.fn().mockResolvedValue(toolResult),
      });
      return client.send.mock.calls[1][0].input.messages.at(-1).content[0].toolResult.content;
    }

    it('sends a non-ASCII object as JSON text', async () => {
      expect(await runTool({ temp: 72, city: 'Zürich' })).toEqual([{ text: '{"temp":72,"city":"Zürich"}' }]);
    });

    it('falls back safely for a cyclic object', async () => {
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      expect(await runTool(cyclic)).toEqual([{ text: '[object Object]' }]);
    });

    it('serializes a BigInt result', async () => {
      expect(await runTool(10n)).toEqual([{ text: '10' }]);
    });
  });
});
