import {
  type AiConfigRep,
  type ContentCaptureOptions,
  composeHistory,
  configInternal,
  contentToText,
  createHandlerInternal,
  createRunUsage,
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
  type RunUsage,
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
} from '@launchdarkly/ai-server';
import type { JsonSchemaDefinition, ModelRequest, ModelResponse, StreamEvent } from '@openai/agents';
import { Agent, type Model, OpenAIChatCompletionsModel, Runner, tool } from '@openai/agents';
import { type Context, context, type Span, SpanStatusCode, trace } from '@opentelemetry/api';
import OpenAI from 'openai';
import { buildMaxTurns, buildModelSettings } from './model-parameters.js';
import { LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION } from './version.js';

const TRACER_NAME = '@launchdarkly/ai-litellm-agents';

export function agentRunSettings(parameters: Record<string, unknown> | undefined) {
  const maxTurns = buildMaxTurns(parameters);
  return {
    modelSettings: buildModelSettings(parameters) ?? {},
    runOptions: maxTurns !== undefined && maxTurns > 0 ? { maxTurns } : {},
  };
}

type CompatibleClient = OpenAI;

export interface LiteLLMAgentsOptions extends ContentCaptureOptions {
  apiKey?: string;
  baseURL?: string;
  client?: CompatibleClient;
  clientFactory?: (config: AiConfigRep) => CompatibleClient;
}

const proxyApiKey = (apiKey?: string) => (apiKey ?? process.env.LITELLM_API_KEY) || 'not-needed';

function checkedOptions(options: LiteLLMAgentsOptions): LiteLLMAgentsOptions {
  if (!options.client && !options.clientFactory && !(options.baseURL ?? process.env.LITELLM_BASE_URL)) {
    throw new Error('LiteLLM proxy baseURL is required (pass baseURL or set LITELLM_BASE_URL)');
  }
  return options;
}

export function resolveLiteLLMClient(options: LiteLLMAgentsOptions, configRep: AiConfigRep): CompatibleClient {
  if (options.clientFactory) return options.clientFactory(configRep);
  if (options.client) return options.client;
  return new OpenAI({
    apiKey: proxyApiKey(options.apiKey),
    baseURL: options.baseURL ?? process.env.LITELLM_BASE_URL,
  });
}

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
export function requestModel(configRep: AiConfigRep): string {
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

function modelFor(client: CompatibleClient, configRep: AiConfigRep): Model {
  return new OpenAIChatCompletionsModel(client, requestModel(configRep));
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

function setIdentity(span: Span, configRep: AiConfigRep): void {
  setModelIdentityAttributes(span, servingProvider(configRep), requestModel(configRep), 'litellm');
}

function spanUsage(usage: Record<string, unknown> | undefined) {
  return {
    input: Number(usage?.inputTokens ?? 0),
    output: Number(usage?.outputTokens ?? 0),
    cacheRead: 0,
    cacheCreation: 0,
  };
}

function startModelSpan(configRep: AiConfigRep, parentContext: Context): Span {
  const span = trace.getTracer(TRACER_NAME).startSpan(`chat ${requestModel(configRep)}`, undefined, parentContext);
  span.setAttribute('gen_ai.operation.name', 'chat');
  setIdentity(span, configRep);
  return span;
}

class SpanningModel implements Model {
  constructor(
    private readonly inner: Model,
    private readonly configRep: AiConfigRep,
    private readonly parentContext: Context,
    private readonly captureContent: boolean,
    /** Sums each turn as it completes, so a run that fails or is cancelled later still knows what it spent. */
    readonly runUsage: RunUsage = createRunUsage(),
  ) {}

  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    const span = startModelSpan(this.configRep, this.parentContext);
    if (this.captureContent) {
      setInputContentAttributes(span, true, {
        systemInstructions: request.systemInstructions,
        messages:
          typeof request.input === 'string'
            ? [{ role: 'user', parts: [{ type: 'text', content: request.input }] }]
            : [],
      });
    }
    try {
      const response = await this.inner.getResponse(request);
      if (this.captureContent) {
        setOutputContentAttributes(span, true, [
          {
            role: 'assistant',
            parts: [{ type: 'text', content: JSON.stringify(response.output ?? '') }],
          },
        ]);
      }
      span.setAttribute('gen_ai.response.model', requestModel(this.configRep));
      setUsageSpanAttributes(span, spanUsage(response.usage as unknown as Record<string, unknown>));
      if (response.usage) this.runUsage.add(spanUsage(response.usage as unknown as Record<string, unknown>));
      span.setStatus({ code: SpanStatusCode.OK });
      span.end();
      return response;
    } catch (error) {
      failSpan(span, error);
      throw error;
    }
  }

  getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    const { captureContent, configRep, inner, parentContext, runUsage } = this;
    return (async function* () {
      const span = startModelSpan(configRep, parentContext);
      if (captureContent) {
        setInputContentAttributes(span, true, {
          systemInstructions: request.systemInstructions,
          messages:
            typeof request.input === 'string'
              ? [{ role: 'user', parts: [{ type: 'text', content: request.input }] }]
              : [],
        });
      }
      const ended = new Set<Span>();
      let usage: Record<string, unknown> | undefined;
      try {
        for await (const event of inner.getStreamedResponse(request)) {
          const terminal = event as { type?: string; response?: { usage?: Record<string, unknown> } };
          if (terminal.type === 'response_done') usage = terminal.response?.usage;
          yield event;
        }
        span.setAttribute('gen_ai.response.model', requestModel(configRep));
        setUsageSpanAttributes(span, spanUsage(usage));
        if (usage) runUsage.add(spanUsage(usage));
        span.setStatus({ code: SpanStatusCode.OK });
        endSpanOnce(span, ended);
      } catch (error) {
        markSpanFailed(span, error);
        endSpanOnce(span, ended);
        throw error;
      } finally {
        // `response_done` arrived before the stop, so the turn was billed.
        if (!ended.has(span) && usage) runUsage.add(spanUsage(usage));
        endSpanOnce(span, ended, true);
      }
    })();
  }
}

function fixedProvider(model: Model) {
  return { getModel: async () => model };
}

type ToolCallDetails = {
  toolCall?: {
    callId?: string;
    id?: string;
    name?: string;
    arguments?: unknown;
  };
};

type NamedTool = { name?: string };

type AgentRunUsage = {
  finalOutput?: unknown;
  state?: { usage?: { inputTokens?: number; outputTokens?: number } };
};

type StreamedAgentRun = AgentRunUsage &
  AsyncIterable<{ type?: string; data?: { type?: string; delta?: unknown } }> & {
    cancel?: () => void | Promise<void>;
  };

type AgentEventSink = {
  on: (event: 'agent_tool_start' | 'agent_tool_end', listener: (...args: unknown[]) => void) => unknown;
};

/**
 * The error each failed tool call threw, keyed by the SDK's tool-call object. The Agents SDK emits
 * `agent_tool_end` with `String(error)` as the output before it rethrows, so without this the end
 * listener would end a failed call's span OK with the error text as its result. `execute` receives
 * the same object as `details.toolCall` that the listener receives.
 */
const toolCallErrors = new WeakMap<object, unknown>();

function attachToolSpans(agent: AgentEventSink, parentContext: Context, captureContent: boolean, signal?: AbortSignal) {
  const spans = new Map<string, Span>();
  // Set by close/abandon: a tool event that arrives after the run is closed must not reopen it.
  let closed = false;
  const callId = (details: ToolCallDetails | undefined) =>
    details?.toolCall?.callId ?? details?.toolCall?.id ?? details?.toolCall?.name ?? 'tool';
  agent.on('agent_tool_start', (...args: unknown[]) => {
    if (closed) return;
    const sdkTool = args[1] as NamedTool;
    const details = args[2] as ToolCallDetails;
    const id = callId(details);
    const name = sdkTool?.name ?? details?.toolCall?.name ?? 'tool';
    const span = trace.getTracer(TRACER_NAME).startSpan(`execute_tool ${name}`, undefined, parentContext);
    span.setAttribute('gen_ai.operation.name', 'execute_tool');
    span.setAttribute('gen_ai.tool.name', name);
    span.setAttribute('gen_ai.tool.call.id', id);
    setToolCallContentAttributes(span, captureContent, { arguments: details?.toolCall?.arguments });
    spans.set(id, span);
  });
  agent.on('agent_tool_end', (...args: unknown[]) => {
    const result = args[2];
    const details = args[3] as ToolCallDetails;
    const id = callId(details);
    const span = spans.get(id);
    if (!span) return;
    spans.delete(id);
    if (details?.toolCall && toolCallErrors.has(details.toolCall)) {
      const error = toolCallErrors.get(details.toolCall);
      failToolSpan(span, error, signal?.aborted);
      return;
    }
    setToolCallContentAttributes(span, captureContent, { result });
    span.setStatus({ code: SpanStatusCode.OK });
    span.end();
  });
  return {
    close(error: unknown) {
      closed = true;
      for (const span of spans.values()) {
        failToolSpan(span, error, signal?.aborted);
      }
      spans.clear();
    },
    // Abandoning the stream cancels the call: open tool spans end ERROR `cancelled`, marked abandoned.
    abandon() {
      closed = true;
      for (const span of spans.values()) endSpanOnce(span, new Set(), true);
      spans.clear();
    },
  };
}

function runSettings(configRep: AiConfigRep) {
  return agentRunSettings(configRep.model.parameters as Record<string, unknown> | undefined);
}

function buildTools(configTools: Record<string, Tool>, handlers: Record<string, ToolHandlerFn | NativeTool>) {
  return Object.entries(configTools)
    .filter(([name]) => Object.hasOwn(handlers, name) && isFunctionTool(name, handlers[name]))
    .map(([name, definition]) =>
      tool({
        name,
        description: definition.description ?? '',
        strict: false,
        parameters: definition.parameters,
        // null, not undefined: the SDK default feeds a tool error back to the model, but it must propagate.
        errorFunction: null,
        execute: async (args: unknown, _context: unknown, details?: ToolCallDetails) => {
          const handler = handlers[name] as unknown as (args: unknown) => unknown;
          try {
            return await handler(args);
          } catch (error) {
            if (details?.toolCall) toolCallErrors.set(details.toolCall, error);
            throw error;
          }
        },
      } as unknown as Parameters<typeof tool>[0]),
    );
}

type RunnerInput =
  | string
  | Array<
      | { role: 'user'; content: Array<{ type: 'input_text'; text: string } | { type: 'input_image'; image: string }> }
      | { role: 'assistant'; content: Array<{ type: 'output_text'; text: string }> }
    >;

function userParts(content: MessageContent) {
  if (typeof content === 'string') return [{ type: 'input_text' as const, text: content }];
  return content.map((block) =>
    block.type === 'text'
      ? { type: 'input_text' as const, text: block.text }
      : { type: 'input_image' as const, image: imageBlockToUrl(block) },
  );
}

function toRunnerItems(turns: Array<{ role: 'user' | 'assistant'; content: MessageContent }>): RunnerInput {
  return turns.map((message) =>
    message.role === 'assistant'
      ? {
          role: 'assistant' as const,
          content: [{ type: 'output_text' as const, text: contentToText(message.content) }],
        }
      : { role: 'user' as const, content: userParts(message.content) },
  );
}

function runnerInput(
  configRep: AiConfigRep,
  userInput: string,
  variables: Record<string, unknown>,
  history?: Message[],
): RunnerInput {
  const configMessages = (configRep.messages ?? [])
    .filter((message) => message.role !== 'system')
    .map((message) => ({
      role: message.role as 'user' | 'assistant',
      content: parseTemplate(message.content, variables),
    }));
  if (history?.length) {
    return toRunnerItems(
      composeHistory({
        configMessages: configRep.instructions ? [] : configMessages,
        history,
        userInput,
      }),
    );
  }
  if (!configRep.instructions && configMessages.length) {
    const turns = [...configMessages];
    if (turns.at(-1)?.role !== 'user') turns.push({ role: 'user', content: userInput });
    return toRunnerItems(turns);
  }
  return userInput;
}

function instructionsFor(configRep: AiConfigRep, variables: Record<string, unknown>): string | undefined {
  if (configRep.instructions) return parseTemplate(configRep.instructions, variables);
  const system = configRep.messages?.filter((message) => message.role === 'system') ?? [];
  return system.length ? parseTemplate(system.map((message) => message.content).join('\n'), variables) : undefined;
}

function jsonSchema(outputFormat: Record<string, unknown>): JsonSchemaDefinition['schema'] {
  const type = outputFormat.type;
  return {
    ...outputFormat,
    type: type === 'json_schema' || type === 'json' || type == null ? 'object' : type,
  } as JsonSchemaDefinition['schema'];
}

function outputType(configRep: AiConfigRep): JsonSchemaDefinition | undefined {
  if (!configRep.outputFormat) return undefined;
  return {
    type: 'json_schema',
    name: 'output',
    schema: jsonSchema(configRep.outputFormat as Record<string, unknown>),
    strict: false,
  };
}

function buildAgent(
  configRep: AiConfigRep,
  client: CompatibleClient,
  handlers: Record<string, ToolHandlerFn | NativeTool>,
  variables: Record<string, unknown>,
  parentContext: Context,
  captureContent: boolean,
  includeOutput = true,
) {
  const tools = configRep.tools ? buildTools(configRep.tools, handlers) : [];
  const instructions = instructionsFor(configRep, variables);
  const model = new SpanningModel(modelFor(client, configRep), configRep, parentContext, captureContent);
  // A run that fails or is cancelled later still sends what its completed turns spent. The signal
  // aborts when the caller cancels the run (a shadow's timeout), so the run fails as `cancelled`.
  const signal = reportSpentUsage(variables, model.runUsage);
  const settings = runSettings(configRep);
  const agent = new Agent({
    name: 'assistant',
    model,
    modelSettings: settings.modelSettings as unknown as NonNullable<
      ConstructorParameters<typeof Agent>[0]
    >['modelSettings'],
    ...(instructions ? { instructions } : {}),
    ...(tools.length ? { tools } : {}),
    ...(includeOutput && configRep.outputFormat ? { outputType: outputType(configRep) } : {}),
  });
  return { agent, model, instructions, signal, runOptions: { ...settings.runOptions, ...(signal && { signal }) } };
}

function usageOf(result: AgentRunUsage) {
  return {
    input_tokens: Number(result?.state?.usage?.inputTokens ?? 0),
    output_tokens: Number(result?.state?.usage?.outputTokens ?? 0),
  };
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

/**
 * Whether `error`, or an error it wraps, is an `AbortError`. The Agents SDK rejects the run with a
 * `ToolCallError` that carries the tool's own error on `.error`, so the failure-path closers see
 * the wrapper, not the abort. Matched by name: test files mock the SDK module wholesale.
 */
function isAbortError(error: unknown): boolean {
  let e = error as { name?: unknown; error?: unknown; cause?: unknown } | null | undefined;
  for (let depth = 0; e && depth < 8; depth++) {
    if (e.name === 'AbortError') return true;
    e = (e.name === 'ToolCallError' ? e.error : e.cause) as typeof e;
  }
  return false;
}

function failSpan(span: Span, error: unknown): void {
  markSpanFailed(span, error);
  span.end();
}

function setCapturedInput(span: Span, capture: boolean, input: RunnerInput, instructions?: string): void {
  const messages =
    typeof input === 'string'
      ? [textMessage('user', input)]
      : input.map((item) =>
          textMessage(item.role, item.content.map((part) => ('text' in part ? part.text : '')).join('')),
        );
  setInputContentAttributes(span, capture, { systemInstructions: instructions, messages });
}

export function createLiteLLMAgentsHandler(options: LiteLLMAgentsOptions = {}): ProviderHandler {
  reportUsage('litellm-agents.createLiteLLMAgentsHandler', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  return createLiteLLMAgentsHandlerInternal(options);
}

/** `createLiteLLMAgentsHandler` without the `$ld:ai:sdk:usage` report. Package-internal; not exported from the package index. */
export function createLiteLLMAgentsHandlerInternal(options: LiteLLMAgentsOptions = {}): ProviderHandler {
  const resolvedOptions = checkedOptions(options);

  const handler = createHandlerInternal(
    ['*', 'agent'],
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
        const client = resolveLiteLLMClient(resolvedOptions, configRep);
        const { agent, model, instructions, runOptions, signal } = buildAgent(
          configRep,
          client,
          toolHandlers,
          variables,
          parentContext,
          captureContent,
        );
        const input = runnerInput(configRep, userInput, variables, history);
        setCapturedInput(span, captureContent, input, instructions);
        const runner = new Runner({ modelProvider: fixedProvider(model), tracingDisabled: true });
        const toolSpans = attachToolSpans(agent as unknown as AgentEventSink, parentContext, captureContent, signal);

        try {
          const result =
            Object.keys(runOptions).length > 0
              ? await runner.run(agent, input as unknown as string, runOptions)
              : await runner.run(agent, input as unknown as string);
          const finalOutput = result.finalOutput ?? '';
          const usage = usageOf(result);
          setOutputContentAttributes(span, captureContent, [textMessage('assistant', String(finalOutput))]);
          span.setAttribute('gen_ai.response.model', requestModel(configRep));
          setUsageSpanAttributes(span, {
            input: usage.input_tokens,
            output: usage.output_tokens,
            cacheRead: 0,
            cacheCreation: 0,
          });
          span.setStatus({ code: SpanStatusCode.OK });
          span.end();
          return { output: configRep.outputFormat ? finalOutput : String(finalOutput), usage };
        } catch (error) {
          toolSpans.close(error);
          // The turns that completed were billed; the root is where a config-scoped cost query looks.
          if (model.runUsage.reported) setUsageSpanAttributes(span, model.runUsage.total);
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
      const client = resolveLiteLLMClient(resolvedOptions, configRep);
      const { agent, model, instructions, runOptions, signal } = buildAgent(
        configRep,
        client,
        toolHandlers,
        variables,
        parentContext,
        captureContent,
        false,
      );
      const input = runnerInput(configRep, userInput, variables, history);
      setCapturedInput(span, captureContent, input, instructions);
      const runner = new Runner({ modelProvider: fixedProvider(model), tracingDisabled: true });
      const toolSpans = attachToolSpans(agent as unknown as AgentEventSink, parentContext, captureContent, signal);
      let run: StreamedAgentRun | undefined;
      let completed = false;

      try {
        run = (await runner.run(agent, input as unknown as string, {
          ...runOptions,
          stream: true,
        })) as unknown as StreamedAgentRun;
        let streamedOutput = '';
        for await (const event of run) {
          const data = event?.type === 'raw_model_stream_event' ? event.data : undefined;
          if (data?.type === 'response.output_text.delta' && typeof data.delta === 'string') {
            streamedOutput += data.delta;
            yield { type: 'chunk' as const, text: data.delta };
          }
        }
        const finalOutput = run.finalOutput;
        const output =
          typeof finalOutput === 'string'
            ? finalOutput
            : finalOutput == null
              ? streamedOutput
              : JSON.stringify(finalOutput);
        const usage = usageOf(run);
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
        completed = true;
        yield { type: 'done' as const, output, usage };
      } catch (error) {
        toolSpans.close(error);
        if (model.runUsage.reported) setUsageSpanAttributes(span, model.runUsage.total);
        failSpan(span, error);
        completed = true;
        throw error;
      } finally {
        if (!completed) {
          // Abandon before awaiting the cancel: a tool that rejects while the run winds down is
          // still part of the abandonment, not a tool failure.
          toolSpans.abandon();
          try {
            await run?.cancel?.();
          } finally {
            if (model.runUsage.reported) setUsageSpanAttributes(span, model.runUsage.total);
            endSpanOnce(span, new Set(), true);
          }
        }
      }
    },
    resolvedOptions.captureContent,
  );
  return handler;
}

export const litellmAgents = (
  configKey: string,
  userInput: string,
  context: LDContext,
  {
    apiKey,
    baseURL,
    captureContent,
    client,
    clientFactory,
    variables,
    ...options
  }: Omit<Parameters<typeof configInternal>[0], 'handler' | 'key'> &
    LiteLLMAgentsOptions & { variables?: Record<string, unknown> } = {},
) => {
  reportUsage('litellm-agents.litellmAgents', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  return configInternal({
    ...options,
    key: configKey,
    handler: createLiteLLMAgentsHandlerInternal({ apiKey, baseURL, captureContent, client, clientFactory }),
  }).invoke(userInput, context, variables);
};
