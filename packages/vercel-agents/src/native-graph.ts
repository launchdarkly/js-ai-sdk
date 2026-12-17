import {
  composeHistory,
  type GraphDefinition,
  type GraphNode,
  getClient,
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
} from '@launchdarkly/ai-server';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import { jsonSchema, type LanguageModel, type ModelMessage, stepCountIs, ToolLoopAgent, type ToolSet, tool } from 'ai';
import type { VercelAgentsOptions } from './handler.js';
import { gatewayRegionProviderOptions } from './inference-region.js';
import { gatewayModelId } from './model-id.js';
import { buildModelParameterOptions } from './model-parameters.js';
import { LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION } from './version.js';

const TRACER_NAME = '@launchdarkly/ai-vercel-agents';
const MAX_STEPS = 10;

export interface VercelNativeGraphOptions extends VercelAgentsOptions {
  toolHandlers?: Record<string, ToolHandlerFn | NativeTool>;
  context?: LDContext;
}

type Usage = { input: number; output: number; total: number };

function numberOrZero(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeUsage(usage: unknown): Usage {
  const raw = (usage ?? {}) as Record<string, unknown>;
  const input = numberOrZero(raw.inputTokens ?? raw.input_tokens ?? raw.input);
  const output = numberOrZero(raw.outputTokens ?? raw.output_tokens ?? raw.output);
  return { input, output, total: numberOrZero(raw.totalTokens ?? raw.total_tokens) || input + output };
}

async function resolveModel(node: GraphNode, options: VercelNativeGraphOptions): Promise<LanguageModel | string> {
  if (options.modelFactory) return options.modelFactory(node.config);
  if (options.model) return options.model;
  return gatewayModelId(node.config);
}

function nodeInstructions(node: GraphNode, variables: Record<string, unknown>): string | undefined {
  if (node.config.instructions) return parseTemplate(node.config.instructions, variables);
  const system = (node.config.messages ?? []).filter((message) => message.role === 'system');
  return system.length > 0 ? parseTemplate(system.map((message) => message.content).join('\n'), variables) : undefined;
}

function toAiContent(content: MessageContent): ModelMessage['content'] {
  if (typeof content === 'string') return content;
  return content.map((block) => {
    if (block.type === 'text') return { type: 'text' as const, text: block.text };
    if (block.source.type === 'url') {
      return { type: 'file' as const, data: new URL(block.source.url), mediaType: 'image' };
    }
    return {
      type: 'file' as const,
      data: Uint8Array.from(Buffer.from(block.source.data, 'base64')),
      mediaType: block.source.media_type,
    };
  });
}

function rootMessages(input: string, history?: Message[]): ModelMessage[] {
  if (!history?.length) return [{ role: 'user', content: input }];
  return composeHistory({ history, userInput: input }).map(
    (turn) => ({ role: turn.role, content: toAiContent(turn.content) }) as ModelMessage,
  );
}

function trackNodeUsage(
  node: GraphNode,
  graphKey: string,
  runId: string,
  context: LDContext | undefined,
  duration: number,
  usage: Usage,
): void {
  if (!context) return;
  const trackData = makeNodeTrackData(node, graphKey, runId);
  const client = getClient();
  client.track('$ld:ai:duration:total', context, trackData, duration);
  client.track('$ld:ai:generation:success', context, trackData, 1);
  client.track('$ld:ai:tokens:input', context, trackData, usage.input);
  client.track('$ld:ai:tokens:output', context, trackData, usage.output);
  client.track('$ld:ai:tokens:total', context, trackData, usage.total);
}

/**
 * A node that failed or was cancelled: its duration, one `$ld:ai:generation:error`, and the
 * tokens its completed steps spent (none when no step reported usage), under the node's run id.
 */
function trackNodeFailure(
  node: GraphNode,
  graphKey: string,
  runId: string,
  context: LDContext | undefined,
  duration: number,
  spent: Usage | undefined,
): void {
  if (!context) return;
  const trackData = makeNodeTrackData(node, graphKey, runId);
  const client = getClient();
  client.track('$ld:ai:duration:total', context, trackData, duration);
  client.track('$ld:ai:generation:error', context, trackData, 1);
  if (!spent) return;
  if (spent.total > 0) client.track('$ld:ai:tokens:total', context, trackData, spent.total);
  if (spent.input > 0) client.track('$ld:ai:tokens:input', context, trackData, spent.input);
  if (spent.output > 0) client.track('$ld:ai:tokens:output', context, trackData, spent.output);
}

export const toVercelAgents = (
  definition: Promise<GraphDefinition>,
  options: VercelNativeGraphOptions = {},
): {
  invoke: (input?: string, variables?: Record<string, unknown>, history?: Message[]) => Promise<ProviderGraphResponse>;
} => {
  reportUsage('vercel-agents.toVercelAgents', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  return {
    invoke: async (input = '', variables = {}, history) => {
      const def = await definition;
      if (!def.enabled) throw new Error(`Agent graph "${def.key}" is disabled`);
      if (!def.root) throw new Error(`Graph "${def.key}" has no root node`);
      const root = def.root;

      return trace.getTracer(TRACER_NAME).startActiveSpan('launchdarkly.graph', async (span) => {
        const startedAt = Date.now();
        const runId = crypto.randomUUID();
        const context = options.context;
        const handlers = options.toolHandlers ?? {};
        const selectedTargets = new Map<string, string>();
        const nodes = new Map<string, GraphNode>();
        const agents = new Map<string, ToolLoopAgent>();
        const path: string[] = [];
        // The node running now, so a failure can report it under its own run id with what it spent.
        let inFlight: { node: GraphNode; runId: string; startedAt: number; spent?: Usage } | undefined;

        try {
          setLdSpanAttributes(span, { __ld: makeGraphTrackData(def.key, runId), ldContext: context });
          await def.traverse(async (node) => {
            nodes.set(node.key, node);
            const regularTools = Object.entries(node.config.tools ?? {}).filter(
              ([name]) => Object.hasOwn(handlers, name) && isFunctionTool(name, handlers[name]),
            );
            const tools: ToolSet = Object.fromEntries(
              regularTools.map(([name, definition]) => [
                name,
                tool({
                  description: definition.description ?? '',
                  inputSchema: jsonSchema(definition.parameters),
                  execute: async (args) => (handlers[name] as (...args: unknown[]) => unknown)(args),
                }),
              ]),
            );

            for (const edge of def.edgesFrom(node.key)) {
              const handoffName = `transfer_to_${edge.targetKey}`;
              tools[handoffName] = tool({
                description:
                  typeof edge.handoff?.description === 'string'
                    ? edge.handoff.description
                    : `Transfer the conversation to ${edge.targetKey}`,
                inputSchema: jsonSchema({ type: 'object', properties: {}, additionalProperties: false }),
                execute: async () => {
                  selectedTargets.set(node.key, edge.targetKey);
                  if (context) {
                    getClient().track(
                      '$ld:ai:graph:handoff_success',
                      context,
                      makeNodeTrackData(node, def.key, runId),
                      1,
                    );
                  }
                  return { target: edge.targetKey };
                },
              });
            }

            const model = await resolveModel(node, options);
            const providerOptions = gatewayRegionProviderOptions(node.config, model);
            agents.set(
              node.key,
              new ToolLoopAgent({
                ...buildModelParameterOptions(node.config.model.parameters),
                model,
                ...(providerOptions ? { providerOptions } : {}),
                ...(nodeInstructions(node, variables) ? { instructions: nodeInstructions(node, variables) } : {}),
                ...(Object.keys(tools).length > 0 ? { tools } : {}),
                stopWhen: stepCountIs(MAX_STEPS),
              }),
            );
          });

          let current: GraphNode = root;
          let messages = rootMessages(input, history);
          const total: Usage = { input: 0, output: 0, total: 0 };
          let response = '';
          const visited = new Set<string>();

          while (current && !visited.has(current.key)) {
            visited.add(current.key);
            path.push(current.key);
            const agent = agents.get(current.key);
            if (!agent) throw new Error(`Vercel agent "${current.key}" was not built`);
            selectedTargets.delete(current.key);
            // Each node is its own model call and is counted as its own run, under a fresh run id.
            const nodeRunId = crypto.randomUUID();
            const nodeStartedAt = Date.now();
            const entry: NonNullable<typeof inFlight> = { node: current, runId: nodeRunId, startedAt: nodeStartedAt };
            inFlight = entry;
            const result = await agent.generate({
              messages,
              onStepEnd: (step: { usage?: unknown }) => {
                if (step.usage == null) return;
                const stepUsage = normalizeUsage(step.usage);
                const spent = entry.spent ?? { input: 0, output: 0, total: 0 };
                entry.spent = {
                  input: spent.input + stepUsage.input,
                  output: spent.output + stepUsage.output,
                  total: spent.total + stepUsage.total,
                };
              },
            });
            inFlight = undefined;
            const usage = normalizeUsage(result.usage);
            total.input += usage.input;
            total.output += usage.output;
            total.total += usage.total;
            response = result.text;
            trackNodeUsage(current, def.key, nodeRunId, context, Date.now() - nodeStartedAt, usage);

            const target = selectedTargets.get(current.key);
            if (!target || visited.has(target)) break;
            const next = nodes.get(target) ?? def.getNode(target);
            if (!next) throw new Error(`Handoff target "${target}" was not found in graph "${def.key}"`);
            current = next;
            messages = [{ role: 'user', content: response }];
          }

          span.setAttribute('launchdarkly.graph.path', path.join('->'));
          span.setAttribute('gen_ai.usage.input_tokens', total.input);
          span.setAttribute('gen_ai.usage.output_tokens', total.output);
          span.setAttribute('gen_ai.usage.total_tokens', total.total);

          if (context) {
            const trackData = makeGraphTrackData(def.key, runId);
            const client = getClient();
            client.track('$ld:ai:graph:duration:total', context, trackData, Date.now() - startedAt);
            client.track('$ld:ai:graph:total_tokens', context, trackData, total.total);
            client.track('$ld:ai:graph:invocation_success', context, trackData, 1);
          }
          span.setStatus({ code: SpanStatusCode.OK });
          return { response, usage: total };
        } catch (error) {
          if (inFlight) {
            const { node, runId: nodeRunId, startedAt, spent } = inFlight;
            trackNodeFailure(node, def.key, nodeRunId, context, Date.now() - startedAt, spent);
          }
          markSpanFailed(span, error);
          if (context) {
            const trackData = makeGraphTrackData(def.key, runId);
            getClient().track('$ld:ai:graph:duration:total', context, trackData, Date.now() - startedAt);
            getClient().track('$ld:ai:graph:invocation_failure', context, trackData, 1);
          }
          throw error;
        } finally {
          span.end();
        }
      });
    },
  };
};
