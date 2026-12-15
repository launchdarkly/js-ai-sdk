/**
 * How `graph()` reports a node that fails or that the app cancels, and the graph run it ends.
 *
 * - A node follows the `config()` rules under its own run id: a failure or cancellation sends the
 *   node's `$ld:ai:duration:total` and `$ld:ai:generation:error` once, with the tokens it spent.
 * - The graph run sends `$ld:ai:graph:duration:total` then `$ld:ai:graph:invocation_failure` once,
 *   also when the app stops reading its stream, and `launchdarkly.graph` ends ERROR with
 *   `error.type` (`cancelled` and `launchdarkly.run.cancelled` for a cancellation).
 * - A node that finished keeps its success, and a stream closed after `done` stays a success.
 */
import { context as otelContext, type Span, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@launchdarkly/node-server-sdk', () => ({ init: vi.fn() }));

import { markSpanFailed } from '../errors.js';
import { graph } from '../graph.js';
import { initClient, shutdown } from '../lifecycle.js';
import type { GraphStreamEvent, LDClientInterface, LDContext, ProviderHandler } from '../types.js';
import { createRunUsage, endAbandonedRunSpan, endSpanOnce, reportSpentUsage } from '../utils.js';

const CONTEXT: LDContext = { kind: 'user', key: 'u1' };
const IGNORED = new Set(['$ld:ai:sdk:usage', '$ld:ai:sdk:info', '$ld:ai:tool_call']);

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
const tracer = provider.getTracer('test');
const contextManager = new AsyncLocalStorageContextManager();

const node = (instructions: string) => ({
  _ldMeta: { enabled: true, variationKey: 'v1', version: 1, mode: 'messages' },
  model: { name: 'gpt-4' },
  provider: { name: 'TestProvider' },
  instructions,
});

const VARIATIONS: Record<string, unknown> = {
  g: { root: 'root', edges: { root: [{ key: 'leaf' }] } },
  root: node('root'),
  leaf: node('leaf'),
};

type Behaviour = { turns: Array<[number, number]>; error?: unknown };

/**
 * A streaming handler like the LaunchDarkly packages build: one root span, a run total handed to
 * `reportSpentUsage`, `markSpanFailed` on a throw, `endAbandonedRunSpan` when abandoned. Each turn
 * yields a chunk, then adds its usage. The node is told apart by its instructions.
 */
function handlerFor(behaviour: Record<string, Behaviour>): ProviderHandler {
  const h = (async () => ({ output: 'unused', usage: {} })) as ProviderHandler;
  h.providesFor = ['TestProvider', 'messages'];
  h.stream = async function* (config, _input, _tools, variables = {}) {
    const key = String(config.instructions ?? '').startsWith('leaf') ? 'leaf' : 'root';
    const { turns, error } = behaviour[key] ?? { turns: [[1, 1]] };
    const span: Span = tracer.startSpan('invoke_agent');
    span.setAttribute('node', key);
    const ended = new Set<Span>();
    const runUsage = createRunUsage();
    reportSpentUsage(variables, runUsage);
    try {
      for (const [input, output] of turns) {
        yield { type: 'chunk' as const, text: `${key} ` };
        runUsage.add({ input, output, cacheRead: 0, cacheCreation: 0 });
      }
      if (error) throw error;
      span.setStatus({ code: SpanStatusCode.OK });
      endSpanOnce(span, ended);
      yield {
        type: 'done' as const,
        output: key,
        usage: { input_tokens: runUsage.total.input, output_tokens: runUsage.total.output },
      };
    } catch (err) {
      markSpanFailed(span, err);
      endSpanOnce(span, ended);
      throw err;
    } finally {
      endAbandonedRunSpan(span, ended, variables);
    }
  };
  return h;
}

let client: LDClientInterface & { track: ReturnType<typeof vi.fn> };

/** `[event, configKey, runId, value]` for every event this file is about. */
const events = () =>
  client.track.mock.calls
    .filter((c) => !IGNORED.has(c[0]))
    .map((c) => [c[0], c[2]?.configKey, c[2]?.runId, c[3]] as [string, string, string, unknown]);
const nodeEvents = (key: string) =>
  events()
    .filter(([name, configKey]) => configKey === key && !name.startsWith('$ld:ai:graph:'))
    .map(([name, , , value]) => [name, value]);
const graphOutcome = () =>
  events()
    .map(([name]) => name)
    .filter((name) => /^\$ld:ai:graph:(duration:total|invocation_success|invocation_failure)$/.test(name));
const graphSpan = () => exporter.getFinishedSpans().find((s) => s.name === 'launchdarkly.graph');
const nodeSpan = (key: string) =>
  exporter.getFinishedSpans().find((s) => s.name === 'invoke_agent' && s.attributes.node === key);

const FAILED_WITH_TOKENS = [
  '$ld:ai:duration:total',
  '$ld:ai:generation:error',
  '$ld:ai:tokens:total',
  '$ld:ai:tokens:input',
  '$ld:ai:tokens:output',
];

beforeAll(() => {
  contextManager.enable();
  otelContext.setGlobalContextManager(contextManager);
  trace.setGlobalTracerProvider(provider);
});

afterAll(async () => {
  otelContext.disable();
  await provider.shutdown();
});

beforeEach(async () => {
  await shutdown();
  exporter.reset();
  client = {
    variation: vi.fn(async (key: string) => VARIATIONS[key]),
    track: vi.fn(),
    flush: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as typeof client;
  await initClient(client);
});

afterEach(async () => {
  await shutdown();
});

describe('graph() node failures', () => {
  it('reports a node that fails after reporting usage, under its own run id, and keeps the earlier success', async () => {
    const handler = handlerFor({
      root: { turns: [[2, 1]] },
      leaf: { turns: [[30, 4]], error: Object.assign(new Error('rate limited'), { status: 429 }) },
    });

    await expect(graph('g', { handlers: [handler] }).invoke('hi', CONTEXT)).rejects.toThrow('rate limited');

    expect(nodeEvents('root').map(([name]) => name)).toContain('$ld:ai:generation:success');
    expect(nodeEvents('leaf').map(([name]) => name)).toEqual(FAILED_WITH_TOKENS);
    expect(nodeEvents('leaf')).toContainEqual(['$ld:ai:tokens:total', 34]);
    const leafRunId = events().find(([name]) => name === '$ld:ai:generation:error')?.[2];
    const graphRunId = events().find(([name]) => name === '$ld:ai:graph:invocation_failure')?.[2];
    const rootRunId = events().find(([name]) => name === '$ld:ai:generation:success')?.[2];
    expect(new Set([leafRunId, graphRunId, rootRunId]).size).toBe(3);
    expect(graphOutcome()).toEqual(['$ld:ai:graph:duration:total', '$ld:ai:graph:invocation_failure']);
    const span = graphSpan();
    expect(span?.status.code).toBe(SpanStatusCode.ERROR);
    expect(span?.attributes['error.type']).toBe('Error');
    expect(span?.attributes['http.response.status_code']).toBe(429);
    expect(nodeSpan('leaf')?.attributes['error.type']).toBe('Error');
  });

  it('sends no node token events for a node that fails before any usage', async () => {
    const handler = handlerFor({ leaf: { turns: [], error: new TypeError('fetch failed') } });

    await expect(graph('g', { handlers: [handler] }).invoke('hi', CONTEXT)).rejects.toThrow('fetch failed');

    expect(nodeEvents('leaf').map(([name]) => name)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
    expect(graphSpan()?.attributes['error.type']).toBe('TypeError');
  });

  it('reports a cancelled node, and the graph run as cancelled', async () => {
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const handler = handlerFor({ leaf: { turns: [[5, 1]], error: abort } });

    await expect(graph('g', { handlers: [handler] }).invoke('hi', CONTEXT)).rejects.toThrow('aborted');

    expect(nodeEvents('leaf').map(([name]) => name)).toEqual(FAILED_WITH_TOKENS);
    expect(nodeSpan('leaf')?.attributes['error.type']).toBe('cancelled');
    expect(graphOutcome()).toEqual(['$ld:ai:graph:duration:total', '$ld:ai:graph:invocation_failure']);
    const span = graphSpan();
    expect(span?.attributes['error.type']).toBe('cancelled');
    expect(span?.attributes['launchdarkly.run.cancelled']).toBe(true);
  });
});

describe('graph().stream() cancellation', () => {
  const stopAt = async (stream: AsyncGenerator<GraphStreamEvent>, stop: (event: GraphStreamEvent) => boolean) => {
    for await (const event of stream) {
      if (stop(event)) break;
    }
  };

  it('reports an abandoned node stream as a cancelled node with what it spent, and the graph as cancelled', async () => {
    const handler = handlerFor({
      root: { turns: [[1, 1]] },
      leaf: {
        turns: [
          [8, 2],
          [1, 1],
        ],
      },
    });

    // The leaf's first turn adds its usage after its chunk, so stop at the second leaf chunk.
    let leafChunks = 0;
    await stopAt(
      graph('g', { handlers: [handler] }).stream('hi', CONTEXT),
      (e) => e.type === 'chunk' && e.nodeKey === 'leaf' && ++leafChunks === 2,
    );

    expect(nodeEvents('root').map(([name]) => name)).toContain('$ld:ai:generation:success');
    expect(nodeEvents('leaf').map(([name]) => name)).toEqual(FAILED_WITH_TOKENS);
    expect(nodeEvents('leaf')).toContainEqual(['$ld:ai:tokens:total', 10]);
    expect(nodeSpan('leaf')?.attributes['launchdarkly.run.cancelled']).toBe(true);
    expect(graphOutcome()).toEqual(['$ld:ai:graph:duration:total', '$ld:ai:graph:invocation_failure']);
    const span = graphSpan();
    expect(span?.status.code).toBe(SpanStatusCode.ERROR);
    expect(span?.attributes['error.type']).toBe('cancelled');
    expect(span?.attributes['launchdarkly.run.cancelled']).toBe(true);
    expect(span?.attributes['launchdarkly.stream.abandoned']).toBe(true);
  });

  it('reports a failed node stream once, and the graph failure once', async () => {
    const handler = handlerFor({ leaf: { turns: [[3, 1]], error: new Error('stream reset') } });

    await expect(stopAt(graph('g', { handlers: [handler] }).stream('hi', CONTEXT), () => false)).rejects.toThrow(
      'stream reset',
    );

    expect(nodeEvents('leaf').map(([name]) => name)).toEqual(FAILED_WITH_TOKENS);
    expect(graphOutcome()).toEqual(['$ld:ai:graph:duration:total', '$ld:ai:graph:invocation_failure']);
  });

  it('keeps a stream closed after done a success', async () => {
    const handler = handlerFor({});

    await stopAt(graph('g', { handlers: [handler] }).stream('hi', CONTEXT), (e) => e.type === 'done');

    expect(graphOutcome()).toEqual(['$ld:ai:graph:duration:total', '$ld:ai:graph:invocation_success']);
    expect(events().map(([name]) => name)).not.toContain('$ld:ai:generation:error');
    expect(graphSpan()?.status.code).toBe(SpanStatusCode.OK);
  });
});
