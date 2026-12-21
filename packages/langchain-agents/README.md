# `@launchdarkly/ai-langchain-agents`

LangChain handler for `@launchdarkly/ai-server` using **LangGraph's `createReactAgent`** (`@langchain/langgraph`). Delegates the full agentic loop to the LangGraph ReAct agent. Works with any `BaseChatModel` — defaults to `ChatOpenAI`.

**`providesFor`:** `['*', 'agent']` — matches any flag variation where `meta.mode` is `"agent"` and no more-specific handler is registered. LangChain is a framework adapter, not a provider: it routes through `langchain-anthropic`, `langchain-openai`, and others at runtime based on `config.provider.name`. Use `'*'` so that flags configured with `provider.name = "Anthropic"` or `"OpenAI"` are automatically handled without requiring a separate Anthropic or OpenAI handler.

Pass `{ providers: ['Bedrock'] }` to `createLangChainAgentsHandler`, `langchainAgents`, or `langchainGraph` to accept only those `config.provider.name` values. Names must match the config exactly. `langchainGraph` forwards `providers` to the handler and not to `graph()`. Several scoped handlers can be registered together; the shortest list that contains the name wins. Omit `providers` to keep matching every provider.

## Installation

```bash
yarn add @launchdarkly/ai-server @launchdarkly/ai-langchain-agents @opentelemetry/api dotenv
```

The default model is `ChatOpenAI`, so set `OPENAI_API_KEY` unless you pass a custom `BaseChatModel`.

### Built-in models

When you pass no model, the handler builds one from the lowercased `config.provider.name`:

| `provider.name` | Model | Package | Credentials |
|---|---|---|---|
| `anthropic` | `ChatAnthropic` | `@langchain/anthropic` | `ANTHROPIC_API_KEY` |
| `bedrock` | `ChatBedrockConverse`, with `model.region` prefixed onto the model id | `@langchain/aws` | the AWS credential chain |
| `gemini` | `ChatGoogleGenerativeAI` (Gemini API) | `@langchain/google-genai` | `GOOGLE_API_KEY` or `GEMINI_API_KEY` |
| anything else | `ChatOpenAI` | `@langchain/openai` | `OPENAI_API_KEY` |

The Anthropic, Bedrock, and Gemini packages are optional peer dependencies, so install the one a config needs, for example `yarn add @langchain/google-genai` for a Gemini config. Only an allowlist of generation settings from `config.model.parameters` reaches the constructor. For Gemini that is `temperature`, `top_p`, `top_k`, `max_output_tokens` (or `max_tokens`), `stop_sequences` (or `stop`), and the flat `thinking_budget` and `thinking_level` (`minimal`, `low`, `medium`, `high`, or `xhigh`; the level wins when both are set). A nested `thinking_config` and `include_thoughts` are not read, and `seed`, `frequency_penalty`, `presence_penalty`, and `media_resolution` are dropped because the TypeScript `ChatGoogleGenerativeAI` has no fields for them.

## Usage

### With the default model (`ChatOpenAI`)

```ts
import 'dotenv/config';
import { config, shutdown } from '@launchdarkly/ai-server';
import { createLangChainAgentsHandler } from '@launchdarkly/ai-langchain-agents';

const result = await config({
  key: 'my-ai-config-flag',
  handler: createLangChainAgentsHandler(),
  toolHandlers: {
    search: async ({ query }) => { /* ... */ },
  },
}).invoke('Research and summarize feature flagging best practices', { kind: 'user', key: 'user-123' });

console.log(result.response);
await shutdown();
```

### With a custom `BaseChatModel`

```ts
import { ChatAnthropic } from '@langchain/anthropic';
import { createLangChainAgentsHandler } from '@launchdarkly/ai-langchain-agents';

const handler = createLangChainAgentsHandler(new ChatAnthropic({ model: 'claude-opus-4-5' }));
```

A constructed instance cannot see flag parameters. Pass a function instead if the model should
be built after evaluation:

```ts
const handler = createLangChainAgentsHandler((config) => new ChatAnthropic({
  model: config.model.name,
  temperature: typeof config.model.parameters?.temperature === 'number' ? config.model.parameters.temperature : undefined,
}));
```

Pick out the settings you want by name. Don't spread `config.model.parameters` into the constructor:
it comes from the AI Config, and a spread would let it set constructor options such as `apiKey`,
`anthropicApiUrl` or `clientOptions`. If you pass no model, the handler builds one itself and
forwards only an allowlist of generation settings. Parameter keys are snake_case (`max_tokens`,
`top_p`, `stop_sequences`); camelCase keys such as `maxTokens` are ignored.

### Convenience wrapper

```ts
import { langchainAgents } from '@launchdarkly/ai-langchain-agents';

const result = await langchainAgents(
  'Research feature flagging best practices',
  { kind: 'user', key: 'user-123' },
  { key: 'my-ai-config-flag', variables: { topic: 'feature flagging' } },
);
```

Like `config()`, `langchainAgents` runs the [shadow requests](../client/README.md#shadow-requests) on the rule that served the call, and it accepts `skipShadows` and `shadowTimeoutSeconds`. It brings only this package's handler, which serves any provider in agent mode, so a shadow in messages mode runs only if you pass a `registry` with a handler for it, and is skipped otherwise.

### Native graph adapter — `toLangGraph()`

Converts a `resolveGraph()` result into a framework-native LangGraph `StateGraph`. Pre-order traversal (root → leaves) builds a compiled `StateGraph`. Single-child edges become direct edges after a tool loop; multi-child edges use `Command`-returning handoff tools (bound with `parallel_tool_calls: false`) so the model picks exactly one target.

```ts
import { resolveGraph } from '@launchdarkly/ai-server';
import { toLangGraph } from '@launchdarkly/ai-langchain-agents';

const ctx = { kind: 'user', key: 'user-123' };
const result = await toLangGraph(
  resolveGraph('support-graph', { context: ctx }),
  {
    toolHandlers: registry.tools,
    context: ctx,
    // optional: supply your own model per node
    modelFactory: (node) => new ChatOpenAI({ model: node.config.model.name }),
  },
).invoke('I was double charged');

console.log(result.response);
```

Without a `modelFactory`, each node's model is built from that node's own config, exactly as `createLangChainAgentsHandler()` builds one for a single-agent call. The model class follows the node's `provider.name`: `ChatAnthropic` for `anthropic`, `ChatBedrockConverse` for `bedrock` (with `model.region` prefixed onto the model id), `ChatGoogleGenerativeAI` for `gemini`, and `ChatOpenAI` for any other name, including an empty one. A graph can mix providers across nodes. Install the optional package a node needs, such as `@langchain/anthropic`, `@langchain/aws`, or `@langchain/google-genai`; a missing one fails the run with an error that names it.

### Code-defined prompts — `resolveLangChainPrompt()`

Keep your system prompt in code, link it to an AI Config variation with `ldcli sync prompts link`, and pass it through `resolveLangChainPrompt`. A compiled agent's prompt cannot change after `createAgent`, so it returns the pieces you build the agent with, plus callbacks to pass in each run.

```ts
import { createAgent } from 'langchain';
import { resolveLangChainPrompt } from '@launchdarkly/ai-langchain-agents';

const resolved = await resolveLangChainPrompt(SUPPORT_PROMPT, { key: 'support', context, linkedVariation: 'code', model });
const agent = createAgent({ model: resolved.model ?? model, systemPrompt: resolved.prompt, tools });
const result = await agent.invoke({ messages: [new HumanMessage(question)] }, { callbacks: resolved.callbacks });
```

- **The linked variation served, owned by code** (`_ldMeta.managedInCode` `true` or absent): your prompt and model, unchanged.
- **The linked variation served, owned by LaunchDarkly** (`_ldMeta.managedInCode: false`): LaunchDarkly's content and a model built from it, exactly as for another variation below, tracked under the linked variation.
- **Another variation served:** that variation's prompt, rendered, and a chat model built from its provider, model name and parameters, as the handler builds one (OpenAI, Anthropic, Bedrock or Gemini). Its tools are not applied: you bind your own.
- **Off, missing or unreachable, or another provider:** your own values, with no callbacks. The condition is logged once.

Each root run the callbacks see is tracked as `config().invoke()` tracks one, with the variation's judges and shadows in the background once it succeeds. A root run is a chain or agent, or a chat model you call directly with the callbacks (`model.invoke(messages, { callbacks })`). A run that throws is tracked as a failure, with the token events for the model calls it completed before it failed. The root run's end or error ends the run exactly, so `runTimeoutSeconds` is accepted and ignored: a model call that runs longer is never ended early.

## How It Works

- Uses the system prompt and conversation history defined in your LaunchDarkly flag config.
- Template placeholders (`{{variable}}`) in the prompt are substituted using `variables` before the call.
- The LangGraph ReAct agent manages the full reasoning and tool-call loop autonomously — reasoning through steps, calling tools, and deciding when to stop.
- Emits an OTel span and LaunchDarkly telemetry for every call.
- For a Bedrock variation, the variation's `model.region` (`us`, `global`, ...) is added as a prefix on the model id, unless the id already starts with it. The model the handler builds gets the prefixed id, and so does `config.model.name` passed to a `(config) => model` factory, so don't add the region again there. A model instance you pass is used as is.

## Choosing Between `langchain-agents` and `langchain-messages`

| | `langchain-agents` | `langchain-messages` |
|---|---|---|
| Orchestration | LangGraph ReAct agent | Manual tool loop |
| Reasoning style | ReAct (reason + act cycles) | Single invoke per tool round-trip |
| Best for | Complex multi-step reasoning | Straightforward tool calls |

## Environment Variables

| Variable | Description |
|---|---|
| `OPENAI_API_KEY` | Required when using the default `ChatOpenAI` model |
| `GOOGLE_API_KEY` | The Gemini API key when the handler builds `ChatGoogleGenerativeAI` for a Gemini config. One of this or `GEMINI_API_KEY` is required |
| `GEMINI_API_KEY` | Used for a Gemini config when `GOOGLE_API_KEY` is unset or empty |
| `LD_SDK_KEY` | LaunchDarkly server-side SDK key |
| `LD_SERVICE_NAME` | OTel `service.name` resource attribute (default: `nodejs-sdk`) |
| `LD_ENVIRONMENT` | `deployment.environment` attribute attached to telemetry |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP endpoint override (default: LaunchDarkly Observability backend) |
