import { context, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { agentInvoke, agentStream, Agent, BedrockModel } = vi.hoisted(() => {
  const agentInvoke = vi.fn();
  const agentStream = vi.fn(async function* () {
    yield {
      type: 'agentResultEvent',
      result: { lastMessage: { content: [{ text: 'ok' }] }, metrics: { accumulatedUsage: {} } },
    };
  });
  const Agent = vi.fn(
    class {
      invoke = agentInvoke;
      stream = agentStream;
    },
  );
  const BedrockModel = vi.fn(class {});
  return { agentInvoke, agentStream, Agent, BedrockModel };
});

vi.mock('@strands-agents/sdk', () => ({
  Agent,
  BedrockModel,
  tool: vi.fn((definition) => definition),
}));

import { createBedrockAgentsHandler } from '../handler.js';

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
const contextManager = new AsyncLocalStorageContextManager();

const baseConfig = {
  model: { name: 'anthropic.claude-sonnet-4-5', region: 'us' },
  provider: { name: 'Bedrock' },
  instructions: 'Be concise.',
};

const withTurns = (parameters: Record<string, unknown>) => ({
  ...baseConfig,
  model: { ...baseConfig.model, parameters },
});

const result = (stopReason?: string) => ({
  stopReason,
  lastMessage: { role: 'assistant', content: [{ text: 'done' }] },
  metrics: { accumulatedUsage: { inputTokens: 11, outputTokens: 4, totalTokens: 15 } },
});

const rootSpan = () => exporter.getFinishedSpans().find((span) => span.name === 'invoke_agent');

const drain = async (config: unknown) => {
  const events: unknown[] = [];
  for await (const event of createBedrockAgentsHandler().stream?.(config as never, 'hello') ?? []) {
    events.push(event);
  }
  return events;
};

describe('bedrock-agents tool-loop cap', () => {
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
    agentInvoke.mockResolvedValue(result());
    agentStream.mockImplementation(async function* () {
      yield {
        type: 'agentResultEvent',
        result: { lastMessage: { content: [{ text: 'ok' }] }, metrics: { accumulatedUsage: {} } },
      };
    });
  });

  it('passes the model maxTurns parameter to Strands as a turn limit on invoke', async () => {
    await createBedrockAgentsHandler()(withTurns({ maxTurns: 3 }) as never, 'hello');

    expect(agentInvoke).toHaveBeenCalledWith('hello', { limits: { turns: 3 } });
  });

  it('reads the snake_case max_turns spelling and passes the same limit', async () => {
    await createBedrockAgentsHandler()(withTurns({ max_turns: 4 }) as never, 'hello');

    expect(agentInvoke).toHaveBeenCalledWith('hello', { limits: { turns: 4 } });
  });

  it('passes the turn limit on the stream path too', async () => {
    await drain(withTurns({ maxTurns: 3 }));

    expect(agentStream).toHaveBeenCalledWith('hello', { limits: { turns: 3 } });
  });

  it('rejects when invoke stops on the turns limit and records an ERROR span', async () => {
    agentInvoke.mockResolvedValue(result('limitTurns'));

    await expect(createBedrockAgentsHandler()(withTurns({ maxTurns: 3 }) as never, 'hello')).rejects.toThrow(
      'Tool loop exceeded the maximum number of turns (3)',
    );

    const root = rootSpan();
    expect(root?.status.code).toBe(SpanStatusCode.ERROR);
    expect(root?.attributes['gen_ai.output.messages']).toBeUndefined();
  });

  it('rejects when the stream stops on the turns limit, without emitting done', async () => {
    agentStream.mockImplementation(async function* () {
      yield {
        type: 'agentResultEvent',
        result: result('limitTurns'),
      };
    });

    await expect(drain(withTurns({ maxTurns: 3 }))).rejects.toThrow(
      'Tool loop exceeded the maximum number of turns (3)',
    );

    const root = rootSpan();
    expect(root?.status.code).toBe(SpanStatusCode.ERROR);
    expect(root?.attributes['gen_ai.output.messages']).toBeUndefined();
  });

  it('passes no options when the parameter is absent, leaving behavior unchanged', async () => {
    const output = await createBedrockAgentsHandler()(baseConfig as never, 'hello');

    expect(agentInvoke.mock.calls[0]).toEqual(['hello']);
    expect(output.output).toBe('done');

    const events = await drain(baseConfig);
    expect(agentStream.mock.calls[0]).toEqual(['hello']);
    expect(events.at(-1)).toMatchObject({ type: 'done' });
  });
});
