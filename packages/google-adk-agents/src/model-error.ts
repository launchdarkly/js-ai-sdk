/**
 * The error a model call really threw. ADK reports a failed model call twice: first to a plugin's
 * `onModelErrorCallback` with the original error, then as an event that only carries an error code
 * and message. Keeping the original lets the run rethrow it (with its status and fields, and an
 * `AbortError` still reading as a cancellation) instead of an error rebuilt from the event.
 */
import { BasePlugin } from '@google/adk';

export interface CapturedModelError {
  lastModelError: Error | undefined;
}

/** Returns the captured model error and forgets it, so one failure is rethrown once. */
export function takeModelError(holder: CapturedModelError): Error | undefined {
  const saved = holder.lastModelError;
  holder.lastModelError = undefined;
  return saved;
}

/** A plugin that only remembers the last model error. */
export class ModelErrorPlugin extends BasePlugin implements CapturedModelError {
  lastModelError: Error | undefined;

  constructor() {
    super('launchdarkly-model-error');
  }

  override async onModelErrorCallback({ error }: { error: Error }): Promise<undefined> {
    this.lastModelError = error;
    return undefined;
  }
}
