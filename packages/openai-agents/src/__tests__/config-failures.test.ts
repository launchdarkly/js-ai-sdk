/**
 * `config()` with the OpenAI Agents handler in agent mode, for a run that fails or that the app
 * cancels. The real `Agent` and `Runner` run the loop; only the model is faked, installed through
 * the SDK's own `setDefaultModelProvider()`, as in `spans.test.ts`.
 */
import { config, initClient, type LDClientInterface, type LDContext, shutdown } from '@launchdarkly/ai-server';
import { setDefaultModelProvider, setTracingDisabled, Usage } from '@openai/agents';
import { context, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOpenAIAgentsHandler } from '../handler.js';

process.env.OPENAI_API_KEY ??= 'test-key-not-used';

const responseQueue: unknown[] = [];
const streamQueue: Array<unknown[] | Error> = [];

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
        if (events instanceof Error) throw events;
        for (const event of events) yield event;
      },
    };
  },
} as never;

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
  _ldMeta: { enabled: true, variationKey: 'a', version: 1, mode: 'agent' },
  model: { name: 'gpt-4o' },
  provider: { name: 'OpenAI' },
  instructions: 'Be helpful.',
  tools: {
    search: {
      name: 'search',
      type: 'function',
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

const toolCallResponse = () => ({
  usage: new Usage({ requests: 1, inputTokens: 40, outputTokens: 6, totalTokens: 46 }),
  output: [
    {
      id: 'fc_1',
      type: 'function_call' as const,
      callId: 'call_1',
      name: 'search',
      arguments: '{"q":"x"}',
      status: 'completed' as const,
    },
  ],
  responseId: 'resp_tool',
});

const streamedToolCall = () => [
  {
    type: 'response_done',
    response: {
      id: 'resp_tool',
      usage: { requests: 1, inputTokens: 40, outputTokens: 6, totalTokens: 46 },
      output: toolCallResponse().output,
    },
  },
];

const streamedText = (text: string) => [
  { type: 'output_text_delta', delta: text },
  {
    type: 'response_done',
    response: {
      id: 'resp_text',
      usage: { requests: 1, inputTokens: 9, outputTokens: 3, totalTokens: 12 },
      output: [
        {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text }],
        },
      ],
    },
  },
];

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
const run = () =>
  config({ key: 'flag', handler: createOpenAIAgentsHandler(), toolHandlers: { search: () => 'found' } });

beforeAll(() => {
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

beforeEach(async () => {
  responseQueue.length = 0;
  streamQueue.length = 0;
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

describe('openai-agents through config()', () => {
  it('sends the tokens of the first model turn when the second fails, and the error on the root', async () => {
    class InternalServerError extends Error {
      status = 500;
    }
    responseQueue.push(toolCallResponse(), new InternalServerError('upstream'));

    await expect(run().invoke('hi', CONTEXT)).rejects.toThrow('upstream');

    expect(keys()).toEqual(FAILED_WITH_TOKENS);
    expect(eventValue('$ld:ai:tokens:input')).toBe(40);
    expect(eventValue('$ld:ai:tokens:output')).toBe(6);
    const span = root();
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.attributes['error.type']).toBe('InternalServerError');
    expect(span.attributes['http.response.status_code']).toBe(500);
    expect(span.attributes['gen_ai.usage.input_tokens']).toBe(40);
  });

  it('sends no token events when the first model turn fails', async () => {
    responseQueue.push(new Error('provider down'));

    await expect(run().invoke('hi', CONTEXT)).rejects.toThrow('provider down');

    expect(keys()).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
  });

  it('reports a stream the app abandons as cancelled, with the tokens its turns spent', async () => {
    streamQueue.push(streamedToolCall(), streamedText('answer'));

    for await (const event of run().stream('hi', CONTEXT)) {
      if (event.type === 'chunk') break;
    }

    expect(keys()).toEqual(FAILED_WITH_TOKENS);
    // The Runner reads ahead of its consumer, so the second turn's `response_done` (9 + 3) has
    // already arrived when the app stops: both turns were billed.
    expect(eventValue('$ld:ai:tokens:total')).toBe(58);
    const span = root();
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.attributes['error.type']).toBe('cancelled');
    expect(span.attributes['launchdarkly.run.cancelled']).toBe(true);
  });

  it('sends the tokens a stream spent when its second turn errors', async () => {
    streamQueue.push(streamedToolCall(), new Error('stream reset'));

    await expect(
      (async () => {
        for await (const _ of run().stream('hi', CONTEXT));
      })(),
    ).rejects.toThrow('stream reset');

    expect(keys()).toEqual(FAILED_WITH_TOKENS);
    expect(eventValue('$ld:ai:tokens:input')).toBe(40);
    expect(root().attributes['error.type']).toBe('Error');
  });
});
