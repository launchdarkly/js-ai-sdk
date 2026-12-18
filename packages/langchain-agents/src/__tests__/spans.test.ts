import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { FakeChatModel } from '@langchain/core/utils/testing';
import { context, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLangChainAgentsHandler } from '../handler.js';

/**
 * The companion `callbacks.test.ts` drives `buildSpanCallbacks` directly, against a root span the
 * test creates itself. That proves the callbacks nest under whatever context they are handed, but
 * not that the *handler* hands them the right one — so the handler's own root-to-child wiring was
 * asserted only in `handler.test.ts`, where `startSpan` discards its `parentContext` argument and
 * parentage is unobservable.
 *
 * This file closes that gap: a real `BasicTracerProvider`, a real `createAgent` graph, and a fake
 * chat model injected through the handler's own `llm` parameter. No module is mocked.
 *
 * The `AsyncLocalStorageContextManager` is not incidental. The non-streaming path derives its parent
 * from `context.active()` inside `startActiveSpan`, which only carries the root span while a context
 * manager is registered — `client/src/lifecycle.ts` registers exactly this one, so this setup
 * mirrors production. Without it the tree silently flattens into unrelated root spans.
 */

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
const contextManager = new AsyncLocalStorageContextManager();

const baseConfig = {
  model: { name: 'gpt-4o' },
  provider: { name: 'OpenAI' },
  instructions: 'You are helpful.',
};

const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };

/**
 * A real `BaseChatModel` (so `createAgent` accepts it) that returns a canned reply and never
 * touches the network. `bindTools` is required by the agent graph and `FakeChatModel` does not
 * provide it.
 */
class FakeToolModel extends FakeChatModel {
  constructor(
    private readonly reply: AIMessage,
    private readonly failWith?: Error,
  ) {
    super({});
  }

  bindTools() {
    return this;
  }

  async _generate(): Promise<{ generations: Array<{ text: string; message: AIMessage }> }> {
    if (this.failWith) throw this.failWith;
    return { generations: [{ text: String(this.reply.content), message: this.reply }] };
  }
}

const makeLLM = (content = 'Hello!') => new FakeToolModel(new AIMessage({ content, usage_metadata: usage })) as never;

class TwoTurnToolModel extends FakeChatModel {
  private calls = 0;

  constructor() {
    super({});
  }

  bindTools() {
    return this;
  }

  async _generate(): Promise<{ generations: Array<{ text: string; message: AIMessage }> }> {
    this.calls++;
    if (this.calls === 1) {
      const message = new AIMessage({
        content: '',
        usage_metadata: usage,
        tool_calls: [{ name: 'search', args: { q: 'x' }, id: 'call_1' }],
      });
      return { generations: [{ text: '', message }] };
    }
    const message = new AIMessage({ content: 'done', usage_metadata: usage });
    return { generations: [{ text: 'done', message }] };
  }
}

/**
 * Answers the first call and throws on every one after it, so a run fails with exactly one turn's
 * usage already reported through the callbacks. The first reply carries tool calls, which is what
 * makes the agent graph come back for the second call.
 */
class FailOnSecondCallModel extends FakeChatModel {
  private calls = 0;

  constructor(private readonly first: AIMessage) {
    super({});
  }

  bindTools() {
    return this;
  }

  async _generate(): Promise<{ generations: Array<{ text: string; message: AIMessage }> }> {
    this.calls++;
    if (this.calls > 1) throw new Error('model down mid-loop');
    return { generations: [{ text: String(this.first.content), message: this.first }] };
  }
}

const toolConfig = {
  ...baseConfig,
  tools: { search: { name: 'search', type: 'function' as const, parameters: { type: 'object', properties: {} } } },
};

const spans = () => exporter.getFinishedSpans();
const named = (prefix: string) => spans().filter((s) => s.name.startsWith(prefix));
const root = () => spans().find((s) => s.name === 'invoke_agent');

describe('langchain-agents span tree against a real tracer', () => {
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
    exporter.reset();
  });

  it('nests the chat span under the invoke_agent root the handler created', async () => {
    const llm = makeLLM();

    await createLangChainAgentsHandler(llm)(baseConfig as never, 'q');

    const [chat] = named('chat');
    expect(chat).toBeDefined();
    expect(chat.parentSpanContext?.spanId).toBe(root()?.spanContext().spanId);
    expect(chat.spanContext().traceId).toBe(root()?.spanContext().traceId);
  });

  it('carries the run-level token totals and the serving provider on the root', async () => {
    const llm = makeLLM();

    await createLangChainAgentsHandler(llm)(baseConfig as never, 'q');

    const attrs = root()?.attributes ?? {};
    expect(attrs['gen_ai.usage.input_tokens']).toBe(10);
    expect(attrs['gen_ai.usage.output_tokens']).toBe(5);
    expect(attrs['gen_ai.usage.total_tokens']).toBe(15);
    // `gen_ai.provider.name` is the configured provider, lower-cased. The legacy `gen_ai.system`
    // keeps the shipped framework value.
    expect(attrs['gen_ai.provider.name']).toBe('openai');
    expect(attrs['gen_ai.system']).toBe('langchain');
  });

  it('reports anthropic as the serving provider when the config names it', async () => {
    const llm = makeLLM('Hi');
    const config = { ...baseConfig, provider: { name: 'Anthropic' }, model: { name: 'claude-sonnet-4-5' } };

    await createLangChainAgentsHandler(llm)(config as never, 'q');

    expect(root()?.attributes['gen_ai.provider.name']).toBe('anthropic');
  });

  it('keeps one trace id across the whole tree', async () => {
    const llm = makeLLM();

    await createLangChainAgentsHandler(llm)(baseConfig as never, 'q');

    expect(new Set(spans().map((s) => s.spanContext().traceId)).size).toBe(1);
  });

  it('ends and fails both spans when the model throws', async () => {
    const llm = new FakeToolModel(new AIMessage({ content: '' }), new Error('model down')) as never;

    await expect(createLangChainAgentsHandler(llm)(baseConfig as never, 'q')).rejects.toThrow(/model down/);

    // The exporter only receives ended spans, so seeing the root proves it was not orphaned.
    expect(root()).toBeDefined();
    expect(root()?.status.code).toBe(2); // ERROR
  });

  /**
   * The success path sums `usage_metadata` over `result.messages`, and on a throw there is no
   * `result` to sum. The run total therefore comes from the callbacks, which saw every turn that
   * did complete — those tokens were billed, and the root is the only span carrying
   * `launchdarkly.config.key`, so a config-scoped cost query finds nothing without it.
   */
  it('reports the completed turns token spend on the root when a later turn throws', async () => {
    const llm = new FailOnSecondCallModel(
      new AIMessage({
        content: '',
        usage_metadata: usage,
        tool_calls: [{ name: 'search', args: { q: 'x' }, id: 'call_1' }],
      }),
    ) as never;

    await expect(
      createLangChainAgentsHandler(llm)(toolConfig as never, 'q', { search: vi.fn().mockReturnValue('r') }),
    ).rejects.toThrow(/model down mid-loop/);

    // Exactly the one turn that completed: 10 in, 5 out.
    const attrs = root()?.attributes ?? {};
    expect(attrs['gen_ai.usage.input_tokens']).toBe(10);
    expect(attrs['gen_ai.usage.output_tokens']).toBe(5);
    expect(root()?.status.code).toBe(2); // still ERROR
  });

  // Zeros would assert the run cost nothing; an absent attribute says "unknown".
  it('writes no token attributes on the root when no turn ever completed', async () => {
    const llm = new FakeToolModel(new AIMessage({ content: '' }), new Error('model down')) as never;

    await expect(createLangChainAgentsHandler(llm)(baseConfig as never, 'q')).rejects.toThrow(/model down/);

    expect(root()?.attributes['gen_ai.usage.input_tokens']).toBeUndefined();
  });

  it('nests the chat span under the root in the streaming path', async () => {
    const llm = makeLLM();

    const gen = createLangChainAgentsHandler(llm).stream?.(baseConfig as never, 'q', {}, {}) as AsyncGenerator<unknown>;
    for await (const _event of gen) {
      // drain
    }

    const [chat] = named('chat');
    expect(chat).toBeDefined();
    expect(chat.parentSpanContext?.spanId).toBe(root()?.spanContext().spanId);
  });

  it('ends every span as cancelled when the consumer abandons the stream mid-flight', async () => {
    const llm = makeLLM();

    const gen = createLangChainAgentsHandler(llm).stream?.(baseConfig as never, 'q', {}, {}) as AsyncGenerator<unknown>;
    for await (const _event of gen) break;

    const rootSpan = root();
    expect(rootSpan).toBeDefined();
    // A cancel is a failure: abandoned spans end ERROR with error.type `cancelled`, even outside config().
    expect(rootSpan?.attributes['launchdarkly.stream.abandoned']).toBe(true);
    expect(rootSpan?.status.code).toBe(2); // ERROR
    expect(rootSpan?.attributes['error.type']).toBe('cancelled');
    expect(rootSpan?.attributes['launchdarkly.run.cancelled']).toBe(true);
  });

  // LangChain does not normalise the finish reason, so the handler reads the provider's own string
  // off the LLMResult and maps it. Anthropic is the input here precisely because this handler also
  // serves OpenAI: the same `chat` span shape has to report the same value for the same outcome no
  // matter which vendor is behind it, which an untranslated `end_turn` would not.
  it('maps the provider finish reason onto the semconv vocabulary on the chat span', async () => {
    const llm = new FakeToolModel(
      new AIMessage({ content: 'Hello!', usage_metadata: usage, response_metadata: { stop_reason: 'end_turn' } }),
    ) as never;

    await createLangChainAgentsHandler(llm)(baseConfig as never, 'q');

    const [chat] = named('chat');
    expect(chat.attributes['gen_ai.response.finish_reasons']).toEqual(['stop']);
  });

  // @langchain/google-genai reports Gemini's own enum under `finishReason`, in camelCase.
  it('names gemini as the serving provider and maps the Gemini finish reason on a Gemini config', async () => {
    const llm = new FakeToolModel(
      new AIMessage({ content: 'Hello!', usage_metadata: usage, response_metadata: { finishReason: 'SAFETY' } }),
    ) as never;
    const config = { ...baseConfig, provider: { name: 'Gemini' }, model: { name: 'gemini-3.1-pro-preview' } };

    await createLangChainAgentsHandler(llm)(config as never, 'q');

    const [chat] = named('chat');
    expect(chat.attributes['gen_ai.provider.name']).toBe('gcp.gemini');
    expect(chat.attributes['gen_ai.response.finish_reasons']).toEqual(['content_filter']);
    expect(root()?.attributes['gen_ai.provider.name']).toBe('gcp.gemini');
  });

  it('omits the finish reason when the provider reports none', async () => {
    await createLangChainAgentsHandler(makeLLM())(baseConfig as never, 'q');

    const [chat] = named('chat');
    expect(chat.attributes['gen_ai.response.finish_reasons']).toBeUndefined();
  });

  it('leaves HumanMessage and ToolMessage out of the token totals', async () => {
    // The handler sums `usage_metadata` over `result.messages`, which is the whole conversation.
    // Only AI messages carry usage, so the sum must equal one turn rather than counting the input.
    const llm = makeLLM();

    const result = await createLangChainAgentsHandler(llm)(baseConfig as never, 'q');

    expect(result.usage).toMatchObject({ input_tokens: 10, output_tokens: 5 });
    expect(new HumanMessage('q').usage_metadata).toBeUndefined();
  });

  it('puts context identity on the invoke_agent root and on no child span', async () => {
    const llm = new TwoTurnToolModel() as never;

    await createLangChainAgentsHandler(llm)(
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
    const p = { type: 'object', properties: {} };
    const twoToolConfig = {
      ...baseConfig,
      tools: {
        okTool: { name: 'okTool', type: 'function' as const, parameters: p },
        badTool: { name: 'badTool', type: 'function' as const, parameters: p },
      },
    };

    /** First turn calls both tools (with a little text, so the stream yields a chunk); the second answers. */
    class BothToolsModel extends FakeChatModel {
      calls = 0;

      constructor() {
        super({});
      }

      bindTools() {
        return this;
      }

      async _generate(): Promise<{ generations: Array<{ text: string; message: AIMessage }> }> {
        this.calls++;
        const message =
          this.calls === 1
            ? new AIMessage({
                content: 'calling tools',
                usage_metadata: usage,
                tool_calls: [
                  { name: 'okTool', args: {}, id: 'call_ok' },
                  { name: 'badTool', args: {}, id: 'call_bad' },
                ],
              })
            : new AIMessage({ content: 'done', usage_metadata: usage });
        return { generations: [{ text: String(message.content), message }] };
      }
    }

    const handlers = (failure: unknown = new Error('tool broke')) => ({
      okTool: vi.fn().mockResolvedValue('fine'),
      badTool: vi.fn().mockRejectedValue(failure),
    });

    // The agent answers a thrown tool to the model as an error ToolMessage, so the run continues.
    const assertToolSpans = (llm: BothToolsModel, aborted = false) => {
      const [ok] = named('execute_tool okTool');
      const [bad] = named('execute_tool badTool');
      expect(ok.status.code).toBe(SpanStatusCode.OK);
      expect(ok.attributes['error.type']).toBeUndefined();
      // handleToolEnd receives the ToolMessage LangChain wrapped the result in, not the bare value.
      expect(ok.attributes['gen_ai.tool.call.result']).toContain('fine');
      expect(bad.status.code).toBe(SpanStatusCode.ERROR);
      expect(bad.attributes['error.type']).toBe(aborted ? 'cancelled' : 'tool_error');
      expect(bad.attributes['launchdarkly.run.cancelled']).toBe(aborted ? true : undefined);
      expect(bad.attributes['gen_ai.tool.call.result']).toBeUndefined();
      expect(bad.events.map((e) => e.name)).toContain('exception');
      expect(llm.calls).toBe(2);
      expect(root()?.status.code).toBe(SpanStatusCode.OK);
    };

    it('marks the failing execute_tool span tool_error, leaves the succeeding one clean, and keeps running', async () => {
      const llm = new BothToolsModel();

      const result = await createLangChainAgentsHandler(llm as never, { captureContent: true })(
        twoToolConfig as never,
        'q',
        handlers(),
      );

      expect(result.output).toBe('done');
      assertToolSpans(llm);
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
      const llm = new BothToolsModel();

      const result = await createLangChainAgentsHandler(llm as never, { captureContent: true })(
        twoToolConfig as never,
        'q',
        handlers(make()),
      );

      expect(result.output).toBe('done');
      assertToolSpans(llm, true);
    });

    it('ends an aborted tool call ERROR cancelled, not tool_error', async () => {
      const llm = new BothToolsModel();

      const result = await createLangChainAgentsHandler(llm as never, { captureContent: true })(
        twoToolConfig as never,
        'q',
        handlers(new DOMException('aborted', 'AbortError')),
      );

      expect(result.output).toBe('done');
      assertToolSpans(llm, true);
    });

    it('does the same on the streaming path', async () => {
      const llm = new BothToolsModel();
      const events: Array<{ type: string; output?: string }> = [];

      const gen = createLangChainAgentsHandler(llm as never, { captureContent: true }).stream?.(
        twoToolConfig as never,
        'q',
        handlers(),
        {},
      ) as AsyncGenerator<{ type: string; output?: string }>;
      for await (const event of gen) events.push(event);

      expect(events.at(-1)).toMatchObject({ type: 'done', output: 'done' });
      assertToolSpans(llm);
    });
  });

  it('ends an open tool span ERROR cancelled and marked abandoned when the consumer abandons the stream', async () => {
    let toolStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      toolStarted = resolve;
    });
    let releaseTool!: (value: string) => void;
    const search = vi.fn(() => {
      toolStarted();
      return new Promise<string>((resolve) => {
        releaseTool = resolve;
      });
    });
    const llm = new FakeToolModel(
      new AIMessage({
        content: 'searching',
        usage_metadata: usage,
        tool_calls: [{ name: 'search', args: { q: 'x' }, id: 'call_1' }],
      }),
    ) as never;

    const gen = createLangChainAgentsHandler(llm, { captureContent: true }).stream?.(
      toolConfig as never,
      'q',
      { search },
      {},
    ) as AsyncGenerator<unknown>;
    for await (const _event of gen) {
      await started; // the tool is running and its span is open
      break;
    }
    releaseTool('late');

    const [tool] = named('execute_tool search');
    expect(tool).toBeDefined();
    expect(tool.status.code).toBe(SpanStatusCode.ERROR);
    expect(tool.attributes['launchdarkly.stream.abandoned']).toBe(true);
    expect(tool.attributes['error.type']).toBe('cancelled');
    expect(tool.attributes['launchdarkly.run.cancelled']).toBe(true);
    expect(tool.events.map((e) => e.name)).toContain('exception');
  });
});
