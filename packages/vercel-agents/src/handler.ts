import {
  type AiConfigRep,
  type CanonicalTurn,
  type ConfigTurn,
  type ContentCaptureOptions,
  composeHistory,
  type config,
  configInternal,
  createHandlerInternal,
  createRunUsage,
  endSpanOnce,
  isFunctionTool,
  type LDContext,
  type Message,
  type MessageContent,
  markSpanFailed,
  type NativeTool,
  type ProviderHandler,
  parseTemplate,
  reportSpentUsage,
  reportUsage,
  type SpanUsage,
  setInputContentAttributes,
  setLdSpanAttributes,
  setModelIdentityAttributes,
  setOutputContentAttributes,
  setToolCallContentAttributes,
  setUsageSpanAttributes,
  type Tool,
  type ToolDefinitionInput,
  type ToolHandlerFn,
  textMessage,
  toHandlerUsage,
} from '@launchdarkly/ai-server';
import { context, type Span, SpanStatusCode, trace } from '@opentelemetry/api';
import {
  jsonSchema,
  type LanguageModel,
  type ModelMessage,
  Output,
  stepCountIs,
  ToolLoopAgent,
  type ToolSet,
  tool,
} from 'ai';
import { gatewayRegionProviderOptions } from './inference-region.js';
import { gatewayModelId } from './model-id.js';
import { buildModelParameterOptions } from './model-parameters.js';
import { LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION } from './version.js';

const TRACER_NAME = '@launchdarkly/ai-vercel-agents';
const MAX_STEPS = 10;

export interface VercelAgentsOptions extends ContentCaptureOptions {
  model?: LanguageModel;
  modelFactory?: (config: AiConfigRep) => LanguageModel | Promise<LanguageModel>;
}

type Usage = SpanUsage & { total: number };

function numberOrZero(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeUsage(usage: unknown): Usage {
  const raw = (usage ?? {}) as Record<string, unknown>;
  const input = numberOrZero(raw.inputTokens ?? raw.input_tokens ?? raw.input);
  const output = numberOrZero(raw.outputTokens ?? raw.output_tokens ?? raw.output);
  const details = raw.inputTokenDetails;
  const detail = (key: string) =>
    typeof details === 'object' && details !== null && key in details
      ? numberOrZero(Object.getOwnPropertyDescriptor(details, key)?.value)
      : 0;
  return {
    input,
    output,
    cacheRead: detail('cacheReadTokens'),
    cacheCreation: detail('cacheWriteTokens'),
    total: numberOrZero(raw.totalTokens ?? raw.total_tokens) || input + output,
  };
}

/**
 * Sums each model step as it ends, so a run that fails or is cancelled after a step completed can
 * still report what it spent: on its root span, and through `reportSpentUsage` into its token
 * events. The AI SDK only reports a run total once the whole run succeeds.
 */
function trackStepSpend(variables: Record<string, unknown>) {
  const runUsage = createRunUsage();
  // Aborts when the caller cancels the run (a shadow's timeout), so the run fails as `cancelled`.
  const signal = reportSpentUsage(variables, runUsage);
  return {
    runUsage,
    signal,
    onStepEnd(step: { usage?: unknown }) {
      // A step that reported no usage adds nothing: zeros would claim it cost nothing.
      if (step.usage == null) return;
      const usage = normalizeUsage(step.usage);
      runUsage.add(usage);
    },
    /** Writes the spend on a failed or abandoned root, when any step reported it. */
    writeTo(span: Span) {
      if (runUsage.reported) setUsageSpanAttributes(span, runUsage.total);
    },
  };
}

function returnedUsage(usage: Usage): Record<string, number> {
  return { ...toHandlerUsage(usage), total_tokens: usage.total };
}

function resultUsage(result: { usage?: unknown; steps?: Array<{ usage?: unknown }> }): Usage {
  if (result.usage) return normalizeUsage(result.usage);
  return (result.steps ?? []).reduce(
    (total, step) => {
      const usage = normalizeUsage(step.usage);
      total.input += usage.input;
      total.output += usage.output;
      total.cacheRead += usage.cacheRead;
      total.cacheCreation += usage.cacheCreation;
      total.total += usage.total;
      return total;
    },
    { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 },
  );
}

/**
 * Flags may store `outputFormat` with `type: "json_schema"` (the OpenAI response-format
 * descriptor) rather than a JSON Schema type, and commonly declare a partial `required`
 * list. Providers enforcing strict structured output reject an object schema unless
 * `required` names every property and extras are disallowed, so both are set here.
 */
function normalizeOutputSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const properties = schema.properties as Record<string, unknown> | undefined;
  if (!properties) return schema;
  return {
    ...schema,
    ...(schema.type === 'json_schema' ? { type: 'object' } : {}),
    required: Object.keys(properties),
    additionalProperties: false,
  };
}

/** The configured provider, lower-cased, with Bedrock and Gemini as their semconv values `aws.bedrock` and `gcp.gemini`. */
function servingProvider(config: AiConfigRep): string {
  const provider = (config.provider?.name || 'unknown').toLowerCase();
  switch (provider) {
    case 'bedrock':
      return 'aws.bedrock';
    case 'gemini':
      return 'gcp.gemini';
    default:
      return provider;
  }
}

async function resolveModel(config: AiConfigRep, options: VercelAgentsOptions): Promise<LanguageModel | string> {
  if (options.modelFactory) return options.modelFactory(config);
  if (options.model) return options.model;
  return gatewayModelId(config);
}

function instructions(config: AiConfigRep, variables: Record<string, unknown>): string | undefined {
  if (config.instructions) return parseTemplate(config.instructions, variables);
  const system = (config.messages ?? []).filter((message) => message.role === 'system');
  return system.length > 0 ? parseTemplate(system.map((message) => message.content).join('\n'), variables) : undefined;
}

function configTurns(config: AiConfigRep, variables: Record<string, unknown>): ConfigTurn[] {
  if (config.instructions) return [];
  return (config.messages ?? [])
    .filter((message) => message.role !== 'system')
    .map((message) => ({
      role: message.role as 'user' | 'assistant',
      content: parseTemplate(message.content, variables),
    }));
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

function toModelMessage(turn: CanonicalTurn): ModelMessage {
  return { role: turn.role, content: toAiContent(turn.content) } as ModelMessage;
}

function buildMessages(
  config: AiConfigRep,
  userInput: string,
  variables: Record<string, unknown>,
  history?: Message[],
): ModelMessage[] {
  const configured = configTurns(config, variables);
  if (history?.length) {
    return composeHistory({ configMessages: configured, history, userInput }).map(toModelMessage);
  }
  const turns: CanonicalTurn[] = [...configured];
  if (turns.at(-1)?.role !== 'user') turns.push({ role: 'user', content: userInput });
  return turns.map(toModelMessage);
}

function messageText(message: ModelMessage): string {
  if (typeof message.content === 'string') return message.content;
  return message.content
    .filter((part): part is Extract<(typeof message.content)[number], { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .join('');
}

function spanMessages(messages: ModelMessage[]) {
  return messages.map((message) =>
    textMessage(message.role === 'assistant' ? 'assistant' : 'user', messageText(message)),
  );
}

/**
 * Ends a failed tool call's span ERROR. A tool that failed on its own is `tool_error`; one the call's
 * cancellation stopped (an abort error, or any failure once the run's signal has aborted) is
 * `cancelled`, which wins when both apply. The recorded exception stays beside the label.
 */
function failToolSpan(span: Span, error: unknown, runAborted = false): void {
  markSpanFailed(span, error, runAborted ? 'cancelled' : 'tool_error');
  span.end();
}

function failSpan(span: Span, error: unknown): void {
  markSpanFailed(span, error);
  span.end();
}

function startChatSpan(config: AiConfigRep, parentSpan: Span): Span {
  const span = trace
    .getTracer(TRACER_NAME)
    .startSpan(`chat ${config.model.name}`, undefined, trace.setSpan(context.active(), parentSpan));
  span.setAttribute('gen_ai.operation.name', 'chat');
  setModelIdentityAttributes(span, servingProvider(config), config.model.name);
  return span;
}

function finishChatSpan(span: Span, usage: Usage): void {
  setUsageSpanAttributes(span, usage);
  span.setStatus({ code: SpanStatusCode.OK });
  span.end();
}

function buildTools(
  configTools: Record<string, Tool> | undefined,
  handlers: Record<string, ToolHandlerFn | NativeTool>,
  parentSpan: Span,
  captureContent: boolean,
  signal: AbortSignal | undefined,
): { tools: ToolSet; definitions: ToolDefinitionInput[] } {
  const available = Object.entries(configTools ?? {}).filter(
    ([name]) => Object.hasOwn(handlers, name) && isFunctionTool(name, handlers[name]),
  );
  return {
    tools: Object.fromEntries(
      available.map(([name, definition]) => [
        name,
        tool({
          description: definition.description ?? '',
          inputSchema: jsonSchema(definition.parameters),
          execute: async (args, options) => {
            const toolSpan = trace
              .getTracer(TRACER_NAME)
              .startSpan(`execute_tool ${name}`, undefined, trace.setSpan(context.active(), parentSpan));
            toolSpan.setAttribute('gen_ai.operation.name', 'execute_tool');
            toolSpan.setAttribute('gen_ai.tool.name', name);
            toolSpan.setAttribute('gen_ai.tool.call.id', options.toolCallId);
            setToolCallContentAttributes(toolSpan, captureContent, { arguments: args });
            try {
              const result = await (handlers[name] as (...args: unknown[]) => unknown)(args);
              setToolCallContentAttributes(toolSpan, captureContent, { result });
              toolSpan.setStatus({ code: SpanStatusCode.OK });
              toolSpan.end();
              return result;
            } catch (error) {
              failToolSpan(toolSpan, error, signal?.aborted);
              throw error;
            }
          },
        }),
      ]),
    ),
    definitions: available.map(([name, definition]) => ({
      name,
      description: definition.description,
      parameters: definition.parameters,
    })),
  };
}

async function buildAgent(
  config: AiConfigRep,
  variables: Record<string, unknown>,
  toolHandlers: Record<string, ToolHandlerFn | NativeTool>,
  parentSpan: Span,
  options: VercelAgentsOptions,
  captureContent: boolean,
  signal: AbortSignal | undefined,
  structuredOutput = true,
) {
  const system = instructions(config, variables);
  const { tools, definitions } = buildTools(config.tools, toolHandlers, parentSpan, captureContent, signal);
  const output =
    structuredOutput && config.outputFormat
      ? Output.object({ schema: jsonSchema(normalizeOutputSchema(config.outputFormat)) })
      : undefined;
  const model = await resolveModel(config, options);
  const providerOptions = gatewayRegionProviderOptions(config, model);
  const agent = new ToolLoopAgent({
    ...buildModelParameterOptions(config.model.parameters),
    model,
    ...(providerOptions ? { providerOptions } : {}),
    ...(system ? { instructions: system } : {}),
    ...(Object.keys(tools).length > 0 ? { tools } : {}),
    stopWhen: stepCountIs(MAX_STEPS),
    ...(output ? { output } : {}),
  });
  return { agent, definitions, system };
}

export function createVercelAgentsHandler(options: VercelAgentsOptions = {}): ProviderHandler {
  reportUsage('vercel-agents.createVercelAgentsHandler', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  return createVercelAgentsHandlerInternal(options);
}

/** `createVercelAgentsHandler` without the `$ld:ai:sdk:usage` report. Package-internal; not exported from the package index. */
export function createVercelAgentsHandlerInternal(options: VercelAgentsOptions = {}): ProviderHandler {
  const handler = createHandlerInternal(
    ['*', 'agent'],
    async (configRep, userInput = '', toolHandlers = {}, variables = {}, history) =>
      trace.getTracer(TRACER_NAME).startActiveSpan('invoke_agent', async (rootSpan) => {
        // Resolved per run, not per factory call, so a `configure()` after construction applies.
        const captureContent = handler.captureContent === true;
        rootSpan.setAttribute('gen_ai.operation.name', 'invoke_agent');
        setModelIdentityAttributes(rootSpan, servingProvider(configRep), configRep.model.name);
        setLdSpanAttributes(rootSpan, variables);
        let chatSpan: Span | undefined;
        const spend = trackStepSpend(variables);
        try {
          const messages = buildMessages(configRep, userInput, variables, history);
          const { agent, definitions, system } = await buildAgent(
            configRep,
            variables,
            toolHandlers,
            rootSpan,
            options,
            captureContent,
            spend.signal,
          );
          setInputContentAttributes(rootSpan, captureContent, {
            systemInstructions: system,
            messages: spanMessages(messages),
            toolDefinitions: definitions,
          });
          chatSpan = startChatSpan(configRep, rootSpan);
          const result = await agent.generate({
            messages,
            onStepEnd: spend.onStepEnd,
            ...(spend.signal && { abortSignal: spend.signal }),
          });
          const usage = resultUsage(result);
          const resultOutput = configRep.outputFormat ? JSON.stringify(result.output) : result.text;
          setOutputContentAttributes(chatSpan, captureContent, [textMessage('assistant', resultOutput)]);
          setOutputContentAttributes(rootSpan, captureContent, [textMessage('assistant', resultOutput)]);
          finishChatSpan(chatSpan, usage);
          setUsageSpanAttributes(rootSpan, {
            input: usage.input,
            output: usage.output,
            cacheRead: 0,
            cacheCreation: 0,
          });
          rootSpan.setStatus({ code: SpanStatusCode.OK });
          rootSpan.end();
          return { output: resultOutput, usage: returnedUsage(usage) };
        } catch (error) {
          if (chatSpan) failSpan(chatSpan, error);
          spend.writeTo(rootSpan);
          failSpan(rootSpan, error);
          throw error;
        }
      }),
    async function* streamHandler(configRep, userInput = '', toolHandlers = {}, variables = {}, history) {
      const captureContent = handler.captureContent === true;
      const rootSpan = trace.getTracer(TRACER_NAME).startSpan('invoke_agent');
      rootSpan.setAttribute('gen_ai.operation.name', 'invoke_agent');
      setModelIdentityAttributes(rootSpan, servingProvider(configRep), configRep.model.name);
      setLdSpanAttributes(rootSpan, variables);
      const spend = trackStepSpend(variables);
      let chatSpan: Span | undefined;
      let iterator: AsyncIterator<string> | undefined;
      let completed = false;
      let chatEnded = false;
      let rootEnded = false;
      let fullOutput = '';
      try {
        const messages = buildMessages(configRep, userInput, variables, history);
        const { agent, definitions, system } = await buildAgent(
          configRep,
          variables,
          toolHandlers,
          rootSpan,
          options,
          captureContent,
          spend.signal,
          false,
        );
        setInputContentAttributes(rootSpan, captureContent, {
          systemInstructions: system,
          messages: spanMessages(messages),
          toolDefinitions: definitions,
        });
        chatSpan = startChatSpan(configRep, rootSpan);
        const result = await agent.stream({ messages, onStepEnd: spend.onStepEnd });
        iterator = result.textStream[Symbol.asyncIterator]();
        while (true) {
          const next = await iterator.next();
          if (next.done) {
            completed = true;
            break;
          }
          fullOutput += next.value;
          yield { type: 'chunk' as const, text: next.value };
        }
        const usage = normalizeUsage(await result.usage);
        setOutputContentAttributes(chatSpan, captureContent, [textMessage('assistant', fullOutput)]);
        setOutputContentAttributes(rootSpan, captureContent, [textMessage('assistant', fullOutput)]);
        finishChatSpan(chatSpan, usage);
        chatEnded = true;
        setUsageSpanAttributes(rootSpan, { input: usage.input, output: usage.output, cacheRead: 0, cacheCreation: 0 });
        rootSpan.setStatus({ code: SpanStatusCode.OK });
        rootSpan.end();
        rootEnded = true;
        yield { type: 'done' as const, output: fullOutput, usage: returnedUsage(usage) };
      } catch (error) {
        if (chatSpan && !chatEnded) {
          failSpan(chatSpan, error);
          chatEnded = true;
        }
        if (!rootEnded) {
          spend.writeTo(rootSpan);
          failSpan(rootSpan, error);
          rootEnded = true;
        }
        throw error;
      } finally {
        if (!completed) await iterator?.return?.();
        if (chatSpan && !chatEnded) endSpanOnce(chatSpan, new Set(), true);
        if (!rootEnded) {
          // Abandoned: the steps that completed before the stop were billed.
          spend.writeTo(rootSpan);
          endSpanOnce(rootSpan, new Set(), true);
        }
      }
    },
    options.captureContent,
  );
  return handler;
}

export const vercelAgents = (
  configKey: string,
  userInput: string,
  context: LDContext,
  {
    captureContent,
    model,
    modelFactory,
    variables,
    ...options
  }: Omit<Parameters<typeof config>[0], 'handler' | 'key'> &
    VercelAgentsOptions & { variables?: Record<string, unknown> } = {},
) => {
  reportUsage('vercel-agents.vercelAgents', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  return configInternal({
    ...options,
    key: configKey,
    handler: createVercelAgentsHandlerInternal({ captureContent, model, modelFactory }),
  }).invoke(userInput, context, variables);
};
