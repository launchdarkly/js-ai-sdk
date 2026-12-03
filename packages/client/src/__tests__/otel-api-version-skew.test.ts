import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * AIC-4040. Every copy of `@opentelemetry/api` in a process shares one registry,
 * `globalThis[Symbol.for('opentelemetry.js.api.1')]`, but a copy reads what is registered there
 * only when the registering copy's minor version is at least its own. Otherwise `getGlobal`
 * returns `undefined` and logs nothing: this SDK's tracer is a no-op, `context.active()` is
 * always the root context, and every span and `feature_flag` event it emits is dropped.
 *
 * `@launchdarkly/observability-node` 1.5.0 inlines API 1.9.0, so any application that resolves
 * 1.10 for this SDK hits exactly that. Nothing errors and traces from the other library still
 * arrive, so the only signal is AI Config pages reporting no traces.
 *
 * Unlike `lifecycle.test.ts`, this file does not mock `@opentelemetry/api`: the behaviour under
 * test is the real API's cross-copy version check. An older copy is stood in for by writing the
 * registry the way its `registerGlobal` would, at version 1.0.0, which is older than any 1.x
 * minor this SDK will ever depend on.
 */

const mockLdInit = vi.fn();
vi.mock('@launchdarkly/node-server-sdk', () => ({
  init: (...args: unknown[]) => mockLdInit(...args),
}));

// Real exporter construction is harmless, but nothing here should be able to reach the network.
vi.mock('@opentelemetry/exporter-trace-otlp-http', () => ({
  OTLPTraceExporter: class {
    export(_spans: unknown, done: (result: { code: number }) => void) {
      done({ code: 0 });
    }
    shutdown() {
      return Promise.resolve();
    }
    forceFlush() {
      return Promise.resolve();
    }
  },
}));

const OTEL_API_REGISTRY = Symbol.for('opentelemetry.js.api.1');
const STALE_API_VERSION = '1.0.0';

const registry = globalThis as any;

/** What another copy's `registerGlobal` leaves behind once it has registered `globals`. */
function registerFromApiCopy(version: string, globals: { trace?: unknown; context?: unknown }): void {
  registry[OTEL_API_REGISTRY] = { version, ...globals };
}

/** The same, from a copy older than this SDK's. */
function registerFromStaleApiCopy(globals: { trace?: unknown; context?: unknown }): void {
  registerFromApiCopy(STALE_API_VERSION, globals);
}

function makeMockClient() {
  return {
    track: vi.fn(),
    flush: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    waitForInitialization: vi.fn().mockResolvedValue(undefined),
    variation: vi.fn(),
  };
}

function clearSingleton() {
  registry[Symbol.for('@launchdarkly/ai-server:singleton')] = null;
}

const warnings = (warn: ReturnType<typeof vi.spyOn>): string[] => warn.mock.calls.map((call) => String(call[0]));

describe('initClient when another copy of @opentelemetry/api holds the OTel globals', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    clearSingleton();
    delete registry[OTEL_API_REGISTRY];
    mockLdInit.mockReturnValue(makeMockClient());
    process.env.LD_SDK_KEY = 'test-key';
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    const { shutdown } = await import('../lifecycle.js');
    await shutdown();
    warn.mockRestore();
    // `disable()` removes only the entry for its own type, so the stale registry object, with its
    // version, is removed by hand.
    trace.disable();
    context.disable();
    delete registry[OTEL_API_REGISTRY];
    clearSingleton();
    delete process.env.LD_SDK_KEY;
  });

  describe('from an older minor version, which this SDK cannot read', () => {
    it('warns, naming the version that registered and how to find the duplicate copy', async () => {
      registerFromStaleApiCopy({ trace: new BasicTracerProvider() });

      const { initClient } = await import('../lifecycle.js');
      await initClient();

      // The failure being reported: spans from this SDK go nowhere.
      expect(trace.getTracer('@launchdarkly/ai-server').startSpan('invoke_agent').isRecording()).toBe(false);

      const skew = warnings(warn).filter((message) => message.includes('@opentelemetry/api'));
      expect(skew).toHaveLength(1);
      expect(skew[0]).toContain(STALE_API_VERSION);
      expect(skew[0]).toContain('npm ls @opentelemetry/api');
      expect(skew[0]).toContain('feature_flag events are dropped');
    });

    it('does not claim spans go to the provider that registered first', async () => {
      // That is true only when this SDK can read the provider. Here they are dropped.
      registerFromStaleApiCopy({ trace: new BasicTracerProvider() });

      const { initClient } = await import('../lifecycle.js');
      await initClient();

      const messages = warnings(warn);
      expect(messages.some((message) => message.includes('go wherever that provider sends them'))).toBe(false);
      // So the test cannot pass by the old message merely being reworded.
      expect(messages.some((message) => message.includes('npm ls @opentelemetry/api'))).toBe(true);
    });

    it('warns when the older copy registered only a context manager', async () => {
      // The older copy's registry refuses every registration from this SDK on version alone,
      // so the tracer provider is lost here too, though nothing held that global.
      const hostContextManager = new AsyncLocalStorageContextManager();
      registerFromStaleApiCopy({ context: hostContextManager });

      const { initClient } = await import('../lifecycle.js');
      await initClient();

      expect(trace.getTracer('@launchdarkly/ai-server').startSpan('invoke_agent').isRecording()).toBe(false);
      const skew = warnings(warn).filter((message) => message.includes('@opentelemetry/api'));
      expect(skew).toHaveLength(1);
      expect(skew[0]).toContain(STALE_API_VERSION);
    });

    it('warns once, though each config evaluation checks again', async () => {
      // A second `initClient()` returns the cached client without running telemetry setup, so the
      // repeat check that matters is the one at each evaluation.
      registerFromStaleApiCopy({ trace: new BasicTracerProvider() });

      const { initClient, extractVariation } = await import('../lifecycle.js');
      await initClient();
      // The mock client serves no AI Config, so each evaluation fails; the check runs first.
      await extractVariation('my-ai-config', { kind: 'user', key: 'user-1' }).catch(() => {});
      await extractVariation('my-ai-config', { kind: 'user', key: 'user-1' }).catch(() => {});

      expect(warnings(warn).filter((message) => message.includes('npm ls @opentelemetry/api'))).toHaveLength(1);
    });

    it('warns again after shutdown() and a new initClient()', async () => {
      registerFromStaleApiCopy({ trace: new BasicTracerProvider() });

      const { initClient, shutdown } = await import('../lifecycle.js');
      await initClient();
      await shutdown();
      await initClient();

      expect(warnings(warn).filter((message) => message.includes('npm ls @opentelemetry/api'))).toHaveLength(2);
    });
  });

  describe('from a newer version, which refuses registrations from this SDK', () => {
    it("warns when this SDK's own registrations are refused", async () => {
      // A newer copy can be read, but registration needs an exact version match, so this SDK's
      // tracer provider never becomes the global and its spans are no-ops.
      registerFromApiCopy('1.99.0', {});

      const { initClient } = await import('../lifecycle.js');
      await initClient();

      expect(trace.getTracer('@launchdarkly/ai-server').startSpan('invoke_agent').isRecording()).toBe(false);
      const skew = warnings(warn).filter((message) => message.includes('npm ls @opentelemetry/api'));
      expect(skew).toHaveLength(1);
      expect(skew[0]).toContain('1.99.0');
    });
  });

  describe('from another patch of the same minor, which this SDK reads but cannot register into', () => {
    /** This SDK's own API version, as its `registerGlobal` writes it into a fresh registry. */
    const ownApiVersion = (): string => {
      trace.setGlobalTracerProvider(new BasicTracerProvider());
      const version = String(registry[OTEL_API_REGISTRY].version);
      trace.disable();
      delete registry[OTEL_API_REGISTRY];
      return version;
    };

    it('warns that context is lost, without claiming the readable provider drops spans', async () => {
      // Reading ignores the patch, so the host provider is readable and this SDK's spans export
      // through it. Registering needs an exact match, so this SDK's context manager is refused.
      const [major, minor, patch] = ownApiVersion().split('.').map(Number);
      const otherPatch = `${major}.${minor}.${patch + 1}`;
      registerFromApiCopy(otherPatch, { trace: new BasicTracerProvider() });

      const { initClient } = await import('../lifecycle.js');
      await initClient();

      expect(trace.getTracer('@launchdarkly/ai-server').startSpan('invoke_agent').isRecording()).toBe(true);
      const messages = warnings(warn);
      const skew = messages.filter((message) => message.includes('npm ls @opentelemetry/api'));
      expect(skew).toHaveLength(1);
      expect(skew[0]).toContain(otherPatch);
      expect(skew[0]).toContain('cannot use a context manager');
      expect(skew[0]).toContain('conversation ID');
      expect(skew[0]).not.toContain('dropped');
      // The spans do go to the host's provider, so the foreign-provider warning still applies.
      expect(messages.some((message) => message.includes('go wherever that provider sends them'))).toBe(true);
    });
  });

  describe("when this SDK's optional OTel SDK packages are not installed", () => {
    // The factory's setup in AIC-4040: observability-node supplies tracing, so the app has none of
    // `@opentelemetry/sdk-trace-node` and friends. With API 1.10 it cannot have them: OTel SDK 2.x
    // peers on `@opentelemetry/api <1.10.0`. `setupTelemetry` returns early on the failed import.
    let lifecycle: typeof import('../lifecycle.js') | undefined;
    const withoutOtelSdk = async () => {
      vi.resetModules();
      vi.doMock('@opentelemetry/sdk-trace-node', () => {
        throw new Error('Cannot find module @opentelemetry/sdk-trace-node');
      });
      lifecycle = await import('../lifecycle.js');
      return lifecycle;
    };

    // Runs before the outer `afterEach`, which imports the module afresh and so would shut down an
    // instance this test never used.
    afterEach(async () => {
      await lifecycle?.shutdown();
      lifecycle = undefined;
      vi.doUnmock('@opentelemetry/sdk-trace-node');
      vi.resetModules();
    });

    it('warns about the unreadable globals instead of asking for @launchdarkly/ai-otel', async () => {
      // Installing it would not help: the spans would still be dropped.
      registerFromStaleApiCopy({ trace: new BasicTracerProvider() });

      const { initClient } = await withoutOtelSdk();
      await initClient();

      const messages = warnings(warn);
      const skew = messages.filter((message) => message.includes('npm ls @opentelemetry/api'));
      expect(skew).toHaveLength(1);
      expect(skew[0]).toContain(STALE_API_VERSION);
      expect(messages.some((message) => message.includes('npm install @launchdarkly/ai-otel'))).toBe(false);
    });

    it('warns when the other copy registers after initClient, at the next config evaluation', async () => {
      // Nothing is registered at init, so there is nothing to check yet. A library that starts its
      // tracing later would otherwise drop every span with no warning at all.
      const { initClient, extractVariation } = await withoutOtelSdk();
      await initClient();
      expect(warnings(warn).some((message) => message.includes('npm ls @opentelemetry/api'))).toBe(false);

      registerFromStaleApiCopy({ trace: new BasicTracerProvider() });
      // The mock client serves no AI Config, so the evaluation itself fails; the check runs first.
      await extractVariation('my-ai-config', { kind: 'user', key: 'user-1' }).catch(() => {});

      const skew = warnings(warn).filter((message) => message.includes('npm ls @opentelemetry/api'));
      expect(skew).toHaveLength(1);
      expect(skew[0]).toContain(STALE_API_VERSION);
    });

    it('keeps the install hint, and says nothing about versions, under a readable provider', async () => {
      trace.setGlobalTracerProvider(new BasicTracerProvider());

      const { initClient } = await withoutOtelSdk();
      await initClient();

      const messages = warnings(warn);
      expect(messages.some((message) => message.includes('npm install @launchdarkly/ai-otel'))).toBe(true);
      expect(messages.some((message) => message.includes('npm ls @opentelemetry/api'))).toBe(false);
    });
  });

  describe('from a copy this SDK can read', () => {
    it('keeps the existing foreign-provider warning and says nothing about versions', async () => {
      // Our own copy registers, so the versions match: spans really do reach the host provider.
      const hostProvider = new BasicTracerProvider();
      trace.setGlobalTracerProvider(hostProvider);

      const { initClient } = await import('../lifecycle.js');
      await initClient();

      const messages = warnings(warn);
      expect(messages.some((message) => message.includes('already registered'))).toBe(true);
      expect(messages.some((message) => message.includes('npm ls @opentelemetry/api'))).toBe(false);
    });
  });

  describe('with no globals registered', () => {
    it('registers its own provider without warning', async () => {
      const { initClient } = await import('../lifecycle.js');
      await initClient();

      expect(warn).not.toHaveBeenCalled();
      expect(trace.getTracer('@launchdarkly/ai-server').startSpan('invoke_agent').isRecording()).toBe(true);
    });

    it('does not warn when a config evaluation checks the globals it registered', async () => {
      const { initClient, extractVariation } = await import('../lifecycle.js');
      await initClient();
      await extractVariation('my-ai-config', { kind: 'user', key: 'user-1' }).catch(() => {});

      expect(warnings(warn).some((message) => message.includes('npm ls @opentelemetry/api'))).toBe(false);
    });
  });
});
