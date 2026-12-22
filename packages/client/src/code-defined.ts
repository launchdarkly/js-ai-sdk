/**
 * Code-defined prompts and agents: the app keeps its prompt or agent in code and passes it through
 * a `resolve` call, which evaluates the AI Config for the request and returns what to run. The
 * app's own framework runs it, and this module tracks each run as `config().invoke()` would.
 *
 * Core holds what every form shares: the evaluation, the linked-variation decision, the fallback
 * rules and their logging, and the per-run bookkeeping (events, the `invoke_agent` root span,
 * judges, shadows and the end-of-run fallback). Each framework package attaches its own hooks and
 * child spans through {@link resolveCodeDefinedInternal}.
 */
import { type Context, context as otelContext, type Span, SpanStatusCode, trace } from '@opentelemetry/api';
import { type SpanMessage, setInputContentAttributes, setOutputContentAttributes } from './content.js';
import { failureErrorType, markSpanFailed } from './errors.js';
import { buildJudgeTasksInternal, runJudges } from './judges.js';
import { fetchVariation, getClient, parseVariation } from './lifecycle.js';
import { effectiveCaptureContent, noteAiInvocation } from './sdk-options.js';
import {
  assertShadowTimeout,
  DEFAULT_SHADOW_TIMEOUT_SECONDS,
  prepareShadowTasks,
  type ShadowEvaluation,
  startShadow,
} from './shadow-requests.js';
import { registerShutdownHook } from './shutdown-hooks.js';
import { makeRunTrackData } from './tracking.js';
import { renderTrajectory, TrajectoryRecorder } from './trajectory.js';
import type {
  AiConfigRep,
  ConfigMessage,
  JudgeTask,
  LDContext,
  Message,
  ProviderHandler,
  ShadowTask,
  TrackData,
  VariationMeta,
} from './types.js';
import {
  parseTemplate,
  type SpanUsage,
  setLdSpanAttributes,
  setModelIdentityAttributes,
  setUsageSpanAttributes,
} from './utils.js';

/**
 * Where the value a `resolve` call returned came from: `linked`, the code's own content under its
 * linked variation; `variation`, another variation mapped onto a copy; `fallback`, the code's own
 * object, untracked, because LaunchDarkly served nothing the code can run.
 */
export type ResolvedSource = 'linked' | 'variation' | 'fallback';

/**
 * The options every `resolve` call takes: `resolvePrompt` here, and `resolveOpenAIAgent`,
 * `resolveClaudeAgentOptions` and `resolveLangChainPrompt` in the framework packages.
 */
export interface ResolveOptions {
  /** The AI Config key. */
  key: string;
  /** The LaunchDarkly context the AI Config is evaluated for. */
  context: LDContext;
  /**
   * The key of the variation this code defines, which `ldcli sync prompts link` publishes. When
   * LaunchDarkly serves it, the code's own content runs unchanged. Required; an empty value rejects.
   */
  linkedVariation: string;
  /** Render the template of a served variation that is not the linked one. `ldContext` is added. */
  variables?: Record<string, unknown>;
  /** Handlers that judges and shadows may run on. A framework package always adds its own. */
  handlers?: ProviderHandler[];
  /** Hand each judge to `onJudgeTask` instead of running it. Requires `onJudgeTask`. */
  skipJudges?: boolean;
  /** Receives each sampled judge with `skipJudges`. Must only enqueue it, for `runJudge`. */
  onJudgeTask?: (task: JudgeTask) => void;
  /**
   * Hand each shadow to `onShadowTask` instead of running it. Requires `onShadowTask`, and, for the
   * prompt form, which has no handler of its own, `handlers` to run the tasks with.
   */
  skipShadows?: boolean;
  /** Receives each sampled shadow with `skipShadows`. Must only enqueue it, for `runShadow`. */
  onShadowTask?: (task: ShadowTask) => void;
  /** How long each shadow may run, in seconds. Default 30. */
  shadowTimeoutSeconds?: number;
  /** Capture prompt and completion content on spans. Defaults to the process setting (`configure()`). */
  captureContent?: boolean;
  /**
   * How long a run may go without reporting anything, in seconds, before it is ended as a failure
   * (`error.type` `run_unfinished`). Default 600. It counts from the run's last signal (a model
   * turn, a tool call or its result), not from its start, so a long run that keeps reporting stays
   * open. A run whose failure the SDK observes is ended at once, so this only bounds a run that
   * stops reporting anything. The prompt and LangChain forms accept it and ignore it: their runs
   * end exactly when the app's call, or the root chain, settles.
   */
  runTimeoutSeconds?: number;
}

/** @internal The default `runTimeoutSeconds`. */
export const DEFAULT_RUN_TIMEOUT_SECONDS = 600;
/** The longest timer JavaScript can set, 2^31 - 1 ms, in seconds. */
const MAX_TIMEOUT_SECONDS = (2 ** 31 - 1) / 1000;

function assertSeconds(name: string, value: number): void {
  if (!(typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_TIMEOUT_SECONDS)) {
    throw new RangeError(
      `${name} must be a finite number of seconds greater than 0 and at most ${MAX_TIMEOUT_SECONDS}`,
    );
  }
}

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * Process-wide state on a `globalThis` slot, so a second copy of this package (dual ESM/CJS, or a
 * framework package bundling its own) logs a condition once too and its shutdown ends the same runs.
 */
type CodeDefinedState = {
  logged: Set<string>;
  openRuns: Set<{ unfinished(): Promise<void> }>;
  background: Set<Promise<unknown>>;
  /** Bumped by `shutdown()`, so judges and shadows still waiting to start never start after it. */
  shutdownGeneration: number;
  /** Releases the judges and shadows held until a framework's runner returns, for `beforeExit`. */
  held: Set<() => void>;
  /** Set when `beforeExit` started held work, so the next `beforeExit` flushes what it recorded. */
  flushAtExit?: boolean;
};
const STATE_KEY = Symbol.for('@launchdarkly/ai-server:code-defined');
function shared(): CodeDefinedState {
  // biome-ignore lint/suspicious/noExplicitAny: symbol-keyed property on globalThis has no typed accessor
  const g = globalThis as any;
  g[STATE_KEY] ??= {
    logged: new Set(),
    openRuns: new Set(),
    background: new Set(),
    shutdownGeneration: 0,
    held: new Set(),
  };
  // A copy loaded before these existed left the slot without them.
  g[STATE_KEY].shutdownGeneration ??= 0;
  g[STATE_KEY].held ??= new Set();
  return g[STATE_KEY];
}

const { logged } = shared();

/** Logs once per process per `id`, so a condition that holds on every request is reported once. */
export function logOnce(level: LogLevel, id: string, message: string, err?: unknown): void {
  if (logged.has(id)) return;
  logged.add(id);
  const text = `[LaunchDarkly] ${message}`;
  const args = err === undefined ? [text] : [text, err];
  // biome-ignore lint/suspicious/noConsole: this package has no logger abstraction; each condition is logged once
  console[level](...args);
}

/** @internal Clears the once-per-process log state. */
export function resetCodeDefinedForTesting(): void {
  logged.clear();
}

/** The served variation the code was resolved against. */
type Served = {
  config: AiConfigRep;
  meta: VariationMeta;
  value: unknown;
  shadowConfiguration?: unknown;
  reason?: unknown;
};

type Evaluation =
  | { kind: 'served'; served: Served }
  | { kind: 'off' | 'missing' | 'unreachable' | 'invalid'; detail: string; err?: unknown };

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/**
 * Evaluates the AI Config once, with its reason, and classifies what came back. Never throws:
 * every LaunchDarkly condition is a kind the caller falls back on.
 */
async function evaluate(key: string, context: LDContext): Promise<Evaluation> {
  // Identity, not equality, tells a client that returned the default apart from a served value.
  const missing = { enabled: false };
  let detail: { value: unknown; reason?: unknown };
  try {
    detail = await fetchVariation(key, context, { withReason: true, defaultValue: missing });
  } catch (err) {
    return { kind: 'unreachable', detail: 'the LaunchDarkly client is not available', err };
  }
  const reason = asRecord(detail.reason);
  if (reason?.kind === 'ERROR') {
    const errorKind = String(reason.errorKind ?? '');
    if (errorKind === 'CLIENT_NOT_READY') return { kind: 'unreachable', detail: 'the client is not ready' };
    if (errorKind === 'FLAG_NOT_FOUND') return { kind: 'missing', detail: 'no AI Config has this key' };
    return { kind: 'invalid', detail: `the evaluation failed (${errorKind || 'unknown error'})` };
  }
  if (detail.value === missing) return { kind: 'missing', detail: 'the client returned the default value' };
  const raw = asRecord(detail.value);
  if (!raw) return { kind: 'invalid', detail: 'the variation is not an object' };
  const { shadowConfiguration, ...variation } = raw;
  if (asRecord(variation._ldMeta)?.enabled !== true) return { kind: 'off', detail: 'the AI Config is turned off' };
  try {
    return { kind: 'served', served: { ...parseServed(key, variation), shadowConfiguration, reason } };
  } catch (err) {
    return { kind: 'invalid', detail: err instanceof Error ? err.message : String(err) };
  }
}

/** Whether a variation defines no prompt: no instructions, and no messages or an empty list. */
const definesNoPrompt = (variation: Record<string, unknown>): boolean =>
  variation.instructions == null &&
  (variation.messages == null || (Array.isArray(variation.messages) && variation.messages.length === 0));

/**
 * Parses the served variation. One that defines neither instructions nor messages (a
 * classifiers-only variation, for example) is valid for a code-defined run: the code's prompt runs,
 * tracked under that variation. The schema `config()` shares requires one of the two, so such a
 * variation is checked against everything else with empty instructions lent, which are then taken
 * back. A variation invalid for any other reason still throws.
 */
function parseServed(key: string, variation: Record<string, unknown>): ReturnType<typeof parseVariation> {
  if (!definesNoPrompt(variation)) return parseVariation(key, variation);
  const { messages: _messages, ...rest } = variation;
  const parsed = parseVariation(key, { ...rest, instructions: '' });
  const { instructions: _lent, messages: _none, ...config } = parsed.config;
  return { ...parsed, config: config as typeof parsed.config, value: variation };
}

const FALLBACK_LOG: Record<Exclude<Evaluation['kind'], 'served'>, LogLevel> = {
  off: 'info',
  missing: 'warn',
  unreachable: 'warn',
  invalid: 'warn',
};

/** The variation's prompt as one instruction string: `instructions`, or its system messages joined with `\n`. */
function systemText(config: Pick<AiConfigRep, 'instructions' | 'messages'>): string | undefined {
  if (config.instructions) return config.instructions;
  const system = (config.messages ?? []).filter((m) => m.role === 'system');
  return system.length > 0 ? system.map((m) => m.content).join('\n') : undefined;
}

/** The arguments the internal entry point takes from a framework package. */
export type CodeDefinedArgs = {
  options: ResolveOptions;
  /** The tracer that names the `invoke_agent` root. */
  tracerName: string;
  /** `gen_ai.provider.name` for the root, from the served config. */
  providerName: (config: AiConfigRep) => string;
  /** The package's own handler, which judges and shadows may use. The prompt form has none. */
  ownHandler?: ProviderHandler;
  /** The code's prompt text, for the drift signal. `undefined` when it is dynamic (a callable). */
  codePrompt?: string;
  /** The code's model name, for the drift signal, and the model a linked run reports. */
  codeModel?: string;
  /** The code's provider name, which a linked run reports. The config's when absent. */
  codeProvider?: string;
};

/** How a run starts. Every field is optional: a framework may report its input later. */
export type CodeRunStart = {
  /** The span the root starts under. Defaults to the active context. */
  parentContext?: Context;
  userInput?: string;
  history?: Message[];
  systemInstructions?: string;
  /** The opening conversation, for `gen_ai.input.messages` on the root. */
  inputMessages?: SpanMessage[];
  /** Tool keys the run was offered, for its judges' trajectory. */
  availableTools?: string[];
  /**
   * The framework reports every end of this run itself (a call the SDK awaits, a root chain's end
   * or error), so `runTimeoutSeconds` arms no timer: a long call in flight is never ended as
   * `run_unfinished`, and its success is never dropped. Release, `shutdown()` and process exit still
   * end a run that never settles.
   */
  endsExactly?: boolean;
};

/** One run of a code-defined agent: one `runId`, one root span, one set of events. */
export type CodeRun = {
  readonly runId: string;
  readonly trackData: TrackData;
  /** The root span's context, for the package's `chat` and `execute_tool` children. */
  readonly context: Context;
  readonly captureContent: boolean;
  readonly ended: boolean;
  /** Records that the framework reported something, for the fallback's duration. */
  touch(): void;
  /** Sets or replaces the run's input, for its judges and shadows. */
  setInput(input: { userInput?: string; history?: Message[] }): void;
  /** Tracks `$ld:ai:tool_call` for `key` and records the call for judges. Returns the settle function. */
  toolCall(key: string, args?: unknown): (outcome: { result?: unknown; error?: unknown }) => void;
  /** Adds one model turn's usage to the run total. */
  addUsage(usage: Partial<SpanUsage>): void;
  /** Replaces the run total, when the framework reports one. */
  setUsage(usage: Partial<SpanUsage>): void;
  /**
   * Called once if the run is ended by the fallback, so the package can end its open child spans
   * and report the usage it can still read. A cleanup that returns a promise is awaited, for at most
   * {@link UNFINISHED_CLEANUP_MS}, before the run's events are sent. It is also called when the
   * run fails. `type` is the run's `error.type` (`run_unfinished`, `cancelled`, or the error's class),
   * so a cleanup labels the child spans it ends the same way.
   */
  onUnfinished(cleanup: (error: Error, type: string) => void | Promise<void>): void;
  /**
   * Ends the run as a success with its final output, and starts its judges and shadows. With
   * `outputKnown: false` the output could not be read, so the judges are skipped.
   */
  succeed(output: unknown, options?: { outputKnown?: boolean }): void;
  /**
   * Holds the run's judges and shadows until {@link releaseAfterSuccess}, for a framework whose run
   * can end before its runner returns to the app (an OpenAI Agents handoff away from the copy). With
   * `bounded`, for a runner that gives no return signal, the hold also ends after
   * `runTimeoutSeconds`; otherwise it lasts until the release, `shutdown()` or process exit. Call it
   * before {@link succeed}.
   */
  holdAfterSuccess(options?: { bounded?: boolean }): void;
  /** Lets the held judges and shadows start: the framework's runner is returning to the app. */
  releaseAfterSuccess(): void;
  /**
   * Says the framework has seen the run end and is reading its last signals, such as a response
   * the CLI writes after its `Stop` hook. A fallback that fires first (`shutdown()`, `beforeExit`,
   * the timeout) waits for `done`, for at most {@link UNFINISHED_CLEANUP_MS}, so a run that ended is
   * not reported unfinished. If `done` has not ended the run by then, `settle` is called to end it
   * with what the framework has read so far, and only a run still open after that is ended as
   * `run_unfinished`. Every fallback that fires during the wait shares it. It disarms the
   * `runTimeoutSeconds` timer: the framework bounds its own read.
   */
  ending(done: Promise<unknown>, settle?: () => void): void;
  /**
   * Ends the run as a failure, at once. `error.type` on the root is `type` when given, `cancelled`
   * with `cancelled: true`, and otherwise the error's class name (see `failureErrorType`).
   */
  fail(error: unknown, options?: { type?: string; cancelled?: boolean }): void;
};

/** What the internal entry point returns. `source` is `fallback` when nothing is tracked. */
export type CodeResolution = {
  readonly source: ResolvedSource;
  readonly config?: AiConfigRep;
  readonly meta?: VariationMeta;
  readonly variationKey?: string;
  readonly captureContent: boolean;
  /** The linked variation is served, and its prompt or model differs from the code's. */
  readonly drift: boolean;
  /**
   * The served variation's prompt as one instruction string, rendered. Drops non-system messages
   * with a warning. `undefined` when it gives the string no prompt (empty or missing instructions
   * and no system messages): the code's prompt then runs.
   */
  instructions(): string | undefined;
  /** The served variation's prompt as messages, rendered. */
  messages(): ConfigMessage[] | undefined;
  /** Logs once that this variation cannot run on the code's object; the caller returns the code's own object. */
  cannotRun(reason: string): void;
  /** Logs once that the SDK failed while mapping or attaching; the caller returns the code's own object. */
  failed(err: unknown): void;
  /** Logs a warning once per config key and `id`. */
  warnOnce(id: string, message: string): void;
  /** Ends this resolution's open runs as failures once `target` (the returned copy) is garbage-collected. */
  watch(target: object): void;
  /** Starts one run. Only on a tracked resolution. */
  startRun(start?: CodeRunStart): CodeRun;
};

/** Validates the arguments every form takes. Only programming errors throw. */
export function assertResolveOptions(options: ResolveOptions): void {
  if (!options || typeof options !== 'object') throw new TypeError('resolve options must be an object');
  if (typeof options.linkedVariation !== 'string' || options.linkedVariation === '') {
    throw new TypeError('linkedVariation must be a non-empty string: the key of the variation this code defines');
  }
  if (options.skipJudges && typeof options.onJudgeTask !== 'function') {
    throw new TypeError('skipJudges requires onJudgeTask, which receives each judge task');
  }
  if (options.skipShadows && typeof options.onShadowTask !== 'function') {
    throw new TypeError('skipShadows requires onShadowTask, which receives each shadow task');
  }
  assertShadowTimeout(options.shadowTimeoutSeconds ?? DEFAULT_SHADOW_TIMEOUT_SECONDS);
  assertSeconds('runTimeoutSeconds', options.runTimeoutSeconds ?? DEFAULT_RUN_TIMEOUT_SECONDS);
}

/**
 * How long the fallback waits for a package's cleanup, such as reading the usage a Claude run
 * wrote to its transcript, before it ends the run anyway. Bounded so a fallback never hangs.
 */
export const UNFINISHED_CLEANUP_MS = 2000;

/** Ends a run through the fallback. Resolves once its events are tracked. */
type RunState = { unfinished(): Promise<void> };

/** Runs that have started and not ended, for `shutdown()`, and background judges and shadows, held until they settle. */
const processState = shared();
const { openRuns, background } = processState;

// Returns the runs' ends, which shutdown() awaits before it flushes the client.
registerShutdownHook('Code-defined runs', () => {
  processState.shutdownGeneration++;
  processState.held.clear();
  background.clear();
  const ends = [...openRuns].map((run) => run.unfinished());
  return Promise.allSettled(ends).then(() => undefined);
});

/**
 * Ends the open runs when the process is about to exit with nothing left to do, and flushes their
 * events, so a run the app never finished is not lost. Node emits `beforeExit` only when the event
 * loop is empty, which the unref'd run timers allow; the flush schedules new work, so the process
 * exits once it is sent. Registered once per process, on the first run.
 */
function watchProcessExit(): void {
  const g = globalThis as { process?: { once?: (event: string, listener: () => void) => unknown } };
  // biome-ignore lint/suspicious/noExplicitAny: symbol-keyed property on globalThis has no typed accessor
  const slot = globalThis as any;
  const key = Symbol.for('@launchdarkly/ai-server:code-defined:beforeExit');
  if (slot[key] || typeof g.process?.once !== 'function') return;
  slot[key] = true;
  const flush = () => {
    try {
      return Promise.resolve(getClient().flush()).catch(() => {});
    } catch {
      // No client: nothing to flush.
      return undefined;
    }
  };
  const onBeforeExit = () => {
    slot[key] = false;
    // Nothing is left running, so a framework's runner has returned: held judges and shadows start
    // now, and their work keeps the process alive. Once it settles the client is flushed, and the
    // exit is watched again, so the events of shadows still running are flushed at the next one.
    const held = [...processState.held];
    for (const release of held) release();
    if (held.length > 0) {
      processState.flushAtExit = true;
      void Promise.allSettled([...background]).then(() => {
        watchProcessExit();
        return flush();
      });
    } else if (processState.flushAtExit) {
      processState.flushAtExit = false;
      void flush();
    }
    if (openRuns.size === 0) return;
    // The pending ends keep the event loop alive until they settle; then the client is flushed.
    void Promise.allSettled([...openRuns].map((run) => run.unfinished())).then(flush);
  };
  g.process.once('beforeExit', onBeforeExit);
}

const finalizer =
  typeof FinalizationRegistry === 'function'
    ? new FinalizationRegistry<Set<RunState>>((runs) => {
        for (const run of [...runs]) void run.unfinished();
      })
    : undefined;

/** @internal Resolves once no background judge or shadow of a code-defined run is pending. */
export async function waitForCodeRunsForTesting(): Promise<void> {
  while (background.size > 0) {
    await Promise.allSettled(background);
  }
}

function hold(promise: Promise<unknown>): void {
  const held = promise.catch((err) => {
    // biome-ignore lint/suspicious/noConsole: background work must never surface as an unhandled rejection
    console.warn('[LaunchDarkly] A judge or shadow of a code-defined run failed.', err);
  });
  background.add(held);
  void held.finally(() => background.delete(held));
}

/** Runs `fn`, and logs instead of throwing: tracking never fails the app's run. */
function safely(what: string, fn: () => void): void {
  try {
    fn();
  } catch (err) {
    // biome-ignore lint/suspicious/noConsole: tracking is best effort; say what failed
    console.warn(`[LaunchDarkly] Tracking a code-defined run failed (${what}).`, err);
  }
}

const asError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)));

const outputText = (output: unknown): string =>
  typeof output === 'string' ? output : output === undefined || output === null ? '' : JSON.stringify(output);

/**
 * The internal entry point the framework packages use: evaluates the AI Config, decides what runs,
 * logs a fallback once, and hands back what the package needs to map its object and track its runs.
 * Rejects only for invalid options. Reports no usage: each helper reports its own.
 *
 * @internal Exported for the LaunchDarkly framework packages; applications call `resolvePrompt` or
 * a package's `resolve` function.
 */
export async function resolveCodeDefinedInternal(args: CodeDefinedArgs): Promise<CodeResolution> {
  const { options } = args;
  assertResolveOptions(options);
  // A deferred shadow handed to an app with nothing to run it on would never complete. A framework
  // package's own handler can run it, so only a form with none (the prompt form) needs `handlers`.
  if (options.skipShadows && !options.handlers?.length && !args.ownHandler) {
    throw new TypeError('skipShadows requires handlers, which runShadow runs each shadow task with');
  }
  const { key } = options;
  const captureContent = effectiveCaptureContent(options.captureContent);
  const runs = new Set<RunState>();

  const base = {
    captureContent,
    cannotRun() {},
    failed(err: unknown) {
      logOnce('error', `${key}\0sdk-error`, `Running the code's own "${key}": the SDK failed to apply it.`, err);
    },
    warnOnce(id: string, message: string) {
      logOnce('warn', `${key}\0${id}`, message);
    },
    watch(target: object) {
      finalizer?.register(target, runs);
    },
  };

  const fallback = (): CodeResolution => ({
    ...base,
    source: 'fallback',
    drift: false,
    instructions: () => undefined,
    messages: () => undefined,
    startRun() {
      throw new Error('A fallback resolution tracks no runs');
    },
  });

  let evaluation: Evaluation;
  try {
    evaluation = await evaluate(key, options.context);
  } catch (err) {
    base.failed(err);
    return fallback();
  }
  if (evaluation.kind !== 'served') {
    const level = FALLBACK_LOG[evaluation.kind];
    logOnce(
      level,
      `${key}\0${evaluation.kind}`,
      `Running the code's own "${key}": ${evaluation.detail}.`,
      evaluation.err,
    );
    return fallback();
  }

  const { served } = evaluation;
  const variationKey = served.meta.variationKey ?? '';
  // Ownership is read on every evaluation. Only an explicit `false` hands the linked variation to
  // LaunchDarkly: absent or not a boolean is code-owned, which is what every older payload means.
  const isLinkedKey = variationKey === options.linkedVariation;
  const detached = isLinkedKey && (served.meta as { managedInCode?: unknown }).managedInCode === false;
  const linked = isLinkedKey && !detached;
  if (detached) {
    logOnce(
      'info',
      `${key}\0detached\0${variationKey}\0${served.meta.version ?? ''}`,
      `Variation "${variationKey}" of "${key}" is owned by LaunchDarkly, not the code linked to it. LaunchDarkly's content runs.`,
    );
  }
  const renderVariables = { ...options.variables, ldContext: { ...options.context } };
  const render = (text: string) => parseTemplate(text, renderVariables);

  let drift = false;
  if (linked) {
    const servedPrompt = systemText(served.config)?.trimEnd();
    const promptDiffers = args.codePrompt !== undefined && args.codePrompt.trimEnd() !== (servedPrompt ?? '');
    const modelDiffers =
      args.codeModel !== undefined && args.codeModel !== '' && args.codeModel !== served.config.model.name;
    drift = promptDiffers || modelDiffers;
    if (drift) {
      logOnce(
        'info',
        `${key}\0drift\0${variationKey}\0${served.meta.version ?? ''}`,
        `The code linked to "${key}" variation "${variationKey}" differs from LaunchDarkly's copy. The code's runs; sync it with ldcli.`,
      );
    }
  }

  const resolution: CodeResolution = {
    ...base,
    source: linked ? 'linked' : 'variation',
    config: served.config,
    meta: served.meta,
    variationKey,
    drift,
    cannotRun(reason: string) {
      logOnce(
        'warn',
        `${key}\0cannot-run\0${variationKey}`,
        `Running the code's own "${key}": variation "${variationKey}" cannot run on it (${reason}).`,
      );
    },
    instructions() {
      if (served.config.instructions) return render(served.config.instructions);
      const messages = served.config.messages ?? [];
      // No instructions and no messages: the variation defines no prompt, and the code's runs.
      if (messages.length === 0) return undefined;
      if (messages.some((m) => m.role !== 'system')) {
        logOnce(
          'warn',
          `${key}\0dropped-messages\0${variationKey}`,
          `Variation "${variationKey}" of "${key}" has non-system messages, which an instruction string cannot hold. They are dropped.`,
        );
      }
      // Only system messages can become one string. With none, the variation gives the string no
      // prompt, so the code's runs.
      const text = systemText(served.config);
      return text === undefined ? undefined : render(text);
    },
    messages() {
      if (served.config.messages?.length) {
        return served.config.messages.map((m) => ({ role: m.role, content: render(m.content) }));
      }
      return served.config.instructions ? [{ role: 'system', content: render(served.config.instructions) }] : undefined;
    },
    startRun(start: CodeRunStart = {}) {
      return startRun(args, served, resolution, runs, start);
    },
  };
  return resolution;
}

function startRun(
  args: CodeDefinedArgs,
  served: Served,
  resolution: CodeResolution,
  runs: Set<RunState>,
  start: CodeRunStart,
): CodeRun {
  const { options } = args;
  const { key, context: userContext } = options;
  const captureContent = resolution.captureContent;
  // A linked run runs the code's model, so its events and root name that model, not the
  // variation's. When the two differ, the variation's model stamps would credit the wrong model.
  const linked = resolution.source === 'linked';
  const codeModel = linked && args.codeModel ? args.codeModel : undefined;
  const codeProvider = linked && args.codeProvider ? args.codeProvider : undefined;
  const runConfig: AiConfigRep = {
    ...served.config,
    model: { ...served.config.model, ...(codeModel !== undefined && { name: codeModel }) },
    ...(codeProvider !== undefined && { provider: { ...served.config.provider, name: codeProvider } }),
  };
  const modelName = runConfig.model.name;
  // `resolveSource` marks the run's events as the code-defined path's, `linked` or `variation`, so
  // they can be told apart from a config() run's. A fallback run is never tracked, so it never gets
  // here. It stays off the public TrackData type: the events carry it, nothing reads it back.
  const trackData: TrackData & { resolveSource: 'linked' | 'variation' } = {
    ...makeRunTrackData({ configKey: key, config: runConfig, meta: served.meta }),
    resolveSource: linked ? 'linked' : 'variation',
  };
  if (modelName !== served.config.model.name) {
    delete trackData.modelKey;
    delete trackData.modelVersion;
  }
  const parent = start.parentContext ?? otelContext.active();
  const span: Span = trace.getTracer(args.tracerName).startSpan('invoke_agent', undefined, parent);
  const rootContext = trace.setSpan(parent, span);
  const startedAt = Date.now();
  let lastSignalAt = startedAt;
  let ended = false;
  // Set by holdAfterSuccess: the judges and shadows wait for releaseAfterSuccess, and, when
  // `bounded`, for at most runTimeoutSeconds.
  let afterRun: { promise: Promise<void>; release: () => void; bounded: boolean } | undefined;
  let input: { userInput?: string; history?: Message[] } = { userInput: start.userInput, history: start.history };
  const usage: SpanUsage = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
  const recorder = new TrajectoryRecorder();
  if (start.availableTools) recorder.available.push(...start.availableTools);
  const cleanups: Array<(error: Error, type: string) => void | Promise<void>> = [];

  // The run's events go to the client it started on, so a fallback that ends it after shutdown()
  // has released the client still sends them before that client is flushed.
  let ldClient: ReturnType<typeof getClient> | undefined;
  try {
    ldClient = getClient();
  } catch {
    ldClient = undefined;
  }
  const track = (eventKey: string, value: number, data: TrackData = trackData) =>
    safely(eventKey, () => (ldClient ?? getClient()).track(eventKey, userContext, data, value));

  safely('root span', () => {
    noteAiInvocation();
    span.setAttribute('gen_ai.operation.name', 'invoke_agent');
    setModelIdentityAttributes(span, args.providerName(runConfig), modelName);
    setLdSpanAttributes(span, {
      __ld: trackData,
      ldContext: userContext,
      ...(captureContent && { __ldValue: served.value }),
    });
    // Never gated by content capture: it says the prompts differ, not what they say.
    if (resolution.drift) span.setAttribute('launchdarkly.code.drift', true);
    const messages =
      start.inputMessages ??
      (start.userInput !== undefined ? [{ role: 'user', parts: [{ type: 'text', content: start.userInput }] }] : []);
    setInputContentAttributes(span, captureContent, {
      systemInstructions: start.systemInstructions,
      messages: messages as SpanMessage[],
    });
  });

  // `runTimeoutSeconds` counts from the run's last signal, not its start: a run that keeps
  // reporting stays open, and only one that stops reporting is ended as `run_unfinished`. A run
  // whose framework reports its end exactly arms no timer.
  const timeoutMs = (options.runTimeoutSeconds ?? DEFAULT_RUN_TIMEOUT_SECONDS) * 1000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const scheduleTimeout = (delayMs: number) => {
    timer = setTimeout(() => {
      const idleMs = Date.now() - lastSignalAt;
      if (idleMs >= timeoutMs) void state.unfinished();
      else scheduleTimeout(timeoutMs - idleMs);
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
  };
  if (!start.endsExactly) scheduleTimeout(timeoutMs);

  const finish = (): boolean => {
    if (ended) return false;
    ended = true;
    clearTimeout(timer);
    openRuns.delete(state);
    runs.delete(state);
    return true;
  };

  const trackTokens = () => {
    const total = usage.input + usage.output;
    if (total > 0) track('$ld:ai:tokens:total', total);
    if (usage.input > 0) track('$ld:ai:tokens:input', usage.input);
    if (usage.output > 0) track('$ld:ai:tokens:output', usage.output);
  };

  const endFailed = (error: unknown, type: string, durationMs: number) => {
    track('$ld:ai:duration:total', durationMs);
    track('$ld:ai:generation:error', 1);
    // The tokens a failed or cancelled run spent before it ended were billed, so they are tracked
    // as on a success, once, and skipped when 0. The root carries them too.
    trackTokens();
    safely('root span', () => {
      setUsageSpanAttributes(span, usage);
      markSpanFailed(span, error, type);
      span.end();
    });
  };

  // Set by ending(): the framework is ending the run, and the fallback waits for it first. `wait`
  // is shared, so a second fallback during the wait does not end the run under the first.
  let ending: { done: Promise<unknown>; settle?: () => void; wait?: Promise<void> } | undefined;

  const state: RunState = {
    unfinished() {
      if (ended) return Promise.resolve();
      if (ending) {
        const pending = ending;
        if (!pending.wait) {
          let bound: ReturnType<typeof setTimeout> | undefined;
          pending.wait = Promise.race([
            pending.done.catch(() => {}),
            new Promise((resolve) => {
              bound = setTimeout(resolve, UNFINISHED_CLEANUP_MS);
            }),
          ]).then(() => {
            clearTimeout(bound);
            // The framework saw the run end but has not finished reading it: it ends the run with
            // what it has, so a run that ended is not reported unfinished.
            if (!ended && pending.settle) safely('ending', pending.settle);
            if (ending === pending) ending = undefined;
          });
        }
        return pending.wait.then(() => state.unfinished());
      }
      if (!finish()) return Promise.resolve();
      const error = new Error('The run reported no end: it failed, or was abandoned.');
      const end = () => endFailed(error, 'run_unfinished', lastSignalAt - startedAt);
      const pending: Promise<unknown>[] = [];
      for (const cleanup of cleanups) {
        safely('child spans', () => {
          const result = cleanup(error, 'run_unfinished');
          if (result && typeof (result as Promise<void>).then === 'function') pending.push(result as Promise<void>);
        });
      }
      // Synchronous cleanups end the run at once; an async one is awaited, bounded.
      if (pending.length === 0) {
        end();
        return Promise.resolve();
      }
      let bound: ReturnType<typeof setTimeout> | undefined;
      const waited = Promise.race([
        Promise.allSettled(pending),
        new Promise((resolve) => {
          bound = setTimeout(resolve, UNFINISHED_CLEANUP_MS);
        }),
      ]);
      return waited.then(() => {
        clearTimeout(bound);
        end();
      });
    },
  };
  openRuns.add(state);
  runs.add(state);
  watchProcessExit();

  const afterSuccess = (output: string, outputKnown: boolean) => {
    const handlers = [...(options.handlers ?? []), ...(args.ownHandler ? [args.ownHandler] : [])];
    const trajectory = renderTrajectory(recorder);
    const { userInput, history } = input;
    const runJudgesStep = async () => {
      const judges = served.config.judgeConfiguration?.judges ?? [];
      if (!judges.some((j) => j.samplingRate > 0)) return;
      if (!outputKnown) {
        logOnce('debug', `${key}\0judges-no-output`, `Skipping the judges of "${key}": the response shape is unknown.`);
        return;
      }
      // runJudges needs a parent handler for its last routing step; the prompt form has none.
      const parentHandler = args.ownHandler ?? handlers[0];
      const judgeArgs = {
        config: served.config,
        userContext,
        handlers,
        userInput,
        llmResponse: output,
        baseTrackData: trackData,
        trajectory,
      };
      if (options.skipJudges) {
        // The app runs each task later with its own handlers, so none are needed to build it. With
        // no handlers, the task's handler is never read.
        const tasks = await buildJudgeTasksInternal({
          ...judgeArgs,
          handler: parentHandler as ProviderHandler,
          handlers: handlers.length > 0 ? handlers : undefined,
        });
        for (const task of tasks) safely('onJudgeTask', () => options.onJudgeTask?.(task));
        return;
      }
      if (!parentHandler) {
        logOnce('debug', `${key}\0judges-no-handlers`, `Skipping the judges of "${key}": pass handlers for them.`);
        return;
      }
      await runJudges({ ...judgeArgs, handler: parentHandler, logJudgeErrors: true });
    };
    const runShadowsStep = () => {
      // With skipShadows the app runs each task later with its own handlers, so a shadow is checked
      // for a covering handler only against the handlers it passed, never the package's own alone.
      const deferred = options.skipShadows === true;
      if ((!deferred && handlers.length === 0) || userInput === undefined) {
        logOnce(
          'debug',
          `${key}\0shadows-no-input`,
          `Skipping the shadows of "${key}": they need handlers and the run's input.`,
        );
        return;
      }
      const evaluation: ShadowEvaluation = { ...served, runId: trackData.runId };
      const tasks = prepareShadowTasks(
        key,
        evaluation,
        { userInput, context: userContext, variables: options.variables, history },
        deferred && !options.handlers?.length ? undefined : handlers,
        options.shadowTimeoutSeconds ?? DEFAULT_SHADOW_TIMEOUT_SECONDS,
      );
      for (const task of tasks) {
        if (options.skipShadows) safely('onShadowTask', () => options.onShadowTask?.(task));
        else startShadow(task, handlers);
      }
    };
    // Shadows wait for the run's judges, as for config(), and run in the caller's trace.
    const caller = otelContext.active();
    const generation = processState.shutdownGeneration;
    hold(
      (async () => {
        // A framework whose runner goes on after the run's end holds them until the runner returns.
        // Only a runner that gives no return signal is bounded, by runTimeoutSeconds.
        if (afterRun) {
          let bound: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            afterRun.promise,
            ...(afterRun.bounded
              ? [
                  new Promise<void>((resolve) => {
                    bound = setTimeout(resolve, timeoutMs);
                    (bound as { unref?: () => void }).unref?.();
                  }),
                ]
              : []),
          ]);
          clearTimeout(bound);
          afterRun.release();
        }
        // A macrotask later, so the framework hands the app its result before any judge or shadow starts.
        await new Promise((resolve) => setTimeout(resolve, 0));
        // shutdown() came first: the client they would report to is closed.
        if (generation !== processState.shutdownGeneration) return;
        await runJudgesStep();
        // Checked again: a shutdown() while the judges ran stops the shadows too.
        if (generation !== processState.shutdownGeneration) return;
        otelContext.with(caller, runShadowsStep);
      })(),
    );
  };

  return {
    runId: trackData.runId,
    trackData,
    context: rootContext,
    captureContent,
    get ended() {
      return ended;
    },
    touch() {
      lastSignalAt = Date.now();
    },
    setInput(next) {
      input = { ...input, ...next };
    },
    toolCall(toolKey, toolArgs) {
      lastSignalAt = Date.now();
      track('$ld:ai:tool_call', 1, { ...trackData, toolKey });
      try {
        return recorder.begin(toolKey, toolArgs);
      } catch {
        return () => {};
      }
    },
    addUsage(turn) {
      lastSignalAt = Date.now();
      usage.input += Number(turn.input) || 0;
      usage.output += Number(turn.output) || 0;
      usage.cacheRead += Number(turn.cacheRead) || 0;
      usage.cacheCreation += Number(turn.cacheCreation) || 0;
    },
    setUsage(total) {
      lastSignalAt = Date.now();
      usage.input = Number(total.input) || 0;
      usage.output = Number(total.output) || 0;
      usage.cacheRead = Number(total.cacheRead) || 0;
      usage.cacheCreation = Number(total.cacheCreation) || 0;
    },
    onUnfinished(cleanup) {
      cleanups.push(cleanup);
    },
    holdAfterSuccess({ bounded = true } = {}) {
      if (afterRun) return;
      let resolveHold: () => void = () => {};
      const promise = new Promise<void>((resolve) => {
        resolveHold = resolve;
      });
      const release = () => {
        processState.held.delete(release);
        resolveHold();
      };
      processState.held.add(release);
      afterRun = { promise, release, bounded };
    },
    releaseAfterSuccess() {
      afterRun?.release();
    },
    ending(done, settle) {
      if (ended || ending) return;
      ending = { done, settle };
      // The framework has seen the run end and bounds its own read, so no timeout cuts it short.
      clearTimeout(timer);
    },
    succeed(output, { outputKnown = true } = {}) {
      if (!finish()) return;
      const text = outputText(output);
      track('$ld:ai:duration:total', Date.now() - startedAt);
      track('$ld:ai:generation:success', 1);
      trackTokens();
      safely('root span', () => {
        span.setAttribute('gen_ai.response.model', modelName);
        setUsageSpanAttributes(span, usage);
        setOutputContentAttributes(span, captureContent, [
          { role: 'assistant', parts: [{ type: 'text', content: text }] },
        ]);
        span.setStatus({ code: SpanStatusCode.OK });
        span.end();
      });
      safely('judges and shadows', () => afterSuccess(text, outputKnown));
    },
    fail(error, { type, cancelled = false } = {}) {
      if (!finish()) return;
      const errorType = type ?? (cancelled ? 'cancelled' : failureErrorType(error));
      for (const cleanup of cleanups) {
        safely('child spans', () => {
          const result = cleanup(asError(error), errorType);
          if (result && typeof (result as Promise<void>).catch === 'function')
            void (result as Promise<void>).catch(() => {});
        });
      }
      endFailed(error, errorType, Date.now() - startedAt);
    },
  };
}
