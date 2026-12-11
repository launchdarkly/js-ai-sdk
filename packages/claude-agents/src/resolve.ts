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

  if (config.tools && options.allowedTools) {
    const keys = new Set(Object.keys(config.tools));
    changes.allowedTools = options.allowedTools.filter((name) => keys.has(toolKey(name)));
  }
  return changes;
}

type Resolution = Awaited<ReturnType<typeof resolveCodeDefinedInternal>>;
type Run = ReturnType<Resolution['startRun']>;
type RunEntry = {
  run: Run;
  /** The transcript's size when the run started: its own entries come after it. */
  transcriptOffset: number;
  toolSpans: Map<string, { span: Span; settle: (outcome: { result?: unknown; error?: unknown }) => void }>;
};

/**
 * Resolves Claude Agent SDK `query()` options the app keeps in code against its AI Config for this
 * request, and returns the options to pass to the app's own `query()`.
 *
 * - When LaunchDarkly serves `linkedVariation`, the returned options are a copy with the code's own
 *   content, unchanged.
 * - When it serves another variation, the copy has that variation's system prompt (appended to a
 *   `preset`), model, model parameters and tool selection (`allowedTools` filtered to its tools).
 * - When the config is off, missing or unreachable, or the variation's provider is not Anthropic or
 *   Bedrock, the code's own options are returned, untracked, and the condition is logged once.
 *
 * The copy's `hooks` gain LaunchDarkly's matchers after the code's own, which track each run (one
 * prompt to its `Stop`) as `config().invoke()` does, with the variation's judges and shadows in the
 * background. Per-turn usage and `chat` spans are read from the session transcript at `Stop`. A run
 * that ends with `StopFailure` is a failure; one that reports no end is ended as a failure when the
 * options are released, after `runTimeoutMs`, or on `shutdown()`. The original is never changed.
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
    if (resolution.source === 'variation') {
      try {
        changes = mapVariationOntoOptions(options, resolution.config, resolution.instructions());
      } catch (err) {
        if (err instanceof CannotRunError) {
          resolution.cannotRun(err.message);
          return options;
        }
        throw err;
      }
    }
    const copy: Options = { ...options, ...changes };
    copy.hooks = withTrackingHooks(options.hooks, resolution, copy);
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
): NonNullable<Options['hooks']> {
  const runs = new Map<string, RunEntry>();
  const captureContent = resolution.captureContent;
  const modelName = () => copy.model ?? resolution.config?.model.name ?? '';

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
            if (input.hook_event_name !== 'UserPromptSubmit' || runs.has(input.session_id)) return;
            const transcriptOffset = await stat(input.transcript_path).then(
              (s) => s.size,
              () => 0,
            );
            const run = resolution.startRun({
              userInput: input.prompt,
              systemInstructions: typeof copy.systemPrompt === 'string' ? copy.systemPrompt : undefined,
            });
            const entry: RunEntry = { run, transcriptOffset, toolSpans: new Map() };
            run.onUnfinished((error) => {
              runs.delete(input.session_id);
              for (const { span } of entry.toolSpans.values()) failSpan(span, error);
              entry.toolSpans.clear();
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
            failSpan(open.span, input.error);
            open.settle({ error: input.error });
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
            for (const { span } of entry.toolSpans.values()) failSpan(span, new Error(String(input.error)));
            entry.run.fail(
              new Error(input.error_details ? `${input.error}: ${input.error_details}` : String(input.error)),
            );
          }),
        ],
      },
    ],
  };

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
