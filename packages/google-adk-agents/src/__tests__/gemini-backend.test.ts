/**
 * Real `@google/adk` Gemini client (no network: only construction is checked). The app's settings
 * decide the transport: the Developer API by default, Vertex only through `useVertexai`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGoogleAdkAgentsHandler, resolveModel, resolveVertex } from '../handler.js';
import { toAdkAgents } from '../native-graph.js';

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

  // ADK reads the variable again on every run to decide whether structured output can sit next to
  // tools. Under it, ADK would send both to the Developer API, which rejects the combination.
  describe('structured output with tools while GOOGLE_GENAI_USE_VERTEXAI is set', () => {
    const withToolAndSchema = {
      ...config,
      tools: { lookup: { name: 'lookup', description: 'look it up', parameters: { type: 'object' } } },
      outputFormat: { type: 'object', properties: { ok: { type: 'boolean' } } },
    };

    it('fails before any model call on the Developer API path', async () => {
      vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'true');
      const fetchSpy = vi.fn(async () => {
        throw new Error('network is not available in tests');
      });
      vi.stubGlobal('fetch', fetchSpy);
      try {
        const handler = createGoogleAdkAgentsHandler({ apiKey: 'an-api-key' });
        await expect(handler(withToolAndSchema as never, 'hi', { lookup: () => 'x' })).rejects.toThrow(
          /GOOGLE_GENAI_USE_VERTEXAI.*Unset the variable, or pass useVertexai/s,
        );
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('fails a graph node the same way', async () => {
      vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'true');
      const definition = {
        key: 'graph',
        root: { key: 'solo', config: withToolAndSchema, edges: [], isTerminal: () => true },
        getNode: () => {
          throw new Error('no other nodes');
        },
      };
      await expect(
        toAdkAgents(definition as never, { apiKey: 'an-api-key', toolHandlers: { lookup: () => 'x' } }).call('hi'),
      ).rejects.toThrow(/GOOGLE_GENAI_USE_VERTEXAI.*Unset the variable, or pass useVertexai/s);
    });

    it.each([
      'gemini-1.5-flash',
      'gemma-3-27b-it',
    ])('lets %s go to the model: ADK uses its fallback tool instead of sending both', async (name) => {
      vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'true');
      const fetchSpy = vi.fn(async () => {
        throw new Error('network is not available in tests');
      });
      vi.stubGlobal('fetch', fetchSpy);
      try {
        const other = { ...withToolAndSchema, model: { name } };
        const handler = createGoogleAdkAgentsHandler({ apiKey: 'an-api-key' });
        await expect(handler(other as never, 'hi', { lookup: () => 'x' })).rejects.not.toThrow(/Unset the variable/);
        expect(fetchSpy).toHaveBeenCalled();

        fetchSpy.mockClear();
        const definition = {
          key: 'graph',
          root: { key: 'solo', config: other, edges: [], isTerminal: () => true },
          getNode: () => {
            throw new Error('no other nodes');
          },
        };
        await expect(
          toAdkAgents(definition as never, { apiKey: 'an-api-key', toolHandlers: { lookup: () => 'x' } }).call('hi'),
        ).rejects.not.toThrow(/Unset the variable/);
        expect(fetchSpy).toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it.each([
      ['false', 'true', false],
      ['true', 'false', true],
    ])('lets GOOGLE_GENAI_USE_ENTERPRISE=%s win over GOOGLE_GENAI_USE_VERTEXAI=%s', async (enterprise, vertexai, throws) => {
      vi.stubEnv('GOOGLE_GENAI_USE_ENTERPRISE', enterprise);
      vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', vertexai);
      const { assertStructuredOutputFits } = await import('../handler.js');
      const run = () => assertStructuredOutputFits({}, undefined, true, 1, 'gemini-2.5-flash');
      if (throws) expect(run).toThrow(/Unset the variable/);
      else expect(run).not.toThrow();
    });

    it('leaves a handler alone when the app injects its own model or opts into Vertex', async () => {
      vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'true');
      const { assertStructuredOutputFits } = await import('../handler.js');
      expect(() => assertStructuredOutputFits({ model: {} }, undefined, true, 1, 'gemini-2.5-flash')).not.toThrow();
      expect(() =>
        assertStructuredOutputFits({}, { project: 'p', location: 'l' }, true, 1, 'gemini-2.5-flash'),
      ).not.toThrow();
      expect(() => assertStructuredOutputFits({}, undefined, true, 0, 'gemini-2.5-flash')).not.toThrow();
    });
  });
});
