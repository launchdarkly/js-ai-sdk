import { getClient } from './lifecycle.js';
import { captureContentFor, noteAiInvocation } from './sdk-options.js';
import { exposedToolKeys, HANDOFF_TOOL_PREFIX, renderTrajectory, TrajectoryRecorder } from './trajectory.js';
import type {
  AiConfigRep,
  GraphNode,
  LDClientInterface,
  LDContext,
  Message,
  ProviderHandler,
  TokenUsage,
  ToolHandlerFn,
  TrackData,
  VariationMeta,
} from './types.js';
import { NATIVE_TOOL_KEY, NativeTool } from './types.js';
import {
  NO_FEATURE_FLAG_EVENT_KEY,
  parseUsage,
  RUN_REPORT_KEY,
  type RunReport,
  SPAN_ATTRIBUTES_KEY,
  type SpanUsage,
} from './utils.js';

/**
 * Internal done event yielded by `executeAndStream`. Carries `trackData` so
 * that `model().stream()` can pass the same run ID to `runJudges`. This type
 * is not part of the public API; callers see the clean `StreamEvent` shape.
 */
export type ExecuteStreamDoneEvent = {
  type: 'done';
  response: string;
  usage: TokenUsage;
  trackData: TrackData;
  /** The invocation's rendered tool-call trajectory, for its judges' `message_history`. `''` with no tools. */
  trajectory: string;
};

export type ExecuteStreamEvent = { type: 'chunk'; text: string } | ExecuteStreamDoneEvent;

/**
 * Wraps each tool handler so that invoking it emits a `$ld:ai:tool_call` event
 * attributed to the current config/graph via `trackData`. The provider handlers
 * always call tools through the map we hand them, so this captures every tool
 * call with no provider-package changes and no user opt-in.
 *
 * `NativeTool` values are converted to tracking stubs: zero-arg functions that
 * emit `$ld:ai:tool_call` when called. The original `NativeTool` instance is
 * preserved on the stub via `NATIVE_TOOL_KEY` so handler packages can recover
 * the provider tool name (e.g. `'WebSearch'`) to wire up the PreToolUse hook.
 */
export const wrapToolHandlers = (
  toolHandlers: Record<string, ToolHandlerFn | NativeTool> | undefined,
  userContext: LDContext,
  trackData: TrackData,
  /** Maps the `$ld:ai:tool_call` key before it is tracked. Identity by default. */
  mapEventKey: (key: string) => string = (key) => key,
): Record<string, ToolHandlerFn> => {
  if (!toolHandlers) return Object.create(null);
  // Null prototype: a config tool named `toString` or `constructor` resolves to no handler.
  return Object.assign(
    Object.create(null),
    Object.fromEntries(
      Object.entries(toolHandlers).map(([name, fn]) => {
        if (fn instanceof NativeTool) {
          const stub = () => {
            getClient().track(mapEventKey('$ld:ai:tool_call'), userContext, { ...trackData, toolKey: name }, 1);
          };
          (stub as unknown as Record<symbol, unknown>)[NATIVE_TOOL_KEY] = fn;
          return [name, stub];
        }
        return [
          name,
          (...args: unknown[]) => {
            // Synthetic handoff tools (graph routing) are not real tool calls;
            // they must not pollute `$ld:ai:tool_call` metrics.
            if (!name.startsWith(HANDOFF_TOOL_PREFIX)) {
              getClient().track(mapEventKey('$ld:ai:tool_call'), userContext, { ...trackData, toolKey: name }, 1);
            }
            return (fn as (...args: unknown[]) => unknown)(...args);
          },
        ];
      }),
    ),
  );
};

/**
 * Narrows `toolHandlers` to the tools attached to the active variation: own
 * properties whose key is in `config.tools`. A registry holds the tools of every
 * variation, so this is the authorization boundary (SEC-9507): a tool name the
 * model returns can only reach a handler this variation was given.
 */
export const scopeToolHandlers = (
  config: Pick<AiConfigRep, 'tools'>,
  toolHandlers: Record<string, ToolHandlerFn | NativeTool> | undefined,
): Record<string, ToolHandlerFn | NativeTool> | undefined => {
  if (!toolHandlers) return undefined;
  return Object.fromEntries(
    Object.keys(config.tools ?? {})
      .filter((key) => Object.hasOwn(toolHandlers, key))
      .map((key) => [key, toolHandlers[key]]),
  );
};

/**
 * Wraps the tool map for one invocation: trajectory recording inside the
 * `$ld:ai:tool_call` wrapper, on the original map. That order matters. The
 * tracking wrapper turns a `NativeTool` into a callable stub that returns
 * nothing, so recording outside it would show a judge a native call with an
 * empty result; inside it, the recorder still sees the tool as native and
 * skips it. Neither wrapper disables the other.
 */
function instrumentTools(
  config: AiConfigRep,
  toolHandlers: Record<string, ToolHandlerFn | NativeTool> | undefined,
  userContext: LDContext,
  trackData: TrackData,
  mapEventKey?: (key: string) => string,
): { tools: Record<string, ToolHandlerFn>; recorder: TrajectoryRecorder } {
  // One recorder per invocation: invocations run concurrently against one map.
  const recorder = new TrajectoryRecorder();
  const scoped = scopeToolHandlers(config, toolHandlers);
  if (!scoped) return { tools: Object.create(null), recorder };
  const recorded = recorder.wrap(scoped, exposedToolKeys(config, scoped));
  return { tools: wrapToolHandlers(recorded, userContext, trackData, mapEventKey), recorder };
}

/**
 * Copies the pinned model-config identity (`modelKey`, `modelVersion`) from a
 * variation's `_ldMeta` into a shape that can be spread into `TrackData`.
 * Keys are omitted (not set to `undefined`) when absent; an empty `modelKey`
 * is treated as absent. `_ldMeta` is an untyped flag payload, so a
 * `modelVersion` that does not coerce to a finite integer is omitted rather
 * than emitted as `NaN`. Gonfalon's cost attribution reads these two fields
 * from every `$ld:ai:*` event payload.
 *
 * @internal Exported for the client package's own tests; adapters should use
 * {@link makeRunTrackData} or {@link makeNodeTrackData} instead.
 */
export const modelStampsFromMeta = (
  meta: VariationMeta | null | undefined,
): Pick<TrackData, 'modelKey' | 'modelVersion'> => {
  const stamps: Pick<TrackData, 'modelKey' | 'modelVersion'> = {};
  const modelKey: unknown = meta?.modelKey;
  if (typeof modelKey === 'string' && modelKey.length > 0) stamps.modelKey = modelKey;
  const raw: unknown = meta?.modelVersion;
  // `Number('')` and `Number('  ')` are 0, so blank strings must be rejected before coercion.
  if (typeof raw === 'number' || (typeof raw === 'string' && raw.trim().length > 0)) {
    const version = Number(raw);
    if (Number.isInteger(version)) stamps.modelVersion = version;
  }
  return stamps;
};

/**
 * Builds the standard tracking payload for a graph node event. Shared by all
 * native graph adapters (openai-agents, claude-agents, langchain-agents) so the
 * payload shape — including the `_ldMeta` model stamps — is defined once.
 */
export const makeNodeTrackData = (node: GraphNode, graphKey: string, runId: string): TrackData => ({
  runId,
  configKey: node.key,
  variationKey: node.meta.variationKey ?? '',
  version: node.meta.version ?? 1,
  modelName: node.config.model.name,
  providerName: node.config.provider.name,
  ...modelStampsFromMeta(node.meta),
  graphKey,
  environmentId: tryGetEnvironmentId(),
});

/**
 * Builds the tracking payload for a native graph run as a whole. The graph flag
 * is itself the AI Config the trace belongs to, so its key is both the config
 * key and the graph key — the same choice the client's own graph runner makes in
 * `graph.ts`. There is no model or variation to report: a graph flag carries a
 * topology, and `GraphDefinition` does not expose its `_ldMeta`.
 *
 * Native graph adapters pass this to `setLdSpanAttributes` so the
 * `launchdarkly.graph` span can be found by an AI Config Monitoring query, and
 * use it for their graph-level `$ld:ai:graph:*` events.
 *
 * @internal Exported for the native graph adapter packages only; not part of
 * the public API. The signature changes if `GraphDefinition` gains the graph
 * flag's variation metadata.
 */
export const makeGraphTrackData = (graphKey: string, runId: string): TrackData => ({
  runId,
  configKey: graphKey,
  variationKey: '',
  version: 1,
  modelName: '',
  providerName: '',
  graphKey,
  environmentId: tryGetEnvironmentId(),
});

/**
 * Reads the LaunchDarkly environment MongoDB ObjectId from the SDK's internal
 * feature store init metadata. This mirrors what the official OTel hook does
 * when it emits `feature_flag` events; we need it to set `feature_flag.set.id`
 * so the AI Config Monitoring tab can correlate traces to their config.
 *
 * Uses a private API that is stable across minor SDK versions. Returns
 * `undefined` gracefully on any failure (edge runtimes, custom clients, etc.).
 *
 * @internal Exported for this package's own modules (`graph.ts`); not part of
 * the public API.
 */
export function tryGetEnvironmentId(): string | undefined {
  try {
    // biome-ignore lint/suspicious/noExplicitAny: private LD SDK internals mirror what the SDK's own OTel hook accesses
    const featureStore = (getClient() as any)._featureStore;
    return featureStore?.getInitMetaData?.()?.environmentId as string | undefined;
  } catch {
    return undefined;
  }
}

/**
 * Builds the tracking payload for one run of an AI Config: a fresh run ID, the
 * variation identity, `_ldMeta` model stamps, and the environment ID that the
 * Monitoring tab needs to correlate traces. Adapters that run a config outside
 * `config().invoke()` (e.g. `vercelEvaluate`) use this so their events and spans
 * match the SDK's own.
 */
export const makeRunTrackData = ({
  configKey,
  config,
  meta,
  graphKey,
}: {
  configKey: string;
  config: AiConfigRep;
  meta: VariationMeta | null | undefined;
  graphKey?: string;
}): TrackData => ({
  runId: crypto.randomUUID(),
  configKey,
  variationKey: meta?.variationKey ?? '',
  version: meta?.version ?? 1,
  modelName: config.model.name ?? '',
  providerName: config.provider?.name ?? '',
  ...modelStampsFromMeta(meta),
  ...(graphKey ? { graphKey } : {}),
  environmentId: tryGetEnvironmentId(),
});

/**
 * The variables a handler receives. `ldContext`, `__ld` and `__ldValue` are SDK-owned, so a
 * caller-supplied value never survives: `__ldValue` is the evaluated variation for a handler
 * that captures content, and absent otherwise.
 */
const handlerVariables = (
  variables: Record<string, unknown> | undefined,
  userContext: LDContext,
  trackData: TrackData,
  handler: ProviderHandler,
  evaluatedValue: unknown,
): Record<string, unknown> => {
  const merged: Record<string, unknown> = { ...variables, ldContext: { ...userContext }, __ld: trackData };
  // The run report is the client's own: one the caller put in `variables` is never passed on.
  delete (merged as Record<symbol, unknown>)[RUN_REPORT_KEY];
  if (evaluatedValue !== undefined && captureContentFor(handler)) {
    merged.__ldValue = evaluatedValue;
  } else {
    delete merged.__ldValue;
  }
  return merged;
};

/**
 * Sends the token events for what a run spent, each skipped when 0. Used for a success, and for a
 * failure or cancellation that spent tokens before it ended: those were billed either way.
 */
const trackTokens = (track: (key: string, value: number) => void, usage: TokenUsage | undefined): void => {
  if (!usage) return;
  if (usage.total > 0) track('$ld:ai:tokens:total', usage.total);
  if (usage.input > 0) track('$ld:ai:tokens:input', usage.input);
  if (usage.output > 0) track('$ld:ai:tokens:output', usage.output);
};

/** What a handler reported spending before its run ended, as token counts. `undefined` when it reported nothing. */
const spentTokens = (report: RunReport | undefined): TokenUsage | undefined => {
  let spent: SpanUsage | undefined;
  try {
    spent = report?.spentUsage?.();
  } catch {
    return undefined;
  }
  if (!spent) return undefined;
  // `SpanUsage.input` already includes the cache buckets, so it is not folded again here.
  const input = Number(spent.input) || 0;
  const output = Number(spent.output) || 0;
  return { input, output, total: input + output };
};

export const executeAndTrack = async ({
  configKey,
  config,
  meta,
  userContext,
  handler,
  userInput,
  toolHandlers,
  variables,
  graphKey,
  history,
  evaluatedValue,
  runId,
  extraTrackData,
  spanAttributes,
  featureFlagEvent = true,
  mapEventKey = (key) => key,
  trackSpentOnFailure = false,
  clientFor,
}: {
  configKey: string;
  config: AiConfigRep;
  meta: VariationMeta;
  userContext: LDContext;
  handler: ProviderHandler;
  userInput?: string;
  toolHandlers?: Record<string, ToolHandlerFn | NativeTool>;
  variables?: Record<string, unknown>;
  graphKey?: string;
  history?: Message[];
  /**
   * The flag value as the LaunchDarkly SDK returned it, before parsing. Passed to the handler as
   * `variables.__ldValue` (not in `TrackData`, which is the `$ld:ai:*` event payload) so
   * `setLdSpanAttributes` can write `feature_flag.result.value`, but only when the handler has
   * `captureContent` on: the value holds the prompt. Omit it when there is none.
   */
  evaluatedValue?: unknown;
  runId?: string;
  extraTrackData?: Record<string, unknown>;
  spanAttributes?: Record<string, string | boolean>;
  /** `false` keeps the `feature_flag` event off the handler's root span. */
  featureFlagEvent?: boolean;
  /** Maps each generation, duration, token and tool-call event key before it is tracked. Identity by default. */
  mapEventKey?: (key: string) => string;
  /**
   * `true` sends, on a failure, the token events for what the handler spent before it failed, as
   * `config()` and shadow requests do. Off for judges, whose failures send no token events.
   */
  trackSpentOnFailure?: boolean;
  /**
   * Names the client each event goes to, from `liveClientScope()`. Shadow requests pass it so a run
   * that outlives `shutdown()` drops its events rather than sending them to a later client. The
   * current client by default.
   */
  clientFor?: () => LDClientInterface | undefined;
}): Promise<{ usage: TokenUsage; response: unknown; trackData: TrackData; trajectory: string }> => {
  const trackData = {
    ...makeRunTrackData({ configKey, config, meta, graphKey }),
    ...(runId && { runId }),
    ...extraTrackData,
  };

  const { tools: trackedToolHandlers, recorder } = instrumentTools(
    config,
    toolHandlers,
    userContext,
    trackData,
    mapEventKey,
  );
  const report: RunReport | undefined = trackSpentOnFailure ? {} : undefined;
  const mergedVariables = {
    ...handlerVariables(variables, userContext, trackData, handler, evaluatedValue),
    ...(spanAttributes && { [SPAN_ATTRIBUTES_KEY]: spanAttributes }),
    ...(!featureFlagEvent && { [NO_FEATURE_FLAG_EVENT_KEY]: true }),
    ...(report && { [RUN_REPORT_KEY]: report }),
  };

  // A `clientFor` that names no client drops the event: the run's client is gone or was replaced.
  const track = (key: string, value: number) =>
    (clientFor ? clientFor() : getClient())?.track(mapEventKey(key), userContext, trackData, value);
  const startTime = Date.now();
  let response: Awaited<ReturnType<ProviderHandler>>;

  try {
    noteAiInvocation();
    response = await handler(config, userInput, trackedToolHandlers, mergedVariables, history);
  } catch (err) {
    // A cancellation (an abort the handler raised) is a failure too, reported the same way.
    track('$ld:ai:duration:total', Date.now() - startTime);
    track('$ld:ai:generation:error', 1);
    // The tokens a failed call spent before it failed were billed, so they are tracked once.
    trackTokens(track, spentTokens(report));
    throw err;
  }

  track('$ld:ai:duration:total', Date.now() - startTime);
  track('$ld:ai:generation:success', 1);

  const usage = response.usage ? parseUsage(response.usage) : { total: 0, input: 0, output: 0 };
  trackTokens(track, usage);

  const rawOutput = response.output;
  return {
    usage,
    response: rawOutput !== undefined && rawOutput !== null ? rawOutput : '',
    trackData,
    // Rendered, not structural: `message_history` is the only consumer, and a
    // JudgeTask must survive structured clone.
    trajectory: renderTrajectory(recorder),
  };
};

/**
 * Streaming counterpart to `executeAndTrack`. Yields `{ type: 'chunk', text }`
 * events as the handler produces them, then emits a single
 * `{ type: 'done', response, usage, trackData }` event once the stream
 * completes and LD telemetry has been flushed.
 *
 * If the handler has no `.stream` implementation the blocking handler is
 * called and its full output is emitted as a single chunk before the done
 * event — callers never need to branch on streaming support.
 */
export async function* executeAndStream({
  configKey,
  config,
  meta,
  userContext,
  handler,
  userInput,
  toolHandlers,
  variables,
  graphKey,
  history,
  evaluatedValue,
  runId,
  reportCancellation = false,
}: {
  configKey: string;
  config: AiConfigRep;
  meta: VariationMeta;
  userContext: LDContext;
  handler: ProviderHandler;
  userInput?: string;
  toolHandlers?: Record<string, ToolHandlerFn | NativeTool>;
  variables?: Record<string, unknown>;
  graphKey?: string;
  history?: Message[];
  /**
   * The flag value as the LaunchDarkly SDK returned it, before parsing. Passed to the handler as
   * `variables.__ldValue` (not in `TrackData`, which is the `$ld:ai:*` event payload) so
   * `setLdSpanAttributes` can write `feature_flag.result.value`, but only when the handler has
   * `captureContent` on: the value holds the prompt. Omit it when there is none.
   */
  evaluatedValue?: unknown;
  runId?: string;
  /**
   * `true` reports a stream the app abandons before it finishes as a cancelled call: the
   * duration and `$ld:ai:generation:error`, once, with the token events for what it spent, and the
   * handler's root span ends ERROR with `error.type` `cancelled`. A failure also sends the tokens
   * it spent. `config().stream()` and `graph()` nodes pass it.
   */
  reportCancellation?: boolean;
}): AsyncGenerator<ExecuteStreamEvent> {
  const trackData = { ...makeRunTrackData({ configKey, config, meta, graphKey }), ...(runId && { runId }) };

  const { tools: trackedToolHandlers, recorder } = instrumentTools(config, toolHandlers, userContext, trackData);
  const report: RunReport | undefined = reportCancellation ? {} : undefined;
  const mergedVariables = {
    ...handlerVariables(variables, userContext, trackData, handler, evaluatedValue),
    ...(report && { [RUN_REPORT_KEY]: report }),
  };

  const track = (key: string, value: number) => getClient().track(key, userContext, trackData, value);
  const startTime = Date.now();
  let fullText = '';
  let rawUsage: Record<string, unknown> = {};
  // Usage the handler has handed back in full: its `done` event, or the blocking handler's result.
  let finalUsage: TokenUsage | undefined;
  // `running` until the handler finishes or throws. Still `running` in `finally` means the app
  // stopped reading: the generator was returned at a `yield`, which runs `finally` and skips `catch`.
  let state: 'running' | 'finished' | 'failed' = 'running';
  const trackFailure = () => {
    track('$ld:ai:duration:total', Date.now() - startTime);
    track('$ld:ai:generation:error', 1);
    if (report) trackTokens(track, finalUsage ?? spentTokens(report));
  };

  try {
    noteAiInvocation();
    if (handler.stream) {
      for await (const event of handler.stream(config, userInput, trackedToolHandlers, mergedVariables, history)) {
        if (event.type === 'chunk') {
          fullText += event.text;
          yield { type: 'chunk', text: event.text };
        } else if (event.type === 'done') {
          if (event.output !== undefined) {
            const out = event.output;
            fullText = typeof out === 'string' ? out : out != null ? JSON.stringify(out) : '';
          }
          rawUsage = event.usage;
          finalUsage = parseUsage(rawUsage);
        }
      }
    } else {
      const result = await handler(config, userInput, trackedToolHandlers, mergedVariables, history);
      const out = result.output;
      // Streaming ignores outputFormat — always produce a string chunk.
      fullText = typeof out === 'string' ? out : out != null ? JSON.stringify(out) : '';
      rawUsage = result.usage ?? {};
      finalUsage = parseUsage(rawUsage);
      if (fullText) yield { type: 'chunk', text: fullText };
    }
    state = 'finished';
  } catch (err) {
    state = 'failed';
    trackFailure();
    throw err;
  } finally {
    // Abandoned: a cancelled call, reported as a failure once, with what it spent.
    if (state === 'running' && report) trackFailure();
  }

  track('$ld:ai:duration:total', Date.now() - startTime);
  track('$ld:ai:generation:success', 1);

  const usage = parseUsage(rawUsage);
  trackTokens(track, usage);

  yield { type: 'done', response: fullText, usage, trackData, trajectory: renderTrajectory(recorder) };
}
