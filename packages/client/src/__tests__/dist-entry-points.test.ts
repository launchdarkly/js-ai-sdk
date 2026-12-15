/**
 * The built bundles, not the source. The root and experimental entry points are bundled
 * separately with no code splitting, so each carries its own copy of the shadow module and of
 * `config()`. These tests pin what each bundle exports and that the deprecated names on the
 * experimental bundle still work against a client initialized through the root bundle.
 *
 * They need `yarn build` (or, in CI, the `client-dist` artifact) to have run first.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@launchdarkly/node-server-sdk', () => ({ init: vi.fn() }));

type Root = typeof import('../index.js');
type Experimental = typeof import('../experimental.js');

const ROOT_URL = new URL('../../dist/index.js', import.meta.url);
const EXPERIMENTAL_URL = new URL('../../dist/experimental.js', import.meta.url);

async function load(): Promise<{ root: Root; experimental: Experimental }> {
  for (const url of [ROOT_URL, EXPERIMENTAL_URL]) {
    if (!existsSync(fileURLToPath(url))) {
      throw new Error(`${fileURLToPath(url)} is missing. Run \`yarn build\` before the tests.`);
    }
  }
  const root = (await import(ROOT_URL.href)) as Root;
  const experimental = (await import(EXPERIMENTAL_URL.href)) as Experimental;
  return { root, experimental };
}

const CONTEXT = { kind: 'user', key: 'u1' };

function variation(): Record<string, unknown> {
  return {
    _ldMeta: { enabled: true, variationKey: 'a', version: 1, mode: 'messages' },
    model: { name: 'gpt-4' },
    provider: { name: 'TestProvider' },
    instructions: 'Be helpful.',
    shadowConfiguration: {
      shadows: {
        fallthrough: [
          {
            id: 'shadow-1',
            variationKey: 'b',
            samplingRate: 1,
            endsAt: Date.now() + 3_600_000,
            ownerKind: 'member',
            ownerId: 'member-1',
          },
        ],
      },
      variations: {
        b: {
          _ldMeta: { enabled: true, variationKey: 'b', version: 2, mode: 'messages' },
          model: { name: 'claude-x' },
          provider: { name: 'ShadowProvider' },
          instructions: 'Shadow.',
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

function recorder(provider: string, output: string) {
  const inputs: Array<string | undefined> = [];
  const handler = Object.assign(
    async (_config: unknown, input: string | undefined) => {
      inputs.push(input);
      return { output, usage: { input_tokens: 3, output_tokens: 2 } };
    },
    { providesFor: [provider, 'messages'] },
  );
  return { inputs, handler };
}

describe('built entry points', () => {
  afterEach(async () => {
    const { root } = await load();
    await root.shutdown();
  });

  it('exports runShadow from the root and not shadowConfig', async () => {
    const { root } = await load();
    expect(typeof root.runShadow).toBe('function');
    expect(typeof root.config).toBe('function');
    expect(root).not.toHaveProperty('shadowConfig');
  });

  it('exports shadowConfig and runShadow from the experimental entry', async () => {
    const { experimental } = await load();
    expect(typeof experimental.shadowConfig).toBe('function');
    expect(typeof experimental.runShadow).toBe('function');
  });

  it('runs a shadow from the experimental shadowConfig on a client initialized through the root', async () => {
    const { root, experimental } = await load();
    const client = fakeClient();
    await root.initClient(client as unknown as Parameters<Root['initClient']>[0]);
    const served = recorder('TestProvider', 'primary answer');
    const shadow = recorder('ShadowProvider', 'shadow answer');

    const response = await experimental
      .shadowConfig({ key: 'flag', handler: [served.handler, shadow.handler] })
      .invoke('hello', CONTEXT);

    expect(response.response).toBe('primary answer');
    expect(served.inputs).toEqual(['hello']);
    await vi.waitFor(() => expect(shadow.inputs).toEqual(['hello']));
    await vi.waitFor(() =>
      expect(
        client.track.mock.calls.some(
          (call) => call[0] === '$ld:ai-shadow:generation:success' && call[2]?.shadowRequestId === 'shadow-1',
        ),
      ).toBe(true),
    );
  });
});
