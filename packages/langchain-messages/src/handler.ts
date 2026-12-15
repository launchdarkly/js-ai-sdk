import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, type BaseMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import {
  type AiConfigRep,
  type CanonicalTurn,
  type ContentCaptureOptions,
  composeHistory,
  type config,
  configInternal,
  createHandlerInternal,
  createRunUsage,
  endSpanOnce,
  imageBlockToUrl,
  isContentBlocks,
  isFunctionTool,
  type LDContext,
  langChainContentText,
  langChainFinishReasons,
  langChainSpanMessages,
  langChainSpanUsage,
  type Message,
  type MessageContent,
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
  toolResultString,
  validateMaxRetries,
} from '@launchdarkly/ai-server';
import { type Context, context, type Span, SpanStatusCode, trace } from '@opentelemetry/api';
import { adaptGeminiModel, geminiApiKey } from './gemini.js';
import { type LangChainModelClass, modelConstructorParameters } from './model-parameters.js';
import { LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION } from './version.js';

const TRACER_NAME = '@launchdarkly/ai-langchain-messages';

/**
 * Coerces a provider-reported token count to a finite number, defaulting to 0.
 *
 * Provider SDKs report usage as loosely-typed bags where a field may be absent, null, or a
 * partially-populated streaming value. An emitted `NaN` is worse than an emitted 0: `trackTokens`
 * guards on `total > 0`, and `NaN > 0` is false, so the metric is dropped silently rather than
 * reported low.
 *
 * Deliberately local rather than imported from the core package. It carries no LaunchDarkly or AI
 * meaning, so exporting it would make a generic numeric coercion part of that package's published
 * API and bind it to semver for the life of the SDK.
 */
function numberOrZero(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * The configured provider, lower-cased, for `gen_ai.provider.name`.
 *
 * `gen_ai.provider.name` names who served the request, and its semconv enum has no `langchain`
 * member — LangChain is the framework, not the provider. Empty or missing names fall back to
 * `openai`, and Bedrock and Gemini are written `aws.bedrock` and `gcp.gemini`, their semconv values. `gen_ai.system` keeps the `langchain` value the handler shipped, so existing
 * dashboards do not break.
 */
function servingProvider(config: AiConfigRep): string {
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
function startModelSpan(config: AiConfigRep, parentContext: Context): Span {
  const span = trace.getTracer(TRACER_NAME).startSpan(`chat ${config.model.name}`, undefined, parentContext);
  span.setAttribute('gen_ai.operation.name', 'chat');
  setModelIdentityAttributes(span, servingProvider(config), config.model.name, 'langchain');
  return span;
}

// LangChain normalizes provider usage into `usage_metadata`, where `input_tokens` is the total input
// (cached tokens already included, as with OpenAI). We surface the cache breakdown from
// `input_token_details` for cross-handler parity, but never add it on top of the input total.
function finishModelSpan(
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

function finishRootSpan(span: Span, config: AiConfigRep, runUsage: SpanUsage): void {
  span.setAttribute('gen_ai.response.model', config.model.name);
  setUsageSpanAttributes(span, runUsage);
}

function startToolSpan(toolName: string, toolCallId: string, parentContext: Context): Span {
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
  markSpanFailed(span, error, runAborted || isAbortError(error) ? 'cancelled' : 'tool_error');
  span.end();
}

/** Whether `error`, or its `cause`, is an abort: an `AbortError`, or the OpenAI and Anthropic SDKs' `APIUserAbortError`. */
function isAbortError(error: unknown): boolean {
  for (let e = error as { name?: unknown; cause?: unknown } | null | undefined, depth = 0; e && depth < 3; depth++) {
    if (e.name === 'AbortError' || e.name === 'APIUserAbortError') return true;
    e = e.cause as typeof e;
  }
  return false;
}

/**
 * `endedSpans` is passed only from the streaming path, where a `finally` may race this to the
 * same span; elsewhere there is exactly one end and the tracker is unnecessary.
 */
function failSpan(span: Span, error: unknown, endedSpans?: Set<Span>): void {
  markSpanFailed(span, error);
  if (endedSpans) endSpanOnce(span, endedSpans);
  else span.end();
}

type LangChainToolDef = {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
};

/**
 * Normalizes a config outputFormat schema for use with LangChain.
 * The flag may store outputFormat with `type: "json_schema"` (the OpenAI Responses API
 * format descriptor), which is not a valid JSON Schema type. We replace it with "object"
 * when properties are present so LangChain's schema validator accepts it.
 */
function normalizeOutputSchema(schema: Record<string, unknown>): Record<string, unknown> {
  if (schema.type === 'json_schema' && schema.properties) {
    return { ...schema, type: 'object' };
  }
  return schema;
}

/**
 * A pre-built chat model, or a function that builds one after the AI config is evaluated.
 *
 * Pass a function when the model must see `config.model.parameters` (temperature, thinking, …).
 * A constructed instance cannot, because it is created before flag evaluation. Do not pass a
 * constructor class — `typeof ChatAnthropic === 'function'` would call it with the config object.
 */
export type LangChainModelSource = BaseChatModel | ((config: AiConfigRep) => BaseChatModel | Promise<BaseChatModel>);

function modelConstructorArgs(
  config: AiConfigRep,
  fallbackName: string,
  modelClass: LangChainModelClass,
  maxRetries: number | undefined,
): Record<string, unknown> {
  // Name from the config always wins; `model` is never on a forwarded-keys list anyway.
  return {
    ...modelConstructorParameters(config.model?.parameters, modelClass),
    model: resolvedModelName(config, fallbackName),
    // From the handler's options, never from model.parameters, which excludes it above. Set only
    // when given, so an omitted value keeps each chat model's own default.
    ...(maxRetries !== undefined ? { maxRetries } : {}),
  };
}

/**
 * Resolves the LangChain chat model to use for a request.
 * A function in `llm` is called with the evaluated config. An instance is used as-is.
 * Otherwise, the provider and model name from the AI config are used to
 * instantiate the appropriate model via a dynamic import, so that none of
 * @langchain/openai, @langchain/anthropic, @langchain/aws, and @langchain/google-genai is a hard
 * dependency. Only the model class's allowlisted model.parameters are passed; see
 * modelConstructorParameters. `maxRetries`, when set, is passed to whichever class is built.
 */
async function resolveBaseModel(
  config: AiConfigRep,
  llm: LangChainModelSource | undefined,
  maxRetries: number | undefined,
): Promise<BaseChatModel> {
  const invocation = configForModelCall(config);
  if (typeof llm === 'function') return llm(invocation);
  if (llm) return llm;
  const providerName = (invocation.provider?.name ?? '').toLowerCase();
  if (providerName === 'anthropic') {
    // biome-ignore lint/suspicious/noExplicitAny: @langchain/anthropic loaded via dynamic import with no static types
    let mod: any;
    try {
      mod = await import('@langchain/anthropic');
    } catch (cause) {
      throw new Error(
        'Using Anthropic models requires @langchain/anthropic. Install it with: npm install @langchain/anthropic',
        { cause },
      );
    }
    return new mod.ChatAnthropic(
      modelConstructorArgs(invocation, 'claude-3-5-sonnet-20241022', 'anthropic', maxRetries),
    );
  }
  if (providerName === 'bedrock') {
    // biome-ignore lint/suspicious/noExplicitAny: @langchain/aws loaded via dynamic import with no static types
    let mod: any;
    try {
      mod = await import('@langchain/aws');
    } catch (cause) {
      throw new Error('Using Bedrock models requires @langchain/aws. Install it with: npm install @langchain/aws', {
        cause,
      });
    }
    return new mod.ChatBedrockConverse(modelConstructorArgs(invocation, '', 'bedrock', maxRetries));
  }
  if (providerName === 'gemini') {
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
    const fields = {
      ...modelConstructorArgs(invocation, 'gemini-2.5-flash', 'gemini', maxRetries),
      ...(apiKey ? { apiKey } : {}),
    };
    return adaptGeminiModel(new mod.ChatGoogleGenerativeAI(fields));
  }
  // biome-ignore lint/suspicious/noExplicitAny: @langchain/openai loaded via dynamic import with no static types
  let mod: any;
  try {
    mod = await import('@langchain/openai');
  } catch (cause) {
    throw new Error('Using OpenAI models requires @langchain/openai. Install it with: npm install @langchain/openai', {
      cause,
    });
  }
  return new mod.ChatOpenAI(modelConstructorArgs(invocation, 'gpt-4o', 'openai', maxRetries));
}

/**
 * Where `@langchain/google-genai` keeps the thought signature Gemini returns with each function
 * call, keyed by tool call id, on `additional_kwargs`. It reads the map back from the assistant
 * message on the next turn. Without it, Gemini 3 models get a placeholder signature and lose the
 * reasoning behind the call.
 */
const GEMINI_THOUGHT_SIGNATURES_KEY = '__gemini_function_call_thought_signatures__';

const buildTools = (
  configTools: Record<string, Tool>,
  toolHandlers: Record<string, ToolHandlerFn | NativeTool>,
): { tools: LangChainToolDef[]; executableTools: Map<string, ToolHandlerFn> } => {
  const executableTools = new Map<string, ToolHandlerFn>();
  const tools = Object.entries(configTools).flatMap<LangChainToolDef>(([name, toolConfig]) => {
    if (!Object.hasOwn(toolHandlers, name)) return [];
    const handler = toolHandlers[name];
    if (!isFunctionTool(name, handler)) return [];
    executableTools.set(name, handler);
    return [
      {
        type: 'function',
        function: {
          name,
          description: toolConfig.description ?? '',
          parameters: toolConfig.parameters as Record<string, unknown>,
        },
      },
    ];
  });
  return { tools, executableTools };
};

const buildMessages = (
  config: AiConfigRep,
  userInput: string,
  variables: Record<string, unknown>,
  history?: Message[],
): BaseMessage[] => {
  const messages: BaseMessage[] = [];
  const configMessages: Array<{ role: 'user' | 'assistant'; content: string }> = [];

  if (config.messages && config.messages.length > 0) {
    const systemMessages = config.messages.filter((m) => m.role === 'system');
    const conversationMessages = config.messages.filter((m) => m.role !== 'system');

    if (systemMessages.length > 0) {
      messages.push(new SystemMessage(parseTemplate(systemMessages.map((m) => m.content).join('\n'), variables)));
    }

    for (const msg of conversationMessages) {
      const content = parseTemplate(msg.content, variables);
      if (msg.role === 'user' || msg.role === 'assistant') configMessages.push({ role: msg.role, content });
    }
  } else if (config.instructions) {
    messages.push(new SystemMessage(parseTemplate(config.instructions, variables)));
  }

  const toLangChainContent = (content: MessageContent) => {
    if (!isContentBlocks(content)) return content;
    return content.map((block) =>
      block.type === 'text'
        ? { type: 'text' as const, text: block.text }
        : { type: 'image_url' as const, image_url: { url: imageBlockToUrl(block) } },
    );
  };

  const appendTurn = (turn: CanonicalTurn) => {
    const content = toLangChainContent(turn.content);
    if (turn.role === 'user') {
      messages.push(new HumanMessage({ content }));
    } else {
      messages.push(new AIMessage({ content }));
    }
  };

  if (history && history.length > 0) {
    for (const turn of composeHistory({ history, userInput, configMessages })) appendTurn(turn);
    return messages;
  }

  for (const turn of configMessages) appendTurn(turn);

  // Preserve the package's existing no-history behavior. In particular, an empty
  // input still creates a HumanMessage when the config has no conversation turn,
  // while an empty history array remains identical to omitting history.
  const lastNonSystem = [...messages].reverse().find((m) => m._getType() !== 'system');
  if (lastNonSystem?._getType() !== 'human') {
    messages.push(new HumanMessage(userInput));
  }
  return messages;
};

/** The catalog as bound to the model, so the span reports what it could actually call. */
const toToolDefinitions = (tools: LangChainToolDef[]): ToolDefinitionInput[] =>
  tools.map((tool) => ({
    name: tool.function.name,
    description: tool.function.description,
    parameters: tool.function.parameters,
  }));

/** One assistant reply as a canonical output message, tool calls included. */
const assistantOutput = (content: unknown, toolCalls: ReadonlyArray<unknown> | undefined) =>
  langChainSpanMessages([{ _getType: () => 'ai', content, tool_calls: toolCalls ?? [] }]).messages;

/** `llm` may be a chat model, or `(config) => model` so `model.parameters` can be applied unchanged. */
export function createLangChainMessagesHandler(
  llm?: LangChainModelSource,
  options: ContentCaptureOptions & {
    providers?: readonly string[];
    maxRetries?: number;
  } = {},
): ProviderHandler {
  reportUsage('langchain-messages.createLangChainMessagesHandler', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  return createLangChainMessagesHandlerInternal(llm, options);
}

function createLangChainMessagesHandlerInternal(
  llm?: LangChainModelSource,
  {
    captureContent,
    providers,
    maxRetries,
  }: ContentCaptureOptions & { providers?: readonly string[]; maxRetries?: number } = {},
): ProviderHandler {
  // Checked at construction rather than when the first model is built, on the first request.
  validateMaxRetries(maxRetries);
  // Refused rather than ignored: the handler never constructs a model it is given, so the value
  // would go nowhere and the caller would believe their retries had been raised.
  if (llm !== undefined && maxRetries !== undefined) {
    throw new Error(
      'maxRetries applies only to the default chat model. Set maxRetries on the model passed as llm instead.',
    );
  }
  const MAX_STEPS = 10;

  const handler = createHandlerInternal(
    ['*', 'messages'],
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

        const initialMessages = buildMessages(config, userInput, variables, history);
        if (captureContent) {
          const rootInput = langChainSpanMessages(initialMessages);
          setInputContentAttributes(span, captureContent, {
            systemInstructions: rootInput.systemInstructions,
            messages: rootInput.messages,
          });
        }

        const runUsage = createRunUsage();
        // Aborts when the caller cancels the run (a shadow's timeout): the turn fails as `cancelled`.
        const signal = reportSpentUsage(variables, runUsage);
        // Passed only when set, so a model is called exactly as before otherwise.
        const callOptions: [{ signal: AbortSignal }] | [] = signal ? [{ signal }] : [];
        try {
          // Resolved per-request so the correct provider/model from the AI config is used.
          const baseModel = await resolveBaseModel(config, llm, maxRetries);

          const { tools: toolDefs, executableTools } = config.tools
            ? buildTools(config.tools, toolHandlers)
            : { tools: [], executableTools: new Map() };
          const outputFormat = config.outputFormat;
          const normalizedSchema = outputFormat ? normalizeOutputSchema(outputFormat) : undefined;

          // Runs one structured-output turn under its own `chat` child span and returns the raw usage.
          const runStructuredTurn = async (messages: BaseMessage[]) => {
            signal?.throwIfAborted();
            const modelSpan = startModelSpan(config, parentContext);
            if (captureContent) {
              const turnInput = langChainSpanMessages(messages);
              setInputContentAttributes(modelSpan, captureContent, {
                systemInstructions: turnInput.systemInstructions,
                messages: turnInput.messages,
              });
            }
            try {
              // biome-ignore lint/suspicious/noExplicitAny: LangChain BaseChatModel.withStructuredOutput is not in base class types
              const structuredModel = (baseModel as any).withStructuredOutput(normalizedSchema, { includeRaw: true });
              const result = await structuredModel.invoke(messages, ...callOptions);
              // biome-ignore lint/suspicious/noExplicitAny: LangChain structured output raw response type is not public
              const rawUsage = ((result.raw as any)?.usage_metadata ?? {}) as Record<string, unknown>;
              if (captureContent) {
                setOutputContentAttributes(modelSpan, captureContent, [
                  { role: 'assistant', parts: [{ type: 'text', content: JSON.stringify(result.parsed) }] },
                ]);
              }
              finishModelSpan(modelSpan, config, rawUsage, langChainFinishReasons(result.raw));
              return { result, rawUsage };
            } catch (err) {
              failSpan(modelSpan, err);
              throw err;
            }
          };

          // CASE 1: outputFormat only, no tools → withStructuredOutput (all providers)
          if (normalizedSchema && toolDefs.length === 0) {
            const { result, rawUsage } = await runStructuredTurn(initialMessages);
            runUsage.add(langChainSpanUsage(rawUsage));
            setOutputContentAttributes(span, captureContent, [
              { role: 'assistant', parts: [{ type: 'text', content: JSON.stringify(result.parsed) }] },
            ]);
            finishRootSpan(span, config, runUsage.total);
            span.setStatus({ code: SpanStatusCode.OK });
            span.end();
            return {
              output: result.parsed as unknown,
              usage: { input_tokens: runUsage.total.input, output_tokens: runUsage.total.output },
            };
          }

          // CASE 2: tools present → agentic loop, then withStructuredOutput for the final
          // response when outputFormat is set. withStructuredOutput is provider-agnostic and
          // reliable; the preceding tool calls give the model the context it needs.
          // biome-ignore lint/suspicious/noExplicitAny: LangChain BaseChatModel.bindTools is not typed in the base class
          const toolModel: any = toolDefs.length > 0 ? (baseModel as any).bindTools(toolDefs) : baseModel;
          const toolDefinitions = toToolDefinitions(toolDefs);
          const conversationMessages: BaseMessage[] = [...initialMessages];
          let output: unknown = '';
          let steps = 0;

          while (true) {
            signal?.throwIfAborted();
            const modelSpan = startModelSpan(config, parentContext);
            if (captureContent) {
              const turnInput = langChainSpanMessages(conversationMessages);
              setInputContentAttributes(modelSpan, captureContent, {
                systemInstructions: turnInput.systemInstructions,
                messages: turnInput.messages,
                toolDefinitions,
              });
            }
            let response: AIMessage;
            try {
              response = (await toolModel.invoke(conversationMessages, ...callOptions)) as AIMessage;
            } catch (err) {
              failSpan(modelSpan, err);
              throw err;
            }
            const usage = (response.usage_metadata ?? {}) as Record<string, unknown>;
            if (captureContent) {
              setOutputContentAttributes(
                modelSpan,
                captureContent,
                assistantOutput(response.content, response.tool_calls),
              );
            }
            finishModelSpan(modelSpan, config, usage, langChainFinishReasons(response));
            runUsage.add(langChainSpanUsage(usage));

            const toolCalls = response.tool_calls ?? [];

            if (toolCalls.length === 0) {
              if (normalizedSchema) {
                const { result, rawUsage } = await runStructuredTurn(conversationMessages);
                runUsage.add(langChainSpanUsage(rawUsage));
                output = result.parsed;
              } else {
                output = langChainContentText(response.content);
              }
              break;
            }

            if (steps++ >= MAX_STEPS) {
              throw new Error(`Tool loop exceeded the maximum number of steps (${MAX_STEPS})`);
            }

            conversationMessages.push(response);

            const toolResults = await Promise.all(
              toolCalls.map(async (tc) => {
                const toolSpan = startToolSpan(tc.name, tc.id ?? tc.name, parentContext);
                setToolCallContentAttributes(toolSpan, captureContent, { arguments: tc.args });
                try {
                  const handlerFn = executableTools.get(tc.name);
                  if (!handlerFn) {
                    throw new Error(`No handler registered for tool "${tc.name}"`);
                  }
                  const result = await handlerFn(tc.args);
                  setToolCallContentAttributes(toolSpan, captureContent, { result });
                  toolSpan.setStatus({ code: SpanStatusCode.OK });
                  toolSpan.end();
                  return new ToolMessage({ tool_call_id: tc.id ?? tc.name, content: toolResultString(result) });
                } catch (err) {
                  failToolSpan(toolSpan, err, signal?.aborted);
                  throw err;
                }
              }),
            );
            conversationMessages.push(...toolResults);
          }

          const outputStr = typeof output === 'string' ? output : JSON.stringify(output);
          setOutputContentAttributes(span, captureContent, [
            { role: 'assistant', parts: [{ type: 'text', content: outputStr }] },
          ]);
          finishRootSpan(span, config, runUsage.total);
          span.setStatus({ code: SpanStatusCode.OK });
          span.end();
          return { output, usage: { input_tokens: runUsage.total.input, output_tokens: runUsage.total.output } };
        } catch (err) {
          // The turns that completed were billed, and the root is the only span a config-scoped
          // cost query can find them on.
          if (runUsage.reported) finishRootSpan(span, config, runUsage.total);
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
      let openModelSpan: Span | undefined;
      const runUsage = createRunUsage();
      // Aborts when the caller cancels the run (a shadow's timeout): a tool failing after it is `cancelled`.
      const signal = reportSpentUsage(variables, runUsage);

      const initialMessages = buildMessages(config, userInput, variables, history);
      if (captureContent) {
        const rootInput = langChainSpanMessages(initialMessages);
        setInputContentAttributes(span, captureContent, {
          systemInstructions: rootInput.systemInstructions,
          messages: rootInput.messages,
        });
      }

      try {
        // Resolved per-request so the correct provider/model from the AI config is used.
        const baseModel = await resolveBaseModel(config, llm, maxRetries);

        const { tools: toolDefs, executableTools } = config.tools
          ? buildTools(config.tools, toolHandlers)
          : { tools: [], executableTools: new Map() };
        const outputFormat = config.outputFormat;
        const normalizedSchema = outputFormat ? normalizeOutputSchema(outputFormat) : undefined;

        // biome-ignore lint/suspicious/noExplicitAny: LangChain BaseChatModel.bindTools is not typed in the base class
        const toolModel: any = toolDefs.length > 0 ? (baseModel as any).bindTools(toolDefs) : baseModel;
        const toolDefinitions = toToolDefinitions(toolDefs);
        const conversationMessages: BaseMessage[] = [...initialMessages];
        let fullOutput: unknown = '';
        let steps = 0;

        while (true) {
          const modelSpan = startModelSpan(config, parentContext);
          if (captureContent) {
            const turnInput = langChainSpanMessages(conversationMessages);
            setInputContentAttributes(modelSpan, captureContent, {
              systemInstructions: turnInput.systemInstructions,
              messages: turnInput.messages,
              toolDefinitions,
            });
          }
          openModelSpan = modelSpan;
          let accumulatedContent = '';
          // biome-ignore lint/suspicious/noExplicitAny: LangChain tool call objects are not publicly typed
          let accumulatedToolCalls: any[] = [];
          // The cache breakdown has to be accumulated alongside the scalars. LangChain reports it
          // per chunk in `usage_metadata.input_token_details`, and synthesizing a usage bag without
          // it made the streaming span emit `cache_read = 0` where the blocking path emitted the
          // real figure — a zero that reads as "no cached tokens" rather than "not reported".
          // `SpanUsage` rather than `Record<string, number>`: the loose type let a misspelled field
          // compile and silently sum into a key nothing reads.
          const turnUsage: SpanUsage = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
          // Carried forward chunk by chunk for the same reason as the cache breakdown above: only
          // the terminal chunk reports it, and dropping it would make the streaming span omit a
          // finish reason where the blocking path emits the real one.
          let finishReasons: string[] | undefined;
          // The streaming path rebuilds the assistant message from its chunks, so the Gemini thought
          // signatures each chunk carries are collected here and put back on that message.
          const thoughtSignatures: Record<string, unknown> = {};

          try {
            const chunkStream = await toolModel.stream(conversationMessages);
            for await (const chunk of chunkStream) {
              const text = langChainContentText(chunk.content);
              if (text && !normalizedSchema) {
                // Only stream text chunks when there is no structured output schema;
                // structured output is delivered as a whole in the done event.
                yield { type: 'chunk' as const, text };
              }
              accumulatedContent += text;
              if (chunk.usage_metadata) {
                const details = (chunk.usage_metadata.input_token_details ?? {}) as Record<string, unknown>;
                turnUsage.input += numberOrZero(chunk.usage_metadata.input_tokens);
                turnUsage.output += numberOrZero(chunk.usage_metadata.output_tokens);
                turnUsage.cacheRead += numberOrZero(details.cache_read);
                turnUsage.cacheCreation += numberOrZero(details.cache_creation);
              }
              if (chunk.tool_calls?.length) {
                accumulatedToolCalls = chunk.tool_calls;
              }
              finishReasons = langChainFinishReasons(chunk) ?? finishReasons;
              const signatures = chunk.additional_kwargs?.[GEMINI_THOUGHT_SIGNATURES_KEY];
              if (signatures && typeof signatures === 'object' && !Array.isArray(signatures)) {
                Object.assign(thoughtSignatures, signatures);
              }
            }
          } catch (err) {
            // The tracker matters here: the outer `catch` also fails `openModelSpan`, which still
            // points at this span because the line that clears it is unreachable on this path.
            failSpan(modelSpan, err, endedSpans);
            throw err;
          }
          const turnUsageBag = {
            input_tokens: turnUsage.input,
            output_tokens: turnUsage.output,
            input_token_details: { cache_read: turnUsage.cacheRead, cache_creation: turnUsage.cacheCreation },
          };
          if (captureContent) {
            setOutputContentAttributes(
              modelSpan,
              captureContent,
              assistantOutput(accumulatedContent, accumulatedToolCalls),
            );
          }
          finishModelSpan(modelSpan, config, turnUsageBag, finishReasons);
          openModelSpan = undefined;
          // The already-mapped figures, not the bag rebuilt from them: this path summed the chunks
          // into a `SpanUsage` to begin with, so re-parsing its own output would be a round trip
          // whose only effect is another chance to disagree with itself.
          runUsage.add(turnUsage);

          if (accumulatedToolCalls.length === 0) {
            if (normalizedSchema) {
              // Use withStructuredOutput on the accumulated conversation for the final response.
              const structuredSpan = startModelSpan(config, parentContext);
              if (captureContent) {
                const turnInput = langChainSpanMessages(conversationMessages);
                setInputContentAttributes(structuredSpan, captureContent, {
                  systemInstructions: turnInput.systemInstructions,
                  messages: turnInput.messages,
                });
              }
              try {
                // biome-ignore lint/suspicious/noExplicitAny: LangChain BaseChatModel.withStructuredOutput is not in base class types
                const structuredModel = (baseModel as any).withStructuredOutput(normalizedSchema, { includeRaw: true });
                const result = await structuredModel.invoke(conversationMessages);
                // biome-ignore lint/suspicious/noExplicitAny: LangChain structured output raw response type is not public
                const rawUsage = ((result.raw as any)?.usage_metadata ?? {}) as Record<string, unknown>;
                if (captureContent) {
                  setOutputContentAttributes(structuredSpan, captureContent, [
                    { role: 'assistant', parts: [{ type: 'text', content: JSON.stringify(result.parsed) }] },
                  ]);
                }
                finishModelSpan(structuredSpan, config, rawUsage, langChainFinishReasons(result.raw));
                runUsage.add(langChainSpanUsage(rawUsage));
                fullOutput = result.parsed;
              } catch (err) {
                failSpan(structuredSpan, err);
                throw err;
              }
            } else {
              fullOutput = (fullOutput as string) + accumulatedContent;
            }
            break;
          }

          if (steps++ >= MAX_STEPS) {
            throw new Error(`Tool loop exceeded the maximum number of steps (${MAX_STEPS})`);
          }

          fullOutput = (fullOutput as string) + accumulatedContent;
          const assistantMsg = new AIMessage({
            content: accumulatedContent,
            tool_calls: accumulatedToolCalls,
            ...(Object.keys(thoughtSignatures).length > 0
              ? { additional_kwargs: { [GEMINI_THOUGHT_SIGNATURES_KEY]: thoughtSignatures } }
              : {}),
          });
          conversationMessages.push(assistantMsg);

          const toolResults = await Promise.all(
            // biome-ignore lint/suspicious/noExplicitAny: LangChain tool call objects are not publicly typed
            accumulatedToolCalls.map(async (tc: any) => {
              const toolSpan = startToolSpan(tc.name, tc.id ?? tc.name, parentContext);
              setToolCallContentAttributes(toolSpan, captureContent, { arguments: tc.args });
              try {
                const handlerFn = executableTools.get(tc.name);
                if (!handlerFn) {
                  throw new Error(`No handler registered for tool "${tc.name}"`);
                }
                const result = await handlerFn(tc.args);
                setToolCallContentAttributes(toolSpan, captureContent, { result });
                toolSpan.setStatus({ code: SpanStatusCode.OK });
                toolSpan.end();
                return new ToolMessage({ tool_call_id: tc.id ?? tc.name, content: toolResultString(result) });
              } catch (err) {
                failToolSpan(toolSpan, err, signal?.aborted);
                throw err;
              }
            }),
          );
          conversationMessages.push(...toolResults);
        }

        const fullOutputStr = typeof fullOutput === 'string' ? fullOutput : JSON.stringify(fullOutput);
        setOutputContentAttributes(span, captureContent, [
          { role: 'assistant', parts: [{ type: 'text', content: fullOutputStr }] },
        ]);
        finishRootSpan(span, config, runUsage.total);
        span.setStatus({ code: SpanStatusCode.OK });
        endSpanOnce(span, endedSpans);

        yield {
          type: 'done' as const,
          output: fullOutputStr,
          usage: { input_tokens: runUsage.total.input, output_tokens: runUsage.total.output },
        };
      } catch (err) {
        if (openModelSpan) failSpan(openModelSpan, err, endedSpans);
        if (runUsage.reported) finishRootSpan(span, config, runUsage.total);
        failSpan(span, err, endedSpans);
        throw err;
      } finally {
        // A no-op on the success and failure paths; on abandonment it is the only chance to
        // close the tree — and to report what the completed turns already cost.
        if (openModelSpan) endSpanOnce(openModelSpan, endedSpans, true);
        if (!endedSpans.has(span) && runUsage.reported) finishRootSpan(span, config, runUsage.total);
        endSpanOnce(span, endedSpans, true);
      }
    },
    captureContent,
    providers,
  );
  return handler;
}

export const langchainMessages = (
  configKey: string,
  userInput: string,
  context: LDContext,
  // `captureContent` and `providers` configure the handler; `maxRetries` and `variables` are lifted out
  // of `options` and belong to the invocation. Passing any through to `config()`
  // drops it — which is how a `{{user_input}}` placeholder used to reach the model unsubstituted
  // whenever a caller used one of these wrappers instead of `config().invoke()`.
  {
    captureContent,
    providers,
    maxRetries,
    variables,
    ...options
  }: Omit<Parameters<typeof config>[0], 'handler' | 'key'> &
    ContentCaptureOptions & {
      /** Provider names this wildcard accepts. Forwarded to the handler, not to `config`. */
      providers?: readonly string[];
      /** Retry count for the default chat model. See `createLangChainMessagesHandler`. */
      maxRetries?: number;
      /** Template variables for the config's prompt. Forwarded to `invoke`, not to `config`. */
      variables?: Record<string, unknown>;
    } = {},
) => {
  reportUsage('langchain-messages.langchainMessages', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  return configInternal({
    ...options,
    key: configKey,
    handler: createLangChainMessagesHandlerInternal(undefined, { captureContent, providers, maxRetries }),
  }).invoke(userInput, context, variables);
};
