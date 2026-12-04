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
  NATIVE_TOOL_KEY,
  NativeTool,
  reportUsage,
  setLdSpanAttributes,
  type ToolHandlerFn,
} from '@launchdarkly/ai-server';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import {
  configTurns,
  type GoogleAdkAgentsOptions,
  historyContents,
  instructionOf,
  resolveModel,
  resolveVertex,
} from './handler.js';
import { buildGenerateContentConfig } from './model-parameters.js';
import { usageCounts } from './spans.js';
import { LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION } from './version.js';

const TRACER = '@launchdarkly/ai-google-adk-agents';

export interface AdkGraphNode {
  key: string;
  config?: {
    model?: { name?: string; parameters?: Record<string, unknown> };
    provider?: { name?: string };
    instructions?: string;
    messages?: Array<{ role: string; content: unknown }>;
    tools?: Record<string, { name?: string; description?: string; parameters?: unknown }>;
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
}

export function toAdkAgents(definition: AdkGraphDefinition, options: AdkGraphOptions = {}) {
  reportUsage('google-adk-agents.toAdkAgents', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  const vertex = resolveVertex(options);
  return {
    async call(
      userInput: string,
      callOptions: AdkGraphCallOptions = {},
    ): Promise<{ response: string; usage: { input: number; output: number; total: number } }> {
      if (definition.enabled === false) {
        throw new Error(`Graph ${definition.key} is disabled`);
      }
      if (!definition.root) throw new Error('Graph has no root');

      const ldContext = callOptions.context ?? options.context;
      const span = trace.getTracer(TRACER).startSpan('launchdarkly.graph');
      span.setAttribute('launchdarkly.graph.key', definition.key);
      const started = Date.now();
      const runId = crypto.randomUUID();
      const path: string[] = [];
      const usage = { input: 0, output: 0, total: 0 };
      let response = '';
      try {
        setLdSpanAttributes(span, { __ld: makeGraphTrackData(definition.key, runId), ldContext });
        const handoff: { target?: string } = {};
        const variables = callOptions.variables ?? {};
        const agents = buildAgents(definition, variables, options.toolHandlers ?? {}, handoff, options, vertex);

        let current: AdkGraphNode | null = definition.root;
        const seen = new Set<string>();
        let history = callOptions.history;
        let currentInput = userInput;
        while (current && !seen.has(current.key)) {
          seen.add(current.key);
          if (ldContext) {
            getClient().track(
              '$ld:ai:graph:node',
              ldContext as never,
              { ...trackData(current, definition.key, runId), nodeKey: current.key, index: path.length },
              1,
            );
          }
          path.push(current.key);
          handoff.target = undefined;
          const seed = [...configTurns(current.config as never, variables), ...(history ?? [])];
          const step = await runAgent(agents.get(current.key) as LlmAgent, currentInput, seed);
          history = undefined;
          response = step.response;
          currentInput = step.response;
          usage.input += step.usage.input;
          usage.output += step.usage.output;
          usage.total += step.usage.total;
          const target = handoff.target;
          if (target && ldContext) {
            getClient().track(
              '$ld:ai:graph:handoff_success',
              ldContext as never,
              trackData(current, definition.key, runId),
              1,
            );
          }
          current = target ? definition.getNode(target) : null;
        }
        span.setAttribute('launchdarkly.graph.path', path.join('->'));
        span.setStatus({ code: SpanStatusCode.OK });
        if (ldContext) trackSuccess(definition.key, runId, ldContext, usage, started);
        return { response, usage };
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        span.recordException(err);
        span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
        if (ldContext) {
          getClient().track(
            '$ld:ai:graph:invocation_failure',
            ldContext as never,
            makeGraphTrackData(definition.key, runId),
            1,
          );
        }
        throw error;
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
): Map<string, LlmAgent> {
  const agents = new Map<string, LlmAgent>();
  if (definition.root) visit(definition, definition.root, agents, variables, toolHandlers, handoff, options, vertex);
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
      const builtin = (adk as unknown as Record<string, unknown>)[native.toolName];
      if (builtin && builtin !== FunctionTool) tools.push(builtin as FunctionTool);
      continue;
    }
    if (!isFunctionTool(toolName, fn)) continue;
    tools.push(
      new FunctionTool({
        name: toolName,
        description: spec.description ?? '',
        parameters: spec.parameters as never,
        execute: async (input: unknown) => (fn as (input: unknown) => unknown)(input),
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
          handoff.target = targetKey;
          return targetKey;
        },
      }),
    );
  }
  const config = (node.config ?? {}) as never;
  const generateContentConfig = buildGenerateContentConfig(node.config?.model?.parameters);
  agents.set(
    node.key,
    new LlmAgent({
      name: node.key.replace(/[^A-Za-z0-9_]/g, '_') || 'agent',
      model: resolveModel(config, options, vertex) as string,
      instruction: instructionOf(config, variables),
      tools,
      ...(generateContentConfig ? { generateContentConfig: generateContentConfig as never } : {}),
    }),
  );
  for (const targetKey of targets)
    visit(definition, definition.getNode(targetKey), agents, variables, toolHandlers, handoff, options, vertex);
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
): Promise<{ response: string; usage: { input: number; output: number; total: number } }> {
  const runner = new InMemoryRunner({ agent, appName: 'launchdarkly' });
  const session = await runner.sessionService.createSession({
    appName: 'launchdarkly',
    userId: 'graph',
  });
  if (history?.length && runner.sessionService?.appendEvent) {
    const { createEvent } = await import('@google/adk');
    for (const content of historyContents(history)) {
      await runner.sessionService.appendEvent({
        session,
        event: createEvent({ author: content.role, content: content as never }),
      });
    }
  }
  let response = '';
  let usage = { input: 0, output: 0, total: 0 };
  for await (const event of runner.runAsync({
    userId: 'graph',
    sessionId: session.id,
    newMessage: { role: 'user', parts: [{ text: userInput ?? '' }] },
  })) {
    if (!isFinalResponse(event)) continue;
    response = ((event as { content?: { parts?: Array<{ text?: string }> } }).content?.parts ?? [])
      .map((part) => part.text ?? '')
      .join('');
    usage = usageCounts((event as { usageMetadata?: unknown }).usageMetadata);
  }
  return { response, usage };
}
