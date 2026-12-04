import {
  type AiConfigRep,
  camelizeModelParameters,
  normalizeModelParameters,
  pickForwardedModelParameters,
} from '@launchdarkly/ai-server';

/**
 * Gemini `GenerateContentConfig` generation settings this package takes from
 * `config.model.parameters`, after camelizing. Credentials, endpoints, `httpOptions`,
 * `safetySettings`, `labels`, tools, and structured-output fields are never forwarded (§1.12).
 */
export const FORWARDED_GENERATE_CONTENT_KEYS = [
  'frequencyPenalty',
  'maxOutputTokens',
  'presencePenalty',
  'seed',
  'stopSequences',
  'temperature',
  'topK',
  'topP',
] as const;

/**
 * `config.model.parameters` as a Gemini `GenerateContentConfig` bag.
 *
 * Renames: `max_tokens` / `max_completion_tokens` / `max_output_tokens` → `maxOutputTokens`
 * (explicit `max_output_tokens` wins); `stop` / `stop_sequences` → `stopSequences`.
 * Returns `undefined` when nothing allowlisted is set.
 */
export function buildGenerateContentConfig(
  parameters: AiConfigRep['model']['parameters'],
): Record<string, unknown> | undefined {
  const { max_tokens, max_completion_tokens, max_output_tokens, stop, stop_sequences, ...rest } =
    normalizeModelParameters(parameters);
  const renamed: Record<string, unknown> = { ...rest };
  const maxOutputTokens = max_output_tokens ?? max_completion_tokens ?? max_tokens;
  if (maxOutputTokens !== undefined) renamed.max_output_tokens = maxOutputTokens;
  const stopSequences = stop_sequences ?? stop;
  if (stopSequences !== undefined) renamed.stop_sequences = stopSequences;
  const options = pickForwardedModelParameters(camelizeModelParameters(renamed), FORWARDED_GENERATE_CONTENT_KEYS);
  return Object.keys(options).length > 0 ? options : undefined;
}
