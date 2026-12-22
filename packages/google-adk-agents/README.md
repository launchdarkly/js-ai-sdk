# `@launchdarkly/ai-google-adk-agents`

Google ADK handler for `@launchdarkly/ai-server` using [Google ADK](https://google.github.io/adk-docs/) (`@google/adk`). It serves any `agent` variation that does not have a more specific provider handler registered. ADK's runner runs your tools and drives the agent loop; the handler adds no second tool loop.

**`providesFor`:** `['*', 'agent']` — a wildcard: it matches agent-mode variations of any provider when no handler for that exact provider is registered.

## Installation

```bash
yarn add @launchdarkly/ai-server @launchdarkly/ai-google-adk-agents @opentelemetry/api dotenv
```

`@google/adk` is a dependency of this package (pinned to the version it was tested with), so you do not install it yourself. `@opentelemetry/api` is a peer dependency (`^1.9.0`).

## Authentication

| Variable | Required | Description |
|---|---|---|
| `GOOGLE_GENAI_API_KEY` / `GOOGLE_API_KEY` / `GEMINI_API_KEY` | Yes (Gemini Developer API) | Gemini API key, read by ADK. Not needed with Vertex or an injected model. |
| `GOOGLE_CLOUD_PROJECT` | Vertex only | Google Cloud project ID. |
| `GOOGLE_CLOUD_LOCATION` | Vertex only | Google Cloud region (for example `us-central1`). |
| `LD_SDK_KEY` | Yes | LaunchDarkly server-side SDK key |
| `LD_SERVICE_NAME` | No | OTel `service.name` resource attribute (default: `nodejs-sdk`) |
| `LD_ENVIRONMENT` | No | `deployment.environment` attribute attached to telemetry |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | No | OTLP endpoint override (default: LaunchDarkly Observability backend) |

The Gemini Developer API is the default, and it stays the default even when `GOOGLE_GENAI_USE_VERTEXAI` or `GOOGLE_GENAI_USE_ENTERPRISE` is set in the environment. Vertex is an explicit opt-in and never sends an API key:
`createGoogleAdkAgentsHandler({ useVertexai: true, project, location })`. Project and location come from the options first, then the environment variables; the factory throws if either is missing.

If the Vertex setting in the environment is on (`GOOGLE_GENAI_USE_ENTERPRISE` set to `true` or `1`, or, when that variable is not set at all, `GOOGLE_GENAI_USE_VERTEXAI` set to `true` or `1`) and a call on the Developer API path to a Gemini 2 or later model (such as `gemini-2.5-flash`; the name starts with `gemini-` and a version of 2 or higher, so `gemini-flash-latest` is not covered) combines `outputFormat` with tools, the call throws before any model call, because ADK would otherwise send a request the API rejects. Unset the variable, or opt in to Vertex with `useVertexai: true`. For other models (such as `gemini-1.5-flash` or `gemma-3-27b-it`), ADK uses its own fallback for structured output and the call runs. Without tools, with an injected `model`, or on Vertex, nothing changes.

## Usage

### With `config()`

```ts
import 'dotenv/config';
import { config, shutdown } from '@launchdarkly/ai-server';
import { createGoogleAdkAgentsHandler } from '@launchdarkly/ai-google-adk-agents';

const result = await config({
  key: 'my-ai-config-flag',
  handler: createGoogleAdkAgentsHandler(),
  toolHandlers: {
    get_weather: async ({ city }) => ({ city, forecast: 'sunny' }),
  },
}).invoke('What is the weather in Paris?', { kind: 'user', key: 'user-123' });

console.log(result.response);
await shutdown();
```

### Convenience wrapper

```ts
import { googleAdkAgents } from '@launchdarkly/ai-google-adk-agents';

const context = { kind: 'user', key: 'user-123' };
const toolHandlers = { get_weather: async ({ city }: { city: string }) => ({ city, forecast: 'sunny' }) };

const response = await googleAdkAgents('my-ai-config-flag', 'What is the weather in Paris?', context, {
  toolHandlers,
});
```

### Handler options

```ts
import { createGoogleAdkAgentsHandler } from '@launchdarkly/ai-google-adk-agents';

const handler = createGoogleAdkAgentsHandler({
  // apiKey: 'explicit-key',       // override the environment variables
  // useVertexai: true,            // opt into Vertex AI
  // project: 'my-project',
  // location: 'us-central1',
  // model: customAdkModel,        // inject an ADK model instance, or (config) => model
  // captureContent: true,         // capture prompt/response content on spans
});
```

| Option | Type | Default | Description |
|---|---|---|---|
| `apiKey` | `string` | environment variable | Gemini API key. Ignored in Vertex mode. |
| `useVertexai` | `boolean` | `false` | Use Vertex AI instead of the Gemini Developer API. |
| `project` | `string` | `GOOGLE_CLOUD_PROJECT` | Vertex project. |
| `location` | `string` | `GOOGLE_CLOUD_LOCATION` | Vertex region. |
| `model` | `unknown` | chosen from the variation | An ADK model instance, or `(config) => model`. Skips Gemini and the non-Gemini guard. |
| `captureContent` | `boolean` | unset (follows `configure()`, which defaults to `true`) | Put prompts, model output, and tool arguments and results on the emitted spans. Pass `false` to keep this handler to metadata only. |

`googleAdkAgents()` and `googleAdkGraph()` take the same model and credential options.

## Model choice

The handler picks the ADK model from the variation's `provider.name` and `model.name`.

- `google`, `gemini`, `vertex`, `google-genai` or `gcp.gemini` (case-insensitive) run on `new Gemini({ model })`, with `apiKey` when you pass one, on Vertex when `useVertexai` is set.
- Any other provider throws, because `@google/adk` 2.1 has no LiteLLM adapter. Pass `model` (an ADK model, or `(config) => model`) to run it. A Google provider with a model name that contains `/` also throws.
- A `model` option is used for every call and the handler builds no Gemini model.

## Tools

ADK's runner executes your tools. Each variation tool that has a handler in `toolHandlers`, under the tool's `name` or its key, becomes an ADK `FunctionTool` with the variation's name, description and JSON Schema parameters (converted to a Gemini schema). A variation tool with no handler is not offered to the model. Your handler is called with one object, the arguments the model sent.

A tool that throws does not stop the run: ADK sends `{ error: message }` back to the model. With `config()`, streaming and `googleAdkGraph()`, the tool's span also ends ERROR with `error.type` `tool_error`; `toAdkAgents()` has no tool spans.

Provider built-ins: for a tool that is on the variation, register a `NativeTool` under its key, with a `toolName` equal to the name of an export of `@google/adk` (for example `GOOGLE_SEARCH`). The export is passed to ADK as it is; it is not checked to be a tool. A name that is not a usable export is skipped, with a console warning once per name per process (`toAdkAgents()` keeps its own record, so a name used through both can warn twice). ADK's built-ins differ in how they run:

- Built-ins that run inside the model, such as Google Search, URL context and Maps grounding, only add a setting to the model request. ADK does not offer them to the model as callable functions, so a normal run runs no tool callback for them and sends no `$ld:ai:tool_call` event and no `execute_tool` span. (If a model calls one as a function anyway, ADK answers with an error message, and a span is produced; the event is sent only when the registered key (or `toolName`) equals the tool's name.)
- A built-in that only edits the request, such as `PRELOAD_MEMORY`, is called by neither path and sends no event.
- Function-style built-ins, such as `EXIT_LOOP`, are called through ADK's function-call path. With `config()`, streaming and `googleAdkGraph()` they get an `execute_tool` span, and the event `$ld:ai:tool_call` is sent when the key you registered the `NativeTool` under equals the tool's name at run time (for `EXIT_LOOP`, `exit_loop`); under any other key no event is sent. ADK's ready-made tool constants (such as `EXIT_LOOP`) are upper-case and the tools' names are lower-case (`exit_loop`), so in practice only the key can match; a `toolName` of `EXIT_LOOP` does not.

In `toAdkAgents()` graphs, built-ins send no `$ld:ai:tool_call` event; only a node's function tools do (see Graphs).

## Telemetry

For each call the handler opens an `invoke_agent` span. An ADK plugin on the runner adds one `chat <model>` child span per model turn and one `execute_tool <name>` child span per tool call, with token usage and finish reason on each `chat` span and, unless content capture is off, prompts and completions on `chat` spans and tool arguments and results on `execute_tool` spans. Tool spans are keyed by ADK's function-call id, so concurrent calls to the same tool keep separate spans.

- ADK emits its own spans too (instrumentation scope `gcp.vertex.agent`: `invocation`, `invoke_agent`, `call_llm`, `execute_tool`). The handler turns them off for its runs, so in `config()`, streaming and `googleAdkGraph()` (which runs through the handler) a run exports one `chat` span per model turn and one `execute_tool` span per tool call, with no duplicates. `toAdkAgents()` also turns ADK's spans off, but it exports only its own `launchdarkly.graph` span, with no per-turn or per-tool spans. There is no option to turn ADK's spans back on for these runs. Spans your own tool handlers start are still recorded. Turning ADK's spans off relies on an OpenTelemetry context manager being registered, which `@launchdarkly/ai-server` does when it sets up tracing; with a tracer provider you configured yourself and no context manager, ADK's spans can appear again.
- The tracer name is `@launchdarkly/ai-google-adk-agents`.
- `gen_ai.system` is `google_adk`. `gen_ai.provider.name` is `gcp.gemini` for Google, Gemini and Vertex, `aws.bedrock` for Bedrock, otherwise the lower-cased provider name.
- The handler itself adds no spans beyond these three kinds; graph runs add a `launchdarkly.graph` span. Model turns and tool calls reach LaunchDarkly through the plugin on ADK's runner.

### Token usage

Usage is counted the same way on the returned value, the `chat` and `invoke_agent` spans, and a graph's per-node and graph totals:

- Input tokens are the prompt tokens plus the tokens the model read from tool results (`toolUsePromptTokenCount`).
- Output tokens are the candidate tokens plus thinking tokens (`thoughtsTokenCount`).
- The total is input plus output.

## Streaming

`config(...).stream(...)` yields text chunks as ADK streams them, then one `done` event whose `response` joins the text of every turn. Stopping the loop early ends the open spans as a cancellation. `outputFormat` is ignored when streaming.

## Model parameters

The variation's `model.parameters` are passed to ADK's `generateContentConfig`: `temperature`, `topP`, `topK`, `maxOutputTokens`, `stopSequences`, `presencePenalty`, `frequencyPenalty` and `seed`. snake_case spellings are accepted. `max_tokens` and `max_completion_tokens` map to `maxOutputTokens` (an explicit `max_output_tokens` wins), and `stop` maps to `stopSequences`. Credentials, endpoints, `httpOptions`, `safetySettings`, `labels`, tools and structured-output fields are never forwarded.

## outputFormat

On the blocking path, `outputFormat` becomes the agent's `outputSchema` as a Gemini schema, with every property required. Streaming ignores it.

## Graphs

`googleAdkGraph(key, options)` runs a LaunchDarkly agent graph with this handler pre-bound, equivalent to `graph()` with `handlers: [createGoogleAdkAgentsHandler()]`. See the [core client docs](../client/README.md#graphkey-options) for the full `graph()` API.

```ts
import { googleAdkGraph } from '@launchdarkly/ai-google-adk-agents';

const context = { kind: 'user', key: 'user-123' };
const toolHandlers = { lookup_order: async ({ id }: { id: string }) => ({ id, status: 'shipped' }) };

const result = await googleAdkGraph('support-graph', { toolHandlers }).invoke('I was double charged', context);
```

`toAdkAgents(definition, options)` runs a resolved graph natively: one ADK agent per node, with a transfer tool for each outgoing edge, named `transfer_to_<targetKey>` with every character outside `A-Za-z0-9_` replaced by `_`. It takes a graph definition or a promise of one, and `options` takes `toolHandlers`, `context` and the factory's model options. The runner is called with `.call(input, callOptions)`, not `.invoke` as the other graph runners are, and `callOptions` takes `context`, `variables`, `history` and `abortSignal`. A graph run sends LaunchDarkly events only when a `context` is given, in `options` or in `callOptions`.

- The first transfer call of a node run decides the next node. Within one model response, that is the transfer call earliest in the response; later transfer calls, even in a later model turn of that node, are ignored.
- A function tool of a node sends `$ld:ai:tool_call` (with the tool's name) when it runs.
- A node with outgoing edges ignores `outputFormat`; only a node without outgoing edges applies it.

```ts
import { resolveGraph } from '@launchdarkly/ai-server';
import { toAdkAgents } from '@launchdarkly/ai-google-adk-agents';

const context = { kind: 'user', key: 'user-123' };
const toolHandlers = { lookup_order: async ({ id }: { id: string }) => ({ id, status: 'shipped' }) };

// `as never` is a type-only cast: the declared return type of the graph's `getNode` is wider than the one
// `toAdkAgents` accepts.
const definition = resolveGraph('support-graph', { context }) as never;
const result = await toAdkAgents(definition, { toolHandlers, context }).call('I was double charged');
```

## How It Works

- Uses the system prompt and conversation history defined in your LaunchDarkly flag config.
- Template placeholders (`{{variable}}`) in the prompt are substituted using `variables` before the call.
- When the variation has no `instructions`, its `system` messages become the instruction and its user and assistant messages are added to the ADK session ahead of the runtime history. When it has `instructions`, its config messages are not used. Runtime history is added before the user message.
- ADK's runner runs the tool loop; the handler only wires tools in and reports telemetry out.

## Requirements

- `@google/adk` 2.1.0 (installed with this package), `@launchdarkly/ai-server` `^1.4.0`, peer `@opentelemetry/api` `^1.9.0`.
- A Gemini API key, Vertex project and location, or an injected `model`.

## Limitations

- On the Developer API path, `outputFormat` together with tools throws while the Vertex setting in the environment is on (see Authentication).
- In a graph run with `toAdkAgents()`, only nodes without outgoing edges apply `outputFormat`.
- Non-Gemini providers need an injected `model`.
- `outputFormat` is not applied when streaming.
