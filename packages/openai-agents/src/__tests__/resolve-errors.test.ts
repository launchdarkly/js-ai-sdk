// Error reporting for code-defined OpenAI Agents runs. The real `@openai/agents` Runner runs every
// agent; only the model is fake, installed through the SDK's own `setDefaultModelProvider()`, and
// its errors are the OpenAI SDK's own error classes.
import { initClient, type LDClientInterface, type LDContext, shutdown } from '@launchdarkly/ai-server';
import {
  Agent,
  type InputGuardrail,
  type Model,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type OutputGuardrail,
  Runner,
  retryPolicies,
  run,
  type StreamEvent,
  setDefaultModelProvider,
  setTraceProcessors,
  setTracingDisabled,
  tool,
  Usage,
} from '@openai/agents';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { AuthenticationError, InternalServerError, RateLimitError } from 'openai';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { resetCodeDefinedForTesting } from '../../../client/src/code-defined.js';
import { SpanningModel } from '../handler.js';
import { resolveOpenAIAgent } from '../resolve.js';

process.env.OPENAI_API_KEY ??= 'test-key-not-used';

const CONTEXT: LDContext = { kind: 'user', key: 'u1' };
const BOOKKEEPING = new Set(['$ld:ai:sdk:usage', '$ld:ai:sdk:info']);
const ARGS = { key: 'agent-key', context: CONTEXT, linkedVariation: 'code' };

// ─── fake model ───────────────────────────────────────────────────────────────

type Respond = (request: ModelRequest) => ModelResponse | Promise<ModelResponse>;
const script: Respond[] = [];
const requests: ModelRequest[] = [];
const retryAdvice = vi.fn();
/** What the streamed model does for each call: yield a delta, then end or wait for the abort. */
let streamMode: 'complete' | 'hang' | 'fail' = 'complete';

const usage = () => new Usage({ requests: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15 });
const message = (value: string) => ({
  type: 'message' as const,
  role: 'assistant' as const,
  status: 'completed' as const,
  content: [{ type: 'output_text' as const, text: value }],
});
const text = (value: string): ModelResponse => ({ usage: usage(), output: [message(value)] });
const call = (name: string, args: string, callId = `call_${name}`): ModelResponse => ({
  usage: usage(),
  output: [{ type: 'function_call', callId, name, arguments: args, status: 'completed' }],
});

const headers = () => new Headers({ 'x-request-id': 'req_1' });
const rateLimited = () => new RateLimitError(429, { message: 'slow down' }, 'slow down', headers());
const serverError = () => new InternalServerError(500, { message: 'boom' }, 'boom', headers());
const unauthorized = () => new AuthenticationError(401, { message: 'bad key' }, 'bad key', headers());

const abortError = () => {
  const error = new Error('Request was aborted.');
  error.name = 'AbortError';
  return error;
};

/** Resolves when `signal` aborts, then rejects with an abort error. */
const untilAborted = (signal: AbortSignal | undefined) =>
  new Promise<never>((_, reject) => {
    if (signal?.aborted) reject(abortError());
    signal?.addEventListener('abort', () => reject(abortError()), { once: true });
  });

const fakeModel: Model = {
  getResponse: async (request: ModelRequest) => {
    requests.push(request);
    if (request.signal?.aborted) throw abortError();
    const next = script.shift();
    if (!next) throw new Error('fake model: script is empty');
    return next(request);
  },
  getStreamedResponse: async function* (request: ModelRequest): AsyncIterable<StreamEvent> {
    requests.push(request);
    if (request.signal?.aborted) throw abortError();
    if (streamMode === 'fail') throw serverError();
    yield { type: 'output_text_delta', delta: 'par' } as StreamEvent;
    if (streamMode === 'hang') await untilAborted(request.signal);
    yield {
      type: 'response_done',
      response: {
        id: 'resp_1',
        usage: { requests: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        output: [message('partial')],
      },
    } as StreamEvent;
  },
  getRetryAdvice: (args) => retryAdvice(args),
};

setDefaultModelProvider({ getModel: async () => fakeModel });

// ─── LaunchDarkly and OTel fakes ─────────────────────────────────────────────

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });

beforeAll(() => {
  setTracingDisabled(true);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(provider);
});

type FakeClient = LDClientInterface & { track: ReturnType<typeof vi.fn> };

function makeClient(values: Record<string, unknown>): FakeClient {
  return {
    variation: vi.fn(async (key: string, _c: unknown, fallback: unknown) => values[key] ?? fallback),
    variationDetail: vi.fn(async (key: string, _c: unknown, fallback: unknown) =>
      key in values ? { value: values[key], reason: { kind: 'FALLTHROUGH' } } : { value: fallback },
    ),
    track: vi.fn(),
    flush: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as FakeClient;
}

const variation = (model = 'gpt-4o') => ({
  _ldMeta: { enabled: true, variationKey: 'code', version: 2, mode: 'agent' },
  model: { name: model },
  provider: { name: 'OpenAI' },
  instructions: 'You are the code agent.',
});

let client: FakeClient;
const serve = async (model?: string) => {
  client = makeClient({ 'agent-key': variation(model) });
  await initClient(client);
};

type Event = [name: string, data: Record<string, unknown>];
const events = (): Event[] =>
  client.track.mock.calls
    .filter((c) => !BOOKKEEPING.has(c[0]))
    .map((c) => [c[0], (c[2] ?? {}) as Record<string, unknown>]);
const names = () => events().map(([n]) => n);
const spans = () => exporter.getFinishedSpans();
const roots = () => spans().filter((s) => s.name === 'invoke_agent');
const chats = () => spans().filter((s) => s.name.startsWith('chat '));
const toolSpans = () => spans().filter((s) => s.name.startsWith('execute_tool '));
const FAILED = ['$ld:ai:duration:total', '$ld:ai:generation:error'];

const codeAgent = (overrides: Record<string, unknown> = {}) =>
  new Agent({ name: 'code-agent', instructions: 'You are the code agent.', model: 'gpt-4o', ...overrides });

beforeEach(async () => {
  await shutdown();
  resetCodeDefinedForTesting();
  exporter.reset();
  script.length = 0;
  requests.length = 0;
  streamMode = 'complete';
  retryAdvice.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await shutdown();
});

/** Asserts the run failed once, at once, with `type` on the root, and nothing more arrives later. */
async function expectFailedOnce(type: string) {
  expect(names().filter((n) => n === '$ld:ai:generation:error')).toHaveLength(1);
  expect(names()).not.toContain('$ld:ai:generation:success');
  expect(roots()).toHaveLength(1);
  expect(roots()[0].status.code).toBe(2);
  expect(roots()[0].attributes['error.type']).toBe(type);
  await new Promise((r) => setTimeout(r, 30));
  expect(names().filter((n) => n === '$ld:ai:generation:error')).toHaveLength(1);
}

// ─── model call failures ─────────────────────────────────────────────────────

describe('a failed model call', () => {
  it.each([
    ['a provider 500', serverError, 'InternalServerError', 500],
    ['an auth error', unauthorized, 'AuthenticationError', 401],
    ['a rate limit', rateLimited, 'RateLimitError', 429],
  ])('ends the run at once on %s, with the error class and HTTP status', async (_, make, type, status) => {
    await serve();
    // A long run timeout: only an exact signal can end the run within the test.
    const copy = await resolveOpenAIAgent(codeAgent(), { ...ARGS, runTimeoutSeconds: 600 });
    script.push(() => {
      throw make();
    });
    await expect(run(copy, 'hi')).rejects.toThrow();
    expect(names()).toEqual(FAILED);
    expect(events()[1][1]).toMatchObject({ configKey: 'agent-key', variationKey: 'code' });
    await expectFailedOnce(type);
    expect(roots()[0].attributes['http.response.status_code']).toBe(status);
    expect(chats()).toHaveLength(1);
    expect(chats()[0].status.code).toBe(2);
    expect(chats()[0].attributes['error.type']).toBe(type);
    expect(chats()[0].attributes['http.response.status_code']).toBe(status);
  });

  it('tracks the tokens of the calls before the one that failed, once', async () => {
    await serve();
    const echo = tool({ name: 'echo', description: 'Echo', parameters: z.object({}), execute: async () => 'again' });
    const copy = await resolveOpenAIAgent(codeAgent({ tools: [echo] }), ARGS);
    script.push(
      () => call('echo', '{}'),
      () => {
        throw serverError();
      },
    );
    await expect(run(copy, 'hi')).rejects.toThrow();
    expect(names()).toEqual([
      '$ld:ai:tool_call',
      '$ld:ai:duration:total',
      '$ld:ai:generation:error',
      '$ld:ai:tokens:total',
      '$ld:ai:tokens:input',
      '$ld:ai:tokens:output',
    ]);
    const value = (n: string) => client.track.mock.calls.find((c) => c[0] === n)?.[3];
    expect([value('$ld:ai:tokens:total'), value('$ld:ai:tokens:input'), value('$ld:ai:tokens:output')]).toEqual([
      15, 10, 5,
    ]);
    expect(roots()[0].attributes['gen_ai.usage.input_tokens']).toBe(10);
    expect(roots()[0].attributes['gen_ai.usage.output_tokens']).toBe(5);
    await expectFailedOnce('InternalServerError');
  });

  it('tracks no token events for a failure before any usage', async () => {
    await serve();
    const copy = await resolveOpenAIAgent(codeAgent(), ARGS);
    script.push(() => {
      throw serverError();
    });
    await expect(run(copy, 'hi')).rejects.toThrow();
    expect(names()).toEqual(FAILED);
  });

  it('tracks the tokens a cancelled run spent before it was cancelled', async () => {
    await serve();
    const controller = new AbortController();
    const echo = tool({ name: 'echo', description: 'Echo', parameters: z.object({}), execute: async () => 'again' });
    const copy = await resolveOpenAIAgent(codeAgent({ tools: [echo] }), ARGS);
    script.push(
      () => call('echo', '{}'),
      (request) => {
        controller.abort();
        return untilAborted(request.signal);
      },
    );
    await expect(run(copy, 'hi', { signal: controller.signal })).rejects.toThrow();
    expect(names()).toContain('$ld:ai:tokens:total');
    await expectFailedOnce('cancelled');
  });

  it('marks each attempt and ends the run once when the retries run out', async () => {
    await serve();
    const settings = {
      retry: { maxRetries: 2, policy: retryPolicies.httpStatus([429]), backoff: { initialDelayMs: 1, jitter: false } },
    };
    const copy = await resolveOpenAIAgent(codeAgent({ modelSettings: settings }), ARGS);
    script.push(
      () => {
        throw rateLimited();
      },
      () => {
        throw rateLimited();
      },
      () => {
        throw rateLimited();
      },
    );
    await expect(run(copy, 'hi')).rejects.toThrow(RateLimitError);
    expect(requests).toHaveLength(3);
    expect(chats().map((s) => s.attributes['error.type'])).toEqual([
      'RateLimitError',
      'RateLimitError',
      'RateLimitError',
    ]);
    await expectFailedOnce('RateLimitError');
    // The wrapper hands the Runner the provider's retry advice for every failed attempt.
    expect(retryAdvice.mock.calls.map(([args]) => args.attempt)).toEqual([1, 2, 3]);
  });

  it('reports no error when a retry succeeds', async () => {
    await serve();
    const settings = {
      retry: { maxRetries: 2, policy: retryPolicies.httpStatus([500]), backoff: { initialDelayMs: 1 } },
    };
    const copy = await resolveOpenAIAgent(codeAgent({ modelSettings: settings }), ARGS);
    script.push(
      () => {
        throw serverError();
      },
      () => text('fine'),
    );
    expect((await run(copy, 'hi')).finalOutput).toBe('fine');
    expect(names()).toContain('$ld:ai:generation:success');
    expect(names()).not.toContain('$ld:ai:generation:error');
    expect(chats().map((s) => s.status.code)).toEqual([2, 1]);
    expect(roots()[0].status.code).toBe(1);
  });

  it('ends the run at once when the retry policy declines the error', async () => {
    await serve();
    const settings = {
      retry: { maxRetries: 3, policy: retryPolicies.httpStatus([429]), backoff: { initialDelayMs: 1 } },
    };
    const copy = await resolveOpenAIAgent(codeAgent({ modelSettings: settings }), ARGS);
    script.push(() => {
      throw unauthorized();
    });
    await expect(run(copy, 'hi')).rejects.toThrow(AuthenticationError);
    expect(requests).toHaveLength(1);
    await expectFailedOnce('AuthenticationError');
  });

  it('delegates getRetryAdvice to the wrapped model, so the provider advice drives the retry', async () => {
    await serve();
    retryAdvice.mockReturnValueOnce({ suggested: true, replaySafety: 'safe' });
    const settings = {
      retry: { maxRetries: 1, policy: retryPolicies.providerSuggested(), backoff: { initialDelayMs: 1 } },
    };
    const copy = await resolveOpenAIAgent(codeAgent({ modelSettings: settings }), ARGS);
    script.push(
      () => {
        throw new Error('flaky');
      },
      () => text('ok'),
    );
    expect((await run(copy, 'hi')).finalOutput).toBe('ok');
    expect(retryAdvice).toHaveBeenCalledTimes(1);
    expect(retryAdvice.mock.calls[0][0]).toMatchObject({ attempt: 1, stream: false });
    expect(names()).not.toContain('$ld:ai:generation:error');
  });

  it('keeps two concurrent runs apart when one fails', async () => {
    await serve();
    const copy = await resolveOpenAIAgent(codeAgent(), ARGS);
    script.push(
      async () => {
        await new Promise((r) => setTimeout(r, 10));
        throw serverError();
      },
      async () => {
        await new Promise((r) => setTimeout(r, 20));
        return text('second');
      },
    );
    const [a, b] = await Promise.allSettled([run(copy, 'first'), run(copy, 'second')]);
    expect(a.status).toBe('rejected');
    expect(b.status).toBe('fulfilled');
    const outcome = (n: string) => events().filter(([name]) => name === n);
    expect(outcome('$ld:ai:generation:error')).toHaveLength(1);
    expect(outcome('$ld:ai:generation:success')).toHaveLength(1);
    expect(outcome('$ld:ai:generation:error')[0][1].runId).not.toBe(outcome('$ld:ai:generation:success')[0][1].runId);
    const failedRoot = roots().find((s) => s.status.code === 2);
    expect(failedRoot?.attributes['error.type']).toBe('InternalServerError');
    const failedChat = chats().find((s) => s.status.code === 2);
    expect(failedChat?.parentSpanContext?.spanId).toBe(failedRoot?.spanContext().spanId);
  });

  it('ends the run at once with the Agents SDK tracing enabled', async () => {
    setTraceProcessors([]);
    setTracingDisabled(false);
    try {
      await serve();
      const copy = await resolveOpenAIAgent(codeAgent(), ARGS);
      script.push(() => {
        throw serverError();
      });
      await expect(run(copy, 'hi')).rejects.toThrow();
      await expectFailedOnce('InternalServerError');
    } finally {
      setTracingDisabled(true);
    }
  });

  it('ends the run at once for an agent with no model, which the Runner resolves itself', async () => {
    await serve();
    const copy = await resolveOpenAIAgent(codeAgent({ model: undefined }), ARGS);
    script.push(() => {
      throw serverError();
    });
    await expect(run(copy, 'hi')).rejects.toThrow();
    // The model is the Runner's, so no chat span; the type is the class name in the error's text.
    expect(chats()).toHaveLength(0);
    await expectFailedOnce('Error');
  });

  it('resolves a string model through modelProvider, and reports its failures', async () => {
    await serve();
    const custom: ModelProvider = {
      getModel: vi.fn(async () => ({
        getResponse: async () => {
          throw serverError();
        },
        getStreamedResponse: fakeModel.getStreamedResponse,
      })),
    };
    const copy = await resolveOpenAIAgent(codeAgent(), { ...ARGS, modelProvider: custom });
    await expect(new Runner({ modelProvider: custom }).run(copy, 'hi')).rejects.toThrow();
    expect(custom.getModel).toHaveBeenCalledWith('gpt-4o');
    expect(requests).toHaveLength(0);
    await expectFailedOnce('InternalServerError');
  });
});

// ─── cancellation ────────────────────────────────────────────────────────────

describe('a cancelled run', () => {
  it('ends as cancelled when the signal aborts a call', async () => {
    await serve();
    const copy = await resolveOpenAIAgent(codeAgent(), ARGS);
    script.push((request) => untilAborted(request.signal));
    const controller = new AbortController();
    const running = run(copy, 'hi', { signal: controller.signal });
    await new Promise((r) => setTimeout(r, 5));
    controller.abort();
    await expect(running).rejects.toThrow();
    await expectFailedOnce('cancelled');
    expect(roots()[0].attributes['launchdarkly.run.cancelled']).toBe(true);
    expect(chats()[0].attributes['error.type']).toBe('cancelled');
  });

  it('ends a streamed run as cancelled when the signal aborts a call', async () => {
    await serve();
    streamMode = 'hang';
    const copy = await resolveOpenAIAgent(codeAgent(), ARGS);
    const controller = new AbortController();
    const result = await run(copy, 'hi', { stream: true, signal: controller.signal });
    const reading = (async () => {
      for await (const _ of result) {
        // drain
      }
    })();
    await new Promise((r) => setTimeout(r, 5));
    controller.abort();
    await reading.catch(() => {});
    await result.completed.catch(() => {});
    await expectFailedOnce('cancelled');
    expect(chats()[0].status.code).toBe(2);
    expect(chats()[0].attributes['error.type']).toBe('cancelled');
  });

  it('ends a streamed run as cancelled when the app stops reading mid-call', async () => {
    await serve();
    streamMode = 'hang';
    const copy = await resolveOpenAIAgent(codeAgent(), ARGS);
    const result = await run(copy, 'hi', { stream: true });
    for await (const _ of result) break;
    await result.completed.catch(() => {});
    await new Promise((r) => setTimeout(r, 5));
    await expectFailedOnce('cancelled');
  });

  it('ends a streamed run with the error class when its call fails', async () => {
    await serve();
    streamMode = 'fail';
    const copy = await resolveOpenAIAgent(codeAgent(), ARGS);
    const result = await run(copy, 'hi', { stream: true });
    await expect(
      (async () => {
        for await (const _ of result) {
          // drain
        }
      })(),
    ).rejects.toThrow();
    await expectFailedOnce('InternalServerError');
  });

  it('ends as cancelled when the signal aborts between turns', async () => {
    await serve();
    const controller = new AbortController();
    const slow = tool({
      name: 'slow',
      description: 'Aborts the run while it runs',
      parameters: z.object({}),
      execute: async () => {
        controller.abort();
        return 'done';
      },
    });
    const copy = await resolveOpenAIAgent(codeAgent({ tools: [slow] }), ARGS);
    script.push(() => call('slow', '{}'));
    await expect(run(copy, 'hi', { signal: controller.signal })).rejects.toThrow();
    await expectFailedOnce('cancelled');
    expect(toolSpans()[0].status.code).toBe(1);
  });
});

// ─── failures outside the model call ─────────────────────────────────────────

describe('failures outside the model call', () => {
  it('records a tool error that the default error function answers, and the run goes on', async () => {
    await serve();
    const broken = tool({
      name: 'broken',
      description: 'Always throws',
      parameters: z.object({}),
      execute: async () => {
        throw new Error('disk full');
      },
    });
    const copy = await resolveOpenAIAgent(codeAgent({ tools: [broken] }), ARGS);
    script.push(
      () => call('broken', '{}'),
      () => text('sorry'),
    );
    expect((await run(copy, 'hi')).finalOutput).toBe('sorry');
    expect(names()).toContain('$ld:ai:generation:success');
    expect(names()).toContain('$ld:ai:tool_call');
    const [span] = toolSpans();
    expect(span.status.code).toBe(2);
    expect(span.attributes['error.type']).toBe('tool_error');
    expect(span.attributes['gen_ai.tool.call.result']).toBeUndefined();
  });

  it('ends the run at once when a tool with no error function throws', async () => {
    await serve();
    const raising = tool({
      name: 'raising',
      description: 'Throws to the Runner',
      parameters: z.object({}),
      errorFunction: null,
      execute: async () => {
        throw new Error('disk full');
      },
    });
    const copy = await resolveOpenAIAgent(codeAgent({ tools: [raising] }), ARGS);
    script.push(() => call('raising', '{}'));
    await expect(run(copy, 'hi')).rejects.toThrow('disk full');
    await expectFailedOnce('ToolCallError');
    expect(toolSpans()[0].attributes['error.type']).toBe('tool_error');
  });

  it('ends the run when the Runner times a tool out and raises', async () => {
    await serve();
    const hang = tool({
      name: 'hang',
      description: 'Never returns',
      parameters: z.object({}),
      timeoutMs: 10,
      timeoutBehavior: 'raise_exception',
      execute: () => new Promise<string>(() => {}),
    });
    const copy = await resolveOpenAIAgent(codeAgent({ tools: [hang] }), ARGS);
    script.push(() => call('hang', '{}'));
    await expect(run(copy, 'hi')).rejects.toThrow();
    await expectFailedOnce('ToolTimeoutError');
  });

  it('reports an output guardrail tripwire as an error, not a success', async () => {
    await serve();
    const block: OutputGuardrail = {
      name: 'block',
      execute: async () => ({ tripwireTriggered: true, outputInfo: { reason: 'blocked' } }),
    };
    const copy = await resolveOpenAIAgent(codeAgent({ outputGuardrails: [block] }), ARGS);
    script.push(() => text('forbidden'));
    await expect(run(copy, 'hi')).rejects.toThrow('Output guardrail triggered');
    await expectFailedOnce('OutputGuardrailTripwireTriggered');
  });

  it('reports a Runner input guardrail tripwire as an error', async () => {
    await serve();
    const block: InputGuardrail = {
      name: 'block',
      execute: async () => ({ tripwireTriggered: true, outputInfo: {} }),
    };
    const copy = await resolveOpenAIAgent(codeAgent(), ARGS);
    script.push(async () => {
      await new Promise((r) => setTimeout(r, 5));
      return text('answer');
    });
    await expect(new Runner({ inputGuardrails: [block] }).run(copy, 'hi')).rejects.toThrow('Input guardrail triggered');
    await expectFailedOnce('InputGuardrailTripwireTriggered');
  });

  it('reports max turns as MaxTurnsExceededError', async () => {
    await serve();
    const echo = tool({ name: 'echo', description: 'Echo', parameters: z.object({}), execute: async () => 'again' });
    const copy = await resolveOpenAIAgent(codeAgent({ tools: [echo] }), ARGS);
    script.push(() => call('echo', '{}'));
    await expect(run(copy, 'hi', { maxTurns: 1 })).rejects.toThrow('Max turns');
    await expectFailedOnce('MaxTurnsExceededError');
  });

  it('counts a run whose max turns an error handler answers as a success', async () => {
    await serve();
    const echo = tool({ name: 'echo', description: 'Echo', parameters: z.object({}), execute: async () => 'again' });
    const copy = await resolveOpenAIAgent(codeAgent({ tools: [echo] }), ARGS);
    script.push(() => call('echo', '{}'));
    const result = await run(copy, 'hi', {
      maxTurns: 1,
      errorHandlers: { maxTurns: () => ({ finalOutput: 'gave up' }) },
    });
    expect(result.finalOutput).toBe('gave up');
    expect(names()).toContain('$ld:ai:generation:success');
    expect(names()).not.toContain('$ld:ai:generation:error');
  });
});

// ─── model settings ──────────────────────────────────────────────────────────

describe('the wrapped model keeps the Runner defaults', () => {
  it('keeps the GPT-5 default reasoning effort and verbosity on a string model', async () => {
    await serve('gpt-5');
    const agent = codeAgent({ model: 'gpt-5' });
    script.push(() => text('plain'));
    await run(agent, 'hi');
    const unwrapped = requests[0].modelSettings;
    expect(unwrapped).toMatchObject({ reasoning: { effort: 'low' }, text: { verbosity: 'low' } });

    const copy = await resolveOpenAIAgent(agent, ARGS);
    script.push(() => text('wrapped'));
    await run(copy, 'hi');
    expect(requests[1].modelSettings).toEqual(unwrapped);
  });

  it('keeps the Runner settings over the defaults, as without the wrapper', async () => {
    await serve('gpt-5');
    const agent = codeAgent({ model: 'gpt-5' });
    const runner = new Runner({ modelSettings: { reasoning: { effort: 'high' }, temperature: 0.2 } });
    script.push(() => text('plain'));
    await runner.run(agent, 'hi');
    const copy = await resolveOpenAIAgent(agent, ARGS);
    script.push(() => text('wrapped'));
    await runner.run(copy, 'hi');
    expect(requests[1].modelSettings).toEqual(requests[0].modelSettings);
    expect(requests[1].modelSettings).toMatchObject({ reasoning: { effort: 'high' }, text: { verbosity: 'low' } });
  });

  it('adds no defaults when the agent sets its own model settings', async () => {
    await serve('gpt-5');
    const copy = await resolveOpenAIAgent(codeAgent({ model: 'gpt-5', modelSettings: { temperature: 0.1 } }), ARGS);
    script.push(() => text('wrapped'));
    await run(copy, 'hi');
    expect(requests[0].modelSettings.reasoning).toBeUndefined();
    expect(requests[0].modelSettings.text).toBeUndefined();
  });
});

describe("a code agent's string model lookup", () => {
  it('is tried again on the next turn after a lookup fails', async () => {
    const response = { usage: { inputTokens: 1, outputTokens: 1 }, output: [], responseId: 'r' };
    const model = { getResponse: vi.fn().mockResolvedValue(response), getStreamedResponse: vi.fn() };
    const lookup = vi.fn().mockRejectedValueOnce(new Error('provider down')).mockResolvedValue(model);
    const spanning = new SpanningModel(lookup, { model: { name: 'gpt-4o' } }, context.active(), false);
    const request = { input: 'hi', modelSettings: {}, tools: [], handoffs: [], outputType: 'text' } as never;

    await expect(spanning.getResponse(request)).rejects.toThrow('provider down');
    await expect(spanning.getResponse(request)).resolves.toBe(response);
    await expect(spanning.getResponse(request)).resolves.toBe(response);
    expect(lookup).toHaveBeenCalledTimes(2);
  });
});
