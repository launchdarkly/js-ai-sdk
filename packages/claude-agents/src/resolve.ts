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

/** The server of a qualified MCP tool name: `mcp__server__tool` is on `server`. */
const serverOf = (name: string): string => name.split('__')[1] ?? '';

/** Whether `name` is a qualified MCP tool name, `mcp__<server>__<tool>`. */
const isQualified = (name: string): boolean => name.startsWith('mcp__') && toolKey(name) !== name;

/**
 * Claude Code's built-in tool names, which a variation tool key names by its own name. A key that
 * is one of these, or a non-MCP name the code lists, selects that tool only, never an MCP tool
 * whose short name it shares. Claude Code ignores a name in `tools` it has no tool for, so a name
 * here that a version lacks is harmless.
 */
const BUILT_IN_TOOLS = new Set([
  'Agent',
  'AskUserQuestion',
  'Bash',
  'BashOutput',
  'CronCreate',
  'CronDelete',
  'CronList',
  'Edit',
  'EnterPlanMode',
  'EnterWorktree',
  'ExitPlanMode',
  'ExitWorktree',
  'Glob',
  'Grep',
  'KillBash',
  'KillShell',
  'LS',
  'ListMcpResourcesTool',
  'LSP',
  'Monitor',
  'MultiEdit',
  'NotebookEdit',
  'NotebookRead',
  'Read',
  'ReadMcpResourceTool',
  'Skill',
  'SlashCommand',
  'Task',
  'TaskCreate',
  'TaskGet',
  'TaskList',
  'TaskOutput',
  'TaskStop',
  'TaskUpdate',
  'TodoRead',
  'TodoWrite',
  'ToolSearch',
  'WebFetch',
  'WebSearch',
  'Write',
]);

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
    const { selected, unselected, keptUnlisted } = selection;
    if (options.allowedTools) {
      // An entry for a server whose tools could not be listed stays when its short name is a
      // selected key: such a tool is matched when it is called.
      // A permission rule stays when the variation selects its tool.
      changes.allowedTools = options.allowedTools.filter(
        (name) => selected(ruleTool(name)) || keptUnlisted.has(ruleTool(name)),
      );
    }
    if (Array.isArray(options.tools)) {
      changes.tools = options.tools.filter((name) => selected(ruleTool(name)));
      // Selecting tools never turns skills off: `Skill` joins a list that omits it.
      if (selection.skillsOn && !changes.tools.includes('Skill')) changes.tools.push('Skill');
    } else {
      // No list (unset, or a preset): Claude Code would offer its default built-in tools, which the
      // selection could not otherwise remove. `tools` becomes every selected name: each key, since
      // the code had its built-ins by default, and the qualified MCP names the keys matched, plus
      // `Skill` when the code enables skills. Claude Code ignores a name in `tools` that is not one
      // of its built-ins. MCP tools come from the code's MCP servers, which are kept.
      changes.tools = [...selection.names];
    }
    if (unselected.length > 0) {
      const disallowed = options.disallowedTools ?? [];
      changes.disallowedTools = [...disallowed, ...unselected.filter((name) => !disallowed.includes(name))];
    }
  }
  return changes;
}

/**
 * The qualified names (`mcp__<server>__<tool>`) of the tools the code's in-process SDK MCP servers
 * (`createSdkMcpServer`) define, so a tool the code never lists is still known for key matching
 * and denied when unselected. Read from each server's tool registry, the source its `tools/list`
 * answers from, without opening a connection, so it never races a `query()` that uses the same
 * server. Only names are read; the server is unchanged.
 *
 * Strictly best-effort: the registry is a private field of `@modelcontextprotocol/sdk` (see
 * `registeredToolNames`). A missing field, a changed shape or a throw leaves that server's tool
 * list unknown, and never fails the call. Its tools are then matched when they are called: the
 * `PreToolUse` deny hook sees each call's qualified name (see `unselectedToolCalls`). Other server
 * kinds expose no tool list before `query()` and are matched the same way.
 */
export function sdkServerToolNames(servers: Options['mcpServers']): string[] {
  const names: string[] = [];
  let entries: Array<[string, unknown]>;
  try {
    entries = Object.entries(servers ?? {});
  } catch {
    return names;
  }
  for (const [server, config] of entries) {
    try {
      names.push(...registeredToolNames(server, config));
    } catch {
      // Strictly best-effort: a missing field, a changed shape or a throw leaves this server's tool
      // list unknown, and its tools are matched when they are called instead.
    }
  }
  return names;
}

/**
 * One server's tool names from its registry. Depends on a private field of
 * `@modelcontextprotocol/sdk`'s `McpServer` (`_registeredTools`, as of 1.32), which an upgrade may
 * rename or reshape; every caller treats a throw or an empty result as "tool list unknown".
 */
function registeredToolNames(server: string, config: unknown): string[] {
  if ((config as { type?: unknown } | undefined)?.type !== 'sdk') return [];
  const registry = (config as { instance?: { _registeredTools?: unknown } }).instance?._registeredTools;
  if (!registry || typeof registry !== 'object') return [];
  const names: string[] = [];
  for (const [tool, entry] of Object.entries(registry as Record<string, unknown>)) {
    // A tool the app disabled is not offered, so it is not one of the code's tools.
    if ((entry as { enabled?: unknown } | undefined)?.enabled !== false) names.push(`mcp__${server}__${tool}`);
  }
  return names;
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
  /** The variation's tool keys. */
  keys: string[];
  /** The code's tools known before any call: listed, or read from an SDK MCP server. */
  codeNames: string[];
  /**
   * The code's qualified names on a server whose tools could not be listed whose short name is a
   * selected key. They stay in `allowedTools`, stay out of `disallowedTools`, and are matched when
   * they are called.
   */
  keptUnlisted: Set<string>;
  /** Whether a key names a tool by its own name: a built-in, or a non-MCP name the code lists. */
  isOwnName: (key: string) => boolean;
  /** Whether the code enables skills, so `Skill` stays offered. */
  skillsOn: boolean;
};

/** The log a key that is a built-in's own name and an MCP tool's short name gets, once. */
const ownNameWarning = (key: string, qualified: string[]): [string, string] => [
  `own-name-tool\0${key}`,
  `The variation's tool "${key}" is the name of a built-in tool and the short name of an MCP tool (${qualified.join(', ')}). It selects the built-in only; use the qualified name to select the MCP tool.`,
];

/**
 * The tool a permission rule names: `Bash` for `Bash(git status:*)`, and the name itself for a
 * plain tool name. Claude Code matches `allowedTools` and `disallowedTools` entries this way, so a
 * rule is selected, or disallowed, by its tool.
 */
function ruleTool(name: string): string {
  const open = name.indexOf('(');
  return open > 0 && name.endsWith(')') ? name.slice(0, open) : name;
}

/**
 * Whether the code's run may offer skills, so tool selection keeps `Skill`. Skills are on with
 * `skills: 'all'` or a non-empty list, or with `Skill` in the code's tools. With `skills` unset,
 * Claude Code finds skills through the filesystem settings it loads (all of them when
 * `settingSources` is unset) and through `plugins`, which cannot be read before the run, so a
 * code that loads any of them is treated as having skills, unless it lists its tools without
 * `Skill`. Only `skills: []`, or no settings and no plugins, leave them off.
 */
function codeSkillsMayBeOn(options: Options, codeNames: string[]): boolean {
  const { skills, settingSources, plugins } = options;
  if (codeNames.includes('Skill') || skills === 'all') return true;
  if (Array.isArray(skills)) return skills.length > 0;
  // A tools list without `Skill` never offered it to the code's own run.
  if (Array.isArray(options.tools)) return false;
  const loadsSettings = !Array.isArray(settingSources) || settingSources.length > 0;
  return loadsSettings || (Array.isArray(plugins) && plugins.length > 0);
}

/**
 * Matches a variation's tool keys against the code's tools. A key matches a tool by its own name.
 * For a custom tool on one of the code's MCP servers, which Claude names `mcp__<server>__<tool>`,
 * the short `<tool>` key matches it and is translated to the qualified name. When two of the
 * code's servers define the same short name, only the qualified key matches: the short key
 * matches neither, and is logged once per variation key. A key that is a built-in's own name
 * (`Read`) selects the built-in only, even when it is also an MCP tool's short name
 * (`mcp__files__Read`): that tool is selected only by its qualified key, and the overlap is logged
 * once. When the code enables skills, `Skill` stays selected whatever the variation selects.
 * `undefined` when the variation selects nothing.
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
  // A permission rule (`Bash(git status:*)`) names its tool before the parenthesis.
  const codeNames = [...new Set([...(options.allowedTools ?? []), ...listed].map(ruleTool).concat(serverTools))];
  // The servers whose tool lists were read. Any other server's tools are matched when called.
  const listedServers = new Set(serverTools.map(serverOf));
  const isOwnName = (key: string) => !isQualified(key) && (BUILT_IN_TOOLS.has(key) || codeNames.includes(key));
  const qualifiedByShort = new Map<string, string[]>();
  for (const name of codeNames) {
    if (!isQualified(name)) continue;
    const short = toolKey(name);
    qualifiedByShort.set(short, [...(qualifiedByShort.get(short) ?? []), name]);
  }
  const names = new Set<string>();
  const keptUnlisted = new Set<string>();
  for (const key of keys) {
    names.add(key);
    const qualified = qualifiedByShort.get(key) ?? [];
    if (qualified.length === 0) continue;
    if (isOwnName(key)) {
      // The exact own name wins: the key selects the built-in, not the MCP tool.
      warnOnce(...ownNameWarning(key, qualified));
      continue;
    }
    if (qualified.length === 1) names.add(qualified[0]);
    else {
      warnOnce(
        `ambiguous-tool\0${key}`,
        `The variation's tool "${key}" names a tool on more than one MCP server (${qualified.join(', ')}). It matches none of them; use the qualified name.`,
      );
    }
    for (const name of qualified) if (!listedServers.has(serverOf(name))) keptUnlisted.add(name);
  }
  const skillsOn = codeSkillsMayBeOn(options, codeNames);
  if (skillsOn) names.add('Skill');
  // A known tool is selected when the selection names it. A tool not known before the run (one
  // on a server whose tool list could not be read) is matched when it is called; see
  // `unselectedToolCalls`.
  const selected = (name: string) => names.has(name);
  return {
    selected,
    unselected: codeNames.filter((name) => !selected(name) && !keptUnlisted.has(name)),
    names,
    keys,
    codeNames,
    keptUnlisted,
    isOwnName,
    skillsOn,
  };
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
  warnOnce: (id: string, message: string) => void = () => {},
): ((toolName: string) => boolean) | undefined {
  const selection = toolSelection(options, config, undefined, serverTools);
  if (!selection) return undefined;
  const { keys, codeNames, keptUnlisted } = selection;
  const unselected = new Set(selection.unselected);
  const known = new Set(codeNames);
  // The servers each short MCP tool name is on: known before the run, and seen in calls since.
  const serversByShort = new Map<string, Set<string>>();
  const noteServer = (name: string) => {
    const short = toolKey(name);
    const server = name.split('__')[1] ?? '';
    const servers = serversByShort.get(short) ?? new Set<string>();
    servers.add(server);
    serversByShort.set(short, servers);
    return { short, servers };
  };
  for (const name of codeNames) if (isQualified(name)) noteServer(name);
  return (name) => {
    if (unselected.has(name)) return true;
    if (!isQualified(name)) return false;
    if (selection.selected(name)) return false;
    if (known.has(name) && !keptUnlisted.has(name)) return true;
    // A tool on a server whose tool list is unknown, matched now from its qualified name: the
    // qualified key matches it (handled above), and the short key matches its `<tool>` unless
    // it is a built-in's own name, or another server is known, or has been seen, to have the
    // same short name.
    const { short, servers } = noteServer(name);
    if (!keys.includes(short)) return true;
    if (selection.isOwnName(short)) {
      warnOnce(...ownNameWarning(short, [name]));
      return true;
    }
    if (servers.size > 1) {
      warnOnce(
        `ambiguous-tool\0${short}`,
        `The variation's tool "${short}" names a tool on more than one MCP server (${[...servers].map((server) => `mcp__${server}__${short}`).join(', ')}). It matches none of them; use the qualified name.`,
      );
      return true;
    }
    return false;
  };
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

/**
 * How long a run waits after `Stop` for its final response to reach the transcript, in ms. Older
 * CLIs (Claude Code 2.1.220, bundled with Agent SDK 0.3.220) write it only after the hook returns,
 * sometimes seconds later. Independent of the core's 2-second bound on a fallback: a `shutdown()`
 * during the wait waits at most that long, then ends the run as a success with the turns read.
 */
const DEFAULT_STOP_POLL_MS = 5000;
let STOP_POLL_MS = DEFAULT_STOP_POLL_MS;

/** How many background run ends are working (reading or counting), not sleeping or waiting. */
let backgroundBusy = 0;

/** Runs `work` as background work, counted as busy, so a test can wait for it to settle. */
function background(work: () => Promise<void>): Promise<void> {
  backgroundBusy++;
  return work().finally(() => {
    backgroundBusy--;
  });
}

/** Awaits `waiting` as idle time: a background end that sleeps or waits on another is not busy. */
async function idle<T>(waiting: Promise<T>): Promise<T> {
  backgroundBusy--;
  try {
    return await waiting;
  } finally {
    backgroundBusy++;
  }
}

/**
 * @internal For tests: resolves once every background run end has ended or is sleeping in its wait
 * after `Stop`, so a test sees what a hook's end has reported without waiting out the wait.
 */
export async function whenHooksIdleForTesting(): Promise<void> {
  const deadline = Date.now() + 10_000;
  do {
    await new Promise((resolve) => setTimeout(resolve, 1));
  } while (backgroundBusy > 0 && Date.now() < deadline);
}

/** @internal For tests: shortens the wait after `Stop`. `undefined` restores the default. */
export function setStopPollMsForTesting(ms: number | undefined): void {
  STOP_POLL_MS = ms ?? DEFAULT_STOP_POLL_MS;
}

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
 * background. Per-turn usage and `chat` spans are read from the session transcript at `Stop`, waiting
 * up to 5 seconds for a final response an older CLI writes after it. The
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
        const serverTools = resolution.config.tools ? sdkServerToolNames(options.mcpServers) : [];
        changes = mapVariationOntoOptions(
          options,
          resolution.config,
          resolution.instructions(),
          resolution.warnOnce,
          serverTools,
        );
        denied = unselectedToolCalls(options, resolution.config, serverTools, resolution.warnOnce);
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
  /**
   * Runs past their `Stop` whose final response is still being read, by session. The session's next
   * prompt cuts each read at the new run's offset, so the new run's turns are never counted on it,
   * and `settle` makes it take its own final response and end, before the new run counts any turn.
   */
  type Stopping = {
    cut(offset: number): void;
    /** Resolves once the run has ended, with its final response or after its bounded wait. */
    settle(): Promise<void>;
    /** Reads the transcript once more and ends the run now, for a fallback that is ending everything. */
    finishNow(): Promise<void>;
    /** Ends the run now with the turns its wait has read, for a later run's fallback end. */
    endNow(): void;
  };
  const stopping = new Map<string, Set<Stopping>>();
  /** Failed runs still counting their turns in the background, by session, for the next prompt to cut. */
  type Finishing = { cut(offset: number): void; settle(): Promise<void> };
  const finishing = new Map<string, Set<Finishing>>();
  /**
   * The runs of the session waiting after `Stop`, or failed and still counting, when this is called,
   * other than `own`. Taken when the hook fires, before any await, so a run only ever waits for
   * runs that ended before it: a later run's read can reach an earlier run's late responses, and
   * the earlier run must count them first.
   */
  const earlierOf = (sessionId: string, own?: Stopping): Array<Stopping | Finishing> => [
    ...[...(stopping.get(sessionId) ?? [])].filter((pending) => pending !== own),
    ...(finishing.get(sessionId) ?? []),
  ];
  /** Waits until each of `waiting` has taken its own final response and ended. */
  const settleEarlier = async (waiting: Array<Stopping | Finishing>) => {
    if (waiting.length === 0) return;
    // Each ends within its own bounded wait; the bound here only guards a hook that failed midway.
    let bound: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(waiting.map((pending) => pending.settle())),
      new Promise((resolve) => {
        bound = setTimeout(resolve, STOP_POLL_MS + 500);
      }),
    ]);
    clearTimeout(bound);
  };
  /**
   * The responses already counted on a run, by session, so a response is counted once even when two
   * runs' transcript reads overlap (a final response the CLI writes after the next prompt).
   */
  const counted = new Map<string, Set<string>>();
  /** Emits the `chat` spans and usage of the turns no earlier run of the session counted. */
  const countTurns = (sessionId: string, run: Run, turns: Turn[]) => {
    const seen = counted.get(sessionId) ?? new Set<string>();
    counted.set(sessionId, seen);
    const fresh = turns.filter((turn) => !seen.has(turn.id));
    for (const turn of fresh) seen.add(turn.id);
    emitChatSpans(run, fresh, modelName(), captureContent);
  };
  const captureContent = resolution.captureContent;
  const modelName = () => copy.model ?? resolution.config?.model.name ?? '';

  /**
   * Ends `entry`'s run in the background, never in the hook that saw its end: the hook returns at
   * once, so the CLI is never held. The run's turns are read up to `end` (the next run's offset, when
   * there is one), and counted after any earlier run of the session still waiting after `Stop` has
   * taken its own final response. A fallback during the wait (`shutdown()`) ends it with the turns
   * read so far.
   */
  const finishLater = (sessionId: string, entry: RunEntry, finish: () => void, end?: number) => {
    const earlier = earlierOf(sessionId);
    let latest: Turn[] = [];
    let finished = false;
    // The session's next prompt bounds every read, so the next run's turns are never counted here.
    let cutAt = end;
    let markEnded: () => void = () => {};
    const ended = new Promise<void>((resolve) => {
      markEnded = resolve;
    });
    const cutter: Finishing = {
      cut(offset: number) {
        cutAt ??= offset;
      },
      settle: () => ended,
    };
    const cutters = finishing.get(sessionId) ?? new Set();
    cutters.add(cutter);
    finishing.set(sessionId, cutters);
    const finalize = (byFallback: boolean) => {
      if (finished) return;
      finished = true;
      cutters.delete(cutter);
      if (cutters.size === 0 && finishing.get(sessionId) === cutters) finishing.delete(sessionId);
      // A fallback can end this run before an earlier waiting run: that one ends first, with what
      // its wait has read, so it claims its own final response. Otherwise each ends on its own.
      if (byFallback) for (const pending of earlier) if ('endNow' in pending) pending.endNow();
      countTurns(sessionId, entry.run, latest);
      markEnded();
      finish();
    };
    // This run's turns: up to the next prompt, plus its own responses the CLI writes past it.
    const read = async (): Promise<Turn[]> => {
      const cut = cutAt;
      if (cut === undefined) return readTurns(entry.transcriptPath, entry.transcriptOffset);
      const { before, after } = await readAroundCut(entry.transcriptPath, entry.transcriptOffset, cut);
      return [...before, ...after.filter((candidate) => candidate.own).map((candidate) => candidate.turn)];
    };
    const done = background(async () => {
      latest = await read();
      await idle(settleEarlier(earlier));
      if (finished) return;
      const turns = await read();
      if (!finished) latest = turns;
      finalize(false);
    });
    entry.run.ending(done, () => finalize(true));
    void done.catch(() => finalize(false));
  };

  /**
   * Ends a run that will get no end hook, with the turns it has in the transcript. Claude Code fires
   * no Stop or StopFailure when a run hits `maxTurns`, is interrupted or aborted, or fails during
   * execution, so these are reported from what the SDK can observe instead. Its tool spans end at
   * once; its usage is counted in the background (see `finishLater`).
   */
  const failRun = (sessionId: string, entry: RunEntry, error: Error, type: string, end?: number) => {
    if (runs.get(sessionId) !== entry) return;
    runs.delete(sessionId);
    const cancelled = type === 'cancelled';
    for (const { span, settle } of entry.toolSpans.values()) {
      failSpan(span, error, undefined, cancelled ? 'cancelled' : 'tool_error');
      settle({ error });
    }
    entry.toolSpans.clear();
    finishLater(sessionId, entry, () => entry.run.fail(error, { type, cancelled }), end);
  };

  // An abort through the app's own controller ends every open run of these options at once.
  const signal = copy.abortController?.signal;
  if (signal && typeof signal.addEventListener === 'function') {
    const onAbort = () => {
      for (const [sessionId, entry] of [...runs]) {
        failRun(sessionId, entry, new Error('The query was aborted.'), 'cancelled');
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
      const turns = await readOwnTurns(entry.transcriptPath, entry.transcriptOffset);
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
        failRun(sessionId, entry, new Error(`Reached the maximum number of turns (${maxTurns}).`), 'error_max_turns');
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
            const transcriptOffset = await stat(input.transcript_path).then(
              (s) => s.size,
              () => 0,
            );
            const previous = runs.get(input.session_id);
            if (previous) {
              // A new prompt on a session whose last run never reported an end: that run is over.
              // The offset is a byte count, so the bytes are sliced before they are decoded.
              const transcript = await readFile(previous.transcriptPath).catch(() => Buffer.alloc(0));
              const interrupted = transcript
                .subarray(previous.transcriptOffset)
                .toString('utf8')
                .includes(INTERRUPT_MARKER);
              // Its turns end where this run's begin.
              failRun(
                input.session_id,
                previous,
                new Error(interrupted ? 'The run was interrupted.' : 'The run ended with no Stop or StopFailure.'),
                interrupted ? 'cancelled' : 'run_unfinished',
                transcriptOffset,
              );
            }
            // A run still waiting after Stop ends its read at this run's offset, except for its own
            // final response if the CLI writes that after this prompt.
            for (const pending of stopping.get(input.session_id) ?? []) pending.cut(transcriptOffset);
            for (const pending of finishing.get(input.session_id) ?? []) pending.cut(transcriptOffset);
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
              // Everything is ending: an earlier run still waiting after Stop reads once more and
              // ends now, taking its own final response before this run counts.
              await Promise.allSettled(
                [...(stopping.get(input.session_id) ?? [])].map((pending) => pending.finishNow()),
              );
              // A failed run still counting reads responses this run's read can reach: it counts them
              // first, within its own bounded wait.
              await idle(settleEarlier([...(finishing.get(input.session_id) ?? [])]));
              const turns = await readTurns(entry.transcriptPath, entry.transcriptOffset);
              countTurns(input.session_id, entry.run, turns);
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
            const finalMessage = input.last_assistant_message;
            const sessionId = input.session_id;
            const path = input.transcript_path;
            let latest: Turn[] = [];
            let finished = false;
            // Set once, by the session's next prompt: the offset this run's entries end at.
            let cutAt: number | undefined;
            let markEnded: () => void = () => {};
            const ended = new Promise<void>((resolve) => {
              markEnded = resolve;
            });
            const pending: Stopping = {
              cut(offset) {
                cutAt ??= offset;
              },
              settle: () => ended,
              async finishNow() {
                if (finished) return;
                const read = await readOwn();
                if (!finished) latest = read.turns;
                end();
              },
              endNow: () => end(),
            };
            // Ends the run once, as a success, with the turns read so far. Removes only its own entry.
            const end = () => {
              if (finished) return;
              finished = true;
              const waiting = stopping.get(sessionId);
              waiting?.delete(pending);
              if (waiting?.size === 0) stopping.delete(sessionId);
              countTurns(sessionId, entry.run, latest);
              entry.run.succeed(finalMessage ?? latest.at(-1)?.text ?? '');
              markEnded();
            };
            /**
             * This run's turns, and whether they are complete. Before the cut, every turn after the
             * run's offset. After it, the turns before the cut, plus this run's final response if the
             * CLI writes it after the next prompt. Claude Code links each transcript entry to the one
             * it follows (`parentUuid`), so a response after the cut is this run's only when its chain
             * of links reaches this run's entries without passing through the next prompt; it is
             * complete once its text is `last_assistant_message`. Any other response is the next
             * run's. With no links to follow, nothing after the cut is taken: the run ends with the
             * turns before it.
             */
            const readOwn = async (): Promise<{ turns: Turn[]; complete: boolean }> => {
              const cut = cutAt;
              if (cut === undefined) {
                const turns = await readTurns(path, entry.transcriptOffset);
                return { turns, complete: finalResponseWritten(turns, finalMessage) };
              }
              const { before, after, linked } = await readAroundCut(path, entry.transcriptOffset, cut);
              if (finalMessage === undefined || finalResponseWritten(before, finalMessage)) {
                return { turns: before, complete: true };
              }
              if (after.length === 0) return { turns: before, complete: false };
              if (!linked) {
                // biome-ignore lint/suspicious/noConsole: a debug note, so an uncounted final turn can be traced
                console.debug(
                  '[LaunchDarkly] The Claude transcript has no entry links, so a final response written after the next prompt is not counted on the earlier run.',
                );
                return { turns: before, complete: true };
              }
              const final = after.find((candidate) => candidate.own)?.turn;
              if (final) return { turns: [...before, final], complete: finalResponseWritten([final], finalMessage) };
              // Not written yet, or not at all: the bounded wait decides.
              return { turns: before, complete: false };
            };
            const earlier = earlierOf(sessionId);
            const waiting = stopping.get(sessionId) ?? new Set<Stopping>();
            waiting.add(pending);
            stopping.set(sessionId, waiting);
            // The hook returns at once, so the CLI is never held: the run ends in the background,
            // once its final response is in the transcript, or after a bounded wait, with the turns
            // it has. An older CLI writes the final response after this hook returns. An earlier run
            // still waiting takes its own final response before this run counts any turn. A fallback
            // that fires during the wait ends it the same way.
            const done = background(async () => {
              const deadline = Date.now() + STOP_POLL_MS;
              latest = (await readOwn()).turns;
              await idle(settleEarlier(earlier));
              for (let first = true; !finished && Date.now() < deadline; first = false) {
                if (!first) await idle(new Promise((resolve) => setTimeout(resolve, 50)));
                if (finished) break;
                const read = await readOwn();
                if (finished) break;
                latest = read.turns;
                if (read.complete) {
                  end();
                  return;
                }
              }
              if (!finished) {
                // biome-ignore lint/suspicious/noConsole: a debug note, so a missing final turn can be traced
                console.debug(
                  `[LaunchDarkly] The final response of a Claude run did not reach the transcript within ${STOP_POLL_MS} ms after Stop. The run ends with the turns read.`,
                );
              }
              end();
            });
            entry.run.ending(done, end);
            void done.catch(() => {});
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
            for (const { span } of entry.toolSpans.values()) {
              failSpan(span, new Error(String(input.error)), undefined, 'tool_error');
            }
            // `error` is Claude Code's API error category (`rate_limit`, `authentication_failed`, ...).
            const error = new Error(
              input.error_details ? `${input.error}: ${input.error_details}` : String(input.error),
            );
            finishLater(input.session_id, entry, () =>
              entry.run.fail(error, { type: String(input.error || 'unknown') }),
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

/**
 * Whether the run's final response is in the transcript: its last response calls no tool and, when
 * the `Stop` hook gave the final message, holds all of its text.
 */
function finalResponseWritten(turns: Turn[], finalMessage: string | undefined): boolean {
  const last = turns.at(-1);
  if (!last) return false;
  if (last.content.some((block) => (block as { type?: unknown }).type === 'tool_use')) return false;
  if (finalMessage === undefined) return true;
  const squash = (text: string) => text.replace(/\s+/g, '');
  return squash(last.text) === squash(finalMessage);
}

/** One model response, read from the session transcript. */
type Turn = {
  /** The response's `message.id`, which each of its transcript entries shares. */
  id: string;
  model: string;
  usage: Record<string, unknown>;
  content: unknown[];
  text: string;
  startedAt?: number;
  endedAt?: number;
  /** The `parentUuid` of the response's first entry: the transcript entry it follows. */
  parentUuid?: string;
};

/** One transcript entry's link: the entry it follows, and whether it is a prompt the user sent. */
type EntryLink = { parentUuid?: string; prompt: boolean };

/** The links of every transcript entry between `offset` and `end`, of any type, by `uuid`. */
export async function readEntryLinks(path: string, offset: number, end?: number): Promise<Map<string, EntryLink>> {
  const links = new Map<string, EntryLink>();
  let text: string;
  try {
    const buffer = await readFile(path);
    text = buffer.subarray(Math.min(offset, buffer.length), end).toString('utf8');
  } catch {
    return links;
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as {
        uuid?: unknown;
        parentUuid?: unknown;
        type?: unknown;
        message?: unknown;
        isMeta?: unknown;
        isCompactSummary?: unknown;
      };
      if (typeof entry.uuid !== 'string') continue;
      const content = (entry.message as { content?: unknown } | undefined)?.content;
      // A user entry is a prompt unless it carries tool results back to the model, or is context
      // the CLI adds itself (`isMeta`) or a compaction summary.
      const toolResult =
        Array.isArray(content) && content.some((block) => (block as { type?: unknown }).type === 'tool_result');
      links.set(entry.uuid, {
        ...(typeof entry.parentUuid === 'string' && { parentUuid: entry.parentUuid }),
        prompt: entry.type === 'user' && !toolResult && entry.isMeta !== true && entry.isCompactSummary !== true,
      });
    } catch {
      // An unreadable line has no link.
    }
  }
  return links;
}

/**
 * A run's turns when the session's next prompt cut its read at `cut`: the turns between `offset` and
 * the cut, with the lines of a response the cut splits joined back to it (the CLI writes one line per
 * content block), and the other responses past the cut, each with whether its chain of links
 * reaches this run's entries. `linked` is false when nothing past the cut carries a link.
 */
async function readAroundCut(
  path: string,
  offset: number,
  cut: number,
): Promise<{ before: Turn[]; after: Array<{ turn: Turn; own: boolean }>; linked: boolean }> {
  const before = await readTurns(path, offset, cut);
  const byId = new Map(before.map((turn) => [turn.id, turn]));
  const rest: Turn[] = [];
  for (const turn of await readTurns(path, cut)) {
    const split = byId.get(turn.id);
    if (!split) rest.push(turn);
    else {
      split.content.push(...turn.content);
      split.text += turn.text;
    }
  }
  if (rest.length === 0) return { before, after: [], linked: false };
  const own = await readEntryLinks(path, offset, cut);
  const next = await readEntryLinks(path, cut);
  // Unlinked only when nothing after the cut carries a link: one unlinked turn does not hide a
  // response whose own chain reaches this run.
  const linked = own.size > 0 && rest.some((turn) => turn.parentUuid !== undefined);
  return {
    before,
    after: rest.map((turn) => ({ turn, own: linked && linksTo(turn.parentUuid, own, next) })),
    linked,
  };
}

/**
 * The turns after `offset` that belong to the run that began there. The read has no end, so it also
 * holds an earlier run's late responses, written after this run's prompt: a response whose chain of
 * links does not reach this run's entries is that run's. Responses with no link are kept.
 */
async function readOwnTurns(path: string, offset: number): Promise<Turn[]> {
  const turns = await readTurns(path, offset);
  if (!turns.some((turn) => turn.parentUuid !== undefined)) return turns;
  const own = await readEntryLinks(path, offset);
  const all = await readEntryLinks(path, 0);
  return turns.filter((turn) => turn.parentUuid === undefined || linksTo(turn.parentUuid, own, all));
}

/**
 * Whether the chain of `parentUuid` links from `parentUuid` reaches one of `own`'s entries, through
 * entries in `next` that are not a prompt. Reaching a prompt, or an unknown entry, means it does not.
 */
function linksTo(parentUuid: string | undefined, own: Map<string, EntryLink>, next: Map<string, EntryLink>): boolean {
  const seen = new Set<string>();
  let current = parentUuid;
  while (current !== undefined && !seen.has(current)) {
    if (own.has(current)) return true;
    const link = next.get(current);
    if (!link || link.prompt) return false;
    seen.add(current);
    current = link.parentUuid;
  }
  return false;
}

/**
 * The run's model responses, from the transcript entries written after `offset`. The CLI writes one
 * entry per content block, sharing the response's `message.id` and `usage`, so entries are grouped
 * by it and usage is read once. Responses the CLI wrote itself (`<synthetic>`) are skipped. The
 * transcript format is the CLI's, not a documented contract: anything unreadable yields no turns.
 */
export async function readTurns(path: string, offset: number, end?: number): Promise<Turn[]> {
  let text: string;
  try {
    const buffer = await readFile(path);
    text = buffer.subarray(Math.min(offset, buffer.length), end).toString('utf8');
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
      id,
      ...(typeof entry.parentUuid === 'string' && { parentUuid: entry.parentUuid }),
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
