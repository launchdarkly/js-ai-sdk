import {
  type AiConfigRep,
  type CanonicalTurn,
  type ConfigTurn,
  type ContentCaptureOptions,
  composeHistory,
  type config,
  configInternal,
  contentToText,
  createHandlerInternal,
  createRunUsage,
  endSpanOnce,
  imageBlockToUrl,
  isFunctionTool,
  type LDContext,
  type Message,
  type MessageContent,
  markSpanFailed,
  type NativeTool,
  type ProviderHandler,
  parseTemplate,
  type RunUsage,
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
  toHandlerUsage,
  toolResultString,
} from '@launchdarkly/ai-server';
import type {
  Model,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelRetryAdvice,
  ModelRetryAdviceRequest,
  ModelSettings,
  RunRawModelStreamEvent,
  StreamEvent,
  StreamedRunResult,
} from '@openai/agents';
import { Agent, Runner, tool } from '@openai/agents';
import { type Context, context, type Span, SpanStatusCode, trace } from '@opentelemetry/api';
import { type AnyAgent, mapVariationOntoAgent } from './agent-mapping.js';
import { buildMaxTurns, buildModelSettings } from './model-parameters.js';
import { buildOutputType } from './utils.js';
import { LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION } from './version.js';

const TRACER_NAME = '@launchdarkly/ai-openai-agents';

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
 * Writes the run-level identity and token totals onto the `invoke_agent` root.
 *
 * The root is the only span carrying `launchdarkly.*` and the `feature_flag` event, so it is the
 * span a config-scoped query finds; without the totals such a query returns nothing at all, and
 * the run-level aggregate exists on no span — summing children requires already having found them.
 */
function finishRootSpan(span: Span, config: AiConfigRep, usage: Record<string, unknown> | undefined): void {
  finishRootSpanUsage(span, config, toSpanUsage(usage));
}

function finishRootSpanUsage(span: Span, config: AiConfigRep, usage: SpanUsage): void {
  span.setAttribute('gen_ai.response.model', config.model.name);
  setUsageSpanAttributes(span, usage);
}

/**
 * What one run has spent, for a run that fails or is cancelled. The Agents SDK's own aggregate
 * wins when its error carries one (see {@link usageFromError}); otherwise the turns the model
 * wrapper saw complete, which is the only record when a provider error propagates unwrapped. The
 * same figure goes on the root and, through `reportSpentUsage`, into the run's token events.
 */
function trackSpend(variables: Record<string, unknown>) {
  const runUsage = createRunUsage();
  let fromError: SpanUsage | undefined;
  const spent = (): SpanUsage | undefined => fromError ?? (runUsage.reported ? { ...runUsage.total } : undefined);
  // Aborts when the caller cancels the run (a shadow's timeout), so the run fails as `cancelled`.
  const signal = reportSpentUsage(variables, spent);
  return {
    runUsage,
    spent,
    signal,
    failed(err: unknown): SpanUsage | undefined {
      const usage = usageFromError(err);
      if (usage) fromError = toSpanUsage(usage);
      return spent();
    },
  };
}

/**
 * The run aggregate the Agents SDK attaches to its own errors.
 *
 * `AgentsError` carries the `RunState` it failed in, and that state holds the same `usage` object
 * the success path reads off `result.state`. A run that throws has therefore already reported what
 * it spent — those tokens were really billed — and dropping it leaves a config-scoped cost query
 * reporting zero for the whole run, because the root is the only span carrying
 * `launchdarkly.config.key`. A live `MaxTurnsExceededError` run spent ~155k input tokens and
 * reported none of them.
 *
 * Read structurally rather than with `instanceof`: a tool handler's own error propagates unwrapped
 * and carries no state, and that case has to yield `undefined` so nothing is written. Writing zeros
 * instead would assert that the run spent nothing, which is a different claim and a false one.
 */
function usageFromError(error: unknown): Record<string, unknown> | undefined {
  const usage = (error as { state?: { usage?: unknown } } | null | undefined)?.state?.usage;
  return usage !== null && typeof usage === 'object' ? (usage as Record<string, unknown>) : undefined;
}

// OpenAI reports cached tokens *within* the input total (a subset), so — unlike Anthropic — they are
// not added on top. `inputTokensDetails` may be a single record or an array of them.
function sumCachedTokens(details: unknown): number {
  if (!details) return 0;
  const entries = Array.isArray(details) ? details : [details];
  return entries.reduce(
    (sum: number, entry) => sum + numberOrZero((entry as Record<string, unknown>)?.cached_tokens),
    0,
  );
}

/**
 * Reads the Agents SDK `Usage` object (camelCase: inputTokens/outputTokens/…) into `SpanUsage`.
 * OpenAI has no cache-creation category, so that count is always 0.
 *
 * The SDK's own `totalTokens` is deliberately ignored: it can include tokens that appear in
 * neither input nor output, which would make `total` derivable on every other handler and
 * not on this one.
 */
function toSpanUsage(usage: Record<string, unknown> | undefined): SpanUsage {
  return {
    input: numberOrZero(usage?.inputTokens),
    output: numberOrZero(usage?.outputTokens),
    cacheRead: sumCachedTokens(usage?.inputTokensDetails),
    cacheCreation: 0,
  };
}

/**
 * Maps one turn onto semconv's `finish_reasons` vocabulary.
 *
 * The value has to be derived, because neither the Agents SDK's `ModelResponse` nor the Responses
 * API underneath it has a per-message finish reason. What the Responses API reports is a *run*
 * `status`, plus a machine-readable cause when a run was cut short. `openai-messages` derives the
 * same three cases from the same two fields; this is deliberately the same mapping, since both
 * packages sit on the same API and a reader comparing their spans should not have to know which
 * handler produced one.
 *
 * Passing `status` straight through, as this used to, made the attribute worthless: a live
 * seven-turn capture put `"completed"` on all seven `chat` spans, including the six that stopped to
 * call a tool. Not only is `"completed"` absent from the semconv vocabulary, it was constant across
 * the run — the one thing a finish reason exists to distinguish is exactly what it hid.
 *
 * The output items are the authority on `tool_calls`, and the SDK normalises them on both the
 * blocking and the streaming path, so that case survives even when the raw object does not reach
 * us. Only when a turn reports neither a function call nor a recognised status is the attribute
 * left off, rather than guessing at `stop`.
 */
interface FinishedTurn {
  output?: ReadonlyArray<unknown>;
  providerData?: Record<string, unknown>;
}

/**
 * The terminal `response_done` event's payload — the only place a streamed turn reports its totals.
 * `providerData` is part of it for the same reason as above: the protocol carries it here too, and
 * reading only `output` would leave the streaming path unable to report anything but `tool_calls`.
 */
interface StreamedTurn extends FinishedTurn {
  usage?: Record<string, unknown>;
}

function finishReasons(turn: FinishedTurn | undefined): string[] | undefined {
  if (turn?.output?.some((item) => (item as { type?: unknown }).type === 'function_call')) return ['tool_calls'];
  const provider = turn?.providerData;
  if (!provider) return undefined;
  if (provider.status === 'incomplete') {
    const incomplete = (provider.incomplete_details ?? {}) as Record<string, unknown>;
    return [incomplete.reason === 'max_output_tokens' ? 'length' : 'content_filter'];
  }
  return provider.status === 'completed' ? ['stop'] : undefined;
}

function finishModelSpan(
  span: Span,
  config: AiConfigRep,
  usage: Record<string, unknown> | undefined,
  reasons?: string[],
): void {
  span.setAttribute('gen_ai.response.model', config.model.name);
  // An array because one response may hold several choices; the Responses API returns one.
  if (reasons?.length) span.setAttribute('gen_ai.response.finish_reasons', reasons);
  setUsageSpanAttributes(span, toSpanUsage(usage));
  span.setStatus({ code: SpanStatusCode.OK });
  span.end();
}

export function startToolSpan(toolName: string, toolCallId: string, parentContext: Context): Span {
  const span = trace.getTracer(TRACER_NAME).startSpan(`execute_tool ${toolName}`, undefined, parentContext);
  span.setAttribute('gen_ai.operation.name', 'execute_tool');
  span.setAttribute('gen_ai.tool.name', toolName);
  span.setAttribute('gen_ai.tool.call.id', toolCallId);
  return span;
}

/**
 * Ends a failed tool call's span ERROR. A tool that failed on its own is `tool_error`; one the call's
 * cancellation stopped (an abort error, or any failure once the run's signal has aborted) is
 * `cancelled`, which wins when both apply. The recorded exception stays beside the label.
 */
function failToolSpan(span: Span, error: unknown, runAborted = false): void {
  markSpanFailed(span, toolFailure(error), runAborted ? 'cancelled' : 'tool_error');
  span.end();
}

/**
 * The error a tool threw. The Agents SDK rejects with a `ToolCallError` that carries it on `.error`,
 * which the shared cancellation check (it follows `cause`) does not look through.
 */
function toolFailure(error: unknown): unknown {
  const e = error as { name?: unknown; error?: unknown } | null | undefined;
  return e?.name === 'ToolCallError' && e.error ? e.error : error;
}

/**
 * `endedSpans` is passed from paths where a `finally` may race this to the same span; elsewhere
 * there is exactly one end and the tracker is unnecessary.
 */
export function failSpan(span: Span, error: unknown, endedSpans?: Set<Span>, type?: string): void {
  markSpanFailed(span, error, type);
  if (endedSpans) endSpanOnce(span, endedSpans);
  else span.end();
}

/**
 * The object an Agents tool call denotes, given the JSON string the SDK carries.
 *
 * `function_call.arguments` and `details.toolCall.arguments` arrive as an opaque JSON string, while
 * every other handler puts a parsed object on a `tool_call` part. Passing the string through left the
 * content carriers encoding it a second time, so a reader saw `"arguments": "{\\"q\\":1}"` where an
 * Anthropic span said `"arguments": {"q": 1}`.
 *
 * A string that is not JSON is returned unchanged rather than dropped: a truncated stream is worth
 * reporting verbatim, and reporting nothing would lose what the model asked for.
 */
export function toolArguments(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

/**
 * Converts one Agents-SDK item into canonical span message parts.
 *
 * The SDK's `AgentInputItem` / output item unions overlap with the Responses API shapes but are not
 * identical, so narrowing is structural. Item kinds a span has no part for are dropped rather than
 * emitted malformed.
 */
function itemParts(item: Record<string, unknown>): SpanMessagePart[] {
  if (item.type === 'function_call') {
    return [
      {
        type: 'tool_call',
        id: typeof item.callId === 'string' ? item.callId : undefined,
        name: String(item.name ?? ''),
        arguments: toolArguments(item.arguments),
      },
    ];
  }
  if (item.type === 'function_call_result') {
    return [
      {
        type: 'tool_call_response',
        id: typeof item.callId === 'string' ? item.callId : undefined,
        result: item.output,
      },
    ];
  }
  if (item.type === 'reasoning') {
    const content = Array.isArray(item.content)
      ? (item.content as Array<Record<string, unknown>>).map((entry) => String(entry.text ?? '')).join('\n')
      : '';
    return content ? [{ type: 'reasoning', content }] : [];
  }
  if (typeof item.content === 'string') return [{ type: 'text', content: item.content }];
  if (!Array.isArray(item.content)) return [];
  return (item.content as Array<Record<string, unknown>>)
    .filter((block) => block.type === 'input_text' || block.type === 'output_text' || block.type === 'text')
    .map((block) => ({ type: 'text' as const, content: String(block.text ?? '') }));
}

/** A model request's input, whether the SDK passed a bare string or a list of items. */
function requestMessages(input: string | ReadonlyArray<unknown> | undefined): SpanMessage[] {
  if (typeof input === 'string') return input ? [{ role: 'user', parts: [{ type: 'text', content: input }] }] : [];
  if (!Array.isArray(input)) return [];
  return (input as Array<Record<string, unknown>>).map((item) => ({
    role: typeof item.role === 'string' ? item.role : item.type === 'function_call_result' ? 'tool' : 'assistant',
    parts: itemParts(item),
  }));
}

const responseMessages = (output: ReadonlyArray<unknown>): SpanMessage[] =>
  (output as Array<Record<string, unknown>>).map((item) => ({
    role: typeof item.role === 'string' ? item.role : 'assistant',
    parts: itemParts(item),
  }));

/**
 * The tool catalog as the Runner serialized it for this turn.
 *
 * Read off the request rather than off the AI Config: the Agents SDK owns the loop and may add or
 * withhold tools (handoffs, hosted tools), so the request is the only accurate record of what the
 * model was offered.
 */
const toToolDefinitions = (tools: ReadonlyArray<unknown>): ToolDefinitionInput[] =>
  (tools as Array<Record<string, unknown>>)
    .filter((tool) => typeof tool.name === 'string')
    .map((tool) => ({
      name: String(tool.name),
      description: typeof tool.description === 'string' ? tool.description : undefined,
      parameters: tool.parameters,
    }));

/**
 * What a code-defined copy learns from each model call through {@link SpanningModel}. The handler
 * path passes none: there the SDK runs the Runner and sees its result or error itself.
 */
export interface ModelCallObserver {
  /** A call succeeded. */
  succeeded(): void;
  /**
   * A call failed. `cancelled` when the request's signal was aborted or the error is an abort.
   * `final` when the Runner cannot retry it: no retry is configured, the call was cancelled, or a
   * streamed call had already sent events.
   */
  failed(error: unknown, info: { cancelled: boolean; final: boolean }): void;
}

/** Options for {@link SpanningModel} that only a code-defined copy sets. */
export type SpanningModelOptions = {
  observer?: ModelCallObserver;
  /**
   * The settings the Runner would have applied by default for a string model, such as the GPT-5
   * reasoning effort and `verbosity: 'low'`. The Runner computes them only for a model it resolves
   * from a name, so a copy whose string model is wrapped applies them here, under the request's
   * own settings. `undefined` when the agent sets its own model settings.
   */
  implicitSettings?: () => ModelSettings | undefined;
  /** The model name, which the Runner reads to decide whether GPT-5-only settings apply. */
  modelName?: string;
  /** Sums each turn as it completes, so a run that fails or is cancelled later still knows what it spent. */
  runUsage?: RunUsage;
  /**
   * Calls the `inner` function on every turn instead of once, for a lookup that depends on the turn,
   * such as the provider of the Runner the turn runs in. The function caches what it can itself.
   */
  resolveEachTurn?: boolean;
};

const NESTED_SETTINGS = ['reasoning', 'text'] as const;

/** `settings` over `defaults`, merging the nested `reasoning` and `text` objects, as the Runner does. */
function mergeUnder(defaults: ModelSettings | undefined, settings: ModelSettings | undefined): ModelSettings {
  const merged: Record<string, unknown> = { ...defaults, ...settings };
  if (!defaults || !settings) return merged as ModelSettings;
  for (const key of NESTED_SETTINGS) {
    const inherited = (defaults as Record<string, unknown>)[key];
    const own = (settings as Record<string, unknown>)[key];
    if (inherited && typeof inherited === 'object' && own && typeof own === 'object') {
      merged[key] = { ...inherited, ...own };
    }
  }
  return merged as ModelSettings;
}

/** True when the Runner's retry settings for this request could retry a failed call. */
function retriesConfigured(request: ModelRequest): boolean {
  const retry = (request.modelSettings as { retry?: { maxRetries?: unknown; policy?: unknown } } | undefined)?.retry;
  return Number(retry?.maxRetries ?? 0) > 0 && typeof retry?.policy === 'function';
}

/** An abort, by the request's signal or by the error's own name (`AbortError`, `APIUserAbortError`). */
function isCancellation(request: ModelRequest, err: unknown): boolean {
  if (request.signal?.aborted) return true;
  for (let e: unknown = err, depth = 0; e && depth < 3; e = (e as { cause?: unknown }).cause, depth++) {
    const name = (e as { name?: unknown }).name;
    const ctor = (e as { constructor?: { name?: unknown } }).constructor?.name;
    if (name === 'AbortError' || ctor === 'APIUserAbortError' || name === 'APIUserAbortError') return true;
  }
  return false;
}

/**
 * Wraps a resolved Agents-SDK model so each provider turn (`getResponse` / `getStreamedResponse`)
 * is bracketed by a `chat` child span with that turn's usage. The Agents SDK runs the loop
 * internally and exposes no per-turn hook, so intercepting the model is the reliable seam.
 *
 * `parent` is a function for a code-defined agent, whose copy serves every run of the request:
 * each turn's span goes under the run it belongs to.
 *
 * `getRetryAdvice` is delegated to the wrapped model, so the Runner's retry policies see the
 * provider's advice exactly as they would without the wrapper.
 */
export class SpanningModel implements Model {
  /** The model name, which the Runner reads (`model.model`) to decide whether GPT-5-only settings apply. */
  readonly model?: string;

  constructor(
    private readonly inner: Model | (() => Promise<Model>),
    private readonly config: Pick<AiConfigRep, 'model'>,
    private readonly parent: Context | (() => Context),
    private readonly captureContent: boolean | (() => boolean),
    private readonly options: SpanningModelOptions = {},
  ) {
    if (options.modelName) this.model = options.modelName;
  }

  private get parentContext(): Context {
    return typeof this.parent === 'function' ? this.parent() : this.parent;
  }

  private get capture(): boolean {
    return typeof this.captureContent === 'function' ? this.captureContent() : this.captureContent;
  }

  private resolvedInner?: Promise<Model>;

  /**
   * The wrapped model, resolved once: a code agent's model name is resolved on its first turn. A
   * lookup that fails is not kept, so a later turn tries again. With `resolveEachTurn`, it is
   * looked up on every turn.
   */
  private resolveInner(): Promise<Model> {
    if (typeof this.inner !== 'function') return Promise.resolve(this.inner);
    if (this.options.resolveEachTurn) return this.inner();
    if (!this.resolvedInner) {
      const pending = this.inner();
      this.resolvedInner = pending;
      pending.catch(() => {
        if (this.resolvedInner === pending) this.resolvedInner = undefined;
      });
    }
    return this.resolvedInner;
  }

  /** The request with the Runner's implicit settings for a string model applied under its own. */
  private withImplicitSettings(request: ModelRequest): ModelRequest {
    const implicit = this.options.implicitSettings?.();
    if (!implicit || Object.keys(implicit).length === 0) return request;
    return { ...request, modelSettings: mergeUnder(implicit, request.modelSettings) };
  }

  /** The request is the only place a `chat` span can learn what this turn actually saw. */
  private recordRequest(span: Span, request: ModelRequest): void {
    if (!this.capture) return;
    setInputContentAttributes(span, this.capture, {
      systemInstructions: request.systemInstructions,
      messages: requestMessages(request.input),
      toolDefinitions: toToolDefinitions(request.tools ?? []),
    });
  }

  /** Ends a failed call's span and tells the observer. Without one, the span is failed as before. */
  private callFailed(span: Span, request: ModelRequest, err: unknown, emitted: boolean, endedSpans?: Set<Span>) {
    const { observer } = this.options;
    if (!observer) {
      failSpan(span, err, endedSpans);
      return;
    }
    const cancelled = isCancellation(request, err);
    markSpanFailed(span, err, cancelled ? 'cancelled' : undefined);
    if (endedSpans) endSpanOnce(span, endedSpans);
    else span.end();
    try {
      observer.failed(err, { cancelled, final: cancelled || emitted || !retriesConfigured(request) });
    } catch {
      // Tracking never fails the run.
    }
  }

  async getRetryAdvice(args: ModelRetryAdviceRequest): Promise<ModelRetryAdvice | undefined> {
    const inner = await this.resolveInner();
    return typeof inner.getRetryAdvice === 'function' ? await inner.getRetryAdvice(args) : undefined;
  }

  async getResponse(original: ModelRequest): Promise<ModelResponse> {
    const request = this.withImplicitSettings(original);
    const span = startModelSpan(this.config as AiConfigRep, this.parentContext);
    this.recordRequest(span, request);
    try {
      const inner = await this.resolveInner();
      const response = await inner.getResponse(request);
      if (this.capture) {
        setOutputContentAttributes(span, this.capture, responseMessages(response.output ?? []));
      }
      finishModelSpan(
        span,
        this.config as AiConfigRep,
        response.usage as unknown as Record<string, unknown>,
        finishReasons(response),
      );
      try {
        this.options.observer?.succeeded();
      } catch {
        // Tracking never fails the run.
      }
      // A turn that reported no usage adds nothing: zeros would claim it cost nothing.
      if (response.usage) this.options.runUsage?.add(toSpanUsage(response.usage as unknown as Record<string, unknown>));
      return response;
    } catch (err) {
      this.callFailed(span, request, err, false);
      throw err;
    }
  }

  getStreamedResponse(original: ModelRequest): AsyncIterable<StreamEvent> {
    const request = this.withImplicitSettings(original);
    const { parentContext, capture: captureContent } = this;
    const config = this.config as AiConfigRep;
    const model = () => this.resolveInner();
    const { runUsage } = this.options;
    const recordRequest = (span: Span) => this.recordRequest(span, request);
    const callFailed = (span: Span, err: unknown, emitted: boolean, ended: Set<Span>) =>
      this.callFailed(span, request, err, emitted, ended);
    const { observer } = this.options;
    return (async function* () {
      const span = startModelSpan(config, parentContext);
      recordRequest(span);
      const endedSpans = new Set<Span>();
      let usage: Record<string, unknown> | undefined;
      let output: ReadonlyArray<unknown> | undefined;
      let reasons: string[] | undefined;
      let emitted = false;
      try {
        const inner = await model();
        for await (const event of inner.getStreamedResponse(request)) {
          // The terminal `response_done` event carries this turn's usage and its output items.
          if ((event as { type?: string }).type === 'response_done') {
            const response = (event as { response?: StreamedTurn }).response;
            usage = response?.usage;
            output = response?.output;
            reasons = finishReasons(response);
          }
          emitted = true;
          yield event;
        }
        if (captureContent) setOutputContentAttributes(span, captureContent, responseMessages(output ?? []));
        finishModelSpan(span, config, usage, reasons);
        endedSpans.add(span);
        if (usage) runUsage?.add(toSpanUsage(usage));
        try {
          observer?.succeeded();
        } catch {
          // Tracking never fails the run.
        }
      } catch (err) {
        callFailed(span, err, emitted, endedSpans);
        throw err;
      } finally {
        // `StreamedRunResult.cancel()`, or a Runner that stops consuming, resumes this generator
        // at `return` — which runs `finally` without ever entering `catch`. Without this the chat
        // span would stay open and never be exported. `response_done` may already have arrived, so
        // whatever usage was captured is still worth recording.
        if (!endedSpans.has(span)) {
          if (captureContent) setOutputContentAttributes(span, captureContent, responseMessages(output ?? []));
          setUsageSpanAttributes(span, toSpanUsage(usage));
          // `response_done` arrived before the stop, so the turn was billed.
          if (usage) runUsage?.add(toSpanUsage(usage));
          // A code-defined copy reports an aborted request to its run as a cancellation. Otherwise
          // `endSpanOnce` below ends the abandoned span cancelled, as for every caller.
          if (observer && request.signal?.aborted) {
            const reason = request.signal.reason;
            callFailed(span, reason instanceof Error ? reason : abortError(), true, endedSpans);
          }
        }
        endSpanOnce(span, endedSpans, true);
      }
    })();
  }
}

function abortError(): Error {
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

/**
 * Reads the model provider the Agents SDK would use on its own.
 *
 * A bare `new Runner()` exposes it on its public `config`, and that is the only public way to
 * observe what `setDefaultModelProvider()` installed — the SDK exports the setter but no getter.
 * Hard-coding `new OpenAIProvider()` here instead, as this handler previously did, silently
 * redirected anyone routing through Azure, LiteLLM, Ollama or another custom `ModelProvider` back
 * to api.openai.com. Resolving per invocation also keeps late registration working and reuses the
 * SDK's own provider — and with it the model cache and OpenAI client — rather than building a
 * fresh one per request.
 */
export function defaultModelProvider(): ModelProvider {
  return new Runner().config.modelProvider;
}

/** Resolves models via the SDK's own provider, then wraps each in a SpanningModel. */
class SpanningModelProvider {
  constructor(
    private readonly inner: ModelProvider,
    private readonly config: AiConfigRep,
    private readonly parentContext: Context,
    private readonly captureContent: boolean,
    private readonly runUsage?: RunUsage,
  ) {}

  async getModel(modelName?: string): Promise<Model> {
    const resolved = await this.inner.getModel(modelName);
    return new SpanningModel(resolved, this.config, this.parentContext, this.captureContent, {
      runUsage: this.runUsage,
    });
  }
}

/**
 * The error each failed tool call threw, keyed by the SDK's tool-call object. The Agents SDK emits
 * `agent_tool_end` with `String(error)` as the output before it rethrows, so without this the end
 * listener would end a failed call's span OK with the error text as its result. `execute` receives
 * the same object as `details.toolCall` that the listener receives.
 */
const toolCallErrors = new WeakMap<object, unknown>();

/**
 * Attaches agent-level tool lifecycle listeners that emit one `execute_tool` child span per tool
 * call, keyed by the tool call id. Returns a cleanup that fails any spans still open on a crash.
 */
function attachToolSpanHooks(
  // biome-ignore lint/suspicious/noExplicitAny: Agent generic params are irrelevant to tool hooks
  agent: Agent<any, any>,
  parentContext: Context,
  captureContent: boolean,
  signal?: AbortSignal,
) {
  const toolSpans = new Map<string, Span>();
  // Set by the closers: a tool event that arrives after the run is closed must not reopen it.
  let closed = false;
  const callId = (details: { toolCall?: { callId?: string; id?: string; name?: string } }) =>
    details?.toolCall?.callId ?? details?.toolCall?.id ?? details?.toolCall?.name ?? 'tool';

  // biome-ignore lint/suspicious/noExplicitAny: Agents SDK tool hook argument types are not exported
  agent.on('agent_tool_start', (_context: unknown, tool: any, details: any) => {
    if (closed) return;
    const span = startToolSpan(tool?.name ?? 'tool', callId(details), parentContext);
    setToolCallContentAttributes(span, captureContent, { arguments: toolArguments(details?.toolCall?.arguments) });
    toolSpans.set(callId(details), span);
  });
  // biome-ignore lint/suspicious/noExplicitAny: Agents SDK tool hook argument types are not exported
  agent.on('agent_tool_end', (_context: unknown, _tool: any, result: any, details: any) => {
    const span = toolSpans.get(callId(details));
    if (!span) return;
    toolSpans.delete(callId(details));
    if (details?.toolCall && toolCallErrors.has(details.toolCall)) {
      const error = toolCallErrors.get(details.toolCall);
      failToolSpan(span, error, signal?.aborted);
      return;
    }
    setToolCallContentAttributes(span, captureContent, { result });
    span.setStatus({ code: SpanStatusCode.OK });
    span.end();
  });

  return {
    closeOpenSpans(error: unknown) {
      closed = true;
      for (const span of toolSpans.values()) {
        failToolSpan(span, error, signal?.aborted);
      }
      toolSpans.clear();
    },
    // Abandoning the stream cancels the call: open tool spans end ERROR `cancelled`, marked abandoned.
    abandonOpenSpans() {
      closed = true;
      for (const span of toolSpans.values()) endSpanOnce(span, new Set(), true);
      toolSpans.clear();
    },
  };
}

export const buildAgentTools = (
  configTools: Record<string, Tool>,
  toolHandlers: Record<string, ToolHandlerFn | NativeTool>,
) =>
  Object.entries(configTools)
    .filter(([name]) => Object.hasOwn(toolHandlers, name) && isFunctionTool(name, toolHandlers[name]))
    .map(([name, toolConfig]) =>
      tool({
        name,
        description: toolConfig.description ?? '',
        strict: false,
        // biome-ignore lint/suspicious/noExplicitAny: OpenAI Agents SDK tool parameters type does not accept Record<string, unknown>
        parameters: toolConfig.parameters as any,
        // null, not undefined: the SDK default feeds a tool error back to the model, but it must propagate.
        errorFunction: null,
        execute: async (args, _context, details) => {
          const handler = toolHandlers[name] as (...args: unknown[]) => unknown;
          try {
            return toolResultString(await handler(args));
          } catch (error) {
            if (details?.toolCall) toolCallErrors.set(details.toolCall, error);
            throw error;
          }
        },
      }),
    );

/**
 * An input item for `Runner.run`, in the Responses-API item shape the Agents
 * SDK accepts. User turns carry typed content parts (`input_text` /
 * `input_image`) so images survive; assistant turns are plain text.
 */
// The Agents SDK's `input_image` content part names the source `image` (a URL or
// data URL), unlike the raw Responses API which uses `image_url`. Sending
// `image_url` here makes the SDK drop the source and the API rejects the turn.
// The Agents SDK's `input_image` content part names the source `image` (a URL or
// data URL), unlike the raw Responses API which uses `image_url`. Sending
// `image_url` here makes the SDK drop the source and the API rejects the turn.
// Assistant turns likewise need an `output_text` part array, not a bare string —
// the SDK maps over `content` and throws when handed a string.
type OpenAIUserContentPart = { type: 'input_text'; text: string } | { type: 'input_image'; image: string };
type OpenAIInputItem =
  | { role: 'user'; content: OpenAIUserContentPart[] }
  | { role: 'assistant'; content: Array<{ type: 'output_text'; text: string }> };

/** Maps one canonical message's content into OpenAI user-turn content parts. */
function toUserContentParts(content: MessageContent): OpenAIUserContentPart[] {
  if (typeof content === 'string') return [{ type: 'input_text', text: content }];
  return content.map((block) =>
    block.type === 'text'
      ? { type: 'input_text' as const, text: block.text }
      : { type: 'input_image' as const, image: imageBlockToUrl(block) },
  );
}

/** Turns composed canonical turns into the Agents-SDK input item list. */
function toRunnerInput(turns: CanonicalTurn[]): OpenAIInputItem[] {
  return turns.map((turn) =>
    turn.role === 'assistant'
      ? { role: 'assistant', content: [{ type: 'output_text', text: contentToText(turn.content) }] }
      : { role: 'user', content: toUserContentParts(turn.content) },
  );
}

/** Non-system config conversation messages, template-applied, in canonical form. */
function configConversationTurns(config: AiConfigRep, variables: Record<string, unknown>): ConfigTurn[] {
  return (config.messages ?? [])
    .filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role as 'user' | 'assistant', content: parseTemplate(m.content, variables) }));
}

function buildAgentAndPrompt(
  config: AiConfigRep,
  userInput: string,
  toolHandlers: Record<string, ToolHandlerFn | NativeTool>,
  variables: Record<string, unknown>,
  { includeOutputType = true, baseAgent }: { includeOutputType?: boolean; baseAgent?: AnyAgent } = {},
  history?: Message[],
) {
  let instructions: string | undefined;
  // `prompt` is what Runner.run receives: a plain string for the no-history
  // case, or a structured input item list when history is present.
  let prompt: string | OpenAIInputItem[] = userInput;

  if (config.instructions) {
    instructions = parseTemplate(config.instructions, variables);
  } else if (config.messages && config.messages.length > 0) {
    const systemMessages = config.messages.filter((m) => m.role === 'system');
    if (systemMessages.length > 0) {
      instructions = parseTemplate(systemMessages.map((m) => m.content).join('\n'), variables);
    }
    const configHistory = configConversationTurns(config, variables)
      .map((m) => m.content)
      .join('\n');
    prompt = configHistory ? `${configHistory}\n\n${userInput}` : userInput;
  }

  // With history, pass structured conversation turns as native Runner input
  // rather than flattening into the system prompt. `config.instructions` /
  // system messages stay the system prompt; history + userInput become turns.
  if (history && history.length > 0) {
    const turns = composeHistory({
      history,
      userInput,
      configMessages: config.instructions ? [] : configConversationTurns(config, variables),
    });
    prompt = toRunnerInput(turns);
  }

  if (baseAgent) {
    // The code's agent, with the config applied to a copy by the same mapping `resolveOpenAIAgent`
    // uses: its tools, guardrails and output type are what runs.
    const functionTools = Object.fromEntries(
      Object.entries(toolHandlers).filter(([, fn]) => typeof fn === 'function'),
    ) as Record<string, ToolHandlerFn>;
    const agent = baseAgent.clone(
      mapVariationOntoAgent(baseAgent, config, { instructions, toolHandlers: functionTools }),
    );
    return { agent, prompt, instructions };
  }

  const tools = config.tools ? buildAgentTools(config.tools, toolHandlers) : [];

  const outputType = includeOutputType ? buildOutputType(config.outputFormat) : undefined;
  const modelSettings = buildModelSettings(config.model.parameters);

  const agent = new Agent({
    name: 'assistant',
    model: config.model.name,
    ...(instructions ? { instructions } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(outputType ? { outputType } : {}),
    ...(modelSettings ? { modelSettings } : {}),
  });

  return { agent, prompt, instructions };
}

/**
 * Span messages reflecting exactly what `Runner.run` receives.
 *
 * A plain-string prompt is one user turn. A structured item list (history
 * present) is recorded turn-for-turn so captured `gen_ai.input.messages` include
 * the full composed history, not just the final user turn; images are noted as a
 * compact `[image]` placeholder rather than inlining a large data URL.
 */
function promptToSpanMessages(prompt: string | OpenAIInputItem[]): SpanMessage[] {
  if (typeof prompt === 'string') {
    return [{ role: 'user', parts: [{ type: 'text', content: prompt }] }];
  }
  return prompt.map((item) => ({
    role: item.role,
    parts: item.content.map(
      (part): SpanMessagePart =>
        part.type === 'input_image' ? { type: 'text', content: '[image]' } : { type: 'text', content: part.text },
    ),
  }));
}

/**
 * The OpenAI Agents handler. With `agent`, a code-defined agent, each generation runs a copy of it
 * with the config's instructions, model, model settings and tool selection applied, the same
 * mapping `resolveOpenAIAgent` uses, so the agent's own tools, guardrails and output type are what
 * runs: for offline evaluations of an agent kept in code. Without it, the agent is built from the
 * config.
 */
export function createOpenAIAgentsHandler({
  captureContent,
  agent,
}: ContentCaptureOptions & {
  /** A code-defined agent to run each generation on a copy of. */
  // biome-ignore lint/suspicious/noExplicitAny: an Agent of any context and output type
  agent?: Agent<any, any>;
} = {}): ProviderHandler {
  reportUsage('openai-agents.createOpenAIAgentsHandler', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  return createOpenAIAgentsHandlerInternal({ captureContent, agent });
}

/** `createOpenAIAgentsHandler` without the `$ld:ai:sdk:usage` report. Package-internal; not exported from the package index. */
export function createOpenAIAgentsHandlerInternal({
  captureContent,
  agent: baseAgent,
}: ContentCaptureOptions & { agent?: AnyAgent } = {}): ProviderHandler {
  const handler = createHandlerInternal(
    ['OpenAI', 'agent'],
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

        const { agent, prompt, instructions } = buildAgentAndPrompt(
          config,
          userInput,
          toolHandlers,
          variables,
          { baseAgent },
          history,
        );
        setInputContentAttributes(span, captureContent, {
          systemInstructions: instructions,
          messages: promptToSpanMessages(prompt),
        });

        const spend = trackSpend(variables);
        const toolTelemetry = attachToolSpanHooks(agent, parentContext, captureContent, spend.signal);
        const runner = new Runner({
          modelProvider: new SpanningModelProvider(
            defaultModelProvider(),
            config,
            parentContext,
            captureContent,
            spend.runUsage,
          ),
        });
        try {
          const maxTurns = buildMaxTurns(config.model.parameters);
          const runOptions = {
            ...(maxTurns !== undefined && { maxTurns }),
            ...(spend.signal && { signal: spend.signal }),
          };
          const result = await runner.run(
            agent,
            // biome-ignore lint/suspicious/noExplicitAny: Runner.run accepts string | AgentInputItem[]; our item shape is structurally compatible
            prompt as any,
            Object.keys(runOptions).length ? runOptions : undefined,
          );
          const finalOutput = result.finalOutput ?? '';
          const { inputTokens, outputTokens, inputTokensDetails } = result.state.usage;

          setOutputContentAttributes(span, captureContent, [
            { role: 'assistant', parts: [{ type: 'text', content: String(finalOutput) }] },
          ]);
          finishRootSpan(span, config, result.state.usage as unknown as Record<string, unknown>);
          span.setStatus({ code: SpanStatusCode.OK });
          span.end();
          // When outputFormat is set the Agents SDK returns a parsed object; pass it through directly.
          // A code agent's own output type is serialized.
          const output = config.outputFormat
            ? finalOutput
            : typeof finalOutput === 'string'
              ? finalOutput
              : JSON.stringify(finalOutput);
          return {
            output,
            usage: toHandlerUsage({
              input: inputTokens,
              output: outputTokens,
              cacheRead: sumCachedTokens(inputTokensDetails),
              cacheCreation: 0,
            }),
          };
        } catch (err) {
          toolTelemetry.closeOpenSpans(err);
          // The tokens a failed run already spent are still owed to whoever reads its cost.
          const spent = spend.failed(err);
          if (spent) finishRootSpanUsage(span, config, spent);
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
      // Breaking out of `for await` only stops *us* reading — the agent run keeps going and keeps
      // spending tokens, and its chat spans would end after the root had already closed. The SDK's
      // cancellation mechanism is an abort signal on `run()`, so abandonment aborts it.
      const abortRun = new AbortController();

      const { agent, prompt, instructions } = buildAgentAndPrompt(
        config,
        userInput,
        toolHandlers,
        variables,
        {
          includeOutputType: false,
          baseAgent,
        },
        history,
      );
      setInputContentAttributes(span, captureContent, {
        systemInstructions: instructions,
        messages: promptToSpanMessages(prompt),
      });

      const spend = trackSpend(variables);
      const toolTelemetry = attachToolSpanHooks(agent, parentContext, captureContent, spend.signal);
      const runner = new Runner({
        modelProvider: new SpanningModelProvider(
          defaultModelProvider(),
          config,
          parentContext,
          captureContent,
          spend.runUsage,
        ),
      });
      try {
        const maxTurns = buildMaxTurns(config.model.parameters);
        const runOptions = { stream: true, signal: abortRun.signal, ...(maxTurns !== undefined ? { maxTurns } : {}) };
        // biome-ignore lint/suspicious/noExplicitAny: Agents SDK run() stream overload requires an any-cast option
        const streamed = await runner.run(agent, prompt as any, runOptions as any);
        // biome-ignore lint/suspicious/noExplicitAny: StreamedRunResult generics are irrelevant to this handler
        const streamedResult = streamed as StreamedRunResult<any, any>;
        let fullOutput = '';

        for await (const event of streamedResult) {
          if (event.type === 'raw_model_stream_event') {
            // biome-ignore lint/suspicious/noExplicitAny: OpenAI Agents SDK raw event data type does not expose delta field
            const rawEvent = (event as RunRawModelStreamEvent).data as any;
            // The Agents SDK normalizes the Responses API wire event
            // (`response.output_text.delta`) before Runner yields it. The text
            // delta on this stream is `output_text_delta`. The same turn also
            // arrives as a `{ type: 'model' }` companion; reading that too would
            // emit the text twice.
            if (rawEvent?.type === 'output_text_delta' && typeof rawEvent?.delta === 'string') {
              yield { type: 'chunk' as const, text: rawEvent.delta };
              fullOutput += rawEvent.delta;
            }
          }
        }

        const { inputTokens, outputTokens, inputTokensDetails } = streamedResult.state.usage;
        const finalOutput = streamedResult.finalOutput;
        const output =
          typeof finalOutput === 'string'
            ? finalOutput
            : finalOutput != null
              ? JSON.stringify(finalOutput)
              : fullOutput;

        setOutputContentAttributes(span, captureContent, [
          { role: 'assistant', parts: [{ type: 'text', content: output }] },
        ]);
        finishRootSpan(span, config, streamedResult.state.usage as unknown as Record<string, unknown>);
        span.setStatus({ code: SpanStatusCode.OK });
        endSpanOnce(span, endedSpans);

        yield {
          type: 'done' as const,
          output,
          usage: toHandlerUsage({
            input: inputTokens,
            output: outputTokens,
            cacheRead: sumCachedTokens(inputTokensDetails),
            cacheCreation: 0,
          }),
        };
      } catch (err) {
        toolTelemetry.closeOpenSpans(err);
        // Same as the non-streaming path: a throw does not un-bill the calls already made.
        const spent = spend.failed(err);
        if (spent) finishRootSpanUsage(span, config, spent);
        failSpan(span, err, endedSpans);
        throw err;
      } finally {
        // A no-op on the success and failure paths; on abandonment it is the only chance to close
        // the tree, including any tool span the SDK never reported an end for.
        if (!endedSpans.has(span)) {
          // Abandon first, so a tool the abort makes reject is part of the abandonment.
          toolTelemetry.abandonOpenSpans();
          abortRun.abort();
          // The turns that completed before the stop were billed.
          const spent = spend.spent();
          if (spent) finishRootSpanUsage(span, config, spent);
        }
        endSpanOnce(span, endedSpans, true);
      }
    },
    captureContent,
  );
  return handler;
}

export const openaiAgents = (
  configKey: string,
  userInput: string,
  context: LDContext,
  // Both `captureContent` and `variables` are lifted out of `options`: the first configures the
  // handler, the second belongs to the invocation. Passing either through to `config()` drops it —
  // which is how a `{{user_input}}` placeholder used to reach the model unsubstituted whenever a
  // caller used one of these wrappers instead of `config().invoke()`.
  {
    captureContent,
    variables,
    ...options
  }: Omit<Parameters<typeof config>[0], 'handler' | 'key'> &
    ContentCaptureOptions & {
      /** Template variables for the config's prompt. Forwarded to `invoke`, not to `config`. */
      variables?: Record<string, unknown>;
    } = {},
) => {
  reportUsage('openai-agents.openaiAgents', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  return configInternal({
    ...options,
    key: configKey,
    handler: createOpenAIAgentsHandlerInternal({ captureContent }),
  }).invoke(userInput, context, variables);
};
