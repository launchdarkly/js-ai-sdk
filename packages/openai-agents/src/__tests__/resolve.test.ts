// The real `@openai/agents` package runs every agent here; only the model is fake, installed through
// the SDK's own `setDefaultModelProvider()`.
import {
  initClient,
  type JudgeTask,
  type LDClientInterface,
  type LDContext,
  type ProviderHandler,
  type ShadowTask,
  shutdown,
} from '@launchdarkly/ai-server';
import {
  Agent,
  handoff,
  type Model,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  Runner,
  run,
  setDefaultModelProvider,
  setTraceProcessors,
  setTracingDisabled,
  tool,
  Usage,
} from '@openai/agents';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { resetCodeDefinedForTesting, waitForCodeRunsForTesting } from '../../../client/src/code-defined.js';
import { mapVariationOntoAgent } from '../agent-mapping.js';
import { createOpenAIAgentsHandler } from '../handler.js';
import { toOpenAIAgents } from '../native-graph.js';
import { resolveOpenAIAgent, runUnwrappedForTesting } from '../resolve.js';

process.env.OPENAI_API_KEY ??= 'test-key-not-used';

const CONTEXT: LDContext = { kind: 'user', key: 'u1' };
const BOOKKEEPING = new Set(['$ld:ai:sdk:usage', '$ld:ai:sdk:info']);
const CODE_PROMPT = 'You are the code agent.';

// ─── fake model ───────────────────────────────────────────────────────────────

type Respond = (request: ModelRequest) => ModelResponse | Promise<ModelResponse>;
const script: Respond[] = [];
const requests: ModelRequest[] = [];
let fallbackRespond: Respond | undefined;

const usage = () => new Usage({ requests: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15 });
const text = (value: string): ModelResponse => ({
  usage: usage(),
  output: [
    {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: value }],
    },
  ],
});
const call = (name: string, args: string, callId = `call_${name}`): ModelResponse => ({
  usage: usage(),
  output: [{ type: 'function_call', callId, name, arguments: args, status: 'completed' }],
});

setDefaultModelProvider({
  getModel: async () => ({
    getResponse: async (request: ModelRequest) => {
      requests.push(request);
      const next = script.shift() ?? fallbackRespond;
      if (!next) throw new Error('fake model: script is empty');
      return next(request);
    },
    getStreamedResponse: async function* () {
      yield* [];
      throw new Error('not streamed');
    },
  }),
});

// ─── LaunchDarkly and OTel fakes ─────────────────────────────────────────────

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });

beforeAll(() => {
  setTracingDisabled(true);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(provider);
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

function variation(key: string, overrides: Record<string, unknown> = {}) {
  return {
    _ldMeta: { enabled: true, variationKey: key, version: 2, mode: 'agent' },
    model: { name: key === 'code' ? 'gpt-4o' : 'gpt-4.1', parameters: { temperature: 0.3, max_turns: 4 } },
    provider: { name: 'OpenAI' },
    instructions: key === 'code' ? CODE_PROMPT : 'Variation prompt for {{ldContext.key}}.',
    ...overrides,
  };
}

type Event = [name: string, data: Record<string, unknown>, value: unknown];
const events = (client: FakeClient): Event[] =>
  client.track.mock.calls
    .filter((c) => !BOOKKEEPING.has(c[0]))
    .map((c) => [c[0], (c[2] ?? {}) as Record<string, unknown>, c[3]]);
const names = (client: FakeClient) => events(client).map(([n]) => n);
const runIds = (client: FakeClient) => new Set(events(client).map(([, d]) => d.runId));
const spans = () => exporter.getFinishedSpans();
const roots = () => spans().filter((s) => s.name === 'invoke_agent');
const childrenOf = (spanId: string) => spans().filter((s) => s.parentSpanContext?.spanId === spanId);

const lookup = tool({
  name: 'lookup',
  description: 'Look up a fact',
  parameters: z.object({ q: z.string() }),
  execute: async ({ q }) => `found ${q}`,
});

const codeAgent = () => new Agent({ name: 'code-agent', instructions: CODE_PROMPT, model: 'gpt-4o', tools: [lookup] });

const ARGS = { key: 'agent-key', context: CONTEXT, linkedVariation: 'code' };

let client: FakeClient;
const serve = async (value: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
  client = makeClient({ 'agent-key': value, ...extra });
  await initClient(client);
};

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
  script.length = 0;
  requests.length = 0;
  fallbackRespond = undefined;
  log = logs();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await shutdown();
});

// ─── rows ─────────────────────────────────────────────────────────────────────

describe('resolveOpenAIAgent: what each served condition returns', () => {
  it('returns a tracked copy with the code content on the linked variation', async () => {
    await serve(variation('code', { instructions: 'LaunchDarkly copy, out of date.' }));
    const agent = codeAgent();
    const copy = await resolveOpenAIAgent(agent, ARGS);
    expect(copy).not.toBe(agent);
    expect(copy.instructions).toBe(agent.instructions);
    // Each function tool is a copy that records how its calls went; everything else is the code's.
    expect(copy.tools.map((t) => t.name)).toEqual(agent.tools.map((t) => t.name));
    expect(copy.tools[0]).not.toBe(agent.tools[0]);
    expect({ ...copy.tools[0], invoke: undefined }).toEqual({ ...agent.tools[0], invoke: undefined });
    expect(copy.handoffs).toBe(agent.handoffs);
    expect(copy.name).toBe(agent.name);
    expect(copy.modelSettings).toEqual(agent.modelSettings);

    script.push(() => text('done'));
    const result = await run(copy, 'hi');
    expect(result.finalOutput).toBe('done');
    expect(names(client)).toEqual([
      '$ld:ai:duration:total',
      '$ld:ai:generation:success',
      '$ld:ai:tokens:total',
      '$ld:ai:tokens:input',
      '$ld:ai:tokens:output',
    ]);
    expect(events(client)[0][1]).toMatchObject({ configKey: 'agent-key', variationKey: 'code', version: 2 });
    expect(roots()[0].attributes['launchdarkly.code.drift']).toBe(true);
    expect(codeLogs('info')).toHaveLength(1);
  });

  it('maps another variation onto a copy, rendered, and tracks it under that variation', async () => {
    await serve(variation('candidate'));
    const agent = codeAgent();
    const copy = await resolveOpenAIAgent(agent, ARGS);
    expect(copy.instructions).toBe('Variation prompt for u1.');
    expect(copy.modelSettings.temperature).toBe(0.3);
    script.push(() => text('done'));
    await run(copy, 'hi');
    expect(requests[0].systemInstructions).toBe('Variation prompt for u1.');
    expect(events(client)[0][1]).toMatchObject({ variationKey: 'candidate', modelName: 'gpt-4.1' });
    expect(spans().find((s) => s.name.startsWith('chat '))?.name).toBe('chat gpt-4.1');
  });

  it('returns the code agent, untracked, when the variation cannot run on it, and warns once', async () => {
    await serve(variation('candidate', { provider: { name: 'Anthropic' } }));
    const agent = codeAgent();
    expect(await resolveOpenAIAgent(agent, ARGS)).toBe(agent);
    expect(await resolveOpenAIAgent(agent, ARGS)).toBe(agent);
    expect(codeLogs('warn')).toHaveLength(1);
    script.push(() => text('done'));
    await run(agent, 'hi');
    expect(events(client)).toEqual([]);
  });

  it.each([
    ['turned off', () => makeClient({ 'agent-key': { _ldMeta: { enabled: false } } }), 'info'],
    ['missing', () => makeClient({}, { kind: 'ERROR', errorKind: 'FLAG_NOT_FOUND' }), 'warn'],
    ['not ready', () => makeClient({}, { kind: 'ERROR', errorKind: 'CLIENT_NOT_READY' }), 'warn'],
    ['invalid', () => makeClient({ 'agent-key': { _ldMeta: { enabled: true }, model: 1 } }), 'warn'],
  ] as const)('returns the code agent itself when the config is %s, and logs once', async (_, make, level) => {
    client = make();
    await initClient(client);
    const agent = codeAgent();
    expect(await resolveOpenAIAgent(agent, ARGS)).toBe(agent);
    expect(await resolveOpenAIAgent(agent, ARGS)).toBe(agent);
    expect(codeLogs(level)).toHaveLength(1);
    expect(events(client)).toEqual([]);
  });

  it('returns the code agent when the SDK fails while mapping, and logs the error once', async () => {
    await serve(variation('candidate'));
    const agent = codeAgent();
    agent.clone = () => {
      throw new Error('clone failed');
    };
    expect(await resolveOpenAIAgent(agent, ARGS)).toBe(agent);
    expect(codeLogs('error')).toHaveLength(1);
  });

  it('rejects an empty linkedVariation', async () => {
    await serve(variation('code'));
    await expect(resolveOpenAIAgent(codeAgent(), { ...ARGS, linkedVariation: '' })).rejects.toThrow(TypeError);
  });

  it('never mutates the code agent, on any row', async () => {
    const agent = codeAgent();
    agent.on('agent_start', () => {});
    const before = { ...agent };
    const listeners = (agent as unknown as { eventEmitter: { listenerCount(n: string): number } }).eventEmitter;
    for (const value of [variation('code'), variation('candidate'), { _ldMeta: { enabled: false } }]) {
      await shutdown();
      await serve(value);
      const copy = await resolveOpenAIAgent(agent, ARGS);
      script.push(() => text('done'));
      await run(copy, 'hi');
      for (const [field, original] of Object.entries(before)) {
        expect(Object.is((agent as unknown as Record<string, unknown>)[field], original)).toBe(true);
      }
      expect(listeners.listenerCount('agent_start')).toBe(1);
    }
  });

  it('copies the code agent listeners, which fire once, ahead of the SDK listeners', async () => {
    await serve(variation('code'));
    const agent = codeAgent();
    const userListener = vi.fn();
    agent.on('agent_start', userListener);
    const copy = await resolveOpenAIAgent(agent, ARGS);
    script.push(() => text('done'));
    await run(copy, 'hi');
    expect(userListener).toHaveBeenCalledTimes(1);
    const emitter = (copy as unknown as { eventEmitter: { listeners(n: string): unknown[] } }).eventEmitter;
    expect(emitter.listeners('agent_start')[0]).toBe(userListener);
  });

  it('reports openai-agents.resolveOpenAIAgent once, and nothing from its runs', async () => {
    await serve(variation('code'));
    const copy = await resolveOpenAIAgent(codeAgent(), ARGS);
    script.push(
      () => text('a'),
      () => text('b'),
    );
    await run(copy, 'one');
    await run(copy, 'two');
    const helpers = client.track.mock.calls.filter((c) => c[0] === '$ld:ai:sdk:usage').map((c) => c[2]?.helper);
    expect(helpers).toEqual(['openai-agents.resolveOpenAIAgent']);
  });
});

// ─── tracking ─────────────────────────────────────────────────────────────────

describe('tracking the app runs', () => {
  it('gives a one-tool run one invoke_agent, a chat span per turn and one execute_tool, under one runId', async () => {
    await serve(variation('code'));
    const copy = await resolveOpenAIAgent(codeAgent(), ARGS);
    script.push(
      () => call('lookup', '{"q":"x"}'),
      () => text('answer'),
    );
    await trace.getTracer('app').startActiveSpan('app', async (span) => {
      await run(copy, 'hi');
      span.end();
    });
    const [rootSpan] = roots();
    expect(roots()).toHaveLength(1);
    expect(rootSpan.parentSpanContext?.spanId).toBe(
      spans()
        .find((s) => s.name === 'app')
        ?.spanContext().spanId,
    );
    const children = childrenOf(rootSpan.spanContext().spanId).map((s) => s.name);
    expect(children.filter((n) => n.startsWith('chat '))).toHaveLength(2);
    expect(children.filter((n) => n === 'execute_tool lookup')).toHaveLength(1);
    expect(runIds(client).size).toBe(1);
    expect(rootSpan.attributes['launchdarkly.run.id']).toBe([...runIds(client)][0]);
    expect(events(client).filter(([n]) => n === '$ld:ai:tool_call')[0][1]).toMatchObject({ toolKey: 'lookup' });
    expect(events(client).find(([n]) => n === '$ld:ai:tokens:total')?.[2]).toBe(30);
  });

  it('gives two runs of one copy two runIds', async () => {
    await serve(variation('code'));
    const copy = await resolveOpenAIAgent(codeAgent(), ARGS);
    script.push(
      () => text('a'),
      () => text('b'),
    );
    await run(copy, 'one');
    await run(copy, 'two');
    expect(runIds(client).size).toBe(2);
  });

  it('keeps two concurrent runs of one copy apart', async () => {
    await serve(variation('code'));
    const copy = await resolveOpenAIAgent(codeAgent(), ARGS);
    fallbackRespond = async (request) => {
      await new Promise((r) => setTimeout(r, 5));
      const input = Array.isArray(request.input) ? request.input : [];
      const last = input.at(-1) as { content?: unknown } | undefined;
      return text(`echo ${typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content)}`);
    };
    const [a, b] = await Promise.all([run(copy, 'first'), run(copy, 'second')]);
    expect(String(a.finalOutput)).toContain('first');
    expect(String(b.finalOutput)).toContain('second');
    expect(runIds(client).size).toBe(2);
    for (const rootSpan of roots()) {
      expect(childrenOf(rootSpan.spanContext().spanId).filter((s) => s.name.startsWith('chat '))).toHaveLength(1);
    }
  });

  it('keeps the code instructions, tracked under the served variation, when it defines neither instructions nor messages', async () => {
    await serve(variation('candidate', { instructions: undefined }));
    const copy = await resolveOpenAIAgent(codeAgent(), ARGS);
    expect(copy.instructions).toBe(CODE_PROMPT);
    expect(copy.model).not.toBe('gpt-4o');
    script.push(() => text('answer'));
    await run(copy, 'hi');
    expect(events(client)[0][1]).toMatchObject({ variationKey: 'candidate' });
  });

  it('keeps the code instructions when the variation messages are only user and assistant turns', async () => {
    await serve(
      variation('candidate', {
        instructions: '',
        messages: [
          { role: 'user', content: 'Example question.' },
          { role: 'assistant', content: 'Example answer.' },
        ],
      }),
    );
    expect((await resolveOpenAIAgent(codeAgent(), ARGS)).instructions).toBe(CODE_PROMPT);
  });

  it('runs empty instructions when the variation system message is empty', async () => {
    await serve(
      variation('candidate', {
        instructions: '',
        messages: [
          { role: 'system', content: '' },
          { role: 'user', content: 'Example question.' },
        ],
      }),
    );
    expect((await resolveOpenAIAgent(codeAgent(), ARGS)).instructions).toBe('');
  });

  it('runs the variation messages, as instructions, when it has empty instructions and messages', async () => {
    await serve(
      variation('candidate', {
        instructions: '',
        messages: [
          { role: 'system', content: 'Served system.' },
          { role: 'user', content: 'Example.' },
        ],
      }),
    );
    expect((await resolveOpenAIAgent(codeAgent(), ARGS)).instructions).toBe('Served system.');
  });

  it('runs the code agent untracked on a variation with no prompt that is invalid for another reason', async () => {
    await serve(variation('candidate', { instructions: undefined, model: 'not-an-object' }));
    const agent = codeAgent();
    expect(await resolveOpenAIAgent(agent, ARGS)).toBe(agent);
  });

  it('makes a handoff away and back two runs', async () => {
    await serve(variation('code'));
    const copy = await resolveOpenAIAgent(codeAgent(), ARGS);
    const other = new Agent({ name: 'other', instructions: 'Other.', model: 'gpt-4o', handoffs: [copy] });
    copy.handoffs = [handoff(other)];
    script.push(
      () => call('transfer_to_other', '{}'),
      () => call('transfer_to_code_agent', '{}'),
      () => text('back'),
    );
    const result = await new Runner().run(copy, 'hi');
    expect(result.finalOutput).toBe('back');
    expect(runIds(client).size).toBe(2);
    expect(names(client).filter((n) => n === '$ld:ai:generation:success')).toHaveLength(2);
  });

  it('ends a failed model call run at once, with the error class, not through the fallback', async () => {
    await serve(variation('code'));
    const copy = await resolveOpenAIAgent(codeAgent(), { ...ARGS, runTimeoutSeconds: 0.02 });
    script.push(() => {
      throw new Error('model down');
    });
    await expect(run(copy, 'hi')).rejects.toThrow('model down');
    expect(names(client)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
    expect(roots()[0].attributes['error.type']).toBe('Error');
    await new Promise((r) => setTimeout(r, 40));
    expect(names(client)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
  });

  it('ends a run that stops reporting once, after runTimeoutSeconds, as run_unfinished', async () => {
    await serve(variation('code'));
    const hang = tool({
      name: 'lookup',
      description: 'Never returns',
      parameters: z.object({ q: z.string() }),
      execute: () => new Promise<string>(() => {}),
    });
    const agent = new Agent({ name: 'code-agent', instructions: CODE_PROMPT, model: 'gpt-4o', tools: [hang] });
    const copy = await resolveOpenAIAgent(agent, { ...ARGS, runTimeoutSeconds: 0.02 });
    script.push(() => call('lookup', '{"q":"x"}'));
    void run(copy, 'hi');
    await new Promise((r) => setTimeout(r, 10));
    expect(names(client)).toEqual(['$ld:ai:tool_call']);
    await new Promise((r) => setTimeout(r, 40));
    // The first model call's tokens were spent before the run stopped reporting.
    expect(names(client)).toEqual([
      '$ld:ai:tool_call',
      '$ld:ai:duration:total',
      '$ld:ai:generation:error',
      '$ld:ai:tokens:total',
      '$ld:ai:tokens:input',
      '$ld:ai:tokens:output',
    ]);
    expect(roots()[0].attributes['error.type']).toBe('run_unfinished');
    expect(spans().find((s) => s.name === 'execute_tool lookup')?.attributes['error.type']).toBe('tool_error');
  });

  it('ends an open run once on shutdown()', async () => {
    await serve(variation('code'));
    const hang = tool({
      name: 'lookup',
      description: 'Never returns',
      parameters: z.object({ q: z.string() }),
      execute: () => new Promise<string>(() => {}),
    });
    const agent = new Agent({ name: 'code-agent', instructions: CODE_PROMPT, model: 'gpt-4o', tools: [hang] });
    const copy = await resolveOpenAIAgent(agent, ARGS);
    script.push(() => call('lookup', '{"q":"x"}'));
    void run(copy, 'hi');
    await new Promise((r) => setTimeout(r, 10));
    const tracked = client.track;
    await shutdown();
    expect(tracked.mock.calls.filter((c) => c[0] === '$ld:ai:generation:error')).toHaveLength(1);
    expect(roots()[0].attributes['error.type']).toBe('run_unfinished');
  });

  it('hands the app the framework result, and its error, when the client track throws', async () => {
    await serve(variation('code'));
    client.track.mockImplementation(() => {
      throw new Error('track failed');
    });
    const copy = await resolveOpenAIAgent(codeAgent(), ARGS);
    script.push(() => text('fine'));
    expect((await run(copy, 'hi')).finalOutput).toBe('fine');
    script.push(() => {
      throw new Error('model down');
    });
    await expect(run(copy, 'hi')).rejects.toThrow('model down');
  });

  it.each([
    [true, true],
    [false, false],
    [undefined, true],
  ])('captures content with captureContent %s: %s', async (captureContent, captured) => {
    await serve(variation('code'));
    const copy = await resolveOpenAIAgent(codeAgent(), { ...ARGS, captureContent });
    script.push(() => text('secret answer'));
    await run(copy, 'secret question');
    const chat = spans().find((s) => s.name.startsWith('chat '));
    expect(roots()[0].attributes['gen_ai.output.messages'] !== undefined).toBe(captured);
    expect(chat?.attributes['gen_ai.output.messages'] !== undefined).toBe(captured);
    expect(roots()[0].attributes['launchdarkly.config.key']).toBe('agent-key');
  });
});

// ─── judges and shadows ───────────────────────────────────────────────────────

const judgeVariation = {
  _ldMeta: { enabled: true, variationKey: 'j', version: 1, mode: 'judge' },
  model: { name: 'judge-model' },
  provider: { name: 'JudgeProvider' },
  messages: [{ role: 'system', content: 'Judge.' }],
  evaluationMetricKey: '$ld:ai:judge:quality',
};

function handlerFor(providerName: string, mode: 'messages' | 'agent', output: string, onCall?: () => void) {
  const handler = (async () => {
    onCall?.();
    return { output, usage: { input_tokens: 1, output_tokens: 1 } };
  }) as unknown as ProviderHandler;
  handler.providesFor = [providerName, mode];
  return handler;
}

describe('judges and shadows', () => {
  const withJudge = variation('code', { judgeConfiguration: { judges: [{ key: 'judge', samplingRate: 1 }] } });

  it('runs judges in the background after the run returned, or hands them to onJudgeTask', async () => {
    const order: string[] = [];
    const judge = handlerFor('JudgeProvider', 'messages', '{"score":1,"reasoning":"ok"}', () => order.push('judge'));
    await serve(withJudge, { judge: judgeVariation });
    const copy = await resolveOpenAIAgent(codeAgent(), { ...ARGS, handlers: [judge] });
    script.push(() => text('answer'));
    await run(copy, 'hi');
    order.push('returned');
    await waitForCodeRunsForTesting();
    expect(order).toEqual(['returned', 'judge']);
    expect(events(client).filter(([n]) => n === '$ld:ai:judge:quality')).toHaveLength(1);

    const tasks: JudgeTask[] = [];
    const deferred = await resolveOpenAIAgent(codeAgent(), {
      ...ARGS,
      handlers: [judge],
      skipJudges: true,
      onJudgeTask: (t) => tasks.push(t),
    });
    script.push(() => text('answer'));
    await run(deferred, 'hi');
    await waitForCodeRunsForTesting();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ actualOutput: 'answer', userInput: 'hi' });
  });

  describe('after a handoff away, while Runner.run goes on with another agent', () => {
    /**
     * The copy hands off to an agent whose model takes 50 ms. The copy's run ends at the handoff,
     * with no output to judge, so its sampled shadow is what would start too early.
     */
    const handOffToSlowAgent = async (runner: Runner) => {
      const order: string[] = [];
      const shadowed = {
        ...variation('code', { judgeConfiguration: { judges: [{ key: 'judge', samplingRate: 1 }] } }),
        shadowConfiguration: {
          shadows: { fallthrough: [{ id: 's1', variationKey: 'b', samplingRate: 1, endsAt: Date.now() + 3_600_000 }] },
          variations: { b: variation('b', { provider: { name: 'ShadowProvider' } }) },
        },
      };
      const judge = handlerFor('JudgeProvider', 'messages', '{"score":1,"reasoning":"ok"}', () => order.push('judge'));
      const shadow = handlerFor('ShadowProvider', 'agent', 'shadow', () => order.push('shadow'));
      await serve(shadowed, { judge: judgeVariation });
      const copy = await resolveOpenAIAgent(codeAgent(), { ...ARGS, handlers: [judge, shadow] });
      const other = new Agent({ name: 'other', instructions: 'Other.', model: 'gpt-4o' });
      copy.handoffs = [handoff(other)];
      script.push(
        () => call('transfer_to_other', '{}'),
        async () => {
          await new Promise((r) => setTimeout(r, 50));
          order.push('other answered');
          return text('from other');
        },
      );
      const result = await runner.run(copy, 'hi');
      order.push('returned');
      const returnedAt = Date.now();
      let startedAt = 0;
      while (!order.includes('shadow') && Date.now() - returnedAt < 1000) {
        await new Promise((r) => setTimeout(r, 1));
      }
      startedAt = Date.now();
      await waitForCodeRunsForTesting();
      return { order, result, waitedMs: startedAt - returnedAt };
    };

    const expectStartedOnceAfterReturn = ({
      order,
      result,
      waitedMs,
    }: Awaited<ReturnType<typeof handOffToSlowAgent>>) => {
      expect(result.finalOutput).toBe('from other');
      expect(order).toEqual(['other answered', 'returned', 'shadow']);
      expect(waitedMs).toBeLessThan(40);
      expect(names(client).filter((n) => n === '$ld:ai:generation:success')).toHaveLength(1);
    };

    it('holds the shadows until Runner.run returns, even past runTimeoutSeconds', async () => {
      const order: string[] = [];
      const shadowed = {
        ...variation('code'),
        shadowConfiguration: {
          shadows: { fallthrough: [{ id: 's1', variationKey: 'b', samplingRate: 1, endsAt: Date.now() + 3_600_000 }] },
          variations: { b: variation('b', { provider: { name: 'ShadowProvider' } }) },
        },
      };
      const shadow = handlerFor('ShadowProvider', 'agent', 'shadow', () => order.push('shadow'));
      await serve(shadowed);
      const copy = await resolveOpenAIAgent(codeAgent(), { ...ARGS, handlers: [shadow], runTimeoutSeconds: 0.05 });
      const other = new Agent({ name: 'other', instructions: 'Other.', model: 'gpt-4o' });
      copy.handoffs = [handoff(other)];
      script.push(
        () => call('transfer_to_other', '{}'),
        async () => {
          await new Promise((r) => setTimeout(r, 300));
          order.push('other answered');
          return text('from other');
        },
      );
      await new Runner().run(copy, 'hi');
      order.push('returned');
      const returnedAt = Date.now();
      while (!order.includes('shadow') && Date.now() - returnedAt < 1000) await new Promise((r) => setTimeout(r, 1));
      await waitForCodeRunsForTesting();
      expect(order).toEqual(['other answered', 'returned', 'shadow']);
    });

    it('starts the shadows only once Runner.run has returned, with tracing disabled', async () => {
      expectStartedOnceAfterReturn(await handOffToSlowAgent(new Runner()));
    });

    it('starts the shadows only once Runner.run has returned, with tracing enabled', async () => {
      setTraceProcessors([]);
      setTracingDisabled(false);
      try {
        expectStartedOnceAfterReturn(await handOffToSlowAgent(new Runner()));
        await shutdown();
        expectStartedOnceAfterReturn(await handOffToSlowAgent(new Runner({ tracingDisabled: true })));
      } finally {
        setTracingDisabled(true);
      }
    });

    it('starts the shadows, and no judge, when the call rejects after the copy handed off', async () => {
      const order: string[] = [];
      const shadowed = {
        ...variation('code', { judgeConfiguration: { judges: [{ key: 'judge', samplingRate: 1 }] } }),
        shadowConfiguration: {
          shadows: { fallthrough: [{ id: 's1', variationKey: 'b', samplingRate: 1, endsAt: Date.now() + 3_600_000 }] },
          variations: { b: variation('b', { provider: { name: 'ShadowProvider' } }) },
        },
      };
      const judge = handlerFor('JudgeProvider', 'messages', '{"score":1,"reasoning":"ok"}', () => order.push('judge'));
      const shadow = handlerFor('ShadowProvider', 'agent', 'shadow', () => order.push('shadow'));
      await serve(shadowed, { judge: judgeVariation });
      const copy = await resolveOpenAIAgent(codeAgent(), { ...ARGS, handlers: [judge, shadow] });
      const other = new Agent({ name: 'other', instructions: 'Other.', model: 'gpt-4o' });
      copy.handoffs = [handoff(other)];
      script.push(
        () => call('transfer_to_other', '{}'),
        async () => {
          await new Promise((r) => setTimeout(r, 30));
          throw new Error('other agent down');
        },
      );
      await expect(run(copy, 'hi')).rejects.toThrow('other agent down');
      order.push('rejected');
      const rejectedAt = Date.now();
      while (!order.includes('shadow') && Date.now() - rejectedAt < 1000) await new Promise((r) => setTimeout(r, 1));
      await waitForCodeRunsForTesting();
      expect(order).toEqual(['rejected', 'shadow']);
      expect(Date.now() - rejectedAt).toBeLessThan(200);
      // The copy's own run succeeded at the handoff.
      expect(names(client).filter((n) => n === '$ld:ai:generation:success')).toHaveLength(1);
    });

    it('starts the judges of a copy run by a Runner it did not wrap when the call returns, before runTimeoutSeconds', async () => {
      const order: string[] = [];
      const judge = handlerFor('JudgeProvider', 'messages', '{"score":1,"reasoning":"ok"}', () => order.push('judge'));
      await serve(withJudge, { judge: judgeVariation });
      const copy = await resolveOpenAIAgent(codeAgent(), { ...ARGS, handlers: [judge], runTimeoutSeconds: 5 });
      script.push(() => text('answer'));
      const pending = runUnwrappedForTesting(new Runner(), copy, 'hi').then((result) => {
        order.push('returned');
        return result;
      });
      await pending;
      const returnedAt = Date.now();
      while (!order.includes('judge') && Date.now() - returnedAt < 1000) await new Promise((r) => setTimeout(r, 1));
      await waitForCodeRunsForTesting();
      expect(order).toEqual(['returned', 'judge']);
      expect(Date.now() - returnedAt).toBeLessThan(500);
    });

    it('holds the shadows of a copy that hands off under a Runner it did not wrap until runTimeoutSeconds', async () => {
      const order: string[] = [];
      const shadowed = {
        ...variation('code'),
        shadowConfiguration: {
          shadows: { fallthrough: [{ id: 's1', variationKey: 'b', samplingRate: 1, endsAt: Date.now() + 3_600_000 }] },
          variations: { b: variation('b', { provider: { name: 'ShadowProvider' } }) },
        },
      };
      const shadow = handlerFor('ShadowProvider', 'agent', 'shadow', () => order.push('shadow'));
      await serve(shadowed);
      const copy = await resolveOpenAIAgent(codeAgent(), { ...ARGS, handlers: [shadow], runTimeoutSeconds: 0.3 });
      const other = new Agent({ name: 'other', instructions: 'Other.', model: 'gpt-4o' });
      copy.handoffs = [handoff(other)];
      script.push(
        () => call('transfer_to_other', '{}'),
        () => text('from other'),
      );
      const startedAt = Date.now();
      await runUnwrappedForTesting(new Runner(), copy, 'hi');
      await new Promise((r) => setTimeout(r, 100));
      expect(order).toEqual([]);
      while (!order.includes('shadow') && Date.now() - startedAt < 2000) await new Promise((r) => setTimeout(r, 5));
      expect(order).toEqual(['shadow']);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(290);
    });

    it('drops the held judges of a copy run by a Runner it did not wrap at shutdown()', async () => {
      const order: string[] = [];
      const judge = handlerFor('JudgeProvider', 'messages', '{"score":1,"reasoning":"ok"}', () => order.push('judge'));
      await serve(withJudge, { judge: judgeVariation });
      const copy = await resolveOpenAIAgent(codeAgent(), { ...ARGS, handlers: [judge], runTimeoutSeconds: 0.2 });
      script.push(() => text('answer'));
      await runUnwrappedForTesting(new Runner(), copy, 'hi');
      await shutdown();
      await new Promise((r) => setTimeout(r, 350));
      expect(order).toEqual([]);
    });

    it('starts the judges of a copy handed back to only once Runner.run has returned', async () => {
      const order: string[] = [];
      const judge = handlerFor('JudgeProvider', 'messages', '{"score":1,"reasoning":"ok"}', () => order.push('judge'));
      await serve(withJudge, { judge: judgeVariation });
      const copy = await resolveOpenAIAgent(codeAgent(), { ...ARGS, handlers: [judge] });
      const other = new Agent({ name: 'other', instructions: 'Other.', model: 'gpt-4o', handoffs: [copy] });
      copy.handoffs = [handoff(other)];
      script.push(
        () => call('transfer_to_other', '{}'),
        async () => {
          await new Promise((r) => setTimeout(r, 50));
          return call('transfer_to_code_agent', '{}');
        },
        () => text('back'),
      );
      const result = await run(copy, 'hi');
      order.push('returned');
      await waitForCodeRunsForTesting();
      expect(result.finalOutput).toBe('back');
      expect(order).toEqual(['returned', 'judge']);
    });
  });

  it.each([
    [
      'a model error',
      (copy: Agent) => {
        script.push(() => {
          throw new Error('model down');
        });
        return run(copy, 'hi');
      },
    ],
    [
      'max turns',
      (copy: Agent) => {
        script.push(() => call('lookup', '{"q":"x"}'));
        return run(copy, 'hi', { maxTurns: 1 });
      },
    ],
    [
      'an input guardrail tripwire',
      (copy: Agent) => {
        script.push(async () => {
          await new Promise((r) => setTimeout(r, 5));
          return text('answer');
        });
        const block = { name: 'block', execute: async () => ({ tripwireTriggered: true, outputInfo: {} }) };
        return new Runner({ inputGuardrails: [block] }).run(copy, 'hi');
      },
    ],
    [
      'an output guardrail tripwire',
      (copy: Agent) => {
        script.push(() => text('answer'));
        const block = { name: 'block', execute: async () => ({ tripwireTriggered: true, outputInfo: {} }) };
        return new Runner({ outputGuardrails: [block] }).run(copy, 'hi');
      },
    ],
    [
      'an output guardrail tripwire under a Runner it did not wrap',
      (copy: Agent) => {
        script.push(() => text('answer'));
        const block = { name: 'block', execute: async () => ({ tripwireTriggered: true, outputInfo: {} }) };
        return runUnwrappedForTesting(new Runner({ outputGuardrails: [block] }), copy, 'hi');
      },
    ],
  ] as const)('starts no judge and no shadow for a run that fails by %s', async (_, fail) => {
    const calls: string[] = [];
    const judged = {
      ...withJudge,
      shadowConfiguration: {
        shadows: { fallthrough: [{ id: 's1', variationKey: 'b', samplingRate: 1, endsAt: Date.now() + 3_600_000 }] },
        variations: { b: variation('b', { provider: { name: 'ShadowProvider' } }) },
      },
    };
    const judge = handlerFor('JudgeProvider', 'messages', '{"score":1,"reasoning":"ok"}', () => calls.push('judge'));
    const shadow = handlerFor('ShadowProvider', 'agent', 'shadow', () => calls.push('shadow'));
    await serve(judged, { judge: judgeVariation });
    const copy = await resolveOpenAIAgent(codeAgent(), { ...ARGS, handlers: [judge, shadow] });
    await expect(fail(copy as Agent)).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 50));
    await waitForCodeRunsForTesting();
    expect(calls).toEqual([]);
    expect(names(client)).toContain('$ld:ai:generation:error');
  });

  it('runs a sampled shadow once after the run, none for a failed run, and hands one back with skipShadows', async () => {
    const shadowed = {
      ...variation('code'),
      shadowConfiguration: {
        shadows: { fallthrough: [{ id: 's1', variationKey: 'b', samplingRate: 1, endsAt: Date.now() + 3_600_000 }] },
        variations: { b: variation('b', { provider: { name: 'ShadowProvider' } }) },
      },
    };
    const calls: string[] = [];
    const b = handlerFor('ShadowProvider', 'agent', 'shadow', () => calls.push('shadow'));
    await serve(shadowed);
    const copy = await resolveOpenAIAgent(codeAgent(), { ...ARGS, handlers: [b] });
    script.push(() => text('answer'));
    await run(copy, 'hi');
    calls.push('returned');
    await waitForCodeRunsForTesting();
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toEqual(['returned', 'shadow']);

    calls.length = 0;
    script.push(() => {
      throw new Error('x');
    });
    await expect(run(copy, 'hi')).rejects.toThrow();
    await waitForCodeRunsForTesting();
    expect(calls).toEqual([]);

    const tasks: ShadowTask[] = [];
    const deferred = await resolveOpenAIAgent(codeAgent(), {
      ...ARGS,
      handlers: [b],
      skipShadows: true,
      onShadowTask: (t) => tasks.push(t),
    });
    script.push(() => text('answer'));
    await run(deferred, 'hi');
    await waitForCodeRunsForTesting();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ userInput: 'hi', shadowRequestId: 's1' });
  });
});

// ─── the mapping ──────────────────────────────────────────────────────────────

const config = (overrides: Record<string, unknown> = {}) =>
  ({ model: { name: 'gpt-4.1' }, provider: { name: 'OpenAI' }, ...overrides }) as never;

describe('mapVariationOntoAgent', () => {
  it('replaces the instructions, including a code callable', () => {
    const agent = new Agent({ name: 'a', instructions: () => 'dynamic' });
    expect(mapVariationOntoAgent(agent, config(), { instructions: 'served' }).instructions).toBe('served');
  });

  it('sets the model as a string', () => {
    expect(mapVariationOntoAgent(codeAgent(), config(), { instructions: undefined }).model).toBe('gpt-4.1');
  });

  it('merges model settings over the code settings, and drops max_turns with a debug log', () => {
    const agent = new Agent({ name: 'a', modelSettings: { temperature: 1, topP: 0.5 } });
    const changes = mapVariationOntoAgent(
      agent,
      config({ model: { name: 'm', parameters: { temperature: 0.1, max_turns: 3, providerData: { x: 1 } } } }),
      { instructions: undefined },
    );
    expect(changes.modelSettings).toEqual({ temperature: 0.1, topP: 0.5 });
    expect(codeLogs('debug')).toHaveLength(1);
  });

  it('never offers a variation tool named after an Object.prototype member', () => {
    const changes = mapVariationOntoAgent(
      new Agent({ name: 'a' }),
      config({
        tools: {
          constructor: { name: 'constructor', type: 'function', parameters: {} },
          toString: { name: 'toString', type: 'function', parameters: {} },
        },
      }),
      { instructions: undefined },
    );
    expect(changes.tools ?? []).toEqual([]);
  });

  it('selects code tools by name, replaces their description, and keeps their function', () => {
    const other = tool({ name: 'other', description: 'o', parameters: z.object({}), execute: async () => '' });
    const agent = new Agent({ name: 'a', tools: [lookup, other] });
    const changes = mapVariationOntoAgent(
      agent,
      config({ tools: { lookup: { name: 'lookup', type: 'function', description: 'Served description' } } }),
      { instructions: undefined },
    );
    expect(changes.tools?.map((t) => t.name)).toEqual(['lookup']);
    const mapped = changes.tools?.[0] as typeof lookup;
    expect(mapped.description).toBe('Served description');
    expect(mapped.invoke).toBe(lookup.invoke);
    expect(mapped.parameters).toBe(lookup.parameters);
  });

  it('builds a variation tool from toolHandlers, and drops one with neither, with one warning', () => {
    const warnOnce = vi.fn();
    const changes = mapVariationOntoAgent(
      codeAgent(),
      config({
        tools: {
          extra: { name: 'extra', type: 'function', parameters: { type: 'object', properties: {} } },
          missing: { name: 'missing', type: 'function' },
        },
      }),
      { instructions: undefined, toolHandlers: { extra: () => 'x' }, warnOnce },
    );
    expect(changes.tools?.map((t) => t.name)).toEqual(['extra']);
    expect(warnOnce).toHaveBeenCalledTimes(1);
  });

  it('leaves the code tools unchanged when the variation has no tools', () => {
    expect(mapVariationOntoAgent(codeAgent(), config(), { instructions: undefined }).tools).toBeUndefined();
  });

  it('never applies outputFormat', () => {
    const changes = mapVariationOntoAgent(codeAgent(), config({ outputFormat: { type: 'object' } }), {
      instructions: undefined,
    });
    expect(changes).not.toHaveProperty('outputType');
  });

  it('refuses a provider the Agents SDK cannot reach', () => {
    expect(() =>
      mapVariationOntoAgent(codeAgent(), config({ provider: { name: 'Anthropic' } }), { instructions: undefined }),
    ).toThrow(/not reachable/);
  });

  it('gives the same agent as the handler built with agent, for the same config and code agent', async () => {
    const served = variation('candidate', {
      instructions: 'Served prompt.',
      tools: {
        lookup: {
          name: 'lookup',
          type: 'function',
          description: 'Served description',
          parameters: { type: 'object', properties: { q: { type: 'string' } } },
        },
      },
    });
    await serve(served);
    const agent = codeAgent();
    const resolved = await resolveOpenAIAgent(agent, ARGS);
    expect(resolved).not.toBe(agent);

    let built: Agent | undefined;
    const spy = vi.spyOn(Runner.prototype, 'run').mockImplementation(async function (this: Runner, a: unknown) {
      built = a as Agent;
      return { finalOutput: 'x', state: { usage: usage() } } as never;
    });
    const handler = createOpenAIAgentsHandler({ agent });
    await handler(served as never, 'hi', {}, {});
    spy.mockRestore();

    expect(built?.instructions).toBe(resolved.instructions);
    expect(built?.model).toBe('gpt-4.1');
    expect(built?.modelSettings).toEqual(resolved.modelSettings);
    expect(built?.tools.map((t) => [t.name, (t as typeof lookup).description])).toEqual(
      resolved.tools.map((t) => [t.name, (t as typeof lookup).description]),
    );
  });
});

// ─── graphs ───────────────────────────────────────────────────────────────────

describe('toOpenAIAgents with code agents', () => {
  const graphNode = (variationKey: string) =>
    ({
      key: 'root',
      config: { model: { name: 'gpt-4.1' }, provider: { name: 'OpenAI' }, instructions: 'Graph prompt.' },
      meta: { variationKey, version: 1 },
      edges: [],
      isTerminal: true,
    }) as never;
  const graph = (variationKey: string) => {
    const node = graphNode(variationKey);
    return {
      key: 'g',
      enabled: true,
      root: node,
      getNode: (k: string) => (k === 'root' ? node : undefined),
      reverseTraverse: async (fn: (n: unknown, ctx: Record<string, unknown>) => Promise<void>) => fn(node, {}),
    } as never;
  };

  it('runs the code agent content when its linked variation is served', async () => {
    script.push(() => text('graph done'));
    const result = await toOpenAIAgents(Promise.resolve(graph('code')), {
      agents: { root: codeAgent() },
      linkedVariations: { root: 'code' },
    }).invoke('hi');
    expect(result.response).toBe('graph done');
    expect(requests[0].systemInstructions).toBe(CODE_PROMPT);
    expect(requests[0].tools.map((t) => (t as { name: string }).name)).toEqual(['lookup']);
  });

  it('maps the served variation onto the code agent otherwise', async () => {
    script.push(() => text('graph done'));
    await toOpenAIAgents(Promise.resolve(graph('candidate')), {
      agents: { root: codeAgent() },
      linkedVariations: { root: 'code' },
    }).invoke('hi');
    expect(requests[0].systemInstructions).toBe('Graph prompt.');
  });

  it('warns once that a code agent custom Handoff objects are replaced by the graph edges', async () => {
    const agent = new Agent({ name: 'a', instructions: 'x', handoffs: [handoff(new Agent({ name: 'b' }))] });
    script.push(
      () => text('done'),
      () => text('done'),
    );
    for (let i = 0; i < 2; i++) {
      await toOpenAIAgents(Promise.resolve(graph('code')), {
        agents: { root: agent },
        linkedVariations: { root: 'code' },
      }).invoke('hi');
    }
    expect(codeLogs('warn').filter((c) => String(c[0]).includes('Handoff'))).toHaveLength(1);
    expect(requests[0].handoffs).toEqual([]);
  });

  it('builds a node with no entry in agents from the graph, as before', async () => {
    script.push(() => text('graph done'));
    const result = await toOpenAIAgents(Promise.resolve(graph('code')), {
      agents: { elsewhere: codeAgent() },
      linkedVariations: { elsewhere: 'code' },
    }).invoke('hi');
    expect(result.response).toBe('graph done');
    expect(requests[0].systemInstructions).toBe('Graph prompt.');
    expect(requests[0].tools).toEqual([]);
  });

  it('runs nothing for a disabled graph, even with code agents set', async () => {
    const disabled = { ...(graph('code') as object), enabled: false } as never;
    await expect(
      toOpenAIAgents(Promise.resolve(disabled), {
        agents: { root: codeAgent() },
        linkedVariations: { root: 'code' },
      }).invoke('hi'),
    ).rejects.toThrow('is disabled');
    expect(requests).toEqual([]);
  });

  it('requires a linked variation for each code agent', () => {
    expect(() => toOpenAIAgents(Promise.resolve(graph('code')), { agents: { root: codeAgent() } })).toThrow(TypeError);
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
  ])('runs the code content when managedInCode is %s', async (_, managedInCode) => {
    await serve(linkedWith(managedInCode));
    const copy = await resolveOpenAIAgent(codeAgent(), ARGS);
    expect(copy.instructions).toBe(CODE_PROMPT);
  });

  it('maps LaunchDarkly content onto a copy, tracked under the linked variation, when managedInCode is false', async () => {
    await serve(linkedWith(false));
    const agent = codeAgent();
    const copy = await resolveOpenAIAgent(agent, ARGS);
    expect(copy).not.toBe(agent);
    expect(copy.instructions).toBe('LaunchDarkly content.');
    expect(agent.instructions).toBe(CODE_PROMPT);
    script.push(() => text('done'));
    await run(copy, 'hi');
    expect(events(client)[0][1]).toMatchObject({ variationKey: 'code', version: 2 });
    expect(roots()[0].attributes['launchdarkly.code.drift']).toBeUndefined();
  });

  it('returns the code agent, untracked, when LaunchDarkly content cannot run on it', async () => {
    await serve(linkedWith(false, { provider: { name: 'Anthropic' } }));
    const agent = codeAgent();
    expect(await resolveOpenAIAgent(agent, ARGS)).toBe(agent);
    expect(codeLogs('warn')).toHaveLength(1);
    script.push(() => text('done'));
    await run(agent, 'hi');
    expect(events(client)).toEqual([]);
  });

  it('runs LaunchDarkly content on a graph node whose linked variation is not code-owned', async () => {
    const node = {
      key: 'root',
      config: { model: { name: 'gpt-4.1' }, provider: { name: 'OpenAI' }, instructions: 'Graph prompt.' },
      meta: { variationKey: 'code', version: 1, managedInCode: false },
      edges: [],
      isTerminal: true,
    } as never;
    const def = {
      key: 'g',
      enabled: true,
      root: node,
      getNode: () => node,
      reverseTraverse: async (fn: (n: unknown, ctx: Record<string, unknown>) => Promise<void>) => fn(node, {}),
    } as never;
    script.push(() => text('graph done'));
    await toOpenAIAgents(Promise.resolve(def), {
      agents: { root: codeAgent() },
      linkedVariations: { root: 'code' },
    }).invoke('hi');
    expect(requests[0].systemInstructions).toBe('Graph prompt.');
  });
});

describe("the Runner's own model provider", () => {
  const providerAnswering = (answer: string, asked: string[]): ModelProvider => ({
    getModel: async (name?: string) => {
      asked.push(name ?? '');
      return {
        getResponse: async () => text(answer),
        getStreamedResponse: async function* () {
          yield* [];
        },
      } as unknown as Model;
    },
  });

  it("still serves a code-owned linked agent's string model when the app gives resolve no provider", async () => {
    await serve(variation('code'));
    const asked: string[] = [];
    const appProvider = providerAnswering('from the app provider', asked);
    const copy = await resolveOpenAIAgent(
      new Agent({ name: 'code-agent', instructions: CODE_PROMPT, model: 'gpt-4o' }),
      ARGS,
    );
    script.push(() => text('from the default provider'));

    const result = await new Runner({ modelProvider: appProvider }).run(copy, 'hi');

    expect(asked, "the Runner's provider was never asked for the agent's model").toEqual(['gpt-4o']);
    expect(result.finalOutput).toBe('from the app provider');
    await waitForCodeRunsForTesting();
    expect(names(client)).toContain('$ld:ai:generation:success');
  });

  it("serves another variation's string model through the Runner that runs the copy, each Runner its own", async () => {
    await serve(variation('candidate'));
    const askedA: string[] = [];
    const askedB: string[] = [];
    const copy = await resolveOpenAIAgent(codeAgent(), ARGS);
    const a = await new Runner({ modelProvider: providerAnswering('from A', askedA) }).run(copy, 'hi');
    const b = await new Runner({ modelProvider: providerAnswering('from B', askedB) }).run(copy, 'hi');
    expect([a.finalOutput, b.finalOutput]).toEqual(['from A', 'from B']);
    expect(askedA).toEqual(['gpt-4.1']);
    expect(askedB).toEqual(['gpt-4.1']);
  });

  it("uses the modelProvider passed to resolve over the Runner's", async () => {
    await serve(variation('code'));
    const askedRunner: string[] = [];
    const askedResolve: string[] = [];
    const copy = await resolveOpenAIAgent(codeAgent(), {
      ...ARGS,
      modelProvider: providerAnswering('from resolve', askedResolve),
    });
    const result = await new Runner({ modelProvider: providerAnswering('from the runner', askedRunner) }).run(
      copy,
      'hi',
    );
    expect(result.finalOutput).toBe('from resolve');
    expect(askedResolve).toEqual(['gpt-4o']);
    expect(askedRunner).toEqual([]);
  });
});

describe('an empty tools map', () => {
  it('selects none of the code function tools, as it gives a config() agent none', async () => {
    const values: Record<string, unknown> = { 'agent-key': variation('candidate', { tools: {} }) };
    client = makeClient(values);
    await initClient(client);
    const copy = await resolveOpenAIAgent(codeAgent(), ARGS);
    expect(copy.tools).toEqual([]);
    values['agent-key'] = variation('candidate');
    const kept = await resolveOpenAIAgent(codeAgent(), ARGS);
    expect(kept.tools.map((t) => t.name)).toEqual(['lookup']);
  });
});

describe('a run the Runner rejects with an abort it reports only as text', () => {
  it('ends the run as cancelled, from the AbortError name in the Runner report', async () => {
    await serve(variation('code'));
    const copy = await resolveOpenAIAgent(codeAgent(), ARGS);
    const abort = Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
    // A hook of the Runner's own loop, outside any model call the copy's wrapper sees.
    const callModelInputFilter = () => {
      throw abort;
    };
    await expect(new Runner({ callModelInputFilter }).run(copy, 'hi')).rejects.toThrow();
    await waitForCodeRunsForTesting();
    expect(names(client)).toContain('$ld:ai:generation:error');
    expect(roots()[0].attributes['error.type']).toBe('cancelled');
  });
});

describe('a cancelled run with a tool still open', () => {
  it('ends a tool that stops on the cancellation, and the run, as cancelled, not tool_error', async () => {
    await serve(variation('code'));
    const abort = Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
    const stopping = tool({
      name: 'lookup',
      description: 'Look up a fact',
      parameters: z.object({ q: z.string() }),
      // No error function: the tool's error rejects the run instead of going back to the model.
      errorFunction: null,
      execute: async () => {
        throw abort;
      },
    });
    const copy = await resolveOpenAIAgent(
      new Agent({ name: 'code-agent', instructions: CODE_PROMPT, model: 'gpt-4o', tools: [stopping] }),
      ARGS,
    );
    script.push(() => call('lookup', '{"q":"x"}'));
    await expect(run(copy, 'hi')).rejects.toThrow();
    await waitForCodeRunsForTesting();
    const toolSpan = spans().find((s) => s.name.startsWith('execute_tool'));
    expect(toolSpan?.attributes['error.type']).toBe('cancelled');
    expect(roots()[0].attributes['error.type']).toBe('cancelled');
  });

  it('ends a tool still running when the run is aborted as cancelled', async () => {
    await serve(variation('code'));
    const hanging = tool({
      name: 'lookup',
      description: 'Look up a fact',
      parameters: z.object({ q: z.string() }),
      execute: () => new Promise<string>(() => {}),
    });
    const copy = await resolveOpenAIAgent(
      new Agent({ name: 'code-agent', instructions: CODE_PROMPT, model: 'gpt-4o', tools: [hanging] }),
      ARGS,
    );
    const controller = new AbortController();
    script.push(() => call('lookup', '{"q":"x"}'));
    const running = run(copy, 'hi', { signal: controller.signal });
    await new Promise((r) => setTimeout(r, 30));
    controller.abort();
    await new Promise((r) => setTimeout(r, 5));
    await waitForCodeRunsForTesting();
    // The Runner is still waiting on the tool, but the app cancelled the run: it ends now.
    expect(names(client)).toContain('$ld:ai:generation:error');
    expect(roots()[0].attributes['error.type']).toBe('cancelled');
    const toolSpan = spans().find((s) => s.name.startsWith('execute_tool'));
    expect(toolSpan?.attributes['error.type']).toBe('cancelled');
    void running.catch(() => {});
  });
});

describe('deferred shadows with no app handlers', () => {
  it("hands a shadow the package's own handler cannot run to onShadowTask, for the app to run later", async () => {
    await serve({
      ...variation('code'),
      shadowConfiguration: {
        shadows: { fallthrough: [{ id: 's1', variationKey: 'b', samplingRate: 1, endsAt: Date.now() + 3_600_000 }] },
        variations: { b: variation('b', { provider: { name: 'ShadowProvider' } }) },
      },
    });
    const tasks: ShadowTask[] = [];
    const copy = await resolveOpenAIAgent(codeAgent(), {
      ...ARGS,
      skipShadows: true,
      onShadowTask: (t) => tasks.push(t),
    });
    script.push(() => text('answer'));
    await run(copy, 'hi');
    await waitForCodeRunsForTesting();
    await new Promise((r) => setTimeout(r, 10));
    expect(tasks.map((t) => t.shadowRequestId)).toEqual(['s1']);
  });
});
