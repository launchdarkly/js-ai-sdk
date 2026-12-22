/**
 * Shallow-mock tests for toLangGraph that use the REAL @langchain/langgraph package.
 *
 * These mirror the Python test_workflow_state_annotations_resolve test and guard the
 * TypeScript side against regressions in the StateAnnotation.Root({ reducer: addMessages })
 * wiring.  The primary safety net is that `addMessages` is referenced at module load time
 * (not lazily inside a function) so the Annotation.Root(...) call succeeds immediately.
 *
 * This file intentionally does NOT vi.mock('@langchain/langgraph') so the real StateGraph,
 * Annotation, and addMessages are exercised.  Only infrastructure mocks (LD client, OTel)
 * and the LLM are substituted.
 */

import {
  AIMessage,
  AIMessageChunk,
  type BaseMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
  ToolMessageChunk,
} from '@langchain/core/messages';
import { getClient } from '@launchdarkly/ai-server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ─── Infrastructure mocks (not the code under test) ──────────────────────────

// The default model classes, for the mixed-provider test. Each one records its constructor
// arguments and returns the scripted model queued for its class. The other tests pass a
// modelFactory, so they never build one.
const providerModels = vi.hoisted(() => {
  const queued: Record<string, unknown[]> = { anthropic: [], bedrock: [], gemini: [], openai: [] };
  const built: Array<{ cls: string; args: Record<string, unknown> }> = [];
  const make = (cls: string) =>
    // biome-ignore lint/complexity/useArrowFunction: the handler builds the model with `new`, so this must be constructible
    vi.fn().mockImplementation(function (args: Record<string, unknown>) {
      built.push({ cls, args });
      return queued[cls].shift();
    });
  return {
    queued,
    built,
    ChatAnthropic: make('anthropic'),
    ChatBedrockConverse: make('bedrock'),
    ChatGoogleGenerativeAI: make('gemini'),
    ChatOpenAI: make('openai'),
  };
});

vi.mock('@langchain/anthropic', () => ({ ChatAnthropic: providerModels.ChatAnthropic }));
vi.mock('@langchain/aws', () => ({ ChatBedrockConverse: providerModels.ChatBedrockConverse }));
vi.mock('@langchain/google-genai', () => ({ ChatGoogleGenerativeAI: providerModels.ChatGoogleGenerativeAI }));
vi.mock('@langchain/openai', () => ({ ChatOpenAI: providerModels.ChatOpenAI }));

vi.mock('@launchdarkly/ai-server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@launchdarkly/ai-server')>();
  return {
    ...actual,
    getClient: vi.fn().mockReturnValue({ track: vi.fn() }),
  };
});

vi.mock('@opentelemetry/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@opentelemetry/api')>();
  return {
    ...actual,
    trace: {
      ...actual.trace,
      getTracer: vi.fn().mockReturnValue({
        startActiveSpan: vi.fn().mockImplementation((_name: string, fn: Function) =>
          fn({
            setAttribute: vi.fn(),
            addEvent: vi.fn(),
            setStatus: vi.fn(),
            end: vi.fn(),
            recordException: vi.fn(),
          }),
        ),
      }),
    },
  };
});

import { toLangGraph, toNeutralHistory } from '../native-graph.js';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeSingleNodeDef() {
  const root = {
    key: 'root',
    config: {
      model: { name: 'gpt-4o' },
      provider: { name: 'LangChain' },
      instructions: 'be helpful',
    },
    meta: { variationKey: 'v1', version: 1 },
    isTerminal: () => true,
    edges: [],
  } as any;

  return {
    key: 'test-graph',
    enabled: true,
    root,
    edgesFrom: (_key: string) => [],
    traverse: async (fn: (node: any) => Promise<void>) => {
      await fn(root);
    },
  } as any;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('toLangGraph — StateAnnotation and addMessages resolve with real StateGraph', () => {
  it('completes without error and returns { response, usage } when using real StateGraph', async () => {
    const fakeResponse = new AIMessage({
      content: 'real graph answer',
      usage_metadata: { input_tokens: 3, output_tokens: 7, total_tokens: 10 },
    });

    // Mock only the LLM's invoke — no real network call
    const mockModel = {
      bindTools: vi.fn().mockReturnThis(),
      invoke: vi.fn().mockResolvedValue(fakeResponse),
    } as any;

    const result = await toLangGraph(Promise.resolve(makeSingleNodeDef()), {
      modelFactory: () => mockModel,
    }).invoke('hello');

    expect(result).toMatchObject({
      response: 'real graph answer',
      usage: {
        input: 3,
        output: 7,
        total: 10,
      },
    });
  });

  it('StateAnnotation.Root with real addMessages does not throw at module load', () => {
    // Importing toLangGraph already exercised this at module load time.
    // This explicit assertion documents the invariant: the module-level
    // StateAnnotation construction succeeded — if addMessages were missing or
    // lazily imported inside a function this import would have thrown.
    expect(toLangGraph).toBeTypeOf('function');
  });
});

// ─── Hand-offs through a real StateGraph (AIC-3592) ──────────────────────────

function makeHandoffDef(children: string[], routerTools?: Record<string, unknown>) {
  const makeNode = (key: string, edges: string[], tools?: Record<string, unknown>) =>
    ({
      key,
      config: {
        model: { name: 'm' },
        provider: { name: 'LangChain' },
        instructions: `you are ${key}`,
        ...(tools ? { tools } : {}),
      },
      meta: { variationKey: 'v1', version: 1 },
      isTerminal: () => edges.length === 0,
      edges: edges.map((c) => ({ key: `${key}-${c}`, sourceKey: key, targetKey: c })),
    }) as any;

  const router = makeNode('router', children, routerTools);
  const nodes = [router, ...children.map((c) => makeNode(c, []))];
  return {
    key: 'test-graph',
    enabled: true,
    root: router,
    edgesFrom: (key: string) => nodes.find((n) => n.key === key)?.edges ?? [],
    traverse: async (fn: (node: any) => Promise<void>) => {
      for (const n of nodes) await fn(n);
    },
  } as any;
}

/** One mock model per node; each invoke returns that node's next scripted reply. */
function scriptedModels(replies: Record<string, AIMessage[]>) {
  const models = Object.fromEntries(
    Object.entries(replies).map(([key, msgs]) => {
      const invoke = vi.fn();
      for (const m of msgs) invoke.mockResolvedValueOnce(m);
      const model = { invoke, bindTools: vi.fn() } as any;
      model.bindTools.mockReturnValue(model);
      return [key, model];
    }),
  );
  return { modelFactory: (node: any) => models[node.key], models };
}

/** An AI message with tool calls; each call is [name, id] or [name, id, args]. */
const toolCallMsg = (calls: [string, string, Record<string, unknown>?][], content: any = '') =>
  new AIMessage({
    content,
    tool_calls: calls.map(([name, id, args]) => ({ name, args: args ?? {}, id, type: 'tool_call' })),
  });

/** [type, content] of each message a node's model received on one call. */
function sent(model: any, call = 0): [string, unknown][] {
  return (model.invoke.mock.calls[call][0] as BaseMessage[]).map((m) => [m.getType(), m.content]);
}

/** No tool role, tool calls or non-text blocks reach a node that was handed to. */
function expectNeutral(model: any) {
  for (const m of model.invoke.mock.calls[0][0] as BaseMessage[]) {
    expect(ToolMessage.isInstance(m)).toBe(false);
    expect((m as AIMessage).tool_calls ?? []).toHaveLength(0);
    expect(typeof m.content).toBe('string');
  }
}

// Same literal as the Python tests' _REASONING, so the two rewrite tests share one input.
const REASONING = { type: 'reasoning_content', reasoning_content: { text: 'hmm' } };

function handoffSuccessCount(): number {
  const track = (getClient() as any).track as ReturnType<typeof vi.fn>;
  return track.mock.calls.filter(([evt]) => evt === '$ld:ai:graph:handoff_success').length;
}

describe('toLangGraph — hand-offs through a real StateGraph', () => {
  beforeEach(() => {
    ((getClient() as any).track as ReturnType<typeof vi.fn>).mockClear();
  });

  it('a multi-child router hands off once and is not run again', async () => {
    const { modelFactory, models } = scriptedModels({
      router: [toolCallMsg([['transfer_to_manor_butler', 'call_1']], [REASONING, { type: 'text', text: 'Routing.' }])],
      'manor.butler': [new AIMessage('the butler did it')],
      cook: [],
    });

    const result = await toLangGraph(Promise.resolve(makeHandoffDef(['manor.butler', 'cook'])), {
      modelFactory,
      context: { kind: 'user', key: 'u' },
    }).invoke('who did it?');

    expect(result.response).toBe('the butler did it');
    expect(models.router.invoke).toHaveBeenCalledTimes(1);
    expect(models.cook.invoke).not.toHaveBeenCalled();
    // A target with no tools gets the router's turn as plain text: reasoning dropped, the
    // call and its result as lines. The result text uses the raw target key; the tool name
    // uses the sanitized one.
    expect(sent(models['manor.butler'])).toEqual([
      ['system', 'you are manor.butler'],
      ['human', 'who did it?'],
      ['ai', 'Routing.\n[Tool call] transfer_to_manor_butler {}'],
      ['human', '[Tool result] transfer_to_manor_butler: Handed off to manor.butler.'],
    ]);
    expectNeutral(models['manor.butler']);
    expect(handoffSuccessCount()).toBe(1);
  });

  it('never passes parallel_tool_calls to bindTools (Bedrock Converse rejects it)', async () => {
    const { modelFactory, models } = scriptedModels({
      router: [toolCallMsg([['transfer_to_butler', 'call_1']])],
      butler: [new AIMessage('done')],
      cook: [],
    });

    await toLangGraph(Promise.resolve(makeHandoffDef(['butler', 'cook'])), { modelFactory }).invoke('hi');

    expect(models.router.bindTools).toHaveBeenCalledTimes(1);
    expect(models.router.bindTools.mock.calls[0]).toHaveLength(1);
  });

  it('runs a normal tool call and a hand-off from the same message, then hands off', async () => {
    const lookup = vi.fn().mockResolvedValue('clue');
    const { modelFactory, models } = scriptedModels({
      router: [
        toolCallMsg([
          ['lookup', 'call_a', { room: 'library' }],
          ['transfer_to_butler', 'call_b'],
        ]),
      ],
      butler: [new AIMessage('done')],
      cook: [],
    });
    const def = makeHandoffDef(['butler', 'cook'], {
      lookup: {
        description: 'look up',
        parameters: { type: 'object', properties: { room: { type: 'string' } } },
      },
    });

    const result = await toLangGraph(Promise.resolve(def), { modelFactory, toolHandlers: { lookup } }).invoke('hi');

    expect(result.response).toBe('done');
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup.mock.calls[0][0]).toEqual({ room: 'library' });
    expect(models.router.invoke).toHaveBeenCalledTimes(1);
    // Both results become one user message, in the call order.
    expect(sent(models.butler).slice(2)).toEqual([
      ['ai', '[Tool call] lookup {"room":"library"}\n[Tool call] transfer_to_butler {}'],
      ['human', '[Tool result] lookup: clue\n[Tool result] transfer_to_butler: Handed off to butler.'],
    ]);
    expectNeutral(models.butler);
  });

  it('routes only the first hand-off when one message has two', async () => {
    const { modelFactory, models } = scriptedModels({
      router: [
        toolCallMsg([
          ['transfer_to_butler', 'call_1'],
          ['transfer_to_cook', 'call_2'],
        ]),
      ],
      butler: [new AIMessage('butler answer')],
      cook: [],
    });

    const result = await toLangGraph(Promise.resolve(makeHandoffDef(['butler', 'cook'])), {
      modelFactory,
      context: { kind: 'user', key: 'u' },
    }).invoke('hi');

    expect(result.response).toBe('butler answer');
    expect(models.cook.invoke).not.toHaveBeenCalled();
    expect(sent(models.butler).at(-1)).toEqual([
      'human',
      '[Tool result] transfer_to_butler: Handed off to butler.\n' +
        '[Tool result] transfer_to_cook: Ignored: only the first transfer in a turn routes.',
    ]);
    expect(handoffSuccessCount()).toBe(1);
  });

  it('a single-child node hands off once and is not run again', async () => {
    const { modelFactory, models } = scriptedModels({
      router: [toolCallMsg([['transfer_to_butler', 'call_1']])],
      butler: [new AIMessage('the butler did it')],
    });

    const result = await toLangGraph(Promise.resolve(makeHandoffDef(['butler'])), { modelFactory }).invoke('hi');

    expect(result.response).toBe('the butler did it');
    expect(models.router.invoke).toHaveBeenCalledTimes(1);
    expect(sent(models.butler).slice(2)).toEqual([
      ['ai', '[Tool call] transfer_to_butler {}'],
      ['human', '[Tool result] transfer_to_butler: Handed off to butler.'],
    ]);
    expectNeutral(models.butler);
  });

  it.each([
    'lookup',
    'handoff',
    undefined,
  ])('preserves Nova Library keys in handoff history with tool id %s', async (id) => {
    const key = 'transfer-to-butler';
    const alias = 'transfer_to_butler_2';
    const def = makeHandoffDef(['butler'], {
      [key]: { description: 'look up', parameters: { type: 'object', properties: {} } },
    });
    def.root.config.model = { name: 'us.amazon.nova-pro-v1:0' };
    def.root.config.provider = { name: 'Bedrock' };
    const { modelFactory, models } = scriptedModels({
      router: [
        new AIMessage({ content: '', tool_calls: [{ name: alias, args: {}, id }] }),
        toolCallMsg([['transfer_to_butler', 'handoff']]),
      ],
      butler: [new AIMessage('answer')],
    });
    const lookup = vi.fn().mockResolvedValue('clue');

    const result = await toLangGraph(Promise.resolve(def), { modelFactory, toolHandlers: { [key]: lookup } }).invoke(
      'hi',
    );

    expect(result.response).toBe('answer');
    expect(lookup).toHaveBeenCalledExactlyOnceWith({});
    expect(models.router.bindTools.mock.calls[0][0].map(({ name }: { name: string }) => name)).toEqual([
      alias,
      'transfer_to_butler',
    ]);
    expect(sent(models.butler)).toContainEqual(['ai', `[Tool call] ${key} {}`]);
    expect(sent(models.butler)).toContainEqual(['human', `[Tool result] ${key}: clue`]);
    expect(sent(models.butler)).toContainEqual(['ai', '[Tool call] transfer_to_butler {}']);
    expect(sent(models.butler)).toContainEqual(['human', '[Tool result] transfer_to_butler: Handed off to butler.']);
  });

  async function boundNames(provider: string, model: string, keys: string[], offered = keys) {
    const def = makeHandoffDef(
      [],
      Object.fromEntries(keys.map((key) => [key, { description: key, parameters: { type: 'object' } }])),
    );
    def.root.config.provider = { name: provider };
    def.root.config.model = { name: model };
    const { modelFactory, models } = scriptedModels({ router: [new AIMessage('done')] });
    await toLangGraph(Promise.resolve(def), {
      modelFactory,
      toolHandlers: Object.fromEntries(offered.map((key) => [key, vi.fn()])),
    }).invoke('hi');
    return Object.fromEntries(
      models.router.bindTools.mock.calls[0][0].map(({ name, description }: { name: string; description: string }) => [
        description,
        name,
      ]),
    );
  }

  it.each([
    ['a.b', 'a-b', 'a_b'],
    ['a-b', 'a_b', 'a_b'],
    ['get.slots', 'get-slots', 'get_slots'],
  ])('does not reserve unoffered names (%s / %s)', async (offered, unoffered, alias) => {
    expect(await boundNames('Bedrock', 'amazon.nova-pro-v1:0', [offered, unoffered], [offered])).toEqual({
      [offered]: alias,
    });
  });

  it.each([
    ['amazon.nova-pro-v1:0', 'get_slots'],
    ['us.amazon.nova-pro-v1:0', 'get_slots'],
    ['eu.amazon.nova-pro-v1:0', 'get_slots'],
    ['apac.amazon.nova-pro-v1:0', 'get_slots'],
    ['global.amazon.nova-pro-v1:0', 'get_slots'],
    ['arn:aws:bedrock:us-east-1::foundation-model/amazon.nova-pro-v1:0', 'get_slots'],
    ['arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.amazon.nova-pro-v1:0', 'get_slots'],
    ['amazon.titan-text-express-v1', 'get-slots'],
    ['anthropic.claude-3-haiku-20240307-v1:0', 'get-slots'],
    ['supernova', 'get-slots'],
    ['amazon.novacustom', 'get-slots'],
  ])('binds the expected tool name for Bedrock model %s', async (model, name) => {
    expect(await boundNames('Bedrock', model, ['get-slots'])).toEqual({ 'get-slots': name });
  });

  it.each([
    { 'get-available-slots': 'get_available_slots' },
    { 'a.b.c': 'a_b_c', 'get slots': 'get_slots', '1-tool': '1_tool' },
    { 'café-lookup': 'caf__lookup', 'emoji😀x': 'emoji_x' },
    { '': 'tool' },
    { ['a'.repeat(70)]: 'a'.repeat(64), [`${'a'.repeat(70)}-x`]: `${'a'.repeat(62)}_2` },
    { 'Get-Slots': 'Get_Slots', 'get-slots': 'get_slots' },
    { 'get-slots': 'get_slots_2', get_slots: 'get_slots' },
    { 'a b': 'a_b_3', 'a-b': 'a_b_4', 'a.b': 'a_b_5', a_b: 'a_b', a_b_2: 'a_b_2' },
    { 'x.y': 'x_y_2', 'x-y': 'x_y' },
    { 'a😀': 'a__2', 'a\uFFFF': 'a_' },
  ])('binds stable Nova aliases for %j', async (expected) => {
    const keys = Object.keys(expected);
    for (const order of [keys, [...keys].reverse()]) {
      expect(await boundNames('Bedrock', 'amazon.nova-pro-v1:0', order)).toEqual(expected);
    }
  });

  it.each([
    ['Bedrock', 'amazon.nova-pro-v1:0', 'customer-support', 'get_slots', 'transfer_to_customer_support'],
    [
      'Bedrock',
      'anthropic.claude-3-haiku-20240307-v1:0',
      'customer-support',
      'get-slots',
      'transfer_to_customer-support',
    ],
    ['OpenAI', 'amazon.nova-pro-v1:0', 'customer-support', 'get-slots', 'transfer_to_customer-support'],
    ['Bedrock', 'amazon.nova-pro-v1:0', 'n😀de', 'get_slots', 'transfer_to_n_de'],
  ])('binds and routes %s model %s handoff to %s', async (provider, model, target, name, handoff) => {
    const def = makeHandoffDef([target], {
      'get-slots': { description: 'look up', parameters: { type: 'object' } },
    });
    def.root.config.provider = { name: provider };
    def.root.config.model = { name: model };
    const { modelFactory, models } = scriptedModels({
      router: [toolCallMsg([[handoff, 'handoff']])],
      [target]: [new AIMessage('answer')],
    });
    const result = await toLangGraph(Promise.resolve(def), {
      modelFactory,
      toolHandlers: { 'get-slots': vi.fn() },
    }).invoke('hi');
    expect(models.router.bindTools.mock.calls[0][0].map(({ name }: { name: string }) => name)).toEqual([name, handoff]);
    expect(result.response).toBe('answer');
    const original = target === 'n😀de' ? 'n_de' : target;
    expect(sent(models[target])).toContainEqual(['ai', `[Tool call] transfer_to_${original} {}`]);
  });

  it('reserves Nova handoff aliases before regular tools regardless of edge order', async () => {
    const long = 'x'.repeat(70);
    const targets = ['a-b', 'a_b', long, `${long}-x`];
    const prefix = `transfer_to_${'x'.repeat(52)}`;
    const expected = {
      'look up': 'transfer_to_a_b_3',
      'Transfer control to the a-b agent': 'transfer_to_a_b_2',
      'Transfer control to the a_b agent': 'transfer_to_a_b',
      [`Transfer control to the ${long} agent`]: prefix,
      [`Transfer control to the ${long}-x agent`]: `${prefix.slice(0, 62)}_2`,
    };
    for (const order of [targets, [...targets].reverse()]) {
      const def = makeHandoffDef(order, {
        transfer_to_a_b: { description: 'look up', parameters: { type: 'object' } },
      });
      def.root.config.provider = { name: 'Bedrock' };
      def.root.config.model = { name: 'amazon.nova-pro-v1:0' };
      const { modelFactory, models } = scriptedModels({ router: [new AIMessage('done')] });
      await toLangGraph(Promise.resolve(def), {
        modelFactory,
        toolHandlers: { transfer_to_a_b: vi.fn() },
      }).invoke('hi');
      expect(
        Object.fromEntries(
          models.router.bindTools.mock.calls[0][0].map(
            ({ name, description }: { name: string; description: string }) => [description, name],
          ),
        ),
      ).toEqual(expected);
    }
  });

  it("keeps a node's own tool loop native", async () => {
    // Only the history from before a node was entered is rewritten: its own tool call and
    // result reach its next model call unchanged.
    const { modelFactory, models } = scriptedModels({
      router: [toolCallMsg([['lookup', 'call_x']], [REASONING]), new AIMessage('answer')],
    });
    const def = makeHandoffDef([], {
      lookup: { description: 'look up', parameters: { type: 'object', properties: {} } },
    });

    const result = await toLangGraph(Promise.resolve(def), {
      modelFactory,
      toolHandlers: { lookup: vi.fn().mockResolvedValue('clue') },
    }).invoke('hi');

    expect(result.response).toBe('answer');
    const second = models.router.invoke.mock.calls[1][0] as BaseMessage[];
    expect(second.map((m) => m.getType())).toEqual(['system', 'human', 'ai', 'tool']);
    expect((second[2] as AIMessage).tool_calls?.[0].id).toBe('call_x');
    expect(second[2].content).toEqual([REASONING]);
    expect((second[3] as ToolMessage).tool_call_id).toBe('call_x');
  });
});

describe('toNeutralHistory', () => {
  // The rewrite rules in spec §2.x.3, on one input that hits each of them. The Python test
  // uses the same input and expects the same output.
  it('rewrites every case', () => {
    const image = [
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: { url: 'data:x' } },
    ];
    const history = [
      new SystemMessage('sys'),
      new HumanMessage({ content: image }),
      new AIMessage({
        content: [
          REASONING,
          { type: 'text', text: 'a' },
          { type: 'text', text: null },
          { type: 'text', text: 'b' },
        ] as any,
        tool_calls: [
          { name: 'first', args: { q: 'café', n: { x: [1, 2] } }, id: 'c1' },
          { name: 'second', args: {}, id: 'c2' },
        ],
      }),
      new ToolMessage({ content: 'orphan', tool_call_id: 'zz', name: 'lost' }),
      new ToolMessage({ content: [{ type: 'text', text: 'two' }], tool_call_id: 'c2' }),
      new ToolMessage({ content: 'one', tool_call_id: 'c1' }),
      new AIMessage({ content: [REASONING] as any }),
      new AIMessageChunk({ content: 'chunk', tool_calls: [{ name: 't', args: {}, id: 'c3' }] }),
      new ToolMessageChunk({ content: 'three', tool_call_id: 'c3' }),
    ];

    const out = toNeutralHistory(history);

    expect(out.map((m) => [m.getType(), m.content])).toEqual([
      ['system', 'sys'],
      ['human', image],
      ['ai', 'ab\n[Tool call] first {"q":"café","n":{"x":[1,2]}}\n[Tool call] second {}'],
      ['human', '[Tool result] first: one\n[Tool result] second: two\n[Tool result] lost: orphan'],
      ['ai', 'chunk\n[Tool call] t {}'],
      ['human', '[Tool result] t: three'],
    ]);
    for (const m of out) expect((m as AIMessage).tool_calls ?? []).toHaveLength(0);
  });
});

// ─── Per-node provider routing through a real StateGraph ─────────────────────

describe('toLangGraph — a graph that mixes providers, through a real StateGraph', () => {
  beforeEach(() => {
    providerModels.built.length = 0;
    for (const queue of Object.values(providerModels.queued)) queue.length = 0;
    // The Gemini route needs a key in the environment; the class itself is mocked.
    vi.stubEnv('GOOGLE_API_KEY', 'test-key');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('builds one model of each of the four classes, one per node, and hands off end to end', async () => {
    const scripted = (...replies: AIMessage[]) => {
      const invoke = vi.fn();
      for (const reply of replies) invoke.mockResolvedValueOnce(reply);
      const model = { invoke, bindTools: vi.fn() } as any;
      model.bindTools.mockReturnValue(model);
      return model;
    };
    const router = scripted(toolCallMsg([['transfer_to_analyst', 'call_1']], 'Routing.'));
    const analyst = scripted(new AIMessage('the analyst answered'));
    const writer = scripted();
    const researcher = scripted();
    providerModels.queued.anthropic.push(router);
    providerModels.queued.bedrock.push(analyst);
    providerModels.queued.openai.push(writer);
    providerModels.queued.gemini.push(researcher);

    const node = (key: string, provider: string, model: string, edges: string[]) =>
      ({
        key,
        config: { model: { name: model }, provider: { name: provider }, instructions: `you are ${key}` },
        meta: { variationKey: 'v1', version: 1 },
        isTerminal: () => edges.length === 0,
        edges: edges.map((target) => ({ key: `${key}-${target}`, sourceKey: key, targetKey: target })),
      }) as any;
    const nodes = [
      node('router', 'Anthropic', 'claude-sonnet-4-5', ['analyst', 'writer', 'researcher']),
      node('analyst', 'Bedrock', 'anthropic.claude-sonnet-4-5', []),
      node('writer', 'OpenAI', 'gpt-4o', []),
      node('researcher', 'Gemini', 'gemini-2.5-flash', []),
    ];
    const def = {
      key: 'test-graph',
      enabled: true,
      root: nodes[0],
      edgesFrom: (key: string) => nodes.find((n) => n.key === key)?.edges ?? [],
      traverse: async (fn: (n: any) => Promise<void>) => {
        for (const n of nodes) await fn(n);
      },
    } as any;

    const result = await toLangGraph(Promise.resolve(def), { context: { kind: 'user', key: 'u' } }).invoke('question');

    expect(result.response).toBe('the analyst answered');
    expect(providerModels.built.map(({ cls, args }) => [cls, args.model])).toEqual([
      ['anthropic', 'claude-sonnet-4-5'],
      ['bedrock', 'anthropic.claude-sonnet-4-5'],
      ['openai', 'gpt-4o'],
      ['gemini', 'gemini-2.5-flash'],
    ]);
    // The second provider gets the router's turn through the history rewrite, as plain text.
    expect(sent(analyst)).toEqual([
      ['system', 'you are analyst'],
      ['human', 'question'],
      ['ai', 'Routing.\n[Tool call] transfer_to_analyst {}'],
      ['human', '[Tool result] transfer_to_analyst: Handed off to analyst.'],
    ]);
    expectNeutral(analyst);
    expect(writer.invoke).not.toHaveBeenCalled();
    expect(researcher.invoke).not.toHaveBeenCalled();
  });
});
