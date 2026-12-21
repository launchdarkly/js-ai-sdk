import { context as otelContext, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockLdInit, forcedDigest } = vi.hoisted(() => ({ mockLdInit: vi.fn(), forcedDigest: { value: '' } }));
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    createHash: (algorithm: string) =>
      forcedDigest.value ? { update: () => ({ digest: () => forcedDigest.value }) } : actual.createHash(algorithm),
  };
});
vi.mock('@launchdarkly/node-server-sdk', () => ({
  init: (...args: unknown[]) => mockLdInit(...args),
}));

import { config } from '../client.js';
import { currentConversationId, withConversationId } from '../conversation.js';
import * as experimental from '../experimental.js';
import * as root from '../index.js';
import { fetchVariation, initClient, shutdown } from '../lifecycle.js';
import { inSample, runShadow, shadowEventKey, waitForShadowsForTesting } from '../shadow-requests.js';
import type { LDClientInterface, LDContext, Message, ProviderHandler, ShadowTask, StreamEvent } from '../types.js';
import { NO_FEATURE_FLAG_EVENT_KEY, RUN_REPORT_KEY, SPAN_ATTRIBUTES_KEY, setLdSpanAttributes } from '../utils.js';

const CONTEXT: LDContext = { kind: 'user', key: 'u1' };
const FUTURE = Date.now() + 3_600_000;
const PAST = Date.now() - 1;
const FALLTHROUGH = { kind: 'FALLTHROUGH' };
const SHADOW_FIELDS = ['isShadow', 'primaryVariationKey', 'shadowRequestId', 'ownerKind', 'ownerId'];
const BOOKKEEPING = new Set(['$ld:ai:sdk:usage', '$ld:ai:sdk:info']);

function entry(overrides: Record<string, unknown> = {}) {
  return {
    id: 'shadow-1',
    variationKey: 'b',
    samplingRate: 1,
    endsAt: FUTURE,
    ownerKind: 'member',
    ownerId: 'member-1',
    ...overrides,
  };
}

function variationB() {
  return {
    _ldMeta: { enabled: true, variationKey: 'b', version: 7, mode: 'messages', modelKey: 'claude', modelVersion: 2 },
    model: { name: 'claude-x' },
    provider: { name: 'ShadowProvider' },
    instructions: 'Shadow.',
    tools: { search: { name: 'search', type: 'function', parameters: {} } },
  };
}

function variationA(shadows?: Record<string, unknown>, variations?: Record<string, unknown>): Record<string, unknown> {
  return {
    _ldMeta: { enabled: true, variationKey: 'a', version: 1, mode: 'messages' },
    model: { name: 'gpt-4' },
    provider: { name: 'TestProvider' },
    instructions: 'Be helpful.',
    shadowConfiguration: {
      shadows: shadows ?? { fallthrough: [entry()] },
      variations: variations ?? { b: variationB() },
    },
  };
}

type FakeClient = LDClientInterface & {
  track: ReturnType<typeof vi.fn>;
  variation: ReturnType<typeof vi.fn>;
  variationDetail: ReturnType<typeof vi.fn>;
};

function makeClient(value: Record<string, unknown>, reason: unknown = FALLTHROUGH): FakeClient {
  return {
    variation: vi.fn().mockResolvedValue(value),
    variationDetail: vi.fn().mockResolvedValue({ value, reason }),
    track: vi.fn(),
    flush: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as FakeClient;
}

type Call = {
  config: Record<string, unknown>;
  input: string | undefined;
  tools: unknown;
  variables: Record<string | symbol, unknown>;
  history: Message[] | undefined;
  conversationId: string | undefined;
};

function recorder(provider: string, output = 'ok', opts: { rejects?: boolean; sleepMs?: number; error?: Error } = {}) {
  const calls: Call[] = [];
  const handler = (async (cfg, input, tools, variables, history) => {
    calls.push({
      config: cfg as Record<string, unknown>,
      input,
      tools,
      variables: variables ?? {},
      history,
      conversationId: currentConversationId(),
    });
    if (opts.sleepMs) {
      await new Promise((r) => setTimeout(r, opts.sleepMs));
    }
    if (opts.error) {
      throw opts.error;
    }
    if (opts.rejects) {
      throw new Error('boom');
    }
    return { output, usage: { input_tokens: 3, output_tokens: 2 } };
  }) as ProviderHandler;
  handler.providesFor = [provider, 'messages'];
  return { calls, handler };
}

const spanExporter = new InMemorySpanExporter();
const spanTracer = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spanExporter)] }).getTracer(
  'test',
);

/** A recorder whose handler opens a real root span, as a provider handler does, and writes the LaunchDarkly attributes on it. */
function spanRecorder(provider: string, output = 'ok') {
  const inner = recorder(provider, output);
  const handler = ((cfg, input, tools, variables, history) =>
    spanTracer.startActiveSpan('invoke_agent', async (span) => {
      try {
        setLdSpanAttributes(span, variables);
        return await inner.handler(cfg, input, tools, variables, history);
      } finally {
        span.end();
      }
    })) as ProviderHandler;
  handler.providesFor = inner.handler.providesFor;
  return { calls: inner.calls, handler };
}

/** The served and shadow root spans, told apart by the shadow marker. */
function rootSpans(): { served: ReadableSpan; shadow: ReadableSpan } {
  const spans = spanExporter.getFinishedSpans();
  const served = spans.filter((s) => !s.attributes['launchdarkly.is_shadow']);
  const shadow = spans.filter((s) => s.attributes['launchdarkly.is_shadow']);
  expect(served).toHaveLength(1);
  expect(shadow).toHaveLength(1);
  return { served: served[0], shadow: shadow[0] };
}

type Event = [name: string, data: Record<string, unknown>, value: unknown];

function events(client: FakeClient): Event[] {
  return client.track.mock.calls
    .filter((c) => !BOOKKEEPING.has(c[0]))
    .map((c) => [c[0], (c[2] ?? {}) as Record<string, unknown>, c[3]]);
}
/**
 * Events from two runs, made comparable. `runId` is fresh on every run, and a duration is wall-clock
 * milliseconds, so it is compared only as a number. Every other field and value must match.
 */
const comparable = (es: Event[]) =>
  es.map(([name, { runId: _r, ...data }, value]) => [
    name,
    data,
    name.endsWith(':duration:total') ? typeof value : value,
  ]);
const shadowEvents = (client: FakeClient) => events(client).filter((e) => e[1].isShadow);
const primaryEvents = (client: FakeClient) => events(client).filter((e) => !e[1].isShadow);
const usageHelpers = (client: FakeClient) =>
  client.track.mock.calls.filter((c) => c[0] === '$ld:ai:sdk:usage').map((c) => c[2]?.helper);
const count = (names: string[], name: string) => names.filter((n) => n === name).length;

async function use(client: FakeClient): Promise<FakeClient> {
  await initClient(client);
  return client;
}

async function invoke(
  client: FakeClient,
  opts: {
    userInput?: string;
    history?: Message[];
    shadowTimeoutSeconds?: number;
    onTask?: (task: ShadowTask) => void;
    a?: ReturnType<typeof recorder>;
    b?: ReturnType<typeof recorder>;
  } = {},
) {
  await use(client);
  const a = opts.a ?? recorder('TestProvider', 'primary answer');
  const b = opts.b ?? recorder('ShadowProvider', 'shadow answer');
  const args = { key: 'flag', handler: [a.handler, b.handler], shadowTimeoutSeconds: opts.shadowTimeoutSeconds };
  const response = await (opts.onTask
    ? experimental.shadowConfig({ ...args, onTask: opts.onTask })
    : config(args)
  ).invoke(opts.userInput ?? 'hi', CONTEXT, { topic: 'x' }, opts.history);
  await waitForShadowsForTesting();
  return { response, a, b };
}

/** Adds the `shadowTasks` a `skipShadows` call returned to `tasks`, and passes the response on. */
const keepTasks =
  (tasks: ShadowTask[]) =>
  <R extends { shadowTasks?: ShadowTask[] }>(response: R): R => {
    tasks.push(...(response.shadowTasks ?? []));
    return response;
  };

async function collect(stream: AsyncGenerator<StreamEvent>): Promise<StreamEvent[]> {
  const seen: StreamEvent[] = [];
  for await (const e of stream) {
    seen.push(e);
  }
  return seen;
}

async function deferredTask(client: FakeClient, shadowTimeoutSeconds?: number): Promise<ShadowTask> {
  await use(client);
  const handler = [recorder('TestProvider', 'primary answer').handler, recorder('ShadowProvider').handler];
  const { shadowTasks = [] } = await config({ key: 'flag', handler, shadowTimeoutSeconds, skipShadows: true }).invoke(
    'hi',
    CONTEXT,
    { topic: 'x' },
  );
  expect(shadowTasks).toHaveLength(1);
  return shadowTasks[0];
}

const contextManager = new AsyncLocalStorageContextManager();

beforeAll(() => {
  contextManager.enable();
  otelContext.setGlobalContextManager(contextManager);
});

afterAll(() => {
  otelContext.disable();
});

beforeEach(async () => {
  await shutdown();
});

afterEach(async () => {
  await shutdown();
});

describe('plain config()', () => {
  it('runs the sampled shadows of invoke() in the background and returns no shadowTasks', async () => {
    const client = await use(makeClient(variationA()));
    const a = recorder('TestProvider', 'primary answer');
    const b = recorder('ShadowProvider', 'shadow answer');
    const response = await config({ key: 'flag', handler: [a.handler, b.handler] }).invoke('hi', CONTEXT);
    await waitForShadowsForTesting();
    expect(response.response).toBe('primary answer');
    expect(response).not.toHaveProperty('shadowTasks');
    expect(client.variationDetail).toHaveBeenCalledOnce();
    expect(b.calls).toHaveLength(1);
    expect(shadowEvents(client).map((e) => e[0])).toContain('$ld:ai-shadow:generation:success');
  });

  it('runs the sampled shadows of stream() after done and puts no shadowTasks on done', async () => {
    const client = await use(makeClient(variationA()));
    const a = recorder('TestProvider', 'primary answer');
    const b = recorder('ShadowProvider', 'shadow answer');
    const seen = await collect(config({ key: 'flag', handler: [a.handler, b.handler] }).stream('hi', CONTEXT));
    await waitForShadowsForTesting();
    expect(seen.at(-1)).toMatchObject({ type: 'done', response: 'primary answer' });
    expect(seen.at(-1)).not.toHaveProperty('shadowTasks');
    expect(b.calls).toHaveLength(1);
    expect(shadowEvents(client).length).toBeGreaterThan(0);
  });
});

describe('skipShadows', () => {
  it('returns the sampled shadows from invoke() as shadowTasks and runs none', async () => {
    const client = await use(makeClient(variationA()));
    const a = recorder('TestProvider', 'primary answer');
    const b = recorder('ShadowProvider', 'shadow answer');
    const response = await config({ key: 'flag', handler: [a.handler, b.handler], skipShadows: true }).invoke(
      'hi',
      CONTEXT,
    );
    await waitForShadowsForTesting();
    expect(response.response).toBe('primary answer');
    expect(response.shadowTasks).toHaveLength(1);
    expect(response.shadowTasks?.[0]).toMatchObject({
      configKey: 'flag',
      shadowRequestId: 'shadow-1',
      timeoutSeconds: 30,
    });
    expect(b.calls).toHaveLength(0);
    expect(shadowEvents(client)).toEqual([]);
  });

  it('puts the sampled shadows from stream() on the done event and runs none', async () => {
    const client = await use(makeClient(variationA()));
    const b = recorder('ShadowProvider', 'shadow answer');
    const seen = await collect(
      config({
        key: 'flag',
        handler: [recorder('TestProvider', 'primary answer').handler, b.handler],
        skipShadows: true,
        shadowTimeoutSeconds: 1.234,
      }).stream('hi', CONTEXT),
    );
    await waitForShadowsForTesting();
    const done = seen.at(-1);
    expect(done?.type).toBe('done');
    const tasks = done?.type === 'done' ? (done.shadowTasks ?? []) : [];
    expect(tasks).toHaveLength(1);
    expect(tasks[0].timeoutSeconds).toBe(1.234);
    expect(b.calls).toHaveLength(0);
    expect(shadowEvents(client)).toEqual([]);
  });

  it('returns an empty shadowTasks when nothing is sampled', async () => {
    await use(makeClient(variationA({ fallthrough: [entry({ samplingRate: 0 })] })));
    const response = await config({
      key: 'flag',
      handler: [recorder('TestProvider').handler, recorder('ShadowProvider').handler],
      skipShadows: true,
    }).invoke('hi', CONTEXT);
    expect(response.shadowTasks).toEqual([]);
  });

  it('runs a returned task with runShadow from the package root', async () => {
    const client = await use(makeClient(variationA()));
    const response = await config({
      key: 'flag',
      handler: [recorder('TestProvider', 'primary answer').handler, recorder('ShadowProvider').handler],
      skipShadows: true,
    }).invoke('hi', CONTEXT);
    const b = recorder('ShadowProvider', 'shadow answer');
    const result = await root.runShadow((response.shadowTasks ?? [])[0], [b.handler]);
    expect(result.error).toBeUndefined();
    expect(result.trackData).toMatchObject({ isShadow: true, variationKey: 'b', runId: response.trackData.runId });
    expect(b.calls).toHaveLength(1);
    expect(shadowEvents(client).map((e) => e[0])).toContain('$ld:ai-shadow:generation:success');
    expect(usageHelpers(client)).toEqual(['client.config.invoke', 'client.runShadow']);
  });
});

describe('deprecated experimental names', () => {
  it('shadowConfig runs shadows as config() does', async () => {
    const client = await use(makeClient(variationA()));
    const b = recorder('ShadowProvider', 'shadow answer');
    const response = await experimental
      .shadowConfig({ key: 'flag', handler: [recorder('TestProvider', 'primary answer').handler, b.handler] })
      .invoke('hi', CONTEXT);
    await waitForShadowsForTesting();
    expect(response.response).toBe('primary answer');
    expect(b.calls).toHaveLength(1);
    expect(usageHelpers(client)).toEqual(['client.config.invoke']);
  });

  it('shadowConfig hands tasks to onTask and returns no shadowTasks, on invoke() and stream()', async () => {
    const client = await use(makeClient(variationA()));
    const tasks: ShadowTask[] = [];
    const served = experimental.shadowConfig({
      key: 'flag',
      handler: [recorder('TestProvider', 'primary answer').handler, recorder('ShadowProvider').handler],
      onTask: (task) => tasks.push(task),
    });
    const response = await served.invoke('hi', CONTEXT);
    const seen = await collect(served.stream('hi', CONTEXT));
    expect(response).not.toHaveProperty('shadowTasks');
    expect(seen.at(-1)).not.toHaveProperty('shadowTasks');
    expect(tasks).toHaveLength(2);
    expect(usageHelpers(client)).toEqual(['client.config.invoke', 'client.config.stream']);
  });

  it('runShadow runs the task as the root runShadow does and reports client.runShadow', async () => {
    const task = await deferredTask(makeClient(variationA()));
    const b = recorder('ShadowProvider', 'shadow answer');
    await shutdown();
    const client = await use(makeClient(variationA()));
    const result = await experimental.runShadow(task, [b.handler]);
    expect(result.error).toBeUndefined();
    expect(b.calls).toHaveLength(1);
    expect(usageHelpers(client)).toEqual(['client.runShadow']);
  });

  it('shadowConfig takes the deprecated shadowTimeoutMs and passes it to config() in seconds', async () => {
    await use(makeClient(variationA()));
    const tasks: ShadowTask[] = [];
    await experimental
      .shadowConfig({
        key: 'flag',
        handler: [recorder('TestProvider').handler, recorder('ShadowProvider').handler],
        shadowTimeoutMs: 1234,
        onTask: (task) => tasks.push(task),
      })
      .invoke('hi', CONTEXT);
    expect(tasks.map((task) => task.timeoutSeconds)).toEqual([1.234]);
  });

  it.each([
    0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    2 ** 31,
  ])('shadowConfig rejects the deprecated shadowTimeoutMs %s under its own name', (shadowTimeoutMs) => {
    expect(() => experimental.shadowConfig({ key: 'flag', shadowTimeoutMs })).toThrow(/^shadowTimeoutMs must be/);
  });

  it('shadowConfig with shadowTimeoutMs and config() with shadowTimeoutSeconds time out at the same instant', async () => {
    await use(makeClient(variationA()));
    const handler = [recorder('TestProvider').handler, recorder('ShadowProvider').handler];
    const fromWrapper: ShadowTask[] = [];
    await experimental
      .shadowConfig({ key: 'flag', handler, shadowTimeoutMs: 50, onTask: (task) => fromWrapper.push(task) })
      .invoke('hi', CONTEXT);
    const { shadowTasks: fromConfig = [] } = await config({
      key: 'flag',
      handler,
      shadowTimeoutSeconds: 0.05,
      skipShadows: true,
    }).invoke('hi', CONTEXT);
    expect(fromWrapper).toHaveLength(1);
    expect(fromConfig).toHaveLength(1);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const settled: string[] = [];
      const slow = () => [recorder('ShadowProvider', 'late', { sleepMs: 10_000 }).handler];
      const wrapper = runShadow(fromWrapper[0], slow()).then((r) => settled.push(`wrapper:${r.error}`));
      const core = runShadow(fromConfig[0], slow()).then((r) => settled.push(`config:${r.error}`));
      await vi.advanceTimersByTimeAsync(49);
      expect(settled).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([wrapper, core]);
      expect(settled.sort()).toEqual(['config:timeout', 'wrapper:timeout']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('fetchVariation', () => {
  it('reads the reason only when asked', async () => {
    const client = await use(makeClient(variationA()));
    expect((await fetchVariation('flag', CONTEXT)).reason).toBeUndefined();
    expect(client.variationDetail).not.toHaveBeenCalled();
    expect((await fetchVariation('flag', CONTEXT, { withReason: true })).reason).toEqual(FALLTHROUGH);
    expect(client.variationDetail).toHaveBeenCalledTimes(1);
  });
});

describe('config() with shadows', () => {
  it('evaluates the flag once with variationDetail and runs the fallthrough shadow', async () => {
    const client = makeClient(variationA());
    const { response, a, b } = await invoke(client);
    expect(response.response).toBe('primary answer');
    expect(client.variationDetail).toHaveBeenCalledOnce();
    expect(client.variation).not.toHaveBeenCalled();
    expect(a.calls).toHaveLength(1);
    expect(b.calls).toHaveLength(1);
  });

  it('gives the primary handler the config without shadowConfiguration', async () => {
    const { a } = await invoke(makeClient(variationA()));
    expect(a.calls[0].config).not.toHaveProperty('shadowConfiguration');
  });

  it('produces the same primary response, usage and events as config()', async () => {
    const plainClient = await use(makeClient(variationA()));
    const plainHandler = recorder('TestProvider', 'primary answer');
    const plain = await config({ key: 'flag', handler: plainHandler.handler }).invoke('hi', CONTEXT, { topic: 'x' });
    await shutdown();

    const client = makeClient(variationA());
    const { response } = await invoke(client);
    expect(response.response).toBe(plain.response);
    expect(response.usage).toEqual(plain.usage);
    expect(comparable(primaryEvents(client))).toEqual(comparable(events(plainClient)));
  });

  it('starts shadows only after the primary handler returns', async () => {
    const order: string[] = [];
    const a = recorder('TestProvider', 'primary answer');
    const b = recorder('ShadowProvider', 'shadow answer');
    const traced = (name: string, inner: ProviderHandler) => {
      const handler = (async (...args: Parameters<ProviderHandler>) => {
        order.push(`${name} start`);
        const result = await inner(...args);
        order.push(`${name} end`);
        return result;
      }) as ProviderHandler;
      handler.providesFor = inner.providesFor;
      return { calls: [], handler };
    };
    await invoke(makeClient(variationA()), { a: traced('a', a.handler), b: traced('b', b.handler) });
    expect(order).toEqual(['a start', 'a end', 'b start', 'b end']);
  });

  it('runs no shadow when the primary handler fails', async () => {
    const client = await use(makeClient(variationA()));
    const a = recorder('TestProvider', 'x', { rejects: true });
    const b = recorder('ShadowProvider', 'shadow answer');
    await expect(config({ key: 'flag', handler: [a.handler, b.handler] }).invoke('hi', CONTEXT)).rejects.toThrow(
      'boom',
    );
    await waitForShadowsForTesting();
    expect(b.calls).toHaveLength(0);
    expect(shadowEvents(client)).toEqual([]);
  });

  it('runs no shadows for a client without variationDetail', async () => {
    const client = makeClient(variationA());
    delete (client as Partial<FakeClient>).variationDetail;
    const { response, b } = await invoke(client);
    expect(response.response).toBe('primary answer');
    expect(client.variation).toHaveBeenCalledOnce();
    expect(b.calls).toHaveLength(0);
  });

  it.each([
    0,
    -1,
    -0.001,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NaN,
    2147483.648,
  ])('rejects shadowTimeoutSeconds %s', (shadowTimeoutSeconds) => {
    expect(() => config({ key: 'flag', shadowTimeoutSeconds })).toThrow(RangeError);
  });

  it('accepts the largest shadowTimeoutSeconds, and a fraction of a second', () => {
    expect(() => config({ key: 'flag', shadowTimeoutSeconds: 2147483.647 })).not.toThrow();
    expect(() => config({ key: 'flag', shadowTimeoutSeconds: 0.001 })).not.toThrow();
  });

  it('reads shadowTimeoutSeconds as seconds: 0.05 times out a slow handler after about 50 ms', async () => {
    const client = makeClient(variationA());
    const task = await deferredTask(client, 0.05);
    expect(task.timeoutSeconds).toBe(0.05);
    const started = performance.now();
    const result = await runShadow(task, [recorder('ShadowProvider', 'late', { sleepMs: 1_000 }).handler]);
    const elapsed = performance.now() - started;
    expect(result.error).toBe('timeout');
    expect(elapsed).toBeGreaterThanOrEqual(45);
    expect(elapsed).toBeLessThan(500);
  });

  it('defaults shadowTimeoutSeconds to 30: a slow handler times out at 30 seconds, not before', async () => {
    const task = await deferredTask(makeClient(variationA()));
    expect(task.timeoutSeconds).toBe(30);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let error: string | undefined = 'pending';
      const run = runShadow(task, [recorder('ShadowProvider', 'late', { sleepMs: 60_000 }).handler]).then((r) => {
        error = r.error;
      });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(error).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      await run;
      expect(error).toBe('timeout');
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives the shadow the same input and a stripped config', async () => {
    const history: Message[] = [{ role: 'user', content: 'earlier' }];
    const { b } = await invoke(makeClient(variationA()), { userInput: 'question', history });
    const call = b.calls[0];
    expect(call.input).toBe('question');
    expect(call.history).toEqual(history);
    expect(call.variables.topic).toBe('x');
    expect(call.config.instructions).toBe('Shadow.');
    for (const key of ['_ldMeta', 'tools', 'shadowConfiguration']) {
      expect(call.config).not.toHaveProperty(key);
    }
    expect(call.tools).toEqual({});
  });

  it('never adds the shadow answer to history', async () => {
    const history: Message[] = [{ role: 'user', content: 'earlier' }];
    await invoke(makeClient(variationA()), { history });
    expect(history).toEqual([{ role: 'user', content: 'earlier' }]);
  });

  it('keeps a failing shadow away from the caller', async () => {
    const client = makeClient(variationA());
    const { response } = await invoke(client, { b: recorder('ShadowProvider', 'x', { rejects: true }) });
    expect(response.response).toBe('primary answer');
    expect(primaryEvents(client).map((e) => e[0])).toContain('$ld:ai:generation:success');
    expect(shadowEvents(client).map((e) => e[0])).toContain('$ld:ai-shadow:generation:error');
  });

  it('tracks a timeout once and ignores the late result', async () => {
    const client = makeClient(variationA());
    await invoke(client, { shadowTimeoutSeconds: 0.02, b: recorder('ShadowProvider', 'late', { sleepMs: 100 }) });
    await new Promise((r) => setTimeout(r, 150));
    const names = shadowEvents(client).map((e) => e[0]);
    expect(count(names, '$ld:ai-shadow:generation:error')).toBe(1);
    expect(count(names, '$ld:ai-shadow:duration:total')).toBe(1);
    expect(names).not.toContain('$ld:ai-shadow:generation:success');
  });

  it('reports client.config.invoke, as config() does', async () => {
    const client = makeClient(variationA());
    await invoke(client);
    expect(usageHelpers(client)).toEqual(['client.config.invoke']);
  });
});

describe('stream', () => {
  it('streams the primary answer and runs the shadow as a plain invoke after done', async () => {
    const client = await use(makeClient(variationA()));
    const a = recorder('TestProvider', 'primary answer');
    const b = recorder('ShadowProvider', 'shadow answer');
    const streamed = vi.fn();
    b.handler.stream = streamed;
    const seen = await collect(config({ key: 'flag', handler: [a.handler, b.handler] }).stream('hi', CONTEXT));
    await waitForShadowsForTesting();
    expect(seen.at(-1)).toMatchObject({ type: 'done', response: 'primary answer' });
    expect(b.calls).toHaveLength(1);
    expect(streamed).not.toHaveBeenCalled();
    const primaryRunId = primaryEvents(client)[0][1].runId;
    expect(shadowEvents(client)[0][1].runId).toBe(primaryRunId);
  });

  it('keeps the conversation id when only the stream() call is bound', async () => {
    await use(makeClient(variationA()));
    const a = recorder('TestProvider', 'primary answer');
    const b = recorder('ShadowProvider', 'shadow answer');
    const stream = withConversationId('conv-1', () =>
      config({ key: 'flag', handler: [a.handler, b.handler] }).stream('hi', CONTEXT),
    );
    await collect(stream);
    await waitForShadowsForTesting();
    expect(a.calls[0].conversationId).toBe('conv-1');
    expect(b.calls[0].conversationId).toBe('conv-1');
  });

  it('starts stream shadows after the judges, on the public done', async () => {
    await use(makeClient(variationA()));
    const tasks: ShadowTask[] = [];
    const stream = experimental
      .shadowConfig({
        key: 'flag',
        handler: [recorder('TestProvider', 'primary answer').handler, recorder('ShadowProvider').handler],
        onTask: (task) => tasks.push(task),
      })
      .stream('hi', CONTEXT);
    let tasksBeforeDone = -1;
    for await (const event of stream) {
      if (event.type === 'done') {
        tasksBeforeDone = tasks.length;
      }
    }
    expect(tasksBeforeDone).toBe(1);
  });

  it('runs no shadow before the stream reaches done', async () => {
    await use(makeClient(variationA()));
    const a = recorder('TestProvider', 'primary answer');
    const b = recorder('ShadowProvider', 'shadow answer');
    const stream = config({ key: 'flag', handler: [a.handler, b.handler] }).stream('hi', CONTEXT);
    await stream.next();
    await stream.return(undefined);
    await waitForShadowsForTesting();
    expect(b.calls).toHaveLength(0);
  });
});

describe('payload shape', () => {
  it.each([
    ['not an object', 'nope'],
    ['entries not a list', { shadows: { fallthrough: 'nope' }, variations: { b: variationB() } }],
    ['entry missing fields', { shadows: { fallthrough: [{ id: 'x' }] }, variations: { b: variationB() } }],
    [
      'non-numeric rate',
      { shadows: { fallthrough: [entry({ samplingRate: 'high' })] }, variations: { b: variationB() } },
    ],
    [
      'invalid shadow config',
      { shadows: { fallthrough: [entry()] }, variations: { b: { _ldMeta: { enabled: true } } } },
    ],
  ])('ignores a malformed configuration (%s)', async (_name, shadowConfiguration) => {
    const value = variationA();
    value.shadowConfiguration = shadowConfiguration;
    const { response, b } = await invoke(makeClient(value));
    expect(response.response).toBe('primary answer');
    expect(b.calls).toHaveLength(0);
  });

  it('runs no shadow when the variation has no shadowConfiguration', async () => {
    const value = variationA();
    delete value.shadowConfiguration;
    const { response, b } = await invoke(makeClient(value));
    expect(response.response).toBe('primary answer');
    expect(b.calls).toHaveLength(0);
  });
});

describe('selecting shadows', () => {
  it('uses only the matched rule', async () => {
    const shadows = { r1: [entry({ id: 'rule-shadow' })], fallthrough: [entry({ id: 'ft-shadow' })] };
    const client = makeClient(variationA(shadows), { kind: 'RULE_MATCH', ruleId: 'r1', ruleIndex: 0 });
    await invoke(client);
    expect(new Set(shadowEvents(client).map((e) => e[1].shadowRequestId))).toEqual(new Set(['rule-shadow']));
  });

  it.each([
    [{ kind: 'TARGET_MATCH' }],
    [{ kind: 'OFF' }],
    [{ kind: 'PREREQUISITE_FAILED' }],
    [{ kind: 'ERROR' }],
    [{ kind: 'RULE_MATCH' }],
    [null],
  ])('runs nothing for reason %j', async (reason) => {
    const { b } = await invoke(makeClient(variationA(), reason));
    expect(b.calls).toHaveLength(0);
  });

  it('skips an entry past its end', async () => {
    const client = makeClient(
      variationA({ fallthrough: [entry({ id: 'ended', endsAt: PAST }), entry({ id: 'live' })] }),
    );
    await invoke(client);
    expect(new Set(shadowEvents(client).map((e) => e[1].shadowRequestId))).toEqual(new Set(['live']));
  });

  it('skips a missing variation', async () => {
    const { b } = await invoke(makeClient(variationA({ fallthrough: [entry({ variationKey: 'gone' })] })));
    expect(b.calls).toHaveLength(0);
  });

  it('skips a disabled variation', async () => {
    const disabled = { ...variationB(), _ldMeta: { ...variationB()._ldMeta, enabled: false } };
    const { b } = await invoke(makeClient(variationA(undefined, { b: disabled })));
    expect(b.calls).toHaveLength(0);
  });

  it('skips a shadow with no matching handler', async () => {
    const client = await use(makeClient(variationA()));
    const a = recorder('TestProvider', 'primary answer');
    const response = await config({ key: 'flag', handler: a.handler }).invoke('hi', CONTEXT);
    await waitForShadowsForTesting();
    expect(response.response).toBe('primary answer');
    expect(shadowEvents(client)).toEqual([]);
  });

  it('runs no shadow when the sampling rate is 0', async () => {
    const { b } = await invoke(makeClient(variationA({ fallthrough: [entry({ samplingRate: 0 })] })));
    expect(b.calls).toHaveLength(0);
  });
});

describe('sampling', () => {
  it('samples the same context the same way every time', () => {
    expect(inSample('s1', CONTEXT, 0.5)).toBe(inSample('s1', CONTEXT, 0.5));
  });

  it('honors the sampling rate', () => {
    let hits = 0;
    for (let i = 0; i < 10_000; i++) {
      if (inSample('s1', { kind: 'user', key: `k${i}` }, 0.2)) {
        hits++;
      }
    }
    expect(hits).toBeGreaterThanOrEqual(1800);
    expect(hits).toBeLessThanOrEqual(2200);
  });

  it('samples everyone at 1 and no one at 0', () => {
    const contexts = Array.from({ length: 200 }, (_, i) => ({ kind: 'user', key: `k${i}` }));
    expect(contexts.every((c) => inSample('s1', c, 1))).toBe(true);
    expect(contexts.some((c) => inSample('s1', c, 0))).toBe(false);
  });

  it('buckets the same as the other SDKs', () => {
    expect(inSample('s1', CONTEXT, 0.73114)).toBe(true);
    expect(inSample('s1', CONTEXT, 0.73113)).toBe(false);
    expect(inSample('shadow-1', { kind: 'org', key: 'acme' }, 0.39897)).toBe(true);
    expect(inSample('shadow-1', { kind: 'org', key: 'acme' }, 0.39896)).toBe(false);
  });

  it('does not sample a context without a key', () => {
    expect(inSample('s1', { kind: 'user' } as unknown as LDContext, 1)).toBe(false);
  });
});

describe('deferred shadows', () => {
  it('hands over each sampled shadow and runs nothing itself', async () => {
    const client = makeClient(variationA());
    const tasks: ShadowTask[] = [];
    const { b } = await invoke(client, { onTask: (task) => tasks.push(task) });
    expect(tasks).toHaveLength(1);
    expect(b.calls).toHaveLength(0);
    expect(shadowEvents(client)).toEqual([]);
  });

  it('logs and swallows a callback error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { response } = await invoke(makeClient(variationA()), {
      onTask: () => {
        throw new Error('queue full');
      },
    });
    expect(response.response).toBe('primary answer');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('copies the context so later changes by the caller do not reach the task', async () => {
    const client = await use(makeClient(variationA()));
    const context = { kind: 'multi', user: { key: 'u1', name: 'Ann' } } as LDContext;
    const tasks: ShadowTask[] = [];
    await config({
      key: 'flag',
      handler: [recorder('TestProvider', 'a').handler, recorder('ShadowProvider', 'b').handler],
      skipShadows: true,
    })
      .invoke('hi', context)
      .then(keepTasks(tasks));
    (context as { user: { key: string } }).user.key = 'someone-else';
    expect(tasks).toHaveLength(1);
    expect(tasks[0].context).toEqual({ kind: 'multi', user: { key: 'u1', name: 'Ann' } });
  });

  it('still returns the served response when building the shadows fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await use(makeClient(variationA()));
    const context = { kind: 'user', key: 'u1', format: () => 'x' } as unknown as LDContext;
    const tasks: ShadowTask[] = [];
    const response = await config({
      key: 'flag',
      handler: [recorder('TestProvider', 'primary answer').handler, recorder('ShadowProvider', 'b').handler],
      skipShadows: true,
    })
      .invoke('hi', context)
      .then(keepTasks(tasks));
    expect(response.response).toBe('primary answer');
    expect(tasks).toEqual([]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('hands over a task that survives structuredClone', async () => {
    const task = await deferredTask(makeClient(variationA()));
    expect(structuredClone(task)).toEqual(task);
    expect(task.shadowRequestId).toBe('shadow-1');
  });

  it('runShadow tracks the same events as a background run', async () => {
    const deferredClient = makeClient(variationA());
    const task = await deferredTask(deferredClient);
    const result = await runShadow(task, [recorder('ShadowProvider', 'shadow answer').handler]);
    expect(result.error).toBeUndefined();
    expect(result.usage.total).toBe(5);
    expect(result.trackData).toMatchObject({ isShadow: true, variationKey: 'b' });
    const strip = (es: Event[]) => es.map(([name, { runId: _r, ...data }]) => [name, data]);
    const deferred = strip(shadowEvents(deferredClient));

    await shutdown();
    const backgroundClient = makeClient(variationA());
    await invoke(backgroundClient);
    expect(deferred).toEqual(strip(shadowEvents(backgroundClient)));
  });

  it('runShadow never rejects', async () => {
    const task = await deferredTask(makeClient(variationA()));
    const failed = await runShadow(task, [recorder('ShadowProvider', 'x', { rejects: true }).handler]);
    expect(failed.error).toBe('boom');
    const unhandled = await runShadow(task, []);
    expect(unhandled.error).toBeTruthy();
    for (const result of [failed, unhandled]) {
      expect(result.trackData).toMatchObject({
        configKey: 'flag',
        variationKey: 'b',
        providerName: 'ShadowProvider',
        runId: task.trackData.runId,
      });
      for (const field of SHADOW_FIELDS) {
        expect(result.trackData).toHaveProperty(field);
      }
    }
  });

  it('runShadow returns a timeout error', async () => {
    const client = makeClient(variationA());
    const task = await deferredTask(client, 0.02);
    const result = await runShadow(task, [recorder('ShadowProvider', 'late', { sleepMs: 100 }).handler]);
    await new Promise((r) => setTimeout(r, 150));
    expect(result.error).toBe('timeout');
    expect(result.trackData).toMatchObject({ configKey: 'flag', variationKey: 'b' });
    expect(shadowEvents(client).map((e) => e[0])).toEqual([
      '$ld:ai-shadow:duration:total',
      '$ld:ai-shadow:generation:error',
    ]);
  });

  it('carries the conversation id on the task and runs under it', async () => {
    const task = await withConversationId('conv-1', () => deferredTask(makeClient(variationA())));
    expect(task.conversationId).toBe('conv-1');
    expect(structuredClone(task).conversationId).toBe('conv-1');
    const b = recorder('ShadowProvider');
    await withConversationId('worker-conversation', () => runShadow(task, [b.handler]));
    expect(b.calls[0].conversationId).toBe('conv-1');
  });

  it('runs a task without a conversation id under none, not the worker one', async () => {
    const task = await deferredTask(makeClient(variationA()));
    expect(task.conversationId).toBeUndefined();
    const b = recorder('ShadowProvider');
    await withConversationId('worker-conversation', () => runShadow(task, [b.handler]));
    expect(b.calls[0].conversationId).toBeUndefined();
  });

  it('runShadow reports client.runShadow', async () => {
    const client = makeClient(variationA());
    const task = await deferredTask(client);
    await runShadow(task, [recorder('ShadowProvider').handler]);
    expect(usageHelpers(client)).toContain('client.runShadow');
  });
});

describe('shutdown', () => {
  it('drops running shadows', async () => {
    await use(makeClient(variationA()));
    const a = recorder('TestProvider', 'primary answer');
    const hang = (() => new Promise(() => {})) as unknown as ProviderHandler;
    hang.providesFor = ['ShadowProvider', 'messages'];
    await config({ key: 'flag', handler: [a.handler, hang] }).invoke('hi', CONTEXT);
    await shutdown();
    await waitForShadowsForTesting();
  });
});

describe('shadow events and spans', () => {
  it('describes the shadow variation on its events, with the primary run id', async () => {
    const client = makeClient(variationA());
    const { response } = await invoke(client);
    const names = shadowEvents(client).map((e) => e[0]);
    for (const name of [
      '$ld:ai-shadow:duration:total',
      '$ld:ai-shadow:generation:success',
      '$ld:ai-shadow:tokens:total',
    ]) {
      expect(names).toContain(name);
    }
    expect(shadowEvents(client)[0][1]).toMatchObject({
      configKey: 'flag',
      variationKey: 'b',
      version: 7,
      modelName: 'claude-x',
      providerName: 'ShadowProvider',
      modelKey: 'claude',
      modelVersion: 2,
      runId: response.trackData?.runId,
      isShadow: true,
      primaryVariationKey: 'a',
      shadowRequestId: 'shadow-1',
      ownerKind: 'member',
      ownerId: 'member-1',
    });
  });

  it('adds nothing to the primary events', async () => {
    const client = makeClient(variationA());
    const { response } = await invoke(client);
    for (const field of SHADOW_FIELDS) {
      expect(response.trackData).not.toHaveProperty(field);
      for (const [, data] of primaryEvents(client)) {
        expect(data).not.toHaveProperty(field);
      }
    }
  });

  it('passes the shadow span attributes to the shadow handler only', async () => {
    const { a, b } = await invoke(makeClient(variationA()));
    expect(b.calls[0].variables[SPAN_ATTRIBUTES_KEY]).toEqual({
      'launchdarkly.is_shadow': true,
      'launchdarkly.shadow.request.id': 'shadow-1',
      'launchdarkly.shadow.primary.variation.key': 'a',
    });
    expect(a.calls[0].variables).not.toHaveProperty([SPAN_ATTRIBUTES_KEY]);
    // Only the run report, through which a failed call reports what it spent.
    expect(Object.getOwnPropertySymbols(a.calls[0].variables)).toEqual([RUN_REPORT_KEY]);
  });

  it('writes no feature_flag event on the shadow root span', async () => {
    const { a, b } = await invoke(makeClient(variationA()));
    const primarySpan = { setAttribute: vi.fn(), addEvent: vi.fn() };
    const shadowSpan = { setAttribute: vi.fn(), addEvent: vi.fn() };
    setLdSpanAttributes(primarySpan as never, a.calls[0].variables as Record<string, unknown>);
    setLdSpanAttributes(shadowSpan as never, b.calls[0].variables as Record<string, unknown>);
    expect(primarySpan.addEvent).toHaveBeenCalledWith('feature_flag', expect.any(Object));
    expect(shadowSpan.addEvent).not.toHaveBeenCalled();
    expect(b.calls[0].variables[NO_FEATURE_FLAG_EVENT_KEY]).toBe(true);
  });

  it('keeps the environment ID on the shadow root span', async () => {
    const client = makeClient(variationA());
    (client as unknown as Record<string, unknown>)._featureStore = {
      getInitMetaData: () => ({ environmentId: 'env-123' }),
    };
    spanExporter.reset();
    await invoke(client, { a: spanRecorder('TestProvider'), b: spanRecorder('ShadowProvider') });
    const { served, shadow } = rootSpans();
    expect(served.attributes['launchdarkly.environment.id']).toBe('env-123');
    const events = served.events.filter((e) => e.name === 'feature_flag');
    expect(events).toHaveLength(1);
    expect(events[0].attributes?.['feature_flag.set.id']).toBe('env-123');
    expect(shadow.attributes['launchdarkly.environment.id']).toBe('env-123');
    expect(shadow.events.filter((e) => e.name === 'feature_flag')).toEqual([]);
  });

  it('omits the environment ID on both root spans when it is unknown', async () => {
    spanExporter.reset();
    await invoke(makeClient(variationA()), { a: spanRecorder('TestProvider'), b: spanRecorder('ShadowProvider') });
    for (const span of Object.values(rootSpans())) {
      expect(span.attributes).not.toHaveProperty(['launchdarkly.environment.id']);
      for (const e of span.events) expect(e.attributes ?? {}).not.toHaveProperty(['feature_flag.set.id']);
    }
  });

  it('never skips the feature_flag event from template variables', () => {
    const span = { setAttribute: vi.fn(), addEvent: vi.fn() };
    setLdSpanAttributes(span as never, {
      __ld: { configKey: 'flag', variationKey: 'a', runId: 'r' },
      [String(NO_FEATURE_FLAG_EVENT_KEY)]: true,
      __ld_no_feature_flag_event: true,
    });
    expect(span.addEvent).toHaveBeenCalledWith('feature_flag', expect.any(Object));
  });

  it('sets the extra attributes on the root span', () => {
    const span = { setAttribute: vi.fn(), addEvent: vi.fn() };
    setLdSpanAttributes(
      span as never,
      {
        __ld: { configKey: 'flag', variationKey: 'b', runId: 'r' },
        [SPAN_ATTRIBUTES_KEY]: { 'launchdarkly.is_shadow': true },
      } as Record<string, unknown>,
    );
    expect(span.setAttribute).toHaveBeenCalledWith('launchdarkly.is_shadow', true);
  });

  it('never takes span attributes from template variables', () => {
    const span = { setAttribute: vi.fn(), addEvent: vi.fn() };
    setLdSpanAttributes(span as never, {
      __ld: { configKey: 'flag', variationKey: 'b', runId: 'r' },
      [String(SPAN_ATTRIBUTES_KEY)]: { 'launchdarkly.is_shadow': true },
      __ld_span: { 'launchdarkly.is_shadow': true },
    });
    expect(span.setAttribute).not.toHaveBeenCalledWith('launchdarkly.is_shadow', true);
  });
});

describe('failure edges', () => {
  afterEach(() => {
    forcedDigest.value = '';
  });

  it('treats a sampling rate of 1 or more as always sampled', () => {
    forcedDigest.value = 'f'.repeat(40);
    expect(inSample('shadow-1', CONTEXT, 1)).toBe(true);
    expect(inSample('shadow-1', CONTEXT, 1.5)).toBe(true);
    expect(inSample('shadow-1', CONTEXT, 0.999)).toBe(false);
  });

  it.each([
    ['missing', undefined],
    ['zero', 0],
    ['negative', -1],
    ['not finite', Number.NaN],
  ])('runShadow falls back to 30 seconds for a %s timeoutSeconds', async (_name, timeoutSeconds) => {
    const task = await deferredTask(makeClient(variationA()));
    const result = await runShadow({ ...task, timeoutSeconds } as unknown as ShadowTask, [
      recorder('ShadowProvider', 'x', { sleepMs: 20 }).handler,
    ]);
    expect(result.error).toBeUndefined();
  });

  it('runShadow resolves with an error for a malformed task', async () => {
    const task = await deferredTask(makeClient(variationA()));
    const broken = { ...task, config: { ...task.config, model: undefined } } as unknown as ShadowTask;
    const result = await runShadow(broken, [recorder('ShadowProvider').handler]);
    expect(result.error).toBeTruthy();
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
  ])('runShadow resolves with an error for a %s task', async (_name, task) => {
    const result = await runShadow(task as unknown as ShadowTask, [recorder('ShadowProvider').handler]);
    expect(result.error).toBeTruthy();
    expect(result.usage).toEqual({ total: 0, input: 0, output: 0 });
  });

  it('uses the error name when the error has no message', async () => {
    const task = await deferredTask(makeClient(variationA()));
    const result = await runShadow(task, [recorder('ShadowProvider', 'x', { error: new Error() }).handler]);
    expect(result.error).toBe('Error');
  });

  it("tracks a handler's own timeout error as an ordinary failure", async () => {
    const client = makeClient(variationA());
    const task = await deferredTask(client);
    const result = await runShadow(task, [
      recorder('ShadowProvider', 'x', { error: new Error('provider timeout') }).handler,
    ]);
    expect(result.error).toBe('provider timeout');
    expect(
      count(
        shadowEvents(client).map((e) => e[0]),
        '$ld:ai-shadow:generation:error',
      ),
    ).toBe(1);
  });

  it("parents a background shadow to the caller's trace", async () => {
    await use(makeClient(variationA()));
    const traceIds: (string | undefined)[] = [];
    const tracing = (provider: string) => {
      const r = recorder(provider);
      const inner = r.handler;
      const handler = (async (...args: Parameters<ProviderHandler>) => {
        traceIds.push(trace.getSpan(otelContext.active())?.spanContext().traceId);
        return inner(...args);
      }) as ProviderHandler;
      handler.providesFor = inner.providesFor;
      return handler;
    };
    const caller = new BasicTracerProvider().getTracer('test').startSpan('caller');
    await otelContext.with(trace.setSpan(otelContext.active(), caller), () =>
      config({ key: 'flag', handler: [tracing('TestProvider'), tracing('ShadowProvider')] }).invoke('hi', CONTEXT),
    );
    await waitForShadowsForTesting();
    caller.end();
    expect(traceIds).toEqual([caller.spanContext().traceId, caller.spanContext().traceId]);
  });

  it('hands over no task when the served call fails', async () => {
    await use(makeClient(variationA()));
    const tasks: ShadowTask[] = [];
    await expect(
      config({
        key: 'flag',
        handler: [recorder('TestProvider', 'x', { rejects: true }).handler, recorder('ShadowProvider').handler],
        skipShadows: true,
      })
        .invoke('hi', CONTEXT)
        .then(keepTasks(tasks)),
    ).rejects.toThrow();
    expect(tasks).toEqual([]);
  });

  it('still runs a shadow variation with malformed tools', async () => {
    const b = { ...variationB(), tools: 'not-a-tools-map' };
    const { b: shadow } = await invoke(makeClient(variationA(undefined, { b })));
    expect(shadow.calls).toHaveLength(1);
    expect(shadow.calls[0].config).not.toHaveProperty('tools');
  });
});

const JUDGE_KEY = 'quality-judge';

function judgeVariation() {
  return {
    _ldMeta: { enabled: true, variationKey: 'judge-v', version: 1, mode: 'messages' },
    model: { name: 'judge-model' },
    provider: { name: 'JudgeProvider' },
    instructions: 'Score the response.',
    evaluationMetricKey: 'quality',
  };
}

function withJudge(variation: Record<string, unknown>, samplingRate = 1): Record<string, unknown> {
  return { ...variation, judgeConfiguration: { judges: [{ key: JUDGE_KEY, samplingRate }] } };
}

/** A client that serves the judge variation for the judge key and `value` for every other key. */
function judgingClient(value: Record<string, unknown>): FakeClient {
  const client = makeClient(value);
  client.variation.mockImplementation(async (key: string) => (key === JUDGE_KEY ? judgeVariation() : value));
  return client;
}

function judgeRecorder(
  output = '{"score":0.8,"reasoning":"fine"}',
  opts: { rejects?: boolean; sleepMs?: number } = {},
) {
  return recorder('JudgeProvider', output, opts);
}

const TONE_JUDGE_KEY = 'tone-judge';

/** Like {@link judgingClient}, with a second judge on its own provider and metric. */
function twoJudgeClient(): FakeClient {
  const value = {
    ...variationA(undefined, {
      b: {
        ...variationB(),
        judgeConfiguration: {
          judges: [
            { key: JUDGE_KEY, samplingRate: 1 },
            { key: TONE_JUDGE_KEY, samplingRate: 1 },
          ],
        },
      },
    }),
  };
  const tone = {
    ...judgeVariation(),
    _ldMeta: { enabled: true, variationKey: 'tone-v', version: 1, mode: 'messages' },
    provider: { name: 'ToneProvider' },
    evaluationMetricKey: 'tone',
  };
  const client = makeClient(value);
  client.variation.mockImplementation(async (key: string) =>
    key === JUDGE_KEY ? judgeVariation() : key === TONE_JUDGE_KEY ? tone : value,
  );
  return client;
}

async function judgedTask(client: FakeClient): Promise<ShadowTask> {
  const tasks: ShadowTask[] = [];
  await use(client);
  await config({
    key: 'flag',
    handler: [recorder('TestProvider').handler, recorder('ShadowProvider').handler],
    skipShadows: true,
  })
    .invoke('question', CONTEXT)
    .then(keepTasks(tasks));
  return tasks[0];
}

/** The served judge's score is on `quality`, the shadow judge's on `$ld:ai-shadow:quality`. */
const scoreEvents = (client: FakeClient) =>
  events(client).filter((e) => e[0] === 'quality' || e[0] === '$ld:ai-shadow:quality');

async function invokeJudged(
  client: FakeClient,
  opts: { b?: ReturnType<typeof recorder>; judge?: ReturnType<typeof recorder>; skipJudges?: boolean } = {},
) {
  await use(client);
  const a = recorder('TestProvider', 'primary answer');
  const b = opts.b ?? recorder('ShadowProvider', 'shadow answer');
  const judge = opts.judge ?? judgeRecorder();
  const response = await config({
    key: 'flag',
    handler: [a.handler, b.handler, judge.handler],
    skipJudges: opts.skipJudges,
  }).invoke('question', CONTEXT);
  await waitForShadowsForTesting();
  return { response, a, b, judge };
}

describe('judges on a shadow', () => {
  it("runs the shadow's judge on the shadow's response", async () => {
    const client = judgingClient(variationA(undefined, { b: withJudge(variationB()) }));
    const { judge } = await invokeJudged(client);
    expect(judge.calls).toHaveLength(1);
    expect(judge.calls[0].input).toBe('shadow answer');
    expect(judge.calls[0].variables.response_to_evaluate).toBe('shadow answer');
    expect(judge.calls[0].variables.input).toBe('question');
  });

  it('gives the shadow handler its judgeConfiguration, as config() gives the served handler', async () => {
    const client = judgingClient(variationA(undefined, { b: withJudge(variationB()) }));
    const { b } = await invokeJudged(client);
    expect(b.calls[0].config.judgeConfiguration).toEqual({ judges: [{ key: JUDGE_KEY, samplingRate: 1 }] });
  });

  it('returns the served response before the shadow judge runs', async () => {
    const client = judgingClient(variationA(undefined, { b: withJudge(variationB()) }));
    await use(client);
    const judge = judgeRecorder();
    const response = await config({
      key: 'flag',
      handler: [recorder('TestProvider', 'primary answer').handler, recorder('ShadowProvider').handler, judge.handler],
    }).invoke('question', CONTEXT);
    expect(response.response).toBe('primary answer');
    expect(judge.calls).toHaveLength(0);
    await waitForShadowsForTesting();
    expect(judge.calls).toHaveLength(1);
  });

  it.each([
    [0, 0],
    [1, 1],
  ])('applies the judge sampling rate %s', async (rate, expected) => {
    const client = judgingClient(variationA(undefined, { b: withJudge(variationB(), rate) }));
    const { judge } = await invokeJudged(client);
    expect(judge.calls).toHaveLength(expected);
  });

  it('tracks the score under the shadow variation, marked as shadow', async () => {
    const client = judgingClient(withJudge(variationA(undefined, { b: withJudge(variationB()) })));
    await invokeJudged(client);
    const scores = scoreEvents(client);
    expect(scores).toHaveLength(2);
    const shadow = scores.find((e) => e[1].isShadow);
    const served = scores.find((e) => !e[1].isShadow);
    expect(shadow?.[1]).toMatchObject({
      isShadow: true,
      variationKey: 'b',
      primaryVariationKey: 'a',
      shadowRequestId: 'shadow-1',
      ownerKind: 'member',
      ownerId: 'member-1',
      judgeConfigKey: JUDGE_KEY,
    });
    expect(shadow?.[2]).toBe(0.8);
    expect(shadow?.[1].runId).toBe(served?.[1].runId);
    expect(served?.[1].variationKey).toBe('a');
    for (const field of SHADOW_FIELDS) {
      expect(served?.[1]).not.toHaveProperty(field);
    }
  });

  it('returns the judge results on the shadow result, and none when no judge ran', async () => {
    const tasks: ShadowTask[] = [];
    const client = judgingClient(variationA(undefined, { b: withJudge(variationB()) }));
    await use(client);
    const judge = judgeRecorder();
    await config({
      key: 'flag',
      handler: [recorder('TestProvider').handler, recorder('ShadowProvider').handler, judge.handler],
      skipShadows: true,
    })
      .invoke('question', CONTEXT)
      .then(keepTasks(tasks));
    const handlers = [recorder('ShadowProvider', 'shadow answer').handler, judge.handler];
    const result = await runShadow(tasks[0], handlers);
    expect(result.judgeResults?.[JUDGE_KEY]).toMatchObject({ score: 0.8, response: 'fine' });

    const unjudged = await runShadow(
      { ...tasks[0], config: { ...tasks[0].config, judgeConfiguration: undefined } },
      handlers,
    );
    expect(unjudged.error).toBeUndefined();
    expect(unjudged).not.toHaveProperty('judgeResults');
  });

  it('runs no judge when the shadow fails or times out', async () => {
    const failing = judgingClient(variationA(undefined, { b: withJudge(variationB()) }));
    const { judge } = await invokeJudged(failing, { b: recorder('ShadowProvider', 'x', { rejects: true }) });
    expect(judge.calls).toHaveLength(0);
    expect(scoreEvents(failing)).toEqual([]);

    await shutdown();
    const tasks: ShadowTask[] = [];
    const slow = judgingClient(variationA(undefined, { b: withJudge(variationB()) }));
    await use(slow);
    const slowJudge = judgeRecorder();
    await config({
      key: 'flag',
      handler: [recorder('TestProvider').handler, recorder('ShadowProvider').handler],
      shadowTimeoutSeconds: 0.005,
      skipShadows: true,
    })
      .invoke('question', CONTEXT)
      .then(keepTasks(tasks));
    const result = await runShadow(tasks[0], [
      recorder('ShadowProvider', 'late', { sleepMs: 50 }).handler,
      slowJudge.handler,
    ]);
    expect(result.error).toBe('timeout');
    expect(result).not.toHaveProperty('judgeResults');
    expect(slowJudge.calls).toHaveLength(0);
  });

  it('keeps a judge failure out of the shadow result', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const judge of [judgeRecorder('x', { rejects: true }), judgeRecorder('not a verdict')]) {
      error.mockClear();
      await shutdown();
      const tasks: ShadowTask[] = [];
      const client = judgingClient(variationA(undefined, { b: withJudge(variationB()) }));
      await use(client);
      await config({
        key: 'flag',
        handler: [recorder('TestProvider').handler, recorder('ShadowProvider').handler],
        skipShadows: true,
      })
        .invoke('question', CONTEXT)
        .then(keepTasks(tasks));
      const result = await runShadow(tasks[0], [recorder('ShadowProvider', 'shadow answer').handler, judge.handler]);
      expect(result.error).toBeUndefined();
      expect(result.usage.total).toBe(5);
      expect(judge.calls).toHaveLength(1);
      expect(scoreEvents(client)).toEqual([]);
      expect(error).toHaveBeenCalled();
    }
    warn.mockRestore();
    error.mockRestore();
  });

  it('keeps the other judges scoring when one judge fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = twoJudgeClient();
    const task = await judgedTask(client);
    const failing = judgeRecorder('x', { rejects: true });
    const tone = recorder('ToneProvider', '{"score":0.6,"reasoning":"calm"}');
    const result = await runShadow(task, [
      recorder('ShadowProvider', 'shadow answer').handler,
      failing.handler,
      tone.handler,
    ]);
    expect(result.error).toBeUndefined();
    expect(failing.calls).toHaveLength(1);
    expect(tone.calls).toHaveLength(1);
    expect(result.judgeResults).toBeDefined();
    expect(Object.keys(result.judgeResults ?? {})).toEqual([TONE_JUDGE_KEY]);
    expect(result.judgeResults?.[TONE_JUDGE_KEY]).toMatchObject({ score: 0.6, response: 'calm' });
    const toneEvents = events(client).filter((e) => e[0] === '$ld:ai-shadow:tone');
    expect(toneEvents).toHaveLength(1);
    expect(toneEvents[0][1]).toMatchObject({ isShadow: true, variationKey: 'b', judgeConfigKey: TONE_JUDGE_KEY });
    expect(toneEvents[0][2]).toBe(0.6);
    expect(error).toHaveBeenCalledWith(`Judge '${JUDGE_KEY}' failed:`, expect.anything());
    error.mockRestore();
  });

  it('runs the judges outside shadowTimeoutSeconds', async () => {
    const tasks: ShadowTask[] = [];
    const client = judgingClient(variationA(undefined, { b: withJudge(variationB()) }));
    await use(client);
    await config({
      key: 'flag',
      handler: [recorder('TestProvider').handler, recorder('ShadowProvider').handler],
      shadowTimeoutSeconds: 0.02,
      skipShadows: true,
    })
      .invoke('question', CONTEXT)
      .then(keepTasks(tasks));
    const slowJudge = judgeRecorder(undefined, { sleepMs: 60 });
    const result = await runShadow(tasks[0], [recorder('ShadowProvider', 'shadow answer').handler, slowJudge.handler]);
    expect(result.error).toBeUndefined();
    expect(result.judgeResults?.[JUDGE_KEY]).toMatchObject({ score: 0.8 });
    expect(scoreEvents(client)).toHaveLength(1);
  });

  it('never starts a client to resolve the shadow judges after shutdown()', async () => {
    vi.stubEnv('LD_SDK_KEY', 'sdk-key');
    mockLdInit.mockClear();
    mockLdInit.mockReturnValue({
      ...makeClient(variationA()),
      waitForInitialization: vi.fn().mockResolvedValue(undefined),
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const task = await judgedTask(twoJudgeClient());
      // The first judge's call is in flight when shutdown() lands, so the second judge resolves after it.
      const first = recorder('JudgeProvider', '{"score":0.8,"reasoning":"fine"}', { sleepMs: 5 });
      const firstHandler = (async (...args: Parameters<ProviderHandler>) => {
        await shutdown();
        return first.handler(...args);
      }) as ProviderHandler;
      firstHandler.providesFor = first.handler.providesFor;
      const tone = recorder('ToneProvider', '{"score":0.6,"reasoning":"calm"}');
      const result = await runShadow(task, [
        recorder('ShadowProvider', 'shadow answer').handler,
        firstHandler,
        tone.handler,
      ]);
      expect(result.error).toBeUndefined();
      expect(tone.calls).toHaveLength(0);
      expect(mockLdInit).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
      warn.mockRestore();
      vi.unstubAllEnvs();
      mockLdInit.mockReset();
    }
  });

  it('runs the shadow judge under the task conversation id', async () => {
    const task = await withConversationId('conv-1', () =>
      judgedTask(judgingClient(variationA(undefined, { b: withJudge(variationB()) }))),
    );
    const judge = judgeRecorder();
    await withConversationId('worker-conversation', () =>
      runShadow(task, [recorder('ShadowProvider', 'shadow answer').handler, judge.handler]),
    );
    expect(judge.calls).toHaveLength(1);
    expect(judge.calls[0].conversationId).toBe('conv-1');
  });

  it('runs no shadow judge when the shadow has no matching handler', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const client = judgingClient(variationA(undefined, { b: withJudge(variationB()) }));
    await use(client);
    const judge = judgeRecorder();
    await config({
      key: 'flag',
      handler: [recorder('TestProvider', 'primary answer').handler, judge.handler],
    }).invoke('question', CONTEXT);
    await waitForShadowsForTesting();
    expect(judge.calls).toHaveLength(0);
    expect(scoreEvents(client)).toEqual([]);
    expect(shadowEvents(client)).toEqual([]);
    debug.mockRestore();
  });

  it('runs the shadow judges when skipJudges hands the served judges back', async () => {
    const client = judgingClient(withJudge(variationA(undefined, { b: withJudge(variationB()) })));
    const { response, judge } = await invokeJudged(client, { skipJudges: true });
    expect(response.judgeTasks).toHaveLength(1);
    expect(judge.calls).toHaveLength(1);
    expect(judge.calls[0].input).toBe('shadow answer');
    expect(scoreEvents(client).map((e) => e[1].isShadow)).toEqual([true]);
  });

  it('emits the same judge events in the background and deferred', async () => {
    const backgroundClient = judgingClient(variationA(undefined, { b: withJudge(variationB()) }));
    await invokeJudged(backgroundClient);
    const background = comparable(shadowEvents(backgroundClient));

    await shutdown();
    const tasks: ShadowTask[] = [];
    const deferredClient = judgingClient(variationA(undefined, { b: withJudge(variationB()) }));
    await use(deferredClient);
    await config({
      key: 'flag',
      handler: [recorder('TestProvider', 'primary answer').handler, recorder('ShadowProvider').handler],
      skipShadows: true,
    })
      .invoke('question', CONTEXT)
      .then(keepTasks(tasks));
    expect(structuredClone(tasks[0])).toEqual(tasks[0]);
    await runShadow(tasks[0], [recorder('ShadowProvider', 'shadow answer').handler, judgeRecorder().handler]);
    expect(comparable(shadowEvents(deferredClient))).toEqual(background);
    expect(background.some(([name]) => name === '$ld:ai-shadow:quality')).toBe(true);
  });
});

describe('shadow event keys', () => {
  const SHADOW_PREFIX = '$ld:ai-shadow:';
  type Outcome = 'success' | 'failure' | 'timeout';
  const OUTCOMES: Outcome[] = ['success', 'failure', 'timeout'];
  const sorted = (names: string[]) => [...names].sort();
  const servedVariation = () => withJudge(variationA(undefined, { b: withJudge(variationB()) }));
  /** The events one successful model call sends, as `config().invoke()` sends them. */
  const MODEL_CALL_KEYS = [
    '$ld:ai:duration:total',
    '$ld:ai:generation:success',
    '$ld:ai:tokens:total',
    '$ld:ai:tokens:input',
    '$ld:ai:tokens:output',
  ];

  function shadowHandler(outcome: Outcome) {
    if (outcome === 'success') {
      return recorder('ShadowProvider', 'shadow answer');
    }
    return outcome === 'failure'
      ? recorder('ShadowProvider', 'x', { rejects: true })
      : recorder('ShadowProvider', 'late', { sleepMs: 100 });
  }

  /** The keys `config().invoke()` sends when `variation` is served, for the same outcome. */
  async function configKeys(variation: Record<string, unknown>, provider: string, fails: boolean): Promise<string[]> {
    await shutdown();
    const client = await use(judgingClient(variation));
    const handler = recorder(provider, 'answer', { rejects: fails });
    await config({ key: 'flag', handler: [handler.handler, judgeRecorder().handler] })
      .invoke('question', CONTEXT)
      .catch(() => undefined);
    await shutdown();
    return events(client).map((e) => e[0]);
  }

  /** Runs one shadow with one judge on A and on B, and returns every event and the ones the shadow run sent. */
  async function runOnce(mode: 'background' | 'deferred', outcome: Outcome) {
    const client = await use(judgingClient(servedVariation()));
    const a = recorder('TestProvider', 'primary answer');
    const b = shadowHandler(outcome);
    const judge = judgeRecorder();
    const tasks: ShadowTask[] = [];
    const response = await config({
      key: 'flag',
      handler: [a.handler, b.handler, judge.handler],
      shadowTimeoutSeconds: outcome === 'timeout' ? 0.02 : undefined,
      skipShadows: mode === 'deferred',
    })
      .invoke('question', CONTEXT)
      .then(keepTasks(tasks));
    await waitForShadowsForTesting();
    const before = client.track.mock.calls.length;
    if (mode === 'deferred') {
      expect(tasks).toHaveLength(1);
      await runShadow(tasks[0], [b.handler, judge.handler]);
    }
    if (outcome === 'timeout') {
      await new Promise((r) => setTimeout(r, 150));
    }
    return { client, response, deferredCalls: client.track.mock.calls.slice(before) };
  }

  it('maps every key into the shadow namespace', () => {
    expect(shadowEventKey('$ld:ai:tokens:input')).toBe('$ld:ai-shadow:tokens:input');
    expect(shadowEventKey('$ld:ai:generation:error')).toBe('$ld:ai-shadow:generation:error');
    expect(shadowEventKey('$ld:ai:judge:relevance')).toBe('$ld:ai-shadow:judge:relevance');
    expect(shadowEventKey('my-relevance')).toBe('$ld:ai-shadow:my-relevance');
    expect(shadowEventKey('$ld:ai-shadow:tokens:input')).toBe('$ld:ai-shadow:tokens:input');
    expect(shadowEventKey('$ld:ai-shadow:my-relevance')).toBe('$ld:ai-shadow:my-relevance');
  });

  describe.each(['background', 'deferred'] as const)('%s', (mode) => {
    it.each(OUTCOMES)('sends every shadow event under $ld:ai-shadow: on %s', async (outcome) => {
      const fails = outcome !== 'success';
      const expectedShadow = (await configKeys(withJudge(variationB()), 'ShadowProvider', fails)).map(shadowEventKey);
      const expectedServed = await configKeys(servedVariation(), 'TestProvider', false);

      const { client, deferredCalls } = await runOnce(mode, outcome);
      const shadow = shadowEvents(client).map((e) => e[0]);
      const served = primaryEvents(client).map((e) => e[0]);

      expect(shadow.length).toBeGreaterThan(0);
      for (const name of shadow) {
        expect(name.startsWith(SHADOW_PREFIX)).toBe(true);
        expect(name.startsWith('$ld:ai:')).toBe(false);
      }
      expect(sorted(shadow)).toEqual(sorted(expectedShadow));
      expect(sorted(served)).toEqual(sorted(expectedServed));
      expect(served.some((name) => name.startsWith(SHADOW_PREFIX))).toBe(false);

      if (mode === 'deferred') {
        // runShadow's own usage event stays on $ld:ai:sdk:usage; everything else it sends is shadow traffic.
        for (const [name, , data] of deferredCalls) {
          if (name === '$ld:ai:sdk:usage') {
            expect(data?.helper).toBe('client.runShadow');
          } else {
            expect(name.startsWith(SHADOW_PREFIX)).toBe(true);
          }
        }
      }
      expect(usageHelpers(client)).toContain('client.config.invoke');
    });
  });

  it.each([
    'background',
    'deferred',
  ] as const)("sends a shadow judge's own model-call events under $ld:ai-shadow: with the shadow fields (%s)", async (mode) => {
    const { client } = await runOnce(mode, 'success');
    const judgeCalls = events(client).filter((e) => e[1].configKey === JUDGE_KEY);
    const shadowCalls = judgeCalls.filter((e) => e[0].startsWith(SHADOW_PREFIX));
    const servedCalls = judgeCalls.filter((e) => !e[0].startsWith(SHADOW_PREFIX));

    expect(sorted(shadowCalls.map((e) => e[0]))).toEqual(sorted(MODEL_CALL_KEYS.map(shadowEventKey)));
    for (const [, data] of shadowCalls) {
      expect(data).toMatchObject({
        configKey: JUDGE_KEY,
        variationKey: 'judge-v',
        isShadow: true,
        primaryVariationKey: 'a',
        shadowRequestId: 'shadow-1',
        ownerKind: 'member',
        ownerId: 'member-1',
      });
    }

    expect(sorted(servedCalls.map((e) => e[0]))).toEqual(sorted(MODEL_CALL_KEYS));
    for (const [, data] of servedCalls) {
      for (const field of SHADOW_FIELDS) {
        expect(data).not.toHaveProperty(field);
      }
    }
  });

  it.each([
    'background',
    'deferred',
  ] as const)("puts B's identity and A's run id on B's events, and the judge call's own on the judge call's (%s)", async (mode) => {
    const { client, response } = await runOnce(mode, 'success');
    const servedRunId = response.trackData?.runId;
    expect(servedRunId).toBeTruthy();
    const shadow = shadowEvents(client);

    // B's run events and the judge's score: B's configKey and variationKey, A's runId.
    const runEvents = shadow.filter((e) => e[1].configKey === 'flag' && e[1].judgeConfigKey === undefined);
    expect(sorted(runEvents.map((e) => e[0]))).toEqual(sorted(MODEL_CALL_KEYS.map(shadowEventKey)));
    const scores = shadow.filter((e) => e[0] === '$ld:ai-shadow:quality');
    expect(scores).toHaveLength(1);
    expect(scores[0][1].judgeConfigKey).toBe(JUDGE_KEY);
    for (const [, data] of [...runEvents, ...scores]) {
      expect(data).toMatchObject({ configKey: 'flag', variationKey: 'b', runId: servedRunId });
    }

    // The judge call's own events: the judge config's configKey and the judge call's own runId.
    const judgeCalls = shadow.filter((e) => e[1].configKey === JUDGE_KEY);
    expect(sorted(judgeCalls.map((e) => e[0]))).toEqual(sorted(MODEL_CALL_KEYS.map(shadowEventKey)));
    const judgeRunId = judgeCalls[0][1].runId;
    expect(judgeRunId).toBeTruthy();
    for (const [, data] of judgeCalls) {
      expect(data).toMatchObject({ configKey: JUDGE_KEY, variationKey: 'judge-v', runId: judgeRunId });
      expect(data.runId).not.toBe(servedRunId);
      expect(data.variationKey).not.toBe('b');
    }
    // Every event of the shadow is one of the three groups above.
    expect(runEvents.length + scores.length + judgeCalls.length).toBe(shadow.length);

    // The served judge's call has a run id of its own too.
    const servedJudgeRunIds = new Set(
      primaryEvents(client)
        .filter((e) => e[1].configKey === JUDGE_KEY)
        .map((e) => e[1].runId),
    );
    expect(servedJudgeRunIds.size).toBe(1);
    expect(servedJudgeRunIds.has(judgeRunId)).toBe(false);
    expect(servedJudgeRunIds.has(servedRunId)).toBe(false);
  });

  it.each([
    ['quality', '$ld:ai-shadow:quality'],
    ['$ld:ai:judge:relevance', '$ld:ai-shadow:judge:relevance'],
    ['$ld:ai-shadow:relevance', '$ld:ai-shadow:relevance'],
  ])('sends the judge metric key %s as %s on a shadow, and unchanged on the served call', async (metricKey, shadowKey) => {
    const value = servedVariation();
    const client = makeClient(value);
    client.variation.mockImplementation(async (key: string) =>
      key === JUDGE_KEY ? { ...judgeVariation(), evaluationMetricKey: metricKey } : value,
    );
    await invokeJudged(client);
    const scores = events(client).filter((e) => e[1].judgeConfigKey === JUDGE_KEY);
    const shadow = scores.filter((e) => e[1].isShadow);
    const served = scores.filter((e) => !e[1].isShadow);
    expect(shadow.map((e) => e[0])).toEqual([shadowKey]);
    expect(shadow[0][1]).toMatchObject({ variationKey: 'b', primaryVariationKey: 'a' });
    expect(served.map((e) => e[0])).toEqual([metricKey]);
  });
});

/** A shadow handler that stops at a gate, so a test can replace the client while the shadow is in flight. */
function gatedShadow(opts: { fail?: boolean } = {}) {
  let release!: () => void;
  let enter!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const started = new Promise<void>((r) => {
    enter = r;
  });
  const handler = (async () => {
    enter();
    await gate;
    if (opts.fail) throw new Error('gated shadow failed');
    return { output: 'shadow answer', usage: { input_tokens: 3, output_tokens: 2 } };
  }) as ProviderHandler;
  handler.providesFor = ['ShadowProvider', 'messages'];
  return { handler, started, release };
}

const settle = () => new Promise((r) => setTimeout(r, 20));
const shadowKeys = (client: FakeClient) => events(client).filter((e) => e[0].startsWith('$ld:ai-shadow:'));

describe('a shadow that outlives its client', () => {
  it('tracks nothing on the client installed after it began (background shadow)', async () => {
    const client1 = await use(makeClient(variationA()));
    const gated = gatedShadow({ fail: true });
    await config({ key: 'flag', handler: [recorder('TestProvider').handler, gated.handler] }).invoke('hi', CONTEXT);
    await gated.started;
    await shutdown();
    const client2 = await use(makeClient(variationA()));
    gated.release();
    await settle();
    expect(shadowKeys(client2)).toEqual([]);
    expect(shadowKeys(client1)).toEqual([]);
  });

  it('tracks nothing on the client installed after it began (stream shadow)', async () => {
    const client1 = await use(makeClient(variationA()));
    const gated = gatedShadow();
    await collect(
      await config({ key: 'flag', handler: [recorder('TestProvider').handler, gated.handler] }).stream('hi', CONTEXT),
    );
    await gated.started;
    await shutdown();
    const client2 = await use(makeClient(variationA()));
    gated.release();
    await settle();
    expect(shadowKeys(client2)).toEqual([]);
    expect(shadowKeys(client1)).toEqual([]);
  });

  it('keeps its own result when it finishes on a replaced client (deferred runShadow)', async () => {
    const task = await deferredTask(makeClient(variationA()));
    const gated = gatedShadow({ fail: true });
    const pending = runShadow(task, [gated.handler]);
    await gated.started;
    await shutdown();
    const client2 = await use(makeClient(variationA()));
    gated.release();
    const result = await pending;
    expect(result.error).toBe('gated shadow failed');
    expect(shadowKeys(client2)).toEqual([]);
  });

  it('runs no judge and tracks no judge score on the client installed after it began', async () => {
    const task = await judgedTask(twoJudgeClient());
    let release!: () => void;
    let enter!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const started = new Promise<void>((r) => {
      enter = r;
    });
    const first = recorder('JudgeProvider', '{"score":0.8,"reasoning":"fine"}');
    const firstHandler = (async (...args: Parameters<ProviderHandler>) => {
      enter();
      await gate;
      return first.handler(...args);
    }) as ProviderHandler;
    firstHandler.providesFor = first.handler.providesFor;
    const tone = recorder('ToneProvider', '{"score":0.6,"reasoning":"calm"}');
    const pending = runShadow(task, [recorder('ShadowProvider', 'shadow answer').handler, firstHandler, tone.handler]);
    await started;
    await shutdown();
    const client2 = await use(twoJudgeClient());
    release();
    const result = await pending;
    expect(result.error).toBeUndefined();
    expect(shadowKeys(client2)).toEqual([]);
    expect(tone.calls).toHaveLength(0);
    expect(client2.variation).not.toHaveBeenCalledWith(TONE_JUDGE_KEY, expect.anything(), expect.anything());
  });

  it('still tracks on its own client when nothing replaces it, and a later call tracks on the new client', async () => {
    const client1 = makeClient(variationA());
    await invoke(client1);
    expect(shadowKeys(client1).map((e) => e[0])).toContain('$ld:ai-shadow:generation:success');

    await shutdown();
    const client2 = await use(makeClient(variationA()));
    await config({
      key: 'flag',
      handler: [recorder('TestProvider').handler, recorder('ShadowProvider').handler],
    }).invoke('again', CONTEXT);
    await waitForShadowsForTesting();
    expect(primaryEvents(client2).map((e) => e[0])).toContain('$ld:ai:generation:success');
    expect(shadowKeys(client2).map((e) => e[0])).toContain('$ld:ai-shadow:generation:success');
  });

  it.each([
    ['fails', true, 'gated shadow failed'],
    ['succeeds', false, undefined],
  ])('keeps its own result, and throws nothing, when shutdown() lands and no client follows (%s)', async (_n, fail, error) => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
      const client1 = makeClient(variationA());
      const task = await deferredTask(client1);
      const gated = gatedShadow({ fail });
      const pending = runShadow(task, [gated.handler]);
      await gated.started;
      await shutdown();
      gated.release();
      const result = await pending;
      await settle();
      expect(result.error).toBe(error);
      expect(shadowKeys(client1)).toEqual([]);
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });
});
