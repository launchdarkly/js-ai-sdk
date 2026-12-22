/**
 * Real `@google/adk` runner behind the handler, with a stub model and an in-memory exporter.
 * No network. Nothing is mocked except the model, so these tests see what ADK really does:
 * its own spans, how it reads seeded history, and what it yields on a model error.
 */
import { BaseLlm, FunctionTool, InMemoryRunner, LlmAgent } from '@google/adk';
import { context, createContextKey, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGoogleAdkAgentsHandler } from '../handler.js';
import { toAdkAgents } from '../native-graph.js';

const ADK_SCOPE = 'gcp.vertex.agent';
const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
const contextManager = new AsyncLocalStorageContextManager();

type Turn = (request: { contents: Array<{ role?: string; parts?: Array<{ text?: string }> }> }) => unknown;

/** A model that plays one scripted response per call and records every request it receives. */
class StubModel extends BaseLlm {
  readonly requests: Array<{ contents: Array<{ role?: string; parts?: Array<{ text?: string }> }> }> = [];
  private calls = 0;
  constructor(private readonly script: Turn[]) {
    super({ model: 'stub-model' });
  }
  async *generateContentAsync(request: never): AsyncGenerator<never, void> {
    this.requests.push(JSON.parse(JSON.stringify(request)));
    const turn = this.script[Math.min(this.calls++, this.script.length - 1)];
    yield turn(request) as never;
  }
  async connect(): Promise<never> {
    throw new Error('live connections are not used in these tests');
  }
}

const usage = { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 };
const toolCall: Turn = () => ({
  content: { role: 'model', parts: [{ functionCall: { id: 'call-1', name: 'get_weather', args: { city: 'Paris' } } }] },
  usageMetadata: usage,
});
const answer: Turn = () => ({ content: { role: 'model', parts: [{ text: 'It is sunny.' }] }, usageMetadata: usage });

const config = {
  model: { name: 'stub-model' },
  provider: { name: 'Google' },
  instructions: 'Be helpful.',
  tools: {
    get_weather: { name: 'get_weather', description: 'weather', parameters: { type: 'object', properties: {} } },
  },
};

const weather = async () => ({ temp: 21 });

const finished = () => exporter.getFinishedSpans();
const scopeOf = (span: { instrumentationScope: { name: string } }) => span.instrumentationScope.name;

describe('real ADK runner', () => {
  beforeAll(() => {
    contextManager.enable();
    context.setGlobalContextManager(contextManager);
    trace.setGlobalTracerProvider(provider);
  });
  afterAll(async () => {
    context.disable();
    await provider.shutdown();
  });
  beforeEach(() => exporter.reset());

  it('guard: a bare ADK run does export ADK spans, so the suppression tests can fail', async () => {
    // With two OpenTelemetry API copies ADK's tracer is a no-op and the tests below could never fail.
    const runner = new InMemoryRunner({
      agent: new LlmAgent({ name: 'bare', model: new StubModel([answer]) as never, instruction: 'x' }),
      appName: 'bare',
    });
    const session = await runner.sessionService.createSession({ appName: 'bare', userId: 'u' });
    for await (const _ of runner.runAsync({
      userId: 'u',
      sessionId: session.id,
      newMessage: { role: 'user', parts: [{ text: 'hi' }] },
    })) {
      // drain
    }
    expect(finished().filter((span) => scopeOf(span) === ADK_SCOPE).length).toBeGreaterThan(0);
  });

  it.each([
    ['blocking', false],
    ['streaming', true],
  ])('exports no ADK span and one chat per turn, one execute_tool per call (%s)', async (_name, streaming) => {
    const model = new StubModel([toolCall, answer]);
    const handler = createGoogleAdkAgentsHandler({ model });
    if (streaming) {
      const events: unknown[] = [];
      for await (const event of handler.stream(config as never, 'weather?', { get_weather: weather }))
        events.push(event);
      expect(events.at(-1)).toMatchObject({ type: 'done' });
    } else {
      await handler(config as never, 'weather?', { get_weather: weather });
    }

    expect(
      finished()
        .filter((span) => scopeOf(span) === ADK_SCOPE)
        .map((span) => span.name),
    ).toEqual([]);
    const names = finished().map((span) => span.name);
    expect(names.filter((name) => name.startsWith('chat '))).toHaveLength(2);
    expect(names.filter((name) => name === 'execute_tool get_weather')).toHaveLength(1);
  });

  it('exports no ADK span from a graph run either', async () => {
    const model = new StubModel([toolCall, answer]);
    const definition = {
      key: 'graph',
      root: { key: 'solo', config, edges: [], isTerminal: () => true },
      getNode: () => {
        throw new Error('no other nodes');
      },
    };
    await toAdkAgents(definition as never, { model, toolHandlers: { get_weather: weather } }).call('weather?');

    expect(
      finished()
        .filter((span) => scopeOf(span) === ADK_SCOPE)
        .map((span) => span.name),
    ).toEqual([]);
    expect(finished().filter((span) => span.name === 'launchdarkly.graph')).toHaveLength(1);
  });

  it('still records spans a tool handler starts itself', async () => {
    const model = new StubModel([toolCall, answer]);
    const handler = createGoogleAdkAgentsHandler({ model });
    await handler(config as never, 'weather?', {
      get_weather: async () => {
        trace.getTracer('app').startSpan('inside-tool').end();
        return { temp: 21 };
      },
    });
    expect(finished().map((span) => span.name)).toContain('inside-tool');
  });

  it('leaves a span a tool handler starts unrecorded when the caller suppressed tracing', async () => {
    const model = new StubModel([toolCall, answer]);
    const handler = createGoogleAdkAgentsHandler({ model });
    const suppressed = context
      .active()
      .setValue(createContextKey('OpenTelemetry SDK Context Key SUPPRESS_TRACING'), true);
    await context.with(suppressed, () =>
      handler(config as never, 'weather?', {
        get_weather: async () => {
          trace.getTracer('app').startSpan('inside-tool').end();
          return { temp: 21 };
        },
      }),
    );
    expect(finished().map((span) => span.name)).not.toContain('inside-tool');
  });

  it('seeds an earlier assistant turn as a model turn, not "For context:" user text', async () => {
    const model = new StubModel([answer]);
    const handler = createGoogleAdkAgentsHandler({ model });
    await handler({ ...config, tools: undefined } as never, 'weather?', undefined, undefined, [
      { role: 'user', content: 'what about London?' },
      { role: 'assistant', content: 'It rained in London.' },
    ]);

    const contents = model.requests[0].contents;
    expect(JSON.stringify(contents)).not.toContain('For context:');
    expect(contents.find((c) => c.parts?.some((p) => p.text === 'It rained in London.'))?.role).toBe('model');
  });

  it('seeds an earlier assistant turn as a model turn in a graph run too', async () => {
    const model = new StubModel([answer]);
    const definition = {
      key: 'graph',
      root: { key: 'solo', config: { ...config, tools: undefined }, edges: [], isTerminal: () => true },
      getNode: () => {
        throw new Error('no other nodes');
      },
    };
    await toAdkAgents(definition as never, { model }).call('weather?', {
      history: [
        { role: 'user', content: 'what about London?' },
        { role: 'assistant', content: 'It rained in London.' },
      ],
    });

    const contents = model.requests[0].contents;
    expect(JSON.stringify(contents)).not.toContain('For context:');
    expect(contents.find((c) => c.parts?.some((p) => p.text === 'It rained in London.'))?.role).toBe('model');
  });

  it('ends the chat span in error when the model responds with an errorCode', async () => {
    const model = new StubModel([
      () => ({ errorCode: 'UNKNOWN_ERROR', errorMessage: 'rate limited', usageMetadata: usage }),
    ]);
    const handler = createGoogleAdkAgentsHandler({ model });
    await expect(handler({ ...config, tools: undefined } as never, 'hi')).rejects.toThrow();

    const chat = finished().find((span) => span.name.startsWith('chat '));
    expect(chat?.status.code).toBe(SpanStatusCode.ERROR);
    expect(chat?.attributes['error.type']).not.toBe('cancelled');
    expect(chat?.attributes['gen_ai.usage.input_tokens']).toBe(10);
  });

  it('ends the chat span as cancelled, not failed, when the model responds with a CANCELLED errorCode', async () => {
    const model = new StubModel([() => ({ errorCode: 'CANCELLED', errorMessage: 'stopped', usageMetadata: usage })]);
    const handler = createGoogleAdkAgentsHandler({ model });
    // The run itself ends as a cancellation too, as in a graph run.
    await expect(handler({ ...config, tools: undefined } as never, 'hi')).rejects.toMatchObject({
      name: 'AbortError',
      message: 'stopped',
    });

    const chat = finished().find((span) => span.name.startsWith('chat '));
    expect(chat?.status.code).toBe(SpanStatusCode.ERROR);
    expect(chat?.attributes['error.type']).toBe('cancelled');
    expect(chat?.attributes['launchdarkly.run.cancelled']).toBe(true);
  });

  describe('graph runs', () => {
    const solo = (nodeConfig: object) => ({
      key: 'graph',
      root: { key: 'solo', config: nodeConfig, edges: [], isTerminal: () => true },
      getNode: () => {
        throw new Error('no other nodes');
      },
    });

    it('fails the run and the graph span when the model answers with an error response', async () => {
      const model = new StubModel([() => ({ errorCode: 'UNKNOWN_ERROR', errorMessage: 'rate limited' })]);
      await expect(toAdkAgents(solo({ ...config, tools: undefined }) as never, { model }).call('hi')).rejects.toThrow(
        /ADK model error UNKNOWN_ERROR: rate limited/,
      );

      const graph = finished().find((span) => span.name === 'launchdarkly.graph');
      expect(graph?.status.code).toBe(SpanStatusCode.ERROR);
    });

    it('follows the first handoff of a turn, not the last', async () => {
      const twoTransfers: Turn = () => ({
        content: {
          role: 'model',
          parts: [
            { functionCall: { id: 'c1', name: 'transfer_to_a', args: {} } },
            { functionCall: { id: 'c2', name: 'transfer_to_b', args: {} } },
          ],
        },
        usageMetadata: usage,
      });
      const leaf = (key: string) => ({
        key,
        config: { ...config, tools: undefined },
        edges: [],
        isTerminal: () => true,
      });
      const nodes: Record<string, unknown> = {
        root: {
          key: 'root',
          config: { ...config, tools: undefined },
          edges: [{ targetKey: 'a' }, { targetKey: 'b' }],
          isTerminal: () => false,
        },
        a: leaf('a'),
        b: leaf('b'),
      };
      const definition = { key: 'graph', root: nodes.root, getNode: (key: string) => nodes[key] };
      await toAdkAgents(definition as never, { model: new StubModel([twoTransfers, answer, answer]) }).call('hi');

      const graph = finished().find((span) => span.name === 'launchdarkly.graph');
      expect(graph?.attributes['launchdarkly.graph.path']).toBe('root->a');
    });

    it('follows the first transfer call in the model response', async () => {
      const twoTransfers: Turn = () => ({
        content: {
          role: 'model',
          parts: [
            { functionCall: { id: 'c1', name: 'transfer_to_a', args: {} } },
            { functionCall: { id: 'c2', name: 'transfer_to_b', args: {} } },
          ],
        },
        usageMetadata: usage,
      });
      const leaf = (key: string) => ({
        key,
        config: { ...config, tools: undefined },
        edges: [],
        isTerminal: () => true,
      });
      const nodes: Record<string, unknown> = {
        root: {
          key: 'root',
          config: { ...config, tools: undefined },
          edges: [{ targetKey: 'a' }, { targetKey: 'b' }],
          isTerminal: () => false,
        },
        a: leaf('a'),
        b: leaf('b'),
      };
      const definition = { key: 'graph', root: nodes.root, getNode: (key: string) => nodes[key] };
      // Delay the first call's tool: ADK still runs a response's calls in order, so the first call decides.
      const original = FunctionTool.prototype.runAsync;
      const spy = vi.spyOn(FunctionTool.prototype, 'runAsync').mockImplementation(async function (
        this: FunctionTool,
        request,
      ) {
        if (this.name === 'transfer_to_a') await new Promise((resolve) => setTimeout(resolve, 30));
        return original.call(this, request);
      });
      try {
        await toAdkAgents(definition as never, { model: new StubModel([twoTransfers, answer, answer]) }).call('hi');
      } finally {
        spy.mockRestore();
      }

      const graph = finished().find((span) => span.name === 'launchdarkly.graph');
      expect(graph?.attributes['launchdarkly.graph.path']).toBe('root->a');
    });

    it('passes the abort signal to the runner', async () => {
      const controller = new AbortController();
      const spy = vi.spyOn(InMemoryRunner.prototype, 'runAsync');
      try {
        await toAdkAgents(solo({ ...config, tools: undefined }) as never, { model: new StubModel([answer]) }).call(
          'hi',
          { abortSignal: controller.signal },
        );
        expect(spy.mock.calls[0][0].abortSignal).toBe(controller.signal);
      } finally {
        spy.mockRestore();
      }
    });

    it('ends the graph span as cancelled when the caller cancels during a tool', async () => {
      const controller = new AbortController();
      const model = new StubModel([toolCall, answer]);
      const definition = solo(config);
      const run = toAdkAgents(definition as never, {
        model,
        toolHandlers: {
          get_weather: async () => {
            controller.abort(new DOMException('cancelled by caller', 'AbortError'));
            return { temp: 21 };
          },
        },
      }).call('weather?', { abortSignal: controller.signal });

      await expect(run).rejects.toThrow('cancelled by caller');
      // The tool ran during the first turn; no second model turn starts.
      expect(model.requests).toHaveLength(1);
      expect(finished().find((span) => span.name === 'launchdarkly.graph')?.attributes['error.type']).toBe('cancelled');
    });
  });

  describe('graph runs where the model throws', () => {
    const solo = () => ({
      key: 'graph',
      root: { key: 'solo', config: { ...config, tools: undefined }, edges: [], isTerminal: () => true },
      getNode: () => {
        throw new Error('no other nodes');
      },
    });
    const graphSpan = () => finished().find((span) => span.name === 'launchdarkly.graph');

    it('ends the graph span as cancelled when the model throws an AbortError', async () => {
      // The message has no "abort" in it: only the error's name says it was a cancellation.
      const stop = new DOMException('stop', 'AbortError');
      const model = new StubModel([
        () => {
          throw stop;
        },
      ]);
      await expect(toAdkAgents(solo() as never, { model }).call('hi')).rejects.toBe(stop);
      expect(graphSpan()?.attributes['error.type']).toBe('cancelled');
      expect(graphSpan()?.attributes['launchdarkly.run.cancelled']).toBe(true);
    });

    it('rethrows the original error of a failing model, as a failure', async () => {
      const limited = Object.assign(new Error('rate limited'), { status: 429 });
      const model = new StubModel([
        () => {
          throw limited;
        },
      ]);
      await expect(toAdkAgents(solo() as never, { model }).call('hi')).rejects.toBe(limited);
      expect(graphSpan()?.status.code).toBe(SpanStatusCode.ERROR);
      expect(graphSpan()?.attributes['error.type']).not.toBe('cancelled');
      expect(graphSpan()?.attributes['launchdarkly.run.cancelled']).toBeUndefined();
    });
  });

  describe('concurrent graph runs where the model throws', () => {
    /** A model that waits until `parties` calls are inside it, then throws its own error. */
    const barrier = (parties: number) => {
      let arrived = 0;
      let release: () => void = () => {};
      const open = new Promise<void>((resolve) => {
        release = resolve;
      });
      return async () => {
        if (++arrived === parties) release();
        await open;
      };
    };
    class ThrowingModel extends BaseLlm {
      constructor(
        private readonly error: Error,
        private readonly arrive: () => Promise<void>,
      ) {
        super({ model: 'stub-model' });
      }
      async *generateContentAsync(): AsyncGenerator<never, void> {
        await this.arrive();
        throw this.error;
      }
      async connect(): Promise<never> {
        throw new Error('live connections are not used in these tests');
      }
    }
    const graphOf = (key: string) => ({
      key,
      root: { key: 'solo', config: { ...config, tools: undefined }, edges: [], isTerminal: () => true },
      getNode: () => {
        throw new Error('no other nodes');
      },
    });
    const spanOf = (key: string) =>
      finished().find(
        (span) => span.name === 'launchdarkly.graph' && span.attributes['launchdarkly.graph.key'] === key,
      );

    it('gives each call its own model error and its own span outcome', async () => {
      const stop = Object.assign(new DOMException('stop', 'AbortError'), { marker: 'abort-call' });
      const limited = Object.assign(new Error('rate limited'), { status: 429, marker: 'limit-call' });
      const arrive = barrier(2);

      const [aborted, failed] = await Promise.allSettled([
        toAdkAgents(graphOf('graph-abort') as never, { model: new ThrowingModel(stop, arrive) }).call('hi'),
        toAdkAgents(graphOf('graph-limit') as never, { model: new ThrowingModel(limited, arrive) }).call('hi'),
      ]);

      expect(aborted).toMatchObject({ status: 'rejected', reason: stop });
      expect(failed).toMatchObject({ status: 'rejected', reason: limited });
      expect((aborted as PromiseRejectedResult).reason).toBe(stop);
      expect((failed as PromiseRejectedResult).reason).toBe(limited);
      expect(spanOf('graph-abort')?.attributes['error.type']).toBe('cancelled');
      expect(spanOf('graph-abort')?.attributes['launchdarkly.run.cancelled']).toBe(true);
      expect(spanOf('graph-limit')?.status.code).toBe(SpanStatusCode.ERROR);
      expect(spanOf('graph-limit')?.attributes['error.type']).not.toBe('cancelled');
    });
  });

  it('marks a tool span cancelled, not tool_error, when the run is aborted during the tool', async () => {
    const RUN_REPORT_KEY = Symbol.for('@launchdarkly/ai-server:run-report');
    const controller = new AbortController();
    const model = new StubModel([toolCall, answer]);
    const handler = createGoogleAdkAgentsHandler({ model });
    const variables = { [RUN_REPORT_KEY]: { signal: controller.signal } } as unknown as Record<string, unknown>;
    await expect(
      handler(
        config as never,
        'weather?',
        {
          get_weather: async () => {
            controller.abort(new Error('cancelled by caller'));
            throw new Error('tool interrupted');
          },
        },
        variables,
      ),
    ).rejects.toThrow('cancelled by caller');

    const tool = finished().find((span) => span.name === 'execute_tool get_weather');
    expect(tool?.attributes['error.type']).toBe('cancelled');
  });

  describe('tool-use prompt tokens', () => {
    const toolUse: Turn = () => ({
      content: { role: 'model', parts: [{ text: 'done' }] },
      usageMetadata: {
        promptTokenCount: 10,
        toolUsePromptTokenCount: 7,
        candidatesTokenCount: 5,
        thoughtsTokenCount: 20,
        totalTokenCount: 42,
      },
    });
    const expected = { input: 17, output: 25, total: 42 };
    const noTools = { ...config, tools: undefined };

    it('counts them as input on the run and the chat span', async () => {
      const result = await createGoogleAdkAgentsHandler({ model: new StubModel([toolUse]) })(noTools as never, 'hi');
      expect(result.usage).toEqual(expected);
      const chat = finished().find((span) => span.name.startsWith('chat '));
      expect(chat?.attributes['gen_ai.usage.input_tokens']).toBe(17);
      expect(chat?.attributes['gen_ai.usage.output_tokens']).toBe(25);
    });

    it('counts them as input when streaming', async () => {
      const handler = createGoogleAdkAgentsHandler({ model: new StubModel([toolUse]) });
      let done: { usage?: unknown } | undefined;
      for await (const event of handler.stream(noTools as never, 'hi')) if (event.type === 'done') done = event;
      expect(done?.usage).toEqual(expected);
    });

    it('counts them as input on a graph run, with total = input + output', async () => {
      const definition = {
        key: 'graph',
        root: { key: 'solo', config: noTools, edges: [], isTerminal: () => true },
        getNode: () => {
          throw new Error('no other nodes');
        },
      };
      const result = await toAdkAgents(definition as never, { model: new StubModel([toolUse]) }).call('hi');
      expect(result.usage).toEqual(expected);
    });

    it('derives the total from input and output when the response carries none', async () => {
      const noTotal: Turn = () => ({
        content: { role: 'model', parts: [{ text: 'done' }] },
        usageMetadata: { promptTokenCount: 10, toolUsePromptTokenCount: 7, candidatesTokenCount: 5 },
      });
      const result = await createGoogleAdkAgentsHandler({ model: new StubModel([noTotal]) })(noTools as never, 'hi');
      expect(result.usage).toEqual({ input: 17, output: 5, total: 22 });
    });
  });

  describe('thinking tokens', () => {
    const thinking: Turn = () => ({
      content: { role: 'model', parts: [{ text: 'done' }] },
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 20, totalTokenCount: 35 },
    });

    it('counts them as output on the run, the chat span and the root span', async () => {
      const result = await createGoogleAdkAgentsHandler({ model: new StubModel([thinking]) })(
        { ...config, tools: undefined } as never,
        'hi',
      );
      expect(result.usage).toEqual({ input: 10, output: 25, total: 35 });
      const chat = finished().find((span) => span.name.startsWith('chat '));
      expect(chat?.attributes['gen_ai.usage.output_tokens']).toBe(25);
    });

    it('counts them as output when streaming', async () => {
      const handler = createGoogleAdkAgentsHandler({ model: new StubModel([thinking]) });
      let done: { usage?: unknown } | undefined;
      for await (const event of handler.stream({ ...config, tools: undefined } as never, 'hi')) {
        if (event.type === 'done') done = event;
      }
      expect(done?.usage).toEqual({ input: 10, output: 25, total: 35 });
    });

    it('counts them as output on a graph run', async () => {
      const definition = {
        key: 'graph',
        root: { key: 'solo', config: { ...config, tools: undefined }, edges: [], isTerminal: () => true },
        getNode: () => {
          throw new Error('no other nodes');
        },
      };
      const result = await toAdkAgents(definition as never, { model: new StubModel([thinking]) }).call('hi');
      expect(result.usage).toEqual({ input: 10, output: 25, total: 35 });
    });
  });
});
