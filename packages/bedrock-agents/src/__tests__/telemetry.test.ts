import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Capture and usage are span concerns, so these run against a real tracer with a Strands mock that
 * fires the model hooks and can report or omit usage.
 */
const {
  Agent,
  BedrockModel,
  BeforeModelCallEvent,
  AfterModelCallEvent,
  BeforeToolCallEvent,
  AfterToolCallEvent,
  modelState,
} = vi.hoisted(() => {
  class BeforeModelCallEvent {}
  class AfterModelCallEvent {}
  class BeforeToolCallEvent {}
  class AfterToolCallEvent {}
  const modelState: { usage?: Record<string, unknown>; stopReason?: string } = {};

  class Agent {
    cancel = vi.fn();
    messages: unknown[] = [];
    private hooks = new Map<unknown, Array<(event: unknown) => void>>();

    addHook(eventType: unknown, cb: (event: unknown) => void) {
      const list = this.hooks.get(eventType) ?? [];
      list.push(cb);
      this.hooks.set(eventType, list);
    }

    fire(eventType: unknown, event: unknown) {
      for (const cb of this.hooks.get(eventType) ?? []) cb(event);
    }

    invoke = async () => {
      this.messages = [{ role: 'user', content: [{ text: 'hello' }] }];
      this.fire(BeforeModelCallEvent, { agent: this });
      this.fire(AfterModelCallEvent, {
        agent: this,
        stopData: {
          message: {
            content: [{ text: 'hi' }],
            ...(modelState.usage ? { metadata: { usage: modelState.usage } } : {}),
          },
          stopReason: modelState.stopReason ?? 'endTurn',
        },
      });
      return {
        lastMessage: { role: 'assistant', content: [{ text: 'hi' }] },
        metrics: modelState.usage ? { accumulatedUsage: modelState.usage } : {},
      };
    };

    stream = vi.fn();
  }

  return {
    Agent,
    BedrockModel: vi.fn(class {}),
    BeforeModelCallEvent,
    AfterModelCallEvent,
    BeforeToolCallEvent,
    AfterToolCallEvent,
    modelState,
  };
});

vi.mock('@strands-agents/sdk', () => ({
  Agent,
  BedrockModel,
  tool: vi.fn((definition) => definition),
  BeforeModelCallEvent,
  AfterModelCallEvent,
  BeforeToolCallEvent,
  AfterToolCallEvent,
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

const root = () => exporter.getFinishedSpans().find((span) => span.name === 'invoke_agent');
const chat = () => exporter.getFinishedSpans().find((span) => span.name.startsWith('chat'));

describe('bedrock-agents telemetry', () => {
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
    modelState.usage = undefined;
    modelState.stopReason = undefined;
    exporter.reset();
  });

  it('captures content by default, honours an explicit override, and resolves it per call', async () => {
    const handler = createBedrockAgentsHandler();

    await handler(baseConfig as never, 'hello');
    expect(root()?.attributes['gen_ai.input.messages']).toBeDefined();
    expect(chat()?.attributes['gen_ai.input.messages']).toBeDefined();

    exporter.reset();
    handler.captureContent = false;
    await handler(baseConfig as never, 'hello');
    expect(root()?.attributes['gen_ai.input.messages']).toBeUndefined();
    expect(chat()?.attributes['gen_ai.input.messages']).toBeUndefined();

    exporter.reset();
    await createBedrockAgentsHandler({ captureContent: false })(baseConfig as never, 'hello');
    expect(root()?.attributes['gen_ai.input.messages']).toBeUndefined();

    exporter.reset();
    await createBedrockAgentsHandler({ captureContent: true })(baseConfig as never, 'hello');
    expect(root()?.attributes['gen_ai.input.messages']).toBeDefined();
  });

  it('maps finish reasons through the shared table and passes unmapped ones through', async () => {
    const handler = createBedrockAgentsHandler();

    modelState.stopReason = 'toolUse';
    await handler(baseConfig as never, 'hello');
    expect(chat()?.attributes['gen_ai.response.finish_reasons']).toEqual(['tool_calls']);

    exporter.reset();
    modelState.stopReason = 'maxTokens';
    await handler(baseConfig as never, 'hello');
    expect(chat()?.attributes['gen_ai.response.finish_reasons']).toEqual(['length']);

    exporter.reset();
    modelState.stopReason = 'contentFiltered';
    await handler(baseConfig as never, 'hello');
    expect(chat()?.attributes['gen_ai.response.finish_reasons']).toEqual(['contentFiltered']);
  });

  it('writes no usage attributes when the provider reports none', async () => {
    await createBedrockAgentsHandler()(baseConfig as never, 'hello');

    expect(root()?.attributes['gen_ai.usage.input_tokens']).toBeUndefined();
    expect(chat()?.attributes['gen_ai.usage.input_tokens']).toBeUndefined();
  });

  it('writes usage attributes when the provider reports zero', async () => {
    modelState.usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

    await createBedrockAgentsHandler()(baseConfig as never, 'hello');

    expect(root()?.attributes['gen_ai.usage.input_tokens']).toBe(0);
    expect(chat()?.attributes['gen_ai.usage.input_tokens']).toBe(0);
  });
});
