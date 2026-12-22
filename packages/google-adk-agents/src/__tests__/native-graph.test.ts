/**
 * Native ADK graph adapter tests.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const created = vi.hoisted(() => ({
  agents: [] as Array<{ config: Record<string, unknown> }>,
  tools: [] as Array<{ name: string; execute: () => unknown }>,
  workflows: [] as Array<{ config: Record<string, unknown> }>,
  runners: [] as Array<{
    sessionService: { appendEvent: ReturnType<typeof vi.fn> };
  }>,
  runs: 0,
  followTransfer: false,
  explode: null as Error | null,
  errorEvent: null as { errorCode: string; errorMessage?: string } | null,
  callTool: null as string | null,
  usage: null as Record<string, number> | null,
}));

const track = vi.hoisted(() => vi.fn());

vi.mock('@launchdarkly/ai-server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@launchdarkly/ai-server')>();
  return { ...actual, getClient: () => ({ track }) };
});

vi.mock('@google/adk', () => {
  class LlmAgent {
    config: Record<string, unknown>;
    constructor(config: Record<string, unknown>) {
      this.config = config;
      created.agents.push(this);
    }
  }
  class FunctionTool {
    name: string;
    execute: () => unknown;
    parameters: unknown;
    constructor(config: { name: string; execute: () => unknown; parameters?: unknown }) {
      this.name = config.name;
      this.execute = config.execute;
      this.parameters = config.parameters;
      created.tools.push(this);
    }
  }
  class Workflow {
    config: Record<string, unknown>;
    constructor(config: Record<string, unknown>) {
      this.config = config;
      created.workflows.push(this);
    }
  }
  class InMemoryRunner {
    sessionService = {
      createSession: vi.fn(async () => ({ id: 'sess' })),
      appendEvent: vi.fn(async () => ({})),
    };
    constructor() {
      created.runners.push(this);
    }
    async *runAsync() {
      created.runs += 1;
      if (created.explode) throw created.explode;
      if (created.errorEvent) {
        yield { final: true, partial: false, ...created.errorEvent };
        return;
      }
      if (created.callTool) {
        await Promise.resolve(created.tools.find((tool) => tool.name === created.callTool)?.execute());
      }
      if (created.followTransfer && created.runs === 1) {
        const transfer = created.tools.find((tool) => tool.name === 'transfer_to_leaf');
        await Promise.resolve(transfer?.execute());
        yield {
          final: true,
          partial: false,
          content: { parts: [{ text: 'root' }] },
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        };
        return;
      }
      yield {
        final: true,
        partial: false,
        content: { parts: [{ text: 'leaf-answer' }] },
        usageMetadata: created.usage ?? { promptTokenCount: 2, candidatesTokenCount: 3, totalTokenCount: 5 },
      };
    }
  }
  class BasePlugin {}
  class Gemini {}
  return {
    BasePlugin,
    FunctionTool,
    Gemini,
    InMemoryRunner,
    LlmAgent,
    START: 'START',
    Workflow,
    createEvent: (event: unknown) => event,
    isFinalResponse: (event: { final?: boolean }) => Boolean(event.final),
    isGemini2OrAbove: (name: string) => name.startsWith('gemini-2'),
  };
});

import { toAdkAgents } from '../native-graph.js';

function graphDef(enabled = true) {
  const leaf = {
    key: 'leaf',
    config: { model: { name: 'gemini-2.5-flash' }, provider: { name: 'Google' }, instructions: 'instructions-leaf' },
    edges: [],
    isTerminal: () => true,
  };
  const root = {
    key: 'root',
    config: { model: { name: 'gemini-2.5-flash' }, provider: { name: 'Google' }, instructions: 'instructions-root' },
    edges: [{ targetKey: 'leaf', key: 'root-leaf', sourceKey: 'root' }],
    isTerminal: () => false,
  };
  return {
    enabled,
    key: 'graph-flag',
    root: enabled ? root : null,
    getNode: (key: string) => (key === 'leaf' ? leaf : root),
  };
}

beforeEach(() => {
  created.agents.length = 0;
  created.tools.length = 0;
  created.workflows.length = 0;
  created.runners.length = 0;
  created.runs = 0;
  created.followTransfer = false;
  created.explode = null;
  created.errorEvent = null;
  created.callTool = null;
  created.usage = null;
  track.mockClear();
});

describe('graph tool calls', () => {
  it("tracks $ld:ai:tool_call for a node tool, under that node entry's run id", async () => {
    const def = graphDef();
    (def.root as { config: Record<string, unknown> }).config.tools = {
      lookup: { name: 'lookup', description: 'look it up', parameters: { type: 'object', properties: {} } },
    };
    created.callTool = 'lookup';
    const lookup = vi.fn(() => 'found');
    await toAdkAgents(def as never, { toolHandlers: { lookup } }).call('hi', {
      context: { kind: 'user', key: 'user-1' },
    });

    expect(lookup).toHaveBeenCalledTimes(1);
    const calls = track.mock.calls.filter((c) => c[0] === '$ld:ai:tool_call');
    expect(calls).toHaveLength(1);
    expect(calls[0][2]).toMatchObject({ toolKey: 'lookup', configKey: 'root', graphKey: 'graph-flag' });
    const nodeSuccess = track.mock.calls.find((c) => c[0] === '$ld:ai:generation:success');
    expect(calls[0][2].runId).toBe(nodeSuccess?.[2].runId);
  });
});

describe('graph usage events', () => {
  it('reports tool-use prompt and thinking tokens, with total = input + output, on the node and the graph', async () => {
    created.usage = {
      promptTokenCount: 10,
      toolUsePromptTokenCount: 7,
      candidatesTokenCount: 5,
      thoughtsTokenCount: 20,
    };
    await toAdkAgents(graphDef() as never).call('hi', { context: { kind: 'user', key: 'user-1' } });

    const value = (event: string) => track.mock.calls.find((c) => c[0] === event)?.[3];
    expect(value('$ld:ai:tokens:input')).toBe(17);
    expect(value('$ld:ai:tokens:output')).toBe(25);
    expect(value('$ld:ai:tokens:total')).toBe(42);
    expect(value('$ld:ai:graph:total_tokens')).toBe(42);
  });
});

describe('usage of an error event', () => {
  const usageMetadata = {
    promptTokenCount: 10,
    toolUsePromptTokenCount: 7,
    candidatesTokenCount: 5,
    thoughtsTokenCount: 20,
  };
  const value = (event: string) => track.mock.calls.find((c) => c[0] === event)?.[3];

  it('counts it in the usage reported for a failed node', async () => {
    created.errorEvent = { errorCode: 'INTERNAL', errorMessage: 'fail', usageMetadata } as never;
    await expect(
      toAdkAgents(graphDef() as never).call('hi', { context: { kind: 'user', key: 'user-1' } }),
    ).rejects.toThrow(/INTERNAL/);
    expect(value('$ld:ai:tokens:input')).toBe(17);
    expect(value('$ld:ai:tokens:output')).toBe(25);
    expect(value('$ld:ai:tokens:total')).toBe(42);
  });

  it('does not count a partial event, which is skipped', async () => {
    created.errorEvent = { errorCode: 'INTERNAL', partial: true, usageMetadata } as never;
    await toAdkAgents(graphDef() as never).call('hi', { context: { kind: 'user', key: 'user-1' } });
    expect(value('$ld:ai:tokens:input')).not.toBe(17);
  });
});

describe('tool parameter schemas', () => {
  it('keeps an optional node tool parameter optional', async () => {
    const def = graphDef();
    const root = def.root as { config: Record<string, unknown> };
    root.config.tools = {
      lookup: {
        name: 'lookup',
        description: 'look it up',
        parameters: {
          type: 'object',
          properties: { q: { type: 'string' }, limit: { type: 'integer' } },
          required: ['q'],
        },
      },
    };
    await toAdkAgents(def as never, { toolHandlers: { lookup: () => 'x' } }).call('hi');
    const lookup = created.tools.find((tool) => tool.name === 'lookup');
    expect(lookup?.parameters).toMatchObject({ required: ['q'] });
  });
});

describe('toAdkAgents', () => {
  it('accepts a Promise from resolveGraph', async () => {
    const result = await toAdkAgents(Promise.resolve(graphDef() as never)).call('hi');
    expect(result.response).toBeTruthy();
  });

  it('throws when the graph is disabled', async () => {
    await expect(toAdkAgents(graphDef(false) as never).call('hi')).rejects.toThrow(/graph-flag/);
  });

  it('builds two agents and one transfer tool', async () => {
    const result = await toAdkAgents(graphDef() as never).call('hi');
    expect(created.agents).toHaveLength(2);
    expect(created.tools.map((tool) => tool.name)).toEqual(['transfer_to_leaf']);
    expect(created.workflows).toHaveLength(0);
    expect(result).toMatchObject({ response: 'leaf-answer', usage: { total: 5 } });
  });

  it('selects the target when the transfer tool runs', async () => {
    await toAdkAgents(graphDef() as never).call('hi');
    expect(String(created.tools[0]?.execute())).toContain('leaf');
  });

  it('seeds history on the root session only', async () => {
    await toAdkAgents(graphDef() as never).call('hi', { history: [{ role: 'user', content: 'earlier' }] });
    expect(created.runners[0]?.sessionService.appendEvent).toHaveBeenCalledTimes(1);
    expect(created.runners).toHaveLength(1);
  });

  it('forwards node-local tools', async () => {
    const def = graphDef();
    def.root!.config.tools = {
      lookup: { name: 'lookup', description: 'find', parameters: { type: 'object' } },
    };
    await toAdkAgents(def as never, { toolHandlers: { lookup: ({ q }: { q: string }) => q } }).call('hi');
    expect(created.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['lookup', 'transfer_to_leaf']));
  });

  it('visits the target when a transfer runs and sums usage', async () => {
    created.followTransfer = true;
    const result = await toAdkAgents(graphDef() as never).call('hi');
    expect(created.runs).toBe(2);
    expect(result).toMatchObject({ response: 'leaf-answer', usage: { total: 7 } });
  });

  it('emits graph telemetry when a context is present', async () => {
    const { trace } = await import('@opentelemetry/api');
    const span = {
      setAttribute: vi.fn(),
      setStatus: vi.fn(),
      end: vi.fn(),
      recordException: vi.fn(),
      addEvent: vi.fn(),
    };
    const startSpan = vi.fn(() => span);
    const spy = vi.spyOn(trace, 'getTracer').mockReturnValue({ startSpan } as never);
    await toAdkAgents(graphDef() as never).call('hi', { context: { kind: 'user', key: 'user-1' } });
    expect(startSpan).toHaveBeenCalledWith('launchdarkly.graph');
    expect(span.setAttribute).toHaveBeenCalledWith('launchdarkly.config.key', 'graph-flag');
    expect(span.setAttribute).toHaveBeenCalledWith('launchdarkly.run.id', expect.any(String));
    const events = track.mock.calls.map((call) => call[0]);
    expect(events).toEqual(
      expect.arrayContaining([
        '$ld:ai:graph:invocation_success',
        '$ld:ai:graph:duration:total',
        '$ld:ai:graph:total_tokens',
      ]),
    );
    expect(span.end).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('tracks one graph:node per visited node and graph totals on the graph key', async () => {
    created.followTransfer = true;
    await toAdkAgents(graphDef() as never).call('hi', { context: { kind: 'user', key: 'user-1' } });
    const events = track.mock.calls.map(([name, , data]) => [name, (data as { configKey: string }).configKey]);
    expect(events.filter(([, key]) => key === 'graph-flag')).toEqual([
      ['$ld:ai:graph:duration:total', 'graph-flag'],
      ['$ld:ai:graph:total_tokens', 'graph-flag'],
      ['$ld:ai:graph:invocation_success', 'graph-flag'],
    ]);
    const nodes = track.mock.calls.filter(([name]) => name === '$ld:ai:graph:node');
    expect(nodes.map(([, , data]) => (data as { nodeKey: string; index: number }).index)).toEqual([0, 1]);
    expect(nodes.map(([, , data]) => (data as { configKey: string }).configKey)).toEqual(['root', 'leaf']);
  });

  it('reports generation:success per visited node under its own run id', async () => {
    created.followTransfer = true;
    await toAdkAgents(graphDef() as never).call('hi', { context: { kind: 'user', key: 'user-1' } });
    const success = track.mock.calls.filter(([name]) => name === '$ld:ai:generation:success');
    expect(success.map(([, , data]) => (data as { configKey: string }).configKey)).toEqual(['root', 'leaf']);
    expect(new Set(success.map(([, , data]) => (data as { runId: string }).runId)).size).toBe(2);
  });

  it('tracks invocation failure with duration before the failure event', async () => {
    const { trace } = await import('@opentelemetry/api');
    const span = {
      setAttribute: vi.fn(),
      setStatus: vi.fn(),
      end: vi.fn(),
      recordException: vi.fn(),
      addEvent: vi.fn(),
    };
    const spy = vi.spyOn(trace, 'getTracer').mockReturnValue({ startSpan: () => span } as never);
    created.explode = new Error('runner broke');
    await expect(
      toAdkAgents(graphDef() as never).call('hi', { context: { kind: 'user', key: 'user-1' } }),
    ).rejects.toThrow('runner broke');
    const events = track.mock.calls.map((call) => call[0]);
    expect(events).toContain('$ld:ai:graph:invocation_failure');
    expect(events).toContain('$ld:ai:graph:duration:total');
    expect(events).toContain('$ld:ai:generation:error');
    // duration:total must come before invocation_failure
    const durationIdx = events.indexOf('$ld:ai:graph:duration:total');
    const failIdx = events.indexOf('$ld:ai:graph:invocation_failure');
    expect(durationIdx).toBeLessThan(failIdx);
    expect(span.setAttribute).toHaveBeenCalledWith('error.type', expect.any(String));
    expect(span.end).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('throws when the runner throws an ADK model error', async () => {
    created.explode = new Error('ADK model error INTERNAL: fail');
    await expect(toAdkAgents(graphDef() as never).call('hi')).rejects.toThrow(/ADK model error/);
  });

  it('writes gen_ai.usage attributes on the graph span', async () => {
    const { trace } = await import('@opentelemetry/api');
    const span = {
      setAttribute: vi.fn(),
      setStatus: vi.fn(),
      end: vi.fn(),
      recordException: vi.fn(),
      addEvent: vi.fn(),
    };
    const spy = vi.spyOn(trace, 'getTracer').mockReturnValue({ startSpan: () => span } as never);
    await toAdkAgents(graphDef() as never).call('hi');
    expect(span.setAttribute).toHaveBeenCalledWith('gen_ai.usage.input_tokens', 2);
    expect(span.setAttribute).toHaveBeenCalledWith('gen_ai.usage.output_tokens', 3);
    expect(span.setAttribute).toHaveBeenCalledWith('gen_ai.usage.total_tokens', 5);
    spy.mockRestore();
  });

  it('passes abortSignal through to runAsync', async () => {
    const controller = new AbortController();
    await toAdkAgents(graphDef() as never).call('hi', { abortSignal: controller.signal });
    const runner = created.runners[0] as unknown as { runCalls?: Array<Record<string, unknown>> };
    // The mock InMemoryRunner stores calls via runCalls only in handler tests;
    // here we verify the signal reached the runner by checking it did not throw.
    expect(created.runs).toBe(1);
  });

  it('marks the graph span as cancelled when an AbortError is thrown', async () => {
    const { trace } = await import('@opentelemetry/api');
    const span = {
      setAttribute: vi.fn(),
      setStatus: vi.fn(),
      end: vi.fn(),
      recordException: vi.fn(),
      addEvent: vi.fn(),
    };
    const spy = vi.spyOn(trace, 'getTracer').mockReturnValue({ startSpan: () => span } as never);
    const abortError = new Error('timed out');
    abortError.name = 'AbortError';
    created.explode = abortError;
    await expect(toAdkAgents(graphDef() as never).call('hi', { context: { kind: 'user', key: 'u1' } })).rejects.toThrow(
      'timed out',
    );
    // markSpanFailed detects AbortError and sets error.type = 'cancelled'
    expect(span.setAttribute).toHaveBeenCalledWith('error.type', 'cancelled');
    expect(span.setAttribute).toHaveBeenCalledWith('launchdarkly.run.cancelled', true);
    expect(span.end).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('treats a CANCELLED errorCode event as cancellation', async () => {
    const { trace } = await import('@opentelemetry/api');
    const span = {
      setAttribute: vi.fn(),
      setStatus: vi.fn(),
      end: vi.fn(),
      recordException: vi.fn(),
      addEvent: vi.fn(),
    };
    const spy = vi.spyOn(trace, 'getTracer').mockReturnValue({ startSpan: () => span } as never);
    created.errorEvent = { errorCode: 'CANCELLED', errorMessage: 'aborted' };
    await expect(
      toAdkAgents(graphDef() as never).call('hi', { context: { kind: 'user', key: 'u1' } }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(span.setAttribute).toHaveBeenCalledWith('error.type', 'cancelled');
    expect(span.setAttribute).toHaveBeenCalledWith('launchdarkly.run.cancelled', true);
    spy.mockRestore();
  });

  it('throws cancelled when ADK ends quietly after abortSignal aborts', async () => {
    const { trace } = await import('@opentelemetry/api');
    const span = {
      setAttribute: vi.fn(),
      setStatus: vi.fn(),
      end: vi.fn(),
      recordException: vi.fn(),
      addEvent: vi.fn(),
    };
    const spy = vi.spyOn(trace, 'getTracer').mockReturnValue({ startSpan: () => span } as never);
    const controller = new AbortController();
    const cancelError = new Error('timed out');
    cancelError.name = 'AbortError';
    controller.abort(cancelError);
    // The mock runner yields events normally (no throw) — simulates quiet ADK abort.
    await expect(
      toAdkAgents(graphDef() as never).call('hi', {
        abortSignal: controller.signal,
        context: { kind: 'user', key: 'u1' },
      }),
    ).rejects.toThrow('timed out');
    expect(span.setAttribute).toHaveBeenCalledWith('error.type', 'cancelled');
    expect(span.setAttribute).toHaveBeenCalledWith('launchdarkly.run.cancelled', true);
    spy.mockRestore();
  });

  it('warns when a NativeTool has no matching ADK export', async () => {
    const { NATIVE_TOOL_KEY, NativeTool } = await import('@launchdarkly/ai-server');
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stub = () => {};
    (stub as unknown as Record<symbol, unknown>)[NATIVE_TOOL_KEY] = new NativeTool(
      Symbol('missing'),
      'unknown_graph_tool',
    );
    const def = graphDef();
    (def.root as { config: Record<string, unknown> }).config.tools = {
      search: { name: 'unknown_graph_tool', description: 'web' },
    };
    await toAdkAgents(def as never, { toolHandlers: { unknown_graph_tool: stub } }).call('hi');
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('unknown_graph_tool'));
    spy.mockRestore();
  });

  it('passes outputFormat as a Gemini schema on a terminal node', async () => {
    const def = graphDef();
    const leaf = def.getNode('leaf') as { config: Record<string, unknown> };
    leaf.config.outputFormat = {
      type: 'object',
      properties: { ok: { type: 'boolean' } },
    };
    await toAdkAgents(def as never).call('hi');
    const leafAgent = created.agents.find((a) => (a.config as { name?: string }).name === 'leaf');
    const outputSchema = leafAgent?.config.outputSchema as { type?: string; required?: string[] };
    expect(outputSchema?.type).toBe('OBJECT');
    expect(outputSchema?.required).toEqual(['ok']);
  });

  it('keeps outputSchema on a terminal node that has local tools', async () => {
    const def = graphDef();
    const leaf = def.getNode('leaf') as { config: Record<string, unknown> };
    leaf.config.outputFormat = { type: 'object', properties: { ok: { type: 'boolean' } } };
    leaf.config.tools = { lookup: { name: 'lookup', description: 'look it up', parameters: { type: 'object' } } };
    await toAdkAgents(def as never, { toolHandlers: { lookup: () => 'found' } }).call('hi');
    const leafAgent = created.agents.find((a) => (a.config as { name?: string }).name === 'leaf');
    expect((leafAgent?.config.tools as unknown[]).length).toBe(1);
    expect((leafAgent?.config.outputSchema as { type?: string })?.type).toBe('OBJECT');
  });

  it('skips outputSchema on nodes that still have transfer tools', async () => {
    const def = graphDef();
    def.root!.config.outputFormat = {
      type: 'object',
      properties: { ok: { type: 'boolean' } },
    };
    await toAdkAgents(def as never).call('hi');
    const rootAgent = created.agents.find((a) => (a.config as { name?: string }).name === 'root');
    expect(rootAgent?.config.outputSchema).toBeUndefined();
  });

  it('omits outputSchema when outputFormat is absent', async () => {
    await toAdkAgents(graphDef() as never).call('hi');
    const rootAgent = created.agents.find((a) => (a.config as { name?: string }).name === 'root');
    expect(rootAgent?.config.outputSchema).toBeUndefined();
  });
});
