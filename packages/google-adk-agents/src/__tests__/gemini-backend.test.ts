/**
 * Real `@google/adk` Gemini client (no network: only construction is checked). The app's settings
 * decide the transport: the Developer API by default, Vertex only through `useVertexai`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveModel, resolveVertex } from '../handler.js';

const config = { provider: { name: 'Google' }, model: { name: 'gemini-2.5-flash' }, instructions: 'x' };

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('Gemini backend', () => {
  it.each([
    ['an explicit apiKey', { apiKey: 'an-api-key' }, {}],
    ['a GOOGLE_API_KEY in the environment', {}, { GOOGLE_API_KEY: 'an-env-key' }],
  ])('stays on the Developer API under GOOGLE_GENAI_USE_VERTEXAI, with %s', (_name, options, env) => {
    vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'true');
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'some-project');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'us-central1');
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);

    const model = resolveModel(config as never, options as never, undefined) as {
      vertexai: boolean;
      apiClient: { vertexai: boolean };
    };

    expect(model.vertexai).toBe(false);
    // The client that makes the requests, not just the flag on the model.
    expect(model.apiClient.vertexai).toBe(false);
    // The caller's environment is put back.
    expect(process.env.GOOGLE_GENAI_USE_VERTEXAI).toBe('true');
  });

  it('uses Vertex when the handler opts in, whatever the environment says', () => {
    vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'false');
    const options = { useVertexai: true, project: 'proj', location: 'us-central1' };

    const model = resolveModel(config as never, options, resolveVertex(options)) as { vertexai: boolean };

    expect(model.vertexai).toBe(true);
  });
});
