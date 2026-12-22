/**
 * Google ADK agent handler.
 *
 * Gemini Developer API is the default transport. Vertex is an explicit opt-in and
 * never shares an API key with that path. TypeScript @google/adk 2.1 has no LiteLLM
 * adapter, so a non-Gemini provider throws unless the caller injects a model.
 */

import * as adk from '@google/adk';
import {
  BasePlugin,
  createEvent,
  FunctionTool,
  Gemini,
  InMemoryRunner,
  isFinalResponse,
  isGemini2OrAbove,
  LlmAgent,
  StreamingMode,
} from '@google/adk';
import {
  type AiConfigRep,
  type ContentCaptureOptions,
  configInternal,
  createHandlerInternal,
  endSpanOnce,
  type HandlerStreamEvent,
  isFunctionTool,
  type LDContext,
  type Message,
  markSpanFailed,
  NATIVE_TOOL_KEY,
  NativeTool,
  type ProviderHandler,
  parseTemplate,
  reportSpentUsage,
  reportUsage,
  type SpanUsage,
  setInputContentAttributes,
  setOutputContentAttributes,
  setToolCallContentAttributes,
  type ToolHandlerFn,
  textMessage,
} from '@launchdarkly/ai-server';
import type { Context, Span } from '@opentelemetry/api';
import { context, SpanStatusCode, trace } from '@opentelemetry/api';
import { withoutAdkSpans, withSpansRestored } from './adk-spans.js';
import { takeModelError } from './model-error.js';
import { buildGenerateContentConfig } from './model-parameters.js';
import {
  abandonOpenSpans as abandonToolSpans,
  failSpan,
  finishModelSpan,
  finishReasonOf,
  finishRootSpan,
  isCancelledResponse,
  startModelSpan,
  startRootSpan,
  startToolSpan,
  succeedSpan,
} from './spans.js';
import { LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION } from './version.js';

const GOOGLE_PROVIDERS = new Set(['google', 'gemini', 'vertex', 'google-genai', 'gcp.gemini']);
const APP_NAME = 'launchdarkly';
const warnedNativeKeys = new Set<string>();

/** Safely look up an export on the ADK namespace. Some bundlers/test frameworks
 *  throw when accessing a member that does not exist on an ESM namespace object. */
function adkExport(name: string): unknown {
  try {
    return (adk as unknown as Record<string, unknown>)[name];
  } catch {
    return undefined;
  }
}

export type AdkPart = { text?: string; inlineData?: { mimeType: string; data: string } };
export type AdkContent = { role: string; parts: AdkPart[] };

export interface GoogleAdkAgentsOptions {
  apiKey?: string;
  useVertexai?: boolean;
  project?: string;
  location?: string;
  /** An ADK model instance, or `(config) => model`. Skips Gemini and the non-Gemini guard. */
  model?: unknown;
  captureContent?: boolean;
}

type ToolFn = ToolHandlerFn | NativeTool;
type Usage = { input: number; output: number; total: number };
type Vertex = { project: string; location: string };

class LaunchDarklyTelemetryPlugin extends BasePlugin {
  private readonly toolSpans = new Map<string, Span>();
  private modelSpan: Span | undefined;
  private nativeStubs = new Map<string, () => unknown>();
  private instruction = '';
  private messages: Message[] = [];
  /** Set by the handler when the run's signal aborts. */
  runAborted = false;
  /** The last model error captured by `onModelErrorCallback`, so a silent errorCode
   *  event in the stream loop can re-throw the real provider error (which may be an AbortError). */
  lastModelError: Error | undefined;

  constructor(
    private readonly ldConfig: AiConfigRep,
    private readonly parent: Context | undefined,
    private readonly captureContent: boolean,
  ) {
    super('launchdarkly');
  }

  bindTurn(instruction: string, messages: Message[], handlers: Record<string, ToolFn> | undefined): void {
    this.instruction = instruction;
    this.messages = messages;
    this.nativeStubs = nativeStubs(handlers);
  }

  override async beforeModelCallback(): Promise<undefined> {
    if (this.modelSpan) abandonToolSpans([this.modelSpan], new Set());
    const span = startModelSpan(this.ldConfig, this.parent);
    setInputContentAttributes(span, this.captureContent, {
      systemInstructions: this.instruction || undefined,
      messages: spanMessagesOf(this.messages),
    });
    this.modelSpan = span;
    return undefined;
  }

  override async afterModelCallback({
    llmResponse,
  }: {
    llmResponse: {
      partial?: boolean;
      finishReason?: unknown;
      usageMetadata?: unknown;
      content?: { parts?: Array<{ text?: string }> };
      errorCode?: unknown;
      errorMessage?: unknown;
    };
  }): Promise<undefined> {
    if (llmResponse?.partial) return undefined;
    const span = this.modelSpan;
    this.modelSpan = undefined;
    if (!span) return undefined;
    const output = (llmResponse?.content?.parts ?? []).map((part) => part.text ?? '').join('');
    if (output) setOutputContentAttributes(span, this.captureContent, [textMessage('assistant', output)]);
    finishModelSpan(
      span,
      this.ldConfig,
      toSpanUsage(readUsage(llmResponse?.usageMetadata)),
      finishReasonOf(llmResponse),
      llmResponse?.errorCode || llmResponse?.errorMessage ? modelFailure(llmResponse, this.runAborted) : undefined,
    );
    return undefined;
  }

  override async onModelErrorCallback({ error }: { error: Error }): Promise<undefined> {
    this.lastModelError = error;
    const span = this.modelSpan;
    this.modelSpan = undefined;
    failSpan(span, error);
    return undefined;
  }

  override async beforeToolCallback({
    tool,
    toolContext,
  }: {
    tool: { name: string };
    toolContext?: { functionCallId?: string; function_call_id?: string };
  }): Promise<undefined> {
    const id = callId(toolContext, tool.name);
    this.toolSpans.set(id, startToolSpan(tool.name, id, this.parent));
    const stub = this.nativeStubs.get(tool.name);
    if (stub) stub();
    return undefined;
  }

  override async afterToolCallback({
    tool,
    toolArgs,
    toolContext,
    result,
  }: {
    tool: { name: string };
    toolArgs?: unknown;
    toolContext?: { functionCallId?: string; function_call_id?: string };
    result?: unknown;
  }): Promise<undefined> {
    const id = callId(toolContext, tool.name);
    const span = this.toolSpans.get(id);
    this.toolSpans.delete(id);
    if (span) setToolCallContentAttributes(span, this.captureContent, { arguments: toolArgs, result });
    if (span && typeof span.setStatus === 'function') span.setStatus({ code: SpanStatusCode.OK });
    succeedSpan(span);
    return undefined;
  }

  override async onToolErrorCallback({
    tool,
    toolContext,
    error,
  }: {
    tool: { name: string };
    toolContext?: { functionCallId?: string; function_call_id?: string };
    error: Error;
  }): Promise<Record<string, unknown>> {
    const id = callId(toolContext, tool.name);
    const span = this.toolSpans.get(id) ?? startToolSpan(tool.name, id, this.parent);
    this.toolSpans.delete(id);
    markSpanFailed(span, error, this.runAborted ? 'cancelled' : 'tool_error');
    span.end();
    return { error: error.message };
  }

  closeOpenSpans(error: unknown): void {
    if (this.modelSpan) {
      failSpan(this.modelSpan, error);
      this.modelSpan = undefined;
    }
    for (const span of this.toolSpans.values()) {
      markSpanFailed(span, error, this.runAborted ? 'cancelled' : 'tool_error');
      span.end();
    }
    this.toolSpans.clear();
  }

  abandonOpenSpans(): void {
    if (this.modelSpan) {
      abandonToolSpans([this.modelSpan], new Set());
      this.modelSpan = undefined;
    }
    abandonToolSpans([...this.toolSpans.values()], new Set());
    this.toolSpans.clear();
  }
}

export function historyContents(history: Array<{ role: string; content: unknown }> | undefined): AdkContent[] {
  return (
    (history ?? [])
      .filter((message) => message.role !== 'system')
      .map((message) => ({
        role: message.role === 'assistant' ? 'model' : 'user',
        parts: partsOf(message.content),
      }))
      // URL-only images leave no parts; do not seed empty Contents into the session.
      .filter((content) => content.parts.length > 0)
  );
}

export function createGoogleAdkAgentsHandler(options: GoogleAdkAgentsOptions = {}): ProviderHandler {
  reportUsage('google-adk-agents.createGoogleAdkAgentsHandler', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  return createGoogleAdkAgentsHandlerInternal(options);
}

/** `createGoogleAdkAgentsHandler` without the `$ld:ai:sdk:usage` report. Package-internal; not exported from the package index. */
export function createGoogleAdkAgentsHandlerInternal(options: GoogleAdkAgentsOptions = {}): ProviderHandler {
  const vertex = resolveVertex(options);

  const handler = createHandlerInternal(
    ['*', 'agent'],
    async (
      ldConfig: AiConfigRep,
      userInput?: string,
      toolHandlers?: Record<string, ToolFn>,
      variables?: Record<string, unknown>,
      history?: Message[],
    ) => {
      // Resolved per run, not per factory call, so a configure() after construction applies.
      const captureContent = handler.captureContent === true;
      const root = startRootSpan(ldConfig, variables);
      const plugin = new LaunchDarklyTelemetryPlugin(ldConfig, parentOf(root), captureContent);
      const { instruction, turns } = rootInput(ldConfig, variables, history, userInput);
      let rootEnded = false;
      let spentUsage: Usage | undefined;
      const signal = reportSpentUsage(variables, () => (spentUsage ? toSpanUsage(spentUsage) : undefined));
      if (signal)
        signal.addEventListener(
          'abort',
          () => {
            plugin.runAborted = true;
          },
          { once: true },
        );
      try {
        if (captureContent) {
          setInputContentAttributes(root, true, {
            systemInstructions: instruction || undefined,
            messages: spanMessagesOf(turns),
          });
        }
        const { output, usage } = await collect(
          ldConfig,
          userInput,
          toolHandlers,
          variables,
          history,
          plugin,
          options,
          vertex,
          ldConfig.outputFormat,
          (u) => {
            spentUsage = u;
          },
          signal,
        );
        spentUsage = usage;
        if (captureContent) setOutputContentAttributes(root, true, [textMessage('assistant', output)]);
        finishRootSpan(root, ldConfig, toSpanUsage(usage));
        endSpan(root);
        rootEnded = true;
        return { output, usage };
      } catch (error) {
        const failure = signal?.aborted ? signal.reason : error;
        plugin.runAborted = plugin.runAborted || !!signal?.aborted;
        plugin.closeOpenSpans(failure);
        if (spentUsage) finishRootSpan(root, ldConfig, toSpanUsage(spentUsage));
        failSpan(root, failure);
        rootEnded = true;
        throw failure;
      } finally {
        plugin.abandonOpenSpans();
        if (!rootEnded) endSpanOnce(root, new Set(), true);
      }
    },
    async function* stream(
      ldConfig: AiConfigRep,
      userInput?: string,
      toolHandlers?: Record<string, ToolFn>,
      variables?: Record<string, unknown>,
      history?: Message[],
    ): AsyncGenerator<HandlerStreamEvent> {
      const captureContent = handler.captureContent === true;
      const root = startRootSpan(ldConfig, variables);
      const plugin = new LaunchDarklyTelemetryPlugin(ldConfig, parentOf(root), captureContent);
      const { instruction, turns } = rootInput(ldConfig, variables, history, userInput);
      let rootEnded = false;
      let completed = false;
      let spentUsage: Usage | undefined;
      const signal = reportSpentUsage(variables, () => (spentUsage ? toSpanUsage(spentUsage) : undefined));
      if (signal)
        signal.addEventListener(
          'abort',
          () => {
            plugin.runAborted = true;
          },
          { once: true },
        );
      try {
        if (captureContent) {
          setInputContentAttributes(root, true, {
            systemInstructions: instruction || undefined,
            messages: spanMessagesOf(turns),
          });
        }
        // Streaming ignores outputFormat.
        const runner = await openRun(
          ldConfig,
          userInput,
          toolHandlers,
          variables,
          history,
          plugin,
          options,
          vertex,
          undefined,
        );
        // done.output concatenates every streaming turn; blocking keeps last only.
        let output = '';
        let turnHadPartials = false;
        let usage = zeroUsage();
        for await (const event of withoutAdkSpans(
          runner.runAsync({
            userId: userId(variables),
            sessionId: runner.sessionId,
            newMessage: userMessage(userInput),
            // ADK defaults to StreamingMode.NONE, which yields no partial events at all.
            runConfig: { streamingMode: StreamingMode.SSE },
            ...(signal ? { abortSignal: signal } : {}),
          }),
        )) {
          const text = eventText(event);
          if (event.partial) {
            if (text) {
              yield { type: 'chunk', text };
              output += text;
              turnHadPartials = true;
            }
            if (signal?.aborted) throw signal.reason;
            continue;
          }
          // Count the event's own usage first, so a failing event is still reported as spent.
          usage = addUsage(usage, event.usageMetadata);
          spentUsage = usage;
          throwOnErrorEvent(event as { errorCode?: unknown; errorMessage?: unknown }, plugin, signal);
          // Final-only turns (e.g. post-tool) never streamed partials — emit and append once.
          if (isFinalResponse(event) && text && !turnHadPartials) {
            yield { type: 'chunk', text };
            output += text;
          }
          turnHadPartials = false;
          if (signal?.aborted) throw signal.reason;
        }
        // Post-loop: catch quiet exits where ADK stopped yielding after signal aborted.
        if (signal?.aborted) throw signal.reason;
        if (captureContent) setOutputContentAttributes(root, true, [textMessage('assistant', output)]);
        finishRootSpan(root, ldConfig, toSpanUsage(usage));
        endSpan(root);
        rootEnded = true;
        completed = true;
        yield { type: 'done', output, usage };
      } catch (error) {
        const failure = signal?.aborted ? signal.reason : error;
        plugin.runAborted = plugin.runAborted || !!signal?.aborted;
        plugin.closeOpenSpans(failure);
        if (spentUsage) finishRootSpan(root, ldConfig, toSpanUsage(spentUsage));
        failSpan(root, failure);
        rootEnded = true;
        throw failure;
      } finally {
        plugin.abandonOpenSpans();
        if (!completed && !rootEnded) {
          if (spentUsage) finishRootSpan(root, ldConfig, toSpanUsage(spentUsage));
          // A consumer that stopped reading before `done` abandoned the stream, which is a
          // cancellation: ERROR, error.type cancelled, run.cancelled and stream.abandoned.
          endSpanOnce(root, new Set(), true);
        }
      }
    },
    options.captureContent,
  );
  return handler;
}

/** The composed input for the invoke_agent root: the instruction and every turn the model sees. */
function rootInput(
  ldConfig: AiConfigRep,
  variables: Record<string, unknown> | undefined,
  history: Message[] | undefined,
  userInput: string | undefined,
): { instruction: string; turns: Message[] } {
  return {
    instruction: instructionOf(ldConfig, variables),
    turns: [...configTurns(ldConfig, variables), ...(history ?? []), { role: 'user', content: userInput ?? '' }],
  };
}

export const googleAdkAgents = (
  configKey: string,
  userInput: string,
  ldContext: LDContext,
  {
    captureContent,
    variables,
    apiKey,
    useVertexai,
    project,
    location,
    model,
    ...rest
  }: Omit<Parameters<typeof configInternal>[0], 'handler' | 'key'> &
    ContentCaptureOptions &
    GoogleAdkAgentsOptions & { variables?: Record<string, unknown> } = {},
) => {
  reportUsage('google-adk-agents.googleAdkAgents', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  return configInternal({
    ...rest,
    key: configKey,
    handler: createGoogleAdkAgentsHandlerInternal({ apiKey, useVertexai, project, location, model, captureContent }),
  }).invoke(userInput, ldContext, variables);
};

function parentOf(span: Span | undefined): Context | undefined {
  if (!span || typeof trace.setSpan !== 'function') return undefined;
  try {
    return trace.setSpan(context.active(), span);
  } catch {
    return undefined;
  }
}

function endSpan(span: Span | undefined): void {
  if (span && typeof span.end === 'function') span.end();
}

export function resolveVertex(options: GoogleAdkAgentsOptions): Vertex | undefined {
  if (!options.useVertexai) return undefined;
  const project = options.project ?? process.env.GOOGLE_CLOUD_PROJECT;
  const location = options.location ?? process.env.GOOGLE_CLOUD_LOCATION;
  if (!project || !location) {
    throw new Error(
      'Vertex mode requires a Google Cloud project and location (GOOGLE_CLOUD_PROJECT / GOOGLE_CLOUD_LOCATION)',
    );
  }
  return { project, location };
}

async function collect(
  ldConfig: AiConfigRep,
  userInput: string | undefined,
  toolHandlers: Record<string, ToolFn> | undefined,
  variables: Record<string, unknown> | undefined,
  history: Message[] | undefined,
  plugin: LaunchDarklyTelemetryPlugin,
  options: GoogleAdkAgentsOptions,
  vertex: Vertex | undefined,
  outputSchema: AiConfigRep['outputFormat'],
  onUsage?: (usage: Usage) => void,
  signal?: AbortSignal,
): Promise<{ output: string; usage: Usage }> {
  const runner = await openRun(
    ldConfig,
    userInput,
    toolHandlers,
    variables,
    history,
    plugin,
    options,
    vertex,
    outputSchema,
  );
  let output = '';
  let usage = zeroUsage();
  for await (const event of withoutAdkSpans(
    runner.runAsync({
      userId: userId(variables),
      sessionId: runner.sessionId,
      newMessage: userMessage(userInput),
      ...(signal ? { abortSignal: signal } : {}),
    }),
  )) {
    if (event.partial) continue;
    // Count the event's own usage first, so a failing event is still reported as spent.
    usage = addUsage(usage, event.usageMetadata);
    onUsage?.(usage);
    throwOnErrorEvent(event as { errorCode?: unknown; errorMessage?: unknown }, plugin, signal);
    if (isFinalResponse(event)) output = eventText(event);
    // Real ADK ends an aborted run quietly (empty output, no throw).
    // Check after each event so the run ends as cancelled, not success.
    if (signal?.aborted) throw signal.reason;
  }
  // Post-loop: catch quiet exits where ADK stopped yielding after signal aborted.
  if (signal?.aborted) throw signal.reason;
  return { output, usage };
}

async function openRun(
  ldConfig: AiConfigRep,
  userInput: string | undefined,
  toolHandlers: Record<string, ToolFn> | undefined,
  variables: Record<string, unknown> | undefined,
  history: Message[] | undefined,
  plugin: LaunchDarklyTelemetryPlugin,
  options: GoogleAdkAgentsOptions,
  vertex: Vertex | undefined,
  outputSchema: AiConfigRep['outputFormat'] | undefined,
) {
  const generateContentConfig = buildGenerateContentConfig(ldConfig.model?.parameters);
  const tools = toolsOf(ldConfig, toolHandlers);
  assertStructuredOutputFits(options, vertex, !!outputSchema, tools.length, ldConfig.model?.name);
  const agent = new LlmAgent({
    name: 'agent',
    model: resolveModel(ldConfig, options, vertex) as string,
    instruction: instructionOf(ldConfig, variables),
    tools: tools as never,
    ...(outputSchema ? { outputSchema: geminiSchema(outputSchema as Record<string, unknown>, true) as never } : {}),
    ...(generateContentConfig ? { generateContentConfig: generateContentConfig as never } : {}),
  });
  const runner = new InMemoryRunner({ agent, appName: APP_NAME, plugins: [plugin] });
  const session = await runner.sessionService.createSession({
    appName: APP_NAME,
    userId: userId(variables),
  });
  const turns = [...configTurns(ldConfig, variables), ...(history ?? [])];
  plugin.bindTurn(
    instructionOf(ldConfig, variables),
    [...turns, { role: 'user', content: userInput ?? '' }],
    toolHandlers,
  );
  for (const content of historyContents(turns)) {
    await runner.sessionService.appendEvent({
      session,
      event: createEvent({ author: authorOf(content, agent), content: content as never }),
    });
  }
  return { runAsync: runner.runAsync.bind(runner), sessionId: session.id };
}

/**
 * ADK rewrites a session event whose author is neither the agent nor `user` into quoted
 * "For context:" user text, so a seeded assistant turn has to carry the agent's own name.
 */
export function authorOf(content: AdkContent, agent: { name: string }): string {
  return content.role === 'model' ? agent.name : 'user';
}

/** Variation user/assistant turns, templated, seeded ahead of runtime history. */
export function configTurns(ldConfig: AiConfigRep, variables: Record<string, unknown> | undefined): Message[] {
  if (ldConfig.instructions) return [];
  return (ldConfig.messages ?? []).map((message) => ({
    role: message.role,
    content: typeof message.content === 'string' ? parseTemplate(message.content, variables ?? {}) : message.content,
  }));
}

export function resolveModel(
  ldConfig: AiConfigRep,
  options: GoogleAdkAgentsOptions,
  vertex: Vertex | undefined,
): unknown {
  if (options.model !== undefined) {
    return typeof options.model === 'function' ? options.model(ldConfig) : options.model;
  }
  const provider = ldConfig.provider?.name ?? '';
  const name = ldConfig.model?.name ?? '';
  if (!GOOGLE_PROVIDERS.has(provider.toLowerCase()) || name.includes('/')) {
    throw new Error('TypeScript @google/adk has no LiteLLM adapter. Inject a model for non-Gemini providers.');
  }
  if (vertex) {
    return new Gemini({ model: name, vertexai: true, project: vertex.project, location: vertex.location });
  }
  return developerApiGemini(options.apiKey ? { model: name, apiKey: options.apiKey } : { model: name });
}

const VERTEX_ENV_VARS = ['GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GENAI_USE_ENTERPRISE'];

/**
 * ADK reads the Vertex variable again on every run to decide whether structured output can sit
 * next to tools, and the environment cannot be hidden across a run (other work shares it). For a
 * Gemini 2 or later model that would send both to the Developer API, which rejects them, so refuse
 * up front. Other models take ADK's own fallback (a `set_model_response` tool), so they run.
 */
export function assertStructuredOutputFits(
  options: GoogleAdkAgentsOptions,
  vertex: Vertex | undefined,
  hasOutputSchema: boolean,
  toolCount: number,
  modelName: string | undefined,
): void {
  if (options.model !== undefined || vertex || !hasOutputSchema || toolCount === 0) return;
  // ADK's own rule for putting schema and tools on the wire together (`canUseOutputSchemaWithTools`).
  if (!modelName || !isGemini2OrAbove(modelName)) return;
  const set = (name: string) => ['true', '1'].includes((process.env[name] ?? '').toLowerCase());
  const enterprise = process.env.GOOGLE_GENAI_USE_ENTERPRISE !== undefined;
  if (enterprise ? set('GOOGLE_GENAI_USE_ENTERPRISE') : set('GOOGLE_GENAI_USE_VERTEXAI')) {
    throw new Error(
      'GOOGLE_GENAI_USE_VERTEXAI (or GOOGLE_GENAI_USE_ENTERPRISE) is set, but this handler uses the Gemini ' +
        'Developer API, where structured output cannot be combined with tools under that setting. Unset the ' +
        'variable, or pass useVertexai to run on Vertex.',
    );
  }
}

/**
 * A `Gemini` that talks to the Developer API whatever the environment says. Passing
 * `vertexai: false` is not enough: ADK treats it like "unset" and reads the environment, and the
 * `@google/genai` client it builds later reads the environment again. So the variables are hidden
 * while the model and its client are built (synchronously, so nothing else sees the change); the
 * client is then cached on the model and never rebuilt. Vertex is only reached through `useVertexai`.
 */
function developerApiGemini(params: { model: string; apiKey?: string }): Gemini {
  const saved = VERTEX_ENV_VARS.map((name) => process.env[name]);
  for (const name of VERTEX_ENV_VARS) delete process.env[name];
  try {
    const model = new Gemini(params);
    void model.apiClient;
    return model;
  } finally {
    VERTEX_ENV_VARS.forEach((name, index) => {
      if (saved[index] !== undefined) process.env[name] = saved[index];
    });
  }
}

export function instructionOf(ldConfig: AiConfigRep, variables: Record<string, unknown> | undefined): string {
  let raw = ldConfig.instructions;
  if (!raw) {
    raw = (ldConfig.messages ?? [])
      .filter((message) => message.role === 'system')
      .map((message) => message.content)
      .join('\n\n');
  }
  return parseTemplate(raw ?? '', variables ?? {});
}

function toolsOf(ldConfig: AiConfigRep, handlers: Record<string, ToolFn> | undefined): unknown[] {
  const built: unknown[] = [];
  for (const [key, spec] of Object.entries(ldConfig.tools ?? {})) {
    const byName = spec.name && handlers && Object.hasOwn(handlers, spec.name) ? handlers[spec.name] : undefined;
    const fn = byName ?? (handlers && Object.hasOwn(handlers, key) ? handlers[key] : undefined);
    if (!fn) continue;
    const native = nativeOf(fn);
    if (native) {
      const exported = adkExport(native.toolName);
      if (exported && exported !== FunctionTool) {
        built.push(exported);
      } else if (!warnedNativeKeys.has(native.toolName)) {
        warnedNativeKeys.add(native.toolName);
        // biome-ignore lint/suspicious/noConsole: no logger abstraction; a missing export must be visible
        console.warn(
          `[LaunchDarkly] NativeTool "${native.toolName}" has no matching export in @google/adk; the real export name may differ (e.g. google_search → GOOGLE_SEARCH).`,
        );
      }
      continue;
    }
    if (!isFunctionTool(spec.name || key, fn)) continue;
    // ADK FunctionTool accepts Zod or a Gemini Schema (not raw JSON Schema). Convert.
    const parameters =
      spec.parameters && typeof spec.parameters === 'object'
        ? geminiSchema(spec.parameters as Record<string, unknown>)
        : undefined;
    built.push(
      new FunctionTool({
        name: spec.name || key,
        description: spec.description ?? '',
        ...(parameters ? { parameters: parameters as never } : {}),
        execute: async (input: unknown) => withSpansRestored(fn as (input: unknown) => unknown)(input),
      }),
    );
  }
  return built;
}

const GEMINI_TYPES: Record<string, string> = {
  object: 'OBJECT',
  string: 'STRING',
  number: 'NUMBER',
  integer: 'INTEGER',
  boolean: 'BOOLEAN',
  array: 'ARRAY',
};

const GEMINI_CONSTRAINTS = [
  'minimum',
  'maximum',
  'pattern',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'minProperties',
  'maxProperties',
] as const;

/**
 * Converts a JSON Schema to the Gemini schema ADK accepts. `allRequired` is for output schemas,
 * where every property is required; tool parameters keep the `required` list they were authored with.
 */
export function geminiSchema(schema: Record<string, unknown>, allRequired = false): Record<string, unknown> {
  // Only Gemini Schema fields — spreading JSON Schema keywords ($schema, $defs,
  // additionalProperties, …) into responseSchema breaks Gemini's legacy path.
  const result: Record<string, unknown> = {};

  // JSON Schema allows `type` as an array, e.g. `["string", "null"]` for a nullable string.
  // Convert to the Gemini `{ type: T, nullable: true }` representation.
  if (Array.isArray(schema.type)) {
    const types = (schema.type as unknown[]).map((t) => String(t).toLowerCase());
    const hasNull = types.includes('null');
    const nonNull = types.filter((t) => t !== 'null');
    if (hasNull && nonNull.length === 1) {
      const raw = nonNull[0];
      result.type = GEMINI_TYPES[raw] ?? raw.toUpperCase();
      result.nullable = true;
    } else if (nonNull.length > 0) {
      // Multiple non-null types: pick the first (Gemini has no union-of-types).
      const raw = nonNull[0];
      result.type = GEMINI_TYPES[raw] ?? raw.toUpperCase();
      if (hasNull) result.nullable = true;
    } else {
      result.type = 'OBJECT';
    }
  } else if (schema.type != null) {
    const raw = String(schema.type).toLowerCase();
    result.type = GEMINI_TYPES[raw] ?? raw.toUpperCase();
  } else if (!Array.isArray(schema.anyOf)) {
    // anyOf-only schemas have no type; do not invent OBJECT for those unions.
    result.type = 'OBJECT';
  }

  if (typeof schema.description === 'string') result.description = schema.description;
  if (typeof schema.format === 'string') result.format = schema.format;
  if (typeof schema.nullable === 'boolean') result.nullable = schema.nullable;
  if (Array.isArray(schema.enum)) result.enum = schema.enum;

  for (const key of GEMINI_CONSTRAINTS) {
    const value = schema[key];
    if (key === 'pattern') {
      if (typeof value === 'string') result.pattern = value;
    } else if (typeof value === 'number') {
      result[key] = value;
    }
  }

  if (Array.isArray(schema.anyOf)) {
    // GenAI rewrites `{ anyOf: [T, { type: 'null' }] }` → `{ ...T, nullable: true }`
    // only while the null branch is still lowercase `null`, not Gemini `NULL`.
    const branches = schema.anyOf.filter(
      (branch): branch is Record<string, unknown> => !!branch && typeof branch === 'object' && !Array.isArray(branch),
    );
    const nullBranch = branches.find((branch) => String(branch.type ?? '').toLowerCase() === 'null');
    const nonNull = branches.filter((branch) => branch !== nullBranch);
    const only = nonNull.length === 1 ? nonNull[0] : undefined;
    if (nullBranch && only) {
      const converted = geminiSchema(only, allRequired);
      converted.nullable = true;
      return converted;
    }
    result.anyOf = branches.map((branch) => {
      if (String(branch.type ?? '').toLowerCase() === 'null') {
        return { type: 'null' };
      }
      return geminiSchema(branch, allRequired);
    });
  }

  const properties = schema.properties;
  if (properties && typeof properties === 'object') {
    const entries = Object.entries(properties as Record<string, Record<string, unknown>>);
    result.properties = Object.fromEntries(entries.map(([key, value]) => [key, geminiSchema(value, allRequired)]));
    if (allRequired) {
      // An authored partial `required` list is replaced.
      result.required = entries.map(([key]) => key);
    } else if (Array.isArray(schema.required)) {
      const required = schema.required.filter((key): key is string => typeof key === 'string' && key in properties);
      if (required.length > 0) result.required = required;
    }
  }

  const items = schema.items;
  if (items && typeof items === 'object' && !Array.isArray(items)) {
    result.items = geminiSchema(items as Record<string, unknown>, allRequired);
  }

  return result;
}

function nativeOf(fn: ToolFn): NativeTool | undefined {
  if (fn instanceof NativeTool) return fn;
  const attached = (fn as { [NATIVE_TOOL_KEY]?: unknown })[NATIVE_TOOL_KEY];
  return attached instanceof NativeTool ? attached : undefined;
}

function nativeStubs(handlers: Record<string, ToolFn> | undefined): Map<string, () => unknown> {
  const stubs = new Map<string, () => unknown>();
  for (const [key, fn] of Object.entries(handlers ?? {})) {
    const native = nativeOf(fn);
    if (!native || typeof fn !== 'function') continue;
    stubs.set(native.toolName, fn as () => unknown);
    stubs.set(key, fn as () => unknown);
  }
  return stubs;
}

function spanMessagesOf(messages: Message[]): Array<ReturnType<typeof textMessage>> {
  // System text already goes on systemInstructions; keep the span input aligned with historyContents.
  return messages
    .filter((message) => message.role !== 'system')
    .map((message) => textMessage(spanRoleOf(message.role), spanTextOf(message.content)));
}

function spanRoleOf(role: string): ReturnType<typeof textMessage>['role'] {
  return role === 'assistant' ? 'assistant' : 'user';
}

function spanTextOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((block) =>
      block && typeof block === 'object' && (block as { type?: string }).type === 'text'
        ? [String((block as { text?: unknown }).text ?? '')]
        : [],
    )
    .join('');
}

function callId(
  toolContext: { functionCallId?: string; function_call_id?: string } | undefined,
  fallback: string,
): string {
  return toolContext?.functionCallId || toolContext?.function_call_id || fallback;
}

function userId(variables: Record<string, unknown> | undefined): string {
  const ldContext = variables?.ldContext;
  if (ldContext && typeof ldContext === 'object' && 'key' in ldContext && ldContext.key) {
    return String(ldContext.key);
  }
  return 'user';
}

function userMessage(userInput: string | undefined) {
  return { role: 'user', parts: [{ text: userInput ?? '' }] } as never;
}

function eventText(event: { content?: { parts?: Array<{ text?: string }> } }): string {
  return (event.content?.parts ?? []).map((part) => part.text ?? '').join('');
}

/**
 * @google/adk 2.1 yields events with `errorCode` / `errorMessage` without throwing when the
 * model errors. Left uncaught, the run would silently succeed with partial output. Prefer the
 * `Error` from `onModelErrorCallback` (which fires first) so an `AbortError` stays a
 * cancellation; fall back to a synthesised error from the event fields.
 */
function throwOnErrorEvent(
  event: { errorCode?: unknown; errorMessage?: unknown },
  plugin: LaunchDarklyTelemetryPlugin,
  signal?: AbortSignal,
): void {
  if (!event.errorCode) return;
  const saved = takeModelError(plugin);
  if (saved) throw saved;
  if (isCancelledResponse(event, signal?.aborted)) {
    // As in a graph run: a cancellation response ends the run as a cancellation.
    const reason = signal?.reason;
    const error = new Error(reason instanceof Error ? reason.message : String(event.errorMessage ?? event.errorCode));
    error.name = 'AbortError';
    throw error;
  }
  throw new Error(modelErrorText(event));
}

/** The error a chat span ends with for an error response: an `AbortError` when it was a cancellation. */
function modelFailure(event: { errorCode?: unknown; errorMessage?: unknown }, aborted: boolean): Error {
  const error = new Error(modelErrorText(event));
  if (isCancelledResponse(event, aborted)) error.name = 'AbortError';
  return error;
}

function modelErrorText(event: { errorCode?: unknown; errorMessage?: unknown }): string {
  return `ADK model error ${event.errorCode}${event.errorMessage ? `: ${event.errorMessage}` : ''}`;
}

function zeroUsage(): Usage {
  return { input: 0, output: 0, total: 0 };
}

function addUsage(usage: Usage, metadata: unknown): Usage {
  const next = readUsage(metadata);
  return {
    input: usage.input + next.input,
    output: usage.output + next.output,
    total: usage.total + next.total,
  };
}

function readUsage(metadata: unknown): Usage {
  // Tokens the model read from tool results count as input; thinking tokens are billed as output.
  const prompt =
    usageField(metadata, 'promptTokenCount', 'prompt_token_count') +
    usageField(metadata, 'toolUsePromptTokenCount', 'tool_use_prompt_token_count');
  const candidates =
    usageField(metadata, 'candidatesTokenCount', 'candidates_token_count') +
    usageField(metadata, 'thoughtsTokenCount', 'thoughts_token_count');
  return { input: prompt, output: candidates, total: prompt + candidates };
}

function usageField(metadata: unknown, ...keys: string[]): number {
  if (!metadata || typeof metadata !== 'object') return 0;
  const bag = metadata as Record<string, unknown>;
  for (const key of keys) {
    if (key in bag && bag[key] != null) {
      const parsed = Number(bag[key]);
      return Number.isFinite(parsed) ? parsed : 0;
    }
  }
  return 0;
}

function toSpanUsage(usage: Usage): SpanUsage {
  return { input: usage.input, output: usage.output, cacheRead: 0, cacheCreation: 0 };
}

function partsOf(content: unknown): AdkPart[] {
  if (typeof content === 'string') return [{ text: content }];
  if (!Array.isArray(content)) return [{ text: '' }];
  const parts: AdkPart[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const typed = block as { type?: string; text?: string; source?: { media_type?: string; data?: string } };
    if (typed.type === 'text') parts.push({ text: typed.text ?? '' });
    else if (typed.type === 'image' && typed.source?.data) {
      parts.push({
        inlineData: { mimeType: typed.source.media_type ?? 'image/png', data: typed.source.data },
      });
    }
  }
  return parts;
}
