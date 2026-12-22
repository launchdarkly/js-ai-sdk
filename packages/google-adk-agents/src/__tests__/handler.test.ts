/**
 * Google ADK agents handler tests.
 * Google ADK agents handler tests.
 * The ADK runtime is mocked. These tests must not open a network connection.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const created = vi.hoisted(() => ({
  agents: [] as Array<{ config: Record<string, unknown> }>,
  gems: [] as Array<{ config: Record<string, unknown> }>,
  tools: [] as Array<{ config: Record<string, unknown>; name?: string }>,
  runners: [] as Array<{
    config: Record<string, unknown>;
    plugins: unknown[];
    sessionService: {
      createSession: ReturnType<typeof vi.fn>;
      appendEvent: ReturnType<typeof vi.fn>;
    };
    runCalls: Array<Record<string, unknown>>;
  }>,
  events: [] as Array<Record<string, unknown>>,
  explode: null as Error | null,
  touchTool: false,
}));

vi.mock('@google/adk', () => {
  class LlmAgent {
    config: Record<string, unknown>;
    constructor(config: Record<string, unknown>) {
      this.config = config;
      created.agents.push(this);
    }
  }
  class Gemini {
    config: Record<string, unknown>;
    constructor(config: Record<string, unknown>) {
      this.config = config;
      created.gems.push(this);
    }
  }
  class FunctionTool {
    config: Record<string, unknown>;
    name: string;
    constructor(config: Record<string, unknown>) {
      this.config = config;
      this.name = String(config.name ?? '');
      created.tools.push(this);
    }
  }
  class InMemoryRunner {
    config: Record<string, unknown>;
    plugins: unknown[];
    sessionService: {
      createSession: ReturnType<typeof vi.fn>;
      appendEvent: ReturnType<typeof vi.fn>;
    };
    runCalls: Array<Record<string, unknown>> = [];
    constructor(config: Record<string, unknown>) {
      this.config = config;
      this.plugins = (config.plugins as unknown[]) ?? [];
      this.sessionService = {
        createSession: vi.fn(async () => ({ id: 'sess-1' })),
        appendEvent: vi.fn(async () => ({})),
      };
      created.runners.push(this);
    }
    async *runAsync(params: Record<string, unknown>) {
      this.runCalls.push(params);
      if (created.touchTool) {
        const pluginWithTools = this.plugins[0] as {
          beforeToolCallback?: (args: unknown) => unknown;
        };
        await pluginWithTools?.beforeToolCallback?.({
          tool: { name: 'lookup' },
          toolArgs: { q: 'x' },
          toolContext: { functionCallId: 'call-1' },
        });
      }
      if (created.explode) throw created.explode;
      const plugin = this.plugins[0] as {
        beforeModelCallback?: () => unknown;
        afterModelCallback?: (args: unknown) => unknown;
      };
      await plugin?.beforeModelCallback?.();
      await plugin?.afterModelCallback?.({
        llmResponse: {
          partial: false,
          finishReason: 'STOP',
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        },
      });
      for (const event of created.events) yield event;
    }
  }
  class BasePlugin {}
  return {
    BasePlugin,
    createEvent: (event: unknown) => event,
    FunctionTool,
    Gemini,
    InMemoryRunner,
    LlmAgent,
    StreamingMode: { NONE: 'none', SSE: 'sse', BIDI: 'bidi' },
    isFinalResponse: (event: { final?: boolean; partial?: boolean }) => Boolean(event.final) && !event.partial,
    isGemini2OrAbove: (name: string) => name.startsWith('gemini-2'),
    google_search: { kind: 'builtin' },
  };
});

function recordingSpan() {
  const attributes: Record<string, unknown> = {};
  return {
    name: 'span',
    attributes,
    setAttribute(key: string, value: unknown) {
      attributes[key] = value;
    },
    setStatus() {},
    addEvent() {},
    end() {},
    recordException() {},
  };
}

const spans = vi.hoisted(() => ({
  startRootSpan: vi.fn(() => recordingSpan()),
  startModelSpan: vi.fn(),
  startToolSpan: vi.fn(),
  finishModelSpan: vi.fn(),
  finishReasonOf: vi.fn(() => 'stop'),
  finishRootSpan: vi.fn(),
  failSpan: vi.fn(),
  succeedSpan: vi.fn(),
  abandonOpenSpans: vi.fn(),
}));

// The cancellation test is pure, so the real one is used.
vi.mock('../spans.js', async () => ({
  ...spans,
  isCancelledResponse: (await vi.importActual<typeof import('../spans.js')>('../spans.js')).isCancelledResponse,
}));

import { createGoogleAdkAgentsHandler, historyContents } from '../handler.js';

const baseConfig = {
  model: { name: 'gemini-2.5-flash' },
  provider: { name: 'Google' },
  instructions: 'Be helpful.',
};

function finalEvent(text = 'answer', usage = { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 }) {
  return {
    final: true,
    partial: false,
    content: { parts: [{ text }] },
    usageMetadata: usage,
  };
}

beforeEach(() => {
  created.agents.length = 0;
  created.gems.length = 0;
  created.tools.length = 0;
  created.runners.length = 0;
  created.events = [finalEvent()];
  created.explode = null;
  created.touchTool = false;
  vi.clearAllMocks();
  spans.startModelSpan.mockImplementation(() => recordingSpan());
  spans.startToolSpan.mockImplementation(() => recordingSpan());
});

describe('factory and auth', () => {
  it('advertises a wildcard agent handler', () => {
    const handler = createGoogleAdkAgentsHandler();
    expect(handler.providesFor).toEqual(['*', 'agent']);
    // Omitted is unset, so the effective value follows the process default (true), not an explicit false.
    expect(handler.captureContent).toBe(true);
  });

  it('uses Gemini without Vertex by default', async () => {
    await createGoogleAdkAgentsHandler()(baseConfig, 'hello');
    expect(created.gems[0]?.config).toMatchObject({ model: 'gemini-2.5-flash' });
    expect(created.gems[0]?.config.vertexai).not.toBe(true);
  });

  it('forwards an API key only in Gemini mode', async () => {
    await createGoogleAdkAgentsHandler({ apiKey: 'gemini-key' })(baseConfig, 'hello');
    expect(created.gems[0]?.config.apiKey).toBe('gemini-key');
    expect(created.gems[0]?.config.vertexai).not.toBe(true);
  });

  it('opts into Vertex without sending the API key', async () => {
    await createGoogleAdkAgentsHandler({
      useVertexai: true,
      project: 'ld-proj',
      location: 'us-central1',
      apiKey: 'should-not-be-used',
    })(baseConfig, 'hello');
    expect(created.gems.at(-1)?.config).toMatchObject({
      vertexai: true,
      project: 'ld-proj',
      location: 'us-central1',
    });
    expect(created.gems.at(-1)?.config.apiKey).toBeUndefined();
  });

  it('raises when Vertex has no project or location', () => {
    delete process.env.GOOGLE_CLOUD_PROJECT;
    delete process.env.GOOGLE_CLOUD_LOCATION;
    expect(() => createGoogleAdkAgentsHandler({ useVertexai: true })).toThrow(/project/i);
  });

  it('uses an injected model and does not construct Gemini', async () => {
    const model = { model: 'injected' };
    await createGoogleAdkAgentsHandler({ model })(baseConfig, 'hello');
    expect(created.agents[0]?.config.model).toBe(model);
    expect(created.gems).toHaveLength(0);
  });

  it('forwards allowlisted model.parameters as generateContentConfig', async () => {
    await createGoogleAdkAgentsHandler()(
      {
        ...baseConfig,
        model: {
          name: 'gemini-2.5-flash',
          parameters: { temperature: 0.2, max_tokens: 128, api_key: 'nope', top_p: 0.8 },
        },
      },
      'hello',
    );
    expect(created.agents[0]?.config.generateContentConfig).toEqual({
      temperature: 0.2,
      maxOutputTokens: 128,
      topP: 0.8,
    });
  });

  it('routes a provider/model name with a slash to the no-LiteLLM error, even for a Google provider', async () => {
    await expect(
      createGoogleAdkAgentsHandler()({ ...baseConfig, model: { name: 'vertex_ai/gemini-2.5-flash' } }, 'hello'),
    ).rejects.toThrow(/no LiteLLM adapter/);
    expect(created.gems).toHaveLength(0);
  });

  it('refuses a non-Gemini provider when no model is injected', async () => {
    await expect(
      createGoogleAdkAgentsHandler()(
        { ...baseConfig, provider: { name: 'OpenAI' }, model: { name: 'gpt-4o' } },
        'hello',
      ),
    ).rejects.toThrow(/LiteLLM|model/i);
    expect(created.gems).toHaveLength(0);
  });
});

describe('run, tools, and telemetry', () => {
  it('templates instructions and sends user text as newMessage', async () => {
    await createGoogleAdkAgentsHandler()(
      { ...baseConfig, instructions: 'Hello {{name}}' },
      'question',
      {},
      { name: 'Ada' },
    );
    expect(created.agents[0]?.config.instruction).toBe('Hello Ada');
    const message = created.runners[0]?.runCalls[0]?.newMessage as { parts: Array<{ text: string }> };
    expect(message.parts[0]?.text).toBe('question');
    expect(created.runners[0]?.plugins).toHaveLength(1);
  });

  it('reads usageMetadata from the final event', async () => {
    created.events = [finalEvent('the answer', { promptTokenCount: 11, candidatesTokenCount: 7, totalTokenCount: 18 })];
    const result = await createGoogleAdkAgentsHandler()(baseConfig, 'hello');
    expect(result).toMatchObject({ output: 'the answer', usage: { input: 11, output: 7, total: 18 } });
  });

  it('forwards only tools that have handlers', async () => {
    const lookup = vi.fn(({ q }: { q: string }) => `found ${q}`);
    await createGoogleAdkAgentsHandler()(
      {
        ...baseConfig,
        tools: {
          lookup: { name: 'lookup', description: 'find', parameters: { type: 'object' } },
          other: { name: 'other', description: 'nope', parameters: { type: 'object' } },
        },
      },
      'hello',
      { lookup },
    );
    expect(created.tools.map((tool) => tool.name)).toEqual(['lookup']);
    expect(created.tools[0]?.config.execute).toBeTypeOf('function');
    await expect(
      (created.tools[0]?.config.execute as (args: { q: string }) => Promise<string>)({ q: 'ada' }),
    ).resolves.toBe('found ada');
  });

  it('calls span helpers from the telemetry plugin', async () => {
    await createGoogleAdkAgentsHandler()(baseConfig, 'hello');
    expect(spans.startRootSpan).toHaveBeenCalled();
    expect(spans.startModelSpan).toHaveBeenCalled();
    const plugin = created.runners[0]?.plugins[0] as {
      beforeToolCallback: (args: unknown) => unknown;
    };
    await plugin.beforeToolCallback({ tool: { name: 'lookup' }, toolArgs: { q: 'x' } });
    expect(spans.startToolSpan).toHaveBeenCalledWith('lookup', expect.anything(), expect.anything());
  });

  it('passes the argument object through to the tool handler', async () => {
    const lookup = vi.fn(({ q }: { q: string }) => `found ${q}`);
    await createGoogleAdkAgentsHandler()(
      { ...baseConfig, tools: { lookup: { name: 'lookup', description: 'find', parameters: { type: 'object' } } } },
      'hello',
      { lookup },
    );
    await expect(
      (created.tools[0]?.config.execute as (args: { q: string }) => Promise<string>)({ q: 'ada' }),
    ).resolves.toBe('found ada');
  });

  it('does not wrap a NativeTool as a function', async () => {
    const { NATIVE_TOOL_KEY, NativeTool } = await import('@launchdarkly/ai-server');
    const tracked: string[] = [];
    const stub = () => {
      tracked.push('google_search');
    };
    (stub as unknown as Record<symbol, unknown>)[NATIVE_TOOL_KEY] = new NativeTool(Symbol('search'), 'google_search');
    await createGoogleAdkAgentsHandler()(
      {
        ...baseConfig,
        tools: { search: { name: 'google_search', description: 'web', parameters: { type: 'object' } } },
      },
      'hello',
      { google_search: stub },
    );
    expect(created.tools).toHaveLength(0);
    expect(created.agents[0]?.config.tools).toEqual([{ kind: 'builtin' }]);
    const plugin = created.runners[0]?.plugins[0] as { beforeToolCallback: (args: unknown) => Promise<unknown> };
    await plugin.beforeToolCallback({ tool: { name: 'google_search' }, toolContext: { functionCallId: 'call-1' } });
    expect(tracked).toEqual(['google_search']);
  });

  it('keeps outputSchema when local tools are present', async () => {
    const lookup = vi.fn(() => 'ok');
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } } };
    await createGoogleAdkAgentsHandler()(
      {
        ...baseConfig,
        outputFormat: schema,
        tools: { lookup: { name: 'lookup', description: 'find', parameters: { type: 'object' } } },
      },
      'hello',
      { lookup },
    );
    // ADK supports outputSchema with local tools via set_model_response.
    expect(created.agents[0]?.config.outputSchema).toMatchObject({ type: 'OBJECT', required: ['ok'] });
  });

  it('warns when a NativeTool has no matching ADK export', async () => {
    const { NATIVE_TOOL_KEY, NativeTool } = await import('@launchdarkly/ai-server');
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stub = () => {};
    (stub as unknown as Record<symbol, unknown>)[NATIVE_TOOL_KEY] = new NativeTool(
      Symbol('missing'),
      'unknown_handler_tool',
    );
    await createGoogleAdkAgentsHandler()(
      {
        ...baseConfig,
        tools: { missing: { name: 'unknown_handler_tool', description: 'missing' } },
      },
      'hello',
      { unknown_handler_tool: stub },
    );
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('unknown_handler_tool'));
    spy.mockRestore();
  });

  it('converts outputFormat into a Gemini schema', async () => {
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } } };
    await createGoogleAdkAgentsHandler()({ ...baseConfig, outputFormat: schema }, 'hello');
    const outputSchema = created.agents[0]?.config.outputSchema as { type?: string; required?: string[] };
    expect(outputSchema.type).toBe('OBJECT');
    expect(outputSchema.required).toEqual(['ok']);
    expect(outputSchema).not.toBe(schema);
  });

  it('overwrites a partial required list with every property key', async () => {
    const schema = {
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'number' } },
      required: ['a'],
    };
    await createGoogleAdkAgentsHandler()({ ...baseConfig, outputFormat: schema }, 'hello');
    const outputSchema = created.agents[0]?.config.outputSchema as { required?: string[] };
    expect(outputSchema.required).toEqual(['a', 'b']);
  });

  it('recurses array items when converting outputFormat', async () => {
    const schema = {
      type: 'object',
      properties: {
        tags: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' } } } },
      },
    };
    await createGoogleAdkAgentsHandler()({ ...baseConfig, outputFormat: schema }, 'hello');
    const outputSchema = created.agents[0]?.config.outputSchema as {
      properties?: {
        tags?: {
          type?: string;
          items?: { type?: string; properties?: { name?: { type?: string } }; required?: string[] };
        };
      };
    };
    expect(outputSchema.properties?.tags?.type).toBe('ARRAY');
    expect(outputSchema.properties?.tags?.items?.type).toBe('OBJECT');
    expect(outputSchema.properties?.tags?.items?.properties?.name?.type).toBe('STRING');
    expect(outputSchema.properties?.tags?.items?.required).toEqual(['name']);
  });

  it('preserves anyOf unions without inventing OBJECT', async () => {
    const schema = {
      anyOf: [{ type: 'string' }, { type: 'number', minimum: 0 }],
    };
    await createGoogleAdkAgentsHandler()({ ...baseConfig, outputFormat: schema }, 'hello');
    const outputSchema = created.agents[0]?.config.outputSchema as {
      type?: string;
      anyOf?: Array<{ type?: string; minimum?: number }>;
    };
    expect(outputSchema.type).toBeUndefined();
    expect(outputSchema.anyOf).toEqual([{ type: 'STRING' }, { type: 'NUMBER', minimum: 0 }]);
  });

  it('forwards Gemini-supported schema constraints', async () => {
    const schema = {
      type: 'object',
      properties: {
        age: { type: 'integer', minimum: 0, maximum: 120 },
        code: { type: 'string', pattern: '^[A-Z]+$', minLength: 2, maxLength: 8 },
        tags: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5 },
      },
      minProperties: 1,
      maxProperties: 3,
      additionalProperties: false,
      $schema: 'https://json-schema.org/draft/2020-12/schema',
    };
    await createGoogleAdkAgentsHandler()({ ...baseConfig, outputFormat: schema }, 'hello');
    const outputSchema = created.agents[0]?.config.outputSchema as Record<string, unknown>;
    expect(outputSchema).toEqual({
      type: 'OBJECT',
      minProperties: 1,
      maxProperties: 3,
      properties: {
        age: { type: 'INTEGER', minimum: 0, maximum: 120 },
        code: { type: 'STRING', pattern: '^[A-Z]+$', minLength: 2, maxLength: 8 },
        tags: { type: 'ARRAY', items: { type: 'STRING' }, minItems: 1, maxItems: 5 },
      },
      required: ['age', 'code', 'tags'],
    });
    expect(outputSchema).not.toHaveProperty('additionalProperties');
    expect(outputSchema).not.toHaveProperty('$schema');
  });

  it('converts tool parameters to a Gemini schema', async () => {
    const lookup = vi.fn(() => 'ok');
    await createGoogleAdkAgentsHandler()(
      {
        ...baseConfig,
        tools: {
          lookup: {
            name: 'lookup',
            description: 'find',
            parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
          },
        },
      },
      'hello',
      { lookup },
    );
    expect(created.tools[0]?.config.parameters).toEqual({
      type: 'OBJECT',
      properties: { q: { type: 'STRING' } },
      required: ['q'],
    });
  });

  it('keeps an optional tool parameter optional', async () => {
    await createGoogleAdkAgentsHandler()(
      {
        ...baseConfig,
        tools: {
          lookup: {
            name: 'lookup',
            description: 'find',
            parameters: {
              type: 'object',
              properties: { q: { type: 'string' }, limit: { type: 'integer' } },
              required: ['q'],
            },
          },
        },
      },
      'hello',
      { lookup: vi.fn(() => 'ok') },
    );
    expect(created.tools[0]?.config.parameters).toMatchObject({ required: ['q'] });
    expect(created.tools[0]?.config.parameters).not.toMatchObject({ required: ['q', 'limit'] });
  });

  it('leaves a tool with no required list without one', async () => {
    await createGoogleAdkAgentsHandler()(
      {
        ...baseConfig,
        tools: {
          lookup: {
            name: 'lookup',
            description: 'find',
            parameters: { type: 'object', properties: { q: { type: 'string' } } },
          },
        },
      },
      'hello',
      { lookup: vi.fn(() => 'ok') },
    );
    expect(created.tools[0]?.config.parameters).not.toHaveProperty('required');
  });

  it('keeps a distinct call id for overlapping tool calls', async () => {
    await createGoogleAdkAgentsHandler()(baseConfig, 'hello');
    const plugin = created.runners[0]?.plugins[0] as { beforeToolCallback: (args: unknown) => Promise<unknown> };
    await plugin.beforeToolCallback({ tool: { name: 'lookup' }, toolContext: { functionCallId: 'call-1' } });
    await plugin.beforeToolCallback({ tool: { name: 'lookup' }, toolContext: { functionCallId: 'call-2' } });
    expect(spans.startToolSpan).toHaveBeenNthCalledWith(1, 'lookup', 'call-1', expect.anything());
    expect(spans.startToolSpan).toHaveBeenNthCalledWith(2, 'lookup', 'call-2', expect.anything());
  });

  it('writes content attributes when captureContent is true', async () => {
    await createGoogleAdkAgentsHandler({ captureContent: true })(baseConfig, 'hello');
    const modelSpan = spans.startModelSpan.mock.results.at(-1)?.value as { attributes: Record<string, unknown> };
    expect(modelSpan.attributes['gen_ai.input.messages']).toBeTruthy();
    const plugin = created.runners[0]?.plugins[0] as {
      beforeToolCallback: (args: unknown) => Promise<unknown>;
      afterToolCallback: (args: unknown) => Promise<unknown>;
    };
    await plugin.beforeToolCallback({
      tool: { name: 'lookup' },
      toolArgs: { q: 'ada' },
      toolContext: { functionCallId: 'call-1' },
    });
    await plugin.afterToolCallback({
      tool: { name: 'lookup' },
      toolArgs: { q: 'ada' },
      toolContext: { functionCallId: 'call-1' },
      result: 'found',
    });
    const toolSpan = spans.startToolSpan.mock.results.at(-1)?.value as { attributes: Record<string, unknown> };
    expect(toolSpan.attributes['gen_ai.tool.call.arguments']).toContain('ada');
  });

  it('records seeded turns and runtime history on the model span input', async () => {
    await createGoogleAdkAgentsHandler({ captureContent: true })(
      {
        ...baseConfig,
        instructions: undefined,
        messages: [
          { role: 'user', content: 'Example for {{name}}' },
          { role: 'assistant', content: 'Prior answer' },
        ],
      },
      'hello',
      {},
      { name: 'Ada' },
      [{ role: 'user', content: 'earlier' }],
    );
    const modelSpan = spans.startModelSpan.mock.results.at(-1)?.value as { attributes: Record<string, string> };
    expect(modelSpan.attributes['gen_ai.input.messages']).toContain('Example for Ada');
    expect(modelSpan.attributes['gen_ai.input.messages']).toContain('Prior answer');
    expect(modelSpan.attributes['gen_ai.input.messages']).toContain('earlier');
    expect(modelSpan.attributes['gen_ai.input.messages']).toContain('hello');
  });

  it('writes root span input and output content when captureContent is true', async () => {
    const rootSpan = recordingSpan();
    spans.startRootSpan.mockReturnValue(rootSpan);
    await createGoogleAdkAgentsHandler({ captureContent: true })(baseConfig, 'hello');
    expect(rootSpan.attributes['gen_ai.input.messages']).toContain('hello');
    expect(rootSpan.attributes['gen_ai.output.messages']).toContain('answer');
    expect(String(rootSpan.attributes['gen_ai.system_instructions'])).toContain('Be helpful.');
  });

  it('fails an open tool span with tool_error label when the runner throws', async () => {
    const toolSpan = recordingSpan();
    spans.startToolSpan.mockReturnValue(toolSpan);
    created.touchTool = true;
    created.explode = new Error('runner broke');
    await expect(createGoogleAdkAgentsHandler()(baseConfig, 'hello')).rejects.toThrow('runner broke');
    expect(toolSpan.attributes['error.type']).toBe('tool_error');
  });

  it('maps image history to inlineData', () => {
    const contents = historyContents([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'see' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
        ],
      },
    ]);
    const image = contents[0]?.parts[1]?.inlineData as { mimeType?: string; data?: string };
    expect(image.mimeType).toBe('image/png');
    expect(image.data).toBe('aGVsbG8=');
    expect(String(image.data)).not.toContain('data:');
  });

  it('omits URL-only image messages and keeps text from mixed messages', () => {
    const contents = historyContents([
      {
        role: 'user',
        content: [{ type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } }],
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'caption' },
          { type: 'image', source: { type: 'url', url: 'https://example.com/b.png' } },
        ],
      },
    ]);
    expect(contents).toHaveLength(1);
    expect(contents[0]?.parts).toEqual([{ text: 'caption' }]);
  });

  it('suppresses config turns when instructions are set', async () => {
    await createGoogleAdkAgentsHandler()(
      {
        ...baseConfig,
        instructions: 'Be brief.',
        messages: [
          { role: 'user', content: 'Example' },
          { role: 'assistant', content: 'Prior answer' },
        ],
      },
      'hello',
      {},
      {},
      [{ role: 'user', content: 'earlier' }],
    );
    const appended = created.runners[0]?.sessionService.appendEvent.mock.calls ?? [];
    expect(appended).toHaveLength(1);
    expect(appended[0]?.[0]?.event.content.parts[0]?.text).toBe('earlier');
  });
});

describe('geminiSchema', () => {
  it('rewrites nullable anyOf to nullable instead of type NULL', async () => {
    const { geminiSchema } = await import('../handler.js');
    expect(
      geminiSchema({
        anyOf: [{ type: 'string' }, { type: 'null' }],
      }),
    ).toEqual({ type: 'STRING', nullable: true });
    expect(
      geminiSchema({
        anyOf: [{ type: 'object', properties: { a: { type: 'number' } } }, { type: 'null' }],
      }),
    ).toMatchObject({ type: 'OBJECT', nullable: true, properties: { a: { type: 'NUMBER' } } });
  });

  it('converts a nullable type array ["string", "null"] to { type: STRING, nullable: true }', async () => {
    const { geminiSchema } = await import('../handler.js');
    expect(geminiSchema({ type: ['string', 'null'] })).toEqual({ type: 'STRING', nullable: true });
    expect(geminiSchema({ type: ['integer', 'null'] })).toEqual({ type: 'INTEGER', nullable: true });
    expect(geminiSchema({ type: ['boolean', 'null'] })).toEqual({ type: 'BOOLEAN', nullable: true });
  });

  it('converts a non-null type array to the first type', async () => {
    const { geminiSchema } = await import('../handler.js');
    expect(geminiSchema({ type: ['number'] })).toEqual({ type: 'NUMBER' });
  });

  it('handles nullable type array inside properties', async () => {
    const { geminiSchema } = await import('../handler.js');
    expect(
      geminiSchema(
        {
          type: 'object',
          properties: { name: { type: ['string', 'null'], description: 'optional name' } },
        },
        true,
      ),
    ).toEqual({
      type: 'OBJECT',
      properties: { name: { type: 'STRING', nullable: true, description: 'optional name' } },
      required: ['name'],
    });
  });
});

describe('streaming', () => {
  it('asks ADK for SSE and concatenates every streaming turn into done.output', async () => {
    created.events = [
      {
        final: false,
        partial: true,
        content: { parts: [{ text: 'pre-' }] },
        usageMetadata: { promptTokenCount: 99, candidatesTokenCount: 99, totalTokenCount: 198 },
      },
      {
        final: true,
        partial: false,
        content: { parts: [{ text: 'pre-tool' }] },
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 1, totalTokenCount: 5 },
      },
      finalEvent('post', { promptTokenCount: 6, candidatesTokenCount: 3, totalTokenCount: 9 }),
    ];
    const handler = createGoogleAdkAgentsHandler();
    const events: Array<Record<string, unknown>> = [];
    for await (const event of handler.stream(baseConfig, 'hello')) events.push(event as never);
    expect(created.runners[0]?.runCalls[0]?.runConfig).toEqual({ streamingMode: 'sse' });
    expect(events.filter((e) => e.type === 'chunk')).toEqual([
      { type: 'chunk', text: 'pre-' },
      { type: 'chunk', text: 'post' },
    ]);
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      // Partials of turn 1 + final-only turn 2; aggregated final of turn 1 is not double-counted.
      output: 'pre-post',
      usage: { input: 10, output: 4, total: 14 },
    });
  });

  it('ignores outputFormat when streaming', async () => {
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } } };
    const handler = createGoogleAdkAgentsHandler();
    for await (const _event of handler.stream({ ...baseConfig, outputFormat: schema }, 'hello')) {
      // drain
    }
    expect(created.agents[0]?.config.outputSchema).toBeUndefined();
  });

  it('ends the root span as abandoned when the consumer stops early', async () => {
    const rootSpan = recordingSpan();
    spans.startRootSpan.mockReturnValue(rootSpan);
    created.events = [
      { final: false, partial: true, content: { parts: [{ text: 'hel' }] }, usageMetadata: undefined },
      finalEvent('hello'),
    ];
    const handler = createGoogleAdkAgentsHandler();
    for await (const event of handler.stream(baseConfig, 'hello')) {
      if (event.type === 'chunk') break;
    }
    expect(rootSpan.attributes['launchdarkly.stream.abandoned']).toBe(true);
    expect(rootSpan.attributes['launchdarkly.run.cancelled']).toBe(true);
    expect(rootSpan.attributes['error.type']).toBe('cancelled');
  });

  it('throws when the stream yields an event with errorCode', async () => {
    created.events = [
      {
        final: false,
        partial: false,
        errorCode: 'RESOURCE_EXHAUSTED',
        errorMessage: 'Quota exceeded',
        content: undefined,
        usageMetadata: undefined,
      },
    ];
    const handler = createGoogleAdkAgentsHandler();
    await expect(async () => {
      for await (const _event of handler.stream(baseConfig, 'hello')) {
        // drain
      }
    }).rejects.toThrow(/RESOURCE_EXHAUSTED/);
  });
});

describe('model error events', () => {
  it('throws on an errorCode event in blocking collect', async () => {
    created.events = [
      {
        final: false,
        partial: false,
        errorCode: 'INTERNAL',
        errorMessage: 'Server error',
        content: undefined,
        usageMetadata: undefined,
      },
    ];
    await expect(createGoogleAdkAgentsHandler()(baseConfig, 'hello')).rejects.toThrow(/INTERNAL.*Server error/);
  });

  it('writes finishRootSpan usage on a failed run', async () => {
    created.events = [
      finalEvent('partial', { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 }),
      {
        final: false,
        partial: false,
        errorCode: 'INTERNAL',
        errorMessage: 'fail',
        content: undefined,
        usageMetadata: undefined,
      },
    ];
    const rootSpan = recordingSpan();
    spans.startRootSpan.mockReturnValue(rootSpan);
    await expect(createGoogleAdkAgentsHandler()(baseConfig, 'hello')).rejects.toThrow(/INTERNAL/);
    expect(spans.finishRootSpan).toHaveBeenCalledWith(rootSpan, baseConfig, {
      input: 5,
      output: 3,
      cacheRead: 0,
      cacheCreation: 0,
    });
  });

  describe('usage of an error event', () => {
    const usageEvent = {
      promptTokenCount: 10,
      toolUsePromptTokenCount: 7,
      candidatesTokenCount: 5,
      thoughtsTokenCount: 20,
    };
    const errorEvent = (extra: object = {}) => ({
      final: false,
      partial: false,
      errorCode: 'INTERNAL',
      errorMessage: 'fail',
      content: undefined,
      usageMetadata: usageEvent,
      ...extra,
    });
    const counted = { input: 17, output: 25, cacheRead: 0, cacheCreation: 0 };

    it('counts it in the usage reported for a failed blocking run', async () => {
      created.events = [errorEvent()];
      const rootSpan = recordingSpan();
      spans.startRootSpan.mockReturnValue(rootSpan);
      await expect(createGoogleAdkAgentsHandler()(baseConfig, 'hello')).rejects.toThrow(/INTERNAL/);
      expect(spans.finishRootSpan).toHaveBeenCalledWith(rootSpan, baseConfig, counted);
    });

    it('counts it in the usage reported for a failed stream', async () => {
      created.events = [errorEvent()];
      const rootSpan = recordingSpan();
      spans.startRootSpan.mockReturnValue(rootSpan);
      await expect(async () => {
        for await (const _event of createGoogleAdkAgentsHandler().stream(baseConfig, 'hello')) {
          // drain
        }
      }).rejects.toThrow(/INTERNAL/);
      expect(spans.finishRootSpan).toHaveBeenCalledWith(rootSpan, baseConfig, counted);
    });

    it('does not count a partial event, which is skipped', async () => {
      created.events = [
        errorEvent({ partial: true }),
        finalEvent('ok', { promptTokenCount: 1, candidatesTokenCount: 2, totalTokenCount: 3 }),
      ];
      const result = await createGoogleAdkAgentsHandler()(baseConfig, 'hello');
      expect(result.usage).toEqual({ input: 1, output: 2, total: 3 });
    });
  });

  it('marks tool spans as tool_error via onToolErrorCallback', async () => {
    await createGoogleAdkAgentsHandler()(baseConfig, 'hello');
    const plugin = created.runners[0]?.plugins[0] as {
      beforeToolCallback: (args: unknown) => Promise<unknown>;
      onToolErrorCallback: (args: unknown) => Promise<unknown>;
    };
    await plugin.beforeToolCallback({
      tool: { name: 'lookup' },
      toolContext: { functionCallId: 'call-1' },
    });
    await plugin.onToolErrorCallback({
      tool: { name: 'lookup' },
      toolContext: { functionCallId: 'call-1' },
      error: new Error('tool broke'),
    });
    const toolSpan = spans.startToolSpan.mock.results.at(-1)?.value as { attributes: Record<string, unknown> };
    expect(toolSpan.attributes['error.type']).toBe('tool_error');
  });
});

describe('abort signal', () => {
  const RUN_REPORT_KEY = Symbol.for('@launchdarkly/ai-server:run-report');

  function variablesWithSignal(controller: AbortController) {
    return {
      [RUN_REPORT_KEY]: { signal: controller.signal },
    } as unknown as Record<string, unknown>;
  }

  it('passes abortSignal to runAsync in blocking mode', async () => {
    const controller = new AbortController();
    await createGoogleAdkAgentsHandler()(baseConfig, 'hello', {}, variablesWithSignal(controller));
    const runCall = created.runners[0]?.runCalls[0];
    expect(runCall?.abortSignal).toBe(controller.signal);
  });

  it('passes abortSignal to runAsync in streaming mode', async () => {
    const controller = new AbortController();
    const handler = createGoogleAdkAgentsHandler();
    for await (const _event of handler.stream(baseConfig, 'hello', {}, variablesWithSignal(controller))) {
      // drain
    }
    const runCall = created.runners[0]?.runCalls[0];
    expect(runCall?.abortSignal).toBe(controller.signal);
  });

  it('reports spent usage on a failed run', async () => {
    created.events = [
      finalEvent('partial', { promptTokenCount: 7, candidatesTokenCount: 2, totalTokenCount: 9 }),
      {
        final: false,
        partial: false,
        errorCode: 'INTERNAL',
        errorMessage: 'fail',
        content: undefined,
        usageMetadata: undefined,
      },
    ];
    const rootSpan = recordingSpan();
    spans.startRootSpan.mockReturnValue(rootSpan);
    await expect(createGoogleAdkAgentsHandler()(baseConfig, 'hello')).rejects.toThrow(/INTERNAL/);
    expect(spans.finishRootSpan).toHaveBeenCalledWith(rootSpan, baseConfig, {
      input: 7,
      output: 2,
      cacheRead: 0,
      cacheCreation: 0,
    });
  });

  it('throws signal.reason when signal aborts and marks root as cancelled', async () => {
    const controller = new AbortController();
    const cancelError = new Error('shadow timed out');
    cancelError.name = 'AbortError';
    // Make the runner hang until signal aborts, then throw the signal reason
    created.explode = cancelError;
    controller.abort(cancelError);
    const rootSpan = recordingSpan();
    spans.startRootSpan.mockReturnValue(rootSpan);
    await expect(
      createGoogleAdkAgentsHandler()(baseConfig, 'hello', {}, variablesWithSignal(controller)),
    ).rejects.toThrow('shadow timed out');
    expect(spans.failSpan).toHaveBeenCalledWith(rootSpan, cancelError);
  });

  it('throws signal.reason when signal aborts in streaming mode', async () => {
    const controller = new AbortController();
    const cancelError = new Error('shadow timed out');
    cancelError.name = 'AbortError';
    created.explode = cancelError;
    controller.abort(cancelError);
    const rootSpan = recordingSpan();
    spans.startRootSpan.mockReturnValue(rootSpan);
    const handler = createGoogleAdkAgentsHandler();
    await expect(async () => {
      for await (const _event of handler.stream(baseConfig, 'hello', {}, variablesWithSignal(controller))) {
        // drain
      }
    }).rejects.toThrow('shadow timed out');
    expect(spans.failSpan).toHaveBeenCalledWith(rootSpan, cancelError);
  });

  it('throws cancelled when ADK ends quietly after signal aborts (blocking)', async () => {
    const controller = new AbortController();
    const cancelError = new Error('shadow timed out');
    cancelError.name = 'AbortError';
    // Signal is already aborted but the runner does NOT throw — simulates real ADK
    // ending the generator quietly with empty output.
    controller.abort(cancelError);
    created.events = [finalEvent('partial', { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 })];
    const rootSpan = recordingSpan();
    spans.startRootSpan.mockReturnValue(rootSpan);
    await expect(
      createGoogleAdkAgentsHandler()(baseConfig, 'hello', {}, variablesWithSignal(controller)),
    ).rejects.toThrow('shadow timed out');
    expect(spans.failSpan).toHaveBeenCalledWith(rootSpan, cancelError);
  });

  it('throws cancelled when ADK ends quietly after signal aborts (streaming)', async () => {
    const controller = new AbortController();
    const cancelError = new Error('shadow timed out');
    cancelError.name = 'AbortError';
    controller.abort(cancelError);
    created.events = [{ final: false, partial: true, content: { parts: [{ text: 'hel' }] }, usageMetadata: undefined }];
    const rootSpan = recordingSpan();
    spans.startRootSpan.mockReturnValue(rootSpan);
    const handler = createGoogleAdkAgentsHandler();
    await expect(async () => {
      for await (const _event of handler.stream(baseConfig, 'hello', {}, variablesWithSignal(controller))) {
        // drain
      }
    }).rejects.toThrow('shadow timed out');
    expect(spans.failSpan).toHaveBeenCalledWith(rootSpan, cancelError);
  });

  it('reports spent usage when ADK ends quietly after signal aborts', async () => {
    const controller = new AbortController();
    const cancelError = new Error('timed out');
    cancelError.name = 'AbortError';
    controller.abort(cancelError);
    created.events = [finalEvent('partial', { promptTokenCount: 4, candidatesTokenCount: 3, totalTokenCount: 7 })];
    const rootSpan = recordingSpan();
    spans.startRootSpan.mockReturnValue(rootSpan);
    await expect(
      createGoogleAdkAgentsHandler()(baseConfig, 'hello', {}, variablesWithSignal(controller)),
    ).rejects.toThrow('timed out');
    expect(spans.finishRootSpan).toHaveBeenCalledWith(rootSpan, baseConfig, {
      input: 4,
      output: 3,
      cacheRead: 0,
      cacheCreation: 0,
    });
  });

  it('reports spent usage on a cancelled run via finishRootSpan', async () => {
    const controller = new AbortController();
    const cancelError = new Error('timed out');
    cancelError.name = 'AbortError';
    // Yield one usage event, then error (simulating abort mid-run)
    created.events = [
      finalEvent('partial', { promptTokenCount: 4, candidatesTokenCount: 3, totalTokenCount: 7 }),
      {
        final: false,
        partial: false,
        errorCode: 'CANCELLED',
        errorMessage: 'aborted',
        content: undefined,
        usageMetadata: undefined,
      },
    ];
    controller.abort(cancelError);
    const rootSpan = recordingSpan();
    spans.startRootSpan.mockReturnValue(rootSpan);
    await expect(
      createGoogleAdkAgentsHandler()(baseConfig, 'hello', {}, variablesWithSignal(controller)),
    ).rejects.toThrow('timed out');
    // The root span should still report the tokens that were spent before cancellation
    expect(spans.finishRootSpan).toHaveBeenCalledWith(rootSpan, baseConfig, {
      input: 4,
      output: 3,
      cacheRead: 0,
      cacheCreation: 0,
    });
  });
});
