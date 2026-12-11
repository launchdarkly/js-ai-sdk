import {
  type Message,
  type ResolveOptions,
  reportUsage,
  resolveCodeDefinedInternal,
  type SpanMessage,
  setToolCallContentAttributes,
  type ToolHandlerFn,
} from '@launchdarkly/ai-server';
import {
  Agent,
  type AgentConfiguration,
  type AgentInputItem,
  getCurrentTrace,
  type Model,
  type ModelProvider,
  type RunContext,
  type Tool,
} from '@openai/agents';
import { type Context, context, type Span, SpanStatusCode } from '@opentelemetry/api';
import { type AnyAgent, CannotRunError, isFunctionTool, mapVariationOntoAgent } from './agent-mapping.js';
import {
  createOpenAIAgentsHandlerInternal,
  defaultModelProvider,
  failSpan,
  SpanningModel,
  startToolSpan,
  toolArguments,
} from './handler.js';
import { LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION } from './version.js';

const TRACER_NAME = '@launchdarkly/ai-openai-agents';

/** The text of an input item's content, for judges and shadows. */
function itemText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part as { text?: unknown }).text)
    .filter((text): text is string => typeof text === 'string')
    .join('');
}

/**
 * The run's input as the first model turn saw it: the last user message is `userInput`, the user
 * and assistant messages before it are `history`. Tool calls and other items are left out.
 */
export function runInput(items: AgentInputItem[] | undefined): { userInput?: string; history?: Message[] } {
  const messages = (items ?? [])
    .map((item) => item as { role?: unknown; content?: unknown; type?: unknown })
    .filter((item) => (item.role === 'user' || item.role === 'assistant') && (!item.type || item.type === 'message'))
    .map((item) => ({ role: item.role as 'user' | 'assistant', content: itemText(item.content) }));
  const lastUser = messages.map((m) => m.role).lastIndexOf('user');
  if (lastUser < 0) return { history: messages.length ? messages : undefined };
  const history = messages.slice(0, lastUser);
  return { userInput: messages[lastUser].content, ...(history.length && { history }) };
}

const spanMessages = (messages: { userInput?: string; history?: Message[] }): SpanMessage[] => [
  ...(messages.history ?? []).map((m) => ({
    role: m.role,
    parts: [{ type: 'text' as const, content: String(m.content) }],
  })),
  ...(messages.userInput !== undefined
    ? [{ role: 'user', parts: [{ type: 'text' as const, content: messages.userInput }] }]
    : []),
];

type Usage = { inputTokens?: number; outputTokens?: number; inputTokensDetails?: unknown };

const usageTotals = (usage: Usage | undefined) => ({
  input: Number(usage?.inputTokens) || 0,
  output: Number(usage?.outputTokens) || 0,
});

/**
 * Copies the code agent's own listeners onto the copy, ahead of the SDK's. `agent.clone()` does not
 * copy them, so without this a listener the app added to its agent would stop firing once the app
 * runs the returned copy instead. Reads the Agents SDK's event emitter, which is a Node
 * `EventEmitter` in Node; on another runtime the listeners are not copied, and the app adds them
 * to the returned agent.
 */
function copyListeners(from: AnyAgent, to: AnyAgent): void {
  const emitter = (
    from as unknown as {
      eventEmitter?: { eventNames?: () => (string | symbol)[]; listeners?: (n: string | symbol) => unknown[] };
    }
  ).eventEmitter;
  if (typeof emitter?.eventNames !== 'function' || typeof emitter.listeners !== 'function') return;
  for (const name of emitter.eventNames()) {
    for (const listener of emitter.listeners(name)) {
      // biome-ignore lint/suspicious/noExplicitAny: copied listeners keep the signature they were added with
      to.on(name as any, listener as any);
    }
  }
}

/** The model a copy's turns go through, wrapped so each turn is a `chat` span under its run. */
function wrapModel(
  model: string | Model | undefined,
  modelProvider: ModelProvider | undefined,
  parent: () => Context,
  captureContent: boolean,
): Model | string | undefined {
  // No model: the Runner's own (`RunConfig.model`, or its default) applies, and wrapping would override it.
  if (model === undefined || model === Agent.DEFAULT_MODEL_PLACEHOLDER) return model;
  if (typeof model === 'string') {
    const provider = modelProvider ?? defaultModelProvider();
    return new SpanningModel(async () => provider.getModel(model), { model: { name: model } }, parent, captureContent);
  }
  const name = (model as { model?: unknown; name?: unknown }).model ?? (model as { name?: unknown }).name;
  return new SpanningModel(model, { model: { name: typeof name === 'string' ? name : '' } }, parent, captureContent);
}

/**
 * Resolves an OpenAI Agents `Agent` the app keeps in code against its AI Config for this request,
 * and returns the agent to run with the app's own `Runner`.
 *
 * - When LaunchDarkly serves `linkedVariation`, the returned agent is a copy with the code's own
 *   content, unchanged.
 * - When it serves another variation, such as an experiment arm, the copy has that variation's
 *   instructions, model, model settings and tool selection. Everything else the code set stays.
 * - When the config is off, missing or unreachable, or the variation cannot run on this agent, the
 *   code's own agent is returned, untracked, and the condition is logged once.
 *
 * A copy tracks each run as `config().invoke()` does: one `runId`, `$ld:ai:*` events, an
 * `invoke_agent` span with `chat` and `execute_tool` children, and the variation's judges and
 * shadows in the background once the run succeeds. A run that fails reports no end to the agent, so
 * it is ended as a failure when the copy is released, after `runTimeoutMs`, or on `shutdown()`.
 * The original agent is never changed. Its listeners are copied to the returned agent.
 *
 * A string model is resolved through the Agents SDK's default model provider. Pass `modelProvider`
 * when the app's `Runner` uses its own.
 *
 * @example
 * ```ts
 * const agent = await resolveOpenAIAgent(supportAgent, { key: 'support-agent', context, linkedVariation: 'code' });
 * const result = await run(agent, question);
 * ```
 */
// biome-ignore lint/suspicious/noExplicitAny: an Agent of any context and output type
export async function resolveOpenAIAgent<TAgent extends Agent<any, any>>(
  agent: TAgent,
  options: ResolveOptions & {
    /** Implementations of tools a served variation names and the code agent does not define. */
    toolHandlers?: Record<string, ToolHandlerFn>;
    /** The model provider that resolves a string model. Defaults to the Agents SDK's default. */
    modelProvider?: ModelProvider;
  },
): Promise<TAgent> {
  reportUsage('openai-agents.resolveOpenAIAgent', LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);
  const resolution = await resolveCodeDefinedInternal({
    options,
    tracerName: TRACER_NAME,
    providerName: () => 'openai',
    ownHandler: createOpenAIAgentsHandlerInternal({ captureContent: options.captureContent }),
    codePrompt: typeof agent.instructions === 'string' ? agent.instructions : undefined,
    codeModel: typeof agent.model === 'string' ? agent.model : undefined,
  });
  if (resolution.source === 'fallback' || !resolution.config) return agent;

  try {
    let changes: Partial<AgentConfiguration> = {};
    if (resolution.source === 'variation') {
      try {
        changes = mapVariationOntoAgent(agent, resolution.config, {
          instructions: resolution.instructions(),
          toolHandlers: options.toolHandlers,
          warnOnce: resolution.warnOnce,
        });
      } catch (err) {
        if (err instanceof CannotRunError) {
          resolution.cannotRun(err.message);
          return agent;
        }
        throw err;
      }
    }
    const copy = agent.clone(changes) as TAgent;
    copyListeners(agent, copy);
    attachTracking(copy, resolution, options.modelProvider);
    return copy;
  } catch (err) {
    resolution.failed(err);
    return agent;
  }
}

type Resolution = Awaited<ReturnType<typeof resolveCodeDefinedInternal>>;
type Run = ReturnType<Resolution['startRun']>;

type RunEntry = {
  run: Run;
  /** The run context's usage when the run started; the run's usage is the difference at its end. */
  usageAtStart: { input: number; output: number };
  /** The Agents SDK trace the run started in, which tells concurrent runs of one copy apart. */
  agentsTrace: unknown;
  toolSpans: Map<string, { span: Span; settle: (outcome: { result?: unknown; error?: unknown }) => void }>;
};

/**
 * Tracks each run of `copy`. A run is one entry into the copy, from `agent_start` to `agent_end`
 * or a handoff away. Per-run state is keyed on the framework's run context, so concurrent runs of
 * one copy never share a `runId`.
 */
function attachTracking(copy: AnyAgent, resolution: Resolution, modelProvider: ModelProvider | undefined): void {
  const runs = new Map<RunContext<unknown>, RunEntry>();
  const captureContent = resolution.captureContent;

  /** The run a model turn belongs to: the only open one, or the one in the current Agents SDK trace. */
  const parentFor = (): Context => {
    const open = [...runs.values()];
    if (open.length === 1) return open[0].run.context;
    if (open.length > 1) {
      let current: unknown;
      try {
        current = getCurrentTrace();
      } catch {
        current = undefined;
      }
      const match = open.find((entry) => current && entry.agentsTrace === current);
      return (match ?? open[0]).run.context;
    }
    return context.active();
  };

  const wrapped = wrapModel(copy.model, modelProvider, parentFor, captureContent);
  if (wrapped !== copy.model && wrapped !== undefined) copy.model = wrapped;

  const end = (runContext: RunContext<unknown>, outcome: { output: unknown } | 'handoff') => {
    const entry = runs.get(runContext);
    if (!entry) return;
    runs.delete(runContext);
    const now = usageTotals(runContext.usage);
    entry.run.setUsage({
      input: now.input - entry.usageAtStart.input,
      output: now.output - entry.usageAtStart.output,
    });
    for (const { span } of entry.toolSpans.values()) failSpan(span, new Error('the run ended before the tool did'));
    if (outcome === 'handoff') entry.run.succeed('', { outputKnown: false });
    else entry.run.succeed(outcome.output);
  };

  const guard =
    <A extends unknown[]>(what: string, fn: (...args: A) => void) =>
    (...args: A) => {
      try {
        fn(...args);
      } catch (err) {
        // biome-ignore lint/suspicious/noConsole: tracking never fails the run; say what failed
        console.warn(`[LaunchDarkly] Tracking a code-defined agent failed (${what}).`, err);
      }
    };

  copy.on(
    'agent_start',
    guard('agent_start', (runContext: RunContext<unknown>, _agent: unknown, turnInput?: AgentInputItem[]) => {
      if (runs.has(runContext)) return;
      const input = runInput(turnInput);
      const run = resolution.startRun({
        parentContext: context.active(),
        ...input,
        systemInstructions: typeof copy.instructions === 'string' ? copy.instructions : undefined,
        inputMessages: spanMessages(input),
        availableTools: copy.tools.filter(isFunctionTool).map((t) => t.name),
      });
      let agentsTrace: unknown;
      try {
        agentsTrace = getCurrentTrace();
      } catch {
        agentsTrace = undefined;
      }
      const entry: RunEntry = { run, usageAtStart: usageTotals(runContext.usage), agentsTrace, toolSpans: new Map() };
      run.onUnfinished((error) => {
        runs.delete(runContext);
        for (const { span } of entry.toolSpans.values()) failSpan(span, error);
        entry.toolSpans.clear();
      });
      runs.set(runContext, entry);
    }),
  );

  const callId = (details: { toolCall?: { callId?: string; id?: string; name?: string } } | undefined) =>
    details?.toolCall?.callId ?? details?.toolCall?.id ?? details?.toolCall?.name ?? 'tool';

  copy.on(
    'agent_tool_start',
    guard('agent_tool_start', (runContext: RunContext<unknown>, t: Tool, details: { toolCall?: unknown }) => {
      const entry = runs.get(runContext);
      if (!entry) return;
      const id = callId(details as never);
      const args = toolArguments((details as { toolCall?: { arguments?: unknown } })?.toolCall?.arguments);
      const span = startToolSpan(t?.name ?? 'tool', id, entry.run.context);
      setToolCallContentAttributes(span, captureContent, { arguments: args });
      entry.toolSpans.set(id, { span, settle: entry.run.toolCall(t?.name ?? 'tool', args) });
    }),
  );

  copy.on(
    'agent_tool_end',
    guard('agent_tool_end', (runContext: RunContext<unknown>, _t: Tool, result: string, details: unknown) => {
      const entry = runs.get(runContext);
      const id = callId(details as never);
      const open = entry?.toolSpans.get(id);
      if (!entry || !open) return;
      entry.toolSpans.delete(id);
      entry.run.touch();
      setToolCallContentAttributes(open.span, captureContent, { result });
      open.span.setStatus({ code: SpanStatusCode.OK });
      open.span.end();
      open.settle({ result });
    }),
  );

  copy.on(
    'agent_handoff',
    guard('agent_handoff', (runContext: RunContext<unknown>, next: AnyAgent) => {
      if (next !== copy) end(runContext, 'handoff');
    }),
  );

  copy.on(
    'agent_end',
    guard('agent_end', (runContext: RunContext<unknown>, output: unknown) => end(runContext, { output })),
  );

  resolution.watch(copy);
}
