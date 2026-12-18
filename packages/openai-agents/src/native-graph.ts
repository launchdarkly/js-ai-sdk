import {
  composeHistory,
  contentToText,
  type GraphDefinition,
  type GraphNode,
  getClient,
  imageBlockToUrl,
  isFunctionTool,
  type LDContext,
  type Message,
  type MessageContent,
  makeGraphTrackData,
  makeNodeTrackData,
  markSpanFailed,
  type NativeTool,
  type ProviderGraphResponse,
  parseTemplate,
  reportUsage,
  setLdSpanAttributes,
  type ToolHandlerFn,
  type TrackData,
  toolResultString,
} from '@launchdarkly/ai-server';
import { Agent, handoff, Runner, tool } from '@openai/agents';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import { type AnyAgent, CannotRunError, mapVariationOntoAgent } from './agent-mapping.js';
import { buildMaxTurns, buildModelSettings } from './model-parameters.js';
import { LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION } from './version.js';

// ─── helpers ─────────────────────────────────────────────────────────────────

const sanitizeName = (key: string) => key.replace(/[^a-z0-9_-]/gi, '_').slice(0, 64);

const buildInstructions = (node: GraphNode, variables: Record<string, unknown>): string | undefined => {
  if (node.config.instructions) {
    return parseTemplate(node.config.instructions, variables);
  }
  if (node.config.messages) {
    const sys = node.config.messages.filter((m) => m.role === 'system');
    if (sys.length > 0) {
      return parseTemplate(sys.map((m) => m.content).join('\n'), variables);
    }
  }
  return undefined;
};

const buildNodeTools = (node: GraphNode, toolHandlers: Record<string, ToolHandlerFn | NativeTool>) => {
  if (!node.config.tools) return [];
  return Object.entries(node.config.tools)
    .filter(([name]) => Object.hasOwn(toolHandlers, name) && isFunctionTool(name, toolHandlers[name]))
    .map(([name, toolConfig]) =>
      tool({
        name,
        description: toolConfig.description ?? '',
        strict: false,
        // biome-ignore lint/suspicious/noExplicitAny: OpenAI Agents SDK tool parameters type does not accept Record<string, unknown>
        parameters: toolConfig.parameters as any,
        // null, not undefined: the SDK default feeds a tool error back to the model, but it must propagate.
        errorFunction: null,
        execute: async (args) => {
          const result = await (toolHandlers[name] as (...args: unknown[]) => unknown)(args);
          return toolResultString(result);
        },
      }),
    );
};

// The Agents SDK names the image source `image` (URL / data URL), unlike the raw
// Responses API's `image_url`; using `image_url` here makes the SDK drop it.
// Assistant turns need an `output_text` part array, not a bare string.
type OpenAIUserContentPart = { type: 'input_text'; text: string } | { type: 'input_image'; image: string };
type OpenAIInputItem =
  | { role: 'user'; content: OpenAIUserContentPart[] }
  | { role: 'assistant'; content: Array<{ type: 'output_text'; text: string }> };

/** Maps composed history + userInput into the Agents-SDK input item list. */
const toRunnerInput = (history: Message[], userInput: string): OpenAIInputItem[] =>
  composeHistory({ history, userInput }).map((turn) =>
    turn.role === 'assistant'
      ? { role: 'assistant', content: [{ type: 'output_text', text: contentToText(turn.content) }] }
      : { role: 'user', content: toUserContentParts(turn.content) },
  );

const toUserContentParts = (content: MessageContent): OpenAIUserContentPart[] => {
  if (typeof content === 'string') return [{ type: 'input_text', text: content }];
  return content.map((block) =>
    block.type === 'text'
      ? { type: 'input_text' as const, text: block.text }
      : { type: 'input_image' as const, image: imageBlockToUrl(block) },
  );
};

const warned = new Set<string>();

/** Logs a warning once per process per `id`. */
const warnOnce = (id: string, message: string) => {
  if (warned.has(id)) return;
  warned.add(id);
  // biome-ignore lint/suspicious/noConsole: this package has no logger abstraction; logged once
  console.warn(`[LaunchDarkly] ${message}`);
};

/**
 * A node's agent built from the code's agent for that node: its own content when the node's linked
 * variation is served, the served variation mapped onto a copy otherwise. Either way the handoffs
 * are the graph's edges, which replace the code agent's own.
 */
function codeNodeAgent(
  code: AnyAgent,
  node: GraphNode,
  linkedVariation: string,
  variables: Record<string, unknown>,
  toolHandlers: Record<string, ToolHandlerFn | NativeTool>,
  handoffs: ReturnType<typeof handoff>[],
): AnyAgent {
  if (code.handoffs.some((h) => !(h instanceof Agent))) {
    warnOnce(
      `graph-handoffs\0${node.key}`,
      `The code agent for node "${node.key}" has custom Handoff objects. The graph's edges replace them.`,
    );
  }
  let changes = {};
  // Only an explicit `managedInCode: false` makes the linked variation LaunchDarkly's; it then runs as any other.
  const detached =
    node.meta.variationKey === linkedVariation && (node.meta as { managedInCode?: unknown }).managedInCode === false;
  if (detached) {
    const id = `graph-detached\0${node.key}\0${linkedVariation}\0${node.meta.version ?? ''}`;
    if (!warned.has(id)) {
      warned.add(id);
      // biome-ignore lint/suspicious/noConsole: this package has no logger abstraction; logged once
      console.info(
        `[LaunchDarkly] Node "${node.key}" variation "${linkedVariation}" is owned by LaunchDarkly. Its content runs on the code agent.`,
      );
    }
  }
  if (node.meta.variationKey !== linkedVariation || detached) {
    const functionTools = Object.fromEntries(
      Object.entries(toolHandlers).filter(([name, fn]) => isFunctionTool(name, fn)),
    ) as Record<string, ToolHandlerFn>;
    try {
      changes = mapVariationOntoAgent(code, node.config, {
        instructions: buildInstructions(node, variables),
        toolHandlers: functionTools,
        warnOnce: (id, message) => warnOnce(`${node.key}\0${id}`, message),
      });
    } catch (err) {
      if (!(err instanceof CannotRunError)) throw err;
      warnOnce(
        `graph-cannot-run\0${node.key}\0${node.meta.variationKey}`,
        `Node "${node.key}" runs its code agent: variation "${node.meta.variationKey}" cannot run on it (${err.message}).`,
      );
    }
  }
  return code.clone({ ...changes, handoffs });
}

// ─── toOpenAIAgents ───────────────────────────────────────────────────────────

type LiveUsage = { inputTokens?: number; outputTokens?: number };

/** The run's usage so far, read off the hook's run context; the SDK updates it in place after each turn. */
const usageOf = (runCtx: unknown): LiveUsage | undefined => {
  const usage = (runCtx as { usage?: unknown } | null | undefined)?.usage;
  return usage && typeof usage === 'object' ? (usage as LiveUsage) : undefined;
};

/**
 * Tracks each open node entry of a run that failed or was cancelled: its duration, one
 * `$ld:ai:generation:error`, and the tokens the run spent since the entry began, under the entry's
 * run id. The run total is the Agents SDK's error state when it carries one, else the live usage the
 * hooks last saw.
 */
const trackOpenEntriesFailed = (
  err: unknown,
  entries: Map<string, { runId: string; startedAt: number; input: number; output: number }>,
  liveUsage: LiveUsage | undefined,
  trackData: (nodeKey: string, runId: string) => TrackData | undefined,
  ldContext: LDContext | undefined,
): void => {
  if (!ldContext) return;
  const total = (err as { state?: { usage?: LiveUsage } } | null | undefined)?.state?.usage ?? liveUsage;
  for (const [nodeKey, entry] of entries) {
    const data = trackData(nodeKey, entry.runId);
    if (!data) continue;
    getClient().track('$ld:ai:duration:total', ldContext, data, Date.now() - entry.startedAt);
    getClient().track('$ld:ai:generation:error', ldContext, data, 1);
    const input = Math.max(0, Number(total?.inputTokens ?? 0) - entry.input);
    const output = Math.max(0, Number(total?.outputTokens ?? 0) - entry.output);
    if (input + output > 0) getClient().track('$ld:ai:tokens:total', ldContext, data, input + output);
    if (input > 0) getClient().track('$ld:ai:tokens:input', ldContext, data, input);
    if (output > 0) getClient().track('$ld:ai:tokens:output', ldContext, data, output);
  }
};

/**
 * Converts a resolved `GraphDefinition` into an OpenAI Agents SDK agent tree
 * and returns a caller that runs the graph natively via `Runner.run`.
 *
 * @example
 * ```ts
 * import { resolveGraph } from '@launchdarkly/ai-server';
 * import { toOpenAIAgents } from '@launchdarkly/ai-openai-agents';
 *
 * const result = await toOpenAIAgents(
 *   resolveGraph('support-graph', { context }),
 *   { toolHandlers: registry.tools, context }
 * ).invoke('I was double charged');
 * ```
 */
export const toOpenAIAgents = (
  defPromise: Promise<GraphDefinition>,
  opts?: {
    toolHandlers?: Record<string, ToolHandlerFn | NativeTool>;
    /** LaunchDarkly context used for tracking events. Required for LD telemetry. */
    context?: LDContext;
    /**
     * Code-defined agents, by node key. A node with one runs a copy of it: the code's own content
     * when its linked variation is served, the served variation mapped onto it otherwise. Its code
     * tools keep their functions. Its handoffs are the graph's edges. A node without one is built
     * from its config.
     */
    // biome-ignore lint/suspicious/noExplicitAny: an Agent of any context and output type
    agents?: Record<string, Agent<any, any>>;
    /** The linked variation of each node in `agents`, by node key. Required for each of them. */
    linkedVariations?: Record<string, string>;
  },
): {
  invoke: (input?: string, variables?: Record<string, unknown>, history?: Message[]) => Promise<ProviderGraphResponse>;
} => {
  reportUsage('openai-agents.toOpenAIAgents', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  for (const nodeKey of Object.keys(opts?.agents ?? {})) {
    const linked = opts?.linkedVariations?.[nodeKey];
    if (typeof linked !== 'string' || linked === '') {
      throw new TypeError(`linkedVariations must name the linked variation of node "${nodeKey}"`);
    }
  }
  const invoke = async (
    input = '',
    variables: Record<string, unknown> = {},
    history?: Message[],
  ): Promise<ProviderGraphResponse> => {
    const def = await defPromise;
    if (!def.enabled) {
      throw new Error(`Agent graph "${def.key}" is disabled`);
    }
    if (!def.root) {
      throw new Error(`Graph "${def.key}" has no root node`);
    }

    const toolHandlers = opts?.toolHandlers ?? {};
    const ldContext = opts?.context;

    return trace.getTracer('@launchdarkly/ai-openai-agents').startActiveSpan('launchdarkly.graph', async (span) => {
      const startTime = Date.now();
      const runId = crypto.randomUUID();
      // One try covers setup and the run, so a setup error (an agent that was not built)
      // is recorded on the span and tracked as an invocation failure, like a run error.
      const nodeRunIds = new Map<string, string>();
      // When each open entry began, and the run's usage then, so a failure can report what the
      // entry spent. Kept beside `nodeRunIds` and cleared with it.
      const entries = new Map<string, { runId: string; startedAt: number; input: number; output: number }>();
      let liveUsage: LiveUsage | undefined;
      const openEntry = (nodeKey: string, runCtx: unknown) => {
        liveUsage = usageOf(runCtx) ?? liveUsage;
        if (nodeRunIds.has(nodeKey)) return;
        const entryRunId = crypto.randomUUID();
        nodeRunIds.set(nodeKey, entryRunId);
        entries.set(nodeKey, {
          runId: entryRunId,
          startedAt: Date.now(),
          input: Number(liveUsage?.inputTokens ?? 0),
          output: Number(liveUsage?.outputTokens ?? 0),
        });
      };
      const nodeTrackData = (nodeKey: string, entryRunId: string) => {
        const node = def.getNode(nodeKey);
        return node ? makeNodeTrackData(node, def.key, entryRunId) : undefined;
      };
      try {
        setLdSpanAttributes(span, { __ld: makeGraphTrackData(def.key, runId), ldContext });

        const path: string[] = [];
        // Map from sanitized agent name → original node key (for hook callbacks)
        const agentNameToKey = new Map<string, string>();
        // A code agent keeps its own name, so it is found by identity.
        const agentToKey = new Map<object, string>();
        const nodeKeyOf = (agent: { name: string }) => agentToKey.get(agent) ?? agentNameToKey.get(agent.name);
        // Built Agent instances, keyed by node key
        const agentCtx: Record<string, Agent> = {};

        // Build leaves → root so children exist before parents reference them as handoffs
        await def.reverseTraverse<void>(async (node, ctx) => {
          const childHandoffs = node.edges.flatMap((edge) => {
            const childAgent = agentCtx[edge.targetKey];
            if (!childAgent) {
              // A child is unbuilt only when the edge closes a cycle; drop it so the graph still builds.
              // biome-ignore lint/suspicious/noConsole: this package has no logger abstraction; a dropped edge must be visible
              console.warn(`[LaunchDarkly] Dropping cyclic edge "${node.key}" -> "${edge.targetKey}"`);
              return [];
            }
            return [handoff(childAgent)];
          });

          const instructions = buildInstructions(node, variables);
          const tools = buildNodeTools(node, toolHandlers);
          const agentName = sanitizeName(node.key);
          agentNameToKey.set(agentName, node.key);

          const codeAgent = opts?.agents?.[node.key];
          const modelSettings = buildModelSettings(node.config.model.parameters);
          const agent = codeAgent
            ? codeNodeAgent(
                codeAgent,
                node,
                opts?.linkedVariations?.[node.key] ?? '',
                variables,
                toolHandlers,
                childHandoffs,
              )
            : new Agent({
                name: agentName,
                model: node.config.model.name,
                ...(modelSettings ? { modelSettings } : {}),
                ...(instructions ? { instructions } : {}),
                ...(tools.length > 0 ? { tools } : {}),
                ...(childHandoffs.length > 0 ? { handoffs: childHandoffs } : {}),
              });
          agentToKey.set(agent, node.key);

          agentCtx[node.key] = agent;
          ctx[node.key] = agent;
        });

        const root = def.root;
        if (!root) throw new Error(`Graph "${def.key}" has no root node`);

        const rootAgent = agentCtx[root.key];
        if (!rootAgent) {
          throw new Error(`Root agent "${root.key}" was not built`);
        }

        // Attach run-level lifecycle hooks for LD tracking
        const runner = new Runner();
        // Each node is its own model call and is counted as its own run: every entry into a
        // node gets a fresh run id, which its node-level events carry instead of the graph's.
        // The id is minted when the node is entered (at the handoff to it or its start hook,
        // whichever comes first) and cleared when the entry ends (at its agent_end or a handoff
        // out), so a re-entered node gets a new one.
        // Ends a node's open entry and tracks its generation under the entry's run id. The SDK
        // fires agent_end only for the agent that gives the final output, so a node that hands
        // off ends its entry here from agent_handoff.
        const endEntry = (nodeKey: string) => {
          const nodeRunId = nodeRunIds.get(nodeKey);
          if (!nodeRunId) return;
          nodeRunIds.delete(nodeKey);
          entries.delete(nodeKey);
          const node = ldContext ? def.getNode(nodeKey) : undefined;
          if (!ldContext || !node) return;
          getClient().track('$ld:ai:generation:success', ldContext, makeNodeTrackData(node, def.key, nodeRunId), 1);
        };

        runner.on('agent_start', (runCtx: unknown, agent: { name: string }) => {
          const nodeKey = nodeKeyOf(agent);
          if (!nodeKey) return;
          openEntry(nodeKey, runCtx);
          if (path.includes(nodeKey)) return;
          const index = path.length;
          path.push(nodeKey);
          if (!ldContext) return;
          const node = def.getNode(nodeKey);
          if (!node) return;
          const trackData = makeNodeTrackData(node, def.key, runId);
          getClient().track('$ld:ai:graph:node', ldContext, { ...trackData, nodeKey, index }, 1);
        });

        runner.on('agent_end', (runCtx: unknown, agent: { name: string }, _output: string) => {
          liveUsage = usageOf(runCtx) ?? liveUsage;
          const nodeKey = nodeKeyOf(agent);
          if (nodeKey) endEntry(nodeKey);
        });

        runner.on('agent_handoff', (runCtx: unknown, fromAgent: { name: string }, toAgent: { name: string }) => {
          const fromKey = nodeKeyOf(fromAgent);
          if (fromKey) endEntry(fromKey);
          const toKey = nodeKeyOf(toAgent);
          if (toKey) openEntry(toKey, runCtx);
          if (!ldContext) return;
          if (fromKey) {
            const fromNode = def.getNode(fromKey);
            if (fromNode) {
              const trackData = makeNodeTrackData(fromNode, def.key, runId);
              getClient().track('$ld:ai:graph:handoff_success', ldContext, trackData, 1);
            }
          }
        });

        // History is a root-only concern: it seeds the entry agent's input via the
        // framework-native item list. Downstream agents are reached through
        // handoffs and receive their context from the Runner, not from `history`.
        const rootInput = history && history.length > 0 ? toRunnerInput(history, input) : input;

        // One Runner.run drives the whole graph through handoffs, so the turn cap is the root
        // node's `max_turns`, as in the Python SDK.
        const maxTurns = buildMaxTurns(root.config.model.parameters);

        // biome-ignore lint/suspicious/noExplicitAny: Runner.run accepts string | AgentInputItem[]; our item shape is structurally compatible
        const runInput = rootInput as any;
        const result =
          maxTurns !== undefined
            ? await runner.run(rootAgent, runInput, { maxTurns })
            : await runner.run(rootAgent, runInput);

        const finalOutput = String(result.finalOutput ?? '');
        const usage = result.state.usage;
        const inputTokens = usage.inputTokens ?? 0;
        const outputTokens = usage.outputTokens ?? 0;
        const totalTokens = usage.totalTokens ?? inputTokens + outputTokens;

        const totalUsage = { input: inputTokens, output: outputTokens, total: totalTokens };
        const duration = Date.now() - startTime;

        span.setAttribute('launchdarkly.graph.path', path.join('->'));
        span.setAttribute('gen_ai.usage.input_tokens', inputTokens);
        span.setAttribute('gen_ai.usage.output_tokens', outputTokens);
        span.setAttribute('gen_ai.usage.total_tokens', totalTokens);

        if (ldContext) {
          const graphTrackData = makeGraphTrackData(def.key, runId);
          getClient().track('$ld:ai:graph:duration:total', ldContext, graphTrackData, duration);
          getClient().track('$ld:ai:graph:total_tokens', ldContext, graphTrackData, totalTokens);
          getClient().track('$ld:ai:graph:invocation_success', ldContext, graphTrackData, 1);
        }

        span.setStatus({ code: SpanStatusCode.OK });
        return { response: finalOutput, usage: totalUsage };
      } catch (err) {
        // Setup can fail before the hooks exist; `entries` is then empty.
        trackOpenEntriesFailed(err, entries, liveUsage, nodeTrackData, ldContext);
        markSpanFailed(span, err);
        if (ldContext) {
          const graphTrackData = makeGraphTrackData(def.key, runId);
          getClient().track('$ld:ai:graph:duration:total', ldContext, graphTrackData, Date.now() - startTime);
          getClient().track('$ld:ai:graph:invocation_failure', ldContext, graphTrackData, 1);
        }
        throw err;
      } finally {
        span.end();
      }
    });
  };

  return { invoke };
};
