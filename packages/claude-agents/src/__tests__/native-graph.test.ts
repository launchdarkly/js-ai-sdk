import { createHash } from 'node:crypto';
import type { GraphDefinition, GraphEdge, GraphNode } from '@launchdarkly/ai-server';
import { propagation, SpanStatusCode, type TextMapPropagator } from '@opentelemetry/api';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// ─── Mocks ────────────────────────────────────────────────────────────────────

const mockQuery = vi.fn();
// Return an object with a `name` property so SUBAGENT_TOOL_PREFIX + tool.name works correctly
const mockTool = vi.fn().mockImplementation((...args: unknown[]) => ({ name: args[0] as string }));
const mockCreateSdkMcpServer = vi.fn().mockReturnValue({});
const mockTrack = vi.fn();

const mockGraphSpan = vi.hoisted(() => ({
  setAttribute: vi.fn(),
  addEvent: vi.fn(),
  setStatus: vi.fn(),
  recordException: vi.fn(),
  end: vi.fn(),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (...args: unknown[]) => mockQuery(...args),
  tool: (...args: unknown[]) => mockTool(...args),
  createSdkMcpServer: (...args: unknown[]) => mockCreateSdkMcpServer(...args),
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
        startActiveSpan: vi
          .fn()
          .mockImplementation((_name: string, fn: (span: unknown) => unknown) => fn(mockGraphSpan)),
      }),
    },
  };
});

vi.mock('@launchdarkly/ai-server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@launchdarkly/ai-server')>();
  return {
    ...actual,
    getClient: () => ({ track: mockTrack }),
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

import {
  InMemorySkillStore,
  initClient,
  NativeTool,
  resolveGraph,
  setSkillStore,
  shutdown,
} from '@launchdarkly/ai-server';
import { toClaudeAgents } from '../native-graph.js';
import { expectNoNeverForwardedValue, NEVER_FORWARDED_PARAMETERS } from './never-forwarded.js';

// ─── Fixtures ─────────────────────────────────────────────────────────────────

function makeEdge(sourceKey: string, targetKey: string): GraphEdge {
  return { key: `${sourceKey}-${targetKey}`, sourceKey, targetKey };
}

function makeNode(key: string, edges: GraphEdge[] = []): GraphNode {
  return {
    key,
    config: {
      model: { name: 'claude-opus-4-5' },
      provider: { name: 'Anthropic' },
      instructions: `Instructions for ${key}`,
    },
    meta: { enabled: true, variationKey: 'v1', version: 1, mode: 'agent' },
    edges,
    isTerminal: () => edges.length === 0,
  };
}

function makeGraphDef(overrides: Partial<GraphDefinition> = {}): GraphDefinition {
  const leaf = makeNode('leaf');
  const root = makeNode('root', [makeEdge('root', 'leaf')]);

  return {
    key: 'test-graph',
    enabled: true,
    root,
    getNode: (key: string) => (key === 'root' ? root : key === 'leaf' ? leaf : undefined),
    getChildNodes: vi.fn().mockReturnValue([]),
    getParentNodes: vi.fn().mockReturnValue([]),
    terminalNodes: () => [leaf],
    edgesFrom: vi.fn().mockReturnValue([]),
    runNode: vi.fn(),
    route: vi.fn(),
    traverse: vi.fn(),
    reverseTraverse: async (fn, ctx = {}) => {
      await fn(leaf, ctx);
      await fn(root, ctx);
      return undefined;
    },
    ...overrides,
  };
}

function makeResultMessage(result = 'done', usage = { input_tokens: 1, output_tokens: 2 }) {
  return async function* () {
    yield { type: 'result', subtype: 'success', result, usage };
  };
}

/** The node-level events, each of which must carry its node entry's own run id. */
const NODE_EVENT = /^\$ld:ai:(generation:|duration:total$|tokens:|tool_call)/;

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('toClaudeAgents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockImplementation(makeResultMessage());
    for (const key of Object.keys(mockGraphSpan)) {
      (mockGraphSpan as any)[key].mockReset?.();
    }
  });

  it("never forwards a node's output_format to its query()", async () => {
    const def = makeGraphDef();
    (def.root!.config.model as any).parameters = {
      output_format: { type: 'json_schema', schema: { type: 'object' } },
      max_turns: 3,
    };
    await toClaudeAgents(Promise.resolve(def)).invoke('hi');
    const rootOptions = mockQuery.mock.calls[0][0].options;
    expect(rootOptions.maxTurns).toBe(3);
    expect(rootOptions.outputFormat).toBeUndefined();
  });

  it("forwards each node's allowlisted model.parameters, including maxTurns, to that node's query()", async () => {
    const def = makeGraphDef();
    (def.root!.config.model as any).parameters = {
      max_turns: 3,
      thinking: { type: 'enabled', budget_tokens: 2048 },
      effort: 'low',
    };
    (def.getNode('leaf')!.config.model as any).parameters = { max_turns: 6, max_budget_usd: 0.5 };
    await toClaudeAgents(Promise.resolve(def)).invoke('hi');

    const rootOptions = mockQuery.mock.calls[0][0].options;
    expect(rootOptions).toMatchObject({
      maxTurns: 3,
      thinking: { type: 'enabled', budgetTokens: 2048 },
      effort: 'low',
      model: 'claude-opus-4-5',
    });

    // The leaf runs when the root calls its sub-agent tool; call that tool's handler directly.
    const leafTool = mockTool.mock.calls.find((call) => call[0] === 'leaf');
    await (leafTool![3] as (args: { input: string }) => Promise<unknown>)({ input: 'sub task' });
    const leafOptions = mockQuery.mock.calls[1][0].options;
    expect(leafOptions).toMatchObject({ maxTurns: 6, maxBudgetUsd: 0.5 });
    expect(leafOptions).not.toHaveProperty('max_turns');
  });

  it("leaves an Anthropic node's model id unprefixed whatever its region", async () => {
    const def = makeGraphDef();
    (def.root!.config.model as any).region = 'us';
    await toClaudeAgents(Promise.resolve(def)).invoke('hi');
    expect(mockQuery.mock.calls[0][0].options.model).toBe('claude-opus-4-5');
  });

  it('hands a Bedrock node to runNode with its config unchanged', async () => {
    const def = makeGraphDef();
    def.root!.config = {
      ...def.root!.config,
      model: { name: 'anthropic.claude-opus-5-5', region: 'us' },
      provider: { name: 'Bedrock' },
    };
    vi.mocked(def.runNode).mockResolvedValue({ response: 'ok', usage: { input: 1, output: 1, total: 2 } } as any);
    await toClaudeAgents(Promise.resolve(def)).invoke('hi');
    expect(mockQuery).not.toHaveBeenCalled();
    expect(vi.mocked(def.runNode).mock.calls[0][0].config.model).toEqual({
      name: 'anthropic.claude-opus-5-5',
      region: 'us',
    });
  });

  // runNode tracks the node's call under its own run id, so the adapter must not count it again.
  it('does not track node-level events for a node that runNode already tracked', async () => {
    const def = makeGraphDef();
    def.root!.config = {
      ...def.root!.config,
      model: { name: 'anthropic.claude-opus-5-5', region: 'us' },
      provider: { name: 'Bedrock' },
    };
    vi.mocked(def.runNode).mockResolvedValue({ response: 'ok', usage: { input: 1, output: 1, total: 2 } } as any);
    mockTrack.mockClear();
    await toClaudeAgents(Promise.resolve(def), { context: { kind: 'user', key: 'u' } }).invoke('hi');
    const nodeEvents = mockTrack.mock.calls
      .map((call) => call[0] as string)
      .filter((name) => /^\$ld:ai:(generation|duration|tokens):/.test(name));
    expect(nodeEvents).toEqual([]);
    expect(mockTrack).toHaveBeenCalledWith('$ld:ai:graph:invocation_success', expect.anything(), expect.anything(), 1);
  });

  // Each node's max_tokens reaches its CLI as
  // CLAUDE_CODE_MAX_OUTPUT_TOKENS, and thinking is off unless that node's config asks for it.
  it("sets each node's output limit and disables thinking unless the node enables it", async () => {
    const def = makeGraphDef();
    (def.root!.config.model as any).parameters = { max_tokens: 200 };
    (def.getNode('leaf')!.config.model as any).parameters = { thinking: { type: 'enabled', budget_tokens: 2048 } };
    await toClaudeAgents(Promise.resolve(def)).invoke('hi');
    const leafTool = mockTool.mock.calls.find((call) => call[0] === 'leaf');
    await (leafTool![3] as (args: { input: string }) => Promise<unknown>)({ input: 'sub task' });

    const rootOptions = mockQuery.mock.calls[0][0].options;
    expect(rootOptions.env).toEqual({ ...process.env, CLAUDE_CODE_MAX_OUTPUT_TOKENS: '200' });
    expect(rootOptions.thinking).toEqual({ type: 'disabled' });

    const leafOptions = mockQuery.mock.calls[1][0].options;
    expect(leafOptions).not.toHaveProperty('env');
    expect(leafOptions.thinking).toEqual({ type: 'enabled', budgetTokens: 2048 });
  });

  it("drops a node's invalid max_tokens and leaves thinking to a node's max_thinking_tokens", async () => {
    const def = makeGraphDef();
    (def.root!.config.model as any).parameters = { max_tokens: 1.5 };
    (def.getNode('leaf')!.config.model as any).parameters = { max_thinking_tokens: 2048 };
    await toClaudeAgents(Promise.resolve(def)).invoke('hi');
    const leafTool = mockTool.mock.calls.find((call) => call[0] === 'leaf');
    await (leafTool![3] as (args: { input: string }) => Promise<unknown>)({ input: 'sub task' });

    const rootOptions = mockQuery.mock.calls[0][0].options;
    expect(rootOptions).not.toHaveProperty('env');
    expect(rootOptions.thinking).toEqual({ type: 'disabled' });

    const leafOptions = mockQuery.mock.calls[1][0].options;
    expect(leafOptions.maxThinkingTokens).toBe(2048);
    expect(leafOptions.thinking).toBeUndefined();
  });

  it('passes no env without a max_tokens, and disables thinking for a malformed thinking or effort alone', async () => {
    const def = makeGraphDef();
    (def.root!.config.model as any).parameters = { thinking: { type: 'enabled' } };
    (def.getNode('leaf')!.config.model as any).parameters = { effort: 'low' };
    await toClaudeAgents(Promise.resolve(def)).invoke('hi');
    const leafTool = mockTool.mock.calls.find((call) => call[0] === 'leaf');
    await (leafTool![3] as (args: { input: string }) => Promise<unknown>)({ input: 'sub task' });

    for (const call of mockQuery.mock.calls) {
      expect(call[0].options).not.toHaveProperty('env');
      expect(call[0].options.thinking).toEqual({ type: 'disabled' });
    }
  });

  // A node's options are built in native-graph.ts, not under the handler's span, so pin the
  // inherited-TRACEPARENT rule there too.
  describe('inherited trace context', () => {
    const injecting: TextMapPropagator = {
      inject: (_context, carrier, setter) => setter.set(carrier, 'traceparent', '00-active-span-01'),
      extract: (context) => context,
      fields: () => ['traceparent'],
    };

    const rootOptions = async () => {
      const def = makeGraphDef();
      (def.root!.config.model as any).parameters = { max_tokens: 200 };
      await toClaudeAgents(Promise.resolve(def)).invoke('hi');
      return mockQuery.mock.calls[0][0].options;
    };

    it('leaves out TRACEPARENT and TRACESTATE when the active context injects a traceparent', async () => {
      process.env.TRACEPARENT = '00-inherited-01';
      process.env.TRACESTATE = 'inherited=1';
      propagation.setGlobalPropagator(injecting);
      try {
        const options = await rootOptions();
        expect(options.env).not.toHaveProperty('TRACEPARENT');
        expect(options.env).not.toHaveProperty('TRACESTATE');
        expect(options.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('200');
      } finally {
        propagation.disable();
        delete process.env.TRACEPARENT;
        delete process.env.TRACESTATE;
      }
    });

    it('keeps them when there is nothing to inject', async () => {
      process.env.TRACEPARENT = '00-inherited-01';
      try {
        const options = await rootOptions();
        expect(options.env.TRACEPARENT).toBe('00-inherited-01');
      } finally {
        delete process.env.TRACEPARENT;
      }
    });
  });

  it('never forwards credentials, endpoints, remote tools or host-process settings from any node', async () => {
    const def = makeGraphDef();
    (def.root!.config.model as any).parameters = NEVER_FORWARDED_PARAMETERS;
    (def.getNode('leaf')!.config.model as any).parameters = NEVER_FORWARDED_PARAMETERS;
    await toClaudeAgents(Promise.resolve(def)).invoke('hi');
    const leafTool = mockTool.mock.calls.find((call) => call[0] === 'leaf');
    await (leafTool![3] as (args: { input: string }) => Promise<unknown>)({ input: 'sub task' });
    expect(mockQuery).toHaveBeenCalledTimes(2);
    for (const call of mockQuery.mock.calls) {
      // `settingSources` is handler-owned: always sent, `[]` unless the application gives sources.
      expectNoNeverForwardedValue(call[0].options, ['mcpServers', 'hooks', 'settingSources']);
      expect(call[0].options.settingSources).toEqual([]);
    }
  });

  /** Invokes the graph and calls the leaf's sub-agent tool, so both nodes' `query()` options exist. */
  async function rootAndLeafOptions(opts?: Parameters<typeof toClaudeAgents>[1]) {
    await toClaudeAgents(Promise.resolve(makeGraphDef()), opts).invoke('hi');
    const leafTool = mockTool.mock.calls.find((call) => call[0] === 'leaf');
    await (leafTool![3] as (args: { input: string }) => Promise<unknown>)({ input: 'sub task' });
    expect(mockQuery).toHaveBeenCalledTimes(2);
    return mockQuery.mock.calls.map((call) => call[0].options as Record<string, unknown>);
  }

  it('sends settingSources: [] and no cwd to every node when neither option is given', async () => {
    for (const options of await rootAndLeafOptions()) {
      expect(options.settingSources).toEqual([]);
      expect(Object.hasOwn(options, 'cwd')).toBe(false);
    }
  });

  it('forwards cwd and settingSources to every node', async () => {
    for (const options of await rootAndLeafOptions({ cwd: '/srv/app', settingSources: ['user', 'project'] })) {
      expect(options.cwd).toBe('/srv/app');
      expect(options.settingSources).toEqual(['user', 'project']);
    }
  });

  it('throws when the graph is disabled', async () => {
    const def = makeGraphDef({ enabled: false });
    await expect(
      toClaudeAgents(Promise.resolve(def), { context: { kind: 'user', key: 'u' } }).invoke('hi'),
    ).rejects.toThrow(/disabled/i);
  });

  // B1: span.end() must be called on success
  it('ends the graph span on successful completion', async () => {
    const def = makeGraphDef();
    await toClaudeAgents(Promise.resolve(def)).invoke('hello');
    expect(mockGraphSpan.end).toHaveBeenCalled();
  });

  // B1: span.end() must be called on error
  it('ends the graph span when the root query throws', async () => {
    const def = makeGraphDef();
    mockQuery.mockImplementation(async function* () {
      throw new Error('boom');
    });
    await expect(toClaudeAgents(Promise.resolve(def)).invoke('hello')).rejects.toThrow('boom');
    expect(mockGraphSpan.end).toHaveBeenCalled();
  });

  // T5: one sub-agent tool per non-root node
  it('creates exactly one sub-agent tool for each non-root node', async () => {
    const def = makeGraphDef(); // root → leaf (1 non-root node)
    await toClaudeAgents(Promise.resolve(def)).invoke('hello');
    expect(mockTool).toHaveBeenCalledTimes(1);
    expect(mockTool.mock.calls[0][0]).toBe('leaf');
  });

  it('drops a cyclic edge with a warning when the child was not built', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // root → A → B → A: post-order reaches B while A is still unbuilt.
    const b = makeNode('B', [makeEdge('B', 'A')]);
    const a = makeNode('A', [makeEdge('A', 'B')]);
    const root = makeNode('root', [makeEdge('root', 'A')]);
    const def = makeGraphDef({
      root,
      reverseTraverse: async (fn, ctx = {}) => {
        for (const n of [b, a, root]) await fn(n, ctx);
        return undefined;
      },
    });
    await toClaudeAgents(Promise.resolve(def)).invoke('hello');
    expect(mockTool.mock.calls.map((c) => c[0])).toEqual(['B', 'A']);
    expect(warn).toHaveBeenCalledWith('[LaunchDarkly] Dropping cyclic edge "B" -> "A"');
    warn.mockRestore();
  });

  // T6: root query allowedTools contains mcp__subagents__ prefix
  it('passes child sub-agent tool names to root query allowedTools with mcp__subagents__ prefix', async () => {
    const def = makeGraphDef();
    await toClaudeAgents(Promise.resolve(def)).invoke('hello');
    const rootQueryOpts = mockQuery.mock.calls[0][0].options;
    expect(rootQueryOpts.allowedTools).toContain('mcp__subagents__leaf');
  });

  // T7: handoff_success tracking when sub-agent tool executor is invoked
  it('emits $ld:ai:graph:handoff_success when a sub-agent tool executor is invoked', async () => {
    const def = makeGraphDef();
    await toClaudeAgents(Promise.resolve(def), {
      context: { kind: 'user', key: 'user-1' },
    }).invoke('hello');

    // The 4th argument to tool() is the executor callback
    const toolExecutor = mockTool.mock.calls[0][3] as (args: { input: string }) => Promise<unknown>;
    await toolExecutor({ input: 'subtask' });

    expect(mockTrack).toHaveBeenCalledWith(
      '$ld:ai:graph:handoff_success',
      { kind: 'user', key: 'user-1' },
      expect.objectContaining({ configKey: 'leaf' }),
      1,
    );
    const leafNodes = mockTrack.mock.calls.filter(
      (c: unknown[]) => c[0] === '$ld:ai:graph:node' && (c[2] as { nodeKey?: string }).nodeKey === 'leaf',
    );
    expect(leafNodes).toHaveLength(1);
    expect(leafNodes[0][3]).toBe(1);
  });

  // T8: invocation_success tracking
  it('emits $ld:ai:graph:invocation_success on successful completion', async () => {
    const def = makeGraphDef();
    await toClaudeAgents(Promise.resolve(def), {
      context: { kind: 'user', key: 'user-1' },
    }).invoke('hello');

    expect(mockTrack).toHaveBeenCalledWith(
      '$ld:ai:graph:invocation_success',
      { kind: 'user', key: 'user-1' },
      expect.any(Object),
      1,
    );
    expect(mockTrack).toHaveBeenCalledWith(
      '$ld:ai:graph:node',
      { kind: 'user', key: 'user-1' },
      expect.objectContaining({ nodeKey: 'root', index: 0 }),
      1,
    );
    expect(mockTrack).not.toHaveBeenCalledWith(
      '$ld:ai:graph:path',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it('tags the graph span with the run identity so LaunchDarkly can link the trace to the config', async () => {
    const def = makeGraphDef();
    await toClaudeAgents(Promise.resolve(def), { context: { kind: 'user', key: 'user-1' } }).invoke('hello');
    expect(mockGraphSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.operation.type', 'gen_ai');
    expect(mockGraphSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.config.key', 'test-graph');
    expect(mockGraphSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.graph.key', 'test-graph');
    expect(mockGraphSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.run.id', expect.any(String));
    expect(mockGraphSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.variation.key', expect.any(String));
    expect(mockGraphSpan.setAttribute).toHaveBeenCalledWith('context.contextKeys.user', 'user-1');
    expect(mockGraphSpan.addEvent).toHaveBeenCalledWith('feature_flag', {
      'feature_flag.key': 'test-graph',
      'feature_flag.provider.name': 'LaunchDarkly',
      'feature_flag.set.id': 'env-123',
      'feature_flag.context.id': 'user-1',
      'feature_flag.contextKeys': '{"user":"user-1"}',
    });
  });

  it('keys the graph-level events to the graph, not the root node', async () => {
    await toClaudeAgents(Promise.resolve(makeGraphDef()), { context: { kind: 'user', key: 'user-1' } }).invoke('hello');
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
    mockQuery.mockImplementation(async function* () {
      throw new Error('boom');
    });
    await expect(
      toClaudeAgents(Promise.resolve(makeGraphDef()), { context: { kind: 'user', key: 'user-1' } }).invoke('hello'),
    ).rejects.toThrow('boom');
    const failures = mockTrack.mock.calls.filter((c: unknown[]) => c[0] === '$ld:ai:graph:invocation_failure');
    expect(failures).toHaveLength(1);
    expect(failures[0][2]).toEqual(expect.objectContaining({ configKey: 'test-graph', graphKey: 'test-graph' }));
  });

  it('records a sub-agent build error on the graph span, tracks it as a failure, and ends the span once', async () => {
    const def = makeGraphDef({
      reverseTraverse: async () => {
        throw new Error('setup boom');
      },
    });
    await expect(
      toClaudeAgents(Promise.resolve(def), { context: { kind: 'user', key: 'user-1' } }).invoke('hello'),
    ).rejects.toThrow('setup boom');
    expect(mockQuery).not.toHaveBeenCalled();
    expect(mockGraphSpan.end).toHaveBeenCalledTimes(1);
    expect(mockGraphSpan.recordException).toHaveBeenCalledTimes(1);
    expect(mockGraphSpan.recordException).toHaveBeenCalledWith(expect.any(Error));
    expect(mockGraphSpan.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'setup boom' });
    expect(mockGraphSpan.setStatus).not.toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    const failures = mockTrack.mock.calls.filter((c: unknown[]) => c[0] === '$ld:ai:graph:invocation_failure');
    expect(failures).toHaveLength(1);
    expect(failures[0][2]).toEqual(expect.objectContaining({ configKey: 'test-graph', graphKey: 'test-graph' }));
  });

  it('puts the environment id on every node and graph tracking event', async () => {
    const def = makeGraphDef();
    await toClaudeAgents(Promise.resolve(def), { context: { kind: 'user', key: 'user-1' } }).invoke('hello');
    expect(mockTrack).toHaveBeenCalled();
    for (const call of mockTrack.mock.calls) {
      expect(call[2]).toEqual(expect.objectContaining({ environmentId: 'env-123' }));
    }
  });

  // T9: invocation_failure tracking
  it('emits $ld:ai:graph:invocation_failure when the root query throws', async () => {
    const def = makeGraphDef();
    mockQuery.mockImplementation(async function* () {
      throw new Error('root failed');
    });

    await expect(
      toClaudeAgents(Promise.resolve(def), {
        context: { kind: 'user', key: 'user-1' },
      }).invoke('hello'),
    ).rejects.toThrow('root failed');

    expect(mockTrack).toHaveBeenCalledWith(
      '$ld:ai:graph:invocation_failure',
      { kind: 'user', key: 'user-1' },
      expect.any(Object),
      1,
    );
  });

  // Measured against Agent SDK 0.3.220: an Anthropic API failure arrives as a `success` result with
  // `is_error` set and the error text in `result`. The adapter used to return that text as the answer.
  const apiErrorRun = async function* () {
    yield {
      type: 'result',
      subtype: 'success',
      is_error: true,
      api_error_status: 400,
      result: 'Credit balance is too low',
      usage: { input_tokens: 0, output_tokens: 0 },
    };
  };

  it('fails the graph when the root result reports an API error', async () => {
    const def = makeGraphDef();
    mockQuery.mockImplementation(apiErrorRun);

    await expect(
      toClaudeAgents(Promise.resolve(def), { context: { kind: 'user', key: 'user-1' } }).invoke('hello'),
    ).rejects.toThrow(/Credit balance is too low/);

    const events = mockTrack.mock.calls.map((c: unknown[]) => c[0]);
    expect(events).toContain('$ld:ai:graph:invocation_failure');
    expect(events).not.toContain('$ld:ai:graph:invocation_success');
  });

  it('fails the graph when the root result has an error subtype', async () => {
    const def = makeGraphDef();
    mockQuery.mockImplementation(async function* () {
      yield {
        type: 'result',
        subtype: 'error_max_turns',
        is_error: true,
        errors: ['turn limit reached'],
        usage: { input_tokens: 5, output_tokens: 1 },
      };
    });

    await expect(toClaudeAgents(Promise.resolve(def)).invoke('hello')).rejects.toThrow(
      /error_max_turns.*turn limit reached/,
    );
  });

  it('fails a sub-agent tool call whose run reports an API error', async () => {
    const def = makeGraphDef();
    await toClaudeAgents(Promise.resolve(def)).invoke('hello');

    mockQuery.mockImplementation(apiErrorRun);
    const toolExecutor = mockTool.mock.calls[0][3] as (args: { input: string }) => Promise<unknown>;

    await expect(toolExecutor({ input: 'subtask' })).rejects.toThrow(/Credit balance is too low/);
  });

  // T10: system prompt forwarding from node instructions
  it('forwards config.instructions as systemPrompt to root query', async () => {
    const def = makeGraphDef();
    await toClaudeAgents(Promise.resolve(def)).invoke('hello');
    const rootQueryOpts = mockQuery.mock.calls[0][0].options;
    expect(rootQueryOpts.systemPrompt).toBe('Instructions for root');
  });

  // T11: final response comes from root query result
  it('returns the root query result as the final response', async () => {
    const def = makeGraphDef();
    mockQuery.mockImplementation(makeResultMessage('root answer'));
    const result = await toClaudeAgents(Promise.resolve(def)).invoke('hello');
    expect(result.response).toBe('root answer');
  });

  it('forwards history to the root query prompt as native Anthropic image blocks', async () => {
    const def = makeGraphDef();
    const history = [
      {
        role: 'user' as const,
        content: [
          { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png', data: 'abc123' } },
        ],
      },
    ];
    await toClaudeAgents(Promise.resolve(def)).invoke('describe', {}, history);
    const { prompt } = mockQuery.mock.calls[0][0];
    expect(typeof prompt === 'string').toBe(false);
    const chunks: unknown[] = [];
    for await (const chunk of prompt as AsyncIterable<unknown>) {
      chunks.push(chunk);
    }
    const serialized = JSON.stringify(chunks);
    expect(serialized).toContain('"type":"image"');
    expect(serialized).toContain('abc123');
  });

  it('runs the root with a plain string prompt when history is omitted', async () => {
    const def = makeGraphDef();
    await toClaudeAgents(Promise.resolve(def)).invoke('hello');
    expect(mockQuery.mock.calls[0][0].prompt).toBe('hello');
  });

  it('emits tool-call tracking when PreToolUse invokes a NativeTool stub', async () => {
    const root = makeNode('root', [makeEdge('root', 'leaf')]);
    root.config.tools = { 'web-search': { name: 'web-search', type: 'function', parameters: {} } };
    const def = makeGraphDef({ root });
    const webSearch = new NativeTool(Symbol('ws'), 'WebSearch');

    let capturedHooks: { PreToolUse?: Array<{ hooks: Array<(input: unknown) => Promise<unknown>> }> } | undefined;
    mockQuery.mockImplementation(async function* (queryArgs: { options?: { hooks?: typeof capturedHooks } }) {
      capturedHooks = queryArgs.options?.hooks;
      yield { type: 'result', subtype: 'success', result: 'ok', usage: { input_tokens: 1, output_tokens: 1 } };
    });

    await toClaudeAgents(Promise.resolve(def), {
      context: { kind: 'user', key: 'user-1' },
      toolHandlers: { 'web-search': webSearch },
    }).invoke('hello');

    expect(capturedHooks?.PreToolUse).toBeDefined();
    const hook = capturedHooks?.PreToolUse?.[0].hooks[0];
    await hook({ hook_event_name: 'PreToolUse', tool_name: 'WebSearch' });

    expect(mockTrack).toHaveBeenCalledWith(
      '$ld:ai:tool_call',
      { kind: 'user', key: 'user-1' },
      expect.objectContaining({ toolKey: 'web-search' }),
      1,
    );
  });

  it('does not send a registered native tool that the node does not attach', async () => {
    const root = makeNode('root', [makeEdge('root', 'leaf')]);
    root.config.tools = { read: { name: 'read', type: 'function', parameters: {} } };
    const def = makeGraphDef({ root });
    const sent: unknown[] = [];
    mockQuery.mockImplementation(async function* (queryArgs: { options?: { tools?: unknown } }) {
      sent.push(queryArgs.options?.tools);
      yield { type: 'result', subtype: 'success', result: 'ok', usage: { input_tokens: 1, output_tokens: 1 } };
    });

    await toClaudeAgents(Promise.resolve(def), {
      context: { kind: 'user', key: 'user-1' },
      toolHandlers: { read: new NativeTool(Symbol('read'), 'Read'), bash: new NativeTool(Symbol('bash'), 'Bash') },
    }).invoke('hello');

    expect(sent).toEqual([['Read']]);
  });

  // ── root === null guard ──────────────────────────────────────────────────────

  it('throws when def.root is null even when graph is enabled', async () => {
    const def = makeGraphDef({ root: null as any });
    await expect(toClaudeAgents(Promise.resolve(def)).invoke('hi')).rejects.toThrow(/root/i);
  });

  // ── config.tools forwarded to node ──────────────────────────────────────────

  it('calls buildToolMCP with node config.tools when present', async () => {
    const nodeWithTools = makeNode('leaf', []);
    (nodeWithTools as any).config.tools = {
      search: { name: 'search', type: 'function', parameters: {}, description: 'Search' },
    };
    const root = makeNode('root', [makeEdge('root', 'leaf')]);

    const def = makeGraphDef({
      root,
      getNode: (key: string) => (key === 'root' ? root : key === 'leaf' ? nodeWithTools : undefined),
      reverseTraverse: async (fn: any, ctx: any = {}) => {
        await fn(nodeWithTools, ctx);
        await fn(root, ctx);
        return undefined;
      },
    });

    const myToolFn = vi.fn().mockResolvedValue('result');
    await toClaudeAgents(Promise.resolve(def), {
      toolHandlers: { search: myToolFn },
    }).invoke('hello');

    // The tool executor for the 'leaf' sub-agent tool invokes query() with mcpServers
    // We verify via the tool executor that it calls query with mcpServers set
    const leafToolExecutor = mockTool.mock.calls[0][3] as (args: { input: string }) => Promise<unknown>;
    mockQuery.mockClear();
    // Re-invoke the executor so the query mock records new calls
    await leafToolExecutor({ input: 'sub task' });
    const queryCall = mockQuery.mock.calls[0];
    expect(queryCall[0].options.mcpServers).toBeDefined();
  });

  // ── config.messages system prompt ────────────────────────────────────────────

  it('uses config.messages system entries as systemPrompt when instructions absent', async () => {
    const nodeWithMessages = {
      key: 'leaf',
      config: {
        model: { name: 'claude-opus-4-5' },
        provider: { name: 'Anthropic' },
        messages: [{ role: 'system', content: 'From messages system.' }],
      },
      meta: { enabled: true, variationKey: 'v1', version: 1, mode: 'agent' },
      edges: [],
      isTerminal: () => true,
    } as any;
    const rootWithMessages = {
      key: 'root',
      config: {
        model: { name: 'claude-opus-4-5' },
        provider: { name: 'Anthropic' },
        messages: [{ role: 'system', content: 'Root system from messages.' }],
      },
      meta: { enabled: true, variationKey: 'v1', version: 1, mode: 'agent' },
      edges: [makeEdge('root', 'leaf')],
      isTerminal: () => false,
    } as any;

    const def = makeGraphDef({
      root: rootWithMessages,
      getNode: (key: string) => (key === 'root' ? rootWithMessages : nodeWithMessages),
      reverseTraverse: async (fn: any, ctx: any = {}) => {
        await fn(nodeWithMessages, ctx);
        await fn(rootWithMessages, ctx);
        return undefined;
      },
    });

    await toClaudeAgents(Promise.resolve(def)).invoke('hello');

    // Root query receives systemPrompt from messages
    const rootQueryOpts = mockQuery.mock.calls[0][0].options;
    expect(rootQueryOpts.systemPrompt).toBe('Root system from messages.');
  });

  // ── Per-node token/duration tracking ─────────────────────────────────────────

  it('tracks each node entry under its own run id and the graph-level events under the graph run id', async () => {
    const ctx = { kind: 'user' as const, key: 'u3' };
    const webSearch = { 'web-search': { name: 'web-search', type: 'function' as const, parameters: {} } };
    const leaf = makeNode('leaf');
    leaf.config.tools = webSearch;
    const root = makeNode('root', [makeEdge('root', 'leaf')]);
    root.config.tools = webSearch;
    const def = makeGraphDef({
      root,
      getNode: (key: string) => (key === 'root' ? root : key === 'leaf' ? leaf : undefined),
    });
    const reverseTraverse: GraphDefinition['reverseTraverse'] = async (fn, c = {}) => {
      await fn(leaf, c);
      await fn(root, c);
      return undefined;
    };
    def.reverseTraverse = reverseTraverse;

    // Each node calls its native tool; the root hands off to the leaf mid-run.
    mockQuery.mockImplementation(async function* (queryArgs: { options: any }) {
      await queryArgs.options.hooks?.PreToolUse?.[0].hooks[0]({
        hook_event_name: 'PreToolUse',
        tool_name: 'WebSearch',
      });
      if (queryArgs.options.systemPrompt === 'Instructions for root') {
        const leafExecutor = mockTool.mock.calls[0][3] as (args: { input: string }) => Promise<unknown>;
        await leafExecutor({ input: 'subtask' });
      }
      yield { type: 'result', subtype: 'success', result: 'ok', usage: { input_tokens: 1, output_tokens: 2 } };
    });

    const runner = toClaudeAgents(Promise.resolve(def), {
      context: ctx,
      toolHandlers: { 'web-search': new NativeTool(Symbol('ws'), 'WebSearch') },
    });
    await runner.invoke('hello');

    const graphRunId = mockGraphSpan.setAttribute.mock.calls.find(
      (c: unknown[]) => c[0] === 'launchdarkly.run.id',
    )?.[1];
    expect(graphRunId).toEqual(expect.any(String));
    const nodeCalls = mockTrack.mock.calls.filter((c: unknown[]) => NODE_EVENT.test(c[0] as string));
    expect(nodeCalls.filter((c: unknown[]) => c[0] === '$ld:ai:tool_call')).toHaveLength(2);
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
    mockTool.mockClear();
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

  it('gives each sub-agent entry its own run id across three nodes, with a sub-agent entered twice', async () => {
    const ctx = { kind: 'user' as const, key: 'u3' };
    const a = makeNode('a');
    const b = makeNode('b');
    const root = makeNode('root', [makeEdge('root', 'a'), makeEdge('root', 'b')]);
    const def = makeGraphDef({
      root,
      getNode: (key: string) => ({ root, a, b })[key as 'root' | 'a' | 'b'],
      reverseTraverse: async (fn, c = {}) => {
        await fn(a, c);
        await fn(b, c);
        await fn(root, c);
        return undefined;
      },
    });
    const executor = (name: string) =>
      mockTool.mock.calls.find((c: unknown[]) => c[0] === name)?.[3] as (args: { input: string }) => Promise<unknown>;
    // The root calls a, then b, then a again.
    mockQuery.mockImplementation(async function* (queryArgs: { options: any }) {
      if (queryArgs.options.systemPrompt === 'Instructions for root') {
        await executor('a')({ input: 'first' });
        await executor('b')({ input: 'second' });
        await executor('a')({ input: 'third' });
      }
      yield { type: 'result', subtype: 'success', result: 'ok', usage: { input_tokens: 1, output_tokens: 2 } };
    });

    await toClaudeAgents(Promise.resolve(def), { context: ctx }).invoke('hello');

    const successes = mockTrack.mock.calls.filter((c: unknown[]) => c[0] === '$ld:ai:generation:success');
    expect(successes.map((c: any[]) => c[2].configKey)).toEqual(['a', 'b', 'a', 'root']);
    expect(new Set(successes.map((c: any[]) => c[2].runId)).size).toBe(4);
    const graphRunId = mockGraphSpan.setAttribute.mock.calls.find(
      (c: unknown[]) => c[0] === 'launchdarkly.run.id',
    )?.[1];
    for (const call of successes) expect(call[2].runId).not.toBe(graphRunId);
  });

  // A non-Anthropic sub-agent runs through runNode, which tracks its call under its own run id.
  it('does not track node-level events for a non-Anthropic sub-agent that runNode already tracked', async () => {
    const ctx = { kind: 'user' as const, key: 'u3' };
    const def = makeGraphDef();
    const leaf = def.getNode('leaf')!;
    leaf.config = { ...leaf.config, model: { name: 'gpt-4o' }, provider: { name: 'OpenAI' } };
    const leafRunNode = vi.mocked(def.runNode);
    leafRunNode.mockResolvedValue({ response: 'leaf answer', usage: { input: 1, output: 1, total: 2 } } as any);
    mockQuery.mockImplementation(async function* () {
      const leafExecutor = mockTool.mock.calls[0][3] as (args: { input: string }) => Promise<unknown>;
      await leafExecutor({ input: 'subtask' });
      yield { type: 'result', subtype: 'success', result: 'ok', usage: { input_tokens: 1, output_tokens: 2 } };
    });

    await toClaudeAgents(Promise.resolve(def), { context: ctx }).invoke('hello');

    expect(leafRunNode).toHaveBeenCalledWith(leaf, 'subtask', expect.anything());
    const nodeEvents = mockTrack.mock.calls.filter((c: unknown[]) => NODE_EVENT.test(c[0] as string));
    expect(nodeEvents.filter((c: any[]) => c[2].configKey === 'leaf')).toEqual([]);
    expect(nodeEvents.filter((c: any[]) => c[2].configKey === 'root').map((c: unknown[]) => c[0])).toContain(
      '$ld:ai:generation:success',
    );
  });

  it('emits per-node $ld:ai:generation:success and $ld:ai:duration:total after root runs', async () => {
    const ctx = { kind: 'user' as const, key: 'u2' };
    mockQuery.mockImplementation(makeResultMessage('ok', { input_tokens: 3, output_tokens: 4 }));
    const def = makeGraphDef();
    await toClaudeAgents(Promise.resolve(def), { context: ctx }).invoke('hello');

    const eventNames = mockTrack.mock.calls.map((c: any[]) => c[0]);
    expect(eventNames).toContain('$ld:ai:generation:success');
    expect(eventNames).toContain('$ld:ai:duration:total');
    expect(eventNames).toContain('$ld:ai:tokens:total');
    expect(eventNames).toContain('$ld:ai:tokens:input');
    expect(eventNames).toContain('$ld:ai:tokens:output');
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
        model: { name: 'claude-opus-4-5' },
        provider: { name: 'Anthropic' },
        instructions: 'x',
        tools: { own },
        skills: [{ key: 'weather', version: 1 }],
        _ldMeta: { enabled: true, variationKey: 'v1', version: 1, mode: 'agent' },
      },
      child: {
        model: { name: 'claude-opus-4-5' },
        provider: { name: 'Anthropic' },
        instructions: 'x',
        _ldMeta: { enabled: true, variationKey: 'v1', version: 1, mode: 'agent' },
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
      await toClaudeAgents(Promise.resolve(def), { toolHandlers: { 'get-weather': vi.fn(), own: vi.fn() } }).invoke(
        'hi',
      );
      // The child only runs when the root calls its sub-agent tool.
      const childExecutor = mockTool.mock.calls.find((c) => c[0] === 'child')?.[3] as (args: {
        input: string;
      }) => Promise<unknown>;
      await childExecutor({ input: 'sub task' });
    } finally {
      // Drops the client and the skill store, so later tests start clean.
      await shutdown();
    }

    const [rootQuery, childQuery] = mockQuery.mock.calls.map((c) => c[0].options);
    expect(rootQuery.allowedTools).toEqual([
      'mcp__tool-mcp__own',
      'mcp__tool-mcp__get-weather',
      'mcp__subagents__child',
    ]);
    expect(Object.keys(rootQuery.mcpServers)).toEqual(['tool-mcp', 'subagents']);
    expect(childQuery.allowedTools).toBeUndefined();
    expect(childQuery.mcpServers).toBeUndefined();
  });

  describe('a node that fails or is cancelled', () => {
    const ctx = { kind: 'user' as const, key: 'user-1' };
    const nodeEvents = (key: string) =>
      mockTrack.mock.calls
        .filter((c: unknown[]) => (c[2] as { configKey?: string }).configKey === key && NODE_EVENT.test(c[0] as string))
        .map((c: unknown[]) => [c[0], c[3]]);

    it('reports a root that fails after a response with what it spent, and the graph failure', async () => {
      const def = makeGraphDef();
      mockQuery.mockImplementation(async function* () {
        const usage = { input_tokens: 40, output_tokens: 6 };
        // Two blocks of one response repeat its usage; it counts once.
        yield { type: 'assistant', message: { id: 'msg_1', usage, content: [] } };
        yield { type: 'assistant', message: { id: 'msg_1', usage, content: [] } };
        throw Object.assign(new Error('overloaded'), { status: 529 });
      });

      await expect(toClaudeAgents(Promise.resolve(def), { context: ctx }).invoke('hello')).rejects.toThrow(
        'overloaded',
      );

      expect(nodeEvents('root')).toEqual([
        ['$ld:ai:duration:total', expect.any(Number)],
        ['$ld:ai:generation:error', 1],
        ['$ld:ai:tokens:total', 46],
        ['$ld:ai:tokens:input', 40],
        ['$ld:ai:tokens:output', 6],
      ]);
      const graphEvents = mockTrack.mock.calls
        .map((c: unknown[]) => c[0])
        .filter((n: string) => n.startsWith('$ld:ai:graph:'));
      expect(graphEvents.slice(-2)).toEqual(['$ld:ai:graph:duration:total', '$ld:ai:graph:invocation_failure']);
      expect(mockGraphSpan.setAttribute).toHaveBeenCalledWith('error.type', 'Error');
      expect(mockGraphSpan.setAttribute).toHaveBeenCalledWith('http.response.status_code', 529);
    });

    it('reports the run total of an error result as spent', async () => {
      const def = makeGraphDef();
      mockQuery.mockImplementation(async function* () {
        yield {
          type: 'result',
          subtype: 'error_max_turns',
          is_error: true,
          errors: ['limit'],
          usage: { input_tokens: 9, output_tokens: 2 },
        };
      });

      await expect(toClaudeAgents(Promise.resolve(def), { context: ctx }).invoke('hello')).rejects.toThrow();

      expect(nodeEvents('root').map(([name]) => name)).toEqual([
        '$ld:ai:duration:total',
        '$ld:ai:generation:error',
        '$ld:ai:tokens:total',
        '$ld:ai:tokens:input',
        '$ld:ai:tokens:output',
      ]);
    });

    it('sends no node token events for a node that fails before any response', async () => {
      const def = makeGraphDef();
      mockQuery.mockImplementation(async function* () {
        throw new TypeError('spawn failed');
      });

      await expect(toClaudeAgents(Promise.resolve(def), { context: ctx }).invoke('hello')).rejects.toThrow();

      expect(nodeEvents('root').map(([name]) => name)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
      expect(mockGraphSpan.setAttribute).toHaveBeenCalledWith('error.type', 'TypeError');
    });

    it('reports a failed sub-agent under its own run id and leaves the root alone', async () => {
      const def = makeGraphDef();
      await toClaudeAgents(Promise.resolve(def), { context: ctx }).invoke('hello');
      mockTrack.mockClear();
      mockQuery.mockImplementation(async function* () {
        yield {
          type: 'assistant',
          message: { id: 'msg_2', usage: { input_tokens: 3, output_tokens: 1 }, content: [] },
        };
        throw new Error('sub-agent down');
      });
      const toolExecutor = mockTool.mock.calls[0][3] as (args: { input: string }) => Promise<unknown>;

      await expect(toolExecutor({ input: 'subtask' })).rejects.toThrow('sub-agent down');

      expect(nodeEvents('leaf').map(([name]) => name)).toEqual([
        '$ld:ai:duration:total',
        '$ld:ai:generation:error',
        '$ld:ai:tokens:total',
        '$ld:ai:tokens:input',
        '$ld:ai:tokens:output',
      ]);
      expect(nodeEvents('root')).toEqual([]);
    });

    it('reports a cancelled run on the graph span', async () => {
      const def = makeGraphDef();
      mockQuery.mockImplementation(async function* () {
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      });

      await expect(toClaudeAgents(Promise.resolve(def), { context: ctx }).invoke('hello')).rejects.toThrow('aborted');

      expect(mockGraphSpan.setAttribute).toHaveBeenCalledWith('error.type', 'cancelled');
      expect(mockGraphSpan.setAttribute).toHaveBeenCalledWith('launchdarkly.run.cancelled', true);
      expect(nodeEvents('root').map(([name]) => name)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
    });
  });
});
