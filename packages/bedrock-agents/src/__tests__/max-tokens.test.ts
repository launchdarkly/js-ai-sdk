import type { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { context, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { MaxTokensError } from '@strands-agents/sdk';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createBedrockAgentsHandler } from '../handler.js';

/**
 * Real Strands 1.28 throws MaxTokensError instead of returning stopData when Bedrock stops for
 * max_tokens, so the finish reason has to be read from the error the handler is given.
 */
const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
const contextManager = new AsyncLocalStorageContextManager();

const baseConfig = {
  model: { name: 'anthropic.claude-sonnet-4-5', region: 'us' },
  provider: { name: 'Bedrock' },
  instructions: 'Be concise.',
};

function maxTokensClient(): BedrockRuntimeClient {
  return {
    send: async () => ({
      stream: (async function* () {
        yield { messageStart: { role: 'assistant' } };
        yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'partial' } } };
        yield { messageStop: { stopReason: 'max_tokens' } };
      })(),
    }),
  } as unknown as BedrockRuntimeClient;
}

const chat = () => exporter.getFinishedSpans().find((span) => span.name.startsWith('chat'));

describe('bedrock-agents max-token stop', () => {
  beforeAll(() => {
    contextManager.enable();
    context.setGlobalContextManager(contextManager);
    trace.setGlobalTracerProvider(provider);
  });

  afterAll(async () => {
    context.disable();
    await provider.shutdown();
  });

  beforeEach(() => {
    exporter.reset();
  });

  it('rethrows the real MaxTokensError and reports a failed span with the length finish reason', async () => {
    const handler = createBedrockAgentsHandler({ client: maxTokensClient() });

    await expect(handler(baseConfig as never, 'hello')).rejects.toBeInstanceOf(MaxTokensError);

    expect(chat()?.status.code).toBe(SpanStatusCode.ERROR);
    expect(chat()?.attributes['gen_ai.response.finish_reasons']).toEqual(['length']);
  });
});
