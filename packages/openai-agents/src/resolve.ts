import { AsyncLocalStorage } from 'node:async_hooks';
import {
  failureErrorType,
  type Message,
  type ResolveOptions,
  reportUsage,
  resolveCodeDefinedInternal,
  type SpanMessage,
  setToolCallContentAttributes,
  type ToolHandlerFn,
} from '@launchdarkly/ai-server';
import {
  Agent,
  type AgentConfiguration,
  type AgentInputItem,
  type FunctionTool,
  getCurrentSpan,
  getCurrentTrace,
  getDefaultModelSettings,
  type Model,
  type ModelProvider,
  type RunContext,
  Runner,
  type Tool,
} from '@openai/agents';
import { type Context, context, type Span, SpanStatusCode } from '@opentelemetry/api';
import { type AnyAgent, CannotRunError, isFunctionTool, mapVariationOntoAgent } from './agent-mapping.js';
import {
  createOpenAIAgentsHandlerInternal,
  defaultModelProvider,
  failSpan,
  type ModelCallObserver,
  SpanningModel,
  startToolSpan,
  toolArguments,
} from './handler.js';
import { LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION } from './version.js';

const TRACER_NAME = '@launchdarkly/ai-openai-agents';

/** The text of an input item's content, for judges and shadows. */
function itemText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part as { text?: unknown }).text)
    .filter((text): text is string => typeof text === 'string')
    .join('');
}

/**
 * The run's input as the first model turn saw it: the last user message is `userInput`, the user
 * and assistant messages before it are `history`. Tool calls and other items are left out.
 */
export function runInput(items: AgentInputItem[] | undefined): { userInput?: string; history?: Message[] } {
  const messages = (items ?? [])
    .map((item) => item as { role?: unknown; content?: unknown; type?: unknown })
    .filter((item) => (item.role === 'user' || item.role === 'assistant') && (!item.type || item.type === 'message'))
    .map((item) => ({ role: item.role as 'user' | 'assistant', content: itemText(item.content) }));
  const lastUser = messages.map((m) => m.role).lastIndexOf('user');
  if (lastUser < 0) return { history: messages.length ? messages : undefined };
  const history = messages.slice(0, lastUser);
  return { userInput: messages[lastUser].content, ...(history.length && { history }) };
}

const spanMessages = (messages: { userInput?: string; history?: Message[] }): SpanMessage[] => [
  ...(messages.history ?? []).map((m) => ({
    role: m.role,
    parts: [{ type: 'text' as const, content: String(m.content) }],
  })),
  ...(messages.userInput !== undefined
    ? [{ role: 'user', parts: [{ type: 'text' as const, content: messages.userInput }] }]
    : []),
];

type Usage = { inputTokens?: number; outputTokens?: number; inputTokensDetails?: unknown };

const usageTotals = (usage: Usage | undefined) => ({
  input: Number(usage?.inputTokens) || 0,
  output: Number(usage?.outputTokens) || 0,
});

/**
 * Copies the code agent's own listeners onto the copy, ahead of the SDK's. `agent.clone()` does not
 * copy them, so without this a listener the app added to its agent would stop firing once the app
 * runs the returned copy instead. Reads the Agents SDK's event emitter, which is a Node
 * `EventEmitter` in Node; on another runtime the listeners are not copied, and the app adds them
 * to the returned agent.
 */
function copyListeners(from: AnyAgent, to: AnyAgent): void {
  const emitter = (
    from as unknown as {
      eventEmitter?: { eventNames?: () => (string | symbol)[]; listeners?: (n: string | symbol) => unknown[] };
    }
  ).eventEmitter;
  if (typeof emitter?.eventNames !== 'function' || typeof emitter.listeners !== 'function') return;
  for (const name of emitter.eventNames()) {
    for (const listener of emitter.listeners(name)) {
      // biome-ignore lint/suspicious/noExplicitAny: copied listeners keep the signature they were added with
      to.on(name as any, listener as any);
    }
  }
}

/**
 * The model a copy's turns go through, wrapped so each turn is a `chat` span under its run and
 * each failed call reaches its run at once. A string model keeps the settings the Runner applies
 * by default to a model it resolves from a name (the GPT-5 reasoning effort and `verbosity: 'low'`),
 * unless the agent sets its own model settings. It is resolved where the Runner would resolve it:
 * through `modelProvider` when the app passed one to resolve, and otherwise through the model
 * provider of the `Runner` the turn runs in (the Agents SDK's default for a Runner from another
 * copy of `@openai/agents`, which gives no such signal). Each provider's lookup is kept.
 */
function wrapModel(
  copy: AnyAgent,
  modelProvider: ModelProvider | undefined,
  parent: () => Context,
  captureContent: boolean,
  observer: ModelCallObserver,
): Model | string | undefined {
  const model = copy.model as string | Model | undefined;
  // No model: the Runner's own (`RunConfig.model`, or its default) applies, and wrapping would override it.
  if (model === undefined || model === Agent.DEFAULT_MODEL_PLACEHOLDER) return model;
  if (typeof model === 'string') {
    const lookups = new WeakMap<ModelProvider, Promise<Model>>();
    let fallbackProvider: ModelProvider | undefined;
    const resolveModel = () => {
      fallbackProvider ??= defaultModelProvider();
      const provider = modelProvider ?? runnerCalls.getStore()?.modelProvider ?? fallbackProvider;
      let pending = lookups.get(provider);
      if (!pending) {
        pending = Promise.resolve(provider.getModel(model));
        lookups.set(provider, pending);
        // A lookup that fails is not kept, so a later turn tries again.
        pending.catch(() => {
          if (lookups.get(provider) === pending) lookups.delete(provider);
        });
      }
      return pending;
    };
    return new SpanningModel(resolveModel, { model: { name: model } }, parent, captureContent, {
      observer,
      modelName: model,
      implicitSettings: () => (hasExplicitModelSettings(copy) ? undefined : getDefaultModelSettings(model)),
      resolveEachTurn: true,
    });
  }
  const name = (model as { model?: unknown; name?: unknown }).model ?? (model as { name?: unknown }).name;
  return new SpanningModel(model, { model: { name: typeof name === 'string' ? name : '' } }, parent, captureContent, {
    observer,
  });
}

/**
 * Whether the agent sets its own model settings, which then replace the Runner's defaults. Read
 * through the Agents SDK's own method; an SDK without it is treated as setting them, so nothing is
 * added.
 */
function hasExplicitModelSettings(agent: AnyAgent): boolean {
  const check = (agent as unknown as { hasExplicitModelSettings?: () => boolean }).hasExplicitModelSettings;
  return typeof check === 'function' ? check.call(agent) : true;
}

/** The text the Agents SDK's default tool error function returns in place of a tool's result. */
const DEFAULT_TOOL_ERROR_PREFIX = 'An error occurred while running the tool. Please try again. Error: ';

/** How one tool invocation went, as the copy's wrapper of the tool's `invoke` saw it. */
type ToolOutcome = { state: 'pending' } | { state: 'ok' } | { state: 'handled' | 'thrown'; error: unknown };

/**
 * Resolves an OpenAI Agents `Agent` the app keeps in code against its AI Config for this request,
 * and returns the agent to run with the app's own `Runner`.
 *
 * - When LaunchDarkly serves `linkedVariation`, the returned agent is a copy with the code's own
 *   content, unchanged.
 * - When it serves another variation, such as an experiment arm, the copy has that variation's
 *   instructions, model, model settings and tool selection. Everything else the code set stays.
 * - When the config is off, missing or unreachable, or the variation cannot run on this agent, the
 *   code's own agent is returned, untracked, and the condition is logged once.
 *
 * A copy tracks each run as `config().invoke()` does: one `runId`, `$ld:ai:*` events, an
 * `invoke_agent` span with `chat` and `execute_tool` children, and the variation's judges and
 * shadows in the background once the run succeeds. The original agent is never changed. Its
 * listeners are copied to the returned agent.
 *
 * Every failure the SDK can observe ends the run at once with `$ld:ai:generation:error`, the token
 * events for the tokens spent before it, and an ERROR `invoke_agent` span whose `error.type` is the error's class (`RateLimitError`,
 * `MaxTurnsExceededError`, `OutputGuardrailTripwireTriggered`, ...) or `cancelled`: a model call
 * the Runner will not retry, a cancellation, a tool that throws, and any error the Runner rejects
 * the run with. A tool error the Agents SDK answers to the model marks its `execute_tool` span
 * `tool_error` and the run goes on. A run that reports nothing more is ended as `run_unfinished`
 * when the copy is released, after `runTimeoutSeconds`, on `shutdown()`, or before the process
 * exits.
 *
 * A string model is resolved through `modelProvider` when it is set, and otherwise through the
 * model provider of the `Runner` that runs the copy, as the Runner resolves an agent's model, so a
 * Runner with its own provider (a proxy, Azure) serves the copy too. A `Runner` from another copy
 * of `@openai/agents` is not seen, so the Agents SDK's default provider serves it; pass that
 * Runner's provider here.
 *
 * @example
 * ```ts
 * const agent = await resolveOpenAIAgent(supportAgent, { key: 'support-agent', context, linkedVariation: 'code' });
 * const result = await run(agent, question);
 * ```
 *
 * @example
 * With the app's own model provider on its `Runner`, which also serves the copy:
 * ```ts
 * const modelProvider = new OpenAIProvider({ baseURL, apiKey });
 * const agent = await resolveOpenAIAgent(supportAgent, { key: 'support-agent', context, linkedVariation: 'code' });
 * const result = await new Runner({ modelProvider }).run(agent, question);
 * ```
 */
// biome-ignore lint/suspicious/noExplicitAny: an Agent of any context and output type
export async function resolveOpenAIAgent<TAgent extends Agent<any, any>>(
  agent: TAgent,
  options: ResolveOptions & {
    /** Implementations of tools a served variation names and the code agent does not define. */
    toolHandlers?: Record<string, ToolHandlerFn>;
    /**
     * The model provider that resolves a string model. Defaults to the provider of the `Runner` that
     * runs the copy. Needed only for a `Runner` from another copy of `@openai/agents`.
     */
    modelProvider?: ModelProvider;
  },
): Promise<TAgent> {
  reportUsage('openai-agents.resolveOpenAIAgent', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  const resolution = await resolveCodeDefinedInternal({
    options,
    tracerName: TRACER_NAME,
    providerName: () => 'openai',
    ownHandler: createOpenAIAgentsHandlerInternal({ captureContent: options.captureContent }),
    codePrompt: typeof agent.instructions === 'string' ? agent.instructions : undefined,
    codeModel: typeof agent.model === 'string' ? agent.model : undefined,
  });
  if (resolution.source === 'fallback' || !resolution.config) return agent;

  try {
    let changes: Partial<AgentConfiguration> = {};
    if (resolution.source === 'variation') {
      try {
        changes = mapVariationOntoAgent(agent, resolution.config, {
          instructions: resolution.instructions(),
          toolHandlers: options.toolHandlers,
          warnOnce: resolution.warnOnce,
        });
      } catch (err) {
        if (err instanceof CannotRunError) {
          resolution.cannotRun(err.message);
          return agent;
        }
        throw err;
      }
    }
    const copy = agent.clone(changes) as TAgent;
    copyListeners(agent, copy);
    attachTracking(copy, resolution, options.modelProvider);
    return copy;
  } catch (err) {
    resolution.failed(err);
    return agent;
  }
}

type Resolution = Awaited<ReturnType<typeof resolveCodeDefinedInternal>>;
type Run = ReturnType<Resolution['startRun']>;

/** The Agents SDK span object the Runner reports the run's failure on. */
type AgentsSpan = { setError?: (error: { message?: unknown; data?: unknown }) => unknown };

type RunEntry = {
  run: Run;
  /** The run context's usage when the run started; the run's usage is the difference at its end. */
  usageAtStart: { input: number; output: number };
  /** The Agents SDK trace the run started in, which tells concurrent runs of one copy apart. */
  agentsTrace: unknown;
  /** The Agents SDK agent span of this entry, on which the Runner reports an unhandled run error. */
  agentsSpan?: AgentsSpan;
  /** Undoes the hook on `agentsSpan`. */
  unhook?: () => void;
  /** Stops listening for an abort of the `Runner.run` call. */
  offAbort?: () => void;
  /** The last failed model call, cleared when a later call (a retry) succeeds. */
  lastModelError?: { error: unknown; cancelled: boolean };
  /** A more specific `error.type` the Runner reported before the run error, such as max turns. */
  noted?: string;
  toolSpans: Map<string, { span: Span; settle: (outcome: { result?: unknown; error?: unknown }) => void }>;
  /** Each tool call's outcome, as the copy's tool wrapper saw it, by call id. */
  toolOutcomes: Map<string, ToolOutcome>;
  /** Whether the run is inside a wrapped `Runner.run` call, whose return releases its judges and shadows. */
  inWrappedCall: boolean;
};

/** The class name an `Error.prototype.toString()` text starts with (`MaxTurnsExceededError: ...`). */
function nameInErrorText(text: string): string | undefined {
  return /^([A-Za-z_$][\w$]*): /.exec(text)?.[1];
}

/**
 * The error and `error.type` of a run the Runner reports failed on its agent span. The span data
 * holds only the error's text, so a model call's own error, seen by the copy's model wrapper, is
 * used when it is the same error. Otherwise the type is the class name in the text, which the
 * Agents SDK's own errors (`MaxTurnsExceededError`, `ToolCallError`, guardrail tripwires) carry.
 */
function runErrorFromSpan(entry: RunEntry, text: string): { error: unknown; type?: string; cancelled: boolean } {
  const model = entry.lastModelError;
  if (model && String(model.error) === text) return { error: model.error, cancelled: model.cancelled };
  const name = nameInErrorText(text);
  const error = new Error(name ? text.slice(name.length + 2) : text);
  if (name) error.name = name;
  if (name === 'AbortError') return { error, cancelled: true };
  if (name && name !== 'Error') return { error, type: name, cancelled: false };
  return { error, type: entry.noted ?? (model ? failureErrorType(model.error) : 'Error'), cancelled: false };
}

type HeldRun = { holdAfterSuccess(options?: { bounded?: boolean }): void; releaseAfterSuccess(): void };

/**
 * The runs of one `Runner.run` call whose judges and shadows wait for it to return, and the model
 * provider of its Runner, which resolves a copy's string model.
 */
const runnerCalls = new AsyncLocalStorage<{
  held: Set<HeldRun>;
  modelProvider?: ModelProvider;
  /** The call's `signal`, whose abort cancels each run of a copy in the call at once. */
  signal?: AbortSignal;
}>();
let runnerWatched = false;
let unwrappedRun: ((...args: unknown[]) => Promise<unknown>) | undefined;

/**
 * @internal For tests: runs `Runner.prototype.run` as it was before this package wrapped it, as a
 * Runner from another copy of `@openai/agents` would.
 */
export function runUnwrappedForTesting(runner: unknown, ...args: unknown[]): Promise<unknown> {
  if (!unwrappedRun) throw new Error('Runner.prototype.run is not wrapped yet');
  return unwrappedRun.apply(runner, args);
}

/**
 * Wraps `Runner.prototype.run` once, process-wide, so a copy's judges and shadows start only once
 * the `Runner.run` call its run belongs to has returned to the app: resolved, rejected, or, for a
 * streamed run, once its stream has completed. The top-level `run()` goes through the default
 * Runner, so it is covered too, with tracing enabled or disabled. A handoff away from the copy ends
 * the copy's run while the Runner goes on with another agent, so the run's own end is too early.
 * Each call gets its own scope, so a nested `Runner.run` (an agent used as a tool) releases its own.
 */
function watchRunnerCalls(): void {
  if (runnerWatched) return;
  runnerWatched = true;
  const proto = Runner.prototype as unknown as { run: (...args: unknown[]) => Promise<unknown> };
  const original = proto.run;
  unwrappedRun = original;
  proto.run = function (this: unknown, ...args: unknown[]) {
    const scope = {
      held: new Set<HeldRun>(),
      modelProvider: runnerModelProvider(this),
      signal: callSignal(args[2]),
    };
    const release = () => {
      for (const run of scope.held) run.releaseAfterSuccess();
      scope.held.clear();
    };
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(runnerCalls.run(scope, () => original.apply(this, args)));
    } catch (err) {
      release();
      throw err;
    }
    return pending.then(
      (result) => {
        const completed = (result as { completed?: unknown } | undefined)?.completed;
        if (completed && typeof (completed as Promise<void>).then === 'function') {
          (completed as Promise<void>).then(release, release);
        } else {
          release();
        }
        return result;
      },
      (err) => {
        release();
        throw err;
      },
    );
  };
}

/** The `signal` of a `Runner.run` call's options, when it has one. */
function callSignal(options: unknown): AbortSignal | undefined {
  try {
    const signal = (options as { signal?: unknown } | undefined)?.signal;
    return signal && typeof (signal as AbortSignal).addEventListener === 'function'
      ? (signal as AbortSignal)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The model provider a Runner resolves string models through, read from its public `config`. */
function runnerModelProvider(runner: unknown): ModelProvider | undefined {
  try {
    const provider = (runner as { config?: { modelProvider?: unknown } } | undefined)?.config?.modelProvider;
    return provider && typeof (provider as ModelProvider).getModel === 'function'
      ? (provider as ModelProvider)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Holds `run`'s judges and shadows until the `Runner.run` call it runs in settles, however long
 * that takes. A run outside any wrapped call (a Runner from another copy of `@openai/agents`) gives
 * no such signal. Its hold ends, best effort, when the copy gives the call's final output (see
 * `end`), as the Runner returns straight after that, and otherwise, after a handoff away, when
 * `runTimeoutSeconds` passes. `shutdown()` drops them first. Returns whether the run is in a
 * wrapped call.
 */
function holdUntilRunnerReturns(run: HeldRun): boolean {
  const scope = runnerCalls.getStore();
  run.holdAfterSuccess({ bounded: scope === undefined });
  scope?.held.add(run);
  return scope !== undefined;
}

/**
 * Tracks each run of `copy`. A run is one entry into the copy, from `agent_start` to `agent_end`
 * or a handoff away. Per-run state is keyed on the framework's run context, so concurrent runs of
 * one copy never share a `runId`.
 *
 * A run fails as soon as the SDK can observe it, never later through the fallback: a model call
 * that fails and will not be retried, a cancellation, a tool that throws, and any error the Runner
 * reports on the run's Agents SDK agent span before it rejects (max turns, guardrail tripwires,
 * errors in the Runner's own loop). The Runner creates that span whether or not its tracing is
 * enabled.
 */
function attachTracking(copy: AnyAgent, resolution: Resolution, modelProvider: ModelProvider | undefined): void {
  watchRunnerCalls();
  const runs = new Map<RunContext<unknown>, RunEntry>();
  const captureContent = resolution.captureContent;

  const currentAgentsTrace = (): unknown => {
    try {
      return getCurrentTrace();
    } catch {
      return undefined;
    }
  };
  const currentAgentsSpan = (): unknown => {
    try {
      return getCurrentSpan();
    } catch {
      return undefined;
    }
  };

  /**
   * The run the current call belongs to: the only open one, or the one whose Agents SDK span or
   * trace is current. Each `Runner.run` runs in its own copy of the Agents SDK context, so its trace
   * object is its own, with tracing disabled too.
   */
  const currentEntry = (): RunEntry | undefined => {
    const open = [...runs.values()];
    if (open.length <= 1) return open[0];
    const span = currentAgentsSpan();
    const bySpan = span ? open.find((entry) => entry.agentsSpan === span) : undefined;
    if (bySpan) return bySpan;
    const current = currentAgentsTrace();
    return open.find((entry) => current && entry.agentsTrace === current) ?? open[0];
  };

  const parentFor = (): Context => currentEntry()?.run.context ?? context.active();

  /** Ends the entry's open tool spans: `tool_error` on a failure, `cancelled` on a cancellation. */
  const closeToolSpans = (entry: RunEntry, error: unknown, cancelled: boolean) => {
    for (const { span, settle } of entry.toolSpans.values()) {
      if (cancelled) failSpan(span, error, undefined, 'cancelled');
      else failToolSpan(span, error);
      settle({ error });
    }
    entry.toolSpans.clear();
  };

  const release = (runContext: RunContext<unknown>, entry: RunEntry) => {
    if (runs.get(runContext) === entry) runs.delete(runContext);
    entry.unhook?.();
    entry.unhook = undefined;
    entry.offAbort?.();
    entry.offAbort = undefined;
  };

  const failRun = (
    runContext: RunContext<unknown>,
    entry: RunEntry,
    error: unknown,
    { type, cancelled = false }: { type?: string; cancelled?: boolean } = {},
  ) => {
    if (entry.run.ended) return;
    release(runContext, entry);
    const now = usageTotals(runContext.usage);
    entry.run.setUsage({ input: now.input - entry.usageAtStart.input, output: now.output - entry.usageAtStart.output });
    closeToolSpans(entry, error, cancelled);
    entry.run.fail(error, { type, cancelled });
  };

  const contextOf = (entry: RunEntry): RunContext<unknown> | undefined => {
    for (const [runContext, open] of runs) if (open === entry) return runContext;
    return undefined;
  };

  const observer: ModelCallObserver = {
    succeeded() {
      const entry = currentEntry();
      if (entry) entry.lastModelError = undefined;
    },
    failed(error, { cancelled, final }) {
      const entry = currentEntry();
      if (!entry) return;
      entry.lastModelError = { error, cancelled };
      const runContext = contextOf(entry);
      // A call the Runner may retry is held: the run fails when the Runner reports it, below.
      if (final && runContext) failRun(runContext, entry, error, { cancelled });
    },
  };

  const wrapped = wrapModel(copy, modelProvider, parentFor, captureContent, observer);
  if (wrapped !== copy.model && wrapped !== undefined) copy.model = wrapped;
  copy.tools = copy.tools.map((t) => (isFunctionTool(t) ? trackToolOutcome(t, runs) : t));

  const end = (runContext: RunContext<unknown>, outcome: { output: unknown } | 'handoff') => {
    const entry = runs.get(runContext);
    if (!entry) return;
    release(runContext, entry);
    const now = usageTotals(runContext.usage);
    entry.run.setUsage({
      input: now.input - entry.usageAtStart.input,
      output: now.output - entry.usageAtStart.output,
    });
    for (const { span } of entry.toolSpans.values()) failToolSpan(span, new Error('the run ended before the tool did'));
    if (outcome === 'handoff') entry.run.succeed('', { outputKnown: false });
    else {
      entry.run.succeed(outcome.output);
      // Outside a wrapped call, the copy's `agent_end` is the best sign the call is returning. It
      // fires only after output guardrails pass (a tripped one fails the run, which starts
      // nothing), the Runner returns its result straight after it, and the judges and shadows
      // start a macrotask later. After a handoff away, the Runner goes on, so they wait for
      // `runTimeoutSeconds` instead.
      if (!entry.inWrappedCall) entry.run.releaseAfterSuccess();
    }
  };

  const guard =
    <A extends unknown[]>(what: string, fn: (...args: A) => void) =>
    (...args: A) => {
      try {
        fn(...args);
      } catch (err) {
        // biome-ignore lint/suspicious/noConsole: tracking never fails the run; say what failed
        console.warn(`[LaunchDarkly] Tracking a code-defined agent failed (${what}).`, err);
      }
    };

  /**
   * Listens on the entry's Agents SDK agent span for the Runner's failure report. The Runner calls
   * `setError` with "Error in agent run" just before it rejects with an error no error handler took,
   * and earlier with "Max turns exceeded" (which an `errorHandlers.maxTurns` may still handle).
   */
  const hookAgentsSpan = (runContext: RunContext<unknown>, entry: RunEntry, span: unknown) => {
    if (!span || typeof (span as AgentsSpan).setError !== 'function') return;
    const target = span as AgentsSpan;
    const hadOwn = Object.hasOwn(target, 'setError');
    const original = target.setError as NonNullable<AgentsSpan['setError']>;
    const hooked = function (this: unknown, spanError: { message?: unknown; data?: unknown }) {
      guard('agent span error', () => {
        const message = String(spanError?.message ?? '');
        if (message === 'Max turns exceeded') entry.noted = 'MaxTurnsExceededError';
        if (message !== 'Error in agent run') return;
        const text = String((spanError?.data as { error?: unknown } | undefined)?.error ?? '');
        const { error, type, cancelled } = runErrorFromSpan(entry, text);
        failRun(runContext, entry, error, { type, cancelled });
      })();
      return original.call(this, spanError);
    };
    try {
      target.setError = hooked;
    } catch {
      return;
    }
    entry.agentsSpan = target;
    entry.unhook = () => {
      if (target.setError !== hooked) return;
      if (hadOwn) target.setError = original;
      else delete target.setError;
    };
  };

  copy.on(
    'agent_start',
    guard('agent_start', (runContext: RunContext<unknown>, _agent: unknown, turnInput?: AgentInputItem[]) => {
      if (runs.has(runContext)) return;
      const input = runInput(turnInput);
      const run = resolution.startRun({
        parentContext: context.active(),
        ...input,
        systemInstructions: typeof copy.instructions === 'string' ? copy.instructions : undefined,
        inputMessages: spanMessages(input),
        availableTools: copy.tools.filter(isFunctionTool).map((t) => t.name),
      });
      const entry: RunEntry = {
        run,
        usageAtStart: usageTotals(runContext.usage),
        agentsTrace: currentAgentsTrace(),
        toolSpans: new Map(),
        toolOutcomes: new Map(),
        inWrappedCall: false,
      };
      run.onUnfinished((error, type) => {
        release(runContext, entry);
        // The tokens the run spent before it stopped reporting, from the run context.
        const now = usageTotals(runContext.usage);
        run.setUsage({ input: now.input - entry.usageAtStart.input, output: now.output - entry.usageAtStart.output });
        for (const { span } of entry.toolSpans.values()) {
          failSpan(span, error, undefined, type === 'cancelled' ? 'cancelled' : 'tool_error');
        }
        entry.toolSpans.clear();
      });
      runs.set(runContext, entry);
      // The judges and shadows start once Runner.run returns, not at the run's own end.
      entry.inWrappedCall = holdUntilRunnerReturns(run);
      // An abort of the call cancels the run at once, with every tool still open: the Runner itself
      // waits for a running tool before it rejects, or never rejects if the tool never returns.
      const signal = runnerCalls.getStore()?.signal;
      if (signal) {
        // A macrotask later, so a tool that returns as the abort lands still ends OK, and only a
        // tool still running is ended as cancelled.
        const onAbort = () =>
          setTimeout(
            guard('abort', () => {
              const reason = (signal as { reason?: unknown }).reason;
              const error =
                reason instanceof Error
                  ? reason
                  : Object.assign(new Error('The run was aborted.'), { name: 'AbortError' });
              failRun(runContext, entry, error, { cancelled: true });
            }),
            0,
          );
        if (signal.aborted) onAbort();
        else {
          signal.addEventListener('abort', onAbort, { once: true });
          entry.offAbort = () => signal.removeEventListener('abort', onAbort);
        }
      }
      // The Runner makes the copy's agent span current before it fires agent_start.
      const span = currentAgentsSpan() as { spanData?: { type?: unknown; name?: unknown } } | undefined;
      if (span?.spanData?.type === 'agent' && span.spanData.name === copy.name) hookAgentsSpan(runContext, entry, span);
    }),
  );

  const callId = (details: { toolCall?: { callId?: string; id?: string; name?: string } } | undefined) =>
    details?.toolCall?.callId ?? details?.toolCall?.id ?? details?.toolCall?.name ?? 'tool';

  copy.on(
    'agent_tool_start',
    guard('agent_tool_start', (runContext: RunContext<unknown>, t: Tool, details: { toolCall?: unknown }) => {
      const entry = runs.get(runContext);
      if (!entry) return;
      const id = callId(details as never);
      const args = toolArguments((details as { toolCall?: { arguments?: unknown } })?.toolCall?.arguments);
      const span = startToolSpan(t?.name ?? 'tool', id, entry.run.context);
      setToolCallContentAttributes(span, captureContent, { arguments: args });
      entry.toolSpans.set(id, { span, settle: entry.run.toolCall(t?.name ?? 'tool', args) });
    }),
  );

  copy.on(
    'agent_tool_end',
    guard('agent_tool_end', (runContext: RunContext<unknown>, t: Tool, result: string, details: unknown) => {
      const entry = runs.get(runContext);
      const id = callId(details as never);
      const open = entry?.toolSpans.get(id);
      if (!entry || !open) return;
      entry.toolSpans.delete(id);
      entry.run.touch();
      const outcome = entry.toolOutcomes.get(id);
      entry.toolOutcomes.delete(id);
      // The wrapper has not settled: the Agents SDK timed the call out around it.
      const timedOut = outcome?.state === 'pending';
      const timeoutRaises = timedOut && (t as { timeoutBehavior?: unknown }).timeoutBehavior === 'raise_exception';
      if (outcome?.state === 'thrown' || timeoutRaises) {
        // The Runner rejects the run with this error (as a ToolCallError or ToolTimeoutError). A
        // tool that stopped because the run was cancelled is `cancelled`, the tool and the run both.
        const error = outcome?.state === 'thrown' ? outcome.error : new Error(result);
        const cancelled = failureErrorType(error) === 'cancelled';
        if (cancelled) failSpan(open.span, error, undefined, 'cancelled');
        else failToolSpan(open.span, error);
        open.settle({ error });
        if (cancelled) failRun(runContext, entry, error, { cancelled: true });
        else failRun(runContext, entry, error, { type: timeoutRaises ? 'ToolTimeoutError' : 'ToolCallError' });
        return;
      }
      if (outcome?.state === 'handled' || timedOut) {
        // The tool failed and the Agents SDK answered the model with an error message: the run goes on.
        const error = outcome?.state === 'handled' ? outcome.error : new Error(result);
        failToolSpan(open.span, error);
        open.settle({ error });
        return;
      }
      setToolCallContentAttributes(open.span, captureContent, { result });
      open.span.setStatus({ code: SpanStatusCode.OK });
      open.span.end();
      open.settle({ result });
    }),
  );

  copy.on(
    'agent_handoff',
    guard('agent_handoff', (runContext: RunContext<unknown>, next: AnyAgent) => {
      if (next !== copy) end(runContext, 'handoff');
    }),
  );

  copy.on(
    'agent_end',
    guard('agent_end', (runContext: RunContext<unknown>, output: unknown) => end(runContext, { output })),
  );

  resolution.watch(copy);
}

/** Ends a failed tool span with `error.type` `tool_error`, as every handler marks one. */
function failToolSpan(span: Span, error: unknown): void {
  failSpan(span, error, undefined, 'tool_error');
}

/**
 * A copy of a function tool whose `invoke` records how each call went, for its run: whether it
 * threw (the Runner then fails the run) or returned the text the Agents SDK's default error
 * function puts in place of a failed tool's result (the run goes on). Everything else about the
 * tool is the code's. A custom `errorFunction`'s text cannot be told from a result.
 */
function trackToolOutcome(t: FunctionTool, runs: Map<RunContext<unknown>, RunEntry>): FunctionTool {
  const invoke = t.invoke;
  const wrapped = Object.create(Object.getPrototypeOf(t), Object.getOwnPropertyDescriptors(t)) as FunctionTool;
  wrapped.invoke = async function (this: unknown, runContext, input, details) {
    const entry = runs.get(runContext as RunContext<unknown>);
    const id = (details as { toolCall?: { callId?: string } } | undefined)?.toolCall?.callId;
    const record = (outcome: ToolOutcome) => {
      if (entry && id) entry.toolOutcomes.set(id, outcome);
    };
    record({ state: 'pending' });
    try {
      const output = await invoke.call(this, runContext, input, details);
      if (typeof output === 'string' && output.startsWith(DEFAULT_TOOL_ERROR_PREFIX)) {
        record({ state: 'handled', error: new Error(output.slice(DEFAULT_TOOL_ERROR_PREFIX.length)) });
      } else {
        record({ state: 'ok' });
      }
      return output;
    } catch (err) {
      record({ state: 'thrown', error: err });
      throw err;
    }
  } as FunctionTool['invoke'];
  return wrapped;
}
