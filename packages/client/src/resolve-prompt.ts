/**
 * The prompt form of code-defined prompts: `resolvePrompt` takes a prompt the app keeps in code
 * and returns the one to send for this request, with `track` to bracket the app's own provider
 * call. For raw provider SDKs and frameworks with no LaunchDarkly package.
 */
import { context as otelContext, SpanStatusCode, trace } from '@opentelemetry/api';
import {
  type CodeResolution,
  type ResolvedSource,
  type ResolveOptions,
  resolveCodeDefinedInternal,
} from './code-defined.js';
import { langChainContentText, type SpanMessage, setOutputContentAttributes } from './content.js';
import { markSpanFailed } from './errors.js';
import { contentToText } from './history.js';
import { reportUsage } from './sdk-usage.js';
import type { Message } from './types.js';
import {
  normalizeModelParameters,
  parseUsage,
  pickForwardedModelParameters,
  setModelIdentityAttributes,
  setUsageSpanAttributes,
} from './utils.js';

/**
 * The AI Config's `model.parameters` keys `resolvePrompt` hands back, for the app to spread into
 * its own provider call. Model and run settings only, in the snake_case and camelCase spellings
 * the providers use. Credentials, endpoints, headers, timeouts, retries and other connection or
 * host settings are never on it, so a config cannot set them on the app's request.
 */
const RESOLVED_PARAMETER_KEYS = [
  'temperature',
  'top_p',
  'topP',
  'top_k',
  'topK',
  'max_tokens',
  'maxTokens',
  'max_output_tokens',
  'maxOutputTokens',
  'max_completion_tokens',
  'stop',
  'stop_sequences',
  'stopSequences',
  'seed',
  'presence_penalty',
  'presencePenalty',
  'frequency_penalty',
  'frequencyPenalty',
  'reasoning_effort',
  'reasoningEffort',
  'reasoning',
  'thinking',
  'verbosity',
  'n',
  'logprobs',
  'top_logprobs',
  'response_format',
  'parallel_tool_calls',
  'tool_choice',
] as const;

/** The config's model settings on {@link RESOLVED_PARAMETER_KEYS}; every other key is dropped. */
const servedParameters = (parameters: unknown): Record<string, unknown> =>
  pickForwardedModelParameters(normalizeModelParameters(parameters), RESOLVED_PARAMETER_KEYS);

export type { ResolvedSource, ResolveOptions };

const TRACER_NAME = '@launchdarkly/ai-server';

/** Arguments of {@link resolvePrompt}: the shared options, plus the code's model settings. */
export interface ResolvePromptArgs extends ResolveOptions {
  /** The code's model name. */
  model?: string;
  /** The code's provider name, such as `OpenAI` or `Anthropic`. */
  provider?: string;
  /** The code's model parameters. A served variation's are merged over them, key by key. */
  parameters?: Record<string, unknown>;
}

/**
 * What {@link resolvePrompt} returns: the prompt and model settings to send for this request, and
 * `track`, which brackets the provider call that sends them.
 */
export type ResolvedPrompt<P extends string | Message[] = string | Message[]> = {
  /** The prompt to send, in the shape the code passed. */
  readonly prompt: P;
  readonly model?: string;
  readonly provider?: string;
  readonly parameters: Record<string, unknown>;
  readonly source: ResolvedSource;
  /** The served variation's key. Absent on `fallback`. */
  readonly variationKey?: string;
  /**
   * Runs `call`, the app's provider call, as one tracked run: events under the served variation,
   * an `invoke_agent` span with one `chat` child, and the variation's judges and shadows in the
   * background. Returns the call's response unchanged, or rejects with its error. Usage and output
   * are read from OpenAI Chat Completions and Responses, Anthropic Messages, Bedrock Converse and
   * LangChain `AIMessage` responses. Pass `input`, the user's message, for judges and shadows, and
   * `history`, the conversation's earlier turns, for shadows. A shadow runs the candidate on
   * `input` and `history` only, never on the resolved prompt's messages, which on another variation
   * are its template turns rather than conversation. On `fallback` it runs `call` and records nothing.
   */
  track<R>(call: () => R | Promise<R>, options?: { input?: string; history?: Message[] }): Promise<R>;
};

/**
 * Resolves a prompt the app keeps in code against its AI Config for this request. When LaunchDarkly
 * serves `linkedVariation`, the code's own prompt is returned unchanged. When it serves another
 * variation, such as an experiment arm, that variation's prompt is returned in the same shape, with
 * its model, provider and parameters. When the config is off, missing or unreachable, the code's
 * own values are returned, untracked, and the condition is logged once.
 *
 * Rejects only for invalid arguments: an empty `linkedVariation`, `skipJudges` / `skipShadows`
 * without their callback, or `skipShadows` without `handlers` to run the shadow tasks with.
 *
 * @example
 * ```ts
 * const resolved = await resolvePrompt(SYSTEM_PROMPT, {
 *   key: 'support-prompt', context, linkedVariation: 'code', model: 'gpt-4o', provider: 'OpenAI',
 * });
 * const response = await resolved.track(
 *   () => openai.chat.completions.create({
 *     model: resolved.model ?? 'gpt-4o',
 *     messages: [{ role: 'system', content: resolved.prompt }, { role: 'user', content: question }],
 *   }),
 *   { input: question },
 * );
 * ```
 */
export async function resolvePrompt<P extends string | Message[]>(
  prompt: P,
  args: ResolvePromptArgs,
): Promise<ResolvedPrompt<P>> {
  reportUsage('client.resolvePrompt');
  if (typeof prompt !== 'string' && !Array.isArray(prompt)) {
    throw new TypeError('resolvePrompt takes a string or a message list');
  }
  const codeParameters = args.parameters ?? {};
  const fallback = (): ResolvedPrompt<P> =>
    Object.freeze({
      prompt,
      ...(args.model !== undefined && { model: args.model }),
      ...(args.provider !== undefined && { provider: args.provider }),
      parameters: codeParameters,
      source: 'fallback' as const,
      track: async <R>(call: () => R | Promise<R>) => call(),
    });

  const resolution = await resolveCodeDefinedInternal({
    options: args,
    tracerName: TRACER_NAME,
    providerName: (config) => semconvProvider(config.provider?.name),
    codePrompt: typeof prompt === 'string' ? prompt : systemPromptText(prompt),
    codeModel: args.model,
    codeProvider: args.provider,
  });
  if (resolution.source === 'fallback' || !resolution.config) return fallback();

  try {
    const { config } = resolution;
    const linked = resolution.source === 'linked';
    let served: string | Message[] | undefined;
    if (linked) {
      served = typeof prompt === 'string' ? prompt : [...prompt];
    } else {
      served = typeof prompt === 'string' ? resolution.instructions() : resolution.messages();
    }
    // A variation that defines no prompt (empty or missing instructions and no messages) keeps the code's.
    if (served === undefined) {
      served = typeof prompt === 'string' ? prompt : [...prompt];
    }
    const model = linked ? (args.model ?? config.model.name) : config.model.name;
    const provider = linked ? (args.provider ?? config.provider?.name) : config.provider?.name;
    const parameters = linked
      ? (args.parameters ?? servedParameters(config.model.parameters))
      : { ...codeParameters, ...servedParameters(config.model.parameters) };
    const servedPrompt = served as P;

    return Object.freeze({
      prompt: servedPrompt,
      ...(model !== undefined && { model }),
      ...(provider !== undefined && { provider }),
      parameters,
      source: resolution.source,
      variationKey: resolution.variationKey,
      track: <R>(call: () => R | Promise<R>, options: { input?: string; history?: Message[] } = {}) =>
        trackCall(resolution, servedPrompt, model ?? '', provider, call, options.input, options.history),
    });
  } catch (err) {
    resolution.failed(err);
    return fallback();
  }
}

async function trackCall<R>(
  resolution: CodeResolution,
  prompt: string | Message[],
  model: string,
  provider: string | undefined,
  call: () => R | Promise<R>,
  input: string | undefined,
  history: Message[] | undefined,
): Promise<R> {
  let run: ReturnType<CodeResolution['startRun']> | undefined;
  let chat: ReturnType<ReturnType<typeof trace.getTracer>['startSpan']> | undefined;
  try {
    run = resolution.startRun({
      userInput: input,
      // Only the history the app passed: never the prompt's own messages.
      history: Array.isArray(history) && history.length ? [...history] : undefined,
      systemInstructions: typeof prompt === 'string' ? prompt : systemPromptText(prompt),
      inputMessages: spanMessages(prompt, input),
      // `call` settles exactly once, so no timeout can end the run while the provider call runs.
      endsExactly: true,
    });
    chat = trace.getTracer(TRACER_NAME).startSpan(`chat ${model}`, undefined, run.context);
    chat.setAttribute('gen_ai.operation.name', 'chat');
    setModelIdentityAttributes(chat, semconvProvider(provider), model);
  } catch (err) {
    resolution.failed(err);
  }
  if (!run) return call();

  let response: R;
  try {
    const active = run.context;
    response = await otelContext.with(active, call);
  } catch (err) {
    try {
      if (chat) {
        markSpanFailed(chat, err);
        chat.end();
      }
      run.fail(err);
    } catch (trackErr) {
      resolution.failed(trackErr);
    }
    throw err;
  }

  try {
    const usage = parseUsage(responseUsage(response));
    const spanUsage = { input: usage.input, output: usage.output, cacheRead: 0, cacheCreation: 0 };
    run.addUsage(spanUsage);
    const text = responseText(response);
    if (chat) {
      setUsageSpanAttributes(chat, spanUsage);
      chat.setAttribute('gen_ai.response.model', model);
      if (text !== undefined) {
        setOutputContentAttributes(chat, run.captureContent, [
          { role: 'assistant', parts: [{ type: 'text', content: text }] },
        ]);
      }
      chat.setStatus({ code: SpanStatusCode.OK });
      chat.end();
      chat = undefined;
    }
    run.succeed(text ?? '', { outputKnown: text !== undefined });
  } catch (err) {
    resolution.failed(err);
    // The provider call succeeded, so the run does too, even when reading its response failed:
    // otherwise the fallback would later report it as an error. The judges are skipped.
    try {
      if (chat) {
        chat.setStatus({ code: SpanStatusCode.OK });
        chat.end();
      }
      run.succeed('', { outputKnown: false });
    } catch (trackErr) {
      resolution.failed(trackErr);
    }
  }
  return response;
}

/** `gen_ai.provider.name` for a provider name: lower-cased, with Bedrock as `aws.bedrock`. */
function semconvProvider(provider: string | undefined): string {
  const name = (provider ?? '').toLowerCase();
  return name === 'bedrock' ? 'aws.bedrock' : name;
}

function systemPromptText(messages: Message[]): string | undefined {
  const system = messages.filter((m) => m.role === 'system');
  return system.length > 0 ? system.map((m) => contentToText(m.content)).join('\n') : undefined;
}

function spanMessages(prompt: string | Message[], input: string | undefined): SpanMessage[] {
  const messages: SpanMessage[] =
    typeof prompt === 'string'
      ? []
      : prompt
          .filter((m) => m.role !== 'system')
          .map((m) => ({ role: m.role, parts: [{ type: 'text', content: contentToText(m.content) }] }));
  if (input !== undefined) messages.push({ role: 'user', parts: [{ type: 'text', content: input }] });
  return messages;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** Usage from the known response shapes, in names `parseUsage` reads. `{}` for an unknown shape. */
export function responseUsage(response: unknown): Record<string, unknown> {
  const r = record(response);
  const langchain = record(r?.usage_metadata);
  if (langchain) return langchain;
  const usage = record(r?.usage);
  if (!usage) return {};
  // OpenAI Chat Completions.
  if ('prompt_tokens' in usage || 'completion_tokens' in usage) {
    return { input_tokens: usage.prompt_tokens ?? 0, output_tokens: usage.completion_tokens ?? 0 };
  }
  // Anthropic Messages, OpenAI Responses (`input_tokens`) and Bedrock Converse (`inputTokens`).
  return usage;
}

/** The output text of the known response shapes, or `undefined` for an unknown shape. */
export function responseText(response: unknown): string | undefined {
  if (typeof response === 'string') return response;
  const r = record(response);
  if (!r) return undefined;
  // OpenAI Chat Completions.
  if (Array.isArray(r.choices)) {
    const content = record(record(r.choices[0])?.message)?.content;
    return typeof content === 'string' ? content : content === null ? '' : undefined;
  }
  // OpenAI Responses.
  if (typeof r.output_text === 'string') return r.output_text;
  if (Array.isArray(r.output)) {
    return r.output
      .flatMap((item) => {
        const content = record(item)?.content;
        return Array.isArray(content) ? content : [];
      })
      .map((block) => record(block))
      .filter((block) => block?.type === 'output_text' && typeof block.text === 'string')
      .map((block) => block?.text as string)
      .join('');
  }
  // Bedrock Converse.
  const bedrock = record(record(r.output)?.message)?.content;
  if (Array.isArray(bedrock)) {
    return bedrock
      .map((block) => record(block)?.text)
      .filter((text): text is string => typeof text === 'string')
      .join('');
  }
  // Anthropic Messages, then a LangChain AIMessage.
  if (Array.isArray(r.content) && r.type === 'message') {
    return r.content
      .map((block) => record(block))
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block?.text as string)
      .join('');
  }
  if ('content' in r && ('usage_metadata' in r || 'response_metadata' in r || typeof r._getType === 'function')) {
    return langChainContentText(r.content as Parameters<typeof langChainContentText>[0]);
  }
  return undefined;
}
