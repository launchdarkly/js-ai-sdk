import { context, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Unlike `handler.test.ts`, this file does not mock `@opentelemetry/api`.
 *
 * Streaming already ends `openModelSpan` as abandoned in `finally`. This asserts that early
 * return from the consumer closes the in-flight chat span without marking it ERROR.
 */

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));

vi.mock('@aws-sdk/client-bedrock-runtime', () => {
  class BedrockRuntimeClient {
    send = mockSend;
  }
  class ConverseCommand {
    constructor(readonly input: unknown) {}
  }
  class ConverseStreamCommand {
    constructor(readonly input: unknown) {}
  }
  return { BedrockRuntimeClient, ConverseCommand, ConverseStreamCommand };
});

import { createBedrockMessagesHandler } from '../handler.js';

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
const contextManager = new AsyncLocalStorageContextManager();

const baseConfig = {
  model: { name: 'anthropic.claude-sonnet-4-5', region: 'us' },
  provider: { name: 'Bedrock' },
  instructions: 'Be concise.',
};

const spans = () => exporter.getFinishedSpans();
const named = (prefix: string) => spans().filter((s) => s.name.startsWith(prefix));
const root = () => spans().find((s) => s.name === 'invoke_agent');

describe('bedrock-messages span tree against a real tracer', () => {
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
    vi.clearAllMocks();
    exporter.reset();
  });

  it('ends every span as cancelled when the consumer abandons the stream mid-flight', async () => {
    mockSend.mockResolvedValue({
      stream: (async function* () {
        yield { contentBlockDelta: { delta: { text: 'one' } } };
        yield { contentBlockDelta: { delta: { text: 'two' } } };
      })(),
    });

    const gen = createBedrockMessagesHandler().stream?.(baseConfig as never, 'q', {}, {}) as AsyncGenerator<unknown>;
    for await (const _chunk of gen) break;

    const rootSpan = root();
    expect(rootSpan).toBeDefined();
    expect(rootSpan?.attributes['launchdarkly.stream.abandoned']).toBe(true);
    expect(rootSpan?.status.code).toBe(2); // ERROR
    expect(rootSpan?.attributes['error.type']).toBe('cancelled');
    expect(rootSpan?.attributes['launchdarkly.run.cancelled']).toBe(true);

    const [chat] = named('chat');
    expect(chat).toBeDefined();
    expect(chat.attributes['launchdarkly.stream.abandoned']).toBe(true);
    expect(chat.status.code).toBe(2);
  });

  it('captures content by default, honours an explicit override, and resolves it per call', async () => {
    mockSend.mockResolvedValue({
      output: { message: { role: 'assistant', content: [{ text: 'hello' }] } },
      stopReason: 'end_turn',
      usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
    });
    const handler = createBedrockMessagesHandler();

    await handler(baseConfig as never, 'hello');
    expect(named('chat')[0].attributes['gen_ai.input.messages']).toBeDefined();
    expect(root()?.attributes['gen_ai.output.messages']).toBeDefined();

    exporter.reset();
    handler.captureContent = false;
    await handler(baseConfig as never, 'hello');
    expect(named('chat')[0].attributes['gen_ai.input.messages']).toBeUndefined();
    expect(root()?.attributes['gen_ai.output.messages']).toBeUndefined();

    exporter.reset();
    await createBedrockMessagesHandler({ captureContent: false })(baseConfig as never, 'hello');
    expect(named('chat')[0].attributes['gen_ai.input.messages']).toBeUndefined();

    exporter.reset();
    await createBedrockMessagesHandler({ captureContent: true })(baseConfig as never, 'hello');
    expect(named('chat')[0].attributes['gen_ai.input.messages']).toBeDefined();
  });

  it('writes no usage attributes when the provider reports none', async () => {
    mockSend.mockResolvedValue({
      output: { message: { role: 'assistant', content: [{ text: 'hello' }] } },
      stopReason: 'end_turn',
    });

    await createBedrockMessagesHandler()(baseConfig as never, 'hello');

    expect(root()?.attributes['gen_ai.usage.input_tokens']).toBeUndefined();
    expect(named('chat')[0].attributes['gen_ai.usage.input_tokens']).toBeUndefined();
  });

  it('writes usage attributes when the provider reports zero', async () => {
    mockSend.mockResolvedValue({
      output: { message: { role: 'assistant', content: [{ text: 'hello' }] } },
      stopReason: 'end_turn',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    });

    await createBedrockMessagesHandler()(baseConfig as never, 'hello');

    expect(root()?.attributes['gen_ai.usage.input_tokens']).toBe(0);
    expect(named('chat')[0].attributes['gen_ai.usage.input_tokens']).toBe(0);
  });

  it('writes no usage attributes when a stream reports none', async () => {
    mockSend.mockResolvedValue({
      stream: (async function* () {
        yield { contentBlockDelta: { delta: { text: 'hi' } } };
      })(),
    });

    for await (const _event of createBedrockMessagesHandler().stream!(baseConfig as never, 'hello')) {
      // Drain
    }

    expect(root()?.attributes['gen_ai.usage.input_tokens']).toBeUndefined();
    expect(named('chat')[0].attributes['gen_ai.usage.input_tokens']).toBeUndefined();
  });

  describe('a failed tool call', () => {
    const config = {
      ...baseConfig,
      tools: { badTool: { name: 'badTool', type: 'function' as const, parameters: {} } },
    };
    const toolTurn = (name: string) => ({
      output: { message: { role: 'assistant', content: [{ toolUse: { toolUseId: 'tu_1', name, input: { q: 1 } } }] } },
      stopReason: 'tool_use',
      usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
    });
    const run = (name: string, failure: unknown) => {
      mockSend.mockResolvedValueOnce(toolTurn(name));
      return createBedrockMessagesHandler({ captureContent: true })(config as never, 'q', {
        badTool: vi.fn().mockRejectedValue(failure),
      });
    };

    it('marks the failing execute_tool span tool_error, with the exception and no result', async () => {
      await expect(run('badTool', new Error('tool broke'))).rejects.toThrow('tool broke');

      const [tool] = named('execute_tool');
      expect(tool.status.code).toBe(SpanStatusCode.ERROR);
      expect(tool.attributes['error.type']).toBe('tool_error');
      expect(tool.attributes['gen_ai.tool.call.result']).toBeUndefined();
      expect(tool.events.map((e) => e.name)).toContain('exception');
    });

    it('marks a tool the config did not offer tool_error', async () => {
      await expect(run('ghost', new Error('unused'))).rejects.toThrow('ghost');

      const [tool] = named('execute_tool');
      expect(tool.status.code).toBe(SpanStatusCode.ERROR);
      expect(tool.attributes['error.type']).toBe('tool_error');
    });

    it('keeps the succeeding call OK when another call in the same run fails', async () => {
      mockSend.mockResolvedValueOnce({
        output: {
          message: {
            role: 'assistant',
            content: [
              { toolUse: { toolUseId: 'tu_ok', name: 'goodTool', input: { q: 1 } } },
              { toolUse: { toolUseId: 'tu_bad', name: 'badTool', input: { q: 2 } } },
            ],
          },
        },
        stopReason: 'tool_use',
        usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
      });
      const both = {
        ...baseConfig,
        tools: {
          goodTool: { name: 'goodTool', type: 'function' as const, parameters: {} },
          badTool: { name: 'badTool', type: 'function' as const, parameters: {} },
        },
      };
      await expect(
        createBedrockMessagesHandler({ captureContent: true })(both as never, 'q', {
          goodTool: vi.fn().mockResolvedValue('fine'),
          badTool: vi.fn().mockRejectedValue(new Error('tool broke')),
        }),
      ).rejects.toThrow('tool broke');

      const byName = (n: string) => named('execute_tool').find((s) => s.name === `execute_tool ${n}`);
      const ok = byName('goodTool');
      const bad = byName('badTool');
      expect(ok?.status.code).toBe(SpanStatusCode.OK);
      expect(ok?.attributes['gen_ai.tool.call.result']).toBeDefined();
      expect(ok?.attributes['error.type']).toBeUndefined();
      expect(bad?.status.code).toBe(SpanStatusCode.ERROR);
      expect(bad?.attributes['error.type']).toBe('tool_error');
      expect(bad?.attributes['gen_ai.tool.call.result']).toBeUndefined();
    });

    // The real OpenAI and Anthropic SDK abort errors keep `name === 'Error'`; only the class is named.
    class APIUserAbortError extends Error {}
    const sdkAbortShapes = [
      { shape: 'directly', make: () => new APIUserAbortError('Request was aborted.') },
      {
        shape: 'as the cause of an Error',
        make: () => new Error('tool aborted', { cause: new APIUserAbortError('Request was aborted.') }),
      },
    ];

    it.each(
      sdkAbortShapes,
    )('ends a tool call that throws a real-shaped APIUserAbortError $shape ERROR cancelled, not tool_error', async ({
      make,
    }) => {
      await expect(run('badTool', make())).rejects.toThrow('aborted');

      const [tool] = named('execute_tool');
      expect(tool.status.code).toBe(SpanStatusCode.ERROR);
      expect(tool.attributes['error.type']).toBe('cancelled');
      expect(tool.attributes['launchdarkly.run.cancelled']).toBe(true);
    });

    it('ends an aborted tool call ERROR cancelled, not tool_error', async () => {
      await expect(run('badTool', new DOMException('aborted', 'AbortError'))).rejects.toThrow('aborted');

      const [tool] = named('execute_tool');
      expect(tool.status.code).toBe(SpanStatusCode.ERROR);
      expect(tool.attributes['error.type']).toBe('cancelled');
      expect(tool.attributes['launchdarkly.run.cancelled']).toBe(true);
      expect(tool.attributes['gen_ai.tool.call.result']).toBeUndefined();
      expect(tool.events.map((e) => e.name)).toContain('exception');
    });

    // The run's signal is the caller's cancellation (a shadow's timeout). Once it has aborted, whatever
    // a tool throws, even a plain Error, is that cancellation; with the signal live it is a tool failure.
    const runSignalCases = [
      { aborted: true, errorType: 'cancelled' },
      { aborted: false, errorType: 'tool_error' },
    ];
    const withRunSignal = (aborted: boolean) => {
      const controller = new AbortController();
      const variables = { [Symbol.for('@launchdarkly/ai-server:run-report')]: { signal: controller.signal } };
      const toolHandlers = {
        badTool: vi.fn().mockImplementation(async () => {
          if (aborted) controller.abort();
          throw new Error('tool broke');
        }),
      };
      return { variables, toolHandlers };
    };
    const assertPlainErrorSpan = (aborted: boolean) => {
      const [tool] = named('execute_tool');
      expect(tool.status.code).toBe(SpanStatusCode.ERROR);
      expect(tool.attributes['error.type']).toBe(aborted ? 'cancelled' : 'tool_error');
      expect(tool.attributes['launchdarkly.run.cancelled']).toBe(aborted ? true : undefined);
      expect(tool.attributes['gen_ai.tool.call.result']).toBeUndefined();
      expect(tool.events.map((e) => e.name)).toContain('exception');
    };

    it.each(runSignalCases)('ends a plain tool Error $errorType when the run signal aborted is $aborted', async ({
      aborted,
    }) => {
      mockSend.mockResolvedValueOnce(toolTurn('badTool'));
      const { variables, toolHandlers } = withRunSignal(aborted);

      await expect(
        createBedrockMessagesHandler({ captureContent: true })(config as never, 'q', toolHandlers, variables),
      ).rejects.toThrow('tool broke');

      assertPlainErrorSpan(aborted);
    });

    it.each(runSignalCases)('does the same on the streaming path with the run signal aborted is $aborted', async ({
      aborted,
    }) => {
      mockSend.mockResolvedValueOnce({
        stream: (async function* () {
          yield {
            contentBlockStart: { contentBlockIndex: 0, start: { toolUse: { toolUseId: 'tu_1', name: 'badTool' } } },
          };
          yield { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: '{"q":1}' } } } };
          yield { messageStop: { stopReason: 'tool_use' } };
        })(),
      });
      const { variables, toolHandlers } = withRunSignal(aborted);

      const gen = createBedrockMessagesHandler({ captureContent: true }).stream?.(
        config as never,
        'q',
        toolHandlers,
        variables,
      ) as AsyncGenerator<unknown>;
      await expect(
        (async () => {
          for await (const _event of gen);
        })(),
      ).rejects.toThrow('tool broke');

      assertPlainErrorSpan(aborted);
    });
  });
});
