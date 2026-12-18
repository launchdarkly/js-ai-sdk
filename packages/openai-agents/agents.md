# Agent Guide — `@launchdarkly/ai-openai-agents`

This document tells an agent exactly how this package is implemented so it can be correctly modified, debugged, or used as a reference when building a new handler.

---

## Role and Routing

This is a **Tier 1 handler package**. It wraps the OpenAI Agents SDK (`@openai/agents`) and exposes a `ProviderHandler` that routes to flag variations where:

```
providesFor = ['OpenAI', 'agent']
```

That means the LaunchDarkly flag variation must have `provider.name === "OpenAI"` and `meta.mode === "agent"`.

---

## File Map

| File | Responsibility |
|---|---|
| `src/handler.ts` | All implementation — tool wiring, agent construction, run invocation, telemetry |
| `src/graph.ts` | `openaiGraph()` convenience wrapper around `graph()` |
| `src/native-graph.ts` | `toOpenAIAgents()` native graph adapter |
| `src/agent-mapping.ts` | `mapVariationOntoAgent()` — the one mapping of a variation onto a code-defined `Agent`, used by `resolveOpenAIAgent`, the handler's `agent` option and the native graph's `agents` |
| `src/resolve.ts` | `resolveOpenAIAgent()` — code-defined agents: the copy, its listeners and `SpanningModel`, and per-run tracking keyed on the `RunContext` |
| `src/index.ts` | Barrel: re-exports all public symbols |

---

## Exports

```ts
// Factory — returns a ProviderHandler with providesFor attached
export function createOpenAIAgentsHandler(): ProviderHandler

// Convenience wrapper — identical to config({ ...options, key: configKey, handler: createOpenAIAgentsHandler() }).invoke(userInput, context)
export const openaiAgents: (
  configKey: string,
  userInput: string,
  context: LDContext,
  options?: Omit<ConfigArgs, 'handler' | 'key'>
) => Promise<ProviderResponse>

// Graph convenience wrapper — identical to graph(key, { ...options, handlers: [createOpenAIAgentsHandler()] })
export function openaiGraph(key: string, options: Omit<GraphOptions, 'handlers'>): { invoke(input, context, variables?): Promise<ProviderGraphResponse> }

// Native graph adapter — builds an OpenAI Agents SDK swarm from a resolved GraphDefinition.
// opts.agents / opts.linkedVariations: code-defined agents per node key.
export function toOpenAIAgents(def: Promise<GraphDefinition>, opts?: object): { invoke(input?, variables?): Promise<ProviderGraphResponse> }

// Code-defined agents — returns a tracked copy of the app's agent, or the agent itself on a fallback
export async function resolveOpenAIAgent(agent: Agent, options: ResolveOptions & { toolHandlers?; modelProvider? }): Promise<Agent>
```

---

## Implementation Details

### 1. Prompt / Instructions

`config.instructions` is used as the system prompt when present. If absent, `config.messages` is consulted: `system`-role messages are combined into the system prompt, and `user`/`assistant` messages form conversation history prepended to `userInput`. `config.instructions` always takes priority when both are present.

```ts
if (config.instructions) {
  instructions = parseTemplate(config.instructions, variables);
} else if (config.messages && config.messages.length > 0) {
  const sys = config.messages.filter((m) => m.role === 'system');
  const conv = config.messages.filter((m) => m.role !== 'system');
  if (sys.length > 0) instructions = parseTemplate(sys.map((m) => m.content).join('\n'), variables);
  const history = conv.map((m) => parseTemplate(m.content, variables)).join('\n');
  prompt = history ? `${history}\n\n${userInput}` : userInput;
}
```

The instructions string is passed directly to the `Agent` constructor as `instructions`. If absent, `instructions` is omitted from the constructor call entirely.

When `history` is provided, a "Conversation History:" block is appended to the `instructions` string with the format `user: <content>\nassistant: <content>` per turn.

### 2. Tool Wiring (`buildAgentTools`)

Each `Tool` in `config.tools` is converted to an Agents SDK `tool()` object:

```ts
tool({
  name,
  description: toolConfig.description ?? '',
  strict: false,
  parameters: toolConfig.parameters as any,   // JSON Schema passed directly
  errorFunction: null,                        // propagate tool errors
  execute: async (args) => {
    const result = await toolHandlers[name](args);
    return String(result);
  },
})
```

The `execute` function is called by the Agents SDK when the model requests this tool. Arguments are already parsed (not a raw JSON string) — the SDK handles deserialization.

If `config.tools` is absent, `tools` is an empty array and the Agent is constructed without tools.

### 3. Agent Construction and Run

```ts
const agent = new Agent({
  name: 'assistant',
  model: config.model.name,
  ...(instructions ? { instructions } : {}),
  ...(tools.length > 0 ? { tools } : {}),
});

const result = await run(agent, userInput);
```

The Agents SDK manages the full agentic loop — tool calls, retries, and re-prompting — internally. The handler does not implement any loop.

### 4. Reading Results

```ts
const output = result.finalOutput ?? '';
const { inputTokens, outputTokens, totalTokens } = result.state.usage;
```

Token counts are on `result.state.usage` using camelCase (`inputTokens`, not `input_tokens`). The returned `usage` object uses `input_tokens`/`output_tokens` so `@launchdarkly/ai-server`'s `parseUsage` normalizes them correctly.

### 5. Telemetry

Span name: `'openai.agent.run'`  
Span attributes set before the call:
- `gen_ai.operation.name` = `'chat'`
- `gen_ai.system` = `'openai'`
- `gen_ai.request.model` = `config.model.name`

Conversation content, written unless capture is off for the run (the handler's
explicit `captureContent`, otherwise the `configure()` default, which is `true`):
`gen_ai.system_instructions`,
`gen_ai.input.messages`, `gen_ai.output.messages` and `gen_ai.tool.definitions`
as canonical JSON, mirrored into the flat `gen_ai.prompt.{i}.*` /
`gen_ai.completion.{i}.*` attributes the LaunchDarkly trace view reads today.
`execute_tool` spans additionally carry `gen_ai.tool.call.arguments` and
`gen_ai.tool.call.result`. Content is never emitted as a span event.

Span attributes set after the run:
- `gen_ai.response.model` = `config.model.name` (the Agents SDK does not expose the actual deployed model name)
- `gen_ai.usage.input_tokens`
- `gen_ai.usage.output_tokens`
- `gen_ai.usage.total_tokens`

On error: `span.recordException(err)`, status ERROR, span ended, error re-thrown. The span also carries `error.type` (the error's class name, or `cancelled` with `launchdarkly.run.cancelled: true` for an abort or a stream the app stops reading) and `http.response.status_code` when the error has one.

---

## OTel Setup

This package emits one span per invocation using `@opentelemetry/api`. **No OTel configuration is needed in this package** — the tracer provider is registered by `initClient()` in `@launchdarkly/ai-server` (or `@launchdarkly/ai-node`).

To receive spans, install the OTel SDK in your application:
```sh
npm install @launchdarkly/ai-otel   # bundles all required OTel packages
```

Span names and attributes are described in [Implementation Details → Telemetry](#5-telemetry) above.

---

## `initClient()` — When to Call It

**You do not need to call `initClient()` from this package.** Every entry point (`openaiAgents()`, `config().invoke()`) lazily initializes the LaunchDarkly client on the first call, as long as `LD_SDK_KEY` is set in the environment.

**Call `initClient()` explicitly in your application startup code when you need to:**

- **Pass custom options** — `serviceName`, `environment`, or a custom `otlpEndpoint`:
  ```ts
  import { initClient } from '@launchdarkly/ai-node'; // or '@launchdarkly/ai-server'
  await initClient({ serviceName: 'my-service', environment: 'production' });
  ```
- **Use an edge runtime (BYOC path)** — pass a pre-initialized client from `@launchdarkly/vercel-server-sdk`, Cloudflare, or any other SDK:
  ```ts
  import { initClient } from '@launchdarkly/ai-server';
  const ldClient = await createYourEdgeSdkClient(process.env.LD_SDK_KEY!);
  await initClient(ldClient);
  ```
- **Pre-warm the connection** — call `initClient()` at startup to avoid cold-start latency on the first user request.

`initClient()` is idempotent — calling it twice is a no-op. Never call `initClient()` inside this handler package; initialization belongs in application startup code. Full details in the [`@launchdarkly/ai-server` agents.md](../client/agents.md#lifecycle-invariants).

---

## Dependencies

| Package | Why |
|---|---|
| `@openai/agents` | `Agent`, `run()`, `tool()` |
| `@launchdarkly/ai-server` | `AiConfigRep`, `Tool`, `ProviderHandler`, `model`, `parseTemplate` |
| `@opentelemetry/api` | `SpanStatusCode`, `trace.getTracer().startActiveSpan()` for span creation |

---

## Code-defined agents (`src/resolve.ts`)

`resolveOpenAIAgent` calls the core's `resolveCodeDefinedInternal`, which evaluates the config and decides the row, then `agent.clone(changes)`. `changes` is empty on the code-owned linked row and `mapVariationOntoAgent()` otherwise, including the linked variation when `_ldMeta.managedInCode` is `false`. The native graph applies the same rule per node.

- **Tracking seams.** Listeners on the copy (`agent_start`, `agent_tool_start` / `agent_tool_end`, `agent_handoff`, `agent_end`) and the copy's `model` wrapped in `SpanningModel`, whose parent is a function so each turn's `chat` span goes under the run it belongs to. A run's state is keyed on the `RunContext` the listeners receive. With several open runs, the turn is matched to its run by the Agents SDK trace (`getCurrentTrace()`), which each `Runner.run` creates.
- **Judges and shadows wait for `Runner.run`.** `watchRunnerCalls` wraps `Runner.prototype.run` once, process-wide, and gives each call an `AsyncLocalStorage` scope. A run that starts in a scope calls `holdAfterSuccess`, and the scope calls `releaseAfterSuccess` when the call resolves or rejects, or when a streamed result's `completed` settles. A handoff away ends the copy's run while the Runner goes on with another agent, so the run's end is too early on its own. Inside a scope the hold lasts until the call settles, however long that takes; only a run outside any scope is bounded by `runTimeoutSeconds`. The scope also carries the Runner's `config.modelProvider`, which resolves a copy's string model when `resolveOpenAIAgent` got no `modelProvider`, so the copy's turns go where the Runner's would. A copy run by a `Runner` this package did not wrap (another copy of `@openai/agents`) gives no return signal, so its judges and shadows start, best effort, at `runTimeoutSeconds` or when the call returns if that is sooner: the copy's final output (`agent_end`) releases them, since the Runner returns its result straight after it, and after a handoff away they wait for `runTimeoutSeconds`. `shutdown()` drops them first. A later rejection of the call does not drop a copy's shadows after a handoff: they start when the call settles. Judges after a handoff are skipped, since the copy has no output to judge.
- **Usage** is the run context's `usage` at the run's end minus its value at the start, so it is right whether or not the model could be wrapped.
- **Failures, at once.** A run that throws fires no listener, so failures are taken from three seams, each idempotent through `CodeRun.fail`:
  - **`SpanningModel`'s observer.** Each failed call marks its `chat` span ERROR with `error.type` (the class name, `cancelled` for an abort) and `http.response.status_code`. A call the Runner cannot retry (no `modelSettings.retry`, an abort, or a streamed call that already sent events) fails the run at once. A cancelled streamed call that the Runner stops reading (`request.signal` aborted) is the only signal of a streaming cancellation, because the Runner then returns without an error.
  - **The run's Agents SDK agent span.** At `agent_start` the Runner has made the copy's agent span current (a `NoopSpan` when tracing is disabled), and the copy hooks its `setError`. The Runner calls it with `Error in agent run` and the error's text just before it rejects with an error no `errorHandlers` entry took, so max turns, guardrail tripwires, retries that ran out and errors in the Runner's own loop fail the run exactly. The type is the model error's class when the text matches it, else the class name in the text. The hook is removed when the entry ends.
  - **The copy's function tools.** Each is a copy whose `invoke` records the call's outcome by call id: thrown (the Runner rejects with `ToolCallError`, so the run fails at `agent_tool_end`), the default error function's message (the span is `tool_error`, the run goes on), or still pending at `agent_tool_end` (the Runner timed it out; `raise_exception` fails the run as `ToolTimeoutError`).
  - Anything else ends through the core's fallback (`run_unfinished`).
- **`getRetryAdvice` is delegated** by `SpanningModel`, so the Runner's retry policies see the provider's advice.
- **Implicit model settings.** The Runner computes its default settings (the GPT-5 reasoning effort and `verbosity: 'low'`) only for a model it resolves from a name. For a wrapped string model, `SpanningModel` merges `getDefaultModelSettings(name)` under the request's settings when the agent has no explicit settings, and exposes `model` so the Runner's GPT-5-only settings check sees the name.
- **`clone()` does not copy listeners.** The user's are copied from the agent's event emitter first, so they fire before the SDK's.

## Common Pitfalls

- **`result.state.usage` uses camelCase**: `inputTokens`, `outputTokens`, `totalTokens` — not the snake_case used by the OpenAI REST API. The returned `usage` object converts these back to `input_tokens`/`output_tokens` so the client's normalizer works.
- **`execute` receives parsed args**: unlike the Responses API where arguments arrive as a JSON string, the Agents SDK parses them before calling `execute`. Do not call `JSON.parse` in the executor.
- **`typeof handler !== 'function'` guard**: the execute callback checks `typeof handler !== 'function'` before calling it, so passing a `NativeTool` instance as a `toolHandlers` value will produce a clear `"No handler registered"` error rather than an opaque TypeError.
- **`errorFunction: null` is required on every `tool()`**: leaving it unset makes the SDK catch a tool error and send it to the model as the tool result, so the run carries on. The handler must let the error propagate instead. A test that calls a mocked tool's `execute` directly cannot catch this; build the tool with the real `tool()` and call `invoke`.
- **No manual loop**: do not add a tool-call loop. The Agents SDK's `run()` handles everything. Adding a manual loop on top would double-execute tools.
