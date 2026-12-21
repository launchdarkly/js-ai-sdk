/**
 * Cleanup hooks that `shutdown()` runs.
 *
 * A feature module (today, Agent Skills) registers its own cleanup when it
 * loads, and `shutdown()` runs whatever is registered, so `lifecycle.ts` never
 * imports a feature module. Agent Skills is now core, so this is no longer
 * about keeping core free of experimental imports. It stays for two reasons:
 * `lifecycle.ts` stays independent of the skills modules, so they can be
 * loaded lazily, and the `globalThis` slot below clears state across duplicate
 * package copies.
 *
 * Hooks live on a `globalThis` symbol slot, so a hook registered from one
 * bundle (or a second copy of this package) is run by another's `shutdown()`.
 */

const SHUTDOWN_HOOKS_KEY = Symbol.for('@launchdarkly/ai-server:shutdown-hooks');

type ShutdownHook = () => void | Promise<void>;

function getHooks(): Map<string, ShutdownHook> {
  // biome-ignore lint/suspicious/noExplicitAny: symbol-keyed property on globalThis has no typed accessor
  const g = globalThis as any;
  if (!g[SHUTDOWN_HOOKS_KEY]) {
    g[SHUTDOWN_HOOKS_KEY] = new Map();
  }
  return g[SHUTDOWN_HOOKS_KEY];
}

/**
 * Registers `hook` to run on every `shutdown()`, including before a client
 * exists. Keyed by `name`, so a second module instance registering the same
 * feature replaces the first hook rather than adding another. A hook that
 * returns a promise is awaited before `shutdown()` flushes the client.
 */
export function registerShutdownHook(name: string, hook: ShutdownHook): void {
  getHooks().set(name, hook);
}

/**
 * Runs every registered hook, synchronously, and returns a promise for the
 * ones that returned a promise. A feature's cleanup must not break
 * `shutdown()`, so a hook that throws or rejects is logged and the rest still
 * run.
 */
export function runShutdownHooks(): Promise<void> {
  const pending: Promise<unknown>[] = [];
  const warn = (name: string, err: unknown) =>
    // biome-ignore lint/suspicious/noConsole: this package has no logger abstraction; a failed cleanup must be visible
    console.warn(`[LaunchDarkly] Clearing ${name} state failed during shutdown; continuing.`, err);
  for (const [name, hook] of getHooks()) {
    try {
      const result = hook();
      if (result && typeof result.then === 'function') pending.push(result.catch((err) => warn(name, err)));
    } catch (err) {
      warn(name, err);
    }
  }
  return Promise.all(pending).then(() => undefined);
}
