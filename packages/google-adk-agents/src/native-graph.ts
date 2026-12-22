/**
 * Compiles a LaunchDarkly agent graph into ADK agents with transfer tools.
 * Transfer tools select the next node; there is no unconditional Workflow chain.
 */
import * as adk from '@google/adk';
import { FunctionTool, InMemoryRunner, isFinalResponse, LlmAgent } from '@google/adk';
import {
  getClient,
  isFunctionTool,
  makeGraphTrackData,
  makeNodeTrackData,
  markSpanFailed,
  NATIVE_TOOL_KEY,
  NativeTool,
  reportUsage,
  setLdSpanAttributes,
  type ToolHandlerFn,
} from '@launchdarkly/ai-server';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import { withoutAdkSpans, withSpansRestored } from './adk-spans.js';
import {
  assertStructuredOutputFits,
  authorOf,
  configTurns,
  type GoogleAdkAgentsOptions,
  geminiSchema,
  historyContents,
  instructionOf,
  resolveModel,
  resolveVertex,
} from './handler.js';
import { ModelErrorPlugin, takeModelError } from './model-error.js';
import { buildGenerateContentConfig } from './model-parameters.js';
import { isCancelledResponse, usageCounts } from './spans.js';
import { LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION } from './version.js';

const TRACER = '@launchdarkly/ai-google-adk-agents';
const warnedNativeKeys = new Set<string>();

/** Safely look up an export on the ADK namespace. Some bundlers/test frameworks
 *  throw when accessing a member that does not exist on an ESM namespace object. */
function adkExport(name: string): unknown {
  try {
    return (adk as unknown as Record<string, unknown>)[name];
  } catch {
    return undefined;
  }
}

export interface AdkGraphNode {
  key: string;
  config?: {
    model?: { name?: string; parameters?: Record<string, unknown> };
    provider?: { name?: string };
    instructions?: string;
    messages?: Array<{ role: string; content: unknown }>;
    tools?: Record<string, { name?: string; description?: string; parameters?: unknown }>;
    outputFormat?: Record<string, unknown>;
  };
  meta?: { variationKey?: string; version?: number };
  edges?: Array<{ targetKey?: string; target_key?: string }>;
  isTerminal?: boolean | (() => boolean);
}

export interface AdkGraphDefinition {
  enabled?: boolean;
  key: string;
  root: AdkGraphNode | null;
  getNode: (key: string) => AdkGraphNode;
}

export interface AdkGraphOptions extends GoogleAdkAgentsOptions {
  toolHandlers?: Record<string, ToolHandlerFn | NativeTool>;
  context?: Record<string, unknown>;
}

export interface AdkGraphCallOptions {
  context?: Record<string, unknown>;
  variables?: Record<string, unknown>;
  history?: Array<{ role: string; content: unknown }>;
  /** Signal that cancels the graph run. ADK's `runAsync` aborts the in-flight model call. */
  abortSignal?: AbortSignal;
}

export function toAdkAgents(
  definition: AdkGraphDefinition | Promise<AdkGraphDefinition>,
  options: AdkGraphOptions = {},
) {
  reportUsage('google-adk-agents.toAdkAgents', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  const vertex = resolveVertex(options);
  return {
    // Named `call`, not `invoke` as on the other graph runners. Accepts a resolved
    // definition or the Promise `resolveGraph` returns.
    async call(
      userInput: string,
      callOptions: AdkGraphCallOptions = {},
    ): Promise<{ response: string; usage: { input: number; output: number; total: number } }> {
      // Resolve + gate before the span so a disabled / rootless graph is not
      // tracked as `$ld:ai:graph:invocation_failure` (same as toOpenAIAgents).
      const def = await definition;
      if (def.enabled === false) {
        throw new Error(`Graph ${def.key} is disabled`);
      }
      if (!def.root) throw new Error('Graph has no root');

      const ldContext = callOptions.context ?? options.context;
      const abortSignal = callOptions.abortSignal;
      const span = trace.getTracer(TRACER).startSpan('launchdarkly.graph');
      span.setAttribute('launchdarkly.graph.key', def.key);
      const started = Date.now();
      const runId = crypto.randomUUID();
      const path: string[] = [];
      const usage = { input: 0, output: 0, total: 0 };
      let response = '';
      // The node entry running now, so a run that fails or is cancelled can end that entry.
      let inFlight: { node: AdkGraphNode; runId: string; startedAt: number; spent: Usage } | undefined;
      try {
        setLdSpanAttributes(span, { __ld: makeGraphTrackData(def.key, runId), ldContext });
        const handoff: { target?: string } = {};
        const variables = callOptions.variables ?? {};
        // A tool call belongs to the node entry running now, so it carries that entry's run id.
        const onToolCall = (toolKey: string) => {
          if (!ldContext || !inFlight) return;
          getClient().track(
            '$ld:ai:tool_call',
            ldContext as never,
            { ...trackData(inFlight.node, def.key, inFlight.runId), toolKey },
            1,
          );
        };
        const agents = buildAgents(def, variables, options.toolHandlers ?? {}, handoff, options, vertex, onToolCall);

        let current: AdkGraphNode | null = def.root;
        const seen = new Set<string>();
        let history = callOptions.history;
        let currentInput = userInput;
        const originalInput = userInput;
        while (current && !seen.has(current.key)) {
          seen.add(current.key);
          if (ldContext) {
            getClient().track(
              '$ld:ai:graph:node',
              ldContext as never,
              { ...trackData(current, def.key, runId), nodeKey: current.key, index: path.length },
              1,
            );
          }
          path.push(current.key);
          handoff.target = undefined;
          // Each entry into a node is its own model call, tracked under its own run id;
          // graph-level events keep the graph's.
          const nodeRunId = crypto.randomUUID();
          const nodeStarted = Date.now();
          const spent = zeroUsage();
          inFlight = { node: current, runId: nodeRunId, startedAt: nodeStarted, spent };
          const seed = [...configTurns(current.config as never, variables), ...(history ?? [])];
          const step = await runAgent(
            agents.get(current.key) as LlmAgent,
            currentInput,
            seed,
            (delta) => {
              spent.input += delta.input;
              spent.output += delta.output;
              spent.total += delta.total;
            },
            abortSignal,
          );
          if (ldContext) {
            trackNodeSuccess(current, def.key, nodeRunId, ldContext, Date.now() - nodeStarted, step.usage);
          }
          inFlight = undefined;
          history = undefined;
          response = step.response;
          usage.input += step.usage.input;
          usage.output += step.usage.output;
          usage.total += step.usage.total;
          const target = handoff.target;
          if (target && ldContext) {
            getClient().track(
              '$ld:ai:graph:handoff_success',
              ldContext as never,
              trackData(current, def.key, runId),
              1,
            );
          }
          // Same threading as client.graph: keep the original request when handing off.
          currentInput = target
            ? `[Original request]\n${originalInput}\n\n[Previous agent response]\n${step.response}`
            : step.response;
          current = target ? def.getNode(target) : null;
        }
        span.setAttribute('launchdarkly.graph.path', path.join('->'));
        span.setAttribute('gen_ai.usage.input_tokens', usage.input);
        span.setAttribute('gen_ai.usage.output_tokens', usage.output);
        span.setAttribute('gen_ai.usage.total_tokens', usage.total);
        span.setStatus({ code: SpanStatusCode.OK });
        if (ldContext) trackSuccess(def.key, runId, ldContext, usage, started);
        return { response, usage };
      } catch (error) {
        // Use signal.reason when the signal was aborted so a quiet-exit AbortError
        // correctly resolves to error.type 'cancelled' via markSpanFailed.
        const failure = abortSignal?.aborted ? (abortSignal.reason ?? error) : error;
        markSpanFailed(span, failure);
        if (ldContext) {
          if (inFlight) {
            trackNodeFailure(
              inFlight.node,
              def.key,
              inFlight.runId,
              ldContext,
              Date.now() - inFlight.startedAt,
              inFlight.spent,
            );
            inFlight = undefined;
          }
          const graphData = makeGraphTrackData(def.key, runId);
          getClient().track('$ld:ai:graph:duration:total', ldContext as never, graphData, Date.now() - started);
          getClient().track('$ld:ai:graph:invocation_failure', ldContext as never, graphData, 1);
        }
        throw failure;
      } finally {
        span.end();
      }
    },
  };
}

function trackData(node: AdkGraphNode, graphKey: string, runId: string) {
  return makeNodeTrackData(
    {
      key: node.key,
      config: {
        model: { name: node.config?.model?.name ?? '' },
        provider: { name: node.config?.provider?.name ?? '' },
        instructions: node.config?.instructions ?? '',
      },
      meta: {
        variationKey: node.meta?.variationKey ?? '',
        version: node.meta?.version ?? 1,
        ...(typeof (node.meta as { modelKey?: unknown } | undefined)?.modelKey === 'string'
          ? { modelKey: (node.meta as { modelKey?: string }).modelKey }
          : {}),
        ...(typeof (node.meta as { modelVersion?: unknown } | undefined)?.modelVersion === 'number'
          ? { modelVersion: (node.meta as { modelVersion?: number }).modelVersion }
          : {}),
      },
      edges: [],
      isTerminal: false,
    } as never,
    graphKey,
    runId,
  );
}

type Usage = { input: number; output: number; total: number };

function zeroUsage(): Usage {
  return { input: 0, output: 0, total: 0 };
}

function trackNodeSuccess(
  node: AdkGraphNode,
  graphKey: string,
  runId: string,
  ldContext: unknown,
  duration: number,
  usage: Usage,
): void {
  const data = trackData(node, graphKey, runId);
  const client = getClient();
  client.track('$ld:ai:duration:total', ldContext as never, data, duration);
  client.track('$ld:ai:generation:success', ldContext as never, data, 1);
  client.track('$ld:ai:tokens:input', ldContext as never, data, usage.input);
  client.track('$ld:ai:tokens:output', ldContext as never, data, usage.output);
  client.track('$ld:ai:tokens:total', ldContext as never, data, usage.total);
}

function trackNodeFailure(
  node: AdkGraphNode,
  graphKey: string,
  runId: string,
  ldContext: unknown,
  duration: number,
  spent: Usage,
): void {
  const data = trackData(node, graphKey, runId);
  const client = getClient();
  client.track('$ld:ai:duration:total', ldContext as never, data, duration);
  client.track('$ld:ai:generation:error', ldContext as never, data, 1);
  if (spent.total > 0) client.track('$ld:ai:tokens:total', ldContext as never, data, spent.total);
  if (spent.input > 0) client.track('$ld:ai:tokens:input', ldContext as never, data, spent.input);
  if (spent.output > 0) client.track('$ld:ai:tokens:output', ldContext as never, data, spent.output);
}

function trackSuccess(
  graphKey: string,
  runId: string,
  ldContext: unknown,
  usage: { total: number },
  started: number,
): void {
  const client = getClient();
  const data = makeGraphTrackData(graphKey, runId);
  client.track('$ld:ai:graph:duration:total', ldContext as never, data, Date.now() - started);
  client.track('$ld:ai:graph:total_tokens', ldContext as never, data, usage.total);
  client.track('$ld:ai:graph:invocation_success', ldContext as never, data, 1);
}

function buildAgents(
  definition: AdkGraphDefinition,
  variables: Record<string, unknown>,
  toolHandlers: Record<string, ToolHandlerFn | NativeTool>,
  handoff: { target?: string },
  options: AdkGraphOptions,
  vertex: ReturnType<typeof resolveVertex>,
  onToolCall: (toolKey: string) => void,
): Map<string, LlmAgent> {
  const agents = new Map<string, LlmAgent>();
  if (definition.root)
    visit(definition, definition.root, agents, variables, toolHandlers, handoff, options, vertex, onToolCall);
  return agents;
}

function visit(
  definition: AdkGraphDefinition,
  node: AdkGraphNode,
  agents: Map<string, LlmAgent>,
  variables: Record<string, unknown>,
  toolHandlers: Record<string, ToolHandlerFn | NativeTool>,
  handoff: { target?: string },
  options: AdkGraphOptions,
  vertex: ReturnType<typeof resolveVertex>,
  onToolCall: (toolKey: string) => void,
): void {
  if (agents.has(node.key)) return;
  const tools: FunctionTool[] = [];
  const targets: string[] = [];
  for (const [name, spec] of Object.entries(node.config?.tools ?? {})) {
    const toolName = spec.name || name;
    const byName = Object.hasOwn(toolHandlers, toolName) ? toolHandlers[toolName] : undefined;
    const fn = byName ?? (Object.hasOwn(toolHandlers, name) ? toolHandlers[name] : undefined);
    if (!fn) continue;
    const native = nativeOf(fn);
    if (native) {
      const builtin = adkExport(native.toolName);
      if (builtin && builtin !== FunctionTool) {
        tools.push(builtin as FunctionTool);
      } else if (!warnedNativeKeys.has(native.toolName)) {
        warnedNativeKeys.add(native.toolName);
        // biome-ignore lint/suspicious/noConsole: no logger abstraction; a missing export must be visible
        console.warn(
          `[LaunchDarkly] NativeTool "${native.toolName}" has no matching export in @google/adk; the real export name may differ (e.g. google_search → GOOGLE_SEARCH).`,
        );
      }
      continue;
    }
    if (!isFunctionTool(toolName, fn)) continue;
    // ADK FunctionTool accepts Zod or a Gemini Schema (not raw JSON Schema). Convert.
    const parameters =
      spec.parameters && typeof spec.parameters === 'object'
        ? geminiSchema(spec.parameters as Record<string, unknown>)
        : undefined;
    tools.push(
      new FunctionTool({
        name: toolName,
        description: spec.description ?? '',
        ...(parameters ? { parameters: parameters as never } : {}),
        execute: async (input: unknown) => {
          onToolCall(toolName);
          return withSpansRestored(fn as (input: unknown) => unknown)(input);
        },
      }),
    );
  }
  for (const edge of node.edges ?? []) {
    const targetKey = edge.targetKey ?? edge.target_key;
    if (!targetKey) continue;
    targets.push(targetKey);
    tools.push(
      new FunctionTool({
        name: transferName(targetKey),
        description: `Transfer to ${targetKey}`,
        execute: () => {
          // The first handoff of the node run wins; later ones, in this turn or a later one, do not override it.
          // The first call to run is the first in the response: ADK JS runs one response's function calls in order (handleFunctionCallList in @google/adk functions.js: for...of with await).
          handoff.target ??= targetKey;
          return targetKey;
        },
      }),
    );
  }
  const config = (node.config ?? {}) as never;
  const generateContentConfig = buildGenerateContentConfig(node.config?.model?.parameters);
  // Gemini does not reliably combine structured output with transfer tools; skip
  // outputSchema only when the node has outgoing edges (transfer tools). Terminal
  // nodes with local tools keep their structured output.
  const outputSchema =
    targets.length === 0 && node.config?.outputFormat
      ? geminiSchema(node.config.outputFormat as Record<string, unknown>, true)
      : undefined;
  assertStructuredOutputFits(options, vertex, !!outputSchema, tools.length, node.config?.model?.name);
  agents.set(
    node.key,
    new LlmAgent({
      name: node.key.replace(/[^A-Za-z0-9_]/g, '_') || 'agent',
      model: resolveModel(config, options, vertex) as string,
      instruction: instructionOf(config, variables),
      tools,
      ...(outputSchema ? { outputSchema: outputSchema as never } : {}),
      ...(generateContentConfig ? { generateContentConfig: generateContentConfig as never } : {}),
    }),
  );
  for (const targetKey of targets)
    visit(
      definition,
      definition.getNode(targetKey),
      agents,
      variables,
      toolHandlers,
      handoff,
      options,
      vertex,
      onToolCall,
    );
}

function transferName(targetKey: string): string {
  return `transfer_to_${targetKey.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

function nativeOf(fn: ToolHandlerFn | NativeTool): NativeTool | undefined {
  if (fn instanceof NativeTool) return fn;
  const attached = (fn as { [NATIVE_TOOL_KEY]?: unknown })[NATIVE_TOOL_KEY];
  return attached instanceof NativeTool ? attached : undefined;
}

async function runAgent(
  agent: LlmAgent,
  userInput: string,
  history: Array<{ role: string; content: unknown }> | undefined,
  onUsage?: (delta: Usage) => void,
  abortSignal?: AbortSignal,
): Promise<{ response: string; usage: Usage }> {
  const modelErrors = new ModelErrorPlugin();
  const runner = new InMemoryRunner({ agent, appName: 'launchdarkly', plugins: [modelErrors] });
  const session = await runner.sessionService.createSession({
    appName: 'launchdarkly',
    userId: 'graph',
  });
  if (history?.length && runner.sessionService?.appendEvent) {
    const { createEvent } = await import('@google/adk');
    for (const content of historyContents(history)) {
      await runner.sessionService.appendEvent({
        session,
        event: createEvent({ author: authorOf(content, agent), content: content as never }),
      });
    }
  }
  let response = '';
  let usage = zeroUsage();
  for await (const event of withoutAdkSpans(
    runner.runAsync({
      userId: 'graph',
      sessionId: session.id,
      newMessage: { role: 'user', parts: [{ text: userInput ?? '' }] },
      ...(abortSignal ? { abortSignal } : {}),
    }),
  )) {
    if (event.partial) continue;
    // Count the event's own usage first, so a failing event is still reported as spent.
    const typed = event as { errorCode?: unknown; errorMessage?: unknown };
    const delta = usageCounts((event as { usageMetadata?: unknown }).usageMetadata);
    onUsage?.(delta);
    usage = {
      input: usage.input + delta.input,
      output: usage.output + delta.output,
      total: usage.total + delta.total,
    };
    if (typed.errorCode) {
      // The model call's own error, not one rebuilt from the event, so a status or an AbortError survives.
      const original = takeModelError(modelErrors);
      if (original) throw original;
      const code = String(typed.errorCode);
      // Model abort often arrives as an errorCode event, not AbortError.
      if (isCancelledResponse(typed, abortSignal?.aborted)) {
        const reason = abortSignal?.reason;
        const err = new Error(reason instanceof Error ? reason.message : String(typed.errorMessage ?? code));
        err.name = 'AbortError';
        throw err;
      }
      throw new Error(`ADK model error ${typed.errorCode}${typed.errorMessage ? `: ${typed.errorMessage}` : ''}`);
    }
    // Real ADK ends an aborted run quietly (empty output, no throw).
    // Check after each event so the run ends as cancelled, not success.
    if (abortSignal?.aborted) throw abortSignal.reason;
    if (!isFinalResponse(event)) continue;
    response = ((event as { content?: { parts?: Array<{ text?: string }> } }).content?.parts ?? [])
      .map((part) => part.text ?? '')
      .join('');
  }
  // Post-loop: catch quiet exits where ADK stopped yielding after signal aborted.
  if (abortSignal?.aborted) throw abortSignal.reason;
  return { response, usage };
}
