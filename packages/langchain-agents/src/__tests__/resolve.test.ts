// The real LangChain agent runs here, with a fake chat model, so the callbacks see LangChain's own
// callback machinery.
import { AIMessage, HumanMessage, SystemMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { FakeChatModel } from '@langchain/core/utils/testing';
import {
  initClient,
  type LDClientInterface,
  type LDContext,
  type ProviderHandler,
  type ShadowTask,
  shutdown,
} from '@launchdarkly/ai-server';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { createAgent } from 'langchain';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { resetCodeDefinedForTesting, waitForCodeRunsForTesting } from '../../../client/src/code-defined.js';
import { resolveLangChainPrompt } from '../resolve.js';

// Lets a test make building a chat model fail, as any failure of the SDK while it maps the result.
const { failBuild } = vi.hoisted(() => ({ failBuild: { on: false } }));
vi.mock('../handler.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../handler.js')>();
  return {
    ...actual,
    resolveBaseModel: (async (...args: Parameters<typeof actual.resolveBaseModel>) => {
      if (failBuild.on) throw new Error('cannot build');
      return actual.resolveBaseModel(...args);
    }) as typeof actual.resolveBaseModel,
  };
});

const CONTEXT: LDContext = { kind: 'user', key: 'u1' };
const BOOKKEEPING = new Set(['$ld:ai:sdk:usage', '$ld:ai:sdk:info']);
const CODE_PROMPT = 'You are the code prompt.';

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(provider);
});

/** Replies with each scripted message in turn. */
class ScriptedModel extends FakeChatModel {
  constructor(private readonly replies: Array<AIMessage | Error>) {
    super({});
  }

  bindTools() {
    return this;
  }

  async _generate(): Promise<{ generations: Array<{ text: string; message: AIMessage }> }> {
    const next = this.replies.shift();
    if (!next) throw new Error('script is empty');
    if (next instanceof Error) throw next;
    return { generations: [{ text: String(next.content), message: next }] };
  }
}

const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };
const reply = (content: string) => new AIMessage({ content, usage_metadata: usage });
const toolCall = () =>
  new AIMessage({ content: '', tool_calls: [{ id: 'c1', name: 'lookup', args: { q: 'x' } }], usage_metadata: usage });

const lookup = tool(async ({ q }: { q: string }) => `found ${q}`, {
  name: 'lookup',
  description: 'Look up',
  schema: z.object({ q: z.string() }),
});

type FakeClient = LDClientInterface & { track: ReturnType<typeof vi.fn> };
function makeClient(values: Record<string, unknown>, reason: unknown = { kind: 'FALLTHROUGH' }): FakeClient {
  return {
    variation: vi.fn(async (key: string, _c: unknown, fallback: unknown) => values[key] ?? fallback),
    variationDetail: vi.fn(async (key: string, _c: unknown, fallback: unknown) =>
      key in values ? { value: values[key], reason } : { value: fallback, reason },
    ),
    track: vi.fn(),
    flush: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as FakeClient;
}

const variation = (key: string, overrides: Record<string, unknown> = {}) => ({
  _ldMeta: { enabled: true, variationKey: key, version: 5, mode: 'agent' },
  model: { name: 'gpt-4o', parameters: { temperature: 0.4 } },
  provider: { name: 'OpenAI' },
  instructions: key === 'code' ? CODE_PROMPT : 'Served prompt for {{ldContext.key}}.',
  ...overrides,
});

const events = (client: FakeClient) =>
  client.track.mock.calls.filter((c) => !BOOKKEEPING.has(c[0])).map((c) => [c[0], c[2] ?? {}, c[3]] as const);
const names = (client: FakeClient) => events(client).map(([n]) => n);
const spans = () => exporter.getFinishedSpans();
const roots = () => spans().filter((s) => s.name === 'invoke_agent');

let client: FakeClient;
const serve = async (value: unknown, extra: Record<string, unknown> = {}) => {
  client = makeClient({ 'prompt-key': value, ...extra });
  await initClient(client);
};
const ARGS = { key: 'prompt-key', context: CONTEXT, linkedVariation: 'code' };

const logs = () => ({
  info: vi.spyOn(console, 'info').mockImplementation(() => {}),
  warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
  error: vi.spyOn(console, 'error').mockImplementation(() => {}),
  debug: vi.spyOn(console, 'debug').mockImplementation(() => {}),
});
let log: ReturnType<typeof logs>;
const codeLogs = (level: keyof ReturnType<typeof logs>) =>
  log[level].mock.calls.filter((c) => !String(c[0]).includes('OpenTelemetry'));

beforeEach(async () => {
  await shutdown();
  resetCodeDefinedForTesting();
  exporter.reset();
  log = logs();
  process.env.OPENAI_API_KEY ??= 'test-key-not-used';
});

afterEach(async () => {
  vi.restoreAllMocks();
  await shutdown();
});

/** Runs the agent the app builds from `resolved`, with its callbacks. */
async function runAgent(
  resolved: Awaited<ReturnType<typeof resolveLangChainPrompt>>,
  model: ScriptedModel,
  question = 'hi',
) {
  const agent = createAgent({ model, tools: [lookup], systemPrompt: resolved.prompt });
  return agent.invoke({ messages: [new HumanMessage(question)] }, { callbacks: resolved.callbacks });
}

describe('resolveLangChainPrompt: what each served condition returns', () => {
  it('returns the code prompt and model on the linked variation, with tracking callbacks', async () => {
    await serve(variation('code'));
    const model = new ScriptedModel([reply('done')]);
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, { ...ARGS, model: model as never });
    expect(resolved).toMatchObject({ prompt: CODE_PROMPT, source: 'linked', variationKey: 'code' });
    expect(resolved.model).toBe(model);
    expect(resolved.callbacks).toHaveLength(1);
    await runAgent(resolved, model);
    expect(names(client)).toEqual([
      '$ld:ai:duration:total',
      '$ld:ai:generation:success',
      '$ld:ai:tokens:total',
      '$ld:ai:tokens:input',
      '$ld:ai:tokens:output',
    ]);
    expect(events(client)[0][1]).toMatchObject({ variationKey: 'code', version: 5 });
  });

  it('returns the served prompt and a model built from the variation otherwise, and warns once about its tools', async () => {
    await serve(
      variation('candidate', {
        tools: { lookup: { name: 'lookup', type: 'function', parameters: { type: 'object', properties: {} } } },
      }),
    );
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, ARGS);
    expect(resolved.prompt).toBe('Served prompt for u1.');
    expect(resolved.source).toBe('variation');
    expect((resolved.model as unknown as { model: string }).model).toBe('gpt-4o');
    expect((resolved.model as unknown as { temperature: number }).temperature).toBe(0.4);
    await resolveLangChainPrompt(CODE_PROMPT, ARGS);
    expect(codeLogs('warn')).toHaveLength(1);
  });

  it('keeps the code prompt when the served variation has empty instructions and no messages', async () => {
    await serve(variation('candidate', { instructions: '' }));
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, ARGS);
    expect(resolved).toMatchObject({ prompt: CODE_PROMPT, source: 'variation', variationKey: 'candidate' });
  });

  it('keeps the code prompt when the variation messages are only user and assistant turns', async () => {
    await serve(
      variation('candidate', {
        instructions: '',
        messages: [
          { role: 'user', content: 'Example question.' },
          { role: 'assistant', content: 'Example answer.' },
        ],
      }),
    );
    expect(await resolveLangChainPrompt(CODE_PROMPT, ARGS)).toMatchObject({ prompt: CODE_PROMPT, source: 'variation' });
  });

  it('runs the variation messages when it has empty instructions and messages', async () => {
    await serve(
      variation('candidate', {
        instructions: '',
        messages: [
          { role: 'system', content: 'Served system.' },
          { role: 'user', content: 'Example question.' },
        ],
      }),
    );
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, ARGS);
    expect(resolved).toMatchObject({ prompt: 'Served system.', source: 'variation' });
  });

  it('runs an empty prompt when the variation system message is empty', async () => {
    await serve(
      variation('candidate', {
        instructions: '',
        messages: [
          { role: 'system', content: '' },
          { role: 'user', content: 'Example question.' },
        ],
      }),
    );
    expect(await resolveLangChainPrompt(CODE_PROMPT, ARGS)).toMatchObject({ prompt: '', source: 'variation' });
  });

  it('keeps the code prompt, tracked under the served variation, when it defines neither instructions nor messages', async () => {
    await serve(variation('candidate', { instructions: undefined }));
    const model = new ScriptedModel([reply('done')]);
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, { ...ARGS, model: model as never });
    expect(resolved).toMatchObject({ prompt: CODE_PROMPT, source: 'variation', variationKey: 'candidate' });
    await runAgent(resolved, model);
    expect(events(client)[0][1]).toMatchObject({ variationKey: 'candidate' });
  });

  it('falls back, untracked, on a variation with no prompt that is invalid for another reason', async () => {
    await serve(variation('candidate', { instructions: undefined, model: 'not-an-object' }));
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, ARGS);
    expect(resolved.source).toBe('fallback');
  });

  it("gives a shadow the conversation the app passes, never the served variation's template turns", async () => {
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
    await serve(templated);
    const tasks: ShadowTask[] = [];
    const shadow = (async () => ({ output: 'x', usage: {} })) as unknown as ProviderHandler;
    shadow.providesFor = ['ShadowProvider', 'agent'];
    const model = new ScriptedModel([reply('answer')]);
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, {
      ...ARGS,
      model: model as never,
      handlers: [shadow],
      skipShadows: true,
      onShadowTask: (task) => tasks.push(task),
    });
    const agent = createAgent({ model, tools: [lookup], systemPrompt: resolved.prompt });
    await agent.invoke(
      { messages: [new HumanMessage('Earlier question.'), new AIMessage('Earlier answer.'), new HumanMessage('now')] },
      { callbacks: resolved.callbacks },
    );
    await waitForCodeRunsForTesting();
    expect(tasks).toHaveLength(1);
    expect(tasks[0].userInput).toBe('now');
    expect(tasks[0].history).toEqual([
      { role: 'user', content: 'Earlier question.' },
      { role: 'assistant', content: 'Earlier answer.' },
    ]);
  });

  it('returns the code values, untracked, for a provider with no LangChain integration here', async () => {
    await serve(variation('candidate', { provider: { name: 'Mistral' } }));
    const model = new ScriptedModel([]);
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, { ...ARGS, model: model as never });
    expect(resolved).toMatchObject({ prompt: CODE_PROMPT, source: 'fallback', callbacks: [] });
    expect(resolved.model).toBe(model);
    expect(codeLogs('warn')).toHaveLength(1);
  });

  it.each([
    ['turned off', () => makeClient({ 'prompt-key': { _ldMeta: { enabled: false } } }), 'info'],
    ['missing', () => makeClient({}, { kind: 'ERROR', errorKind: 'FLAG_NOT_FOUND' }), 'warn'],
    ['not ready', () => makeClient({}, { kind: 'ERROR', errorKind: 'CLIENT_NOT_READY' }), 'warn'],
    ['invalid', () => makeClient({ 'prompt-key': { _ldMeta: { enabled: true } } }), 'warn'],
  ] as const)('returns the code values, untracked, when the config is %s', async (_, make, level) => {
    client = make();
    await initClient(client);
    const model = new ScriptedModel([reply('done')]);
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, { ...ARGS, model: model as never });
    expect(resolved.prompt).toBe(CODE_PROMPT);
    expect(resolved.model).toBe(model);
    expect(resolved.callbacks).toEqual([]);
    await runAgent(resolved, model);
    expect(events(client)).toEqual([]);
    await resolveLangChainPrompt(CODE_PROMPT, ARGS);
    expect(codeLogs(level)).toHaveLength(1);
  });

  it('reports langchain-agents.resolveLangChainPrompt once, and nothing from its callbacks', async () => {
    await serve(variation('code'));
    const model = new ScriptedModel([reply('a')]);
    await runAgent(await resolveLangChainPrompt(CODE_PROMPT, { ...ARGS, model: model as never }), model);
    const helpers = client.track.mock.calls.filter((c) => c[0] === '$ld:ai:sdk:usage').map((c) => c[2]?.helper);
    expect(helpers).toEqual(['langchain-agents.resolveLangChainPrompt']);
  });
});

describe('tracking a run through the callbacks', () => {
  it('gives a one-tool run one invoke_agent, a chat span per turn and one execute_tool, under one runId', async () => {
    await serve(variation('code'));
    const model = new ScriptedModel([toolCall(), reply('answer')]);
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, { ...ARGS, model: model as never });
    await runAgent(resolved, model);
    expect(roots()).toHaveLength(1);
    const rootId = roots()[0].spanContext().spanId;
    const children = spans()
      .filter((s) => s.parentSpanContext?.spanId === rootId)
      .map((s) => s.name);
    expect(children.filter((n) => n.startsWith('chat '))).toHaveLength(2);
    expect(children.filter((n) => n === 'execute_tool lookup')).toHaveLength(1);
    expect(new Set(events(client).map(([, d]) => d.runId)).size).toBe(1);
    expect(events(client).find(([n]) => n === '$ld:ai:tool_call')?.[1]).toMatchObject({ toolKey: 'lookup' });
    expect(events(client).find(([n]) => n === '$ld:ai:tokens:total')?.[2]).toBe(30);
  });

  it('gives two runs, and two concurrent runs, their own runIds', async () => {
    await serve(variation('code'));
    const model = new ScriptedModel([reply('a'), reply('b'), reply('c'), reply('d')]);
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, { ...ARGS, model: model as never });
    await runAgent(resolved, model);
    await runAgent(resolved, model);
    await Promise.all([runAgent(resolved, model, 'x'), runAgent(resolved, model, 'y')]);
    expect(new Set(events(client).map(([, d]) => d.runId)).size).toBe(4);
    expect(roots()).toHaveLength(4);
  });

  it('tracks a run that throws as a failure, exactly, and the app gets the error', async () => {
    await serve(variation('code'));
    const model = new ScriptedModel([new Error('model down')]);
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, { ...ARGS, model: model as never });
    await expect(runAgent(resolved, model)).rejects.toThrow('model down');
    expect(names(client)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
  });

  it('tracks the tokens of the model calls before the one that failed, once', async () => {
    await serve(variation('code'));
    const model = new ScriptedModel([toolCall(), new Error('model down')]);
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, { ...ARGS, model: model as never });
    await expect(runAgent(resolved, model)).rejects.toThrow('model down');
    expect(names(client).filter((n) => n.startsWith('$ld:ai:tokens:'))).toEqual([
      '$ld:ai:tokens:total',
      '$ld:ai:tokens:input',
      '$ld:ai:tokens:output',
    ]);
    expect(events(client).find(([n]) => n === '$ld:ai:tokens:total')?.[2]).toBe(15);
    expect(names(client)).toContain('$ld:ai:generation:error');
    expect(roots()[0].attributes['gen_ai.usage.input_tokens']).toBe(10);
  });

  it('labels a failed run with the error class and its status, on the root and the chat span', async () => {
    await serve(variation('code'));
    class RateLimitError extends Error {
      status = 429;
    }
    const model = new ScriptedModel([toolCall(), new RateLimitError('slow down')]);
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, { ...ARGS, model: model as never });
    await expect(runAgent(resolved, model)).rejects.toThrow('slow down');
    const failedChat = spans().filter((s) => s.name.startsWith('chat') && s.status.code === 2);
    for (const span of [roots()[0], ...failedChat]) {
      expect(span.attributes['error.type']).toBe('RateLimitError');
      expect(span.attributes['http.response.status_code']).toBe(429);
    }
    expect(failedChat).toHaveLength(1);
  });

  it('tracks a cancelled run as an error, sends what it spent once, and labels every span it ends cancelled', async () => {
    await serve(variation('code'));
    const abort = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    const model = new ScriptedModel([toolCall(), abort]);
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, { ...ARGS, model: model as never });
    await expect(runAgent(resolved, model)).rejects.toThrow('aborted');
    expect(names(client).filter((n) => n !== '$ld:ai:tool_call')).toEqual([
      '$ld:ai:duration:total',
      '$ld:ai:generation:error',
      '$ld:ai:tokens:total',
      '$ld:ai:tokens:input',
      '$ld:ai:tokens:output',
    ]);
    const ended = spans().filter((s) => s.status.code === 2);
    expect(ended.map((s) => s.name)).toContain('invoke_agent');
    expect(ended.length).toBeGreaterThan(1);
    for (const span of ended) {
      expect(span.attributes['error.type']).toBe('cancelled');
      expect(span.attributes['launchdarkly.run.cancelled']).toBe(true);
    }
  });

  it("ends only the failing run's spans, leaving a concurrent run's open chat span to finish OK", async () => {
    await serve(variation('code'));
    let release: () => void = () => {};
    let started: () => void = () => {};
    const inFlight = new Promise<void>((resolve) => {
      started = resolve;
    });
    class GatedModel extends ScriptedModel {
      async _generate() {
        started();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return super._generate();
      }
    }
    const slow = new GatedModel([reply('slow answer')]);
    const failing = new ScriptedModel([new Error('model down')]);
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, { ...ARGS, model: slow as never });
    const pending = runAgent(resolved, slow);
    await inFlight;
    await expect(runAgent(resolved, failing)).rejects.toThrow('model down');
    expect(spans().filter((s) => s.name.startsWith('chat') && s.status.code !== 2)).toHaveLength(0);
    release();
    await pending;
    const okChats = spans().filter((s) => s.name.startsWith('chat') && s.status.code === 1);
    expect(okChats).toHaveLength(1);
    expect(okChats[0].attributes['error.type']).toBeUndefined();
  });

  it('hands the app the result when the client track throws', async () => {
    await serve(variation('code'));
    client.track.mockImplementation(() => {
      throw new Error('track failed');
    });
    const model = new ScriptedModel([reply('fine')]);
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, { ...ARGS, model: model as never });
    const result = await runAgent(resolved, model);
    expect(result.messages.at(-1)?.content).toBe('fine');
  });

  it('runs the judges in the background once the run succeeded', async () => {
    const order: string[] = [];
    const judge = (async () => {
      order.push('judge');
      return { output: '{"score":1,"reasoning":"ok"}', usage: {} };
    }) as unknown as ProviderHandler;
    judge.providesFor = ['JudgeProvider', 'messages'];
    await serve(variation('code', { judgeConfiguration: { judges: [{ key: 'judge', samplingRate: 1 }] } }), {
      judge: {
        _ldMeta: { enabled: true, variationKey: 'j', mode: 'judge' },
        model: { name: 'j' },
        provider: { name: 'JudgeProvider' },
        messages: [{ role: 'system', content: 'Judge.' }],
      },
    });
    const model = new ScriptedModel([reply('answer')]);
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, { ...ARGS, model: model as never, handlers: [judge] });
    await runAgent(resolved, model);
    order.push('returned');
    await waitForCodeRunsForTesting();
    expect(order).toEqual(['returned', 'judge']);

    // A failed run starts none.
    order.length = 0;
    const failing = new ScriptedModel([new Error('model down')]);
    const again = await resolveLangChainPrompt(CODE_PROMPT, { ...ARGS, model: failing as never, handlers: [judge] });
    await expect(runAgent(again, failing)).rejects.toThrow('model down');
    await new Promise((r) => setTimeout(r, 20));
    await waitForCodeRunsForTesting();
    expect(order).toEqual([]);
  });
});

describe('ownership of the linked variation (_ldMeta.managedInCode)', () => {
  const linkedWith = (managedInCode: unknown, overrides: Record<string, unknown> = {}) => {
    const value = variation('code', { instructions: 'LaunchDarkly content.', ...overrides });
    return { ...value, _ldMeta: { ...value._ldMeta, managedInCode } };
  };

  it.each([
    ['true', true],
    ['the string "false"', 'false'],
    ['0', 0],
    ['null', null],
  ])('returns the code prompt and model when managedInCode is %s', async (_, managedInCode) => {
    await serve(linkedWith(managedInCode));
    const model = new ScriptedModel([]);
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, { ...ARGS, model: model as never });
    expect(resolved).toMatchObject({ prompt: CODE_PROMPT, source: 'linked' });
    expect(resolved.model).toBe(model);
  });

  it('returns LaunchDarkly content and a model built from it, tracked under the linked variation, when managedInCode is false', async () => {
    await serve(linkedWith(false));
    const code = new ScriptedModel([]);
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, { ...ARGS, model: code as never });
    expect(resolved).toMatchObject({ prompt: 'LaunchDarkly content.', source: 'variation', variationKey: 'code' });
    expect(resolved.model).not.toBe(code);
    const model = new ScriptedModel([reply('done')]);
    await runAgent(resolved, model);
    expect(events(client)[0][1]).toMatchObject({ variationKey: 'code', version: 5 });
    expect(roots()[0].attributes['launchdarkly.code.drift']).toBeUndefined();
  });

  it('returns the code values, untracked, when LaunchDarkly content cannot run', async () => {
    await serve(linkedWith(false, { provider: { name: 'Mistral' } }));
    const model = new ScriptedModel([]);
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, { ...ARGS, model: model as never });
    expect(resolved).toMatchObject({ prompt: CODE_PROMPT, source: 'fallback', callbacks: [] });
    expect(codeLogs('warn')).toHaveLength(1);
  });

  it('reads ownership on every evaluation: a flip between two calls takes effect on the next', async () => {
    const values: Record<string, unknown> = { 'prompt-key': linkedWith(true) };
    client = makeClient(values);
    await initClient(client);
    const model = new ScriptedModel([]);
    expect((await resolveLangChainPrompt(CODE_PROMPT, { ...ARGS, model: model as never })).source).toBe('linked');
    values['prompt-key'] = linkedWith(false);
    const second = await resolveLangChainPrompt(CODE_PROMPT, { ...ARGS, model: model as never });
    expect(second).toMatchObject({ prompt: 'LaunchDarkly content.', source: 'variation', variationKey: 'code' });
  });

  it('treats a non-linked variation with managedInCode true as another variation', async () => {
    const value = variation('candidate');
    await serve({ ...value, _ldMeta: { ...value._ldMeta, managedInCode: true } });
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, ARGS);
    expect(resolved).toMatchObject({ prompt: 'Served prompt for u1.', source: 'variation' });
  });
});

describe('failures of the client or the SDK', () => {
  it('returns the code values, untracked, for a client whose every method throws', async () => {
    await initClient({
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
    } as unknown as LDClientInterface);
    const model = new ScriptedModel([]);
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, { ...ARGS, model: model as never });
    expect(resolved).toMatchObject({ prompt: CODE_PROMPT, source: 'fallback', callbacks: [] });
    expect(resolved.model).toBe(model);
  });

  it('returns the code values and logs once when the SDK fails while mapping them', async () => {
    await serve(variation('code'));
    failBuild.on = true;
    try {
      // The linked row with no code model builds one from the variation, which fails here.
      expect(await resolveLangChainPrompt(CODE_PROMPT, ARGS)).toMatchObject({
        prompt: CODE_PROMPT,
        source: 'fallback',
        callbacks: [],
      });
      await resolveLangChainPrompt(CODE_PROMPT, ARGS);
    } finally {
      failBuild.on = false;
    }
    expect(codeLogs('error').filter((c) => String(c[0]).includes('the SDK failed to apply it'))).toHaveLength(1);
    expect(names(client)).toEqual([]);
  });
});

describe('a chat model called directly, with no chain around it', () => {
  it('is tracked as a run when the app passes the callbacks to the model itself', async () => {
    await serve(variation('code'));
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, ARGS);
    const model = new ScriptedModel([reply('answer')]);
    await model.invoke([new SystemMessage(resolved.prompt), new HumanMessage('hi')], {
      callbacks: resolved.callbacks,
    });
    await waitForCodeRunsForTesting();
    expect(names(client), 'a bare chat-model call is not tracked at all').toContain('$ld:ai:generation:success');
    expect(names(client).filter((n) => n === '$ld:ai:generation:success')).toHaveLength(1);
    expect(events(client).find(([n]) => n === '$ld:ai:tokens:input')?.[2]).toBe(10);
    const [root] = roots();
    expect(root.status.code).toBe(1);
    const chats = spans().filter((s) => s.parentSpanContext?.spanId === root.spanContext().spanId);
    expect(chats.map((s) => s.name)).toEqual(['chat gpt-4o']);
  });

  it('ends the run as a failure at once when the model call fails', async () => {
    await serve(variation('code'));
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, ARGS);
    const model = new ScriptedModel([new Error('rate limited')]);
    await expect(model.invoke([new HumanMessage('hi')], { callbacks: resolved.callbacks })).rejects.toThrow(
      'rate limited',
    );
    expect(names(client)).toContain('$ld:ai:generation:error');
    expect(names(client)).not.toContain('$ld:ai:generation:success');
    expect(roots()).toHaveLength(1);
  });

  it('starts no second run for a chat model inside a chain', async () => {
    await serve(variation('code'));
    const resolved = await resolveLangChainPrompt(CODE_PROMPT, ARGS);
    await runAgent(resolved, new ScriptedModel([reply('answer')]));
    await waitForCodeRunsForTesting();
    expect(names(client).filter((n) => n === '$ld:ai:generation:success')).toHaveLength(1);
    expect(roots()).toHaveLength(1);
  });
});

describe('a message variation for a string prompt', () => {
  it('uses its system text, and drops its non-system messages with one warning per variation', async () => {
    const values: Record<string, unknown> = {
      'prompt-key': variation('candidate', {
        instructions: undefined,
        messages: [
          { role: 'system', content: 'System for {{ldContext.key}}.' },
          { role: 'user', content: 'A template turn.' },
        ],
      }),
    };
    client = makeClient(values);
    await initClient(client);
    const dropped = () => codeLogs('warn').filter((c) => String(c[0]).includes('non-system messages'));
    expect((await resolveLangChainPrompt(CODE_PROMPT, ARGS)).prompt).toBe('System for u1.');
    await resolveLangChainPrompt(CODE_PROMPT, ARGS);
    expect(dropped()).toHaveLength(1);
    const other = values['prompt-key'] as { _ldMeta: Record<string, unknown> };
    values['prompt-key'] = { ...other, _ldMeta: { ...other._ldMeta, variationKey: 'other' } };
    await resolveLangChainPrompt(CODE_PROMPT, ARGS);
    expect(dropped()).toHaveLength(2);
  });
});
