/**
 * The experimental shadow request names, kept on `@launchdarkly/ai-server/experimental`
 * until the next major release. Shadow requests are part of `config()` now; each name
 * here delegates to the core one.
 */
import { config } from './client.js';
import { runShadow as coreRunShadow } from './shadow-requests.js';
import type {
  ConfigArgs,
  ShadowResult as CoreShadowResult,
  ShadowTask as CoreShadowTask,
  LDContext,
  Message,
  ProviderHandler,
  ProviderResponse,
  StreamEvent,
} from './types.js';

/** @deprecated Import `ShadowTask` from `@launchdarkly/ai-server`. Kept until the next major release. */
export type ShadowTask = CoreShadowTask;

/** @deprecated Import `ShadowResult` from `@launchdarkly/ai-server`. Kept until the next major release. */
export type ShadowResult = CoreShadowResult;

/** @deprecated Use `ConfigArgs` with `config()`, which takes `shadowTimeoutMs` and `skipShadows`. Kept until the next major release. */
export type ShadowConfigArgs = ConfigArgs & {
  /**
   * Run shadows yourself: called once per sampled shadow, instead of running it in the background.
   *
   * @deprecated Pass `skipShadows: true` to `config()` and run each of the returned `shadowTasks`.
   */
  onTask?: (task: ShadowTask) => void;
};

/**
 * Like `config()`, which now runs shadow requests itself.
 *
 * @deprecated Use `config()` from `@launchdarkly/ai-server`. In place of `onTask`,
 * pass `skipShadows: true` and run each of the returned `shadowTasks` with `runShadow()`.
 * Kept until the next major release.
 */
export function shadowConfig({ onTask, ...args }: ShadowConfigArgs) {
  if (!onTask) {
    return config(args);
  }
  const served = config({ ...args, skipShadows: true });
  const handOff = (tasks: ShadowTask[] | undefined) => {
    for (const task of tasks ?? []) {
      try {
        onTask(task);
      } catch (err) {
        // biome-ignore lint/suspicious/noConsole: this package has no logger abstraction; a failed callback must be visible
        console.warn('[LaunchDarkly] The shadow requests onTask callback failed.', err);
      }
    }
  };

  async function invoke<T = string>(
    userInput: string | undefined,
    context: LDContext,
    variables?: Record<string, unknown>,
    history?: Message[],
  ): Promise<ProviderResponse<T>> {
    const { shadowTasks, ...response } = await served.invoke<T>(userInput, context, variables, history);
    handOff(shadowTasks);
    return response;
  }

  function stream(
    userInput: string | undefined,
    context: LDContext,
    variables?: Record<string, unknown>,
    history?: Message[],
  ): AsyncGenerator<StreamEvent> {
    const events = served.stream(userInput, context, variables, history);
    return (async function* () {
      for await (const event of events) {
        if (event.type === 'done') {
          const { shadowTasks, ...done } = event;
          handOff(shadowTasks);
          yield done;
        } else {
          yield event;
        }
      }
    })();
  }

  return { invoke, stream };
}

/**
 * Runs one {@link ShadowTask}. Never rejects: a failure is returned in `error`.
 *
 * @deprecated Use `runShadow()` from `@launchdarkly/ai-server`. Kept until the next major release.
 */
export function runShadow(task: ShadowTask, handlers: ProviderHandler[]): Promise<ShadowResult> {
  return coreRunShadow(task, handlers);
}
