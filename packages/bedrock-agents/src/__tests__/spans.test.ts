import { context, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Unlike `handler.test.ts`, this file does not mock `@opentelemetry/api`.
 *
 * A real tracer is required to observe whether in-flight chat/tool spans stay open after a
 * consumer `break`s the stream, and whether they are marked ERROR. The Strands SDK is still
 * mocked: `addHook` + `stream` fire Before* events without the matching After* so the handler
 * holds open child spans when the consumer stops.
 */

const {
  Agent,
  BeforeModelCallEvent,
  AfterModelCallEvent,
  BeforeToolCallEvent,
  AfterToolCallEvent,
  agentInstances,
  invokeScript,
} = vi.hoisted(() => {
  class BeforeModelCallEvent {}
  class AfterModelCallEvent {}
  class BeforeToolCallEvent {}
  class AfterToolCallEvent {}

  const agentInstances: Array<{ cancel: ReturnType<typeof vi.fn> }> = [];
  // A test sets `run` to script `invoke`; the default drives the original provider-down case.
  const invokeScript: { run?: (fire: (type: unknown, event: unknown) => void) => void } = {};

  class Agent {
    messages: unknown[] = [];
    cancel = vi.fn();
    private hooks = new Map<unknown, Array<(event: unknown) => void>>();

    constructor() {
      agentInstances.push(this);
    }

    addHook(eventType: unknown, cb: (event: unknown) => void) {
      const list = this.hooks.get(eventType) ?? [];
      list.push(cb);
      this.hooks.set(eventType, list);
    }

    fire(eventType: unknown, event: unknown) {
      for (const cb of this.hooks.get(eventType) ?? []) cb(event);
    }

    invoke = vi.fn(async () => {
      this.fire(BeforeModelCallEvent, { agent: this });
      if (invokeScript.run) invokeScript.run((type, event) => this.fire(type, event));
      throw new Error('provider down');
    });

    async *stream() {
      this.fire(BeforeModelCallEvent, { agent: this });
      this.fire(BeforeToolCallEvent, {
        toolUse: { name: 'lookup', toolUseId: 'tool-1', input: { q: 1 } },
      });
      yield {
        type: 'modelStreamUpdateEvent',
        event: { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'one' } },
      };
      yield {
        type: 'modelStreamUpdateEvent',
        event: { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'two' } },
      };
      this.fire(AfterModelCallEvent, {
        agent: this,
        stopData: { message: { content: [{ text: 'one two' }] }, stopReason: 'endTurn' },
      });
      this.fire(AfterToolCallEvent, {
        toolUse: { name: 'lookup', toolUseId: 'tool-1' },
        result: 'ok',
      });
      yield {
        type: 'agentResultEvent',
        result: {
          lastMessage: { content: [{ text: 'one two' }] },
          metrics: { accumulatedUsage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } },
        },
      };
    }
  }

  return {
    Agent,
    BeforeModelCallEvent,
    AfterModelCallEvent,
    BeforeToolCallEvent,
    AfterToolCallEvent,
    agentInstances,
    invokeScript,
  };
});

vi.mock('@strands-agents/sdk', () => ({
  Agent,
  BedrockModel: vi.fn(class {}),
  tool: vi.fn((definition) => definition),
  BeforeModelCallEvent,
  AfterModelCallEvent,
  BeforeToolCallEvent,
  AfterToolCallEvent,
}));

import { createBedrockAgentsHandler } from '../handler.js';

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
const contextManager = new AsyncLocalStorageContextManager();

const baseConfig = {
  model: { name: 'anthropic.claude-sonnet-4-5', region: 'us' },
  provider: { name: 'Bedrock' },
  instructions: 'You are helpful.',
};

const spans = () => exporter.getFinishedSpans();
const named = (prefix: string) => spans().filter((s) => s.name.startsWith(prefix));
const root = () => spans().find((s) => s.name === 'invoke_agent');

describe('bedrock-agents span tree against a real tracer', () => {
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
    agentInstances.length = 0;
    invokeScript.run = undefined;
    exporter.reset();
  });

  it('ends every span as cancelled when the consumer abandons the stream mid-flight', async () => {
    const gen = createBedrockAgentsHandler().stream?.(baseConfig as never, 'q', {}, {}) as AsyncGenerator<unknown>;
    for await (const _chunk of gen) break;

    const rootSpan = root();
    expect(rootSpan).toBeDefined();
    expect(rootSpan?.attributes['launchdarkly.stream.abandoned']).toBe(true);
    expect(rootSpan?.status.code).toBe(2); // ERROR
    expect(rootSpan?.attributes['error.type']).toBe('cancelled');
    expect(rootSpan?.attributes['launchdarkly.run.cancelled']).toBe(true);

    const [chat] = named('chat');
    const [tool] = named('execute_tool');
    expect(chat).toBeDefined();
    expect(tool).toBeDefined();
    expect(chat.attributes['launchdarkly.stream.abandoned']).toBe(true);
    expect(tool.attributes['launchdarkly.stream.abandoned']).toBe(true);
    expect(chat.status.code).toBe(2);
    expect(tool.status.code).toBe(2);
    expect(agentInstances[0].cancel).toHaveBeenCalled();
  });

  it('marks open child spans ERROR when invoke throws', async () => {
    await expect(createBedrockAgentsHandler()(baseConfig as never, 'q')).rejects.toThrow('provider down');

    const [chat] = named('chat');
    expect(root()?.status.code).toBe(2); // ERROR
    expect(chat).toBeDefined();
    expect(chat.status.code).toBe(2);
    expect(chat.attributes['launchdarkly.stream.abandoned']).toBeUndefined();
  });

  describe('a failed tool call', () => {
    const toolUse = { name: 'lookup', toolUseId: 'tool-1', input: { q: 1 } };
    // Strands reports a tool that threw as an error result plus `event.error`, so the result text
    // is present on the event and must still stay off the span.
    const toolEnds = (error: Error) => (fire: (type: unknown, event: unknown) => void) => {
      fire(BeforeToolCallEvent, { toolUse });
      fire(AfterToolCallEvent, { toolUse, error, result: { status: 'error', content: [{ text: error.message }] } });
    };
    const run = () => createBedrockAgentsHandler({ captureContent: true })(baseConfig as never, 'q');

    it('marks a failing execute_tool span tool_error, with the exception and no result', async () => {
      invokeScript.run = toolEnds(new Error('tool broke'));
      await expect(run()).rejects.toThrow('provider down');

      const [tool] = named('execute_tool');
      expect(tool.status.code).toBe(SpanStatusCode.ERROR);
      expect(tool.attributes['error.type']).toBe('tool_error');
      expect(tool.attributes['gen_ai.tool.call.result']).toBeUndefined();
      expect(tool.events.map((e) => e.name)).toContain('exception');
    });

    // Strands answers a tool the model asked for but that was not offered, and a hook-cancelled call,
    // with an error result and no `event.error`.
    const errorResultEnds = (text: string, agent?: unknown) => (fire: (type: unknown, event: unknown) => void) => {
      fire(BeforeToolCallEvent, { toolUse });
      fire(AfterToolCallEvent, { toolUse, agent, result: { status: 'error', content: [{ text }] } });
    };

    it('marks a Strands error result without event.error tool_error, with no result', async () => {
      invokeScript.run = errorResultEnds("Tool 'lookup' not found in registry");
      await expect(run()).rejects.toThrow('provider down');

      const [tool] = named('execute_tool');
      expect(tool.status.code).toBe(SpanStatusCode.ERROR);
      expect(tool.attributes['error.type']).toBe('tool_error');
      expect(tool.attributes['gen_ai.tool.call.result']).toBeUndefined();
      expect(tool.events.map((e) => e.name)).toContain('exception');
    });

    it('ends an error result from an aborted run ERROR cancelled, not tool_error', async () => {
      invokeScript.run = errorResultEnds('Tool execution cancelled', { cancelSignal: { aborted: true } });
      await expect(run()).rejects.toThrow('provider down');

      const [tool] = named('execute_tool');
      expect(tool.status.code).toBe(SpanStatusCode.ERROR);
      expect(tool.attributes['error.type']).toBe('cancelled');
      expect(tool.attributes['launchdarkly.run.cancelled']).toBe(true);
      expect(tool.attributes['gen_ai.tool.call.result']).toBeUndefined();
      expect(tool.events.map((e) => e.name)).toContain('exception');
    });

    it('ends a tool that failed on its own cancelled when the run was cancelled too', async () => {
      const error = new Error('tool broke');
      invokeScript.run = (fire) => {
        fire(BeforeToolCallEvent, { toolUse });
        fire(AfterToolCallEvent, {
          toolUse,
          error,
          agent: { cancelSignal: { aborted: true } },
          result: { status: 'error', content: [{ text: error.message }] },
        });
      };
      await expect(run()).rejects.toThrow('provider down');

      const [tool] = named('execute_tool');
      expect(tool.status.code).toBe(SpanStatusCode.ERROR);
      expect(tool.attributes['error.type']).toBe('cancelled');
      expect(tool.attributes['launchdarkly.run.cancelled']).toBe(true);
      expect(tool.attributes['gen_ai.tool.call.result']).toBeUndefined();
    });

    it('keeps a hook-cancelled call tool_error while the run goes on', async () => {
      invokeScript.run = errorResultEnds('Tool cancelled by hook', { cancelSignal: { aborted: false } });
      await expect(run()).rejects.toThrow('provider down');

      const [tool] = named('execute_tool');
      expect(tool.attributes['error.type']).toBe('tool_error');
      expect(tool.attributes['launchdarkly.run.cancelled']).toBeUndefined();
    });

    it('still ends a successful result OK with its result', async () => {
      invokeScript.run = (fire) => {
        fire(BeforeToolCallEvent, { toolUse });
        fire(AfterToolCallEvent, { toolUse, result: { status: 'success', content: [{ text: 'fine' }] } });
      };
      await expect(run()).rejects.toThrow('provider down');

      const [tool] = named('execute_tool');
      expect(tool.status.code).toBe(SpanStatusCode.OK);
      expect(tool.attributes['error.type']).toBeUndefined();
      expect(tool.attributes['gen_ai.tool.call.result']).toBeDefined();
    });

    it('marks a tool span still open when the run fails tool_error', async () => {
      invokeScript.run = (fire) => fire(BeforeToolCallEvent, { toolUse });
      await expect(run()).rejects.toThrow('provider down');

      const [tool] = named('execute_tool');
      expect(tool.status.code).toBe(SpanStatusCode.ERROR);
      expect(tool.attributes['error.type']).toBe('tool_error');
      expect(tool.attributes['gen_ai.tool.call.result']).toBeUndefined();
      expect(tool.events.map((e) => e.name)).toContain('exception');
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
      invokeScript.run = toolEnds(make());
      await expect(run()).rejects.toThrow('provider down');

      const [tool] = named('execute_tool');
      expect(tool.status.code).toBe(SpanStatusCode.ERROR);
      expect(tool.attributes['error.type']).toBe('cancelled');
      expect(tool.attributes['launchdarkly.run.cancelled']).toBe(true);
    });

    it('ends an aborted tool call ERROR cancelled, not tool_error', async () => {
      invokeScript.run = toolEnds(new DOMException('aborted', 'AbortError') as Error);
      await expect(run()).rejects.toThrow('provider down');

      const [tool] = named('execute_tool');
      expect(tool.status.code).toBe(SpanStatusCode.ERROR);
      expect(tool.attributes['error.type']).toBe('cancelled');
      expect(tool.attributes['launchdarkly.run.cancelled']).toBe(true);
      expect(tool.attributes['gen_ai.tool.call.result']).toBeUndefined();
      expect(tool.events.map((e) => e.name)).toContain('exception');
    });

    it('ends an abandoned tool span ERROR cancelled and marked abandoned', async () => {
      const gen = createBedrockAgentsHandler({ captureContent: true }).stream?.(
        baseConfig as never,
        'q',
        {},
        {},
      ) as AsyncGenerator<unknown>;
      for await (const _chunk of gen) break;

      const [tool] = named('execute_tool');
      expect(tool.status.code).toBe(SpanStatusCode.ERROR);
      expect(tool.attributes['launchdarkly.stream.abandoned']).toBe(true);
      expect(tool.attributes['error.type']).toBe('cancelled');
      expect(tool.attributes['launchdarkly.run.cancelled']).toBe(true);
    });
  });
});
