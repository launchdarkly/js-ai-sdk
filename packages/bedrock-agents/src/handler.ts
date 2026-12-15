import type { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import {
  type AiConfigRep,
  addCachedTokensToInput,
  type ContentCaptureOptions,
  camelizeModelParameters,
  type config,
  configInternal,
  createHandlerInternal,
  endSpanOnce,
  isFunctionTool,
  type LDContext,
  type Message,
  markSpanFailed,
  type NativeTool,
  normalizeModelParameters,
  type ProviderHandler,
  parseTemplate,
  reportSpentUsage,
  reportUsage,
  type SpanMessage,
  type SpanMessagePart,
  setInputContentAttributes,
  setLdSpanAttributes,
  setModelIdentityAttributes,
  setOutputContentAttributes,
  setToolCallContentAttributes,
  setUsageSpanAttributes,
  type Tool,
  type ToolHandlerFn,
  toolResultString,
  toSemconvFinishReason,
} from '@launchdarkly/ai-server';
import { type Context, context, INVALID_SPAN_CONTEXT, type Span, SpanStatusCode, trace } from '@opentelemetry/api';
import {
  AfterModelCallEvent,
  AfterToolCallEvent,
  Agent,
  BedrockModel,
  type BedrockModelOptions,
  BeforeModelCallEvent,
  BeforeToolCallEvent,
  type InvokeOptions,
  MaxTokensError,
  type MessageData,
  type ModelStreamUpdateEvent,
  tool,
} from '@strands-agents/sdk';
import { z } from 'zod';
import { LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION } from './version.js';

const TRACER_NAME = '@launchdarkly/ai-bedrock-agents';

export interface BedrockAgentsHandlerOptions extends ContentCaptureOptions {
  /** Existing Bedrock Runtime client. It remains caller-owned. */
  client?: BedrockRuntimeClient;
  /** Bedrock bearer API key. Ignored when client is supplied. */
  apiKey?: string;
  /** AWS endpoint region, not the inference-profile prefix. */
  region?: string;
  /** Additional documented Strands BedrockModel options, evaluated per invocation. */
  modelOptions?: (config: AiConfigRep) => Partial<BedrockModelOptions>;
}

interface RawUsage extends Record<string, unknown> {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

function numberOrZero(value: unknown): number {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? number : 0;
}

function mapUsage(usage: Record<string, unknown> | undefined): RawUsage | undefined {
  if (!usage) return undefined;
  const input = numberOrZero(usage.inputTokens);
  const output = numberOrZero(usage.outputTokens);
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: numberOrZero(usage.totalTokens) || input + output,
    cache_read_input_tokens: numberOrZero(usage.cacheReadInputTokens),
    cache_creation_input_tokens: numberOrZero(usage.cacheWriteInputTokens),
  };
}

function emptyUsage(): RawUsage {
  return {
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
}

function addUsage(total: RawUsage, turn: RawUsage): void {
  total.input_tokens += turn.input_tokens;
  total.output_tokens += turn.output_tokens;
  total.total_tokens += turn.total_tokens;
  total.cache_read_input_tokens += turn.cache_read_input_tokens;
  total.cache_creation_input_tokens += turn.cache_creation_input_tokens;
}

function responseUsage(usage: RawUsage): Record<string, number> {
  return {
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    total_tokens: usage.total_tokens,
    ...(usage.cache_read_input_tokens ? { cache_read_input_tokens: usage.cache_read_input_tokens } : {}),
    ...(usage.cache_creation_input_tokens ? { cache_creation_input_tokens: usage.cache_creation_input_tokens } : {}),
  };
}

export function resolveBedrockModelId(config: AiConfigRep): string {
  const prefix = config.model.region?.trim();
  return prefix && !config.model.name.startsWith(`${prefix}.`) ? `${prefix}.${config.model.name}` : config.model.name;
}

function systemPrompt(config: AiConfigRep, variables: Record<string, unknown>): string | undefined {
  if (config.instructions) {
    return parseTemplate(config.instructions, variables);
  }
  if (config.messages?.length) {
    const systemMessages = config.messages.filter((message) => message.role === 'system');
    if (systemMessages.length) {
      return parseTemplate(systemMessages.map((message) => message.content).join('\n'), variables);
    }
  }
  return undefined;
}

function structuredOutputInstruction(outputFormat: Record<string, unknown>): string {
  return `Respond with valid JSON matching this schema:\n${JSON.stringify(outputFormat)}`;
}

/**
 * Strands native structured output when the schema converts, otherwise the same best-effort system
 * instruction `bedrock-messages` uses. An empty `{}` is a present (unconstrained) schema, not an
 * absent one, so it still takes the native path.
 */
function structuredOutputPlan(outputFormat: Record<string, unknown> | undefined): {
  schema?: z.ZodType;
  instruction?: string;
} {
  if (!outputFormat) return {};
  try {
    return { schema: z.fromJSONSchema(outputFormat) };
  } catch {
    return { instruction: structuredOutputInstruction(outputFormat) };
  }
}

// Strands (like Converse) rejects blank user input, so blank text is dropped and an otherwise
// empty turn carries this provider-safe sentinel.
const EMPTY_TEXT = '.';

function textBlock(text: string): MessageData['content'] {
  return [{ text: text.trim() ? text : EMPTY_TEXT }];
}

function contentData(content: unknown): MessageData['content'] {
  if (typeof content === 'string') return textBlock(content);
  if (!Array.isArray(content)) return textBlock('');
  const blocks = (
    content as Array<{
      type?: unknown;
      text?: unknown;
      source?: { type?: unknown; media_type?: unknown; data?: unknown };
    }>
  ).flatMap((block): MessageData['content'] => {
    if (block.type === 'text') {
      const text = String(block.text ?? '');
      return text.trim() ? [{ text }] : [];
    }
    if (block.type !== 'image') return [];
    if (block.source?.type === 'url') {
      throw new Error('Bedrock URL image history requires an explicit download-to-bytes policy');
    }
    if (block.source?.type === 'base64') {
      const format = String(block.source.media_type ?? '').split('/')[1];
      return format
        ? [
            {
              image: {
                format: format as 'png' | 'jpg' | 'jpeg' | 'gif' | 'webp',
                source: { bytes: Uint8Array.from(Buffer.from(String(block.source.data), 'base64')) },
              },
            },
          ]
        : [];
    }
    return [];
  });
  return blocks.length ? blocks : textBlock('');
}

function buildInput(config: AiConfigRep, userInput: string, variables: Record<string, unknown>, history?: Message[]) {
  const messages: MessageData[] = [];
  for (const message of config.messages ?? []) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    messages.push({ role: message.role, content: textBlock(parseTemplate(message.content, variables)) });
  }
  for (const message of history ?? []) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    messages.push({ role: message.role, content: contentData(message.content) });
  }
  const appendedInput = Boolean(userInput || messages.at(-1)?.role !== 'user');
  if (appendedInput) messages.push({ role: 'user', content: textBlock(userInput) });
  // Collapse to a bare string only when the sole turn is the input just appended. A lone
  // configured or history user turn keeps its content instead of being replaced by empty input.
  const content = messages[0]?.content[0];
  return appendedInput && messages.length === 1 && content && 'text' in content ? content.text : messages;
}

function buildTools(configTools: Record<string, Tool>, handlers: Record<string, ToolHandlerFn | NativeTool>) {
  return Object.entries(configTools).flatMap(([name, definition]) => {
    // `config.tools` is the allowlist; only its names with an own callable handler are offered.
    if (!Object.hasOwn(handlers, name)) return [];
    const handler = handlers[name];
    if (!isFunctionTool(name, handler)) return [];
    return [
      tool({
        name,
        // Strands' types declare a non-empty description and its registry rejects '', but an
        // absent one is accepted at runtime and dropped from the request, which is Go's
        // omit-when-empty shape. An explicit '' is treated the same way. The cast is the
        // mismatch between Strands' type and what it accepts.
        description: (definition.description || undefined) as string,
        inputSchema: definition.parameters,
        // Closed over, not looked up by name: the Strands loop can only dispatch what it was given.
        // The shared serializer keeps tool output text on every provider, not Strands' native form.
        callback: async (input) => toolResultString(await (handler as (input: unknown) => unknown)(input)),
      }),
    ];
  });
}

function modelOptions(config: AiConfigRep, options: BedrockAgentsHandlerOptions, modelId: string): BedrockModelOptions {
  const explicit = options.modelOptions?.(config) ?? {};
  const parameters = config.model.parameters ?? {};
  const documented: Partial<BedrockModelOptions> = {};
  if (typeof parameters.maxTokens === 'number') documented.maxTokens = parameters.maxTokens;
  else if (typeof parameters.max_tokens === 'number') documented.maxTokens = parameters.max_tokens;
  if (typeof parameters.temperature === 'number') documented.temperature = parameters.temperature;
  if (typeof parameters.topP === 'number') documented.topP = parameters.topP;
  else if (typeof parameters.top_p === 'number') documented.topP = parameters.top_p;
  if (Array.isArray(parameters.stopSequences)) documented.stopSequences = parameters.stopSequences as string[];
  else if (Array.isArray(parameters.stop_sequences)) documented.stopSequences = parameters.stop_sequences as string[];

  const token = options.client === undefined ? (options.apiKey ?? process.env.AWS_BEARER_TOKEN_BEDROCK) : undefined;
  const endpoint =
    options.client === undefined
      ? {
          ...(options.region ? { region: options.region } : {}),
          ...(token ? { apiKey: token } : {}),
          // Strands' apiKey only overwrites the Authorization header after SigV4 identity
          // resolution, which throws first when no ambient credentials exist. Registering the
          // bearer token on the client lets it win before signing. Caller clientConfig keys
          // survive; the token entries win, matching the documented apiKey precedence.
          ...(token
            ? {
                clientConfig: {
                  ...explicit.clientConfig,
                  token: { token },
                  authSchemePreference: ['httpBearerAuth'],
                },
              }
            : {}),
        }
      : {};
  return { ...explicit, ...documented, ...endpoint, modelId };
}

/**
 * `maxTurns` is an `invoke()` / `stream()` option, not a `BedrockModelOptions` field: it caps the
 * agentic loop rather than tuning any single model call, so it is read out of `model.parameters`
 * separately and forwarded to Strands' per-request `limits` instead of the `BedrockModel`
 * constructor. Both `max_turns` (the UI's spelling) and `maxTurns` are read.
 */
function buildMaxTurns(parameters: AiConfigRep['model']['parameters'] | unknown): number | undefined {
  const maxTurns = camelizeModelParameters(normalizeModelParameters(parameters)).maxTurns;
  return typeof maxTurns === 'number' ? maxTurns : undefined;
}

/**
 * Strands rejects a non-positive limit, and an unset cap must omit the options object entirely so
 * the call keeps its "no limit" contract (and its original single-argument shape).
 */
function turnLimit(
  parameters: AiConfigRep['model']['parameters'] | unknown,
): { turns: number; options: InvokeOptions } | undefined {
  const turns = buildMaxTurns(parameters);
  return turns !== undefined && Number.isFinite(turns) && turns > 0
    ? { turns, options: { limits: { turns } } }
    : undefined;
}

function turnsLimitError(turns: number): Error {
  return new Error(`Tool loop exceeded the maximum number of turns (${turns})`);
}

function installClient(model: BedrockModel, client: BedrockRuntimeClient | undefined): void {
  if (!client) return;
  const runtime = model as unknown as Record<string, unknown>;
  if ('client' in runtime) runtime.client = client;
  else runtime._client = client;
}

/**
 * Strands always creates its own OTel representation and does not expose a telemetry-off option.
 * Keep its useful in-memory traces while replacing only its private OTel tracer with non-recording
 * spans; the handler emits the repository's provider-neutral span tree through public hooks.
 */
function suppressStrandsOtel(agent: Agent): void {
  const runtime = agent as unknown as {
    _tracer?: { _tracer?: { startSpan(...args: unknown[]): Span } };
  };
  if (!runtime._tracer?._tracer) return;
  runtime._tracer._tracer = {
    startSpan: () => trace.wrapSpanContext(INVALID_SPAN_CONTEXT),
  };
}

function textParts(content: unknown): SpanMessagePart[] {
  if (!Array.isArray(content)) return [];
  return (
    content as Array<{
      text?: unknown;
      toolUse?: { toolUseId?: string; name?: unknown; input?: unknown };
    }>
  ).flatMap((block): SpanMessagePart[] => {
    const text = block.text;
    if (typeof text === 'string') return [{ type: 'text', content: text }];
    if (text && typeof text === 'object' && 'text' in text && typeof text.text === 'string') {
      return [{ type: 'text', content: text.text }];
    }
    if (block.toolUse) {
      return [
        {
          type: 'tool_call',
          id: block.toolUse.toolUseId,
          name: String(block.toolUse.name ?? ''),
          arguments: block.toolUse.input,
        },
      ];
    }
    return [];
  });
}

function messageText(message: unknown): string {
  return textParts((message as { content?: unknown } | undefined)?.content)
    .filter((part): part is Extract<SpanMessagePart, { type: 'text' }> => part.type === 'text')
    .map((part) => part.content)
    .join('');
}

function spanMessages(messages: ReadonlyArray<unknown>): SpanMessage[] {
  return messages.map((message) => ({
    role: String((message as { role?: unknown }).role ?? 'user'),
    parts: textParts((message as { content?: unknown }).content),
  }));
}

function failSpan(span: Span, error: unknown, ended?: Set<Span>): void {
  markSpanFailed(span, error);
  if (ended) endSpanOnce(span, ended);
  else span.end();
}

/**
 * Ends a failed tool call's span ERROR. A tool that failed on its own is `tool_error`; one the call's
 * cancellation stopped (an abort error, or any failure once the run's signal has aborted) is
 * `cancelled`, which wins when both apply. The recorded exception stays beside the label.
 */
function failToolSpan(span: Span, error: unknown, runAborted = false): void {
  markSpanFailed(span, error, runAborted || isAbortError(error) ? 'cancelled' : 'tool_error');
  span.end();
}

/** Whether `error`, or its `cause`, is an abort: an `AbortError`, or the OpenAI and Anthropic SDKs' `APIUserAbortError`. */
function isAbortError(error: unknown): boolean {
  for (let e = error as { name?: unknown; cause?: unknown } | null | undefined, depth = 0; e && depth < 3; depth++) {
    if (e.name === 'AbortError' || e.name === 'APIUserAbortError') return true;
    e = e.cause as typeof e;
  }
  return false;
}

function toolResultError(result: { content?: ReadonlyArray<unknown> }): Error {
  const text = (result.content ?? [])
    .map((block) => (block as { text?: unknown }).text)
    .find((t) => typeof t === 'string');
  return new Error(typeof text === 'string' && text ? text : 'Tool call failed');
}

function attachSpans(
  agent: Agent,
  modelId: string,
  parentContext: Context,
  captureContent: boolean,
): { close(error: unknown): void; abandon(ended: Set<Span>): void; spent(): RawUsage | undefined } {
  const modelSpans: Span[] = [];
  const toolSpans = new Map<string, Span>();
  // What the model turns that completed have spent, for a run that then fails or is cancelled.
  let spent: RawUsage | undefined;
  const empty = {
    close() {},
    abandon() {},
    spent: () => undefined,
  };
  if (typeof agent.addHook !== 'function') return empty;

  agent.addHook(BeforeModelCallEvent, (event) => {
    const span = trace.getTracer(TRACER_NAME).startSpan(`chat ${modelId}`, undefined, parentContext);
    span.setAttribute('gen_ai.operation.name', 'chat');
    setModelIdentityAttributes(span, 'aws.bedrock', modelId);
    setInputContentAttributes(span, captureContent, {
      messages: spanMessages(event.agent.messages),
    });
    modelSpans.push(span);
  });
  agent.addHook(AfterModelCallEvent, (event) => {
    const span = modelSpans.pop();
    if (!span) return;
    if (event.error) {
      // Strands throws MaxTokensError instead of returning stopData for a max-token stop, so this is
      // the only place that turn's reason is visible. The span still fails with the exception.
      if (event.error instanceof MaxTokensError) {
        span.setAttribute('gen_ai.response.finish_reasons', ['length']);
      }
      failSpan(span, event.error);
      return;
    }
    const usage = mapUsage(event.stopData?.message.metadata?.usage as unknown as Record<string, unknown> | undefined);
    span.setAttribute('gen_ai.response.model', modelId);
    const finishReason = toSemconvFinishReason(event.stopData?.stopReason);
    if (finishReason) span.setAttribute('gen_ai.response.finish_reasons', [finishReason]);
    // Absent usage stays absent: writing zeros would claim the turn cost nothing.
    if (usage) {
      setUsageSpanAttributes(span, addCachedTokensToInput(usage));
      spent = spent ?? emptyUsage();
      addUsage(spent, usage);
    }
    setOutputContentAttributes(span, captureContent, [
      { role: 'assistant', parts: textParts(event.stopData?.message.content) },
    ]);
    span.setStatus({ code: SpanStatusCode.OK });
    span.end();
  });
  agent.addHook(BeforeToolCallEvent, (event) => {
    const span = trace.getTracer(TRACER_NAME).startSpan(`execute_tool ${event.toolUse.name}`, undefined, parentContext);
    span.setAttribute('gen_ai.operation.name', 'execute_tool');
    span.setAttribute('gen_ai.tool.name', event.toolUse.name);
    span.setAttribute('gen_ai.tool.call.id', event.toolUse.toolUseId);
    setToolCallContentAttributes(span, captureContent, { arguments: event.toolUse.input });
    toolSpans.set(event.toolUse.toolUseId, span);
  });
  agent.addHook(AfterToolCallEvent, (event) => {
    const span = toolSpans.get(event.toolUse.toolUseId);
    if (!span) return;
    toolSpans.delete(event.toolUse.toolUseId);
    // Strands reports a tool it could not run (not offered, hook-cancelled, aborted) as an error
    // result with no `event.error`, so the result status is the failure signal too.
    const failed = event.error ?? (event.result?.status === 'error' ? toolResultError(event.result) : undefined);
    if (failed) {
      // Strands gives an aborted run's tool the same error result as a tool it could not run, so the
      // agent's cancel signal tells them apart: aborted is `cancelled`, anything else `tool_error`.
      // A hook that vetoes one call is a policy decision, not a cancelled run: it stays `tool_error`.
      failToolSpan(span, failed, event.agent?.cancelSignal?.aborted === true);
      return;
    }
    setToolCallContentAttributes(span, captureContent, { result: event.result });
    span.setStatus({ code: SpanStatusCode.OK });
    span.end();
  });
  const drain = () => {
    modelSpans.length = 0;
    toolSpans.clear();
  };

  return {
    close(error) {
      for (const span of modelSpans) failSpan(span, error);
      for (const span of toolSpans.values()) failToolSpan(span, error, agent.cancelSignal?.aborted === true);
      drain();
    },
    // Early `break`/`return` from `for await` runs `finally` without `catch`. Ending these
    // spans as abandoned marks them cancelled (ERROR, `error.type` `cancelled`), as every
    // handler does: a cancel is a failure.
    abandon(ended) {
      for (const span of modelSpans) endSpanOnce(span, ended, true);
      for (const span of toolSpans.values()) endSpanOnce(span, ended, true);
      drain();
    },
    spent: () => spent,
  };
}

function createAgent(
  config: AiConfigRep,
  toolHandlers: Record<string, ToolHandlerFn | NativeTool>,
  variables: Record<string, unknown>,
  options: BedrockAgentsHandlerOptions,
  includeStructuredOutput: boolean,
) {
  const modelId = resolveBedrockModelId(config);
  const model = new BedrockModel(modelOptions(config, options, modelId));
  installClient(model, options.client);
  const tools = config.tools ? buildTools(config.tools, toolHandlers) : [];
  const plan = includeStructuredOutput ? structuredOutputPlan(config.outputFormat) : {};
  const prompt = [systemPrompt(config, variables), plan.instruction].filter(Boolean).join('\n\n') || undefined;
  const agent = new Agent({
    model,
    ...(prompt ? { systemPrompt: prompt } : {}),
    ...(tools.length ? { tools } : {}),
    ...(plan.schema ? { structuredOutputSchema: plan.schema } : {}),
    printer: false,
  });
  suppressStrandsOtel(agent);
  return { agent, modelId, prompt };
}

/** Spent usage as `SpanUsage`, cache folded into input, or `undefined` when nothing was spent. */
const spentSpanUsage = (usage: RawUsage | undefined) => (usage ? addCachedTokensToInput(usage) : undefined);

function finishRoot(
  root: Span,
  modelId: string,
  usage: RawUsage | undefined,
  output: string,
  captureContent: boolean,
): void {
  root.setAttribute('gen_ai.response.model', modelId);
  if (usage) setUsageSpanAttributes(root, addCachedTokensToInput(usage));
  setOutputContentAttributes(root, captureContent, [{ role: 'assistant', parts: [{ type: 'text', content: output }] }]);
}

export function createBedrockAgentsHandler(options: BedrockAgentsHandlerOptions = {}): ProviderHandler {
  reportUsage('bedrock-agents.createBedrockAgentsHandler', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  return createBedrockAgentsHandlerInternal(options);
}

/** @internal Builds the handler without reporting helper usage. */
export function createBedrockAgentsHandlerInternal(options: BedrockAgentsHandlerOptions = {}): ProviderHandler {
  const handler = createHandlerInternal(
    ['Bedrock', 'agent'],
    async (config, userInput = '', toolHandlers = {}, variables = {}, history) => {
      // Resolved per run, not per factory call, so an unset option follows `configure()` and
      // defaults on.
      const captureContent = handler.captureContent === true;
      return trace.getTracer(TRACER_NAME).startActiveSpan('invoke_agent', async (root) => {
        const { agent, modelId, prompt } = createAgent(config, toolHandlers, variables, options, true);
        root.setAttribute('gen_ai.operation.name', 'invoke_agent');
        setModelIdentityAttributes(root, 'aws.bedrock', modelId);
        setLdSpanAttributes(root, variables);
        const input = buildInput(config, userInput, variables, history);
        setInputContentAttributes(root, captureContent, {
          systemInstructions: prompt,
          messages:
            typeof input === 'string'
              ? [{ role: 'user', parts: [{ type: 'text', content: input }] }]
              : spanMessages(input),
        });
        const hooks = attachSpans(agent, modelId, trace.setSpan(context.active(), root), captureContent);
        // Aborts when the caller cancels the run (a shadow's timeout). Strands stops at its next
        // checkpoint and returns `stopReason: 'cancelled'`, which then fails the run as `cancelled`.
        const signal = reportSpentUsage(variables, () => spentSpanUsage(hooks.spent()));
        const limit = turnLimit(config.model.parameters);
        const invokeOptions: InvokeOptions | undefined =
          limit || signal ? { ...limit?.options, ...(signal && { cancelSignal: signal }) } : undefined;
        try {
          const result = invokeOptions ? await agent.invoke(input, invokeOptions) : await agent.invoke(input);
          if (result.stopReason === 'cancelled') signal?.throwIfAborted();
          if (limit && result.stopReason === 'limitTurns') throw turnsLimitError(limit.turns);
          const output =
            result.structuredOutput !== undefined ? result.structuredOutput : messageText(result.lastMessage);
          const textOutput = typeof output === 'string' ? output : JSON.stringify(output);
          const usage = mapUsage(result.metrics?.accumulatedUsage as unknown as Record<string, unknown> | undefined);
          finishRoot(root, modelId, usage, textOutput, captureContent);
          root.setStatus({ code: SpanStatusCode.OK });
          root.end();
          return { output, usage: responseUsage(usage ?? emptyUsage()) };
        } catch (error) {
          hooks.close(error);
          // The turns that completed were billed; the root is where a config-scoped cost query looks.
          const spent = hooks.spent();
          if (spent) setUsageSpanAttributes(root, addCachedTokensToInput(spent));
          failSpan(root, error);
          throw error;
        }
      });
    },
    async function* streamHandler(config, userInput = '', toolHandlers = {}, variables = {}, history) {
      const captureContent = handler.captureContent === true;
      const root = trace.getTracer(TRACER_NAME).startSpan('invoke_agent');
      const ended = new Set<Span>();
      const { agent, modelId, prompt } = createAgent(config, toolHandlers, variables, options, false);
      root.setAttribute('gen_ai.operation.name', 'invoke_agent');
      setModelIdentityAttributes(root, 'aws.bedrock', modelId);
      setLdSpanAttributes(root, variables);
      const input = buildInput(config, userInput, variables, history);
      setInputContentAttributes(root, captureContent, {
        systemInstructions: prompt,
        messages:
          typeof input === 'string'
            ? [{ role: 'user', parts: [{ type: 'text', content: input }] }]
            : spanMessages(input),
      });
      const hooks = attachSpans(agent, modelId, trace.setSpan(context.active(), root), captureContent);
      reportSpentUsage(variables, () => spentSpanUsage(hooks.spent()));
      const limit = turnLimit(config.model.parameters);
      let output = '';
      let usage: RawUsage | undefined;
      try {
        const events = limit ? agent.stream(input, limit.options) : agent.stream(input);
        for await (const rawEvent of events) {
          const event = rawEvent as unknown as {
            type?: string;
            result?: {
              stopReason?: string;
              lastMessage?: unknown;
              metrics?: { accumulatedUsage?: unknown };
            };
          };
          if (event.type === 'modelStreamUpdateEvent') {
            const modelEvent = (event as unknown as ModelStreamUpdateEvent).event;
            if (modelEvent.type === 'modelContentBlockDeltaEvent' && modelEvent.delta.type === 'textDelta') {
              output += modelEvent.delta.text;
              yield { type: 'chunk' as const, text: modelEvent.delta.text };
            }
          }
          if (event.type === 'agentResultEvent' && event.result) {
            if (limit && event.result.stopReason === 'limitTurns') throw turnsLimitError(limit.turns);
            output = messageText(event.result.lastMessage) || output;
            usage = mapUsage(event.result.metrics?.accumulatedUsage as Record<string, unknown> | undefined);
          }
        }
        finishRoot(root, modelId, usage, output, captureContent);
        root.setStatus({ code: SpanStatusCode.OK });
        endSpanOnce(root, ended);
        yield { type: 'done' as const, output, usage: responseUsage(usage ?? emptyUsage()) };
      } catch (error) {
        hooks.close(error);
        const spent = hooks.spent();
        if (spent) setUsageSpanAttributes(root, addCachedTokensToInput(spent));
        failSpan(root, error, ended);
        throw error;
      } finally {
        // Success and failure already put `root` in `ended`. Abandonment is the remaining
        // path: cancel the in-flight Strands run and close open children as cancelled. The
        // root reports what the completed turns spent, and ends as a cancelled run.
        if (!ended.has(root)) {
          agent.cancel();
          hooks.abandon(ended);
          const spent = hooks.spent();
          if (spent) setUsageSpanAttributes(root, addCachedTokensToInput(spent));
        }
        endSpanOnce(root, ended, true);
      }
    },
    options.captureContent,
  );
  return handler;
}

export const bedrockAgents = (
  configKey: string,
  userInput: string,
  contextValue: LDContext,
  {
    captureContent,
    client,
    apiKey,
    region,
    modelOptions: optionsForModel,
    variables,
    ...options
  }: Omit<Parameters<typeof config>[0], 'handler' | 'key'> &
    BedrockAgentsHandlerOptions & { variables?: Record<string, unknown> } = {},
) => {
  reportUsage('bedrock-agents.bedrockAgents', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  return configInternal({
    ...options,
    key: configKey,
    handler: createBedrockAgentsHandlerInternal({
      captureContent,
      client,
      apiKey,
      region,
      modelOptions: optionsForModel,
    }),
  }).invoke(userInput, contextValue, variables);
};
