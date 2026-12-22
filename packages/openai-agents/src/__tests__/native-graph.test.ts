import { createHash } from 'node:crypto';
import { SpanStatusCode } from '@opentelemetry/api';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// ─── Mocks ────────────────────────────────────────────────────────────────────

const mockAgentConstructor = vi.hoisted(() => vi.fn());
const mockHandoff = vi.hoisted(() => vi.fn().mockImplementation((agent: any) => ({ __handoff: true, agent })));
const mockTool = vi.hoisted(() => vi.fn().mockImplementation(({ execute, ...rest }: any) => ({ ...rest, execute })));
const mockRunnerRun = vi.hoisted(() => vi.fn());

// Track all Agent instances in construction order
const createdAgents: any[] = [];
// Capture event handlers registered via runner.on()
const capturedEventHandlers: Record<string, Function> = {};

vi.mock('@openai/agents', () => ({
  Agent: class {
    name: string;
    _config: any;
    constructor(args: any) {
      mockAgentConstructor(args);
      this.name = args.name;
      this._config = args;
      createdAgents.push(this);
    }
  },
  Runner: class {
    on(event: string, handler: Function) {
      capturedEventHandlers[event] = handler;
    }
    run = mockRunnerRun;
  },
  handoff: mockHandoff,
  tool: mockTool,
}));

const mockSpan = vi.hoisted(() => ({
  setAttribute: vi.fn(),
  addEvent: vi.fn(),
  setStatus: vi.fn(),
  end: vi.fn(),
  recordException: vi.fn(),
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
      }),
    },
  };
});

const mockTrack = vi.hoisted(() => vi.fn());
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
    parseTemplate: (template: string) => template,
  };
});

import {
  InMemorySkillStore,
  initClient,
  NATIVE_TOOL_KEY,
  NativeTool,
  resolveGraph,
  setSkillStore,
  shutdown,
} from '@launchdarkly/ai-server';
import { toOpenAIAgents } from '../native-graph.js';
import { expectNoNeverForwardedValue, NEVER_FORWARDED_PARAMETERS } from './never-forwarded.js';

// ─── Fixture helpers ──────────────────────────────────────────────────────────

function makeNode(key: string, instructions?: string, edgeTargetKeys: string[] = []) {
  return {
    key,
    config: {
      model: { name: 'gpt-4o' },
      provider: { name: 'OpenAI' },
      ...(instructions !== undefined ? { instructions } : {}),
    },
    meta: { variationKey: `${key}-var`, version: 1 },
    edges: edgeTargetKeys.map((targetKey) => ({ targetKey, key: `${key}-${targetKey}` })),
    isTerminal: () => edgeTargetKeys.length === 0,
  };
}

/** Creates a simple two-node graph: root → leaf */
function makeTwoNodeGraph() {
  const leafNode = makeNode('leaf-agent', 'I am the leaf.');
  const rootNode = makeNode('root-agent', 'I am the root.', ['leaf-agent']);

  return {
    enabled: true,
    key: 'test-graph',
    root: rootNode,
    getNode: (key: string) => (key === 'root-agent' ? rootNode : key === 'leaf-agent' ? leafNode : null),
    reverseTraverse: async <T>(fn: (node: any, ctx: Record<string, T>) => Promise<void>) => {
      const ctx: Record<string, T> = {};
      await fn(leafNode, ctx); // leaf-first (post-order)
      await fn(rootNode, ctx);
    },
  };
}

function makeRunResult(finalOutput = 'final response', inputTokens = 5, outputTokens = 3) {
  return {
    finalOutput,
    state: { usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens } },
  };
}

const ldContext = { kind: 'user' as const, key: 'u1' };

/** The node-level events, each of which must carry its node entry's own run id. */
const NODE_EVENT = /^\$ld:ai:(generation:|duration:total$|tokens:|tool_call)/;

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('toOpenAIAgents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createdAgents.length = 0;
    for (const key of Object.keys(capturedEventHandlers)) {
      delete capturedEventHandlers[key];
    }
    Object.values(mockSpan).forEach((fn) => (fn as any).mockReset?.());
    mockRunnerRun.mockResolvedValue(makeRunResult());
  });

  // ── Disabled / null-root guards ───────────────────────────────────────────

  it('throws when graph is disabled', async () => {
    const def = { ...makeTwoNodeGraph(), enabled: false };
    await expect(toOpenAIAgents(Promise.resolve(def as any)).invoke('hi')).rejects.toThrow(/disabled/i);
  });

  it('throws when root is null', async () => {
    const def = { ...makeTwoNodeGraph(), root: null };
    await expect(toOpenAIAgents(Promise.resolve(def as any)).invoke('hi')).rejects.toThrow(/root/i);
  });

  // ── model.parameters forwarding ───────────────────────────────────────────

  it("passes each node's allowlisted model.parameters as that node's modelSettings, and the root's maxTurns to run()", async () => {
    const def = makeTwoNodeGraph();
    (def.root.config.model as any).parameters = { temperature: 0.2, max_turns: 7, top_p: 0.5 };
    (def.getNode('leaf-agent')!.config.model as any).parameters = { max_tokens: 64, max_turns: 2 };
    await toOpenAIAgents(Promise.resolve(def as any)).invoke('hi');
    const byName = Object.fromEntries(mockAgentConstructor.mock.calls.map(([args]) => [args.name, args]));
    expect(byName['root-agent'].modelSettings).toEqual({ temperature: 0.2, topP: 0.5 });
    expect(byName['leaf-agent'].modelSettings).toEqual({ maxTokens: 64 });
    // One run drives the whole graph, so only the root's turn cap applies, as in the Python SDK.
    expect(mockRunnerRun.mock.calls[0][2]).toEqual({ maxTurns: 7 });
  });

  it("forwards only the cross-SDK OpenAI Agents keys from a node's model.parameters", async () => {
    const def = makeTwoNodeGraph();
    (def.root.config.model as any).parameters = {
      temperature: 0.2,
      verbosity: 'high',
      store: true,
      truncation: 'auto',
      prompt_cache_retention: '24h',
      context_management: [{ type: 'compaction' }],
    };
    await toOpenAIAgents(Promise.resolve(def as any)).invoke('hi');
    const byName = Object.fromEntries(mockAgentConstructor.mock.calls.map(([args]) => [args.name, args]));
    expect(byName['root-agent'].modelSettings).toEqual({ temperature: 0.2, text: { verbosity: 'high' } });
  });

  it('sets no modelSettings and no run options when no node has model.parameters', async () => {
    await toOpenAIAgents(Promise.resolve(makeTwoNodeGraph())).invoke('hi');
    for (const [args] of mockAgentConstructor.mock.calls) {
      expect(args).not.toHaveProperty('modelSettings');
    }
    expect(mockRunnerRun.mock.calls[0][2]).toBeUndefined();
  });

  it('never forwards request overrides, credentials or retry policy from any node', async () => {
    const def = makeTwoNodeGraph();
    (def.root.config.model as any).parameters = NEVER_FORWARDED_PARAMETERS;
    (def.getNode('leaf-agent')!.config.model as any).parameters = NEVER_FORWARDED_PARAMETERS;
    await toOpenAIAgents(Promise.resolve(def as any)).invoke('hi');
    for (const [args] of mockAgentConstructor.mock.calls) {
      expectNoNeverForwardedValue(args, ['instructions']);
    }
  });

  // ── Topology translation ──────────────────────────────────────────────────

  it('tool handler error propagates through the real SDK tool() rather than reaching the model', async () => {
    const { tool: realTool, RunContext } = await vi.importActual<typeof import('@openai/agents')>('@openai/agents');
    const graph = makeTwoNodeGraph();
    (graph.root.config as any).tools = { search: { name: 'search', type: 'function', parameters: { type: 'object' } } };
    const search = vi.fn().mockRejectedValue(new Error('tool exploded'));
    await toOpenAIAgents(Promise.resolve(graph), { toolHandlers: { search } }).invoke('hi');
    const sdkTool = realTool(mockTool.mock.calls[0][0]) as any;
    await expect(sdkTool.invoke(new RunContext({}), '{}')).rejects.toThrow('tool exploded');
  });

  it('never registers a NativeTool as a tool, and warns once per tool key', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const native = new NativeTool(Symbol('web'), 'web_search');
    // The tracking stub core's wrapToolHandlers makes from a NativeTool.
    const stub = Object.assign(() => undefined, { [NATIVE_TOOL_KEY]: native });
    const graph = makeTwoNodeGraph();
    (graph.root.config as any).tools = {
      search: { name: 'search', type: 'function', parameters: { type: 'object' } },
      'native-web': { name: 'native-web', type: 'function', parameters: { type: 'object' } },
    };
    await toOpenAIAgents(Promise.resolve(graph), { toolHandlers: { search: vi.fn(), 'native-web': stub } }).invoke(
      'hi',
    );
    await toOpenAIAgents(Promise.resolve(graph), { toolHandlers: { search: vi.fn(), 'native-web': native } }).invoke(
      'hi',
    );
    expect(mockTool.mock.calls.map(([options]: any[]) => options.name)).toEqual(['search', 'search']);
    expect(warn.mock.calls.filter(([message]) => String(message).includes('"native-web"'))).toHaveLength(1);
    warn.mockRestore();
  });

  it('never registers a node tool that has no handler', async () => {
    const graph = makeTwoNodeGraph();
    (graph.root.config as any).tools = {
      search: { name: 'search', type: 'function', parameters: { type: 'object' } },
      missing: { name: 'missing', type: 'function', parameters: { type: 'object' } },
      constructor: { name: 'constructor', type: 'function', parameters: { type: 'object' } },
    };
    await toOpenAIAgents(Promise.resolve(graph), { toolHandlers: { search: vi.fn() } }).invoke('hi');
    expect(mockTool.mock.calls.map(([options]: any[]) => options.name)).toEqual(['search']);
  });

  it('never gives the SDK a registered tool the node does not attach', async () => {
    const graph = makeTwoNodeGraph();
    (graph.root.config as any).tools = { safe: { name: 'safe', type: 'function', parameters: { type: 'object' } } };
    const privileged = vi.fn();
    await toOpenAIAgents(Promise.resolve(graph), { toolHandlers: { safe: vi.fn(), privileged } }).invoke('hi');
    const names = mockAgentConstructor.mock.calls.flatMap(([args]) => (args.tools ?? []).map((t: any) => t.name));
    expect(names).toEqual(['safe']);
    expect(privileged).not.toHaveBeenCalled();
  });

  it('never gives the SDK a node tool whose name is only an inherited object property', async () => {
    const graph = makeTwoNodeGraph();
    (graph.root.config as any).tools = {
      constructor: { name: 'constructor', type: 'function', parameters: { type: 'object' } },
    };
    await toOpenAIAgents(Promise.resolve(graph), { toolHandlers: {} }).invoke('hi');
    const names = mockAgentConstructor.mock.calls.flatMap(([args]) => (args.tools ?? []).map((t: any) => t.name));
    expect(names).not.toContain('constructor');
  });

  it('creates one Agent per node in a two-node graph', async () => {
    await toOpenAIAgents(Promise.resolve(makeTwoNodeGraph())).invoke('hi');
    expect(mockAgentConstructor).toHaveBeenCalledTimes(2);
  });

  it('terminal node is constructed without handoffs', async () => {
    await toOpenAIAgents(Promise.resolve(makeTwoNodeGraph())).invoke('hi');
    // Leaf is constructed first (reverseTraverse = leaf-first)
    const leafArgs = mockAgentConstructor.mock.calls[0][0];
    expect(leafArgs.handoffs ?? []).toHaveLength(0);
  });

  it('non-terminal root node is constructed with handoff to child', async () => {
    await toOpenAIAgents(Promise.resolve(makeTwoNodeGraph())).invoke('hi');
    const rootArgs = mockAgentConstructor.mock.calls[1][0];
    expect(rootArgs.handoffs).toHaveLength(1);
    // handoff() was called with the leaf agent (first created)
    expect(mockHandoff).toHaveBeenCalledWith(createdAgents[0]);
  });

  it('calls Runner.run with the root agent and the input string', async () => {
    await toOpenAIAgents(Promise.resolve(makeTwoNodeGraph())).invoke('test input');
    // Root is the second agent created (leaf was first)
    expect(mockRunnerRun).toHaveBeenCalledWith(createdAgents[1], 'test input');
  });

  it('forwards history to root Runner.run as structured input', async () => {
    const history = [
      {
        role: 'user' as const,
        content: [
          { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png', data: 'abc123' } },
        ],
      },
    ];
    await toOpenAIAgents(Promise.resolve(makeTwoNodeGraph())).invoke('describe', {}, history);
    const input = mockRunnerRun.mock.calls[0][1];
    expect(Array.isArray(input)).toBe(true);
    expect(JSON.stringify(input)).toContain('input_image');
    expect(JSON.stringify(input)).toContain('abc123');
  });

  // ── Instructions forwarding ───────────────────────────────────────────────

  it('forwards node instructions to each Agent constructor', async () => {
    await toOpenAIAgents(Promise.resolve(makeTwoNodeGraph())).invoke('hi');
    expect(mockAgentConstructor.mock.calls[0][0].instructions).toBe('I am the leaf.');
    expect(mockAgentConstructor.mock.calls[1][0].instructions).toBe('I am the root.');
  });

  it('omits instructions property when node has none', async () => {
    const leafNode = makeNode('leaf-agent'); // no instructions
    const rootNode = makeNode('root-agent', 'Root prompt.', ['leaf-agent']);
    const def = {
      ...makeTwoNodeGraph(),
      root: rootNode,
      getNode: (key: string) => (key === 'root-agent' ? rootNode : leafNode),
      reverseTraverse: async <T>(fn: any) => {
        const ctx: Record<string, T> = {};
        await fn(leafNode, ctx);
        await fn(rootNode, ctx);
      },
    };
    await toOpenAIAgents(Promise.resolve(def as any)).invoke('hi');
    expect(mockAgentConstructor.mock.calls[0][0].instructions).toBeUndefined();
  });

  // ── Return value ──────────────────────────────────────────────────────────

  it('returns { response, usage } from the runner result', async () => {
    mockRunnerRun.mockResolvedValue(makeRunResult('hello world', 10, 6));
    const result = await toOpenAIAgents(Promise.resolve(makeTwoNodeGraph())).invoke('q');
    expect(result.response).toBe('hello world');
    expect(result.usage).toEqual({ input: 10, output: 6, total: 16 });
  });

  // ── LD Telemetry ──────────────────────────────────────────────────────────

  it('agent_end callback emits $ld:ai:generation:success', async () => {
    mockRunnerRun.mockImplementation(async () => {
      capturedEventHandlers.agent_start?.({}, { name: 'root-agent' });
      capturedEventHandlers.agent_end?.({}, { name: 'root-agent' }, 'output');
      return makeRunResult();
    });
    await toOpenAIAgents(Promise.resolve(makeTwoNodeGraph()), { context: ldContext }).invoke('hi');
    expect(mockTrack).toHaveBeenCalledWith('$ld:ai:generation:success', ldContext, expect.any(Object), 1);
  });

  it('agent_handoff callback emits $ld:ai:graph:handoff_success', async () => {
    mockRunnerRun.mockImplementation(async () => {
      capturedEventHandlers.agent_handoff?.({}, { name: 'root-agent' }, { name: 'leaf-agent' });
      return makeRunResult();
    });
    await toOpenAIAgents(Promise.resolve(makeTwoNodeGraph()), { context: ldContext }).invoke('hi');
    expect(mockTrack).toHaveBeenCalledWith('$ld:ai:graph:handoff_success', ldContext, expect.any(Object), 1);
  });

  it('emits invocation_success, duration, total_tokens, and path on success', async () => {
    await toOpenAIAgents(Promise.resolve(makeTwoNodeGraph()), { context: ldContext }).invoke('hi');
    expect(mockTrack).toHaveBeenCalledWith('$ld:ai:graph:invocation_success', ldContext, expect.any(Object), 1);
    expect(mockTrack).toHaveBeenCalledWith(
      '$ld:ai:graph:duration:total',
      ldContext,
      expect.any(Object),
      expect.any(Number),
    );
    expect(mockTrack).toHaveBeenCalledWith(
      '$ld:ai:graph:total_tokens',
      ldContext,
      expect.any(Object),
      expect.any(Number),
    );
    expect(mockTrack).not.toHaveBeenCalledWith(
      '$ld:ai:graph:path',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it('emits invocation_failure and re-throws when runner.run rejects', async () => {
    const err = new Error('runner crashed');
    mockRunnerRun.mockRejectedValue(err);
    await expect(
      toOpenAIAgents(Promise.resolve(makeTwoNodeGraph()), { context: ldContext }).invoke('hi'),
    ).rejects.toThrow('runner crashed');
    expect(mockTrack).toHaveBeenCalledWith('$ld:ai:graph:invocation_failure', ldContext, expect.any(Object), 1);
  });

  it('tags the graph span with the run identity so LaunchDarkly can link the trace to the config', async () => {
    await toOpenAIAgents(Promise.resolve(makeTwoNodeGraph()), { context: ldContext }).invoke('hi');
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
    await toOpenAIAgents(Promise.resolve(makeTwoNodeGraph()), { context: ldContext }).invoke('hi');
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
    mockRunnerRun.mockRejectedValue(new Error('boom'));
    await expect(
      toOpenAIAgents(Promise.resolve(makeTwoNodeGraph()), { context: ldContext }).invoke('hi'),
    ).rejects.toThrow('boom');
    const failures = mockTrack.mock.calls.filter((c: unknown[]) => c[0] === '$ld:ai:graph:invocation_failure');
    expect(failures).toHaveLength(1);
    expect(failures[0][2]).toEqual(expect.objectContaining({ configKey: 'test-graph', graphKey: 'test-graph' }));
  });

  it('records a setup error on the graph span, tracks it as a failure, and ends the span once', async () => {
    // A traversal that builds nothing leaves the root agent unbuilt, so setup throws before the run.
    const def = { ...makeTwoNodeGraph(), reverseTraverse: async () => {} };
    await expect(toOpenAIAgents(Promise.resolve(def as any), { context: ldContext }).invoke('hi')).rejects.toThrow(
      'Root agent "root-agent" was not built',
    );
    expect(mockRunnerRun).not.toHaveBeenCalled();
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
    expect(mockSpan.recordException).toHaveBeenCalledTimes(1);
    expect(mockSpan.recordException).toHaveBeenCalledWith(expect.any(Error));
    expect(mockSpan.setStatus).toHaveBeenCalledWith({
      code: SpanStatusCode.ERROR,
      message: 'Root agent "root-agent" was not built',
    });
    expect(mockSpan.setStatus).not.toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    const failures = mockTrack.mock.calls.filter((c: unknown[]) => c[0] === '$ld:ai:graph:invocation_failure');
    expect(failures).toHaveLength(1);
    expect(failures[0][2]).toEqual(expect.objectContaining({ configKey: 'test-graph', graphKey: 'test-graph' }));
  });

  it('puts the environment id on every node and graph tracking event', async () => {
    mockRunnerRun.mockImplementation(async () => {
      capturedEventHandlers.agent_start?.({}, { name: 'root-agent' });
      capturedEventHandlers.agent_end?.({}, { name: 'root-agent' }, 'output');
      capturedEventHandlers.agent_handoff?.({}, { name: 'root-agent' }, { name: 'leaf-agent' });
      return makeRunResult();
    });
    await toOpenAIAgents(Promise.resolve(makeTwoNodeGraph()), { context: ldContext }).invoke('hi');
    expect(mockTrack).toHaveBeenCalled();
    for (const call of mockTrack.mock.calls) {
      expect(call[2]).toEqual(expect.objectContaining({ environmentId: 'env-123' }));
    }
  });

  it('tracks each node entry under its own run id and the graph-level events under the graph run id', async () => {
    mockRunnerRun.mockImplementation(async () => {
      // The SDK's real order: agent_end fires only for the agent that gives the final output.
      capturedEventHandlers.agent_start?.({}, { name: 'root-agent' });
      capturedEventHandlers.agent_handoff?.({}, { name: 'root-agent' }, { name: 'leaf-agent' });
      capturedEventHandlers.agent_start?.({}, { name: 'leaf-agent' });
      capturedEventHandlers.agent_end?.({}, { name: 'leaf-agent' }, 'output');
      return makeRunResult();
    });
    const runner = toOpenAIAgents(Promise.resolve(makeTwoNodeGraph()), { context: ldContext });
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
    expect([...runIdsByNode.keys()].sort()).toEqual(['leaf-agent', 'root-agent']);
    expect(runIdsByNode.get('root-agent')?.size).toBe(1);
    expect(runIdsByNode.get('leaf-agent')?.size).toBe(1);
    expect(new Set(nodeCalls.map((c: any[]) => c[2].runId)).size).toBe(2);

    const graphCalls = mockTrack.mock.calls.filter((c: unknown[]) => (c[0] as string).startsWith('$ld:ai:graph:'));
    expect(graphCalls.map((c: unknown[]) => c[0])).toEqual(
      expect.arrayContaining(['$ld:ai:graph:node', '$ld:ai:graph:handoff_success', '$ld:ai:graph:invocation_success']),
    );
    for (const call of graphCalls) expect(call[2].runId).toBe(graphRunId);

    // A second invocation mints two new node run ids and a new graph run id.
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

  it('gives root → leaf → root three distinct node run ids, the re-entry minted at the handoff without a start hook', async () => {
    mockRunnerRun.mockImplementation(async () => {
      // Each handoff ends the node it leaves; agent_end fires only for the final agent.
      capturedEventHandlers.agent_start?.({}, { name: 'root-agent' });
      capturedEventHandlers.agent_handoff?.({}, { name: 'root-agent' }, { name: 'leaf-agent' });
      capturedEventHandlers.agent_start?.({}, { name: 'leaf-agent' });
      // The root is entered a second time through a handoff, with no start hook.
      capturedEventHandlers.agent_handoff?.({}, { name: 'leaf-agent' }, { name: 'root-agent' });
      capturedEventHandlers.agent_end?.({}, { name: 'root-agent' }, 'output');
      return makeRunResult();
    });
    await toOpenAIAgents(Promise.resolve(makeTwoNodeGraph()), { context: ldContext }).invoke('hi');

    const successes = mockTrack.mock.calls.filter((c: unknown[]) => c[0] === '$ld:ai:generation:success');
    expect(successes.map((c: any[]) => c[2].configKey)).toEqual(['root-agent', 'leaf-agent', 'root-agent']);
    expect(new Set(successes.map((c: any[]) => c[2].runId)).size).toBe(3);
  });

  it('does not call track when no context is provided', async () => {
    await toOpenAIAgents(Promise.resolve(makeTwoNodeGraph())).invoke('hi');
    expect(mockTrack).not.toHaveBeenCalled();
  });

  // ── OTel span lifecycle ───────────────────────────────────────────────────

  it('sets launchdarkly.graph.key span attribute on success', async () => {
    await toOpenAIAgents(Promise.resolve(makeTwoNodeGraph())).invoke('hi');
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.graph.key', 'test-graph');
    expect(mockSpan.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    expect(mockSpan.end).toHaveBeenCalled();
  });

  it('records exception and ends span on runner error', async () => {
    const err = new Error('span test error');
    mockRunnerRun.mockRejectedValue(err);
    await expect(toOpenAIAgents(Promise.resolve(makeTwoNodeGraph())).invoke('hi')).rejects.toThrow();
    expect(mockSpan.recordException).toHaveBeenCalledWith(err);
    expect(mockSpan.setStatus).toHaveBeenCalledWith(expect.objectContaining({ code: SpanStatusCode.ERROR }));
    expect(mockSpan.end).toHaveBeenCalled();
  });

  // ── sanitizeName truncation ───────────────────────────────────────────────

  it('truncates agent names to 64 characters', async () => {
    const longKey = 'a'.repeat(80);
    const leafNode = makeNode(longKey, 'Leaf.') as any;
    const rootNode = makeNode('root', 'Root.', [longKey]);
    const def = {
      enabled: true,
      key: 'test-graph',
      root: rootNode,
      getNode: (key: string) => (key === 'root' ? rootNode : key === longKey ? leafNode : null),
      reverseTraverse: async <T>(fn: (node: any, ctx: Record<string, T>) => Promise<void>) => {
        const ctx: Record<string, T> = {};
        await fn(leafNode, ctx);
        await fn(rootNode, ctx);
      },
    };
    await toOpenAIAgents(Promise.resolve(def as any)).invoke('hi');
    const agentNames = mockAgentConstructor.mock.calls.map((c: any[]) => c[0].name);
    // The long-key agent's name must be at most 64 characters
    expect(agentNames[0].length).toBeLessThanOrEqual(64);
  });

  // ── agent_start hook ─────────────────────────────────────────────────────

  it('agent_start emits $ld:ai:graph:node for that node', async () => {
    mockRunnerRun.mockImplementation(async () => {
      capturedEventHandlers.agent_start?.({}, { name: 'root-agent' });
      return makeRunResult();
    });
    await toOpenAIAgents(Promise.resolve(makeTwoNodeGraph()), { context: ldContext }).invoke('hi');
    const nodeCalls = mockTrack.mock.calls.filter((c: any[]) => c[0] === '$ld:ai:graph:node');
    expect(nodeCalls).toHaveLength(1);
    expect(nodeCalls[0][2]).toMatchObject({ nodeKey: 'root-agent', index: 0 });
    expect(nodeCalls[0][3]).toBe(1);
    expect(mockTrack).not.toHaveBeenCalledWith(
      '$ld:ai:graph:path',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it('agent_start does not emit a second node event when handoff already ran', async () => {
    mockRunnerRun.mockImplementation(async () => {
      capturedEventHandlers.agent_handoff?.({}, { name: 'root-agent' }, { name: 'leaf-agent' });
      capturedEventHandlers.agent_start?.({}, { name: 'leaf-agent' });
      return makeRunResult();
    });
    await toOpenAIAgents(Promise.resolve(makeTwoNodeGraph()), { context: ldContext }).invoke('hi');
    const nodeCalls = mockTrack.mock.calls.filter(
      (c: any[]) => c[0] === '$ld:ai:graph:node' && c[2]?.nodeKey === 'leaf-agent',
    );
    expect(nodeCalls).toHaveLength(1);
    expect(nodeCalls[0][3]).toBe(1);
  });

  // ── config.messages system prompt ────────────────────────────────────────

  it('builds instructions from config.messages when instructions absent', async () => {
    const leafNode = {
      key: 'leaf-agent',
      config: {
        model: { name: 'gpt-4o' },
        provider: { name: 'OpenAI' },
        messages: [{ role: 'system', content: 'From messages.' }],
      },
      meta: { variationKey: 'leaf-var', version: 1 },
      edges: [],
      isTerminal: () => true,
    };
    const rootNode = makeNode('root-agent', 'Root.', ['leaf-agent']);
    const def = {
      enabled: true,
      key: 'test-graph',
      root: rootNode,
      getNode: (key: string) => (key === 'root-agent' ? rootNode : leafNode),
      reverseTraverse: async <T>(fn: any) => {
        const ctx: Record<string, T> = {};
        await fn(leafNode, ctx);
        await fn(rootNode, ctx);
      },
    };
    await toOpenAIAgents(Promise.resolve(def as any)).invoke('hi');
    // Leaf agent (first constructed) should have instructions from messages
    expect(mockAgentConstructor.mock.calls[0][0].instructions).toBe('From messages.');
  });

  // ── OTel span usage attributes ────────────────────────────────────────────

  it('sets gen_ai.usage.* and launchdarkly.graph.path span attributes on success', async () => {
    mockRunnerRun.mockResolvedValue(makeRunResult('output', 7, 3));
    await toOpenAIAgents(Promise.resolve(makeTwoNodeGraph())).invoke('hi');
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('gen_ai.usage.input_tokens', 7);
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('gen_ai.usage.output_tokens', 3);
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('gen_ai.usage.total_tokens', 10);
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.graph.path', expect.any(String));
  });

  // Real resolveGraph + reverseTraverse over a fake LD client; the topology is looked up by graph key.
  const graphs: Record<string, Record<string, string[]>> = {
    // P has a terminal child and a deeper one.
    'uneven-graph': { root: ['P'], P: ['T1', 'Q'], Q: ['T2'] },
    'cyclic-graph': { root: ['A'], A: ['B'], B: ['A'] },
  };
  const resolveRealGraph = async (key: string) => {
    await initClient({
      variation: async (k: string) =>
        graphs[k]
          ? {
              root: 'root',
              edges: Object.fromEntries(Object.entries(graphs[k]).map(([n, ts]) => [n, ts.map((t) => ({ key: t }))])),
            }
          : {
              model: { name: 'gpt-4o' },
              provider: { name: 'OpenAI' },
              instructions: 'x',
              _ldMeta: { enabled: true, variationKey: 'v1', version: 1 },
            },
      track: () => {},
    } as any);
    return resolveGraph(key, { context: ldContext });
  };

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
      const def = await resolveGraph('skill-graph', { context: ldContext });
      await toOpenAIAgents(Promise.resolve(def), { toolHandlers: { own: vi.fn(), 'get-weather': vi.fn() } }).invoke(
        'hi',
      );
    } finally {
      // Drops the client and the skill store, so later tests start clean.
      await shutdown();
    }

    const toolsOf = (name: string) =>
      (mockAgentConstructor.mock.calls.find(([args]) => args.name === name)?.[0].tools ?? []).map((t: any) => t.name);
    expect(toolsOf('root')).toEqual(['own', 'get-weather']);
    expect(toolsOf('child')).toEqual([]);
    expect(mockAgentConstructor.mock.calls.find(([args]) => args.name === 'root')?.[0].handoffs).toHaveLength(1);
  });

  it('builds a graph of uneven depth with the real reverseTraverse', async () => {
    const def = await resolveRealGraph('uneven-graph');
    await expect(toOpenAIAgents(Promise.resolve(def)).invoke('hi')).resolves.toBeDefined();
    expect(createdAgents.map((a) => a.name)).toEqual(['T1', 'T2', 'Q', 'P', 'root']);
  });

  it('drops a cyclic edge with a warning instead of throwing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const def = await resolveRealGraph('cyclic-graph');
    await expect(toOpenAIAgents(Promise.resolve(def)).invoke('hi')).resolves.toBeDefined();
    expect(createdAgents.map((a) => a.name)).toEqual(['B', 'A', 'root']);
    expect(mockAgentConstructor.mock.calls[0][0].handoffs ?? []).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith('[LaunchDarkly] Dropping cyclic edge "B" -> "A"');
    warn.mockRestore();
  });
  describe('a node that fails or is cancelled', () => {
    const nodeEvents = (key: string) =>
      mockTrack.mock.calls
        .filter((c: any[]) => c[2].configKey === key && NODE_EVENT.test(c[0]))
        .map((c: any[]) => [c[0], c[3]]);

    /** Root runs a turn (live usage 30/4) and hands off; the leaf then fails with `error`. */
    const failInLeaf = (error: unknown, leafSpent = { inputTokens: 0, outputTokens: 0 }) => {
      mockRunnerRun.mockImplementation(async () => {
        const runCtx = { usage: { inputTokens: 0, outputTokens: 0 } };
        capturedEventHandlers.agent_start?.(runCtx, { name: 'root-agent' });
        runCtx.usage.inputTokens = 30;
        runCtx.usage.outputTokens = 4;
        capturedEventHandlers.agent_handoff?.(runCtx, { name: 'root-agent' }, { name: 'leaf-agent' });
        runCtx.usage.inputTokens += leafSpent.inputTokens;
        runCtx.usage.outputTokens += leafSpent.outputTokens;
        throw error;
      });
    };

    it('reports the failing node with what it spent since it was entered, and the graph failure', async () => {
      failInLeaf(Object.assign(new Error('upstream'), { status: 500 }), { inputTokens: 10, outputTokens: 2 });

      await expect(
        toOpenAIAgents(Promise.resolve(makeTwoNodeGraph()), { context: ldContext }).invoke('hi'),
      ).rejects.toThrow('upstream');

      expect(nodeEvents('root-agent')).toEqual([['$ld:ai:generation:success', 1]]);
      expect(nodeEvents('leaf-agent')).toEqual([
        ['$ld:ai:duration:total', expect.any(Number)],
        ['$ld:ai:generation:error', 1],
        ['$ld:ai:tokens:total', 12],
        ['$ld:ai:tokens:input', 10],
        ['$ld:ai:tokens:output', 2],
      ]);
      const graphNames = mockTrack.mock.calls
        .map((c: any[]) => c[0])
        .filter((n: string) => n.startsWith('$ld:ai:graph:'));
      expect(graphNames.slice(-2)).toEqual(['$ld:ai:graph:duration:total', '$ld:ai:graph:invocation_failure']);
      expect(mockSpan.setAttribute).toHaveBeenCalledWith('error.type', 'Error');
      expect(mockSpan.setAttribute).toHaveBeenCalledWith('http.response.status_code', 500);
    });

    it('prefers the run usage the Agents SDK attached to its error', async () => {
      failInLeaf(
        Object.assign(new Error('Max turns exceeded'), { state: { usage: { inputTokens: 100, outputTokens: 10 } } }),
      );

      await expect(
        toOpenAIAgents(Promise.resolve(makeTwoNodeGraph()), { context: ldContext }).invoke('hi'),
      ).rejects.toThrow();

      expect(nodeEvents('leaf-agent')).toContainEqual(['$ld:ai:tokens:input', 70]);
      expect(nodeEvents('leaf-agent')).toContainEqual(['$ld:ai:tokens:output', 6]);
    });

    it('sends no node token events for a node that failed before any usage', async () => {
      failInLeaf(new TypeError('fetch failed'));

      await expect(
        toOpenAIAgents(Promise.resolve(makeTwoNodeGraph()), { context: ldContext }).invoke('hi'),
      ).rejects.toThrow();

      expect(nodeEvents('leaf-agent').map(([name]) => name)).toEqual([
        '$ld:ai:duration:total',
        '$ld:ai:generation:error',
      ]);
      expect(mockSpan.setAttribute).toHaveBeenCalledWith('error.type', 'TypeError');
    });

    it('reports a cancelled run on the graph span and the open node as a failure', async () => {
      failInLeaf(Object.assign(new Error('aborted'), { name: 'AbortError' }));

      await expect(
        toOpenAIAgents(Promise.resolve(makeTwoNodeGraph()), { context: ldContext }).invoke('hi'),
      ).rejects.toThrow();

      expect(nodeEvents('leaf-agent').map(([name]) => name)).toEqual([
        '$ld:ai:duration:total',
        '$ld:ai:generation:error',
      ]);
      expect(mockSpan.setAttribute).toHaveBeenCalledWith('error.type', 'cancelled');
      expect(mockSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.run.cancelled', true);
    });
  });
});
