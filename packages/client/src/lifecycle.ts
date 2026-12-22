import { context, propagation, trace } from '@opentelemetry/api';
import { ConversationIdSpanProcessor, contextManagerStoresValues } from './conversation.js';
import {
  describeImportFailure,
  isEsmInteropError,
  moduleNameFromError,
  resetEsmExternalizationWarning,
  warnEsmExternalizationOnce,
} from './import-diagnostics.js';
import { flushAiSdkInfo, resetAiSdkInfo } from './sdk-info.js';
import { resetSdkOptions } from './sdk-options.js';
import { flushSdkUsage, reportUsage, resetSdkUsage } from './sdk-usage.js';
import { runShutdownHooks } from './shutdown-hooks.js';
import { withSkillTools } from './skills-tools.js';
import type { AiConfigRep, InitBaseClientOptions, LDClientInterface, LDContext, VariationMeta } from './types.js';
import { parseAiConfig } from './types.js';

const LD_DEFAULT_OTLP_ENDPOINT = 'https://otel.observability.app.launchdarkly.com';

/**
 * Reads an environment variable, treating empty/whitespace-only values as unset.
 * `.env.example` ships several optional vars blank (e.g. `OTEL_EXPORTER_OTLP_ENDPOINT=`),
 * and `??` does not fall through on empty strings — so a copied-verbatim `.env` would
 * otherwise defeat the built-in defaults. Returning `undefined` here restores them.
 */
function env(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

// biome-ignore lint/suspicious/noExplicitAny: OTel tracer provider loaded via dynamic import with no static type
let tracerProvider: any | null = null;

interface OtelGlobals {
  trace: boolean;
  context: boolean;
  propagation: boolean;
}

const NO_OTEL_GLOBALS: OtelGlobals = { trace: false, context: false, propagation: false };

/**
 * Which of OTel's process-global registrations `setupTelemetry` actually took.
 *
 * Each global is one-shot: a second registration is refused, with an
 * "Attempted duplicate registration of API" diag error, until the first is
 * disabled. So `shutdownTelemetry` must release them, or an init/shutdown/init
 * cycle routes every later span to the provider it just shut down. But it may
 * release only these: having built a provider does not mean we own the global,
 * since another library may have registered first, and disabling theirs would
 * tear down the host application's tracing.
 */
let ownedOtelGlobals: OtelGlobals = NO_OTEL_GLOBALS;

/**
 * Counts `shutdownTelemetry` calls, so a `setupTelemetry` that was still
 * awaiting its imports when one ran can tell, and build nothing. At that point
 * there was no provider to tear down, so the teardown could not stop it.
 */
let telemetryTeardowns = 0;

/** Where every copy of `@opentelemetry/api` 1.x in the process keeps the globals it registers. */
const OTEL_API_REGISTRY = Symbol.for('opentelemetry.js.api.1');

/** Reset by `shutdownTelemetry`, so each init/shutdown cycle can report it once. */
let warnedAboutUnreadableOtelApi = false;

/**
 * Whether config evaluations can stop checking the OTel globals: this SDK has warned, or both the
 * tracer provider and the context manager are registered and usable. Each global is one-shot, so
 * neither can change until it is disabled. Reset by `shutdownTelemetry`.
 */
let otelApiCheckSettled = false;

/** Which OTel globals this SDK's copy of `@opentelemetry/api` cannot use, and who registered them. */
interface OtelApiSkew {
  /** The version of the API that holds the OTel registry. */
  version: string;
  /** This SDK's spans are no-ops, and every `feature_flag` event on them is dropped. */
  tracer: boolean;
  /** `context.active()` is always the root, so nothing this SDK keeps in the context survives. */
  context: boolean;
}

/**
 * Which OTel globals this SDK's copy of `@opentelemetry/api` cannot use, when
 * another copy holds the OTel registry; `undefined` when it can use them all.
 *
 * Every copy shares the registry, but a copy reads it only when the copy that
 * created it is the same minor version or newer, and registers into it only
 * when the versions match exactly. Neither refusal logs anywhere a user would
 * see. An unreadable tracer provider drops every span and `feature_flag` event
 * this SDK emits; a context manager it can neither read nor register leaves
 * `context.active()` always the root, so spans stop nesting and lose the
 * conversation ID, even while a readable provider still exports them.
 *
 * Only a version mismatch counts, not a global nobody registered. A registered
 * global is unusable when this copy resolves something else in its place. With
 * `owned` (the registrations this SDK just attempted), a refused one is unusable
 * too when nothing held it, since only a version mismatch refuses that.
 */
function otelApiSkew(owned?: OtelGlobals): OtelApiSkew | undefined {
  // biome-ignore lint/suspicious/noExplicitAny: the registry is an untyped, process-global object
  const registry = (globalThis as any)[OTEL_API_REGISTRY];
  if (registry?.version == null) return undefined;
  const tracerUnusable =
    registry.trace != null ? trace.getTracerProvider() !== registry.trace : owned !== undefined && !owned.trace;
  const contextUnusable =
    registry.context != null ? !owned?.context && !contextManagerStoresValues() : owned !== undefined && !owned.context;
  return tracerUnusable || contextUnusable
    ? { version: String(registry.version), tracer: tracerUnusable, context: contextUnusable }
    : undefined;
}

/**
 * Warns, once per init/shutdown cycle, when this SDK cannot use the OTel
 * globals; see {@link otelApiSkew}. Returns what it found, so the caller can
 * skip a warning that would misdirect.
 */
function warnIfOtelApiUnreadable(owned?: OtelGlobals): OtelApiSkew | undefined {
  const skew = otelApiSkew(owned);
  if (skew === undefined) return undefined;
  if (!warnedAboutUnreadableOtelApi) {
    warnedAboutUnreadableOtelApi = true;
    const effect = skew.tracer
      ? "and this SDK's copy of the API cannot use them, so its spans and their feature_flag events " +
        'are dropped and AI Configs will show no traces from this process.'
      : "and this SDK's copy of the API cannot use a context manager there. " +
        'Its spans still reach the tracer provider, if one is registered, but the active context is ' +
        'always empty: they do not nest under the active span or one another, and they lose the ' +
        'conversation ID and other attributes this SDK keeps in the context.';
    // biome-ignore lint/suspicious/noConsole: OTel reports neither refusal anywhere a user would see
    console.warn(
      `[LaunchDarkly] The OpenTelemetry globals were registered by @opentelemetry/api ${skew.version}, ` +
        effect +
        ' A copy of the API reads the globals only when they were registered by the same minor ' +
        'version or newer, and adds its own only when the versions match exactly. Run ' +
        '`npm ls @opentelemetry/api` to find the other copy, and make the application resolve a ' +
        'single version.',
    );
  }
  return skew;
}

const LD_OTEL_PEER_DEPS = [
  '@opentelemetry/sdk-trace-node',
  '@opentelemetry/sdk-trace-base',
  '@opentelemetry/exporter-trace-otlp-http',
  '@opentelemetry/otlp-exporter-base',
  '@opentelemetry/resources',
  '@opentelemetry/context-async-hooks',
  '@opentelemetry/core',
].join(' ');

/**
 * Configures and registers the OTel tracer provider with an OTLP HTTP exporter.
 * The OTel SDK packages are optional peer dependencies loaded via dynamic import.
 * If any are missing, telemetry is silently disabled and a console.warn is emitted
 * with the npm install command to enable it.
 *
 * Resolves to the provider this call built, or `null` when it built none, so a
 * failed init can tell whether the current provider is its own to tear down.
 */
// biome-ignore lint/suspicious/noExplicitAny: OTel tracer provider loaded via dynamic import with no static type
async function setupTelemetry(options: InitBaseClientOptions, sdkKey: string): Promise<any | null> {
  const teardownsAtStart = telemetryTeardowns;
  // biome-ignore lint/suspicious/noExplicitAny: optional OTel peer deps loaded via dynamic import with no static types
  let NodeTracerProvider: any,
    // biome-ignore lint/suspicious/noExplicitAny: optional OTel peer deps loaded via dynamic import with no static types
    BatchSpanProcessor: any,
    // biome-ignore lint/suspicious/noExplicitAny: optional OTel peer deps loaded via dynamic import with no static types
    OTLPTraceExporter: any,
    // biome-ignore lint/suspicious/noExplicitAny: optional OTel peer deps loaded via dynamic import with no static types
    CompressionAlgorithm: any,
    // biome-ignore lint/suspicious/noExplicitAny: optional OTel peer deps loaded via dynamic import with no static types
    resourceFromAttributes: any,
    // biome-ignore lint/suspicious/noExplicitAny: optional OTel peer deps loaded via dynamic import with no static types
    AsyncLocalStorageContextManager: any,
    // biome-ignore lint/suspicious/noExplicitAny: optional OTel peer deps loaded via dynamic import with no static types
    CompositePropagator: any,
    // biome-ignore lint/suspicious/noExplicitAny: optional OTel peer deps loaded via dynamic import with no static types
    W3CBaggagePropagator: any,
    // biome-ignore lint/suspicious/noExplicitAny: optional OTel peer deps loaded via dynamic import with no static types
    W3CTraceContextPropagator: any;

  try {
    ({ NodeTracerProvider } = await import('@opentelemetry/sdk-trace-node'));
    ({ BatchSpanProcessor } = await import('@opentelemetry/sdk-trace-base'));
    ({ OTLPTraceExporter } = await import('@opentelemetry/exporter-trace-otlp-http'));
    ({ CompressionAlgorithm } = await import('@opentelemetry/otlp-exporter-base'));
    ({ resourceFromAttributes } = await import('@opentelemetry/resources'));
    ({ AsyncLocalStorageContextManager } = await import('@opentelemetry/context-async-hooks'));
    ({ CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } = await import('@opentelemetry/core'));
  } catch (err) {
    if (isEsmInteropError(err)) {
      warnEsmExternalizationOnce(moduleNameFromError(err, 'an OpenTelemetry SDK package'), err);
      return;
    }
    // Another library's tracing is the only way this SDK's spans can leave the process, and when
    // it is unusable, installing these packages would not help: under API 1.10 they cannot even
    // install, since OTel SDK 2.x peers on `@opentelemetry/api <1.10.0`.
    if (warnIfOtelApiUnreadable()) return null;
    // biome-ignore lint/suspicious/noConsole: intentional warning when optional OTel peer deps are missing
    console.warn(
      '[LaunchDarkly] Telemetry is disabled because one or more OpenTelemetry SDK ' +
        'packages are not installed. To enable, run:\n' +
        '  npm install @launchdarkly/ai-otel\n' +
        `or install the packages individually:\n  npm install ${LD_OTEL_PEER_DEPS}`,
    );
    return null;
  }

  // One provider at a time. A second would be refused the global registration,
  // so it would receive no spans while replacing the handle `shutdownTelemetry`
  // flushes, leaking the live one. A BYOC call made while an options-path init
  // is still in flight reuses that attempt's provider, as OTel itself would; a
  // failed init has already torn its own down.
  // Checked after the imports, since nothing between here and the assignment
  // below awaits.
  if (tracerProvider) return null;

  // A teardown ran while the imports were pending: `shutdown()` abandoned the
  // init this setup belongs to, or the application stopped telemetry itself.
  // Either way, a provider built now would outlive it, and the next init would
  // reuse it with this attempt's options (its sdkKey as launchdarkly.project_id).
  if (telemetryTeardowns !== teardownsAtStart) return null;

  const baseEndpoint = options.otlpEndpoint ?? env('OTEL_EXPORTER_OTLP_ENDPOINT') ?? LD_DEFAULT_OTLP_ENDPOINT;

  const exporter = new OTLPTraceExporter({
    url: `${baseEndpoint.replace(/\/$/, '')}/v1/traces`,
    compression: CompressionAlgorithm.GZIP,
  });

  const resource = resourceFromAttributes({
    'service.name': options.serviceName ?? process.env.LD_SERVICE_NAME ?? 'nodejs-sdk',
    // Required for the LaunchDarkly (Highlight.io-based) OTLP backend to route traces.
    'launchdarkly.project_id': sdkKey,
    ...(options.environment || process.env.LD_ENVIRONMENT
      ? { 'deployment.environment': options.environment ?? process.env.LD_ENVIRONMENT }
      : {}),
  });

  const provider = new NodeTracerProvider({
    resource,
    spanProcessors: [new ConversationIdSpanProcessor(), new BatchSpanProcessor(exporter)],
  });

  // What `provider.register()` does, one global at a time, because each setter
  // reports whether it took the global and `register()` discards that.
  const contextManager = new AsyncLocalStorageContextManager();
  contextManager.enable();
  const owned: OtelGlobals = {
    trace: trace.setGlobalTracerProvider(provider),
    context: context.setGlobalContextManager(contextManager),
    propagation: propagation.setGlobalPropagator(
      new CompositePropagator({
        propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
      }),
    ),
  };
  if (!owned.context) contextManager.disable();
  // Spans do reach that provider unless this SDK cannot read it, which the skew warning reports.
  if (!warnIfOtelApiUnreadable(owned)?.tracer && !owned.trace) {
    // biome-ignore lint/suspicious/noConsole: OTel's own refusal goes to its diag logger, which is unset by default
    console.warn(
      '[LaunchDarkly] An OpenTelemetry tracer provider was already registered by something ' +
        "else in this process, so LaunchDarkly's telemetry options are not in effect; spans " +
        'go wherever that provider sends them.',
    );
  }

  tracerProvider = provider;
  ownedOtelGlobals = owned;
  return provider;
}

/**
 * Waits until the OTel tracer provider is registered in the global OTel context.
 * With our synchronous `setupTelemetry`, this resolves immediately on the first
 * check. The polling loop is retained for compatibility with callers that rely
 * on this function during startup.
 */
export async function waitForTelemetry(timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      // biome-ignore lint/suspicious/noExplicitAny: accessing _delegate which is not in OTel's public API
      const provider = trace.getTracerProvider() as any;
      const isReady = !('_delegate' in provider) || provider._delegate != null;
      if (isReady) return resolve();
      if (Date.now() - start >= timeoutMs) {
        return reject(new Error(`Telemetry provider not ready after ${timeoutMs}ms`));
      }
      setTimeout(check, 20);
    };
    check();
  });
}

/**
 * Flushes and shuts down the OTel tracer provider, then releases the OTel
 * globals this SDK registered, so a later `initClient` can register its own.
 * Must be called before process.exit() to ensure all pending spans are exported.
 */
export async function shutdownTelemetry(): Promise<void> {
  resetEsmExternalizationWarning();
  warnedAboutUnreadableOtelApi = false;
  otelApiCheckSettled = false;
  // Counted even with no provider yet: see `telemetryTeardowns`.
  telemetryTeardowns++;
  const provider = tracerProvider;
  const owned = ownedOtelGlobals;
  tracerProvider = null;
  ownedOtelGlobals = NO_OTEL_GLOBALS;
  if (!provider) return;
  try {
    await provider.shutdown();
  } finally {
    // See `ownedOtelGlobals`: only what our own registration took.
    if (owned.trace) trace.disable();
    if (owned.context) context.disable();
    if (owned.propagation) propagation.disable();
  }
}

/** The provider behind the global proxy, or the global itself when it is not a proxy. */
// biome-ignore lint/suspicious/noExplicitAny: the delegate is whatever provider was registered, with no static type
const globalTracerProvider = (): any => {
  // biome-ignore lint/suspicious/noExplicitAny: getDelegate is on ProxyTracerProvider, not the TracerProvider interface
  const global = trace.getTracerProvider() as any;
  return typeof global?.getDelegate === 'function' ? global.getDelegate() : global;
};

/**
 * Whether the active tracer provider carries {@link ConversationIdSpanProcessor}.
 *
 * Only then does `countSdkSpans` see a handler's spans. Under a foreign provider the count stays 0
 * even when the handler traced itself, so a caller that writes spans on a 0 count would write them
 * twice.
 *
 * Not part of the public API.
 */
export function sdkSpanProcessorIsActive(): boolean {
  if (tracerProvider && ownedOtelGlobals.trace) return true;
  // Reads the SDK provider's private processor list. A provider without it (a vendor wrapper) reads
  // as foreign, which only means the caller writes nothing on its behalf.
  const processors = globalTracerProvider()?._activeSpanProcessor?._spanProcessors;
  return Array.isArray(processors) && processors.some((p) => p instanceof ConversationIdSpanProcessor);
}

/**
 * Exports the spans queued on the registered tracer provider, without shutting it down. A provider
 * with no `forceFlush` (the API's no-op default) makes this a no-op, and a failed flush is not
 * reported: spans are best effort, and the caller's own work has already completed.
 *
 * Not part of the public API.
 */
export async function flushTracerProvider(): Promise<void> {
  const provider = globalTracerProvider();
  if (typeof provider?.forceFlush !== 'function') return;
  try {
    await provider.forceFlush();
  } catch {
    // See above: nothing to recover, and nothing the caller can do about it.
  }
}

// Use a Symbol.for key so the singleton is shared across all module instances of
// this package in the same process (e.g. multiple workspace packages each importing
// @launchdarkly/ai-server resolve separate module instances through their own symlinks,
// but Symbol.for and globalThis cross those boundaries).
const SINGLETON_KEY = Symbol.for('@launchdarkly/ai-server:singleton');

interface Singleton {
  client: LDClientInterface | null;
  initPromise: Promise<LDClientInterface> | null;
  /**
   * The latest pre-initialized-client attempt. While it is also `initPromise`,
   * the in-flight attempt installs a passed client rather than building one.
   */
  passedClientAttempt?: Promise<LDClientInterface> | null;
  /** Counts every install and removal of `client`, so a run can tell that its client was replaced. */
  clientEpoch?: number;
}

function setClient(singleton: Singleton, client: LDClientInterface | null): void {
  singleton.client = client;
  singleton.clientEpoch = (singleton.clientEpoch ?? 0) + 1;
}

function getSingleton(): Singleton {
  // biome-ignore lint/suspicious/noExplicitAny: symbol-keyed property on globalThis has no typed accessor
  const g = globalThis as any;
  if (!g[SINGLETON_KEY]) {
    g[SINGLETON_KEY] = { client: null, initPromise: null };
  }
  return g[SINGLETON_KEY];
}

/**
 * Initializes the LaunchDarkly client using `@launchdarkly/node-server-sdk`.
 * The SDK is loaded via dynamic import so it is an optional peer dependency —
 * consumers on edge runtimes can skip installing it and pass a pre-initialized
 * client to `initClient()` directly.
 */
async function initBaseClient(options: InitBaseClientOptions = {}): Promise<LDClientInterface> {
  const sdkKey = options.sdkKey ?? process.env.LD_SDK_KEY;
  if (!sdkKey) {
    throw new Error('LD_SDK_KEY is not set');
  }

  const builtProvider = await setupTelemetry(options, sdkKey);
  try {
    return await startBaseClient(sdkKey, options);
  } catch (err) {
    // A rejected init is retried rather than cached, and the retry may bring
    // different options (another sdkKey is another launchdarkly.project_id), so
    // drop the provider this attempt built instead of leaving the retry to reuse
    // it. Only if it is still the current one: `shutdown()` may have torn it
    // down already and a newer attempt built its own. And not if a BYOC call
    // has adopted it for its own client meanwhile, or is still setting up to.
    const singleton = getSingleton();
    const passedClientPending =
      singleton.initPromise !== null && singleton.initPromise === singleton.passedClientAttempt;
    if (builtProvider && tracerProvider === builtProvider && !singleton.client && !passedClientPending) {
      try {
        await shutdownTelemetry();
      } catch {
        // The init failure is the error worth reporting.
      }
    }
    throw err;
  }
}

async function startBaseClient(sdkKey: string, options: InitBaseClientOptions): Promise<LDClientInterface> {
  // Type-only reference: erased at runtime, so the SDK stays an optional peer, and the real client
  // is typechecked against LDClientInterface below.
  let init: typeof import('@launchdarkly/node-server-sdk').init;
  try {
    ({ init } = await import('@launchdarkly/node-server-sdk'));
  } catch (err) {
    throw describeImportFailure(
      '@launchdarkly/node-server-sdk',
      err,
      '[LaunchDarkly] @launchdarkly/node-server-sdk is not installed. ' +
        'Either install it (npm install @launchdarkly/node-server-sdk) or pass a ' +
        'pre-initialized LD client to initClient().',
    );
  }

  const baseUri = options.baseUri ?? env('LD_BASE_URI');
  const streamUri = options.streamUri ?? env('LD_STREAM_URI');
  const eventsUri = options.eventsUri ?? env('LD_EVENTS_URI');
  const client = init(sdkKey, {
    ...(baseUri !== undefined && { baseUri }),
    ...(streamUri !== undefined && { streamUri }),
    ...(eventsUri !== undefined && { eventsUri }),
  });

  try {
    await client.waitForInitialization({ timeout: 10 });
    await waitForTelemetry();
  } catch (err) {
    // We built this client, so close it: a rejected init is retried rather than
    // cached, and each attempt would otherwise leave a streaming connection open.
    try {
      await client.close();
    } catch {
      // The init failure is the error worth reporting.
    }
    throw err;
  }

  return client;
}

/**
 * Returns true when `value` looks like a pre-initialized LDClientInterface
 * (has a `variation` method), as opposed to an options bag.
 */
function isLDClient(value: unknown): value is LDClientInterface {
  return (
    typeof value === 'object' && value !== null && typeof (value as Record<string, unknown>).variation === 'function'
  );
}

/**
 * Every `InitBaseClientOptions` key `initClient` reads. Typed against the
 * options type, so adding an option without listing it here fails to compile.
 */
export const INIT_CLIENT_OPTIONS: Record<keyof InitBaseClientOptions, true> = {
  sdkKey: true,
  baseUri: true,
  streamUri: true,
  eventsUri: true,
  serviceName: true,
  environment: true,
  otlpEndpoint: true,
};

/**
 * Warns about any options-bag key `initClient` does not read. A JavaScript
 * caller (or one that cast past the type) would otherwise have a misspelt or
 * retired option dropped silently.
 */
function warnOnUnknownOptions(options: unknown): void {
  if (typeof options !== 'object' || options === null) return;
  const unknown = Object.keys(options)
    .filter((key) => !Object.hasOwn(INIT_CLIENT_OPTIONS, key))
    .sort();
  if (unknown.length > 0) {
    // biome-ignore lint/suspicious/noConsole: this package has no logger abstraction; an ignored option must be visible
    console.warn(`[LaunchDarkly] Ignoring unrecognized initClient option(s): ${unknown.join(', ')}`);
  }
}

/**
 * Initializes the LaunchDarkly client.
 *
 * **Overload 1 — options bag (default Node.js path):**
 * Lazily initializes `@launchdarkly/node-server-sdk` using the supplied options
 * or environment variables. Calling this is optional — the first AI API call
 * will trigger initialization automatically when `LD_SDK_KEY` is set.
 *
 * **Overload 2 — pre-initialized client (edge / custom runtimes):**
 * Pass an already-initialized `LDClientInterface`-compatible client (e.g. from
 * `@launchdarkly/vercel-server-sdk`) to bypass the Node SDK entirely. The
 * optional second argument is the same options bag as the first overload.
 *
 * Idempotent: later calls return the existing client and ignore their options.
 *
 * That idempotency covers overload 2 too: once a client is set, passing a
 * *different* pre-initialized client does not swap it, and the second call's
 * telemetry options are ignored rather than re-running telemetry setup. Call
 * `shutdown()` first to hand the SDK a new client.
 *
 * A call that rejects caches neither a client nor the failure: a later call
 * retries initialization (once `LD_SDK_KEY` is available, say) rather than
 * replaying the same rejection.
 *
 * A call still in flight when `shutdown()` runs is abandoned: it closes the
 * client it built, if any, and rejects, rather than replacing whatever client
 * came after it. An options-path call in flight is also abandoned when a
 * pre-initialized client is passed meanwhile. A pre-initialized client that is
 * still setting up is not replaced: later calls wait for it and return it.
 *
 * Both overloads return the client instance for further customization.
 */
export async function initClient(
  client: LDClientInterface,
  options?: InitBaseClientOptions,
): Promise<LDClientInterface>;
export async function initClient(options?: InitBaseClientOptions): Promise<LDClientInterface>;
export async function initClient(
  optionsOrClient?: InitBaseClientOptions | LDClientInterface,
  clientOptions?: InitBaseClientOptions,
): Promise<LDClientInterface> {
  const singleton = getSingleton();

  warnOnUnknownOptions(isLDClient(optionsOrClient) ? clientOptions : optionsOrClient);

  // Ahead of *both* init paths, so "a second call returns the existing client
  // and every other option is ignored" holds for BYOC as well, as it does in
  // the Python SDK's `_resolve_client`. Below the BYOC branch, a repeat
  // `initClient(client)` re-ran telemetry setup with the new options, which
  // could not take effect, and swapped the stored client.
  if (singleton.client) {
    flushAiSdkInfo(singleton.client);
    flushSdkUsage(singleton.client);
    return singleton.client;
  }

  let pending: Promise<LDClientInterface>;
  if (isLDClient(optionsOrClient)) {
    // A passed client replaces an options-path attempt in flight, but joins
    // another passed client still setting up, as it would once that one is set.
    const inFlight = singleton.initPromise;
    pending =
      inFlight && inFlight === singleton.passedClientAttempt
        ? inFlight
        : startPassedClient(singleton, optionsOrClient, clientOptions);
  } else {
    pending = singleton.initPromise ?? startInit(singleton, optionsOrClient);
  }
  let client: LDClientInterface;
  try {
    client = await pending;
  } catch (err) {
    // A rejection is not cached, so a later call retries — with a key that is
    // now set, say — instead of replaying this failure for the life of the
    // process. Concurrent waiters on the same attempt all land here; clear it
    // only if nothing (a BYOC call, `shutdown()`) has replaced it meanwhile.
    if (singleton.initPromise === pending) singleton.initPromise = null;
    throw err;
  }
  flushAiSdkInfo(client);
  flushSdkUsage(client);
  return client;
}

const ABANDONED = '[LaunchDarkly] initClient was abandoned: shutdown() or another initClient() replaced it.';

/**
 * Starts an options-path init attempt and records it as the in-flight one.
 *
 * The attempt adopts its client itself, once, rather than each waiter doing so:
 * the check that it is still the current attempt and the assignment then run in
 * the same synchronous step, with no await between them for `shutdown()` to
 * land in.
 */
function startInit(singleton: Singleton, options?: InitBaseClientOptions): Promise<LDClientInterface> {
  const attempt: Promise<LDClientInterface> = initBaseClient(options).then(async (client) => {
    if (singleton.initPromise !== attempt) {
      // `shutdown()` or a BYOC call replaced this attempt while it was in
      // flight. Adopting its client would clobber whatever came after and leak
      // that client's connection, so close this one instead. Its telemetry is
      // not ours to tear down here: `shutdown()` already did, or the BYOC call
      // reused the provider.
      try {
        await client.close();
      } catch {
        // The abandonment is the error worth reporting.
      }
      throw new Error(ABANDONED);
    }
    setClient(singleton, client);
    return client;
  });
  singleton.initPromise = attempt;
  return attempt;
}

/**
 * Starts installing a pre-initialized client (edge / custom runtimes) and
 * records it as the in-flight attempt.
 *
 * It is recorded before telemetry setup awaits anything, so an options-path
 * attempt that finishes during that wait sees it was replaced and closes the
 * client it built. Recorded only after the wait, it adopted that client and was
 * then overwritten, leaving the client open with its caller holding it.
 *
 * Telemetry still runs with the caller's options, so OTel traces work whichever
 * LD SDK provides the client. The SDK key is optional here; it only sets the
 * launchdarkly.project_id resource attribute. The caller owns the client, so it
 * is never closed here.
 */
function startPassedClient(
  singleton: Singleton,
  client: LDClientInterface,
  options?: InitBaseClientOptions,
): Promise<LDClientInterface> {
  const attempt: Promise<LDClientInterface> = setupTelemetry(
    options ?? {},
    options?.sdkKey ?? process.env.LD_SDK_KEY ?? '',
  ).then(() => {
    if (singleton.initPromise !== attempt) {
      // Only `shutdown()` replaces this attempt: every other call joins it.
      throw new Error(ABANDONED);
    }
    setClient(singleton, client);
    return client;
  });
  singleton.initPromise = attempt;
  singleton.passedClientAttempt = attempt;
  return attempt;
}

export function getClient(): LDClientInterface {
  const { client } = getSingleton();
  if (!client) throw new Error('LaunchDarkly client not initialized. Call initClient() first.');
  return client;
}

/**
 * Flushes and closes the LaunchDarkly client and telemetry, clears the configured skill store, and
 * restores the process-wide defaults set by `configure()`.
 */
export async function shutdown(): Promise<void> {
  const singleton = getSingleton();
  // Feature state (e.g. an Agent Skills store) can exist without a client,
  // and an init can be in flight without one, so shutdown() always leaves the
  // next initClient() starting from scratch. Dropping the init promise abandons
  // that attempt: it closes its own client when it finishes (see `startInit`).
  // Run synchronously, before any await; what a hook still has to send is awaited below.
  const hooksDone = runShutdownHooks();
  singleton.initPromise = null;
  // With or without a client: `configure` does not need one, so its defaults and the invocation
  // lock are reset here, before any await, on the same path as the rest of the singleton state.
  resetSdkOptions();
  // Null the singleton before teardown so that any failure mid-flight still
  // leaves the process in a state where a second shutdown() call is a no-op.
  const client = singleton.client;
  setClient(singleton, null);
  if (client) {
    resetAiSdkInfo();
    resetSdkUsage();
  }
  // A hook's pending work, such as code-defined runs ended by shutdown, sends its events and ends
  // its spans before telemetry shuts down and the client is flushed.
  await hooksDone;
  // With or without a client: an in-flight init has already built its
  // provider, and the next init would otherwise reuse it with the old options.
  await shutdownTelemetry();
  if (!client) return;
  try {
    await client.flush();
  } finally {
    await client.close();
  }
}

/**
 * The result returned by `inspectConfig`. Always returned even when the flag
 * is disabled or an error occurs — callers should check `enabled` before using
 * `config` or `meta`.
 */
export type InspectConfigResult = {
  /** Whether the flag variation is active. */
  enabled: boolean;
  /** The parsed AI config, or `null` when disabled, invalid, or unreachable. */
  config: AiConfigRep | null;
  /** The variation metadata, or `null` when unreachable. */
  meta: VariationMeta | null;
};

/**
 * Reads an AI Config variation without invoking the model. Use this to
 * inspect the current config state (enabled/disabled, model name, provider,
 * etc.) for health checks, logging, or any purpose that doesn't need to
 * actually run the AI provider.
 *
 * Unlike `config().invoke()`, this function:
 * - Never throws — returns `{ enabled: false, config: null, meta: null }` on
 *   any error (unreachable LD, bad key, unparseable config, etc.)
 * - Does not emit generation, duration, or token tracking events
 * - Does not call any AI provider
 *
 * Lazily initializes the LD client when `LD_SDK_KEY` is set.
 */
export async function inspectConfig(key: string, context: LDContext): Promise<InspectConfigResult> {
  reportUsage('client.inspectConfig');
  return inspectConfigInternal(key, context);
}

/**
 * {@link inspectConfig} without the `$ld:ai:sdk:usage` report. `vercelEvaluate`
 * calls this so it reports only its own helper.
 *
 * @internal Exported for the LaunchDarkly handler packages; applications should
 * call {@link inspectConfig}.
 */
export async function inspectConfigInternal(key: string, context: LDContext): Promise<InspectConfigResult> {
  try {
    await initClient();
    const variation = await getClient().variation(key, context, { enabled: false });
    // biome-ignore lint/suspicious/noExplicitAny: _ldMeta is LaunchDarkly private metadata not in public variation type
    const raw = variation as any;
    const enabled = Boolean(raw?._ldMeta?.enabled);
    const rawMeta: VariationMeta | null = raw?._ldMeta ?? null;
    if (!enabled) {
      return { enabled: false, config: null, meta: rawMeta };
    }
    const parsed = parseAiConfig(variation);
    if (!parsed.success) {
      return { enabled: true, config: null, meta: rawMeta };
    }
    return { enabled: true, config: parsed.data, meta: rawMeta };
  } catch {
    return { enabled: false, config: null, meta: null };
  }
}

/** `skillTools: false` skips the skill-tool merge, for configs that are never offered tools (judges). */
export type ParseVariationOptions = { skillTools?: boolean };

/**
 * @internal Evaluates and parses an AI Config variation. With `withShadows`, it also reads the
 * evaluation reason and returns the variation's `shadowConfiguration` apart, so the served config
 * and value never carry it.
 */
export const extractVariation = async (
  key: string,
  userContext: LDContext,
  {
    existingClientOnly = false,
    withShadows = false,
    ...options
  }: ParseVariationOptions & { existingClientOnly?: boolean; withShadows?: boolean } = {},
): Promise<{
  config: AiConfigRep;
  meta: VariationMeta;
  value: unknown;
  shadowConfiguration?: unknown;
  reason?: unknown;
}> => {
  const { value, reason } = await fetchVariation(key, userContext, { existingClientOnly, withReason: withShadows });
  if (!withShadows || !value || typeof value !== 'object' || Array.isArray(value)) {
    return parseVariation(key, value, options);
  }
  const { shadowConfiguration, ...variation } = value as Record<string, unknown>;
  return { ...parseVariation(key, variation, options), shadowConfiguration, reason };
};

/**
 * @internal Marks the client as it is now. The getter it returns gives the live client only until
 * a client is installed or removed, and `undefined` from then on, so a run that outlives
 * `shutdown()` can drop its events instead of sending them to a client started after it began.
 */
export function liveClientScope(): () => LDClientInterface | undefined {
  const epoch = getSingleton().clientEpoch;
  return () => {
    const singleton = getSingleton();
    return singleton.clientEpoch === epoch ? (singleton.client ?? undefined) : undefined;
  };
}

/** @internal The live client, or `undefined` when none is set. Never starts one. */
export function existingClient(): LDClientInterface | undefined {
  return getSingleton().client ?? undefined;
}

type DetailClient = LDClientInterface & {
  variationDetail?: (
    key: string,
    context: LDContext,
    defaultValue: unknown,
  ) => Promise<{ value: unknown; reason?: unknown }>;
};

/**
 * @internal The raw variation value, and its evaluation reason when `withReason` is set and the
 * client has `variationDetail`. With `existingClientOnly`, it uses the live client and rejects
 * when there is none, rather than starting one.
 */
export async function fetchVariation(
  key: string,
  userContext: LDContext,
  {
    withReason = false,
    existingClientOnly = false,
    defaultValue = { enabled: false },
  }: { withReason?: boolean; existingClientOnly?: boolean; defaultValue?: unknown } = {},
): Promise<{ value: unknown; reason?: unknown }> {
  if (existingClientOnly) {
    if (!existingClient()) throw new Error('No live LaunchDarkly client.');
  } else {
    await initClient();
  }
  // `setupTelemetry` can only check the globals that exist when it runs. Checked again here, ahead
  // of the spans this evaluation leads to, so a library that registers its tracing later is
  // reported too, until the check settles (see `otelApiCheckSettled`).
  if (!otelApiCheckSettled) {
    // biome-ignore lint/suspicious/noExplicitAny: the registry is an untyped, process-global object
    const registry = (globalThis as any)[OTEL_API_REGISTRY];
    otelApiCheckSettled =
      warnIfOtelApiUnreadable(tracerProvider ? ownedOtelGlobals : undefined) !== undefined ||
      (registry?.trace != null && registry?.context != null);
  }
  const client = getClient() as DetailClient;
  if (withReason && client.variationDetail) {
    return client.variationDetail(key, userContext, defaultValue);
  }
  return { value: await client.variation(key, userContext, defaultValue) };
}

/** @internal Parses a raw variation value into its config and meta, and keeps the value. */
export function parseVariation(
  key: string,
  variation: unknown,
  { skillTools = true }: ParseVariationOptions = {},
): { config: AiConfigRep; meta: VariationMeta; value: unknown } {
  // biome-ignore lint/suspicious/noExplicitAny: _ldMeta is LaunchDarkly private metadata not in public variation type
  if (!(variation as any)?._ldMeta?.enabled) {
    throw new Error(`Variation ${key} is not enabled`);
  }
  const parsed = parseAiConfig(variation);
  if (!parsed.success) {
    throw new Error(`Invalid AI config for "${key}": ${parsed.error.message}`);
  }

  // `value` is the variation exactly as the SDK returned it, before parsing. It is written to the
  // `feature_flag` span event as `feature_flag.result.value`, so it never carries skill tools.
  return {
    config: skillTools ? withSkillTools(parsed.data, key) : parsed.data,
    // biome-ignore lint/suspicious/noExplicitAny: _ldMeta is LaunchDarkly private metadata not in public variation type
    meta: (variation as any)._ldMeta as VariationMeta,
    value: variation,
  };
}
