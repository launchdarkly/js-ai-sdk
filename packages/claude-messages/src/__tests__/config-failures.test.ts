/**
 * `config()` with the Claude messages handler, for a call that fails or that the app cancels.
 * Anthropic streams report usage before a turn completes (`message_start`, then `message_delta`),
 * so a stream that fails mid-turn has already reported what it spent.
 */
import { config, initClient, type LDClientInterface, type LDContext, shutdown } from '@launchdarkly/ai-server';
import { context, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockMessagesCreate, mockMessagesStream } = vi.hoisted(() => ({
  mockMessagesCreate: vi.fn(),
  mockMessagesStream: vi.fn(),
}));

vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = { create: mockMessagesCreate, stream: mockMessagesStream };
  },
}));

import { createClaudeMessagesHandler } from '../handler.js';

const CONTEXT: LDContext = { kind: 'user', key: 'u1' };
const IGNORED = new Set(['$ld:ai:sdk:usage', '$ld:ai:sdk:info', '$ld:ai:tool_call']);
const FAILED_WITH_TOKENS = [
  '$ld:ai:duration:total',
  '$ld:ai:generation:error',
  '$ld:ai:tokens:total',
  '$ld:ai:tokens:input',
  '$ld:ai:tokens:output',
];

const variation = {
  _ldMeta: { enabled: true, variationKey: 'a', version: 1, mode: 'messages' },
  model: { name: 'claude-sonnet' },
  provider: { name: 'Anthropic' },
  instructions: 'Be helpful.',
  tools: { lookup: { name: 'lookup', type: 'function', parameters: {} } },
};

const toolUseResponse = () => ({
  stop_reason: 'tool_use',
  content: [{ type: 'tool_use', id: 'tu_1', name: 'lookup', input: {} }],
  usage: { input_tokens: 20, output_tokens: 3, cache_read_input_tokens: 100 },
});

/** An Anthropic stream yielding `events`, then failing with `error` or resolving to `finalMsg`. */
const streamOf = (events: unknown[], finalMsg: unknown, error?: Error) => ({
  [Symbol.asyncIterator]: async function* () {
    for (const e of events) yield e;
    if (error) throw error;
  },
  finalMessage: vi.fn().mockResolvedValue(finalMsg),
});

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
const contextManager = new AsyncLocalStorageContextManager();

let client: LDClientInterface & { track: ReturnType<typeof vi.fn> };
const keys = () => client.track.mock.calls.filter((c) => !IGNORED.has(c[0])).map((c) => c[0] as string);
const eventValue = (key: string) => client.track.mock.calls.find((c) => c[0] === key)?.[3];
const root = () => {
  const roots = exporter.getFinishedSpans().filter((s) => s.name === 'invoke_agent');
  expect(roots).toHaveLength(1);
  return roots[0];
};
const run = () => config({ key: 'flag', handler: createClaudeMessagesHandler(), toolHandlers: { lookup: () => 'ok' } });
const drain = async () => {
  for await (const _ of run().stream('hi', CONTEXT));
};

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

describe('claude-messages through config()', () => {
  it('sends the tokens a stream reported before it failed mid-turn, cache included in input', async () => {
    mockMessagesStream.mockReturnValueOnce(
      streamOf(
        [
          {
            type: 'message_start',
            message: { usage: { input_tokens: 50, output_tokens: 1, cache_read_input_tokens: 10 } },
          },
          { type: 'content_block_delta', delta: { type: 'text_delta', text: 'par' } },
          { type: 'message_delta', usage: { output_tokens: 7 } },
        ],
        undefined,
        new Error('overloaded'),
      ),
    );

    await expect(drain()).rejects.toThrow('overloaded');

    expect(keys()).toEqual(FAILED_WITH_TOKENS);
    expect(eventValue('$ld:ai:tokens:input')).toBe(60);
    expect(eventValue('$ld:ai:tokens:output')).toBe(7);
    expect(eventValue('$ld:ai:tokens:total')).toBe(67);
    const span = root();
    expect(span.attributes['gen_ai.usage.input_tokens']).toBe(60);
    expect(span.attributes['gen_ai.usage.output_tokens']).toBe(7);
    expect(span.attributes['error.type']).toBe('Error');
  });

  it('adds a completed turn and the failing turn it was in', async () => {
    mockMessagesStream
      .mockReturnValueOnce(streamOf([], toolUseResponse()))
      .mockReturnValueOnce(
        streamOf(
          [{ type: 'message_start', message: { usage: { input_tokens: 5, output_tokens: 1 } } }],
          undefined,
          new Error('overloaded'),
        ),
      );

    await expect(drain()).rejects.toThrow('overloaded');

    // 20 + 100 cache read from the first turn, 5 from the second.
    expect(eventValue('$ld:ai:tokens:input')).toBe(125);
    expect(eventValue('$ld:ai:tokens:output')).toBe(4);
  });

  it('sends no token events when the stream fails before message_start', async () => {
    mockMessagesStream.mockReturnValueOnce(streamOf([], undefined, new Error('connection refused')));

    await expect(drain()).rejects.toThrow('connection refused');

    expect(keys()).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
    expect(root().attributes['gen_ai.usage.input_tokens']).toBeUndefined();
  });

  it('reports an abandoned stream as cancelled with what it had reported', async () => {
    mockMessagesStream.mockReturnValueOnce(
      streamOf(
        [
          { type: 'message_start', message: { usage: { input_tokens: 12, output_tokens: 1 } } },
          { type: 'content_block_delta', delta: { type: 'text_delta', text: 'one' } },
          { type: 'content_block_delta', delta: { type: 'text_delta', text: 'two' } },
        ],
        undefined,
      ),
    );

    for await (const event of run().stream('hi', CONTEXT)) {
      if (event.type === 'chunk') break;
    }

    expect(keys()).toEqual(FAILED_WITH_TOKENS);
    expect(eventValue('$ld:ai:tokens:input')).toBe(12);
    const span = root();
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.attributes['error.type']).toBe('cancelled');
    expect(span.attributes['launchdarkly.run.cancelled']).toBe(true);
  });

  it('reports a failed invoke after a completed turn with that turn spent', async () => {
    class OverloadedError extends Error {
      status = 529;
    }
    mockMessagesCreate.mockResolvedValueOnce(toolUseResponse()).mockRejectedValueOnce(new OverloadedError('busy'));

    await expect(run().invoke('hi', CONTEXT)).rejects.toThrow('busy');

    expect(keys()).toEqual(FAILED_WITH_TOKENS);
    expect(eventValue('$ld:ai:tokens:input')).toBe(120);
    expect(root().attributes['error.type']).toBe('OverloadedError');
    expect(root().attributes['http.response.status_code']).toBe(529);
  });
});
