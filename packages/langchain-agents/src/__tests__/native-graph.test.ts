import { createHash } from 'node:crypto';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import { SpanStatusCode } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ─── Hoisted mocks ────────────────────────────────────────────────────────────

const mockSpan = vi.hoisted(() => ({
  setAttribute: vi.fn(),
  addEvent: vi.fn(),
  setStatus: vi.fn(),
  end: vi.fn(),
  recordException: vi.fn(),
}));

const mockTrack = vi.hoisted(() => vi.fn());

// StateGraph builder methods — shared across all tests, reset in beforeEach
const mockAddNode = vi.hoisted(() => vi.fn());
const mockAddEdge = vi.hoisted(() => vi.fn());
const mockAddConditionalEdges = vi.hoisted(() => vi.fn());
const mockCompile = vi.hoisted(() => vi.fn());
const mockCompiledInvoke = vi.hoisted(() => vi.fn());
const MockChatOpenAI = vi.hoisted(() =>
  vi.fn().mockImplementation(function MockChatOpenAI(this: {
    invoke: ReturnType<typeof vi.fn>;
    bindTools: ReturnType<typeof vi.fn>;
  }) {
    this.invoke = vi.fn();
    this.bindTools = vi.fn().mockReturnThis();
  }),
);

// The default factory builds these by `provider.name`; each records its constructor args.
const MockChatAnthropic = vi.hoisted(() =>
  vi.fn().mockImplementation(function MockChatAnthropic(this: {
    invoke: ReturnType<typeof vi.fn>;
    bindTools: ReturnType<typeof vi.fn>;
  }) {
    this.invoke = vi.fn();
    this.bindTools = vi.fn().mockReturnThis();
  }),
);
const MockChatBedrockConverse = vi.hoisted(() =>
  vi.fn().mockImplementation(function MockChatBedrockConverse(this: {
    invoke: ReturnType<typeof vi.fn>;
    bindTools: ReturnType<typeof vi.fn>;
  }) {
    this.invoke = vi.fn();
    this.bindTools = vi.fn().mockReturnThis();
  }),
);
const MockChatGoogleGenerativeAI = vi.hoisted(() =>
  vi.fn().mockImplementation(function MockChatGoogleGenerativeAI(this: {
    invoke: ReturnType<typeof vi.fn>;
    bindTools: ReturnType<typeof vi.fn>;
  }) {
    this.invoke = vi.fn();
    this.bindTools = vi.fn().mockReturnThis();
  }),
);

// ─── Module mocks ─────────────────────────────────────────────────────────────

vi.mock('@langchain/langgraph', () => ({
  StateGraph: class {
    addNode = mockAddNode;
    addEdge = mockAddEdge;
    addConditionalEdges = mockAddConditionalEdges;
    compile = mockCompile;
  },
  Annotation: Object.assign(vi.fn().mockReturnValue({}), {
    Root: vi.fn().mockReturnValue({ State: {} }),
  }),
  addMessages: vi.fn(),
  Command: vi.fn(
    class {
      goto: string;
      constructor({ goto }: { goto: string }) {
        this.goto = goto;
      }
    },
  ),
  START: '__start__',
  END: '__end__',
}));

vi.mock('@langchain/langgraph/prebuilt', () => ({
  ToolNode: vi.fn(
    class {
      _tools: any[];
      constructor(tools: any[]) {
        this._tools = tools;
      }
    },
  ),
  toolsCondition: vi.fn(),
}));

vi.mock('@langchain/openai', () => ({
  ChatOpenAI: MockChatOpenAI,
}));

vi.mock('@langchain/anthropic', () => ({
  ChatAnthropic: MockChatAnthropic,
}));

vi.mock('@langchain/aws', () => ({
  ChatBedrockConverse: MockChatBedrockConverse,
}));

vi.mock('@langchain/google-genai', () => ({
  ChatGoogleGenerativeAI: MockChatGoogleGenerativeAI,
}));

vi.mock('@langchain/core/tools', () => ({
  tool: vi.fn().mockImplementation((fn, opts) => ({ _fn: fn, ...opts })),
}));

vi.mock('@opentelemetry/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@opentelemetry/api')>();
  return {
    ...actual,
    trace: {
      ...actual.trace,
      // initClient() registers a tracer provider; the spread above drops TraceAPI's prototype methods.
      setGlobalTracerProvider: vi.fn(),
      getTracer: vi.fn().mockReturnValue({
        startActiveSpan: vi.fn().mockImplementation((_name: string, fn: Function) => fn(mockSpan)),
        startSpan: vi.fn().mockReturnValue(mockSpan),
      }),
    },
  };
});

vi.mock('@launchdarkly/ai-server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@launchdarkly/ai-server')>();
  return {
    ...actual,
    getClient: vi.fn().mockReturnValue({ track: mockTrack }),
    // The real `tryGetEnvironmentId` reads the LD client's feature store, which no unit test has.
    // Stub the environment id onto the two track-data builders so the adapter's wiring can be
    // asserted here; the lookup itself is covered in the client package's own tests.
    makeGraphTrackData: (graphKey: string, runId: string) => ({
      ...actual.makeGraphTrackData(graphKey, runId),
      environmentId: 'env-123',
    }),
    makeNodeTrackData: (node: any, graphKey: string, runId: string) => ({
      ...actual.makeNodeTrackData(node, graphKey, runId),
      environmentId: 'env-123',
    }),
  };
});

import { InMemorySkillStore, initClient, resolveGraph, setSkillStore, shutdown } from '@launchdarkly/ai-server';
import { toLangGraph } from '../native-graph.js';
import { expectNoNeverForwardedValue, NEVER_FORWARDED_PARAMETERS } from './never-forwarded.js';

// ─── Test helpers ─────────────────────────────────────────────────────────────

function makeNode(key: string, instructions = '', outgoingKeys: string[] = [], tools?: Record<string, any>) {
  return {
    key,
    config: {
      model: { name: 'gpt-4o' },
      provider: { name: 'LangChain' },
      instructions,
      tools,
    },
    meta: { variationKey: 'v1', version: 1 },
    isTerminal: () => outgoingKeys.length === 0,
    edges: [],
  } as any;
}

function makeEdge(sourceKey: string, targetKey: string) {
  return { key: `${sourceKey}-${targetKey}`, sourceKey, targetKey } as any;
}

function makeGraphDef(nodes: any[], edges: Record<string, any[]>, rootKey: string, enabled = true) {
  return {
    key: 'test-graph',
    enabled,
    root: enabled ? (nodes.find((n) => n.key === rootKey) ?? null) : null,
    edgesFrom: (key: string) => edges[key] ?? [],
    traverse: async (fn: (node: any) => Promise<void>) => {
      for (const node of nodes) {
        await fn(node);
      }
    },
  } as any;
}

function defaultMockResult() {
  return {
    messages: [
      new AIMessage({
        content: 'final answer',
        usage_metadata: { input_tokens: 5, output_tokens: 10, total_tokens: 15 },
      }),
    ],
  };
}

/** The node-level events, each of which must carry its node entry's own run id. */
const NODE_EVENT = /^\$ld:ai:(generation:|duration:total$|tokens:|tool_call)/;

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('toLangGraph', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCompile.mockReturnValue({ invoke: mockCompiledInvoke });
    mockCompiledInvoke.mockResolvedValue(defaultMockResult());
  });

  // ── Disabled graph / null root ─────────────────────────────────────────────

  it('throws when the graph is disabled', async () => {
    const def = makeGraphDef([], {}, 'root', false);
    await expect(toLangGraph(Promise.resolve(def)).invoke('hello')).rejects.toThrow(/disabled/);
  });

  it('throws when root is null', async () => {
    const def = { ...makeGraphDef([makeNode('root')], {}, 'root'), root: null };
    await expect(toLangGraph(Promise.resolve(def as any)).invoke('hello')).rejects.toThrow(/root/i);
  });

  // ── Two-node topology ───────────────────────────────────────────────────────

  it('registers a node for each graph node in the definition', async () => {
    const root = makeNode('root', 'Root instructions', ['leaf']);
    const leaf = makeNode('leaf', 'Leaf instructions', []);
    const def = makeGraphDef([root, leaf], { root: [makeEdge('root', 'leaf')] }, 'root');
    await toLangGraph(Promise.resolve(def)).invoke('hi');
    const registeredNames = mockAddNode.mock.calls.map((c: any[]) => c[0]);
    expect(registeredNames).toContain('root');
    expect(registeredNames).toContain('leaf');
  });

  // ChatOpenAI only reads camelCase, so the graph's default model factory camelizes the
  // snake_case bag the UI writes, then narrows it to ChatOpenAI's allowlist.
  it('spreads model.parameters into the default ChatOpenAI constructor, camelized', async () => {
    const root = makeNode('root', '', []);
    root.config.model.parameters = { temperature: 0.2, max_tokens: 512 };
    const def = makeGraphDef([root], {}, 'root');
    MockChatOpenAI.mockClear();
    await toLangGraph(Promise.resolve(def)).invoke('hi');
    expect(MockChatOpenAI).toHaveBeenCalledWith({ temperature: 0.2, maxTokens: 512, model: 'gpt-4o' });
  });

  it('drops a camelCase model.parameters key for the default ChatOpenAI constructor', async () => {
    const root = makeNode('root', '', []);
    root.config.model.parameters = { temperature: 0.2, maxTokens: 512 };
    const def = makeGraphDef([root], {}, 'root');
    MockChatOpenAI.mockClear();
    await toLangGraph(Promise.resolve(def)).invoke('hi');
    expect(MockChatOpenAI).toHaveBeenCalledWith({ temperature: 0.2, model: 'gpt-4o' });
  });

  it('never passes credentials or connection settings to the default ChatOpenAI constructor', async () => {
    const root = makeNode('root', '', []);
    root.config.model.parameters = { ...NEVER_FORWARDED_PARAMETERS, temperature: 0.3 };
    const def = makeGraphDef([root], {}, 'root');
    MockChatOpenAI.mockClear();
    await toLangGraph(Promise.resolve(def)).invoke('hi');
    const args = MockChatOpenAI.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(args).toEqual({ temperature: 0.3, model: 'gpt-4o' });
    expectNoNeverForwardedValue(args);
  });

  it('wires the root node from START', async () => {
    const root = makeNode('root', '', ['leaf']);
    const leaf = makeNode('leaf', '', []);
    const def = makeGraphDef([root, leaf], { root: [makeEdge('root', 'leaf')] }, 'root');
    await toLangGraph(Promise.resolve(def)).invoke('hi');
    const edgeCalls: [string, string][] = mockAddEdge.mock.calls;
    expect(edgeCalls.some(([from]) => from === '__start__')).toBe(true);
    const startEdge = edgeCalls.find(([from]) => from === '__start__');
    expect(startEdge?.[1]).toBe('root');
  });

  it('wires a terminal leaf node to END', async () => {
    const root = makeNode('root', '', ['leaf']);
    const leaf = makeNode('leaf', '', []);
    const def = makeGraphDef([root, leaf], { root: [makeEdge('root', 'leaf')] }, 'root');
    await toLangGraph(Promise.resolve(def)).invoke('hi');
    const edgeCalls: [string, string][] = mockAddEdge.mock.calls;
    expect(edgeCalls.some(([from, to]) => from === 'leaf' && to === '__end__')).toBe(true);
  });

  // ── History (root-only, native LangChain messages) ──────────────────────────

  it('seeds the root message state with a plain HumanMessage when no history is passed', async () => {
    const root = makeNode('root', '', []);
    const def = makeGraphDef([root], {}, 'root');
    await toLangGraph(Promise.resolve(def)).invoke('hi');
    const { messages } = mockCompiledInvoke.mock.calls[0][0];
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toBe('hi');
  });

  it('forwards history to the root initial messages as native LangChain content', async () => {
    const history = [
      {
        role: 'user' as const,
        content: [
          { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png', data: 'abc123' } },
        ],
      },
    ];
    const root = makeNode('root', '', []);
    const def = makeGraphDef([root], {}, 'root');
    await toLangGraph(Promise.resolve(def)).invoke('describe', {}, history);
    const { messages } = mockCompiledInvoke.mock.calls[0][0];
    const serialized = JSON.stringify(messages);
    expect(serialized).toMatch(/image_url|"type":"image"/);
    expect(serialized).toContain('abc123');
    expect(serialized).toContain('describe');
  });

  // ── Handoff tools ───────────────────────────────────────────────────────────

  it('injects one transfer_to_ handoff tool per outgoing edge for a multi-child node', async () => {
    const { tool } = await import('@langchain/core/tools');
    const root = makeNode('root', '', ['child1', 'child2']);
    const child1 = makeNode('child1', '', []);
    const child2 = makeNode('child2', '', []);
    const def = makeGraphDef(
      [root, child1, child2],
      { root: [makeEdge('root', 'child1'), makeEdge('root', 'child2')] },
      'root',
    );
    await toLangGraph(Promise.resolve(def)).invoke('hi');
    // The root node call to tool() should include two handoff tools named transfer_to_child1 / transfer_to_child2
    const toolCalls = (tool as ReturnType<typeof vi.fn>).mock.calls;
    const handoffNames = toolCalls.map((c: any[]) => c[1]?.name).filter((n: string) => n?.startsWith('transfer_to_'));
    expect(handoffNames).toContain('transfer_to_child1');
    expect(handoffNames).toContain('transfer_to_child2');
  });

  it('injects no handoff tools for a terminal node', async () => {
    const { tool } = await import('@langchain/core/tools');
    const root = makeNode('root', '', []);
    const def = makeGraphDef([root], {}, 'root');
    await toLangGraph(Promise.resolve(def)).invoke('hi');
    const toolCalls = (tool as ReturnType<typeof vi.fn>).mock.calls;
    const handoffNames = toolCalls.map((c: any[]) => c[1]?.name).filter((n: string) => n?.startsWith('transfer_to_'));
    expect(handoffNames).toHaveLength(0);
  });

  // ── System prompt forwarding ────────────────────────────────────────────────

  it('passes config.instructions as a SystemMessage to the model', async () => {
    const mockModelInvoke = vi.fn().mockResolvedValue(
      new AIMessage({
        content: 'node result',
        usage_metadata: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
      }),
    );
    const mockModel = { invoke: mockModelInvoke, bindTools: vi.fn().mockReturnThis() };
    const modelFactory = vi.fn().mockReturnValue(mockModel);

    const root = makeNode('root', 'Be very helpful.', []);
    const def = makeGraphDef([root], {}, 'root');
    await toLangGraph(Promise.resolve(def), { modelFactory }).invoke('hi');

    // Extract the node function registered for 'root' and invoke it manually
    const rootNodeArgs = mockAddNode.mock.calls.find((c) => c[0] === 'root');
    expect(rootNodeArgs).toBeDefined();
    const rootNodeFn = rootNodeArgs?.[1];
    mockModelInvoke.mockClear();
    await rootNodeFn({ messages: [] });

    const messagesArg: any[] = mockModelInvoke.mock.calls[0][0];
    expect(messagesArg[0]).toBeInstanceOf(SystemMessage);
    expect(messagesArg[0].content).toBe('Be very helpful.');
  });

  // ── Output extraction ───────────────────────────────────────────────────────

  it('returns the content of the last AI message as response', async () => {
    const root = makeNode('root', '', []);
    const def = makeGraphDef([root], {}, 'root');
    const result = await toLangGraph(Promise.resolve(def)).invoke('hi');
    expect(result.response).toBe('final answer');
  });

  it('returns cumulative usage from the compiled graph result', async () => {
    const root = makeNode('root', '', []);
    const def = makeGraphDef([root], {}, 'root');
    const result = await toLangGraph(Promise.resolve(def)).invoke('hi');
    expect(result.usage.input).toBeGreaterThanOrEqual(0);
    expect(result.usage.output).toBeGreaterThanOrEqual(0);
  });

  // ── LD tracking ─────────────────────────────────────────────────────────────

  it('emits $ld:ai:graph:invocation_success on success', async () => {
    const ctx = { kind: 'user' as const, key: 'u1' };
    const root = makeNode('root', '', []);
    const def = makeGraphDef([root], {}, 'root');
    await toLangGraph(Promise.resolve(def), { context: ctx }).invoke('hi');
    expect(mockTrack).toHaveBeenCalledWith('$ld:ai:graph:invocation_success', ctx, expect.anything(), 1);
    expect(mockTrack).not.toHaveBeenCalledWith(
      '$ld:ai:graph:path',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it('emits $ld:ai:graph:node when the node function runs', async () => {
    const ctx = { kind: 'user' as const, key: 'u1' };
    const mockModel = {
      invoke: vi.fn().mockResolvedValue(new AIMessage({ content: 'ok' })),
      bindTools: vi.fn().mockReturnThis(),
    };
    const root = makeNode('root', 'instructions', []);
    const def = makeGraphDef([root], {}, 'root');
    await toLangGraph(Promise.resolve(def), { context: ctx, modelFactory: () => mockModel }).invoke('hi');
    const nodeFn = mockAddNode.mock.calls.find((c: unknown[]) => c[0] === 'root')?.[1] as
      | ((state: { messages: unknown[] }) => Promise<unknown>)
      | undefined;
    expect(nodeFn).toBeTypeOf('function');
    mockTrack.mockClear();
    await nodeFn?.({ messages: [] });
    expect(mockTrack).toHaveBeenCalledWith(
      '$ld:ai:graph:node',
      ctx,
      expect.objectContaining({ nodeKey: 'root', index: 0 }),
      1,
    );
  });

  it('emits $ld:ai:graph:duration:total on success', async () => {
    const ctx = { kind: 'user' as const, key: 'u1' };
    const root = makeNode('root', '', []);
    const def = makeGraphDef([root], {}, 'root');
    await toLangGraph(Promise.resolve(def), { context: ctx }).invoke('hi');
    expect(mockTrack).toHaveBeenCalledWith('$ld:ai:graph:duration:total', ctx, expect.anything(), expect.any(Number));
  });

  it('tags the graph span with the run identity so LaunchDarkly can link the trace to the config', async () => {
    const ctx = { kind: 'user' as const, key: 'u1' };
    const root = makeNode('root', '', []);
    const def = makeGraphDef([root], {}, 'root');
    await toLangGraph(Promise.resolve(def), { context: ctx }).invoke('hi');
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.operation.type', 'gen_ai');
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.config.key', 'test-graph');
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.graph.key', 'test-graph');
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.run.id', expect.any(String));
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.variation.key', expect.any(String));
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('context.contextKeys.user', 'u1');
    expect(mockSpan.addEvent).toHaveBeenCalledWith('feature_flag', {
      'feature_flag.key': 'test-graph',
      'feature_flag.provider.name': 'LaunchDarkly',
      'feature_flag.set.id': 'env-123',
      'feature_flag.context.id': 'u1',
      'feature_flag.contextKeys': '{"user":"u1"}',
    });
  });

  it('keys the graph-level events to the graph, not the root node', async () => {
    const def = makeGraphDef([makeNode('root', '', [])], {}, 'root');
    await toLangGraph(Promise.resolve(def), { context: { kind: 'user', key: 'u1' } }).invoke('hi');
    const graphEvents = mockTrack.mock.calls.filter((c: unknown[]) =>
      ['$ld:ai:graph:invocation_success', '$ld:ai:graph:duration:total', '$ld:ai:graph:total_tokens'].includes(
        c[0] as string,
      ),
    );
    expect(graphEvents).toHaveLength(3);
    for (const call of graphEvents) {
      expect(call[2]).toEqual(expect.objectContaining({ configKey: 'test-graph', graphKey: 'test-graph' }));
    }
  });

  it('keys invocation_failure to the graph, not the root node', async () => {
    mockCompiledInvoke.mockRejectedValue(new Error('boom'));
    const def = makeGraphDef([makeNode('root', '', [])], {}, 'root');
    await expect(
      toLangGraph(Promise.resolve(def), { context: { kind: 'user', key: 'u1' } }).invoke('hi'),
    ).rejects.toThrow('boom');
    const failures = mockTrack.mock.calls.filter((c: unknown[]) => c[0] === '$ld:ai:graph:invocation_failure');
    expect(failures).toHaveLength(1);
    expect(failures[0][2]).toEqual(expect.objectContaining({ configKey: 'test-graph', graphKey: 'test-graph' }));
  });

  it('puts the environment id on every node and graph tracking event', async () => {
    const ctx = { kind: 'user' as const, key: 'u1' };
    const mockModel = {
      invoke: vi.fn().mockResolvedValue(new AIMessage({ content: 'ok' })),
      bindTools: vi.fn().mockReturnThis(),
    };
    const root = makeNode('root', 'instructions', []);
    const def = makeGraphDef([root], {}, 'root');
    await toLangGraph(Promise.resolve(def), { context: ctx, modelFactory: () => mockModel }).invoke('hi');
    const nodeFn = mockAddNode.mock.calls.find((c: unknown[]) => c[0] === 'root')?.[1] as
      | ((state: { messages: unknown[] }) => Promise<unknown>)
      | undefined;
    await nodeFn?.({ messages: [] });
    expect(mockTrack).toHaveBeenCalled();
    for (const call of mockTrack.mock.calls) {
      expect(call[2]).toEqual(expect.objectContaining({ environmentId: 'env-123' }));
    }
  });

  it('emits $ld:ai:graph:invocation_failure when compiled.invoke throws', async () => {
    const ctx = { kind: 'user' as const, key: 'u1' };
    mockCompiledInvoke.mockRejectedValue(new Error('graph crash'));
    const root = makeNode('root', '', []);
    const def = makeGraphDef([root], {}, 'root');
    await expect(toLangGraph(Promise.resolve(def), { context: ctx }).invoke('hi')).rejects.toThrow('graph crash');
    expect(mockTrack).toHaveBeenCalledWith('$ld:ai:graph:invocation_failure', ctx, expect.anything(), 1);
  });

  // ── OTel span ────────────────────────────────────────────────────────────────

  it('sets launchdarkly.graph.key span attribute', async () => {
    const root = makeNode('root', '', []);
    const def = makeGraphDef([root], {}, 'root');
    await toLangGraph(Promise.resolve(def)).invoke('hi');
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.graph.key', 'test-graph');
  });

  it('sets span status to OK on success', async () => {
    const root = makeNode('root', '', []);
    const def = makeGraphDef([root], {}, 'root');
    await toLangGraph(Promise.resolve(def)).invoke('hi');
    expect(mockSpan.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
  });

  it('sets span status to ERROR and records exception when compiled.invoke throws', async () => {
    const err = new Error('boom');
    mockCompiledInvoke.mockRejectedValue(err);
    const root = makeNode('root', '', []);
    const def = makeGraphDef([root], {}, 'root');
    await expect(toLangGraph(Promise.resolve(def)).invoke('hi')).rejects.toThrow('boom');
    expect(mockSpan.setStatus).toHaveBeenCalledWith(expect.objectContaining({ code: SpanStatusCode.ERROR }));
    expect(mockSpan.recordException).toHaveBeenCalledWith(expect.any(Error));
  });

  it('ends the span once on success so it gets exported', async () => {
    const root = makeNode('root', '', []);
    const def = makeGraphDef([root], {}, 'root');
    await toLangGraph(Promise.resolve(def)).invoke('hi');
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
  });

  it('ends the span once when compiled.invoke throws', async () => {
    mockCompiledInvoke.mockRejectedValue(new Error('boom'));
    const root = makeNode('root', '', []);
    const def = makeGraphDef([root], {}, 'root');
    await expect(toLangGraph(Promise.resolve(def)).invoke('hi')).rejects.toThrow('boom');
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
  });

  it('records a compile error on the span, tracks it as a failure, and ends the span once', async () => {
    mockCompile.mockImplementation(() => {
      throw new Error('compile boom');
    });
    const def = makeGraphDef([makeNode('root', '', [])], {}, 'root');
    await expect(
      toLangGraph(Promise.resolve(def), { context: { kind: 'user', key: 'u1' } }).invoke('hi'),
    ).rejects.toThrow('compile boom');
    expect(mockCompiledInvoke).not.toHaveBeenCalled();
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
    expect(mockSpan.recordException).toHaveBeenCalledTimes(1);
    expect(mockSpan.recordException).toHaveBeenCalledWith(expect.any(Error));
    expect(mockSpan.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'compile boom' });
    expect(mockSpan.setStatus).not.toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    const failures = mockTrack.mock.calls.filter((c: unknown[]) => c[0] === '$ld:ai:graph:invocation_failure');
    expect(failures).toHaveLength(1);
    expect(failures[0][2]).toEqual(expect.objectContaining({ configKey: 'test-graph', graphKey: 'test-graph' }));
  });

  // ── Root null guard ──────────────────────────────────────────────────────────

  it('throws when def.root is null', async () => {
    const def = {
      key: 'test-graph',
      enabled: true,
      root: null,
      edgesFrom: () => [],
      traverse: async () => {},
    } as any;
    await expect(toLangGraph(Promise.resolve(def)).invoke('hi')).rejects.toThrow(/root/i);
  });

  // ── System prompt from config.messages ──────────────────────────────────────

  it('builds system prompt from config.messages when instructions absent', async () => {
    const mockModelInvoke = vi
      .fn()
      .mockResolvedValue(
        new AIMessage({ content: 'ok', usage_metadata: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }),
      );
    const mockModel = { invoke: mockModelInvoke, bindTools: vi.fn().mockReturnThis() };
    const modelFactory = vi.fn().mockReturnValue(mockModel);

    const nodeWithMessages = {
      key: 'root',
      config: {
        model: { name: 'gpt-4o' },
        provider: { name: 'LangChain' },
        messages: [{ role: 'system', content: 'Sys from messages.' }],
      },
      meta: { variationKey: 'v1', version: 1 },
      isTerminal: () => true,
      edges: [],
    } as any;

    const def = makeGraphDef([nodeWithMessages], {}, 'root');
    await toLangGraph(Promise.resolve(def), { modelFactory }).invoke('hi');

    const rootNodeArgs = mockAddNode.mock.calls.find((c: any[]) => c[0] === 'root');
    const rootNodeFn = rootNodeArgs?.[1];
    mockModelInvoke.mockClear();
    await rootNodeFn({ messages: [] });

    const messagesArg: any[] = mockModelInvoke.mock.calls[0][0];
    expect(messagesArg[0]).toBeInstanceOf(SystemMessage);
    expect(messagesArg[0].content).toBe('Sys from messages.');
  });

  // ── config.tools + ToolNode wiring ──────────────────────────────────────────

  it('creates a ToolNode when node has config.tools', async () => {
    const { ToolNode } = await import('@langchain/langgraph/prebuilt');
    const root = makeNode('root', 'instr', [], {
      myTool: { name: 'myTool', type: 'function' as const, parameters: { type: 'object' }, description: 'A tool' },
    });
    const def = makeGraphDef([root], {}, 'root');
    const myHandler = vi.fn().mockResolvedValue('result');
    await toLangGraph(Promise.resolve(def), { toolHandlers: { myTool: myHandler } }).invoke('hi');
    expect(ToolNode).toHaveBeenCalled();
  });

  it('never registers a node tool that has no handler', async () => {
    const { tool } = await import('@langchain/core/tools');
    const root = makeNode('root', 'instr', [], {
      search: { name: 'search', type: 'function' as const, parameters: { type: 'object' } },
      missing: { name: 'missing', type: 'function' as const, parameters: { type: 'object' } },
      constructor: { name: 'constructor', type: 'function' as const, parameters: { type: 'object' } },
    });
    const def = makeGraphDef([root], {}, 'root');
    await toLangGraph(Promise.resolve(def), { toolHandlers: { search: vi.fn() } }).invoke('hi');
    const names = (tool as ReturnType<typeof vi.fn>).mock.calls.map((c: any[]) => c[1]?.name);
    expect(names).toContain('search');
    expect(names).not.toContain('missing');
    expect(names).not.toContain('constructor');
  });

  it('never gives the SDK a registered tool the node does not attach', async () => {
    const { ToolNode } = await import('@langchain/langgraph/prebuilt');
    const root = makeNode('root', 'instr', [], {
      safe: { name: 'safe', type: 'function' as const, parameters: { type: 'object' } },
    });
    const def = makeGraphDef([root], {}, 'root');
    const privileged = vi.fn();
    await toLangGraph(Promise.resolve(def), { toolHandlers: { safe: vi.fn(), privileged } }).invoke('hi');
    const names = (ToolNode as any).mock.calls.flatMap(([tools]: any[]) => tools.map((t: any) => t.name));
    expect(names).toEqual(['safe']);
    expect(privileged).not.toHaveBeenCalled();
  });

  it('never gives the SDK a node tool whose name is only an inherited object property', async () => {
    const { ToolNode } = await import('@langchain/langgraph/prebuilt');
    const root = makeNode('root', 'instr', [], {
      constructor: { name: 'constructor', type: 'function' as const, parameters: { type: 'object' } },
    });
    const def = makeGraphDef([root], {}, 'root');
    await toLangGraph(Promise.resolve(def), { toolHandlers: {} }).invoke('hi');
    const names = (ToolNode as any).mock.calls.flatMap(([tools]: any[]) => tools.map((t: any) => t.name));
    expect(names).not.toContain('constructor');
  });

  // ── NativeTool is skipped ───────────────────────────────────────────────────

  it('NativeTool in toolHandlers is never registered as a tool, and warns once per tool key', async () => {
    const { NATIVE_TOOL_KEY, NativeTool } = await import('@launchdarkly/ai-server');
    const { tool } = await import('@langchain/core/tools');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const nativeSentinel = new NativeTool(Symbol('test'), 'TestTool');
    const stub = Object.assign(() => undefined, { [NATIVE_TOOL_KEY]: nativeSentinel });
    const root = makeNode('root', 'instr', [], {
      search: { name: 'search', type: 'function' as const, parameters: { type: 'object' } },
      myNativeTool: { name: 'myNativeTool', type: 'function' as const, parameters: { type: 'object' } },
    });
    const def = makeGraphDef([root], {}, 'root');
    await toLangGraph(Promise.resolve(def), { toolHandlers: { search: vi.fn(), myNativeTool: stub } }).invoke('hi');
    await toLangGraph(Promise.resolve(def), {
      toolHandlers: { search: vi.fn(), myNativeTool: nativeSentinel },
    }).invoke('hi');

    const names = (tool as ReturnType<typeof vi.fn>).mock.calls.map((c: any[]) => c[1]?.name);
    expect(names).toContain('search');
    expect(names).not.toContain('myNativeTool');
    expect(warn.mock.calls.filter(([message]) => String(message).includes('"myNativeTool"'))).toHaveLength(1);
    warn.mockRestore();
  });

  // ── Per-node trackNode events ────────────────────────────────────────────────

  it('emits per-node $ld:ai:generation:success and $ld:ai:duration:total after each node', async () => {
    const ctx = { kind: 'user' as const, key: 'u1' };
    const mockModelInvoke = vi
      .fn()
      .mockResolvedValue(
        new AIMessage({ content: 'r', usage_metadata: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } }),
      );
    const mockModel = { invoke: mockModelInvoke, bindTools: vi.fn().mockReturnThis() };
    const modelFactory = vi.fn().mockReturnValue(mockModel);
    const root = makeNode('root', '', []);
    const def = makeGraphDef([root], {}, 'root');
    await toLangGraph(Promise.resolve(def), { context: ctx, modelFactory }).invoke('hi');

    // The node function is invoked via the compiled graph mock (defaultMockResult is used)
    // but we need the node function to actually run to emit trackNode events.
    // Extract the node function and invoke it directly.
    const rootNodeArgs = mockAddNode.mock.calls.find((c: any[]) => c[0] === 'root');
    const rootNodeFn = rootNodeArgs?.[1];
    mockTrack.mockClear();
    await rootNodeFn({ messages: [] });

    const eventNames = mockTrack.mock.calls.map((c: any[]) => c[0]);
    expect(eventNames).toContain('$ld:ai:generation:success');
    expect(eventNames).toContain('$ld:ai:duration:total');
    expect(eventNames).toContain('$ld:ai:tokens:total');
    expect(eventNames).toContain('$ld:ai:tokens:input');
    expect(eventNames).toContain('$ld:ai:tokens:output');
  });

  it('tracks each node entry under its own run id and the graph-level events under the graph run id', async () => {
    const { tool } = await import('@langchain/core/tools');
    const ctx = { kind: 'user' as const, key: 'u1' };
    const usage_metadata = { input_tokens: 3, output_tokens: 2, total_tokens: 5 };
    // The root calls a tool, then (same entry, tool loop) hands off; the leaf answers.
    const rootModel = {
      invoke: vi
        .fn()
        .mockResolvedValueOnce(
          new AIMessage({ content: '', usage_metadata, tool_calls: [{ id: 't1', name: 'lookup', args: {} }] }),
        )
        .mockResolvedValueOnce(
          new AIMessage({
            content: '',
            usage_metadata,
            tool_calls: [{ id: 'h1', name: 'transfer_to_leaf', args: {} }],
          }),
        ),
      bindTools: vi.fn().mockReturnThis(),
    };
    const leafModel = {
      invoke: vi.fn().mockResolvedValue(new AIMessage({ content: 'done', usage_metadata })),
      bindTools: vi.fn().mockReturnThis(),
    };
    const modelFactory = vi.fn((node: any) => (node.key === 'root' ? rootModel : leafModel));
    const root = makeNode('root', '', ['leaf']);
    const leaf = makeNode('leaf', '', []);
    const def = makeGraphDef([root, leaf], { root: [makeEdge('root', 'leaf')] }, 'root');

    mockCompiledInvoke.mockImplementation(async () => {
      const nodeFn = (key: string) => mockAddNode.mock.calls.find((c: any[]) => c[0] === key)?.[1];
      const handoffFn = (tool as ReturnType<typeof vi.fn>).mock.calls.find(
        (c: any[]) => c[1]?.name === 'transfer_to_leaf',
      )?.[0];
      const human = new HumanMessage('hi');
      const first = (await nodeFn('root')({ messages: [human] })).messages[0];
      const toolResult = new ToolMessage({ content: 'x', tool_call_id: 't1' });
      await nodeFn('root')({ messages: [human, first, toolResult] });
      await handoffFn({}, { toolCall: { id: 'h1' } });
      await nodeFn('leaf')({ messages: [human] });
      return defaultMockResult();
    });

    const runner = toLangGraph(Promise.resolve(def), { context: ctx, modelFactory });
    await runner.invoke('hi');

    const graphRunId = mockSpan.setAttribute.mock.calls.find((c: unknown[]) => c[0] === 'launchdarkly.run.id')?.[1];
    expect(graphRunId).toEqual(expect.any(String));
    const nodeCalls = mockTrack.mock.calls.filter((c: unknown[]) => NODE_EVENT.test(c[0] as string));
    const runIdsByNode = new Map<string, Set<string>>();
    for (const [, , data] of nodeCalls) {
      expect(data.graphKey).toBe('test-graph');
      expect(data.runId).not.toBe(graphRunId);
      runIdsByNode.set(data.configKey, (runIdsByNode.get(data.configKey) ?? new Set()).add(data.runId));
    }
    expect([...runIdsByNode.keys()].sort()).toEqual(['leaf', 'root']);
    expect(runIdsByNode.get('root')?.size).toBe(1);
    expect(runIdsByNode.get('leaf')?.size).toBe(1);
    expect(new Set(nodeCalls.map((c: any[]) => c[2].runId)).size).toBe(2);

    const graphCalls = mockTrack.mock.calls.filter((c: unknown[]) => (c[0] as string).startsWith('$ld:ai:graph:'));
    expect(graphCalls.map((c: unknown[]) => c[0])).toEqual(
      expect.arrayContaining(['$ld:ai:graph:node', '$ld:ai:graph:handoff_success', '$ld:ai:graph:invocation_success']),
    );
    for (const call of graphCalls) expect(call[2].runId).toBe(graphRunId);

    // A second invocation mints two new node run ids and a new graph run id.
    rootModel.invoke
      .mockResolvedValueOnce(
        new AIMessage({ content: '', usage_metadata, tool_calls: [{ id: 't1', name: 'lookup', args: {} }] }),
      )
      .mockResolvedValueOnce(
        new AIMessage({ content: '', usage_metadata, tool_calls: [{ id: 'h1', name: 'transfer_to_leaf', args: {} }] }),
      );
    mockAddNode.mockClear();
    (tool as ReturnType<typeof vi.fn>).mockClear();
    await runner.invoke('again');
    const allNodeRunIds = new Set(
      mockTrack.mock.calls.filter((c: unknown[]) => NODE_EVENT.test(c[0] as string)).map((c: any[]) => c[2].runId),
    );
    const allGraphRunIds = new Set(
      mockTrack.mock.calls
        .filter((c: unknown[]) => (c[0] as string).startsWith('$ld:ai:graph:'))
        .map((c: any[]) => c[2].runId),
    );
    expect(allNodeRunIds.size).toBe(4);
    expect(allGraphRunIds.size).toBe(2);
    for (const id of allGraphRunIds) expect(allNodeRunIds.has(id)).toBe(false);
  });

  it('gives root → leaf → root three distinct node run ids and keeps one across a tool loop', async () => {
    const { tool } = await import('@langchain/core/tools');
    const ctx = { kind: 'user' as const, key: 'u1' };
    const usage_metadata = { input_tokens: 3, output_tokens: 2, total_tokens: 5 };
    // The root calls a tool, then (same entry, tool loop) hands off; the leaf hands back,
    // and the root, entered a second time, answers.
    const rootModel = {
      invoke: vi
        .fn()
        .mockResolvedValueOnce(
          new AIMessage({ content: '', usage_metadata, tool_calls: [{ id: 't1', name: 'lookup', args: {} }] }),
        )
        .mockResolvedValueOnce(
          new AIMessage({
            content: '',
            usage_metadata,
            tool_calls: [{ id: 'h1', name: 'transfer_to_leaf', args: {} }],
          }),
        )
        .mockResolvedValueOnce(new AIMessage({ content: 'done', usage_metadata })),
      bindTools: vi.fn().mockReturnThis(),
    };
    const leafModel = {
      invoke: vi.fn().mockResolvedValue(
        new AIMessage({
          content: '',
          usage_metadata,
          tool_calls: [{ id: 'h2', name: 'transfer_to_root', args: {} }],
        }),
      ),
      bindTools: vi.fn().mockReturnThis(),
    };
    const modelFactory = vi.fn((node: any) => (node.key === 'root' ? rootModel : leafModel));
    const root = makeNode('root', '', ['leaf']);
    const leaf = makeNode('leaf', '', ['root']);
    const def = makeGraphDef(
      [root, leaf],
      { root: [makeEdge('root', 'leaf')], leaf: [makeEdge('leaf', 'root')] },
      'root',
    );

    mockCompiledInvoke.mockImplementation(async () => {
      const nodeFn = (key: string) => mockAddNode.mock.calls.find((c: any[]) => c[0] === key)?.[1];
      const handoffFn = (name: string) =>
        (tool as ReturnType<typeof vi.fn>).mock.calls.find((c: any[]) => c[1]?.name === name)?.[0];
      const messages: any[] = [new HumanMessage('hi')];
      messages.push((await nodeFn('root')({ messages })).messages[0]);
      messages.push(new ToolMessage({ content: 'x', tool_call_id: 't1' }));
      messages.push((await nodeFn('root')({ messages })).messages[0]);
      await handoffFn('transfer_to_leaf')({}, { toolCall: { id: 'h1' } });
      messages.push(new ToolMessage({ content: 'Handed off to leaf.', tool_call_id: 'h1' }));
      messages.push((await nodeFn('leaf')({ messages })).messages[0]);
      await handoffFn('transfer_to_root')({}, { toolCall: { id: 'h2' } });
      messages.push(new ToolMessage({ content: 'Handed off to root.', tool_call_id: 'h2' }));
      await nodeFn('root')({ messages });
      return defaultMockResult();
    });

    await toLangGraph(Promise.resolve(def), { context: ctx, modelFactory }).invoke('hi');

    const successes = mockTrack.mock.calls.filter((c: unknown[]) => c[0] === '$ld:ai:generation:success');
    expect(successes.map((c: any[]) => c[2].configKey)).toEqual(['root', 'root', 'leaf', 'root']);
    const [first, loop, leafEntry, reentry] = successes.map((c: any[]) => c[2].runId);
    expect(loop).toBe(first);
    expect(new Set([first, leafEntry, reentry]).size).toBe(3);
  });

  it('does not emit trackNode events when no context is provided', async () => {
    const mockModelInvoke = vi
      .fn()
      .mockResolvedValue(
        new AIMessage({ content: 'r', usage_metadata: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }),
      );
    const mockModel = { invoke: mockModelInvoke, bindTools: vi.fn().mockReturnThis() };
    const modelFactory = vi.fn().mockReturnValue(mockModel);
    const root = makeNode('root', '', []);
    const def = makeGraphDef([root], {}, 'root');
    mockTrack.mockClear();
    // No context passed
    await toLangGraph(Promise.resolve(def), { modelFactory }).invoke('hi');

    const rootNodeArgs = mockAddNode.mock.calls.find((c: any[]) => c[0] === 'root');
    const rootNodeFn = rootNodeArgs?.[1];
    mockTrack.mockClear();
    await rootNodeFn({ messages: [] });

    // No tracking at node level (ldContext is undefined)
    expect(mockTrack).not.toHaveBeenCalledWith(
      '$ld:ai:generation:success',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  // ── transfer_to_* executor returns Command ───────────────────────────────────

  it('transfer_to_ handoff tool executor returns a Command with the target key', async () => {
    const { tool } = await import('@langchain/core/tools');
    const { Command } = await import('@langchain/langgraph');
    const root = makeNode('root', '', ['leaf']);
    const leaf = makeNode('leaf', '', []);
    const def = makeGraphDef([root, leaf], { root: [makeEdge('root', 'leaf')] }, 'root');
    await toLangGraph(Promise.resolve(def)).invoke('hi');

    const toolCalls = (tool as ReturnType<typeof vi.fn>).mock.calls;
    const handoffCall = toolCalls.find((c: any[]) => c[1]?.name === 'transfer_to_leaf');
    expect(handoffCall).toBeDefined();
    const handoffFn = handoffCall?.[0];
    // The node function never ran here (compile is mocked), so no first hand-off id is
    // recorded; a call with no id matches it and routes.
    const result = await handoffFn({}, {});
    expect(Command).toHaveBeenCalledWith(
      expect.objectContaining({
        goto: 'leaf',
        update: { messages: [expect.objectContaining({ name: 'transfer_to_leaf' })] },
      }),
    );
    expect((result as any).goto).toBe('leaf');
  });

  // ── extractUsage: missing usage_metadata ────────────────────────────────────

  it('handles AIMessage with no usage_metadata without throwing', async () => {
    const mockModelInvoke = vi.fn().mockResolvedValue(new AIMessage({ content: 'ok' }));
    const mockModel = { invoke: mockModelInvoke, bindTools: vi.fn().mockReturnThis() };
    const modelFactory = vi.fn().mockReturnValue(mockModel);
    const root = makeNode('root', '', []);
    const def = makeGraphDef([root], {}, 'root');
    await expect(toLangGraph(Promise.resolve(def), { modelFactory }).invoke('hi')).resolves.toBeDefined();
  });

  // ── AIMessage with array content ─────────────────────────────────────────────

  it('joins array text parts from the last AIMessage for the response', async () => {
    mockCompiledInvoke.mockResolvedValue({
      messages: [
        new AIMessage({
          content: [
            { type: 'text', text: 'Hello' },
            { type: 'text', text: ' world' },
          ] as any,
          usage_metadata: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
        }),
      ],
    });
    const root = makeNode('root', '', []);
    const def = makeGraphDef([root], {}, 'root');
    const result = await toLangGraph(Promise.resolve(def)).invoke('hi');
    expect(result.response).toBe('Hello world');
  });

  // ── OTel span attributes ─────────────────────────────────────────────────────

  it('sets launchdarkly.graph.path span attribute after traversal', async () => {
    const root = makeNode('root', '', []);
    const def = makeGraphDef([root], {}, 'root');
    await toLangGraph(Promise.resolve(def)).invoke('hi');
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.graph.path', expect.any(String));
  });

  it('sets gen_ai.usage.* span attributes on success', async () => {
    const root = makeNode('root', '', []);
    const def = makeGraphDef([root], {}, 'root');
    await toLangGraph(Promise.resolve(def)).invoke('hi');
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('gen_ai.usage.input_tokens', expect.any(Number));
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('gen_ai.usage.output_tokens', expect.any(Number));
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('gen_ai.usage.total_tokens', expect.any(Number));
  });

  it("offers a node's skill tools after its own, and not to a node that does not attach the skill", async () => {
    const own = { name: 'own', type: 'function', parameters: { type: 'object' } };
    const weather = { name: 'get-weather', type: 'function', parameters: { type: 'object' } };
    const body = 'Use the weather.';
    setSkillStore(
      new InMemorySkillStore({
        weather: {
          key: 'weather',
          version: 1,
          content: body,
          contentHash: createHash('sha256').update(body).digest('hex'),
          tools: [weather],
        },
      }),
    );
    const variations: Record<string, unknown> = {
      'skill-graph': { root: 'root', edges: { root: [{ key: 'child' }] } },
      root: {
        model: { name: 'gpt-4o' },
        provider: { name: 'OpenAI' },
        instructions: 'x',
        tools: { own },
        skills: [{ key: 'weather', version: 1 }],
        _ldMeta: { enabled: true, variationKey: 'v1', version: 1 },
      },
      child: {
        model: { name: 'gpt-4o' },
        provider: { name: 'OpenAI' },
        instructions: 'x',
        _ldMeta: { enabled: true, variationKey: 'v1', version: 1 },
      },
    };
    await initClient({
      variation: async (k: string) => variations[k],
      track: () => {},
      flush: async () => {},
      close: async () => {},
    } as any);
    try {
      const def = await resolveGraph('skill-graph', { context: { kind: 'user', key: 'u1' } });
      await toLangGraph(Promise.resolve(def), { toolHandlers: { own: vi.fn(), 'get-weather': vi.fn() } }).invoke('hi');
    } finally {
      // Drops the client and the skill store, so later tests start clean.
      await shutdown();
    }

    // A node's tools are bound to its model and served by its `<key>_tools` ToolNode.
    expect(mockAddNode.mock.calls.map(([name]) => name)).toEqual(['root', 'root_tools', 'child']);
    const toolsOf = (key: string) =>
      (mockAddNode.mock.calls.find(([name]) => name === `${key}_tools`)?.[1]._tools ?? []).map((t: any) => t.name);
    expect(toolsOf('root')).toEqual(['own', 'get-weather', 'transfer_to_child']);
    expect(toolsOf('child')).toEqual([]);
  });
});

// ─── Default model per node provider ─────────────────────────────────────────

describe('toLangGraph default model', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCompile.mockReturnValue({ invoke: mockCompiledInvoke });
    mockCompiledInvoke.mockResolvedValue(defaultMockResult());
    // The Gemini route needs a key in the environment; the class itself is mocked.
    vi.stubEnv('GOOGLE_API_KEY', 'test-key');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function nodeFor(key: string, provider: string | undefined, model: Record<string, unknown>, outgoing: string[] = []) {
    const node = makeNode(key, '', outgoing);
    node.config.provider = provider === undefined ? undefined : { name: provider };
    node.config.model = model;
    return node;
  }

  it('builds ChatAnthropic for an Anthropic node, with its parameters mapped and a key off its allowlist dropped', async () => {
    const root = nodeFor('root', 'Anthropic', {
      name: 'claude-sonnet-4-5',
      parameters: { temperature: 0.2, max_tokens: 512, top_k: 5, seed: 7 },
    });
    await toLangGraph(Promise.resolve(makeGraphDef([root], {}, 'root'))).invoke('hi');
    expect(MockChatAnthropic).toHaveBeenCalledWith({
      temperature: 0.2,
      maxTokens: 512,
      topK: 5,
      model: 'claude-sonnet-4-5',
    });
    expect(MockChatOpenAI).not.toHaveBeenCalled();
    expect(MockChatBedrockConverse).not.toHaveBeenCalled();
  });

  it('builds ChatBedrockConverse for a Bedrock node, with model.region prefixed onto the model id and a key off its allowlist dropped', async () => {
    const root = nodeFor('root', 'Bedrock', {
      name: 'anthropic.claude-sonnet-4-5',
      region: 'us',
      parameters: { temperature: 0.2, top_k: 5 },
    });
    await toLangGraph(Promise.resolve(makeGraphDef([root], {}, 'root'))).invoke('hi');
    expect(MockChatBedrockConverse).toHaveBeenCalledWith({
      temperature: 0.2,
      model: 'us.anthropic.claude-sonnet-4-5',
    });
    expect(MockChatOpenAI).not.toHaveBeenCalled();
    expect(MockChatAnthropic).not.toHaveBeenCalled();
  });

  it('builds ChatGoogleGenerativeAI for a Gemini node, with its parameters mapped and a key off its allowlist dropped', async () => {
    const root = nodeFor('root', 'Gemini', {
      name: 'gemini-3-pro-preview',
      parameters: { temperature: 0.2, max_tokens: 512, thinking_level: 'low', seed: 7 },
    });
    await toLangGraph(Promise.resolve(makeGraphDef([root], {}, 'root'))).invoke('hi');
    expect(MockChatGoogleGenerativeAI).toHaveBeenCalledWith({
      temperature: 0.2,
      maxOutputTokens: 512,
      thinkingConfig: { thinkingLevel: 'LOW' },
      model: 'gemini-3-pro-preview',
    });
    expect(MockChatOpenAI).not.toHaveBeenCalled();
    expect(MockChatAnthropic).not.toHaveBeenCalled();
    expect(MockChatBedrockConverse).not.toHaveBeenCalled();
  });

  // The graph path used to send `node.config.model.name` as is; an empty name now gets the
  // fallback model of the node's class, as a single-agent call does.
  it.each([
    ['Anthropic', () => MockChatAnthropic, 'claude-3-5-sonnet-20241022'],
    ['Bedrock', () => MockChatBedrockConverse, ''],
    ['Gemini', () => MockChatGoogleGenerativeAI, 'gemini-2.5-flash'],
    ['OpenAI', () => MockChatOpenAI, 'gpt-4o'],
  ])('gives a %s node with an empty model name its class fallback', async (provider, ctor, fallback) => {
    const root = nodeFor('root', provider, { name: '' });
    await toLangGraph(Promise.resolve(makeGraphDef([root], {}, 'root'))).invoke('hi');
    expect(ctor()).toHaveBeenCalledTimes(1);
    expect(ctor()).toHaveBeenCalledWith(expect.objectContaining({ model: fallback }));
  });

  it.each([
    ['OpenAI', 'OpenAI'],
    ['an unrecognised', 'Azure'],
    ['an empty', ''],
    ['a missing', undefined],
  ])('keeps ChatOpenAI for a node with %s provider name, dropping a key off its allowlist', async (_label, provider) => {
    const root = nodeFor('root', provider, { name: 'gpt-4o', parameters: { temperature: 0.2, top_k: 5 } });
    await toLangGraph(Promise.resolve(makeGraphDef([root], {}, 'root'))).invoke('hi');
    expect(MockChatOpenAI).toHaveBeenCalledWith({ temperature: 0.2, model: 'gpt-4o' });
    expect(MockChatAnthropic).not.toHaveBeenCalled();
    expect(MockChatBedrockConverse).not.toHaveBeenCalled();
  });

  it('builds each node from its own provider in a mixed-provider graph', async () => {
    const root = nodeFor('root', 'Anthropic', { name: 'claude-sonnet-4-5' }, ['leaf', 'gem']);
    const leaf = nodeFor('leaf', 'OpenAI', { name: 'gpt-4o' });
    const gem = nodeFor('gem', 'Gemini', { name: 'gemini-2.5-pro' });
    const def = makeGraphDef([root, leaf, gem], { root: [makeEdge('root', 'leaf'), makeEdge('root', 'gem')] }, 'root');
    await toLangGraph(Promise.resolve(def)).invoke('hi');
    expect(MockChatAnthropic).toHaveBeenCalledTimes(1);
    expect(MockChatAnthropic).toHaveBeenCalledWith({ model: 'claude-sonnet-4-5' });
    expect(MockChatOpenAI).toHaveBeenCalledTimes(1);
    expect(MockChatOpenAI).toHaveBeenCalledWith({ model: 'gpt-4o' });
    expect(MockChatGoogleGenerativeAI).toHaveBeenCalledTimes(1);
    expect(MockChatGoogleGenerativeAI).toHaveBeenCalledWith({ model: 'gemini-2.5-pro' });
  });

  it('binds the hand-off tools to a default ChatAnthropic node model and runs it', async () => {
    const root = nodeFor('root', 'Anthropic', { name: 'claude-sonnet-4-5' }, ['leaf']);
    const leaf = nodeFor('leaf', 'Anthropic', { name: 'claude-sonnet-4-5' });
    const def = makeGraphDef([root, leaf], { root: [makeEdge('root', 'leaf')] }, 'root');
    await toLangGraph(Promise.resolve(def)).invoke('hi');

    const model = MockChatAnthropic.mock.instances[0] as unknown as {
      invoke: ReturnType<typeof vi.fn>;
      bindTools: ReturnType<typeof vi.fn>;
    };
    model.invoke.mockResolvedValue(
      new AIMessage({ content: 'ok', usage_metadata: { input_tokens: 3, output_tokens: 4, total_tokens: 7 } }),
    );
    const rootNodeFn = mockAddNode.mock.calls.find((c) => c[0] === 'root')?.[1];
    const update = await rootNodeFn({ messages: [] });

    expect(model.bindTools).toHaveBeenCalledWith([expect.objectContaining({ name: 'transfer_to_leaf' })]);
    expect(model.invoke).toHaveBeenCalledTimes(1);
    expect(update.messages[0].content).toBe('ok');
  });

  it('awaits a modelFactory that returns a promise, and runs the model it resolves to', async () => {
    const custom = {
      invoke: vi.fn().mockResolvedValue(
        new AIMessage({
          content: 'async ok',
          usage_metadata: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
        }),
      ),
      bindTools: vi.fn().mockReturnThis(),
    };
    const modelFactory = vi.fn(async () => custom);
    const root = nodeFor('root', 'Anthropic', { name: 'claude-sonnet-4-5' });
    await toLangGraph(Promise.resolve(makeGraphDef([root], {}, 'root')), { modelFactory } as never).invoke('hi');

    const rootNodeFn = mockAddNode.mock.calls.find((c) => c[0] === 'root')?.[1];
    const update = await rootNodeFn({ messages: [] });

    expect(modelFactory).toHaveBeenCalledWith(root);
    expect(custom.invoke).toHaveBeenCalledTimes(1);
    expect(update.messages[0].content).toBe('async ok');
    expect(MockChatAnthropic).not.toHaveBeenCalled();
  });

  it('uses a caller-supplied modelFactory instead of building a default model', async () => {
    const custom = { invoke: vi.fn(), bindTools: vi.fn().mockReturnThis() };
    const modelFactory = vi.fn().mockReturnValue(custom);
    const root = nodeFor('root', 'Anthropic', { name: 'claude-sonnet-4-5' }, ['leaf']);
    const leaf = nodeFor('leaf', 'Bedrock', { name: 'anthropic.claude-sonnet-4-5' });
    const def = makeGraphDef([root, leaf], { root: [makeEdge('root', 'leaf')] }, 'root');
    await toLangGraph(Promise.resolve(def), { modelFactory }).invoke('hi');
    expect(modelFactory).toHaveBeenCalledWith(root);
    expect(modelFactory).toHaveBeenCalledWith(leaf);
    expect(MockChatOpenAI).not.toHaveBeenCalled();
    expect(MockChatAnthropic).not.toHaveBeenCalled();
    expect(MockChatBedrockConverse).not.toHaveBeenCalled();
  });
  describe('a node that fails or is cancelled', () => {
    const ctx = { kind: 'user' as const, key: 'u1' };

    /** Runs the root node function directly, as the compiled graph would, with a model that fails. */
    const failingRoot = async (error: unknown) => {
      const mockModel = { invoke: vi.fn().mockRejectedValue(error), bindTools: vi.fn().mockReturnThis() };
      const root = makeNode('root', '', []);
      const def = makeGraphDef([root], {}, 'root');
      mockCompiledInvoke.mockImplementation(async (state: unknown) => {
        const rootFn = mockAddNode.mock.calls.find((c: any[]) => c[0] === 'root')?.[1];
        return rootFn(state);
      });
      mockTrack.mockClear();
      await expect(
        toLangGraph(Promise.resolve(def), { context: ctx, modelFactory: () => mockModel } as any).invoke('hi'),
      ).rejects.toBe(error);
      return mockTrack.mock.calls.map((c: any[]) => [c[0], c[2].runId, c[3]]);
    };

    it('reports the failing model call under the node run id, then the graph failure', async () => {
      const events = await failingRoot(Object.assign(new Error('rate limited'), { status: 429 }));

      const names = events.map(([name]) => name).filter((n) => n !== '$ld:ai:graph:node');
      expect(names).toEqual([
        '$ld:ai:duration:total',
        '$ld:ai:generation:error',
        '$ld:ai:graph:duration:total',
        '$ld:ai:graph:invocation_failure',
      ]);
      const nodeRunId = events.find(([n]) => n === '$ld:ai:generation:error')?.[1];
      const graphRunId = events.find(([n]) => n === '$ld:ai:graph:invocation_failure')?.[1];
      expect(nodeRunId).not.toBe(graphRunId);
      expect(mockSpan.setAttribute).toHaveBeenCalledWith('error.type', 'Error');
      expect(mockSpan.setAttribute).toHaveBeenCalledWith('http.response.status_code', 429);
    });

    it('reports a cancelled model call and marks the graph span cancelled', async () => {
      const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
      const events = await failingRoot(abort);

      expect(events.map(([n]) => n)).toContain('$ld:ai:generation:error');
      expect(mockSpan.setAttribute).toHaveBeenCalledWith('error.type', 'cancelled');
      expect(mockSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.run.cancelled', true);
    });
  });
});
