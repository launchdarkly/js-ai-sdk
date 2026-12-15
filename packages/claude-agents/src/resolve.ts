import { readFile, stat } from 'node:fs/promises';
import type { HookCallbackMatcher, HookEvent, HookInput, Options } from '@anthropic-ai/claude-agent-sdk';
import {
  type AiConfigRep,
  addCachedTokensToInput,
  type ResolveOptions,
  reportUsage,
  resolveCodeDefinedInternal,
  setConversationIdIfAbsent,
  setModelIdentityAttributes,
  setOutputContentAttributes,
  setToolCallContentAttributes,
  setUsageSpanAttributes,
} from '@launchdarkly/ai-server';
import { type Span, SpanStatusCode, trace } from '@opentelemetry/api';
import { createClaudeAgentsHandlerInternal, failSpan, toSpanParts } from './handler.js';
import { buildModelParameterQueryOptions, MAX_OUTPUT_TOKENS_ENV, requestModel } from './model-parameters.js';
import { LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION } from './version.js';

const TRACER_NAME = '@launchdarkly/ai-claude-agents';

/** Thrown when a variation cannot run on the code's options. Its message is the reason. */
class CannotRunError extends Error {
  override name = 'CannotRunError';
}

/** The LaunchDarkly tool key of a tool name the CLI reports: `mcp__server__tool` is `tool`. */
const toolKey = (name: string): string => {
  const parts = name.split('__');
  return name.startsWith('mcp__') && parts.length >= 3 ? parts.slice(2).join('__') : name;
};

/**
 * The one mapping of an AI Config variation onto a copy of code-defined Claude Agent SDK options:
 * the system prompt, model, the model parameters the handler forwards, and the tool selection.
 * Everything else the code set stays. Throws {@link CannotRunError} for a provider the Claude
 * Agent SDK cannot reach.
 */
export function mapVariationOntoOptions(
  options: Options,
  config: AiConfigRep,
  instructions: string | undefined,
  warnOnce: (id: string, message: string) => void = () => {},
  serverTools: string[] = [],
): Partial<Options> {
  const provider = (config.provider?.name ?? '').toLowerCase();
  if (provider !== 'anthropic' && provider !== 'bedrock') {
    throw new CannotRunError(`provider ${config.provider?.name} is not reachable from the Claude Agent SDK`);
  }
  const changes: Partial<Options> = {};
  if (instructions !== undefined) {
    const code = options.systemPrompt;
    // A preset keeps Claude Code's own prompt; the variation's text is appended to it.
    changes.systemPrompt =
      code && typeof code === 'object' && !Array.isArray(code) && code.type === 'preset'
        ? { ...code, append: instructions }
        : instructions;
  }
  if (config.model?.name) changes.model = requestModel(config);

  const { thinking, env, ...parameters } = buildModelParameterQueryOptions(config.model?.parameters);
  Object.assign(changes, parameters);
  const variationSetsThinking = config.model?.parameters
    ? ['thinking', 'max_thinking_tokens', 'maxThinkingTokens'].some((k) => k in (config.model.parameters ?? {}))
    : false;
  // The handler turns thinking off when a config leaves it unset; on the code's options, the code's own stays.
  if (variationSetsThinking || options.thinking === undefined) changes.thinking = thinking;
  if (env) {
    changes.env = options.env ? { ...options.env, [MAX_OUTPUT_TOKENS_ENV]: env[MAX_OUTPUT_TOKENS_ENV] } : env;
  }

  const selection = toolSelection(options, config, warnOnce, serverTools);
  if (selection) {
    // `allowedTools` only pre-approves a tool and does not take it out of the model's context, so a
    // code tool the variation does not select also goes into `disallowedTools`, which removes it,
    // and out of a `tools` list.
    const { selected, unselected } = selection;
    if (options.allowedTools) changes.allowedTools = options.allowedTools.filter(selected);
    if (Array.isArray(options.tools)) changes.tools = options.tools.filter(selected);
    else {
      // No list (unset, or a preset): Claude Code would offer its default built-in tools, which the
      // selection could not otherwise remove. `tools` becomes every selected name: each key, since
      // the code had its built-ins by default, and the qualified MCP names the keys matched. A key
      // can name both a built-in and an MCP tool (`Read` and `mcp__files__Read`), and Claude Code
      // ignores a name in `tools` that is not one of its built-ins, so none is left out. MCP tools
      // come from the code's MCP servers, which are kept.
      changes.tools = [...selection.names];
    }
    if (unselected.length > 0) {
      const disallowed = options.disallowedTools ?? [];
      changes.disallowedTools = [...disallowed, ...unselected.filter((name) => !disallowed.includes(name))];
    }
  }
  return changes;
}

/** How long reading an in-process SDK MCP server's tool list may take before it is skipped. */
const SERVER_TOOLS_TIMEOUT_MS = 1000;

type JsonRpc = { jsonrpc: '2.0'; id?: number; method?: string; params?: unknown; result?: unknown };

/**
 * The qualified names (`mcp__<server>__<tool>`) of the tools the code's in-process SDK MCP servers
 * (`createSdkMcpServer`) define, read from the servers themselves over the MCP protocol, with an
 * in-memory transport, so a tool the code never lists is still known for key matching and denied
 * when unselected. A server already connected (one a running `query()` uses) is skipped, as is
 * one that does not answer in time. Other server kinds expose no tool list before `query()`.
 */
export async function sdkServerToolNames(servers: Options['mcpServers']): Promise<string[]> {
  const names: string[] = [];
  for (const [server, config] of Object.entries(servers ?? {})) {
    const instance = (config as { type?: string; instance?: unknown }).instance as
      | { connect?: (transport: unknown) => Promise<void>; close?: () => Promise<void>; isConnected?: () => boolean }
      | undefined;
    if ((config as { type?: string }).type !== 'sdk' || typeof instance?.connect !== 'function') continue;
    if (instance.isConnected?.()) continue;
    try {
      for (const tool of await listServerTools(instance)) names.push(`mcp__${server}__${tool}`);
    } catch {
      // A server that cannot be read is treated as one whose tools are not listed.
    }
  }
  return names;
}

async function listServerTools(instance: {
  connect?: (transport: unknown) => Promise<void>;
  close?: () => Promise<void>;
}): Promise<string[]> {
  const pending = new Map<number, (message: JsonRpc) => void>();
  const transport: {
    onmessage?: (message: JsonRpc) => void;
    onclose?: () => void;
    onerror?: (error: unknown) => void;
    start: () => Promise<void>;
    send: (message: JsonRpc) => Promise<void>;
    close: () => Promise<void>;
  } = {
    start: async () => {},
    send: async (message) => {
      if (message.id !== undefined && message.method === undefined) pending.get(message.id)?.(message);
    },
    close: async () => {
      transport.onclose?.();
    },
  };
  let nextId = 1;
  const request = (method: string, params: unknown) =>
    new Promise<JsonRpc>((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      transport.onmessage?.({ jsonrpc: '2.0', id, method, params });
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('the server did not answer')), SERVER_TOOLS_TIMEOUT_MS);
    (timer as { unref?: () => void }).unref?.();
  });
  await instance.connect?.(transport);
  try {
    const listed = await Promise.race([
      (async () => {
        await request('initialize', {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: '@launchdarkly/ai-claude-agents', version: LD_AI_PACKAGE_VERSION },
        });
        transport.onmessage?.({ jsonrpc: '2.0', method: 'notifications/initialized' });
        return request('tools/list', {});
      })(),
      deadline,
    ]);
    const tools = (listed.result as { tools?: Array<{ name?: unknown }> } | undefined)?.tools ?? [];
    return tools.map((tool) => tool.name).filter((name): name is string => typeof name === 'string');
  } finally {
    clearTimeout(timer);
    await instance.close?.();
  }
}

/** The reason a call to a tool the served variation does not select is denied with. */
export const UNSELECTED_TOOL_REASON = 'This tool is not enabled for this configuration.';

/** The selection a variation with `tools` makes among the code's tools. */
type ToolSelection = {
  /** Whether the variation selects `name`, a tool name as Claude Code reports it. */
  selected: (name: string) => boolean;
  /** The code tools (from `allowedTools` and a `tools` list) the variation does not select. */
  unselected: string[];
  /** The selected names for `tools`: each key, the qualified MCP names they matched, and `Skill`. */
  names: Set<string>;
};

/**
 * Matches a variation's tool keys against the code's tools. A key matches a tool by its own name.
 * For a custom tool on one of the code's MCP servers, which Claude names `mcp__<server>__<tool>`,
 * the short `<tool>` key matches it and is translated to the qualified name. When two of the
 * code's servers define the same short name, only the qualified key matches: the short key
 * matches neither, and is logged once per variation key. When the code enables skills, `Skill`
 * stays selected whatever the variation selects. `undefined` when the variation selects nothing.
 */
function toolSelection(
  options: Options,
  config: AiConfigRep,
  warnOnce: (id: string, message: string) => void = () => {},
  serverTools: string[] = [],
): ToolSelection | undefined {
  if (!config.tools) return undefined;
  const keys = Object.keys(config.tools);
  const listed = Array.isArray(options.tools) ? options.tools : [];
  // The code's tools: the names it lists, and the qualified names its in-process SDK MCP servers
  // report (see `sdkServerToolNames`), so a tool it never lists is still known.
  const codeNames = [...new Set([...(options.allowedTools ?? []), ...listed, ...serverTools])];
  const qualifiedByShort = new Map<string, string[]>();
  for (const name of codeNames) {
    if (!name.startsWith('mcp__') || toolKey(name) === name) continue;
    const short = toolKey(name);
    qualifiedByShort.set(short, [...(qualifiedByShort.get(short) ?? []), name]);
  }
  const names = new Set<string>();
  for (const key of keys) {
    names.add(key);
    const qualified = qualifiedByShort.get(key) ?? [];
    if (qualified.length === 1) names.add(qualified[0]);
    else if (qualified.length > 1) {
      warnOnce(
        `ambiguous-tool\0${key}`,
        `The variation's tool "${key}" names a tool on more than one MCP server (${qualified.join(', ')}). It matches none of them; use the qualified name.`,
      );
    }
  }
  const skills = options.skills;
  const skillsOn = skills === 'all' || (Array.isArray(skills) && skills.length > 0) || codeNames.includes('Skill');
  if (skillsOn) names.add('Skill');
  const ambiguous = new Set(
    [...qualifiedByShort].filter(([, qualified]) => qualified.length > 1).map(([short]) => short),
  );
  // With one MCP server at most, no other server can define the same short name.
  const oneServer = Object.keys(options.mcpServers ?? {}).length <= 1;
  const selected = (name: string) => {
    if (names.has(name)) return true;
    // An MCP tool the code did not list (one of an in-process server's tools, say) matches its
    // short key only when that cannot be ambiguous: the code has one MCP server, and lists no
    // tool of that short name on another. With more servers, the SDK cannot see their tool lists,
    // so an unlisted tool matches only its qualified key.
    if (!name.startsWith('mcp__') || codeNames.includes(name)) return false;
    const short = toolKey(name);
    return oneServer && keys.includes(short) && !ambiguous.has(short);
  };
  return { selected, unselected: codeNames.filter((name) => !selected(name)), names };
}

/**
 * Which tool calls to deny when the served variation selects among the code's tools: a code tool
 * it does not select (from `allowedTools` and a `tools` list), and any MCP tool it does not select.
 * `disallowedTools` removes built-in and stdio MCP tools from the model's request, but the bundled
 * CLI still offers a tool of an in-process SDK MCP server (`createSdkMcpServer`), so its calls are
 * denied instead. `undefined` when the variation selects nothing.
 */
export function unselectedToolCalls(
  options: Options,
  config: AiConfigRep,
  serverTools: string[] = [],
): ((toolName: string) => boolean) | undefined {
  const selection = toolSelection(options, config, undefined, serverTools);
  if (!selection) return undefined;
  const unselected = new Set(selection.unselected);
  return (name) => unselected.has(name) || (name.startsWith('mcp__') && !selection.selected(name));
}

type Resolution = Awaited<ReturnType<typeof resolveCodeDefinedInternal>>;
type Run = ReturnType<Resolution['startRun']>;
type RunEntry = {
  run: Run;
  /** The transcript's size when the run started: its own entries come after it. */
  transcriptOffset: number;
  transcriptPath: string;
  /** The tool calls that have settled, by tool use id, for the max-turns check. */
  settledTools: Set<string>;
  /** Counts max-turns checks, so only the latest keeps polling. */
  maxTurnsCheck: number;
  toolSpans: Map<string, { span: Span; settle: (outcome: { result?: unknown; error?: unknown }) => void }>;
};

/** How long the max-turns check waits for the transcript to catch up with the hooks. */
const MAX_TURNS_POLL_MS = 2000;

/**
 * How long the max-turns condition must hold, with the transcript unchanged and no tool call
 * started, before the run is ended. The CLI writes one transcript entry per content block, so a
 * response can be partly written while its next sequential tool call has yet to start.
 */
const MAX_TURNS_SETTLE_MS = 250;

/** The text Claude Code writes to the transcript when the user interrupts a turn. */
const INTERRUPT_MARKER = '[Request interrupted by user';

/**
 * Resolves Claude Agent SDK `query()` options the app keeps in code against its AI Config for this
 * request, and returns the options to pass to the app's own `query()`.
 *
 * - When LaunchDarkly serves `linkedVariation`, the returned options are a copy with the code's own
 *   content, unchanged.
 * - When it serves another variation, the copy has that variation's system prompt (appended to a
 *   `preset`), model, model parameters and tool selection (`allowedTools` and a `tools` list
 *   filtered to its tools, and every code tool it does not select added to `disallowedTools`).
 * - When the config is off, missing or unreachable, or the variation's provider is not Anthropic or
 *   Bedrock, the code's own options are returned, untracked, and the condition is logged once.
 *
 * The copy's `hooks` gain LaunchDarkly's matchers after the code's own, which track each run (one
 * prompt to its `Stop`) as `config().invoke()` does, with the variation's judges and shadows in the
 * background. Per-turn usage and `chat` spans are read from the session transcript at `Stop`. The
 * original is never changed.
 *
 * A failed run is reported at once with `$ld:ai:generation:error`, the token events for the turns
 * it completed, and an ERROR `invoke_agent` span:
 * a `StopFailure`, typed by its error category (`rate_limit`, ...); reaching `maxTurns`
 * (`error_max_turns`); an abort through the options' `abortController`, or an interrupt followed by
 * another prompt on the session (`cancelled`). A run that reports nothing more is ended as
 * `run_unfinished` when the options are released, after `runTimeoutSeconds`, on `shutdown()`, or
 * before the process exits.
 *
 * @example
 * ```ts
 * const resolved = await resolveClaudeAgentOptions(options, { key: 'coding-agent', context, linkedVariation: 'code' });
 * for await (const message of query({ prompt, options: resolved })) { ... }
 * ```
 */
export async function resolveClaudeAgentOptions(options: Options, args: ResolveOptions): Promise<Options> {
  reportUsage('claude-agents.resolveClaudeAgentOptions', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  const code = options.systemPrompt;
  const resolution = await resolveCodeDefinedInternal({
    options: args,
    tracerName: TRACER_NAME,
    providerName: (config) => ((config.provider?.name ?? '').toLowerCase() === 'bedrock' ? 'aws.bedrock' : 'anthropic'),
    ownHandler: createClaudeAgentsHandlerInternal({ captureContent: args.captureContent }),
    codePrompt:
      typeof code === 'string'
        ? code
        : Array.isArray(code)
          ? code.join('\n')
          : code?.type === 'preset'
            ? (code.append ?? '')
            : undefined,
    codeModel: options.model,
  });
  if (resolution.source === 'fallback' || !resolution.config) return options;

  try {
    let changes: Partial<Options> = {};
    let denied: ((toolName: string) => boolean) | undefined;
    if (resolution.source === 'variation') {
      try {
        const serverTools = resolution.config.tools ? await sdkServerToolNames(options.mcpServers) : [];
        changes = mapVariationOntoOptions(
          options,
          resolution.config,
          resolution.instructions(),
          resolution.warnOnce,
          serverTools,
        );
        denied = unselectedToolCalls(options, resolution.config, serverTools);
      } catch (err) {
        if (err instanceof CannotRunError) {
          resolution.cannotRun(err.message);
          return options;
        }
        throw err;
      }
    }
    const copy: Options = { ...options, ...changes };
    copy.hooks = withTrackingHooks(options.hooks, resolution, copy, denied);
    resolution.watch(copy);
    return copy;
  } catch (err) {
    resolution.failed(err);
    return options;
  }
}

/** The code's hooks with LaunchDarkly's matchers appended to each event's list. Never replaces the code's. */
function withTrackingHooks(
  codeHooks: Options['hooks'],
  resolution: Resolution,
  copy: Options,
  denied?: (toolName: string) => boolean,
): NonNullable<Options['hooks']> {
  const runs = new Map<string, RunEntry>();
  const captureContent = resolution.captureContent;
  const modelName = () => copy.model ?? resolution.config?.model.name ?? '';

  /**
   * Ends a run that will get no end hook, with the turns it has in the transcript. Claude Code fires
   * no Stop or StopFailure when a run hits `maxTurns`, is interrupted or aborted, or fails during
   * execution, so these are reported from what the SDK can observe instead.
   */
  const failRun = async (sessionId: string, entry: RunEntry, error: Error, type: string) => {
    if (runs.get(sessionId) !== entry) return;
    runs.delete(sessionId);
    const turns = await readTurns(entry.transcriptPath, entry.transcriptOffset);
    emitChatSpans(entry.run, turns, modelName(), captureContent);
    const cancelled = type === 'cancelled';
    for (const { span, settle } of entry.toolSpans.values()) {
      failSpan(span, error, undefined, cancelled ? 'cancelled' : 'tool_error');
      settle({ error });
    }
    entry.toolSpans.clear();
    entry.run.fail(error, { type, cancelled });
  };

  // An abort through the app's own controller ends every open run of these options at once.
  const signal = copy.abortController?.signal;
  if (signal && typeof signal.addEventListener === 'function') {
    const onAbort = () => {
      for (const [sessionId, entry] of [...runs]) {
        void failRun(sessionId, entry, new Error('The query was aborted.'), 'cancelled').catch(() => {});
      }
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  /**
   * The CLI ends a run with `error_max_turns`, and no hook, once the tool calls of its
   * `maxTurns`-th model response have all run. Checked after each tool call settles: when the
   * transcript holds `maxTurns` responses and every tool call of the last one has settled, the run
   * is over. The CLI writes the transcript a little behind its hooks, so the check is repeated for
   * up to {@link MAX_TURNS_POLL_MS} while the run stays open and no tool call starts, and the
   * condition must hold unchanged for {@link MAX_TURNS_SETTLE_MS} before the run is ended.
   */
  const checkMaxTurns = async (sessionId: string, entry: RunEntry) => {
    const maxTurns = copy.maxTurns;
    if (typeof maxTurns !== 'number' || maxTurns <= 0) return;
    const deadline = Date.now() + MAX_TURNS_POLL_MS;
    const check = entry.maxTurnsCheck + 1;
    entry.maxTurnsCheck = check;
    // When the condition was first seen, and what the transcript held then.
    let metSince: number | undefined;
    let metKey = '';
    // Stops when the run ends, a tool call starts, or a later check takes over.
    while (runs.get(sessionId) === entry && entry.toolSpans.size === 0 && entry.maxTurnsCheck === check) {
      const turns = await readTurns(entry.transcriptPath, entry.transcriptOffset);
      const toolIds = (turns.at(-1)?.content ?? [])
        .map((block) => block as { type?: unknown; id?: unknown })
        .filter((block) => block.type === 'tool_use' && typeof block.id === 'string')
        .map((block) => block.id as string);
      const met = turns.length >= maxTurns && toolIds.length > 0 && toolIds.every((id) => entry.settledTools.has(id));
      const key = `${turns.length}\0${toolIds.join('\0')}`;
      if (!met) metSince = undefined;
      else if (metSince === undefined || key !== metKey) {
        metSince = Date.now();
        metKey = key;
      } else if (Date.now() - metSince >= MAX_TURNS_SETTLE_MS) {
        if (runs.get(sessionId) !== entry || entry.toolSpans.size > 0) return;
        await failRun(
          sessionId,
          entry,
          new Error(`Reached the maximum number of turns (${maxTurns}).`),
          'error_max_turns',
        );
        return;
      }
      if (Date.now() >= deadline + (met ? MAX_TURNS_SETTLE_MS : 0)) return;
      await new Promise((resolve) => setTimeout(resolve, 50).unref?.());
    }
  };

  const guarded =
    (what: string, fn: (input: HookInput) => void | Promise<void>) =>
    async (input: HookInput): Promise<{ continue: true }> => {
      try {
        await fn(input);
      } catch (err) {
        // biome-ignore lint/suspicious/noConsole: tracking never fails the run; say what failed
        console.warn(`[LaunchDarkly] Tracking a code-defined Claude run failed (${what}).`, err);
      }
      return { continue: true };
    };

  const ours: Partial<Record<HookEvent, HookCallbackMatcher[]>> = {
    UserPromptSubmit: [
      {
        hooks: [
          guarded('UserPromptSubmit', async (input) => {
            if (input.hook_event_name !== 'UserPromptSubmit') return;
            const previous = runs.get(input.session_id);
            if (previous) {
              // A new prompt on a session whose last run never reported an end: that run is over.
              // The offset is a byte count, so the bytes are sliced before they are decoded.
              const transcript = await readFile(previous.transcriptPath).catch(() => Buffer.alloc(0));
              const interrupted = transcript
                .subarray(previous.transcriptOffset)
                .toString('utf8')
                .includes(INTERRUPT_MARKER);
              await failRun(
                input.session_id,
                previous,
                new Error(interrupted ? 'The run was interrupted.' : 'The run ended with no Stop or StopFailure.'),
                interrupted ? 'cancelled' : 'run_unfinished',
              );
            }
            const transcriptOffset = await stat(input.transcript_path).then(
              (s) => s.size,
              () => 0,
            );
            const run = resolution.startRun({
              userInput: input.prompt,
              systemInstructions: typeof copy.systemPrompt === 'string' ? copy.systemPrompt : undefined,
            });
            const entry: RunEntry = {
              run,
              transcriptOffset,
              transcriptPath: input.transcript_path,
              settledTools: new Set(),
              maxTurnsCheck: 0,
              toolSpans: new Map(),
            };
            // Ended by the fallback (timeout, release, shutdown(), beforeExit): the turns it completed
            // are read from the transcript first, so their tokens are tracked too. The core bounds the wait.
            run.onUnfinished(async (error, type) => {
              if (runs.get(input.session_id) !== entry) return;
              runs.delete(input.session_id);
              for (const { span, settle } of entry.toolSpans.values()) {
                failSpan(span, error, undefined, type === 'cancelled' ? 'cancelled' : 'tool_error');
                settle({ error });
              }
              entry.toolSpans.clear();
              const turns = await readTurns(entry.transcriptPath, entry.transcriptOffset);
              emitChatSpans(entry.run, turns, modelName(), captureContent);
            });
            runs.set(input.session_id, entry);
          }),
        ],
      },
    ],
    PreToolUse: [
      {
        hooks: [
          guarded('PreToolUse', (input) => {
            if (input.hook_event_name !== 'PreToolUse') return;
            const entry = runs.get(input.session_id);
            if (!entry) return;
            // A denied call never runs, so it gets no tool span.
            if (denied?.(input.tool_name)) return;
            const name = toolKey(input.tool_name);
            const span = trace.getTracer(TRACER_NAME).startSpan(`execute_tool ${name}`, undefined, entry.run.context);
            span.setAttribute('gen_ai.operation.name', 'execute_tool');
            span.setAttribute('gen_ai.tool.name', name);
            span.setAttribute('gen_ai.tool.call.id', input.tool_use_id);
            setConversationIdIfAbsent(span, input.session_id);
            setToolCallContentAttributes(span, captureContent, { arguments: input.tool_input });
            entry.toolSpans.set(input.tool_use_id, {
              span,
              settle: entry.run.toolCall(toolKey(input.tool_name), input.tool_input),
            });
          }),
        ],
      },
    ],
    PostToolUse: [
      {
        hooks: [
          guarded('PostToolUse', (input) => {
            if (input.hook_event_name !== 'PostToolUse') return;
            const entry = runs.get(input.session_id);
            const open = entry?.toolSpans.get(input.tool_use_id);
            if (!entry || !open) return;
            entry.toolSpans.delete(input.tool_use_id);
            entry.run.touch();
            setToolCallContentAttributes(open.span, captureContent, { result: input.tool_response });
            open.span.setStatus({ code: SpanStatusCode.OK });
            open.span.end();
            open.settle({ result: input.tool_response });
            entry.settledTools.add(input.tool_use_id);
            void checkMaxTurns(input.session_id, entry).catch(() => {});
          }),
        ],
      },
    ],
    PostToolUseFailure: [
      {
        hooks: [
          guarded('PostToolUseFailure', (input) => {
            if (input.hook_event_name !== 'PostToolUseFailure') return;
            const entry = runs.get(input.session_id);
            const open = entry?.toolSpans.get(input.tool_use_id);
            if (!entry || !open) return;
            entry.toolSpans.delete(input.tool_use_id);
            entry.run.touch();
            failSpan(open.span, input.error, undefined, 'tool_error');
            open.settle({ error: input.error });
            entry.settledTools.add(input.tool_use_id);
            void checkMaxTurns(input.session_id, entry).catch(() => {});
          }),
        ],
      },
    ],
    Stop: [
      {
        hooks: [
          guarded('Stop', async (input) => {
            if (input.hook_event_name !== 'Stop') return;
            const entry = runs.get(input.session_id);
            if (!entry) return;
            runs.delete(input.session_id);
            const turns = await readTurns(input.transcript_path, entry.transcriptOffset);
            emitChatSpans(entry.run, turns, modelName(), captureContent);
            entry.run.succeed(input.last_assistant_message ?? turns.at(-1)?.text ?? '');
          }),
        ],
      },
    ],
    StopFailure: [
      {
        hooks: [
          guarded('StopFailure', async (input) => {
            if (input.hook_event_name !== 'StopFailure') return;
            const entry = runs.get(input.session_id);
            if (!entry) return;
            runs.delete(input.session_id);
            const turns = await readTurns(input.transcript_path, entry.transcriptOffset);
            emitChatSpans(entry.run, turns, modelName(), captureContent);
            for (const { span } of entry.toolSpans.values()) {
              failSpan(span, new Error(String(input.error)), undefined, 'tool_error');
            }
            // `error` is Claude Code's API error category (`rate_limit`, `authentication_failed`, ...).
            entry.run.fail(
              new Error(input.error_details ? `${input.error}: ${input.error_details}` : String(input.error)),
              { type: String(input.error || 'unknown') },
            );
          }),
        ],
      },
    ],
  };

  if (denied) {
    // Appended after the code's own PreToolUse hooks, which still run. A deny only ever adds a
    // denial: it never allows a call, so a call the code's hooks deny stays denied.
    ours.PreToolUse = ours.PreToolUse ?? [];
    ours.PreToolUse.push({
      hooks: [
        async (input) => {
          if (input.hook_event_name !== 'PreToolUse' || !denied(input.tool_name)) return { continue: true };
          // Claude Code may send no follow-up hook for a blocked call, so it is finished now: a
          // denied call on the last allowed turn must not keep the run from ending at maxTurns.
          const entry = runs.get(input.session_id);
          if (entry) {
            entry.settledTools.add(input.tool_use_id);
            void checkMaxTurns(input.session_id, entry).catch(() => {});
          }
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: UNSELECTED_TOOL_REASON,
            },
          };
        },
      ],
    });
  }

  const merged: Partial<Record<HookEvent, HookCallbackMatcher[]>> = { ...codeHooks };
  for (const [event, matchers] of Object.entries(ours) as Array<[HookEvent, HookCallbackMatcher[]]>) {
    merged[event] = [...(codeHooks?.[event] ?? []), ...matchers];
  }
  return merged;
}

/** One model response, read from the session transcript. */
type Turn = {
  model: string;
  usage: Record<string, unknown>;
  content: unknown[];
  text: string;
  startedAt?: number;
  endedAt?: number;
};

/**
 * The run's model responses, from the transcript entries written after `offset`. The CLI writes one
 * entry per content block, sharing the response's `message.id` and `usage`, so entries are grouped
 * by it and usage is read once. Responses the CLI wrote itself (`<synthetic>`) are skipped. The
 * transcript format is the CLI's, not a documented contract: anything unreadable yields no turns.
 */
export async function readTurns(path: string, offset: number): Promise<Turn[]> {
  let text: string;
  try {
    const buffer = await readFile(path);
    text = buffer.subarray(Math.min(offset, buffer.length)).toString('utf8');
  } catch {
    return [];
  }
  const turns = new Map<string, Turn>();
  let previous: number | undefined;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const at = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN;
    const message = entry.message as Record<string, unknown> | undefined;
    if (entry.type !== 'assistant' || !message || message.model === '<synthetic>') {
      if (Number.isFinite(at)) previous = at;
      continue;
    }
    const id = String(message.id ?? entry.requestId ?? entry.uuid ?? turns.size);
    const content = Array.isArray(message.content) ? (message.content as unknown[]) : [];
    const blockText = content
      .map((block) => block as { type?: string; text?: unknown })
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text as string)
      .join('');
    const existing = turns.get(id);
    if (existing) {
      existing.content.push(...content);
      existing.text += blockText;
      continue;
    }
    turns.set(id, {
      model: String(message.model ?? ''),
      usage: (message.usage as Record<string, unknown>) ?? {},
      content: [...content],
      text: blockText,
      startedAt: previous,
      endedAt: Number.isFinite(at) ? at : undefined,
    });
    if (Number.isFinite(at)) previous = at;
  }
  return [...turns.values()];
}

function emitChatSpans(run: Run, turns: Turn[], fallbackModel: string, captureContent: boolean): void {
  for (const turn of turns) {
    const usage = addCachedTokensToInput(turn.usage);
    run.addUsage(usage);
    const model = turn.model || fallbackModel;
    const span = trace
      .getTracer(TRACER_NAME)
      .startSpan(
        `chat ${model}`,
        turn.startedAt !== undefined ? { startTime: turn.startedAt } : undefined,
        run.context,
      );
    span.setAttribute('gen_ai.operation.name', 'chat');
    setModelIdentityAttributes(span, 'anthropic', model);
    span.setAttribute('gen_ai.response.model', model);
    setUsageSpanAttributes(span, usage);
    setOutputContentAttributes(span, captureContent, [{ role: 'assistant', parts: toSpanParts(turn.content) }]);
    span.setStatus({ code: SpanStatusCode.OK });
    span.end(turn.endedAt);
  }
}
