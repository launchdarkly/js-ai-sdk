import type { CallbackHandlerMethods } from '@langchain/core/callbacks/base';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import {
  failureErrorType,
  langChainContentText,
  langChainFinishReasons,
  langChainSpanMessages,
  langChainSpanUsage,
  type Message,
  type ResolvedSource,
  type ResolveOptions,
  reportUsage,
  resolveCodeDefinedInternal,
  setInputContentAttributes,
  setOutputContentAttributes,
  setToolCallContentAttributes,
} from '@launchdarkly/ai-server';
import { type Span, SpanStatusCode } from '@opentelemetry/api';
import {
  createLangChainAgentsHandlerInternal,
  extractLLMUsage,
  failSpan,
  finishModelSpan,
  resolveBaseModel,
  servingProvider,
  startModelSpan,
  startToolSpan,
} from './handler.js';
import { LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION } from './version.js';

const TRACER_NAME = '@launchdarkly/ai-langchain-agents';

/** Providers the package can build a chat model for. */
const BUILDABLE_PROVIDERS = new Set(['openai', 'anthropic', 'bedrock', 'gemini']);

/**
 * What {@link resolveLangChainPrompt} returns: the system prompt and chat model to build the agent
 * with (`createAgent({ model, systemPrompt: prompt, tools })`), and the callbacks to pass in each
 * run's config (`agent.invoke(input, { callbacks })`), which track the run.
 */
export type LangChainResolvedPrompt = {
  /** The system prompt to use. */
  readonly prompt: string;
  /** The chat model to use. The code's own on the linked and fallback rows, when it passed one. */
  readonly model?: BaseChatModel;
  /** Pass these in each run's config. Empty on `fallback`. */
  readonly callbacks: CallbackHandlerMethods[];
  readonly source: ResolvedSource;
  /** The served variation's key. Absent on `fallback`. */
  readonly variationKey?: string;
};

type Resolution = Awaited<ReturnType<typeof resolveCodeDefinedInternal>>;
type Run = ReturnType<Resolution['startRun']>;

/**
 * Resolves a LangChain system prompt, and optionally its chat model, that the app keeps in code
 * against its AI Config for this request. A compiled agent's prompt cannot change after
 * `createAgent`, so this returns the pieces to build it with, not an agent.
 *
 * - When LaunchDarkly serves `linkedVariation`, `prompt` and `model` are the code's own.
 * - When it serves another variation, `prompt` is that variation's, rendered, and `model` is built
 *   from its provider, model name and parameters, as the LangChain handler builds one. Its tools are
 *   not applied: the app binds its own.
 * - When the config is off, missing or unreachable, or its provider has no LangChain integration
 *   here (OpenAI, Anthropic, Bedrock, Gemini), the code's own values are returned, untracked, and the
 *   condition is logged once.
 *
 * Pass `callbacks` in each run's config. Each root run is tracked as `config().invoke()` tracks
 * one, with the variation's judges and shadows in the background once it succeeds. A root run is a
 * chain or agent, or a chat model called directly with the callbacks. Its end or error ends the
 * run exactly, so `runTimeoutSeconds` is accepted and ignored.
 *
 * @example
 * ```ts
 * const resolved = await resolveLangChainPrompt(SYSTEM_PROMPT, { key: 'support', context, linkedVariation: 'code', model });
 * const agent = createAgent({ model: resolved.model ?? model, systemPrompt: resolved.prompt, tools });
 * const result = await agent.invoke({ messages: [new HumanMessage(question)] }, { callbacks: resolved.callbacks });
 * ```
 */
export async function resolveLangChainPrompt(
  prompt: string,
  args: ResolveOptions & {
    /** The code's chat model. */
    model?: BaseChatModel;
  },
): Promise<LangChainResolvedPrompt> {
  reportUsage('langchain-agents.resolveLangChainPrompt', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  const fallback = (): LangChainResolvedPrompt =>
    Object.freeze({ prompt, ...(args.model && { model: args.model }), callbacks: [], source: 'fallback' as const });
  const codeModel = args.model as unknown as { model?: unknown; modelName?: unknown } | undefined;
  const resolution = await resolveCodeDefinedInternal({
    options: args,
    tracerName: TRACER_NAME,
    providerName: servingProvider,
    ownHandler: createLangChainAgentsHandlerInternal(undefined, { captureContent: args.captureContent }),
    codePrompt: prompt,
    codeModel:
      typeof codeModel?.model === 'string'
        ? codeModel.model
        : typeof codeModel?.modelName === 'string'
          ? codeModel.modelName
          : undefined,
  });
  if (resolution.source === 'fallback' || !resolution.config) return fallback();

  try {
    const { config } = resolution;
    let servedPrompt = prompt;
    let model = args.model;
    if (resolution.source === 'variation') {
      const provider = (config.provider?.name ?? '').toLowerCase();
      if (!BUILDABLE_PROVIDERS.has(provider)) {
        resolution.cannotRun(`provider ${config.provider?.name} has no LangChain integration here`);
        return fallback();
      }
      try {
        model = await resolveBaseModel(config);
      } catch (err) {
        resolution.cannotRun(err instanceof Error ? err.message : String(err));
        return fallback();
      }
      // A variation that defines no prompt keeps the code's.
      servedPrompt = resolution.instructions() ?? prompt;
      if (config.tools && Object.keys(config.tools).length > 0) {
        resolution.warnOnce(
          `langchain-tools\0${resolution.variationKey}`,
          `Variation "${resolution.variationKey}" of "${args.key}" selects tools. The LangChain form does not apply them: the app binds its own.`,
        );
      }
    } else if (!model) {
      model = await resolveBaseModel(config);
    }
    return Object.freeze({
      prompt: servedPrompt,
      ...(model && { model }),
      callbacks: [trackingCallbacks(resolution, servedPrompt)],
      source: resolution.source,
      variationKey: resolution.variationKey,
    });
  } catch (err) {
    resolution.failed(err);
    return fallback();
  }
}

/** The text of a LangChain message, structurally, so either a class instance or a plain object works. */
function messageRole(message: unknown): 'user' | 'assistant' | 'system' | undefined {
  const m = message as { _getType?: () => string; role?: unknown; type?: unknown };
  const type = typeof m?._getType === 'function' ? m._getType() : (m?.role ?? m?.type);
  if (type === 'human' || type === 'user') return 'user';
  if (type === 'ai' || type === 'assistant') return 'assistant';
  if (type === 'system') return 'system';
  return undefined;
}

/** The root run's input: the last user message, and the user and assistant messages before it. */
function chainInput(inputs: unknown): { userInput?: string; history?: Message[] } {
  const raw = (inputs as { messages?: unknown; input?: unknown } | undefined) ?? {};
  if (typeof raw.input === 'string') return { userInput: raw.input };
  if (!Array.isArray(raw.messages)) return {};
  const messages = raw.messages
    .map((m) => ({ role: messageRole(m), content: langChainContentText((m as { content?: unknown }).content) }))
    .filter((m): m is { role: 'user' | 'assistant'; content: string } => m.role === 'user' || m.role === 'assistant');
  const lastUser = messages.map((m) => m.role).lastIndexOf('user');
  if (lastUser < 0) return {};
  const history = messages.slice(0, lastUser);
  return { userInput: messages[lastUser].content, ...(history.length && { history: history as Message[] }) };
}

/** The root run's final output: the last message of the agent state, or a chain's `output`. */
function chainOutput(outputs: unknown): string {
  const raw = (outputs as { messages?: unknown; output?: unknown } | undefined) ?? {};
  if (Array.isArray(raw.messages) && raw.messages.length > 0) {
    return langChainContentText((raw.messages.at(-1) as { content?: unknown }).content);
  }
  if (typeof raw.output === 'string') return raw.output;
  return typeof outputs === 'string' ? outputs : '';
}

/**
 * The input of a chat model called directly: its last user message, and the user and assistant
 * messages before it. A completion model's prompt is the input.
 */
function modelInput(messages: unknown, prompts: unknown): { userInput?: string; history?: Message[] } {
  if (Array.isArray(messages)) return chainInput({ messages: (messages as unknown[]).flat() });
  if (Array.isArray(prompts) && typeof prompts.at(-1) === 'string') return { userInput: prompts.at(-1) as string };
  return {};
}

/** The text of one LangChain generation: its message's content, or its text. */
function generationText(generation: unknown): string {
  const g = generation as { message?: { content?: unknown }; text?: unknown } | undefined;
  if (g?.message && 'content' in g.message) return langChainContentText(g.message.content);
  return typeof g?.text === 'string' ? g.text : '';
}

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A chain start's parent run id. LangChain's callback manager passes it fourth
 * (`runId, parentRunId, tags, metadata, runType, runName`), while the declared method signature
 * puts it eighth (`runId, runType, tags, metadata, runName, parentRunId`), so either is read.
 */
function parentRunIdOf(rest: unknown[]): string | undefined {
  return [rest[0], rest[4]].find((value): value is string => typeof value === 'string' && RUN_ID.test(value));
}

/**
 * LangChain callbacks that track each root run: the root chain's start and end bracket the run,
 * each chat model call is a `chat` span with its usage, and each tool call an `execute_tool` span
 * and a `$ld:ai:tool_call`. A chat model called directly, with no chain around it, is a root run
 * too: its start and end bracket the run, with the one `chat` span. Runs are keyed on LangChain's
 * root run id, so one result's callbacks can track concurrent runs. Every callback is synchronous,
 * so its work is done before `invoke()` resolves.
 */
function trackingCallbacks(resolution: Resolution, systemPrompt: string): CallbackHandlerMethods {
  const runs = new Map<string, Run>();
  /** Each LangChain run id's root run id. */
  const roots = new Map<string, string>();
  const modelSpans = new Map<string, Span>();
  const toolSpans = new Map<string, { span: Span; settle: (outcome: { result?: unknown; error?: unknown }) => void }>();
  // The root run each open span belongs to, so a run's cleanup ends only its own children.
  const spanRoots = new Map<string, string>();
  /** The root runs that are a chat model called directly, with no chain around it. */
  const modelRoots = new Set<string>();
  const config = resolution.config;
  const captureContent = resolution.captureContent;

  const rootOf = (runId: string, parentRunId?: string): Run | undefined => {
    if (parentRunId !== undefined && !roots.has(runId)) roots.set(runId, roots.get(parentRunId) ?? parentRunId);
    const root = roots.get(runId) ?? runId;
    return runs.get(root);
  };
  const rootIdOf = (runId: string): string => roots.get(runId) ?? runId;

  const guard =
    <A extends unknown[]>(what: string, fn: (...args: A) => void) =>
    (...args: A): void => {
      try {
        fn(...args);
      } catch (err) {
        // biome-ignore lint/suspicious/noConsole: tracking never fails the run; say what failed
        console.warn(`[LaunchDarkly] Tracking a code-defined LangChain run failed (${what}).`, err);
      }
    };

  const endRoot = (runId: string): Run | undefined => {
    const run = runs.get(runId);
    if (!run) return undefined;
    runs.delete(runId);
    modelRoots.delete(runId);
    for (const [id, root] of roots) if (root === runId) roots.delete(id);
    return run;
  };

  const modelName = (llm: unknown, metadata?: Record<string, unknown>): string => {
    const kwargs = (llm as { kwargs?: Record<string, unknown> } | undefined)?.kwargs ?? {};
    const name = metadata?.ls_model_name ?? kwargs.model ?? kwargs.model_name ?? kwargs.modelName;
    return typeof name === 'string' && name ? name : (config?.model.name ?? '');
  };

  const startModel = (
    llm: unknown,
    messages: unknown,
    runId: string,
    parentRunId: string | undefined,
    metadata: Record<string, unknown> | undefined,
    prompts?: unknown,
  ) => {
    // A chat model called directly, with no chain around it, is its own root run.
    if (parentRunId === undefined && !runs.has(runId) && !roots.has(runId) && config) {
      modelRoots.add(runId);
      startRoot(runId, modelInput(messages, prompts));
    }
    const run = rootOf(runId, parentRunId);
    if (!run || !config || modelSpans.has(runId)) return;
    run.touch();
    const span = startModelSpan({ ...config, model: { ...config.model, name: modelName(llm, metadata) } }, run.context);
    if (captureContent && messages !== undefined) {
      const turnInput = langChainSpanMessages(Array.isArray(messages) ? (messages as unknown[]).flat() : []);
      setInputContentAttributes(span, captureContent, {
        systemInstructions: turnInput.systemInstructions,
        messages: turnInput.messages,
      });
    }
    modelSpans.set(runId, span);
    spanRoots.set(runId, rootIdOf(runId));
  };

  /** Starts the root run `runId`. Its end or error is reported exactly, so no timeout applies. */
  const startRoot = (runId: string, input: { userInput?: string; history?: Message[] }) => {
    const run = resolution.startRun({ ...input, systemInstructions: systemPrompt, endsExactly: true });
    // Open children end with the run's own `error.type`; a tool still open is `tool_error` unless
    // the run was cancelled.
    run.onUnfinished((error, type) => {
      endRoot(runId);
      for (const [id, root] of [...spanRoots]) {
        if (root !== runId) continue;
        spanRoots.delete(id);
        const model = modelSpans.get(id);
        if (model) {
          modelSpans.delete(id);
          failSpan(model, error, undefined, type);
        }
        const tool = toolSpans.get(id);
        if (tool) {
          toolSpans.delete(id);
          failSpan(tool.span, error, undefined, type === 'cancelled' ? 'cancelled' : 'tool_error');
        }
      }
    });
    runs.set(runId, run);
    return run;
  };

  return {
    handleChainStart: guard('chain start', (_chain: unknown, inputs: unknown, runId: string, ...rest: unknown[]) => {
      const parentRunId = parentRunIdOf(rest);
      if (parentRunId !== undefined) {
        rootOf(runId, parentRunId);
        return;
      }
      if (runs.has(runId)) return;
      startRoot(runId, chainInput(inputs));
    }) as CallbackHandlerMethods['handleChainStart'],
    handleChainEnd: guard('chain end', (outputs: unknown, runId: string) => {
      endRoot(runId)?.succeed(chainOutput(outputs));
    }) as CallbackHandlerMethods['handleChainEnd'],
    handleChainError: guard('chain error', (err: unknown, runId: string) => {
      endRoot(runId)?.fail(err);
    }) as CallbackHandlerMethods['handleChainError'],
    handleChatModelStart: guard(
      'chat model start',
      (
        llm: unknown,
        messages: unknown,
        runId: string,
        parentRunId?: string,
        _extra?: unknown,
        _tags?: unknown,
        metadata?: Record<string, unknown>,
      ) => startModel(llm, messages, runId, parentRunId, metadata),
    ) as CallbackHandlerMethods['handleChatModelStart'],
    handleLLMStart: guard(
      'llm start',
      (
        llm: unknown,
        prompts: unknown,
        runId: string,
        parentRunId?: string,
        _extra?: unknown,
        _tags?: unknown,
        metadata?: Record<string, unknown>,
      ) => startModel(llm, undefined, runId, parentRunId, metadata, prompts),
    ) as CallbackHandlerMethods['handleLLMStart'],
    handleLLMEnd: guard('llm end', (output: unknown, runId: string) => {
      const span = modelSpans.get(runId);
      const run = rootOf(runId);
      if (!span || !config) return;
      modelSpans.delete(runId);
      spanRoots.delete(runId);
      const generations = ((output as { generations?: unknown[][] })?.generations ?? []).flat();
      if (captureContent) {
        const messages = generations.map((g) => (g as { message?: unknown })?.message).filter(Boolean);
        setOutputContentAttributes(span, captureContent, langChainSpanMessages(messages).messages);
      }
      const turnUsage = extractLLMUsage(output);
      run?.addUsage(langChainSpanUsage(turnUsage) ?? {});
      finishModelSpan(span, config, turnUsage, langChainFinishReasons(output));
      // A chat model called directly ends its own run.
      if (modelRoots.has(runId)) endRoot(runId)?.succeed(generationText(generations[0]));
    }) as CallbackHandlerMethods['handleLLMEnd'],
    handleLLMError: guard('llm error', (err: unknown, runId: string) => {
      const span = modelSpans.get(runId);
      if (span) {
        modelSpans.delete(runId);
        spanRoots.delete(runId);
        failSpan(span, err);
      }
      if (modelRoots.has(runId)) endRoot(runId)?.fail(err);
    }) as CallbackHandlerMethods['handleLLMError'],
    handleToolStart: guard(
      'tool start',
      (
        t: { name?: string; id?: string[] } | undefined,
        input: string,
        runId: string,
        parentRunId?: string,
        _tags?: unknown,
        _metadata?: unknown,
        runName?: string,
        toolCallId?: string,
      ) => {
        const run = rootOf(runId, parentRunId);
        if (!run) return;
        const name = runName ?? t?.name ?? t?.id?.at(-1) ?? 'tool';
        const span = startToolSpan(name, toolCallId ?? runId, run.context);
        setToolCallContentAttributes(span, captureContent, { arguments: input });
        toolSpans.set(runId, { span, settle: run.toolCall(name, input) });
        spanRoots.set(runId, rootIdOf(runId));
      },
    ) as CallbackHandlerMethods['handleToolStart'],
    handleToolEnd: guard('tool end', (output: unknown, runId: string) => {
      const open = toolSpans.get(runId);
      if (!open) return;
      toolSpans.delete(runId);
      spanRoots.delete(runId);
      rootOf(runId)?.touch();
      setToolCallContentAttributes(open.span, captureContent, { result: output });
      open.span.setStatus({ code: SpanStatusCode.OK });
      open.span.end();
      open.settle({ result: output });
    }) as CallbackHandlerMethods['handleToolEnd'],
    handleToolError: guard('tool error', (err: unknown, runId: string) => {
      const open = toolSpans.get(runId);
      if (!open) return;
      toolSpans.delete(runId);
      spanRoots.delete(runId);
      // A tool that failed on its own is `tool_error`; one ended by a cancellation is `cancelled`.
      failSpan(open.span, err, undefined, failureErrorType(err) === 'cancelled' ? 'cancelled' : 'tool_error');
      open.settle({ error: err });
    }) as CallbackHandlerMethods['handleToolError'],
  };
}
