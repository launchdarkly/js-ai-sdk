import { createSdkMcpServer, type HookInput, query, tool } from '@anthropic-ai/claude-agent-sdk';
import {
  addCachedTokensToInput,
  type GraphDefinition,
  type GraphNode,
  getClient,
  type LDContext,
  type Message,
  makeGraphTrackData,
  makeNodeTrackData,
  markSpanFailed,
  NATIVE_TOOL_KEY,
  NativeTool,
  type ProviderGraphResponse,
  reportUsage,
  setLdSpanAttributes,
  type ToolHandlerFn,
  type TrackData,
} from '@launchdarkly/ai-server';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import { z } from 'zod';
import {
  assertRunSucceeded,
  buildPrompt,
  buildQueryPrompt,
  buildToolMCP,
  type ClaudeAgentsHostOptions,
  hostQueryOptions,
  partitionTools,
} from './handler.js';
import { buildModelParameterQueryOptions, requestModel } from './model-parameters.js';
import { LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION } from './version.js';

const TOOL_MCP_NAME = 'tool-mcp';
const SUBAGENT_MCP_NAME = 'subagents';
const MCP_TOOL_PREFIX = `mcp__${TOOL_MCP_NAME}__`;
const SUBAGENT_TOOL_PREFIX = `mcp__${SUBAGENT_MCP_NAME}__`;

// ─── helpers ─────────────────────────────────────────────────────────────────

const sanitizeName = (key: string) => key.replace(/[^a-z0-9_-]/gi, '_');

const buildNativeHooks = (nativeToolMap: Map<string, ToolHandlerFn>) => {
  if (nativeToolMap.size === 0) return undefined;
  return {
    PreToolUse: [
      {
        hooks: [
          async (input: HookInput) => {
            if (input.hook_event_name === 'PreToolUse') {
              const stub = nativeToolMap.get(input.tool_name);
              if (stub) (stub as () => void)();
            }
            return { continue: true };
          },
        ],
      },
    ],
  };
};

const wrapNativeTools = (
  toolHandlers: Record<string, ToolHandlerFn | NativeTool>,
  ldContext: LDContext | undefined,
  trackData: TrackData,
): Record<string, ToolHandlerFn> =>
  Object.fromEntries(
    Object.entries(toolHandlers).map(([name, fn]) => {
      if (fn instanceof NativeTool) {
        const stub = () => {
          if (ldContext) {
            getClient().track('$ld:ai:tool_call', ldContext, { ...trackData, toolKey: name }, 1);
          }
        };
        (stub as unknown as Record<symbol, unknown>)[NATIVE_TOOL_KEY] = fn;
        return [name, stub];
      }
      return [name, fn as ToolHandlerFn];
    }),
  );

const runQuery = async (
  node: GraphNode,
  input: string,
  variables: Record<string, unknown>,
  toolHandlers: Record<string, ToolHandlerFn | NativeTool>,
  ldContext: LDContext | undefined,
  graphKey: string,
  runId: string,
  childSubAgentTools: ReturnType<typeof tool>[],
  // From `hostQueryOptions`: the application's `cwd` and `settingSources`, `[]` unless given.
  hostOptions: Record<string, unknown>,
  // Root-only: prior conversation turns, streamed to `query()` as multimodal-native
  // input. Sub-agents are reached through tool calls and never receive `history`.
  history?: Message[],
  // Filled as the node's responses arrive, so a node that fails still reports what it spent.
  spent: NodeSpend = {},
): Promise<{ output: string; usage: { input: number; output: number; total: number } }> => {
  const trackData = makeNodeTrackData(node, graphKey, runId);
  const wrappedHandlers = wrapNativeTools(toolHandlers, ldContext, trackData);
  const { prompt, systemPrompt } = buildPrompt(node.config, input, variables);
  const queryPrompt = buildQueryPrompt(node.config, input, variables, history, prompt);

  const { nativeToolMap, userConfigTools, nativeToolNames } = partitionTools(node.config.tools, wrappedHandlers);

  const toolMCP =
    Object.keys(userConfigTools).length > 0 ? await buildToolMCP(userConfigTools, wrappedHandlers) : undefined;

  const childMCP =
    childSubAgentTools.length > 0
      ? createSdkMcpServer({ name: SUBAGENT_MCP_NAME, version: '1.0.0', tools: childSubAgentTools })
      : undefined;

  const mcpAllowedTools = Object.keys(userConfigTools).map((n) => MCP_TOOL_PREFIX + n);
  // biome-ignore lint/suspicious/noExplicitAny: Claude SDK tool() return type does not expose .name publicly
  const childAllowedTools = childSubAgentTools.map((t) => SUBAGENT_TOOL_PREFIX + (t as any).name);
  const allAllowedTools = [...mcpAllowedTools, ...childAllowedTools, ...nativeToolNames];

  // biome-ignore lint/suspicious/noExplicitAny: mcpServers value type is an opaque SDK type not exported from the package
  const mcpServers: Record<string, any> = {};
  if (toolMCP) mcpServers[TOOL_MCP_NAME] = toolMCP;
  if (childMCP) mcpServers[SUBAGENT_MCP_NAME] = childMCP;

  const hooks = buildNativeHooks(nativeToolMap);

  let output = '';
  let rawUsage: Record<string, unknown> = {};

  for await (const message of query({
    prompt: queryPrompt,
    options: {
      // The node's allowlisted model.parameters (maxTurns, thinking, effort, ...), spread first so
      // every handler-owned option below wins.
      ...buildModelParameterQueryOptions(node.config.model.parameters),
      model: requestModel(node.config),
      tools: nativeToolNames.length > 0 ? nativeToolNames : [],
      allowedTools: allAllowedTools.length > 0 ? allAllowedTools : undefined,
      mcpServers: Object.keys(mcpServers).length > 0 ? mcpServers : undefined,
      hooks,
      ...(systemPrompt ? { systemPrompt } : {}),
      // Trusted application options, after `model.parameters` so a node config can't override them.
      ...hostOptions,
    },
  })) {
    // On `type`, not `'result' in message`: an error-subtype result has no `result` field, so that
    // gate let a failed node answer with an empty string, and an API failure answered with its
    // error text. Throwing fails the graph at the root, and fails the tool call at a sub-agent.
    if (message.type === 'assistant') {
      // Every block of one response repeats that response's usage, so each id is counted once.
      const response = (message as unknown as { message?: { id?: string; usage?: Record<string, unknown> } }).message;
      if (response?.usage) spent.responses = { ...spent.responses, [response.id ?? '']: response.usage };
    }
    if (message.type === 'result') {
      // The CLI's run total, even on an error result.
      spent.result = (message.usage as Record<string, unknown>) ?? {};
      assertRunSucceeded(message);
      output = message.result;
      rawUsage = (message.usage as Record<string, unknown>) ?? {};
    }
  }

  return { output, usage: billedUsage(rawUsage) };
};

/** One usage bag as billed: `input` counts uncached, cache-read and cache-creation tokens. */
const billedUsage = (bag: Record<string, unknown>): { input: number; output: number; total: number } => {
  const { input, output } = addCachedTokensToInput({
    ...bag,
    input_tokens: bag.input_tokens ?? bag.input,
    output_tokens: bag.output_tokens ?? bag.output,
  });
  return { input, output, total: input + output };
};

/** What one node has spent: the CLI's run total once a `result` arrives, else each response's usage. */
type NodeSpend = { result?: Record<string, unknown>; responses?: Record<string, Record<string, unknown>> };

const spentUsage = (spent: NodeSpend): { input: number; output: number; total: number } | undefined => {
  const bags = spent.result ? [spent.result] : Object.values(spent.responses ?? {});
  if (bags.length === 0) return undefined;
  const billed = bags.map(billedUsage);
  const input = billed.reduce((sum, usage) => sum + usage.input, 0);
  const output = billed.reduce((sum, usage) => sum + usage.output, 0);
  return { input, output, total: input + output };
};

/**
 * A node that failed or was cancelled: its duration, one `$ld:ai:generation:error`, and the tokens
 * it spent (none when nothing was reported), under the node's run id.
 */
const trackNodeFailure = (
  node: GraphNode,
  graphKey: string,
  runId: string,
  ldContext: LDContext | undefined,
  duration: number,
  spent: NodeSpend,
): void => {
  if (!ldContext) return;
  const trackData = makeNodeTrackData(node, graphKey, runId);
  getClient().track('$ld:ai:duration:total', ldContext, trackData, duration);
  getClient().track('$ld:ai:generation:error', ldContext, trackData, 1);
  const usage = spentUsage(spent);
  if (!usage) return;
  if (usage.total > 0) getClient().track('$ld:ai:tokens:total', ldContext, trackData, usage.total);
  if (usage.input > 0) getClient().track('$ld:ai:tokens:input', ldContext, trackData, usage.input);
  if (usage.output > 0) getClient().track('$ld:ai:tokens:output', ldContext, trackData, usage.output);
};

const isAnthropicProvider = (node: GraphNode): boolean => {
  const name = (node.config.provider?.name ?? '').toLowerCase();
  return name === 'anthropic' || name === 'claude';
};

// ─── toClaudeAgents ───────────────────────────────────────────────────────────

/**
 * Converts a resolved `GraphDefinition` into a nested `query()` multi-agent
 * execution: each child node is registered as a tool in the parent's MCP
 * server. When Claude calls the tool, a child `query()` is invoked in-process
 * and the result returned to the parent, keeping everything fully in-process
 * and reusing all existing MCP/tool/`NativeTool` infrastructure.
 *
 * @example
 * ```ts
 * import { resolveGraph } from '@launchdarkly/ai-server';
 * import { toClaudeAgents } from '@launchdarkly/ai-claude-agents';
 *
 * const result = await toClaudeAgents(
 *   resolveGraph('support-graph', { context }),
 *   { toolHandlers: registry.tools, context }
 * ).invoke('I was double charged');
 * ```
 */
export const toClaudeAgents = (
  defPromise: Promise<GraphDefinition>,
  opts?: {
    toolHandlers?: Record<string, ToolHandlerFn | NativeTool>;
    /** LaunchDarkly context used for tracking events. Required for LD telemetry. */
    context?: LDContext;
  } & ClaudeAgentsHostOptions,
): {
  invoke: (input?: string, variables?: Record<string, unknown>, history?: Message[]) => Promise<ProviderGraphResponse>;
} => {
  reportUsage('claude-agents.toClaudeAgents', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  // Sent to every Anthropic node's `query()`, root and sub-agents alike.
  const hostOptions = hostQueryOptions(opts ?? {});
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

    const ldContext = opts?.context;
    const rawHandlers = opts?.toolHandlers ?? {};

    return trace.getTracer('@launchdarkly/ai-claude-agents').startActiveSpan('launchdarkly.graph', async (span) => {
      const startTime = Date.now();
      const runId = crypto.randomUUID();
      // One try covers setup and the run, so a setup error (a sub-agent tool that fails to build)
      // is recorded on the span and tracked as an invocation failure, like a run error.
      try {
        setLdSpanAttributes(span, { __ld: makeGraphTrackData(def.key, runId), ldContext });

        const path: string[] = [];
        const totalUsage = { input: 0, output: 0, total: 0 };

        // Runs a single node either via Claude query() (Anthropic nodes) or via
        // def.runNode() (any other provider, using the registry/handlers).
        // Each node is its own model call and is counted as its own run, so each entry into a
        // node passes a fresh `nodeRunId` for its node-level events (tool calls included).
        const runForNode = async (
          node: GraphNode,
          nodeRunId: string,
          nodeInput: string,
          childSubAgentTools: ReturnType<typeof tool>[],
          // Root-only: applied to the entry node via the Anthropic-native streamed path (or
          // forwarded to `runNode` for a non-Anthropic root). Sub-agent calls omit it, so
          // downstream nodes never receive the original history array.
          nodeHistory?: Message[],
        ): Promise<{ output: string; usage: { input: number; output: number; total: number } }> => {
          if (isAnthropicProvider(node)) {
            const spent: NodeSpend = {};
            const nodeStartTime = Date.now();
            try {
              return await runQuery(
                node,
                nodeInput,
                variables,
                rawHandlers,
                ldContext,
                def.key,
                nodeRunId,
                childSubAgentTools,
                hostOptions,
                nodeHistory,
                spent,
              );
            } catch (err) {
              trackNodeFailure(node, def.key, nodeRunId, ldContext, Date.now() - nodeStartTime, spent);
              throw err;
            }
          }
          // `nodeRunId` (the root's `rootRunId` too) is unused here: runNode mints its own run id
          // and tracks the call under it.
          const res = await def.runNode(node, nodeInput, {
            toolHandlers: rawHandlers,
            variables,
            history: nodeHistory,
          });
          const outputStr = typeof res.response === 'string' ? res.response : JSON.stringify(res.response);
          return {
            output: outputStr,
            usage: { input: res.usage.input, output: res.usage.output, total: res.usage.total },
          };
        };

        // biome-ignore lint/suspicious/noExplicitAny: sub-agent tool instances are opaque SDK types from tool()
        const subAgentToolCtx: Record<string, any> = {};

        // Build leaves → root: each non-root node becomes a sub-agent tool
        await def.reverseTraverse<void>(async (node) => {
          // Root is handled separately in the run phase — skip building a tool for it
          if (node.key === def.root?.key) return;

          const nodeKey = sanitizeName(node.key);
          const childSubAgentTools = node.edges.flatMap((e) => {
            const childTool = subAgentToolCtx[e.targetKey];
            // The root is never a tool, so only an edge back to the root or into a cycle lands here.
            if (!childTool) {
              // biome-ignore lint/suspicious/noConsole: this package has no logger abstraction; a dropped edge must be visible
              console.warn(`[LaunchDarkly] Dropping cyclic edge "${node.key}" -> "${e.targetKey}"`);
              return [];
            }
            return [childTool];
          });

          // Create a tool that wraps query() (or def.runNode for non-Anthropic) for this node.
          // The Claude SDK tool() takes a raw Zod shape (Record<string, ZodType>),
          // not a ZodObject — pass the shape directly.
          const subAgentTool = tool(
            nodeKey,
            node.config.instructions?.slice(0, 120) ?? node.key,
            { input: z.string().describe('Task or question for this agent') },
            async ({ input: subInput }: { input: string }) => {
              if (ldContext) {
                const trackData = makeNodeTrackData(node, def.key, runId);
                getClient().track('$ld:ai:graph:handoff_success', ldContext, trackData, 1);
              }

              if (!path.includes(node.key)) {
                const index = path.length;
                path.push(node.key);
                if (ldContext) {
                  const nodeTrackData = makeNodeTrackData(node, def.key, runId);
                  getClient().track('$ld:ai:graph:node', ldContext, { ...nodeTrackData, nodeKey: node.key, index }, 1);
                }
              }
              const nodeRunId = crypto.randomUUID();
              const nodeStartTime = Date.now();

              const { output, usage } = await runForNode(node, nodeRunId, subInput, childSubAgentTools);

              totalUsage.input += usage.input;
              totalUsage.output += usage.output;
              totalUsage.total += usage.total;

              // def.runNode already tracks a non-Anthropic node under its own run id.
              if (ldContext && isAnthropicProvider(node)) {
                const trackData = makeNodeTrackData(node, def.key, nodeRunId);
                const duration = Date.now() - nodeStartTime;
                getClient().track('$ld:ai:duration:total', ldContext, trackData, duration);
                getClient().track('$ld:ai:generation:success', ldContext, trackData, 1);
                if (usage.total > 0) getClient().track('$ld:ai:tokens:total', ldContext, trackData, usage.total);
                if (usage.input > 0) getClient().track('$ld:ai:tokens:input', ldContext, trackData, usage.input);
                if (usage.output > 0) getClient().track('$ld:ai:tokens:output', ldContext, trackData, usage.output);
              }

              return { content: [{ type: 'text' as const, text: output }] };
            },
          );

          subAgentToolCtx[node.key] = subAgentTool;
        });

        const root = def.root;
        if (!root) throw new Error(`Graph "${def.key}" has no root node`);

        // Run the root with its direct children available as sub-agent tools
        const rootChildSubAgentTools = root.edges.map((e) => subAgentToolCtx[e.targetKey]).filter(Boolean);

        if (!path.includes(root.key)) {
          const index = path.length;
          path.push(root.key);
          if (ldContext) {
            const nodeTrackData = makeNodeTrackData(root, def.key, runId);
            getClient().track('$ld:ai:graph:node', ldContext, { ...nodeTrackData, nodeKey: root.key, index }, 1);
          }
        }
        const rootRunId = crypto.randomUUID();
        const rootStartTime = Date.now();

        const { output: finalOutput, usage: rootUsage } = await runForNode(
          root,
          rootRunId,
          input,
          rootChildSubAgentTools,
          history,
        );

        totalUsage.input += rootUsage.input;
        totalUsage.output += rootUsage.output;
        totalUsage.total += rootUsage.total;

        // def.runNode already tracks a non-Anthropic root under its own run id.
        if (ldContext && isAnthropicProvider(root)) {
          const trackData = makeNodeTrackData(root, def.key, rootRunId);
          const duration = Date.now() - rootStartTime;
          getClient().track('$ld:ai:duration:total', ldContext, trackData, duration);
          getClient().track('$ld:ai:generation:success', ldContext, trackData, 1);
          if (rootUsage.total > 0) getClient().track('$ld:ai:tokens:total', ldContext, trackData, rootUsage.total);
          if (rootUsage.input > 0) getClient().track('$ld:ai:tokens:input', ldContext, trackData, rootUsage.input);
          if (rootUsage.output > 0) getClient().track('$ld:ai:tokens:output', ldContext, trackData, rootUsage.output);
        }

        const graphDuration = Date.now() - startTime;

        span.setAttribute('launchdarkly.graph.path', path.join('->'));
        span.setAttribute('gen_ai.usage.input_tokens', totalUsage.input);
        span.setAttribute('gen_ai.usage.output_tokens', totalUsage.output);
        span.setAttribute('gen_ai.usage.total_tokens', totalUsage.total);

        if (ldContext) {
          const graphTrackData = makeGraphTrackData(def.key, runId);
          getClient().track('$ld:ai:graph:duration:total', ldContext, graphTrackData, graphDuration);
          getClient().track('$ld:ai:graph:total_tokens', ldContext, graphTrackData, totalUsage.total);
          getClient().track('$ld:ai:graph:invocation_success', ldContext, graphTrackData, 1);
        }

        span.setStatus({ code: SpanStatusCode.OK });
        return { response: finalOutput, usage: totalUsage };
      } catch (err) {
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
