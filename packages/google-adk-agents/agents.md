# Agent Guide — `@launchdarkly/ai-google-adk-agents`

Wildcard agent handler (`providesFor = ['*', 'agent']`) for Google ADK. An exact provider handler still wins when both are registered.

Gemini Developer API is the default, even when `GOOGLE_GENAI_USE_VERTEXAI` / `GOOGLE_GENAI_USE_ENTERPRISE` is set: the default path hides those variables while it builds the model and its client (`developerApiGemini`). Vertex is opt-in (`useVertexai: true`) and requires project and location at factory time. Do not send `apiKey` in Vertex mode. On the default path, `outputFormat` with tools throws while the Vertex setting in the environment is on, where `GOOGLE_GENAI_USE_ENTERPRISE` wins when it is set at all and `GOOGLE_GENAI_USE_VERTEXAI` counts otherwise. It throws only for a Gemini 2 or later model (ADK's own `isGemini2OrAbove`); other models use ADK's fallback and run (`assertStructuredOutputFits`, mirroring ADK).

ADK's own spans (scope `gcp.vertex.agent`) are suppressed for every run (`adk-spans.ts`); tool handlers run with tracing restored. Usage: input = prompt + tool-use prompt tokens, output = candidates + thinking tokens, total = input + output (`readUsage` in `handler.ts` and `usageCounts` in `spans.ts` must stay in step). In a graph, the first transfer call of a node run decides the next node.

`@google/adk` 2.1 has no LiteLLM adapter. Non-Gemini providers throw unless `model` is injected. Python is the runtime that maps `provider/model` through ADK's own `LiteLlm`.

## File map

| File | Responsibility |
|---|---|
| `handler.ts` | Factory, session seeding, telemetry plugin, run and stream |
| `spans.ts` | `invoke_agent` / `chat {model}` / `execute_tool {name}` |
| `graph.ts` | `googleAdkGraph()` |
| `native-graph.ts` | `toAdkAgents()` |
| `adk-spans.ts` | Keeps ADK's own spans out of the trace |

`gen_ai.system` is `google_adk`. `gen_ai.provider.name` is the serving provider; Google, Gemini, and Vertex normalize to `gcp.gemini`. The handler imports only the span helpers the unit-test mock exports (see `vi.mock('../spans.js')` in `handler.test.ts`). Usage on the returned value is read from the event, not from that mock.
