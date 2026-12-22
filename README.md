# LaunchDarkly AI SDK

---

Your prompts, models, tools, and agent workflows live in LaunchDarkly instead of in your code. Call the SDK and it resolves the right configuration for the user in front of you, routes the call to whichever provider that configuration names, runs the tool loop, and records cost, latency, and quality on the way back.

```ts
import { openaiMessages } from '@launchdarkly/ai-openai-messages';

const result = await openaiMessages(
  'What is feature flagging?',
  { kind: 'user', key: 'user-123' },
  { key: 'my-ai-config-flag' },
);

console.log(result.response);
```

That call is the whole integration. Everything it does is configured in LaunchDarkly, not in your source.

## What you get

- Change prompts, models, and parameters in production without redeploying
- Serve different configurations to different users, with the same targeting you already use for feature flags
- Roll a change out gradually, watch live metrics, and revert automatically when one crosses a threshold
- Run agents and multi-step graphs, where each step can use a different provider
- Score output quality with judges, including scoring that stays off the request path
- See cost, latency, token usage, errors, and full conversations with no instrumentation code
- Keep the providers and frameworks you already run: OpenAI, Anthropic, Amazon Bedrock, LangChain, Vercel AI SDK, LiteLLM, Google ADK, or your own handler

- [What you get](#what-you-get)
- [How It Works](#how-it-works)
- [Packages](#packages)
- [Module format support](#module-format-support)
- [Quick Start](#quick-start)
  - [1. Install](#1-install)
  - [2. Configure environment](#2-configure-environment)
  - [3. Call a model](#3-call-a-model)
    - [3a. Convenience functions](#3a-convenience-functions)
    - [3b. `config(args)](#3b-configargs)`
    - [3c. `graph(key, options)](#3c-graphkey-options)`
    - [3d. `resolveGraph(key, options)](#3d-resolvegraphkey-options)`
    - [3e. Framework-native graph runners](#3e-framework-native-graph-runners)
    - [3f. Code-defined prompts and agents](#3f-code-defined-prompts-and-agents)
    - [3g. Built-in / native tools (`NativeTool`)](#3g-built-in--native-tools-nativetool)
- [Managing configuration](#managing-configuration)
  - [Global registry](#global-registry)
  - [Scoping configuration](#scoping-configuration)
  - [Ad-hoc options](#ad-hoc-options)
- [Telemetry](#telemetry)
- [Development](#development)
  - [Running the examples](#running-the-examples)
  - [Repository layout](#repository-layout)

## How It Works

1. You define an AI config in LaunchDarkly (model, provider, system prompt, tools).
2. Your application fetches the variation for a user context.
3. The SDK routes to the correct provider handler, executes the call, and emits telemetry.
4. You can change providers, models, or prompts in LaunchDarkly without deploying code.

## Packages

Packages are layered so that dependencies only flow downward.

```
Tier 2 — Consumer Application  (main.ts, your app)
         │
Tier 1 — Handler Packages      (@launchdarkly/ai-*)
         │
Tier 0 — Core Client           (@launchdarkly/ai-server)
```

### Core


| Package                                                          | Description                                                                                                   |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `[@launchdarkly/ai-server](packages/client/README.md)`           | Core client — LaunchDarkly lifecycle, telemetry, shared types, `config()`, `graph()`         |
| `[@launchdarkly/ai-node](packages/ai-node/README.md)`            | Node.js convenience wrapper — re-exports `@launchdarkly/ai-server` with `@launchdarkly/node-server-sdk` bundled as a hard dependency. Install this instead of `ai-server` for standard Node.js apps. |


### Pick your providers


| Package                                                                        | Provider  | Mode       | Description                                           |
| ------------------------------------------------------------------------------ | --------- | ---------- | ----------------------------------------------------- |
| `[@launchdarkly/ai-openai-messages](packages/openai-messages/README.md)`       | OpenAI    | `messages` | OpenAI Responses API with manual tool-call loop       |
| `[@launchdarkly/ai-openai-agents](packages/openai-agents/README.md)`           | OpenAI    | `agent`    | OpenAI Agents SDK — fully managed agentic loop        |
| `[@launchdarkly/ai-claude-messages](packages/claude-messages/README.md)`       | Anthropic | `messages` | Anthropic Messages API with manual tool-use loop      |
| `[@launchdarkly/ai-claude-agents](packages/claude-agents/README.md)`           | Anthropic | `agent`    | Claude Agent SDK — agentic loop with MCP tool support |
| `[@launchdarkly/ai-bedrock-messages](packages/bedrock-messages/README.md)`     | Bedrock   | `messages` | Bedrock Converse API with manual tool-use loop        |
| `[@launchdarkly/ai-bedrock-agents](packages/bedrock-agents/README.md)`         | Bedrock   | `agent`    | Strands Agents SDK on Amazon Bedrock                  |
| `[@launchdarkly/ai-langchain-messages](packages/langchain-messages/README.md)` | `*` (any) | `messages` | Any `BaseChatModel` via LangChain `bindTools` loop    |
| `[@launchdarkly/ai-langchain-agents](packages/langchain-agents/README.md)`     | `*` (any) | `agent`    | LangGraph `createReactAgent` — managed ReAct loop     |
| `[@launchdarkly/ai-vercel-messages](packages/vercel-messages/README.md)`       | `*` (any) | `messages` | AI SDK 7 `generateText` / `streamText` / `experimental_evaluate` via AI Gateway |
| `[@launchdarkly/ai-vercel-agents](packages/vercel-agents/README.md)`           | `*` (any) | `agent`    | AI SDK 7 `ToolLoopAgent` and native graph runner      |
| `[@launchdarkly/ai-litellm-messages](packages/litellm-messages/README.md)`     | `*` (any) | `messages` | OpenAI-compatible requests through a LiteLLM proxy    |
| `[@launchdarkly/ai-litellm-agents](packages/litellm-agents/README.md)`         | `*` (any) | `agent`    | OpenAI Agents SDK through a LiteLLM proxy              |
| `[@launchdarkly/ai-typesafe](packages/typesafe/README.md)`                     | TypeSafe  | `messages` | TypeSafe Jev judge handler                            |
| `[@launchdarkly/ai-google-adk-agents](packages/google-adk-agents/README.md)`   | Google    | `agent`    | Google ADK agent loop and native graph runner          |

### Versioning

Packages are versioned independently, so their version numbers can differ. Each package depends on `@launchdarkly/ai-server` within the same major (`^1.x`), and a breaking change in a package is a new major for that package only (a package still at 0.x, such as `@launchdarkly/ai-bedrock-agents` or `@launchdarkly/ai-bedrock-messages`, bumps its minor instead). Names exported from `@launchdarkly/ai-server/experimental` are the exception: they may change in a minor release.


<!-- experimental-features:start (generated; do not edit by hand) -->
## Experimental features

No feature is experimental now. The `@launchdarkly/ai-server/experimental` subpath holds only the deprecated `shadowConfig()` and `runShadow()` wrappers, which delegate to the core shadow request support in `config()` and stay until the next major release. A feature added to that subpath later may change in a minor release, and the changelog lists its changes under **Experimental** once the feature has a row in `changelog-sections`.

<!-- experimental-features:end -->

## Module format support

Every package publishes both formats. The `"exports"` map declares an `import` condition (`dist/index.js`, ESM) and a `require` condition (`dist/index.cjs`, CommonJS). Each condition has its own declaration file.

| How you load the SDK                                                | Supported | Notes                                                                     |
| ------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------- |
| `import { config } from '@launchdarkly/ai-node'`                    | Yes       | Verified in CI on Node 22 and Node 24                                     |
| `require('@launchdarkly/ai-node')`                                  | Yes       | Verified in CI on Node 22 and Node 24                                     |
| `await import('@launchdarkly/ai-node')` from unbundled CommonJS     | Yes       | Node resolves the package at runtime                                      |
| `await import(…)` from a Webpack CommonJS bundle, packages external | Yes       | Verified in CI on Node 22 and Node 24                                     |
| `await import(…)` from a Webpack CommonJS bundle, packages inlined  | Yes       | Verified in CI on Node 22 and Node 24                                     |

Optional dependencies stay behind a runtime `import()` in both formats. This covers `@launchdarkly/node-server-sdk`, the OpenTelemetry packages, and the LangChain provider packages. So you install them only when you need them.

## Quick Start

### 1. Install

**Node.js** — single install:

```bash
npm install @launchdarkly/ai-node @launchdarkly/ai-openai-messages dotenv
```

`@launchdarkly/ai-node` is a thin barrel that re-exports all of `@launchdarkly/ai-server` and carries `@launchdarkly/node-server-sdk` as a hard dependency. `initClient()` auto-discovers it at runtime — no extra setup required.

`@opentelemetry/api` is a required peer dependency of every package that emits spans. npm 7+ and pnpm 8+ install it for you; with Yarn or older package managers, add it yourself (`yarn add @opentelemetry/api`). See [Optional peer dependencies](#optional-peer-dependencies) for why it is a peer.

**Edge / custom runtime** (Vercel, Cloudflare, etc.) — use the core package and pass your own client:

```bash
npm install @launchdarkly/ai-server @launchdarkly/vercel-server-sdk @launchdarkly/ai-openai-messages dotenv
```

Then call `initClient(preInitializedClient)` with your platform's LD client before the first AI call.

> **The runtime must provide Node's built-in modules.** For Agent Skills, the `@launchdarkly/ai-server` package root imports `node:fs`, `node:fs/promises`, `node:path`, `node:os` and `node:crypto` when it loads, and every handler package imports that root. On a runtime that doesn't provide them, the import fails even if you never use Agent Skills. Restoring support for those runtimes is tracked in AIC-3674.

**With telemetry** (recommended for production) — traces export to the LaunchDarkly Observability dashboard:

```bash
npm install @launchdarkly/ai-node @launchdarkly/ai-otel @launchdarkly/ai-openai-messages dotenv
```

No code changes are needed between the two — `initClient()` detects whether the OTel packages are present at runtime and configures the tracer provider automatically. If they are absent, the SDK logs a one-time `console.warn` with the exact install command and continues normally.

### 2. Configure environment

```bash
cp .env.example .env
# Fill in LD_SDK_KEY and the API key for your provider
```

LiteLLM integrations additionally require `LITELLM_BASE_URL` to point to the
proxy's OpenAI-compatible `/v1` endpoint. Set `LITELLM_API_KEY` only when the
proxy has authentication enabled. Provider credentials belong on the proxy.

The SDK does not load `.env` itself; it only reads `process.env`. The examples below start with `import 'dotenv/config';` so that your app, not the library, decides whether a `.env` file is loaded. That import needs `dotenv` installed, which the install commands above include. Drop both if you set the environment another way.

### 3. Call a model

#### 3a. Convenience functions

Each handler package exports a convenience function — the shortest path to a working call.


| Argument               | Type                                    | Required | Description                                     |
| ---------------------- | --------------------------------------- | -------- | ----------------------------------------------- |
| `userInput`            | `string | undefined`                    | Yes      | The user's message                              |
| `context`              | `LDContext`                             | Yes      | User/context for flag evaluation                |
| `options.key`          | `string`                                | Yes      | LaunchDarkly flag key                           |
| `options.toolHandlers` | `Record<string, Function | NativeTool>` | No       | Tool name → implementation or built-in sentinel |
| `options.variables`    | `Record<string, unknown>`               | No       | Template variables passed to `invoke()` (e.g. `{ user_input: userInput }`) |


```ts
import 'dotenv/config';
import { openaiMessages } from '@launchdarkly/ai-openai-messages';

const result = await openaiMessages(
  'What is feature flagging?',
  { kind: 'user', key: 'user-123' },
  { key: 'my-ai-config-flag', variables: { user_input: 'What is feature flagging?' } },
);

console.log(result.response);
```


| Function            | Package                               | Underlying SDK                   | API                          |
| ------------------- | ------------------------------------- | -------------------------------- | ---------------------------- |
| `openaiMessages`    | `@launchdarkly/ai-openai-messages`    | `openai`                         | OpenAI Responses API         |
| `openaiAgents`      | `@launchdarkly/ai-openai-agents`      | `@openai/agents`                 | OpenAI Agents SDK            |
| `claudeMessages`    | `@launchdarkly/ai-claude-messages`    | `@anthropic-ai/sdk`              | Anthropic Messages API       |
| `claudeAgents`      | `@launchdarkly/ai-claude-agents`      | `@anthropic-ai/claude-agent-sdk` | Claude Agent SDK (MCP)       |
| `bedrockMessages`   | `@launchdarkly/ai-bedrock-messages`   | `@aws-sdk/client-bedrock-runtime` | Bedrock Converse API        |
| `bedrockAgents`     | `@launchdarkly/ai-bedrock-agents`     | `@strands-agents/sdk`            | Strands Agents SDK          |
| `langchainMessages` | `@launchdarkly/ai-langchain-messages` | `@langchain/core`                | LangChain `bindTools` loop   |
| `langchainAgents`   | `@launchdarkly/ai-langchain-agents`   | `@langchain/langgraph`           | LangGraph `createReactAgent` |
| `vercelMessages`    | `@launchdarkly/ai-vercel-messages`    | `ai`                             | `generateText` / `streamText` / `experimental_evaluate` |
| `vercelEvaluate`    | `@launchdarkly/ai-vercel-messages`    | `ai`                             | `experimental_evaluate`      |
| `vercelAgents`      | `@launchdarkly/ai-vercel-agents`      | `ai`                             | `ToolLoopAgent`              |
| `litellmMessages`   | `@launchdarkly/ai-litellm-messages`   | `openai`                         | LiteLLM proxy chat completions |
| `litellmAgents`     | `@launchdarkly/ai-litellm-agents`     | `@openai/agents`                 | OpenAI Agents via LiteLLM proxy |
| `googleAdkAgents`   | `@launchdarkly/ai-google-adk-agents`  | `@google/adk`                    | Google ADK agent loop           |


---

#### 3b. `config(args)`

`config()` accepts either a single handler or an array of handlers and routes to the correct one at invoke-time based on the flag variation's provider and mode. The handler can be one of the pre-built `create*Handler()` factories, an array of them, or any function you write — useful for internal endpoints or providers without a pre-built package.

Use `createHandler(providesFor, fn)` to build a custom handler. It returns a new handler that carries routing metadata (`providesFor`), so it works with `config()` routing and registries. Use the returned handler, not the function you passed in.


| Argument            | Type                                    | Required | Description                                            |
| ------------------- | --------------------------------------- | -------- | ------------------------------------------------------ |
| `args.key`          | `string`                                | Yes      | LaunchDarkly flag key                                  |
| `args.handler`      | `ProviderHandler \| ProviderHandler[]`  | No       | Single handler or pool to route between                |
| `args.toolHandlers` | `Record<string, Function \| NativeTool>` | No      | Tool name → implementation or built-in sentinel        |
| `args.registry`     | `RegistryInput`                         | No       | Registry to source handlers and tools from             |


Returns `{ invoke(...): Promise<ProviderResponse>, stream(...): AsyncGenerator<StreamEvent> }`.

`ProviderResponse` always contains `response`, `usage`, and `trackData`. When `skipJudges` is `false` (default), judge evaluations run inline and results appear in `judgeResults`. When `skipJudges: true`, `invoke()` instead returns `judgeTasks: JudgeTask[]` — pre-packaged, serialisable tasks ready to pass to a worker thread calling `runJudge(task, handlers)`.


```ts
import 'dotenv/config';
import { config, createHandler, shutdown } from '@launchdarkly/ai-server';
import { createOpenAIMessagesHandler } from '@launchdarkly/ai-openai-messages';
import { createOpenAIAgentsHandler } from '@launchdarkly/ai-openai-agents';
import { createClaudeAgentsHandler } from '@launchdarkly/ai-claude-agents';
import { createClaudeMessagesHandler } from '@launchdarkly/ai-claude-messages';

// Single handler — must match the flag variation's provider+mode, or throws.
const internalHandler = createHandler(['InternalProvider', 'messages'], async (cfg, userInput) => {
  const response = await fetch('https://models.internal.example.com/generate', {
    method: 'POST',
    body: JSON.stringify({ model: cfg.model.name, prompt: userInput }),
  });
  const { text, usage } = await response.json();
  return { output: text, usage };
});

const singleResult = await config({
  key: 'my-ai-config-flag',
  handler: internalHandler,
}).invoke('What is feature flagging?', { kind: 'user', key: 'user-123' }, { user_name: 'Ada' });

// Multiple handlers — routing selects the match by provider + mode.
const result = await config({
  key: 'my-ai-config-flag',
  toolHandlers: {
    search: async ({ query }) => { /* ... */ },
  },
  handler: [
    createOpenAIMessagesHandler(),
    createOpenAIAgentsHandler(),
    createClaudeAgentsHandler(),
    createClaudeMessagesHandler(),
  ],
}).invoke(
  'What is feature flagging?',
  { kind: 'user', key: 'user-123' },
  { user_name: 'Ada' },
);

console.log(result.response);
// Flushes pending LaunchDarkly events and OTel spans, then closes the connection
await shutdown();
```

---

#### 3c. `graph(key, options)`

Orchestrates a multi-agent workflow defined in a LaunchDarkly agent graph flag (a root agent plus directed edges). The SDK uses a **model-driven router**: it starts at the root node, presents outgoing edges as handoff choices to the model, and follows whichever edge the model selects — threading both the original user request and the previous node's response into each subsequent node. The loop terminates when the model produces a final answer (no edge selected), a leaf node is reached, a cycle is detected, or the step cap is hit.

Because each node runs through the same path as `config()`, every node emits its own telemetry and judges, tagged with the graph key. Graph-level `$ld:ai:graph:`* events wrap the full run. Each node entry is its own run with its own run id, which its `$ld:ai:generation:*`, `$ld:ai:duration:total`, `$ld:ai:tokens:*` and `$ld:ai:tool_call` events carry, so a node reached twice counts as two runs. Only the `$ld:ai:graph:*` events and the `launchdarkly.graph` span carry the graph run's id. The native graph adapters (`toLangGraph`, `toOpenAIAgents`, `toLiteLLMAgents`, `toClaudeAgents`, `toVercelAgents`) work the same way. A failed or cancelled run sends `$ld:ai:graph:duration:total` and `$ld:ai:graph:invocation_failure` once.


| Argument               | Type                                    | Required | Description                                                  |
| ---------------------- | --------------------------------------- | -------- | ------------------------------------------------------------ |
| `key`                  | `string`                                | Yes      | LaunchDarkly agent graph flag key                            |
| `options.handlers`     | `ProviderHandler[]`                     | Yes      | Handler pool; each node is routed by its provider + mode     |
| `options.toolHandlers` | `Record<string, Function | NativeTool>` | No       | Tool name → implementation or built-in sentinel              |
| `options.graphJudge`   | `string`                                | No       | Optional judge config key evaluated against the final output |


Returns `{ invoke(...): Promise<ProviderGraphResponse>, stream(...): AsyncGenerator<GraphStreamEvent> }`.

```ts
import 'dotenv/config';
import { graph, shutdown } from '@launchdarkly/ai-server';
import { createClaudeAgentsHandler } from '@launchdarkly/ai-claude-agents';

const g = graph('support-graph', {
  handlers: [createClaudeAgentsHandler()],
});

const result = await g.invoke('I was double charged', { kind: 'user', key: 'user-123' }, { account_tier: 'pro' });

console.log(result.response); // final output
console.log(result.usage);    // aggregate { input, output, total }

for await (const event of g.stream('I was double charged', { kind: 'user', key: 'user-123' })) {
  if (event.type === 'chunk') process.stdout.write(event.text);
}

await shutdown();
```

`stream()` uses the same model-driven router and graph telemetry as `invoke()`, and yields `GraphStreamEvent` values (`node_start`, `chunk`+`nodeKey`, `node_done`, `handoff`, final `done`) so callers can render per-node UI. A node's own judge scores are on its `node_done` as `judgeResults`; `done.judgeResults` holds only the graph-level judge.

Provider packages also export single-provider conveniences (`claudeGraph`, `openaiGraph`, `langchainGraph`, `vercelGraph`, `litellmGraph`) that pre-bind their handler. For mixed-provider graphs, use the base `graph()` and pass multiple handlers.

---

#### 3d. `resolveGraph(key, options)`

For framework packages that need to walk the topology and build their own execution structure (e.g. constructing a LangGraph or OpenAI Agents graph), use `resolveGraph` instead of `graph`. It returns a `GraphDefinition` without executing anything.

```ts
import { resolveGraph } from '@launchdarkly/ai-server';

const def = await resolveGraph('support-graph', {
  context: { kind: 'user', key: 'user-123' },
  handlers: [],
});

if (def.enabled) {
  // Walk root → leaves, building your framework's node/edge structure
  await def.traverse(async (node, ctx) => {
    // node.key, node.config, node.edges
  });

  // Or leaves → root
  await def.reverseTraverse(async (node, ctx) => { /* ... */ });
}
```

`GraphDefinition` also exposes `getNode`, `getChildNodes`, `getParentNodes`, `terminalNodes`, `edgesFrom`, `runNode`, and `route` for fine-grained control.

> **Note:** `handlers` is optional in `GraphArgs` when calling `resolveGraph`. Omit it entirely when passing the result to a framework-native runner — the runners below handle execution without going through `runNode`.

---

#### 3e. Framework-native graph runners

Each handler package ships a native runner that converts `resolveGraph` output into the provider's own multi-agent orchestration primitives. Native runners **bypass the SDK's model-driven router** and let the provider's SDK manage handoffs, tool loops, and conversation state.

All three runners share the same minimal signature:

```ts
toXxx(
  def: Promise<GraphDefinition>,
  opts?: { toolHandlers?, context? }
).invoke(input?, variables?)
```

##### `toOpenAIAgents` — OpenAI Agents SDK

Uses `reverseTraverse` (leaves → root) to build an `Agent` tree, wires children as handoffs, then runs the root with `Runner.run`.

```ts
import { resolveGraph } from '@launchdarkly/ai-server';
import { toOpenAIAgents } from '@launchdarkly/ai-openai-agents';

const result = await toOpenAIAgents(
  resolveGraph('support-graph', { context }),
  { toolHandlers: registry.tools, context }
).invoke('I was double charged');
```

##### `toLiteLLMAgents` — OpenAI Agents SDK over LiteLLM

Builds the same native Agents SDK handoff tree while binding each evaluated
node model to the configured LiteLLM proxy.

```ts
import { resolveGraph } from '@launchdarkly/ai-server';
import { toLiteLLMAgents } from '@launchdarkly/ai-litellm-agents';

const result = await toLiteLLMAgents(
  resolveGraph('support-graph', { context }),
  { toolHandlers: registry.tools },
).invoke('I was double charged');
```

##### `toLangGraph` — LangGraph `StateGraph`

Uses `traverse` (root → leaves) to build a compiled `StateGraph`. Single-child edges become direct edges after a tool loop; multi-child edges use `Command`-returning handoff tools (bound with `parallel_tool_calls: false`) so the model picks exactly one target.

```ts
import { resolveGraph } from '@launchdarkly/ai-server';
import { toLangGraph } from '@launchdarkly/ai-langchain-agents';

const result = await toLangGraph(
  resolveGraph('support-graph', { context }),
  {
    toolHandlers: registry.tools,
    context,
    // optional: supply your own model per node
    modelFactory: (node) => new ChatOpenAI({ model: node.config.model.name }),
  }
).invoke('I was double charged');
```

Without a `modelFactory`, each node gets the model that `createLangChainAgentsHandler()` would build for its config, picked by `provider.name` with the same parameter mapping: `ChatAnthropic` for `anthropic`, `ChatBedrockConverse` for `bedrock`, `ChatGoogleGenerativeAI` for `gemini`, and `ChatOpenAI` for any other name, including an empty one.

##### `toClaudeAgents` — Claude Agent SDK

Uses `reverseTraverse` (leaves → root) to wrap each child node as an MCP tool whose implementation runs `query()` in-process. The root node then runs a single top-level `query()` with its children accessible as sub-agent tools. Fully in-process; no cloud-registered agents required.

```ts
import { resolveGraph } from '@launchdarkly/ai-server';
import { toClaudeAgents } from '@launchdarkly/ai-claude-agents';

const result = await toClaudeAgents(
  resolveGraph('support-graph', { context }),
  { toolHandlers: registry.tools, context }
).invoke('I was double charged');
```

All three runners:

- Accept the same `toolHandlers` map as `graph()` (including `NativeTool` sentinels)
- Emit the same `$ld:ai:*` tracking events as `graph()` — per-node duration, token counts, handoff events, and graph-level summary
- Wrap execution in a parent OTel span for hierarchical traces

---

#### 3f. Code-defined prompts and agents

To get runtime control over a prompt or agent you keep in code, pass it through your framework's `resolve` call, for example `resolveOpenAIAgent` (one line); without that call, synced prompts get offline evaluations and visibility only. The code's definition is the default, and LaunchDarkly decides per request: the linked variation runs your content unchanged while code owns it (after `ldcli sync prompts detach`, `_ldMeta.managedInCode: false`, it runs LaunchDarkly's content instead), another variation (an experiment arm, a guarded rollout's candidate) runs on a copy, and an off or missing config runs your own object, untracked. You keep running your framework yourself.

| Framework | Call | Package |
| --- | --- | --- |
| OpenAI Agents SDK | `resolveOpenAIAgent(agent, options)` | `@launchdarkly/ai-openai-agents` |
| Claude Agent SDK | `resolveClaudeAgentOptions(options, args)` | `@launchdarkly/ai-claude-agents` |
| LangChain | `resolveLangChainPrompt(prompt, args)` | `@launchdarkly/ai-langchain-agents` |
| Any provider SDK | `resolvePrompt(prompt, args)`, then `track(call)` | `@launchdarkly/ai-server` |

```ts
const agent = await resolveOpenAIAgent(supportAgent, { key: 'support-agent', context, linkedVariation: 'code' });
const result = await run(agent, question);
```

`linkedVariation` is the variation `ldcli sync prompts link` publishes your code to. See each package's README for what is mapped and how runs are tracked.

#### 3g. Built-in / native tools (`NativeTool`)

Some provider SDKs expose built-in capabilities (e.g. `WebSearch` in the Claude Agent SDK) that are handled natively by the provider rather than dispatched to a user function. Use a `NativeTool` sentinel in `toolHandlers` to opt in:

```ts
import { config } from '@launchdarkly/ai-server';
import { ClaudeWebSearch, createClaudeAgentsHandler } from '@launchdarkly/ai-claude-agents';

const result = await config({
  key: 'my-ai-config-flag',
  toolHandlers: {
    'web-search': ClaudeWebSearch,   // NativeTool sentinel — no function needed
    'get-prefs': async ({ id }) => { /* user function */ },
  },
  handler: [createClaudeAgentsHandler()],
}).invoke('What are the latest LD release notes?', { kind: 'user', key: 'user-123' });
```

The handler package recognises the sentinel, enables the provider's built-in tool, and still emits `$ld:ai:tool_call` tracking when the model invokes it.

Available Claude built-ins (from `@launchdarkly/ai-claude-agents`):


| Export               | Provider tool  |
| -------------------- | -------------- |
| `ClaudeBash`         | `Bash`         |
| `ClaudeRead`         | `Read`         |
| `ClaudeEdit`         | `Edit`         |
| `ClaudeWrite`        | `Write`        |
| `ClaudeGlob`         | `Glob`         |
| `ClaudeGrep`         | `Grep`         |
| `ClaudeWebFetch`     | `WebFetch`     |
| `ClaudeWebSearch`    | `WebSearch`    |
| `ClaudeTodoWrite`    | `TodoWrite`    |
| `ClaudeNotebookEdit` | `NotebookEdit` |


## Managing configuration

Handlers and tools can be registered once and reused across every call in your application. The `Registry` class is the vehicle for this — it holds a set of `ProviderHandler` instances and a map of tool implementations.

### Global registry

> ⚠️ It is generally recommended to use scoped registries over global to satisfy the [principle of least privilege](https://en.wikipedia.org/wiki/Principle_of_least_privilege).

`globalRegistry` is a process-wide singleton exported from `@launchdarkly/ai-server`. Populate it once at startup (typically in an initialisation module), then pass it as `registry` to any call site. All handlers and tools registered on it are available everywhere that registry is used.

```ts
import { globalRegistry, config, graph } from '@launchdarkly/ai-server';
import { createClaudeAgentsHandler, ClaudeWebSearch } from '@launchdarkly/ai-claude-agents';
import { createOpenAIMessagesHandler } from '@launchdarkly/ai-openai-messages';

// Called once at app startup
globalRegistry.register({
  handlers: [createClaudeAgentsHandler(), createOpenAIMessagesHandler()],
  tools: {
    'web-search': ClaudeWebSearch,
    'get-prefs': getPreferencesFn,
  },
});

// Any call site can reference it directly
const result = await config({ key: 'my-flag', registry: globalRegistry })
  .invoke(userInput, context);

const graphResult = await graph('support-graph', { registry: globalRegistry })
  .invoke(userInput, context);
```

You can call `register()` more than once to add handlers or tools incrementally. If two registrations target the same handler key (`provider:mode`) or tool name, the last one wins and a warning is logged.

### Scoping configuration

Scoping configurations allows you to define registries that have only a subset of supported handlers or tools. For example, you might want to create an OpenAI scoped registry that only handles OpenAI:

```ts
import { Registry } from '@launchdarkly/ai-server';
import { createOpenAIMessagesHandler } from '@launchdarkly/ai-openai-messages';
import { createOpenAIAgentsHandler } from '@launchdarkly/ai-openai-agents';

const openaiRegistry = new Registry({
  handlers: [createOpenAIMessagesHandler(), createOpenAIAgentsHandler()],
  tools: { 'get-prefs': getPreferencesFn },
});
```

When you have separate registries for separate concerns, use `compose()` to merge them into a single registry without mutating either source. When a handler key or tool name appears in both, `b` takes precedence over `a`.

```ts
import { compose } from '@launchdarkly/ai-server';

const baseRegistry = new Registry({
  handlers: [createOpenAIMessagesHandler()],
  tools: { 'get-prefs': getPreferencesFn },
});

const premiumRegistry = new Registry({
  handlers: [createClaudeAgentsHandler()],
  tools: { 'web-search': ClaudeWebSearch },
});

// Neither registry is mutated; premiumRegistry wins on any conflict
const combined = compose(baseRegistry, premiumRegistry);
```

### Ad-hoc options

For one-off calls that don't warrant a registry — a quick test, a script, or a call that genuinely needs a different handler — pass `handler` and `toolHandlers` directly on the call options. Inline options always take precedence over anything in the registry, so they can also be used to override a specific tool or handler for a single call without changing shared configuration.

```ts
import { config } from '@launchdarkly/ai-server';
import { createClaudeMessagesHandler } from '@launchdarkly/ai-claude-messages';

// No registry — handler and tools supplied inline
const result = await config({
  key: 'my-flag',
  handler: [createClaudeMessagesHandler()],
  toolHandlers: { 'my-tool': myToolFn },
}).invoke(userInput, context);

// Registry provides defaults; inline toolHandlers override for this call only
const result2 = await config({
  key: 'my-flag',
  registry: globalRegistry,
  toolHandlers: { 'get-prefs': overriddenPrefsFn },
}).invoke(userInput, context);
```

---

## Telemetry

Every handler wraps its provider call in an OpenTelemetry span following [Gen AI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/). The core client also emits LaunchDarkly AI telemetry events (duration, token counts, generation success/failure) automatically on every `config().invoke()` call. No extra instrumentation code is required.

When running inside `graph()`, every node's events carry the graph key, tool invocations emit `$ld:ai:tool_call`, and the graph run itself emits graph-level events (`$ld:ai:graph:invocation_success`/`invocation_failure` (a cancelled run, or a stream you stop reading before `done`, is a failure), `duration:total`, `total_tokens`, `path`, `handoff_success`/`handoff_failure`, `redirect`).

### Optional peer dependencies

The OpenTelemetry SDK packages are **optional peer dependencies** of `@launchdarkly/ai-server`, detected at runtime via dynamic import. Install `@launchdarkly/ai-otel` to get all of them in one step. `@launchdarkly/node-server-sdk` is an optional peer dependency of `@launchdarkly/ai-server` but a **hard dependency** of `@launchdarkly/ai-node`.

**`@opentelemetry/api`** is a **required** peer dependency of `@launchdarkly/ai-server` and every handler package, so the application's copy is the only one. A copy of the API uses the process's OTel globals only when they were registered by the same minor version or newer, so a second copy can silently drop every span this SDK emits. npm 7+ and pnpm 8+ install it automatically; with Yarn or older package managers, add it to your application. If another library has registered the globals through a copy this SDK cannot use, `initClient()` logs a `console.warn` naming that version; run `npm ls @opentelemetry/api` to find it.

**`@launchdarkly/node-server-sdk`:**
- **Via `@launchdarkly/ai-node`:** Always present — `initClient(options?)` auto-discovers it with no extra configuration.
- **Via `@launchdarkly/ai-server` directly:** Optional peer dep. If installed, `initClient(options?)` initializes it automatically. If absent, `initClient(preInitializedClient)` must be called with a client from an alternative LD SDK (e.g. `@launchdarkly/vercel-server-sdk`). Calling `initClient()` without arguments when the node SDK is absent throws an error with a clear install message.

**OTel SDK packages** (`sdk-trace-node`, `exporter-trace-otlp-http`, etc.):
- **If installed:** `initClient()` sets up a `NodeTracerProvider` with a GZIP-compressed OTLP HTTP exporter, `AsyncLocalStorageContextManager`, and W3C trace-context/baggage propagators — no code changes needed.
- **If not installed:** `initClient()` emits a single `console.warn` with the install command (`npm install @launchdarkly/ai-otel`) and continues. Feature flags and AI calls work normally; spans become no-ops.

See [§1. Install](#1-install) for the exact commands.

### Environment variables

| Variable                      | Description                                                                        |
| ----------------------------- | ---------------------------------------------------------------------------------- |
| `LD_SERVICE_NAME`             | OTel `service.name` resource attribute (default: `nodejs-sdk`)                     |
| `LD_ENVIRONMENT`              | `deployment.environment` resource attribute (e.g. `production`, `staging`)         |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP endpoint override (default: LaunchDarkly Observability backend)               |

See `.env.example` for a complete template.

## Development

After cloning, install dependencies and build the full workspace before running anything. The handler packages depend on the compiled output of `@launchdarkly/ai-server`, so `yarn build` must be run at least once before the packages can resolve each other.

```bash
# Install all workspace dependencies
yarn

# Build all packages (required after first clone and after changes to @launchdarkly/ai-server)
yarn build
```

### Available `make` commands

A `Makefile` is provided as a consistent interface alongside the `yarn` scripts. All targets delegate directly to their `yarn` equivalents.

| Command | `yarn` equivalent | Description |
|---|---|---|
| `make start` | `yarn start` | Run `main.ts` |
| `make build` | `yarn build` | Compile TypeScript |
| `make clean` | `yarn clean` | Remove compiled output |
| `make test` | `yarn test` | Run all package tests |
| `make typecheck` | `yarn typecheck` | Type-check all packages |
| `make lint` | `yarn lint:pkg` | Check `package.json` consistency |
| `make lint-fix` | `yarn lint:pkg:fix` | Fix `package.json` consistency issues |
| `make review` | `yarn review` | Run the code-review agent |
| `make size PKG=<name>` | `yarn size <name>` | Show packed size for a package |
| `make size-install PKG=<name>` | `yarn size:install <name>` | Show install size for a package |

### Running the examples

`main.ts` selects an example based on the first CLI argument. The second and third arguments are the flag key and user input, both of which have sensible defaults.

```bash
yarn start [example] [flag-key] [user-input]
```


| Example             | Command                   | What it demonstrates                                                                            |
| ------------------- | ------------------------- | ----------------------------------------------------------------------------------------------- |
| `agent` *(default)* | `yarn start agent`        | `config()` routed via the global registry — switches providers without code changes |
| `graph`             | `yarn start graph`        | `graph()` multi-agent workflow driven by a LaunchDarkly agent graph flag                        |
| `graph-history`     | `yarn start graph-history` | `graph().invoke()` with multimodal `history` forwarded to the root node                        |
| `native-graph`      | `yarn start native-graph` | `toClaudeAgents` + `resolveGraph` — native Claude Agent SDK runner                              |
| `native-graph-vercel` | `yarn start native-graph-vercel` | `toVercelAgents` + `resolveGraph` — native Vercel AI SDK graph runner                       |
| `openai-only`       | `yarn start openai-only`  | `config()` with a custom `Registry` restricted to OpenAI handlers                   |
| `vercel-agents`     | `yarn start vercel-agents` | Vercel AI SDK `ToolLoopAgent` handler via AI Gateway                              |
| `vercel-messages`   | `yarn start vercel-messages` | Vercel AI SDK messages handler via AI Gateway                                    |
| `vercel-direct`     | `yarn start vercel-direct` | Vercel messages handler with an injected `@ai-sdk/openai` model (no Gateway)    |
| `vercel-evaluate`   | `yarn start vercel-evaluate` | Vercel generation followed by typed `experimental_evaluate`                     |
| `litellm`           | `yarn start litellm` | `config()` routing both messages and agents through LiteLLM |
| `litellm-agents`    | `yarn start litellm-agents` | `litellmAgents()` through the configured LiteLLM proxy |
| `litellm-messages`  | `yarn start litellm-messages` | `litellmMessages()` through the configured LiteLLM proxy |


**Examples:**

```bash
# Default: agent example with the built-in flag key and question
yarn start

# Graph example with a custom flag key
yarn start graph my-graph-flag "Summarise the latest release notes"

# OpenAI-only registry, custom question
yarn start openai-only my-flag-key "What is feature flagging?"
```

Output from each run is written as a timestamped JSON file to the `output/` directory.

Each package has its own `tsconfig.json` that references `packages/client` for type resolution. See `[agents.md](agents.md)` for the full architecture reference.

### Repository layout

```
js-ai-sdk/
├── main.ts              # Entry point — brokers to an example based on CLI args
├── examples/            # Runnable examples (not part of any published package)
│   ├── agent.ts         # config() with the global registry
│   ├── graph.ts         # graph() multi-agent workflow
│   ├── native-graph.ts  # toClaudeAgents + resolveGraph native runner
│   ├── openai-only.ts   # config() with an OpenAI-only registry
│   ├── register.ts      # Global registry setup (handlers + tools)
│   ├── tools.ts         # Tool implementations (getPreferences, webSearch, etc.)
│   └── utils.ts         # Shared helpers (newContext, writeOutput)
├── examples/            # Sample data files (e.g. user_preferences.json)
├── packages/
│   ├── client/          # @launchdarkly/ai-server       — core client (Tier 0)
│   ├── ai-node/         # @launchdarkly/ai-node         — Node.js convenience wrapper (bundles node-server-sdk)
│   ├── claude-agents/   # @launchdarkly/ai-claude-agents
│   ├── claude-messages/ # @launchdarkly/ai-claude-messages
│   ├── bedrock-agents/   # @launchdarkly/ai-bedrock-agents
│   ├── bedrock-messages/ # @launchdarkly/ai-bedrock-messages
│   ├── openai-agents/   # @launchdarkly/ai-openai-agents
│   ├── openai-messages/ # @launchdarkly/ai-openai-messages
│   ├── langchain-agents/   # @launchdarkly/ai-langchain-agents
│   ├── langchain-messages/ # @launchdarkly/ai-langchain-messages
│   ├── litellm-agents/     # @launchdarkly/ai-litellm-agents
│   └── litellm-messages/   # @launchdarkly/ai-litellm-messages
├── .env.example         # Template — copy to .env and fill in your values
└── agents.md            # Architecture reference for AI agents and contributors
```

The `examples/` directory is a **sample implementation** showing how a consumer application wires the packages together. These files are not published and are not part of any package.
