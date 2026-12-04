import { describe, expect, it, vi } from 'vitest';
import { configure, shutdown } from '../index.js';
import { wrapToolHandlers } from '../tracking.js';
import { NativeTool } from '../types.js';
import {
  camelizeModelParameters,
  createHandler,
  isFunctionTool,
  NO_FEATURE_FLAG_EVENT_KEY,
  normalizeMode,
  normalizeModelParameters,
  numberOrZero,
  parseJSONWithPossibleFences,
  parseTemplate,
  parseUsage,
  pickForwardedModelParameters,
  setLdSpanAttributes,
  setUsageSpanAttributes,
  validateMaxRetries,
} from '../utils.js';

// ─── isFunctionTool ───────────────────────────────────────────────────────────

describe('isFunctionTool', () => {
  it('accepts a plain function and rejects a missing handler', () => {
    expect(isFunctionTool('fn', () => 1)).toBe(true);
    expect(isFunctionTool('missing', undefined)).toBe(false);
  });

  it('rejects a NativeTool and its tracking stub, warning once per tool key', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const native = new NativeTool(Symbol('web'), 'WebSearch');
    const { web: stub } = wrapToolHandlers({ web: native }, { kind: 'user', key: 'u' }, {} as never);
    expect(typeof stub).toBe('function');
    expect(isFunctionTool('web', stub)).toBe(false);
    expect(isFunctionTool('web', native)).toBe(false);
    expect(isFunctionTool('other', native)).toBe(false);
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      '[LaunchDarkly] Skipping native tool "web": this handler has no built-in tool for it.',
      '[LaunchDarkly] Skipping native tool "other": this handler has no built-in tool for it.',
    ]);
    warn.mockRestore();
  });
});

// ─── parseTemplate ────────────────────────────────────────────────────────────

describe('parseTemplate', () => {
  it('replaces a single placeholder', () => {
    expect(parseTemplate('Hello {{name}}', { name: 'world' })).toBe('Hello world');
  });

  it('replaces multiple placeholders', () => {
    expect(parseTemplate('{{greeting}}, {{name}}!', { greeting: 'Hi', name: 'Alice' })).toBe('Hi, Alice!');
  });

  it('leaves unknown placeholders unchanged', () => {
    expect(parseTemplate('Hello {{missing}}', {})).toBe('Hello {{missing}}');
  });

  it('resolves dot-notation access', () => {
    expect(parseTemplate('Hi {{user.name}}', { user: { name: 'Alice' } })).toBe('Hi Alice');
  });

  it('leaves placeholder unchanged when dot-notation path is partially missing', () => {
    expect(parseTemplate('{{user.missing}}', { user: {} })).toBe('{{user.missing}}');
  });

  it('resolves deeply nested values', () => {
    expect(parseTemplate('{{a.b.c}}', { a: { b: { c: 42 } } })).toBe('42');
  });

  it('coerces non-string values to string', () => {
    expect(parseTemplate('{{count}}', { count: 7 })).toBe('7');
    expect(parseTemplate('{{flag}}', { flag: true })).toBe('true');
  });

  it('returns template unchanged when variables map is empty', () => {
    expect(parseTemplate('No subs here', {})).toBe('No subs here');
  });

  it('returns template unchanged when there are no placeholders', () => {
    expect(parseTemplate('plain string', { name: 'ignored' })).toBe('plain string');
  });

  it('replaces the same placeholder appearing multiple times', () => {
    expect(parseTemplate('{{x}} and {{x}}', { x: 'foo' })).toBe('foo and foo');
  });
});

// ─── parseJSONWithPossibleFences ──────────────────────────────────────────────

describe('parseJSONWithPossibleFences', () => {
  it('parses plain JSON', () => {
    expect(parseJSONWithPossibleFences('{"a":1}')).toEqual({ a: 1 });
  });

  it('parses JSON fenced with ```json', () => {
    expect(parseJSONWithPossibleFences('```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  it('parses JSON fenced with bare ```', () => {
    expect(parseJSONWithPossibleFences('```\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  it('handles leading/trailing whitespace inside fences', () => {
    expect(parseJSONWithPossibleFences('```json\n  {"a":1}  \n```')).toEqual({ a: 1 });
  });

  it('parses JSON fenced with ```json\\r\\n (Windows line endings)', () => {
    expect(parseJSONWithPossibleFences('```json\r\n{"a":1}\r\n```')).toEqual({ a: 1 });
  });

  it('parses JSON fenced with bare ```\\r\\n (Windows line endings)', () => {
    expect(parseJSONWithPossibleFences('```\r\n{"a":1}\r\n```')).toEqual({ a: 1 });
  });

  it('returns null for non-JSON input', () => {
    expect(parseJSONWithPossibleFences('not json at all')).toBeNull();
  });

  it('does not call console.error on invalid input', () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    parseJSONWithPossibleFences('not valid json at all');
    expect(consoleSpy).not.toHaveBeenCalled();
    consoleSpy.mockRestore();
  });

  it('returns null for JSON fenced but with invalid content', () => {
    expect(parseJSONWithPossibleFences('```json\nnot valid\n```')).toBeNull();
  });

  it('parses complex nested JSON correctly', () => {
    const obj = { arr: [1, 2, { deep: true }], str: 'hello' };
    expect(parseJSONWithPossibleFences(JSON.stringify(obj))).toEqual(obj);
  });

  it('strips fence and parses when the input has leading whitespace before the opening backticks', () => {
    expect(parseJSONWithPossibleFences('  ```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  it('strips bare fence with leading whitespace', () => {
    expect(parseJSONWithPossibleFences('  ```\n{"a":1}\n```')).toEqual({ a: 1 });
  });
});

// ─── parseUsage ───────────────────────────────────────────────────────────────

describe('parseUsage', () => {
  it('handles input_tokens / output_tokens keys', () => {
    expect(parseUsage({ input_tokens: 10, output_tokens: 5 })).toEqual({ input: 10, output: 5, total: 15 });
  });

  it('includes snake-case cache reads and creation in input tokens', () => {
    expect(
      parseUsage({
        input_tokens: 4,
        output_tokens: 5,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 20,
      }),
    ).toEqual({
      input: 124,
      output: 5,
      total: 129,
      inputDetails: { uncached: 4, cacheRead: 100, cacheCreation: 20 },
    });
  });

  it('handles inputTokens / outputTokens keys', () => {
    expect(parseUsage({ inputTokens: 8, outputTokens: 4 })).toEqual({ input: 8, output: 4, total: 12 });
  });

  it('includes camel-case cache reads and creation in input tokens', () => {
    expect(
      parseUsage({
        inputTokens: 8,
        outputTokens: 4,
        cacheReadInputTokens: 30,
        cacheCreationInputTokens: 2,
      }),
    ).toEqual({
      input: 40,
      output: 4,
      total: 44,
      inputDetails: { uncached: 8, cacheRead: 30, cacheCreation: 2 },
    });
  });

  it('handles input / output keys', () => {
    expect(parseUsage({ input: 3, output: 7 })).toEqual({ input: 3, output: 7, total: 10 });
  });

  it('computes total as input + output (ignores any raw total field)', () => {
    expect(parseUsage({ input_tokens: 10, output_tokens: 5, total: 999 }).total).toBe(15);
  });

  it('returns zeros when no recognized keys are present', () => {
    expect(parseUsage({ unknown: 99 })).toEqual({ input: 0, output: 0, total: 0 });
  });

  it('uses the first matching key pair when multiple are present', () => {
    // input_tokens is checked first; inputTokens should be ignored
    const result = parseUsage({ input_tokens: 10, output_tokens: 2, inputTokens: 99, outputTokens: 99 });
    expect(result).toEqual({ input: 10, output: 2, total: 12 });
  });

  it('folds an Anthropic-shaped bag once and reports the breakdown', () => {
    // This is the shape claude-messages and claude-agents return: cache reported
    // *alongside* input, never folded into it by the handler.
    expect(
      parseUsage({
        input_tokens: 10,
        output_tokens: 5,
        cache_read_input_tokens: 7,
        cache_creation_input_tokens: 3,
      }),
    ).toEqual({
      input: 20,
      output: 5,
      total: 25,
      inputDetails: { uncached: 10, cacheRead: 7, cacheCreation: 3 },
    });
  });

  it('leaves a cache-inclusive input untouched when no cache keys are returned', () => {
    // This is the shape the OpenAI and LangChain handlers return: cache is already
    // counted inside input, so the fold must find nothing to add.
    expect(parseUsage({ input_tokens: 20, output_tokens: 5 })).toEqual({ input: 20, output: 5, total: 25 });
  });

  it('accepts cacheWriteInputTokens as a cache-creation alias', () => {
    // Bedrock Converse spells cache-creation this way; an unlisted spelling would be
    // silently dropped from input and reported as 0 in the breakdown.
    expect(parseUsage({ inputTokens: 10, outputTokens: 5, cacheWriteInputTokens: 4 })).toEqual({
      input: 14,
      output: 5,
      total: 19,
      inputDetails: { uncached: 10, cacheRead: 0, cacheCreation: 4 },
    });
  });

  it('coerces non-numeric counts so total never becomes NaN', () => {
    // trackTokens guards on `total > 0`, and `NaN > 0` is false — an uncoerced NaN
    // drops all three LD token metrics silently instead of reporting them low.
    expect(parseUsage({ input_tokens: undefined, output_tokens: 4 })).toEqual({
      input: 0,
      output: 4,
      total: 4,
    });
    expect(parseUsage({ input_tokens: 'lots', output_tokens: 4 }).total).toBe(4);
  });
});

// ─── createHandler ────────────────────────────────────────────────────────────

describe('createHandler', () => {
  const makeRawHandler = () =>
    vi.fn().mockResolvedValue({ output: 'hello', usage: { input_tokens: 1, output_tokens: 2 } });

  it('attaches providesFor to the handler', () => {
    const fn = makeRawHandler();
    const handler = createHandler(['MyProvider', 'agent'], fn as any);
    expect(handler.providesFor).toEqual(['MyProvider', 'agent']);
  });

  it('leaves providers unset when omitted', () => {
    const handler = createHandler(['*', 'messages'], makeRawHandler() as any);
    expect(handler.providers).toBeUndefined();
  });

  it('attaches a provider list', () => {
    const handler = createHandler(['*', 'messages'], makeRawHandler() as any, { providers: ['Bedrock', 'Anthropic'] });
    expect(handler.providesFor).toEqual(['*', 'messages']);
    expect(handler.providers).toEqual(['Bedrock', 'Anthropic']);
  });

  it('takes stream and captureContent as options', () => {
    const stream = vi.fn();
    const handler = createHandler(['MyProvider', 'messages'], makeRawHandler() as any, {
      stream: stream as any,
      captureContent: true,
    });
    handler.stream?.({ model: { name: 'gpt-4' } } as any, 'input');
    expect(stream).toHaveBeenCalledWith({ model: { name: 'gpt-4' } }, 'input');
    expect(handler.captureContent).toBe(true);
  });

  it('rejects a stream function passed positionally', () => {
    const create = createHandler as (...args: unknown[]) => unknown;
    expect(() => create(['MyProvider', 'messages'], makeRawHandler(), vi.fn())).toThrow(
      new TypeError(
        'createHandler takes { stream, captureContent, providers } as its third argument: ' +
          'createHandler(providesFor, fn, streamFn, captureContent) is now ' +
          'createHandler(providesFor, fn, { stream: streamFn, captureContent }).',
      ),
    );
  });

  it('rejects captureContent passed as a fourth argument', () => {
    const create = createHandler as (...args: unknown[]) => unknown;
    expect(() => create(['MyProvider', 'messages'], makeRawHandler(), undefined, true)).toThrow(TypeError);
  });

  it('rejects a third argument that is not an options object', () => {
    const create = createHandler as (...args: unknown[]) => unknown;
    for (const bad of [null, true, 'stream', []]) {
      expect(() => create(['MyProvider', 'messages'], makeRawHandler(), bad)).toThrow(TypeError);
    }
  });

  it('accepts an explicit undefined third argument', () => {
    const handler = createHandler(['MyProvider', 'messages'], makeRawHandler() as any, undefined);
    expect(handler.providesFor).toEqual(['MyProvider', 'messages']);
  });

  it('drops repeated provider names, keeping first-seen order', () => {
    const handler = createHandler(['*', 'messages'], makeRawHandler() as any, {
      providers: ['Bedrock', 'Anthropic', 'Bedrock'],
    });
    expect(handler.providers).toEqual(['Bedrock', 'Anthropic']);
  });

  it('copies the provider list, so a later change to the caller array has no effect', () => {
    const providers = ['Bedrock'];
    const handler = createHandler(['*', 'messages'], makeRawHandler() as any, { providers });
    providers.push('OpenAI');
    expect(handler.providers).toEqual(['Bedrock']);
    expect(Object.isFrozen(handler.providers)).toBe(true);
  });

  it('rejects an empty provider list', () => {
    expect(() => createHandler(['*', 'messages'], makeRawHandler() as any, { providers: [] })).toThrow(/providers/i);
  });

  it('rejects a blank provider name', () => {
    expect(() => createHandler(['*', 'messages'], makeRawHandler() as any, { providers: ['Bedrock', ''] })).toThrow(
      /providers/i,
    );
  });

  it('rejects a provider name with surrounding whitespace', () => {
    expect(() => createHandler(['*', 'messages'], makeRawHandler() as any, { providers: [' Bedrock'] })).toThrow(
      /providers/i,
    );
  });

  it('returns a callable that forwards this and arguments and returns the original result', async () => {
    const fn = makeRawHandler();
    const handler = createHandler(['MyProvider', 'agent'], fn as any);
    expect(typeof handler).toBe('function');
    const self = { marker: 1 };
    const config = { model: { name: 'gpt-4' }, provider: { name: 'MyProvider' } };
    const tools = { t: vi.fn() };
    const result = await handler.call(self, config as any, 'input', tools, { v: 1 }, []);
    expect(result).toEqual({ output: 'hello', usage: { input_tokens: 1, output_tokens: 2 } });
    expect(fn).toHaveBeenCalledWith(config, 'input', tools, { v: 1 }, []);
    expect(fn.mock.contexts[0]).toBe(self);
  });

  it('latches configure when called directly', async () => {
    await shutdown();
    try {
      const handler = createHandler(['MyProvider', 'agent'], makeRawHandler() as any);
      configure({ options: { captureContent: true } });
      await handler({ model: { name: 'gpt-4' } } as any);
      expect(() => configure({ options: { captureContent: false } })).toThrow(/cannot change/);
    } finally {
      await shutdown();
    }
  });

  it('keeps properties attached to the wrapped function', () => {
    const fn = Object.assign(makeRawHandler(), { extra: 'kept' });
    const stream = vi.fn();
    const first = createHandler(['MyProvider', 'agent'], fn as any, { stream: stream as any });
    const again = createHandler(['Other', 'messages'], first);
    expect((again as unknown as { extra: string }).extra).toBe('kept');
    expect(again.providesFor).toEqual(['Other', 'messages']);
    expect(again.stream).toBe(first.stream);
  });

  it('keeps the providers list when a handler is wrapped again without one', () => {
    const first = createHandler(['*', 'messages'], makeRawHandler() as any, { providers: ['Bedrock'] });
    const again = createHandler(['*', 'agent'], first);
    expect(again.providers).toEqual(['Bedrock']);
    expect(Object.isFrozen(again.providers)).toBe(true);
  });

  it('replaces the providers list when a handler is wrapped again with one, leaving the first unchanged', () => {
    const first = createHandler(['*', 'messages'], makeRawHandler() as any, { providers: ['Bedrock'] });
    const again = createHandler(['*', 'messages'], first, { providers: ['Anthropic', 'Anthropic'] });
    expect(again.providers).toEqual(['Anthropic']);
    expect(Object.isFrozen(again.providers)).toBe(true);
    expect(first.providers).toEqual(['Bedrock']);
  });

  it('handler is still callable and returns expected output', async () => {
    const fn = makeRawHandler();
    const handler = createHandler(['MyProvider', 'agent'], fn as any);
    const config = { model: { name: 'gpt-4' }, provider: { name: 'MyProvider' }, instructions: 'hi' };
    const result = await handler(config as any, 'hello');
    expect(result).toEqual({ output: 'hello', usage: { input_tokens: 1, output_tokens: 2 } });
  });

  it("works with 'agent' mode", () => {
    const fn = makeRawHandler();
    const handler = createHandler(['ProviderX', 'agent'], fn as any);
    expect(handler.providesFor?.[1]).toBe('agent');
  });

  it("works with 'messages' mode", () => {
    const fn = makeRawHandler();
    const handler = createHandler(['ProviderX', 'messages'], fn as any);
    expect(handler.providesFor?.[1]).toBe('messages');
  });
});

// ─── normalizeMode ────────────────────────────────────────────────────────────

describe('normalizeMode', () => {
  it("maps 'agent' to 'agent'", () => {
    expect(normalizeMode('agent')).toBe('agent');
  });

  it("maps 'completion' to 'messages'", () => {
    expect(normalizeMode('completion')).toBe('messages');
  });

  it("maps 'judge' to 'messages'", () => {
    expect(normalizeMode('judge')).toBe('messages');
  });

  it('maps undefined to messages', () => {
    expect(normalizeMode(undefined)).toBe('messages');
  });

  it('maps any unrecognized string to messages', () => {
    expect(normalizeMode('something-else')).toBe('messages');
  });
});

// ─── setLdSpanAttributes ──────────────────────────────────────────────────────

function makeMockSpan() {
  return {
    setAttribute: vi.fn(),
    addEvent: vi.fn(),
  };
}

const ldFixture = {
  configKey: 'test-config',
  variationKey: 'variation-a',
  runId: 'run-123',
  version: 1,
  modelName: 'test-model',
  providerName: 'TestProvider',
};

describe('setLdSpanAttributes', () => {
  it('always sets launchdarkly.operation.type to gen_ai', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, undefined);
    expect(span.setAttribute).toHaveBeenCalledWith('launchdarkly.operation.type', 'gen_ai');
  });

  it('sets nothing else when variables is undefined', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, undefined);
    expect(span.setAttribute).toHaveBeenCalledTimes(1);
  });

  it('sets nothing else when __ld is absent from variables', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, { someOtherKey: 'value' });
    expect(span.setAttribute).toHaveBeenCalledTimes(1);
  });

  it('sets launchdarkly.config.key from __ld.configKey', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, { __ld: ldFixture });
    expect(span.setAttribute).toHaveBeenCalledWith('launchdarkly.config.key', 'test-config');
  });

  it('sets launchdarkly.variation.key from __ld.variationKey', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, { __ld: ldFixture });
    expect(span.setAttribute).toHaveBeenCalledWith('launchdarkly.variation.key', 'variation-a');
  });

  it('sets launchdarkly.run.id from __ld.runId', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, { __ld: ldFixture });
    expect(span.setAttribute).toHaveBeenCalledWith('launchdarkly.run.id', 'run-123');
  });

  it('does not set launchdarkly.graph.key when graphKey is absent', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, { __ld: ldFixture });
    const graphKeyCalls = span.setAttribute.mock.calls.filter((c: any[]) => c[0] === 'launchdarkly.graph.key');
    expect(graphKeyCalls).toHaveLength(0);
  });

  it('sets launchdarkly.graph.key when graphKey is present', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, { __ld: { ...ldFixture, graphKey: 'my-graph' } });
    expect(span.setAttribute).toHaveBeenCalledWith('launchdarkly.graph.key', 'my-graph');
  });

  it('emits a feature_flag span event with feature_flag.key and feature_flag.provider.name', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, { __ld: ldFixture });
    expect(span.addEvent).toHaveBeenCalledWith(
      'feature_flag',
      expect.objectContaining({
        'feature_flag.key': 'test-config',
        'feature_flag.provider.name': 'LaunchDarkly',
      }),
    );
  });

  it('includes feature_flag.set.id in the event when environmentId is present', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, { __ld: { ...ldFixture, environmentId: 'env-abc' } });
    expect(span.addEvent).toHaveBeenCalledWith(
      'feature_flag',
      expect.objectContaining({ 'feature_flag.set.id': 'env-abc' }),
    );
  });

  it('omits feature_flag.set.id from the event when environmentId is absent', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, { __ld: ldFixture });
    const eventCall = span.addEvent.mock.calls.find((c: any[]) => c[0] === 'feature_flag');
    expect(eventCall?.[1]).not.toHaveProperty('feature_flag.set.id');
  });

  it('sets launchdarkly.environment.id to the same value as feature_flag.set.id', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, { __ld: { ...ldFixture, environmentId: 'env-123' } });
    expect(span.setAttribute).toHaveBeenCalledWith('launchdarkly.environment.id', 'env-123');
    expect(span.addEvent).toHaveBeenCalledWith(
      'feature_flag',
      expect.objectContaining({ 'feature_flag.set.id': 'env-123' }),
    );
  });

  it('keeps launchdarkly.environment.id when the feature_flag event is left off', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(
      span as any,
      {
        __ld: { ...ldFixture, environmentId: 'env-123' },
        [NO_FEATURE_FLAG_EVENT_KEY]: true,
      } as Record<string, unknown>,
    );
    expect(span.setAttribute).toHaveBeenCalledWith('launchdarkly.environment.id', 'env-123');
    expect(span.addEvent).not.toHaveBeenCalled();
  });

  it.each([
    ['absent', undefined, true],
    ['empty', '', true],
    ['absent, without the event', undefined, false],
    ['empty, without the event', '', false],
  ])('omits launchdarkly.environment.id and feature_flag.set.id when environmentId is %s', (_, environmentId, event) => {
    const span = makeMockSpan();
    const variables: Record<string | symbol, unknown> = {
      __ld: environmentId === undefined ? ldFixture : { ...ldFixture, environmentId },
    };
    if (!event) variables[NO_FEATURE_FLAG_EVENT_KEY] = true;
    expect(() => setLdSpanAttributes(span as any, variables as Record<string, unknown>)).not.toThrow();
    expect(span.setAttribute.mock.calls.map((c: any[]) => c[0])).not.toContain('launchdarkly.environment.id');
    for (const call of span.addEvent.mock.calls) expect(call[1]).not.toHaveProperty('feature_flag.set.id');
  });

  it('includes feature_flag.result.variant in the event from variationKey', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, { __ld: { ...ldFixture, variationKey: 'var-a' } });
    expect(span.addEvent).toHaveBeenCalledWith(
      'feature_flag',
      expect.objectContaining({ 'feature_flag.result.variant': 'var-a' }),
    );
  });

  it('omits feature_flag.result.variant when variationKey is empty', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, { __ld: { ...ldFixture, variationKey: '', graphKey: 'my-graph' } });
    const eventCall = span.addEvent.mock.calls.find((c: any[]) => c[0] === 'feature_flag');
    expect(eventCall?.[1]).not.toHaveProperty('feature_flag.result.variant');
  });

  const rawVariation = {
    model: { name: 'gpt-x', parameters: { temperature: 0.2 } },
    provider: { name: 'openai' },
    messages: [{ role: 'system', content: 'Be brief.' }],
    _ldMeta: { enabled: true, variationKey: 'var-a', version: 3 },
  };

  it('writes the raw variation JSON as feature_flag.result.value when __ldValue is present', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, { __ld: { ...ldFixture, variationKey: 'var-a' }, __ldValue: rawVariation });
    // Same serialization as the LaunchDarkly OTel TracingHook with includeValue: JSON.stringify(detail.value).
    expect(featureFlagAttrs(span)['feature_flag.result.value']).toBe(JSON.stringify(rawVariation));
  });

  it('writes the variation key JSON as feature_flag.result.value when there is no raw variation', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, { __ld: { ...ldFixture, variationKey: 'opus' } });
    expect(featureFlagAttrs(span)['feature_flag.result.value']).toBe('"opus"');
  });

  it('omits feature_flag.result.value when there is no variation key and no raw variation (graph spans)', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, { __ld: { ...ldFixture, variationKey: '', graphKey: 'my-graph' } });
    expect(featureFlagAttrs(span)).not.toHaveProperty('feature_flag.result.value');
  });
});

// ─── setLdSpanAttributes — context identity ───────────────────────────────────

function spanAttrs(span: ReturnType<typeof makeMockSpan>): Record<string, unknown> {
  return Object.fromEntries(span.setAttribute.mock.calls.map((call: unknown[]) => [call[0], call[1]]));
}

function featureFlagAttrs(span: ReturnType<typeof makeMockSpan>): Record<string, unknown> {
  const call = span.addEvent.mock.calls.find((event: unknown[]) => event[0] === 'feature_flag');
  return (call?.[1] as Record<string, unknown>) ?? {};
}

function contextKeyAttrs(span: ReturnType<typeof makeMockSpan>): unknown[][] {
  return span.setAttribute.mock.calls.filter((call: unknown[]) => String(call[0]).startsWith('context.contextKeys.'));
}

function expectNoContextIdentity(span: ReturnType<typeof makeMockSpan>) {
  expect(contextKeyAttrs(span)).toEqual([]);
  const event = featureFlagAttrs(span);
  expect(event).not.toHaveProperty('feature_flag.context.id');
  expect(event).not.toHaveProperty('feature_flag.contextKeys');
  expect(event).not.toHaveProperty('feature_flag.context.key.user');
}

describe('setLdSpanAttributes context identity', () => {
  const vars = (ldContext: unknown) => ({ __ld: ldFixture, ldContext });

  it('canonicalises a legacy user with no kind to the bare key', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, vars({ key: 'u-1' }));
    expect(featureFlagAttrs(span)['feature_flag.context.id']).toBe('u-1');
    expect(featureFlagAttrs(span)['feature_flag.contextKeys']).toBe('{"user":"u-1"}');
    expect(spanAttrs(span)['context.contextKeys.user']).toBe('u-1');
  });

  it('canonicalises kind user to the bare key', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, vars({ kind: 'user', key: 'u-1' }));
    expect(featureFlagAttrs(span)['feature_flag.context.id']).toBe('u-1');
    expect(featureFlagAttrs(span)['feature_flag.contextKeys']).toBe('{"user":"u-1"}');
    expect(spanAttrs(span)['context.contextKeys.user']).toBe('u-1');
  });

  it.each([
    ['legacy user', { key: 'u%1:west' }],
    ['explicit user', { kind: 'user', key: 'u%1:west' }],
  ])('keeps %, : raw in the canonical and per-kind keys for %s', (_label, context) => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, vars(context));
    expect(featureFlagAttrs(span)['feature_flag.context.id']).toBe('u%1:west');
    expect(featureFlagAttrs(span)['feature_flag.contextKeys']).toBe('{"user":"u%1:west"}');
    expect(spanAttrs(span)['context.contextKeys.user']).toBe('u%1:west');
  });

  it('prefixes a non-user single kind', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, vars({ kind: 'org', key: 'o-1' }));
    expect(featureFlagAttrs(span)['feature_flag.context.id']).toBe('org:o-1');
    expect(featureFlagAttrs(span)['feature_flag.contextKeys']).toBe('{"org":"o-1"}');
    expect(spanAttrs(span)['context.contextKeys.org']).toBe('o-1');
  });

  it('sorts multi-kind pairs by kind, not declaration order', () => {
    // user before org is the reverse of sorted order (org < user). A fixture that
    // already matches sorted order would pass an insertion-order implementation.
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, vars({ kind: 'multi', user: { key: 'u-1' }, org: { key: 'o-1' } }));
    expect(featureFlagAttrs(span)['feature_flag.context.id']).toBe('org:o-1:user:u-1');
    expect(featureFlagAttrs(span)['feature_flag.contextKeys']).toBe('{"org":"o-1","user":"u-1"}');
    expect(spanAttrs(span)['context.contextKeys.user']).toBe('u-1');
    expect(spanAttrs(span)['context.contextKeys.org']).toBe('o-1');
  });

  it('escapes % before : on the canonical key and keeps the per-kind map raw', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, vars({ kind: 'org', key: 'a%b:c' }));
    expect(featureFlagAttrs(span)['feature_flag.context.id']).toBe('org:a%25b%3Ac');
    expect(featureFlagAttrs(span)['feature_flag.contextKeys']).toBe('{"org":"a%b:c"}');
    expect(spanAttrs(span)['context.contextKeys.org']).toBe('a%b:c');
  });

  it('serialises a non-ASCII key without unicode escaping', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, vars({ kind: 'user', key: 'José' }));
    expect(featureFlagAttrs(span)['feature_flag.context.id']).toBe('José');
    expect(featureFlagAttrs(span)['feature_flag.contextKeys']).toBe('{"user":"José"}');
    expect(spanAttrs(span)['context.contextKeys.user']).toBe('José');
  });

  it('serialises integer-like kinds in lexicographic order, not JSON.stringify index order', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, vars({ kind: 'multi', '2': { key: 'b' }, '10': { key: 'a' } }));
    expect(featureFlagAttrs(span)['feature_flag.context.id']).toBe('10:a:2:b');
    expect(featureFlagAttrs(span)['feature_flag.contextKeys']).toBe('{"10":"a","2":"b"}');
    expect(spanAttrs(span)['context.contextKeys.10']).toBe('a');
    expect(spanAttrs(span)['context.contextKeys.2']).toBe('b');
  });

  it('keeps the prefixed form when a multi-kind is left with one usable pair', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, vars({ kind: 'multi', user: { key: 'u-1' }, org: {} }));
    expect(featureFlagAttrs(span)['feature_flag.context.id']).toBe('user:u-1');
    expect(featureFlagAttrs(span)['feature_flag.contextKeys']).toBe('{"user":"u-1"}');
    expect(spanAttrs(span)['context.contextKeys.user']).toBe('u-1');
    expect(spanAttrs(span)).not.toHaveProperty('context.contextKeys.org');
  });

  it('emits keys only and never context attribute values', () => {
    const span = makeMockSpan();
    setLdSpanAttributes(span as any, vars({ key: 'u-1', email: 'ada@example.com', name: 'Ada' }));
    const values = [
      ...span.setAttribute.mock.calls.map((call: unknown[]) => call[1]),
      ...Object.values(featureFlagAttrs(span)),
    ];
    expect(values).toContain('u-1');
    expect(values).not.toContain('ada@example.com');
    expect(values).not.toContain('Ada');
  });

  it.each([
    ['missing', { __ld: ldFixture }],
    ['null', vars(null)],
    ['string', vars('user-123')],
    ['number', vars(123)],
    ['empty object', vars({})],
    ['non-string key', vars({ kind: 'user', key: 123 })],
    ['empty key', vars({ kind: 'user', key: '' })],
    ['empty explicit kind', vars({ kind: '', key: 'u-1' })],
    ['null explicit kind', vars({ kind: null, key: 'u-1' })],
    ['number explicit kind', vars({ kind: 123, key: 'u-1' })],
    ['empty multi', vars({ kind: 'multi' })],
    ['multi with no usable key', vars({ kind: 'multi', user: { name: 'Ada' } })],
  ])('emits none of the three attributes and does not throw when ldContext is %s', (_label, variables) => {
    const span = makeMockSpan();
    expect(() => setLdSpanAttributes(span as any, variables)).not.toThrow();
    expectNoContextIdentity(span);
  });
});

// ─── numberOrZero ─────────────────────────────────────────────────────────────

describe('numberOrZero', () => {
  it('passes finite numbers through', () => {
    expect(numberOrZero(42)).toBe(42);
    expect(numberOrZero(0)).toBe(0);
  });

  it('coerces numeric strings', () => {
    expect(numberOrZero('17')).toBe(17);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a non-numeric string', 'lots'],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['an object', {}],
  ])('maps %s to 0', (_label, value) => {
    expect(numberOrZero(value)).toBe(0);
  });
});

// ─── setUsageSpanAttributes ───────────────────────────────────────────────────

const USAGE_ATTRS = [
  'gen_ai.usage.input_tokens',
  'gen_ai.usage.output_tokens',
  'gen_ai.usage.total_tokens',
  'gen_ai.usage.cache_read.input_tokens',
  'gen_ai.usage.cache_creation.input_tokens',
  // OpenLLMetry aliases for input/output. Written by the same function on purpose: computed at a
  // call site instead, they disagreed with the canonical pair on Anthropic, whose `input_tokens`
  // excludes cached tokens — and Gonfalon prefers the alias.
  'gen_ai.usage.prompt_tokens',
  'gen_ai.usage.completion_tokens',
] as const;

/** Reads the attributes a mock span received back as a plain object. */
function attrsOf(span: ReturnType<typeof makeMockSpan>): Record<string, unknown> {
  return Object.fromEntries(span.setAttribute.mock.calls.map((c: unknown[]) => [c[0], c[1]]));
}

describe('setUsageSpanAttributes', () => {
  it('always writes every usage attribute, aliases included', () => {
    const span = makeMockSpan();
    setUsageSpanAttributes(span as any, { input: 10, output: 5, cacheRead: 3, cacheCreation: 2 });
    expect(Object.keys(attrsOf(span)).sort()).toEqual([...USAGE_ATTRS].sort());
  });

  it('writes explicit zeros rather than omitting attributes', () => {
    // An absent attribute drops the span from any query grouping on the full set,
    // which is not the same as reporting no cached tokens.
    const span = makeMockSpan();
    setUsageSpanAttributes(span as any, { input: 8, output: 4, cacheRead: 0, cacheCreation: 0 });
    expect(attrsOf(span)).toEqual({
      'gen_ai.usage.input_tokens': 8,
      'gen_ai.usage.output_tokens': 4,
      'gen_ai.usage.total_tokens': 12,
      'gen_ai.usage.cache_read.input_tokens': 0,
      'gen_ai.usage.cache_creation.input_tokens': 0,
      'gen_ai.usage.prompt_tokens': 8,
      'gen_ai.usage.completion_tokens': 4,
    });
  });

  it('derives total from input + output', () => {
    const span = makeMockSpan();
    setUsageSpanAttributes(span as any, { input: 100, output: 25, cacheRead: 60, cacheCreation: 10 });
    expect(attrsOf(span)['gen_ai.usage.total_tokens']).toBe(125);
  });

  it('treats input as inclusive of cache tokens and does not re-add them', () => {
    // Callers apply their own provider's cache accounting before calling in; the
    // emitter must not fold cache tokens a second time.
    const span = makeMockSpan();
    setUsageSpanAttributes(span as any, { input: 20, output: 5, cacheRead: 7, cacheCreation: 3 });
    const attrs = attrsOf(span);
    expect(attrs['gen_ai.usage.input_tokens']).toBe(20);
    expect(attrs['gen_ai.usage.total_tokens']).toBe(25);
  });

  it('coerces non-finite counts to 0 so total never becomes NaN', () => {
    // A NaN total is worse than a zero one: trackTokens guards on `total > 0`,
    // so the metric is dropped silently instead of reported.
    const span = makeMockSpan();
    setUsageSpanAttributes(span as any, {
      input: undefined as unknown as number,
      output: Number.NaN,
      cacheRead: 'x' as unknown as number,
      cacheCreation: null as unknown as number,
    });
    expect(attrsOf(span)).toEqual({
      'gen_ai.usage.input_tokens': 0,
      'gen_ai.usage.output_tokens': 0,
      'gen_ai.usage.total_tokens': 0,
      'gen_ai.usage.cache_read.input_tokens': 0,
      'gen_ai.usage.cache_creation.input_tokens': 0,
      'gen_ai.usage.prompt_tokens': 0,
      'gen_ai.usage.completion_tokens': 0,
    });
  });
});

// ─── normalizeModelParameters ──────────────────────────────────────────────────

describe('normalizeModelParameters', () => {
  it('returns {} for undefined', () => {
    expect(normalizeModelParameters(undefined)).toEqual({});
  });

  it('returns {} for null', () => {
    expect(normalizeModelParameters(null)).toEqual({});
  });

  it('returns {} for a non-object value', () => {
    expect(normalizeModelParameters('not an object')).toEqual({});
  });

  it('returns the object unchanged when it is a usable object', () => {
    const parameters = { temperature: 0.7, thinking: { type: 'enabled' } };
    expect(normalizeModelParameters(parameters)).toBe(parameters);
  });

  it('returns an empty array unchanged (arrays are objects)', () => {
    expect(normalizeModelParameters([])).toEqual([]);
  });
});

// ─── pickForwardedModelParameters ─────────────────────────────────────────────

describe('pickForwardedModelParameters', () => {
  it('returns {} when parameters is undefined', () => {
    expect(pickForwardedModelParameters(undefined, ['temperature'])).toEqual({});
  });

  it('returns {} when parameters sets none of the allowed keys', () => {
    expect(pickForwardedModelParameters({ made_up_key: 'nope' }, ['temperature'])).toEqual({});
  });

  it('picks only the keys present in both parameters and the allowlist', () => {
    const parameters = { temperature: 0.5, top_p: 0.9, made_up_key: 'nope' };
    expect(pickForwardedModelParameters(parameters, ['temperature', 'top_p'])).toEqual({
      temperature: 0.5,
      top_p: 0.9,
    });
  });

  it('omits an allowed key whose value is undefined', () => {
    const parameters = { temperature: undefined, top_p: 0.9 };
    expect(pickForwardedModelParameters(parameters, ['temperature', 'top_p'])).toEqual({ top_p: 0.9 });
  });
});

// ─── camelizeModelParameters ───────────────────────────────────────────────────

describe('camelizeModelParameters', () => {
  it('converts snake_case keys generated from the key itself', () => {
    expect(
      camelizeModelParameters({
        max_turns: 3,
        top_p: 0.9,
        max_output_tokens: 512,
        frequency_penalty: 0.2,
      }),
    ).toEqual({
      maxTurns: 3,
      topP: 0.9,
      maxOutputTokens: 512,
      frequencyPenalty: 0.2,
    });
  });

  it('leaves keys with no underscore unchanged', () => {
    expect(camelizeModelParameters({ temperature: 0.7, store: true, maxTurns: 3 })).toEqual({
      temperature: 0.7,
      store: true,
      maxTurns: 3,
    });
  });

  it('converts only top-level keys, leaving nested values untouched', () => {
    const input = { max_turns: 3, thinking: { type: 'enabled', budget_tokens: 1024 } };
    expect(camelizeModelParameters(input)).toEqual({
      maxTurns: 3,
      thinking: { type: 'enabled', budget_tokens: 1024 },
    });
  });

  it('keeps the nested object reference unchanged (byte for byte)', () => {
    const thinking = { type: 'enabled', budget_tokens: 1024 };
    const result = camelizeModelParameters({ thinking });
    expect(result.thinking).toBe(thinking);
  });

  it('prefers the snake_case spelling when both spellings are set, snake_case first', () => {
    expect(camelizeModelParameters({ max_turns: 5, maxTurns: 1 })).toEqual({ maxTurns: 5 });
  });

  it('prefers the snake_case spelling when both spellings are set, camelCase first', () => {
    expect(camelizeModelParameters({ maxTurns: 1, max_turns: 5 })).toEqual({ maxTurns: 5 });
  });

  it('leaves a key with a leading underscore unchanged', () => {
    expect(camelizeModelParameters({ _foo: 1 })).toEqual({ _foo: 1 });
  });

  it('leaves a key with a trailing underscore unchanged', () => {
    expect(camelizeModelParameters({ foo_: 1 })).toEqual({ foo_: 1 });
  });

  it('leaves a key with a doubled underscore unchanged', () => {
    expect(camelizeModelParameters({ foo__bar: 1 })).toEqual({ foo__bar: 1 });
  });

  it('returns a new object and never mutates the input', () => {
    const input = { max_turns: 3 };
    const result = camelizeModelParameters(input);
    expect(result).not.toBe(input);
    expect(input).toEqual({ max_turns: 3 });
  });

  it('returns {} for an empty bag', () => {
    expect(camelizeModelParameters({})).toEqual({});
  });
});

// ─── validateMaxRetries ───────────────────────────────────────────────────────

// A factory refuses a value that is not a non-negative integer, naming the option.
describe('validateMaxRetries', () => {
  it.each([undefined, 0, 1, 7, 50])('accepts %s and returns it unchanged', (value) => {
    expect(validateMaxRetries(value)).toBe(value);
  });

  it.each([
    null,
    true,
    false,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '3',
    [3],
  ])('refuses %s with a TypeError', (value) => {
    expect(() => validateMaxRetries(value as never)).toThrow(TypeError);
    expect(() => validateMaxRetries(value as never)).toThrow(/maxRetries/);
  });

  it.each([-1, -50])('refuses %s with a RangeError', (value) => {
    expect(() => validateMaxRetries(value)).toThrow(RangeError);
    expect(() => validateMaxRetries(value)).toThrow(/maxRetries/);
  });
});
