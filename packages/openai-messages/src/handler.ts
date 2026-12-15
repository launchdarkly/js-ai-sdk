import {
  type AiConfigRep,
  type CanonicalTurn,
  type ContentCaptureOptions,
  composeHistory,
  type config,
  configInternal,
  contentToText,
  createHandlerInternal,
  createRunUsage,
  endSpanOnce,
  imageBlockToUrl,
  isContentBlocks,
  isFunctionTool,
  type LDContext,
  type Message,
  markSpanFailed,
  type NativeTool,
  normalizeModelParameters,
  type ProviderHandler,
  parseTemplate,
  pickForwardedModelParameters,
  reportSpentUsage,
  reportUsage,
  type SpanMessage,
  type SpanMessagePart,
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
  toolResultString,
  validateMaxRetries,
} from '@launchdarkly/ai-server';
import { type Context, context, type Span, SpanStatusCode, trace } from '@opentelemetry/api';
import OpenAI from 'openai';
import type { ResponseCreateParamsBase } from 'openai/resources/responses/responses';
import { LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION } from './version.js';

const TRACER_NAME = '@launchdarkly/ai-openai-messages';

/**
 * Coerces a provider-reported token count to a finite number, defaulting to 0.
 *
 * Provider SDKs report usage as loosely-typed bags where a field may be absent, null, or a
 * partially-populated streaming value. An emitted `NaN` is worse than an emitted 0: `trackTokens`
 * guards on `total > 0`, and `NaN > 0` is false, so the metric is dropped silently rather than
 * reported low.
 *
 * Deliberately local rather than imported from the core package. It carries no LaunchDarkly or AI
 * meaning, so exporting it would make a generic numeric coercion part of that package's published
 * API and bind it to semver for the life of the SDK.
 */
function numberOrZero(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * The semantic conventions name an inference span `{gen_ai.operation.name} {gen_ai.request.model}`,
 * so the model belongs in the name and not only in `gen_ai.request.model`. A bare `chat` — which
 * this emitted for a while — aggregates more neatly but tells a reader nothing about which model
 * ran, which matters most in exactly the case this span exists for: a multi-turn run that switches
 * models partway through.
 */
function startModelSpan(config: AiConfigRep, parentContext: Context): Span {
  const span = trace.getTracer(TRACER_NAME).startSpan(`chat ${config.model.name}`, undefined, parentContext);
  span.setAttribute('gen_ai.operation.name', 'chat');
  setModelIdentityAttributes(span, 'openai', config.model.name);
  return span;
}

/**
 * OpenAI reports cached tokens *within* the input total (a subset), so — unlike Anthropic —
 * they are not added on top; `cached_tokens` is surfaced as cache_read for cross-handler parity
 * only. OpenAI has no cache-creation concept, so that count is always 0.
 */
function toSpanUsage(usage: OpenAI.Responses.ResponseUsage | undefined): SpanUsage {
  return {
    input: numberOrZero(usage?.input_tokens),
    output: numberOrZero(usage?.output_tokens),
    cacheRead: numberOrZero(usage?.input_tokens_details?.cached_tokens),
    cacheCreation: 0,
  };
}

function finishModelSpan(span: Span, responseModel: string, usage: OpenAI.Responses.ResponseUsage | undefined): void {
  span.setAttribute('gen_ai.response.model', responseModel);
  setUsageSpanAttributes(span, toSpanUsage(usage));
  span.setStatus({ code: SpanStatusCode.OK });
  span.end();
}

function finishRootSpan(span: Span, responseModel: string, runUsage: SpanUsage): void {
  // The model that answered, not the one requested: OpenAI resolves an alias like `gpt-4o` to a
  // dated snapshot, and the chat children already report the real value. A root copying
  // `config.model.name` would contradict its own children.
  span.setAttribute('gen_ai.response.model', responseModel);
  setUsageSpanAttributes(span, runUsage);
}

function startToolSpan(toolName: string, callId: string, parentContext: Context): Span {
  const span = trace.getTracer(TRACER_NAME).startSpan(`execute_tool ${toolName}`, undefined, parentContext);
  span.setAttribute('gen_ai.operation.name', 'execute_tool');
  span.setAttribute('gen_ai.tool.name', toolName);
  span.setAttribute('gen_ai.tool.call.id', callId);
  return span;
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

/**
 * `endedSpans` is passed only from the streaming path, where a `finally` may race this to the
 * same span; elsewhere there is exactly one end and the tracker is unnecessary.
 */
function failSpan(span: Span, error: unknown, endedSpans?: Set<Span>): void {
  markSpanFailed(span, error);
  if (endedSpans) endSpanOnce(span, endedSpans);
  else span.end();
}

type FunctionTool = {
  type: 'function';
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  strict: boolean;
};

const buildTools = (
  configTools: Record<string, Tool>,
  toolHandlers: Record<string, ToolHandlerFn | NativeTool>,
): { tools: FunctionTool[]; executableTools: Map<string, (...args: unknown[]) => unknown> } => {
  const executableTools = new Map<string, (...args: unknown[]) => unknown>();
  const tools = Object.entries(configTools).flatMap<FunctionTool>(([name, toolConfig]) => {
    if (!Object.hasOwn(toolHandlers, name)) return [];
    const handler = toolHandlers[name];
    if (!isFunctionTool(name, handler)) return [];
    executableTools.set(name, handler as (...args: unknown[]) => unknown);
    return [
      {
        type: 'function',
        name,
        description: toolConfig.description ?? '',
        parameters: toolConfig.parameters,
        strict: false,
      },
    ];
  });
  return { tools, executableTools };
};

function mapConversationTurn(turn: CanonicalTurn): OpenAI.Responses.ResponseInputItem {
  if (turn.role === 'assistant') {
    return { role: 'assistant', content: contentToText(turn.content) };
  }

  if (!isContentBlocks(turn.content)) {
    return { role: 'user', content: turn.content };
  }

  return {
    role: 'user',
    content: turn.content.map((block) =>
      block.type === 'text'
        ? { type: 'input_text' as const, text: block.text }
        : { type: 'input_image' as const, image_url: imageBlockToUrl(block), detail: 'auto' as const },
    ),
  };
}

function buildInputMessages(
  config: AiConfigRep,
  userInput: string,
  variables: Record<string, unknown>,
  history?: Message[],
): OpenAI.Responses.ResponseInputItem[] {
  if (config.messages && config.messages.length > 0) {
    const mapped = config.messages.map((m) => ({
      role: m.role as 'system' | 'user' | 'assistant',
      content: parseTemplate(m.content, variables),
    }));
    if (history && history.length > 0) {
      const systemMessages = mapped.filter((message) => message.role === 'system');
      const configMessages = mapped
        .filter(
          (message): message is { role: 'user' | 'assistant'; content: string } =>
            message.role === 'user' || message.role === 'assistant',
        )
        .map(({ role, content }) => ({ role, content }));
      return [...systemMessages, ...composeHistory({ configMessages, history, userInput }).map(mapConversationTurn)];
    }
    const lastMsg = mapped[mapped.length - 1];
    if (lastMsg?.role !== 'user') {
      mapped.push({ role: 'user' as const, content: userInput });
    }
    return mapped;
  }
  const instructions = config.instructions ? parseTemplate(config.instructions, variables) : '';
  if (history && history.length > 0) {
    return [
      ...(instructions ? [{ role: 'system' as const, content: instructions }] : []),
      ...composeHistory({ history, userInput }).map(mapConversationTurn),
    ];
  }
  return [
    ...(instructions ? [{ role: 'system' as const, content: instructions }] : []),
    { role: 'user' as const, content: userInput },
  ];
}

/**
 * A turn's content as span parts. An `input_image` part carries a full base64 data URL on the
 * wire, so it is noted as `[image]` rather than stringified into the span — the payload can run to
 * megabytes, and the agent handlers already record images this compactly.
 */
function inputContentParts(content: unknown): SpanMessagePart[] {
  if (typeof content === 'string') return [{ type: 'text', content }];
  if (!Array.isArray(content)) return [{ type: 'text', content: JSON.stringify(content) }];
  return content.map((part): SpanMessagePart => {
    const block = part as Record<string, unknown>;
    if (block.type === 'input_image') return { type: 'text', content: '[image]' };
    if (typeof block.text === 'string') return { type: 'text', content: block.text };
    return { type: 'text', content: JSON.stringify(part) };
  });
}

/**
 * The object a Responses tool call denotes, given the JSON string the API sends.
 *
 * `function_call.arguments` arrives as an opaque JSON string, while every other handler puts a
 * parsed object on a `tool_call` part. Passing the string through left the content carriers encoding
 * it a second time, so a reader saw `"arguments": "{\\"q\\":1}"` where an Anthropic span said
 * `"arguments": {"q": 1}`. The same run also parses these arguments to call the tool, so the object
 * is the shape the provider means.
 *
 * A string that is not JSON is returned unchanged rather than dropped: a truncated stream is worth
 * reporting verbatim, and reporting nothing would lose what the model asked for.
 */
function toolArguments(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

/**
 * Splits the Responses input list into system instructions and conversation turns.
 *
 * The system message is lifted out so it lands on `gen_ai.system_instructions` rather than being
 * buried mid-conversation; `setInputContentAttributes` puts it back as message 0 of the flat
 * carrier, which has no separate slot for it.
 */
function splitInputMessages(items: ReadonlyArray<unknown>): {
  systemInstructions?: string;
  messages: SpanMessage[];
} {
  const system: string[] = [];
  const messages: SpanMessage[] = [];

  for (const raw of items as Array<Record<string, unknown>>) {
    if (raw.role === 'system' || raw.role === 'developer') {
      system.push(String(raw.content ?? ''));
      continue;
    }
    if (raw.type === 'function_call_output') {
      messages.push({
        role: 'tool',
        parts: [
          {
            type: 'tool_call_response',
            id: typeof raw.call_id === 'string' ? raw.call_id : undefined,
            result: raw.output,
          },
        ],
      });
      continue;
    }
    if (raw.type === 'function_call') {
      messages.push({
        role: 'assistant',
        parts: [
          {
            type: 'tool_call',
            id: typeof raw.call_id === 'string' ? raw.call_id : undefined,
            name: String(raw.name ?? ''),
            arguments: toolArguments(raw.arguments),
          },
        ],
      });
      continue;
    }
    messages.push({
      role: typeof raw.role === 'string' ? raw.role : 'user',
      parts: inputContentParts(raw.content),
    });
  }

  return { systemInstructions: system.length > 0 ? system.join('\n') : undefined, messages };
}

/** Converts one Responses output item into canonical span message parts. */
function outputItemParts(item: Record<string, unknown>): SpanMessagePart[] {
  if (item.type === 'function_call') {
    return [
      {
        type: 'tool_call',
        id: typeof item.call_id === 'string' ? item.call_id : undefined,
        name: String(item.name ?? ''),
        arguments: toolArguments(item.arguments),
      },
    ];
  }
  if (item.type === 'reasoning') {
    const summary = Array.isArray(item.summary)
      ? (item.summary as Array<Record<string, unknown>>).map((entry) => String(entry.text ?? '')).join('\n')
      : '';
    return summary ? [{ type: 'reasoning', content: summary }] : [];
  }
  if (!Array.isArray(item.content)) return [];
  return (item.content as Array<Record<string, unknown>>)
    .filter((block) => block.type === 'output_text')
    .map((block) => ({ type: 'text' as const, content: String(block.text ?? '') }));
}

/**
 * Maps a Responses result onto semconv's `finish_reasons` vocabulary.
 *
 * The Responses API has no per-message finish reason of its own — it reports a run `status` plus, on
 * an incomplete run, a machine-readable cause — so the three cases a reader cares about are derived
 * here rather than passed through.
 */
function finishReasonOf(response: OpenAI.Responses.Response): string | undefined {
  if (response.output.some((item) => item.type === 'function_call')) return 'tool_calls';
  if (response.status === 'incomplete') {
    return response.incomplete_details?.reason === 'max_output_tokens' ? 'length' : 'content_filter';
  }
  return response.status === 'completed' ? 'stop' : undefined;
}

function setResponseOutputContent(span: Span, capture: boolean, response: OpenAI.Responses.Response): void {
  if (!capture) return;
  const finishReason = finishReasonOf(response);
  const messages: SpanMessage[] = (response.output as unknown as Array<Record<string, unknown>>).map((item) => ({
    role: typeof item.role === 'string' ? item.role : 'assistant',
    parts: outputItemParts(item),
    finishReason,
  }));
  setOutputContentAttributes(span, capture, messages);
}

/**
 * The `json_schema` text format for a structured-output request.
 *
 * Cast because the SDK types `schema` as a closed shape and does not admit the freeform JSON Schema
 * an AI Config's `outputFormat` is.
 */
// biome-ignore lint/suspicious/noExplicitAny: OpenAI SDK does not expose json_schema format with a freeform schema field
const jsonSchemaFormat = (schema: Record<string, unknown>): any => ({
  type: 'json_schema',
  name: 'output',
  schema,
  strict: false,
});

/** The catalog as sent, so the span reports what the model could actually call. */
const toToolDefinitions = (tools: FunctionTool[]): ToolDefinitionInput[] =>
  tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));

/**
 * `ResponseCreateParamsBase` keys this handler forwards from `config.model.parameters`, after the
 * `max_tokens` / `max_completion_tokens` → `max_output_tokens` rename below. The LaunchDarkly UI
 * offers the Chat Completions parameter set, and the Responses API this handler calls accepts
 * neither of those two names. `invoke` and `stream` forward the same keys.
 *
 * This is the cross-SDK OpenAI Messages list, the
 * same list the Python SDK forwards: settings that shape what the model generates, and nothing
 * else. Adding a key after 1.0 breaks nobody, and removing one does, so a key that does not
 * clearly shape generation stays off. The cross-SDK list also has `max_tool_calls`, which
 * `ResponseCreateParamsBase` in the installed `openai` package does not have, so it is not
 * forwarded.
 *
 * Handler-owned (this handler sets these itself, from the config and the call shape, so a
 * `model.parameters` value must not be able to override what it already decided): `model`,
 * `input`, `tools`, `previous_response_id`, `text`.
 *
 * Not forwarded:
 * - `stream`, `stream_options`: the handler chooses streaming itself, by calling
 *   `responses.create()` vs `responses.stream()`.
 * - `instructions`: prompt content. The handler puts the config's instructions into `input` as a
 *   system message.
 * - `background`: the call returns before the output exists, so the handler would get no result.
 * - `conversation`, `prompt`: server-side conversation state and stored prompt templates, which
 *   conflict with the `input` this handler builds and threads via `previous_response_id`.
 * - `store`, `prompt_cache_retention`, `truncation`, `context_management`: data retention and
 *   server-side state.
 * - `include`, `moderation`: change what comes back, not what the model generates.
 * - `metadata`, `user`, `safety_identifier`: identity and attribution.
 */
const FORWARDED_MODEL_PARAMETER_KEYS = [
  'max_output_tokens',
  'parallel_tool_calls',
  'prompt_cache_key',
  'reasoning',
  'service_tier',
  'temperature',
  'tool_choice',
  'top_logprobs',
  'top_p',
] as const;

type OpenAIHandlerOwnedKeys = 'input' | 'model' | 'previous_response_id' | 'text' | 'tools';
type OpenAIExcludedKeys =
  | 'background'
  | 'context_management'
  | 'conversation'
  | 'include'
  | 'instructions'
  | 'metadata'
  | 'moderation'
  | 'prompt'
  | 'prompt_cache_retention'
  | 'safety_identifier'
  | 'store'
  | 'stream'
  | 'stream_options'
  | 'truncation'
  | 'user';
// If a key of ResponseCreateParamsBase is added to the SDK and not classified above as forwarded,
// handler-owned, or excluded, this type resolves to something other than `never` and the
// assignment below fails to compile, naming the unclassified key.
type OpenAIUndecidedModelParameterKeys = Exclude<
  keyof ResponseCreateParamsBase,
  OpenAIHandlerOwnedKeys | OpenAIExcludedKeys | (typeof FORWARDED_MODEL_PARAMETER_KEYS)[number]
>;
const _openaiModelParameterKeysExhaustive: Record<OpenAIUndecidedModelParameterKeys, never> = {} as Record<
  never,
  never
>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** `reasoning` rebuilt with only `effort` and `summary`, or `undefined` if it is not an object or sets neither. */
function toReasoning(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) return undefined;
  const reasoning: Record<string, unknown> = {};
  if (value.effort !== undefined) reasoning.effort = value.effort;
  if (value.summary !== undefined) reasoning.summary = value.summary;
  return Object.keys(reasoning).length > 0 ? reasoning : undefined;
}

/** `tool_choice` is a mode string (`auto`, `none`, `required`) or an object with a string `type`. */
function isToolChoice(value: unknown): boolean {
  return typeof value === 'string' || (isPlainObject(value) && typeof value.type === 'string');
}

/**
 * Picks the subset of `config.model.parameters` that maps onto `ResponseCreateParamsBase`, after
 * renaming the two Chat Completions token-limit spellings the LaunchDarkly UI offers
 * (`max_tokens` and `max_completion_tokens`) to the Responses API's own `max_output_tokens`.
 * Precedence when a config sets more than one spelling: an explicit `max_output_tokens` wins, then
 * `max_completion_tokens`, then `max_tokens`. `reasoning` keeps only `effort` and `summary`, and a
 * malformed `reasoning` or `tool_choice` is dropped rather than sent. A config that sets nothing
 * here produces `{}`, so the provider call sees exactly what it always has.
 */
function buildModelParameterOptions(parameters: AiConfigRep['model']['parameters']): Record<string, unknown> {
  const normalized = normalizeModelParameters(parameters);
  const { max_tokens, max_completion_tokens, max_output_tokens, ...rest } = normalized;
  const resolvedMaxOutputTokens = max_output_tokens ?? max_completion_tokens ?? max_tokens;
  const withRenamedMaxTokens =
    resolvedMaxOutputTokens !== undefined ? { ...rest, max_output_tokens: resolvedMaxOutputTokens } : rest;
  const picked = pickForwardedModelParameters(withRenamedMaxTokens, FORWARDED_MODEL_PARAMETER_KEYS);
  if (picked.reasoning !== undefined) {
    const reasoning = toReasoning(picked.reasoning);
    if (reasoning) picked.reasoning = reasoning;
    else delete picked.reasoning;
  }
  if (picked.tool_choice !== undefined && !isToolChoice(picked.tool_choice)) delete picked.tool_choice;
  return picked;
}

export function createOpenAIMessagesHandler({
  captureContent,
  maxRetries,
}: ContentCaptureOptions & {
  /**
   * How many times the `OpenAI` client retries a failed request (a rate limit, a timeout, a 5xx)
   * before the error reaches the handler. Omit it to keep the client's own default of 2. Raise it
   * when many calls share one rate-limit window, as an evaluation run with many concurrent workers
   * does: two retries is thin when a whole batch hits the same window at once. The retries happen
   * inside the client, so a retried turn is still one `chat` span.
   */
  maxRetries?: number;
} = {}): ProviderHandler {
  reportUsage('openai-messages.createOpenAIMessagesHandler', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  return createOpenAIMessagesHandlerInternal({ captureContent, maxRetries });
}

function createOpenAIMessagesHandlerInternal({
  captureContent,
  maxRetries,
}: ContentCaptureOptions & { maxRetries?: number } = {}): ProviderHandler {
  // Checked here rather than left to the client, which accepts `-1` or `1.5` without complaint.
  validateMaxRetries(maxRetries);
  // Passed only when set, so an omitted value keeps the vendor default rather than a copy of it.
  const openai = new OpenAI(maxRetries !== undefined ? { maxRetries } : {});

  const MAX_STEPS = 10;

  const handler = createHandlerInternal(
    ['OpenAI', 'messages'],
    async (
      config: AiConfigRep,
      userInput = '',
      toolHandlers: Record<string, ToolHandlerFn | NativeTool> = {},
      variables: Record<string, unknown> = {},
      history?: Message[],
    ) => {
      // Resolved per run, not per factory call, so a `configure()` after construction applies.
      const captureContent = handler.captureContent === true;
      return trace.getTracer(TRACER_NAME).startActiveSpan('invoke_agent', async (span) => {
        span.setAttribute('gen_ai.operation.name', 'invoke_agent');
        setModelIdentityAttributes(span, 'openai', config.model.name);
        setLdSpanAttributes(span, variables);
        // Explicit rather than a bare `context.active()`: the active context only carries this
        // span while an OTel ContextManager is registered, so a host app that installs its own
        // TracerProvider without one would otherwise get a flat trace.
        const parentContext = trace.setSpan(context.active(), span);

        // Declared out here, not inside the `try`, so the failure path can still report the tokens
        // the run had already spent. Each turn is added by `runModelTurn` at the moment the provider
        // reports it, which is also the only place that can count a turn twice or forget one.
        const runUsage = createRunUsage();
        // Aborts when the caller cancels the run (a shadow's timeout): the turn fails as `cancelled`.
        const signal = reportSpentUsage(variables, runUsage);

        // Runs one provider turn under its own `chat` child span.
        const runModelTurn = async (
          params: OpenAI.Responses.ResponseCreateParamsNonStreaming,
          toolDefinitions: ToolDefinitionInput[],
        ): Promise<OpenAI.Responses.Response> => {
          signal?.throwIfAborted();
          const modelSpan = startModelSpan(config, parentContext);
          // Written before the call, so an in-flight or failed turn still shows what it was asked.
          if (captureContent) {
            const { systemInstructions, messages } = splitInputMessages(
              Array.isArray(params.input) ? params.input : [{ role: 'user', content: params.input }],
            );
            setInputContentAttributes(modelSpan, captureContent, { systemInstructions, messages, toolDefinitions });
          }
          let response: OpenAI.Responses.Response;
          try {
            response = (await (signal
              ? openai.responses.create(params, { signal })
              : openai.responses.create(params))) as OpenAI.Responses.Response;
          } catch (err) {
            failSpan(modelSpan, err);
            throw err;
          }
          setResponseOutputContent(modelSpan, captureContent, response);
          const finishReason = finishReasonOf(response);
          // Not content, so it is emitted regardless of the capture gate.
          if (finishReason) modelSpan.setAttribute('gen_ai.response.finish_reasons', [finishReason]);
          finishModelSpan(modelSpan, response.model, response.usage);
          // `toSpanUsage` of an absent bag is still a real object, so a turn that completed without
          // reported usage counts as reported — the call happened, whatever the provider said.
          runUsage.add(toSpanUsage(response.usage));
          return response;
        };

        try {
          const { tools, executableTools } = config.tools
            ? buildTools(config.tools, toolHandlers)
            : { tools: [], executableTools: new Map() };
          const inputMessages = buildInputMessages(config, userInput, variables, history);
          const toolDefinitions = toToolDefinitions(tools);

          const rootInput = splitInputMessages(inputMessages);
          setInputContentAttributes(span, captureContent, {
            systemInstructions: rootInput.systemInstructions,
            messages: rootInput.messages,
          });

          let response = await runModelTurn(
            {
              ...buildModelParameterOptions(config.model.parameters),
              model: config.model.name,
              input: inputMessages,
              tools: tools.length > 0 ? tools : undefined,
              previous_response_id: undefined,
              text: config.outputFormat ? { format: jsonSchemaFormat(config.outputFormat) } : undefined,
            },
            toolDefinitions,
          );

          let steps = 0;

          while (true) {
            const toolCalls = response.output.filter(
              (item): item is OpenAI.Responses.ResponseFunctionToolCall => item.type === 'function_call',
            );
            if (toolCalls.length === 0) break;

            if (steps++ >= MAX_STEPS) {
              throw new Error(`Tool loop exceeded the maximum number of steps (${MAX_STEPS})`);
            }

            const toolOutputs = await Promise.all(
              toolCalls.map(async (tc) => {
                const toolSpan = startToolSpan(tc.name, tc.call_id, parentContext);
                setToolCallContentAttributes(toolSpan, captureContent, { arguments: toolArguments(tc.arguments) });
                try {
                  const args = JSON.parse(tc.arguments) as Record<string, unknown>;
                  const handler = executableTools.get(tc.name);
                  if (!handler) throw new Error(`No handler registered for tool "${tc.name}"`);
                  const result = await handler(args);
                  setToolCallContentAttributes(toolSpan, captureContent, { result });
                  toolSpan.setStatus({ code: SpanStatusCode.OK });
                  toolSpan.end();
                  return {
                    type: 'function_call_output' as const,
                    call_id: tc.call_id,
                    output: toolResultString(result),
                  };
                } catch (err) {
                  failToolSpan(toolSpan, err, signal?.aborted);
                  throw err;
                }
              }),
            );

            response = await runModelTurn(
              {
                ...buildModelParameterOptions(config.model.parameters),
                model: config.model.name,
                previous_response_id: response.id,
                input: toolOutputs,
                tools: undefined,
                text: undefined,
              },
              toolDefinitions,
            );
          }

          const output = response.output_text ?? '';
          setOutputContentAttributes(span, captureContent, [
            { role: 'assistant', parts: [{ type: 'text', content: output }] },
          ]);
          finishRootSpan(span, response.model ?? config.model.name, runUsage.total);
          span.setStatus({ code: SpanStatusCode.OK });
          span.end();
          // Cache keys are deliberately omitted: OpenAI's input already includes them, and
          // `parseUsage` would otherwise fold them in a second time.
          return { output, usage: { input_tokens: runUsage.total.input, output_tokens: runUsage.total.output } };
        } catch (err) {
          // Report what the turns that did complete already cost; those tokens were billed and the
          // root is the only span a config-scoped cost query can find them on. Nothing is written
          // when no turn ever reported usage — see `reported`.
          if (runUsage.reported) finishRootSpan(span, config.model.name, runUsage.total);
          failSpan(span, err);
          throw err;
        }
      });
    },
    async function* streamHandler(
      config: AiConfigRep,
      userInput = '',
      toolHandlers: Record<string, ToolHandlerFn | NativeTool> = {},
      variables: Record<string, unknown> = {},
      history?: Message[],
    ) {
      const captureContent = handler.captureContent === true;
      const span = trace.getTracer(TRACER_NAME).startSpan('invoke_agent');
      span.setAttribute('gen_ai.operation.name', 'invoke_agent');
      setModelIdentityAttributes(span, 'openai', config.model.name);
      setLdSpanAttributes(span, variables);
      const parentContext = trace.setSpan(context.active(), span);

      // A consumer that `break`s out of `for await`, or throws inside the loop body, makes this
      // generator run `finally` without ever entering `catch`. Without the cleanup there the root
      // span is never ended, so it is never exported, and the whole run disappears from AI Config
      // Monitoring along with the `feature_flag` event it carries.
      const endedSpans = new Set<Span>();
      let openModelSpan: Span | undefined;
      // Outside the `try` for the same reason as the non-streaming path: the failure path has to be
      // able to report the tokens the completed turns already spent, and the model that answered.
      const runUsage = createRunUsage();
      // Aborts when the caller cancels the run (a shadow's timeout): a tool failing after it is `cancelled`.
      const signal = reportSpentUsage(variables, runUsage);
      let lastResponseModel = config.model.name;

      try {
        const { tools, executableTools } = config.tools
          ? buildTools(config.tools, toolHandlers)
          : { tools: [], executableTools: new Map() };
        const inputMessages = buildInputMessages(config, userInput, variables, history);
        const toolDefinitions = toToolDefinitions(tools);
        const rootInput = splitInputMessages(inputMessages);
        setInputContentAttributes(span, captureContent, {
          systemInstructions: rootInput.systemInstructions,
          messages: rootInput.messages,
        });

        let fullOutput = '';
        let previousResponseId: string | undefined;
        let currentInput: OpenAI.Responses.ResponseInputItem[] = inputMessages;
        let steps = 0;

        while (true) {
          const modelSpan = startModelSpan(config, parentContext);
          if (captureContent) {
            const turnInput = splitInputMessages(currentInput);
            setInputContentAttributes(modelSpan, captureContent, {
              systemInstructions: turnInput.systemInstructions,
              messages: turnInput.messages,
              toolDefinitions,
            });
          }
          openModelSpan = modelSpan;
          let finalResp: OpenAI.Responses.Response;
          try {
            const streamParams = previousResponseId
              ? {
                  ...buildModelParameterOptions(config.model.parameters),
                  model: config.model.name,
                  previous_response_id: previousResponseId,
                  input: currentInput,
                  tools: undefined,
                }
              : {
                  ...buildModelParameterOptions(config.model.parameters),
                  model: config.model.name,
                  input: currentInput,
                  tools: tools.length > 0 ? tools : undefined,
                  previous_response_id: undefined,
                };

            // biome-ignore lint/suspicious/noExplicitAny: streamParams union type does not match the SDK's overloaded stream() signature
            const responseStream = openai.responses.stream(streamParams as any);

            type ResponseTextDeltaEvent = { type: 'response.output_text.delta'; delta: string };

            // Yield text deltas for this turn
            for await (const event of responseStream) {
              if (event.type === 'response.output_text.delta') {
                yield { type: 'chunk' as const, text: (event as ResponseTextDeltaEvent).delta };
                fullOutput += (event as ResponseTextDeltaEvent).delta;
              }
            }

            finalResp = (await responseStream.finalResponse()) as OpenAI.Responses.Response;
          } catch (err) {
            // The tracker matters here: the outer `catch` also fails `openModelSpan`, which still
            // points at this span because the line that clears it is unreachable on this path.
            failSpan(modelSpan, err, endedSpans);
            throw err;
          }
          lastResponseModel = finalResp.model ?? config.model.name;
          setResponseOutputContent(modelSpan, captureContent, finalResp);
          const finishReason = finishReasonOf(finalResp);
          if (finishReason) modelSpan.setAttribute('gen_ai.response.finish_reasons', [finishReason]);
          finishModelSpan(modelSpan, lastResponseModel, finalResp.usage);
          openModelSpan = undefined;
          runUsage.add(toSpanUsage(finalResp.usage));

          const toolCalls = finalResp.output.filter(
            (item): item is OpenAI.Responses.ResponseFunctionToolCall => item.type === 'function_call',
          );
          if (toolCalls.length === 0) break;

          if (steps++ >= MAX_STEPS) {
            throw new Error(`Tool loop exceeded the maximum number of steps (${MAX_STEPS})`);
          }

          previousResponseId = finalResp.id;
          currentInput = await Promise.all(
            toolCalls.map(async (tc: OpenAI.Responses.ResponseFunctionToolCall) => {
              const toolSpan = startToolSpan(tc.name, tc.call_id, parentContext);
              setToolCallContentAttributes(toolSpan, captureContent, { arguments: toolArguments(tc.arguments) });
              try {
                const args = JSON.parse(tc.arguments) as Record<string, unknown>;
                const handler = executableTools.get(tc.name);
                if (!handler) throw new Error(`No handler registered for tool "${tc.name}"`);
                const result = await handler(args);
                setToolCallContentAttributes(toolSpan, captureContent, { result });
                toolSpan.setStatus({ code: SpanStatusCode.OK });
                toolSpan.end();
                return { type: 'function_call_output' as const, call_id: tc.call_id, output: toolResultString(result) };
              } catch (err) {
                failToolSpan(toolSpan, err, signal?.aborted);
                throw err;
              }
            }),
          );
        }

        setOutputContentAttributes(span, captureContent, [
          { role: 'assistant', parts: [{ type: 'text', content: fullOutput }] },
        ]);
        finishRootSpan(span, lastResponseModel, runUsage.total);
        span.setStatus({ code: SpanStatusCode.OK });
        endSpanOnce(span, endedSpans);

        yield {
          type: 'done' as const,
          output: fullOutput,
          usage: { input_tokens: runUsage.total.input, output_tokens: runUsage.total.output },
        };
      } catch (err) {
        if (openModelSpan) failSpan(openModelSpan, err, endedSpans);
        if (runUsage.reported) finishRootSpan(span, lastResponseModel, runUsage.total);
        failSpan(span, err, endedSpans);
        throw err;
      } finally {
        // A no-op on the success and failure paths; on abandonment it is the only chance to
        // close the tree. An abandoned stream still spent whatever its completed turns cost, and
        // unlike the `catch` path nothing else will write it, so it is reported here too.
        if (openModelSpan) endSpanOnce(openModelSpan, endedSpans, true);
        if (!endedSpans.has(span) && runUsage.reported) {
          finishRootSpan(span, lastResponseModel, runUsage.total);
        }
        endSpanOnce(span, endedSpans, true);
      }
    },
    captureContent,
  );
  return handler;
}

export const openaiMessages = (
  configKey: string,
  userInput: string,
  context: LDContext,
  // `captureContent`, `maxRetries` and `variables` are lifted out of `options`: the first two
  // configure the handler, the third belongs to the invocation. Passing any through to `config()`
  // drops it — which is how a `{{user_input}}` placeholder used to reach the model unsubstituted
  // whenever a caller used one of these wrappers instead of `config().invoke()`.
  {
    captureContent,
    maxRetries,
    variables,
    ...options
  }: Omit<Parameters<typeof config>[0], 'handler' | 'key'> &
    ContentCaptureOptions & {
      /** Retry count for the `OpenAI` client. See `createOpenAIMessagesHandler`. */
      maxRetries?: number;
      /** Template variables for the config's prompt. Forwarded to `invoke`, not to `config`. */
      variables?: Record<string, unknown>;
    } = {},
) => {
  reportUsage('openai-messages.openaiMessages', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  return configInternal({
    ...options,
    key: configKey,
    handler: createOpenAIMessagesHandlerInternal({ captureContent, maxRetries }),
  }).invoke(userInput, context, variables);
};
