import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const aiMocks = vi.hoisted(() => ({
  generateText: vi.fn(),
  streamText: vi.fn(),
  tool: vi.fn(({ execute, ...definition }: any) => ({ ...definition, execute })),
  jsonSchema: vi.fn((schema: unknown) => ({ schema })),
  outputObject: vi.fn((options: unknown) => ({ kind: 'object', ...((options as object) ?? {}) })),
  stepCountIs: vi.fn((steps: number) => ({ type: 'step-count', steps })),
}));

vi.mock('ai', () => ({
  generateText: aiMocks.generateText,
  streamText: aiMocks.streamText,
  tool: aiMocks.tool,
  jsonSchema: aiMocks.jsonSchema,
  Output: { object: aiMocks.outputObject },
  stepCountIs: aiMocks.stepCountIs,
}));

const serverMocks = vi.hoisted(() => ({
  config: vi.fn(),
}));

vi.mock('@launchdarkly/ai-server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@launchdarkly/ai-server')>();
  return { ...actual, configInternal: serverMocks.config };
});

const spanMocks = vi.hoisted(() => {
  const makeSpan = () => ({
    addEvent: vi.fn(),
    end: vi.fn(),
    recordException: vi.fn(),
    setAttribute: vi.fn(),
    setStatus: vi.fn(),
  });
  return {
    children: [] as Array<{ name: string; span: ReturnType<typeof makeSpan> }>,
    makeSpan,
    root: makeSpan(),
    startActiveSpan: vi.fn(),
    startSpan: vi.fn(),
  };
});

vi.mock('@opentelemetry/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@opentelemetry/api')>();
  return {
    ...actual,
    trace: {
      ...actual.trace,
      getTracer: vi.fn(() => ({
        startActiveSpan: spanMocks.startActiveSpan.mockImplementation((_name: string, fn: Function) =>
          fn(spanMocks.root),
        ),
        startSpan: spanMocks.startSpan.mockImplementation((name: string) => {
          if (name === 'invoke_agent') return spanMocks.root;
          const span = spanMocks.makeSpan();
          spanMocks.children.push({ name, span });
          return span;
        }),
      })),
    },
  };
});

import { configure, NATIVE_TOOL_KEY, NativeTool, type ProviderHandler, shutdown } from '@launchdarkly/ai-server';
import { createVercelMessagesHandler, vercelMessages } from '../handler.js';

const baseConfig = {
  model: {
    name: 'anthropic/claude-sonnet-4',
    parameters: { temperature: 0.2 },
  },
  provider: { name: 'Anthropic' },
  instructions: 'Be helpful.',
};

function generation(text = 'answer', inputTokens = 4, outputTokens = 2) {
  return {
    text,
    usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
    steps: [{ usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens } }],
  };
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const events: T[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

describe('createVercelMessagesHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    spanMocks.children.length = 0;
    aiMocks.generateText.mockResolvedValue(generation());
    serverMocks.config.mockReturnValue({ invoke: vi.fn().mockResolvedValue({ response: 'ok', usage: {} }) });
  });

  describe('content capture resolves at run time', () => {
    // `configure` is process-wide; shutdown() restores the built-in default and clears its lock.
    afterEach(() => shutdown());

    const run = async (handler: ProviderHandler = createVercelMessagesHandler()) => {
      await handler(baseConfig as any, 'question');
      return JSON.stringify(spanMocks.root.setAttribute.mock.calls);
    };

    it('captures content when nothing sets it', async () => {
      expect(await run()).toContain('question');
    });

    it('captures nothing with an explicit false', async () => {
      expect(await run(createVercelMessagesHandler({ captureContent: false }))).not.toContain('question');
    });

    it('captures nothing when configure turns the default off', async () => {
      configure({ options: { captureContent: false } });
      expect(await run()).not.toContain('question');
    });

    it('reads configure when the handler runs, not when it is built', async () => {
      const handler = createVercelMessagesHandler();
      configure({ options: { captureContent: false } });
      expect(await run(handler)).not.toContain('question');
    });

    it('captures content with an explicit true when configure turns the default off', async () => {
      configure({ options: { captureContent: false } });
      expect(await run(createVercelMessagesHandler({ captureContent: true }))).toContain('question');
    });
  });

  it('advertises wildcard messages metadata', () => {
    expect(createVercelMessagesHandler().providesFor).toEqual(['*', 'messages']);
  });

  it('passes a provider-qualified model id unchanged to generateText', async () => {
    await createVercelMessagesHandler()(baseConfig as any, 'hello');
    expect(aiMocks.generateText).toHaveBeenCalledWith(expect.objectContaining({ model: 'anthropic/claude-sonnet-4' }));
  });

  it('builds a Gateway creator/model id from the evaluated provider', async () => {
    await createVercelMessagesHandler()(
      { ...baseConfig, model: { name: 'grok-4.5' }, provider: { name: 'xAI' } } as any,
      'hello',
    );
    expect(aiMocks.generateText).toHaveBeenCalledWith(expect.objectContaining({ model: 'spacexai/grok-4.5' }));
  });

  it('converts an LD dotted creator prefix without rewriting model version dots', async () => {
    await createVercelMessagesHandler()(
      { ...baseConfig, model: { name: 'openai.gpt-5.6-sol' }, provider: { name: 'OpenAI' } } as any,
      'hello',
    );
    expect(aiMocks.generateText).toHaveBeenCalledWith(expect.objectContaining({ model: 'openai/gpt-5.6-sol' }));
  });

  describe('Bedrock model.region', () => {
    const bedrockConfig = (region?: string) => ({
      ...baseConfig,
      provider: { name: 'Bedrock' },
      model: { name: 'eu.anthropic.claude-sonnet-4-5-20250929-v1:0', ...(region ? { region } : {}) },
    });
    const pinned = { gateway: { inferenceRegion: { providers: { bedrock: { scope: 'zone', geoRegion: 'eu' } } } } };

    it('sends the Gateway id and a Bedrock-scoped inferenceRegion to generateText', async () => {
      await createVercelMessagesHandler()(bedrockConfig('eu') as any, 'hello');
      expect(aiMocks.generateText).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'anthropic/claude-sonnet-4-5-20250929', providerOptions: pinned }),
      );
    });

    it('sends the same inferenceRegion to streamText', async () => {
      aiMocks.streamText.mockReturnValue({
        textStream: (async function* () {
          yield 'ok';
        })(),
        usage: Promise.resolve({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
      });
      await collect(
        createVercelMessagesHandler().stream?.(bedrockConfig('eu') as any, 'q', {}, {}) as AsyncIterable<any>,
      );
      expect(aiMocks.streamText).toHaveBeenCalledWith(expect.objectContaining({ providerOptions: pinned }));
    });

    it('sends no providerOptions without a region', async () => {
      await createVercelMessagesHandler()(bedrockConfig() as any, 'hello');
      expect(aiMocks.generateText.mock.calls[0][0]).not.toHaveProperty('providerOptions');
    });

    it('fails the run, and its spans, for a region the Gateway cannot express', async () => {
      await expect(createVercelMessagesHandler()(bedrockConfig('apac') as any, 'hello')).rejects.toThrow(
        'Bedrock model.region "apac" has no Vercel AI Gateway inference region',
      );
      expect(aiMocks.generateText).not.toHaveBeenCalled();
      expect(spanMocks.root.setStatus).toHaveBeenCalledWith(expect.objectContaining({ code: 2 }));
    });

    it('cannot be replaced by providerOptions in model.parameters', async () => {
      const config = bedrockConfig('us');
      await createVercelMessagesHandler()(
        {
          ...config,
          model: {
            ...config.model,
            parameters: { providerOptions: { gateway: { inferenceRegion: { scope: 'global' } } } },
          },
        } as any,
        'hello',
      );
      expect(aiMocks.generateText.mock.calls[0][0].providerOptions).toEqual({
        gateway: { inferenceRegion: { providers: { bedrock: { scope: 'zone', geoRegion: 'us' } } } },
      });
    });
  });

  it('uses a supplied model instance instead of resolving a gateway model', async () => {
    const model = { specificationVersion: 'v3', provider: 'test', modelId: 'injected' };
    await createVercelMessagesHandler({ model } as any)(baseConfig as any, 'hello');
    expect(aiMocks.generateText).toHaveBeenCalledWith(expect.objectContaining({ model }));
  });

  it('calls an async model factory once per invocation with evaluated config', async () => {
    const model = { modelId: 'factory-model' };
    const modelFactory = vi.fn().mockResolvedValue(model);
    const handler = createVercelMessagesHandler({ modelFactory } as any);
    await handler(baseConfig as any, 'one');
    await handler({ ...baseConfig, model: { name: 'gateway/alias' } } as any, 'two');
    expect(modelFactory).toHaveBeenCalledTimes(2);
    expect(modelFactory).toHaveBeenNthCalledWith(1, baseConfig);
    expect(aiMocks.generateText).toHaveBeenLastCalledWith(expect.objectContaining({ model }));
  });

  it('keeps injected model sources scoped to each handler instance', async () => {
    const first = { modelId: 'first' };
    const second = { modelId: 'second' };
    await createVercelMessagesHandler({ model: first } as any)(baseConfig as any, 'one');
    await createVercelMessagesHandler({ model: second } as any)(baseConfig as any, 'two');
    expect(aiMocks.generateText).toHaveBeenNthCalledWith(1, expect.objectContaining({ model: first }));
    expect(aiMocks.generateText).toHaveBeenNthCalledWith(2, expect.objectContaining({ model: second }));
  });

  it('forwards generation parameters while stripping handler-owned fields and casing variants', async () => {
    const owned = {
      model: 'override',
      messages: ['override'],
      prompt: 'override',
      system: 'override',
      tools: { override: true },
      stream: true,
      output: 'override',
      outputFormat: {},
      output_format: {},
      stopWhen: 'override',
      stop_when: 'override',
      maxSteps: 999,
      max_steps: 999,
      apiKey: 'secret',
      api_key: 'secret',
      baseURL: 'https://wrong.invalid',
      base_url: 'https://wrong.invalid',
    };
    await createVercelMessagesHandler()(
      { ...baseConfig, model: { ...baseConfig.model, parameters: { temperature: 0.7, topP: 0.9, ...owned } } } as any,
      'hello',
    );
    const request = aiMocks.generateText.mock.calls[0][0];
    expect(request).toMatchObject({ temperature: 0.7, topP: 0.9, model: baseConfig.model.name });
    // Stable generateText transport fields must still exist, but flag parameters cannot replace
    // the handler-owned values.
    expect(request.messages).toEqual([{ role: 'user', content: 'hello' }]);
    expect(request.system).toBe('Be helpful.');
    expect(request).not.toHaveProperty('apiKey');
    expect(request).not.toHaveProperty('api_key');
    expect(request).not.toHaveProperty('baseURL');
    expect(request).not.toHaveProperty('base_url');
    expect(request).not.toHaveProperty('maxSteps');
    expect(request).not.toHaveProperty('max_steps');
    expect(request).not.toHaveProperty('outputFormat');
    expect(request).not.toHaveProperty('output_format');
  });

  it('maps snake_case model.parameters onto the AI SDK call settings generateText reads', async () => {
    const parameters = {
      max_tokens: 256,
      top_p: 0.9,
      top_k: 40,
      presence_penalty: 0.1,
      frequency_penalty: 0.2,
      stop_sequences: ['END'],
      seed: 7,
      reasoning_effort: 'low',
      tool_choice: 'auto',
    };
    await createVercelMessagesHandler()({ ...baseConfig, model: { ...baseConfig.model, parameters } } as any, 'hello');
    const request = aiMocks.generateText.mock.calls[0][0];
    expect(request).toMatchObject({
      maxOutputTokens: 256,
      topP: 0.9,
      topK: 40,
      presencePenalty: 0.1,
      frequencyPenalty: 0.2,
      stopSequences: ['END'],
      seed: 7,
      reasoning: 'low',
      toolChoice: 'auto',
    });
    for (const key of Object.keys(parameters).filter((k) => k.includes('_'))) {
      expect(request).not.toHaveProperty(key);
    }
    expect(request).not.toHaveProperty('maxTokens');
    expect(request).not.toHaveProperty('reasoningEffort');
  });

  it('maps model.parameters onto streamText the same way', async () => {
    aiMocks.streamText.mockReturnValue({
      textStream: (async function* () {
        yield 'ok';
      })(),
      usage: Promise.resolve({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
    });
    const parameters = { max_tokens: 64, top_p: 0.5, abort_signal: 'bad', stream: false };
    await collect(
      createVercelMessagesHandler().stream?.(
        { ...baseConfig, model: { ...baseConfig.model, parameters } } as any,
        'q',
        {},
        {},
      ) as AsyncIterable<any>,
    );
    const request = aiMocks.streamText.mock.calls[0][0];
    expect(request).toMatchObject({ maxOutputTokens: 64, topP: 0.5 });
    expect(request).not.toHaveProperty('max_tokens');
    expect(request).not.toHaveProperty('abortSignal');
    expect(request).not.toHaveProperty('stream');
  });

  it('resolves the token-limit spellings to maxOutputTokens, explicit max_output_tokens first', async () => {
    const run = async (parameters: Record<string, unknown>) => {
      aiMocks.generateText.mockClear();
      await createVercelMessagesHandler()({ ...baseConfig, model: { ...baseConfig.model, parameters } } as any, 'q');
      return aiMocks.generateText.mock.calls[0][0].maxOutputTokens;
    };
    expect(await run({ max_tokens: 1, max_completion_tokens: 2, max_output_tokens: 3 })).toBe(3);
    expect(await run({ max_tokens: 1, max_completion_tokens: 2 })).toBe(2);
    expect(await run({ max_tokens: 1 })).toBe(1);
    // Both spellings of one key set: snake_case wins, as in every other handler.
    expect(await run({ maxOutputTokens: 9, max_tokens: 1 })).toBe(1);
    expect(await run({ maxOutputTokens: 9 })).toBe(9);
  });

  it('prefers an explicit reasoning over reasoning_effort', async () => {
    await createVercelMessagesHandler()(
      {
        ...baseConfig,
        model: { ...baseConfig.model, parameters: { reasoning: 'high', reasoning_effort: 'low' } },
      } as any,
      'q',
    );
    expect(aiMocks.generateText.mock.calls[0][0].reasoning).toBe('high');
  });

  it('does not forward keys that are not AI SDK call settings', async () => {
    const parameters = {
      temperature: 0.3,
      allowSystemInMessages: true,
      allow_system_in_messages: true,
      experimental_telemetry: { isEnabled: true },
      unknown_setting: 1,
      abortSignal: 'bad',
    };
    await createVercelMessagesHandler()({ ...baseConfig, model: { ...baseConfig.model, parameters } } as any, 'q');
    const request = aiMocks.generateText.mock.calls[0][0];
    expect(request.temperature).toBe(0.3);
    for (const key of [
      'allowSystemInMessages',
      'allow_system_in_messages',
      'experimental_telemetry',
      'experimentalTelemetry',
      'unknown_setting',
      'unknownSetting',
      'abortSignal',
    ]) {
      expect(request).not.toHaveProperty(key);
    }
  });

  it('uses generateText messages rather than a prompt string', async () => {
    await createVercelMessagesHandler()(baseConfig as any, 'hello');
    const request = aiMocks.generateText.mock.calls[0][0];
    expect(request.prompt).toBeUndefined();
    expect(request.messages).toEqual([{ role: 'user', content: 'hello' }]);
    expect(request.system).toBe('Be helpful.');
  });

  it('composes config messages, history, then user input with system history filtered', async () => {
    const config = {
      model: baseConfig.model,
      provider: baseConfig.provider,
      messages: [
        { role: 'system', content: 'System from config' },
        { role: 'user', content: 'Configured question' },
        { role: 'assistant', content: 'Configured answer' },
      ],
    };
    const history = [
      { role: 'system' as const, content: 'Do not forward me' },
      { role: 'user' as const, content: 'Previous question' },
      { role: 'assistant' as const, content: 'Previous answer' },
    ];
    await createVercelMessagesHandler()(config as any, 'Current question', {}, {}, history);
    const request = aiMocks.generateText.mock.calls[0][0];
    expect(request.system).toBe('System from config');
    expect(request.messages).toEqual([
      { role: 'user', content: 'Configured question' },
      { role: 'assistant', content: 'Configured answer' },
      { role: 'user', content: 'Previous question' },
      { role: 'assistant', content: 'Previous answer' },
      { role: 'user', content: 'Current question' },
    ]);
  });

  it('maps base64 and URL image history to native AI SDK file parts', async () => {
    const history = [
      {
        role: 'user' as const,
        content: [
          { type: 'text' as const, text: 'Compare these.' },
          { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png', data: 'YWJj' } },
          { type: 'image' as const, source: { type: 'url' as const, url: 'https://example.com/image.png' } },
        ],
      },
    ];
    await createVercelMessagesHandler()(baseConfig as any, '', {}, {}, history);
    const content = aiMocks.generateText.mock.calls[0][0].messages[0].content;
    expect(content[0]).toEqual({ type: 'text', text: 'Compare these.' });
    expect(content[1]).toMatchObject({ type: 'file', mediaType: 'image/png' });
    expect(content[1].data).toBeInstanceOf(Uint8Array);
    expect(content[2]).toEqual({ type: 'file', data: new URL('https://example.com/image.png'), mediaType: 'image' });
  });

  it('never sends a NativeTool as a function tool, and warns once per tool key', async () => {
    aiMocks.generateText.mockResolvedValue(generation('ok'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const native = new NativeTool(Symbol('web'), 'web_search');
    // The tracking stub core's wrapToolHandlers makes from a NativeTool.
    const stub = Object.assign(() => undefined, { [NATIVE_TOOL_KEY]: native });
    const config = {
      ...baseConfig,
      tools: {
        search: { name: 'search', type: 'function' as const, parameters: { type: 'object' } },
        'native-web': { name: 'native-web', type: 'function' as const, parameters: { type: 'object' } },
      },
    };
    const handler = createVercelMessagesHandler();
    await handler(config as any, 'q', { search: vi.fn(), 'native-web': stub } as any);
    await handler(config as any, 'q', { search: vi.fn(), 'native-web': native } as any);
    expect(aiMocks.generateText.mock.calls.slice(-2).flatMap(([request]: any[]) => Object.keys(request.tools))).toEqual(
      ['search', 'search'],
    );
    expect(warn.mock.calls.filter(([message]) => String(message).includes('"native-web"'))).toHaveLength(1);
    warn.mockRestore();
  });

  it('offers only tools with callable handlers and preserves JSON Schema', async () => {
    const execute = vi.fn().mockResolvedValue('sunny');
    const config = {
      ...baseConfig,
      tools: {
        weather: {
          name: 'weather',
          type: 'function',
          description: 'Get weather',
          parameters: { type: 'object', properties: { city: { type: 'string' } } },
        },
        missing: { name: 'missing', type: 'function', parameters: { type: 'object' } },
      },
    };
    aiMocks.generateText.mockImplementation(async (request: any) => {
      await request.tools.weather.execute({ city: 'Oakland' }, { toolCallId: 'call-1' });
      return generation('sunny');
    });
    await createVercelMessagesHandler()(config as any, 'weather?', { weather: execute });
    const request = aiMocks.generateText.mock.calls[0][0];
    expect(Object.keys(request.tools)).toEqual(['weather']);
    expect(aiMocks.tool).toHaveBeenCalledWith(
      expect.objectContaining({
        description: 'Get weather',
        inputSchema: expect.anything(),
        execute: expect.any(Function),
      }),
    );
    expect(aiMocks.jsonSchema).toHaveBeenCalledWith(config.tools.weather.parameters);
    expect(execute).toHaveBeenCalledWith({ city: 'Oakland' });
    expect(request.stopWhen).toEqual({ type: 'step-count', steps: 10 });
  });

  it.each([
    'invoke',
    'stream',
  ])('never gives the SDK a registered handler the config does not attach (%s)', async (path) => {
    aiMocks.generateText.mockResolvedValue(generation('ok'));
    aiMocks.streamText.mockReturnValue({
      textStream: (async function* () {
        yield 'ok';
      })(),
      usage: Promise.resolve({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
    });
    const config = { ...baseConfig, tools: { safe: { name: 'safe', type: 'function', parameters: {} } } };
    const handlers = { safe: vi.fn(), privileged: vi.fn() };
    const handler = createVercelMessagesHandler();
    if (path === 'invoke') {
      await handler(config as any, 'q', handlers);
    } else {
      await collect(handler.stream?.(config as any, 'q', handlers, {}) as AsyncIterable<any>);
    }
    const request = (path === 'invoke' ? aiMocks.generateText : aiMocks.streamText).mock.calls[0][0];
    expect(Object.keys(request.tools)).toEqual(['safe']);
    expect(handlers.privileged).not.toHaveBeenCalled();
  });

  it('never offers a tool whose name is only an inherited object property', async () => {
    aiMocks.generateText.mockResolvedValue(generation('ok'));
    const config = {
      ...baseConfig,
      tools: { constructor: { name: 'constructor', type: 'function', parameters: { type: 'object' } } },
    };
    await createVercelMessagesHandler()(config as any, 'q', {});
    expect(Object.keys(aiMocks.generateText.mock.calls[0][0].tools ?? {})).not.toContain('constructor');
  });

  it('uses Output.object for blocking structured output and serializes the result', async () => {
    aiMocks.generateText.mockResolvedValue({
      ...generation('', 3, 2),
      output: { answer: 'forty-two' },
    });
    const schema = {
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
      additionalProperties: false,
    };
    const result = await createVercelMessagesHandler()({ ...baseConfig, outputFormat: schema } as any, 'q');
    expect(aiMocks.outputObject).toHaveBeenCalledWith({ schema: { schema } });
    expect(aiMocks.generateText).toHaveBeenCalledWith(expect.objectContaining({ output: expect.anything() }));
    expect(result.output).toBe('{"answer":"forty-two"}');
  });

  it('normalizes the AI Config json_schema descriptor into JSON Schema', async () => {
    const schema = { type: 'json_schema', properties: { answer: { type: 'string' } } };
    await createVercelMessagesHandler()({ ...baseConfig, outputFormat: schema } as any, 'q');
    expect(aiMocks.jsonSchema).toHaveBeenCalledWith({
      ...schema,
      type: 'object',
      required: ['answer'],
      additionalProperties: false,
    });
  });

  it('supplies the required and additionalProperties that strict providers demand', async () => {
    const schema = { type: 'object', properties: { answer: { type: 'string' }, source: { type: 'string' } } };
    await createVercelMessagesHandler()({ ...baseConfig, outputFormat: schema } as any, 'q');
    expect(aiMocks.jsonSchema).toHaveBeenCalledWith({
      ...schema,
      required: ['answer', 'source'],
      additionalProperties: false,
    });
  });

  it('widens a partial required list, which strict providers also reject', async () => {
    const schema = {
      type: 'object',
      properties: { answer: { type: 'string' }, source: { type: 'string' } },
      required: ['answer'],
      additionalProperties: true,
    };
    await createVercelMessagesHandler()({ ...baseConfig, outputFormat: schema } as any, 'q');
    expect(aiMocks.jsonSchema).toHaveBeenCalledWith({
      ...schema,
      required: ['answer', 'source'],
      additionalProperties: false,
    });
  });

  it('returns cache tokens beside the inclusive input', async () => {
    aiMocks.generateText.mockResolvedValue({
      text: 'done',
      usage: {
        inputTokens: 1000,
        outputTokens: 7,
        totalTokens: 1007,
        inputTokenDetails: { cacheReadTokens: 900, cacheWriteTokens: 88 },
      },
    });
    const result = await createVercelMessagesHandler()(baseConfig, 'q');
    expect(result.usage).toEqual({
      input_tokens: 12,
      output_tokens: 7,
      cache_read_input_tokens: 900,
      cache_creation_input_tokens: 88,
      total_tokens: 1007,
    });
    expect(spanMocks.root.setAttribute).toHaveBeenCalledWith('gen_ai.usage.cache_read.input_tokens', 900);
    expect(spanMocks.root.setAttribute).toHaveBeenCalledWith('gen_ai.usage.cache_creation.input_tokens', 88);
  });

  it('normalizes and accumulates usage across model steps', async () => {
    aiMocks.generateText.mockResolvedValue({
      text: 'done',
      usage: { inputTokens: 7, outputTokens: 4, totalTokens: 11 },
      steps: [
        { usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } },
        { usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } },
      ],
    });
    const result = await createVercelMessagesHandler()(baseConfig as any, 'q');
    expect(result.usage).toEqual({ input_tokens: 7, output_tokens: 4, total_tokens: 11 });
  });

  it('uses streamText, forwards deltas, ignores outputFormat, and emits one final done', async () => {
    aiMocks.streamText.mockReturnValue({
      textStream: (async function* () {
        yield 'Hello';
        yield ' world';
      })(),
      usage: Promise.resolve({ inputTokens: 5, outputTokens: 2, totalTokens: 7 }),
    });
    const handler = createVercelMessagesHandler();
    const events = await collect(
      handler.stream?.({ ...baseConfig, outputFormat: { type: 'object' } } as any, 'q', {}, {}) as AsyncIterable<any>,
    );
    expect(aiMocks.streamText).toHaveBeenCalledWith(expect.not.objectContaining({ output: expect.anything() }));
    expect(events).toEqual([
      { type: 'chunk', text: 'Hello' },
      { type: 'chunk', text: ' world' },
      {
        type: 'done',
        output: 'Hello world',
        usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
      },
    ]);
  });

  it('cancels the provider iterator and ends the root span when the consumer exits early', async () => {
    const providerReturn = vi.fn().mockResolvedValue({ done: true });
    const iterator = {
      next: vi
        .fn()
        .mockResolvedValueOnce({ done: false, value: 'first' })
        .mockResolvedValueOnce({ done: false, value: 'must-not-be-consumed' }),
      return: providerReturn,
    };
    aiMocks.streamText.mockReturnValue({
      textStream: { [Symbol.asyncIterator]: () => iterator },
      usage: Promise.resolve({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
    });
    const stream = createVercelMessagesHandler().stream?.(baseConfig as any, 'q', {}, {});
    for await (const event of stream as AsyncIterable<any>) {
      expect(event).toEqual({ type: 'chunk', text: 'first' });
      break;
    }
    expect(providerReturn).toHaveBeenCalledOnce();
    expect(iterator.next).toHaveBeenCalledOnce();
    expect(spanMocks.root.end).toHaveBeenCalledOnce();
  });

  it('closes the root span when stream tool setup fails before the provider call', async () => {
    aiMocks.jsonSchema.mockImplementationOnce(() => {
      throw new Error('bad schema');
    });
    const config = {
      ...baseConfig,
      tools: {
        weather: {
          name: 'weather',
          type: 'function',
          description: 'Get weather',
          parameters: { type: 'object', properties: { city: { type: 'string' } } },
        },
      },
    };
    await expect(
      collect(
        createVercelMessagesHandler().stream?.(config as any, 'q', { weather: () => 'ok' }, {}) as AsyncIterable<any>,
      ),
    ).rejects.toThrow('bad schema');
    expect(spanMocks.root.recordException).toHaveBeenCalledOnce();
    expect(spanMocks.root.end).toHaveBeenCalledOnce();
    expect(aiMocks.streamText).not.toHaveBeenCalled();
  });

  it('uses evaluated provider telemetry while preserving the gateway model id', async () => {
    await createVercelMessagesHandler()(baseConfig as any, 'q');
    const chat = spanMocks.children.find(({ name }) => name === `chat ${baseConfig.model.name}`)?.span;
    expect(chat?.setAttribute).toHaveBeenCalledWith('gen_ai.system', 'anthropic');
    expect(chat?.setAttribute).toHaveBeenCalledWith('gen_ai.provider.name', 'anthropic');
    expect(chat?.setAttribute).toHaveBeenCalledWith('gen_ai.request.model', 'anthropic/claude-sonnet-4');
    expect(aiMocks.generateText.mock.calls[0][0]).not.toHaveProperty('experimental_telemetry');
  });

  it.each([
    ['Bedrock', 'aws.bedrock'],
    ['bedrock', 'aws.bedrock'],
    ['Gemini', 'gcp.gemini'],
    ['Azure', 'azure'],
  ] as const)('writes provider %s as %s on both keys of the root and chat spans', async (providerName, expected) => {
    const cfg = {
      ...baseConfig,
      model: { ...baseConfig.model, name: 'anthropic/claude-sonnet-4' },
      provider: { name: providerName },
    };
    await createVercelMessagesHandler()(cfg as any, 'q');
    const chat = spanMocks.children.find(({ name }) => name === `chat ${cfg.model.name}`)?.span;
    for (const span of [spanMocks.root, chat]) {
      expect(span?.setAttribute).toHaveBeenCalledWith('gen_ai.provider.name', expected);
      expect(span?.setAttribute).toHaveBeenCalledWith('gen_ai.system', expected);
    }
  });

  it('pre-wires the convenience function through config()', async () => {
    const invoke = vi.fn().mockResolvedValue({ response: 'ok', usage: {} });
    serverMocks.config.mockReturnValue({ invoke });
    const context = { kind: 'user', key: 'u1' };
    await vercelMessages('flag-key', 'hello', context as any, {});
    expect(serverMocks.config).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'flag-key',
        handler: expect.objectContaining({ providesFor: ['*', 'messages'] }),
      }),
    );
    expect(invoke).toHaveBeenCalledWith('hello', context, undefined);
  });
});

// `maxRetries` is a per-call AI SDK setting, so it is asserted on the `generateText` / `streamText`
// request rather than on a client.
describe('createVercelMessagesHandler — maxRetries', () => {
  const streamResult = () => ({
    textStream: (async function* () {
      yield 'ok';
    })(),
    usage: Promise.resolve({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    aiMocks.generateText.mockResolvedValue(generation());
    aiMocks.streamText.mockImplementation(streamResult);
  });

  it('passes the value to generateText and streamText', async () => {
    const handler = createVercelMessagesHandler({ maxRetries: 7 });
    await handler(baseConfig as any, 'q');
    await collect(handler.stream?.(baseConfig as any, 'q', {}, {}) as AsyncIterable<any>);
    expect(aiMocks.generateText.mock.calls[0][0].maxRetries).toBe(7);
    expect(aiMocks.streamText.mock.calls[0][0].maxRetries).toBe(7);
  });

  it('keeps the AI SDK default when omitted', async () => {
    const handler = createVercelMessagesHandler();
    await handler(baseConfig as any, 'q');
    await collect(handler.stream?.(baseConfig as any, 'q', {}, {}) as AsyncIterable<any>);
    expect(aiMocks.generateText.mock.calls[0][0]).not.toHaveProperty('maxRetries');
    expect(aiMocks.streamText.mock.calls[0][0]).not.toHaveProperty('maxRetries');
  });

  it('honours an explicit 0 from the caller', async () => {
    await createVercelMessagesHandler({ maxRetries: 0 })(baseConfig as any, 'q');
    expect(aiMocks.generateText.mock.calls[0][0].maxRetries).toBe(0);
  });

  it('cannot be set by model.parameters', async () => {
    const config = {
      ...baseConfig,
      model: { ...baseConfig.model, parameters: { max_retries: 50, maxRetries: 50 } },
    };
    const handler = createVercelMessagesHandler({ maxRetries: 3 });
    await handler(config as any, 'q');
    await collect(handler.stream?.(config as any, 'q', {}, {}) as AsyncIterable<any>);
    expect(aiMocks.generateText.mock.calls[0][0].maxRetries).toBe(3);
    expect(aiMocks.streamText.mock.calls[0][0].maxRetries).toBe(3);
  });

  it('applies to a caller-supplied model, and to the call that runs the tool loop', async () => {
    const model = { modelId: 'mine' } as any;
    const config = {
      ...baseConfig,
      tools: {
        weather: { name: 'weather', type: 'function', parameters: { type: 'object' } },
      },
    };
    await createVercelMessagesHandler({ model, maxRetries: 7 })(config as any, 'q', {
      weather: vi.fn().mockResolvedValue('sunny'),
    });
    const request = aiMocks.generateText.mock.calls[0][0];
    expect(request.model).toBe(model);
    // The AI SDK runs every tool-loop step inside this one call, and applies maxRetries to each.
    expect(request.stopWhen).toEqual({ type: 'step-count', steps: 10 });
    expect(request.maxRetries).toBe(7);
  });

  it('applies to the streamed call that runs the tool loop', async () => {
    const config = {
      ...baseConfig,
      tools: {
        weather: { name: 'weather', type: 'function', parameters: { type: 'object' } },
      },
    };
    const handler = createVercelMessagesHandler({ maxRetries: 7 });
    await collect(
      handler.stream?.(config as any, 'q', { weather: vi.fn().mockResolvedValue('sunny') }, {}) as AsyncIterable<any>,
    );
    const request = aiMocks.streamText.mock.calls[0][0];
    // As with generateText, every tool-loop step runs inside this one call.
    expect(request.stopWhen).toEqual({ type: 'step-count', steps: 10 });
    expect(request.maxRetries).toBe(7);
  });

  it.each([
    null,
    true,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '3',
    -1,
  ])('refuses %s at construction, naming the option', async (value) => {
    expect(() => createVercelMessagesHandler({ maxRetries: value as never })).toThrow(/maxRetries/);
    expect(aiMocks.generateText).not.toHaveBeenCalled();
  });

  it('is forwarded by the convenience export and not passed to config()', async () => {
    const invoke = vi.fn().mockResolvedValue({ response: 'ok', usage: {} });
    serverMocks.config.mockReturnValue({ invoke });
    await vercelMessages('my-flag', 'hello', { kind: 'user', key: 'u' }, { maxRetries: 6 });
    const args = serverMocks.config.mock.calls[0][0];
    expect(args).not.toHaveProperty('maxRetries');
    await args.handler(baseConfig, 'q');
    expect(aiMocks.generateText.mock.calls[0][0].maxRetries).toBe(6);
  });
});
