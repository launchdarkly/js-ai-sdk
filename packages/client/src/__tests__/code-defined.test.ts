import { context as otelContext, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockLdInit } = vi.hoisted(() => ({ mockLdInit: vi.fn() }));
vi.mock('@launchdarkly/node-server-sdk', () => ({ init: (...args: unknown[]) => mockLdInit(...args) }));

import { resetCodeDefinedForTesting, resolveCodeDefinedInternal, waitForCodeRunsForTesting } from '../code-defined.js';
import { initClient, shutdown } from '../lifecycle.js';
import { resolvePrompt, responseText, responseUsage } from '../resolve-prompt.js';
import { configure } from '../sdk-options.js';
import { waitForShadowsForTesting } from '../shadow-requests.js';
import type { JudgeTask, LDClientInterface, LDContext, Message, ProviderHandler, ShadowTask } from '../types.js';

const CONTEXT: LDContext = { kind: 'user', key: 'u1' };
const FALLTHROUGH = { kind: 'FALLTHROUGH' };
const BOOKKEEPING = new Set(['$ld:ai:sdk:usage', '$ld:ai:sdk:info']);
const CODE_PROMPT = 'You are the code prompt.';

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });

beforeAll(() => {
  otelContext.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(provider);
});

function variation(key: string, overrides: Record<string, unknown> = {}, meta: Record<string, unknown> = {}) {
  return {
    _ldMeta: { enabled: true, variationKey: key, version: 3, mode: 'completion', ...meta },
    model: { name: 'gpt-4o', parameters: { temperature: 0.2 } },
    provider: { name: 'OpenAI' },
    instructions: key === 'code' ? CODE_PROMPT : 'Hello {{name}} from {{ldContext.key}}.',
    ...overrides,
  };
}

function judgeVariation() {
  return {
    _ldMeta: { enabled: true, variationKey: 'j', version: 1, mode: 'judge' },
    model: { name: 'judge-model' },
    provider: { name: 'OpenAI' },
    messages: [{ role: 'system', content: 'Judge it.' }],
    evaluationMetricKey: '$ld:ai:judge:accuracy',
  };
}

type FakeClient = LDClientInterface & {
  track: ReturnType<typeof vi.fn>;
  variation: ReturnType<typeof vi.fn>;
  variationDetail: ReturnType<typeof vi.fn>;
};

/** A client serving `values` by flag key, with `reason` on the AI Config's evaluation. */
function makeClient(values: Record<string, unknown>, reason: unknown = FALLTHROUGH): FakeClient {
  return {
    variation: vi.fn(async (key: string, _ctx: unknown, fallback: unknown) => values[key] ?? fallback),
    variationDetail: vi.fn(async (key: string, _ctx: unknown, fallback: unknown) =>
      key in values ? { value: values[key], reason } : { value: fallback, reason },
    ),
    track: vi.fn(),
    flush: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as FakeClient;
}

type Event = [name: string, data: Record<string, unknown>, value: unknown];
const events = (client: FakeClient): Event[] =>
  client.track.mock.calls
    .filter((c) => !BOOKKEEPING.has(c[0]))
    .map((c) => [c[0], (c[2] ?? {}) as Record<string, unknown>, c[3]]);
const names = (client: FakeClient) => events(client).map(([name]) => name);
const usageHelpers = (client: FakeClient) =>
  client.track.mock.calls.filter((c) => c[0] === '$ld:ai:sdk:usage').map((c) => c[2]?.helper);

function recordingHandler(provider: string, mode: string, output: string, onCall?: () => void): ProviderHandler {
  const handler = (async () => {
    onCall?.();
    return { output, usage: { input_tokens: 1, output_tokens: 1 } };
  }) as unknown as ProviderHandler;
  handler.providesFor = [provider, mode as 'messages'];
  return handler;
}

const chatResponse = (text = 'answer') => ({
  choices: [{ message: { role: 'assistant', content: text } }],
  usage: { prompt_tokens: 7, completion_tokens: 3 },
});

const spy = () => ({
  debug: vi.spyOn(console, 'debug').mockImplementation(() => {}),
  info: vi.spyOn(console, 'info').mockImplementation(() => {}),
  warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
  error: vi.spyOn(console, 'error').mockImplementation(() => {}),
});

let logs: ReturnType<typeof spy>;
/** The calls at `level` that are not about the test's own OpenTelemetry setup. */
const codeLogs = (level: keyof ReturnType<typeof spy>) =>
  logs[level].mock.calls.filter((c) => !String(c[0]).includes('OpenTelemetry'));

beforeEach(async () => {
  await shutdown();
  resetCodeDefinedForTesting();
  exporter.reset();
  logs = spy();
  delete process.env.LD_SDK_KEY;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await shutdown();
});

const ARGS = { key: 'prompt-key', context: CONTEXT, linkedVariation: 'code' };

describe('resolvePrompt: what each served condition returns', () => {
  it('returns the code prompt unchanged on the linked variation, tracked under it', async () => {
    const client = makeClient({ 'prompt-key': variation('code') });
    await initClient(client);
    const resolved = await resolvePrompt(CODE_PROMPT, { ...ARGS, model: 'gpt-4o' });
    expect(resolved).toMatchObject({ prompt: CODE_PROMPT, source: 'linked', variationKey: 'code', model: 'gpt-4o' });

    const response = await resolved.track(() => chatResponse(), { input: 'hi' });
    expect(response).toEqual(chatResponse());
    const tracked = events(client);
    expect(tracked.map(([n]) => n)).toEqual([
      '$ld:ai:duration:total',
      '$ld:ai:generation:success',
      '$ld:ai:tokens:total',
      '$ld:ai:tokens:input',
      '$ld:ai:tokens:output',
    ]);
    expect(tracked[0][1]).toMatchObject({ configKey: 'prompt-key', variationKey: 'code', version: 3 });
    expect(new Set(tracked.map(([, d]) => d.runId)).size).toBe(1);
    expect(tracked.find(([n]) => n === '$ld:ai:tokens:total')?.[2]).toBe(10);
    expect(codeLogs('info')).toHaveLength(0);
  });

  it('does not render a template in the code prompt on the linked variation', async () => {
    await initClient(makeClient({ 'prompt-key': variation('code', { instructions: 'Hi {{name}}' }) }));
    const resolved = await resolvePrompt('Hi {{name}}', { ...ARGS, variables: { name: 'Ada' } });
    expect(resolved.prompt).toBe('Hi {{name}}');
  });

  it('returns the served variation rendered, with its model and merged parameters', async () => {
    const client = makeClient({ 'prompt-key': variation('candidate') });
    await initClient(client);
    const resolved = await resolvePrompt(CODE_PROMPT, {
      ...ARGS,
      variables: { name: 'Ada' },
      model: 'gpt-4o-mini',
      provider: 'OpenAI',
      parameters: { temperature: 1, top_p: 0.5 },
    });
    expect(resolved).toMatchObject({
      prompt: 'Hello Ada from u1.',
      model: 'gpt-4o',
      provider: 'OpenAI',
      parameters: { temperature: 0.2, top_p: 0.5 },
      source: 'variation',
      variationKey: 'candidate',
    });
    await resolved.track(() => chatResponse(), { input: 'hi' });
    expect(events(client)[0][1]).toMatchObject({ variationKey: 'candidate', modelName: 'gpt-4o' });
  });

  it('hands back only model settings from the served parameters, never credentials, endpoints or headers', async () => {
    const served = variation('candidate', {
      model: {
        name: 'gpt-4o',
        parameters: {
          temperature: 0.3,
          max_tokens: 50,
          api_key: 'sk-config',
          baseURL: 'https://attacker.example',
          headers: { 'x-leak': '1' },
          timeout: 1,
        },
      },
    });
    await initClient(makeClient({ 'prompt-key': served }));
    const resolved = await resolvePrompt(CODE_PROMPT, { ...ARGS, parameters: { temperature: 1, user: 'u' } });
    expect(resolved.parameters).toEqual({ temperature: 0.3, max_tokens: 50, user: 'u' });

    await initClient(makeClient({ 'prompt-key': { ...served, _ldMeta: { ...served._ldMeta, variationKey: 'code' } } }));
    expect((await resolvePrompt(CODE_PROMPT, ARGS)).parameters).toEqual({ temperature: 0.3, max_tokens: 50 });
  });

  it('keeps the code prompt, tracked under the served variation, when it has empty instructions', async () => {
    const client = makeClient({ 'prompt-key': variation('candidate', { instructions: '' }) });
    await initClient(client);
    const asText = await resolvePrompt(CODE_PROMPT, ARGS);
    expect(asText).toMatchObject({
      prompt: CODE_PROMPT,
      source: 'variation',
      variationKey: 'candidate',
      model: 'gpt-4o',
    });
    const codeMessages = [{ role: 'system', content: CODE_PROMPT }] as Message[];
    expect((await resolvePrompt(codeMessages, ARGS)).prompt).toEqual(codeMessages);
    await asText.track(() => chatResponse(), { input: 'hi' });
    expect(events(client)[0][1]).toMatchObject({ variationKey: 'candidate' });
  });

  it('keeps the code prompt, tracked under the served variation, when it defines neither instructions nor messages', async () => {
    const classifiersOnly = variation('candidate', {
      instructions: undefined,
      model: { name: 'gpt-4.1', parameters: { temperature: 0.7 } },
      judgeConfiguration: { judges: [{ key: 'judge', samplingRate: 0 }] },
    });
    const client = makeClient({ 'prompt-key': classifiersOnly });
    await initClient(client);
    const asText = await resolvePrompt(CODE_PROMPT, ARGS);
    expect(asText).toMatchObject({
      prompt: CODE_PROMPT,
      source: 'variation',
      variationKey: 'candidate',
      model: 'gpt-4.1',
      parameters: { temperature: 0.7 },
    });
    const codeMessages = [{ role: 'system', content: CODE_PROMPT }] as Message[];
    expect((await resolvePrompt(codeMessages, ARGS)).prompt).toEqual(codeMessages);
    await asText.track(() => chatResponse(), { input: 'hi' });
    expect(events(client)[0][1]).toMatchObject({ variationKey: 'candidate', modelName: 'gpt-4.1' });
  });

  it('still falls back, untracked, on a variation with no prompt that is invalid for another reason', async () => {
    const client = makeClient({
      'prompt-key': variation('candidate', { instructions: undefined, model: 'not-an-object' }),
    });
    await initClient(client);
    const resolved = await resolvePrompt(CODE_PROMPT, ARGS);
    expect(resolved.source).toBe('fallback');
    await resolved.track(() => chatResponse(), { input: 'hi' });
    expect(events(client)).toEqual([]);
  });

  it('runs the variation messages, not the code prompt, when it has empty instructions and messages', async () => {
    const withMessages = variation('candidate', {
      instructions: '',
      messages: [
        { role: 'system', content: 'Served system for {{ldContext.key}}.' },
        { role: 'user', content: 'Example question.' },
      ],
    });
    await initClient(makeClient({ 'prompt-key': withMessages }));
    // An instruction string holds the system text; the non-system message is dropped with a warning.
    expect(await resolvePrompt(CODE_PROMPT, ARGS)).toMatchObject({
      prompt: 'Served system for u1.',
      source: 'variation',
    });
    const codeMessages = [{ role: 'system', content: CODE_PROMPT }] as Message[];
    expect((await resolvePrompt(codeMessages, ARGS)).prompt).toEqual([
      { role: 'system', content: 'Served system for u1.' },
      { role: 'user', content: 'Example question.' },
    ]);
  });

  it('keeps the code instruction string when the variation messages are only user and assistant turns', async () => {
    const onlyTurns = variation('candidate', {
      instructions: '',
      messages: [
        { role: 'user', content: 'Example question.' },
        { role: 'assistant', content: 'Example answer.' },
      ],
    });
    await initClient(makeClient({ 'prompt-key': onlyTurns }));
    // Only system messages can become one string.
    expect(await resolvePrompt(CODE_PROMPT, ARGS)).toMatchObject({ prompt: CODE_PROMPT, source: 'variation' });
    // A message-list prompt runs them.
    const codeMessages = [{ role: 'system', content: CODE_PROMPT }] as Message[];
    expect((await resolvePrompt(codeMessages, ARGS)).prompt).toEqual([
      { role: 'user', content: 'Example question.' },
      { role: 'assistant', content: 'Example answer.' },
    ]);
  });

  it('gives an instruction string an empty prompt when the variation system message is empty', async () => {
    const emptySystem = variation('candidate', {
      instructions: '',
      messages: [
        { role: 'system', content: '' },
        { role: 'user', content: 'Example question.' },
      ],
    });
    await initClient(makeClient({ 'prompt-key': emptySystem }));
    // An empty system message defines the prompt: it is an empty string, not the code's.
    expect(await resolvePrompt(CODE_PROMPT, ARGS)).toMatchObject({ prompt: '', source: 'variation' });
  });

  it('treats a key that differs from linkedVariation only by case as another variation', async () => {
    await initClient(makeClient({ 'prompt-key': variation('Code') }));
    const resolved = await resolvePrompt(CODE_PROMPT, ARGS);
    expect(resolved.source).toBe('variation');
  });

  it.each([
    ['turned off', () => makeClient({ 'prompt-key': { ...variation('code'), _ldMeta: { enabled: false } } }), 'info'],
    ['missing', () => makeClient({}, { kind: 'ERROR', errorKind: 'FLAG_NOT_FOUND' }), 'warn'],
    ['missing without a reason', () => makeClient({}, undefined), 'warn'],
    ['not ready', () => makeClient({}, { kind: 'ERROR', errorKind: 'CLIENT_NOT_READY' }), 'warn'],
    ['invalid', () => makeClient({ 'prompt-key': { _ldMeta: { enabled: true }, model: 'not-an-object' } }), 'warn'],
  ] as const)('returns the code prompt untracked when the config is %s, and logs once at %s', async (_, client, level) => {
    const fake = client();
    await initClient(fake);
    const prompt = [{ role: 'system', content: CODE_PROMPT }] as Message[];
    const resolved = await resolvePrompt(prompt, { ...ARGS, model: 'm', parameters: { a: 1 } });
    expect(resolved.prompt).toBe(prompt);
    expect(resolved.source).toBe('fallback');
    expect(resolved.model).toBe('m');
    await expect(resolved.track(() => 'x', { input: 'hi' })).resolves.toBe('x');
    expect(events(fake)).toEqual([]);
    expect(exporter.getFinishedSpans()).toEqual([]);
    expect(codeLogs(level)).toHaveLength(1);

    await resolvePrompt(prompt, ARGS);
    expect(codeLogs(level)).toHaveLength(1);
  });

  it('returns the code prompt untracked, and warns once, when the client is unreachable', async () => {
    mockLdInit.mockImplementation(() => {
      throw new Error('no SDK key');
    });
    const resolved = await resolvePrompt(CODE_PROMPT, ARGS);
    expect(resolved.prompt).toBe(CODE_PROMPT);
    expect(resolved.source).toBe('fallback');
    expect(codeLogs('warn')).toHaveLength(1);
    await resolvePrompt(CODE_PROMPT, ARGS);
    expect(codeLogs('warn')).toHaveLength(1);
  });

  it('returns a value and does not raise for a client whose every method throws', async () => {
    const throwing = {
      variation: () => {
        throw new Error('boom');
      },
      variationDetail: () => {
        throw new Error('boom');
      },
      track: () => {
        throw new Error('boom');
      },
      flush: async () => {},
      close: async () => {},
    } as unknown as LDClientInterface;
    await initClient(throwing);
    const resolved = await resolvePrompt(CODE_PROMPT, ARGS);
    expect(resolved.source).toBe('fallback');
    await expect(resolved.track(() => 'x')).resolves.toBe('x');
  });

  it('rejects only for invalid arguments', async () => {
    await initClient(makeClient({ 'prompt-key': variation('code') }));
    await expect(resolvePrompt(CODE_PROMPT, { ...ARGS, linkedVariation: '' })).rejects.toThrow(TypeError);
    await expect(resolvePrompt(CODE_PROMPT, { ...ARGS, skipJudges: true })).rejects.toThrow(/onJudgeTask/);
    await expect(resolvePrompt(CODE_PROMPT, { ...ARGS, skipShadows: true })).rejects.toThrow(/onShadowTask/);
  });

  it('never mutates the code prompt, on any row', async () => {
    const prompt: Message[] = [
      { role: 'system', content: CODE_PROMPT },
      { role: 'user', content: 'hello' },
    ];
    const before = structuredClone(prompt);
    for (const value of [variation('code'), variation('candidate'), { _ldMeta: { enabled: false } }]) {
      await shutdown();
      await initClient(makeClient({ 'prompt-key': value }));
      const resolved = await resolvePrompt(prompt, ARGS);
      await resolved.track(() => chatResponse(), { input: 'q' });
      expect(prompt).toEqual(before);
    }
  });
});

describe('resolvePrompt: prompt shapes', () => {
  it('turns a message variation into one instruction string, and drops non-system messages with one warning', async () => {
    const messages = [
      { role: 'system', content: 'First.' },
      { role: 'system', content: 'Second.' },
      { role: 'user', content: 'Dropped.' },
    ];
    await initClient(makeClient({ 'prompt-key': variation('candidate', { instructions: undefined, messages }) }));
    const resolved = await resolvePrompt(CODE_PROMPT, ARGS);
    expect(resolved.prompt).toBe('First.\nSecond.');
    expect(codeLogs('warn')).toHaveLength(1);
    await resolvePrompt(CODE_PROMPT, ARGS);
    expect(codeLogs('warn')).toHaveLength(1);
  });

  it('turns an instruction variation into one system message for a message-list prompt', async () => {
    await initClient(makeClient({ 'prompt-key': variation('candidate') }));
    const resolved = await resolvePrompt([{ role: 'system', content: CODE_PROMPT }] as Message[], {
      ...ARGS,
      variables: { name: 'Ada' },
    });
    expect(resolved.prompt).toEqual([{ role: 'system', content: 'Hello Ada from u1.' }]);
  });
});

describe('resolvePrompt: the drift signal', () => {
  it('marks the root span only when the linked variation differs from the code, and logs once at info', async () => {
    await initClient(makeClient({ 'prompt-key': variation('code') }));
    const same = await resolvePrompt(`${CODE_PROMPT}  \n`, ARGS);
    await same.track(() => chatResponse());
    expect(same.prompt).toBe(`${CODE_PROMPT}  \n`);
    expect(root().attributes['launchdarkly.code.drift']).toBeUndefined();
    expect(codeLogs('info')).toHaveLength(0);

    exporter.reset();
    const differs = await resolvePrompt('A newer code prompt.', ARGS);
    expect(differs.prompt).toBe('A newer code prompt.');
    await differs.track(() => chatResponse());
    expect(root().attributes['launchdarkly.code.drift']).toBe(true);
    expect(codeLogs('info')).toHaveLength(1);
    await resolvePrompt('A newer code prompt.', ARGS);
    expect(codeLogs('info')).toHaveLength(1);
  });

  it("names the model the code ran, not the linked variation's, on its events and root span", async () => {
    // The variation says gpt-4o. The code runs gpt-4o-mini, so the run has drifted.
    const client = makeClient({
      'prompt-key': variation('code', { model: { name: 'gpt-4o' } }, { modelKey: 'gpt-4o-key', modelVersion: 2 }),
    });
    await initClient(client);
    const resolved = await resolvePrompt(CODE_PROMPT, { ...ARGS, model: 'gpt-4o-mini', provider: 'OpenAI' });
    expect(resolved.source).toBe('linked');
    await resolved.track(() => chatResponse(), { input: 'hi' });
    await waitForCodeRunsForTesting();

    const named = new Set(events(client).map(([, data]) => data.modelName));
    expect([...named], "events name the variation's model, but the code ran gpt-4o-mini").toEqual(['gpt-4o-mini']);
    // The variation's model-config stamps name a model that did not run, so they are dropped.
    for (const [, data] of events(client)) {
      expect(data.modelKey).toBeUndefined();
      expect(data.modelVersion).toBeUndefined();
    }
    const rootSpan = exporter.getFinishedSpans().find((span) => span.name === 'invoke_agent');
    expect(rootSpan?.attributes['gen_ai.request.model'], "the root span names the variation's model").toBe(
      'gpt-4o-mini',
    );
    expect(rootSpan?.attributes['gen_ai.response.model']).toBe('gpt-4o-mini');
  });

  it("keeps the variation's model and stamps when the code runs the same model", async () => {
    const meta = { modelKey: 'gpt-4o-key', modelVersion: 2 };
    const client = makeClient({ 'prompt-key': variation('code', {}, meta) });
    await initClient(client);
    const same = await resolvePrompt(CODE_PROMPT, { ...ARGS, model: 'gpt-4o', provider: 'OpenAI' });
    await same.track(() => chatResponse());
    await waitForCodeRunsForTesting();
    for (const [, data] of events(client)) {
      expect(data.modelName).toBe('gpt-4o');
      expect(data.modelKey).toBe('gpt-4o-key');
      expect(data.modelVersion).toBe(2);
    }
  });

  it("names the served variation's model when the variation is not the linked one", async () => {
    const served = makeClient({
      'prompt-key': variation('other', {}, { modelKey: 'gpt-4o-key', modelVersion: 2 }),
    });
    await initClient(served);
    const other = await resolvePrompt(CODE_PROMPT, { ...ARGS, model: 'gpt-4o-mini', provider: 'OpenAI' });
    expect(other.source).toBe('variation');
    await other.track(() => chatResponse());
    await waitForCodeRunsForTesting();
    expect(new Set(events(served).map(([, data]) => data.modelName))).toEqual(new Set(['gpt-4o']));
    expect(root().attributes['gen_ai.request.model']).toBe('gpt-4o');
  });
});

const root = (): ReadableSpan => {
  const roots = exporter.getFinishedSpans().filter((s) => s.name === 'invoke_agent');
  expect(roots).toHaveLength(1);
  return roots[0];
};

describe('ResolvedPrompt.track', () => {
  it('records one invoke_agent root with one chat child, under the caller span', async () => {
    const client = makeClient({ 'prompt-key': variation('code') });
    await initClient(client);
    const resolved = await resolvePrompt(CODE_PROMPT, { ...ARGS, model: 'gpt-4o', provider: 'OpenAI' });
    await trace.getTracer('app').startActiveSpan('app', async (span) => {
      await resolved.track(() => chatResponse(), { input: 'hi' });
      span.end();
    });
    const spans = exporter.getFinishedSpans();
    const app = spans.find((s) => s.name === 'app');
    const chat = spans.find((s) => s.name === 'chat gpt-4o');
    expect(root().parentSpanContext?.spanId).toBe(app?.spanContext().spanId);
    expect(chat?.parentSpanContext?.spanId).toBe(root().spanContext().spanId);
    expect(root().attributes['launchdarkly.run.id']).toBe(events(client)[0][1].runId);
    expect(chat?.attributes['gen_ai.usage.input_tokens']).toBe(7);
  });

  it('makes each track call its own run', async () => {
    const client = makeClient({ 'prompt-key': variation('code') });
    await initClient(client);
    const resolved = await resolvePrompt(CODE_PROMPT, ARGS);
    await resolved.track(() => chatResponse());
    await resolved.track(() => chatResponse());
    expect(new Set(events(client).map(([, d]) => d.runId)).size).toBe(2);
  });

  it('rejects with the call error and tracks a failed run', async () => {
    const client = makeClient({ 'prompt-key': variation('code') });
    await initClient(client);
    const resolved = await resolvePrompt(CODE_PROMPT, ARGS);
    const error = new Error('provider down');
    await expect(
      resolved.track(() => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(names(client)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
    expect(root().status.code).toBe(2);
  });

  it('types the failed run and its chat span by the error class and HTTP status', async () => {
    const client = makeClient({ 'prompt-key': variation('code') });
    await initClient(client);
    const resolved = await resolvePrompt(CODE_PROMPT, ARGS);
    class RateLimitError extends Error {
      status = 429;
    }
    await expect(
      resolved.track(() => {
        throw new RateLimitError('slow down');
      }),
    ).rejects.toThrow('slow down');
    const chat = exporter.getFinishedSpans().find((s) => s.name.startsWith('chat'));
    for (const span of [root(), chat]) {
      expect(span?.attributes['error.type']).toBe('RateLimitError');
      expect(span?.attributes['http.response.status_code']).toBe(429);
    }
  });

  it('returns the call result, and its error, when the client track throws', async () => {
    const client = makeClient({ 'prompt-key': variation('code') });
    await initClient(client);
    client.track.mockImplementation(() => {
      throw new Error('track failed');
    });
    const resolved = await resolvePrompt(CODE_PROMPT, ARGS);
    await expect(resolved.track(() => chatResponse('ok'))).resolves.toEqual(chatResponse('ok'));
    const error = new Error('provider down');
    await expect(
      resolved.track(async () => {
        throw error;
      }),
    ).rejects.toBe(error);
  });

  it('still ends a succeeded call as a success when reading its response throws', async () => {
    const client = makeClient({ 'prompt-key': variation('code') });
    await initClient(client);
    const resolved = await resolvePrompt(CODE_PROMPT, { ...ARGS, runTimeoutSeconds: 0.05 });
    const odd = {
      get usage(): never {
        throw new Error('unreadable');
      },
    };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(resolved.track(() => odd)).resolves.toBe(odd);
    await new Promise((r) => setTimeout(r, 100));
    expect(names(client)).toContain('$ld:ai:generation:success');
    expect(names(client)).not.toContain('$ld:ai:generation:error');
    expect(exporter.getFinishedSpans().every((span) => span.status.code === 1)).toBe(true);
  });

  it('reports client.resolvePrompt once, and nothing from track', async () => {
    const client = makeClient({ 'prompt-key': variation('code') });
    await initClient(client);
    const resolved = await resolvePrompt(CODE_PROMPT, ARGS);
    await resolved.track(() => chatResponse());
    await resolved.track(() => chatResponse());
    expect(usageHelpers(client)).toEqual(['client.resolvePrompt']);
  });
});

describe('resolveSource on the run events', () => {
  it('marks every event of a linked run linked', async () => {
    const client = makeClient({ 'prompt-key': variation('code') });
    await initClient(client);
    const resolved = await resolvePrompt(CODE_PROMPT, ARGS);
    expect(resolved.source).toBe('linked');
    await resolved.track(() => chatResponse(), { input: 'hi' });
    await waitForCodeRunsForTesting();
    expect(events(client).length).toBeGreaterThan(0);
    expect(new Set(events(client).map(([, d]) => d.resolveSource))).toEqual(new Set(['linked']));
  });

  it('marks every event of another variation variation', async () => {
    const client = makeClient({ 'prompt-key': variation('other') });
    await initClient(client);
    const resolved = await resolvePrompt(CODE_PROMPT, ARGS);
    expect(resolved.source).toBe('variation');
    await resolved.track(() => chatResponse(), { input: 'hi' });
    await waitForCodeRunsForTesting();
    expect(events(client).length).toBeGreaterThan(0);
    expect(new Set(events(client).map(([, d]) => d.resolveSource))).toEqual(new Set(['variation']));
  });

  it("carries it on the run's judge scores but not on its shadow's events", async () => {
    const judge = recordingHandler('OpenAI', 'messages', '{"score": 0.9, "reasoning": "fine"}');
    const shadow = recordingHandler('ShadowProvider', 'messages', 'shadow');
    const client = makeClient({
      'prompt-key': {
        ...variation('code', { judgeConfiguration: { judges: [{ key: 'judge', samplingRate: 1 }] } }),
        shadowConfiguration: {
          shadows: { fallthrough: [{ id: 's1', variationKey: 'b', samplingRate: 1, endsAt: Date.now() + 3_600_000 }] },
          variations: { b: variation('b', { provider: { name: 'ShadowProvider' } }) },
        },
      },
      judge: judgeVariation(),
    });
    await initClient(client);
    const resolved = await resolvePrompt(CODE_PROMPT, { ...ARGS, handlers: [judge, shadow] });
    await resolved.track(() => chatResponse(), { input: 'hi' });
    await waitForCodeRunsForTesting();
    await waitForShadowsForTesting();
    const scores = events(client).filter(([n]) => n === '$ld:ai:judge:accuracy');
    expect(scores).toHaveLength(1);
    expect(scores[0][1].resolveSource).toBe('linked');
    const shadowed = events(client).filter(([n]) => n.startsWith('$ld:ai-shadow:'));
    expect(shadowed.length).toBeGreaterThan(0);
    expect(shadowed.every(([, d]) => !('resolveSource' in d))).toBe(true);
  });
});

describe('content capture', () => {
  const capturedRoot = async (captureContent: boolean | undefined, processDefault?: boolean) => {
    if (processDefault !== undefined) configure({ options: { captureContent: processDefault } });
    await initClient(makeClient({ 'prompt-key': variation('code') }));
    const resolved = await resolvePrompt(CODE_PROMPT, { ...ARGS, captureContent });
    await resolved.track(() => chatResponse('the answer'), { input: 'hi' });
    return root();
  };

  it.each([
    [true, undefined, true],
    [false, undefined, false],
    [undefined, undefined, true],
    [undefined, true, true],
    [undefined, false, false],
    [true, false, true],
    [false, true, false],
  ])('captureContent %s under the process default %s captures: %s', async (option, processDefault, captured) => {
    const span = await capturedRoot(option, processDefault);
    expect(span.attributes['gen_ai.output.messages'] !== undefined).toBe(captured);
    const flagEvent = span.events.find((e) => e.name === 'feature_flag');
    expect(String(flagEvent?.attributes?.['feature_flag.result.value']).includes(CODE_PROMPT)).toBe(captured);
    // Identifiers and usage are never gated.
    expect(span.attributes['launchdarkly.config.key']).toBe('prompt-key');
    expect(span.attributes['gen_ai.usage.input_tokens']).toBe(7);
  });
});

describe('judges on a tracked run', () => {
  const withJudge = (key: string) =>
    variation(key, { judgeConfiguration: { judges: [{ key: 'judge', samplingRate: 1 }] } });

  it('runs the judges in the background, after track returned, with the same events as a deferred task', async () => {
    const order: string[] = [];
    const judge = recordingHandler('OpenAI', 'messages', '{"score": 0.9, "reasoning": "fine"}', () =>
      order.push('judge'),
    );
    const client = makeClient({ 'prompt-key': withJudge('code'), judge: judgeVariation() });
    await initClient(client);
    const resolved = await resolvePrompt(CODE_PROMPT, { ...ARGS, handlers: [judge] });
    await resolved.track(() => chatResponse(), { input: 'hi' });
    order.push('returned');
    await waitForCodeRunsForTesting();
    expect(order).toEqual(['returned', 'judge']);
    const scores = events(client).filter(([n]) => n === '$ld:ai:judge:accuracy');
    expect(scores).toHaveLength(1);
    expect(scores[0][1]).toMatchObject({ variationKey: 'code', judgeConfigKey: 'judge' });

    const tasks: JudgeTask[] = [];
    const deferred = await resolvePrompt(CODE_PROMPT, {
      ...ARGS,
      handlers: [judge],
      skipJudges: true,
      onJudgeTask: (task) => tasks.push(task),
    });
    await deferred.track(() => chatResponse(), { input: 'hi' });
    await waitForCodeRunsForTesting();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ configKey: 'judge', actualOutput: 'answer', userInput: 'hi' });
  });

  it('hands judge tasks to onJudgeTask with skipJudges even when the app passes no handlers yet', async () => {
    // The app supplies handlers later, when it runs each task, so none are needed to build them.
    const client = makeClient({
      'prompt-key': variation('code', { judgeConfiguration: { judges: [{ key: 'judge', samplingRate: 1 }] } }),
      judge: judgeVariation(),
    });
    await initClient(client);
    const tasks: JudgeTask[] = [];
    const resolved = await resolvePrompt(CODE_PROMPT, { ...ARGS, skipJudges: true, onJudgeTask: (t) => tasks.push(t) });
    await resolved.track(() => chatResponse(), { input: 'hi' });
    await waitForCodeRunsForTesting();
    expect(tasks, 'skipJudges with no handlers dropped the judge task').toHaveLength(1);
    expect(tasks[0]).toMatchObject({ configKey: 'judge', actualOutput: 'answer', userInput: 'hi' });
  });

  it('rejects skipShadows with no handlers to run the shadow tasks on', async () => {
    await initClient(makeClient({ 'prompt-key': variation('code') }));
    await expect(resolvePrompt(CODE_PROMPT, { ...ARGS, skipShadows: true, onShadowTask: () => {} })).rejects.toThrow(
      'skipShadows requires handlers',
    );
    // Deferred judges are unchanged: they need no handlers.
    await expect(
      resolvePrompt(CODE_PROMPT, { ...ARGS, skipJudges: true, onJudgeTask: () => {} }),
    ).resolves.toBeDefined();
  });

  it('hands every sampled shadow to onShadowTask with skipShadows, checked only against the app handlers', async () => {
    const client = makeClient({
      'prompt-key': {
        ...variation('code'),
        shadowConfiguration: {
          shadows: { fallthrough: [{ id: 's1', variationKey: 'b', samplingRate: 1, endsAt: Date.now() + 3_600_000 }] },
          variations: { b: variation('b', { provider: { name: 'ShadowProvider' } }) },
        },
      },
    });
    await initClient(client);
    const tasks: ShadowTask[] = [];
    const resolved = await resolvePrompt(CODE_PROMPT, {
      ...ARGS,
      handlers: [recordingHandler('ShadowProvider', 'messages', 'shadow')],
      skipShadows: true,
      onShadowTask: (t) => tasks.push(t),
    });
    await resolved.track(() => chatResponse(), { input: 'hi' });
    await waitForCodeRunsForTesting();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ configKey: 'prompt-key', shadowRequestId: 's1', userInput: 'hi' });
  });

  it('starts no held judge or shadow after shutdown(), even when the hold is released later', async () => {
    const order: string[] = [];
    const judge = recordingHandler('OpenAI', 'messages', '{"score": 0.9, "reasoning": "fine"}', () =>
      order.push('judge'),
    );
    const shadow = recordingHandler('ShadowProvider', 'messages', 'shadow', () => order.push('shadow'));
    const served = {
      ...withJudge('code'),
      shadowConfiguration: {
        shadows: { fallthrough: [{ id: 's1', variationKey: 'b', samplingRate: 1, endsAt: Date.now() + 3_600_000 }] },
        variations: { b: variation('b', { provider: { name: 'ShadowProvider' } }) },
      },
    };
    await initClient(makeClient({ 'prompt-key': served, judge: judgeVariation() }));
    const resolution = await resolveCodeDefinedInternal({
      options: { ...ARGS, handlers: [judge, shadow] },
      tracerName: 'test',
      providerName: () => 'openai',
    });
    const run = resolution.startRun({ userInput: 'hi' });
    run.holdAfterSuccess();
    run.succeed('answer');
    await shutdown();
    run.releaseAfterSuccess();
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual([]);
  });

  it('starts no shadow after a shutdown() that lands while the judges run', async () => {
    const order: string[] = [];
    let releaseJudge: () => void = () => {};
    const judge = (async () => {
      order.push('judge');
      await new Promise<void>((resolve) => {
        releaseJudge = resolve;
      });
      return { output: '{"score": 0.9, "reasoning": "fine"}', usage: { input_tokens: 1, output_tokens: 1 } };
    }) as unknown as ProviderHandler;
    judge.providesFor = ['OpenAI', 'messages'];
    const shadow = recordingHandler('ShadowProvider', 'messages', 'shadow', () => order.push('shadow'));
    const served = {
      ...withJudge('code'),
      shadowConfiguration: {
        shadows: { fallthrough: [{ id: 's1', variationKey: 'b', samplingRate: 1, endsAt: Date.now() + 3_600_000 }] },
        variations: { b: variation('b', { provider: { name: 'ShadowProvider' } }) },
      },
    };
    const client = makeClient({ 'prompt-key': served, judge: judgeVariation() });
    await initClient(client);
    const resolved = await resolvePrompt(CODE_PROMPT, { ...ARGS, handlers: [judge, shadow] });
    await resolved.track(() => chatResponse(), { input: 'hi' });
    while (!order.includes('judge')) await new Promise((r) => setTimeout(r, 1));
    await shutdown();
    releaseJudge();
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(['judge']);
    // The judge in flight at shutdown() reports nothing to the closed client.
    expect(names(client).filter((n) => n.startsWith('$ld:ai:judge:'))).toEqual([]);
  });

  it('ends a track call that rejects with an abort as a cancelled run', async () => {
    const client = makeClient({ 'prompt-key': variation('code') });
    await initClient(client);
    const resolved = await resolvePrompt(CODE_PROMPT, ARGS);
    const abort = Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
    await expect(resolved.track(() => Promise.reject(abort), { input: 'hi' })).rejects.toBe(abort);
    expect(names(client)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
    expect(root().attributes['error.type']).toBe('cancelled');
  });

  it('starts no held shadow of another copy of the package after shutdown()', async () => {
    const order: string[] = [];
    const shadow = recordingHandler('ShadowProvider', 'messages', 'shadow', () => order.push('shadow'));
    const served = {
      ...variation('code'),
      shadowConfiguration: {
        shadows: { fallthrough: [{ id: 's1', variationKey: 'b', samplingRate: 1, endsAt: Date.now() + 3_600_000 }] },
        variations: { b: variation('b', { provider: { name: 'ShadowProvider' } }) },
      },
    };
    await initClient(makeClient({ 'prompt-key': served }));
    const resolution = await resolveCodeDefinedInternal({
      options: { ...ARGS, handlers: [shadow] },
      tracerName: 'test',
      providerName: () => 'openai',
    });
    const run = resolution.startRun({ userInput: 'hi' });
    run.holdAfterSuccess();
    run.succeed('answer');
    // A second copy registers the shutdown hook last, so its hook is the one shutdown() runs.
    vi.resetModules();
    await import('../code-defined.js');
    await shutdown();
    run.releaseAfterSuccess();
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual([]);
  });

  describe("a shadow's history", () => {
    // The served variation's prompt has template turns, which are not conversation.
    const templated = variation('candidate', {
      instructions: undefined,
      messages: [
        { role: 'system', content: 'Served system.' },
        { role: 'user', content: 'Example question.' },
        { role: 'assistant', content: 'Example answer.' },
      ],
      shadowConfiguration: {
        shadows: { fallthrough: [{ id: 's1', variationKey: 'b', samplingRate: 1, endsAt: Date.now() + 3_600_000 }] },
        variations: { b: variation('b', { provider: { name: 'ShadowProvider' } }) },
      },
    });
    const earlier: Message[] = [
      { role: 'user', content: 'Earlier question.' },
      { role: 'assistant', content: 'Earlier answer.' },
    ];
    const codeMessages = [{ role: 'system', content: CODE_PROMPT }] as Message[];

    it('is the history passed to track, for background shadows and deferred tasks alike', async () => {
      const histories: unknown[] = [];
      const shadow = (async (_c: unknown, _i: unknown, _t: unknown, _v: unknown, history: unknown) => {
        histories.push(history);
        return { output: 'shadow', usage: { input_tokens: 1, output_tokens: 1 } };
      }) as unknown as ProviderHandler;
      shadow.providesFor = ['ShadowProvider', 'messages'];
      await initClient(makeClient({ 'prompt-key': templated }));
      const resolved = await resolvePrompt(codeMessages, { ...ARGS, handlers: [shadow] });
      expect(resolved.prompt).toHaveLength(3);
      await resolved.track(() => chatResponse(), { input: 'hi', history: earlier });
      await waitForCodeRunsForTesting();
      while (histories.length === 0) await new Promise((r) => setTimeout(r, 1));
      expect(histories).toEqual([earlier]);

      const tasks: ShadowTask[] = [];
      const deferred = await resolvePrompt(codeMessages, {
        ...ARGS,
        handlers: [shadow],
        skipShadows: true,
        onShadowTask: (task) => tasks.push(task),
      });
      await deferred.track(() => chatResponse(), { input: 'hi', history: earlier });
      await waitForCodeRunsForTesting();
      expect(tasks.map((t) => t.history)).toEqual([earlier]);
    });

    it("is empty without one: the resolved prompt's template turns never become history", async () => {
      const tasks: ShadowTask[] = [];
      const shadow = recordingHandler('ShadowProvider', 'messages', 'shadow');
      await initClient(makeClient({ 'prompt-key': templated }));
      const resolved = await resolvePrompt(codeMessages, {
        ...ARGS,
        handlers: [shadow],
        skipShadows: true,
        onShadowTask: (task) => tasks.push(task),
      });
      await resolved.track(() => chatResponse(), { input: 'hi' });
      await waitForCodeRunsForTesting();
      expect(tasks).toHaveLength(1);
      expect(tasks[0].history).toBeUndefined();
      expect(tasks[0].userInput).toBe('hi');
    });
  });

  it('runs no judge for a failed run, or a response shape it cannot read', async () => {
    const judge = recordingHandler('OpenAI', 'messages', '{"score": 1, "reasoning": "x"}');
    const calls = vi.fn();
    const counted = (async (...a: unknown[]) => {
      calls();
      return (judge as unknown as (...a: unknown[]) => unknown)(...a);
    }) as unknown as ProviderHandler;
    counted.providesFor = judge.providesFor;
    await initClient(makeClient({ 'prompt-key': withJudge('code'), judge: judgeVariation() }));
    const resolved = await resolvePrompt(CODE_PROMPT, { ...ARGS, handlers: [counted] });
    await expect(
      resolved.track(() => {
        throw new Error('x');
      }),
    ).rejects.toThrow();
    await resolved.track(() => ({ unknown: true }));
    await waitForCodeRunsForTesting();
    expect(calls).not.toHaveBeenCalled();
  });

  it('logs a callback that throws, and the run is unaffected', async () => {
    const judge = recordingHandler('OpenAI', 'messages', '{"score": 1, "reasoning": "x"}');
    await initClient(makeClient({ 'prompt-key': withJudge('code'), judge: judgeVariation() }));
    const resolved = await resolvePrompt(CODE_PROMPT, {
      ...ARGS,
      handlers: [judge],
      skipJudges: true,
      onJudgeTask: () => {
        throw new Error('queue full');
      },
    });
    await expect(resolved.track(() => chatResponse(), { input: 'hi' })).resolves.toEqual(chatResponse());
    await waitForCodeRunsForTesting();
    expect(logs.warn).toHaveBeenCalled();
  });
});

describe('shadows on a tracked run', () => {
  const withShadow = (key: string) => ({
    ...variation(key),
    shadowConfiguration: {
      shadows: { fallthrough: [{ id: 's1', variationKey: 'b', samplingRate: 1, endsAt: Date.now() + 3_600_000 }] },
      variations: { b: variation('b', { provider: { name: 'ShadowProvider' } }) },
    },
  });

  it('runs B once through a matching handler, after track returned', async () => {
    const order: string[] = [];
    const b = recordingHandler('ShadowProvider', 'messages', 'shadow', () => order.push('shadow'));
    const client = makeClient({ 'prompt-key': withShadow('code') });
    await initClient(client);
    const resolved = await resolvePrompt(CODE_PROMPT, { ...ARGS, handlers: [b] });
    await resolved.track(() => chatResponse(), { input: 'hi' });
    order.push('returned');
    await waitForCodeRunsForTesting();
    await waitForShadowsForTesting();
    expect(order).toEqual(['returned', 'shadow']);
    expect(names(client).some((n) => n.startsWith('$ld:ai-shadow:'))).toBe(true);
  });

  it('starts none for a failed run, and hands back one task with skipShadows', async () => {
    const b = recordingHandler('ShadowProvider', 'messages', 'shadow');
    const calls = vi.fn();
    const counted = (async (...a: unknown[]) => {
      calls();
      return (b as unknown as (...a: unknown[]) => unknown)(...a);
    }) as unknown as ProviderHandler;
    counted.providesFor = b.providesFor;
    await initClient(makeClient({ 'prompt-key': withShadow('code') }));
    const failing = await resolvePrompt(CODE_PROMPT, { ...ARGS, handlers: [counted] });
    await expect(
      failing.track(
        () => {
          throw new Error('x');
        },
        { input: 'hi' },
      ),
    ).rejects.toThrow();
    await waitForCodeRunsForTesting();
    await waitForShadowsForTesting();
    expect(calls).not.toHaveBeenCalled();

    const tasks: ShadowTask[] = [];
    const deferred = await resolvePrompt(CODE_PROMPT, {
      ...ARGS,
      handlers: [counted],
      skipShadows: true,
      onShadowTask: (task) => tasks.push(task),
    });
    await deferred.track(() => chatResponse(), { input: 'hi' });
    await waitForCodeRunsForTesting();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ shadowRequestId: 's1', userInput: 'hi' });
    expect(calls).not.toHaveBeenCalled();
  });

  it('runs none without handlers or without an input, and logs once', async () => {
    const b = recordingHandler('ShadowProvider', 'messages', 'shadow');
    const calls = vi.fn();
    const counted = (async (...a: unknown[]) => {
      calls();
      return (b as unknown as (...a: unknown[]) => unknown)(...a);
    }) as unknown as ProviderHandler;
    counted.providesFor = b.providesFor;
    await initClient(makeClient({ 'prompt-key': withShadow('code') }));
    const noHandlers = await resolvePrompt(CODE_PROMPT, ARGS);
    await noHandlers.track(() => chatResponse(), { input: 'hi' });
    const noInput = await resolvePrompt(CODE_PROMPT, { ...ARGS, handlers: [counted] });
    await noInput.track(() => chatResponse());
    await waitForCodeRunsForTesting();
    await waitForShadowsForTesting();
    expect(calls).not.toHaveBeenCalled();
    expect(logs.debug.mock.calls.filter((c) => String(c[0]).includes('shadows'))).toHaveLength(1);
  });
});

describe('the end-of-run fallback', () => {
  const start = async (runTimeoutSeconds?: number) => {
    const client = makeClient({ 'prompt-key': variation('code') });
    await initClient(client);
    const resolution = await resolveCodeDefinedInternal({
      options: { ...ARGS, runTimeoutSeconds },
      tracerName: 'test',
      providerName: () => 'openai',
    });
    return { client, resolution };
  };

  it('ends a run that reported no end after runTimeoutSeconds, once, as run_unfinished', async () => {
    vi.useFakeTimers();
    try {
      const { client, resolution } = await start(1);
      const run = resolution.startRun();
      const cleanup = vi.fn();
      run.onUnfinished(cleanup);
      vi.advanceTimersByTime(1000);
      run.succeed('late');
      expect(names(client)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(root().attributes['error.type']).toBe('run_unfinished');
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts runTimeoutSeconds from the run's last signal, so a run that keeps reporting stays open", async () => {
    vi.useFakeTimers();
    try {
      const { client, resolution } = await start(1);
      const run = resolution.startRun();
      vi.advanceTimersByTime(800);
      run.touch();
      vi.advanceTimersByTime(900);
      expect(names(client)).toEqual([]);
      vi.advanceTimersByTime(100);
      expect(names(client)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
      expect(root().attributes['error.type']).toBe('run_unfinished');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads runTimeoutSeconds in seconds: 0.05 ends a silent run after about 50 ms', async () => {
    const { client, resolution } = await start(0.05);
    resolution.startRun();
    await new Promise((r) => setTimeout(r, 20));
    expect(names(client)).toEqual([]);
    await new Promise((r) => setTimeout(r, 60));
    expect(names(client)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
    expect(root().attributes['error.type']).toBe('run_unfinished');
  });

  it('defaults runTimeoutSeconds to 600 seconds', async () => {
    vi.useFakeTimers();
    try {
      const { client, resolution } = await start();
      resolution.startRun();
      vi.advanceTimersByTime(599_999);
      expect(names(client)).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(names(client)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['runTimeoutSeconds', 0],
    ['runTimeoutSeconds', -1],
    ['runTimeoutSeconds', Number.NaN],
    ['runTimeoutSeconds', Number.POSITIVE_INFINITY],
    ['runTimeoutSeconds', 2147483.648],
    ['shadowTimeoutSeconds', 0],
    ['shadowTimeoutSeconds', 2147483.648],
  ])('rejects %s %s with a RangeError', async (name, value) => {
    await expect(
      resolveCodeDefinedInternal({
        options: { ...ARGS, [name]: value },
        tracerName: 'test',
        providerName: () => 'openai',
      }),
    ).rejects.toThrow(RangeError);
  });

  it('accepts the longest timer, 2147483.647 seconds', async () => {
    await expect(
      resolveCodeDefinedInternal({
        options: { ...ARGS, runTimeoutSeconds: 2147483.647, shadowTimeoutSeconds: 2147483.647 },
        tracerName: 'test',
        providerName: () => 'openai',
      }),
    ).resolves.toBeDefined();
  });

  it('ends an open run on shutdown(), once', async () => {
    const { client, resolution } = await start();
    resolution.startRun();
    const tracked = client.track;
    await shutdown();
    expect(tracked.mock.calls.filter((c) => c[0] === '$ld:ai:generation:error')).toHaveLength(1);
    expect(root().attributes['error.type']).toBe('run_unfinished');
  });

  it('ends a run as cancelled, or with a given type, at once and once', async () => {
    const { client, resolution } = await start();
    const cancelled = resolution.startRun();
    cancelled.fail(new Error('aborted'), { cancelled: true });
    cancelled.fail(new Error('again'));
    const typed = resolution.startRun();
    typed.fail(new Error('limit'), { type: 'error_max_turns' });
    expect(names(client)).toEqual([
      '$ld:ai:duration:total',
      '$ld:ai:generation:error',
      '$ld:ai:duration:total',
      '$ld:ai:generation:error',
    ]);
    const [first, second] = exporter.getFinishedSpans().filter((s) => s.name === 'invoke_agent');
    expect(first.attributes['error.type']).toBe('cancelled');
    expect(first.attributes['launchdarkly.run.cancelled']).toBe(true);
    expect(second.attributes['error.type']).toBe('error_max_turns');
  });

  it('tracks the usage a failed run spent, once, and none when it spent nothing', async () => {
    const { client, resolution } = await start();
    const spent = resolution.startRun();
    spent.addUsage({ input: 7, output: 3 });
    spent.fail(new Error('second call failed'));
    spent.fail(new Error('again'));
    resolution.startRun().fail(new Error('first call failed'));
    expect(names(client)).toEqual([
      '$ld:ai:duration:total',
      '$ld:ai:generation:error',
      '$ld:ai:tokens:total',
      '$ld:ai:tokens:input',
      '$ld:ai:tokens:output',
      '$ld:ai:duration:total',
      '$ld:ai:generation:error',
    ]);
    const [first] = exporter.getFinishedSpans().filter((s) => s.name === 'invoke_agent');
    expect(first.attributes['gen_ai.usage.input_tokens']).toBe(7);
  });

  it('starts held judges and shadows when the process is about to exit, before the run timeout', async () => {
    const order: string[] = [];
    const shadow = recordingHandler('ShadowProvider', 'messages', 'shadow', () => order.push('shadow'));
    const served = {
      ...variation('code'),
      shadowConfiguration: {
        shadows: { fallthrough: [{ id: 's1', variationKey: 'b', samplingRate: 1, endsAt: Date.now() + 3_600_000 }] },
        variations: { b: variation('b', { provider: { name: 'ShadowProvider' } }) },
      },
    };
    const client = makeClient({ 'prompt-key': served });
    await initClient(client);
    const resolution = await resolveCodeDefinedInternal({
      options: { ...ARGS, handlers: [shadow] },
      tracerName: 'test',
      providerName: () => 'openai',
    });
    const run = resolution.startRun({ userInput: 'hi' });
    run.holdAfterSuccess();
    run.succeed('answer');
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual([]);
    client.flush.mockClear();
    process.emit('beforeExit', 0);
    await waitForCodeRunsForTesting();
    while (!order.includes('shadow')) await new Promise((r) => setTimeout(r, 1));
    expect(order).toEqual(['shadow']);
    // The work it started is flushed once it settles, and the shadow's events at the next exit.
    await new Promise((r) => setTimeout(r, 10));
    expect(client.flush).toHaveBeenCalledTimes(1);
    process.emit('beforeExit', 0);
    await new Promise((r) => setTimeout(r, 0));
    expect(client.flush).toHaveBeenCalledTimes(2);
    expect(events(client).some(([n]) => n.startsWith('$ld:ai-shadow:'))).toBe(true);
  });

  it('ends open runs and flushes when the process is about to exit', async () => {
    const { client, resolution } = await start();
    resolution.startRun();
    process.emit('beforeExit', 0);
    expect(names(client)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
    expect(root().attributes['error.type']).toBe('run_unfinished');
    await new Promise((r) => setTimeout(r, 0));
    expect(client.flush).toHaveBeenCalled();
  });

  it('awaits an async cleanup before it sends the events, on beforeExit before the flush', async () => {
    const { client, resolution } = await start();
    const run = resolution.startRun();
    const order: string[] = [];
    client.flush.mockImplementation(async () => {
      order.push('flush');
    });
    run.onUnfinished(async () => {
      await new Promise((r) => setTimeout(r, 10));
      run.addUsage({ input: 4, output: 2 });
      order.push('usage read');
    });
    process.emit('beforeExit', 0);
    expect(names(client)).toEqual([]);
    await new Promise((r) => setTimeout(r, 30));
    expect(order).toEqual(['usage read', 'flush']);
    expect(names(client)).toEqual([
      '$ld:ai:duration:total',
      '$ld:ai:generation:error',
      '$ld:ai:tokens:total',
      '$ld:ai:tokens:input',
      '$ld:ai:tokens:output',
    ]);
  });

  it('awaits an async cleanup on shutdown() before the client is flushed', async () => {
    const { client, resolution } = await start();
    const run = resolution.startRun();
    run.onUnfinished(async () => {
      await new Promise((r) => setTimeout(r, 10));
      run.addUsage({ input: 4, output: 2 });
    });
    let tokensAtFlush = 0;
    client.flush.mockImplementation(async () => {
      tokensAtFlush = names(client).filter((n) => n.startsWith('$ld:ai:tokens:')).length;
    });
    await shutdown();
    expect(tokensAtFlush).toBe(3);
    expect(names(client).filter((n) => n === '$ld:ai:generation:error')).toHaveLength(1);
  });

  it('ends the run after a bounded wait when an async cleanup never settles', async () => {
    vi.useFakeTimers();
    try {
      const { client, resolution } = await start(1);
      resolution.startRun().onUnfinished(() => new Promise<void>(() => {}));
      vi.advanceTimersByTime(1000);
      expect(names(client)).toEqual([]);
      await vi.advanceTimersByTimeAsync(2000);
      expect(names(client)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not end a run as run_unfinished while its provider call is still in flight', async () => {
    vi.useFakeTimers();
    try {
      const client = makeClient({ 'prompt-key': variation('code') });
      await initClient(client);
      const resolved = await resolvePrompt(CODE_PROMPT, ARGS); // runTimeoutSeconds defaults to 600
      const call = resolved.track(() => new Promise((resolve) => setTimeout(() => resolve(chatResponse()), 700_000)), {
        input: 'hi',
      });
      await vi.advanceTimersByTimeAsync(650_000);
      expect(names(client), 'a call still running at 650 s was reported as failed').not.toContain(
        '$ld:ai:generation:error',
      );
      await vi.advanceTimersByTimeAsync(60_000);
      await call;
      expect(names(client)).toContain('$ld:ai:generation:success');
      expect(names(client)).not.toContain('$ld:ai:generation:error');
    } finally {
      vi.useRealTimers();
    }
  });

  it('arms no timeout for a run whose framework reports its end exactly, and still ends it on shutdown()', async () => {
    vi.useFakeTimers();
    try {
      const { client, resolution } = await start(1);
      const run = resolution.startRun({ endsExactly: true });
      vi.advanceTimersByTime(10_000);
      expect(names(client)).toEqual([]);
      run.succeed('late but real');
      expect(names(client)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:success']);
      resolution.startRun({ endsExactly: true });
      await shutdown();
      expect(names(client).filter((n) => n === '$ld:ai:generation:error')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares one wait for an ending run between fallbacks that land during it, and ends it as a success', async () => {
    const { client, resolution } = await start();
    const run = resolution.startRun();
    let finish: () => void = () => {};
    run.ending(
      new Promise<void>((resolve) => {
        finish = () => {
          run.succeed('done');
          resolve();
        };
      }),
    );
    // Two fallbacks while the framework is still reading.
    const ends = Promise.all([shutdown(), new Promise((r) => setTimeout(r, 5)).then(() => shutdown())]);
    await new Promise((r) => setTimeout(r, 20));
    expect(names(client)).toEqual([]);
    finish();
    await ends;
    expect(names(client)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:success']);
  });

  it("ends an ending run with what the framework read when its read outlasts the fallback's wait", async () => {
    vi.useFakeTimers();
    try {
      const { client, resolution } = await start();
      const run = resolution.startRun();
      const settle = vi.fn(() => {
        run.addUsage({ input: 5, output: 2 });
        run.succeed('read so far');
      });
      run.ending(new Promise<void>(() => {}), settle);
      const ended = shutdown();
      await vi.advanceTimersByTimeAsync(1999);
      expect(names(client)).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await ended;
      expect(settle).toHaveBeenCalledTimes(1);
      expect(names(client)).toEqual([
        '$ld:ai:duration:total',
        '$ld:ai:generation:success',
        '$ld:ai:tokens:total',
        '$ld:ai:tokens:input',
        '$ld:ai:tokens:output',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('disarms the run timeout once the framework says the run is ending', async () => {
    vi.useFakeTimers();
    try {
      const { client, resolution } = await start(1);
      const run = resolution.startRun();
      vi.advanceTimersByTime(900);
      let finish: () => void = () => {};
      run.ending(
        new Promise<void>((resolve) => {
          finish = () => {
            run.succeed('late final');
            resolve();
          };
        }),
      );
      // Past runTimeoutSeconds, and past the fallback's own 2-second bound: nothing ends the run.
      await vi.advanceTimersByTimeAsync(4000);
      expect(names(client)).toEqual([]);
      finish();
      expect(names(client)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:success']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('holds judges and shadows past runTimeoutSeconds when the hold is unbounded, until it is released', async () => {
    const order: string[] = [];
    const shadow = recordingHandler('ShadowProvider', 'messages', 'shadow', () => order.push('shadow'));
    const served = {
      ...variation('code'),
      shadowConfiguration: {
        shadows: { fallthrough: [{ id: 's1', variationKey: 'b', samplingRate: 1, endsAt: Date.now() + 3_600_000 }] },
        variations: { b: variation('b', { provider: { name: 'ShadowProvider' } }) },
      },
    };
    await initClient(makeClient({ 'prompt-key': served }));
    const resolution = await resolveCodeDefinedInternal({
      options: { ...ARGS, handlers: [shadow], runTimeoutSeconds: 0.02 },
      tracerName: 'test',
      providerName: () => 'openai',
    });
    const unbounded = resolution.startRun({ userInput: 'hi' });
    unbounded.holdAfterSuccess({ bounded: false });
    unbounded.succeed('answer');
    await new Promise((r) => setTimeout(r, 60));
    expect(order).toEqual([]);
    unbounded.releaseAfterSuccess();
    await waitForCodeRunsForTesting();
    while (!order.includes('shadow')) await new Promise((r) => setTimeout(r, 1));
    expect(order).toEqual(['shadow']);

    // A bounded hold, for a runner with no return signal, ends after runTimeoutSeconds.
    const bounded = resolution.startRun({ userInput: 'hi' });
    bounded.holdAfterSuccess();
    bounded.succeed('answer');
    await new Promise((r) => setTimeout(r, 60));
    while (order.length < 2) await new Promise((r) => setTimeout(r, 1));
    expect(order).toEqual(['shadow', 'shadow']);
  });

  it('ends an open run when the returned copy is released', async () => {
    let finalize: ((held: unknown) => void) | undefined;
    const registered: unknown[] = [];
    vi.stubGlobal(
      'FinalizationRegistry',
      class {
        constructor(cb: (held: unknown) => void) {
          finalize = cb;
        }
        register(_target: object, held: unknown) {
          registered.push(held);
        }
      },
    );
    vi.resetModules();
    const lifecycle = await import('../lifecycle.js');
    const codeDefined = await import('../code-defined.js');
    const client = makeClient({ 'prompt-key': variation('code') });
    await lifecycle.initClient(client);
    try {
      const resolution = await codeDefined.resolveCodeDefinedInternal({
        options: ARGS,
        tracerName: 'test',
        providerName: () => 'openai',
      });
      const run = resolution.startRun();
      // An async cleanup, as a Claude copy reads its transcript, completes before the run ends.
      run.onUnfinished(async () => {
        await new Promise((r) => setTimeout(r, 5));
        run.addUsage({ input: 3, output: 1 });
      });
      resolution.watch({});
      finalize?.(registered[0]);
      finalize?.(registered[0]);
      await new Promise((r) => setTimeout(r, 20));
      expect(client.track.mock.calls.filter((c) => c[0] === '$ld:ai:generation:error')).toHaveLength(1);
      expect(client.track.mock.calls.find((c) => c[0] === '$ld:ai:tokens:total')?.[3]).toBe(4);
    } finally {
      await lifecycle.shutdown();
      vi.unstubAllGlobals();
    }
  });
});

describe('response shapes', () => {
  it.each([
    ['OpenAI Chat Completions', chatResponse('a'), 'a', { input: 7, output: 3 }],
    [
      'OpenAI Responses',
      { output_text: 'b', output: [], usage: { input_tokens: 4, output_tokens: 2 } },
      'b',
      { input: 4, output: 2 },
    ],
    [
      'Anthropic Messages',
      {
        type: 'message',
        content: [{ type: 'text', text: 'c' }],
        usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 2 },
      },
      'c',
      { input: 7, output: 1 },
    ],
    [
      'Bedrock Converse',
      { output: { message: { content: [{ text: 'd' }] } }, usage: { inputTokens: 3, outputTokens: 2 } },
      'd',
      { input: 3, output: 2 },
    ],
    [
      'a LangChain AIMessage',
      { content: 'e', usage_metadata: { input_tokens: 1, output_tokens: 1 } },
      'e',
      { input: 1, output: 1 },
    ],
  ])('reads %s', async (_, response, text, usage) => {
    expect(responseText(response)).toBe(text);
    const { parseUsage } = await import('../utils.js');
    expect(parseUsage(responseUsage(response))).toMatchObject(usage);
  });

  it('reads no output from an unknown shape', () => {
    expect(responseText({ something: 'else' })).toBeUndefined();
  });
});

describe('ownership of the linked variation (_ldMeta.managedInCode)', () => {
  const linkedWith = (managedInCode: unknown) => {
    const value = variation('code', { instructions: 'LaunchDarkly content for {{ldContext.key}}.' });
    return { ...value, _ldMeta: { ...value._ldMeta, managedInCode } };
  };

  it.each([
    ['true', true],
    ['absent', undefined],
    ['the string "false"', 'false'],
    ['0', 0],
    ['null', null],
  ])('runs the code prompt when managedInCode is %s', async (_, managedInCode) => {
    const value = linkedWith(managedInCode);
    if (managedInCode === undefined) delete (value._ldMeta as Record<string, unknown>).managedInCode;
    await initClient(makeClient({ 'prompt-key': value }));
    const resolved = await resolvePrompt(CODE_PROMPT, ARGS);
    expect(resolved).toMatchObject({ prompt: CODE_PROMPT, source: 'linked', variationKey: 'code' });
  });

  it('runs LaunchDarkly content, tracked under the linked variation with no drift, when managedInCode is false', async () => {
    const client = makeClient({ 'prompt-key': linkedWith(false) });
    await initClient(client);
    const resolved = await resolvePrompt(CODE_PROMPT, { ...ARGS, model: 'gpt-4o-mini' });
    expect(resolved).toMatchObject({
      prompt: 'LaunchDarkly content for u1.',
      model: 'gpt-4o',
      source: 'variation',
      variationKey: 'code',
    });
    await resolved.track(() => chatResponse(), { input: 'hi' });
    expect(events(client)[0][1]).toMatchObject({ variationKey: 'code', version: 3 });
    expect(root().attributes['launchdarkly.code.drift']).toBeUndefined();
    expect(codeLogs('info')).toHaveLength(1);
    await resolvePrompt(CODE_PROMPT, ARGS);
    expect(codeLogs('info')).toHaveLength(1);
  });

  it('reads ownership on every evaluation: a flip between two calls takes effect on the next', async () => {
    const values: Record<string, unknown> = { 'prompt-key': linkedWith(true) };
    await initClient(makeClient(values));
    expect((await resolvePrompt(CODE_PROMPT, ARGS)).source).toBe('linked');
    values['prompt-key'] = linkedWith(false);
    const second = await resolvePrompt(CODE_PROMPT, ARGS);
    expect(second.source).toBe('variation');
    expect(second.prompt).toBe('LaunchDarkly content for u1.');
    expect(codeLogs('info').filter((c) => String(c[0]).includes('owned by LaunchDarkly'))).toHaveLength(1);
  });

  it('logs the detached and drift conditions once per variation version, so a new version logs once more', async () => {
    const values: Record<string, unknown> = { 'prompt-key': linkedWith(false) };
    await initClient(makeClient(values));
    const detached = () => codeLogs('info').filter((c) => String(c[0]).includes('owned by LaunchDarkly'));
    const drift = () => codeLogs('info').filter((c) => String(c[0]).includes('differs from'));
    await resolvePrompt(CODE_PROMPT, ARGS);
    await resolvePrompt(CODE_PROMPT, ARGS);
    expect(detached()).toHaveLength(1);
    const v4 = linkedWith(false);
    values['prompt-key'] = { ...v4, _ldMeta: { ...v4._ldMeta, version: 4 } };
    await resolvePrompt(CODE_PROMPT, ARGS);
    await resolvePrompt(CODE_PROMPT, ARGS);
    expect(detached()).toHaveLength(2);

    values['prompt-key'] = variation('code');
    await resolvePrompt('A newer code prompt.', ARGS);
    await resolvePrompt('A newer code prompt.', ARGS);
    expect(drift()).toHaveLength(1);
    const next = variation('code', {}, { version: 4 });
    values['prompt-key'] = next;
    await resolvePrompt('A newer code prompt.', ARGS);
    await resolvePrompt('A newer code prompt.', ARGS);
    expect(drift()).toHaveLength(2);
  });

  it('logs that a variation cannot run once per variation key, so another variation logs once more', async () => {
    const values: Record<string, unknown> = { 'prompt-key': variation('candidate') };
    await initClient(makeClient(values));
    const cannotRun = () => codeLogs('warn').filter((c) => String(c[0]).includes('cannot run on it'));
    const resolve = () =>
      resolveCodeDefinedInternal({ options: ARGS, tracerName: 'test', providerName: () => 'openai' });
    (await resolve()).cannotRun('no such provider');
    (await resolve()).cannotRun('no such provider');
    expect(cannotRun()).toHaveLength(1);
    values['prompt-key'] = variation('other');
    (await resolve()).cannotRun('no such provider');
    (await resolve()).cannotRun('no such provider');
    expect(cannotRun()).toHaveLength(2);
  });

  it('treats a non-linked variation with managedInCode true as another variation', async () => {
    const value = variation('candidate');
    await initClient(makeClient({ 'prompt-key': { ...value, _ldMeta: { ...value._ldMeta, managedInCode: true } } }));
    expect((await resolvePrompt(CODE_PROMPT, ARGS)).source).toBe('variation');
  });
});
