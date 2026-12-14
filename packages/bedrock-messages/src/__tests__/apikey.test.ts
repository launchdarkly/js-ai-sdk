import type { BedrockRuntimeClientConfig } from '@aws-sdk/client-bedrock-runtime';
import type { AiConfigRep } from '@launchdarkly/ai-server';
import type { HttpHandler } from '@smithy/core/protocols';
import type { HttpRequest } from '@smithy/core/transport';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { captured } = vi.hoisted(() => ({ captured: [] as HttpRequest[] }));

vi.mock('@aws-sdk/client-bedrock-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-bedrock-runtime')>();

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

  class RecordingBedrockRuntimeClient extends actual.BedrockRuntimeClient {
    constructor(config: BedrockRuntimeClientConfig) {
      super({ ...config, requestHandler: recordingHandler });
    }
  }

  return { ...actual, BedrockRuntimeClient: RecordingBedrockRuntimeClient };
});

import { createBedrockMessagesHandler } from '../handler.js';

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
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKIADUMMYDUMMYDUMMY');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'dummysecretdummysecretdummysecret00000');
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
    const handler = createBedrockMessagesHandler({ apiKey: 'k', region: 'us-east-1' });
    await handler(config, 'hi').catch(() => undefined);

    expect(captured).toHaveLength(1);
    expect(authorizationOf(captured[0])).toBe('Bearer k');
  });

  it('sends Authorization: Bearer <env token> when apiKey is unset', async () => {
    process.env.AWS_BEARER_TOKEN_BEDROCK = 'envtok';
    const handler = createBedrockMessagesHandler({ region: 'us-east-1' });
    await handler(config, 'hi').catch(() => undefined);

    expect(captured).toHaveLength(1);
    expect(authorizationOf(captured[0])).toBe('Bearer envtok');
  });
});
