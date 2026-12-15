import Anthropic from '@anthropic-ai/sdk';
import type {
  CacheControlEphemeral,
  MessageCreateParamsBase,
  ThinkingConfigParam,
  ToolChoice,
} from '@anthropic-ai/sdk/resources/messages/messages';
import {
  type AiConfigRep,
  addCachedTokensToInput,
  type ConfigTurn,
  type ContentCaptureOptions,
  composeHistory,
  type config,
  configInternal,
  createHandlerInternal,
  endSpanOnce,
  isContentBlocks,
  isFunctionTool,
  type LDContext,
  type Message,
  type MessageContent,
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
  toSemconvFinishReason,
  validateMaxRetries,
} from '@launchdarkly/ai-server';
import { type Context, context, type Span, SpanStatusCode, trace } from '@opentelemetry/api';
import { LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION } from './version.js';

const TRACER_NAME = '@launchdarkly/ai-claude-messages';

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

type AnthropicTool = Anthropic.Tool;

/**
 * Converts one Anthropic message's content into canonical span message parts.
 *
 * Takes `unknown` on purpose: request content (`ContentBlockParam`) and response content
 * (`ContentBlock`) are separate SDK unions with overlapping members, and every caller here has one
 * or the other. Narrowing structurally on `type` serves both without a cast at each call site, and
 * silently drops block kinds the span has no part for (images, documents) rather than emitting a
 * malformed part.
 */
function toSpanParts(content: unknown): SpanMessagePart[] {
  if (typeof content === 'string') return content ? [{ type: 'text', content }] : [];
  if (!Array.isArray(content)) return [];

  const parts: SpanMessagePart[] = [];
  for (const block of content as Array<Record<string, unknown>>) {
    switch (block.type) {
      case 'text':
        parts.push({ type: 'text', content: String(block.text ?? '') });
        break;
      case 'thinking':
        parts.push({ type: 'reasoning', content: String(block.thinking ?? '') });
        break;
      case 'tool_use':
        parts.push({
          type: 'tool_call',
          id: typeof block.id === 'string' ? block.id : undefined,
          name: String(block.name ?? ''),
          arguments: block.input,
        });
        break;
      case 'tool_result':
        parts.push({
          type: 'tool_call_response',
          id: typeof block.tool_use_id === 'string' ? block.tool_use_id : undefined,
          result: block.content,
        });
        break;
    }
  }
  return parts;
}

const toSpanMessages = (messages: ReadonlyArray<{ role: string; content: unknown }>): SpanMessage[] =>
  messages.map((message) => ({ role: message.role, parts: toSpanParts(message.content) }));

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
  setModelIdentityAttributes(span, 'anthropic', config.model.name);
  return span;
}

/**
 * Writes the run-level identity and token totals onto the `invoke_agent` root.
 *
 * The per-turn `chat` children carry the same attributes for their own turn, but the root is
 * the only span carrying `launchdarkly.*` and the `feature_flag` event, so it is the span a
 * config-scoped query finds. Leaving the totals off it means such a query returns nothing at
 * all, and the run-level aggregate would exist on no span — summing children requires already
 * having found them.
 */
function finishRootSpan(span: Span, config: AiConfigRep, rawUsage: Record<string, unknown>): void {
  span.setAttribute('gen_ai.response.model', config.model.name);
  setUsageSpanAttributes(span, addCachedTokensToInput(rawUsage));
}

/** `finishReason` arrives already mapped onto the semconv vocabulary — see the call sites. */
function finishModelSpan(
  span: Span,
  config: AiConfigRep,
  rawUsage: Record<string, unknown>,
  finishReason?: string,
): void {
  span.setAttribute('gen_ai.response.model', config.model.name);
  // An array because a single response may hold several choices; Anthropic returns one.
  if (finishReason) span.setAttribute('gen_ai.response.finish_reasons', [finishReason]);
  setUsageSpanAttributes(span, addCachedTokensToInput(rawUsage));
  span.setStatus({ code: SpanStatusCode.OK });
  span.end();
}

/** The catalog as sent, so the span reports what the model could actually call. */
const toToolDefinitions = (tools: AnthropicTool[]): ToolDefinitionInput[] =>
  tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.input_schema }));

function startToolSpan(toolName: string, toolUseId: string, parentContext: Context): Span {
  const span = trace.getTracer(TRACER_NAME).startSpan(`execute_tool ${toolName}`, undefined, parentContext);
  span.setAttribute('gen_ai.operation.name', 'execute_tool');
  span.setAttribute('gen_ai.tool.name', toolName);
  span.setAttribute('gen_ai.tool.call.id', toolUseId);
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

/**
 * The run's accumulated usage, in Anthropic's own field names.
 *
 * Kept unfolded — cache figures beside the input total rather than added into it — so `parseUsage`
 * can fold once and derive `inputDetails`. Pre-folding here would hide the cache breakdown from
 * callers, and `addCachedTokensToInput` would then count it twice.
 *
 * That is also why this is not the core package's `createRunUsage`: that one accumulates `SpanUsage`,
 * whose `input` is already cache-inclusive, and handing one back as this handler's return value would
 * double-count the cache downstream. Deliberately named `RawRunUsage` rather than `RunUsage` so the
 * two cannot be mistaken for the same thing — they differ in exactly the way that matters.
 *
 * Created by the caller that owns the `invoke_agent` root rather than by the tool loop, so that a
 * loop which throws still leaves the run's spend somewhere the root can read it. `reported`
 * separates "no call completed" from "a call completed and reported zero"; only the latter may be
 * written to a span, since all-zero attributes assert the run cost nothing.
 */
interface RawRunUsage {
  readonly total: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens: number;
    cache_creation_input_tokens: number;
  };
  readonly reported: boolean;
  addTurn(rawUsage: Record<string, unknown>): void;
  /**
   * Records the usage a streamed turn has reported so far (`message_start`, then each
   * `message_delta`), before the turn completes. A turn that then fails still spent it.
   */
  notePartialTurn(rawUsage: Record<string, unknown> | undefined): void;
  /** Whether any usage was reported, by a completed turn or a partial one. */
  readonly spentAny: boolean;
  /** The completed turns plus the partial turn in flight, unfolded like {@link total}. */
  spent(): Record<string, number>;
  /** Aborts when the caller cancels the run (a shadow's timeout), so the turn fails as `cancelled`. */
  readonly signal: AbortSignal | undefined;
}

/**
 * `variables` is the handler's, so a run that fails or is cancelled can report what it spent
 * (see `reportSpentUsage`).
 */
function createRawRunUsage(variables?: Record<string, unknown>): RawRunUsage {
  const total = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  let turns = 0;
  let partial: Record<string, unknown> | undefined;
  const spent = () => {
    if (!partial) return { ...total };
    return {
      input_tokens: total.input_tokens + numberOrZero(partial.input_tokens),
      output_tokens: total.output_tokens + numberOrZero(partial.output_tokens),
      cache_read_input_tokens: total.cache_read_input_tokens + numberOrZero(partial.cache_read_input_tokens),
      cache_creation_input_tokens:
        total.cache_creation_input_tokens + numberOrZero(partial.cache_creation_input_tokens),
    };
  };
  const signal = reportSpentUsage(variables, () =>
    turns > 0 || partial ? addCachedTokensToInput(spent()) : undefined,
  );
  return {
    total,
    signal,
    get reported() {
      return turns > 0;
    },
    get spentAny() {
      return turns > 0 || partial !== undefined;
    },
    spent,
    notePartialTurn(rawUsage) {
      if (!rawUsage) return;
      // `message_delta` counts are cumulative for the turn, so later fields replace earlier ones.
      const defined = Object.fromEntries(Object.entries(rawUsage).filter(([, v]) => typeof v === 'number'));
      partial = { ...partial, ...defined };
    },
    addTurn(rawUsage: Record<string, unknown>) {
      partial = undefined;
      turns++;
      total.input_tokens += numberOrZero(rawUsage.input_tokens);
      total.output_tokens += numberOrZero(rawUsage.output_tokens);
      total.cache_read_input_tokens += numberOrZero(rawUsage.cache_read_input_tokens);
      total.cache_creation_input_tokens += numberOrZero(rawUsage.cache_creation_input_tokens);
    },
  };
}

const buildTools = (
  configTools: Record<string, Tool>,
  toolHandlers: Record<string, ToolHandlerFn | NativeTool>,
): { tools: AnthropicTool[]; executableTools: Map<string, (...args: unknown[]) => unknown> } => {
  const executableTools = new Map<string, (...args: unknown[]) => unknown>();
  const tools = Object.entries(configTools).flatMap(([name, toolConfig]) => {
    if (!Object.hasOwn(toolHandlers, name)) return [];
    const handler = toolHandlers[name];
    if (!isFunctionTool(name, handler)) return [];
    executableTools.set(name, handler as (...args: unknown[]) => unknown);
    return [
      {
        name,
        description: toolConfig.description ?? '',
        input_schema: toolConfig.parameters as Anthropic.Tool.InputSchema,
      },
    ];
  });
  return { tools, executableTools };
};

type MessageParam = Anthropic.MessageParam;

/**
 * Maps LaunchDarkly-canonical message content to Anthropic's native block shape.
 *
 * Anthropic accepts image URLs directly, but inline images retain separate
 * `media_type` and `data` fields rather than being converted to data URLs.
 */
const toAnthropicContent = (content: MessageContent): MessageParam['content'] => {
  if (!isContentBlocks(content)) return content;

  return content.map((block): Anthropic.ContentBlockParam => {
    if (block.type === 'text') {
      return { type: 'text', text: block.text };
    }
    if (block.source.type === 'url') {
      return { type: 'image', source: { type: 'url', url: block.source.url } };
    }
    return {
      type: 'image',
      source: {
        type: 'base64',
        media_type: block.source.media_type as Anthropic.Base64ImageSource['media_type'],
        data: block.source.data,
      },
    };
  });
};

/** Normalizes Anthropic message content to a block list for merging. */
const toBlockList = (content: MessageParam['content']): Anthropic.ContentBlockParam[] => {
  if (typeof content !== 'string') return content;
  return content ? [{ type: 'text', text: content }] : [];
};

/**
 * Merges consecutive same-role turns into a single multi-block message.
 *
 * Anthropic's Messages API requires strictly alternating user/assistant roles.
 * Composed history can place an image-only user turn immediately before the
 * appended `userInput` question, which would otherwise send two consecutive user
 * turns and be rejected. Merging keeps both as one user message.
 */
const mergeAdjacentSameRole = (messages: MessageParam[]): MessageParam[] => {
  const merged: MessageParam[] = [];
  for (const message of messages) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === message.role) {
      prev.content = [...toBlockList(prev.content), ...toBlockList(message.content)];
    } else {
      merged.push({ role: message.role, content: message.content });
    }
  }
  return merged;
};

const buildMessages = (
  config: AiConfigRep,
  userInput: string,
  variables: Record<string, unknown>,
  history?: Message[],
  { includeOutputFormat = true }: { includeOutputFormat?: boolean } = {},
): { messages: MessageParam[]; system?: string } => {
  let system: string | undefined;
  const messages: MessageParam[] = [];
  const configMessages: ConfigTurn[] = [];

  if (config.messages && config.messages.length > 0) {
    const systemMessages = config.messages.filter((m) => m.role === 'system');
    const conversationMessages = config.messages.filter((m) => m.role !== 'system');

    if (systemMessages.length > 0) {
      system = parseTemplate(systemMessages.map((m) => m.content).join('\n'), variables);
    }

    for (const msg of conversationMessages) {
      const role = msg.role as 'user' | 'assistant';
      configMessages.push({ role, content: parseTemplate(msg.content, variables) });
    }
  } else if (config.instructions) {
    system = parseTemplate(config.instructions, variables);
  }

  if (history && history.length > 0) {
    const turns = composeHistory({ history, userInput, configMessages });
    messages.push(
      ...mergeAdjacentSameRole(turns.map((turn) => ({ role: turn.role, content: toAnthropicContent(turn.content) }))),
    );
  } else {
    messages.push(...configMessages);
    const lastMsg = messages[messages.length - 1];
    if (lastMsg?.role !== 'user') {
      messages.push({ role: 'user', content: userInput });
    }
  }

  if (includeOutputFormat && config.outputFormat) {
    const schemaInstruction = `Respond with valid JSON matching this schema:\n${JSON.stringify(config.outputFormat)}`;
    system = system ? `${system}\n\n${schemaInstruction}` : schemaInstruction;
  }

  return { messages, system };
};

/**
 * `MessageCreateParamsBase` keys this handler forwards from `config.model.parameters` (after the
 * `effort` rename below is folded into `output_config`), beyond `max_tokens`, which is handled
 * separately because it carries a default of 1024.
 *
 * This is the cross-SDK Claude Messages list, the
 * same list the Python SDK forwards: settings that shape what the model generates, and nothing
 * else. Adding a key after 1.0 breaks nobody, and removing one does, so a key that does not
 * clearly shape generation stays off.
 *
 * Handler-owned (this handler sets these itself, from the config and the call shape, so a
 * `model.parameters` value must not be able to override what it already decided): `model`,
 * `messages`, `system`, `tools`, `max_tokens`.
 *
 * Not forwarded:
 * - `stream`: this handler selects streaming by choosing between `messages.create()` and
 *   `messages.stream()`, so a config value here would fight the method actually invoked.
 * - `inference_geo`: decides where data is processed.
 * - `container`: server-side state.
 * - `metadata`: identity and attribution, not a generation setting.
 */
const FORWARDED_MODEL_PARAMETER_KEYS = [
  'cache_control',
  'output_config',
  'service_tier',
  'stop_sequences',
  'temperature',
  'thinking',
  'tool_choice',
  'top_k',
  'top_p',
] as const;

type AnthropicHandlerOwnedKeys = 'max_tokens' | 'messages' | 'model' | 'system' | 'tools';
type AnthropicExcludedKeys = 'container' | 'inference_geo' | 'metadata' | 'stream';
// If a key of MessageCreateParamsBase is added to the SDK and not classified above as forwarded,
// handler-owned, or excluded, this type resolves to something other than `never` and the
// assignment below fails to compile, naming the unclassified key.
type AnthropicUndecidedModelParameterKeys = Exclude<
  keyof MessageCreateParamsBase,
  AnthropicHandlerOwnedKeys | AnthropicExcludedKeys | (typeof FORWARDED_MODEL_PARAMETER_KEYS)[number]
>;
const _anthropicModelParameterKeysExhaustive: Record<AnthropicUndecidedModelParameterKeys, never> = {} as Record<
  never,
  never
>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** The required and optional sub-keys of one variant of a typed object, besides `type`. */
interface TypedObjectShape {
  required: ReadonlyArray<string>;
  optional: ReadonlyArray<string>;
}

/**
 * The typed objects among the forwarded keys, as the Anthropic SDK declares them
 * (`ThinkingConfigParam`, `ToolChoice`, `CacheControlEphemeral`): each `type` the API knows,
 * mapped to that variant's sub-keys. The `satisfies` clauses fail to compile if the SDK adds or
 * removes a variant. The Python SDK uses the same shapes.
 */
const TYPED_OBJECT_SHAPES: Record<string, Record<string, TypedObjectShape>> = {
  thinking: {
    enabled: { required: ['budget_tokens'], optional: ['display'] },
    adaptive: { required: [], optional: ['display'] },
    disabled: { required: [], optional: [] },
  } satisfies Record<ThinkingConfigParam['type'], TypedObjectShape>,
  tool_choice: {
    auto: { required: [], optional: ['disable_parallel_tool_use'] },
    any: { required: [], optional: ['disable_parallel_tool_use'] },
    tool: { required: ['name'], optional: ['disable_parallel_tool_use'] },
    none: { required: [], optional: [] },
  } satisfies Record<ToolChoice['type'], TypedObjectShape>,
  cache_control: {
    ephemeral: { required: [], optional: ['ttl'] },
  } satisfies Record<CacheControlEphemeral['type'], TypedObjectShape>,
};

/**
 * `value` with only the sub-keys its `type` takes, or `undefined` when it is not an object, its
 * `type` is missing or unknown, or a required sub-key is missing. The API rejects all of those.
 */
function rebuildTypedObject(
  value: unknown,
  shapes: Record<string, TypedObjectShape>,
): Record<string, unknown> | undefined {
  if (!isPlainObject(value) || typeof value.type !== 'string' || !Object.hasOwn(shapes, value.type)) return undefined;
  const { required, optional } = shapes[value.type];
  if (required.some((key) => value[key] === undefined || value[key] === null)) return undefined;
  const rebuilt: Record<string, unknown> = { type: value.type };
  for (const key of [...required, ...optional]) {
    if (value[key] !== undefined && value[key] !== null) rebuilt[key] = value[key];
  }
  return rebuilt;
}

/**
 * `output_config` rebuilt as `{ effort }`, or `undefined` when there is no string effort. An
 * `output_config.effort` wins over a top-level `effort` (the shape the LaunchDarkly UI writes),
 * since it is what the customer set explicitly for that field. Every other `output_config` sub-key
 * is dropped: `format` is structured output, which the handler owns through `outputFormat`, and
 * forwarding it would make the API enforce a schema the handler did not ask for.
 */
function toOutputConfig(effort: unknown, outputConfig: unknown): { effort: string } | undefined {
  const explicit = isPlainObject(outputConfig) ? outputConfig.effort : undefined;
  const chosen = typeof explicit === 'string' ? explicit : effort;
  return typeof chosen === 'string' ? { effort: chosen } : undefined;
}

/**
 * Picks the subset of `config.model.parameters` that maps onto `MessageCreateParamsBase`, after
 * moving a top-level `effort` into `output_config.effort`, the shape the Messages API actually
 * accepts (see `toOutputConfig`). Malformed nested values are dropped and typed objects rebuilt
 * (see `TYPED_OBJECT_SHAPES`). A config that sets nothing here produces `{}`, so the provider call
 * sees exactly what it always has.
 */
function buildModelParameterOptions(parameters: AiConfigRep['model']['parameters']): Record<string, unknown> {
  const normalized = normalizeModelParameters(parameters);
  const { effort, output_config, ...rest } = normalized;
  const outputConfig = toOutputConfig(effort, output_config);
  const picked = pickForwardedModelParameters(rest, FORWARDED_MODEL_PARAMETER_KEYS);
  if (outputConfig) picked.output_config = outputConfig;
  for (const [key, shapes] of Object.entries(TYPED_OBJECT_SHAPES)) {
    if (picked[key] === undefined) continue;
    const rebuilt = rebuildTypedObject(picked[key], shapes);
    if (rebuilt) picked[key] = rebuilt;
    else delete picked[key];
  }
  return picked;
}

const MAX_STEPS = 10;

export function createClaudeMessagesHandler({
  captureContent,
  maxRetries,
}: ContentCaptureOptions & {
  /**
   * How many times the `Anthropic` client retries a failed request (a rate limit, an overload, a
   * timeout, a 5xx) before the error reaches the handler. Omit it to keep the client's own default
   * of 2. Raise it when many calls share one rate-limit window, as an evaluation run with many
   * concurrent workers does: two retries is thin when a whole batch hits the same window at once.
   * The retries happen inside the client, so a retried turn is still one `chat` span.
   */
  maxRetries?: number;
} = {}): ProviderHandler {
  reportUsage('claude-messages.createClaudeMessagesHandler', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  return createClaudeMessagesHandlerInternal({ captureContent, maxRetries });
}

function createClaudeMessagesHandlerInternal({
  captureContent,
  maxRetries,
}: ContentCaptureOptions & { maxRetries?: number } = {}): ProviderHandler {
  // Checked here rather than left to the client, which accepts `-1` or `1.5` without complaint.
  validateMaxRetries(maxRetries);
  // Passed only when set, so an omitted value keeps the vendor default rather than a copy of it.
  const anthropic = new Anthropic(maxRetries !== undefined ? { maxRetries } : {});

  async function runToolLoop(
    config: AiConfigRep,
    messages: MessageParam[],
    system: string | undefined,
    toolHandlers: Record<string, ToolHandlerFn | NativeTool>,
    parentContext: Context,
    runUsage: RawRunUsage,
    captureContent: boolean,
  ) {
    const { tools, executableTools } = config.tools
      ? buildTools(config.tools, toolHandlers)
      : { tools: [], executableTools: new Map() };
    const maxTokens = (config.model.parameters?.max_tokens as number | undefined) ?? 1024;
    const conversation: MessageParam[] = [...messages];
    // Owned by the caller, not by this loop, so a throw does not take the run's spend with it.
    const usage = runUsage.total;
    let output = '';
    let steps = 0;

    const toolDefinitions = toToolDefinitions(tools);

    const { signal } = runUsage;
    while (true) {
      signal?.throwIfAborted();
      const modelSpan = startModelSpan(config, parentContext);
      // Written before the call, so an in-flight or failed turn still shows what it was asked.
      // `conversation` grows with each turn, which is what makes a `chat` span self-contained.
      if (captureContent) {
        setInputContentAttributes(modelSpan, captureContent, {
          systemInstructions: system,
          messages: toSpanMessages(conversation),
          toolDefinitions,
        });
      }
      let response: Anthropic.Message;
      try {
        const request = {
          ...buildModelParameterOptions(config.model.parameters),
          model: config.model.name,
          max_tokens: maxTokens,
          system,
          messages: conversation,
          tools: tools.length > 0 ? tools : undefined,
        };
        response = await (signal ? anthropic.messages.create(request, { signal }) : anthropic.messages.create(request));
      } catch (err) {
        failSpan(modelSpan, err);
        throw err;
      }
      const rawUsage = response.usage as unknown as Record<string, unknown>;
      // Mapped once, into a local, so the span attribute and the output message cannot disagree:
      // Anthropic's `end_turn` is semconv's `stop`, and this handler is not the only one whose
      // spans a consumer groups by that value.
      const finishReason = toSemconvFinishReason(response.stop_reason);
      if (captureContent) {
        setOutputContentAttributes(modelSpan, captureContent, [
          { role: 'assistant', parts: toSpanParts(response.content), finishReason },
        ]);
      }
      finishModelSpan(modelSpan, config, rawUsage, finishReason);
      runUsage.addTurn(rawUsage);

      if (response.stop_reason !== 'tool_use') {
        output = response.content
          .filter((block): block is Anthropic.TextBlock => block.type === 'text')
          .map((block) => block.text)
          .join('');
        break;
      }

      if (steps++ >= MAX_STEPS) {
        throw new Error(`Tool loop exceeded the maximum number of steps (${MAX_STEPS})`);
      }

      conversation.push({ role: 'assistant', content: response.content });
      const toolResults: Anthropic.ToolResultBlockParam[] = await Promise.all(
        response.content
          .filter((block): block is Anthropic.ToolUseBlock => block.type === 'tool_use')
          .map(async (toolUse) => {
            const toolSpan = startToolSpan(toolUse.name, toolUse.id, parentContext);
            setToolCallContentAttributes(toolSpan, captureContent, { arguments: toolUse.input });
            try {
              const handlerFn = executableTools.get(toolUse.name);
              if (!handlerFn) {
                throw new Error(`No handler registered for tool "${toolUse.name}"`);
              }
              const result = await handlerFn(toolUse.input);
              setToolCallContentAttributes(toolSpan, captureContent, { result });
              toolSpan.setStatus({ code: SpanStatusCode.OK });
              toolSpan.end();
              return { type: 'tool_result' as const, tool_use_id: toolUse.id, content: toolResultString(result) };
            } catch (err) {
              failToolSpan(toolSpan, err, signal?.aborted);
              throw err;
            }
          }),
      );
      conversation.push({ role: 'user', content: toolResults });
    }
    return { output, usage };
  }

  const handler = createHandlerInternal(
    ['Anthropic', 'messages'],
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
        setModelIdentityAttributes(span, 'anthropic', config.model.name);
        setLdSpanAttributes(span, variables);
        // Explicit rather than a bare `context.active()`: the active context only carries this
        // span while an OTel ContextManager is registered, so a host app that installs its own
        // TracerProvider without one would otherwise get a flat trace.
        const parentContext = trace.setSpan(context.active(), span);

        const { messages, system } = buildMessages(config, userInput, variables, history);
        setInputContentAttributes(span, captureContent, {
          systemInstructions: system,
          messages: toSpanMessages(messages),
        });

        const runUsage = createRawRunUsage(variables);
        try {
          const { output, usage } = await runToolLoop(
            config,
            messages,
            system,
            toolHandlers,
            parentContext,
            runUsage,
            captureContent,
          );
          setOutputContentAttributes(span, captureContent, [
            { role: 'assistant', parts: [{ type: 'text', content: output }] },
          ]);
          finishRootSpan(span, config, usage);
          span.setStatus({ code: SpanStatusCode.OK });
          span.end();
          // Raw usage, cache fields intact — see the note in runToolLoop.
          return { output, usage };
        } catch (err) {
          // The turns that completed were billed, and the root is the only span a config-scoped
          // cost query can find them on.
          if (runUsage.spentAny) finishRootSpan(span, config, runUsage.spent());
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
      setModelIdentityAttributes(span, 'anthropic', config.model.name);
      setLdSpanAttributes(span, variables);
      const parentContext = trace.setSpan(context.active(), span);

      // A consumer that `break`s out of `for await`, or throws inside the loop body, makes this
      // generator run `finally` without ever entering `catch`. Without the cleanup there the root
      // span is never ended, so it is never exported, and the whole run disappears from AI Config
      // Monitoring along with the `feature_flag` event it carries. `endedSpans` stops the success,
      // failure and abandonment paths from ending the same span twice.
      const endedSpans = new Set<Span>();
      let openModelSpan: Span | undefined;
      // Outside the `try`, so the failure and abandonment paths can still report the spend.
      const runUsage = createRawRunUsage(variables);

      const { messages, system } = buildMessages(config, userInput, variables, history, { includeOutputFormat: false });
      setInputContentAttributes(span, captureContent, {
        systemInstructions: system,
        messages: toSpanMessages(messages),
      });

      try {
        const { tools, executableTools } = config.tools
          ? buildTools(config.tools, toolHandlers)
          : { tools: [], executableTools: new Map() };
        const maxTokens = (config.model.parameters?.max_tokens as number | undefined) ?? 1024;
        const conversation: MessageParam[] = [...messages];
        // Accumulated per category and yielded unfolded — see the note on RawRunUsage.
        const usage = runUsage.total;
        let fullOutput = '';
        let steps = 0;

        const toolDefinitions = toToolDefinitions(tools);

        while (true) {
          const modelSpan = startModelSpan(config, parentContext);
          if (captureContent) {
            setInputContentAttributes(modelSpan, captureContent, {
              systemInstructions: system,
              messages: toSpanMessages(conversation),
              toolDefinitions,
            });
          }
          openModelSpan = modelSpan;
          let finalMsg: Anthropic.Message;
          try {
            const stream = anthropic.messages.stream({
              ...buildModelParameterOptions(config.model.parameters),
              model: config.model.name,
              max_tokens: maxTokens,
              system,
              messages: conversation,
              tools: tools.length > 0 ? tools : undefined,
            });

            // Yield text deltas for this turn
            for await (const event of stream) {
              if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
                yield { type: 'chunk' as const, text: event.delta.text };
                fullOutput += event.delta.text;
              } else if (event.type === 'message_start') {
                runUsage.notePartialTurn(event.message.usage as unknown as Record<string, unknown>);
              } else if (event.type === 'message_delta') {
                runUsage.notePartialTurn(event.usage as unknown as Record<string, unknown>);
              }
            }

            finalMsg = await stream.finalMessage();
          } catch (err) {
            // The tracker matters here: the outer `catch` also fails `openModelSpan`, which still
            // points at this span because the line that clears it is unreachable on this path.
            failSpan(modelSpan, err, endedSpans);
            throw err;
          }
          const rawUsage = finalMsg.usage as unknown as Record<string, unknown>;
          // Mapped once, for the same reason as the blocking path above.
          const finishReason = toSemconvFinishReason(finalMsg.stop_reason);
          if (captureContent) {
            setOutputContentAttributes(modelSpan, captureContent, [
              { role: 'assistant', parts: toSpanParts(finalMsg.content), finishReason },
            ]);
          }
          finishModelSpan(modelSpan, config, rawUsage, finishReason);
          openModelSpan = undefined;
          runUsage.addTurn(rawUsage);

          if (finalMsg.stop_reason !== 'tool_use') break;

          if (steps++ >= MAX_STEPS) {
            throw new Error(`Tool loop exceeded the maximum number of steps (${MAX_STEPS})`);
          }

          conversation.push({ role: 'assistant', content: finalMsg.content });
          const toolResults: Anthropic.ToolResultBlockParam[] = await Promise.all(
            finalMsg.content
              .filter((block): block is Anthropic.ToolUseBlock => block.type === 'tool_use')
              .map(async (toolUse) => {
                const toolSpan = startToolSpan(toolUse.name, toolUse.id, parentContext);
                setToolCallContentAttributes(toolSpan, captureContent, { arguments: toolUse.input });
                try {
                  const handlerFn = executableTools.get(toolUse.name);
                  if (!handlerFn) {
                    throw new Error(`No handler registered for tool "${toolUse.name}"`);
                  }
                  const result = await handlerFn(toolUse.input);
                  setToolCallContentAttributes(toolSpan, captureContent, { result });
                  toolSpan.setStatus({ code: SpanStatusCode.OK });
                  toolSpan.end();
                  return { type: 'tool_result' as const, tool_use_id: toolUse.id, content: toolResultString(result) };
                } catch (err) {
                  failToolSpan(toolSpan, err, runUsage.signal?.aborted);
                  throw err;
                }
              }),
          );
          conversation.push({ role: 'user', content: toolResults });
        }

        setOutputContentAttributes(span, captureContent, [
          { role: 'assistant', parts: [{ type: 'text', content: fullOutput }] },
        ]);
        finishRootSpan(span, config, usage);
        span.setStatus({ code: SpanStatusCode.OK });
        endSpanOnce(span, endedSpans);

        yield {
          type: 'done' as const,
          output: fullOutput,
          usage,
        };
      } catch (err) {
        if (openModelSpan) failSpan(openModelSpan, err, endedSpans);
        if (runUsage.spentAny) finishRootSpan(span, config, runUsage.spent());
        failSpan(span, err, endedSpans);
        throw err;
      } finally {
        // A no-op on the success and failure paths; on abandonment it is the only chance to
        // close the tree — and to report what the completed turns already cost.
        if (openModelSpan) endSpanOnce(openModelSpan, endedSpans, true);
        if (!endedSpans.has(span) && runUsage.spentAny) finishRootSpan(span, config, runUsage.spent());
        endSpanOnce(span, endedSpans, true);
      }
    },
    captureContent,
  );
  return handler;
}

export const claudeMessages = (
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
      /** Retry count for the `Anthropic` client. See `createClaudeMessagesHandler`. */
      maxRetries?: number;
      /** Template variables for the config's prompt. Forwarded to `invoke`, not to `config`. */
      variables?: Record<string, unknown>;
    } = {},
) => {
  reportUsage('claude-messages.claudeMessages', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  return configInternal({
    ...options,
    key: configKey,
    handler: createClaudeMessagesHandlerInternal({ captureContent, maxRetries }),
  }).invoke(userInput, context, variables);
};
