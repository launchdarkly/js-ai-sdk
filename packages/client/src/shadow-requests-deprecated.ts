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

/** @deprecated Use `ConfigArgs` with `config()`, which takes `shadowTimeoutSeconds` and `skipShadows`. Kept until the next major release. */
export type ShadowConfigArgs = ConfigArgs & {
  /**
   * How long, in milliseconds, a shadow request may run before it is tracked as a timeout.
   * Default 30000. Must be finite, greater than 0 and at most 2147483647.
   *
   * @deprecated Pass `shadowTimeoutSeconds` to `config()`. This value is divided by 1000 and
   * passed as `shadowTimeoutSeconds`; when both are set, this one wins.
   */
  shadowTimeoutMs?: number;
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
export function shadowConfig({ onTask, shadowTimeoutMs, ...rest }: ShadowConfigArgs) {
  const args = withTimeoutSeconds(rest, shadowTimeoutMs);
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

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/** The deprecated `shadowTimeoutMs`, checked under its own name and passed to `config()` in seconds. */
function withTimeoutSeconds(args: ConfigArgs, shadowTimeoutMs: number | undefined): ConfigArgs {
  if (shadowTimeoutMs === undefined) {
    return args;
  }
  if (!(Number.isFinite(shadowTimeoutMs) && shadowTimeoutMs > 0 && shadowTimeoutMs <= MAX_TIMEOUT_MS)) {
    throw new RangeError(
      `shadowTimeoutMs must be greater than 0 and at most ${MAX_TIMEOUT_MS}, got ${shadowTimeoutMs}`,
    );
  }
  return { ...args, shadowTimeoutSeconds: shadowTimeoutMs / 1000 };
}

/**
 * Runs one {@link ShadowTask}. Never rejects: a failure is returned in `error`.
 *
 * @deprecated Use `runShadow()` from `@launchdarkly/ai-server`. Kept until the next major release.
 */
export function runShadow(task: ShadowTask, handlers: ProviderHandler[]): Promise<ShadowResult> {
  return coreRunShadow(task, handlers);
}
