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
} from '@launchdarkly/ai-server';
import { Agent, handoff, type Model, OpenAIChatCompletionsModel, Runner, tool } from '@openai/agents';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import OpenAI from 'openai';
import { agentRunSettings, type LiteLLMAgentsOptions, requestModel } from './handler.js';
import { LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION } from './version.js';

type AgentConfig = ConstructorParameters<typeof Agent>[0];

export interface LiteLLMNativeGraphOptions extends LiteLLMAgentsOptions {
  toolHandlers?: Record<string, ToolHandlerFn | NativeTool>;
  /** LaunchDarkly context used for tracking events. Required for LD telemetry. */
  context?: LDContext;
}

const sanitizeName = (name: string) => name.replace(/[^a-z0-9_-]/gi, '_').slice(0, 64);

function instructionsFor(node: GraphNode, variables: Record<string, unknown>): string | undefined {
  if (node.config.instructions) return parseTemplate(node.config.instructions, variables);
  const system = node.config.messages?.filter((message) => message.role === 'system') ?? [];
  return system.length ? parseTemplate(system.map((message) => message.content).join('\n'), variables) : undefined;
}

function buildTools(node: GraphNode, handlers: Record<string, ToolHandlerFn | NativeTool>) {
  if (!node.config.tools) return [];
  return Object.entries(node.config.tools)
    .filter(([name]) => Object.hasOwn(handlers, name) && isFunctionTool(name, handlers[name]))
    .map(([name, definition]) =>
      tool({
        name,
        description: definition.description ?? '',
        strict: false,
        parameters: definition.parameters,
        // null, not undefined: the SDK default feeds a tool error back to the model, but it must propagate.
        errorFunction: null,
        execute: async (args: unknown) => (handlers[name] as unknown as (args: unknown) => unknown)(args),
      } as unknown as Parameters<typeof tool>[0]),
    );
}

function resolveClient(options: LiteLLMNativeGraphOptions, root: GraphNode): OpenAI {
  if (options.clientFactory) return options.clientFactory(root.config);
  if (options.client) return options.client;
  const baseURL = options.baseURL ?? process.env.LITELLM_BASE_URL;
  if (!baseURL) throw new Error('LiteLLM proxy baseURL is required (pass baseURL or set LITELLM_BASE_URL)');
  const apiKey = (options.apiKey ?? process.env.LITELLM_API_KEY) || 'not-needed';
  return new OpenAI({ apiKey, baseURL });
}

function modelFor(client: OpenAI, node: GraphNode) {
  return new OpenAIChatCompletionsModel(client, requestModel(node.config));
}

function userParts(content: MessageContent) {
  if (typeof content === 'string') return [{ type: 'input_text' as const, text: content }];
  return content.map((block) =>
    block.type === 'text'
      ? { type: 'input_text' as const, text: block.text }
      : { type: 'input_image' as const, image: imageBlockToUrl(block) },
  );
}

function buildInput(input: string, root: GraphNode, variables: Record<string, unknown>, history?: Message[]) {
  if (!history?.length) return input;
  const configMessages = root.config.instructions
    ? []
    : (root.config.messages ?? [])
        .filter((message) => message.role !== 'system')
        .map((message) => ({
          role: message.role as 'user' | 'assistant',
          content: parseTemplate(message.content, variables),
        }));
  return composeHistory({ configMessages, history, userInput: input }).map((message) =>
    message.role === 'assistant'
      ? {
          role: 'assistant' as const,
          content: [{ type: 'output_text' as const, text: contentToText(message.content) }],
        }
      : { role: 'user' as const, content: userParts(message.content) },
  );
}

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
 * Converts a resolved LaunchDarkly graph into OpenAI Agents SDK handoffs while
 * binding every node model to the same user-owned LiteLLM proxy client.
 */
export const toLiteLLMAgents = (
  definition: Promise<GraphDefinition>,
  options: LiteLLMNativeGraphOptions = {},
): {
  invoke: (input?: string, variables?: Record<string, unknown>, history?: Message[]) => Promise<ProviderGraphResponse>;
} => {
  reportUsage('litellm-agents.toLiteLLMAgents', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  const invoke = async (
    input = '',
    variables: Record<string, unknown> = {},
    history?: Message[],
  ): Promise<ProviderGraphResponse> => {
    const graph = await definition;
    if (!graph.enabled) throw new Error(`LiteLLM agent graph "${graph.key}" is disabled`);
    const root = graph.root;
    if (!root) throw new Error(`LiteLLM agent graph "${graph.key}" has no root node`);
    const ldContext = options.context;

    return trace.getTracer('@launchdarkly/ai-litellm-agents').startActiveSpan('launchdarkly.graph', async (span) => {
      const startTime = Date.now();
      const runId = crypto.randomUUID();
      // One try covers setup and the run, so a setup error (no proxy URL, an agent that was not
      // built) is recorded on the span and tracked as an invocation failure, like a run error.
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
        const node = graph.getNode(nodeKey);
        return node ? makeNodeTrackData(node, graph.key, entryRunId) : undefined;
      };
      try {
        span.setAttribute('launchdarkly.graph.key', graph.key);
        setLdSpanAttributes(span, { __ld: makeGraphTrackData(graph.key, runId), ldContext });
        const client = resolveClient(options, root);
        const agents: Record<string, Agent> = {};
        const models: Record<string, Model> = {};
        const path: string[] = [];
        const agentNameToKey = new Map<string, string>();

        await graph.reverseTraverse(async (node, context) => {
          const childHandoffs = node.edges.map((edge) => {
            const child = agents[edge.targetKey];
            if (!child) throw new Error(`Child agent "${edge.targetKey}" was not built`);
            return handoff(child);
          });
          const model = modelFor(client, node);
          models[node.key] = model;
          const instructions = instructionsFor(node, variables);
          const nodeTools = buildTools(node, options.toolHandlers ?? {});
          const agentName = sanitizeName(node.key);
          agentNameToKey.set(agentName, node.key);
          const { modelSettings } = agentRunSettings(
            node.config.model.parameters as Record<string, unknown> | undefined,
          );
          const agent = new Agent({
            name: agentName,
            model,
            modelSettings: modelSettings as unknown as AgentConfig['modelSettings'],
            handoffs: childHandoffs,
            ...(instructions ? { instructions } : {}),
            ...(nodeTools.length ? { tools: nodeTools } : {}),
          });
          agents[node.key] = agent;
          context[node.key] = agent;
        });

        const rootAgent = agents[root.key];
        if (!rootAgent) throw new Error(`Root agent "${root.key}" was not built`);
        const rootModel = models[root.key];
        if (!rootModel) throw new Error(`Root model "${root.key}" was not built`);
        const runner = new Runner({ modelProvider: { getModel: async () => rootModel }, tracingDisabled: true });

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
          const node = ldContext ? graph.getNode(nodeKey) : undefined;
          if (!ldContext || !node) return;
          getClient().track('$ld:ai:generation:success', ldContext, makeNodeTrackData(node, graph.key, nodeRunId), 1);
        };
        const enterNode = (agentName: string) => {
          const nodeKey = agentNameToKey.get(agentName);
          if (!nodeKey || path.includes(nodeKey)) return;
          const index = path.length;
          path.push(nodeKey);
          const node = ldContext ? graph.getNode(nodeKey) : undefined;
          if (!ldContext || !node) return;
          getClient().track(
            '$ld:ai:graph:node',
            ldContext,
            { ...makeNodeTrackData(node, graph.key, runId), nodeKey, index },
            1,
          );
        };
        runner.on('agent_start', (runCtx: unknown, agent: { name: string }) => {
          const nodeKey = agentNameToKey.get(agent.name);
          if (nodeKey) openEntry(nodeKey, runCtx);
          enterNode(agent.name);
        });
        runner.on('agent_end', (runCtx: unknown, agent: { name: string }) => {
          liveUsage = usageOf(runCtx) ?? liveUsage;
          const nodeKey = agentNameToKey.get(agent.name);
          if (nodeKey) endEntry(nodeKey);
        });
        runner.on('agent_handoff', (runCtx: unknown, fromAgent: { name: string }, toAgent: { name: string }) => {
          const fromKey = agentNameToKey.get(fromAgent.name);
          if (fromKey) endEntry(fromKey);
          const toKey = agentNameToKey.get(toAgent.name);
          if (toKey) openEntry(toKey, runCtx);
          enterNode(toAgent.name);
          if (!ldContext) return;
          const fromNode = fromKey ? graph.getNode(fromKey) : undefined;
          if (fromNode)
            getClient().track(
              '$ld:ai:graph:handoff_success',
              ldContext,
              makeNodeTrackData(fromNode, graph.key, runId),
              1,
            );
        });

        const runInput = buildInput(input, root, variables, history) as unknown as string;
        const rootRunOptions = agentRunSettings(
          root.config.model.parameters as Record<string, unknown> | undefined,
        ).runOptions;
        const result = (
          'maxTurns' in rootRunOptions
            ? await runner.run(rootAgent, runInput, rootRunOptions)
            : await runner.run(rootAgent, runInput)
        ) as {
          finalOutput?: unknown;
          state: { usage: { inputTokens?: number; outputTokens?: number; totalTokens?: number } };
        };
        const response =
          typeof result.finalOutput === 'string'
            ? result.finalOutput
            : result.finalOutput == null
              ? ''
              : JSON.stringify(result.finalOutput);
        const inputTokens = Number(result.state.usage.inputTokens ?? 0);
        const outputTokens = Number(result.state.usage.outputTokens ?? 0);
        const totalTokens = Number(result.state.usage.totalTokens ?? inputTokens + outputTokens);
        span.setAttribute('launchdarkly.graph.path', path.join('->'));
        span.setAttribute('gen_ai.usage.input_tokens', inputTokens);
        span.setAttribute('gen_ai.usage.output_tokens', outputTokens);
        span.setAttribute('gen_ai.usage.total_tokens', totalTokens);
        if (ldContext) {
          const graphTrackData = makeGraphTrackData(graph.key, runId);
          getClient().track('$ld:ai:graph:duration:total', ldContext, graphTrackData, Date.now() - startTime);
          getClient().track('$ld:ai:graph:total_tokens', ldContext, graphTrackData, totalTokens);
          getClient().track('$ld:ai:graph:invocation_success', ldContext, graphTrackData, 1);
        }
        span.setStatus({ code: SpanStatusCode.OK });
        return { response, usage: { input: inputTokens, output: outputTokens, total: totalTokens } };
      } catch (error) {
        // Setup can fail before the hooks exist; `entries` is then empty.
        trackOpenEntriesFailed(error, entries, liveUsage, nodeTrackData, ldContext);
        markSpanFailed(span, error);
        if (ldContext) {
          const graphTrackData = makeGraphTrackData(graph.key, runId);
          getClient().track('$ld:ai:graph:duration:total', ldContext, graphTrackData, Date.now() - startTime);
          getClient().track('$ld:ai:graph:invocation_failure', ldContext, graphTrackData, 1);
        }
        throw error;
      } finally {
        span.end();
      }
    });
  };

  return { invoke };
};
