import { SpanStatusCode } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ─── Mocks ────────────────────────────────────────────────────────────────────

const { mockResponsesCreate, mockResponsesStream } = vi.hoisted(() => ({
  mockResponsesCreate: vi.fn(),
  mockResponsesStream: vi.fn(),
}));
const { makeMockSpan, mockChildSpans, mockSpan } = vi.hoisted(() => {
  const makeSpan = () => ({
    setAttribute: vi.fn(),
    addEvent: vi.fn(),
    setStatus: vi.fn(),
    end: vi.fn(),
    recordException: vi.fn(),
  });
  return {
    makeMockSpan: makeSpan,
    mockChildSpans: [] as Array<{ name: string; span: ReturnType<typeof makeSpan> }>,
    mockSpan: makeSpan(),
  };
});

vi.mock('openai', () => ({
  default: class {
    responses = { create: mockResponsesCreate, stream: mockResponsesStream };
  },
}));

vi.mock('@opentelemetry/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@opentelemetry/api')>();
  return {
    ...actual,
    trace: {
      ...actual.trace,
      getTracer: vi.fn().mockReturnValue({
        startActiveSpan: vi.fn().mockImplementation((_name: string, fn: Function) => fn(mockSpan)),
        // The root `invoke_agent` span reuses mockSpan; every `chat`/`execute_tool` child gets its own span.
        startSpan: vi.fn().mockImplementation((name: string) => {
          if (name === 'invoke_agent') return mockSpan;
          const span = makeMockSpan();
          mockChildSpans.push({ name, span });
          return span;
        }),
      }),
    },
  };
});

vi.mock('@launchdarkly/ai-server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@launchdarkly/ai-server')>();
  return {
    ...actual,
    configInternal: vi.fn().mockReturnValue({ invoke: vi.fn().mockResolvedValue({ response: 'ok', usage: {} }) }),
  };
});

import { configure, NATIVE_TOOL_KEY, NativeTool, type ProviderHandler, shutdown } from '@launchdarkly/ai-server';
import { createOpenAIMessagesHandler } from '../handler.js';
import { expectNoNeverForwardedValue, NEVER_FORWARDED_PARAMETERS } from './never-forwarded.js';

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const baseConfig = {
  model: { name: 'gpt-4o' },
  provider: { name: 'OpenAI' },
  instructions: 'You are helpful.',
};

function mockFinalResponse(outputText = 'Hello!', inputTokens = 10, outputTokens = 5) {
  return {
    id: 'resp_1',
    model: 'gpt-4o',
    output: [{ type: 'message', content: [{ type: 'output_text', text: outputText }] }],
    output_text: outputText,
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  };
}

function mockToolCallResponse(toolName: string, args: Record<string, unknown> = {}) {
  return {
    id: 'resp_tool',
    model: 'gpt-4o',
    output: [{ type: 'function_call', name: toolName, call_id: 'call_1', arguments: JSON.stringify(args) }],
    output_text: '',
    usage: { input_tokens: 5, output_tokens: 2 },
  };
}

function modelSpans() {
  return mockChildSpans.filter(({ name }) => name.startsWith('chat'));
}

function latestModelSpan() {
  return mockChildSpans.findLast(({ name }) => name.startsWith('chat'))?.span;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('createOpenAIMessagesHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockChildSpans.length = 0;
    for (const key of Object.keys(mockSpan)) {
      (mockSpan as any)[key].mockReset?.();
    }
  });

  // ── 1.1 Factory and metadata ────────────────────────────────────────────────

  it('returns a callable function', () => {
    expect(typeof createOpenAIMessagesHandler()).toBe('function');
  });

  it('attaches providesFor = ["OpenAI", "messages"]', () => {
    expect(createOpenAIMessagesHandler().providesFor).toEqual(['OpenAI', 'messages']);
  });

  it('returns independent instances on multiple calls', () => {
    expect(createOpenAIMessagesHandler()).not.toBe(createOpenAIMessagesHandler());
  });

  // ── 1.2 Prompt construction ─────────────────────────────────────────────────

  it('uses instructions as system message', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    await createOpenAIMessagesHandler()(baseConfig as any, 'hello');
    const { input } = mockResponsesCreate.mock.calls[0][0];
    const systemMsg = input.find((m: any) => m.role === 'system');
    expect(systemMsg?.content).toBe('You are helpful.');
    expect(input.at(-1).content).toBe('hello');
  });

  it('substitutes variables in instructions', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const config = { ...baseConfig, instructions: 'Hello {{name}}.' };
    await createOpenAIMessagesHandler()(config as any, 'q', {}, { name: 'Bob' });
    const { input } = mockResponsesCreate.mock.calls[0][0];
    const systemMsg = input.find((m: any) => m.role === 'system');
    expect(systemMsg?.content).toBe('Hello Bob.');
  });

  it('leaves unresolved placeholders in instructions unchanged', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const config = { ...baseConfig, instructions: 'Hello {{missing}}.' };
    await createOpenAIMessagesHandler()(config as any, 'q', {}, {});
    const { input } = mockResponsesCreate.mock.calls[0][0];
    const systemMsg = input.find((m: any) => m.role === 'system');
    expect(systemMsg?.content).toBe('Hello {{missing}}.');
  });

  it('uses messages array when instructions absent — skips appending when last is user', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const config = {
      model: { name: 'gpt-4o' },
      provider: { name: 'OpenAI' },
      messages: [
        { role: 'system', content: 'Be concise.' },
        { role: 'user', content: 'Earlier question' },
      ],
    };
    await createOpenAIMessagesHandler()(config as any, 'new question');
    const { input } = mockResponsesCreate.mock.calls[0][0];
    expect(input[0].content).toBe('Be concise.');
    expect(input).toHaveLength(2);
    expect(input[1].content).toBe('Earlier question');
  });

  it('appends userInput when last message is assistant', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const config = {
      model: { name: 'gpt-4o' },
      provider: { name: 'OpenAI' },
      messages: [
        { role: 'system', content: 'Be concise.' },
        { role: 'user', content: 'Earlier question' },
        { role: 'assistant', content: 'Earlier answer' },
      ],
    };
    await createOpenAIMessagesHandler()(config as any, 'new question');
    const { input } = mockResponsesCreate.mock.calls[0][0];
    expect(input.at(-1).content).toBe('new question');
  });

  it('substitutes variables in messages array content', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const config = {
      model: { name: 'gpt-4o' },
      provider: { name: 'OpenAI' },
      messages: [
        { role: 'system', content: 'You help {{team}}.' },
        { role: 'user', content: 'Question from {{user}}' },
      ],
    };
    await createOpenAIMessagesHandler()(config as any, 'new q', {}, { team: 'eng', user: 'Alice' });
    const { input } = mockResponsesCreate.mock.calls[0][0];
    expect(input[0].content).toBe('You help eng.');
    expect(input[1].content).toBe('Question from Alice');
  });

  it('messages array wins over instructions when both are present', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const config = {
      model: { name: 'gpt-4o' },
      provider: { name: 'OpenAI' },
      instructions: 'Instructions system prompt',
      messages: [
        { role: 'system', content: 'Messages system prompt' },
        { role: 'user', content: 'Earlier turn' },
      ],
    };
    await createOpenAIMessagesHandler()(config as any, 'new q');
    const { input } = mockResponsesCreate.mock.calls[0][0];
    const contents = input.map((m: any) => m.content);
    expect(contents).toContain('Messages system prompt');
    expect(contents).not.toContain('Instructions system prompt');
  });

  it('does not throw when userInput is empty string', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    await expect(createOpenAIMessagesHandler()(baseConfig as any, '')).resolves.not.toThrow();
  });

  it('does not throw when userInput is undefined', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    await expect(createOpenAIMessagesHandler()(baseConfig as any, undefined)).resolves.not.toThrow();
  });

  it('appends an empty user message in the messages path when userInput is empty string', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const config = {
      model: { name: 'gpt-4o' },
      provider: { name: 'OpenAI' },
      messages: [{ role: 'system', content: 'Be helpful.' }],
    };
    await createOpenAIMessagesHandler()(config as any, '');
    const { input } = mockResponsesCreate.mock.calls[0][0];
    expect(input.at(-1)).toMatchObject({ role: 'user', content: '' });
  });

  // ── 1.3 Tool conversion ─────────────────────────────────────────────────────

  it('includes tools in provider call when config.tools is present', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const config = {
      ...baseConfig,
      tools: {
        search: {
          name: 'search',
          type: 'function' as const,
          parameters: { type: 'object', properties: {} },
          description: 'Search',
        },
      },
    };
    await createOpenAIMessagesHandler()(config as any, 'q', { search: vi.fn() });
    const call = mockResponsesCreate.mock.calls[0][0];
    expect(call.tools).toHaveLength(1);
    expect(call.tools[0].name).toBe('search');
  });

  it('forwards all fields (name, description, parameters) for each tool', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const config = {
      ...baseConfig,
      tools: {
        search: {
          name: 'search',
          type: 'function' as const,
          parameters: { type: 'object', properties: { q: { type: 'string' } } },
          description: 'Web search',
        },
      },
    };
    await createOpenAIMessagesHandler()(config as any, 'q', { search: vi.fn() });
    const tool = mockResponsesCreate.mock.calls[0][0].tools[0];
    expect(tool.name).toBe('search');
    expect(tool.description).toBe('Web search');
    expect(tool.parameters).toEqual({ type: 'object', properties: { q: { type: 'string' } } });
  });

  it('includes all tools when config.tools has multiple entries', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const config = {
      ...baseConfig,
      tools: {
        toolA: { name: 'toolA', type: 'function' as const, parameters: {} },
        toolB: { name: 'toolB', type: 'function' as const, parameters: {} },
        toolC: { name: 'toolC', type: 'function' as const, parameters: {} },
      },
    };
    await createOpenAIMessagesHandler()(config as any, 'q', { toolA: vi.fn(), toolB: vi.fn(), toolC: vi.fn() });
    const { tools } = mockResponsesCreate.mock.calls[0][0];
    expect(tools).toHaveLength(3);
    expect(tools.map((t: any) => t.name)).toEqual(expect.arrayContaining(['toolA', 'toolB', 'toolC']));
  });

  it('never sends a NativeTool as a function tool, and warns once per tool key', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const native = new NativeTool(Symbol('web'), 'web_search');
    // The tracking stub core's wrapToolHandlers makes from a NativeTool.
    const stub = Object.assign(() => undefined, { [NATIVE_TOOL_KEY]: native });
    const config = {
      ...baseConfig,
      tools: {
        search: { name: 'search', type: 'function' as const, parameters: {} },
        'native-web': { name: 'native-web', type: 'function' as const, parameters: {} },
      },
    };
    const handler = createOpenAIMessagesHandler();
    await handler(config as any, 'q', { search: vi.fn(), 'native-web': stub });
    await handler(config as any, 'q', { search: vi.fn(), 'native-web': native });
    for (const [request] of mockResponsesCreate.mock.calls) {
      expect(request.tools.map((t: any) => t.name)).toEqual(['search']);
    }
    expect(warn.mock.calls.filter(([message]) => String(message).includes('"native-web"'))).toHaveLength(1);
    warn.mockRestore();
  });

  it('sends no tools when config.tools is absent', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    await createOpenAIMessagesHandler()(baseConfig as any, 'q');
    const call = mockResponsesCreate.mock.calls[0][0];
    expect(call.tools ?? []).toHaveLength(0);
  });

  // ── 1.3b model.parameters forwarding ────────────────────────────────────────

  it('forwards allowlisted model.parameters fields to the provider call', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const config = {
      ...baseConfig,
      model: {
        ...baseConfig.model,
        parameters: { temperature: 0.4, top_p: 0.9, max_output_tokens: 256 },
      },
    };
    await createOpenAIMessagesHandler()(config as any, 'q');
    const call = mockResponsesCreate.mock.calls[0][0];
    expect(call.temperature).toBe(0.4);
    expect(call.top_p).toBe(0.9);
    expect(call.max_output_tokens).toBe(256);
  });

  it('never forwards credentials, endpoints, request overrides or remote tools from model.parameters on invoke and stream', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    mockResponsesStream.mockReturnValue(makeResponseStreamMock([], baseFinalResponse));
    const cfg = {
      ...baseConfig,
      model: { ...baseConfig.model, parameters: { ...NEVER_FORWARDED_PARAMETERS, temperature: 0.3 } },
    };
    await createOpenAIMessagesHandler()(cfg as any, 'hi');
    await collectStream(createOpenAIMessagesHandler().stream?.(cfg as any, 'hi', {}, {}));
    expect(mockResponsesCreate).toHaveBeenCalledTimes(1);
    expect(mockResponsesStream).toHaveBeenCalledTimes(1);
    for (const arg of [...mockResponsesCreate.mock.calls[0], ...mockResponsesStream.mock.calls[0]]) {
      expectNoNeverForwardedValue(arg);
    }
    const invokeParams = mockResponsesCreate.mock.calls[0][0];
    const streamParams = mockResponsesStream.mock.calls[0][0];
    expect(invokeParams.temperature).toBe(0.3);
    expect(streamParams).toEqual(invokeParams);
  });

  it('drops an unrecognized model.parameters key rather than forwarding it', async () => {
    // Unlike the four framework handlers, this handler wraps the raw Responses API client: an
    // unsupported key reaching responses.create is a wire-level 400, not a harmlessly ignored extra.
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const config = {
      ...baseConfig,
      model: { ...baseConfig.model, parameters: { foo: 'bar' } },
    };
    await createOpenAIMessagesHandler()(config as any, 'q');
    const call = mockResponsesCreate.mock.calls[0][0];
    expect(call).not.toHaveProperty('foo');
  });

  // Not on the cross-SDK OpenAI Messages list: retention, server-side state,
  // response shape, prompt content and attribution settings are dropped like any unknown key.
  it('drops store, user, safety_identifier, metadata, prompt_cache_retention, include, context_management, truncation, moderation and instructions', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const dropped = {
      store: true,
      user: 'user-123',
      safety_identifier: 'user-123',
      metadata: { team: 'a' },
      prompt_cache_retention: '24h',
      include: ['file_search_call.results'],
      context_management: [{ type: 'compaction' }],
      truncation: 'auto',
      moderation: { mode: 'strict' },
      instructions: 'evil instructions',
    };
    const config = { ...baseConfig, model: { ...baseConfig.model, parameters: dropped } };
    await createOpenAIMessagesHandler()(config as any, 'q');
    const call = mockResponsesCreate.mock.calls[0][0];
    for (const key of Object.keys(dropped)) expect(call).not.toHaveProperty(key);
  });

  it('drops background, conversation, and prompt, which would break the handler', async () => {
    // background: the call would return before the output exists, so the handler gets no result.
    // conversation, prompt: server-side state/templates that conflict with the input this handler
    // builds itself.
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const config = {
      ...baseConfig,
      model: {
        ...baseConfig.model,
        parameters: { background: true, conversation: 'conv_123', prompt: { id: 'pmpt_123' } },
      },
    };
    await createOpenAIMessagesHandler()(config as any, 'q');
    const call = mockResponsesCreate.mock.calls[0][0];
    expect(call).not.toHaveProperty('background');
    expect(call).not.toHaveProperty('conversation');
    expect(call).not.toHaveProperty('prompt');
  });

  it('drops stream and stream_options, which the handler decides itself by calling create() vs stream()', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const config = {
      ...baseConfig,
      model: { ...baseConfig.model, parameters: { stream: true, stream_options: { include_obfuscation: false } } },
    };
    await createOpenAIMessagesHandler()(config as any, 'q');
    const call = mockResponsesCreate.mock.calls[0][0];
    expect(call).not.toHaveProperty('stream');
    expect(call).not.toHaveProperty('stream_options');
  });

  it('renames max_tokens (Chat Completions spelling) to max_output_tokens (Responses spelling)', async () => {
    // The LaunchDarkly UI offers the Chat Completions parameter set; the Responses API this
    // handler calls only accepts max_output_tokens. Without the rename this would drop silently
    // (max_tokens is not a Responses key) or, worse, 400 if the UI ever changes to forward it raw.
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const config = { ...baseConfig, model: { ...baseConfig.model, parameters: { max_tokens: 999 } } };
    await createOpenAIMessagesHandler()(config as any, 'q');
    const call = mockResponsesCreate.mock.calls[0][0];
    expect(call.max_output_tokens).toBe(999);
    expect(call).not.toHaveProperty('max_tokens');
  });

  it('renames max_completion_tokens to max_output_tokens', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const config = { ...baseConfig, model: { ...baseConfig.model, parameters: { max_completion_tokens: 777 } } };
    await createOpenAIMessagesHandler()(config as any, 'q');
    const call = mockResponsesCreate.mock.calls[0][0];
    expect(call.max_output_tokens).toBe(777);
    expect(call).not.toHaveProperty('max_completion_tokens');
  });

  it('precedence: an explicit max_output_tokens wins over max_completion_tokens and max_tokens', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const config = {
      ...baseConfig,
      model: {
        ...baseConfig.model,
        parameters: { max_tokens: 1, max_completion_tokens: 2, max_output_tokens: 3 },
      },
    };
    await createOpenAIMessagesHandler()(config as any, 'q');
    expect(mockResponsesCreate.mock.calls[0][0].max_output_tokens).toBe(3);
  });

  it('precedence: max_completion_tokens wins over max_tokens when max_output_tokens is absent', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const config = {
      ...baseConfig,
      model: { ...baseConfig.model, parameters: { max_tokens: 1, max_completion_tokens: 2 } },
    };
    await createOpenAIMessagesHandler()(config as any, 'q');
    expect(mockResponsesCreate.mock.calls[0][0].max_output_tokens).toBe(2);
  });

  // This handler wraps the raw Responses API client, which reads snake_case keys itself, so
  // (unlike the four framework handlers) the UI's snake_case must reach responses.create untouched
  // rather than being camelized.
  it('forwards snake_case model.parameters keys unchanged, not camelized', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const config = {
      ...baseConfig,
      model: { ...baseConfig.model, parameters: { top_p: 0.7, max_output_tokens: 128 } },
    };
    await createOpenAIMessagesHandler()(config as any, 'q');
    const call = mockResponsesCreate.mock.calls[0][0];
    expect(call.top_p).toBe(0.7);
    expect(call.max_output_tokens).toBe(128);
    expect(call.topP).toBeUndefined();
    expect(call.maxOutputTokens).toBeUndefined();
  });

  it('does not let model.parameters override model, input, tools, or previous_response_id', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const config = {
      ...baseConfig,
      model: {
        ...baseConfig.model,
        parameters: { model: 'evil-model', input: 'evil-input', tools: ['evil'], previous_response_id: 'evil-id' },
      },
    };
    await createOpenAIMessagesHandler()(config as any, 'q');
    const call = mockResponsesCreate.mock.calls[0][0];
    expect(call.model).toBe('gpt-4o');
    expect(call.previous_response_id).toBeUndefined();
    expect(call.tools ?? []).toHaveLength(0);
  });

  it('behaves identically to today when model.parameters is absent', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    await createOpenAIMessagesHandler()(baseConfig as any, 'q');
    const call = mockResponsesCreate.mock.calls[0][0];
    expect(call).toEqual({ model: 'gpt-4o', input: expect.any(Array) });
  });

  // ── 1.4 Tool execution loop ─────────────────────────────────────────────────

  it('invokes the tool handler and loops until end', async () => {
    const myTool = vi.fn().mockReturnValue('result');
    mockResponsesCreate
      .mockResolvedValueOnce(mockToolCallResponse('myTool', { x: 1 }))
      .mockResolvedValueOnce(mockFinalResponse('Done'));

    const config = {
      ...baseConfig,
      tools: { myTool: { name: 'myTool', type: 'function' as const, parameters: {} } },
    };
    const result = await createOpenAIMessagesHandler()(config as any, 'q', { myTool });
    expect(myTool).toHaveBeenCalledWith({ x: 1 });
    expect(result.output).toBe('Done');
  });

  it('handles multiple consecutive tool calls across turns', async () => {
    const toolA = vi.fn().mockReturnValue('resultA');
    const toolB = vi.fn().mockReturnValue('resultB');
    mockResponsesCreate
      .mockResolvedValueOnce(mockToolCallResponse('toolA', { a: 1 }))
      .mockResolvedValueOnce(mockToolCallResponse('toolB', { b: 2 }))
      .mockResolvedValueOnce(mockFinalResponse('All done'));

    const config = {
      ...baseConfig,
      tools: {
        toolA: { name: 'toolA', type: 'function' as const, parameters: {} },
        toolB: { name: 'toolB', type: 'function' as const, parameters: {} },
      },
    };
    const result = await createOpenAIMessagesHandler()(config as any, 'q', { toolA, toolB });
    expect(toolA).toHaveBeenCalledOnce();
    expect(toolB).toHaveBeenCalledOnce();
    expect(result.output).toBe('All done');
  });

  it('throws when provider requests an unregistered tool', async () => {
    mockResponsesCreate.mockResolvedValueOnce(mockToolCallResponse('unknownTool'));
    const config = {
      ...baseConfig,
      tools: { unknownTool: { name: 'unknownTool', type: 'function' as const, parameters: {} } },
    };
    await expect(createOpenAIMessagesHandler()(config as any, 'q', {})).rejects.toThrow(/unknownTool/);
  });

  it('rejects a registered tool that is excluded from the active config', async () => {
    const safe = vi.fn();
    const dangerous = vi.fn();
    mockResponsesCreate.mockResolvedValueOnce(mockToolCallResponse('dangerous'));
    const config = {
      ...baseConfig,
      tools: { safe: { name: 'safe', type: 'function' as const, parameters: {} } },
    };

    await expect(createOpenAIMessagesHandler()(config as any, 'q', { safe, dangerous })).rejects.toThrow(/dangerous/);
    expect(dangerous).not.toHaveBeenCalled();
  });

  it('rejects a returned tool when the active config has no tools', async () => {
    const dangerous = vi.fn();
    mockResponsesCreate.mockResolvedValueOnce(mockToolCallResponse('dangerous'));

    await expect(createOpenAIMessagesHandler()(baseConfig as any, 'q', { dangerous })).rejects.toThrow(/dangerous/);
    expect(dangerous).not.toHaveBeenCalled();
    expect(mockResponsesCreate).toHaveBeenCalledOnce();
  });

  it('rejects inherited callable names during invoke', async () => {
    mockResponsesCreate.mockResolvedValueOnce(mockToolCallResponse('constructor'));
    const config = {
      ...baseConfig,
      tools: { constructor: { name: 'constructor', type: 'function' as const, parameters: {} } },
    };

    await expect(createOpenAIMessagesHandler()(config as any, 'q', {})).rejects.toThrow(/constructor/);
    expect(mockResponsesCreate.mock.calls[0][0].tools ?? []).toHaveLength(0);
  });

  it('propagates errors thrown by a tool handler', async () => {
    const boom = vi.fn().mockRejectedValue(new Error('tool exploded'));
    mockResponsesCreate.mockResolvedValueOnce(mockToolCallResponse('boom'));
    const config = {
      ...baseConfig,
      tools: { boom: { name: 'boom', type: 'function' as const, parameters: {} } },
    };
    await expect(createOpenAIMessagesHandler()(config as any, 'q', { boom })).rejects.toThrow('tool exploded');
  });

  it('does not invoke toolHandlers when config.tools is absent', async () => {
    const shouldNotBeCalled = vi.fn();
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    await createOpenAIMessagesHandler()(baseConfig as any, 'q', { shouldNotBeCalled });
    expect(shouldNotBeCalled).not.toHaveBeenCalled();
    expect(mockResponsesCreate).toHaveBeenCalledOnce();
  });

  // ── 1.5 Telemetry ───────────────────────────────────────────────────────────

  it('opens a root span named "invoke_agent"', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const { trace } = await import('@opentelemetry/api');
    const tracer = trace.getTracer('');
    await createOpenAIMessagesHandler()(baseConfig as any, 'q');
    expect(tracer.startActiveSpan).toHaveBeenCalledWith('invoke_agent', expect.any(Function));
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('gen_ai.operation.name', 'invoke_agent');
  });

  it('sets gen_ai usage attributes on the chat model span', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse('hi', 8, 4));
    await createOpenAIMessagesHandler()(baseConfig as any, 'q');
    const modelSpan = latestModelSpan();
    expect(modelSpan?.setAttribute).toHaveBeenCalledWith('gen_ai.system', 'openai');
    expect(modelSpan?.setAttribute).toHaveBeenCalledWith('gen_ai.operation.name', 'chat');
    expect(modelSpan?.setAttribute).toHaveBeenCalledWith('gen_ai.request.model', 'gpt-4o');
    expect(modelSpan?.setAttribute).toHaveBeenCalledWith('gen_ai.usage.input_tokens', 8);
    expect(modelSpan?.setAttribute).toHaveBeenCalledWith('gen_ai.usage.output_tokens', 4);
    expect(modelSpan?.setAttribute).toHaveBeenCalledWith('gen_ai.usage.total_tokens', 12);
    // All five attributes, always: an absent one drops the span from any query grouping on the
    // complete set, which reads as "no cached tokens" rather than "this handler didn't say".
    expect(modelSpan?.setAttribute).toHaveBeenCalledWith('gen_ai.usage.cache_read.input_tokens', 0);
    expect(modelSpan?.setAttribute).toHaveBeenCalledWith('gen_ai.usage.cache_creation.input_tokens', 0);
  });

  describe('content capture resolves at run time', () => {
    // `configure` is process-wide; shutdown() restores the built-in default and clears its lock.
    afterEach(() => shutdown());

    const run = async (handler: ProviderHandler = createOpenAIMessagesHandler()) => {
      mockResponsesCreate.mockResolvedValue(mockFinalResponse('answer'));
      await handler(baseConfig as any, 'question');
      return JSON.stringify(mockSpan.setAttribute.mock.calls);
    };

    it('captures content when nothing sets it', async () => {
      expect(await run()).toContain('question');
    });

    it('captures nothing with an explicit false', async () => {
      expect(await run(createOpenAIMessagesHandler({ captureContent: false }))).not.toContain('question');
    });

    it('captures nothing when configure turns the default off', async () => {
      configure({ options: { captureContent: false } });
      expect(await run()).not.toContain('question');
    });

    it('reads configure when the handler runs, not when it is built', async () => {
      const handler = createOpenAIMessagesHandler();
      configure({ options: { captureContent: false } });
      expect(await run(handler)).not.toContain('question');
    });

    it('captures content with an explicit true when configure turns the default off', async () => {
      configure({ options: { captureContent: false } });
      expect(await run(createOpenAIMessagesHandler({ captureContent: true }))).toContain('question');
    });

    /** The handler `openaiMessages` built for its `config()` call. */
    const wrapperHandler = async (options: { captureContent?: boolean }): Promise<ProviderHandler> => {
      const { openaiMessages } = await import('../handler.js');
      const { configInternal } = await import('@launchdarkly/ai-server');
      await openaiMessages('flag', 'hello', { kind: 'user', key: 'u' }, options);
      return vi.mocked(configInternal).mock.calls.at(-1)?.[0].handler as ProviderHandler;
    };

    it('lets an explicit false on openaiMessages beat a configured true', async () => {
      configure({ options: { captureContent: true } });
      const handler = await wrapperHandler({ captureContent: false });
      expect(handler.captureContent).toBe(false);
      expect(await run(handler)).not.toContain('question');
    });

    it('forwards an omitted openaiMessages option as unset, so it follows configure', async () => {
      const handler = await wrapperHandler({});
      expect(handler.captureContent).toBe(true);
      configure({ options: { captureContent: false } });
      expect(handler.captureContent).toBe(false);
      expect(await run(handler)).not.toContain('question');
    });
  });

  it('puts prompt and completion on span attributes when capture is enabled', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse('answer'));
    await createOpenAIMessagesHandler({ captureContent: true })(baseConfig as any, 'question');

    // Attributes, not events: OTEP 4430 deprecated event-recorded content and LaunchDarkly's
    // readers parse only attributes.
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('gen_ai.prompt.1.content', 'question');
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('gen_ai.completion.0.content', 'answer');
    expect(mockSpan.addEvent).toHaveBeenCalledWith('gen_ai.content.prompt', expect.anything());
  });

  it('sets OK status and ends span on success', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    await createOpenAIMessagesHandler()(baseConfig as any, 'q');
    expect(mockSpan.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    expect(mockSpan.end).toHaveBeenCalled();
  });

  // ── 1.6 Span hierarchy (invoke_agent → chat → execute_tool) ──────────────────

  it('emits one chat child span per model turn under the invoke_agent root', async () => {
    mockResponsesCreate
      .mockResolvedValueOnce(mockToolCallResponse('myTool', { x: 1 }))
      .mockResolvedValueOnce(mockFinalResponse('done', 3, 4));

    const config = {
      ...baseConfig,
      tools: { myTool: { name: 'myTool', type: 'function' as const, parameters: {} } },
    };
    await createOpenAIMessagesHandler()(config as any, 'q', { myTool: vi.fn().mockReturnValue('r') });

    const chats = modelSpans();
    expect(chats).toHaveLength(2);
    expect(chats.every(({ span }) => span.end.mock.calls.length === 1)).toBe(true);
    // `{operation} {request.model}`, per the semantic conventions for an inference span.
    expect(chats.every(({ name }) => name === `chat ${baseConfig.model.name}`)).toBe(true);
  });

  it('emits an execute_tool child span per tool call, keyed by call id', async () => {
    mockResponsesCreate
      .mockResolvedValueOnce(mockToolCallResponse('myTool', { x: 1 }))
      .mockResolvedValueOnce(mockFinalResponse('done', 3, 4));

    const config = {
      ...baseConfig,
      tools: { myTool: { name: 'myTool', type: 'function' as const, parameters: {} } },
    };
    await createOpenAIMessagesHandler()(config as any, 'q', { myTool: vi.fn().mockReturnValue('r') });

    const toolSpan = mockChildSpans.find(({ name }) => name === 'execute_tool myTool')?.span;
    expect(toolSpan?.setAttribute).toHaveBeenCalledWith('gen_ai.operation.name', 'execute_tool');
    expect(toolSpan?.setAttribute).toHaveBeenCalledWith('gen_ai.tool.name', 'myTool');
    expect(toolSpan?.setAttribute).toHaveBeenCalledWith('gen_ai.tool.call.id', 'call_1');
    expect(toolSpan?.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    expect(toolSpan?.end).toHaveBeenCalledOnce();
  });

  it('reports OpenAI cached tokens as cache_read without adding them to the input total', async () => {
    mockResponsesCreate.mockResolvedValue({
      ...mockFinalResponse('hi', 50, 5),
      // OpenAI already includes cached tokens inside input_tokens; cached is a subset, not additive.
      usage: { input_tokens: 50, output_tokens: 5, input_tokens_details: { cached_tokens: 30 } },
    });

    await createOpenAIMessagesHandler()(baseConfig as any, 'q');

    const modelSpan = latestModelSpan();
    expect(modelSpan?.setAttribute).toHaveBeenCalledWith('gen_ai.usage.input_tokens', 50);
    expect(modelSpan?.setAttribute).toHaveBeenCalledWith('gen_ai.usage.output_tokens', 5);
    expect(modelSpan?.setAttribute).toHaveBeenCalledWith('gen_ai.usage.total_tokens', 55);
    expect(modelSpan?.setAttribute).toHaveBeenCalledWith('gen_ai.usage.cache_read.input_tokens', 30);
    // OpenAI has no cache-creation concept; still emitted, as 0, so the set is always complete.
    expect(modelSpan?.setAttribute).toHaveBeenCalledWith('gen_ai.usage.cache_creation.input_tokens', 0);
  });

  it('returns cache reads split out of the inclusive input', async () => {
    mockResponsesCreate.mockResolvedValue({
      ...mockFinalResponse('hi', 50, 5),
      usage: { input_tokens: 50, output_tokens: 5, input_tokens_details: { cached_tokens: 30 } },
    });

    const result = await createOpenAIMessagesHandler()(baseConfig, 'q');

    expect(result.usage).toEqual({
      input_tokens: 20,
      output_tokens: 5,
      cache_read_input_tokens: 30,
      cache_creation_input_tokens: 0,
    });
  });

  it('fails the chat span when the provider call throws', async () => {
    const err = new Error('provider down');
    mockResponsesCreate.mockRejectedValueOnce(err);

    await expect(createOpenAIMessagesHandler()(baseConfig as any, 'q')).rejects.toThrow('provider down');

    const modelSpan = latestModelSpan();
    expect(modelSpan?.recordException).toHaveBeenCalledWith(err);
    expect(modelSpan?.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'provider down' });
    expect(modelSpan?.end).toHaveBeenCalledOnce();
  });

  it('fails the execute_tool span when a tool handler throws', async () => {
    const err = new Error('tool boom');
    mockResponsesCreate.mockResolvedValueOnce(mockToolCallResponse('myTool', {}));

    const config = {
      ...baseConfig,
      tools: { myTool: { name: 'myTool', type: 'function' as const, parameters: {} } },
    };
    await expect(
      createOpenAIMessagesHandler()(config as any, 'q', { myTool: vi.fn().mockRejectedValue(err) }),
    ).rejects.toThrow('tool boom');

    const toolSpan = mockChildSpans.find(({ name }) => name === 'execute_tool myTool')?.span;
    expect(toolSpan?.recordException).toHaveBeenCalledWith(err);
    expect(toolSpan?.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'tool boom' });
    expect(toolSpan?.end).toHaveBeenCalledOnce();
  });

  // ── 1.5 LaunchDarkly config-association span attributes ──────────────────────

  const ldFixture = {
    __ld: {
      configKey: 'test-config',
      variationKey: 'variation-a',
      runId: 'run-123',
      version: 1,
      modelName: 'test-model',
      providerName: 'TestProvider',
    },
  };

  it('sets launchdarkly.operation.type, config.key, variation.key, and run.id when __ld is in variables', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    await createOpenAIMessagesHandler()(baseConfig as any, 'q', {}, ldFixture);
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.operation.type', 'gen_ai');
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.config.key', 'test-config');
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.variation.key', 'variation-a');
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.run.id', 'run-123');
  });

  it('does not set launchdarkly.graph.key when graphKey is absent in __ld', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    await createOpenAIMessagesHandler()(baseConfig as any, 'q', {}, ldFixture);
    const graphKeyCalls = mockSpan.setAttribute.mock.calls.filter((c: any[]) => c[0] === 'launchdarkly.graph.key');
    expect(graphKeyCalls).toHaveLength(0);
  });

  it('sets launchdarkly.graph.key when graphKey is present in __ld', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const vars = { __ld: { ...ldFixture.__ld, graphKey: 'my-graph' } };
    await createOpenAIMessagesHandler()(baseConfig as any, 'q', {}, vars);
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.graph.key', 'my-graph');
  });

  it('sets launchdarkly.operation.type in the streaming path when __ld is in variables', async () => {
    const streamFinalResp = {
      id: 'resp-ld',
      model: 'gpt-4o',
      usage: { input_tokens: 1, output_tokens: 1 },
      output: [],
      output_text: 'hi',
    };
    async function* deltaGen() {
      yield { type: 'response.output_text.delta', delta: 'hi' };
    }
    const streamMock = {
      [Symbol.asyncIterator]: () => deltaGen()[Symbol.asyncIterator](),
      finalResponse: vi.fn().mockResolvedValue(streamFinalResp),
    };
    mockResponsesStream.mockReturnValue(streamMock);
    const handler = createOpenAIMessagesHandler();
    const streamFn = handler.stream as NonNullable<typeof handler.stream>;
    const events: any[] = [];
    for await (const e of streamFn(baseConfig as any, 'q', {}, ldFixture)) {
      events.push(e);
    }
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.operation.type', 'gen_ai');
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.config.key', 'test-config');
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.variation.key', 'variation-a');
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.run.id', 'run-123');
    expect(mockSpan.addEvent).toHaveBeenCalledWith(
      'feature_flag',
      expect.objectContaining({ 'feature_flag.key': 'test-config' }),
    );
  });

  // The `feature_flag` span event is how the AI Config Monitoring tab locates a trace
  // (events.name = feature_flag AND events.attributes.feature_flag.key = <configKey>). It has to be
  // on the root, because the root is what that query finds. Dropping it, or emitting it on a child
  // instead, silently detaches every trace from its AI Config with nothing else failing.

  it('emits the feature_flag correlation event on the root span', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    await createOpenAIMessagesHandler()(baseConfig as any, 'q', {}, ldFixture);
    expect(mockSpan.addEvent).toHaveBeenCalledWith(
      'feature_flag',
      expect.objectContaining({ 'feature_flag.key': 'test-config', 'feature_flag.provider.name': 'LaunchDarkly' }),
    );
  });

  it('does not emit the feature_flag event on child spans', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    await createOpenAIMessagesHandler()(baseConfig as any, 'q', {}, ldFixture);
    const childEvents = mockChildSpans.flatMap(({ span }) => span.addEvent.mock.calls.map((c: unknown[]) => c[0]));
    expect(childEvents).not.toContain('feature_flag');
  });

  // ── 1.6 Error handling ──────────────────────────────────────────────────────

  it('records exception, sets ERROR status, ends span, and re-throws', async () => {
    const err = new Error('OpenAI down');
    mockResponsesCreate.mockRejectedValue(err);
    await expect(createOpenAIMessagesHandler()(baseConfig as any, 'q')).rejects.toThrow('OpenAI down');
    expect(mockSpan.recordException).toHaveBeenCalledWith(err);
    expect(mockSpan.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'OpenAI down' });
    expect(mockSpan.end).toHaveBeenCalled();
  });

  // ── 1.7 Convenience export ──────────────────────────────────────────────────

  it('openaiMessages calls config() with the correct handler', async () => {
    const { openaiMessages } = await import('../handler.js');
    const { configInternal: config } = await import('@launchdarkly/ai-server');

    const ctx = { kind: 'user' as const, key: 'u' };
    await openaiMessages('flag', 'hello', ctx, {} as any);
    expect(config).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'flag',
        handler: expect.objectContaining({ providesFor: ['OpenAI', 'messages'] }),
      }),
    );
  });

  it('openaiMessages passes userInput and context to .invoke()', async () => {
    const { openaiMessages } = await import('../handler.js');
    const { configInternal: config } = await import('@launchdarkly/ai-server');
    const mockInvoke = vi.fn().mockResolvedValue({ response: 'ok', usage: {} });
    (config as any).mockReturnValue({ invoke: mockInvoke });

    const ctx = { kind: 'user' as const, key: 'u2' };
    await openaiMessages('flag2', 'my input', ctx, {} as any);
    expect(mockInvoke).toHaveBeenCalledWith('my input', ctx, undefined);
  });

  // ── 1.8 Streaming ────────────────────────────────────────────────────────────

  function makeResponseStreamMock(events: any[], finalResponse: any) {
    const asyncIterable = (async function* () {
      for (const e of events) yield e;
    })();
    return {
      [Symbol.asyncIterator]: () => asyncIterable[Symbol.asyncIterator](),
      finalResponse: vi.fn().mockResolvedValue(finalResponse),
    };
  }

  async function collectStream<T>(gen: AsyncGenerator<T>): Promise<T[]> {
    const out: T[] = [];
    for await (const e of gen) out.push(e);
    return out;
  }

  const baseFinalResponse = {
    id: 'resp-1',
    model: 'gpt-4o',
    usage: { input_tokens: 10, output_tokens: 5 },
    output: [],
    output_text: 'Hello world',
  };

  it('handler.stream is defined', () => {
    const handler = createOpenAIMessagesHandler();
    expect(typeof handler.stream).toBe('function');
  });

  it('forwards allowlisted model.parameters fields to the streaming provider call', async () => {
    mockResponsesStream.mockReturnValue(
      makeResponseStreamMock([{ type: 'response.output_text.delta', delta: 'hi' }], baseFinalResponse),
    );
    const config = {
      ...baseConfig,
      model: { ...baseConfig.model, parameters: { temperature: 0.4, top_p: 0.9, max_output_tokens: 256 } },
    };
    await collectStream(createOpenAIMessagesHandler().stream?.(config as any, 'q', {}, {}));
    const call = mockResponsesStream.mock.calls[0][0];
    expect(call.temperature).toBe(0.4);
    expect(call.top_p).toBe(0.9);
    expect(call.max_output_tokens).toBe(256);
  });

  it('the streaming call is unchanged from today when model.parameters is absent', async () => {
    mockResponsesStream.mockReturnValue(
      makeResponseStreamMock([{ type: 'response.output_text.delta', delta: 'hi' }], baseFinalResponse),
    );
    await collectStream(createOpenAIMessagesHandler().stream?.(baseConfig as any, 'q', {}, {}));
    const call = mockResponsesStream.mock.calls[0][0];
    expect(call).toEqual({ model: 'gpt-4o', input: expect.any(Array) });
  });

  it('handler.stream returns an async iterable', () => {
    mockResponsesStream.mockReturnValue(
      makeResponseStreamMock([{ type: 'response.output_text.delta', delta: 'hi' }], baseFinalResponse),
    );
    const result = createOpenAIMessagesHandler().stream?.(baseConfig as any, 'q', {}, {});
    expect(result[Symbol.asyncIterator]).toBeDefined();
  });

  it('yields chunk events for each text delta', async () => {
    const streamEvents = [
      { type: 'response.output_text.delta', delta: 'Hello' },
      { type: 'response.output_text.delta', delta: ' world' },
    ];
    mockResponsesStream.mockReturnValue(makeResponseStreamMock(streamEvents, baseFinalResponse));
    const handler = createOpenAIMessagesHandler();
    const events = await collectStream(handler.stream?.(baseConfig as any, 'q', {}, {}));
    const chunks = events.filter((e: any) => e.type === 'chunk');
    expect(chunks).toEqual([
      { type: 'chunk', text: 'Hello' },
      { type: 'chunk', text: ' world' },
    ]);
  });

  it('yields a done event as the last event with correct usage', async () => {
    const streamEvents = [{ type: 'response.output_text.delta', delta: 'Hi' }];
    const finalResp = { ...baseFinalResponse, usage: { input_tokens: 3, output_tokens: 7 } };
    mockResponsesStream.mockReturnValue(makeResponseStreamMock(streamEvents, finalResp));
    const handler = createOpenAIMessagesHandler();
    const events = await collectStream(handler.stream?.(baseConfig as any, 'q', {}, {}));
    const done = events.at(-1) as any;
    expect(done.type).toBe('done');
    expect(done.usage).toMatchObject({ input_tokens: 3, output_tokens: 7 });
  });

  it('yields exactly one done event', async () => {
    mockResponsesStream.mockReturnValue(
      makeResponseStreamMock([{ type: 'response.output_text.delta', delta: 'hi' }], baseFinalResponse),
    );
    const events = await collectStream(createOpenAIMessagesHandler().stream?.(baseConfig as any, 'q', {}, {}));
    expect(events.filter((e: any) => e.type === 'done')).toHaveLength(1);
  });

  it('all chunks appear before the done event', async () => {
    mockResponsesStream.mockReturnValue(
      makeResponseStreamMock(
        [
          { type: 'response.output_text.delta', delta: 'A' },
          { type: 'response.output_text.delta', delta: 'B' },
        ],
        baseFinalResponse,
      ),
    );
    const events = await collectStream(createOpenAIMessagesHandler().stream?.(baseConfig as any, 'q', {}, {}));
    const doneIdx = events.findIndex((e: any) => e.type === 'done');
    const chunkAfterDone = events.slice(doneIdx + 1).some((e: any) => e.type === 'chunk');
    expect(chunkAfterDone).toBe(false);
  });

  it('done event output equals concatenated chunk text', async () => {
    mockResponsesStream.mockReturnValue(
      makeResponseStreamMock(
        [
          { type: 'response.output_text.delta', delta: 'Hello' },
          { type: 'response.output_text.delta', delta: ' world' },
        ],
        baseFinalResponse,
      ),
    );
    const events = await collectStream(createOpenAIMessagesHandler().stream?.(baseConfig as any, 'q', {}, {}));
    const done = events.find((e: any) => e.type === 'done') as any;
    expect(done.output).toBe('Hello world');
  });

  it('opens a streaming root span named "invoke_agent"', async () => {
    mockResponsesStream.mockReturnValue(
      makeResponseStreamMock([{ type: 'response.output_text.delta', delta: 'hi' }], baseFinalResponse),
    );
    const { trace } = await import('@opentelemetry/api');
    const tracer = trace.getTracer('');
    await collectStream(createOpenAIMessagesHandler().stream?.(baseConfig as any, 'q', {}, {}));
    expect(tracer.startSpan).toHaveBeenCalledWith('invoke_agent');
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('gen_ai.operation.name', 'invoke_agent');
  });

  it('yields chunks from all turns and done.output spans pre- and post-tool text', async () => {
    const myTool = vi.fn().mockReturnValue('tool result');

    const toolFinalResponse = {
      id: 'resp-tool',
      model: 'gpt-4o',
      usage: { input_tokens: 5, output_tokens: 2 },
      output: [{ type: 'function_call', name: 'myTool', call_id: 'call_1', arguments: JSON.stringify({ x: 99 }) }],
      output_text: '',
    };
    const postToolFinalResponse = {
      id: 'resp-2',
      model: 'gpt-4o',
      usage: { input_tokens: 3, output_tokens: 4 },
      output: [],
      output_text: ' after',
    };

    mockResponsesStream
      .mockReturnValueOnce(
        makeResponseStreamMock([{ type: 'response.output_text.delta', delta: 'before' }], toolFinalResponse),
      )
      .mockReturnValueOnce(
        makeResponseStreamMock([{ type: 'response.output_text.delta', delta: ' after' }], postToolFinalResponse),
      );

    const config = {
      ...baseConfig,
      tools: { myTool: { name: 'myTool', type: 'function' as const, parameters: {} } },
    };
    const events = await collectStream(createOpenAIMessagesHandler().stream?.(config as any, 'q', { myTool }, {}));
    const chunks = events.filter((e: any) => e.type === 'chunk').map((e: any) => e.text);
    expect(chunks).toEqual(['before', ' after']);
    expect(myTool).toHaveBeenCalledWith({ x: 99 });
    const done = events.find((e: any) => e.type === 'done') as any;
    expect(done.output).toBe('before after');
  });

  it('sets span attributes and puts content on attributes when enabled', async () => {
    mockResponsesStream.mockReturnValue(
      makeResponseStreamMock([{ type: 'response.output_text.delta', delta: 'hi' }], baseFinalResponse),
    );
    await collectStream(createOpenAIMessagesHandler({ captureContent: true }).stream?.(baseConfig as any, 'q', {}, {}));
    const modelSpan = latestModelSpan();
    expect(modelSpan?.setAttribute).toHaveBeenCalledWith('gen_ai.system', 'openai');
    expect(modelSpan?.setAttribute).toHaveBeenCalledWith('gen_ai.request.model', 'gpt-4o');
    expect(modelSpan?.setAttribute).toHaveBeenCalledWith('gen_ai.response.model', baseFinalResponse.model);
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('gen_ai.prompt.1.content', 'q');
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('gen_ai.completion.0.content', 'hi');
    expect(mockSpan.addEvent).toHaveBeenCalledWith('gen_ai.content.completion', expect.anything());
    expect(mockSpan.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    expect(mockSpan.end).toHaveBeenCalled();
  });

  it('records exception on provider stream error', async () => {
    const err = new Error('stream error');
    mockResponsesStream.mockImplementation(() => {
      throw err;
    });
    await expect(collectStream(createOpenAIMessagesHandler().stream?.(baseConfig as any, 'q', {}, {}))).rejects.toThrow(
      'stream error',
    );
    expect(mockSpan.recordException).toHaveBeenCalledWith(err);
    expect(mockSpan.setStatus).toHaveBeenCalledWith(expect.objectContaining({ code: SpanStatusCode.ERROR }));
    expect(mockSpan.end).toHaveBeenCalled();
  });

  it('throws and records error when streaming encounters an unregistered tool', async () => {
    const toolFinalResponse = {
      id: 'resp-tool',
      model: 'gpt-4o',
      usage: { input_tokens: 2, output_tokens: 1 },
      output: [{ type: 'function_call', name: 'unknownTool', call_id: 'c1', arguments: '{}' }],
      output_text: '',
    };
    mockResponsesStream.mockReturnValue(makeResponseStreamMock([], toolFinalResponse));
    const config = {
      ...baseConfig,
      tools: { unknownTool: { name: 'unknownTool', type: 'function' as const, parameters: {} } },
    };
    await expect(collectStream(createOpenAIMessagesHandler().stream?.(config as any, 'q', {}, {}))).rejects.toThrow(
      /unknownTool/,
    );
    expect(mockSpan.recordException).toHaveBeenCalled();
    expect(mockSpan.setStatus).toHaveBeenCalledWith(expect.objectContaining({ code: SpanStatusCode.ERROR }));
    expect(mockSpan.end).toHaveBeenCalled();
  });

  it('rejects inherited callable names during streaming', async () => {
    const toolFinalResponse = {
      id: 'resp-tool',
      model: 'gpt-4o',
      usage: { input_tokens: 2, output_tokens: 1 },
      output: [{ type: 'function_call', name: 'constructor', call_id: 'c1', arguments: '{}' }],
      output_text: '',
    };
    mockResponsesStream.mockReturnValue(makeResponseStreamMock([], toolFinalResponse));
    const config = {
      ...baseConfig,
      tools: { constructor: { name: 'constructor', type: 'function' as const, parameters: {} } },
    };

    await expect(collectStream(createOpenAIMessagesHandler().stream?.(config as any, 'q', {}, {}))).rejects.toThrow(
      /constructor/,
    );
    expect(mockResponsesStream.mock.calls[0][0].tools ?? []).toHaveLength(0);
  });

  it('rejects an excluded registered tool during streaming', async () => {
    const dangerous = vi.fn();
    const toolFinalResponse = {
      id: 'resp-tool',
      model: 'gpt-4o',
      usage: { input_tokens: 2, output_tokens: 1 },
      output: [{ type: 'function_call', name: 'dangerous', call_id: 'c1', arguments: '{}' }],
      output_text: '',
    };
    mockResponsesStream.mockReturnValue(makeResponseStreamMock([], toolFinalResponse));
    const config = {
      ...baseConfig,
      tools: { safe: { name: 'safe', type: 'function' as const, parameters: {} } },
    };

    await expect(
      collectStream(createOpenAIMessagesHandler().stream?.(config as any, 'q', { safe: vi.fn(), dangerous }, {})),
    ).rejects.toThrow(/dangerous/);
    expect(dangerous).not.toHaveBeenCalled();
    expect(mockResponsesStream).toHaveBeenCalledOnce();
  });

  it('rejects a returned tool during streaming when the active config has no tools', async () => {
    const dangerous = vi.fn();
    const toolFinalResponse = {
      id: 'resp-tool',
      model: 'gpt-4o',
      usage: { input_tokens: 2, output_tokens: 1 },
      output: [{ type: 'function_call', name: 'dangerous', call_id: 'c1', arguments: '{}' }],
      output_text: '',
    };
    mockResponsesStream.mockReturnValue(makeResponseStreamMock([], toolFinalResponse));

    await expect(
      collectStream(createOpenAIMessagesHandler().stream?.(baseConfig as any, 'q', { dangerous }, {})),
    ).rejects.toThrow(/dangerous/);
    expect(dangerous).not.toHaveBeenCalled();
    expect(mockResponsesStream).toHaveBeenCalledOnce();
  });

  it('throws and records error when tool handler rejects during streaming', async () => {
    const err = new Error('tool boom');
    const toolFinalResponse = {
      id: 'resp-tool',
      model: 'gpt-4o',
      usage: { input_tokens: 2, output_tokens: 1 },
      output: [{ type: 'function_call', name: 'myTool', call_id: 'c1', arguments: '{}' }],
      output_text: '',
    };
    mockResponsesStream.mockReturnValue(makeResponseStreamMock([], toolFinalResponse));
    const config = { ...baseConfig, tools: { myTool: { name: 'myTool', type: 'function' as const, parameters: {} } } };
    const brokenTool = vi.fn().mockRejectedValue(err);
    await expect(
      collectStream(createOpenAIMessagesHandler().stream?.(config as any, 'q', { myTool: brokenTool }, {})),
    ).rejects.toThrow('tool boom');
    expect(mockSpan.recordException).toHaveBeenCalledWith(err);
    expect(mockSpan.setStatus).toHaveBeenCalledWith(expect.objectContaining({ code: SpanStatusCode.ERROR }));
    expect(mockSpan.end).toHaveBeenCalled();
  });

  // ── History ──────────────────────────────────────────────────────────────────

  const sampleHistory = [
    { role: 'user' as const, content: 'What is feature flagging?' },
    { role: 'assistant' as const, content: 'Feature flagging is a technique...' },
  ];

  it('history messages are inserted between config messages and userInput', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const config = {
      model: { name: 'gpt-4o' },
      provider: { name: 'OpenAI' },
      messages: [
        { role: 'system', content: 'Be concise.' },
        { role: 'user', content: 'Previous question' },
        { role: 'assistant', content: 'Previous answer' },
      ],
    };
    await createOpenAIMessagesHandler()(config as any, 'new question', {}, {}, sampleHistory);
    const { input } = mockResponsesCreate.mock.calls[0][0];
    expect(input[0]).toMatchObject({ role: 'system', content: 'Be concise.' });
    expect(input[1]).toMatchObject({ role: 'user', content: 'Previous question' });
    expect(input[2]).toMatchObject({ role: 'assistant', content: 'Previous answer' });
    expect(input[3]).toMatchObject({ role: 'user', content: 'What is feature flagging?' });
    expect(input[4]).toMatchObject({ role: 'assistant', content: 'Feature flagging is a technique...' });
    expect(input.at(-1)).toMatchObject({ role: 'user', content: 'new question' });
  });

  it('history with instructions path — history messages appear before userInput', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    await createOpenAIMessagesHandler()(baseConfig as any, 'follow up', {}, {}, sampleHistory);
    const { input } = mockResponsesCreate.mock.calls[0][0];
    expect(input[0]).toMatchObject({ role: 'system', content: 'You are helpful.' });
    expect(input[1]).toMatchObject({ role: 'user', content: 'What is feature flagging?' });
    expect(input[2]).toMatchObject({ role: 'assistant', content: 'Feature flagging is a technique...' });
    expect(input.at(-1)).toMatchObject({ role: 'user', content: 'follow up' });
  });

  it('empty history is treated like no history', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    await createOpenAIMessagesHandler()(baseConfig as any, 'hi', {}, {}, []);
    const withEmpty = mockResponsesCreate.mock.calls[0][0].input;

    mockResponsesCreate.mockClear();
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    await createOpenAIMessagesHandler()(baseConfig as any, 'hi');
    const without = mockResponsesCreate.mock.calls[0][0].input;

    expect(withEmpty).toEqual(without);
  });

  it('system role messages in history are included as-is by OpenAI handler', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const historyWithSystem = [
      { role: 'user' as const, content: 'Hello' },
      { role: 'system' as const, content: 'System in history' },
      { role: 'assistant' as const, content: 'Hi there' },
    ];
    await createOpenAIMessagesHandler()(baseConfig as any, 'follow up', {}, {}, historyWithSystem);
    const { input } = mockResponsesCreate.mock.calls[0][0];
    const contents = input.map((m: any) => m.content);
    expect(contents).toContain('Hello');
    expect(contents).toContain('Hi there');
  });

  it('multimodal image history content blocks are preserved on the wire', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const imageHistory = [
      {
        role: 'user' as const,
        content: [
          { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png', data: 'abc123' } },
          { type: 'text' as const, text: 'What is in this image?' },
        ],
      },
    ];
    await createOpenAIMessagesHandler()(baseConfig as any, '', {}, {}, imageHistory);
    const { input } = mockResponsesCreate.mock.calls[0][0];
    const serialized = JSON.stringify(input);
    expect(serialized).toMatch(/input_image|image/);
    expect(serialized).toContain('abc123');
    expect(input.filter((m: { role: string }) => m.role === 'user')).toHaveLength(1);
  });

  // An `input_image` part carries a full base64 data URL, which can run to megabytes. The span
  // notes it instead, as the agent handlers do; the wire payload is untouched.

  const base64ImageHistory = [
    {
      role: 'user' as const,
      content: [
        { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png', data: 'BASE64PAYLOAD' } },
        { type: 'text' as const, text: 'What is in this image?' },
      ],
    },
  ];

  function capturedInputMessages() {
    const written = mockSpan.setAttribute.mock.calls.find((c: unknown[]) => c[0] === 'gen_ai.input.messages')?.[1];
    return JSON.parse(String(written)) as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
  }

  it('captures an image turn as a compact [image] part, not the base64 payload', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    await createOpenAIMessagesHandler({ captureContent: true })(baseConfig as any, '', {}, {}, base64ImageHistory);

    const captured = capturedInputMessages();
    const parts = captured.at(-1)?.parts ?? [];
    expect(parts).toEqual([
      { type: 'text', content: '[image]' },
      { type: 'text', content: 'What is in this image?' },
    ]);
    expect(JSON.stringify(captured)).not.toContain('BASE64PAYLOAD');
  });

  it('still sends the image data URL to the provider when the span notes it', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    await createOpenAIMessagesHandler({ captureContent: true })(baseConfig as any, '', {}, {}, base64ImageHistory);

    const { input } = mockResponsesCreate.mock.calls[0][0];
    expect(JSON.stringify(input)).toContain('BASE64PAYLOAD');
  });

  it('captures a string turn as plain text, unchanged', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    await createOpenAIMessagesHandler({ captureContent: true })(baseConfig as any, 'just text', {}, {});

    expect(capturedInputMessages().at(-1)?.parts).toEqual([{ type: 'text', content: 'just text' }]);
  });
});

// ── Token accumulation across multiple tool turns (blocking) ─────────────────

describe('createOpenAIMessagesHandler — token accumulation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of Object.keys(mockSpan)) {
      (mockSpan as any)[key].mockReset?.();
    }
  });

  it('sums usage tokens across all tool turns in the blocking handler', async () => {
    const toolFn = vi.fn().mockReturnValue('res');
    // Turn 1: tool call (5 input, 2 output)
    mockResponsesCreate
      .mockResolvedValueOnce(mockToolCallResponse('myTool', {})) // 5 + 2
      .mockResolvedValueOnce(mockFinalResponse('done', 3, 4)); // 3 + 4

    const config = {
      ...baseConfig,
      tools: { myTool: { name: 'myTool', type: 'function' as const, parameters: {} } },
    };
    const result = await createOpenAIMessagesHandler()(config as any, 'q', { myTool: toolFn });
    expect(result.usage).toMatchObject({ input_tokens: 8, output_tokens: 6 });
  });
});

// ── outputFormat — first-class (Responses API text.format) ────────────────────

describe('createOpenAIMessagesHandler — outputFormat', () => {
  const outputFormat = { type: 'object', properties: { answer: { type: 'string' } } };

  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of Object.keys(mockSpan)) {
      (mockSpan as any)[key].mockReset?.();
    }
  });

  it('passes text.format with json_schema when outputFormat is set', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const config = { ...baseConfig, outputFormat };
    await createOpenAIMessagesHandler()(config as any, 'hello');
    const call = mockResponsesCreate.mock.calls[0][0];
    expect(call.text).toEqual({
      format: { type: 'json_schema', name: 'output', schema: outputFormat, strict: false },
    });
  });

  it('does not pass a text argument when outputFormat is absent', async () => {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    await createOpenAIMessagesHandler()(baseConfig as any, 'hello');
    const call = mockResponsesCreate.mock.calls[0][0];
    expect(call.text).toBeUndefined();
  });
});

// ── MAX_STEPS cap ─────────────────────────────────────────────────────────────

describe('createOpenAIMessagesHandler — MAX_STEPS cap', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of Object.keys(mockSpan)) {
      (mockSpan as any)[key].mockReset?.();
    }
  });

  it('throws after MAX_STEPS (10) consecutive tool-call responses in invoke', async () => {
    const toolFn = vi.fn().mockReturnValue('result');
    mockResponsesCreate
      .mockResolvedValueOnce(mockToolCallResponse('myTool'))
      .mockResolvedValueOnce(mockToolCallResponse('myTool'))
      .mockResolvedValueOnce(mockToolCallResponse('myTool'))
      .mockResolvedValueOnce(mockToolCallResponse('myTool'))
      .mockResolvedValueOnce(mockToolCallResponse('myTool'))
      .mockResolvedValueOnce(mockToolCallResponse('myTool'))
      .mockResolvedValueOnce(mockToolCallResponse('myTool'))
      .mockResolvedValueOnce(mockToolCallResponse('myTool'))
      .mockResolvedValueOnce(mockToolCallResponse('myTool'))
      .mockResolvedValueOnce(mockToolCallResponse('myTool'))
      .mockResolvedValueOnce(mockToolCallResponse('myTool'));

    const cfg = { ...baseConfig, tools: { myTool: { name: 'myTool', type: 'function' as const, parameters: {} } } };
    await expect(createOpenAIMessagesHandler()(cfg as any, 'q', { myTool: toolFn })).rejects.toThrow(
      /maximum number of steps/,
    );
  });

  it('does not throw when exactly MAX_STEPS tool calls are followed by a final response in invoke', async () => {
    const toolFn = vi.fn().mockReturnValue('result');
    mockResponsesCreate
      .mockResolvedValueOnce(mockToolCallResponse('myTool'))
      .mockResolvedValueOnce(mockToolCallResponse('myTool'))
      .mockResolvedValueOnce(mockToolCallResponse('myTool'))
      .mockResolvedValueOnce(mockToolCallResponse('myTool'))
      .mockResolvedValueOnce(mockToolCallResponse('myTool'))
      .mockResolvedValueOnce(mockToolCallResponse('myTool'))
      .mockResolvedValueOnce(mockToolCallResponse('myTool'))
      .mockResolvedValueOnce(mockToolCallResponse('myTool'))
      .mockResolvedValueOnce(mockToolCallResponse('myTool'))
      .mockResolvedValueOnce(mockToolCallResponse('myTool'))
      .mockResolvedValueOnce(mockFinalResponse('Done'));

    const cfg = { ...baseConfig, tools: { myTool: { name: 'myTool', type: 'function' as const, parameters: {} } } };
    const result = await createOpenAIMessagesHandler()(cfg as any, 'q', { myTool: toolFn });
    expect(result.output).toBe('Done');
  });

  it('throws after MAX_STEPS (10) consecutive tool-call responses in stream', async () => {
    const toolFn = vi.fn().mockReturnValue('result');
    function makeToolStream() {
      return {
        [Symbol.asyncIterator]: () => (async function* () {})()[Symbol.asyncIterator](),
        finalResponse: vi.fn().mockResolvedValue({
          id: 'resp_tool',
          usage: { input_tokens: 1, output_tokens: 1 },
          output: [{ type: 'function_call', name: 'myTool', call_id: 'c1', arguments: '{}' }],
          output_text: '',
        }),
      };
    }
    mockResponsesStream
      .mockReturnValueOnce(makeToolStream())
      .mockReturnValueOnce(makeToolStream())
      .mockReturnValueOnce(makeToolStream())
      .mockReturnValueOnce(makeToolStream())
      .mockReturnValueOnce(makeToolStream())
      .mockReturnValueOnce(makeToolStream())
      .mockReturnValueOnce(makeToolStream())
      .mockReturnValueOnce(makeToolStream())
      .mockReturnValueOnce(makeToolStream())
      .mockReturnValueOnce(makeToolStream())
      .mockReturnValueOnce(makeToolStream());

    const cfg = { ...baseConfig, tools: { myTool: { name: 'myTool', type: 'function' as const, parameters: {} } } };
    const collectStream = async (gen: AsyncGenerator<any>) => {
      const out: any[] = [];
      for await (const e of gen) out.push(e);
      return out;
    };
    await expect(
      collectStream(createOpenAIMessagesHandler().stream?.(cfg as any, 'q', { myTool: toolFn }, {})),
    ).rejects.toThrow(/maximum number of steps/);
  });
});

describe('createOpenAIMessagesHandler — cross-SDK allowlist', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockChildSpans.length = 0;
  });

  // Every key on the OpenAI Messages list, each with a well-formed value. `max_tool_calls` is on
  // the list but not on ResponseCreateParamsBase in the installed openai package, so it is not
  // forwarded; `max_tokens` and `max_completion_tokens` land as `max_output_tokens`.
  const CANONICAL_PARAMETERS = {
    max_completion_tokens: 200,
    max_output_tokens: 300,
    max_tokens: 100,
    parallel_tool_calls: false,
    prompt_cache_key: 'k',
    reasoning: { effort: 'low', summary: 'auto' },
    service_tier: 'flex',
    temperature: 0.4,
    tool_choice: 'auto',
    top_logprobs: 2,
    top_p: 0.9,
  };
  const EXPECTED_FORWARDED_KEYS = [
    'max_output_tokens',
    'parallel_tool_calls',
    'prompt_cache_key',
    'reasoning',
    'service_tier',
    'temperature',
    'tool_choice',
    'top_logprobs',
    'top_p',
  ];
  const HANDLER_OWNED_KEYS = ['input', 'model', 'previous_response_id', 'text', 'tools'];
  const REMOVED = {
    context_management: [{ type: 'compaction' }],
    include: ['reasoning.encrypted_content'],
    instructions: 'x',
    max_tool_calls: 3,
    metadata: { a: 'b' },
    moderation: { mode: 'strict' },
    prompt_cache_retention: '24h',
    safety_identifier: 's',
    store: true,
    truncation: 'auto',
    user: 'u',
    made_up_key: 1,
  };

  const forwardedKeys = (call: Record<string, unknown>) =>
    Object.keys(call)
      .filter((key) => !HANDLER_OWNED_KEYS.includes(key) && call[key] !== undefined)
      .sort();

  async function invokeCall(parameters: Record<string, unknown>) {
    mockResponsesCreate.mockResolvedValue(mockFinalResponse());
    const cfg = { ...baseConfig, model: { ...baseConfig.model, parameters } };
    await createOpenAIMessagesHandler()(cfg as any, 'q');
    return mockResponsesCreate.mock.calls[0][0];
  }

  async function streamCall(parameters: Record<string, unknown>) {
    const asyncIterable = (async function* () {})();
    mockResponsesStream.mockReturnValue({
      [Symbol.asyncIterator]: () => asyncIterable[Symbol.asyncIterator](),
      finalResponse: vi.fn().mockResolvedValue({
        id: 'resp-1',
        model: 'gpt-4o',
        usage: { input_tokens: 1, output_tokens: 1 },
        output: [],
        output_text: 'hi',
      }),
    });
    const cfg = { ...baseConfig, model: { ...baseConfig.model, parameters } };
    for await (const _e of createOpenAIMessagesHandler().stream?.(cfg as any, 'q', {}, {}) ?? []) {
      // drain
    }
    return mockResponsesStream.mock.calls[0][0];
  }

  it('invoke forwards exactly the canonical keys', async () => {
    const call = await invokeCall({ ...CANONICAL_PARAMETERS, ...REMOVED });
    expect(forwardedKeys(call)).toEqual(EXPECTED_FORWARDED_KEYS);
    expect(call.max_output_tokens).toBe(300);
    expect(call.reasoning).toEqual({ effort: 'low', summary: 'auto' });
  });

  it('stream forwards exactly the canonical keys, the same as invoke', async () => {
    const streamed = await streamCall({ ...CANONICAL_PARAMETERS, ...REMOVED });
    vi.clearAllMocks();
    const invoked = await invokeCall({ ...CANONICAL_PARAMETERS, ...REMOVED });
    expect(forwardedKeys(streamed)).toEqual(EXPECTED_FORWARDED_KEYS);
    const pick = (call: Record<string, unknown>) =>
      Object.fromEntries(EXPECTED_FORWARDED_KEYS.map((key) => [key, call[key]]));
    expect(pick(streamed)).toEqual(pick(invoked));
  });

  it('reasoning keeps only effort and summary', async () => {
    const call = await invokeCall({ reasoning: { effort: 'high', summary: 'auto', generate_summary: 'x', extra: 1 } });
    expect(call.reasoning).toEqual({ effort: 'high', summary: 'auto' });
  });

  it.each([
    ['reasoning', 'high'],
    ['reasoning', { other: 1 }],
    ['reasoning', ['high']],
    ['tool_choice', 42],
    ['tool_choice', { name: 'f' }],
  ])('drops a malformed %s (%j) on invoke and stream', async (key, value) => {
    const invoked = await invokeCall({ [key]: value });
    expect(invoked).not.toHaveProperty(key);
    vi.clearAllMocks();
    const streamed = await streamCall({ [key]: value });
    expect(streamed).not.toHaveProperty(key);
  });
});
