import type { AiConfigRep } from '@launchdarkly/ai-server';
import type { HttpHandler } from '@smithy/core/protocols';
import type { HttpRequest } from '@smithy/core/transport';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Strands resolves its own @aws-sdk/client-bedrock-runtime import outside vitest's
// transform pipeline, so a module mock cannot intercept it. Its documented
// clientConfig.requestHandler seam reaches the same place: the real client and its
// full middleware stack run, but nothing goes on the wire.
const recordingHandler: HttpHandler = {
  async handle(request) {
    captured.push(request);
    throw new Error('request captured; no network');
  },
  destroy() {},
  updateHttpClientConfig() {},
  httpHandlerConfigs() {
    return {};
  },
};

const { captured } = vi.hoisted(() => ({ captured: [] as HttpRequest[] }));

import { createBedrockAgentsHandler } from '../handler.js';

const config = {
  model: { name: 'anthropic.claude-sonnet-4-5', region: 'us' },
  provider: { name: 'Bedrock' },
  instructions: 'x',
} satisfies AiConfigRep;

function authorizationOf(request: HttpRequest | undefined): string | undefined {
  const entry = Object.entries(request?.headers ?? {}).find(([name]) => name.toLowerCase() === 'authorization');
  return entry?.[1];
}

describe('apiKey auth scheme', () => {
  const originalBearer = process.env.AWS_BEARER_TOKEN_BEDROCK;

  beforeEach(() => {
    captured.length = 0;
    delete process.env.AWS_BEARER_TOKEN_BEDROCK;
    // No static credentials are stubbed: the apiKey case must authenticate with the bearer
    // token alone, so these stubs keep "no ambient credentials" true on a developer machine.
    vi.stubEnv('AWS_EC2_METADATA_DISABLED', 'true');
    vi.stubEnv('AWS_CONFIG_FILE', '/nonexistent/aws-config');
    vi.stubEnv('AWS_SHARED_CREDENTIALS_FILE', '/nonexistent/aws-credentials');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalBearer === undefined) delete process.env.AWS_BEARER_TOKEN_BEDROCK;
    else process.env.AWS_BEARER_TOKEN_BEDROCK = originalBearer;
  });

  it('sends Authorization: Bearer <apiKey> when AWS_BEARER_TOKEN_BEDROCK is unset', async () => {
    const handler = createBedrockAgentsHandler({
      apiKey: 'sk-bedrock-dummy',
      region: 'us-east-1',
      modelOptions: () => ({ clientConfig: { requestHandler: recordingHandler } }),
    });
    // Reaching the recording handler at all proves credential resolution was skipped: SigV4
    // resolution runs before the request and would have thrown with no ambient credentials.
    await expect(handler(config, 'hi')).rejects.toThrow('request captured; no network');

    expect(captured).toHaveLength(1);
    expect(authorizationOf(captured[0])).toBe('Bearer sk-bedrock-dummy');
  });
});
