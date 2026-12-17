# Google ADK agents

`@launchdarkly/ai-google-adk-agents` is a wildcard agent handler for [Google ADK](https://google.github.io/adk-docs/). It serves any `agent` variation that does not have a more specific provider handler registered.

## Install

```sh
npm install @launchdarkly/ai-google-adk-agents @google/adk
```

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `GOOGLE_API_KEY` / `GEMINI_API_KEY` / `GOOGLE_GENAI_API_KEY` | Yes (Gemini Developer API) | Gemini API key. Not needed with Vertex or an injected model. |
| `GOOGLE_CLOUD_PROJECT` | Vertex only | Google Cloud project ID. |
| `GOOGLE_CLOUD_LOCATION` | Vertex only | Google Cloud region (e.g. `us-central1`). |

## Usage

```ts
import { googleAdkAgents } from '@launchdarkly/ai-google-adk-agents';

const response = await googleAdkAgents(key, userInput, context, { toolHandlers });
```

### Handler factory

```ts
import { createGoogleAdkAgentsHandler } from '@launchdarkly/ai-google-adk-agents';

const handler = createGoogleAdkAgentsHandler({
  // apiKey: 'explicit-key',       // override env var
  // useVertexai: true,            // opt into Vertex AI
  // project: 'my-project',
  // location: 'us-central1',
  // model: customAdkModel,        // inject an ADK model instance or factory
  // captureContent: true,         // capture prompt/response content on spans
});
```

### Options

| Option | Type | Default | Description |
|---|---|---|---|
| `apiKey` | `string` | env var | Gemini API key. |
| `useVertexai` | `boolean` | `false` | Use Vertex AI instead of the Gemini Developer API. |
| `project` | `string` | `GOOGLE_CLOUD_PROJECT` | Vertex project. |
| `location` | `string` | `GOOGLE_CLOUD_LOCATION` | Vertex region. |
| `model` | `unknown` | auto | An ADK model instance, or `(config) => model`. Skips Gemini and the non-Gemini guard. |
| `captureContent` | `boolean` | `true` | Capture prompt and response content on telemetry spans. |

## Graphs

`toAdkAgents(graph)` compiles a LaunchDarkly agent graph into ADK agents with transfer tools. `googleAdkGraph(key, options)` pre-wires this handler for `graph()`.

## Provider support

Gemini Developer API is the default. Vertex is explicit: `createGoogleAdkAgentsHandler({ useVertexai: true, project, location })`. The API key is not sent in Vertex mode.

`@google/adk` 2.1 has no LiteLLM adapter. A non-Gemini provider throws unless you pass `model` (an ADK model, or `(config) => model`).
