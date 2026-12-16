import type { Span } from '@opentelemetry/api';
import { CANCELLED_ERROR_TYPE, cancelledError, markSpanFailed } from './errors.js';
import { effectiveCaptureContent, noteAiInvocation } from './sdk-options.js';
import { reportUsage } from './sdk-usage.js';
import {
  type AiConfigRep,
  type HandlerStreamEvent,
  type Message,
  NATIVE_TOOL_KEY,
  NativeTool,
  type ProviderHandler,
  type TokenUsage,
  type ToolHandlerFn,
  type TrackData,
} from './types.js';

/**
 * The callable shape of a provider handler before `providesFor` is attached.
 * `toolHandlers` may hold a `NativeTool`: offline evaluations pass one through unwrapped.
 */
type HandlerInput = (
  config: AiConfigRep,
  userInput?: string,
  toolHandlers?: Record<string, ToolHandlerFn | NativeTool>,
  variables?: Record<string, unknown>,
  history?: Message[],
) => Promise<{ output?: unknown; usage?: Record<string, unknown> }>;

type StreamHandlerInput = (
  config: AiConfigRep,
  userInput?: string,
  toolHandlers?: Record<string, ToolHandlerFn | NativeTool>,
  variables?: Record<string, unknown>,
  history?: Message[],
) => AsyncGenerator<HandlerStreamEvent>;

/**
 * Wraps a handler function in a new, typed `ProviderHandler` that carries
 * `providesFor` metadata. This is the canonical way to build a handler —
 * both package-internal factories and user-supplied custom handlers should use
 * this helper instead of manually assigning `handler.providesFor`.
 *
 * The returned value is a new function that latches `configure()` and then
 * calls `handler` with the same `this` and arguments, returning its result. It
 * carries `handler`'s own properties, so passing an existing handler through
 * again keeps them, and an omitted `captureContent` keeps that handler's
 * explicit override. Calling the original function directly does not latch,
 * and the original carries no `providesFor`: use the returned handler.
 *
 * Options:
 * - `stream` attaches a streaming implementation. When present, `model().stream()`
 *   calls it instead of the blocking handler, yielding text chunks in real time.
 *   When absent, `model().stream()` falls back to the blocking handler.
 * - `captureContent` sets the handler's content-capture default.
 * - `providers` is consulted only when `providesFor` starts with `'*'`. It limits
 *   which `config.provider.name` values that wildcard accepts. Names match exactly,
 *   repeats are dropped, and the list is copied. Omit it to leave the property
 *   unset, which means the wildcard accepts every provider.
 *
 * Throws a `TypeError` when the third argument is not an options object, or
 * when more than three arguments are passed, so a caller still on the old
 * positional `(providesFor, fn, stream?, captureContent?)` form fails loudly.
 *
 * Passing a handler that `createHandler` returned through it again applies
 * the options passed this time and keeps any earlier `stream`, `captureContent`
 * or `providers` that are not passed.
 */
export function createHandler(
  providesFor: [string, 'agent' | 'messages'],
  handler: HandlerInput,
  options: { stream?: StreamHandlerInput; captureContent?: boolean; providers?: readonly string[] } = {},
): ProviderHandler {
  // A plain JavaScript caller still on the old positional form,
  // `createHandler(pf, fn, streamFn, captureContent)`, would otherwise lose its
  // stream and `captureContent` without an error.
  // biome-ignore lint/complexity/noArguments: counts extra positional arguments without widening the signature
  if (typeof options !== 'object' || options === null || Array.isArray(options) || arguments.length > 3) {
    throw new TypeError(
      'createHandler takes { stream, captureContent, providers } as its third argument: ' +
        'createHandler(providesFor, fn, streamFn, captureContent) is now ' +
        'createHandler(providesFor, fn, { stream: streamFn, captureContent }).',
    );
  }
  reportUsage('client.createHandler');
  return createHandlerInternal(providesFor, handler, options.stream, options.captureContent, options.providers);
}

function normalizeProviders(providers: readonly string[]): readonly string[] {
  if (providers.length === 0 || providers.some((name) => name === '' || name !== name.trim())) {
    throw new Error('providers must be a non-empty list of provider names without surrounding whitespace');
  }
  return Object.freeze([...new Set(providers)]);
}

/**
 * {@link createHandler} without the `$ld:ai:sdk:usage` report. Package
 * factories call this so a factory call reports only the factory's own helper.
 *
 * @internal Exported for the LaunchDarkly handler packages; applications should
 * call {@link createHandler}.
 */
export function createHandlerInternal(
  providesFor: [string, 'agent' | 'messages'],
  handler: HandlerInput,
  streamHandler?: StreamHandlerInput,
  captureContent?: boolean,
  providers?: readonly string[],
): ProviderHandler {
  const allow = providers === undefined ? undefined : normalizeProviders(providers);
  // A plain function rather than an async one, so every call, including a direct
  // `await handler(...)`, latches `configure` when it is made rather than after a microtask.
  const ph = function (this: unknown, ...args: Parameters<HandlerInput>) {
    noteAiInvocation();
    return handler.apply(this, args);
  } as ProviderHandler;
  copyOwnProperties(ph, handler);
  // An omitted `providers` keeps the list copied from `handler` above.
  if (allow !== undefined) ph.providers = allow;
  ph.providesFor = providesFor;
  if (streamHandler) {
    // A plain function rather than a generator, so starting the stream latches `configure` at call
    // time, even if the caller never iterates it.
    ph.stream = function (this: unknown, ...args: Parameters<StreamHandlerInput>) {
      noteAiInvocation();
      return streamHandler.apply(this, args);
    };
  }
  defineCaptureContent(ph, captureContent ?? explicitCaptureContent.get(handler)?.());
  return ph;
}

/** Whether a `'*'` handler accepts `provider`. An allowlist is a filter; an absent one accepts every name. */
export function wildcardCovers(handler: ProviderHandler, provider: string | undefined): boolean {
  if (handler.providesFor?.[0] !== '*') return false;
  const allow = handler.providers;
  if (allow === undefined) return true;
  return provider !== undefined && allow.includes(provider);
}

/**
 * The `'*'` handler of `mode` that accepts `provider`.
 *
 * A scoped list beats an unscoped wildcard. Among scoped lists that contain
 * the name, the shorter list wins, and equal lengths keep the earlier registration.
 */
export function bestWildcard(
  handlers: readonly ProviderHandler[],
  provider: string | undefined,
  mode: 'agent' | 'messages',
): ProviderHandler | undefined {
  let bestScoped: { length: number; handler: ProviderHandler } | undefined;
  let unscoped: ProviderHandler | undefined;
  for (const handler of handlers) {
    if (handler.providesFor?.[1] !== mode || !wildcardCovers(handler, provider)) continue;
    const allow = handler.providers;
    if (allow === undefined) {
      if (!unscoped) unscoped = handler;
      continue;
    }
    if (!bestScoped || allow.length < bestScoped.length) {
      bestScoped = { length: allow.length, handler };
    }
  }
  return bestScoped?.handler ?? unscoped;
}

/** Exact `(provider, mode)` first, then the best wildcard of that mode. */
export function selectModeHandler(
  handlers: readonly ProviderHandler[],
  provider: string | undefined,
  mode: 'agent' | 'messages',
): ProviderHandler | undefined {
  if (provider) {
    const exact = handlers.find(
      (handler) => handler.providesFor?.[0] === provider && handler.providesFor?.[1] === mode,
    );
    if (exact) return exact;
  }
  return bestWildcard(handlers, provider, mode);
}

/** True when the handler names `provider` or its wildcard allowlist contains it, in any mode. */
export function coversProviderName(handler: ProviderHandler, provider: string): boolean {
  return handler.providesFor?.[0] === provider || wildcardCovers(handler, provider);
}

/**
 * Reads each handler's explicit `captureContent` override, or `undefined` when it is unset. Keyed by
 * the wrapper, so re-wrapping a handler without a `captureContent` argument inherits the inner
 * handler's override rather than its effective value: an unset inner handler stays unset and keeps
 * following `configure`.
 */
const explicitCaptureContent = new WeakMap<object, () => boolean | undefined>();

/** Function properties every function owns; the wrapper keeps its own. */
const FUNCTION_OWN_KEYS = new Set<PropertyKey>(['length', 'name', 'prototype', 'arguments', 'caller']);

/**
 * Copies `source`'s own properties (accessors included) onto `target`, so a wrapper keeps what a
 * caller attached to the function it wraps, such as a test spy's state or an earlier handler's
 * `stream`. `captureContent` is skipped: the wrapper gets its own from {@link defineCaptureContent}.
 */
function copyOwnProperties(target: object, source: object): void {
  for (const key of Reflect.ownKeys(source)) {
    if (FUNCTION_OWN_KEYS.has(key) || key === 'captureContent') continue;
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (descriptor) Object.defineProperty(target, key, descriptor);
  }
}

/**
 * Makes `handler.captureContent` read the effective value at use time rather than a value fixed at
 * construction. `override` is the factory's explicit `true` or `false`; `undefined` leaves it unset,
 * so each read follows the default from `configure` (otherwise `true`). Assigning `true` or `false`
 * sets the override; it never changes the process default.
 */
function defineCaptureContent(handler: ProviderHandler, override: boolean | undefined): void {
  let explicit = typeof override === 'boolean' ? override : undefined;
  Object.defineProperty(handler, 'captureContent', {
    configurable: true,
    enumerable: true,
    get: () => effectiveCaptureContent(explicit),
    set: (value: boolean | undefined) => {
      explicit = typeof value === 'boolean' ? value : undefined;
    },
  });
  explicitCaptureContent.set(handler, () => explicit);
}

/**
 * Normalizes a variation mode to the handler type used in `providesFor`.
 * Both `'completion'` and `'judge'` configs are served by the `'messages'`
 * handler — they share the same stateless request/response pattern.
 */
export const normalizeMode = (mode: string | undefined): 'agent' | 'messages' =>
  mode === 'agent' ? 'agent' : 'messages';

/**
 * Coerces a provider-reported token count to a finite number, defaulting to 0.
 *
 * Provider SDKs report usage as loosely-typed bags where a field may be absent,
 * null, or (in streaming paths) a partially-populated value. Every count that
 * reaches a span or a `TokenUsage` should pass through here — an emitted `NaN`
 * is worse than an emitted 0, because `trackTokens` guards on `total > 0` and
 * `NaN > 0` is false, so the metric is dropped silently rather than reported low.
 *
 * Exported for this package's own modules and tests, and deliberately absent from
 * `index.ts`: it carries no LaunchDarkly or AI meaning, so publishing it would bind a
 * generic numeric coercion to this package's semver contract. Handler packages keep
 * their own copy of these four lines instead.
 */
export function numberOrZero(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * The provider-neutral token counts a span reports, after the caller has applied
 * its own provider's cache accounting.
 *
 * `input` is the *inclusive* total: whether cache tokens were already counted
 * inside the provider's input figure (OpenAI, LangChain) or reported alongside it
 * and folded in by the caller (Anthropic), by the time a value reaches this type
 * the folding is done. See `setUsageSpanAttributes`.
 */
export type SpanUsage = {
  /** Total input tokens, inclusive of cache-read and cache-creation input. */
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
};

/**
 * Provider usage field names, tried in order; the first row whose input *and* output
 * keys are both present wins. Cache fields list every spelling we accept, because
 * providers disagree (Anthropic `cache_creation_input_tokens`, Bedrock Converse
 * `cacheWriteInputTokens`) and an unlisted spelling is silently dropped from the total.
 *
 * **Contract for handlers:** this fold is provider-blind — it always adds the cache
 * fields on top of the input field. A handler must therefore return *either* raw usage
 * with the cache fields intact (Anthropic-style reporting, where cache is genuinely
 * additional), *or* an input figure that already includes cache with the cache fields
 * omitted (OpenAI- and LangChain-style reporting). Returning a pre-folded input
 * *alongside* the cache fields double-counts the cached portion of every call.
 */
const usageKeyPairs: ReadonlyArray<
  readonly [string, string, ReadonlyArray<string> | undefined, ReadonlyArray<string> | undefined]
> = [
  ['input_tokens', 'output_tokens', ['cache_read_input_tokens'], ['cache_creation_input_tokens']],
  ['inputTokens', 'outputTokens', ['cacheReadInputTokens'], ['cacheCreationInputTokens', 'cacheWriteInputTokens']],
  ['input', 'output', undefined, undefined],
];

/** Sums every accepted spelling of a cache field, so an alias never silently reads as 0. */
const readCacheField = (usage: Record<string, unknown>, keys: ReadonlyArray<string> | undefined): number =>
  keys ? keys.reduce((sum, key) => sum + numberOrZero(usage[key]), 0) : 0;

export const parseUsage = (usage: Record<string, unknown>): TokenUsage => {
  let tokens: TokenUsage = { total: 0, input: 0, output: 0 };

  for (const [inputKey, outputKey, cacheReadKeys, cacheCreationKeys] of usageKeyPairs) {
    if (inputKey in usage && outputKey in usage) {
      const cacheReadInput = readCacheField(usage, cacheReadKeys);
      const cacheCreationInput = readCacheField(usage, cacheCreationKeys);
      const uncachedInput = numberOrZero(usage[inputKey]);
      const input = uncachedInput + cacheReadInput + cacheCreationInput;
      const output = numberOrZero(usage[outputKey]);
      const hasInputDetails =
        cacheReadKeys !== undefined &&
        cacheCreationKeys !== undefined &&
        [...cacheReadKeys, ...cacheCreationKeys].some((key) => key in usage);
      tokens = {
        input,
        output,
        total: input + output,
        ...(hasInputDetails
          ? {
              inputDetails: {
                uncached: uncachedInput,
                cacheRead: cacheReadInput,
                cacheCreation: cacheCreationInput,
              },
            }
          : {}),
      };
      break;
    }
  }

  return tokens;
};

/**
 * Replaces {{variable}} placeholders in a template string with values from a
 * variables object. Supports dot-notation for nested values (e.g. {{user.name}}).
 * Unrecognised placeholders are left as-is.
 */
export function parseTemplate(template: string, variables: Record<string, unknown>): string {
  return template.replace(/\{\{([\w.]+)\}\}/g, (match, path: string) => {
    const value = path.split('.').reduce<unknown>((obj, key) => {
      if (obj !== null && typeof obj === 'object' && key in (obj as object)) {
        return (obj as Record<string, unknown>)[key];
      }
      return undefined;
    }, variables);

    return value !== undefined && value !== null ? String(value) : match;
  });
}

/**
 * Adds a provider's cached-token counts into its input total.
 *
 * Providers describe the same call two different ways. Anthropic reports cache reads and cache
 * writes as buckets *beside* `input_tokens`, so `input_tokens` counts only the new tokens: a turn
 * that read 19,971 tokens from cache and wrote 3,580 more reports `input_tokens: 3`, when the model
 * actually processed 23,554. OpenAI and LangChain report one input figure that already contains the
 * cached tokens, with `cached_tokens` as a subset breakdown.
 *
 * This is for the first kind. Applying it to the second would count the cached tokens twice, which
 * is why the rule lives at the call site and not inside `setUsageSpanAttributes`.
 *
 * Not named for Anthropic: Bedrock Converse reports the same way, and the shape is the reason it
 * applies, not the vendor.
 */
export function addCachedTokensToInput(rawUsage: Record<string, unknown>): SpanUsage {
  const cacheRead = numberOrZero(rawUsage.cache_read_input_tokens);
  const cacheCreation = numberOrZero(rawUsage.cache_creation_input_tokens);
  return {
    input: numberOrZero(rawUsage.input_tokens) + cacheRead + cacheCreation,
    output: numberOrZero(rawUsage.output_tokens),
    cacheRead,
    cacheCreation,
  };
}

export function toHandlerUsage(usage: SpanUsage): Record<string, number> {
  if (!usage.cacheRead && !usage.cacheCreation) {
    return { input_tokens: usage.input, output_tokens: usage.output };
  }
  return {
    input_tokens: usage.input - usage.cacheRead - usage.cacheCreation,
    output_tokens: usage.output,
    cache_read_input_tokens: usage.cacheRead,
    cache_creation_input_tokens: usage.cacheCreation,
  };
}

/**
 * A run's accumulated token spend, for the `invoke_agent` root.
 *
 * The root is the only span carrying `launchdarkly.*` and the `feature_flag` event, so it is the
 * span a config-scoped query finds. Without a run total on it, that query returns nothing: summing
 * the children requires having already found them.
 */
export interface RunUsage {
  readonly total: SpanUsage;
  /**
   * Whether any turn reported usage at all.
   *
   * The failure path needs this to tell "no call completed" from "a call completed and reported
   * zero". Only the second may be written to a span: all-zero attributes assert the run cost
   * nothing, which a run whose first call died mid-flight cannot claim, whereas an absent attribute
   * correctly says "unknown". Counted rather than derived by testing the total for zero, so a
   * provider reporting a genuinely empty bag stays distinguishable.
   */
  readonly reported: boolean;
  /** Adds one turn. `undefined` is a no-op and does not count as reported. */
  add(turn: SpanUsage | undefined): void;
}

/**
 * Accumulates per-turn `SpanUsage` into a run total.
 *
 * Provider-blind on purpose: it sums four numbers and remembers whether anything was added. The
 * cache-folding rule that differs per provider has already been applied by the time a `SpanUsage`
 * exists — see that type — so each handler maps its own bag first and this stays shared.
 *
 * The two Anthropic handlers deliberately do not use it. Their run total has to stay in Anthropic's
 * own field names with the cache buckets *unfolded*, because it is also the handler's return value
 * and `parseUsage` folds it exactly once; handing back a `SpanUsage` there would count the cache
 * twice. Their accumulators are local for that reason and say so.
 *
 * Hand it to {@link reportSpentUsage} so a run that fails or is cancelled can still send token
 * events for the turns that completed before it ended.
 */
export function createRunUsage(): RunUsage {
  const total: SpanUsage = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
  let turns = 0;
  return {
    total,
    get reported() {
      return turns > 0;
    },
    add(turn: SpanUsage | undefined) {
      if (!turn) return;
      turns++;
      total.input += turn.input;
      total.output += turn.output;
      total.cacheRead += turn.cacheRead;
      total.cacheCreation += turn.cacheCreation;
    },
  };
}

/**
 * One LangChain `usage_metadata` bag as `SpanUsage`, or `undefined` when it reports no counts.
 *
 * LangChain already includes cached tokens in `input_tokens`, so nothing is folded here. Shared
 * because both LangChain handlers read the identical shape, and because `undefined` for an empty bag
 * is what keeps a turn the provider said nothing about from registering as reported — the callback
 * path hands over `{}` rather than nothing when a provider omits usage entirely.
 */
export function langChainSpanUsage(usage: Record<string, unknown> | undefined): SpanUsage | undefined {
  if (!usage) return undefined;
  if (usage.input_tokens === undefined && usage.output_tokens === undefined) return undefined;
  const details = (usage.input_token_details ?? {}) as Record<string, unknown>;
  return {
    input: numberOrZero(usage.input_tokens),
    output: numberOrZero(usage.output_tokens),
    cacheRead: numberOrZero(details.cache_read),
    cacheCreation: numberOrZero(details.cache_creation),
  };
}

/**
 * Writes the OpenTelemetry `gen_ai.usage.*` token attributes onto a span.
 *
 * Always writes all five attributes, every time, including zeros. Consumers group
 * and aggregate on the complete set, and an *absent* attribute drops a span from
 * those queries entirely — which reads as "this call had no cached tokens" when it
 * actually means "this handler forgot to say." A provider with no cache-creation
 * concept still reports 0.
 *
 * `total` is always `input + output`. Providers that report their own total are
 * deliberately not trusted here: a provider-supplied figure can include tokens that
 * appear in neither input nor output, which makes `total` non-derivable on one
 * handler and derivable on the rest.
 *
 * This helper does **not** know each provider's cache accounting, and must not learn
 * it. Anthropic reports cache tokens alongside input, so its callers fold them in;
 * OpenAI and LangChain already count cache tokens inside input, so their callers pass
 * the reported figure through untouched. Both arrive here as an inclusive `input`.
 * Centralising that rule would silently double-count for two providers out of three.
 *
 * Attribute names follow the OTel gen_ai semantic conventions, where both cache
 * attributes are documented as values that SHOULD already be included in
 * `gen_ai.usage.input_tokens`.
 */
export function setUsageSpanAttributes(span: Span, usage: SpanUsage): void {
  const input = numberOrZero(usage.input);
  const output = numberOrZero(usage.output);
  span.setAttribute('gen_ai.usage.input_tokens', input);
  span.setAttribute('gen_ai.usage.output_tokens', output);
  span.setAttribute('gen_ai.usage.total_tokens', input + output);
  span.setAttribute('gen_ai.usage.cache_read.input_tokens', numberOrZero(usage.cacheRead));
  span.setAttribute('gen_ai.usage.cache_creation.input_tokens', numberOrZero(usage.cacheCreation));
  // OpenLLMetry aliases for the same two numbers. Gonfalon prefers these names, and they belong here
  // rather than beside the completion text so they cannot disagree with the canonical attributes
  // above: computed at a call site off `rawUsage.input_tokens`, the alias undercounted Anthropic by
  // every cached token, because on Anthropic `input_tokens` excludes the cache.
  span.setAttribute('gen_ai.usage.prompt_tokens', input);
  span.setAttribute('gen_ai.usage.completion_tokens', output);
}

/**
 * Writes the model identity attributes that every LLM span carries.
 *
 * Both spellings of the provider key are emitted on purpose. `gen_ai.system` is the
 * pre-1.37 semconv name and is what handlers shipped before the span hierarchy landed;
 * `gen_ai.provider.name` is the current name and the one the Richer LLM Spans proposal
 * lists. Emitting only the new key would silently break dashboards written against the
 * old one, and emitting only the old one leaves us off-spec — so both go out until the
 * next major.
 *
 * `legacySystem` exists because the two keys do not always want the same value. The LangChain
 * handlers shipped `gen_ai.system = 'langchain'`, but `gen_ai.provider.name` means *who served the
 * model* and its semconv enum has no `langchain` member — so those handlers pass the real provider
 * for the new key and keep the framework name on the old one.
 */
export function setModelIdentityAttributes(
  span: Span,
  providerName: string,
  requestModel: string,
  legacySystem: string = providerName,
): void {
  span.setAttribute('gen_ai.system', legacySystem);
  span.setAttribute('gen_ai.provider.name', providerName);
  span.setAttribute('gen_ai.request.model', requestModel);
}

/**
 * Ends a span exactly once, even when the caller cannot know whether an earlier path
 * already ended it.
 *
 * The streaming handlers need this: a consumer that `break`s out of `for await`, or
 * throws inside the loop body, makes the generator run its `finally` without ever
 * entering `catch` — so the cleanup path and the success path can both reach the same
 * span. An `end()` after `end()` is silently ignored by the OTel SDK but is recorded as
 * a diagnostic error, and double-ending would also hide a genuine leak, so the guard is
 * explicit.
 *
 * An abandoned span is one whose stream the app stopped reading before it finished. That is a
 * cancelled call, and a cancel is a failure: the span ends ERROR with `error.type` `cancelled`,
 * `launchdarkly.run.cancelled` and `launchdarkly.stream.abandoned`, whoever called the handler.
 * Under `config()` and `graph()` the client also sends the `$ld:ai:generation:error` that reports
 * it; a handler called directly sends no events.
 */
export function endSpanOnce(span: Span, tracker: Set<Span>, abandoned = false): void {
  if (tracker.has(span)) return;
  tracker.add(span);
  if (abandoned) {
    markSpanFailed(span, cancelledError(), CANCELLED_ERROR_TYPE);
    span.setAttribute('launchdarkly.stream.abandoned', true);
  }
  span.end();
}

/**
 * Where a handler tells the run that called it what the run has spent so far. `executeAndTrack`
 * and `executeAndStream` put one in the handler's variables under {@link RUN_REPORT_KEY} when the
 * caller reports failures in full, which `config()` and shadow requests do: a failed or cancelled
 * call still sends the token events for what it spent before it ended, and only the handler can
 * know that.
 *
 * @internal Not part of the public API.
 */
export type RunReport = {
  /** The tokens spent so far, or `undefined` when no model turn has reported usage yet. */
  spentUsage?: () => SpanUsage | undefined;
  /**
   * Aborts when the caller cancels the run, which a shadow request's timeout does. The handler
   * passes it to its provider calls, so the call ends as a cancellation: its spans end ERROR with
   * `error.type` `cancelled`, and what it spent is still reported.
   */
  signal?: AbortSignal;
};

/** @internal The variables key of a handler's {@link RunReport}. A symbol, so template variables cannot set it. */
export const RUN_REPORT_KEY = Symbol.for('@launchdarkly/ai-server:run-report');

/** @internal The {@link RunReport} in a handler's variables, or `undefined` when its caller asked for none. */
export function runReportOf(variables: Record<string, unknown> | undefined): RunReport | undefined {
  const report = (variables as Record<symbol, unknown> | undefined)?.[RUN_REPORT_KEY];
  return report && typeof report === 'object' ? (report as RunReport) : undefined;
}

/**
 * Tells the run that called this handler how to read what it has spent, so a failure or a
 * cancellation can still send token events for it. `spent` is read once, when the run ends without
 * succeeding; it returns `undefined` until a model turn has reported usage. A no-op when the
 * caller asked for no report.
 *
 * `spent` is a {@link createRunUsage} total, or a function for a handler with its own accumulator.
 *
 * Returns the signal that aborts when the caller cancels the run, or `undefined` when it cannot.
 * A shadow request's timeout aborts it. The handler passes it to its provider calls and checks it
 * between turns, so a cancelled run fails as a cancellation.
 *
 * @internal Exported for the LaunchDarkly handler packages.
 */
export function reportSpentUsage(
  variables: Record<string, unknown> | undefined,
  spent: RunUsage | (() => SpanUsage | undefined),
): AbortSignal | undefined {
  const report = runReportOf(variables);
  if (!report) return undefined;
  report.spentUsage = typeof spent === 'function' ? spent : () => (spent.reported ? { ...spent.total } : undefined);
  return report.signal;
}

/**
 * Epoch milliseconds, with sub-millisecond precision, for a span's explicit start or end time.
 *
 * Every span written after the fact must take its times from this one clock, or a child can land
 * outside its parent. `Date.now()` is whole milliseconds, which would make a fast call zero-length.
 * This is the clock OTel's own `hrTime()` reads.
 */
export const spanTimestamp = (): number => performance.timeOrigin + performance.now();

type ContextIdentity = { canonical: string; keys: Record<string, string> };

function usableContextKey(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function escapeCanonicalPart(value: string): string {
  return value.replace(/%/g, '%25').replace(/:/g, '%3A');
}

/** Compact JSON of per-kind keys in lexicographic kind order. */
function compactContextKeysJson(keys: Record<string, string>): string {
  return `{${Object.keys(keys)
    .sort()
    .map((kind) => `${JSON.stringify(kind)}:${JSON.stringify(keys[kind])}`)
    .join(',')}}`;
}

/**
 * Canonical key plus per-kind map from `variables.ldContext`.
 * Never throws. Returns undefined when there is no usable identity.
 */
export function contextIdentityFromLdContext(ldContext: unknown): ContextIdentity | undefined {
  try {
    if (ldContext === null || typeof ldContext !== 'object') return undefined;
    const ctx = ldContext as Record<string, unknown>;

    if (ctx.kind === 'multi') {
      const raw: Record<string, string> = {};
      for (const [kind, value] of Object.entries(ctx)) {
        if (kind === 'kind' || kind === '_meta') continue;
        if (value === null || typeof value !== 'object') continue;
        const key = usableContextKey((value as Record<string, unknown>).key);
        if (key !== undefined) raw[kind] = key;
      }
      const kinds = Object.keys(raw).sort();
      if (kinds.length === 0) return undefined;
      const keys: Record<string, string> = {};
      const parts: string[] = [];
      for (const kind of kinds) {
        keys[kind] = raw[kind];
        parts.push(`${escapeCanonicalPart(kind)}:${escapeCanonicalPart(raw[kind])}`);
      }
      return { canonical: parts.join(':'), keys };
    }

    const key = usableContextKey(ctx.key);
    if (key === undefined) return undefined;
    let kind: string;
    if (!('kind' in ctx)) {
      kind = 'user';
    } else if (typeof ctx.kind === 'string' && ctx.kind !== '') {
      kind = ctx.kind;
    } else {
      return undefined;
    }
    const keys = { [kind]: key };
    const canonical = kind === 'user' ? key : `${escapeCanonicalPart(kind)}:${escapeCanonicalPart(key)}`;
    return { canonical, keys };
  } catch {
    return undefined;
  }
}

/** Extra root-span attributes in a handler's variables. A symbol, so template variables cannot set them. */
export const SPAN_ATTRIBUTES_KEY = Symbol.for('@launchdarkly/ai-server:span-attributes');

/** Set in a handler's variables to keep the `feature_flag` event off its root span. A symbol, so template variables cannot set it. */
export const NO_FEATURE_FLAG_EVENT_KEY = Symbol.for('@launchdarkly/ai-server:no-feature-flag-event');

/**
 * Sets LaunchDarkly config-identifying attributes on an OTel span and emits
 * the `feature_flag` span event required by the AI Config Monitoring Traces tab.
 *
 * Reads the `__ld` entry injected into `variables` by `executeAndTrack` /
 * `executeAndStream`, so handlers never need to receive `TrackData` directly.
 * Context identity is read from `variables.ldContext`, never from `TrackData`.
 *
 * Span attributes (for LLM dashboard discovery and custom queries):
 *   launchdarkly.operation.type  = 'gen_ai'
 *   launchdarkly.config.key      = configKey
 *   launchdarkly.variation.key   = variationKey
 *   launchdarkly.run.id          = runId
 *   launchdarkly.graph.key       = graphKey    (only when present)
 *   launchdarkly.environment.id  = environmentId (only when present; the same value as the
 *                                  event's feature_flag.set.id, and written even when the event
 *                                  is left off, as on a shadow's root, so Monitoring can still
 *                                  scope the trace to an environment)
 *   variables[SPAN_ATTRIBUTES_KEY] entries     (only when present)
 *   context.contextKeys.<kind>   = raw per-kind key (when ldContext has identity)
 *
 * Span event (required for AI Config Monitoring tab trace correlation):
 *   name: 'feature_flag'
 *   attributes: feature_flag.key, feature_flag.provider.name, feature_flag.set.id,
 *               feature_flag.result.variant, feature_flag.result.value,
 *               feature_flag.context.id,
 *               feature_flag.contextKeys
 *   feature_flag.result.variant is the served variationKey, omitted when empty
 *   (graph spans can carry an empty variationKey).
 *   feature_flag.result.value is `JSON.stringify` of `variables.__ldValue`, the
 *   raw variation (as the OTel TracingHook writes it with `includeValue: true`),
 *   when present. The core sets `__ldValue` only for handlers with
 *   `captureContent` on, and on the graph root only when the process-wide
 *   default captures content. Otherwise it is `JSON.stringify(variationKey)` when the
 *   key is non-empty, and omitted when there is neither.
 *   The observability backend projects these event attrs to span-level attrs,
 *   satisfying the query: events.name=feature_flag AND
 *   events.attributes.feature_flag.key=<configKey> AND
 *   feature_flag.set.id=<environmentId>
 */
export function setLdSpanAttributes(span: Span, variables: Record<string, unknown> | undefined): void {
  span.setAttribute('launchdarkly.operation.type', 'gen_ai');
  const ld = variables?.__ld as TrackData | undefined;
  if (!ld) return;
  span.setAttribute('launchdarkly.config.key', ld.configKey);
  span.setAttribute('launchdarkly.variation.key', ld.variationKey);
  span.setAttribute('launchdarkly.run.id', ld.runId);
  if (ld.graphKey) span.setAttribute('launchdarkly.graph.key', ld.graphKey);
  if (ld.environmentId) span.setAttribute('launchdarkly.environment.id', ld.environmentId);
  const extra = (variables as Record<symbol, Record<string, string | boolean> | undefined>)[SPAN_ATTRIBUTES_KEY];
  for (const [name, value] of Object.entries(extra ?? {})) span.setAttribute(name, value);

  const featureFlagAttrs: Record<string, string> = {
    'feature_flag.key': ld.configKey,
    'feature_flag.provider.name': 'LaunchDarkly',
  };
  if (ld.environmentId) {
    featureFlagAttrs['feature_flag.set.id'] = ld.environmentId;
  }
  if (typeof ld.variationKey === 'string' && ld.variationKey !== '') {
    featureFlagAttrs['feature_flag.result.variant'] = ld.variationKey;
  }
  // Same serialization as the LaunchDarkly OTel TracingHook with `includeValue: true`:
  // `JSON.stringify(detail.value)`. The raw variation holds the prompt, so the core passes it only
  // to handlers with content capture on; otherwise the variation key stands in, JSON-encoded like
  // any flag value.
  const raw = variables?.__ldValue;
  const serializedRaw = raw !== undefined ? JSON.stringify(raw) : undefined;
  if (typeof serializedRaw === 'string') {
    featureFlagAttrs['feature_flag.result.value'] = serializedRaw;
  } else if (typeof ld.variationKey === 'string' && ld.variationKey !== '') {
    featureFlagAttrs['feature_flag.result.value'] = JSON.stringify(ld.variationKey);
  }

  const identity = contextIdentityFromLdContext(variables?.ldContext);
  if (identity) {
    featureFlagAttrs['feature_flag.context.id'] = identity.canonical;
    featureFlagAttrs['feature_flag.contextKeys'] = compactContextKeysJson(identity.keys);
    for (const [kind, key] of Object.entries(identity.keys)) {
      span.setAttribute(`context.contextKeys.${kind}`, key);
    }
  }

  if (!(variables as Record<symbol, unknown> | undefined)?.[NO_FEATURE_FLAG_EVENT_KEY]) {
    span.addEvent('feature_flag', featureFlagAttrs);
  }
}

/**
 * When only an agent handler is available for a messages-mode config, collapse
 * all messages into a single `instructions` string so the agent handler receives
 * a well-formed prompt without requiring a separate messages client to be
 * registered. The original config is returned unchanged when `instructions` is
 * already present or there are no messages.
 */
export function collapseMessagesToInstructions(config: AiConfigRep): AiConfigRep {
  const messages: Array<{ role: string; content: string }> = config.messages ?? [];
  if (!messages.length || config.instructions) return config;
  const instructions = messages.map((m) => m.content).join('\n\n');
  return { ...config, instructions, messages: [] };
}

/**
 * Checks a handler factory's `maxRetries` option and returns it unchanged.
 *
 * `undefined` means the option was not given, so the vendor default applies. Any other value must
 * be a non-negative integer; `0` is a valid count. `null` is refused rather than treated as unset,
 * and so are `true`, `'3'`, `1.5`, `NaN` and `Infinity`: the provider clients accept most of these
 * silently. Factories call this at construction, so a bad value fails when the handler is built
 * rather than on its first call.
 *
 * Throws `TypeError` for a value that is not an integer and `RangeError` for a negative one. Both
 * messages name the option.
 *
 * @internal Exported for the LaunchDarkly handler packages; applications should not call it.
 */
export function validateMaxRetries(maxRetries: number | undefined): number | undefined {
  if (maxRetries === undefined) return undefined;
  if (typeof maxRetries !== 'number' || !Number.isInteger(maxRetries)) {
    const got = typeof maxRetries === 'number' ? String(maxRetries) : maxRetries === null ? 'null' : typeof maxRetries;
    throw new TypeError(`maxRetries must be a non-negative integer or undefined, got ${got}`);
  }
  if (maxRetries < 0) throw new RangeError(`maxRetries must be non-negative, got ${maxRetries}`);
  return maxRetries;
}

/** @internal The response `config().invoke()` returns and grades, shared with shadow requests. */
export function resolveOutputFormatResponse(
  rawResponse: unknown,
  outputFormat: Record<string, unknown> | undefined,
): unknown {
  if (!outputFormat) return rawResponse ?? '';
  if (typeof rawResponse !== 'string') return rawResponse;
  const parsed = parseJSONWithPossibleFences(rawResponse);
  // Best-effort: if the model returns unparseable output (e.g. an agent's mid-loop text),
  // return the raw string rather than throwing. Callers cannot guarantee structured output
  // on every turn.
  return parsed ?? rawResponse;
}

/**
 * Parses a JSON string that may be wrapped in markdown code fences (```json or ```).
 * Also handles text with preamble before the fence block.
 * Returns null if the text cannot be parsed as valid JSON.
 */
export function parseJSONWithPossibleFences<T>(rawText: string): T | null {
  const trimmed = rawText.trim();

  try {
    return JSON.parse(trimmed);
  } catch {
    // not bare JSON — fall through
  }

  // Strip leading/trailing fences (text starts with the fence)
  const strippedLeading = trimmed
    .replace(/^```json\r?\n/, '')
    .replace(/^```\r?\n/, '')
    .replace(/\r?\n```$/, '')
    .trim();

  try {
    return JSON.parse(strippedLeading);
  } catch {
    // not a fence-wrapped block — fall through
  }

  // Find a code fence block anywhere in the text (preamble before the fence)
  const fenceMatch = trimmed.match(/```(?:json)?\r?\n([\s\S]*?)\r?\n```/);
  if (fenceMatch) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch {
      // fence block content is not valid JSON — fall through
    }
  }

  return null;
}

/**
 * Returns `parameters` unchanged when it is a usable object, `{}` otherwise.
 *
 * `model.parameters` is optional on `AiConfigRep`, and a config's own `model` field is technically
 * reachable as `unknown` at handler call sites, so both must be checked before the bag is read.
 * This only guards the shape: every handler then narrows the result to its own allowlist with
 * `pickForwardedModelParameters`, because `model.parameters` comes from the AI Config and must
 * never be able to set credentials, endpoints, headers or host-process settings.
 */
export function normalizeModelParameters(parameters: unknown): Record<string, unknown> {
  return parameters && typeof parameters === 'object' ? (parameters as Record<string, unknown>) : {};
}

/**
 * Picks the subset of `parameters` whose keys appear in `keys`, unchanged otherwise: a config that
 * sets nothing in `keys` produces `{}`, so the provider call sees exactly what it always has.
 *
 * Every handler forwards `model.parameters` through this, against an explicit per-handler
 * allowlist kept next to the call it maps onto (checked at compile time against the provider or
 * framework SDK's own option types where the SDK exports them). Unknown keys are dropped. The rule
 * for those lists: model and run settings only. Credentials, base URLs and other endpoint or
 * connection settings, timeouts and retries, request header, body and query overrides, remote
 * tool servers, and host-process settings are never on one, in any spelling.
 */
export function pickForwardedModelParameters<K extends string>(
  parameters: Record<string, unknown> | undefined,
  keys: ReadonlyArray<K>,
): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  if (!parameters) return picked;
  for (const key of keys) {
    if (parameters[key] !== undefined) picked[key] = parameters[key];
  }
  return picked;
}

/**
 * Converts one snake_case key to camelCase, or returns `undefined` when the key should pass
 * through unchanged: a key with no underscore (already camelCase, or a single word like
 * `temperature`), or one with a leading, trailing, or doubled underscore, where guessing the
 * intended split would be wrong more often than leaving it alone.
 */
function camelizeKey(key: string): string | undefined {
  if (!key.includes('_')) return undefined;
  const parts = key.split('_');
  if (parts.some((part) => part.length === 0)) return undefined;
  return (
    parts[0] +
    parts
      .slice(1)
      .map((part) => part[0].toUpperCase() + part.slice(1))
      .join('')
  );
}

/**
 * Converts the TOP-LEVEL keys of a `model.parameters` bag from snake_case (the LaunchDarkly UI's
 * convention, and the wire name every provider SDK expects) to camelCase, for the handlers whose
 * underlying framework, as opposed to a raw provider client, only reads camelCase option names:
 * `max_turns` becomes `maxTurns`, `top_p` becomes `topP`. Callers narrow the result to their
 * allowlist afterwards, so camelizing never makes a key forwardable by itself.
 *
 * Only top-level keys convert. A nested value such as `thinking: { budget_tokens: 1024 }` is
 * copied through untouched; a handler whose SDK reads a nested camelCase shape rebuilds that value
 * itself.
 *
 * When a bag sets both spellings of one key (`max_turns` and `maxTurns`), the snake_case one
 * wins — it is the convention the UI writes, so it is treated as authoritative — deterministically
 * regardless of which key came first in the object.
 *
 * Returns a new object; never mutates the input.
 */
export function camelizeModelParameters(parameters: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const converted: Array<[string, unknown]> = [];
  for (const [key, value] of Object.entries(parameters)) {
    const camelKey = camelizeKey(key);
    if (camelKey === undefined) {
      result[key] = value;
    } else {
      converted.push([camelKey, value]);
    }
  }
  // Applied after every unconverted key, so a snake_case key always overwrites a colliding
  // camelCase key regardless of iteration order.
  for (const [camelKey, value] of converted) {
    result[camelKey] = value;
  }
  return result;
}

/**
 * Returns a copy of `trackData` without `modelKey` / `modelVersion`. Used when
 * overlaying a judge's `trackData` on its parent's so a judge without a pinned
 * model config does not inherit the parent's model identity.
 */
export const omitModelStamps = <T extends { modelKey?: string; modelVersion?: number }>(
  trackData: T,
): Omit<T, 'modelKey' | 'modelVersion'> => {
  const { modelKey: _modelKey, modelVersion: _modelVersion, ...rest } = trackData;
  return rest;
};

const warnedNativeTools = new Set<string>();

/**
 * Whether a handler may send `handler` to the model as a function tool. A `NativeTool`,
 * or the tracking stub `wrapToolHandlers` makes from one, is a provider built-in, never a
 * function tool: a handler with no built-in for it skips it, warning once per tool key.
 */
export function isFunctionTool(name: string, handler: unknown): handler is ToolHandlerFn {
  if (handler instanceof NativeTool || (typeof handler === 'function' && NATIVE_TOOL_KEY in handler)) {
    if (!warnedNativeTools.has(name)) {
      warnedNativeTools.add(name);
      // biome-ignore lint/suspicious/noConsole: this package has no logger abstraction; a skipped tool must be visible
      console.warn(`[LaunchDarkly] Skipping native tool "${name}": this handler has no built-in tool for it.`);
    }
    return false;
  }
  return typeof handler === 'function';
}
