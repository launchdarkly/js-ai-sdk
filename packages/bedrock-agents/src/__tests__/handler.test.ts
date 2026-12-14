import { beforeEach, describe, expect, it, vi } from 'vitest';

const { Agent, BedrockModel, agentInvoke, modelInstances } = vi.hoisted(() => {
  const agentInvoke = vi.fn();
  const modelInstances: Array<Record<string, unknown>> = [];
  const Agent = vi.fn(
    class {
      invoke = agentInvoke;
      stream = vi.fn(async function* () {
        yield {
          type: 'agentResultEvent',
          result: { lastMessage: { content: [{ text: 'ok' }] }, metrics: { accumulatedUsage: {} } },
        };
      });
    },
  );
  const BedrockModel = vi.fn(
    class {
      client: unknown = { source: 'internal' };
      constructor(readonly options: Record<string, unknown>) {
        modelInstances.push(this as unknown as Record<string, unknown>);
      }
    },
  );
  return { Agent, BedrockModel, agentInvoke, modelInstances };
});

vi.mock('@strands-agents/sdk', () => ({
  Agent,
  BedrockModel,
  tool: vi.fn((definition) => definition),
}));

import { NativeTool } from '@launchdarkly/ai-server';
import { tool } from '@strands-agents/sdk';
import { createBedrockAgentsHandler } from '../handler.js';

const toolDefinition = (name: string) => ({ name, description: '', parameters: { type: 'object' } });

const baseConfig = {
  model: {
    name: 'anthropic.claude-sonnet-4-5',
    region: 'us',
    parameters: { maxTokens: 512, temperature: 0.1 },
    custom: { mustNeverLeak: 'sentinel' },
  },
  provider: { name: 'Bedrock' },
  instructions: 'Help {{name}}.',
};

function result(text = 'done') {
  return {
    lastMessage: { role: 'assistant', content: [{ text }] },
    metrics: {
      accumulatedUsage: { inputTokens: 11, outputTokens: 4, totalTokens: 15 },
    },
  };
}

describe('createBedrockAgentsHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    modelInstances.length = 0;
    agentInvoke.mockResolvedValue(result());
  });

  it('routes as a Bedrock agent', () => {
    expect(createBedrockAgentsHandler().providesFor).toEqual(['Bedrock', 'agent']);
  });

  it('constructs a Strands BedrockModel with prefixed model id', async () => {
    const handler = createBedrockAgentsHandler();

    const output = await handler(baseConfig as any, 'hello', {}, { name: 'Ada' });

    const modelOptions = BedrockModel.mock.calls[0][0];
    expect(modelOptions.modelId).toBe('us.anthropic.claude-sonnet-4-5');
    expect(modelOptions.maxTokens).toBe(512);
    expect(modelOptions.temperature).toBe(0.1);
    expect(JSON.stringify(modelOptions)).not.toContain('mustNeverLeak');
    expect(Agent.mock.calls[0][0]).toMatchObject({
      model: modelInstances[0],
      systemPrompt: 'Help Ada.',
    });
    expect(agentInvoke).toHaveBeenCalledWith('hello');
    expect(output).toEqual({
      output: 'done',
      usage: { input_tokens: 11, output_tokens: 4, total_tokens: 15 },
    });
  });

  it('does not double-prepend when model.name already starts with the matching region', async () => {
    const config = {
      ...baseConfig,
      model: { ...baseConfig.model, region: 'us', name: 'us.anthropic.claude-sonnet-4-5' },
    };

    await createBedrockAgentsHandler()(config as any, 'hello');

    const modelId = BedrockModel.mock.calls[0][0].modelId;
    expect(modelId).toBe('us.anthropic.claude-sonnet-4-5');
    expect(modelId).not.toBe('us.us.anthropic.claude-sonnet-4-5');
  });

  it('merges modelOptions but keeps modelId authoritative', async () => {
    const modelOptions = vi.fn().mockReturnValue({
      modelId: 'wrong',
      guardrailId: 'guardrail',
      guardrailVersion: '1',
      additionalArgs: { requestMetadata: { tenant: 'acme' } },
    });

    await createBedrockAgentsHandler({ modelOptions })(baseConfig as any, 'hello');

    expect(modelOptions).toHaveBeenCalledWith(baseConfig);
    expect(BedrockModel.mock.calls[0][0]).toMatchObject({
      modelId: 'us.anthropic.claude-sonnet-4-5',
      guardrailId: 'guardrail',
      guardrailVersion: '1',
    });
  });

  it('installs a preconstructed runtime client and does not apply apiKey or region', async () => {
    const client = { send: vi.fn() };

    await createBedrockAgentsHandler({
      client: client as any,
      apiKey: 'must-not-reconfigure-client',
      region: 'us-east-1',
    })(baseConfig as any, 'hello');

    expect(modelInstances[0].client).toBe(client);
    expect(BedrockModel.mock.calls[0][0]).not.toHaveProperty('apiKey');
    expect(BedrockModel.mock.calls[0][0]).not.toHaveProperty('region');
  });

  it('passes endpoint region separately from the model prefix', async () => {
    await createBedrockAgentsHandler({ region: 'us-east-1' })(baseConfig as any, 'hello');

    expect(BedrockModel.mock.calls[0][0]).toMatchObject({
      region: 'us-east-1',
      modelId: 'us.anthropic.claude-sonnet-4-5',
    });
  });

  it('passes outputFormat through Strands structured output and returns the parsed object', async () => {
    const config = {
      ...baseConfig,
      outputFormat: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    };
    agentInvoke.mockResolvedValue({ ...result(), structuredOutput: { name: 'Ada' } });

    const output = await createBedrockAgentsHandler()(config as any, 'hello', {}, { name: 'Ada' });

    const agentOptions = Agent.mock.calls[0][0];
    expect(agentOptions.structuredOutputSchema.safeParse({ name: 'Ada' }).success).toBe(true);
    expect(agentOptions.structuredOutputSchema.safeParse({}).success).toBe(false);
    expect(agentOptions.systemPrompt).toBe('Help Ada.');
    expect(output.output).toEqual({ name: 'Ada' });
  });

  it('configures no structured output when outputFormat is absent', async () => {
    await createBedrockAgentsHandler()(baseConfig as any, 'hello');

    expect(Agent.mock.calls[0][0]).not.toHaveProperty('structuredOutputSchema');
  });

  it('ignores outputFormat when streaming', async () => {
    const config = {
      ...baseConfig,
      outputFormat: { type: 'object', properties: { name: { type: 'string' } } },
    };
    const handler = createBedrockAgentsHandler();

    for await (const _event of handler.stream?.(config as any, 'hello') ?? []) {
      // Drain the stream so the agent is constructed.
    }

    const agentOptions = Agent.mock.calls[0][0];
    expect(agentOptions).not.toHaveProperty('structuredOutputSchema');
    expect(agentOptions.systemPrompt).toBe('Help {{name}}.');
  });

  describe('tool authorization', () => {
    const offered = () => vi.mocked(tool).mock.calls.map(([definition]) => (definition as { name: string }).name);

    it('offers only config-attached tools that have an own handler', async () => {
      const config = { ...baseConfig, tools: { allowed: toolDefinition('allowed') } };

      await createBedrockAgentsHandler()(config as any, 'hello', {
        allowed: vi.fn(),
        unattached: vi.fn(),
        secret: vi.fn(),
      });

      expect(offered()).toEqual(['allowed']);
    });

    it('does not treat a config tool with no handler as offered', async () => {
      const config = { ...baseConfig, tools: { missing: toolDefinition('missing') } };

      await createBedrockAgentsHandler()(config as any, 'hello', {});

      expect(offered()).toEqual([]);
    });

    it('does not treat an inherited property name as a registered tool', async () => {
      const config = { ...baseConfig, tools: { constructor: toolDefinition('constructor') } };

      await createBedrockAgentsHandler()(config as any, 'hello', {});

      expect(offered()).toEqual([]);
    });

    it('skips a NativeTool instead of offering it as a function tool, warning once', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const config = { ...baseConfig, tools: { nativeLookup: toolDefinition('nativeLookup') } };
      const handlers = { nativeLookup: new NativeTool(Symbol('web'), 'WebSearch') };
      const handler = createBedrockAgentsHandler();

      await handler(config as any, 'hello', handlers);
      await handler(config as any, 'hello', handlers);

      expect(offered()).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });
  });

  describe('tool registration', () => {
    const registered = () =>
      vi.mocked(tool).mock.calls[0][0] as {
        description?: string;
        callback: (input: unknown) => Promise<unknown>;
      };

    it('passes an absent or empty description through as undefined, never as an empty string', async () => {
      for (const definition of [
        { name: 'lookup', parameters: { type: 'object' } },
        { name: 'lookup', description: '', parameters: { type: 'object' } },
      ]) {
        vi.mocked(tool).mockClear();
        const config = { ...baseConfig, tools: { lookup: definition } };

        await createBedrockAgentsHandler()(config as any, 'hello', { lookup: vi.fn() });

        expect(registered().description).toBeUndefined();
      }
    });

    it('passes a present description through', async () => {
      const config = { ...baseConfig, tools: { lookup: { ...toolDefinition('lookup'), description: 'Find one' } } };

      await createBedrockAgentsHandler()(config as any, 'hello', { lookup: vi.fn() });

      expect(registered().description).toBe('Find one');
    });

    it('returns the shared serializer text from the tool callback', async () => {
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      const cases: Array<[unknown, string]> = [
        [{ temp: 72, city: 'Zürich' }, '{"temp":72,"city":"Zürich"}'],
        [null, ''],
        [cyclic, '[object Object]'],
        [10n, '10'],
      ];

      for (const [value, expected] of cases) {
        vi.mocked(tool).mockClear();
        const config = { ...baseConfig, tools: { lookup: toolDefinition('lookup') } };
        await createBedrockAgentsHandler()(config as any, 'hello', { lookup: vi.fn().mockResolvedValue(value) });

        expect(await registered().callback({ q: 1 })).toBe(expected);
      }
    });
  });

  describe('input construction', () => {
    it('preserves a lone history user message when the input is empty', async () => {
      await createBedrockAgentsHandler()(baseConfig as any, '', {}, {}, [{ role: 'user', content: 'remember this' }]);

      expect(agentInvoke).toHaveBeenCalledWith([{ role: 'user', content: [{ text: 'remember this' }] }]);
    });

    it('preserves a lone configured user message when the input is empty', async () => {
      const config = {
        model: baseConfig.model,
        provider: baseConfig.provider,
        messages: [{ role: 'user', content: 'remember this' }],
      };

      await createBedrockAgentsHandler()(config as any, '');

      expect(agentInvoke).toHaveBeenCalledWith([{ role: 'user', content: [{ text: 'remember this' }] }]);
    });

    it('uses a nonblank sentinel for instructions-only empty input', async () => {
      await createBedrockAgentsHandler()(baseConfig as any, '');

      expect(agentInvoke).toHaveBeenCalledWith('.');
    });
  });

  describe('structured output fallback', () => {
    it('falls back to a system instruction when the schema cannot convert', async () => {
      const outputFormat = JSON.parse(
        '{"type":"object","if":{"properties":{"kind":{"const":"a"}}},"then":{"required":["a"]}}',
      );
      const config = { ...baseConfig, outputFormat };

      await createBedrockAgentsHandler()(config as any, 'hello', {}, { name: 'Ada' });

      const agentOptions = Agent.mock.calls[0][0];
      expect(agentOptions).not.toHaveProperty('structuredOutputSchema');
      expect(agentOptions.systemPrompt).toContain('Help Ada.');
      expect(agentOptions.systemPrompt).toContain('Respond with valid JSON matching this schema:');
      expect(agentOptions.systemPrompt).toContain(JSON.stringify(outputFormat));
    });

    it('treats an empty schema as present and still uses native structured output', async () => {
      await createBedrockAgentsHandler()({ ...baseConfig, outputFormat: {} } as any, 'hello', {}, { name: 'Ada' });

      const agentOptions = Agent.mock.calls[0][0];
      expect(agentOptions.structuredOutputSchema).toBeDefined();
      expect(agentOptions.systemPrompt).toBe('Help Ada.');
    });
  });
});
