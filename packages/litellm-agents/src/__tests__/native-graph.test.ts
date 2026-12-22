import { createHash } from 'node:crypto';
import { trace } from '@opentelemetry/api';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { agentArgs, clientArgs, handoffs, modelArgs, mockRun, mockTool, mockTrack, runnerArgs, runnerListeners } =
  vi.hoisted(() => ({
    agentArgs: [] as Array<Record<string, unknown>>,
    clientArgs: [] as Array<Record<string, unknown>>,
    handoffs: [] as unknown[],
    modelArgs: [] as Array<unknown[]>,
    mockRun: vi.fn(),
    mockTool: vi.fn(({ execute, ...definition }) => ({ ...definition, execute })),
    mockTrack: vi.fn(),
    runnerArgs: [] as Array<Record<string, unknown>>,
    runnerListeners: {} as Record<string, (...args: unknown[]) => void>,
  }));

vi.mock('openai', () => ({
  default: class {
    constructor(options: Record<string, unknown>) {
      clientArgs.push(options);
    }
  },
}));

vi.mock('@openai/agents', () => ({
  Agent: class {
    name: string;
    constructor(options: Record<string, unknown>) {
      this.name = String(options.name);
      agentArgs.push(options);
    }
  },
  OpenAIChatCompletionsModel: class {
    constructor(...args: unknown[]) {
      modelArgs.push(args);
    }
  },
  Runner: class {
    run = mockRun;
    on(name: string, listener: (...args: unknown[]) => void) {
      runnerListeners[name] = listener;
    }
    constructor(options: Record<string, unknown>) {
      runnerArgs.push(options);
    }
  },
  handoff: vi.fn((agent: unknown) => {
    handoffs.push(agent);
    return { agent };
  }),
  setTracingDisabled: vi.fn(),
  tool: mockTool,
}));

vi.mock('@launchdarkly/ai-server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@launchdarkly/ai-server')>()),
  getClient: () => ({ track: mockTrack }),
}));

import {
  type GraphDefinition,
  type GraphNode,
  InMemorySkillStore,
  initClient,
  NATIVE_TOOL_KEY,
  NativeTool,
  resolveGraph,
  setSkillStore,
  shutdown,
} from '@launchdarkly/ai-server';
import { toLiteLLMAgents } from '../native-graph.js';
import { expectNoNeverForwardedValue, NEVER_FORWARDED_PARAMETERS } from './never-forwarded.js';

function node(key: string, model: string, children: string[] = [], withTool = false) {
  return {
    config: {
      instructions: `Instructions for ${key}`,
      model: { name: model },
      provider: { name: model.split('/')[0] },
      ...(withTool
        ? {
            tools: {
              search: {
                description: 'Search',
                name: 'search',
                parameters: { properties: {}, type: 'object' },
                type: 'function',
              },
            },
          }
        : {}),
    },
    edges: children.map((targetKey) => ({ key: `${key}-${targetKey}`, targetKey })),
    isTerminal: () => children.length === 0,
    key,
    meta: { variationKey: `${key}-variation`, version: 1 },
  };
}

function graphDefinition(): GraphDefinition {
  const leaf = node('leaf', 'gemini/leaf-alias');
  const root = node('root', 'anthropic/root-alias', ['leaf'], true);
  const definition = {
    enabled: true,
    getNode: (key: string) => (key === 'root' ? root : key === 'leaf' ? leaf : null),
    key: 'litellm-graph',
    reverseTraverse: async <T>(visit: (value: typeof root, context: Record<string, T>) => Promise<void>) => {
      const context: Record<string, T> = {};
      await visit(leaf, context);
      await visit(root, context);
    },
    root,
  };
  return definition as unknown as GraphDefinition;
}

describe('toLiteLLMAgents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    agentArgs.length = 0;
    clientArgs.length = 0;
    handoffs.length = 0;
    modelArgs.length = 0;
    runnerArgs.length = 0;
    mockRun.mockResolvedValue({
      finalOutput: 'graph answer',
      state: { usage: { inputTokens: 9, outputTokens: 4, totalTokens: 13 } },
    });
  });

  it('rejects disabled and rootless definitions', async () => {
    const definition = graphDefinition();
    await expect(
      toLiteLLMAgents(Promise.resolve({ ...definition, enabled: false } as never), { client: {} as never }).invoke('q'),
    ).rejects.toThrow(/disabled|litellm-graph/i);
    await expect(
      toLiteLLMAgents(Promise.resolve({ ...definition, root: null } as never), { client: {} as never }).invoke('q'),
    ).rejects.toThrow(/root/i);
  });

  it('creates one Agent per node with node-authoritative LiteLLM models', async () => {
    const client = { marker: 'proxy' };
    await toLiteLLMAgents(Promise.resolve(graphDefinition()), { client: client as never }).invoke('q');
    expect(agentArgs).toHaveLength(2);
    expect(modelArgs).toContainEqual([client, 'gemini/leaf-alias']);
    expect(modelArgs).toContainEqual([client, 'anthropic/root-alias']);
    expect(JSON.stringify(modelArgs)).not.toContain('gpt-');
  });

  it("prepends each Bedrock node's cross-region prefix to its model id", async () => {
    const definition = graphDefinition();
    const root = definition.root as unknown as ReturnType<typeof node>;
    Object.assign(root.config, {
      model: { name: 'bedrock/anthropic.claude-opus-5-5', region: 'global' },
      provider: { name: 'Bedrock' },
    });
    const client = { marker: 'proxy' };
    await toLiteLLMAgents(Promise.resolve(definition), { client: client as never }).invoke('q');
    expect(modelArgs).toContainEqual([client, 'bedrock/global.anthropic.claude-opus-5-5']);
    expect(modelArgs).toContainEqual([client, 'gemini/leaf-alias']);
  });

  it('uses one proxy-configured client and never constructs a default OpenAI path', async () => {
    await toLiteLLMAgents(Promise.resolve(graphDefinition()), {
      apiKey: 'proxy-key',
      baseURL: 'https://litellm.example.test/v1',
    }).invoke('q');
    expect(clientArgs).toEqual([
      expect.objectContaining({
        apiKey: 'proxy-key',
        baseURL: 'https://litellm.example.test/v1',
      }),
    ]);
    expect(JSON.stringify(clientArgs)).not.toContain('api.openai.com');
    expect(runnerArgs[0]).toEqual(expect.objectContaining({ modelProvider: expect.anything() }));
  });

  it('resolves clientFactory independently for the adapter invocation', async () => {
    const client = { id: 'isolated-router' };
    const clientFactory = vi.fn().mockReturnValue(client);
    await toLiteLLMAgents(Promise.resolve(graphDefinition()), { clientFactory }).invoke('q');
    expect(clientFactory).toHaveBeenCalledOnce();
    expect(modelArgs.every(([boundClient]) => boundClient === client)).toBe(true);
  });

  it('wires terminal and non-terminal handoffs and runs the root agent', async () => {
    await toLiteLLMAgents(Promise.resolve(graphDefinition()), { client: {} as never }).invoke('hello');
    expect(agentArgs[0]).toMatchObject({ handoffs: [] });
    expect(agentArgs[1]).toMatchObject({ handoffs: [expect.anything()] });
    expect(handoffs).toHaveLength(1);
    expect(mockRun).toHaveBeenCalledWith(expect.objectContaining({ name: 'root' }), 'hello');
    await expect((runnerArgs[0].modelProvider as { getModel: () => Promise<unknown> }).getModel()).resolves.toBe(
      agentArgs[1].model,
    );
  });

  // The cross-SDK LiteLLM Agents list: a native adapter uses the
  // same list as the handler.
  it("forwards exactly the LiteLLM Agents keys from each node's model.parameters", async () => {
    const definition = graphDefinition();
    const parameters = {
      frequency_penalty: 0.1,
      max_tokens: 256,
      max_turns: 4,
      parallel_tool_calls: false,
      presence_penalty: 0.2,
      reasoning: { effort: 'low', summary: 'auto' },
      temperature: 0.4,
      text: { verbosity: 'high' },
      tool_choice: 'auto',
      top_p: 0.9,
      verbosity: 'low',
      store: true,
      made_up_key: 1,
    };
    (definition.root!.config.model as any).parameters = parameters;
    (definition.getNode('leaf')!.config.model as any).parameters = { ...parameters, max_turns: 9 };
    await toLiteLLMAgents(Promise.resolve(definition), { client: {} as never }).invoke('q');
    const expected = {
      frequencyPenalty: 0.1,
      maxTokens: 256,
      parallelToolCalls: false,
      presencePenalty: 0.2,
      reasoning: { effort: 'low' },
      temperature: 0.4,
      text: { verbosity: 'high' },
      toolChoice: 'auto',
      topP: 0.9,
    };
    expect(agentArgs.map((args) => args.modelSettings)).toEqual([expected, expected]);
    // One run drives the whole graph, so only the root's turn limit applies.
    expect(mockRun.mock.calls[0][2]).toEqual({ maxTurns: 4 });
  });

  it('never forwards a key from any never-forward category from any node', async () => {
    const definition = graphDefinition();
    (definition.root!.config.model as any).parameters = { ...NEVER_FORWARDED_PARAMETERS, temperature: 0.3 };
    (definition.getNode('leaf')!.config.model as any).parameters = NEVER_FORWARDED_PARAMETERS;
    await toLiteLLMAgents(Promise.resolve(definition), { client: {} as never }).invoke('q');
    expect(agentArgs.map((args) => args.modelSettings)).toEqual([{}, { temperature: 0.3 }]);
    for (const args of agentArgs) {
      // The adapter sets `instructions` itself; the deep check proves it does not carry the config's value.
      expectNoNeverForwardedValue(args, ['instructions']);
    }
    for (const args of modelArgs) expectNoNeverForwardedValue(args);
    expect(mockRun.mock.calls[0]).toHaveLength(2);
  });

  it('converts node tools with the supplied local handlers', async () => {
    const search = vi.fn().mockResolvedValue('found');
    await toLiteLLMAgents(Promise.resolve(graphDefinition()), {
      client: {} as never,
      toolHandlers: { search },
    }).invoke('q');
    expect(mockTool).toHaveBeenCalledWith(expect.objectContaining({ name: 'search', errorFunction: null }));
    await expect(mockTool.mock.results[0].value.execute({ query: 'x' })).resolves.toBe('found');
  });

  it('never registers a NativeTool as a node tool, and warns once per tool key', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const native = new NativeTool(Symbol('web'), 'web_search');
    // The tracking stub core's wrapToolHandlers makes from a NativeTool.
    const stub = Object.assign(() => undefined, { [NATIVE_TOOL_KEY]: native });
    const graph = () => {
      const g = graphDefinition();
      (g.root as any).config.tools = {
        ...(g.root as any).config.tools,
        fetch: { name: 'fetch', type: 'function', parameters: { type: 'object' } },
      };
      return g;
    };
    await toLiteLLMAgents(Promise.resolve(graph()), {
      client: {} as never,
      toolHandlers: { fetch: vi.fn(), search: stub },
    }).invoke('q');
    await toLiteLLMAgents(Promise.resolve(graph()), {
      client: {} as never,
      toolHandlers: { fetch: vi.fn(), search: native },
    }).invoke('q');
    expect(mockTool.mock.calls.map(([options]: any[]) => options.name)).toEqual(['fetch', 'fetch']);
    expect(warn.mock.calls.filter(([message]) => String(message).includes('"search"'))).toHaveLength(1);
    warn.mockRestore();
  });

  it('never gives the SDK a registered tool the node does not attach', async () => {
    const definition = graphDefinition();
    (definition.root as any).config.tools = {
      safe: { name: 'safe', type: 'function', parameters: { type: 'object' } },
    };
    const privileged = vi.fn();
    await toLiteLLMAgents(Promise.resolve(definition), {
      client: {} as never,
      toolHandlers: { safe: vi.fn(), privileged },
    }).invoke('q');
    expect(agentArgs.flatMap((args) => ((args.tools ?? []) as any[]).map((t) => t.name))).toEqual(['safe']);
    expect(privileged).not.toHaveBeenCalled();
  });

  it('never gives the SDK a node tool whose name is only an inherited object property', async () => {
    const definition = graphDefinition();
    (definition.root as any).config.tools = {
      constructor: { name: 'constructor', type: 'function', parameters: { type: 'object' } },
    };
    await toLiteLLMAgents(Promise.resolve(definition), { client: {} as never, toolHandlers: {} }).invoke('q');
    expect(agentArgs.flatMap((args) => ((args.tools ?? []) as any[]).map((t) => t.name))).not.toContain('constructor');
  });

  it('forwards structured history to the root run', async () => {
    const history = [
      {
        content: [
          { source: { data: 'image-data', media_type: 'image/png', type: 'base64' as const }, type: 'image' as const },
        ],
        role: 'user' as const,
      },
    ];
    await toLiteLLMAgents(Promise.resolve(graphDefinition()), { client: {} as never }).invoke('describe', {}, history);
    const input = mockRun.mock.calls[0][1];
    expect(Array.isArray(input)).toBe(true);
    expect(JSON.stringify(input)).toContain('input_image');
    expect(JSON.stringify(input)).toContain('image-data');
  });

  it('filters system history and does not append an empty user turn', async () => {
    const history = [
      { content: 'ignore this', role: 'system' as const },
      { content: 'complete user turn', role: 'user' as const },
    ];
    await toLiteLLMAgents(Promise.resolve(graphDefinition()), { client: {} as never }).invoke('', {}, history);

    expect(mockRun.mock.calls[0][1]).toEqual([
      {
        role: 'user',
        content: [{ type: 'input_text', text: 'complete user turn' }],
      },
    ]);
  });

  it('composes root config messages before runtime history', async () => {
    const definition = graphDefinition();
    const root = definition.root as GraphNode;
    delete (root.config as { instructions?: string }).instructions;
    Object.assign(root.config, {
      messages: [
        { content: 'System {{name}}', role: 'system' },
        { content: 'Configured {{name}}', role: 'user' },
      ],
    });
    await toLiteLLMAgents(Promise.resolve(definition), { client: {} as never }).invoke('follow up', { name: 'Ada' }, [
      { content: 'earlier answer', role: 'assistant' },
    ]);

    expect(mockRun.mock.calls[0][1]).toEqual([
      { content: [{ text: 'Configured Ada', type: 'input_text' }], role: 'user' },
      { content: [{ text: 'earlier answer', type: 'output_text' }], role: 'assistant' },
      { content: [{ text: 'follow up', type: 'input_text' }], role: 'user' },
    ]);
  });

  it('returns normalized graph output and usage', async () => {
    const response = await toLiteLLMAgents(Promise.resolve(graphDefinition()), { client: {} as never }).invoke('q');
    expect(response).toEqual({
      response: 'graph answer',
      usage: { input: 9, output: 4, total: 13 },
    });
  });

  describe('LaunchDarkly telemetry', () => {
    const context = { key: 'user-1', kind: 'user' };
    const events = () =>
      mockTrack.mock.calls.map(([name, , data]) => [name, (data as { configKey: string }).configKey]);

    beforeEach(() => {
      mockRun.mockImplementation(async () => {
        runnerListeners.agent_start?.({}, { name: 'root' });
        runnerListeners.agent_handoff?.({}, { name: 'root' }, { name: 'leaf' });
        runnerListeners.agent_start?.({}, { name: 'leaf' });
        runnerListeners.agent_end?.({}, { name: 'leaf' }, 'graph answer');
        return { finalOutput: 'graph answer', state: { usage: { inputTokens: 9, outputTokens: 4, totalTokens: 13 } } };
      });
    });

    it('tracks nodes in path order, including the handoff target, and graph totals on the graph key', async () => {
      await toLiteLLMAgents(Promise.resolve(graphDefinition()), { client: {} as never, context }).invoke('q');
      expect(events()).toEqual([
        ['$ld:ai:graph:node', 'root'],
        ['$ld:ai:generation:success', 'root'],
        ['$ld:ai:graph:node', 'leaf'],
        ['$ld:ai:graph:handoff_success', 'root'],
        ['$ld:ai:generation:success', 'leaf'],
        ['$ld:ai:graph:duration:total', 'litellm-graph'],
        ['$ld:ai:graph:total_tokens', 'litellm-graph'],
        ['$ld:ai:graph:invocation_success', 'litellm-graph'],
      ]);
      const nodes = mockTrack.mock.calls.filter(([name]) => name === '$ld:ai:graph:node');
      expect(nodes.map(([, , data]) => (data as { index: number }).index)).toEqual([0, 1]);
      const totalTokens = mockTrack.mock.calls.find(([name]) => name === '$ld:ai:graph:total_tokens');
      expect(totalTokens?.[3]).toBe(13);
    });

    it('tracks each node entry under its own run id and the graph-level events under the graph run id', async () => {
      mockRun.mockImplementation(async () => {
        // The SDK's real order: agent_end fires only for the agent that gives the final output.
        runnerListeners.agent_start?.({}, { name: 'root' });
        runnerListeners.agent_handoff?.({}, { name: 'root' }, { name: 'leaf' });
        runnerListeners.agent_start?.({}, { name: 'leaf' });
        runnerListeners.agent_end?.({}, { name: 'leaf' }, 'graph answer');
        return { finalOutput: 'graph answer', state: { usage: { inputTokens: 9, outputTokens: 4, totalTokens: 13 } } };
      });
      type Data = { runId: string; configKey: string; graphKey: string };
      const nodeEvent = /^\$ld:ai:(generation:|duration:total$|tokens:|tool_call)/;
      const nodeCalls = () => mockTrack.mock.calls.filter(([name]) => nodeEvent.test(name as string));
      const graphCalls = () => mockTrack.mock.calls.filter(([name]) => (name as string).startsWith('$ld:ai:graph:'));
      const span = {
        setAttribute: vi.fn(),
        addEvent: vi.fn(),
        setStatus: vi.fn(),
        recordException: vi.fn(),
        end: vi.fn(),
      };
      const getTracer = vi.spyOn(trace, 'getTracer').mockReturnValue({
        startActiveSpan: (_name: string, fn: (s: unknown) => unknown) => fn(span),
      } as never);
      const runner = toLiteLLMAgents(Promise.resolve(graphDefinition()), { client: {} as never, context });
      try {
        await runner.invoke('q');
      } finally {
        getTracer.mockRestore();
      }

      const graphRunId = span.setAttribute.mock.calls.find(([name]) => name === 'launchdarkly.run.id')?.[1];
      expect(graphRunId).toEqual(expect.any(String));
      expect(new Set(graphCalls().map(([, , data]) => (data as Data).runId))).toEqual(new Set([graphRunId]));
      const runIdsByNode = new Map<string, Set<string>>();
      for (const [, , raw] of nodeCalls()) {
        const data = raw as Data;
        expect(data.graphKey).toBe('litellm-graph');
        expect(data.runId).not.toBe(graphRunId);
        runIdsByNode.set(data.configKey, (runIdsByNode.get(data.configKey) ?? new Set()).add(data.runId));
      }
      expect([...runIdsByNode.keys()].sort()).toEqual(['leaf', 'root']);
      expect(runIdsByNode.get('root')?.size).toBe(1);
      expect(runIdsByNode.get('leaf')?.size).toBe(1);
      expect(new Set(nodeCalls().map(([, , data]) => (data as Data).runId)).size).toBe(2);

      // A second invocation mints two new node run ids and a new graph run id.
      await runner.invoke('again');
      const allNodeRunIds = new Set(nodeCalls().map(([, , data]) => (data as Data).runId));
      const allGraphRunIds = new Set(graphCalls().map(([, , data]) => (data as Data).runId));
      expect(allNodeRunIds.size).toBe(4);
      expect(allGraphRunIds.size).toBe(2);
      for (const id of allGraphRunIds) expect(allNodeRunIds.has(id)).toBe(false);
    });

    it('gives root → leaf → root three distinct node run ids, the re-entry minted at the handoff without a start hook', async () => {
      mockRun.mockImplementation(async () => {
        // Each handoff ends the node it leaves; agent_end fires only for the final agent.
        // The leaf and the root's second entry come through handoffs with no start hook.
        runnerListeners.agent_start?.({}, { name: 'root' });
        runnerListeners.agent_handoff?.({}, { name: 'root' }, { name: 'leaf' });
        runnerListeners.agent_handoff?.({}, { name: 'leaf' }, { name: 'root' });
        runnerListeners.agent_end?.({}, { name: 'root' }, 'graph answer');
        return { finalOutput: 'graph answer', state: { usage: { inputTokens: 9, outputTokens: 4, totalTokens: 13 } } };
      });
      await toLiteLLMAgents(Promise.resolve(graphDefinition()), { client: {} as never, context }).invoke('q');

      type Data = { runId: string; configKey: string };
      const successes = mockTrack.mock.calls.filter(([name]) => name === '$ld:ai:generation:success');
      expect(successes.map(([, , data]) => (data as Data).configKey)).toEqual(['root', 'leaf', 'root']);
      expect(new Set(successes.map(([, , data]) => (data as Data).runId)).size).toBe(3);
    });

    it('tracks an invocation failure when setup fails before the run', async () => {
      const saved = process.env.LITELLM_BASE_URL;
      delete process.env.LITELLM_BASE_URL;
      try {
        await expect(toLiteLLMAgents(Promise.resolve(graphDefinition()), { context }).invoke('q')).rejects.toThrow(
          /baseURL/,
        );
      } finally {
        if (saved !== undefined) process.env.LITELLM_BASE_URL = saved;
      }
      expect(events()).toEqual([
        ['$ld:ai:graph:duration:total', 'litellm-graph'],
        ['$ld:ai:graph:invocation_failure', 'litellm-graph'],
      ]);
      expect(mockRun).not.toHaveBeenCalled();
    });

    it('tracks an invocation failure when the run throws', async () => {
      mockRun.mockRejectedValue(new Error('proxy down'));
      await expect(
        toLiteLLMAgents(Promise.resolve(graphDefinition()), { client: {} as never, context }).invoke('q'),
      ).rejects.toThrow('proxy down');
      expect(events()).toEqual([
        ['$ld:ai:graph:duration:total', 'litellm-graph'],
        ['$ld:ai:graph:invocation_failure', 'litellm-graph'],
      ]);
    });

    describe('a node that fails or is cancelled', () => {
      const nodeEvents = (key: string) =>
        mockTrack.mock.calls
          .filter(
            ([name, , data]) =>
              (data as { configKey: string }).configKey === key && !String(name).startsWith('$ld:ai:graph:'),
          )
          .map(([name, , , value]) => [name, value]);

      /** Root runs a turn (live usage 30/4) and hands off; the leaf then fails with `error`. */
      const failInLeaf = (error: unknown, leafSpent = { inputTokens: 0, outputTokens: 0 }) => {
        mockRun.mockImplementation(async () => {
          const runCtx = { usage: { inputTokens: 0, outputTokens: 0 } };
          runnerListeners.agent_start?.(runCtx, { name: 'root' });
          runCtx.usage.inputTokens = 30;
          runCtx.usage.outputTokens = 4;
          runnerListeners.agent_handoff?.(runCtx, { name: 'root' }, { name: 'leaf' });
          runCtx.usage.inputTokens += leafSpent.inputTokens;
          runCtx.usage.outputTokens += leafSpent.outputTokens;
          throw error;
        });
      };

      it('reports the failing node with what it spent since it was entered, and keeps the earlier success', async () => {
        failInLeaf(Object.assign(new Error('rate limited'), { status: 429 }), { inputTokens: 12, outputTokens: 3 });

        await expect(
          toLiteLLMAgents(Promise.resolve(graphDefinition()), { client: {} as never, context }).invoke('q'),
        ).rejects.toThrow('rate limited');

        expect(nodeEvents('root')).toEqual([['$ld:ai:generation:success', 1]]);
        expect(nodeEvents('leaf')).toEqual([
          ['$ld:ai:duration:total', expect.any(Number)],
          ['$ld:ai:generation:error', 1],
          ['$ld:ai:tokens:total', 15],
          ['$ld:ai:tokens:input', 12],
          ['$ld:ai:tokens:output', 3],
        ]);
        expect(events().slice(-2)).toEqual([
          ['$ld:ai:graph:duration:total', 'litellm-graph'],
          ['$ld:ai:graph:invocation_failure', 'litellm-graph'],
        ]);
      });

      it('sends no node token events for a node that failed before any usage', async () => {
        failInLeaf(new Error('proxy down'));

        await expect(
          toLiteLLMAgents(Promise.resolve(graphDefinition()), { client: {} as never, context }).invoke('q'),
        ).rejects.toThrow();

        expect(nodeEvents('leaf').map(([name]) => name)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
      });

      it('reports a cancelled node as a failure', async () => {
        failInLeaf(Object.assign(new Error('aborted'), { name: 'AbortError' }), { inputTokens: 2, outputTokens: 0 });

        await expect(
          toLiteLLMAgents(Promise.resolve(graphDefinition()), { client: {} as never, context }).invoke('q'),
        ).rejects.toThrow('aborted');

        expect(nodeEvents('leaf').map(([name]) => name)).toEqual([
          '$ld:ai:duration:total',
          '$ld:ai:generation:error',
          '$ld:ai:tokens:total',
          '$ld:ai:tokens:input',
        ]);
      });
    });

    it('tracks nothing without a context', async () => {
      await toLiteLLMAgents(Promise.resolve(graphDefinition()), { client: {} as never }).invoke('q');
      expect(mockTrack).not.toHaveBeenCalled();
    });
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
        model: { name: 'anthropic/root-alias' },
        provider: { name: 'LiteLLM' },
        instructions: 'x',
        tools: { own },
        skills: [{ key: 'weather', version: 1 }],
        _ldMeta: { enabled: true, variationKey: 'v1', version: 1 },
      },
      child: {
        model: { name: 'gemini/child-alias' },
        provider: { name: 'LiteLLM' },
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
      await toLiteLLMAgents(Promise.resolve(def), {
        client: {} as never,
        toolHandlers: { own: vi.fn(), 'get-weather': vi.fn() },
      }).invoke('hi');
    } finally {
      // Drops the client and the skill store, so later tests start clean.
      await shutdown();
    }

    const argsOf = (name: string) => agentArgs.find((args) => args.name === name);
    const toolsOf = (name: string) => ((argsOf(name)?.tools ?? []) as Array<{ name: string }>).map((t) => t.name);
    expect(agentArgs.map((args) => args.name)).toEqual(['child', 'root']);
    expect(toolsOf('root')).toEqual(['own', 'get-weather']);
    expect(toolsOf('child')).toEqual([]);
    expect(argsOf('root')?.handoffs).toHaveLength(1);
  });
});
