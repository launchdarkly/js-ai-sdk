import { context, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Unlike `handler.test.ts`, this file mocks neither `@opentelemetry/api` nor the Agents SDK's loop.
 *
 * `handler.test.ts` replaces `Agent` with an EventEmitter-lite and `Runner` with a stub whose `run`
 * returns a canned result, so the tool lifecycle has to be driven by hand and parentage is
 * unobservable (its stubbed `startSpan` discards the `parentContext` argument entirely).
 *
 * Here the real `Agent`, the real `Runner` and the real tool-invocation path run against a real
 * tracer. Only the network seam is faked, and it is installed through the SDK's own
 * `setDefaultModelProvider()` rather than a module mock — no module is mocked in this file at all.
 * The agent loop, the `agent_tool_start`/`agent_tool_end` emissions and the `SpanningModel`
 * interception are therefore all exercised as shipped, which is the point: in this handler the SDK
 * owns the loop and our spans hang off interception seams rather than off blocks we control.
 *
 * The `AsyncLocalStorageContextManager` is not incidental. The non-streaming path derives its parent
 * from `context.active()` inside `startActiveSpan`, which only carries the root span while a context
 * manager is registered — `client/src/lifecycle.ts` registers exactly this one, so this setup
 * mirrors production. Without it the tree silently flattens into unrelated root spans. The streaming
 * path builds its parent with an explicit `trace.setSpan` and is unaffected either way.
 */

process.env.OPENAI_API_KEY ??= 'test-key-not-used';

const responseQueue: unknown[] = [];
const streamQueue: unknown[][] = [];

/**
 * Stands in for the only part of the SDK that would touch the network, and is installed through
 * the SDK's own public `setDefaultModelProvider()` rather than a module mock. That is deliberate:
 * the handler resolves its provider from the SDK default precisely so a user's custom provider is
 * honoured, and installing the fake the same way a user would is what pins that behaviour.
 */
const fakeModelProvider = {
  async getModel() {
    return {
      getResponse: async () => {
        const next = responseQueue.shift();
        if (next === undefined) throw new Error('fake model: response queue is empty');
        if (next instanceof Error) throw next;
        return next;
      },
      getStreamedResponse: async function* () {
        const events = streamQueue.shift();
        if (events === undefined) throw new Error('fake model: stream queue is empty');
        for (const event of events) yield event;
      },
    };
  },
} as never;

import { setDefaultModelProvider, setTracingDisabled, Usage } from '@openai/agents';
import { createOpenAIAgentsHandler } from '../handler.js';

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
const contextManager = new AsyncLocalStorageContextManager();

const baseConfig = {
  model: { name: 'gpt-4o' },
  provider: { name: 'OpenAI' },
  instructions: 'You are helpful.',
};

const toolConfig = {
  ...baseConfig,
  tools: {
    search: {
      name: 'search',
      type: 'function' as const,
      description: 'Search',
      parameters: {
        type: 'object',
        properties: { q: { type: 'string' } },
        required: ['q'],
        additionalProperties: false,
      },
    },
  },
};

const usage = () => new Usage({ requests: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15 });

const messageItem = (text: string) => ({
  id: 'msg_1',
  type: 'message' as const,
  role: 'assistant' as const,
  status: 'completed' as const,
  content: [{ type: 'output_text' as const, text }],
});

const textResponse = (text = 'Hello!') => ({ usage: usage(), output: [messageItem(text)], responseId: 'resp_text' });

const toolCallResponse = () => ({
  usage: usage(),
  output: [
    {
      id: 'fc_1',
      type: 'function_call' as const,
      callId: 'call_1',
      name: 'search',
      arguments: '{"q":"test"}',
      status: 'completed' as const,
    },
  ],
  responseId: 'resp_tool',
});

const collectStream = async (gen: AsyncGenerator<unknown>) => {
  const out: unknown[] = [];
  for await (const e of gen) out.push(e);
  return out;
};

const spans = () => exporter.getFinishedSpans();
const named = (prefix: string) => spans().filter((s) => s.name.startsWith(prefix));
const root = () => spans().find((s) => s.name === 'invoke_agent');

describe('openai-agents span tree against the real Runner', () => {
  beforeAll(() => {
    // The SDK otherwise ships its own traces to OpenAI's backend over the network.
    setTracingDisabled(true);
    setDefaultModelProvider(fakeModelProvider);
    contextManager.enable();
    context.setGlobalContextManager(contextManager);
    trace.setGlobalTracerProvider(provider);
  });

  afterAll(async () => {
    context.disable();
    await provider.shutdown();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    exporter.reset();
    responseQueue.length = 0;
    streamQueue.length = 0;
  });

  it('nests the chat span under the invoke_agent root', async () => {
    responseQueue.push(textResponse());

    await createOpenAIAgentsHandler()(baseConfig as never, 'q');

    const [chat] = named('chat');
    expect(chat).toBeDefined();
    expect(chat.parentSpanContext?.spanId).toBe(root()?.spanContext().spanId);
  });

  it('keeps every chat span of a real multi-turn tool loop a direct child of the root', async () => {
    responseQueue.push(toolCallResponse(), textResponse('Final'));

    const result = await createOpenAIAgentsHandler()(toolConfig as never, 'q', {
      search: vi.fn().mockReturnValue('r'),
    });

    // Proves the Runner really took a second turn rather than stopping at the tool call.
    expect(result.output).toBe('Final');

    const chats = named('chat');
    const rootId = root()?.spanContext().spanId;
    expect(chats).toHaveLength(2);
    // Siblings, not a chain: a chat span nested under the previous chat span would misreport
    // per-turn latency as cumulative.
    expect(chats.map((s) => s.parentSpanContext?.spanId)).toEqual([rootId, rootId]);
  });

  // Neither the Agents SDK's ModelResponse nor the Responses API under it has a per-message finish
  // reason, so the semconv value is derived from the run `status`. `completed` is a run status and
  // not a member of the finish-reason vocabulary; emitting it verbatim is what this used to do.
  it('maps a completed run onto stop', async () => {
    responseQueue.push({ ...textResponse(), providerData: { status: 'completed' } });

    await createOpenAIAgentsHandler()(baseConfig as never, 'q');

    expect(named('chat')[0].attributes['gen_ai.response.finish_reasons']).toEqual(['stop']);
  });

  // The regression this pins: a turn that stopped to call a tool reports `status: 'completed'` too,
  // so passing the status through labelled every span in a tool loop identically. The output items
  // are the only thing that tells the two apart.
  it('reports tool_calls for a turn that stopped to call a tool, not the completed status', async () => {
    responseQueue.push(
      { ...toolCallResponse(), providerData: { status: 'completed' } },
      { ...textResponse('Final'), providerData: { status: 'completed' } },
    );

    await createOpenAIAgentsHandler()(toolConfig as never, 'q', { search: vi.fn().mockReturnValue('r') });

    expect(named('chat').map((s) => s.attributes['gen_ai.response.finish_reasons'])).toEqual([
      ['tool_calls'],
      ['stop'],
    ]);
  });

  it('maps a truncated run onto length and a filtered one onto content_filter', async () => {
    responseQueue.push(
      {
        ...textResponse(),
        providerData: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
      },
      { ...textResponse(), providerData: { status: 'incomplete', incomplete_details: { reason: 'content_filter' } } },
    );

    await createOpenAIAgentsHandler()(baseConfig as never, 'q');
    await createOpenAIAgentsHandler()(baseConfig as never, 'q');

    expect(named('chat').map((s) => s.attributes['gen_ai.response.finish_reasons'])).toEqual([
      ['length'],
      ['content_filter'],
    ]);
  });

  // A turn reporting neither a function call nor a recognised status leaves the attribute off,
  // rather than asserting `stop` for a run whose outcome nothing reported.
  it('omits the finish reason when the response carries no providerData', async () => {
    responseQueue.push(textResponse());

    await createOpenAIAgentsHandler()(baseConfig as never, 'q');

    expect(named('chat')[0].attributes['gen_ai.response.finish_reasons']).toBeUndefined();
  });

  it('reports tool arguments as the object they denote, not the JSON string the SDK carries', async () => {
    // The Agents SDK carries `function_call.arguments` as an opaque JSON string, while every other
    // handler puts a parsed object on a `tool_call` part. Passing the string through left the content
    // carriers encoding it a second time, so this span described the same call differently from an
    // Anthropic one.
    const search = vi.fn().mockReturnValue('r');
    responseQueue.push(toolCallResponse(), textResponse('Final'));

    await createOpenAIAgentsHandler({ captureContent: true })(toolConfig as never, 'q', { search });

    const chat = named('chat').find((c) => String(c.attributes['gen_ai.output.messages'] ?? '').includes('search'));
    const parts = JSON.parse(String(chat?.attributes['gen_ai.output.messages']))[0].parts;
    expect(parts).toEqual([{ type: 'tool_call', id: 'call_1', name: 'search', arguments: { q: 'test' } }]);

    const [tool] = named('execute_tool ');
    expect(tool.attributes['gen_ai.tool.call.arguments']).toBe(JSON.stringify({ q: 'test' }));
  });

  it('keeps malformed tool arguments verbatim rather than dropping them', async () => {
    // A truncated argument string is worth reporting as it arrived. Parsing without a guard would
    // throw inside the telemetry path and take down a run the provider had already billed.
    const search = vi.fn().mockReturnValue('r');
    const broken = toolCallResponse();
    broken.output[0].arguments = '{"q":';
    responseQueue.push(broken, textResponse('Final'));

    const run = createOpenAIAgentsHandler({ captureContent: true })(toolConfig as never, 'q', { search });
    await run.catch(() => undefined);

    const chat = named('chat').find((c) => String(c.attributes['gen_ai.output.messages'] ?? '').includes('search'));
    const parts = JSON.parse(String(chat?.attributes['gen_ai.output.messages']))[0].parts;
    expect(parts).toEqual([{ type: 'tool_call', id: 'call_1', name: 'search', arguments: '{"q":' }]);
  });

  it('nests the SDK-emitted execute_tool span under the root, not under the chat span', async () => {
    const search = vi.fn().mockReturnValue('r');
    responseQueue.push(toolCallResponse(), textResponse('Final'));

    await createOpenAIAgentsHandler()(toolConfig as never, 'q', { search });

    // The span exists because the real Runner invoked the tool and emitted agent_tool_start/end.
    expect(search).toHaveBeenCalledTimes(1);

    const [tool] = named('execute_tool ');
    const chatIds = new Set(named('chat').map((s) => s.spanContext().spanId));
    expect(tool).toBeDefined();
    expect(tool.parentSpanContext?.spanId).toBe(root()?.spanContext().spanId);
    expect(chatIds.has(tool.parentSpanContext?.spanId ?? '')).toBe(false);

    const traceIds = new Set(spans().map((s) => s.spanContext().traceId));
    expect(traceIds.size).toBe(1);
  });

  it('nests the chat span under the root in the streaming path', async () => {
    streamQueue.push([
      {
        type: 'response_done',
        response: {
          id: 'resp_stream',
          usage: { requests: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          output: [messageItem('Hi')],
        },
      },
    ]);

    await collectStream(createOpenAIAgentsHandler().stream?.(baseConfig as never, 'q', {}, {}) as never);

    const [chat] = named('chat');
    expect(chat).toBeDefined();
    expect(chat.parentSpanContext?.spanId).toBe(root()?.spanContext().spanId);
  });

  it('routes through the provider installed with setDefaultModelProvider', async () => {
    // Regression guard: the handler used to hard-code `new OpenAIProvider()`, which silently sent
    // Azure / LiteLLM / Ollama users to api.openai.com. Every other test in this file also depends
    // on the fake provider being reached, so this asserts the mechanism directly.
    const getModel = vi.fn(fakeModelProvider.getModel);
    setDefaultModelProvider({ getModel } as never);
    responseQueue.push(textResponse());

    await createOpenAIAgentsHandler()(baseConfig as never, 'q');

    expect(getModel).toHaveBeenCalled();
    setDefaultModelProvider(fakeModelProvider);
  });

  it('carries the run-level token totals on the invoke_agent root, not only on the children', async () => {
    responseQueue.push(toolCallResponse(), textResponse('Final'));

    await createOpenAIAgentsHandler()(toolConfig as never, 'q', { search: vi.fn().mockReturnValue('r') });

    // The root is the only span carrying `launchdarkly.*` and the `feature_flag` event, so a
    // config-scoped query finds it and nothing else. Totals must be readable there.
    const attrs = root()?.attributes ?? {};
    expect(attrs['gen_ai.usage.input_tokens']).toBe(20); // two turns of 10
    expect(attrs['gen_ai.usage.output_tokens']).toBe(10);
    expect(attrs['gen_ai.usage.total_tokens']).toBe(30);
    expect(attrs['gen_ai.provider.name']).toBe('openai');
  });

  it('ends and parents both spans when the model call throws', async () => {
    responseQueue.push(new Error('provider down'));

    await expect(createOpenAIAgentsHandler()(baseConfig as never, 'q')).rejects.toThrow('provider down');

    // The exporter only receives ended spans, so seeing both proves neither was orphaned.
    const [chat] = named('chat');
    expect(root()).toBeDefined();
    expect(chat?.parentSpanContext?.spanId).toBe(root()?.spanContext().spanId);
  });

  /**
   * The Agents SDK attaches the `RunState` it failed in to its own errors, and that state carries
   * the same `usage` aggregate the success path reads. So a failed run has already told us what it
   * spent, and the root — the only span carrying `launchdarkly.config.key` — must report it.
   *
   * This is not hypothetical: a live run hit `MaxTurnsExceededError` after ten calls and ~155k input
   * tokens, and reported none of them, because the root's usage was written only on success.
   */
  it('reports the run spend the Agents SDK attached to its error on the root', async () => {
    const failure = Object.assign(new Error('Max turns (10) exceeded'), {
      state: { usage: { inputTokens: 155_000, outputTokens: 320 } },
    });
    responseQueue.push(failure);

    await expect(createOpenAIAgentsHandler()(baseConfig as never, 'q')).rejects.toThrow('Max turns (10) exceeded');

    const attrs = root()?.attributes ?? {};
    expect(attrs['gen_ai.usage.input_tokens']).toBe(155_000);
    expect(attrs['gen_ai.usage.output_tokens']).toBe(320);
    expect(attrs['gen_ai.usage.total_tokens']).toBe(155_320);
    expect(root()?.status.code).toBe(2); // still ERROR
  });

  // A tool handler's own error propagates unwrapped and carries no `state`. Zeros would assert the
  // run cost nothing; an absent attribute correctly says "unknown".
  it('writes no token attributes on the root when the error carries no run state', async () => {
    responseQueue.push(new Error('provider down'));

    await expect(createOpenAIAgentsHandler()(baseConfig as never, 'q')).rejects.toThrow('provider down');

    expect(root()?.attributes['gen_ai.usage.input_tokens']).toBeUndefined();
    expect(root()?.attributes['gen_ai.usage.output_tokens']).toBeUndefined();
  });

  it('puts context identity on the invoke_agent root and on no child span', async () => {
    responseQueue.push(toolCallResponse(), textResponse('Final'));

    await createOpenAIAgentsHandler()(
      toolConfig as never,
      'q',
      { search: vi.fn().mockReturnValue('r') },
      {
        __ld: { configKey: 'cfg', variationKey: 'var', runId: 'run-1' },
        ldContext: { kind: 'user', key: 'user-123' },
      },
    );

    const featureFlag = root()?.events.find((event) => event.name === 'feature_flag');
    expect(root()?.attributes['context.contextKeys.user']).toBe('user-123');
    expect(featureFlag?.attributes?.['feature_flag.context.id']).toBe('user-123');
    expect(featureFlag?.attributes?.['feature_flag.contextKeys']).toBe('{"user":"user-123"}');

    expect(named('chat').length).toBeGreaterThan(0);
    expect(named('execute_tool ').length).toBeGreaterThan(0);
    for (const child of spans().filter((span) => span.name !== 'invoke_agent')) {
      expect(child.attributes['context.contextKeys.user']).toBeUndefined();
      expect(child.events.find((event) => event.name === 'feature_flag')).toBeUndefined();
    }
  });

  describe('a failed tool call', () => {
    const twoToolConfig = {
      ...baseConfig,
      tools: {
        okTool: { ...toolConfig.tools.search, name: 'okTool' },
        badTool: { ...toolConfig.tools.search, name: 'badTool' },
      },
    };
    const functionCall = (callId: string, name: string) => ({
      id: `fc_${callId}`,
      type: 'function_call' as const,
      callId,
      name,
      arguments: '{"q":"test"}',
      status: 'completed' as const,
    });
    const toolTurn = (callId: string, name: string) => ({
      usage: usage(),
      output: [functionCall(callId, name)],
      responseId: `resp_${callId}`,
    });

    // A tool failure aborts the run here (`errorFunction: null`), so the succeeding call is in the
    // turn before it.
    it('marks the failing execute_tool span tool_error and leaves the succeeding one clean', async () => {
      responseQueue.push(toolTurn('call_ok', 'okTool'), toolTurn('call_bad', 'badTool'));

      await expect(
        createOpenAIAgentsHandler({ captureContent: true })(twoToolConfig as never, 'q', {
          okTool: vi.fn().mockReturnValue('fine'),
          badTool: vi.fn().mockRejectedValue(new Error('tool broke')),
        }),
      ).rejects.toThrow('tool broke');

      const ok = named('execute_tool okTool')[0];
      const bad = named('execute_tool badTool')[0];
      expect(ok.status.code).toBe(SpanStatusCode.OK);
      expect(ok.attributes['error.type']).toBeUndefined();
      expect(ok.attributes['gen_ai.tool.call.result']).toBe('fine');
      expect(bad.status.code).toBe(SpanStatusCode.ERROR);
      expect(bad.attributes['error.type']).toBe('tool_error');
      expect(bad.attributes['gen_ai.tool.call.result']).toBeUndefined();
      expect(bad.events.map((e) => e.name)).toContain('exception');
    });

    // The real OpenAI and Anthropic SDK abort errors keep `name === 'Error'`; only the class is named.
    class APIUserAbortError extends Error {}
    const sdkAbortShapes = [
      { shape: 'directly', make: () => new APIUserAbortError('Request was aborted.') },
      {
        shape: 'as the cause of an Error',
        make: () => new Error('tool aborted', { cause: new APIUserAbortError('Request was aborted.') }),
      },
    ];

    it.each(
      sdkAbortShapes,
    )('ends a tool call that throws a real-shaped APIUserAbortError $shape ERROR cancelled, not tool_error', async ({
      make,
    }) => {
      responseQueue.push(toolTurn('call_ok', 'okTool'), toolTurn('call_bad', 'badTool'));

      await expect(
        createOpenAIAgentsHandler({ captureContent: true })(twoToolConfig as never, 'q', {
          okTool: vi.fn().mockReturnValue('fine'),
          badTool: vi.fn().mockRejectedValue(make()),
        }),
      ).rejects.toThrow('aborted');

      const bad = named('execute_tool badTool')[0];
      expect(bad.status.code).toBe(SpanStatusCode.ERROR);
      expect(bad.attributes['error.type']).toBe('cancelled');
      expect(bad.attributes['launchdarkly.run.cancelled']).toBe(true);
    });

    it('ends an aborted tool call ERROR cancelled, not tool_error', async () => {
      responseQueue.push(toolTurn('call_ok', 'okTool'), toolTurn('call_bad', 'badTool'));

      await expect(
        createOpenAIAgentsHandler({ captureContent: true })(twoToolConfig as never, 'q', {
          okTool: vi.fn().mockReturnValue('fine'),
          badTool: vi.fn().mockRejectedValue(new DOMException('aborted', 'AbortError')),
        }),
      ).rejects.toThrow('aborted');

      const ok = named('execute_tool okTool')[0];
      const bad = named('execute_tool badTool')[0];
      expect(ok.status.code).toBe(SpanStatusCode.OK);
      expect(ok.attributes['error.type']).toBeUndefined();
      expect(ok.attributes['gen_ai.tool.call.result']).toBe('fine');
      expect(bad.status.code).toBe(SpanStatusCode.ERROR);
      expect(bad.attributes['error.type']).toBe('cancelled');
      expect(bad.attributes['launchdarkly.run.cancelled']).toBe(true);
      expect(bad.attributes['gen_ai.tool.call.result']).toBeUndefined();
      expect(bad.events.map((e) => e.name)).toContain('exception');
    });

    // Parallel calls: the SDK runs them with Promise.all, so one rejection fails the run while the
    // other is still running, and only the handler's failure-path closer ends the open span. The
    // run rejects with the SDK's ToolCallError, which wraps the tool's own error.
    const parallelFailure = async (
      failure: unknown,
      run: (handlers: Record<string, unknown>) => Promise<unknown>,
      beforeThrow?: () => void,
    ) => {
      let slowStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        slowStarted = resolve;
      });
      let releaseSlow!: (value: string) => void;
      const outcome = run({
        okTool: vi.fn(() => {
          slowStarted();
          return new Promise<string>((resolve) => {
            releaseSlow = resolve;
          });
        }),
        badTool: vi.fn(async () => {
          await started;
          beforeThrow?.();
          throw failure;
        }),
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      const error = await outcome;
      releaseSlow('late');
      const [slow] = named('execute_tool okTool');
      const [bad] = named('execute_tool badTool');
      return { error, slow, bad };
    };

    it('marks a sibling tool span still open when a parallel call fails tool_error', async () => {
      responseQueue.push({
        usage: usage(),
        output: [functionCall('call_slow', 'okTool'), functionCall('call_bad', 'badTool')],
        responseId: 'resp_parallel',
      });

      const { error, slow, bad } = await parallelFailure(new Error('tool broke'), (handlers) =>
        createOpenAIAgentsHandler({ captureContent: true })(twoToolConfig as never, 'q', handlers as never),
      );

      expect(String(error)).toContain('tool broke');
      expect(bad.attributes['error.type']).toBe('tool_error');
      expect(slow.status.code).toBe(SpanStatusCode.ERROR);
      expect(slow.attributes['error.type']).toBe('tool_error');
      expect(slow.attributes['gen_ai.tool.call.result']).toBeUndefined();
      expect(slow.events.map((e) => e.name)).toContain('exception');
    });

    it('ends a sibling span open when a parallel call aborts ERROR cancelled, not tool_error', async () => {
      responseQueue.push({
        usage: usage(),
        output: [functionCall('call_slow', 'okTool'), functionCall('call_bad', 'badTool')],
        responseId: 'resp_parallel',
      });

      const { error, slow, bad } = await parallelFailure(new DOMException('aborted', 'AbortError'), (handlers) =>
        createOpenAIAgentsHandler({ captureContent: true })(twoToolConfig as never, 'q', handlers as never),
      );

      expect((error as { name?: string }).name).toBe('ToolCallError');
      expect(bad.status.code).toBe(SpanStatusCode.ERROR);
      expect(bad.attributes['error.type']).toBe('cancelled');
      expect(bad.attributes['launchdarkly.run.cancelled']).toBe(true);
      expect(slow.status.code).toBe(SpanStatusCode.ERROR);
      expect(slow.attributes['error.type']).toBe('cancelled');
      expect(slow.attributes['launchdarkly.run.cancelled']).toBe(true);
      expect(slow.attributes['gen_ai.tool.call.result']).toBeUndefined();
    });

    it.each(
      sdkAbortShapes,
    )('ends a sibling span open, when a parallel call throws a real-shaped APIUserAbortError $shape, cancelled', async ({
      make,
    }) => {
      responseQueue.push({
        usage: usage(),
        output: [functionCall('call_slow', 'okTool'), functionCall('call_bad', 'badTool')],
        responseId: 'resp_parallel',
      });

      const { error, slow, bad } = await parallelFailure(make(), (handlers) =>
        createOpenAIAgentsHandler({ captureContent: true })(twoToolConfig as never, 'q', handlers as never),
      );

      expect((error as { name?: string }).name).toBe('ToolCallError');
      for (const span of [bad, slow]) {
        expect(span.attributes['error.type']).toBe('cancelled');
        expect(span.attributes['launchdarkly.run.cancelled']).toBe(true);
      }
    });

    // The run's signal is the caller's cancellation (a shadow's timeout). Once it has aborted, whatever
    // a tool throws, even a plain Error, is that cancellation; with the signal live it is a tool failure.
    const runSignalCases = [
      { aborted: true, errorType: 'cancelled' },
      { aborted: false, errorType: 'tool_error' },
    ];
    const withRunSignal = () => {
      const controller = new AbortController();
      const variables = { [Symbol.for('@launchdarkly/ai-server:run-report')]: { signal: controller.signal } };
      return { variables, abort: () => controller.abort() };
    };

    it.each(runSignalCases)('ends a plain tool Error $errorType when the run signal aborted is $aborted', async ({
      aborted,
      errorType,
    }) => {
      responseQueue.push(toolTurn('call_ok', 'okTool'), toolTurn('call_bad', 'badTool'));
      const { variables, abort } = withRunSignal();

      await expect(
        createOpenAIAgentsHandler({ captureContent: true })(
          twoToolConfig as never,
          'q',
          {
            okTool: vi.fn().mockReturnValue('fine'),
            badTool: vi.fn(async () => {
              if (aborted) abort();
              throw new Error('tool broke');
            }),
          },
          variables,
        ),
      ).rejects.toThrow();

      const bad = named('execute_tool badTool')[0];
      expect(bad.status.code).toBe(SpanStatusCode.ERROR);
      expect(bad.attributes['error.type']).toBe(errorType);
      expect(bad.attributes['launchdarkly.run.cancelled']).toBe(aborted ? true : undefined);
      expect(bad.attributes['gen_ai.tool.call.result']).toBeUndefined();
      expect(bad.events.map((e) => e.name)).toContain('exception');
    });

    it.each(runSignalCases)('does the same for a sibling span open when the run signal aborted is $aborted', async ({
      aborted,
      errorType,
    }) => {
      responseQueue.push({
        usage: usage(),
        output: [functionCall('call_slow', 'okTool'), functionCall('call_bad', 'badTool')],
        responseId: 'resp_parallel',
      });
      const { variables, abort } = withRunSignal();

      const { slow, bad } = await parallelFailure(
        new Error('tool broke'),
        (handlers) =>
          createOpenAIAgentsHandler({ captureContent: true })(
            twoToolConfig as never,
            'q',
            handlers as never,
            variables,
          ),
        aborted ? abort : undefined,
      );

      for (const span of [bad, slow]) {
        expect(span.status.code).toBe(SpanStatusCode.ERROR);
        expect(span.attributes['error.type']).toBe(errorType);
        expect(span.attributes['launchdarkly.run.cancelled']).toBe(aborted ? true : undefined);
        expect(span.attributes['gen_ai.tool.call.result']).toBeUndefined();
      }
    });

    // The same two cases through the handler's `stream` generator: the real Runner streams the model
    // turn and runs the tool through the real hooks, so the streaming call site's `signal` is what
    // decides the outcome.
    const streamedCalls = (...calls: Array<[callId: string, name: string]>) => [
      { type: 'output_text_delta', delta: 'Hi' },
      {
        type: 'response_done',
        response: {
          id: 'resp_stream',
          usage: { requests: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          output: calls.map(([id, name]) => functionCall(id, name)),
        },
      },
    ];

    it.each(runSignalCases)('does the same on the streaming path with the run signal aborted is $aborted', async ({
      aborted,
      errorType,
    }) => {
      streamQueue.push(streamedCalls(['call_bad', 'badTool']));
      const { variables, abort } = withRunSignal();

      const gen = createOpenAIAgentsHandler({ captureContent: true }).stream?.(
        twoToolConfig as never,
        'q',
        {
          badTool: vi.fn(async () => {
            if (aborted) abort();
            throw new Error('tool broke');
          }),
        },
        variables,
      ) as AsyncGenerator<unknown>;
      await expect(collectStream(gen)).rejects.toThrow();

      const bad = named('execute_tool badTool')[0];
      expect(bad.status.code).toBe(SpanStatusCode.ERROR);
      expect(bad.attributes['error.type']).toBe(errorType);
      expect(bad.attributes['launchdarkly.run.cancelled']).toBe(aborted ? true : undefined);
      expect(bad.attributes['gen_ai.tool.call.result']).toBeUndefined();
      expect(bad.events.map((e) => e.name)).toContain('exception');
    });

    it.each(
      runSignalCases,
    )('does the same for a streamed sibling span open when the run signal aborted is $aborted', async ({
      aborted,
      errorType,
    }) => {
      streamQueue.push(streamedCalls(['call_slow', 'okTool'], ['call_bad', 'badTool']));
      const { variables, abort } = withRunSignal();

      const { slow, bad } = await parallelFailure(
        new Error('tool broke'),
        (handlers) =>
          collectStream(
            createOpenAIAgentsHandler({ captureContent: true }).stream?.(
              twoToolConfig as never,
              'q',
              handlers as never,
              variables,
            ) as AsyncGenerator<unknown>,
          ),
        aborted ? abort : undefined,
      );

      for (const span of [bad, slow]) {
        expect(span.status.code).toBe(SpanStatusCode.ERROR);
        expect(span.attributes['error.type']).toBe(errorType);
        expect(span.attributes['launchdarkly.run.cancelled']).toBe(aborted ? true : undefined);
        expect(span.attributes['gen_ai.tool.call.result']).toBeUndefined();
      }
    });

    // Abandonment is the consumer's choice, not a tool failure. The Runner enqueues stream events
    // without waiting for the reader, so the tool starts while the first chunk is still unread.
    it('ends a tool span open at abandonment ERROR cancelled and marked abandoned', async () => {
      let toolStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        toolStarted = resolve;
      });
      let releaseTool!: () => void;
      const released = new Promise<void>((resolve) => {
        releaseTool = resolve;
      });
      streamQueue.push([
        { type: 'output_text_delta', delta: 'Hi' },
        {
          type: 'response_done',
          response: {
            id: 'resp_stream',
            usage: { requests: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            output: [functionCall('call_slow', 'okTool')],
          },
        },
      ]);

      const gen = createOpenAIAgentsHandler({ captureContent: true }).stream?.(
        twoToolConfig as never,
        'q',
        {
          okTool: async () => {
            toolStarted();
            await released;
            return 'late';
          },
        },
        {},
      ) as AsyncGenerator<unknown>;
      for await (const _event of gen) {
        await started;
        break;
      }
      releaseTool();

      const [tool] = named('execute_tool okTool');
      expect(tool.status.code).toBe(SpanStatusCode.ERROR);
      expect(tool.attributes['launchdarkly.stream.abandoned']).toBe(true);
      expect(tool.attributes['error.type']).toBe('cancelled');
      expect(tool.attributes['launchdarkly.run.cancelled']).toBe(true);
    });
  });
});
