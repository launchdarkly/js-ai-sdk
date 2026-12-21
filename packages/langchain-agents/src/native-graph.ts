import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, type BaseMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { Annotation, addMessages, Command, END, START, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import {
  composeHistory,
  type GraphDefinition,
  type GraphNode,
  getClient,
  isFunctionTool,
  type LDContext,
  type Message,
  makeGraphTrackData,
  makeNodeTrackData,
  markSpanFailed,
  type NativeTool,
  type ProviderGraphResponse,
  parseTemplate,
  reportUsage,
  setLdSpanAttributes,
  type ToolHandlerFn,
  toolResultString,
} from '@launchdarkly/ai-server';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import { z } from 'zod';
import { resolveBaseModel } from './handler.js';
import { toLangChainMessages } from './messages.js';
import { libraryToolKeys, novaToolAliases } from './tool-names.js';
import { LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION } from './version.js';

// ─── helpers ─────────────────────────────────────────────────────────────────

const sanitizeName = (key: string) => key.replace(/[^a-z0-9_-]/gi, '_');

const HANDOFF_IGNORED = 'Ignored: only the first transfer in a turn routes.';

/** The text parts of a message's content, joined with no separator. */
const contentText = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
          .filter((c) => c?.type === 'text')
          .map((c) => c.text ?? '')
          .join('')
      : '';

/**
 * Rewrites the history a node finds when it is entered as provider-neutral text, so a
 * target on another provider never sees the previous node's tool or reasoning blocks
 * (spec §2.x.3). Human and system messages pass through. Exported for tests only; the
 * package index does not re-export it.
 */
export const toNeutralHistory = (
  messages: BaseMessage[],
  toolKeysByMessageId: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map(),
): BaseMessage[] => {
  const out: BaseMessage[] = [];
  let calls: { name: string; id?: string }[] = [];
  let toolKeys: ReadonlyMap<string, string> | undefined;
  let results: ToolMessage[] = [];
  const flush = () => {
    if (results.length === 0) return;
    const order = (r: ToolMessage) => {
      const i = calls.findIndex((c) => c.id === r.tool_call_id);
      return i === -1 ? calls.length : i;
    };
    const lines = [...results]
      .sort((a, b) => order(a) - order(b))
      .map((r) => {
        const name = calls[order(r)]?.name ?? r.name ?? '';
        return `[Tool result] ${toolKeys?.get(name) ?? name}: ${contentText(r.content)}`;
      });
    out.push(new HumanMessage(lines.join('\n')));
    results = [];
  };
  for (const m of messages) {
    if (ToolMessage.isInstance(m)) {
      results.push(m);
      continue;
    }
    flush();
    if (!AIMessage.isInstance(m)) {
      calls = [];
      toolKeys = undefined;
      out.push(m);
      continue;
    }
    calls = m.tool_calls ?? [];
    toolKeys = toolKeysByMessageId.get(m.id ?? '');
    const text = contentText(m.content);
    const lines = [
      ...(text ? [text] : []),
      ...calls.map(
        (c) => `[Tool call] ${toolKeys?.get(c.name) ?? c.name} ${JSON.stringify((c as { args?: unknown }).args ?? {})}`,
      ),
    ];
    if (lines.length > 0) out.push(new AIMessage(lines.join('\n')));
  }
  flush();
  return out;
};

const StateAnnotation = Annotation.Root({
  messages: Annotation<BaseMessage[]>({
    reducer: addMessages,
    default: () => [],
  }),
});
type WorkflowState = typeof StateAnnotation.State;

const buildSystemPrompt = (node: GraphNode, variables: Record<string, unknown>): string | undefined => {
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

const buildNodeTools = (
  node: GraphNode,
  toolHandlers: Record<string, ToolHandlerFn | NativeTool>,
  aliases: ReadonlyMap<string, string>,
) => {
  if (!node.config.tools) return [];
  return Object.entries(node.config.tools)
    .filter(([name]) => Object.hasOwn(toolHandlers, name) && isFunctionTool(name, toolHandlers[name]))
    .map(([name, toolConfig]) =>
      tool(
        async (args: Record<string, unknown>) => {
          const result = await (toolHandlers[name] as (...args: unknown[]) => unknown)(args);
          return toolResultString(result);
        },
        {
          name: aliases.get(name) ?? name,
          description: toolConfig.description ?? '',
          // biome-ignore lint/suspicious/noExplicitAny: LangChain tool schema type does not accept Record<string, unknown>
          schema: toolConfig.parameters as any,
        },
      ),
    );
};

const trackNode = (
  node: GraphNode,
  startTime: number,
  usage: { input: number; output: number; total: number },
  ldContext: LDContext | undefined,
  def: GraphDefinition,
  runId: string,
) => {
  if (!ldContext) return;
  const trackData = makeNodeTrackData(node, def.key, runId);
  const duration = Date.now() - startTime;
  getClient().track('$ld:ai:duration:total', ldContext, trackData, duration);
  getClient().track('$ld:ai:generation:success', ldContext, trackData, 1);
  if (usage.total > 0) getClient().track('$ld:ai:tokens:total', ldContext, trackData, usage.total);
  if (usage.input > 0) getClient().track('$ld:ai:tokens:input', ldContext, trackData, usage.input);
  if (usage.output > 0) getClient().track('$ld:ai:tokens:output', ldContext, trackData, usage.output);
};

/** A model call that failed or was cancelled: its duration and one `$ld:ai:generation:error`, under the visit's run id. */
const trackNodeFailure = (
  node: GraphNode,
  startTime: number,
  ldContext: LDContext | undefined,
  def: GraphDefinition,
  runId: string,
) => {
  if (!ldContext) return;
  const trackData = makeNodeTrackData(node, def.key, runId);
  getClient().track('$ld:ai:duration:total', ldContext, trackData, Date.now() - startTime);
  getClient().track('$ld:ai:generation:error', ldContext, trackData, 1);
};

const extractUsage = (msg: AIMessage) => {
  // biome-ignore lint/suspicious/noExplicitAny: LangChain AIMessage does not expose usage_metadata in public types
  const meta = (msg as any).usage_metadata;
  if (!meta) return { input: 0, output: 0, total: 0 };
  const input = meta.input_tokens ?? 0;
  const output = meta.output_tokens ?? 0;
  return { input, output, total: input + output };
};

// ─── toLangGraph ──────────────────────────────────────────────────────────────

/**
 * Converts a resolved `GraphDefinition` into a compiled LangGraph `StateGraph`
 * and returns a caller that runs it via `compiled.invoke`.
 *
 * @example
 * ```ts
 * import { resolveGraph } from '@launchdarkly/ai-server';
 * import { toLangGraph } from '@launchdarkly/ai-langchain-agents';
 *
 * const result = await toLangGraph(
 *   resolveGraph('support-graph', { context }),
 *   { toolHandlers: registry.tools, context }
 * ).invoke('I was double charged');
 * ```
 */
export const toLangGraph = (
  defPromise: Promise<GraphDefinition>,
  opts?: {
    toolHandlers?: Record<string, ToolHandlerFn | NativeTool>;
    /**
     * Factory to create the chat model for a node. It may return the model or a promise of it.
     * Defaults to the model that `createLangChainAgentsHandler()` builds for the node's config,
     * picked by its `provider.name`: `ChatAnthropic` for `anthropic`, `ChatBedrockConverse` for
     * `bedrock`, `ChatGoogleGenerativeAI` for `gemini`, and `ChatOpenAI` for any other name,
     * including an empty one.
     */
    modelFactory?: (node: GraphNode) => BaseChatModel | Promise<BaseChatModel>;
    /** LaunchDarkly context used for tracking events. Required for LD telemetry. */
    context?: LDContext;
  },
): {
  invoke: (input?: string, variables?: Record<string, unknown>, history?: Message[]) => Promise<ProviderGraphResponse>;
} => {
  reportUsage('langchain-agents.toLangGraph', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);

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
    // The same per-provider factory as the single-agent handler, so a node gets the model
    // class, parameter mapping and missing-package error that a `config()` call would.
    const modelFactory: (node: GraphNode) => BaseChatModel | Promise<BaseChatModel> =
      opts?.modelFactory ?? ((node) => resolveBaseModel(node.config));
    const ldContext = opts?.context;

    return trace.getTracer('@launchdarkly/ai-langchain-agents').startActiveSpan('launchdarkly.graph', async (span) => {
      const startTime = Date.now();
      const runId = crypto.randomUUID();
      // One try covers setup and the run, so a setup error (a graph that fails to compile)
      // is recorded on the span and tracked as an invocation failure, like a run error.
      try {
        setLdSpanAttributes(span, { __ld: makeGraphTrackData(def.key, runId), ldContext });

        const path: string[] = [];
        const toolKeysByMessageId = new Map<string, ReadonlyMap<string, string>>();
        const totalUsage = { input: 0, output: 0, total: 0 };

        const builder = new StateGraph(StateAnnotation);

        // Walk root → leaves, registering each node in the StateGraph
        await def.traverse(async (node) => {
          const nodeKey = sanitizeName(node.key);
          const outgoing = def.edgesFrom(node.key);
          const isTerminal = node.isTerminal();
          const isMultiChild = outgoing.length > 1;

          const chatModel = await modelFactory(node);
          const handoffKeys = outgoing.map((edge) => `transfer_to_${sanitizeName(edge.targetKey)}`);
          const handoffAliases = novaToolAliases(node.config, [], handoffKeys);
          const handoffNames = new Set(handoffKeys.map((key) => handoffAliases.get(key) ?? key));
          const aliases = novaToolAliases(node.config, handoffNames);
          const toolKeys = new Map([...libraryToolKeys(aliases), ...libraryToolKeys(handoffAliases)]);
          const regularTools = buildNodeTools(node, toolHandlers, aliases);

          // The node's last model call sets `first` (its first hand-off call id);
          // the tools step sets `handedOff` when that call routes.
          // `callIds` holds its last model call's tool call ids; `start` is where the
          // node's current visit began.
          // `runId` is the current visit's own run id: each node is its own model call and is
          // counted as its own run, so every visit gets a fresh one instead of the graph's.
          const routing: {
            first?: string;
            handedOff: boolean;
            callIds: Set<string | undefined>;
            start: number;
            runId: string;
          } = {
            handedOff: false,
            callIds: new Set(),
            start: 0,
            runId: '',
          };

          // Handoff tools for each child edge — returning Command routes the graph
          const handoffTools = outgoing.map((edge, index) => {
            const key = handoffKeys[index];
            const name = handoffAliases.get(key) ?? key;
            return tool(
              async (_input, config): Promise<Command | string> => {
                const toolCallId = config.toolCall?.id;
                // Only the first hand-off in a model message routes, as in graph().
                // The handedOff check also keeps first-wins when the calls carry no id.
                if (routing.handedOff || toolCallId !== routing.first) return HANDOFF_IGNORED;
                routing.handedOff = true;
                const targetKey = sanitizeName(edge.targetKey);
                if (ldContext) {
                  const trackData = makeNodeTrackData(node, def.key, runId);
                  getClient().track('$ld:ai:graph:handoff_success', ldContext, trackData, 1);
                }
                // The ToolMessage answers the call, so the next model call never sees
                // an unanswered tool call.
                return new Command({
                  goto: targetKey,
                  update: {
                    messages: [
                      new ToolMessage({
                        content: `Handed off to ${edge.targetKey}.`,
                        tool_call_id: toolCallId ?? '',
                        name,
                      }),
                    ],
                  },
                });
              },
              {
                name,
                description: `Transfer control to the ${edge.targetKey} agent`,
                schema: z.object({}),
              },
            );
          });

          const allTools = [...regularTools, ...handoffTools];

          // Node function: run the model, track LD events, return state update
          const nodeFunction = async (state: WorkflowState) => {
            if (!path.includes(node.key)) {
              const index = path.length;
              path.push(node.key);
              if (ldContext) {
                const nodeTrackData = makeNodeTrackData(node, def.key, runId);
                getClient().track('$ld:ai:graph:node', ldContext, { ...nodeTrackData, nodeKey: node.key, index }, 1);
              }
            }
            const nodeStartTime = Date.now();

            const systemPrompt = buildSystemPrompt(node, variables);
            const last = state.messages.at(-1);
            // A tool result for this node's own last call continues its tool loop;
            // anything else means the node was just entered.
            if (!(last && ToolMessage.isInstance(last) && routing.callIds.has(last.tool_call_id))) {
              routing.start = state.messages.length;
              routing.runId = crypto.randomUUID();
            }
            const conversationMessages = [
              ...toNeutralHistory(state.messages.slice(0, routing.start), toolKeysByMessageId),
              ...state.messages.slice(routing.start),
            ];
            const fullMessages: BaseMessage[] = [
              ...(systemPrompt ? [new SystemMessage(systemPrompt)] : []),
              ...conversationMessages,
            ];

            // No parallel_tool_calls: Bedrock Converse rejects it. The hand-off tools
            // keep only the first hand-off instead.
            const boundModel =
              allTools.length > 0
                ? // biome-ignore lint/suspicious/noExplicitAny: LangChain BaseChatModel.bindTools is not typed in the base class
                  (chatModel as any).bindTools(allTools)
                : chatModel;

            let result: AIMessage;
            try {
              result = (await boundModel.invoke(fullMessages)) as AIMessage;
            } catch (err) {
              // The visit's earlier model calls already sent their tokens; this call reported none.
              trackNodeFailure(node, nodeStartTime, ldContext, def, routing.runId);
              throw err;
            }
            const aliasedCalls = result.tool_calls?.filter((call) => toolKeys.has(call.name)) ?? [];
            if (aliasedCalls.length > 0) {
              result.id ||= crypto.randomUUID();
              toolKeysByMessageId.set(result.id, toolKeys);
              for (const call of aliasedCalls) call.id ||= crypto.randomUUID();
            } else if (result.id) {
              toolKeysByMessageId.delete(result.id);
            }
            routing.first = result.tool_calls?.find((tc) => handoffNames.has(tc.name))?.id;
            routing.handedOff = false;
            routing.callIds = new Set(result.tool_calls?.map((tc) => tc.id));
            const usage = extractUsage(result);
            totalUsage.input += usage.input;
            totalUsage.output += usage.output;
            totalUsage.total += usage.total;

            trackNode(node, nodeStartTime, usage, ldContext, def, routing.runId);

            return { messages: [result] };
          };

          builder.addNode(nodeKey, nodeFunction);

          if (allTools.length > 0) {
            // `ends` declares where a hand-off Command may go; LangGraph rejects other targets.
            const toolNode = new ToolNode(allTools);
            builder.addNode(
              `${nodeKey}_tools`,
              (state, config) => {
                return toolNode.invoke({ messages: state.messages.slice(-1) }, config);
              },
              {
                ends: outgoing.map((edge) => sanitizeName(edge.targetKey)),
              },
            );
          }

          // Edge wiring
          // biome-ignore lint/suspicious/noExplicitAny: LangGraph StateGraph addEdge/addConditionalEdges require literal types; cast builder to bypass
          const b = builder as any;
          if (node.key === def.root?.key) {
            b.addEdge(START, nodeKey);
          }

          if (isTerminal) {
            if (allTools.length > 0) {
              // tool loop → END
              b.addConditionalEdges(nodeKey, toolsCondition, { tools: `${nodeKey}_tools`, __end__: END });
              b.addEdge(`${nodeKey}_tools`, nodeKey);
            } else {
              b.addEdge(nodeKey, END);
            }
          } else {
            // A non-terminal node always has hand-off tools. Ending the turn without one
            // ends the run (multi-child) or moves to the child.
            const endTarget = isMultiChild ? END : sanitizeName(outgoing[0].targetKey);
            b.addConditionalEdges(nodeKey, toolsCondition, { tools: `${nodeKey}_tools`, __end__: endTarget });
            // No static edge back to the node: after a hand-off the Command routes to the
            // target and the node must not run again.
            b.addConditionalEdges(`${nodeKey}_tools`, () => (routing.handedOff ? END : nodeKey), [nodeKey, END]);
          }
        });

        const compiled = builder.compile();

        // History is a root-only concern: it seeds the initial message state the
        // entry node reads. Downstream nodes are reached through handoffs and see
        // the accumulated graph state, never the original `history` array.
        const initialMessages =
          history && history.length > 0
            ? toLangChainMessages(composeHistory({ history, userInput: input }))
            : [new HumanMessage(input)];

        const result = await compiled.invoke({ messages: initialMessages });

        const duration = Date.now() - startTime;

        // Extract final output from last AI message
        const lastMsg: BaseMessage | undefined = result.messages?.[result.messages.length - 1];
        const finalOutput = contentText(lastMsg?.content);

        span.setAttribute('launchdarkly.graph.path', path.join('->'));
        span.setAttribute('gen_ai.usage.input_tokens', totalUsage.input);
        span.setAttribute('gen_ai.usage.output_tokens', totalUsage.output);
        span.setAttribute('gen_ai.usage.total_tokens', totalUsage.total);

        if (ldContext) {
          const graphTrackData = makeGraphTrackData(def.key, runId);
          getClient().track('$ld:ai:graph:duration:total', ldContext, graphTrackData, duration);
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
