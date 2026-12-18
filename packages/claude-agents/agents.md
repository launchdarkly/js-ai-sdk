# Agent Guide — `@launchdarkly/ai-claude-agents`

This document tells an agent exactly how this package is implemented so it can be correctly modified, debugged, or used as a reference when building a new handler.

---

## Role and Routing

This is a **Tier 1 handler package**. It wraps the `@anthropic-ai/claude-agent-sdk` and exposes a `ProviderHandler` that routes to flag variations where:

```
providesFor = ['Anthropic', 'agent']
```

That means the LaunchDarkly flag variation must have `provider.name === "Anthropic"` and `meta.mode === "agent"`.

---

## File Map

| File | Responsibility |
|---|---|
| `src/handler.ts` | All implementation — prompt building, MCP tool wiring, agentic loop, telemetry |
| `src/graph.ts` | `claudeGraph()` convenience wrapper around `graph()` |
| `src/native-graph.ts` | `toClaudeAgents()` native graph adapter |
| `src/builtins.ts` | Pre-constructed `NativeTool` sentinels for Claude built-in tools |
| `src/index.ts` | Barrel: re-exports all public symbols |
| `src/resolve.ts` | `resolveClaudeAgentOptions()` — code-defined options: the variation mapping, and the hooks that track each run |

---

## Exports

```ts
// Factory — returns a ProviderHandler with providesFor attached
export function createClaudeAgentsHandler(options?: { captureContent?: boolean; cwd?: string; settingSources?: SettingSource[] }): ProviderHandler

// Convenience wrapper — identical to config({ ...options, key: configKey, handler: createClaudeAgentsHandler({ captureContent, cwd, settingSources }) }).invoke(userInput, context, variables)
export const claudeAgents: (configKey: string, userInput: string, context: LDContext, options?: Omit<ConfigArgs, 'handler' | 'key'> & { captureContent?, cwd?, settingSources?, variables? }) => Promise<ProviderResponse>

// Graph convenience wrapper — identical to graph(key, { ...options, handlers: [createClaudeAgentsHandler({ cwd, settingSources })] })
export function claudeGraph(key: string, options: Omit<GraphOptions, 'handlers'> & { cwd?, settingSources? }): { invoke(input, context, variables?): Promise<ProviderGraphResponse> }

// Native graph adapter — builds a Claude code-agents graph from a resolved GraphDefinition
export function toClaudeAgents(def: Promise<GraphDefinition>, opts?: { toolHandlers?, context?, cwd?, settingSources? }): { invoke(input?, variables?): Promise<ProviderGraphResponse> }

// NativeTool sentinels for Claude Code built-in capabilities
export const ClaudeBash: NativeTool
export const ClaudeRead: NativeTool
export const ClaudeEdit: NativeTool
export const ClaudeWrite: NativeTool
export const ClaudeGlob: NativeTool
export const ClaudeGrep: NativeTool
export const ClaudeWebFetch: NativeTool
export const ClaudeWebSearch: NativeTool
export const ClaudeTodoWrite: NativeTool
export const ClaudeNotebookEdit: NativeTool
```

---

## Implementation Details

### 1. Prompt Construction (`buildPrompt`)

The handler uses a flat `prompt` + optional `systemPrompt` shape that the claude-agent-sdk `query()` call accepts:

```
config.instructions present?
  → systemPrompt = parseTemplate(config.instructions, variables)
  → prompt = userInput

config.messages present?
  → system-role messages → systemPrompt (joined with \n)
  → non-system messages → joined as plain text → prepended to userInput
  → prompt = conversationHistory + "\n\n" + userInput

neither?
  → prompt = userInput, no systemPrompt

history provided?
  → `buildQueryPrompt` takes over: composed turns are streamed to query()
  → systemPrompt is untouched; history is never flattened into it
```

Note: the `messages` path collapses configured conversation messages into a single flat string — roles are not individually structured. This is a limitation of the agent SDK's `query()` interface when it is handed one prompt string.

Because of that, a no-history run reports the opening turn as **one** `user` message holding the flattened text, not one message per configured role. That is what the model was actually sent; splitting the roles back out on the span would describe a request that never happened.

Runtime `history` instead uses `query()`'s streaming-input mode, so multimodal turns reach the model natively rather than as text, and the span records those turns one for one. The envelope `type` has to agree with the message role: the CLI accepts an `assistant` envelope as a replayed turn, and requires role `user` on every other envelope type — an assistant turn sent as `type: 'user'` is rejected with `Expected message role 'user', got 'assistant'`. TypeScript's `query()` declares only `AsyncIterable<SDKUserMessage>`, so the assistant envelope is cast past that type; Python declares the same parameter as an unconstrained dict stream, and both SDKs stream the identical shapes.

### 2. Tool Wiring (`buildToolMCP`)

Tools are delivered via an in-process MCP server, not as raw JSON schema defs. The pipeline:

1. Each `Tool` in `config.tools` is converted to a claude-agent-sdk `tool()` call.
2. The tool schema is converted from JSON Schema to a Zod schema using `z.fromJSONSchema(toolConfig.parameters)`.
3. The tool's executor calls `toolHandlers[toolName](...args)` and returns `{ content: [{ type: 'text', text: String(result) }] }`.
4. All tools are registered in a single `createSdkMcpServer({ name: 'tool-mcp', ... })`.
5. The MCP server is passed to `query()` under the key `"tool-mcp"`.
6. Allowed tools are prefixed: `mcp__tool-mcp__<toolName>`.

If `config.tools` is absent, `toolMCP` and `allowedTools` are both `undefined`.

**`tools` is always sent, and it is `[]` when the config attaches no `NativeTool`.** The explicit empty list switches every Claude Code built-in off. Omitting the key would leave the Agent SDK default, the full built-in set, on every run, and the read-only tools in it need no permission. A config turns a built-in on by attaching its sentinel (`ClaudeRead`, `ClaudeBash`, …); user-defined tools go through the MCP server and are not governed by `tools`.

### 2a. Host options (`cwd`, `settingSources`)

`createClaudeAgentsHandler({ cwd, settingSources })` takes two trusted, app-supplied options and passes them to every `query()` call, blocking and streaming. They are spread with the handler's own options, after `model.parameters`, and `model-parameters.ts` already drops both from a config, so a config can neither set nor override them. **`settingSources` is always sent, `[]` unless the application gives sources**: the Agent SDK's own default loads every source, which put the host's plugins, skills, hooks, permission rules and `CLAUDE.md` into every run (AIC-3584). `[]` still lets the SDK read the managed-settings policy tier. `cwd` is sent only when given. Settings-file `env` (`ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK` / `_VERTEX`, proxy variables), `apiKeyHelper` and `model` come from those sources too, so `[]` drops them; the README's migration note covers this.

`claudeAgents()` and `claudeGraph()` lift `cwd` and `settingSources` out of their options and build the handler with them, so neither reaches `config()` or `graph()`. `toClaudeAgents()` takes them in `opts` and passes `hostQueryOptions(opts)` to every Anthropic node's `query()`, root and sub-agents, after that node's `model.parameters`. All four entry points share `hostQueryOptions`, so all four default to `[]`.

### 3. Agentic Loop

The claude-agent-sdk handles the loop internally. The handler iterates the `query()` async generator and waits for the message whose `type` is `'result'` — its `result` field is the final text output. Token usage is read from `message.usage`.

```ts
for await (const message of query({ prompt, options: { ... } })) {
  if (message.type === 'result') {
    assertRunSucceeded(message); // throws on a failed run
    // done — extract output and usage
  }
}
```

Gate on `type`, never on `'result' in message`: an error-subtype result (`error_max_turns`,
`error_during_execution`, ...) has no `result` field, so a key-presence gate lets a failed run
through. A `success` subtype is not enough either. When an Anthropic API call fails (bad key, no
credits, rate limit after retries), the CLI ends the run with `subtype: 'success'`, `is_error: true`,
`api_error_status` set, and the error text in `result`. `assertRunSucceeded` throws on either shape,
so the caller tracks `$ld:ai:generation:error` instead of being handed the error text as the
model's answer. The native graph adapter applies the same check to every node's run.

### 4. Telemetry

Each invocation emits the same three-span vocabulary as the other five handlers:
one `invoke_agent` root carrying LaunchDarkly correlation, one `chat`
child per model response, and one `execute_tool <name>` child per tool call. All
children are direct children of the root — siblings, not a chain — so per-turn
latency is not reported as cumulative.

`query()` reports no request boundaries, so the handler derives them from the
message stream — and the stream is subtler than it looks. Three properties, each
measured against Agent SDK 0.3.220 rather than assumed:

1. **An `assistant` message is not a call.** The CLI emits one message per content
   block of a response and dispatches those blocks one at a time, so a single call
   surfaces as several messages sharing a `request_id` and repeating one `usage`
   bag. `request_id` is the unit; usage and identity are written once, from the
   first message, and later messages contribute only their content blocks.
2. **Those messages are not adjacent.** Tool executions land between them, so the
   grouping is keyed across the whole run, not only while messages are consecutive.
3. **`system` messages are not boundaries.** A burst of `thinking_tokens` arrives
   *during* every call, the last in the same millisecond as the response. Only a
   `user` message — carrying the tool results the next call is sent — and a `system`
   `init` mark local work finishing. That is a whitelist, so a subtype added by a
   future CLI is inert rather than silently collapsing the timings.
4. **Some `assistant` messages are not responses at all.** The CLI writes its own
   message, with `model` set to the literal `<synthetic>`, when an API call fails
   and after a response stops at `max_output_tokens`. Its content is the CLI's
   error text and its usage is zero. It gets no `chat` span and never joins the
   conversation a later span reports. It can share the real response's
   `request_id`, so grouping on that alone would append the error text to the real
   response's output.

A response's window therefore runs from the last local work to that response's
**first** message. The API had already returned every block by then, so extending
to the last message would put the intervening tool executions inside the model call.
Spans are built when the run flushes, with explicit start and end timestamps.

Each `chat` span carries `gen_ai.input.messages`: the conversation as it stood when
its response began. The handler keeps a running list of every turn the run produces
— the opening prompt, each assistant reply, and each `user` message carrying tool
results — and copies that list onto a span when a new response starts.

The list is copied, but the turns inside it are shared on purpose. The CLI holds a
whole response before dispatching any of its blocks, so the request that followed
carried the complete assistant turn; a block still arriving here belonged to it all
along. Spans are built at flush time, by which point every turn is whole. Copying
the turns instead would freeze each one mid-assembly and drop content the model
demonstrably saw.

**One conversation per agent, not per run.** A subagent's own model calls arrive on
the parent's message stream, tagged with the `parent_tool_use_id` of the `Task` call
that spawned it, and interleaved with the main thread's. Conversations are therefore
keyed on that id (`null` = the main thread); a single flat list would hand a
main-thread call an input containing turns from a conversation it was never part of.

A subagent's `chat` span carries `gen_ai.agent.name` and its own turns, and
deliberately carries **neither** `gen_ai.system_instructions` nor
`gen_ai.tool.definitions`: it runs under its own agent definition's prompt and its own
subset of tools, and this side is told neither. Its opening prompt is the `Task` call's
argument, already on that `execute_tool` span.

### The tool catalog

Every entry is keyed on the name the model saw, which is also the name that tool's
`execute_tool` span carries — that is what lets a reader join the catalog to the calls
made against it.

| AI Config key | what the model saw          | catalogued as | schema        |
|---------------|-----------------------------|---------------|---------------|
| `search`      | `mcp__tool-mcp__search`     | `search`      | AI Config's   |
| `webSearch`   | `WebSearch` (provider tool) | `WebSearch`   | AI Config's   |
| —             | `Read` (CLI's own)          | `Read`        | none reported |

The middle row needs `partitionTools`' `nativeToolAliases`: a `NativeTool` binds an AI
Config key to a provider tool whose name is its own. Catalogued under the AI Config key
it appeared twice — once with the config's schema and once, from `init`, without.

What stays out of reach is the request the CLI actually assembled — its own system
prompt, and the schemas for its built-in tools — because that happens in another
process out of context this side never receives. Those tools are listed by name once
`init` announces them, with no `parameters`: "offered, schema not ours to state"
describes the run better than omitting a tool the model could call.

**The CLI's own OTel exporter is deliberately never enabled.** Its span names
(`claude_code.llm_request`, `claude_code.tool`, `claude_code.tool.execution`,
`claude_code.tool.blocked_on_user`) are outside the semantic conventions and only
become `chat` / `execute_tool` after a LaunchDarkly-specific ingest translation,
and they duplicate spans this handler already emits. Measured on an 8-turn run:
27 extra tool spans and 27 spans with no `gen_ai.operation.name` at all. A trace
this SDK produces has to read the same way on any OTel backend.

Root-span attributes:
- `gen_ai.operation.name` = `'invoke_agent'`
- `gen_ai.system` / `gen_ai.provider.name` = `'anthropic'`
- `gen_ai.request.model` / `gen_ai.response.model` = `config.model.name`
- `gen_ai.conversation.id` = a caller-supplied id from `withConversationId`, or the `session_id` from the `init` message when the caller supplied none. Write-if-absent: the caller id wins. An app that opens a fresh CLI session per turn and re-feeds history must pass its own conversation id, or each turn becomes its own conversation.
- run-cumulative usage from the result message: `gen_ai.usage.input_tokens`
  (uncached + cache-read + cache-creation), `output_tokens`, `total_tokens`,
  `cache_read.input_tokens`, `cache_creation.input_tokens`

`chat` span attributes, all read off that one API response:
- `gen_ai.operation.name` = `'chat'`
- `gen_ai.system` / `gen_ai.provider.name` = `'anthropic'`
- `gen_ai.request.model` / `gen_ai.response.model` = `message.model`
- `gen_ai.response.id` = the message's `request_id`
- `gen_ai.response.finish_reasons` = `[message.stop_reason]`, **when the Agent SDK
  reports one.** Measured against 0.3.220 it does not: `stop_reason` and
  `stop_details` are both `null` on every assistant message, and only the run-level
  `result` message carries a `stop_reason`. The attribute is therefore absent in
  practice on this handler alone. It is written the moment the SDK starts populating
  the field; nothing is derived in the meantime, because inferring `tool_use` from
  the presence of a `tool_use` content block would put a value on the span that the
  provider never returned.
- `gen_ai.conversation.id` = same write-if-absent rule as the root: caller-supplied id, else this message's `session_id`
- that call's own usage — not the run's, which would multiply the reported cost by
  the number of turns

Conversation content, written unless capture is off for the run (the handler's
explicit `captureContent`, otherwise the `configure()` default, which is `true`):
`gen_ai.system_instructions`,
`gen_ai.input.messages`, `gen_ai.output.messages` and `gen_ai.tool.definitions`
as canonical JSON, mirrored into the flat `gen_ai.prompt.{i}.*` /
`gen_ai.completion.{i}.*` attributes the LaunchDarkly trace view reads today. The
split matches the other five handlers: the **root** carries the prompt and the
final answer, each **`chat`** span carries that turn's own output (its tool calls
and reasoning blocks included) and no input, and `execute_tool` spans carry
`gen_ai.tool.call.arguments` and `gen_ai.tool.call.result`. Content is never
emitted as a span event.

On error: `span.recordException(err)`, status set to ERROR, span ended, error re-thrown. The span also carries `error.type` (the error's class name, or `cancelled` with `launchdarkly.run.cancelled: true` for an abort or a stream the app stops reading) and `http.response.status_code` when the error has one.

### 5. Agent Skills (`src/skills.ts`)

`createClaudeAgentsSkillsHandler(options)` is exported from the package root. It reports `claude-agents.createClaudeAgentsSkillsHandler` and builds the handler through `createClaudeAgentsHandlerInternal(options, { prepare })`.

`prepare` is a package-internal hook: a parameter of the internal factory only, never a field of the public options, so `createClaudeAgentsHandler`'s options stay unchanged. It runs at the start of every invoke and stream, inside the `invoke_agent` span, and returns `undefined` (the run is exactly the core handler's) or a `QueryPreparation`: extra `query()` options, extra built-ins appended to `tools` (never to `allowedTools`), and a `cleanup` the handler awaits in `finally` on both paths.

For a variation with skills, `prepareSkills`:

1. `realpath(<skillsTempDir>)`, then `mkdtemp(<parent>/ld-skills-)`, then `mkdir <dir>/launchdarkly`. The parent is resolved first because a `realpath` failure after `mkdtemp` would leak the new directory.
2. `writeSkillsInternal(skillRefsInternal(config), <dir>/launchdarkly/skills, { prune: false })`: the non-reporting versions, so a run reports only `claude-agents.createClaudeAgentsSkillsHandler`. A report that is not `ok` throws, naming each failed key, and `query()` is never called.
3. Returns `plugins: [{ type: 'local', path: <dir>/launchdarkly, skipMcpDiscovery: true }]`, `skills: ['launchdarkly:<key>', …]` and `extraBuiltins: ['Skill']`.

The plugin's name comes from its directory's base name, so no manifest is written. The skill names are qualified because a bare name would also match a host plugin's skill. The tool hooks are installed whenever `Skill` is in `tools`, so a `Skill` call gets an `execute_tool Skill` span. There's no shared root, no watcher and no prune: every run writes exactly its own variation's references, which is also how detaching a skill takes effect. `cleanup` removes the run's directory; a failed removal is logged with `console.warn` and never replaces the run's own outcome.

---

## Code-defined options (`src/resolve.ts`)

`resolveClaudeAgentOptions` calls the core's `resolveCodeDefinedInternal`, then spreads the options with `mapVariationOntoOptions()`'s changes (empty on the code-owned linked row; a linked variation with `_ldMeta.managedInCode: false` is mapped like any other) and appends its hook matchers to each event's list.

- **Runs** are keyed on `session_id`: `UserPromptSubmit` starts one and records the transcript's size, `Stop` reads the entries written after it (grouped by `message.id`, skipping `<synthetic>`) for `chat` spans and usage, and ends the run with `last_assistant_message`. `StopFailure` ends it as a failure with `error.type` set to its `error` category (`rate_limit`, `authentication_failed`, ...).
- **Failures with no hook.** Checked against Claude Code 2.1.x through the 0.3.220 SDK: a run that hits `maxTurns`, is interrupted (`query.interrupt()`) or is aborted fires no `Stop`, `StopFailure` or `SessionEnd`. So:
  - **`maxTurns`.** After each `PostToolUse` / `PostToolUseFailure`, when no tool call is open, the transcript is read: `maxTurns` responses whose last asks for tools that have all settled means the CLI is ending with `error_max_turns`, and the run fails with that type. The CLI writes the transcript a little behind its hooks, so the check repeats every 50 ms for up to 2 seconds while the run stays open and no tool call starts.
  - **Abort.** The copy listens on the app's own `abortController` (the options' field, when set) and fails every open run of the copy as `cancelled`.
  - **The next prompt.** A `UserPromptSubmit` on a session whose last run never ended fails that run first: `cancelled` when the transcript has Claude Code's `[Request interrupted by user` marker, `run_unfinished` otherwise.
  - An interrupt in single-prompt mode, or any other end with no signal, goes to the core's fallback (`run_unfinished`). The copy's `onUnfinished` cleanup is async: it reads the run's turns from the transcript for `chat` spans and usage, and the core awaits it, for at most 2 seconds, before it sends the run's events.
- **Tools** are tracked from `PreToolUse` / `PostToolUse` / `PostToolUseFailure`, under the tool key with any `mcp__<server>__` prefix removed.
- **Thinking.** The handler turns thinking off when a config does not set it. On the code's options, the code's own `thinking` stays unless the variation sets one.

## OTel Setup

This package emits a correlated agent/model/tool span tree using
`@opentelemetry/api`. **No OTel configuration is needed in this package** —
the tracer provider is registered by `initClient()` in
`@launchdarkly/ai-server` (or `@launchdarkly/ai-node`).

To receive spans, install the OTel SDK in your application:
```sh
npm install @launchdarkly/ai-otel   # bundles all required OTel packages
```

Span names and attributes are described in [Implementation Details → Telemetry](#4-telemetry) above.

---

## `initClient()` — When to Call It

**You do not need to call `initClient()` from this package.** Every entry point (`claudeAgents()`, `config().invoke()`) lazily initializes the LaunchDarkly client on the first call, as long as `LD_SDK_KEY` is set in the environment.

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
| `@anthropic-ai/claude-agent-sdk` | `query()`, `tool()`, `createSdkMcpServer()` |
| `@launchdarkly/ai-server` | `AiConfigRep`, `Tool`, `ProviderHandler`, `model`, `parseTemplate` |
| `@opentelemetry/api` | `SpanStatusCode`, `trace.getTracer().startActiveSpan()` for span creation |
| `zod` | `z.fromJSONSchema()` to convert tool parameter schemas |

---

## Common Pitfalls

- **`z.fromJSONSchema`** is used to convert tool parameter schemas from JSON Schema to Zod. If a tool's `parameters` schema is not valid JSON Schema, this will throw at tool-build time, before the query runs.
- **MCP tool name prefix**: tools registered in the MCP server are accessible as `mcp__tool-mcp__<name>`. The `allowedTools` array must use this prefix; omitting it will cause the agent to not invoke any tools.
- **`message.usage` shape**: the raw usage object from the claude-agent-sdk is returned unchanged. Telemetry and `@launchdarkly/ai-server` normalization add `input_tokens`, `cache_read_input_tokens`, and `cache_creation_input_tokens` so normalized input and total token counts include every billed input category. Public `ProviderResponse.usage.inputDetails` exposes the uncached, cache-read, and cache-creation breakdown.
