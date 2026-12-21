/**
 * Shadow requests: run another variation of an AI Config on the same input as
 * the served one, track it on `$ld:ai-shadow:*` events with `isShadow: true`,
 * score it with its own judges, and discard its answer.
 * LaunchDarkly sends the shadows in the served variation as
 * `shadowConfiguration`, keyed by the targeting rule or `fallthrough`.
 * `config()` runs them (see `client.ts`); this module evaluates, samples,
 * builds and runs them.
 */
import { createHash } from 'node:crypto';

import { currentConversationId, withExactConversationId } from './conversation.js';
import { runJudges } from './judges.js';
import { extractVariation, liveClientScope } from './lifecycle.js';
import { findHandler } from './registry.js';
import { reportUsage } from './sdk-usage.js';
import { registerShutdownHook } from './shutdown-hooks.js';
import { executeAndTrack, makeRunTrackData } from './tracking.js';
import {
  type AiConfigRep,
  type LDContext,
  type Message,
  type ProviderHandler,
  parseAiConfig,
  type ShadowResult,
  type ShadowTask,
  type TokenUsage,
  type VariationMeta,
} from './types.js';
import { contextIdentityFromLdContext, normalizeMode, resolveOutputFormatResponse, runReportOf } from './utils.js';

export type { ShadowResult, ShadowTask };

/** @internal The default `shadowTimeoutSeconds`. */
export const DEFAULT_SHADOW_TIMEOUT_SECONDS = 30;
/** The longest delay a timer can hold, 2147483647 ms. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
/** @internal {@link MAX_TIMEOUT_MS} in seconds, the largest `shadowTimeoutSeconds`. */
export const MAX_SHADOW_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;
const NO_USAGE: TokenUsage = { total: 0, input: 0, output: 0 };
const AI_EVENT_PREFIX = '$ld:ai:';
const SHADOW_EVENT_PREFIX = '$ld:ai-shadow:';

type ShadowEntry = {
  id: string;
  variationKey: string;
  samplingRate: number;
  endsAt: number;
  ownerKind?: string;
  ownerId?: string;
};

/** @internal The served variation, with what selecting its shadows needs. */
export type ShadowEvaluation = {
  config: AiConfigRep;
  meta: VariationMeta;
  value: unknown;
  runId: string;
  shadowConfiguration?: unknown;
  reason?: unknown;
};

/** @internal The served call's input, which every shadow gets too. */
export type ShadowRequest = {
  userInput: string | undefined;
  context: LDContext;
  variables: Record<string, unknown> | undefined;
  history: Message[] | undefined;
};

const running = new Set<Promise<ShadowResult>>();

registerShutdownHook('Shadow requests', () => running.clear());

/** @internal Throws a `RangeError` for a `shadowTimeoutSeconds` a timer cannot hold. */
export function assertShadowTimeout(shadowTimeoutSeconds: number): void {
  if (
    !(
      Number.isFinite(shadowTimeoutSeconds) &&
      shadowTimeoutSeconds > 0 &&
      shadowTimeoutSeconds <= MAX_SHADOW_TIMEOUT_SECONDS
    )
  ) {
    throw new RangeError(
      `shadowTimeoutSeconds must be greater than 0 and at most ${MAX_SHADOW_TIMEOUT_SECONDS}, got ${shadowTimeoutSeconds}`,
    );
  }
}

/**
 * A task's `timeoutSeconds` as timer milliseconds. A task built by `config()` always has a valid
 * value; one that is missing, not finite or not positive (for example a task queued by an older
 * version, which carried `timeoutMs`) falls back to the 30 second default.
 */
function timerMs(timeoutSeconds: unknown): number {
  const seconds =
    typeof timeoutSeconds === 'number' && Number.isFinite(timeoutSeconds) && timeoutSeconds > 0
      ? timeoutSeconds
      : DEFAULT_SHADOW_TIMEOUT_SECONDS;
  return Math.min(seconds * 1000, MAX_TIMEOUT_MS);
}

/**
 * @internal Evaluates the served variation once, with its reason, and keeps `shadowConfiguration`
 * apart so the served handler never sees it.
 */
export async function evaluateWithShadows(key: string, context: LDContext): Promise<ShadowEvaluation> {
  return { ...(await extractVariation(key, context, { withShadows: true })), runId: crypto.randomUUID() };
}

/**
 * @internal The sampled shadows of the matched rule or fallthrough. Never throws: shadows that
 * cannot be prepared are logged and skipped, so the served response is unaffected. A shadow no
 * handler in `handlers` covers is skipped; with `handlers` undefined (tasks the app runs later,
 * with its own handlers), none is.
 */
export function prepareShadowTasks(
  configKey: string,
  evaluation: ShadowEvaluation,
  request: ShadowRequest,
  handlers: ProviderHandler[] | undefined,
  timeoutSeconds: number,
): ShadowTask[] {
  try {
    return buildTasks(configKey, evaluation, request, handlers, timeoutSeconds);
  } catch (err) {
    // biome-ignore lint/suspicious/noConsole: this package has no logger abstraction; a skipped shadow must be visible
    console.warn('[LaunchDarkly] Skipping shadow requests: they could not be prepared.', err);
    return [];
  }
}

/** @internal Runs one shadow in the background. `shutdown()` stops tracking it. */
export function startShadow(task: ShadowTask, handlers: ProviderHandler[]): void {
  const result = runShadowInternal(task, handlers);
  running.add(result);
  void result.finally(() => running.delete(result));
}

/**
 * Runs and tracks one {@link ShadowTask}, such as one `config()` returned in
 * `shadowTasks` with `skipShadows: true`. Never rejects: a failure is returned
 * in `error`. The process needs an initialized client, which also evaluates the
 * shadow's judges. Pass `handlers` for the judges' providers as well as the
 * shadow's, or the judges are skipped.
 */
export async function runShadow(task: ShadowTask, handlers: ProviderHandler[]): Promise<ShadowResult> {
  reportUsage('client.runShadow');
  return runShadowInternal(task, handlers);
}

/** @internal Resolves once no background shadow is running. */
export async function waitForShadowsForTesting(): Promise<void> {
  while (running.size > 0) {
    await Promise.allSettled(running);
  }
}

/**
 * @internal The key a shadow sends in place of `key`. Shadow traffic stays out of `$ld:ai:`, so
 * nothing that reads AI events counts it by accident: `$ld:ai:<rest>` becomes
 * `$ld:ai-shadow:<rest>`, any other key (a custom judge metric) is prefixed, and a key already under
 * `$ld:ai-shadow:` is kept.
 */
export function shadowEventKey(key: string): string {
  if (key.startsWith(SHADOW_EVENT_PREFIX)) {
    return key;
  }
  return SHADOW_EVENT_PREFIX + (key.startsWith(AI_EVENT_PREFIX) ? key.slice(AI_EVENT_PREFIX.length) : key);
}

/** @internal Sticky per context: the same shadow id and context always give the same answer. */
export function inSample(shadowId: string, context: LDContext, samplingRate: number): boolean {
  const identity = contextIdentityFromLdContext(context);
  if (!identity) {
    return false;
  }
  if (samplingRate >= 1) {
    return true;
  }
  const digest = createHash('sha1').update(`${shadowId}.${identity.canonical}`).digest('hex');
  return Number.parseInt(digest.slice(0, 15), 16) / 2 ** 60 < samplingRate;
}

function buildTasks(
  configKey: string,
  evaluation: ShadowEvaluation,
  request: ShadowRequest,
  handlers: ProviderHandler[] | undefined,
  timeoutSeconds: number,
): ShadowTask[] {
  const configuration = asRecord(evaluation.shadowConfiguration);
  const variations = asRecord(configuration?.variations) ?? {};
  const slot = slotFor(evaluation.reason);
  const entries = slot ? asRecord(configuration?.shadows)?.[slot] : undefined;
  if (!Array.isArray(entries)) {
    return [];
  }

  const primaryVariationKey = evaluation.meta.variationKey ?? '';
  const conversationId = currentConversationId();
  const tasks: ShadowTask[] = [];
  for (const entry of entries) {
    if (!isEntry(entry) || entry.endsAt <= Date.now() || !inSample(entry.id, request.context, entry.samplingRate)) {
      continue;
    }
    const shadow = parseVariation(variations[entry.variationKey]);
    if (!shadow) {
      continue;
    }
    if (handlers && !handlerFor(shadow.config, shadow.meta, handlers)) {
      // biome-ignore lint/suspicious/noConsole: this package has no logger abstraction
      console.debug(`[LaunchDarkly] Skipping shadow request ${entry.id}: no handler for its provider.`);
      continue;
    }
    tasks.push({
      configKey,
      shadowRequestId: entry.id,
      config: shadow.config,
      meta: shadow.meta,
      userInput: request.userInput,
      history: request.history ? [...request.history] : undefined,
      variables: request.variables ? { ...request.variables } : undefined,
      context: structuredClone(request.context),
      timeoutSeconds,
      trackData: {
        runId: evaluation.runId,
        isShadow: true,
        primaryVariationKey,
        shadowRequestId: entry.id,
        ownerKind: entry.ownerKind ?? '',
        ownerId: entry.ownerId ?? '',
      },
      spanAttributes: {
        'launchdarkly.is_shadow': true,
        'launchdarkly.shadow.request.id': entry.id,
        'launchdarkly.shadow.primary.variation.key': primaryVariationKey,
      },
      ...(conversationId && { conversationId }),
    });
  }
  return tasks;
}

/** @internal {@link runShadow} without the `$ld:ai:sdk:usage` report. */
export async function runShadowInternal(task: ShadowTask, handlers: ProviderHandler[]): Promise<ShadowResult> {
  // Everything that reads `task` is inside the try, so a null or malformed task resolves with an error.
  let trackData = {} as ShadowResult['trackData'];
  // The client now live is the only one this run, and its judges, may track on.
  const clientFor = liveClientScope();
  try {
    trackData = { ...task.trackData } as ShadowResult['trackData'];
    const { runId, ...extraTrackData } = task.trackData;
    trackData = {
      ...makeRunTrackData({ configKey: task.configKey, config: task.config, meta: task.meta }),
      ...task.trackData,
    };
    const handler = handlerFor(task.config, task.meta, handlers);
    if (!handler) {
      return { usage: NO_USAGE, trackData, error: `No handler for provider ${task.config.provider?.name}` };
    }
    const result = await withExactConversationId(task.conversationId, () =>
      executeAndTrack({
        configKey: task.configKey,
        config: task.config,
        meta: task.meta,
        userContext: task.context,
        handler: withDeadline(handler, timerMs(task.timeoutSeconds)),
        userInput: task.userInput,
        variables: task.variables,
        history: task.history ? [...task.history] : undefined,
        runId,
        extraTrackData,
        spanAttributes: task.spanAttributes,
        featureFlagEvent: false,
        mapEventKey: shadowEventKey,
        trackSpentOnFailure: true,
        clientFor,
      }),
    );
    trackData = { ...result.trackData, ...task.trackData };
    const judgeResults = await judge(task, handler, handlers, result, trackData, extraTrackData, clientFor);
    return { usage: result.usage, trackData, ...(judgeResults && { judgeResults }) };
  } catch (err) {
    return { usage: NO_USAGE, trackData, error: errorText(err) };
  }
}

/**
 * Scores the shadow's response with the shadow's own judges, as `config().invoke()` scores the
 * served one. Every judge event is sent under its `$ld:ai-shadow:` key. The scores carry the
 * shadow's track data, so they land under the shadow variation, and each judge's own model-call
 * events carry the judge config's track data plus the five shadow fields. Each judge runs on its
 * own: one that fails is logged, never becomes the shadow's error, and leaves the other judges'
 * scores in place. Judges resolve on the live client only, so
 * a `shutdown()` that lands after B's call skips them rather than starting a new client.
 */
async function judge(
  task: ShadowTask,
  handler: ProviderHandler,
  handlers: ProviderHandler[],
  result: { response: unknown; trajectory: string },
  trackData: ShadowResult['trackData'],
  shadowFields: Omit<ShadowTask['trackData'], 'runId'>,
  clientFor: ReturnType<typeof liveClientScope>,
): Promise<ShadowResult['judgeResults']> {
  if (!task.config.judgeConfiguration?.judges?.length) {
    return undefined;
  }
  if (!clientFor()) {
    // biome-ignore lint/suspicious/noConsole: this package has no logger abstraction
    console.error(`[LaunchDarkly] Skipping the judges of shadow request ${task.shadowRequestId}: no live client.`);
    return undefined;
  }
  try {
    const response = resolveOutputFormatResponse(result.response, task.config.outputFormat);
    const judgeResults = await withExactConversationId(task.conversationId, () =>
      runJudges({
        config: task.config,
        userContext: task.context,
        handler,
        handlers,
        userInput: task.userInput,
        llmResponse: typeof response === 'string' ? response : JSON.stringify(response),
        baseTrackData: trackData,
        trajectory: result.trajectory,
        logJudgeErrors: true,
        existingClientOnly: true,
        mapEventKey: shadowEventKey,
        judgeCallTrackData: shadowFields,
        clientFor,
      }),
    );
    return Object.keys(judgeResults).length > 0 ? judgeResults : undefined;
  } catch (err) {
    // biome-ignore lint/suspicious/noConsole: this package has no logger abstraction; a failed judge must be visible
    console.warn(`[LaunchDarkly] The judges of shadow request ${task.shadowRequestId} failed.`, err);
    return undefined;
  }
}

function errorText(err: unknown): string {
  if (err instanceof Error) {
    return err.message || err.name;
  }
  return String(err) || 'Error';
}

/**
 * How long a timed-out shadow's handler may take to settle after its signal aborts, so its spans
 * end as cancelled and what it spent is known before the timeout is tracked.
 */
const ABORT_GRACE_MS = 2000;

/**
 * The handler rejects with `timeout` once `timeoutMs` milliseconds pass. The timeout is a
 * cancellation: it aborts the run's signal (see `reportSpentUsage`), so a handler that passes it
 * to its provider ends its spans ERROR with `error.type` `cancelled`, and then waits up to
 * {@link ABORT_GRACE_MS} for the handler to settle, so the failure sends the tokens the shadow
 * spent. A handler that never called `reportSpentUsage` has not seen the signal and is not waited
 * for. A handler that ignores the signal cannot be stopped, and its late result is ignored.
 */
function withDeadline(handler: ProviderHandler, timeoutMs: number): ProviderHandler {
  const timed = (async (...args: Parameters<ProviderHandler>) => {
    const controller = new AbortController();
    const report = runReportOf(args[3]);
    if (report) report.signal = controller.signal;
    const run = handler(...args);
    // Rejections after the deadline are expected and ignored.
    run.catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
      timer.unref?.();
    });
    try {
      const winner = await Promise.race([run.then((result) => ({ result })), deadline]);
      if (winner !== 'timeout') return winner.result;
    } finally {
      clearTimeout(timer);
    }
    controller.abort();
    // Only a handler that took the signal, through `reportSpentUsage`, can stop on it.
    if (report?.spentUsage === undefined) throw new Error('timeout');
    let grace: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      run.then(
        () => undefined,
        () => undefined,
      ),
      new Promise<void>((resolve) => {
        grace = setTimeout(resolve, ABORT_GRACE_MS);
        grace.unref?.();
      }),
    ]);
    clearTimeout(grace);
    throw new Error('timeout');
  }) as ProviderHandler;
  timed.providesFor = handler.providesFor;
  if (handler.captureContent !== undefined) {
    timed.captureContent = handler.captureContent;
  }
  return timed;
}

function handlerFor(
  config: AiConfigRep,
  meta: VariationMeta,
  handlers: ProviderHandler[],
): ProviderHandler | undefined {
  const provider = config.provider?.name;
  return provider ? findHandler(handlers, provider, normalizeMode(meta.mode)) : undefined;
}

function slotFor(reason: unknown): string | undefined {
  const r = asRecord(reason);
  if (r?.kind === 'FALLTHROUGH') {
    return 'fallthrough';
  }
  if (r?.kind === 'RULE_MATCH' && typeof r.ruleId === 'string') {
    return r.ruleId;
  }
  return undefined;
}

function isEntry(value: unknown): value is ShadowEntry {
  const e = asRecord(value);
  return (
    typeof e?.id === 'string' &&
    e.id !== '' &&
    typeof e.variationKey === 'string' &&
    e.variationKey !== '' &&
    typeof e.samplingRate === 'number' &&
    typeof e.endsAt === 'number'
  );
}

function parseVariation(value: unknown): { config: AiConfigRep; meta: VariationMeta } | undefined {
  const variation = asRecord(value);
  const meta = asRecord(variation?._ldMeta);
  if (!variation || meta?.enabled !== true) {
    return undefined;
  }
  // B never gets tools, so they are dropped before validation. Its judges stay: they score B's response.
  const { _ldMeta, tools: _tools, shadowConfiguration: _shadows, ...config } = variation;
  const parsed = parseAiConfig(config);
  return parsed.success ? { config: parsed.data, meta: meta as VariationMeta } : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
