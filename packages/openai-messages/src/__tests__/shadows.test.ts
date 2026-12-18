// ─── Shadow requests through openaiMessages ─────────────────────────────────
//
// `openaiMessages` goes through the same path as `config()`, so it runs the shadow requests on
// the served rule by default and takes `skipShadows` and `shadowTimeoutSeconds`. It brings only its
// own handler, so a shadow on any other provider runs only if the caller passes a `registry` with a
// handler for it, and is skipped otherwise. The real OpenAI SDK runs against a stubbed `fetch`.

import { initClient, type LDClientInterface, type ProviderHandler, Registry, shutdown } from '@launchdarkly/ai-server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const CONTEXT = { kind: 'user', key: 'u1' };

function shadowEntry(id: string, variationKey: string) {
  return {
    id,
    variationKey,
    samplingRate: 1,
    endsAt: Date.now() + 3_600_000,
    ownerKind: 'member',
    ownerId: 'member-1',
  };
}

function variation(): Record<string, unknown> {
  return {
    _ldMeta: { enabled: true, variationKey: 'a', version: 1, mode: 'messages' },
    model: { name: 'gpt-4o' },
    provider: { name: 'OpenAI' },
    instructions: 'Be helpful.',
    shadowConfiguration: {
      shadows: { fallthrough: [shadowEntry('openai-shadow', 'b'), shadowEntry('anthropic-shadow', 'c')] },
      variations: {
        b: {
          _ldMeta: { enabled: true, variationKey: 'b', version: 2, mode: 'messages' },
          model: { name: 'gpt-4o-mini' },
          provider: { name: 'OpenAI' },
          instructions: 'Shadow on OpenAI.',
        },
        c: {
          _ldMeta: { enabled: true, variationKey: 'c', version: 3, mode: 'messages' },
          model: { name: 'claude-x' },
          provider: { name: 'Anthropic' },
          instructions: 'Shadow on Anthropic.',
        },
      },
    },
  };
}

function fakeClient() {
  const value = variation();
  return {
    variation: vi.fn().mockResolvedValue(value),
    variationDetail: vi.fn().mockResolvedValue({ value, reason: { kind: 'FALLTHROUGH' } }),
    track: vi.fn(),
    flush: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  };
}

function responseBody(text: string) {
  return {
    id: 'resp_1',
    object: 'response',
    status: 'completed',
    model: 'gpt-4o',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
    output_text: text,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

describe('openaiMessages shadow requests', () => {
  let client: ReturnType<typeof fakeClient>;
  let models: string[];

  beforeEach(async () => {
    process.env.OPENAI_API_KEY = 'test-key';
    models = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init: RequestInit) => {
        const body = JSON.parse(init.body as string);
        models.push(body.model);
        return new Response(JSON.stringify(responseBody(`answer from ${body.model}`)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    await shutdown();
    client = fakeClient();
    await initClient(client as unknown as LDClientInterface);
  });

  afterEach(async () => {
    await shutdown();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const shadowSuccesses = () =>
    client.track.mock.calls
      .filter((call) => call[0] === '$ld:ai-shadow:generation:success')
      .map((call) => call[2]?.shadowRequestId);

  it('runs the OpenAI shadow by default and skips the shadow on another provider', async () => {
    const { openaiMessages } = await import('../handler.js');
    const response = await openaiMessages('flag', 'hello', CONTEXT);

    expect(response.response).toBe('answer from gpt-4o');
    expect(response).not.toHaveProperty('shadowTasks');
    await vi.waitFor(() => expect(shadowSuccesses()).toEqual(['openai-shadow']));
    expect(models).toEqual(['gpt-4o', 'gpt-4o-mini']);
  });

  it('also runs the shadow on another provider when a registry has a handler for it', async () => {
    const { openaiMessages } = await import('../handler.js');
    const anthropic = vi.fn(async () => ({
      output: 'answer from claude-x',
      usage: { input_tokens: 1, output_tokens: 1 },
    }));
    const handler = anthropic as unknown as ProviderHandler;
    handler.providesFor = ['Anthropic', 'messages'];
    const response = await openaiMessages('flag', 'hello', CONTEXT, {
      registry: new Registry({ handlers: [handler] }),
    });

    expect(response.response).toBe('answer from gpt-4o');
    await vi.waitFor(() => expect(shadowSuccesses().sort()).toEqual(['anthropic-shadow', 'openai-shadow']));
    expect(anthropic).toHaveBeenCalledTimes(1);
    expect(models).toEqual(['gpt-4o', 'gpt-4o-mini']);
  });

  it('returns only the OpenAI shadow as a task with skipShadows', async () => {
    const { openaiMessages } = await import('../handler.js');
    const response = await openaiMessages('flag', 'hello', CONTEXT, { skipShadows: true, shadowTimeoutSeconds: 5 });

    expect(response.shadowTasks?.map((task) => task.shadowRequestId)).toEqual(['openai-shadow']);
    expect(response.shadowTasks?.[0]?.timeoutSeconds).toBe(5);
    expect(models).toEqual(['gpt-4o']);
  });

  it('rejects an invalid shadowTimeoutSeconds', async () => {
    const { openaiMessages } = await import('../handler.js');
    expect(() => openaiMessages('flag', 'hello', CONTEXT, { shadowTimeoutSeconds: 0 })).toThrow(RangeError);
  });
});
