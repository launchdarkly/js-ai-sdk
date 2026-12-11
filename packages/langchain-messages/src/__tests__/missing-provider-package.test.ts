import { SpanStatusCode, trace } from '@opentelemetry/api';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The provider packages are optional peers, so a config for a provider whose package is not
// installed must fail with an error that names the package to install, keeps the import error as
// its cause, and ends the root span as an error.

vi.mock('@langchain/google-genai', () => {
  throw new Error("Cannot find package '@langchain/google-genai'");
});

vi.mock('@langchain/aws', () => {
  throw new Error("Cannot find package '@langchain/aws'");
});

vi.mock('@langchain/anthropic', () => {
  throw new Error("Cannot find package '@langchain/anthropic'");
});

vi.mock('@langchain/openai', () => {
  throw new Error("Cannot find package '@langchain/openai'");
});

import { createLangChainMessagesHandler } from '../handler.js';

const configFor = (provider: string, name: string) => ({
  model: { name },
  provider: { name: provider },
  instructions: 'You are helpful.',
});

const exporter = new InMemorySpanExporter();
const tracerProvider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });

const expectFailedRootSpan = (install: string) => {
  const roots = exporter.getFinishedSpans().filter((span) => span.name === 'invoke_agent');
  expect(roots).toHaveLength(1);
  expect(roots[0].status.code).toBe(SpanStatusCode.ERROR);
  expect(roots[0].status.message).toContain(install);
  exporter.reset();
};

const expectInstallErrorWithCause = (error: unknown, install: string, pkg: string) => {
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain(install);
  expect((error as Error).cause).toBeInstanceOf(Error);
  // The test runner wraps a throwing mock factory, so the import error may sit one cause deeper.
  const causeMessages: string[] = [];
  for (let cause = (error as Error).cause; cause instanceof Error; cause = cause.cause) {
    causeMessages.push(cause.message);
  }
  expect(causeMessages.join('\n')).toContain(`Cannot find package '${pkg}'`);
};

describe('createLangChainMessagesHandler: missing provider package', () => {
  beforeAll(() => {
    trace.setGlobalTracerProvider(tracerProvider);
  });

  afterAll(async () => {
    await tracerProvider.shutdown();
  });

  beforeEach(() => {
    exporter.reset();
  });

  it.each([
    ['Gemini', 'gemini-3.1-pro-preview', '@langchain/google-genai'],
    ['Bedrock', 'anthropic.claude-sonnet-4-5', '@langchain/aws'],
    ['Anthropic', 'claude-sonnet-4-5', '@langchain/anthropic'],
    ['OpenAI', 'gpt-4o', '@langchain/openai'],
  ])('names the package for a %s config, keeps the cause, and fails the root span, on invoke and stream', async (provider, name, pkg) => {
    const install = `npm install ${pkg}`;
    const handler = createLangChainMessagesHandler();

    const invokeError = await handler(configFor(provider, name) as never, 'q', {}, {}).catch((e: unknown) => e);
    expectInstallErrorWithCause(invokeError, install, pkg);
    expectFailedRootSpan(install);

    let streamError: unknown;
    try {
      for await (const _event of handler.stream?.(configFor(provider, name) as never, 'q', {}, {}) ?? []) {
        // drain
      }
    } catch (e) {
      streamError = e;
    }
    expectInstallErrorWithCause(streamError, install, pkg);
    expectFailedRootSpan(install);
  });
});
