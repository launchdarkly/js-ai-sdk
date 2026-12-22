// The Claude Agent SDK's hooks are called here the way the CLI calls them, with the same inputs,
// so no Claude Code process starts. The transcript is a real file the test writes.
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSdkMcpServer, type HookEvent, type HookInput, type Options, tool } from '@anthropic-ai/claude-agent-sdk';
import {
  initClient,
  type LDClientInterface,
  type LDContext,
  type ProviderHandler,
  type ShadowTask,
  shutdown,
} from '@launchdarkly/ai-server';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { resetCodeDefinedForTesting, waitForCodeRunsForTesting } from '../../../client/src/code-defined.js';
import {
  mapVariationOntoOptions,
  readTurns,
  resolveClaudeAgentOptions,
  sdkServerToolNames,
  setStopPollMsForTesting,
  unselectedToolCalls,
  whenHooksIdleForTesting,
} from '../resolve.js';

const CONTEXT: LDContext = { kind: 'user', key: 'u1' };
const BOOKKEEPING = new Set(['$ld:ai:sdk:usage', '$ld:ai:sdk:info']);
const CODE_PROMPT = 'You are the code agent.';

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(provider);
});

type FakeClient = LDClientInterface & { track: ReturnType<typeof vi.fn> };
function makeClient(values: Record<string, unknown>, reason: unknown = { kind: 'FALLTHROUGH' }): FakeClient {
  return {
    variation: vi.fn(async (key: string, _c: unknown, fallback: unknown) => values[key] ?? fallback),
    variationDetail: vi.fn(async (key: string, _c: unknown, fallback: unknown) =>
      key in values ? { value: values[key], reason } : { value: fallback, reason },
    ),
    track: vi.fn(),
    flush: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as FakeClient;
}

function variation(key: string, overrides: Record<string, unknown> = {}) {
  return {
    _ldMeta: { enabled: true, variationKey: key, version: 4, mode: 'agent' },
    model: { name: key === 'code' ? 'claude-haiku-4-5' : 'claude-sonnet-4-5' },
    provider: { name: 'Anthropic' },
    instructions: key === 'code' ? CODE_PROMPT : 'Served prompt for {{ldContext.key}}.',
    ...overrides,
  };
}

type Event = [string, Record<string, unknown>, unknown];
const events = (client: FakeClient): Event[] =>
  client.track.mock.calls.filter((c) => !BOOKKEEPING.has(c[0])).map((c) => [c[0], c[2] ?? {}, c[3]]);
const names = (client: FakeClient) => events(client).map(([n]) => n);
const spans = () => exporter.getFinishedSpans();
const roots = () => spans().filter((s) => s.name === 'invoke_agent');

let client: FakeClient;
const serve = async (value: unknown, extra: Record<string, unknown> = {}) => {
  client = makeClient({ 'agent-key': value, ...extra });
  await initClient(client);
};
const ARGS = { key: 'agent-key', context: CONTEXT, linkedVariation: 'code' };

const throwingClient = () =>
  ({
    variation: () => {
      throw new Error('boom');
    },
    variationDetail: () => {
      throw new Error('boom');
    },
    track: () => {
      throw new Error('boom');
    },
    flush: async () => {},
    close: async () => {},
  }) as unknown as LDClientInterface;

let dir: string;
let transcript: string;
const line = (entry: Record<string, unknown>) => appendFileSync(transcript, `${JSON.stringify(entry)}\n`);
const assistant = (id: string, model: string, usage: Record<string, number>, content: unknown[], timestamp: string) =>
  line({ type: 'assistant', timestamp, message: { id, model, usage, content } });

/** Calls each hook the options hold for `event`, in order, as the CLI does. */
async function fire(options: Options, event: HookEvent, input: Record<string, unknown>) {
  for (const matcher of options.hooks?.[event] ?? []) {
    for (const hook of matcher.hooks) {
      await hook(
        { session_id: 's1', transcript_path: transcript, cwd: '/', hook_event_name: event, ...input } as HookInput,
        input.tool_use_id as string | undefined,
        { signal: new AbortController().signal },
      );
    }
  }
  // The hooks return at once and end runs in the background; this waits for that work, not the wait.
  await whenHooksIdleForTesting();
}

/** One run: a prompt, one MCP tool call, two model responses (one written as two entries), and Stop. */
async function oneToolRun(options: Options, end: 'Stop' | 'StopFailure' = 'Stop') {
  writeFileSync(transcript, `${JSON.stringify({ type: 'user', message: { content: 'an earlier session' } })}\n`);
  await fire(options, 'UserPromptSubmit', { prompt: 'hi' });
  line({ type: 'user', timestamp: '2026-01-01T00:00:00.000Z', message: { content: 'hi' } });
  assistant(
    'm1',
    'claude-haiku-4-5',
    { input_tokens: 10, output_tokens: 2 },
    [{ type: 'text', text: 'Let me look.' }],
    '2026-01-01T00:00:01.000Z',
  );
  assistant(
    'm1',
    'claude-haiku-4-5',
    { input_tokens: 10, output_tokens: 2 },
    [{ type: 'tool_use', id: 't1', name: 'mcp__tools__lookup', input: { q: 'x' } }],
    '2026-01-01T00:00:01.100Z',
  );
  await fire(options, 'PreToolUse', { tool_name: 'mcp__tools__lookup', tool_input: { q: 'x' }, tool_use_id: 't1' });
  await fire(options, 'PostToolUse', {
    tool_name: 'mcp__tools__lookup',
    tool_input: { q: 'x' },
    tool_response: 'found',
    tool_use_id: 't1',
  });
  assistant(
    '<s>',
    '<synthetic>',
    { input_tokens: 0, output_tokens: 0 },
    [{ type: 'text', text: 'ignored' }],
    '2026-01-01T00:00:02.000Z',
  );
  assistant(
    'm2',
    'claude-haiku-4-5',
    { input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 4 },
    [{ type: 'text', text: 'Done.' }],
    '2026-01-01T00:00:03.000Z',
  );
  if (end === 'Stop') await fire(options, 'Stop', { stop_hook_active: false, last_assistant_message: 'Done.' });
  else await fire(options, 'StopFailure', { error: 'rate_limit', error_details: 'slow down' });
}

const logs = () => ({
  info: vi.spyOn(console, 'info').mockImplementation(() => {}),
  warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
  error: vi.spyOn(console, 'error').mockImplementation(() => {}),
  debug: vi.spyOn(console, 'debug').mockImplementation(() => {}),
});
let log: ReturnType<typeof logs>;
const codeLogs = (level: keyof ReturnType<typeof logs>) =>
  log[level].mock.calls.filter((c) => !String(c[0]).includes('OpenTelemetry'));

beforeEach(async () => {
  await shutdown();
  resetCodeDefinedForTesting();
  exporter.reset();
  log = logs();
  userHook.mockClear();
  dir = mkdtempSync(join(tmpdir(), 'ld-claude-resolve-'));
  transcript = join(dir, 'session.jsonl');
  writeFileSync(transcript, '');
  // A shorter wait after Stop keeps the suite fast; the 5-second default has its own test.
  setStopPollMsForTesting(1500);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await shutdown();
  setStopPollMsForTesting(undefined);
});

const userHook = vi.fn(async () => ({ continue: true }));
const codeOptions = (): Options => ({
  systemPrompt: CODE_PROMPT,
  model: 'claude-haiku-4-5',
  allowedTools: ['mcp__tools__lookup', 'mcp__tools__write', 'Read'],
  hooks: { Stop: [{ hooks: [userHook] }] },
});

describe('resolveClaudeAgentOptions: what each served condition returns', () => {
  it('returns a copy with the code content on the linked variation, and appends its hooks after the code hooks', async () => {
    await serve(variation('code'));
    const options = codeOptions();
    const copy = await resolveClaudeAgentOptions(options, ARGS);
    expect(copy).not.toBe(options);
    expect(copy.systemPrompt).toBe(options.systemPrompt);
    expect(copy.allowedTools).toBe(options.allowedTools);
    expect(copy.hooks?.Stop?.[0].hooks[0]).toBe(userHook);
    expect(copy.hooks?.Stop).toHaveLength(2);
    expect(options.hooks?.Stop).toHaveLength(1);
  });

  it('maps another variation onto a copy', async () => {
    await serve(
      variation('candidate', {
        tools: { lookup: { name: 'lookup', type: 'function', parameters: { type: 'object', properties: {} } } },
      }),
    );
    const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
    expect(copy.systemPrompt).toBe('Served prompt for u1.');
    expect(copy.model).toBe('claude-sonnet-4-5');
    expect(copy.allowedTools).toEqual(['mcp__tools__lookup']);
    // allowedTools only pre-approves: the unselected code tools are removed from the model's context.
    expect(copy.disallowedTools).toEqual(['mcp__tools__write', 'Read']);
    // The code left `tools` unset, so Claude Code would offer its default built-ins: `tools` becomes
    // the selected keys, which Claude Code reads as built-in names and ignores otherwise. The code's
    // MCP servers are kept.
    expect(copy.tools).toEqual(['lookup', 'mcp__tools__lookup', 'Skill']);
  });

  it('denies calls to the tools the variation does not select, after the code PreToolUse hooks run', async () => {
    await serve(
      variation('candidate', {
        tools: { lookup: { name: 'lookup', type: 'function', parameters: { type: 'object', properties: {} } } },
      }),
    );
    const seen: string[] = [];
    const codeDeny = vi.fn(async (input: HookInput) => {
      const name = (input as { tool_name?: string }).tool_name ?? '';
      seen.push(name);
      return name === 'mcp__tools__lookup'
        ? { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const } }
        : { continue: true };
    });
    const options = { ...codeOptions(), hooks: { PreToolUse: [{ hooks: [codeDeny] }] } };
    const copy = await resolveClaudeAgentOptions(options, ARGS);
    const decisions = async (toolName: string) => {
      const out: unknown[] = [];
      for (const matcher of copy.hooks?.PreToolUse ?? []) {
        for (const hook of matcher.hooks) {
          out.push(
            await hook(
              {
                session_id: 's1',
                transcript_path: transcript,
                cwd: '/',
                hook_event_name: 'PreToolUse',
                tool_name: toolName,
                tool_input: {},
                tool_use_id: 't1',
              } as HookInput,
              't1',
              { signal: new AbortController().signal },
            ),
          );
        }
      }
      return out;
    };
    const decisionOf = (out: unknown[]) =>
      out.map(
        (o) => (o as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision,
      );

    // The code's own hook runs first, every time, and its deny stands: the copy never allows.
    expect(decisionOf(await decisions('mcp__tools__lookup'))).toEqual(['deny', undefined, undefined]);
    const unselected = await decisions('mcp__tools__write');
    expect(decisionOf(unselected)).toEqual([undefined, undefined, 'deny']);
    expect(unselected[2]).toMatchObject({
      hookSpecificOutput: { permissionDecisionReason: 'This tool is not enabled for this configuration.' },
    });
    expect(decisionOf(await decisions('Read'))).toEqual([undefined, undefined, 'deny']);
    expect(seen).toEqual(['mcp__tools__lookup', 'mcp__tools__write', 'Read']);
    // The code's options are unchanged.
    expect(options.hooks.PreToolUse).toHaveLength(1);
  });

  it('adds no deny hook on the linked variation, or when the variation selects no tools', async () => {
    await serve(variation('code'));
    const linked = await resolveClaudeAgentOptions(codeOptions(), ARGS);
    expect(linked.hooks?.PreToolUse).toHaveLength(1);
    await shutdown();
    await serve(variation('candidate'));
    const unselecting = await resolveClaudeAgentOptions(codeOptions(), ARGS);
    expect(unselecting.hooks?.PreToolUse).toHaveLength(1);
  });

  it('keeps the code system prompt on a served variation that defines neither instructions nor messages', async () => {
    await serve(variation('candidate', { instructions: undefined }));
    const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
    expect(copy.systemPrompt).toBe(CODE_PROMPT);
    expect(copy.model).toBe('claude-sonnet-4-5');
    expect(copy.hooks?.Stop).toHaveLength(2);
  });

  it('keeps the code system prompt when the variation messages are only user and assistant turns', async () => {
    await serve(
      variation('candidate', {
        instructions: '',
        messages: [
          { role: 'user', content: 'Example question.' },
          { role: 'assistant', content: 'Example answer.' },
        ],
      }),
    );
    expect((await resolveClaudeAgentOptions(codeOptions(), ARGS)).systemPrompt).toBe(CODE_PROMPT);
  });

  it('runs an empty system prompt when the variation system message is empty', async () => {
    await serve(
      variation('candidate', {
        instructions: '',
        messages: [
          { role: 'system', content: '' },
          { role: 'user', content: 'Example question.' },
        ],
      }),
    );
    expect((await resolveClaudeAgentOptions(codeOptions(), ARGS)).systemPrompt).toBe('');
    const preset = await resolveClaudeAgentOptions(
      { ...codeOptions(), systemPrompt: { type: 'preset', preset: 'claude_code', append: CODE_PROMPT } },
      ARGS,
    );
    expect(preset.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', append: '' });
  });

  it('runs the variation messages as the system prompt when it has empty instructions and messages', async () => {
    await serve(
      variation('candidate', {
        instructions: '',
        messages: [
          { role: 'system', content: 'Served system.' },
          { role: 'user', content: 'Example.' },
        ],
      }),
    );
    expect((await resolveClaudeAgentOptions(codeOptions(), ARGS)).systemPrompt).toBe('Served system.');
  });

  it('returns the code options, untracked, on a variation with no prompt that is invalid for another reason', async () => {
    await serve(variation('candidate', { instructions: undefined, model: 'not-an-object' }));
    const options = codeOptions();
    expect(await resolveClaudeAgentOptions(options, ARGS)).toBe(options);
  });

  it('returns the code options, untracked, for a provider the Claude Agent SDK cannot reach, and warns once', async () => {
    await serve(variation('candidate', { provider: { name: 'OpenAI' } }));
    const options = codeOptions();
    expect(await resolveClaudeAgentOptions(options, ARGS)).toBe(options);
    expect(await resolveClaudeAgentOptions(options, ARGS)).toBe(options);
    expect(codeLogs('warn')).toHaveLength(1);
  });

  it.each([
    ['turned off', () => makeClient({ 'agent-key': { _ldMeta: { enabled: false } } }), 'info'],
    ['missing', () => makeClient({}, { kind: 'ERROR', errorKind: 'FLAG_NOT_FOUND' }), 'warn'],
    ['not ready', () => makeClient({}, { kind: 'ERROR', errorKind: 'CLIENT_NOT_READY' }), 'warn'],
    ['invalid', () => makeClient({ 'agent-key': { _ldMeta: { enabled: true } } }), 'warn'],
  ] as const)('returns the code options themselves when the config is %s', async (_, make, level) => {
    client = make();
    await initClient(client);
    const options = codeOptions();
    expect(await resolveClaudeAgentOptions(options, ARGS)).toBe(options);
    expect(await resolveClaudeAgentOptions(options, ARGS)).toBe(options);
    expect(codeLogs(level)).toHaveLength(1);
  });

  it('never mutates the code options, on any row', async () => {
    const options = codeOptions();
    const before = { ...options, hooks: { ...options.hooks } };
    for (const value of [variation('code'), variation('candidate'), { _ldMeta: { enabled: false } }]) {
      await shutdown();
      await serve(value);
      const copy = await resolveClaudeAgentOptions(options, ARGS);
      await oneToolRun(copy);
      expect(options).toEqual(before);
      expect(options.hooks?.Stop).toHaveLength(1);
    }
  });

  it('reports claude-agents.resolveClaudeAgentOptions once, and nothing from its hooks', async () => {
    await serve(variation('code'));
    await oneToolRun(await resolveClaudeAgentOptions(codeOptions(), ARGS));
    const helpers = client.track.mock.calls.filter((c) => c[0] === '$ld:ai:sdk:usage').map((c) => c[2]?.helper);
    expect(helpers).toEqual(['claude-agents.resolveClaudeAgentOptions']);
  });
});

describe('tracking a run', () => {
  it('tracks one run from its prompt to Stop, with chat spans and usage from the transcript', async () => {
    await serve(variation('code'));
    const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
    await oneToolRun(copy);
    expect(names(client)).toEqual([
      '$ld:ai:tool_call',
      '$ld:ai:duration:total',
      '$ld:ai:generation:success',
      '$ld:ai:tokens:total',
      '$ld:ai:tokens:input',
      '$ld:ai:tokens:output',
    ]);
    expect(events(client)[0][1]).toMatchObject({ toolKey: 'lookup', variationKey: 'code' });
    expect(new Set(events(client).map(([, d]) => d.runId)).size).toBe(1);
    // Two responses, one of them written as two entries; the synthetic one is skipped.
    expect(events(client).find(([n]) => n === '$ld:ai:tokens:input')?.[2]).toBe(34);
    expect(events(client).find(([n]) => n === '$ld:ai:tokens:output')?.[2]).toBe(7);
    const [rootSpan] = roots();
    const children = spans().filter((s) => s.parentSpanContext?.spanId === rootSpan.spanContext().spanId);
    expect(children.map((s) => s.name).sort()).toEqual([
      'chat claude-haiku-4-5',
      'chat claude-haiku-4-5',
      'execute_tool lookup',
    ]);
    expect(userHook).toHaveBeenCalledTimes(1);
  });

  it('tracks a StopFailure as a failed run', async () => {
    await serve(variation('code'));
    await oneToolRun(await resolveClaudeAgentOptions(codeOptions(), ARGS), 'StopFailure');
    // The tokens of the turns before the failure are tracked, once.
    expect(names(client)).toEqual([
      '$ld:ai:tool_call',
      '$ld:ai:duration:total',
      '$ld:ai:generation:error',
      '$ld:ai:tokens:total',
      '$ld:ai:tokens:input',
      '$ld:ai:tokens:output',
    ]);
    expect(events(client).find(([n]) => n === '$ld:ai:tokens:input')?.[2]).toBe(34);
    expect(roots()[0].attributes['gen_ai.usage.input_tokens']).toBe(34);
    expect(roots()[0].status.code).toBe(2);
  });

  it("types a StopFailure by Claude Code's API error category", async () => {
    await serve(variation('code'));
    await oneToolRun(
      await resolveClaudeAgentOptions(codeOptions(), { ...ARGS, runTimeoutSeconds: 600 }),
      'StopFailure',
    );
    expect(roots()[0].attributes['error.type']).toBe('rate_limit');
  });

  /** A prompt and one model response that asks for a tool, which then runs. No Stop follows. */
  async function toolTurn(options: Options, id: string, settle: 'PostToolUse' | 'PostToolUseFailure' = 'PostToolUse') {
    assistant(
      id,
      'claude-haiku-4-5',
      { input_tokens: 10, output_tokens: 2 },
      [{ type: 'tool_use', id: `t-${id}`, name: 'Read', input: {} }],
      '2026-01-01T00:00:01.000Z',
    );
    await fire(options, 'PreToolUse', { tool_name: 'Read', tool_input: {}, tool_use_id: `t-${id}` });
    await fire(
      options,
      settle,
      settle === 'PostToolUse'
        ? { tool_name: 'Read', tool_input: {}, tool_response: 'ok', tool_use_id: `t-${id}` }
        : { tool_name: 'Read', tool_input: {}, error: 'denied', tool_use_id: `t-${id}` },
    );
  }

  it('ends a run at once when it reaches maxTurns, which fires no hook', async () => {
    await serve(variation('code'));
    const copy = await resolveClaudeAgentOptions(
      { ...codeOptions(), maxTurns: 2 },
      { ...ARGS, runTimeoutSeconds: 600 },
    );
    writeFileSync(transcript, '');
    await fire(copy, 'UserPromptSubmit', { prompt: 'hi' });
    await toolTurn(copy, 'm1');
    expect(names(client)).not.toContain('$ld:ai:generation:error');
    await toolTurn(copy, 'm2', 'PostToolUseFailure');
    // The condition must hold, with the transcript unchanged, for the settle window.
    await new Promise((r) => setTimeout(r, 400));
    expect(names(client)).toEqual([
      '$ld:ai:tool_call',
      '$ld:ai:tool_call',
      '$ld:ai:duration:total',
      '$ld:ai:generation:error',
      '$ld:ai:tokens:total',
      '$ld:ai:tokens:input',
      '$ld:ai:tokens:output',
    ]);
    expect(events(client).find(([n]) => n === '$ld:ai:tokens:total')?.[2]).toBe(24);
    expect(roots()[0].attributes['error.type']).toBe('error_max_turns');
    expect(spans().filter((s) => s.name.startsWith('chat '))).toHaveLength(2);
    const failedTool = spans().find((s) => s.name === 'execute_tool Read' && s.status.code === 2);
    expect(failedTool?.attributes['error.type']).toBe('tool_error');
  });

  it("ends a run at maxTurns when the last allowed turn's call is denied, with no follow-up hook", async () => {
    await serve(
      variation('candidate', {
        tools: { lookup: { name: 'lookup', type: 'function', parameters: { type: 'object', properties: {} } } },
      }),
    );
    const copy = await resolveClaudeAgentOptions(
      { ...codeOptions(), maxTurns: 1 },
      { ...ARGS, runTimeoutSeconds: 600 },
    );
    writeFileSync(transcript, '');
    await fire(copy, 'UserPromptSubmit', { prompt: 'hi' });
    assistant(
      'm1',
      'claude-sonnet-4-5',
      { input_tokens: 10, output_tokens: 2 },
      [{ type: 'tool_use', id: 't-denied', name: 'Read', input: {} }],
      '2026-01-01T00:00:01.000Z',
    );
    // `Read` is not selected: the copy's hook denies it, and Claude Code sends nothing after.
    await fire(copy, 'PreToolUse', { tool_name: 'Read', tool_input: {}, tool_use_id: 't-denied' });
    await new Promise((r) => setTimeout(r, 450));
    expect(names(client)).toContain('$ld:ai:generation:error');
    expect(roots()[0].attributes['error.type']).toBe('error_max_turns');
  });

  it('waits for a transcript that lags behind the hooks before ending a run at maxTurns', async () => {
    await serve(variation('code'));
    const copy = await resolveClaudeAgentOptions(
      { ...codeOptions(), maxTurns: 1 },
      { ...ARGS, runTimeoutSeconds: 600 },
    );
    writeFileSync(transcript, '');
    await fire(copy, 'UserPromptSubmit', { prompt: 'hi' });
    await fire(copy, 'PreToolUse', { tool_name: 'Read', tool_input: {}, tool_use_id: 't-m1' });
    await fire(copy, 'PostToolUse', { tool_name: 'Read', tool_input: {}, tool_response: 'ok', tool_use_id: 't-m1' });
    await new Promise((r) => setTimeout(r, 80));
    expect(names(client)).not.toContain('$ld:ai:generation:error');
    assistant(
      'm1',
      'claude-haiku-4-5',
      { input_tokens: 10, output_tokens: 2 },
      [{ type: 'tool_use', id: 't-m1', name: 'Read', input: {} }],
      '2026-01-01T00:00:01.000Z',
    );
    await new Promise((r) => setTimeout(r, 450));
    expect(roots()[0].attributes['error.type']).toBe('error_max_turns');
  });

  it('does not end a run at maxTurns while its last response is still being written', async () => {
    await serve(variation('code'));
    const copy = await resolveClaudeAgentOptions(
      { ...codeOptions(), maxTurns: 1 },
      { ...ARGS, runTimeoutSeconds: 600 },
    );
    writeFileSync(transcript, '');
    await fire(copy, 'UserPromptSubmit', { prompt: 'hi' });
    // The CLI has written only the first tool_use block of a response that asks for two tools.
    assistant(
      'm1',
      'claude-haiku-4-5',
      { input_tokens: 10, output_tokens: 2 },
      [{ type: 'tool_use', id: 't-a', name: 'Read', input: {} }],
      '2026-01-01T00:00:01.000Z',
    );
    await fire(copy, 'PreToolUse', { tool_name: 'Read', tool_input: {}, tool_use_id: 't-a' });
    await fire(copy, 'PostToolUse', { tool_name: 'Read', tool_input: {}, tool_response: 'ok', tool_use_id: 't-a' });
    // The second, sequential tool starts inside the settle window.
    await new Promise((r) => setTimeout(r, 100));
    await fire(copy, 'PreToolUse', { tool_name: 'Read', tool_input: {}, tool_use_id: 't-b' });
    await new Promise((r) => setTimeout(r, 400));
    expect(names(client)).not.toContain('$ld:ai:generation:error');
    await fire(copy, 'PostToolUse', { tool_name: 'Read', tool_input: {}, tool_response: 'ok', tool_use_id: 't-b' });
    assistant(
      'm2',
      'claude-haiku-4-5',
      { input_tokens: 4, output_tokens: 1 },
      [{ type: 'text', text: 'Done.' }],
      '2026-01-01T00:00:03.000Z',
    );
    await fire(copy, 'Stop', { stop_hook_active: false, last_assistant_message: 'Done.' });
    expect(names(client)).toContain('$ld:ai:generation:success');
  });

  it('does not end a run below maxTurns, or one whose last response asks for no tool', async () => {
    await serve(variation('code'));
    const copy = await resolveClaudeAgentOptions(
      { ...codeOptions(), maxTurns: 3 },
      { ...ARGS, runTimeoutSeconds: 600 },
    );
    writeFileSync(transcript, '');
    await fire(copy, 'UserPromptSubmit', { prompt: 'hi' });
    await toolTurn(copy, 'm1');
    await toolTurn(copy, 'm2');
    await new Promise((r) => setTimeout(r, 120));
    expect(names(client)).not.toContain('$ld:ai:generation:error');
    assistant(
      'm3',
      'claude-haiku-4-5',
      { input_tokens: 1, output_tokens: 1 },
      [{ type: 'text', text: 'Done.' }],
      '2026-01-01T00:00:03.000Z',
    );
    await fire(copy, 'Stop', { stop_hook_active: false, last_assistant_message: 'Done.' });
    expect(names(client)).toContain('$ld:ai:generation:success');
    expect(names(client)).not.toContain('$ld:ai:generation:error');
  });

  it('ends open runs as cancelled when the app aborts its abortController', async () => {
    await serve(variation('code'));
    const controller = new AbortController();
    const copy = await resolveClaudeAgentOptions(
      { ...codeOptions(), abortController: controller },
      { ...ARGS, runTimeoutSeconds: 600 },
    );
    expect(copy.abortController).toBe(controller);
    writeFileSync(transcript, '');
    await fire(copy, 'UserPromptSubmit', { prompt: 'hi' });
    await fire(copy, 'PreToolUse', { tool_name: 'Read', tool_input: {}, tool_use_id: 't1' });
    controller.abort();
    await new Promise((r) => setTimeout(r, 10));
    expect(names(client)).toEqual(['$ld:ai:tool_call', '$ld:ai:duration:total', '$ld:ai:generation:error']);
    expect(roots()[0].attributes['error.type']).toBe('cancelled');
    const tool = spans().find((s) => s.name === 'execute_tool Read');
    expect(tool?.status.code).toBe(2);
    // A tool call the cancel ends is `cancelled`, not `tool_error`.
    expect(tool?.attributes['error.type']).toBe('cancelled');
    expect(tool?.attributes['launchdarkly.run.cancelled']).toBe(true);
  });

  it.each([
    ['an interrupted run as cancelled', true, 'cancelled'],
    ['a run with no end signal as run_unfinished', false, 'run_unfinished'],
  ])('ends %s when the next prompt on its session arrives', async (_, interrupted, type) => {
    await serve(variation('code'));
    const copy = await resolveClaudeAgentOptions(codeOptions(), { ...ARGS, runTimeoutSeconds: 600 });
    writeFileSync(transcript, '');
    await fire(copy, 'UserPromptSubmit', { prompt: 'first' });
    if (interrupted)
      line({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
    await fire(copy, 'UserPromptSubmit', { prompt: 'second' });
    expect(names(client)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
    expect(roots()[0].attributes['error.type']).toBe(type);
    assistant(
      'm-second',
      'claude-haiku-4-5',
      { input_tokens: 2, output_tokens: 1 },
      [{ type: 'text', text: 'Second.' }],
      '2026-01-01T00:00:03.000Z',
    );
    await fire(copy, 'Stop', { stop_hook_active: false, last_assistant_message: 'Second.' });
    expect(names(client).filter((n) => n === '$ld:ai:generation:success')).toHaveLength(1);
  });

  it('finds the interrupt marker after non-ASCII text earlier in the session', async () => {
    await serve(variation('code'));
    const copy = await resolveClaudeAgentOptions(codeOptions(), { ...ARGS, runTimeoutSeconds: 600 });
    // Two bytes per character, so the run's byte offset is past the marker's character index.
    writeFileSync(transcript, `${JSON.stringify({ type: 'user', message: { content: 'é'.repeat(400) } })}\n`);
    await fire(copy, 'UserPromptSubmit', { prompt: 'first' });
    line({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
    await fire(copy, 'UserPromptSubmit', { prompt: 'second' });
    expect(roots()[0].attributes['error.type']).toBe('cancelled');
  });

  describe('a run ended by the fallback tracks the tokens in its transcript', () => {
    /** Starts a run and writes one completed model response, then nothing more. */
    const startSilentRun = async (copy: Options) => {
      writeFileSync(transcript, '');
      await fire(copy, 'UserPromptSubmit', { prompt: 'hi' });
      assistant(
        'm1',
        'claude-haiku-4-5',
        { input_tokens: 10, output_tokens: 2 },
        [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }],
        '2026-01-01T00:00:01.000Z',
      );
      await fire(copy, 'PreToolUse', { tool_name: 'Read', tool_input: {}, tool_use_id: 't1' });
    };
    const FALLBACK = [
      '$ld:ai:tool_call',
      '$ld:ai:duration:total',
      '$ld:ai:generation:error',
      '$ld:ai:tokens:total',
      '$ld:ai:tokens:input',
      '$ld:ai:tokens:output',
    ];
    const expectTokens = () => {
      expect(events(client).find(([n]) => n === '$ld:ai:tokens:total')?.[2]).toBe(12);
      expect(roots()[0].attributes['error.type']).toBe('run_unfinished');
      expect(roots()[0].attributes['gen_ai.usage.input_tokens']).toBe(10);
      expect(spans().filter((sp) => sp.name.startsWith('chat '))).toHaveLength(1);
      expect(spans().find((sp) => sp.name === 'execute_tool Read')?.attributes['error.type']).toBe('tool_error');
    };

    it('after runTimeoutSeconds', async () => {
      await serve(variation('code'));
      const copy = await resolveClaudeAgentOptions(codeOptions(), { ...ARGS, runTimeoutSeconds: 0.02 });
      await startSilentRun(copy);
      await new Promise((r) => setTimeout(r, 60));
      expect(names(client)).toEqual(FALLBACK);
      expectTokens();
    });

    it('on shutdown(), before the client is flushed', async () => {
      await serve(variation('code'));
      const copy = await resolveClaudeAgentOptions(codeOptions(), { ...ARGS, runTimeoutSeconds: 600 });
      await startSilentRun(copy);
      let atFlush: string[] = [];
      client.flush.mockImplementation(async () => {
        atFlush = names(client);
      });
      await shutdown();
      expect(atFlush).toEqual(FALLBACK);
      expectTokens();
    });

    it('on beforeExit, before the client is flushed', async () => {
      await serve(variation('code'));
      const copy = await resolveClaudeAgentOptions(codeOptions(), { ...ARGS, runTimeoutSeconds: 600 });
      await startSilentRun(copy);
      let atFlush: string[] = [];
      client.flush.mockImplementation(async () => {
        atFlush = names(client);
      });
      process.emit('beforeExit', 0);
      await new Promise((r) => setTimeout(r, 40));
      expect(atFlush).toEqual(FALLBACK);
      expectTokens();
    });

    it('when the options are released', async () => {
      let finalize: ((held: unknown) => void) | undefined;
      const registered: unknown[] = [];
      vi.stubGlobal(
        'FinalizationRegistry',
        class {
          constructor(cb: (held: unknown) => void) {
            finalize = cb;
          }
          register(_target: object, held: unknown) {
            registered.push(held);
          }
        },
      );
      vi.resetModules();
      try {
        const server = await import('@launchdarkly/ai-server');
        const fresh = await import('../resolve.js');
        client = makeClient({ 'agent-key': variation('code') });
        await server.initClient(client);
        const copy = await fresh.resolveClaudeAgentOptions(codeOptions(), { ...ARGS, runTimeoutSeconds: 600 });
        await startSilentRun(copy);
        finalize?.(registered[0]);
        await new Promise((r) => setTimeout(r, 40));
        expect(names(client)).toEqual(FALLBACK);
        expectTokens();
        await server.shutdown();
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  it('ends a run with no end signal once, after runTimeoutSeconds', async () => {
    await serve(variation('code'));
    const copy = await resolveClaudeAgentOptions(codeOptions(), { ...ARGS, runTimeoutSeconds: 0.02 });
    await fire(copy, 'UserPromptSubmit', { prompt: 'hi' });
    await new Promise((r) => setTimeout(r, 40));
    await fire(copy, 'Stop', { stop_hook_active: false });
    expect(names(client)).toEqual(['$ld:ai:duration:total', '$ld:ai:generation:error']);
    expect(roots()[0].attributes['error.type']).toBe('run_unfinished');
  });

  it('keeps the hooks from failing when the client track throws', async () => {
    await serve(variation('code'));
    client.track.mockImplementation(() => {
      throw new Error('track failed');
    });
    await expect(oneToolRun(await resolveClaudeAgentOptions(codeOptions(), ARGS))).resolves.toBeUndefined();
  });

  it('runs judges in the background after Stop, and hands a shadow back with skipShadows', async () => {
    const judgeCalls: string[] = [];
    const judge = (async () => {
      judgeCalls.push('judge');
      return { output: '{"score":1,"reasoning":"ok"}', usage: {} };
    }) as unknown as ProviderHandler;
    judge.providesFor = ['JudgeProvider', 'messages'];
    const served = {
      ...variation('code', { judgeConfiguration: { judges: [{ key: 'judge', samplingRate: 1 }] } }),
      shadowConfiguration: {
        shadows: { fallthrough: [{ id: 's1', variationKey: 'b', samplingRate: 1, endsAt: Date.now() + 3_600_000 }] },
        variations: { b: variation('b') },
      },
    };
    await serve(served, {
      judge: {
        _ldMeta: { enabled: true, variationKey: 'j', mode: 'judge' },
        model: { name: 'j' },
        provider: { name: 'JudgeProvider' },
        messages: [{ role: 'system', content: 'Judge.' }],
      },
    });
    const tasks: ShadowTask[] = [];
    const copy = await resolveClaudeAgentOptions(codeOptions(), {
      ...ARGS,
      handlers: [judge],
      skipShadows: true,
      onShadowTask: (t) => tasks.push(t),
    });
    await oneToolRun(copy);
    expect(judgeCalls).toEqual([]);
    await waitForCodeRunsForTesting();
    expect(judgeCalls).toEqual(['judge']);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ userInput: 'hi', shadowRequestId: 's1' });

    // A failed run starts no judge and hands back no shadow.
    judgeCalls.length = 0;
    tasks.length = 0;
    await oneToolRun(copy, 'StopFailure');
    await new Promise((r) => setTimeout(r, 20));
    await waitForCodeRunsForTesting();
    expect(judgeCalls).toEqual([]);
    expect(tasks).toEqual([]);
  });
});

describe('a final response the CLI writes after Stop', () => {
  // Claude Code 2.1.220 (Agent SDK 0.3.220) fires Stop, then writes the final response.
  const runToStop = async (copy: Options) => {
    await fire(copy, 'UserPromptSubmit', { prompt: 'Use the tool, then say done.' });
    line({ type: 'user', timestamp: '2026-01-01T00:00:00.000Z', message: { content: 'Use the tool, then say done.' } });
    assistant(
      'm1',
      'claude-haiku-4-5',
      { input_tokens: 10, output_tokens: 132 },
      [{ type: 'tool_use', id: 't1', name: 'mcp__tools__lookup', input: { q: 'x' } }],
      '2026-01-01T00:00:01.000Z',
    );
    await fire(copy, 'PreToolUse', { tool_name: 'mcp__tools__lookup', tool_input: { q: 'x' }, tool_use_id: 't1' });
    await fire(copy, 'PostToolUse', {
      tool_name: 'mcp__tools__lookup',
      tool_input: { q: 'x' },
      tool_response: 'found',
      tool_use_id: 't1',
    });
    await fire(copy, 'Stop', { stop_hook_active: false, last_assistant_message: 'Done.' });
  };
  const writeFinal = () =>
    assistant(
      'm2',
      'claude-haiku-4-5',
      { input_tokens: 8, output_tokens: 32 },
      [{ type: 'text', text: 'Done.' }],
      '2026-01-01T00:00:03.000Z',
    );

  it('counts the final turn when Claude Code writes it to the transcript after the Stop hook returns', async () => {
    await serve(variation('code'));
    const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
    await runToStop(copy);
    // The hook has returned, and the run waits for the final response.
    expect(names(client)).not.toContain('$ld:ai:generation:success');
    writeFinal();
    await vi.waitFor(() => expect(names(client)).toContain('$ld:ai:generation:success'));
    await waitForCodeRunsForTesting();

    // Both responses are counted: 10 + 8 input and 132 + 32 output, not only the one written before Stop.
    expect(events(client).find(([n]) => n === '$ld:ai:tokens:input')?.[2]).toBe(18);
    expect(events(client).find(([n]) => n === '$ld:ai:tokens:output')?.[2]).toBe(164);
    const [rootSpan] = roots();
    const chats = spans().filter(
      (s) => s.parentSpanContext?.spanId === rootSpan.spanContext().spanId && s.name.startsWith('chat '),
    );
    expect(chats).toHaveLength(2);
  });

  it('ends the run as a success with the turns it has when the final response never arrives', async () => {
    await serve(variation('code'));
    const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
    await runToStop(copy);
    await vi.waitFor(() => expect(names(client)).toContain('$ld:ai:generation:success'), { timeout: 3000 });
    expect(names(client)).not.toContain('$ld:ai:generation:error');
    expect(events(client).find(([n]) => n === '$ld:ai:tokens:input')?.[2]).toBe(10);
  });

  it('ends the run as a success, not unfinished, when shutdown() comes during the wait', async () => {
    await serve(variation('code'));
    const copy = await resolveClaudeAgentOptions(codeOptions(), { ...ARGS, runTimeoutSeconds: 600 });
    await runToStop(copy);
    setTimeout(writeFinal, 30);
    let atFlush: string[] = [];
    client.flush.mockImplementation(async () => {
      atFlush = names(client);
    });
    await shutdown();
    expect(atFlush).toContain('$ld:ai:generation:success');
    expect(atFlush).not.toContain('$ld:ai:generation:error');
    expect(events(client).find(([n]) => n === '$ld:ai:tokens:input')?.[2]).toBe(18);
  });

  it("never counts the next run's turns on a run still waiting after Stop", async () => {
    await serve(variation('code'));
    const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
    await runToStop(copy);
    writeFinal();
    // The next prompt arrives before the waiting run reads the transcript again.
    await fire(copy, 'UserPromptSubmit', { prompt: 'And again.' });
    line({ type: 'user', timestamp: '2026-01-01T00:00:04.000Z', message: { content: 'And again.' } });
    assistant(
      'm3',
      'claude-haiku-4-5',
      { input_tokens: 100, output_tokens: 50 },
      [{ type: 'text', text: 'Again.' }],
      '2026-01-01T00:00:05.000Z',
    );
    await fire(copy, 'Stop', { stop_hook_active: false, last_assistant_message: 'Again.' });
    await vi.waitFor(() => expect(names(client).filter((n) => n === '$ld:ai:generation:success')).toHaveLength(2));
    await waitForCodeRunsForTesting();
    const inputs = events(client)
      .filter(([n]) => n === '$ld:ai:tokens:input')
      .map(([, , v]) => v);
    // The first run is 10 + 8, its own two responses; the second is 100, its one.
    expect((inputs as number[]).sort((a, b) => a - b)).toEqual([18, 100]);
    expect(new Set(events(client).map(([, d]) => d.runId)).size).toBe(2);
  });

  const inputTokens = () =>
    events(client)
      .filter(([n]) => n === '$ld:ai:tokens:input')
      .map(([, d, v]) => [d.runId, v as number] as const);
  const successes = () => names(client).filter((n) => n === '$ld:ai:generation:success').length;

  it('leaves no run open when the next prompt races the Stop hook, and each run ends once', async () => {
    await serve(variation('code'));
    const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
    await fire(copy, 'UserPromptSubmit', { prompt: 'One.' });
    assistant(
      'r1',
      'claude-haiku-4-5',
      { input_tokens: 5, output_tokens: 1 },
      [{ type: 'text', text: 'One.' }],
      '2026-01-01T00:00:01.000Z',
    );
    // The next prompt lands while the first run's Stop hook is still reading.
    const stop = fire(copy, 'Stop', { stop_hook_active: false, last_assistant_message: 'One.' });
    const prompt = fire(copy, 'UserPromptSubmit', { prompt: 'Two.' });
    await Promise.all([stop, prompt]);
    assistant(
      'r2',
      'claude-haiku-4-5',
      { input_tokens: 9, output_tokens: 2 },
      [{ type: 'text', text: 'Two.' }],
      '2026-01-01T00:00:02.000Z',
    );
    await fire(copy, 'Stop', { stop_hook_active: false, last_assistant_message: 'Two.' });
    await vi.waitFor(() => expect(successes()).toBe(2));
    await waitForCodeRunsForTesting();
    await shutdown();
    expect(names(client)).not.toContain('$ld:ai:generation:error');
    expect(successes()).toBe(2);
    expect(inputTokens().map(([, v]) => v)).toEqual([5, 9]);
  });

  it('takes nothing after the next prompt when the transcript has no links, and logs it at debug', async () => {
    await serve(variation('code'));
    const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
    await runToStop(copy);
    await fire(copy, 'UserPromptSubmit', { prompt: 'And again.' });
    // Unlinked entries after the prompt: even one with the reported text stays with the next run.
    writeFinal();
    assistant(
      'm3',
      'claude-haiku-4-5',
      { input_tokens: 100, output_tokens: 50 },
      [{ type: 'text', text: 'Again.' }],
      '2026-01-01T00:00:05.000Z',
    );
    await vi.waitFor(() => expect(successes()).toBe(1));
    await fire(copy, 'Stop', { stop_hook_active: false, last_assistant_message: 'Again.' });
    await vi.waitFor(() => expect(successes()).toBe(2));
    await waitForCodeRunsForTesting();
    expect(inputTokens().map(([, v]) => v)).toEqual([10, 108]);
    expect(codeLogs('debug').filter((c) => String(c[0]).includes('no entry links'))).toHaveLength(1);
  });

  it('keeps the cut at the first next prompt, so a later prompt never moves it', async () => {
    await serve(variation('code'));
    const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
    await runToStop(copy);
    await fire(copy, 'UserPromptSubmit', { prompt: 'First.' });
    const later = new Date(Date.now() + 60_000).toISOString();
    assistant('mA', 'claude-haiku-4-5', { input_tokens: 40, output_tokens: 4 }, [{ type: 'text', text: 'A.' }], later);
    // Another prompt before the waiting run reads again: its response stays out of the first run.
    await fire(copy, 'UserPromptSubmit', { prompt: 'Second.' });
    await vi.waitFor(() => expect(successes()).toBe(1));
    await waitForCodeRunsForTesting();
    expect(inputTokens()[0][1]).toBe(10);
  });

  describe('with the transcript links Claude Code writes (uuid and parentUuid)', () => {
    const later = () => new Date(Date.now() + 60_000).toISOString();
    const linkedAssistant = (
      uuid: string,
      parentUuid: string,
      id: string,
      usage: Record<string, number>,
      content: unknown[],
      timestamp = '2026-01-01T00:00:01.000Z',
    ) =>
      line({
        type: 'assistant',
        uuid,
        parentUuid,
        timestamp,
        message: { id, model: 'claude-haiku-4-5', usage, content },
      });
    /** A first run of one response that ends in a tool call, then Stop with "Done." not yet written. */
    const linkedRunToStop = async (copy: Options) => {
      await fire(copy, 'UserPromptSubmit', { prompt: 'Use the tool, then say done.' });
      line({ type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00.000Z', message: { content: 'Use the tool.' } });
      linkedAssistant('a1', 'u1', 'm1', { input_tokens: 10, output_tokens: 132 }, [
        { type: 'tool_use', id: 't1', name: 'mcp__tools__lookup', input: { q: 'x' } },
      ]);
      line({
        type: 'user',
        uuid: 'r1',
        parentUuid: 'a1',
        message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] },
      });
      await fire(copy, 'Stop', { stop_hook_active: false, last_assistant_message: 'Done.' });
    };
    const nextPrompt = async (copy: Options, prompt = 'And again.') => {
      await fire(copy, 'UserPromptSubmit', { prompt });
      line({ type: 'user', uuid: 'u2', parentUuid: 'r1', timestamp: later(), message: { content: prompt } });
    };

    it('keeps its late final response even when it is timestamped after the next prompt', async () => {
      await serve(variation('code'));
      const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
      await linkedRunToStop(copy);
      await nextPrompt(copy);
      linkedAssistant(
        'a2',
        'r1',
        'm2',
        { input_tokens: 8, output_tokens: 32 },
        [{ type: 'text', text: 'Done.' }],
        later(),
      );
      linkedAssistant(
        'a3',
        'u2',
        'm3',
        { input_tokens: 100, output_tokens: 50 },
        [{ type: 'text', text: 'Again.' }],
        later(),
      );
      await fire(copy, 'Stop', { stop_hook_active: false, last_assistant_message: 'Again.' });
      await vi.waitFor(() => expect(successes()).toBe(2));
      await waitForCodeRunsForTesting();
      expect(inputTokens().map(([, v]) => v)).toEqual([18, 100]);
    });

    it('follows the chain of links through entries after the prompt that are not prompts', async () => {
      await serve(variation('code'));
      const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
      await linkedRunToStop(copy);
      await nextPrompt(copy);
      // A system entry the CLI writes for the earlier run, then that run's final, linked to it.
      line({ type: 'system', uuid: 's1', parentUuid: 'r1', content: 'hook output' });
      linkedAssistant('a2', 's1', 'm2', { input_tokens: 8, output_tokens: 32 }, [{ type: 'text', text: 'Done.' }]);
      linkedAssistant('a3', 'u2', 'm3', { input_tokens: 100, output_tokens: 50 }, [{ type: 'text', text: 'Again.' }]);
      await fire(copy, 'Stop', { stop_hook_active: false, last_assistant_message: 'Again.' });
      await vi.waitFor(() => expect(successes()).toBe(2));
      await waitForCodeRunsForTesting();
      expect(inputTokens().map(([, v]) => v)).toEqual([18, 100]);
    });

    it('keeps a linked final even when another turn after the prompt has no link', async () => {
      await serve(variation('code'));
      const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
      await linkedRunToStop(copy);
      await nextPrompt(copy);
      // An unlinked response first, then the earlier run's linked final.
      line({
        type: 'assistant',
        uuid: 'x1',
        timestamp: '2026-01-01T00:00:02.000Z',
        message: {
          id: 'mx',
          model: 'claude-haiku-4-5',
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: 'text', text: 'Unrelated.' }],
        },
      });
      linkedAssistant('a2', 'r1', 'm2', { input_tokens: 8, output_tokens: 32 }, [{ type: 'text', text: 'Done.' }]);
      await vi.waitFor(() => expect(successes()).toBe(1));
      await waitForCodeRunsForTesting();
      expect(inputTokens().map(([, v]) => v)).toEqual([18]);
    });

    it('follows the chain through context and compaction entries the CLI adds as user entries', async () => {
      await serve(variation('code'));
      const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
      await linkedRunToStop(copy);
      await nextPrompt(copy);
      line({
        type: 'user',
        uuid: 'meta1',
        parentUuid: 'r1',
        isMeta: true,
        message: { content: 'Context the CLI adds.' },
      });
      line({
        type: 'user',
        uuid: 'sum1',
        parentUuid: 'meta1',
        isCompactSummary: true,
        message: { content: 'Summary.' },
      });
      linkedAssistant('a2', 'sum1', 'm2', { input_tokens: 8, output_tokens: 32 }, [{ type: 'text', text: 'Done.' }]);
      await vi.waitFor(() => expect(successes()).toBe(1));
      await waitForCodeRunsForTesting();
      expect(inputTokens().map(([, v]) => v)).toEqual([18]);
    });

    it('never holds a hook while an earlier run waits for a final response that never lands', async () => {
      setStopPollMsForTesting(undefined);
      await serve(variation('code'));
      const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
      await linkedRunToStop(copy);
      await nextPrompt(copy);
      const timed = async (event: HookEvent, input: Record<string, unknown>) => {
        const started = Date.now();
        await fire(copy, event, input);
        return Date.now() - started;
      };
      expect(await timed('StopFailure', { error: 'rate_limit' })).toBeLessThan(300);
      expect(await timed('UserPromptSubmit', { prompt: 'Third.' })).toBeLessThan(300);
      await shutdown();
      expect(successes()).toBe(1);
    }, 10_000);

    it('keeps the cut at the first of two prompts when the final lands after both', async () => {
      await serve(variation('code'));
      const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
      await linkedRunToStop(copy);
      await nextPrompt(copy);
      linkedAssistant('aA', 'u2', 'mA', { input_tokens: 40, output_tokens: 4 }, [{ type: 'text', text: 'A.' }]);
      await fire(copy, 'UserPromptSubmit', { prompt: 'Second.' });
      line({ type: 'user', uuid: 'u3', parentUuid: 'aA', message: { content: 'Second.' } });
      // The earlier run's final lands only now, after both prompts.
      linkedAssistant('a2', 'r1', 'm2', { input_tokens: 8, output_tokens: 32 }, [{ type: 'text', text: 'Done.' }]);
      await vi.waitFor(() => expect(successes()).toBe(1));
      await vi.waitFor(() => expect(names(client)).toContain('$ld:ai:generation:error'));
      await waitForCodeRunsForTesting();
      const byRun = new Map(inputTokens());
      const [first] = events(client).filter(([n]) => n === '$ld:ai:generation:success');
      // The first run is 10 + 8; the response of the prompt between is not on it.
      expect(byRun.get(first[1].runId)).toBe(18);
      expect([...byRun.values()].sort((a, b) => a - b)).toEqual([18, 40]);
    });

    it('lets an earlier run read its final before a later run counts, when shutdown() ends both', async () => {
      await serve(variation('code'));
      const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
      await linkedRunToStop(copy);
      await nextPrompt(copy);
      linkedAssistant('a2', 'r1', 'm2', { input_tokens: 8, output_tokens: 32 }, [{ type: 'text', text: 'Done.' }]);
      // Before the waiting run polls again, everything is shut down.
      await shutdown();
      const [first] = events(client).filter(([n]) => n === '$ld:ai:generation:success');
      expect(new Map(inputTokens()).get(first[1].runId)).toBe(18);
      expect(inputTokens()).toHaveLength(1);
    });

    it('takes nothing after the prompt when only its own entries carry links, and logs it', async () => {
      await serve(variation('code'));
      const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
      await linkedRunToStop(copy);
      await nextPrompt(copy);
      line({
        type: 'assistant',
        timestamp: '2026-01-01T00:00:02.000Z',
        message: {
          id: 'm2',
          model: 'claude-haiku-4-5',
          usage: { input_tokens: 8, output_tokens: 32 },
          content: [{ type: 'text', text: 'Done.' }],
        },
      });
      await vi.waitFor(() => expect(successes()).toBe(1), { timeout: 500 });
      expect(inputTokens().map(([, v]) => v)).toEqual([10]);
      expect(codeLogs('debug').filter((c) => String(c[0]).includes('no entry links'))).toHaveLength(1);
    });

    it('follows the chain through a tool result the CLI writes after the prompt, which is not a prompt', async () => {
      await serve(variation('code'));
      const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
      await linkedRunToStop(copy);
      await nextPrompt(copy);
      line({
        type: 'user',
        uuid: 'tr2',
        parentUuid: 'r1',
        message: { content: [{ type: 'tool_result', tool_use_id: 't9' }] },
      });
      linkedAssistant('a2', 'tr2', 'm2', { input_tokens: 8, output_tokens: 32 }, [{ type: 'text', text: 'Done.' }]);
      await vi.waitFor(() => expect(successes()).toBe(1));
      expect(inputTokens().map(([, v]) => v)).toEqual([18]);
    });

    it('counts a final the next prompt splits, part before it and part after, once', async () => {
      await serve(variation('code'));
      const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
      await linkedRunToStop(copy);
      linkedAssistant('a2', 'r1', 'm2', { input_tokens: 8, output_tokens: 32 }, [{ type: 'thinking', thinking: 'hm' }]);
      await nextPrompt(copy);
      linkedAssistant('a2b', 'a2', 'm2', { input_tokens: 8, output_tokens: 32 }, [{ type: 'text', text: 'Done.' }]);
      await vi.waitFor(() => expect(successes()).toBe(1));
      await waitForCodeRunsForTesting();
      expect(inputTokens().map(([, v]) => v)).toEqual([18]);
      expect(spans().filter((s) => s.name.startsWith('chat '))).toHaveLength(2);
    });

    it("never counts the next run's turns on a failed run still counting in the background", async () => {
      await serve(variation('code'));
      const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
      await linkedRunToStop(copy);
      await nextPrompt(copy);
      linkedAssistant('aB', 'u2', 'mB', { input_tokens: 40, output_tokens: 4 }, [{ type: 'text', text: 'B.' }]);
      // Run 2 fails while run 1 still waits, so run 2 counts in the background.
      await fire(copy, 'StopFailure', { error: 'rate_limit' });
      // A third prompt and its response arrive before run 2 reads again.
      await fire(copy, 'UserPromptSubmit', { prompt: 'Third.' });
      line({ type: 'user', uuid: 'u3', parentUuid: 'aB', message: { content: 'Third.' } });
      linkedAssistant('aC', 'u3', 'mC', { input_tokens: 300, output_tokens: 3 }, [{ type: 'text', text: 'C.' }]);
      // Run 2 reports once run 1's wait is over; run 3 is still open, so only run 2 reads mC.
      await vi.waitFor(() => expect(names(client)).toContain('$ld:ai:generation:error'), { timeout: 4000 });
      const [failed] = events(client).filter(([n]) => n === '$ld:ai:generation:error');
      expect(new Map(inputTokens()).get(failed[1].runId)).toBe(40);
      await fire(copy, 'Stop', { stop_hook_active: false, last_assistant_message: 'C.' });
      await vi.waitFor(() => expect(successes()).toBe(2));
      await waitForCodeRunsForTesting();
      expect(
        inputTokens()
          .map(([, v]) => v)
          .sort((a, b) => a - b),
      ).toEqual([10, 40, 300]);
    });

    it("keeps a failed run's late response when a third run stops while the failed run still waits for an earlier one", async () => {
      await serve(variation('code'));
      const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
      // Run 1 holds its settle for the whole bound; runs 2 and 3 both wait on it.
      setStopPollMsForTesting(300);
      await linkedRunToStop(copy);
      await nextPrompt(copy);
      // Run 2 fails with nothing of its own written, so its first read is empty.
      await fire(copy, 'StopFailure', { error: 'rate_limit' });
      await fire(copy, 'UserPromptSubmit', { prompt: 'Third.' });
      line({ type: 'user', uuid: 'u3', parentUuid: 'aB', message: { content: 'Third.' } });
      linkedAssistant('aB', 'u2', 'mB', { input_tokens: 40, output_tokens: 4 }, [{ type: 'text', text: 'B.' }]);
      linkedAssistant('aC', 'u3', 'mC', { input_tokens: 300, output_tokens: 3 }, [{ type: 'text', text: 'C.' }]);
      // Run 3 stops at once, without waiting for run 2's error event.
      await fire(copy, 'Stop', { stop_hook_active: false, last_assistant_message: 'C.' });
      await vi.waitFor(() => expect(successes()).toBe(2), { timeout: 3000 });
      await vi.waitFor(() => expect(names(client)).toContain('$ld:ai:generation:error'), { timeout: 3000 });
      await waitForCodeRunsForTesting();
      expect(
        inputTokens()
          .map(([, v]) => v)
          .sort((a, b) => a - b),
      ).toEqual([10, 40, 300]);
    });

    it("keeps a failed run's late response when shutdown() ends a later run while the failed run still waits for an earlier one", async () => {
      await serve(variation('code'));
      const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
      // Run 1 holds its settle; run 2 (failed, nothing of its own written yet) waits on it.
      setStopPollMsForTesting(300);
      await linkedRunToStop(copy);
      await nextPrompt(copy);
      await fire(copy, 'StopFailure', { error: 'rate_limit' });
      await fire(copy, 'UserPromptSubmit', { prompt: 'Third.' });
      line({ type: 'user', uuid: 'u3', parentUuid: 'aB', message: { content: 'Third.' } });
      linkedAssistant('aB', 'u2', 'mB', { input_tokens: 40, output_tokens: 4 }, [{ type: 'text', text: 'B.' }]);
      linkedAssistant('aC', 'u3', 'mC', { input_tokens: 300, output_tokens: 3 }, [{ type: 'text', text: 'C.' }]);
      // Run 3 never reports an end: shutdown() ends it through the fallback.
      await shutdown();
      await waitForCodeRunsForTesting();
      expect(
        inputTokens()
          .map(([, v]) => v)
          .sort((a, b) => a - b),
      ).toEqual([10, 40, 300]);
    });

    describe('maxTurns with a late response of an earlier run in the transcript', () => {
      /** Run 3's prompt and its own tool turn, after run 2's late response (40 in) was written behind it. */
      const runThreeToolTurn = async (copy: Options) => {
        await fire(copy, 'UserPromptSubmit', { prompt: 'Third.' });
        line({ type: 'user', uuid: 'u3', parentUuid: 'aB', message: { content: 'Third.' } });
        linkedAssistant('aB', 'u2', 'mB', { input_tokens: 40, output_tokens: 4 }, [{ type: 'text', text: 'B.' }]);
        linkedAssistant('aC', 'u3', 'mC', { input_tokens: 300, output_tokens: 3 }, [
          { type: 'tool_use', id: 't3', name: 'Read', input: {} },
        ]);
        await fire(copy, 'PreToolUse', { tool_name: 'Read', tool_input: {}, tool_use_id: 't3' });
        await fire(copy, 'PostToolUse', { tool_name: 'Read', tool_input: {}, tool_response: 'ok', tool_use_id: 't3' });
        // Past the settle window and the background count that ends a failed run: a wrong verdict would show by now.
        await new Promise((r) => setTimeout(r, 1500));
      };
      const maxTurnsErrors = () => roots().filter((s) => s.attributes['error.type'] === 'error_max_turns');

      it("does not count a superseded run's late response toward the next run's maxTurns", async () => {
        await serve(variation('code'));
        const copy = await resolveClaudeAgentOptions({ ...codeOptions(), maxTurns: 2 }, ARGS);
        setStopPollMsForTesting(300);
        await linkedRunToStop(copy);
        await nextPrompt(copy);
        await runThreeToolTurn(copy);
        expect(maxTurnsErrors()).toHaveLength(0);
      });

      it("does not count a failed run's late response toward the next run's maxTurns", async () => {
        await serve(variation('code'));
        const copy = await resolveClaudeAgentOptions({ ...codeOptions(), maxTurns: 2 }, ARGS);
        setStopPollMsForTesting(300);
        await linkedRunToStop(copy);
        await nextPrompt(copy);
        await fire(copy, 'StopFailure', { error: 'rate_limit' });
        await runThreeToolTurn(copy);
        expect(maxTurnsErrors()).toHaveLength(0);
      });
    });

    it("lets an earlier run claim its final first when shutdown() ends a later failed run's count", async () => {
      await serve(variation('code'));
      const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
      await linkedRunToStop(copy);
      await nextPrompt(copy);
      // The earlier run's final is only partly written, so it keeps waiting with it read.
      linkedAssistant('a2', 'r1', 'm2', { input_tokens: 8, output_tokens: 32 }, [{ type: 'thinking', thinking: 'hm' }]);
      await new Promise((r) => setTimeout(r, 120));
      await fire(copy, 'StopFailure', { error: 'rate_limit' });
      await shutdown();
      const [first] = events(client).filter(([n]) => n === '$ld:ai:generation:success');
      expect(new Map(inputTokens()).get(first[1].runId)).toBe(18);
      expect(inputTokens()).toHaveLength(1);
      expect(names(client)).toContain('$ld:ai:generation:error');
    });

    it("recovers a failed run's own response the next prompt splits, and counts it once on that run", async () => {
      await serve(variation('code'));
      const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
      await linkedRunToStop(copy);
      await nextPrompt(copy);
      linkedAssistant('aB', 'u2', 'mB', { input_tokens: 40, output_tokens: 4 }, [{ type: 'thinking', thinking: 'hm' }]);
      await fire(copy, 'StopFailure', { error: 'rate_limit' });
      await fire(copy, 'UserPromptSubmit', { prompt: 'Third.' });
      line({ type: 'user', uuid: 'u3', parentUuid: 'aB', message: { content: 'Third.' } });
      // The rest of run 2's response, and a late turn of run 2, land after the third prompt.
      linkedAssistant('aB2', 'aB', 'mB', { input_tokens: 40, output_tokens: 4 }, [{ type: 'text', text: 'B.' }]);
      linkedAssistant('aD', 'aB2', 'mD', { input_tokens: 6, output_tokens: 1 }, [{ type: 'text', text: 'D.' }]);
      linkedAssistant('aC', 'u3', 'mC', { input_tokens: 300, output_tokens: 3 }, [{ type: 'text', text: 'C.' }]);
      await vi.waitFor(() => expect(names(client)).toContain('$ld:ai:generation:error'), { timeout: 4000 });
      const [failed] = events(client).filter(([n]) => n === '$ld:ai:generation:error');
      expect(new Map(inputTokens()).get(failed[1].runId)).toBe(46);
      await fire(copy, 'Stop', { stop_hook_active: false, last_assistant_message: 'C.' });
      await vi.waitFor(() => expect(successes()).toBe(2));
      await waitForCodeRunsForTesting();
      expect(
        inputTokens()
          .map(([, v]) => v)
          .sort((a, b) => a - b),
      ).toEqual([10, 46, 300]);
      expect(spans().filter((s) => s.name.startsWith('chat '))).toHaveLength(4);
    });

    it("leaves an earlier run's wait alone when a failed run finishes on its own after its bound", async () => {
      await serve(variation('code'));
      const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
      // The earlier run waits up to 3 s; the failed run gives up on it after 0.7 s.
      setStopPollMsForTesting(3000);
      await linkedRunToStop(copy);
      await nextPrompt(copy);
      setStopPollMsForTesting(200);
      await fire(copy, 'StopFailure', { error: 'rate_limit' });
      await vi.waitFor(() => expect(names(client)).toContain('$ld:ai:generation:error'), { timeout: 2000 });
      expect(successes()).toBe(0);
      // The earlier run's final lands later, and it is still waiting for it.
      linkedAssistant('a2', 'r1', 'm2', { input_tokens: 8, output_tokens: 32 }, [{ type: 'text', text: 'Done.' }]);
      await vi.waitFor(() => expect(successes()).toBe(1), { timeout: 3000 });
      const [first] = events(client).filter(([n]) => n === '$ld:ai:generation:success');
      expect(new Map(inputTokens()).get(first[1].runId)).toBe(18);
    });

    it('waits for a final response that is only partly written, then counts it whole', async () => {
      await serve(variation('code'));
      const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
      await linkedRunToStop(copy);
      await nextPrompt(copy);
      // The CLI writes one content block per line: the thinking block first, the text later.
      linkedAssistant('a2', 'r1', 'm2', { input_tokens: 8, output_tokens: 32 }, [{ type: 'thinking', thinking: 'hm' }]);
      await new Promise((r) => setTimeout(r, 120));
      expect(successes()).toBe(0);
      linkedAssistant('a2b', 'a2', 'm2', { input_tokens: 8, output_tokens: 32 }, [{ type: 'text', text: 'Done.' }]);
      await vi.waitFor(() => expect(successes()).toBe(1));
      await waitForCodeRunsForTesting();
      expect(inputTokens().map(([, v]) => v)).toEqual([18]);
    });

    it('keeps its final response when the next run ends first, through StopFailure', async () => {
      await serve(variation('code'));
      const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
      await linkedRunToStop(copy);
      await nextPrompt(copy);
      setTimeout(
        () =>
          linkedAssistant('a2', 'r1', 'm2', { input_tokens: 8, output_tokens: 32 }, [{ type: 'text', text: 'Done.' }]),
        100,
      );
      // The hook returns at once; the failed run is reported once the earlier run has its final.
      await fire(copy, 'StopFailure', { error: 'rate_limit' });
      await vi.waitFor(() => expect(names(client)).toContain('$ld:ai:generation:error'));
      await waitForCodeRunsForTesting();
      expect(successes()).toBe(1);
      // The first run has its own final response; the failed run has nothing of it.
      expect(inputTokens().map(([, v]) => v)).toEqual([18]);
      expect(names(client)).toContain('$ld:ai:generation:error');
    });

    it("leaves the next run's answer with it, even with the same text", async () => {
      await serve(variation('code'));
      const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
      await linkedRunToStop(copy);
      await nextPrompt(copy, 'Say done.');
      linkedAssistant('a3', 'u2', 'm3', { input_tokens: 100, output_tokens: 50 }, [{ type: 'text', text: 'Done.' }]);
      await vi.waitFor(() => expect(successes()).toBe(1), { timeout: 3000 });
      await fire(copy, 'Stop', { stop_hook_active: false, last_assistant_message: 'Done.' });
      await vi.waitFor(() => expect(successes()).toBe(2));
      await waitForCodeRunsForTesting();
      expect(inputTokens().map(([, v]) => v)).toEqual([10, 100]);
    });
  });

  it('waits up to 5 seconds after Stop by default, so a final response at 1.7 s is counted', async () => {
    setStopPollMsForTesting(undefined);
    await serve(variation('code'));
    const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
    await runToStop(copy);
    await new Promise((r) => setTimeout(r, 1700));
    expect(names(client)).not.toContain('$ld:ai:generation:success');
    writeFinal();
    await vi.waitFor(() => expect(names(client)).toContain('$ld:ai:generation:success'));
    expect(events(client).find(([n]) => n === '$ld:ai:tokens:input')?.[2]).toBe(18);
    expect(events(client).find(([n]) => n === '$ld:ai:tokens:output')?.[2]).toBe(164);
  }, 10_000);

  it('lets no runTimeoutSeconds cut the wait short, so a final response at 2.5 s is counted', async () => {
    setStopPollMsForTesting(undefined);
    await serve(variation('code'));
    const copy = await resolveClaudeAgentOptions(codeOptions(), { ...ARGS, runTimeoutSeconds: 0.5 });
    await runToStop(copy);
    await new Promise((r) => setTimeout(r, 2500));
    expect(names(client)).toEqual(expect.not.arrayContaining(['$ld:ai:generation:error', '$ld:ai:generation:success']));
    writeFinal();
    await vi.waitFor(() => expect(names(client)).toContain('$ld:ai:generation:success'));
    expect(events(client).find(([n]) => n === '$ld:ai:tokens:input')?.[2]).toBe(18);
  }, 10_000);

  it('ends a final response that never comes after 5 seconds by default, and not before', async () => {
    setStopPollMsForTesting(undefined);
    await serve(variation('code'));
    const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
    await runToStop(copy);
    await new Promise((r) => setTimeout(r, 4500));
    expect(names(client)).not.toContain('$ld:ai:generation:success');
    await new Promise((r) => setTimeout(r, 1000));
    expect(names(client)).toContain('$ld:ai:generation:success');
  }, 10_000);

  it('ends with the turns it read, and logs at debug, when the final response never comes', async () => {
    setStopPollMsForTesting(200);
    await serve(variation('code'));
    const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
    await runToStop(copy);
    await vi.waitFor(() => expect(names(client)).toContain('$ld:ai:generation:success'));
    expect(events(client).find(([n]) => n === '$ld:ai:tokens:input')?.[2]).toBe(10);
    expect(codeLogs('debug').filter((c) => String(c[0]).includes('did not reach the transcript'))).toHaveLength(1);
  });

  it('ends the run as a success with its final turn when two shutdown() calls come during the wait', async () => {
    await serve(variation('code'));
    const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
    await runToStop(copy);
    setTimeout(writeFinal, 30);
    await Promise.all([shutdown(), shutdown()]);
    expect(names(client)).not.toContain('$ld:ai:generation:error');
    expect(names(client).filter((n) => n === '$ld:ai:generation:success')).toHaveLength(1);
    expect(events(client).find(([n]) => n === '$ld:ai:tokens:input')?.[2]).toBe(18);
  });

  it('keeps the next run out of a run whose final lands 10 ms before the next run writes', async () => {
    await serve(variation('code'));
    const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
    await runToStop(copy);
    writeFinal();
    await new Promise((r) => setTimeout(r, 10));
    await fire(copy, 'UserPromptSubmit', { prompt: 'Next.' });
    assistant(
      'm3',
      'claude-haiku-4-5',
      { input_tokens: 100, output_tokens: 50 },
      [{ type: 'text', text: 'Next.' }],
      '2026-01-01T00:00:05.000Z',
    );
    await fire(copy, 'Stop', { stop_hook_active: false, last_assistant_message: 'Next.' });
    await vi.waitFor(() => expect(successes()).toBe(2));
    await waitForCodeRunsForTesting();
    expect(inputTokens().map(([, v]) => v)).toEqual([18, 100]);
  });

  it('keeps waiting when the last turn is written but its text differs from the reported final message', async () => {
    await serve(variation('code'));
    const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
    await fire(copy, 'UserPromptSubmit', { prompt: 'Say done.' });
    assistant(
      'm1',
      'claude-haiku-4-5',
      { input_tokens: 10, output_tokens: 2 },
      [{ type: 'text', text: 'Thinking it over.' }],
      '2026-01-01T00:00:01.000Z',
    );
    await fire(copy, 'Stop', { stop_hook_active: false, last_assistant_message: 'Done.' });
    await new Promise((r) => setTimeout(r, 120));
    // A text turn is there, but not the one Stop reported: the run waits for it.
    expect(names(client)).not.toContain('$ld:ai:generation:success');
    writeFinal();
    await vi.waitFor(() => expect(names(client)).toContain('$ld:ai:generation:success'));
    expect(events(client).find(([n]) => n === '$ld:ai:tokens:input')?.[2]).toBe(18);
  });

  it('ends the run as a success with the turns it has when shutdown() comes and the final response never arrives', async () => {
    await serve(variation('code'));
    const copy = await resolveClaudeAgentOptions(codeOptions(), ARGS);
    await runToStop(copy);
    // Two fallbacks during the wait share it: neither ends the run as unfinished.
    await Promise.all([shutdown(), shutdown()]);
    expect(names(client)).toContain('$ld:ai:generation:success');
    expect(names(client)).not.toContain('$ld:ai:generation:error');
    expect(events(client).find(([n]) => n === '$ld:ai:tokens:input')?.[2]).toBe(10);
  });
});

describe('mapVariationOntoOptions', () => {
  const config = (overrides: Record<string, unknown> = {}) =>
    ({ model: { name: 'claude-sonnet-4-5' }, provider: { name: 'Anthropic' }, ...overrides }) as never;

  it('appends the variation text to a code preset', () => {
    const changes = mapVariationOntoOptions(
      { systemPrompt: { type: 'preset', preset: 'claude_code', append: 'code' } },
      config(),
      'served',
    );
    expect(changes.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', append: 'served' });
  });

  it('keeps the code thinking when the variation does not set it, and applies the variation parameters', () => {
    const changes = mapVariationOntoOptions(
      { thinking: { type: 'adaptive' } },
      config({ model: { name: 'm', parameters: { effort: 'high' } } }),
      undefined,
    );
    expect(changes).not.toHaveProperty('thinking');
    expect(changes.effort).toBe('high');
  });

  it('removes every code tool the variation does not select, from a tools list too, keeping the code disallowedTools', () => {
    const selecting = config({
      tools: { lookup: { name: 'lookup', type: 'function' }, Read: { name: 'Read', type: 'function' } },
    });
    const changes = mapVariationOntoOptions(
      {
        tools: ['Read', 'Grep', 'Glob'],
        allowedTools: ['mcp__tools__lookup', 'mcp__tools__write', 'Read'],
        disallowedTools: ['Bash', 'Grep'],
      },
      selecting,
      undefined,
    );
    expect(changes.tools).toEqual(['Read']);
    expect(changes.allowedTools).toEqual(['mcp__tools__lookup', 'Read']);
    expect(changes.disallowedTools).toEqual(['Bash', 'Grep', 'mcp__tools__write', 'Glob']);
  });

  it('limits the default built-ins to the selected ones when the code sets no tools list or a preset', () => {
    const selecting = config({
      tools: { lookup: { name: 'lookup', type: 'function' }, Read: { name: 'Read', type: 'function' } },
    });
    const allowedTools = ['mcp__tools__lookup', 'Read', 'Bash'];
    const servers = { tools: { type: 'stdio' as const, command: 'x' } };
    for (const tools of [undefined, { type: 'preset' as const, preset: 'claude_code' as const }]) {
      const changes = mapVariationOntoOptions({ allowedTools, tools, mcpServers: servers }, selecting, undefined);
      expect(changes.tools).toEqual(['lookup', 'mcp__tools__lookup', 'Read', 'Skill']);
      expect(changes.allowedTools).toEqual(['mcp__tools__lookup', 'Read']);
      expect(changes.disallowedTools).toEqual(['Bash']);
      expect(changes).not.toHaveProperty('mcpServers');
    }
  });

  it('keeps a selected built-in the code had by default but did not pre-approve', () => {
    const selecting = config({
      tools: {
        Read: { name: 'Read', type: 'function' },
        WebSearch: { name: 'WebSearch', type: 'function' },
        Task: { name: 'Task', type: 'function' },
        lookup: { name: 'lookup', type: 'function' },
      },
    });
    const changes = mapVariationOntoOptions(
      { allowedTools: ['Read', 'Bash', 'mcp__tools__lookup'] },
      selecting,
      undefined,
    );
    // Every selected default built-in stays.
    expect(changes.tools).toEqual(['Read', 'WebSearch', 'Task', 'lookup', 'mcp__tools__lookup', 'Skill']);
    expect(changes.disallowedTools).toEqual(['Bash']);
  });

  describe('a key that is a built-in name and an MCP tool short name', () => {
    const selectingRead = config({ tools: { Read: { name: 'Read', type: 'function' } } });

    it('selects the built-in only, and the MCP tool only by its qualified key, logging once', () => {
      const servers = { files: { type: 'stdio' as const, command: 'x' } };
      for (const listed of [false, true]) {
        const code: Options = { allowedTools: ['mcp__files__Read'], mcpServers: servers };
        const serverTools = listed ? ['mcp__files__Read'] : [];
        const warn = vi.fn();
        const changes = mapVariationOntoOptions(code, selectingRead, undefined, warn, serverTools);
        expect(changes.tools).toEqual(['Read', 'Skill']);
        expect(changes.allowedTools).toEqual([]);
        expect(changes.disallowedTools).toEqual(['mcp__files__Read']);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toBe('own-name-tool\0Read');
        const denied = unselectedToolCalls(code, selectingRead, serverTools);
        expect(denied?.('Read')).toBe(false);
        expect(denied?.('mcp__files__Read')).toBe(true);

        const qualified = config({ tools: { mcp__files__Read: { name: 'mcp__files__Read', type: 'function' } } });
        const byQualified = mapVariationOntoOptions(code, qualified, undefined, undefined, serverTools);
        expect(byQualified.allowedTools).toEqual(['mcp__files__Read']);
        expect(byQualified.tools).toEqual(['mcp__files__Read', 'Skill']);
        expect(unselectedToolCalls(code, qualified, serverTools)?.('mcp__files__Read')).toBe(false);
      }
    });

    it('selects the built-in only for a call to an MCP tool of that short name on an unlisted server', () => {
      const warn = vi.fn();
      const denied = unselectedToolCalls(
        { mcpServers: { files: { type: 'stdio', command: 'x' } } },
        selectingRead,
        [],
        warn,
      );
      expect(denied?.('Read')).toBe(false);
      expect(denied?.('mcp__files__Read')).toBe(true);
      expect(denied?.('mcp__files__Read')).toBe(true);
      expect(warn.mock.calls.map((c) => c[0])).toEqual(['own-name-tool\0Read', 'own-name-tool\0Read']);
    });

    it('selects the built-in with no MCP tool of that name, and logs nothing', () => {
      const warn = vi.fn();
      const changes = mapVariationOntoOptions({ allowedTools: ['Read', 'Bash'] }, selectingRead, undefined, warn);
      expect(changes.tools).toEqual(['Read', 'Skill']);
      expect(changes.allowedTools).toEqual(['Read']);
      expect(changes.disallowedTools).toEqual(['Bash']);
      expect(warn).not.toHaveBeenCalled();
      expect(unselectedToolCalls({ allowedTools: ['Read', 'Bash'] }, selectingRead)?.('Read')).toBe(false);
    });

    it('logs the overlap once through the resolved copy', async () => {
      await serve(variation('candidate', { tools: { Read: { name: 'Read', type: 'function', parameters: {} } } }));
      const options: Options = { allowedTools: ['mcp__files__Read'] };
      await resolveClaudeAgentOptions(options, ARGS);
      await resolveClaudeAgentOptions(options, ARGS);
      expect(codeLogs('warn').filter((c) => String(c[0]).includes('selects the built-in only'))).toHaveLength(1);
    });
  });

  describe('MCP tool keys', () => {
    const selecting = (...keys: string[]) =>
      config({ tools: Object.fromEntries(keys.map((key) => [key, { name: key, type: 'function' }])) });

    it('translates a short key to the qualified name of the one MCP tool it names, everywhere', () => {
      const code = { allowedTools: ['mcp__files__search', 'mcp__files__write', 'Read'] };
      const changes = mapVariationOntoOptions(code, selecting('search'), undefined);
      expect(changes.allowedTools).toEqual(['mcp__files__search']);
      expect(changes.tools).toEqual(['search', 'mcp__files__search', 'Skill']);
      expect(changes.disallowedTools).toEqual(['mcp__files__write', 'Read']);
      const denied = unselectedToolCalls(code, selecting('search'));
      expect(denied?.('mcp__files__search')).toBe(false);
      expect(denied?.('mcp__files__write')).toBe(true);
    });

    it('matches neither tool for a short key two listed servers define, logging once, and only the qualified key', () => {
      const code = { allowedTools: ['mcp__a__search', 'mcp__b__search'] };
      const listed = ['mcp__a__search', 'mcp__b__search'];
      const warn = vi.fn();
      const short = mapVariationOntoOptions(code, selecting('search'), undefined, warn, listed);
      expect(short.allowedTools).toEqual([]);
      expect(short.disallowedTools).toEqual(['mcp__a__search', 'mcp__b__search']);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toBe('ambiguous-tool\0search');
      expect(unselectedToolCalls(code, selecting('search'), listed)?.('mcp__a__search')).toBe(true);

      // Unlisted servers: allowedTools keeps both entries, and the call-time match denies each.
      const unlisted = mapVariationOntoOptions(code, selecting('search'), undefined);
      expect(unlisted.allowedTools).toEqual(['mcp__a__search', 'mcp__b__search']);
      expect(unlisted).not.toHaveProperty('disallowedTools');
      const atCallTime = unselectedToolCalls(code, selecting('search'));
      expect(atCallTime?.('mcp__a__search')).toBe(true);
      expect(atCallTime?.('mcp__b__search')).toBe(true);

      const qualified = mapVariationOntoOptions(code, selecting('mcp__b__search'), undefined);
      expect(qualified.allowedTools).toEqual(['mcp__b__search']);
      expect(qualified.disallowedTools).toEqual(['mcp__a__search']);
      const denied = unselectedToolCalls(code, selecting('mcp__b__search'));
      expect(denied?.('mcp__b__search')).toBe(false);
      expect(denied?.('mcp__a__search')).toBe(true);
    });

    it('keeps in allowedTools each entry for an unlisted server whose short name is a selected key', () => {
      const files = createSdkMcpServer({
        name: 'files',
        tools: [tool('write', 'write', { q: z.string() }, async () => ({ content: [] }))],
      });
      const code: Options = {
        allowedTools: ['mcp__ext__lookup', 'mcp__ext__delete', 'mcp__files__write', 'mcp__other__lookup', 'Bash'],
        mcpServers: { ext: { type: 'stdio', command: 'x' }, files },
      };
      const serverTools = sdkServerToolNames(code.mcpServers);
      expect(serverTools).toEqual(['mcp__files__write']);
      const changes = mapVariationOntoOptions(code, selecting('lookup'), undefined, undefined, serverTools);
      // `ext` and `other` cannot be listed: their `lookup` entries stay, `mcp__ext__delete` goes.
      expect(changes.allowedTools).toEqual(['mcp__ext__lookup', 'mcp__other__lookup']);
      expect(changes.disallowedTools).toEqual(['mcp__ext__delete', 'mcp__files__write', 'Bash']);
      const denied = unselectedToolCalls(code, selecting('lookup'), serverTools);
      expect(denied?.('mcp__ext__delete')).toBe(true);
      expect(denied?.('mcp__files__write')).toBe(true);
      // Two servers are known to define `lookup`, so the short key matches neither call.
      expect(denied?.('mcp__ext__lookup')).toBe(true);

      const single = { ...code, allowedTools: ['mcp__ext__lookup', 'mcp__ext__delete'] };
      const one = mapVariationOntoOptions(single, selecting('lookup'), undefined, undefined, serverTools);
      expect(one.allowedTools).toEqual(['mcp__ext__lookup']);
      expect(unselectedToolCalls(single, selecting('lookup'), serverTools)?.('mcp__ext__lookup')).toBe(false);
    });

    it('matches an unlisted tool of the one MCP server by its short key at call time', () => {
      const server = { tools: { type: 'stdio' as const, command: 'x' } };
      const denied = unselectedToolCalls({ allowedTools: ['Read'], mcpServers: server }, selecting('lookup'));
      expect(denied?.('mcp__tools__lookup')).toBe(false);
      expect(denied?.('mcp__tools__write')).toBe(true);
    });

    it('detects at call time a short key two servers with unknown tool lists both define', () => {
      const servers = { a: { type: 'stdio' as const, command: 'x' }, b: { type: 'stdio' as const, command: 'y' } };
      const warn = vi.fn();
      const short = unselectedToolCalls({ mcpServers: servers }, selecting('search'), [], warn);
      // Only one server has been seen with `search` so far, so the short key matches it.
      expect(short?.('mcp__a__search')).toBe(false);
      // A second server calls a tool of the same short name: the short key now matches neither.
      expect(short?.('mcp__b__search')).toBe(true);
      expect(short?.('mcp__a__search')).toBe(true);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls.every((c) => c[0] === 'ambiguous-tool\0search')).toBe(true);
      // The qualified key matches its own tool only.
      const qualified = unselectedToolCalls({ mcpServers: servers }, selecting('mcp__b__search'));
      expect(qualified?.('mcp__b__search')).toBe(false);
      expect(qualified?.('mcp__a__search')).toBe(true);
    });

    it('denies every call to a short key once a second unlisted server is seen, logging once through the copy', async () => {
      await serve(
        variation('candidate', {
          tools: {
            read: { name: 'read', type: 'function', parameters: {} },
            Grep: { name: 'Grep', type: 'function', parameters: {} },
          },
        }),
      );
      const servers = { files: { type: 'stdio' as const, command: 'x' }, db: { type: 'stdio' as const, command: 'y' } };
      const copy = await resolveClaudeAgentOptions({ mcpServers: servers }, ARGS);
      const denied = async (toolName: string) => {
        const out: unknown[] = [];
        for (const matcher of copy.hooks?.PreToolUse ?? []) {
          for (const hook of matcher.hooks) {
            out.push(
              await hook(
                {
                  session_id: 's1',
                  transcript_path: transcript,
                  cwd: '/',
                  hook_event_name: 'PreToolUse',
                  tool_name: toolName,
                  tool_input: {},
                  tool_use_id: 't1',
                } as HookInput,
                't1',
                { signal: new AbortController().signal },
              ),
            );
          }
        }
        return out.some(
          (o) =>
            (o as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision ===
            'deny',
        );
      };
      // The known limit: the first call, before a second server is seen, is allowed.
      expect(await denied('mcp__files__read')).toBe(false);
      expect(await denied('mcp__db__read')).toBe(true);
      expect(await denied('mcp__files__read')).toBe(true);
      expect(await denied('mcp__db__read')).toBe(true);
      expect(codeLogs('warn').filter((c) => String(c[0]).includes('more than one MCP server'))).toHaveLength(1);
      // A built-in's name is never ambiguous: `Grep` stays the built-in, on both servers.
      expect(await denied('Grep')).toBe(false);
      expect(await denied('mcp__files__Grep')).toBe(true);
      expect(await denied('mcp__db__Grep')).toBe(true);
      expect(codeLogs('warn').filter((c) => String(c[0]).includes('more than one MCP server'))).toHaveLength(1);
    });

    it('treats a short name a listed tool shares as ambiguous for an unlisted call on another server', () => {
      const denied = unselectedToolCalls({ allowedTools: ['mcp__a__search'] }, selecting('search'));
      expect(denied?.('mcp__b__search')).toBe(true);
    });

    it('logs an ambiguous short key once per variation key through the resolved copy', async () => {
      await serve(variation('candidate', { tools: { search: { name: 'search', type: 'function', parameters: {} } } }));
      const options: Options = { allowedTools: ['mcp__a__search', 'mcp__b__search'] };
      await resolveClaudeAgentOptions(options, ARGS);
      await resolveClaudeAgentOptions(options, ARGS);
      expect(codeLogs('warn').filter((c) => String(c[0]).includes('more than one MCP server'))).toHaveLength(1);
    });
  });

  describe('the tools of an in-process SDK MCP server', () => {
    const server = (...names: string[]) =>
      createSdkMcpServer({
        name: 'srv',
        tools: names.map((name) =>
          tool(name, name, { q: z.string() }, async () => ({ content: [{ type: 'text' as const, text: 'ok' }] })),
        ),
      });

    it('are read from the server itself, without connecting to it', () => {
      const files = server('search', 'write');
      const connect = vi.spyOn(files.instance, 'connect');
      expect(sdkServerToolNames({ files, ext: { type: 'stdio', command: 'x' } })).toEqual([
        'mcp__files__search',
        'mcp__files__write',
      ]);
      expect(connect).not.toHaveBeenCalled();
      expect(files.instance.isConnected()).toBe(false);
    });

    it('are known for key matching and denied when unselected, though the code never lists them', async () => {
      await serve(variation('candidate', { tools: { search: { name: 'search', type: 'function', parameters: {} } } }));
      const copy = await resolveClaudeAgentOptions({ mcpServers: { files: server('search', 'write') } }, ARGS);
      expect(copy.tools).toEqual(['search', 'mcp__files__search', 'Skill']);
      expect(copy.disallowedTools).toEqual(['mcp__files__write']);
      const decisions = async (toolName: string) => {
        const out: unknown[] = [];
        for (const matcher of copy.hooks?.PreToolUse ?? []) {
          for (const hook of matcher.hooks) {
            out.push(
              await hook(
                {
                  session_id: 's1',
                  transcript_path: transcript,
                  cwd: '/',
                  hook_event_name: 'PreToolUse',
                  tool_name: toolName,
                  tool_input: {},
                  tool_use_id: 't1',
                } as HookInput,
                't1',
                { signal: new AbortController().signal },
              ),
            );
          }
        }
        return out.map(
          (o) => (o as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision,
        );
      };
      expect(await decisions('mcp__files__write')).toContain('deny');
      expect(await decisions('mcp__files__search')).not.toContain('deny');
    });

    it.each([
      ['has no registry field', () => ({ type: 'sdk' as const, name: 'files', instance: {} })],
      [
        'throws when its registry is read',
        () => ({
          type: 'sdk' as const,
          name: 'files',
          instance: Object.defineProperty({}, '_registeredTools', {
            get() {
              throw new Error('changed shape');
            },
          }),
        }),
      ],
      [
        'has a registry of another shape',
        () => ({ type: 'sdk' as const, name: 'files', instance: { _registeredTools: 42 } }),
      ],
    ])('falls back to matching at call time when the server %s', async (_, make) => {
      const files = make();
      expect(() => sdkServerToolNames({ files } as never)).not.toThrow();
      expect(sdkServerToolNames({ files } as never)).toEqual([]);
      await serve(variation('candidate', { tools: { search: { name: 'search', type: 'function', parameters: {} } } }));
      const copy = await resolveClaudeAgentOptions({ mcpServers: { files } } as never, ARGS);
      const decide = async (toolName: string) => {
        const out: unknown[] = [];
        for (const matcher of copy.hooks?.PreToolUse ?? []) {
          for (const hook of matcher.hooks) {
            out.push(
              await hook(
                {
                  session_id: 's1',
                  transcript_path: transcript,
                  cwd: '/',
                  hook_event_name: 'PreToolUse',
                  tool_name: toolName,
                  tool_input: {},
                  tool_use_id: 't1',
                } as HookInput,
                't1',
                { signal: new AbortController().signal },
              ),
            );
          }
        }
        return out.map(
          (o) => (o as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision,
        );
      };
      expect(await decide('mcp__files__search')).not.toContain('deny');
      expect(await decide('mcp__files__write')).toContain('deny');
    });

    it('make a short key two servers define ambiguous, even when neither is listed', async () => {
      await serve(variation('candidate', { tools: { search: { name: 'search', type: 'function', parameters: {} } } }));
      const copy = await resolveClaudeAgentOptions({ mcpServers: { a: server('search'), b: server('search') } }, ARGS);
      expect(copy.disallowedTools).toEqual(['mcp__a__search', 'mcp__b__search']);
      expect(codeLogs('warn').filter((c) => String(c[0]).includes('more than one MCP server'))).toHaveLength(1);
    });
  });

  it('matches a permission rule in allowedTools by its tool, keeping it when the tool is selected', () => {
    const code: Options = { allowedTools: ['Bash(git status:*)', 'Read'], tools: ['Bash', 'Read'] };
    const bash = config({ tools: { Bash: { name: 'Bash', type: 'function' } } });
    const kept = mapVariationOntoOptions(code, bash, undefined);
    expect(kept.allowedTools).toEqual(['Bash(git status:*)']);
    expect(kept.tools).toEqual(['Bash']);
    expect(kept.disallowedTools).toEqual(['Read']);
    expect(unselectedToolCalls(code, bash)?.('Bash')).toBe(false);

    const read = config({ tools: { Read: { name: 'Read', type: 'function' } } });
    const dropped = mapVariationOntoOptions(code, read, undefined);
    expect(dropped.allowedTools).toEqual(['Read']);
    // The unselected tool is disallowed by its name, not by the rule that pre-approved one use of it.
    expect(dropped.disallowedTools).toEqual(['Bash']);
    expect(unselectedToolCalls(code, read)?.('Bash')).toBe(true);
  });

  it('selects none of the code tools for an empty tools map, and keeps them all for no tools', () => {
    const code: Options = { tools: ['Read', 'Bash'], allowedTools: ['mcp__tools__lookup', 'Read'] };
    const none = mapVariationOntoOptions(code, config({ tools: {} }), undefined);
    expect(none.tools).toEqual([]);
    expect(none.allowedTools).toEqual([]);
    expect(none.disallowedTools).toEqual(['mcp__tools__lookup', 'Read', 'Bash']);
    expect(unselectedToolCalls(code, config({ tools: {} }))?.('mcp__tools__lookup')).toBe(true);
    const all = mapVariationOntoOptions(code, config(), undefined);
    expect(all).not.toHaveProperty('tools');
    expect(all).not.toHaveProperty('disallowedTools');
  });

  it('keeps Skill in tools when the code enables skills, whatever the variation selects', () => {
    const selecting = config({ tools: { Read: { name: 'Read', type: 'function' } } });
    for (const code of [
      { skills: 'all' as const },
      { skills: ['review'] },
      { allowedTools: ['Read', 'Skill'] },
      { tools: ['Read', 'Skill'] },
      { skills: 'all' as const, tools: { type: 'preset' as const, preset: 'claude_code' as const } },
      // With `skills` unset, Claude Code finds skills through the settings it loads and through plugins.
      {},
      { settingSources: ['project' as const] },
      { settingSources: [], plugins: [{ type: 'local' as const, path: './my-plugin' }] },
      { tools: { type: 'preset' as const, preset: 'claude_code' as const } },
    ]) {
      const changes = mapVariationOntoOptions(code, selecting, undefined);
      expect(changes.tools).toContain('Skill');
      expect(changes.disallowedTools ?? []).not.toContain('Skill');
      expect(unselectedToolCalls(code, selecting)?.('Skill')).toBe(false);
    }
    // Skills are off only when nothing can enable them, or the code turns them off or never offers `Skill`.
    for (const code of [
      { settingSources: [] },
      { settingSources: [], plugins: [] },
      { skills: [] },
      { skills: [], plugins: [{ type: 'local' as const, path: './my-plugin' }] },
      { tools: ['Read', 'Bash'] },
    ] satisfies Options[]) {
      expect(mapVariationOntoOptions(code, selecting, undefined).tools).not.toContain('Skill');
    }
  });

  it('adds Skill to an explicit tools list that omits it, leaving allowedTools and skills as the code set them', () => {
    const selecting = config({ tools: { Read: { name: 'Read', type: 'function' } } });
    const code: Options = { skills: ['review'], tools: ['Read', 'Bash'], allowedTools: ['Read'] };
    const changes = mapVariationOntoOptions(code, selecting, undefined);
    expect(changes.tools).toEqual(['Read', 'Skill']);
    expect(changes.allowedTools).toEqual(['Read']);
    expect(changes.disallowedTools).toEqual(['Bash']);
    expect(changes).not.toHaveProperty('skills');
    const denied = unselectedToolCalls(code, selecting);
    expect(denied?.('Skill')).toBe(false);
    expect(denied?.('Bash')).toBe(true);
    expect(code.tools).toEqual(['Read', 'Bash']);
  });

  it('adds Skill to tools when the code leaves tools unset, never disallowing or denying it', async () => {
    await serve(variation('candidate', { tools: { Read: { name: 'Read', type: 'function', parameters: {} } } }));
    const code: Options = { skills: 'all', allowedTools: ['Read', 'Bash'] };
    const copy = await resolveClaudeAgentOptions(code, ARGS);
    expect(copy.tools).toEqual(['Read', 'Skill']);
    expect(copy.allowedTools).toEqual(['Read']);
    expect(copy.disallowedTools).toEqual(['Bash']);
    expect(copy.skills).toBe('all');
    const decisions: unknown[] = [];
    for (const matcher of copy.hooks?.PreToolUse ?? []) {
      for (const hook of matcher.hooks) {
        decisions.push(
          await hook(
            {
              session_id: 's1',
              transcript_path: transcript,
              cwd: '/',
              hook_event_name: 'PreToolUse',
              tool_name: 'Skill',
              tool_input: {},
              tool_use_id: 't1',
            } as HookInput,
            't1',
            { signal: new AbortController().signal },
          ),
        );
      }
    }
    expect(
      decisions.map(
        (o) => (o as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision,
      ),
    ).not.toContain('deny');
  });

  it('adds no disallowedTools when the variation selects every code tool', () => {
    const changes = mapVariationOntoOptions(
      { allowedTools: ['Read'] },
      config({ tools: { Read: { name: 'Read', type: 'function' } } }),
      undefined,
    );
    expect(changes).not.toHaveProperty('disallowedTools');
  });

  it('leaves the code allowedTools unchanged when the variation has no tools', () => {
    const changes = mapVariationOntoOptions({ allowedTools: ['Read'], tools: ['Read'] }, config(), undefined);
    expect(changes).not.toHaveProperty('allowedTools');
    expect(changes).not.toHaveProperty('tools');
    expect(changes).not.toHaveProperty('disallowedTools');
  });

  it('accepts Bedrock and refuses other providers', () => {
    expect(() => mapVariationOntoOptions({}, config({ provider: { name: 'Bedrock' } }), 'x')).not.toThrow();
    expect(() => mapVariationOntoOptions({}, config({ provider: { name: 'OpenAI' } }), 'x')).toThrow(/not reachable/);
  });
});

describe('readTurns', () => {
  it('reads nothing from a missing transcript', async () => {
    expect(await readTurns(join(dir, 'missing.jsonl'), 0)).toEqual([]);
  });
});

describe('ownership of the linked variation (_ldMeta.managedInCode)', () => {
  const linkedWith = (managedInCode: unknown, overrides: Record<string, unknown> = {}) => {
    const value = variation('code', { instructions: 'LaunchDarkly content.', ...overrides });
    return { ...value, _ldMeta: { ...value._ldMeta, managedInCode } };
  };

  it.each([
    ['true', true],
    ['the string "false"', 'false'],
    ['0', 0],
    ['null', null],
  ])('runs the code content when managedInCode is %s', async (_, managedInCode) => {
    await serve(linkedWith(managedInCode));
    expect((await resolveClaudeAgentOptions(codeOptions(), ARGS)).systemPrompt).toBe(CODE_PROMPT);
  });

  it('maps LaunchDarkly content onto a copy, tracked under the linked variation, when managedInCode is false', async () => {
    await serve(linkedWith(false));
    const options = codeOptions();
    const copy = await resolveClaudeAgentOptions(options, ARGS);
    expect(copy.systemPrompt).toBe('LaunchDarkly content.');
    expect(options.systemPrompt).toBe(CODE_PROMPT);
    await oneToolRun(copy);
    expect(events(client).find(([n]) => n === '$ld:ai:generation:success')?.[1]).toMatchObject({
      variationKey: 'code',
      version: 4,
    });
    expect(roots()[0].attributes['launchdarkly.code.drift']).toBeUndefined();
  });

  it('returns the code options, untracked, when LaunchDarkly content cannot run on them', async () => {
    await serve(linkedWith(false, { provider: { name: 'OpenAI' } }));
    const options = codeOptions();
    expect(await resolveClaudeAgentOptions(options, ARGS)).toBe(options);
    expect(codeLogs('warn')).toHaveLength(1);
  });

  it('reads ownership on every evaluation: a flip between two calls takes effect on the next', async () => {
    const values: Record<string, unknown> = { 'agent-key': linkedWith(true) };
    client = makeClient(values);
    await initClient(client);
    expect((await resolveClaudeAgentOptions(codeOptions(), ARGS)).systemPrompt).toBe(CODE_PROMPT);
    values['agent-key'] = linkedWith(false);
    expect((await resolveClaudeAgentOptions(codeOptions(), ARGS)).systemPrompt).toBe('LaunchDarkly content.');
  });

  it('treats a non-linked variation with managedInCode true as another variation', async () => {
    const value = variation('candidate');
    await serve({ ...value, _ldMeta: { ...value._ldMeta, managedInCode: true } });
    expect((await resolveClaudeAgentOptions(codeOptions(), ARGS)).systemPrompt).toBe('Served prompt for u1.');
  });
});

describe('failures of the client or the SDK', () => {
  it('returns the code options, untracked, for a client whose every method throws', async () => {
    await initClient(throwingClient());
    const options = codeOptions();
    expect(await resolveClaudeAgentOptions(options, ARGS)).toBe(options);
  });

  it('returns the code options and logs once when the SDK fails while mapping them', async () => {
    await serve(variation('candidate'));
    const options = codeOptions();
    // A getter that throws stands in for any failure while the copy is built.
    Object.defineProperty(options, 'hooks', {
      enumerable: true,
      get() {
        throw new Error('unreadable');
      },
    });
    expect(await resolveClaudeAgentOptions(options, ARGS)).toBe(options);
    expect(await resolveClaudeAgentOptions(options, ARGS)).toBe(options);
    expect(codeLogs('error').filter((c) => String(c[0]).includes('the SDK failed to apply it'))).toHaveLength(1);
    expect(names(client)).toEqual([]);
  });
});
