/**
 * Keeps `@google/adk`'s own spans (instrumentation scope `gcp.vertex.agent`) out of the trace.
 *
 * ADK starts `invocation`, `invoke_agent`, `call_llm` and `execute_tool` spans from a module-level
 * tracer with no switch to turn them off, and this package's `chat` / `execute_tool` spans already
 * describe the same work. Nothing else is filtered: the run is iterated under OpenTelemetry's
 * "suppress tracing" context key, which the SDK tracer honours for spans that take their parent
 * from the active context, as ADK's do. This package's own spans pass an explicit parent, so they
 * are unaffected, and tool handlers run with the key back at what the caller had, so a user's own
 * spans still record, unless the caller itself suppressed tracing.
 *
 * Needs a context manager that stores values (the LaunchDarkly SDK's init registers
 * one); without one `context.with` does nothing and ADK's spans are exported again.
 */
import { context, createContextKey } from '@opentelemetry/api';

// The key OpenTelemetry's `suppressTracing()` uses. `createContextKey` is `Symbol.for`, so it is
// the same key in every copy of `@opentelemetry/api`.
const SUPPRESS_TRACING_KEY = createContextKey('OpenTelemetry SDK Context Key SUPPRESS_TRACING');

// Remembers whether the caller already suppressed tracing, so a tool handler gets that back.
const CALLER_SUPPRESSED_KEY = createContextKey('launchdarkly.google-adk-agents.caller-suppressed');

/** Iterates `source` so each step of it runs with ADK's spans suppressed. */
export async function* withoutAdkSpans<T>(
  source: AsyncGenerator<T, void, undefined>,
): AsyncGenerator<T, void, undefined> {
  const active = context.active();
  const quiet = active
    .setValue(CALLER_SUPPRESSED_KEY, active.getValue(SUPPRESS_TRACING_KEY) === true)
    .setValue(SUPPRESS_TRACING_KEY, true);
  try {
    while (true) {
      const next = await context.with(quiet, () => source.next());
      if (next.done) return;
      yield next.value;
    }
  } finally {
    await context.with(quiet, () => source.return(undefined));
  }
}

/** Runs a tool handler with tracing back as the caller had it, so spans it starts itself are recorded. */
export function withSpansRestored<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  return (...args) => {
    const active = context.active();
    const restored = active.setValue(SUPPRESS_TRACING_KEY, active.getValue(CALLER_SUPPRESSED_KEY) === true);
    return context.with(restored, () => fn(...args));
  };
}
