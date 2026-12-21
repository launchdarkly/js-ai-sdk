/**
 * How a failed or cancelled call is described on its spans: `error.type`, the HTTP status the
 * error carries, and whether the app cancelled it. Shared by `config()` and every handler package,
 * so a failure reads the same whichever provider ran it.
 */
import { type Span, SpanStatusCode } from '@opentelemetry/api';

/** The `error.type` of a call the app cancelled: an aborted request, or an abandoned stream. */
export const CANCELLED_ERROR_TYPE = 'cancelled';

/**
 * Whether `err` is a cancellation: an abort by its own name (`AbortError`, which `AbortSignal`
 * and `fetch` raise, or the OpenAI and Anthropic SDKs' `APIUserAbortError`), here or on its
 * `cause`.
 *
 * @internal Exported for the LaunchDarkly handler packages.
 */
export function isCancellation(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e && typeof e === 'object' && depth < 3; depth++) {
    const name = (e as { name?: unknown }).name;
    const ctor = (e as { constructor?: { name?: unknown } }).constructor?.name;
    if (name === 'AbortError' || name === 'APIUserAbortError' || ctor === 'APIUserAbortError') return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * The `error.type` of a failed call: `cancelled` for a cancellation (see {@link isCancellation}),
 * and otherwise the error's class name. An error whose `name` is the generic `Error`, such as the
 * OpenAI SDK's `RateLimitError`, which does not set its own name, is named by its constructor
 * instead. A thrown value that is not an `Error` is `_OTHER`, and a thrown string is `Error`.
 *
 * @internal Exported for the LaunchDarkly handler packages.
 */
export function failureErrorType(err: unknown): string {
  if (isCancellation(err)) return CANCELLED_ERROR_TYPE;
  if (!(err instanceof Error)) return typeof err === 'string' ? 'Error' : '_OTHER';
  if (err.name && err.name !== 'Error') return err.name;
  const ctor = (err as { constructor?: { name?: unknown } }).constructor?.name;
  return typeof ctor === 'string' && ctor !== '' && ctor !== 'Object' ? ctor : 'Error';
}

/**
 * The HTTP status a provider error carries (`status` or `statusCode`, here or on its `cause`), for
 * `http.response.status_code`. `undefined` when there is none.
 *
 * @internal Exported for the LaunchDarkly handler packages.
 */
export function failureStatusCode(err: unknown, depth = 0): number | undefined {
  if (!err || typeof err !== 'object' || depth > 3) return undefined;
  const { status, statusCode, $metadata, cause } = err as {
    status?: unknown;
    statusCode?: unknown;
    $metadata?: { httpStatusCode?: unknown };
    cause?: unknown;
  };
  if (typeof status === 'number' && Number.isInteger(status)) return status;
  if (typeof statusCode === 'number' && Number.isInteger(statusCode)) return statusCode;
  // AWS SDK v3 errors (Bedrock) carry the status in `$metadata`.
  const aws = $metadata?.httpStatusCode;
  if (typeof aws === 'number' && Number.isInteger(aws)) return aws;
  return failureStatusCode(cause, depth + 1);
}

/**
 * Marks a span as failed: the exception, status ERROR, `error.type`, and
 * `http.response.status_code` when the error carries one. A cancellation also sets
 * `launchdarkly.run.cancelled`. `type` defaults to {@link failureErrorType}; a `tool_error` that is
 * a cancellation is `cancelled`. Does not end the span.
 *
 * @internal Exported for the LaunchDarkly handler packages.
 */
export function markSpanFailed(span: Span, error: unknown, type: string = failureErrorType(error)): void {
  // A cancellation wins over a tool failure: a tool that threw an abort error was stopped, not broken.
  if (type === 'tool_error' && isCancellation(error)) type = CANCELLED_ERROR_TYPE;
  const exception = error instanceof Error ? error : new Error(String(error));
  span.recordException(exception);
  span.setAttribute('error.type', type);
  const status = failureStatusCode(error);
  if (status !== undefined) span.setAttribute('http.response.status_code', status);
  if (type === CANCELLED_ERROR_TYPE) span.setAttribute('launchdarkly.run.cancelled', true);
  span.setStatus({ code: SpanStatusCode.ERROR, message: exception.message });
}

/** The error a cancelled call is recorded with when nothing was thrown: the app stopped reading its stream. */
export function cancelledError(): Error {
  const error = new Error('The call was cancelled: its stream was abandoned before it finished.');
  error.name = 'AbortError';
  return error;
}
