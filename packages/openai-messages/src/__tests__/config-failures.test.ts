/**
 * `config()` with the OpenAI messages handler, for a call that fails or that the app cancels: the
 * events it sends and the root span it ends with. A real tracer exports the spans; the OpenAI SDK is
 * mocked at the module.
 */
import {
  config,
  initClient,
  type LDClientInterface,
  type LDContext,
  runShadow,
  type ShadowTask,
  shutdown,
} from '@launchdarkly/ai-server';
import { context, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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

const CONTEXT: LDContext = { kind: 'user', key: 'u1' };
// Tool-call events are not what these tests are about.
const BOOKKEEPING = new Set(['$ld:ai:sdk:usage', '$ld:ai:sdk:info', '$ld:ai:tool_call']);
const FAILED_WITH_TOKENS = [
  '$ld:ai:duration:total',
  '$ld:ai:generation:error',
  '$ld:ai:tokens:total',
  '$ld:ai:tokens:input',
  '$ld:ai:tokens:output',
];

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
const contextManager = new AsyncLocalStorageContextManager();

const variation = {
  _ldMeta: { enabled: true, variationKey: 'a', version: 1, mode: 'messages' },
  model: { name: 'gpt-4o' },
  provider: { name: 'OpenAI' },
  instructions: 'Be helpful.',
  tools: { lookup: { name: 'lookup', type: 'function', parameters: {} } },
};

const toolCallResponse = () => ({
  id: 'resp_tool',
  model: 'gpt-4o',
  output: [{ type: 'function_call', name: 'lookup', call_id: 'call_1', arguments: '{}' }],
  output_text: '',
  usage: { input_tokens: 30, output_tokens: 4 },
});

const finalResponse = (text = 'done') => ({
  id: 'resp_final',
  model: 'gpt-4o',
  output: [],
  output_text: text,
  usage: { input_tokens: 10, output_tokens: 5 },
});

/** A Responses API stream that yields `deltas`, then resolves to `finalResp` or fails with `error`. */
const streamOf = (deltas: string[], finalResp: unknown, error?: Error) => ({
  [Symbol.asyncIterator]: async function* () {
    for (const delta of deltas) yield { type: 'response.output_text.delta', delta };
    if (error) throw error;
  },
  finalResponse: vi.fn().mockResolvedValue(finalResp),
});

class APIUserAbortError extends Error {
  constructor() {
    super('Request was aborted.');
  }
}

let client: LDClientInterface & { track: ReturnType<typeof vi.fn> };
const keys = () => client.track.mock.calls.filter((c) => !BOOKKEEPING.has(c[0])).map((c) => c[0] as string);
const eventValue = (key: string) => client.track.mock.calls.find((c) => c[0] === key)?.[3];
const root = () => {
  const roots = exporter.getFinishedSpans().filter((s) => s.name === 'invoke_agent');
  expect(roots).toHaveLength(1);
  return roots[0];
};
const run = () => config({ key: 'flag', handler: createOpenAIMessagesHandler(), toolHandlers: { lookup: () => 'ok' } });

beforeAll(() => {
  contextManager.enable();
  context.setGlobalContextManager(contextManager);
  trace.setGlobalTracerProvider(provider);
});

afterAll(async () => {
  context.disable();
  await provider.shutdown();
});

beforeEach(async () => {
  vi.clearAllMocks();
  exporter.reset();
  await shutdown();
  client = {
    variation: vi.fn().mockResolvedValue(variation),
    track: vi.fn(),
    flush: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as typeof client;
  await initClient(client);
});

afterEach(async () => {
  await shutdown();
});

describe('openai-messages through config()', () => {
  it('reports an abort mid-invoke as a cancelled failure with the tokens the first turn spent', async () => {
    mockResponsesCreate.mockResolvedValueOnce(toolCallResponse()).mockRejectedValueOnce(new APIUserAbortError());

    await expect(run().invoke('hi', CONTEXT)).rejects.toThrow('aborted');

    expect(keys()).toEqual(FAILED_WITH_TOKENS);
    expect(eventValue('$ld:ai:tokens:total')).toBe(34);
    const span = root();
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.attributes['error.type']).toBe('cancelled');
    expect(span.attributes['launchdarkly.run.cancelled']).toBe(true);
    expect(span.attributes['gen_ai.usage.input_tokens']).toBe(30);
  });

  it('sends the tokens of the turn that completed when the second turn fails, with the error class and status', async () => {
    class RateLimitError extends Error {
      status = 429;
    }
    mockResponsesCreate.mockResolvedValueOnce(toolCallResponse()).mockRejectedValueOnce(new RateLimitError('slow'));

    await expect(run().invoke('hi', CONTEXT)).rejects.toThrow('slow');

    expect(keys()).toEqual(FAILED_WITH_TOKENS);
    expect(eventValue('$ld:ai:tokens:input')).toBe(30);
    expect(eventValue('$ld:ai:tokens:output')).toBe(4);
    const span = root();
    expect(span.attributes['error.type']).toBe('RateLimitError');
    expect(span.attributes['http.response.status_code']).toBe(429);
    expect(span.attributes['launchdarkly.run.cancelled']).toBeUndefined();
  });

  it('sends no token events when the first call fails', async () => {
    mockResponsesCreate.mockRejectedValueOnce(new TypeError('fetch failed'));

    await expect(run().invoke('hi', CONTEXT)).rejects.toThrow('fetch failed');

    expect(keys()).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
    expect(root().attributes['error.type']).toBe('TypeError');
    expect(root().attributes['gen_ai.usage.input_tokens']).toBeUndefined();
  });

  it('reports a stream the app abandons as cancelled, with the tokens its completed turn spent', async () => {
    mockResponsesStream
      .mockReturnValueOnce(streamOf([], toolCallResponse()))
      .mockReturnValueOnce(streamOf(['par', 'tial'], finalResponse()));

    for await (const event of run().stream('hi', CONTEXT)) {
      if (event.type === 'chunk') break;
    }

    expect(keys()).toEqual(FAILED_WITH_TOKENS);
    expect(eventValue('$ld:ai:tokens:total')).toBe(34);
    const span = root();
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.attributes['error.type']).toBe('cancelled');
    expect(span.attributes['launchdarkly.run.cancelled']).toBe(true);
    expect(span.attributes['launchdarkly.stream.abandoned']).toBe(true);
  });

  it('sends the tokens a stream spent when it errors after a turn reported usage', async () => {
    mockResponsesStream
      .mockReturnValueOnce(streamOf([], toolCallResponse()))
      .mockReturnValueOnce(streamOf(['par'], finalResponse(), new Error('stream reset')));

    await expect(
      (async () => {
        for await (const _ of run().stream('hi', CONTEXT));
      })(),
    ).rejects.toThrow('stream reset');

    expect(keys()).toEqual(FAILED_WITH_TOKENS);
    expect(eventValue('$ld:ai:tokens:total')).toBe(34);
    expect(root().attributes['error.type']).toBe('Error');
    expect(root().attributes['launchdarkly.run.cancelled']).toBeUndefined();
  });

  it('still reports a complete stream as one success', async () => {
    mockResponsesStream.mockReturnValueOnce(streamOf(['all'], finalResponse('all')));

    for await (const _ of run().stream('hi', CONTEXT));

    expect(keys()).toEqual([
      '$ld:ai:duration:total',
      '$ld:ai:generation:success',
      '$ld:ai:tokens:total',
      '$ld:ai:tokens:input',
      '$ld:ai:tokens:output',
    ]);
    expect(root().status.code).toBe(SpanStatusCode.OK);
  });
});

describe('openai-messages called directly', () => {
  it('ends every span of an aborted call ERROR with cancelled, and tracks nothing', async () => {
    mockResponsesCreate.mockRejectedValueOnce(new APIUserAbortError());

    await expect(createOpenAIMessagesHandler()(variation as never, 'hi', { lookup: () => 'ok' }, {})).rejects.toThrow(
      'aborted',
    );

    expect(keys()).toEqual([]);
    const spans = exporter.getFinishedSpans();
    expect(spans.map((s) => s.name).sort()).toEqual(['chat gpt-4o', 'invoke_agent']);
    for (const span of spans) {
      expect(span.status.code).toBe(SpanStatusCode.ERROR);
      expect(span.attributes['error.type']).toBe('cancelled');
      expect(span.attributes['launchdarkly.run.cancelled']).toBe(true);
    }
  });
});

describe('openai-messages shadow timeout', () => {
  const shadowed = {
    ...variation,
    shadowConfiguration: {
      shadows: {
        fallthrough: [
          {
            id: 'shadow-1',
            variationKey: 'b',
            samplingRate: 1,
            endsAt: Date.now() + 3_600_000,
            ownerKind: 'member',
            ownerId: 'm',
          },
        ],
      },
      variations: {
        // A shadow runs with no tools, so its variation offers none.
        b: {
          ...variation,
          tools: undefined,
          _ldMeta: { enabled: true, variationKey: 'b', version: 2, mode: 'messages' },
        },
      },
    },
  };

  it("aborts the timed-out shadow's model call and ends its spans cancelled", async () => {
    await shutdown();
    client.variation = vi.fn().mockResolvedValue(shadowed) as never;
    (client as unknown as { variationDetail: unknown }).variationDetail = vi
      .fn()
      .mockResolvedValue({ value: shadowed, reason: { kind: 'FALLTHROUGH' } });
    await initClient(client);
    mockResponsesCreate.mockResolvedValueOnce(finalResponse('served'));
    const handler = createOpenAIMessagesHandler();
    const { shadowTasks } = await config({
      key: 'flag',
      handler,
      toolHandlers: { lookup: () => 'ok' },
      skipShadows: true,
    }).invoke('hi', CONTEXT);
    expect(shadowTasks).toHaveLength(1);
    const task = { ...(shadowTasks as ShadowTask[])[0], timeoutSeconds: 0.05 };
    exporter.reset();
    client.track.mockClear();
    let signal: AbortSignal | undefined;
    mockResponsesCreate.mockImplementationOnce(
      (_params: unknown, options?: { signal?: AbortSignal }) =>
        new Promise((_, reject) => {
          signal = options?.signal;
          signal?.addEventListener('abort', () => reject(new APIUserAbortError()), { once: true });
        }),
    );

    const result = await runShadow(task, [handler]);

    expect(result.error).toBe('timeout');
    expect(signal?.aborted).toBe(true);
    // Nothing was spent before the abort, so no token events.
    expect(keys()).toEqual(['$ld:ai-shadow:duration:total', '$ld:ai-shadow:generation:error']);
    const span = root();
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.attributes['error.type']).toBe('cancelled');
    const aborted = exporter
      .getFinishedSpans()
      .filter((s) => s.name.startsWith('chat') && s.status.code !== SpanStatusCode.OK);
    expect(aborted).toHaveLength(1);
    expect(aborted[0].attributes['error.type']).toBe('cancelled');
  });
});
