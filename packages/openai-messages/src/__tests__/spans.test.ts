import { context, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Unlike `handler.test.ts`, this file does not mock `@opentelemetry/api`.
 *
 * `handler.test.ts` stubs `startActiveSpan` as `(_name, fn) => fn(mockSpan)` and stubs `startSpan`
 * so that it ignores its `parentContext` argument entirely. Parentage is therefore unobservable
 * there: deleting every `parentContext` argument from the handler would not fail one assertion.
 *
 * Here a real `BasicTracerProvider` exports real spans, so the assertions are about the shape of
 * the emitted tree — which is what LaunchDarkly's AI Config Monitoring reads.
 *
 * The `AsyncLocalStorageContextManager` below is not incidental. The non-streaming path derives its
 * parent from `context.active()` inside `startActiveSpan`, which only carries the root span while a
 * context manager is registered — `client/src/lifecycle.ts` registers exactly this one, so this
 * setup mirrors production. Without it the tree silently flattens into unrelated root spans. The
 * streaming path builds its parent with an explicit `trace.setSpan` and is unaffected either way.
 */

const { mockResponsesCreate, mockResponsesStream } = vi.hoisted(() => ({
  mockResponsesCreate: vi.fn(),
  mockResponsesStream: vi.fn(),
}));

vi.mock('openai', () => ({
  default: class {
    responses = { create: mockResponsesCreate, stream: mockResponsesStream };
  },
}));

import { createOpenAIMessagesHandler } from '../handler.js';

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
  tools: { myTool: { name: 'myTool', type: 'function' as const, parameters: {} } },
};

const finalResponse = (text = 'Hello!') => ({
  id: 'resp_final',
  model: 'gpt-4o',
  output: [],
  output_text: text,
  usage: { input_tokens: 10, output_tokens: 5 },
});

const toolCallResponse = () => ({
  id: 'resp_tool',
  model: 'gpt-4o',
  output: [{ type: 'function_call', name: 'myTool', call_id: 'call_1', arguments: '{"q":"test"}' }],
  output_text: '',
  usage: { input_tokens: 5, output_tokens: 2 },
});

const makeStreamMock = (events: unknown[], finalResp: unknown) => ({
  [Symbol.asyncIterator]: async function* () {
    for (const e of events) yield e;
  },
  finalResponse: vi.fn().mockResolvedValue(finalResp),
});

const collectStream = async (gen: AsyncGenerator<unknown>) => {
  const out: unknown[] = [];
  for await (const e of gen) out.push(e);
  return out;
};

const spans = () => exporter.getFinishedSpans();
const named = (prefix: string) => spans().filter((s) => s.name.startsWith(prefix));
const root = () => spans().find((s) => s.name === 'invoke_agent');

describe('openai-messages span tree against a real tracer', () => {
  beforeAll(() => {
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
  });

  it('nests the chat span under the invoke_agent root', async () => {
    mockResponsesCreate.mockResolvedValue(finalResponse());

    await createOpenAIMessagesHandler()(baseConfig as never, 'q');

    const [chat] = named('chat');
    expect(chat).toBeDefined();
    expect(chat.parentSpanContext?.spanId).toBe(root()?.spanContext().spanId);
  });

  it('keeps every chat span of a multi-turn tool loop a direct child of the root', async () => {
    mockResponsesCreate.mockResolvedValueOnce(toolCallResponse()).mockResolvedValueOnce(finalResponse('Final'));

    await createOpenAIMessagesHandler()(toolConfig as never, 'q', { myTool: vi.fn().mockReturnValue('r') });

    const chats = named('chat');
    const rootId = root()?.spanContext().spanId;
    expect(chats).toHaveLength(2);
    // Siblings, not a chain: a chat span nested under the previous chat span would misreport
    // per-turn latency as cumulative.
    expect(chats.map((s) => s.parentSpanContext?.spanId)).toEqual([rootId, rootId]);
  });

  it('nests the execute_tool span under the root and keeps one trace id across the tree', async () => {
    mockResponsesCreate.mockResolvedValueOnce(toolCallResponse()).mockResolvedValueOnce(finalResponse('Final'));

    await createOpenAIMessagesHandler()(toolConfig as never, 'q', { myTool: vi.fn().mockReturnValue('r') });

    const [tool] = named('execute_tool ');
    expect(tool).toBeDefined();
    expect(tool.parentSpanContext?.spanId).toBe(root()?.spanContext().spanId);

    const traceIds = new Set(spans().map((s) => s.spanContext().traceId));
    expect(traceIds.size).toBe(1);
  });

  it('reports tool arguments as the object they denote, not the JSON string the API sends', async () => {
    // The Responses API sends `function_call.arguments` as an opaque JSON string, while every other
    // handler puts a parsed object on a `tool_call` part. Passing the string through left the content
    // carriers encoding it a second time, so this span described the same call differently from an
    // Anthropic one. The handler already parses this string to call the tool; only the span disagreed.
    mockResponsesCreate.mockResolvedValueOnce(toolCallResponse()).mockResolvedValueOnce(finalResponse('Final'));

    await createOpenAIMessagesHandler({ captureContent: true })(toolConfig as never, 'q', {
      myTool: vi.fn().mockReturnValue('r'),
    });

    const chat = named('chat ').find((c) => String(c.attributes['gen_ai.output.messages'] ?? '').includes('myTool'));
    expect(JSON.parse(String(chat?.attributes['gen_ai.output.messages']))).toEqual([
      {
        role: 'assistant',
        finish_reason: 'tool_calls',
        parts: [{ type: 'tool_call', id: 'call_1', name: 'myTool', arguments: { q: 'test' } }],
      },
    ]);
    expect(String(chat?.attributes['gen_ai.completion.0.content'])).toBe(
      JSON.stringify({ name: 'myTool', arguments: { q: 'test' } }),
    );
  });

  it('keeps malformed tool arguments verbatim on the span the failing call opened', async () => {
    // The handler rejects on a malformed argument string, because it cannot call the tool without it.
    // The span must still show what arrived: dropping it would hide what the model asked for.
    mockResponsesCreate.mockResolvedValueOnce({
      id: 'resp_tool',
      model: 'gpt-4o',
      output: [{ type: 'function_call', name: 'myTool', call_id: 'call_1', arguments: '{"q":' }],
      output_text: '',
      usage: { input_tokens: 5, output_tokens: 2 },
    });

    await expect(
      createOpenAIMessagesHandler({ captureContent: true })(toolConfig as never, 'q', { myTool: vi.fn() }),
    ).rejects.toThrow();

    const [tool] = named('execute_tool ');
    expect(tool.attributes['gen_ai.tool.call.arguments']).toBe('{"q":');
  });

  it('nests the chat span under the root in the streaming path', async () => {
    mockResponsesStream.mockReturnValue(
      makeStreamMock([{ type: 'response.output_text.delta', delta: 'Hi' }], finalResponse('Hi')),
    );

    await collectStream(createOpenAIMessagesHandler().stream?.(baseConfig as never, 'q', {}, {}) as never);

    const [chat] = named('chat');
    expect(chat).toBeDefined();
    expect(chat.parentSpanContext?.spanId).toBe(root()?.spanContext().spanId);
  });

  it('carries the run-level token totals on the invoke_agent root, not only on the children', async () => {
    mockResponsesCreate.mockResolvedValueOnce(toolCallResponse()).mockResolvedValueOnce(finalResponse('Final'));

    await createOpenAIMessagesHandler()(toolConfig as never, 'q', { myTool: vi.fn().mockReturnValue('r') });

    // The root is the only span carrying `launchdarkly.*` and the `feature_flag` event, so a
    // config-scoped query finds it and nothing else. Totals must be readable there.
    const attrs = root()?.attributes ?? {};
    expect(attrs['gen_ai.usage.input_tokens']).toBe(15); // 5 + 10
    expect(attrs['gen_ai.usage.output_tokens']).toBe(7); // 2 + 5
    expect(attrs['gen_ai.usage.total_tokens']).toBe(22);
    expect(attrs['gen_ai.provider.name']).toBe('openai');
  });

  it('ends every span as cancelled when the consumer abandons the stream mid-flight', async () => {
    mockResponsesStream.mockReturnValue(
      makeStreamMock(
        [
          { type: 'response.output_text.delta', delta: 'one' },
          { type: 'response.output_text.delta', delta: 'two' },
        ],
        finalResponse('one two'),
      ),
    );

    // `break` makes the generator run `finally` without ever entering `catch`. Without cleanup
    // there the root span is never ended, so it is never exported, and the run vanishes from AI
    // Config Monitoring along with its `feature_flag` event.
    const gen = createOpenAIMessagesHandler().stream?.(baseConfig as never, 'q', {}, {}) as AsyncGenerator<unknown>;
    for await (const _chunk of gen) break;

    const rootSpan = root();
    expect(rootSpan).toBeDefined();
    // A cancel is a failure: abandoned spans end ERROR with error.type `cancelled`, even outside config().
    expect(rootSpan?.attributes['launchdarkly.stream.abandoned']).toBe(true);
    expect(rootSpan?.status.code).toBe(2); // ERROR
    expect(rootSpan?.attributes['error.type']).toBe('cancelled');
    expect(rootSpan?.attributes['launchdarkly.run.cancelled']).toBe(true);
    expect(named('chat')).toHaveLength(1); // the in-flight chat span is closed too
  });

  it('ends and parents both spans when the provider call throws', async () => {
    mockResponsesCreate.mockRejectedValue(new Error('provider down'));

    await expect(createOpenAIMessagesHandler()(baseConfig as never, 'q')).rejects.toThrow('provider down');

    // The exporter only receives ended spans, so seeing both proves neither was orphaned.
    const [chat] = named('chat');
    expect(root()).toBeDefined();
    expect(chat?.parentSpanContext?.spanId).toBe(root()?.spanContext().spanId);
  });

  // A run that dies partway through has still been billed for the turns that finished, and the root
  // is the only span carrying `launchdarkly.config.key` — so without this a config-scoped cost query
  // reports nothing at all for the run rather than reporting it short.
  it('reports the completed turns token spend on the root when a later turn throws', async () => {
    mockResponsesCreate
      .mockResolvedValueOnce(toolCallResponse())
      .mockRejectedValueOnce(new Error('provider down mid-loop'));

    await expect(
      createOpenAIMessagesHandler()(toolConfig as never, 'q', { myTool: vi.fn().mockReturnValue('r') }),
    ).rejects.toThrow('provider down mid-loop');

    // Exactly the one completed turn's usage — `toolCallResponse` reports 5 in, 2 out.
    const attrs = root()?.attributes ?? {};
    expect(attrs['gen_ai.usage.input_tokens']).toBe(5);
    expect(attrs['gen_ai.usage.output_tokens']).toBe(2);
    expect(attrs['gen_ai.usage.total_tokens']).toBe(7);
    expect(root()?.status.code).toBe(2); // still ERROR
  });

  // The other side of the same rule: zeros are a claim that the run cost nothing, which a run whose
  // very first call failed cannot make. An absent attribute says "unknown"; `0` says "free".
  it('writes no token attributes on the root when no turn ever completed', async () => {
    mockResponsesCreate.mockRejectedValue(new Error('provider down'));

    await expect(createOpenAIMessagesHandler()(baseConfig as never, 'q')).rejects.toThrow('provider down');

    expect(root()?.attributes['gen_ai.usage.input_tokens']).toBeUndefined();
    expect(root()?.attributes['gen_ai.usage.output_tokens']).toBeUndefined();
  });

  it('puts context identity on the invoke_agent root and on no child span', async () => {
    mockResponsesCreate.mockResolvedValueOnce(toolCallResponse()).mockResolvedValueOnce(finalResponse('Final'));

    await createOpenAIMessagesHandler()(
      toolConfig as never,
      'q',
      { myTool: vi.fn().mockReturnValue('r') },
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
        okTool: { name: 'okTool', type: 'function' as const, parameters: {} },
        badTool: { name: 'badTool', type: 'function' as const, parameters: {} },
      },
    };
    const toolTurn = (callId: string, name: string) => ({
      id: `resp_${callId}`,
      model: 'gpt-4o',
      output: [{ type: 'function_call', name, call_id: callId, arguments: `{"q":"${name}"}` }],
      output_text: '',
      usage: { input_tokens: 5, output_tokens: 2 },
    });
    const handlers = (failure: unknown = new Error('tool broke')) => ({
      okTool: vi.fn().mockReturnValue('fine'),
      badTool: vi.fn().mockRejectedValue(failure),
    });

    // A tool failure aborts the run here, so the succeeding call is in the turn before it.
    const assertToolSpans = (aborted = false) => {
      const ok = named('execute_tool okTool')[0];
      const bad = named('execute_tool badTool')[0];
      expect(ok.status.code).toBe(SpanStatusCode.OK);
      expect(ok.attributes['error.type']).toBeUndefined();
      expect(ok.attributes['gen_ai.tool.call.result']).toBe('fine');
      expect(bad.status.code).toBe(SpanStatusCode.ERROR);
      expect(bad.attributes['error.type']).toBe(aborted ? 'cancelled' : 'tool_error');
      expect(bad.attributes['launchdarkly.run.cancelled']).toBe(aborted ? true : undefined);
      expect(bad.attributes['gen_ai.tool.call.result']).toBeUndefined();
      expect(bad.events.map((e) => e.name)).toContain('exception');
    };

    it('marks the failing execute_tool span tool_error and leaves the succeeding one clean', async () => {
      mockResponsesCreate
        .mockResolvedValueOnce(toolTurn('call_ok', 'okTool'))
        .mockResolvedValueOnce(toolTurn('call_bad', 'badTool'));

      await expect(
        createOpenAIMessagesHandler({ captureContent: true })(twoToolConfig as never, 'q', handlers()),
      ).rejects.toThrow('tool broke');

      assertToolSpans();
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
      mockResponsesCreate
        .mockResolvedValueOnce(toolTurn('call_ok', 'okTool'))
        .mockResolvedValueOnce(toolTurn('call_bad', 'badTool'));

      await expect(
        createOpenAIMessagesHandler({ captureContent: true })(twoToolConfig as never, 'q', handlers(make())),
      ).rejects.toThrow('aborted');

      assertToolSpans(true);
    });

    it('ends an aborted tool call ERROR cancelled, not tool_error', async () => {
      mockResponsesCreate
        .mockResolvedValueOnce(toolTurn('call_ok', 'okTool'))
        .mockResolvedValueOnce(toolTurn('call_bad', 'badTool'));

      await expect(
        createOpenAIMessagesHandler({ captureContent: true })(
          twoToolConfig as never,
          'q',
          handlers(new DOMException('aborted', 'AbortError')),
        ),
      ).rejects.toThrow('aborted');

      assertToolSpans(true);
    });

    // The run's signal is the caller's cancellation (a shadow's timeout). Once it has aborted, whatever
    // a tool throws, even a plain Error, is that cancellation; with the signal live it is a tool failure.
    const runSignalCases = [
      { aborted: true, errorType: 'cancelled' },
      { aborted: false, errorType: 'tool_error' },
    ];
    const withRunSignal = (aborted: boolean) => {
      const controller = new AbortController();
      const variables = { [Symbol.for('@launchdarkly/ai-server:run-report')]: { signal: controller.signal } };
      const toolHandlers = handlers();
      toolHandlers.badTool.mockImplementation(async () => {
        if (aborted) controller.abort();
        throw new Error('tool broke');
      });
      return { variables, toolHandlers };
    };

    it.each(runSignalCases)('ends a plain tool Error $errorType when the run signal aborted is $aborted', async ({
      aborted,
    }) => {
      mockResponsesCreate
        .mockResolvedValueOnce(toolTurn('call_ok', 'okTool'))
        .mockResolvedValueOnce(toolTurn('call_bad', 'badTool'));
      const { variables, toolHandlers } = withRunSignal(aborted);

      await expect(
        createOpenAIMessagesHandler({ captureContent: true })(twoToolConfig as never, 'q', toolHandlers, variables),
      ).rejects.toThrow('tool broke');

      assertToolSpans(aborted);
    });

    it.each(runSignalCases)('does the same on the streaming path with the run signal aborted is $aborted', async ({
      aborted,
    }) => {
      mockResponsesStream
        .mockReturnValueOnce(makeStreamMock([], toolTurn('call_ok', 'okTool')))
        .mockReturnValueOnce(makeStreamMock([], toolTurn('call_bad', 'badTool')));
      const { variables, toolHandlers } = withRunSignal(aborted);

      const gen = createOpenAIMessagesHandler({ captureContent: true }).stream?.(
        twoToolConfig as never,
        'q',
        toolHandlers,
        variables,
      ) as AsyncGenerator<unknown>;
      await expect(collectStream(gen)).rejects.toThrow('tool broke');

      assertToolSpans(aborted);
    });

    it('does the same on the streaming path', async () => {
      mockResponsesStream
        .mockReturnValueOnce(makeStreamMock([], toolTurn('call_ok', 'okTool')))
        .mockReturnValueOnce(makeStreamMock([], toolTurn('call_bad', 'badTool')));

      const gen = createOpenAIMessagesHandler({ captureContent: true }).stream?.(
        twoToolConfig as never,
        'q',
        handlers(),
        {},
      ) as AsyncGenerator<unknown>;
      await expect(collectStream(gen)).rejects.toThrow('tool broke');

      assertToolSpans();
    });
  });
});
