import {
  type AiConfigRep,
  type ContentCaptureOptions,
  composeHistory,
  configInternal,
  contentToText,
  createHandlerInternal,
  endSpanOnce,
  imageBlockToUrl,
  isFunctionTool,
  type LDContext,
  type Message,
  type MessageContent,
  markSpanFailed,
  type NativeTool,
  type ProviderHandler,
  parseTemplate,
  reportSpentUsage,
  reportUsage,
  setInputContentAttributes,
  setLdSpanAttributes,
  setModelIdentityAttributes,
  setOutputContentAttributes,
  setToolCallContentAttributes,
  setUsageSpanAttributes,
  type Tool,
  type ToolHandlerFn,
  textMessage,
  validateMaxRetries,
} from '@launchdarkly/ai-server';
import { type Context, context, type Span, SpanStatusCode, trace } from '@opentelemetry/api';
import OpenAI from 'openai';
import { LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION } from './version.js';

const TRACER_NAME = '@launchdarkly/ai-litellm-messages';
const MAX_STEPS = 10;

type TokenUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
};

type ToolCallDelta = {
  index: number;
  id?: string;
  function?: { name?: string; arguments?: string };
};

type ToolCall = {
  id: string;
  function: { name: string; arguments: string };
};

type ChatCompletion = {
  model?: string;
  usage?: TokenUsage;
  choices?: Array<{
    message?: { content?: string | null; tool_calls?: ToolCall[] };
    delta?: { content?: string; tool_calls?: ToolCallDelta[] };
  }>;
};

type ChatStream = AsyncIterable<ChatCompletion> & {
  controller?: { abort?: () => void };
};

type CompatibleClient = {
  chat: {
    completions: {
      create: (
        request: Record<string, unknown>,
        options?: { signal?: AbortSignal },
      ) => Promise<ChatCompletion | ChatStream>;
    };
  };
};

export interface LiteLLMMessagesOptions extends ContentCaptureOptions {
  apiKey?: string;
  baseURL?: string;
  client?: CompatibleClient;
  clientFactory?: (config: AiConfigRep) => CompatibleClient;
  /**
   * How many times the OpenAI-compatible client the handler builds retries a failed request (a
   * rate limit, a timeout, a 5xx) before the error reaches the handler. Omit it to keep the
   * client's own default of 2. Raise it when many calls share one rate-limit window, as an
   * evaluation run with many concurrent workers does: two retries is thin when a whole batch hits
   * the same window at once. It cannot be combined with `client` or `clientFactory`, because the
   * handler does not build those: set the retry count on that client instead.
   */
  maxRetries?: number;
}

const proxyApiKey = (apiKey?: string) => (apiKey ?? process.env.LITELLM_API_KEY) || 'not-needed';

const toUsage = (usage: TokenUsage | undefined) => ({
  input_tokens: Number(usage?.prompt_tokens ?? 0),
  output_tokens: Number(usage?.completion_tokens ?? 0),
});

/** The run total as `SpanUsage`. LiteLLM reports no cache buckets here. */
const rootUsage = (usage: { input_tokens: number; output_tokens: number }) => ({
  input: usage.input_tokens,
  output: usage.output_tokens,
  cacheRead: 0,
  cacheCreation: 0,
});

const addUsage = (total: { input_tokens: number; output_tokens: number }, usage: TokenUsage | undefined) => {
  const next = toUsage(usage);
  total.input_tokens += next.input_tokens;
  total.output_tokens += next.output_tokens;
};

function parseToolArguments(name: string, value: string): Record<string, unknown> {
  try {
    return JSON.parse(value || '{}') as Record<string, unknown>;
  } catch (error) {
    throw new Error(`Invalid arguments for tool "${name}"`, { cause: error });
  }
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

function failSpan(span: Span, error: unknown): void {
  markSpanFailed(span, error);
  span.end();
}

/** The configured provider, lower-cased, with Bedrock and Gemini as their semconv values `aws.bedrock` and `gcp.gemini`. */
const servingProvider = (configRep: AiConfigRep) => {
  const provider = (configRep.provider?.name || 'litellm').toLowerCase();
  switch (provider) {
    case 'bedrock':
      return 'aws.bedrock';
    case 'gemini':
      return 'gcp.gemini';
    default:
      return provider;
  }
};

// https://docs.aws.amazon.com/bedrock/latest/userguide/model-cards.html
const CROSS_REGION_PREFIXES = ['global.', 'us.', 'us-gov.', 'eu.', 'apac.', 'au.', 'jp.', 'ca.', 'in.'];

/**
 * Prepends `region`, the cross-region inference-profile prefix (`us`, `global`, ...) that AI
 * Config variations store in `model.region`, once to a Bedrock `modelId`. An id that already
 * carries a known prefix or `region`, and an ARN, is returned unchanged.
 */
function bedrockModelId(modelId: string, region: unknown): string {
  const prefix = typeof region === 'string' ? region.trim().replace(/\.+$/, '') : '';
  if (!prefix || !modelId || modelId.startsWith(`${prefix}.`) || modelId.startsWith('arn:')) return modelId;
  if (CROSS_REGION_PREFIXES.some((known) => modelId.startsWith(known))) return modelId;
  return `${prefix}.${modelId}`;
}

/**
 * The LiteLLM `model` for a variation. A `bedrock/` name gets the Bedrock prefix on its last
 * segment, whatever the provider, so every `bedrock/<route>/` form works. A bare name gets it only
 * when the provider is Bedrock. Any other name, and any name containing an ARN, is sent as configured.
 */
function requestModel(configRep: AiConfigRep): string {
  const { name, region } = configRep.model;
  if (typeof name !== 'string') return name;
  if (name.startsWith('bedrock/')) {
    if (name.includes('arn:')) return name;
    const cut = name.lastIndexOf('/');
    return `${name.slice(0, cut)}/${bedrockModelId(name.slice(cut + 1), region)}`;
  }
  if ((configRep.provider?.name ?? '').toLowerCase() === 'bedrock' && !name.includes('/')) {
    return bedrockModelId(name, region);
  }
  return name;
}

function setIdentity(span: Span, configRep: AiConfigRep): void {
  setModelIdentityAttributes(span, servingProvider(configRep), requestModel(configRep), 'litellm');
}

function startModelSpan(configRep: AiConfigRep, parentContext: Context): Span {
  const span = trace.getTracer(TRACER_NAME).startSpan(`chat ${requestModel(configRep)}`, undefined, parentContext);
  span.setAttribute('gen_ai.operation.name', 'chat');
  setIdentity(span, configRep);
  return span;
}

function startToolSpan(name: string, id: string, parentContext: Context): Span {
  const span = trace.getTracer(TRACER_NAME).startSpan(`execute_tool ${name}`, undefined, parentContext);
  span.setAttribute('gen_ai.operation.name', 'execute_tool');
  span.setAttribute('gen_ai.tool.name', name);
  span.setAttribute('gen_ai.tool.call.id', id);
  return span;
}

// Generation settings only. Anything else in model.parameters, including api_base,
// api_key, extra_headers, and metadata, is dropped before chat.completions.create.
const FORWARDED_MODEL_PARAMETERS = [
  'frequency_penalty',
  'max_completion_tokens',
  'max_tokens',
  'parallel_tool_calls',
  'presence_penalty',
  'reasoning_effort',
  'seed',
  'stop',
  'temperature',
  'tool_choice',
  'top_p',
] as const;

function mapContent(content: MessageContent): unknown {
  if (typeof content === 'string') return content;
  return content.map((block) =>
    block.type === 'text'
      ? { type: 'text', text: block.text }
      : { type: 'image_url', image_url: { url: imageBlockToUrl(block) } },
  );
}

function buildMessages(
  configRep: AiConfigRep,
  userInput: string,
  variables: Record<string, unknown>,
  history?: Message[],
): Array<Record<string, unknown>> {
  const system = configRep.messages?.length
    ? configRep.messages
        .filter((message) => message.role === 'system')
        .map((message) => ({
          role: message.role,
          content: parseTemplate(message.content, variables),
        }))
    : configRep.instructions
      ? [{ role: 'system', content: parseTemplate(configRep.instructions, variables) }]
      : [];
  const configMessages = (configRep.messages ?? [])
    .filter((message) => message.role !== 'system')
    .map((message) => ({
      role: message.role as 'user' | 'assistant',
      content: parseTemplate(message.content, variables),
    }));

  if (history?.length) {
    return [
      ...system,
      ...composeHistory({ configMessages, history, userInput }).map((message) => ({
        role: message.role,
        content: mapContent(message.content),
      })),
    ];
  }

  const messages: Array<Record<string, unknown>> = [...system, ...configMessages];
  if (messages.at(-1)?.role !== 'user') messages.push({ role: 'user', content: userInput });
  return messages;
}

type ExecutableTool = (args: Record<string, unknown>) => unknown;

/**
 * The tools offered to the model for this request, and the only handlers a
 * returned tool call may dispatch to: `config.tools` entries backed by a
 * callable own property of `handlers`.
 */
function buildTools(configTools: Record<string, Tool>, handlers: Record<string, ToolHandlerFn | NativeTool>) {
  const executableTools = new Map<string, ExecutableTool>();
  const tools = Object.entries(configTools).flatMap(([name, definition]) => {
    if (!Object.hasOwn(handlers, name)) return [];
    const handler = handlers[name];
    if (!isFunctionTool(name, handler)) return [];
    executableTools.set(name, handler as unknown as ExecutableTool);
    return [
      {
        type: 'function',
        function: {
          name,
          description: definition.description ?? '',
          parameters: definition.parameters,
        },
      },
    ];
  });
  return { tools, executableTools };
}

function resolveClient(options: LiteLLMMessagesOptions, configRep: AiConfigRep): CompatibleClient {
  if (options.clientFactory) return options.clientFactory(configRep);
  if (options.client) return options.client;
  const baseURL = options.baseURL ?? process.env.LITELLM_BASE_URL;
  if (!baseURL) throw new Error('LiteLLM proxy baseURL is required (pass baseURL or set LITELLM_BASE_URL)');
  return new OpenAI({
    apiKey: proxyApiKey(options.apiKey),
    baseURL,
    // Passed only when set, so an omitted value keeps the vendor default rather than a copy of it.
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
  }) as unknown as CompatibleClient;
}

function checkedOptions(options: LiteLLMMessagesOptions): LiteLLMMessagesOptions {
  if (!options.client && !options.clientFactory && !(options.baseURL ?? process.env.LITELLM_BASE_URL)) {
    throw new Error('LiteLLM proxy baseURL is required (pass baseURL or set LITELLM_BASE_URL)');
  }
  // Checked at construction rather than when the first client is built, on the first request.
  validateMaxRetries(options.maxRetries);
  // Refused rather than ignored: the handler never constructs a client it is given, so the value
  // would go nowhere and the caller would believe their retries had been raised.
  if (options.maxRetries !== undefined && (options.client || options.clientFactory)) {
    throw new Error(
      'maxRetries applies only to the client the handler builds. Set the retry count on the client passed as client or returned by clientFactory instead.',
    );
  }
  return options;
}

function jsonSchema(outputFormat: Record<string, unknown>): Record<string, unknown> {
  const type = outputFormat.type;
  return {
    ...outputFormat,
    type: type === 'json_schema' || type === 'json' || type == null ? 'object' : type,
  };
}

function ownedRequest(
  configRep: AiConfigRep,
  messages: Array<Record<string, unknown>>,
  tools: unknown[],
  stream: boolean,
): Record<string, unknown> {
  const raw = (configRep.model.parameters ?? {}) as Record<string, unknown>;
  const parameters: Record<string, unknown> = {};
  for (const key of FORWARDED_MODEL_PARAMETERS) {
    if (raw[key] !== undefined) parameters[key] = raw[key];
  }
  return {
    ...parameters,
    model: requestModel(configRep),
    messages,
    ...(tools.length ? { tools } : {}),
    ...(configRep.outputFormat && !stream
      ? {
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: 'output',
              schema: jsonSchema(configRep.outputFormat as Record<string, unknown>),
              strict: false,
            },
          },
        }
      : {}),
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
  };
}

function spanMessages(messages: Array<Record<string, unknown>>) {
  return messages.map((message) =>
    textMessage(String(message.role), message.content == null ? '' : contentToText(message.content as MessageContent)),
  );
}

export function createLiteLLMMessagesHandler(options: LiteLLMMessagesOptions = {}): ProviderHandler {
  reportUsage('litellm-messages.createLiteLLMMessagesHandler', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  return createLiteLLMMessagesHandlerInternal(options);
}

/** `createLiteLLMMessagesHandler` without the `$ld:ai:sdk:usage` report. Package-internal; not exported from the package index. */
export function createLiteLLMMessagesHandlerInternal(options: LiteLLMMessagesOptions = {}): ProviderHandler {
  const resolvedOptions = checkedOptions(options);

  const handler = createHandlerInternal(
    ['*', 'messages'],
    async (
      configRep: AiConfigRep,
      userInput = '',
      toolHandlers: Record<string, ToolHandlerFn | NativeTool> = {},
      variables: Record<string, unknown> = {},
      history?: Message[],
    ) =>
      trace.getTracer(TRACER_NAME).startActiveSpan('invoke_agent', async (span) => {
        // Resolved per run, not per factory call, so a `configure()` after construction applies.
        const captureContent = handler.captureContent === true;
        span.setAttribute('gen_ai.operation.name', 'invoke_agent');
        setIdentity(span, configRep);
        setLdSpanAttributes(span, variables);
        const parentContext = trace.setSpan(context.active(), span);
        const messages = buildMessages(configRep, userInput, variables, history);
        setInputContentAttributes(span, captureContent, { messages: spanMessages(messages) });
        const { tools, executableTools } = configRep.tools
          ? buildTools(configRep.tools, toolHandlers)
          : { tools: [], executableTools: new Map<string, ExecutableTool>() };
        const usage = { input_tokens: 0, output_tokens: 0 };
        // Whether any turn reported usage, so a run that fails later still sends what it spent.
        let usageReported = false;
        // Aborts when the caller cancels the run (a shadow's timeout): the turn fails as `cancelled`.
        const signal = reportSpentUsage(variables, () => (usageReported ? rootUsage(usage) : undefined));

        try {
          const client = resolveClient(resolvedOptions, configRep);
          let output = '';
          for (let step = 0; step <= MAX_STEPS; step++) {
            signal?.throwIfAborted();
            const chatSpan = startModelSpan(configRep, parentContext);
            setInputContentAttributes(chatSpan, captureContent, { messages: spanMessages(messages) });
            let response: ChatCompletion;
            try {
              const request = ownedRequest(configRep, messages, tools, false);
              response = (await (signal
                ? client.chat.completions.create(request, { signal })
                : client.chat.completions.create(request))) as ChatCompletion;
            } catch (error) {
              failSpan(chatSpan, error);
              throw error;
            }
            addUsage(usage, response.usage);
            if (response.usage) usageReported = true;
            chatSpan.setAttribute('gen_ai.response.model', response.model ?? requestModel(configRep));
            setUsageSpanAttributes(chatSpan, {
              input: toUsage(response.usage).input_tokens,
              output: toUsage(response.usage).output_tokens,
              cacheRead: 0,
              cacheCreation: 0,
            });
            const choice = response.choices?.[0]?.message ?? {};
            setOutputContentAttributes(chatSpan, captureContent, [textMessage('assistant', choice.content ?? '')]);
            chatSpan.setStatus({ code: SpanStatusCode.OK });
            chatSpan.end();

            const calls = choice.tool_calls ?? [];
            if (!calls.length) {
              output = choice.content ?? '';
              break;
            }
            if (step === MAX_STEPS) throw new Error(`Tool loop exceeded the maximum number of steps (${MAX_STEPS})`);
            messages.push({ role: 'assistant', content: choice.content ?? null, tool_calls: calls });
            const results = await Promise.all(
              calls.map(async (call: ToolCall) => {
                const toolSpan = startToolSpan(call.function.name, call.id, parentContext);
                setToolCallContentAttributes(toolSpan, captureContent, { arguments: call.function.arguments });
                const handler = executableTools.get(call.function.name);
                try {
                  if (typeof handler !== 'function')
                    throw new Error(`No handler registered for tool "${call.function.name}"`);
                  const result = await handler(parseToolArguments(call.function.name, call.function.arguments));
                  setToolCallContentAttributes(toolSpan, captureContent, { result });
                  toolSpan.setStatus({ code: SpanStatusCode.OK });
                  toolSpan.end();
                  return {
                    role: 'tool',
                    tool_call_id: call.id,
                    content: typeof result === 'string' ? result : JSON.stringify(result),
                  };
                } catch (error) {
                  failToolSpan(toolSpan, error, signal?.aborted);
                  throw error;
                }
              }),
            );
            messages.push(...results);
          }

          setOutputContentAttributes(span, captureContent, [textMessage('assistant', output)]);
          span.setAttribute('gen_ai.response.model', requestModel(configRep));
          setUsageSpanAttributes(span, {
            input: usage.input_tokens,
            output: usage.output_tokens,
            cacheRead: 0,
            cacheCreation: 0,
          });
          span.setStatus({ code: SpanStatusCode.OK });
          span.end();
          return { output, usage };
        } catch (error) {
          // The turns that completed were billed; the root is where a config-scoped cost query looks.
          if (usageReported) setUsageSpanAttributes(span, rootUsage(usage));
          failSpan(span, error);
          throw error;
        }
      }),
    async function* streamHandler(
      configRep: AiConfigRep,
      userInput = '',
      toolHandlers: Record<string, ToolHandlerFn | NativeTool> = {},
      variables: Record<string, unknown> = {},
      history?: Message[],
    ) {
      const captureContent = handler.captureContent === true;
      const span = trace.getTracer(TRACER_NAME).startSpan('invoke_agent');
      span.setAttribute('gen_ai.operation.name', 'invoke_agent');
      setIdentity(span, configRep);
      setLdSpanAttributes(span, variables);
      const parentContext = trace.setSpan(context.active(), span);
      const messages = buildMessages(configRep, userInput, variables, history);
      setInputContentAttributes(span, captureContent, { messages: spanMessages(messages) });
      const { tools, executableTools } = configRep.tools
        ? buildTools(configRep.tools, toolHandlers)
        : { tools: [], executableTools: new Map<string, ExecutableTool>() };
      const usage = { input_tokens: 0, output_tokens: 0 };
      let usageReported = false;
      // Aborts when the caller cancels the run (a shadow's timeout): a tool failing after it is `cancelled`.
      const signal = reportSpentUsage(variables, () => (usageReported ? rootUsage(usage) : undefined));
      let client: CompatibleClient;
      let activeStream: ChatStream | undefined;
      let output = '';
      let completed = false;
      let ended = false;
      const endedSpans = new Set<Span>();
      let activeModelSpan: Span | undefined;

      try {
        client = resolveClient(resolvedOptions, configRep);
        for (let step = 0; step <= MAX_STEPS; step++) {
          activeModelSpan = startModelSpan(configRep, parentContext);
          setInputContentAttributes(activeModelSpan, captureContent, { messages: spanMessages(messages) });
          activeStream = (await client.chat.completions.create(
            ownedRequest(configRep, messages, tools, true),
          )) as ChatStream;
          const calls = new Map<number, { id: string; name: string; arguments: string }>();
          const turnUsage = { input_tokens: 0, output_tokens: 0 };
          let turnContent = '';
          for await (const event of activeStream) {
            addUsage(usage, event.usage);
            addUsage(turnUsage, event.usage);
            if (event.usage) usageReported = true;
            const delta = event.choices?.[0]?.delta;
            if (typeof delta?.content === 'string') {
              turnContent += delta.content;
              output += delta.content;
              yield { type: 'chunk' as const, text: delta.content };
            }
            for (const part of delta?.tool_calls ?? []) {
              const call = calls.get(part.index) ?? { id: '', name: '', arguments: '' };
              call.id += part.id ?? '';
              call.name += part.function?.name ?? '';
              call.arguments += part.function?.arguments ?? '';
              calls.set(part.index, call);
            }
          }

          activeModelSpan.setAttribute('gen_ai.response.model', requestModel(configRep));
          setOutputContentAttributes(activeModelSpan, captureContent, [textMessage('assistant', turnContent)]);
          setUsageSpanAttributes(activeModelSpan, {
            input: turnUsage.input_tokens,
            output: turnUsage.output_tokens,
            cacheRead: 0,
            cacheCreation: 0,
          });
          activeModelSpan.setStatus({ code: SpanStatusCode.OK });
          endSpanOnce(activeModelSpan, endedSpans);
          activeModelSpan = undefined;

          if (!calls.size) break;
          if (step === MAX_STEPS) throw new Error(`Tool loop exceeded the maximum number of steps (${MAX_STEPS})`);
          const toolCalls = [...calls.values()].map((call) => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: call.arguments },
          }));
          messages.push({ role: 'assistant', content: turnContent || null, tool_calls: toolCalls });
          const results = await Promise.all(
            [...calls.values()].map(async (call) => {
              const toolSpan = startToolSpan(call.name, call.id, parentContext);
              setToolCallContentAttributes(toolSpan, captureContent, { arguments: call.arguments });
              const handler = executableTools.get(call.name);
              try {
                if (typeof handler !== 'function') throw new Error(`No handler registered for tool "${call.name}"`);
                const result = await handler(parseToolArguments(call.name, call.arguments));
                setToolCallContentAttributes(toolSpan, captureContent, { result });
                toolSpan.setStatus({ code: SpanStatusCode.OK });
                toolSpan.end();
                return {
                  role: 'tool',
                  tool_call_id: call.id,
                  content: typeof result === 'string' ? result : JSON.stringify(result),
                };
              } catch (error) {
                failToolSpan(toolSpan, error, signal?.aborted);
                throw error;
              }
            }),
          );
          messages.push(...results);
        }

        completed = true;
        setOutputContentAttributes(span, captureContent, [textMessage('assistant', output)]);
        span.setAttribute('gen_ai.response.model', requestModel(configRep));
        setUsageSpanAttributes(span, {
          input: usage.input_tokens,
          output: usage.output_tokens,
          cacheRead: 0,
          cacheCreation: 0,
        });
        span.setStatus({ code: SpanStatusCode.OK });
        span.end();
        ended = true;
        yield { type: 'done' as const, output, usage };
      } catch (error) {
        if (activeModelSpan && !endedSpans.has(activeModelSpan)) {
          markSpanFailed(activeModelSpan, error);
          endSpanOnce(activeModelSpan, endedSpans);
        }
        if (usageReported) setUsageSpanAttributes(span, rootUsage(usage));
        failSpan(span, error);
        ended = true;
        completed = true;
        throw error;
      } finally {
        if (!completed) {
          activeStream?.controller?.abort?.();
          if (activeModelSpan) endSpanOnce(activeModelSpan, endedSpans, true);
          if (!ended) {
            // The turns that completed before the stop were billed.
            if (usageReported) setUsageSpanAttributes(span, rootUsage(usage));
            endSpanOnce(span, new Set(), true);
          }
        }
      }
    },
    resolvedOptions.captureContent,
  );
  return handler;
}

export const litellmMessages = (
  configKey: string,
  userInput: string,
  context: LDContext,
  {
    apiKey,
    baseURL,
    captureContent,
    client,
    clientFactory,
    maxRetries,
    variables,
    ...options
  }: Omit<Parameters<typeof configInternal>[0], 'handler' | 'key'> &
    LiteLLMMessagesOptions & { variables?: Record<string, unknown> } = {},
) => {
  reportUsage('litellm-messages.litellmMessages', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  return configInternal({
    ...options,
    key: configKey,
    handler: createLiteLLMMessagesHandlerInternal({
      apiKey,
      baseURL,
      captureContent,
      client,
      clientFactory,
      maxRetries,
    }),
  }).invoke(userInput, context, variables);
};
