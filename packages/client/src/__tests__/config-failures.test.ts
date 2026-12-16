/**
 * How `config()` reports a call that fails or that the app cancels.
 *
 * - A cancelled call (an abort the handler raises, or a stream the app abandons) is a failure:
 *   `$ld:ai:generation:error` once, `$ld:ai:duration:total` once, and the handler's root span ends
 *   ERROR with `error.type` `cancelled` and `launchdarkly.run.cancelled`.
 * - A failed or cancelled call sends the token events for what it spent before it ended, once. A
 *   failure before any usage sends none.
 * - Shadow requests follow the same rules under their `$ld:ai-shadow:` keys.
 * - Judges are unchanged. A handler called directly still ends its abandoned spans cancelled, and
 *   sends no events.
 */
import { context as otelContext, type Span, SpanStatusCode } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@launchdarkly/node-server-sdk', () => ({ init: vi.fn() }));

import { config } from '../client.js';
import { failureErrorType, failureStatusCode, isCancellation, markSpanFailed } from '../errors.js';
import { initClient, shutdown } from '../lifecycle.js';
import { runShadow, waitForShadowsForTesting } from '../shadow-requests.js';
import { executeAndStream, executeAndTrack } from '../tracking.js';
import type { LDClientInterface, LDContext, ProviderHandler, ShadowTask, StreamEvent } from '../types.js';
import { createRunUsage, endSpanOnce, reportSpentUsage, type SpanUsage } from '../utils.js';

const CONTEXT: LDContext = { kind: 'user', key: 'u1' };
const BOOKKEEPING = new Set(['$ld:ai:sdk:usage', '$ld:ai:sdk:info']);

const exporter = new InMemorySpanExporter();
const tracer = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }).getTracer('test');
const contextManager = new AsyncLocalStorageContextManager();

type FakeClient = LDClientInterface & { track: ReturnType<typeof vi.fn> };

function variation(provider = 'TestProvider', extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    _ldMeta: { enabled: true, variationKey: 'a', version: 1, mode: 'messages' },
    model: { name: 'gpt-4' },
    provider: { name: provider },
    instructions: 'Be helpful.',
    ...extra,
  };
}

function makeClient(value: Record<string, unknown> = variation(), reason: unknown = { kind: 'FALLTHROUGH' }) {
  return {
    variation: vi.fn().mockResolvedValue(value),
    variationDetail: vi.fn().mockResolvedValue({ value, reason }),
    track: vi.fn(),
    flush: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as FakeClient;
}

/** Every `$ld:ai*` event, as `[key, value]`, without the SDK's own bookkeeping events. */
const tracked = (client: FakeClient): Array<[string, unknown]> =>
  client.track.mock.calls.filter((c) => !BOOKKEEPING.has(c[0])).map((c) => [c[0], c[3]]);
const keys = (client: FakeClient) => tracked(client).map(([key]) => key);
const eventValue = (client: FakeClient, key: string) => tracked(client).find(([k]) => k === key)?.[1];
const count = (client: FakeClient, key: string) => keys(client).filter((k) => k === key).length;

const rootSpan = (): ReadableSpan => {
  const roots = exporter.getFinishedSpans().filter((s) => s.name === 'invoke_agent');
  expect(roots).toHaveLength(1);
  return roots[0];
};

/** One completed model turn's usage, as a handler reports it. */
const turn = (input: number, output: number): SpanUsage => ({ input, output, cacheRead: 0, cacheCreation: 0 });

const abortError = () => {
  const error = new Error('This operation was aborted');
  error.name = 'AbortError';
  return error;
};

/** A model call that never returns, rejecting with the signal's reason when it aborts, as a provider SDK does. */
const hang = (signal: AbortSignal | undefined) =>
  new Promise<never>((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });

/**
 * A provider handler built the way the LaunchDarkly handler packages build theirs: a root span, a
 * `createRunUsage()` run total handed to `reportSpentUsage`, `markSpanFailed` on a throw, `endSpanOnce(span, ended, true)` when its
 * stream is abandoned. `turns` is what each model turn reports; `failAfter` throws after that many.
 */
function agentHandler(
  opts: {
    turns?: SpanUsage[];
    failAfter?: number;
    error?: unknown;
    provider?: string;
    mode?: 'messages' | 'agent';
    /** After this many turns the next one never returns, until the run's signal aborts it. */
    hangAfter?: number;
    /** With `hangAfter`, the hung turn ignores the signal too. */
    ignoreSignal?: boolean;
  } = {},
) {
  const turns = opts.turns ?? [turn(10, 5)];
  const error = opts.error ?? Object.assign(new Error('provider down'), { status: 503 });
  const run = async (variables: Record<string, unknown>, onTurn?: (index: number) => Promise<void>) => {
    const runUsage = createRunUsage();
    const signal = reportSpentUsage(variables, runUsage);
    for (let i = 0; i < turns.length; i++) {
      if (opts.hangAfter === i) await hang(opts.ignoreSignal ? undefined : signal);
      if (opts.failAfter === i) throw error;
      runUsage.add(turns[i]);
      await onTurn?.(i);
    }
    if (opts.failAfter === turns.length) throw error;
    return runUsage;
  };
  const handler = (async (_config, _input, _tools, variables = {}) =>
    tracer.startActiveSpan('invoke_agent', async (span) => {
      try {
        const usage = await run(variables);
        span.setStatus({ code: SpanStatusCode.OK });
        return { output: 'answer', usage: { input_tokens: usage.total.input, output_tokens: usage.total.output } };
      } catch (err) {
        markSpanFailed(span, err);
        throw err;
      } finally {
        span.end();
      }
    })) as ProviderHandler;
  handler.providesFor = [opts.provider ?? 'TestProvider', opts.mode ?? 'messages'];
  handler.stream = async function* (_config, _input, _tools, variables = {}) {
    const span: Span = tracer.startSpan('invoke_agent');
    const ended = new Set<Span>();
    const runUsage = createRunUsage();
    reportSpentUsage(variables, runUsage);
    try {
      for (let i = 0; i < turns.length; i++) {
        if (opts.failAfter === i) throw error;
        yield { type: 'chunk' as const, text: `turn ${i} ` };
        runUsage.add(turns[i]);
      }
      if (opts.failAfter === turns.length) throw error;
      span.setStatus({ code: SpanStatusCode.OK });
      endSpanOnce(span, ended);
      yield {
        type: 'done' as const,
        usage: { input_tokens: runUsage.total.input, output_tokens: runUsage.total.output },
      };
    } catch (err) {
      markSpanFailed(span, err);
      endSpanOnce(span, ended);
      throw err;
    } finally {
      endSpanOnce(span, ended, true);
    }
  };
  return handler;
}

beforeAll(() => {
  contextManager.enable();
  otelContext.setGlobalContextManager(contextManager);
});

afterAll(() => {
  otelContext.disable();
});

let client: FakeClient;

beforeEach(async () => {
  await shutdown();
  exporter.reset();
  client = makeClient();
  await initClient(client);
});

afterEach(async () => {
  await shutdown();
});

describe('config().invoke() failures', () => {
  it('reports an aborted call as one error and one duration, and a cancelled root span', async () => {
    const handler = agentHandler({ turns: [], failAfter: 0, error: abortError() });

    await expect(config({ key: 'flag', handler }).invoke('hi', CONTEXT)).rejects.toThrow('aborted');

    expect(keys(client)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
    const root = rootSpan();
    expect(root.status.code).toBe(SpanStatusCode.ERROR);
    expect(root.attributes['error.type']).toBe('cancelled');
    expect(root.attributes['launchdarkly.run.cancelled']).toBe(true);
  });

  it('sends the tokens an aborted call spent before the abort, once', async () => {
    const handler = agentHandler({ turns: [turn(12, 4)], failAfter: 1, error: abortError() });

    await expect(config({ key: 'flag', handler }).invoke('hi', CONTEXT)).rejects.toThrow();

    expect(count(client, '$ld:ai:generation:error')).toBe(1);
    expect(count(client, '$ld:ai:duration:total')).toBe(1);
    expect(eventValue(client, '$ld:ai:tokens:total')).toBe(16);
    expect(eventValue(client, '$ld:ai:tokens:input')).toBe(12);
    expect(eventValue(client, '$ld:ai:tokens:output')).toBe(4);
    expect(count(client, '$ld:ai:tokens:total')).toBe(1);
    expect(keys(client)).not.toContain('$ld:ai:generation:success');
  });

  it('sends the tokens an agent-mode run spent when its second model turn fails', async () => {
    client = makeClient(variation('TestProvider', { _ldMeta: { enabled: true, variationKey: 'a', mode: 'agent' } }));
    await shutdown();
    await initClient(client);
    const handler = agentHandler({ turns: [turn(100, 20), turn(50, 10)], failAfter: 1, mode: 'agent' });

    await expect(config({ key: 'flag', handler }).invoke('hi', CONTEXT)).rejects.toThrow('provider down');

    expect(keys(client)).toEqual([
      '$ld:ai:duration:total',
      '$ld:ai:generation:error',
      '$ld:ai:tokens:total',
      '$ld:ai:tokens:input',
      '$ld:ai:tokens:output',
    ]);
    expect(eventValue(client, '$ld:ai:tokens:total')).toBe(120);
    const root = rootSpan();
    expect(root.attributes['error.type']).toBe('Error');
    expect(root.attributes['http.response.status_code']).toBe(503);
    expect(root.attributes['launchdarkly.run.cancelled']).toBeUndefined();
  });

  it('sends no token events for a failure before any usage', async () => {
    const handler = agentHandler({ turns: [turn(10, 5)], failAfter: 0 });

    await expect(config({ key: 'flag', handler }).invoke('hi', CONTEXT)).rejects.toThrow();

    expect(keys(client)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
  });

  it('sends no token events for a handler that reports nothing about its spend', async () => {
    const handler = (async () => {
      throw new TypeError('bad request');
    }) as ProviderHandler;
    handler.providesFor = ['TestProvider', 'messages'];

    await expect(config({ key: 'flag', handler }).invoke('hi', CONTEXT)).rejects.toThrow('bad request');

    expect(keys(client)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
  });

  it('still sends a success with its tokens once', async () => {
    const handler = agentHandler({ turns: [turn(10, 5)] });

    await config({ key: 'flag', handler }).invoke('hi', CONTEXT);

    expect(count(client, '$ld:ai:generation:success')).toBe(1);
    expect(count(client, '$ld:ai:generation:error')).toBe(0);
    expect(count(client, '$ld:ai:tokens:total')).toBe(1);
    expect(eventValue(client, '$ld:ai:tokens:total')).toBe(15);
  });
});

describe('config().stream() failures and cancellation', () => {
  const read = async (stream: AsyncGenerator<StreamEvent>, stopAfterChunks = Number.POSITIVE_INFINITY) => {
    const seen: StreamEvent[] = [];
    for await (const event of stream) {
      seen.push(event);
      if (seen.filter((e) => e.type === 'chunk').length >= stopAfterChunks) break;
    }
    return seen;
  };

  it('reports a stream the app abandons as a cancelled call, with the tokens it spent', async () => {
    const handler = agentHandler({ turns: [turn(8, 2), turn(30, 6)] });

    // The first turn's usage is added after its chunk is read, so stop after the second chunk.
    await read(config({ key: 'flag', handler }).stream('hi', CONTEXT), 2);

    expect(keys(client)).toEqual([
      '$ld:ai:duration:total',
      '$ld:ai:generation:error',
      '$ld:ai:tokens:total',
      '$ld:ai:tokens:input',
      '$ld:ai:tokens:output',
    ]);
    expect(eventValue(client, '$ld:ai:tokens:total')).toBe(10);
    const root = rootSpan();
    expect(root.status.code).toBe(SpanStatusCode.ERROR);
    expect(root.attributes['error.type']).toBe('cancelled');
    expect(root.attributes['launchdarkly.run.cancelled']).toBe(true);
    expect(root.attributes['launchdarkly.stream.abandoned']).toBe(true);
  });

  it('reports a stream returned before any usage as cancelled, with no token events', async () => {
    const handler = agentHandler({ turns: [turn(8, 2)] });
    const stream = config({ key: 'flag', handler }).stream('hi', CONTEXT);

    expect((await stream.next()).value).toEqual({ type: 'chunk', text: 'turn 0 ' });
    await stream.return(undefined);

    expect(keys(client)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
    expect(rootSpan().attributes['error.type']).toBe('cancelled');
  });

  it('reports a stream whose consumer throws mid-iteration as cancelled, once', async () => {
    const handler = agentHandler({ turns: [turn(8, 2), turn(1, 1)] });
    const consume = async () => {
      for await (const event of config({ key: 'flag', handler }).stream('hi', CONTEXT)) {
        if (event.type === 'chunk' && event.text === 'turn 1 ') throw new Error('render failed');
      }
    };

    await expect(consume()).rejects.toThrow('render failed');

    expect(count(client, '$ld:ai:generation:error')).toBe(1);
    expect(count(client, '$ld:ai:duration:total')).toBe(1);
    expect(eventValue(client, '$ld:ai:tokens:total')).toBe(10);
    expect(rootSpan().attributes['error.type']).toBe('cancelled');
  });

  it('sends the tokens a stream spent when it errors after reporting usage', async () => {
    const handler = agentHandler({ turns: [turn(40, 9)], failAfter: 1 });

    await expect(read(config({ key: 'flag', handler }).stream('hi', CONTEXT))).rejects.toThrow('provider down');

    expect(keys(client)).toEqual([
      '$ld:ai:duration:total',
      '$ld:ai:generation:error',
      '$ld:ai:tokens:total',
      '$ld:ai:tokens:input',
      '$ld:ai:tokens:output',
    ]);
    expect(eventValue(client, '$ld:ai:tokens:input')).toBe(40);
    const root = rootSpan();
    expect(root.attributes['error.type']).toBe('Error');
    expect(root.attributes['http.response.status_code']).toBe(503);
  });

  it('sends no token events for a stream that fails before any usage', async () => {
    const handler = agentHandler({ turns: [turn(40, 9)], failAfter: 0 });

    await expect(read(config({ key: 'flag', handler }).stream('hi', CONTEXT))).rejects.toThrow();

    expect(keys(client)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
  });

  it('reports a completed stream as one success, even when the consumer stops after done', async () => {
    const handler = agentHandler({ turns: [turn(3, 1)] });
    const stream = config({ key: 'flag', handler }).stream('hi', CONTEXT);
    for await (const event of stream) {
      if (event.type === 'done') break;
    }

    expect(count(client, '$ld:ai:generation:success')).toBe(1);
    expect(count(client, '$ld:ai:generation:error')).toBe(0);
    expect(rootSpan().status.code).toBe(SpanStatusCode.OK);
  });

  it('reports a stream cancelled while its judges run as one success', async () => {
    let releaseJudge: () => void = () => {};
    let judgeStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      judgeStarted = resolve;
    });
    const judge = (async () => {
      judgeStarted();
      await new Promise<void>((resolve) => {
        releaseJudge = resolve;
      });
      return { output: '{"score":0.9,"reasoning":"fine"}', usage: { input_tokens: 1, output_tokens: 1 } };
    }) as ProviderHandler;
    judge.providesFor = ['JudgeProvider', 'messages'];
    const judged = makeClient(
      variation('TestProvider', { judgeConfiguration: { judges: [{ key: 'judge', samplingRate: 1 }] } }),
    );
    judged.variation.mockImplementation(async (key: string) =>
      key === 'judge'
        ? {
            _ldMeta: { enabled: true, variationKey: 'judge-v', version: 1, mode: 'messages' },
            model: { name: 'judge-model' },
            provider: { name: 'JudgeProvider' },
            instructions: 'Score it.',
            evaluationMetricKey: 'quality',
          }
        : variation('TestProvider', { judgeConfiguration: { judges: [{ key: 'judge', samplingRate: 1 }] } }),
    );
    await shutdown();
    await initClient(judged);
    client = judged;
    const stream = config({ key: 'flag', handler: [agentHandler({ turns: [turn(6, 2)] }), judge] }).stream(
      'hi',
      CONTEXT,
    );

    // Drain the model: the chunk, then the call that runs it to success and starts the judges.
    expect((await stream.next()).value).toEqual({ type: 'chunk', text: 'turn 0 ' });
    const pending = stream.next();
    await started;
    // The app cancels while the judge is still running.
    const cancelled = stream.return(undefined);
    releaseJudge();
    await pending;
    await cancelled;

    const served = tracked(client)
      .map(([key]) => key)
      .filter((key) => key.startsWith('$ld:ai:generation'));
    expect(served.filter((key) => key === '$ld:ai:generation:success')).toHaveLength(2); // the served call and the judge's own call
    expect(served).not.toContain('$ld:ai:generation:error');
    const roots = exporter.getFinishedSpans().filter((s) => s.name === 'invoke_agent');
    expect(roots.every((root) => root.status.code === SpanStatusCode.OK)).toBe(true);
  });

  it('leaves the spans of a blocking-handler fallback OK when the app cancels after it returned', async () => {
    const blocking = agentHandler({ turns: [turn(7, 3)] });
    blocking.stream = undefined;
    const stream = config({ key: 'flag', handler: blocking }).stream('hi', CONTEXT);

    await stream.next();
    await stream.return(undefined);

    expect(count(client, '$ld:ai:generation:error')).toBe(1);
    const root = rootSpan();
    expect(root.status.code).toBe(SpanStatusCode.OK);
    expect(root.attributes['error.type']).toBeUndefined();
    expect(root.attributes['launchdarkly.run.cancelled']).toBeUndefined();
  });

  it('reports a cancelled blocking-handler fallback with the usage it returned', async () => {
    const handler = (async () => ({
      output: 'whole answer',
      usage: { input_tokens: 7, output_tokens: 3 },
    })) as ProviderHandler;
    handler.providesFor = ['TestProvider', 'messages'];
    const stream = config({ key: 'flag', handler }).stream('hi', CONTEXT);

    await stream.next();
    await stream.return(undefined);

    expect(keys(client)).toEqual([
      '$ld:ai:duration:total',
      '$ld:ai:generation:error',
      '$ld:ai:tokens:total',
      '$ld:ai:tokens:input',
      '$ld:ai:tokens:output',
    ]);
    expect(eventValue(client, '$ld:ai:tokens:total')).toBe(10);
  });
});

describe('shadow requests follow the same rules', () => {
  function shadowVariation() {
    return variation('TestProvider', {
      shadowConfiguration: {
        shadows: {
          fallthrough: [
            {
              id: 'shadow-1',
              variationKey: 'b',
              samplingRate: 1,
              endsAt: Date.now() + 3_600_000,
              ownerKind: 'member',
              ownerId: 'member-1',
            },
          ],
        },
        variations: {
          b: {
            _ldMeta: { enabled: true, variationKey: 'b', version: 2, mode: 'messages' },
            model: { name: 'shadow-model' },
            provider: { name: 'ShadowProvider' },
            instructions: 'Shadow.',
          },
        },
      },
    });
  }

  const shadowKeys = () => keys(client).filter((key) => key.startsWith('$ld:ai-shadow:'));

  beforeEach(async () => {
    await shutdown();
    client = makeClient(shadowVariation());
    await initClient(client);
  });

  it('sends the tokens a failed shadow spent under its shadow keys, once', async () => {
    const primary = agentHandler();
    const shadow = agentHandler({ provider: 'ShadowProvider', turns: [turn(21, 4)], failAfter: 1 });

    await config({ key: 'flag', handler: [primary, shadow] }).invoke('hi', CONTEXT);
    await waitForShadowsForTesting();

    expect(shadowKeys()).toEqual([
      '$ld:ai-shadow:duration:total',
      '$ld:ai-shadow:generation:error',
      '$ld:ai-shadow:tokens:total',
      '$ld:ai-shadow:tokens:input',
      '$ld:ai-shadow:tokens:output',
    ]);
    expect(eventValue(client, '$ld:ai-shadow:tokens:total')).toBe(25);
    // The served call's own events are untouched.
    expect(count(client, '$ld:ai:generation:success')).toBe(1);
    expect(count(client, '$ld:ai:generation:error')).toBe(0);
  });

  it('reports a cancelled shadow as a failure with a cancelled root span', async () => {
    const primary = agentHandler();
    const shadow = agentHandler({ provider: 'ShadowProvider', turns: [turn(5, 1)], failAfter: 1, error: abortError() });

    await config({ key: 'flag', handler: [primary, shadow] }).invoke('hi', CONTEXT);
    await waitForShadowsForTesting();

    expect(shadowKeys()).toEqual([
      '$ld:ai-shadow:duration:total',
      '$ld:ai-shadow:generation:error',
      '$ld:ai-shadow:tokens:total',
      '$ld:ai-shadow:tokens:input',
      '$ld:ai-shadow:tokens:output',
    ]);
    const shadowRoot = exporter
      .getFinishedSpans()
      .filter((s) => s.name === 'invoke_agent')
      .find((s) => s.status.code === SpanStatusCode.ERROR);
    expect(shadowRoot?.attributes['error.type']).toBe('cancelled');
    expect(shadowRoot?.attributes['launchdarkly.run.cancelled']).toBe(true);
  });

  it('sends no shadow token events for a shadow that fails before any usage', async () => {
    const primary = agentHandler();
    const shadow = agentHandler({ provider: 'ShadowProvider', failAfter: 0 });

    await config({ key: 'flag', handler: [primary, shadow] }).invoke('hi', CONTEXT);
    await waitForShadowsForTesting();

    expect(shadowKeys()).toEqual(['$ld:ai-shadow:duration:total', '$ld:ai-shadow:generation:error']);
  });

  it('applies the same rules to a deferred shadow run with runShadow', async () => {
    const primary = agentHandler();
    const shadow = agentHandler({ provider: 'ShadowProvider', turns: [turn(6, 2)], failAfter: 1 });
    const { shadowTasks } = await config({ key: 'flag', handler: [primary, shadow], skipShadows: true }).invoke(
      'hi',
      CONTEXT,
    );
    const tasks: ShadowTask[] = shadowTasks ?? [];
    expect(tasks).toHaveLength(1);

    const result = await runShadow(tasks[0], [shadow]);

    expect(result.error).toBe('provider down');
    expect(shadowKeys()).toEqual([
      '$ld:ai-shadow:duration:total',
      '$ld:ai-shadow:generation:error',
      '$ld:ai-shadow:tokens:total',
      '$ld:ai-shadow:tokens:input',
      '$ld:ai-shadow:tokens:output',
    ]);
  });

  /** The sampled shadow task for one served call, with its timeout shortened to `timeoutSeconds`. */
  const shadowTask = async (shadow: ProviderHandler, timeoutSeconds: number): Promise<ShadowTask> => {
    const { shadowTasks } = await config({
      key: 'flag',
      handler: [agentHandler(), shadow],
      skipShadows: true,
    }).invoke('hi', CONTEXT);
    expect(shadowTasks).toHaveLength(1);
    return { ...(shadowTasks as ShadowTask[])[0], timeoutSeconds };
  };
  // The served call succeeds, so a root that did not end OK is the shadow's.
  const shadowRoots = () =>
    exporter.getFinishedSpans().filter((s) => s.name === 'invoke_agent' && s.status.code !== SpanStatusCode.OK);

  it('cancels a timed-out shadow: its root ends cancelled, its spent tokens are sent, and its error is timeout', async () => {
    const shadow = agentHandler({ provider: 'ShadowProvider', turns: [turn(14, 3), turn(1, 1)], hangAfter: 1 });
    const task = await shadowTask(shadow, 0.05);

    const result = await runShadow(task, [shadow]);

    expect(result.error).toBe('timeout');
    expect(shadowKeys()).toEqual([
      '$ld:ai-shadow:duration:total',
      '$ld:ai-shadow:generation:error',
      '$ld:ai-shadow:tokens:total',
      '$ld:ai-shadow:tokens:input',
      '$ld:ai-shadow:tokens:output',
    ]);
    expect(eventValue(client, '$ld:ai-shadow:tokens:total')).toBe(17);
    const roots = shadowRoots();
    expect(roots).toHaveLength(1);
    expect(roots[0].status.code).toBe(SpanStatusCode.ERROR);
    expect(roots[0].attributes['error.type']).toBe('cancelled');
    expect(roots[0].attributes['launchdarkly.run.cancelled']).toBe(true);
  });

  it('cancels a shadow that config() runs in the background when it times out', async () => {
    const shadow = agentHandler({ provider: 'ShadowProvider', turns: [turn(5, 2), turn(1, 1)], hangAfter: 1 });

    await config({ key: 'flag', handler: [agentHandler(), shadow], shadowTimeoutSeconds: 0.05 }).invoke('hi', CONTEXT);
    await waitForShadowsForTesting();

    expect(count(client, '$ld:ai-shadow:generation:error')).toBe(1);
    expect(eventValue(client, '$ld:ai-shadow:tokens:total')).toBe(7);
    expect(shadowRoots()[0]?.attributes['error.type']).toBe('cancelled');
    // The served call is untouched.
    expect(count(client, '$ld:ai:generation:success')).toBe(1);
  });

  it('still tracks a timed-out shadow whose handler ignores the signal, with what it spent', async () => {
    const shadow = agentHandler({
      provider: 'ShadowProvider',
      turns: [turn(9, 1), turn(1, 1)],
      hangAfter: 1,
      ignoreSignal: true,
    });
    const task = await shadowTask(shadow, 0.05);

    const result = await runShadow(task, [shadow]);

    expect(result.error).toBe('timeout');
    expect(count(client, '$ld:ai-shadow:generation:error')).toBe(1);
    expect(eventValue(client, '$ld:ai-shadow:tokens:total')).toBe(10);
    // A handler that ignores the signal cannot be stopped, so its root is still open.
    expect(shadowRoots()).toHaveLength(0);
  });

  it('gives a shadow that finishes in time a signal that never aborts', async () => {
    let seen: AbortSignal | undefined;
    const shadow = (async (_config, _input, _tools, variables = {}) => {
      seen = reportSpentUsage(variables, createRunUsage());
      return { output: 'ok', usage: { input_tokens: 1, output_tokens: 1 } };
    }) as ProviderHandler;
    shadow.providesFor = ['ShadowProvider', 'messages'];
    const task = await shadowTask(shadow, 0.05);

    const result = await runShadow(task, [shadow]);
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(result.error).toBeUndefined();
    expect(seen).toBeInstanceOf(AbortSignal);
    expect(seen?.aborted).toBe(false);
  });
});

describe('callers outside config() are unchanged', () => {
  it('sends no token events for a failed call without the spent-usage report (judges)', async () => {
    const handler = agentHandler({ turns: [turn(10, 5)], failAfter: 1 });
    const cfg = { model: { name: 'm' }, provider: { name: 'TestProvider' } };

    await expect(
      executeAndTrack({
        configKey: 'judge',
        config: cfg as never,
        meta: { enabled: true },
        userContext: CONTEXT,
        handler,
      }),
    ).rejects.toThrow();

    expect(keys(client)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
  });

  it('marks an abandoned stream without the report cancelled and sends no error', async () => {
    const handler = agentHandler({ turns: [turn(8, 2), turn(1, 1)] });
    const cfg = { model: { name: 'm' }, provider: { name: 'TestProvider' } };

    for await (const event of executeAndStream({
      configKey: 'node',
      config: cfg as never,
      meta: { enabled: true },
      userContext: CONTEXT,
      handler,
    })) {
      if (event.type === 'chunk') break;
    }

    expect(keys(client)).toEqual([]);
    const root = rootSpan();
    expect(root.status.code).toBe(SpanStatusCode.ERROR);
    expect(root.attributes['error.type']).toBe('cancelled');
    expect(root.attributes['launchdarkly.stream.abandoned']).toBe(true);
    expect(root.attributes['launchdarkly.run.cancelled']).toBe(true);
  });

  it('ends an abandoned root cancelled for a handler called directly, with no events', async () => {
    const handler = agentHandler({ turns: [turn(8, 2)] });
    const stream = handler.stream?.({} as never, 'hi', {}, {});
    await stream?.next();
    await stream?.return(undefined);

    expect(keys(client)).toEqual([]);
    const root = rootSpan();
    expect(root.status.code).toBe(SpanStatusCode.ERROR);
    expect(root.attributes['error.type']).toBe('cancelled');
    expect(root.attributes['launchdarkly.stream.abandoned']).toBe(true);
    expect(root.attributes['launchdarkly.run.cancelled']).toBe(true);
  });
});

describe('error helpers', () => {
  class RateLimitError extends Error {}
  class APIUserAbortError extends Error {}

  it('names an error by its class, its constructor when the name is generic, or _OTHER', () => {
    const named = new Error('x');
    named.name = 'APIConnectionError';
    expect(failureErrorType(named)).toBe('APIConnectionError');
    expect(failureErrorType(new RateLimitError('slow down'))).toBe('RateLimitError');
    expect(failureErrorType(new TypeError('x'))).toBe('TypeError');
    expect(failureErrorType(new Error('x'))).toBe('Error');
    expect(failureErrorType('boom')).toBe('Error');
    expect(failureErrorType({ message: 'not an error' })).toBe('_OTHER');
  });

  it('treats AbortError and APIUserAbortError, here or on the cause, as a cancellation', () => {
    expect(isCancellation(abortError())).toBe(true);
    expect(isCancellation(new APIUserAbortError('stop'))).toBe(true);
    expect(isCancellation(new Error('wrapped', { cause: abortError() }))).toBe(true);
    expect(isCancellation(new Error('x'))).toBe(false);
    expect(failureErrorType(new APIUserAbortError('stop'))).toBe('cancelled');
  });

  it('reads the HTTP status from status, statusCode, AWS $metadata, or the cause', () => {
    expect(failureStatusCode({ status: 429 })).toBe(429);
    expect(failureStatusCode({ statusCode: 500 })).toBe(500);
    expect(failureStatusCode({ $metadata: { httpStatusCode: 400 } })).toBe(400);
    expect(failureStatusCode(new Error('x', { cause: { status: 401 } }))).toBe(401);
    expect(failureStatusCode(new Error('x'))).toBeUndefined();
  });

  it('marks a span failed with the error type, status code and exception', () => {
    const span = tracer.startSpan('s');
    markSpanFailed(span, Object.assign(new RateLimitError('slow down'), { status: 429 }));
    span.end();
    const [ended] = exporter.getFinishedSpans();
    expect(ended.status).toEqual({ code: SpanStatusCode.ERROR, message: 'slow down' });
    expect(ended.attributes['error.type']).toBe('RateLimitError');
    expect(ended.attributes['http.response.status_code']).toBe(429);
    expect(ended.events.map((e) => e.name)).toEqual(['exception']);
  });

  it('lets a cancellation win over a tool_error label, and leaves any other label alone', () => {
    const mark = (error: unknown, type: string) => {
      const span = tracer.startSpan('s');
      markSpanFailed(span, error, type);
      span.end();
      return exporter.getFinishedSpans().at(-1)?.attributes;
    };
    const aborted = new Error('tool failed', { cause: new APIUserAbortError('stop') });
    expect(mark(aborted, 'tool_error')).toMatchObject({
      'error.type': 'cancelled',
      'launchdarkly.run.cancelled': true,
    });
    expect(mark(new Error('x'), 'tool_error')).toMatchObject({ 'error.type': 'tool_error' });
    expect(mark(new Error('x'), 'tool_error')?.['launchdarkly.run.cancelled']).toBeUndefined();
    expect(mark(aborted, 'RateLimitError')).toMatchObject({ 'error.type': 'RateLimitError' });
  });

  it('reads the spent usage a handler reports only under a caller that asked for it', () => {
    const report: { spentUsage?: () => SpanUsage | undefined } = {};
    const withReport = { [Symbol.for('@launchdarkly/ai-server:run-report')]: report } as Record<string, unknown>;
    reportSpentUsage(withReport, () => turn(1, 2));
    expect(report.spentUsage?.()).toEqual(turn(1, 2));
    expect(() => reportSpentUsage({}, () => turn(1, 2))).not.toThrow();
    expect(() => reportSpentUsage(undefined, () => turn(1, 2))).not.toThrow();
  });

  it('ignores a run report the caller puts in the variables', async () => {
    const planted: { spentUsage?: () => SpanUsage | undefined; signal?: AbortSignal } = {};
    const variables = { [Symbol.for('@launchdarkly/ai-server:run-report')]: planted } as Record<string, unknown>;
    const handler = agentHandler({ turns: [turn(11, 2)], failAfter: 1 });

    await expect(config({ key: 'flag', handler }).invoke('hi', CONTEXT, variables)).rejects.toThrow();

    expect(planted.spentUsage).toBeUndefined();
    expect(eventValue(client, '$ld:ai:tokens:total')).toBe(13);
  });

  it('passes no caller-planted run report to a handler whose caller asked for none', async () => {
    const planted: { spentUsage?: () => SpanUsage | undefined } = {};
    let signal: AbortSignal | undefined = new AbortController().signal;
    const handler = (async (_config, _input, _tools, variables = {}) => {
      signal = reportSpentUsage(variables, () => turn(1, 1));
      throw new Error('judge down');
    }) as ProviderHandler;
    handler.providesFor = ['TestProvider', 'messages'];

    await expect(
      executeAndTrack({
        configKey: 'judge',
        config: { model: { name: 'm' }, provider: { name: 'TestProvider' } } as never,
        meta: { enabled: true },
        userContext: CONTEXT,
        handler,
        variables: { [Symbol.for('@launchdarkly/ai-server:run-report')]: planted },
      }),
    ).rejects.toThrow('judge down');

    expect(planted.spentUsage).toBeUndefined();
    expect(signal).toBeUndefined();
    expect(keys(client)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
  });

  it('ends every span of an aborted direct handler call cancelled, and tracks nothing', async () => {
    const handler = agentHandler({ turns: [], failAfter: 0, error: abortError() });

    await expect(handler({} as never, 'hi', {}, {})).rejects.toThrow('aborted');

    expect(client.track).not.toHaveBeenCalled();
    const spans = exporter.getFinishedSpans();
    expect(spans.length).toBeGreaterThan(0);
    for (const span of spans) {
      expect(span.status.code).toBe(SpanStatusCode.ERROR);
      expect(span.attributes['error.type']).toBe('cancelled');
      expect(span.attributes['launchdarkly.run.cancelled']).toBe(true);
    }
  });
});
