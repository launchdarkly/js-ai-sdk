import { context as otelContext } from '@opentelemetry/api';

import { bindConversationId } from './conversation.js';
import { buildJudgeTasksInternal, runJudges } from './judges.js';
import { resolveHandlers, resolveTools } from './registry.js';
import { reportUsage } from './sdk-usage.js';
import {
  assertShadowTimeout,
  DEFAULT_SHADOW_TIMEOUT_SECONDS,
  evaluateWithShadows,
  prepareShadowTasks,
  type ShadowEvaluation,
  type ShadowRequest,
  startShadow,
} from './shadow-requests.js';
import { type ExecuteStreamDoneEvent, executeAndStream, executeAndTrack } from './tracking.js';
import type {
  AiConfigRep,
  ConfigArgs,
  LDContext,
  Message,
  ProviderHandler,
  ProviderResponse,
  ShadowTask,
  StreamEvent,
  VariationMeta,
} from './types.js';
import { coversProviderName, normalizeMode, resolveOutputFormatResponse, selectModeHandler } from './utils.js';

export type { AiConfigRep };

/**
 * Selects a handler from `resolvedHandlers` based on the variation's provider
 * and mode. Throws if no match is found.
 */
function selectHandler(
  config: AiConfigRep,
  meta: VariationMeta,
  resolvedHandlers: ProviderHandler[] | undefined,
): ProviderHandler {
  const provider = config.provider?.name;
  const mode = meta.mode;

  if (!provider) throw new Error('Provider not found');
  const normalizedMode = normalizeMode(mode);

  const chosen = resolvedHandlers ? selectModeHandler(resolvedHandlers, provider, normalizedMode) : undefined;
  if (chosen) return chosen;

  if (!resolvedHandlers?.some((handler) => coversProviderName(handler, provider))) {
    throw new Error(`Handler for provider ${provider} not found`);
  }
  throw new Error(`Handler for provider ${provider} with mode ${normalizedMode} not found`);
}

/**
 * {@link config} without the `$ld:ai:sdk:usage` report: the returned `invoke`
 * and `stream` do not report. Package wrappers call this so a wrapper call
 * reports only the wrapper's own helper.
 *
 * It also runs the shadow requests LaunchDarkly attached to the rule or
 * fallthrough that served the call. Shadows start once the served variation
 * has returned (or its stream has reached `done`), never delay it, and never
 * run when it fails. With `skipShadows`, they are returned as `shadowTasks`
 * instead.
 *
 * @internal Exported for the LaunchDarkly handler packages; applications should
 * call {@link config}.
 */
export const configInternal = (input: ConfigArgs) => {
  const { skipShadows = false, shadowTimeoutSeconds = DEFAULT_SHADOW_TIMEOUT_SECONDS } = input;
  assertShadowTimeout(shadowTimeoutSeconds);
  const localHandlers = input.handler === undefined ? undefined : [input.handler].flat();

  /** One served call: its run, and the shadows of the variation it evaluated. */
  function served() {
    const state: { evaluation?: ShadowEvaluation } = {};
    const run = configFromVariation(input, async (context) => {
      state.evaluation = await evaluateWithShadows(input.key, context);
      return state.evaluation;
    });
    /** Returns the sampled shadows with `skipShadows`; otherwise starts them and returns none. */
    const shadows = (request: ShadowRequest): ShadowTask[] => {
      if (!state.evaluation) return [];
      const handlers = resolveHandlers(input.registry, localHandlers) ?? [];
      const tasks = prepareShadowTasks(input.key, state.evaluation, request, handlers, shadowTimeoutSeconds);
      if (skipShadows) return tasks;
      for (const task of tasks) startShadow(task, handlers);
      return [];
    };
    return { run, shadows };
  }

  async function invoke<T = string>(
    userInput: string | undefined,
    context: LDContext,
    variables?: Record<string, unknown>,
    history?: Message[],
  ): Promise<ProviderResponse<T>> {
    const { run, shadows } = served();
    const response = await run.invoke<T>(userInput, context, variables, history);
    const shadowTasks = shadows({ userInput, context, variables, history });
    return skipShadows ? { ...response, shadowTasks } : response;
  }

  function stream(
    userInput: string | undefined,
    context: LDContext,
    variables?: Record<string, unknown>,
    history?: Message[],
  ): AsyncGenerator<StreamEvent> {
    const { run, shadows } = served();
    // Shadows are parented to the caller's trace and conversation, not to wherever the stream is iterated.
    const callerContext = otelContext.active();
    const events = run.stream(userInput, context, variables, history);
    return (async function* () {
      for await (const event of events) {
        if (event.type === 'done') {
          const shadowTasks = otelContext.with(callerContext, () =>
            shadows({ userInput, context, variables, history }),
          );
          yield skipShadows ? { ...event, shadowTasks } : event;
        } else {
          yield event;
        }
      }
    })();
  }

  return { invoke, stream };
};

/** @internal {@link configInternal} on the variation `evaluate` returns, instead of on a flag evaluation. */
export const configFromVariation = (
  { key, handler, toolHandlers, registry, skipJudges = false }: ConfigArgs,
  evaluate: (
    context: LDContext,
  ) => Promise<{ config: AiConfigRep; meta: VariationMeta; value?: unknown; runId?: string }>,
) => {
  const normalizeHandlers = (): ProviderHandler[] | undefined => {
    if (handler === undefined) return undefined;
    return Array.isArray(handler) ? handler : [handler];
  };

  async function invoke<T = string>(
    userInput: string | undefined,
    context: LDContext,
    variables?: Record<string, unknown>,
    history?: Message[],
  ): Promise<ProviderResponse<T>> {
    const resolvedHandlerArray = resolveHandlers(registry, normalizeHandlers());
    const resolvedTools = resolveTools(registry, toolHandlers);

    const { config: aiConfig, meta, value: evaluatedValue, runId } = await evaluate(context);
    const resolvedHandler = selectHandler(aiConfig, meta, resolvedHandlerArray);

    const {
      response: rawResponse,
      usage: llmUsage,
      trackData: baseTrackData,
      trajectory,
    } = await executeAndTrack({
      configKey: key,
      config: aiConfig,
      meta,
      userContext: context,
      handler: resolvedHandler,
      userInput,
      toolHandlers: resolvedTools,
      variables,
      history,
      evaluatedValue,
      runId,
      trackSpentOnFailure: true,
    });

    const parsedResponse = resolveOutputFormatResponse(rawResponse, aiConfig.outputFormat);

    const llmResponseStr = typeof parsedResponse === 'string' ? parsedResponse : JSON.stringify(parsedResponse);

    if (skipJudges) {
      const judgeTasks = await buildJudgeTasksInternal({
        config: aiConfig,
        userContext: context,
        handler: resolvedHandler,
        handlers: resolvedHandlerArray,
        llmResponse: llmResponseStr,
        baseTrackData,
        userInput,
        trajectory,
      });
      return {
        response: parsedResponse as T,
        usage: llmUsage,
        trackData: baseTrackData,
        judgeTasks,
      };
    }

    const judgeResults = await runJudges({
      config: aiConfig,
      userContext: context,
      handler: resolvedHandler,
      handlers: resolvedHandlerArray,
      userInput,
      llmResponse: llmResponseStr,
      baseTrackData,
      toolHandlers: resolvedTools,
      trajectory,
    });

    return {
      response: parsedResponse as T,
      usage: llmUsage,
      judgeResults,
      trackData: baseTrackData,
    };
  }

  /**
   * Not an `async function*`: the body of a generator does not run until the first `next()`, by
   * which point a `withConversationId` scope wrapped around this call has already exited. Binding
   * here — at call time — is what lets a caller hand the generator off and iterate it later.
   */
  function stream(
    userInput: string | undefined,
    context: LDContext,
    variables?: Record<string, unknown>,
    history?: Message[],
  ): AsyncGenerator<StreamEvent> {
    return bindConversationId(streamEvents(userInput, context, variables, history));
  }

  async function* streamEvents(
    userInput: string | undefined,
    context: LDContext,
    variables?: Record<string, unknown>,
    history?: Message[],
  ): AsyncGenerator<StreamEvent> {
    const resolvedHandlerArray = resolveHandlers(registry, normalizeHandlers());
    const resolvedTools = resolveTools(registry, toolHandlers);

    const { config: aiConfig, meta, value: evaluatedValue, runId } = await evaluate(context);
    const resolvedHandler = selectHandler(aiConfig, meta, resolvedHandlerArray);

    let doneEvent: ExecuteStreamDoneEvent | undefined;

    for await (const event of executeAndStream({
      configKey: key,
      config: aiConfig,
      meta,
      userContext: context,
      handler: resolvedHandler,
      userInput,
      toolHandlers: resolvedTools,
      variables,
      history,
      evaluatedValue,
      runId,
      reportCancellation: true,
    })) {
      if (event.type === 'chunk') {
        yield event;
      } else {
        doneEvent = event;
      }
    }

    if (doneEvent) {
      const judgeResults = skipJudges
        ? {}
        : await runJudges({
            config: aiConfig,
            userContext: context,
            handler: resolvedHandler,
            handlers: resolvedHandlerArray,
            userInput,
            llmResponse: doneEvent.response,
            baseTrackData: doneEvent.trackData,
            toolHandlers: resolvedTools,
            trajectory: doneEvent.trajectory,
          });
      yield {
        type: 'done',
        response: doneEvent.response,
        usage: doneEvent.usage,
        judgeResults: Object.keys(judgeResults).length > 0 ? judgeResults : undefined,
      };
    }
  }

  return { invoke, stream };
};

export const config = (args: ConfigArgs) => {
  const inner = configInternal(args);

  async function invoke<T = string>(
    userInput: string | undefined,
    context: LDContext,
    variables?: Record<string, unknown>,
    history?: Message[],
  ): Promise<ProviderResponse<T>> {
    reportUsage('client.config.invoke');
    return inner.invoke<T>(userInput, context, variables, history);
  }

  /** Reports at call time, before any iteration; the internal stream binds the conversation id. */
  function stream(
    userInput: string | undefined,
    context: LDContext,
    variables?: Record<string, unknown>,
    history?: Message[],
  ): AsyncGenerator<StreamEvent> {
    reportUsage('client.config.stream');
    return inner.stream(userInput, context, variables, history);
  }

  return { invoke, stream };
};
