import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, type BaseMessage, HumanMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { ChatOpenAI } from '@langchain/openai';
import {
  type AiConfigRep,
  type ConfigTurn,
  type ContentCaptureOptions,
  composeHistory,
  type config,
  configInternal,
  createHandlerInternal,
  createRunUsage,
  endSpanOnce,
  isFunctionTool,
  type LDContext,
  langChainContentText,
  langChainFinishReasons,
  langChainSpanMessages,
  langChainSpanUsage,
  type Message,
  markSpanFailed,
  type NativeTool,
  type ProviderHandler,
  parseTemplate,
  reportSpentUsage,
  reportUsage,
  type SpanUsage,
  setInputContentAttributes,
  setLdSpanAttributes,
  setModelIdentityAttributes,
  setOutputContentAttributes,
  setToolCallContentAttributes,
  setUsageSpanAttributes,
  type Tool,
  type ToolDefinitionInput,
  type ToolHandlerFn,
  toHandlerUsage,
  toolResultString,
} from '@launchdarkly/ai-server';
import { type Context, context, type Span, SpanStatusCode, trace } from '@opentelemetry/api';
import { createAgent } from 'langchain';
import { adaptGeminiModel, geminiApiKey } from './gemini.js';
import { toLangChainMessages } from './messages.js';
import { type LangChainModelClass, modelConstructorParameters } from './model-parameters.js';
import { libraryToolKeys, novaToolAliases } from './tool-names.js';
import { LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION } from './version.js';

const TRACER_NAME = '@launchdarkly/ai-langchain-agents';

/**
 * The configured provider, lower-cased, for `gen_ai.provider.name`.
 *
 * `gen_ai.provider.name` names who served the request, and its semconv enum has no `langchain`
 * member — LangChain is the framework, not the provider. Empty or missing names fall back to
 * `openai`, and Bedrock and Gemini are written `aws.bedrock` and `gcp.gemini`, their semconv values. `gen_ai.system` keeps the `langchain` value the handler shipped, so existing
 * dashboards do not break.
 */
export function servingProvider(config: AiConfigRep): string {
  const provider = (config.provider?.name || 'openai').toLowerCase();
  switch (provider) {
    case 'bedrock':
      return 'aws.bedrock';
    case 'gemini':
      return 'gcp.gemini';
    default:
      return provider;
  }
}

function resolvedModelName(config: AiConfigRep, fallbackName = ''): string {
  const name = config.model?.name || fallbackName;
  const provider = (config.provider?.name ?? '').toLowerCase();
  if (provider !== 'bedrock') return name;
  const prefix = config.model?.region ?? '';
  if (!prefix || name.startsWith(`${prefix}.`)) return name;
  return `${prefix}.${name}`;
}

function configForModelCall(config: AiConfigRep): AiConfigRep {
  const resolved = resolvedModelName(config);
  if (config.model?.name === resolved) return config;
  return { ...config, model: { ...config.model, name: resolved } };
}

/**
 * The semantic conventions name an inference span `{gen_ai.operation.name} {gen_ai.request.model}`,
 * so the model belongs in the name and not only in `gen_ai.request.model`. A bare `chat` — which
 * this emitted for a while — aggregates more neatly but tells a reader nothing about which model
 * ran, which matters most in exactly the case this span exists for: a multi-turn run that switches
 * models partway through.
 */
export function startModelSpan(config: AiConfigRep, parentContext: Context): Span {
  const span = trace.getTracer(TRACER_NAME).startSpan(`chat ${config.model.name}`, undefined, parentContext);
  span.setAttribute('gen_ai.operation.name', 'chat');
  setModelIdentityAttributes(span, servingProvider(config), config.model.name, 'langchain');
  return span;
}

function finishRootSpan(span: Span, config: AiConfigRep, runUsage: SpanUsage): void {
  span.setAttribute('gen_ai.response.model', config.model.name);
  setUsageSpanAttributes(span, runUsage);
}

export function finishModelSpan(
  span: Span,
  config: AiConfigRep,
  usage: Record<string, unknown>,
  finishReasons?: string[],
): void {
  span.setAttribute('gen_ai.response.model', config.model.name);
  // An array because one response may hold several choices; the providers used here return one.
  if (finishReasons?.length) span.setAttribute('gen_ai.response.finish_reasons', finishReasons);
  // Zeros when the provider reported nothing, unlike the run accumulator: a span always carries the
  // complete attribute set, because an absent one drops it from the queries that group on them.
  setUsageSpanAttributes(span, langChainSpanUsage(usage) ?? { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 });
  span.setStatus({ code: SpanStatusCode.OK });
  span.end();
}

export function startToolSpan(toolName: string, toolCallId: string, parentContext: Context): Span {
  const span = trace.getTracer(TRACER_NAME).startSpan(`execute_tool ${toolName}`, undefined, parentContext);
  span.setAttribute('gen_ai.operation.name', 'execute_tool');
  span.setAttribute('gen_ai.tool.name', toolName);
  span.setAttribute('gen_ai.tool.call.id', toolCallId);
  return span;
}

/**
 * Ends a failed tool call's span ERROR. A tool that failed on its own is `tool_error`; one the call's
 * cancellation stopped (an abort error, or any failure once the run's signal has aborted) is
 * `cancelled`, which wins when both apply. The recorded exception stays beside the label.
 */
function failToolSpan(span: Span, error: unknown, runAborted = false): void {
  markSpanFailed(span, error, runAborted ? 'cancelled' : 'tool_error');
  span.end();
}

/**
 * `endedSpans` is passed only from the streaming path, where a `finally` may race this to the same
 * span; elsewhere there is exactly one end and the tracker is unnecessary.
 */
export function failSpan(span: Span, error: unknown, endedSpans?: Set<Span>, type?: string): void {
  markSpanFailed(span, error, type);
  if (endedSpans) endSpanOnce(span, endedSpans);
  else span.end();
}

// LangChain's LLMResult carries usage either on each generation's message (`usage_metadata`) or,
// for some providers, in `llmOutput.tokenUsage`. Prefer the former, fall back to the latter.
// biome-ignore lint/suspicious/noExplicitAny: LangChain LLMResult usage fields are not fully typed
export function extractLLMUsage(output: any): Record<string, unknown> {
  const generations = (output?.generations ?? []).flat?.() ?? [];
  for (const gen of generations) {
    const usageMetadata = gen?.message?.usage_metadata;
    if (usageMetadata) return usageMetadata as Record<string, unknown>;
  }
  const tokenUsage = output?.llmOutput?.tokenUsage ?? output?.llmOutput?.usage;
  if (tokenUsage) {
    return {
      input_tokens: tokenUsage.promptTokens ?? tokenUsage.prompt_tokens ?? tokenUsage.input_tokens,
      output_tokens: tokenUsage.completionTokens ?? tokenUsage.completion_tokens ?? tokenUsage.output_tokens,
    };
  }
  return {};
}

/**
 * Builds a LangChain callback handler that maps the agent's LLM and tool lifecycle onto OTel spans:
 * one `chat` child span per model turn, one `execute_tool` child span per tool call. Spans are keyed
 * by the callback `runId` so concurrent tools don't collide.
 */
export function buildSpanCallbacks(
  config: AiConfigRep,
  parentContext: Context,
  captureContent = false,
  toolDefinitions: ReadonlyArray<ToolDefinitionInput> = [],
  toolKeys: ReadonlyMap<string, string> = new Map(),
  /** The handler's variables, so a run that fails or is cancelled can report what its turns spent. */
  variables?: Record<string, unknown>,
) {
  const modelSpans = new Map<string, Span>();
  const toolSpans = new Map<string, Span>();
  const spanMessages = (messages: unknown[]) => {
    const converted = langChainSpanMessages(messages);
    for (const message of converted.messages) {
      for (const part of message.parts) {
        if (part.type === 'tool_call') part.name = toolKeys.get(part.name) ?? part.name;
      }
    }
    return converted;
  };
  /**
   * The run total, accumulated per completed model turn.
   *
   * The success path sums `usage_metadata` over `result.messages` instead, which is the same set of
   * numbers reached from the other side. This exists for the path where there is no `result`: when
   * `invoke()` throws, the turns that did complete were still billed, and `handleLLMEnd` is the only
   * place their usage was ever visible.
   */
  const runUsage = createRunUsage();
  // Aborts when the caller cancels the run (a shadow's timeout), so the run fails as `cancelled`.
  const signal = reportSpentUsage(variables, runUsage);

  const startModel = (runId: string, messages?: unknown) => {
    if (modelSpans.has(runId)) return;
    const span = startModelSpan(config, parentContext);
    if (captureContent) {
      // `handleChatModelStart` hands over `BaseMessage[][]` — one list per generation. The agent
      // graph sends a single list, and flattening keeps a multi-generation caller from losing turns.
      const flat = Array.isArray(messages) ? (messages as unknown[]).flat() : [];
      const turnInput = spanMessages(flat);
      setInputContentAttributes(span, captureContent, {
        systemInstructions: turnInput.systemInstructions,
        messages: turnInput.messages,
        toolDefinitions,
      });
    }
    modelSpans.set(runId, span);
  };

  /** The generated messages of an `LLMResult`, which is where a turn's real output lives. */
  const generatedMessages = (output: unknown): unknown[] => {
    const generations = (output as { generations?: unknown } | undefined)?.generations;
    if (!Array.isArray(generations)) return [];
    return generations
      .flat()
      .map((generation) => (generation as { message?: unknown } | undefined)?.message)
      .filter(Boolean);
  };

  return {
    callbacks: [
      {
        // Every callback below must stay synchronous. LangChain wraps a plain callbacks object via
        // `BaseCallbackHandler.fromMethods`, where `awaitHandlers` defaults to false, so callbacks
        // are dispatched onto a queue the caller never awaits. That queue is `autoStart: true`, so a
        // synchronous callback still runs to completion before the surrounding `invoke()` resolves —
        // an `async` one would not, and its span could be lost when a short-lived process exits.
        // `__tests__/callbacks.test.ts` pins this against LangChain's real callback machinery.
        handleChatModelStart: (_llm: unknown, messages: unknown, runId: string) => startModel(runId, messages),
        handleLLMStart: (_llm: unknown, _prompts: unknown, runId: string) => startModel(runId),
        // biome-ignore lint/suspicious/noExplicitAny: LLMResult shape handled by extractLLMUsage
        handleLLMEnd: (output: any, runId: string) => {
          const span = modelSpans.get(runId);
          if (!span) return;
          modelSpans.delete(runId);
          if (captureContent) {
            setOutputContentAttributes(span, captureContent, spanMessages(generatedMessages(output)).messages);
          }
          const turnUsage = extractLLMUsage(output);
          runUsage.add(langChainSpanUsage(turnUsage));
          finishModelSpan(span, config, turnUsage, langChainFinishReasons(output));
        },
        handleLLMError: (err: Error, runId: string) => {
          const span = modelSpans.get(runId);
          if (!span) return;
          modelSpans.delete(runId);
          failSpan(span, err);
        },
        handleToolStart: (
          tool: { name?: string; id?: string[] },
          input: string,
          runId: string,
          _parentRunId?: string,
          _tags?: string[],
          _metadata?: Record<string, unknown>,
          runName?: string,
          toolCallId?: string,
        ) => {
          const toolName = runName ?? tool?.name ?? tool?.id?.at(-1) ?? 'tool';
          const span = startToolSpan(toolKeys.get(toolName) ?? toolName, toolCallId ?? runId, parentContext);
          setToolCallContentAttributes(span, captureContent, { arguments: input });
          toolSpans.set(runId, span);
        },
        handleToolEnd: (output: unknown, runId: string) => {
          const span = toolSpans.get(runId);
          if (!span) return;
          toolSpans.delete(runId);
          setToolCallContentAttributes(span, captureContent, { result: output });
          span.setStatus({ code: SpanStatusCode.OK });
          span.end();
        },
        handleToolError: (err: Error, runId: string) => {
          const span = toolSpans.get(runId);
          if (!span) return;
          toolSpans.delete(runId);
          failToolSpan(span, err, signal?.aborted);
        },
      },
    ],
    closeOpenSpans(error: unknown) {
      for (const span of modelSpans.values()) failSpan(span, error);
      for (const span of toolSpans.values()) {
        failToolSpan(span, error, signal?.aborted);
      }
      modelSpans.clear();
      toolSpans.clear();
    },
    // Abandoning the stream cancels the call: every open span ends ERROR `cancelled`, marked abandoned.
    abandonOpenSpans() {
      for (const span of [...modelSpans.values(), ...toolSpans.values()]) endSpanOnce(span, new Set(), true);
      modelSpans.clear();
      toolSpans.clear();
    },
    runUsage,
    signal,
  };
}

export type LangChainModelSource = BaseChatModel | ((config: AiConfigRep) => BaseChatModel | Promise<BaseChatModel>);

function modelConstructorArgs(
  config: AiConfigRep,
  fallbackName: string,
  modelClass: LangChainModelClass,
): Record<string, unknown> {
  // Name from the config always wins; `model` is never on a forwarded-keys list anyway.
  return {
    ...modelConstructorParameters(config.model?.parameters, modelClass),
    model: resolvedModelName(config, fallbackName),
  };
}

/**
 * The chat model for one config: the caller's `llm` if given, otherwise the default model for
 * `config.provider.name`, with its mapped parameters and the error that names a missing optional
 * package. `toLangGraph` builds each node's default model through this too, so a graph node gets
 * the same model a single-agent call on that config would. Package-internal; not exported from the
 * package index.
 */
export async function resolveBaseModel(aiConfig: AiConfigRep, llm?: LangChainModelSource): Promise<BaseChatModel> {
  const invocation = configForModelCall(aiConfig);
  if (typeof llm === 'function') return llm(invocation);
  if (llm) return llm;
  const provider = (invocation.provider?.name ?? '').toLowerCase();
  if (provider === 'anthropic') {
    let mod: typeof import('@langchain/anthropic');
    try {
      mod = await import('@langchain/anthropic');
    } catch (cause) {
      throw new Error(
        'Using Anthropic models requires @langchain/anthropic. Install it with: npm install @langchain/anthropic',
        { cause },
      );
    }
    // biome-ignore lint/suspicious/noExplicitAny: constructor fields are narrowed per model class in modelConstructorParameters
    return new mod.ChatAnthropic(modelConstructorArgs(invocation, 'claude-3-5-sonnet-20241022', 'anthropic') as any);
  }
  if (provider === 'bedrock') {
    // biome-ignore lint/suspicious/noExplicitAny: @langchain/aws loaded via dynamic import with no static types
    let mod: any;
    try {
      mod = await import('@langchain/aws');
    } catch (cause) {
      throw new Error('Using Bedrock models requires @langchain/aws. Install it with: npm install @langchain/aws', {
        cause,
      });
    }
    // biome-ignore lint/suspicious/noExplicitAny: constructor fields are narrowed per model class in modelConstructorParameters
    return new mod.ChatBedrockConverse(modelConstructorArgs(invocation, '', 'bedrock') as any);
  }
  if (provider === 'gemini') {
    // biome-ignore lint/suspicious/noExplicitAny: @langchain/google-genai loaded via dynamic import with no static types
    let mod: any;
    try {
      mod = await import('@langchain/google-genai');
    } catch (cause) {
      throw new Error(
        'Using Gemini models requires @langchain/google-genai. Install it with: npm install @langchain/google-genai',
        { cause },
      );
    }
    const apiKey = geminiApiKey();
    const fields = { ...modelConstructorArgs(invocation, 'gemini-2.5-flash', 'gemini'), ...(apiKey ? { apiKey } : {}) };
    return adaptGeminiModel(new mod.ChatGoogleGenerativeAI(fields));
  }
  // biome-ignore lint/suspicious/noExplicitAny: constructor fields are narrowed per model class in modelConstructorParameters
  return new ChatOpenAI(modelConstructorArgs(invocation, 'gpt-4o', 'openai') as any);
}

const buildAgentTools = (
  configTools: Record<string, Tool>,
  toolHandlers: Record<string, ToolHandlerFn | NativeTool>,
  aliases: ReadonlyMap<string, string>,
) =>
  Object.entries(configTools)
    .filter(([name]) => Object.hasOwn(toolHandlers, name) && isFunctionTool(name, toolHandlers[name]))
    .map(([name, toolConfig]) =>
      tool(
        async (args: Record<string, unknown>) => {
          const result = await (toolHandlers[name] as (...args: unknown[]) => unknown)(args);
          return toolResultString(result);
        },
        {
          name: aliases.get(name) ?? name,
          description: toolConfig.description ?? '',
          // biome-ignore lint/suspicious/noExplicitAny: LangChain tool schema type does not accept Record<string, unknown>
          schema: toolConfig.parameters as any,
        },
      ),
    );

const extractSystemPrompt = (config: AiConfigRep, variables: Record<string, unknown>): string | undefined => {
  if (config.instructions) {
    return parseTemplate(config.instructions, variables);
  }
  if (config.messages) {
    const systemMessages = config.messages.filter((m) => m.role === 'system');
    if (systemMessages.length > 0) {
      return parseTemplate(systemMessages.map((m) => m.content).join('\n'), variables);
    }
  }
  return undefined;
};

/** Non-system config conversation messages, template-applied, in canonical form. */
const configConversationTurns = (config: AiConfigRep, variables: Record<string, unknown>): ConfigTurn[] =>
  (config.messages ?? [])
    .filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role as 'user' | 'assistant', content: parseTemplate(m.content, variables) }));

const buildInitialMessages = (
  config: AiConfigRep,
  userInput: string,
  variables: Record<string, unknown>,
  history?: Message[],
): BaseMessage[] => {
  // With history, the whole conversation is composed as LangChain messages — the
  // framework's native input path. `config.instructions` / system messages stay
  // on `systemPrompt`; history never becomes system-prompt text.
  if (history && history.length > 0) {
    return toLangChainMessages(
      composeHistory({
        history,
        userInput,
        configMessages: config.instructions ? [] : configConversationTurns(config, variables),
      }),
    );
  }

  const messages: BaseMessage[] = [];

  // system-role messages are passed via systemPrompt to createAgent; only
  // include user/assistant history here
  if (config.messages) {
    for (const msg of configConversationTurns(config, variables)) {
      messages.push(msg.role === 'user' ? new HumanMessage(msg.content) : new AIMessage(msg.content));
    }
  }

  const lastNonSystem = [...messages].reverse().find((m) => m._getType() !== 'system');
  if (lastNonSystem?._getType() !== 'human') {
    messages.push(new HumanMessage(userInput));
  }
  return messages;
};

/** The catalog handed to `createAgent`, so a `chat` span reports what the model could call. */
const toToolDefinitions = (configTools: Record<string, Tool> | undefined): ToolDefinitionInput[] =>
  Object.entries(configTools ?? {}).map(([name, tool]) => ({
    name: tool.name ?? name,
    description: tool.description,
    parameters: tool.parameters,
  }));

/** `llm` may be a chat model, or `(config) => model` so `model.parameters` can be applied unchanged. */
export function createLangChainAgentsHandler(
  llm?: LangChainModelSource,
  options: ContentCaptureOptions & { providers?: readonly string[] } = {},
): ProviderHandler {
  reportUsage('langchain-agents.createLangChainAgentsHandler', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  return createLangChainAgentsHandlerInternal(llm, options);
}

/** `createLangChainAgentsHandler` without the `$ld:ai:sdk:usage` report. Package-internal; not exported from the package index. */
export function createLangChainAgentsHandlerInternal(
  llm?: LangChainModelSource,
  { captureContent, providers }: ContentCaptureOptions & { providers?: readonly string[] } = {},
): ProviderHandler {
  const handler = createHandlerInternal(
    ['*', 'agent'],
    async (
      config: AiConfigRep,
      userInput = '',
      toolHandlers: Record<string, ToolHandlerFn | NativeTool> = {},
      variables: Record<string, unknown> = {},
      history?: Message[],
    ) => {
      // Resolved per run, not per factory call, so a `configure()` after construction applies.
      const captureContent = handler.captureContent === true;
      return trace.getTracer(TRACER_NAME).startActiveSpan('invoke_agent', async (span) => {
        span.setAttribute('gen_ai.operation.name', 'invoke_agent');
        setModelIdentityAttributes(span, servingProvider(config), config.model.name, 'langchain');
        setLdSpanAttributes(span, variables);
        // Explicit rather than a bare `context.active()`: the active context only carries this
        // span while an OTel ContextManager is registered, so a host app that installs its own
        // TracerProvider without one would otherwise get a flat trace.
        const parentContext = trace.setSpan(context.active(), span);

        let systemPrompt = extractSystemPrompt(config, variables);
        if (config.outputFormat) {
          const schemaInstruction = `Respond with valid JSON matching this schema:\n${JSON.stringify(config.outputFormat)}`;
          systemPrompt = systemPrompt ? `${systemPrompt}\n\n${schemaInstruction}` : schemaInstruction;
        }
        const initialMessages = buildInitialMessages(config, userInput, variables, history);
        if (captureContent) {
          setInputContentAttributes(span, captureContent, {
            systemInstructions: systemPrompt,
            messages: langChainSpanMessages(initialMessages).messages,
          });
        }

        const aliases = novaToolAliases(config);
        const spanCallbacks = buildSpanCallbacks(
          config,
          parentContext,
          captureContent,
          toToolDefinitions(config.tools),
          libraryToolKeys(aliases),
          variables,
        );
        try {
          // Inside the try so a missing provider package or key fails and ends the root span.
          const baseModel = await resolveBaseModel(config, llm);
          const tools = config.tools ? buildAgentTools(config.tools, toolHandlers, aliases) : [];
          const agent = createAgent({ model: baseModel, tools, ...(systemPrompt ? { systemPrompt } : {}) });
          const result = await agent.invoke(
            { messages: initialMessages },
            { callbacks: spanCallbacks.callbacks, ...(spanCallbacks.signal && { signal: spanCallbacks.signal }) },
          );

          const runUsage = createRunUsage();
          for (const msg of result.messages as BaseMessage[]) {
            // biome-ignore lint/suspicious/noExplicitAny: LangChain BaseMessage does not expose usage_metadata in public types
            const usage = (msg as any).usage_metadata;
            if (usage) {
              runUsage.add(langChainSpanUsage(usage));
            }
          }

          const lastMessage: BaseMessage = result.messages[result.messages.length - 1];
          const output = langChainContentText(lastMessage.content);

          setOutputContentAttributes(span, captureContent, [
            { role: 'assistant', parts: [{ type: 'text', content: output }] },
          ]);
          finishRootSpan(span, config, runUsage.total);
          span.setStatus({ code: SpanStatusCode.OK });
          span.end();
          return { output, usage: toHandlerUsage(runUsage.total) };
        } catch (err) {
          spanCallbacks.closeOpenSpans(err);
          // There is no `result` to sum, so the run total comes from the callbacks, which saw every
          // turn that did complete. Those tokens were billed and the root is the only span a
          // config-scoped cost query can find them on.
          if (spanCallbacks.runUsage.reported) {
            finishRootSpan(span, config, spanCallbacks.runUsage.total);
          }
          failSpan(span, err);
          throw err;
        }
      });
    },
    async function* streamHandler(
      config: AiConfigRep,
      userInput = '',
      toolHandlers: Record<string, ToolHandlerFn | NativeTool> = {},
      variables: Record<string, unknown> = {},
      history?: Message[],
    ) {
      const captureContent = handler.captureContent === true;
      const span = trace.getTracer(TRACER_NAME).startSpan('invoke_agent');
      span.setAttribute('gen_ai.operation.name', 'invoke_agent');
      setModelIdentityAttributes(span, servingProvider(config), config.model.name, 'langchain');
      setLdSpanAttributes(span, variables);
      const parentContext = trace.setSpan(context.active(), span);

      // A consumer that `break`s out of `for await`, or throws inside the loop body, makes this
      // generator run `finally` without ever entering `catch`. Without the cleanup there the root
      // span is never ended, so it is never exported, and the whole run disappears from AI Config
      // Monitoring along with the `feature_flag` event it carries.
      const endedSpans = new Set<Span>();

      const systemPrompt = extractSystemPrompt(config, variables);
      const initialMessages = buildInitialMessages(config, userInput, variables, history);
      if (captureContent) {
        setInputContentAttributes(span, captureContent, {
          systemInstructions: systemPrompt,
          messages: langChainSpanMessages(initialMessages).messages,
        });
      }

      const aliases = novaToolAliases(config);
      const spanCallbacks = buildSpanCallbacks(
        config,
        parentContext,
        captureContent,
        toToolDefinitions(config.tools),
        libraryToolKeys(aliases),
        variables,
      );
      try {
        const baseModel = await resolveBaseModel(config, llm);
        const tools = config.tools ? buildAgentTools(config.tools, toolHandlers, aliases) : [];
        const agent = createAgent({ model: baseModel, tools, ...(systemPrompt ? { systemPrompt } : {}) });

        const runUsage = createRunUsage();
        let fullOutput = '';

        // agent.stream() yields state updates per graph step
        for await (const stepState of await agent.stream(
          { messages: initialMessages },
          { callbacks: spanCallbacks.callbacks },
        )) {
          // Each step yields { [nodeName]: { messages: BaseMessage[] } }
          // biome-ignore lint/suspicious/noExplicitAny: LangChain agent stream step state type is not publicly typed
          for (const stepMessages of Object.values(stepState) as any[]) {
            const msgs: BaseMessage[] = stepMessages?.messages ?? [];
            for (const msg of msgs) {
              // biome-ignore lint/suspicious/noExplicitAny: LangChain BaseMessage does not expose usage_metadata in public types
              const usage = (msg as any).usage_metadata;
              runUsage.add(langChainSpanUsage(usage));
              // Yield text content from AI messages (complete turns)
              if (msg._getType() === 'ai') {
                const text = langChainContentText(msg.content);
                if (text) {
                  yield { type: 'chunk' as const, text };
                  fullOutput = text;
                }
              }
            }
          }
        }

        setOutputContentAttributes(span, captureContent, [
          { role: 'assistant', parts: [{ type: 'text', content: fullOutput }] },
        ]);
        finishRootSpan(span, config, runUsage.total);
        span.setStatus({ code: SpanStatusCode.OK });
        endSpanOnce(span, endedSpans);

        yield {
          type: 'done' as const,
          output: fullOutput,
          usage: toHandlerUsage(runUsage.total),
        };
      } catch (err) {
        spanCallbacks.closeOpenSpans(err);
        if (spanCallbacks.runUsage.reported) finishRootSpan(span, config, spanCallbacks.runUsage.total);
        failSpan(span, err, endedSpans);
        throw err;
      } finally {
        // A no-op on the success and failure paths; on abandonment it is the only chance to close
        // the tree, including any chat span whose LangChain end-callback never fired. An abandoned
        // stream still spent whatever its completed turns cost, and nothing else will report it.
        if (!endedSpans.has(span)) {
          spanCallbacks.abandonOpenSpans();
          if (spanCallbacks.runUsage.reported) finishRootSpan(span, config, spanCallbacks.runUsage.total);
        }
        endSpanOnce(span, endedSpans, true);
      }
    },
    captureContent,
    providers,
  );
  return handler;
}

export const langchainAgents = (
  configKey: string,
  userInput: string,
  context: LDContext,
  // `captureContent` and `providers` configure the handler; `variables` belongs to the invocation.
  // Passing any of them through to `config()` drops it — which is how a `{{user_input}}` placeholder
  // used to reach the model unsubstituted whenever a caller used one of these wrappers instead of
  // `config().invoke()`.
  {
    captureContent,
    providers,
    variables,
    ...options
  }: Omit<Parameters<typeof config>[0], 'handler' | 'key'> &
    ContentCaptureOptions & {
      /** Provider names this wildcard accepts. Forwarded to the handler, not to `config`. */
      providers?: readonly string[];
      /** Template variables for the config's prompt. Forwarded to `invoke`, not to `config`. */
      variables?: Record<string, unknown>;
    } = {},
) => {
  reportUsage('langchain-agents.langchainAgents', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  return configInternal({
    ...options,
    key: configKey,
    handler: createLangChainAgentsHandlerInternal(undefined, { captureContent, providers }),
  }).invoke(userInput, context, variables);
};
