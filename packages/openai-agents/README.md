# `@launchdarkly/ai-openai-agents`

OpenAI handler for `@launchdarkly/ai-server` using the **OpenAI Agents SDK** (`@openai/agents`). Delegates the full agentic loop — tool calls, retries, and orchestration — to the Agents SDK.

**`providesFor`:** `['OpenAI', 'agent']` — matches flag variations where `provider.name` is `"OpenAI"` and `meta.mode` is `"agent"`.

## Installation

```bash
yarn add @launchdarkly/ai-server @launchdarkly/ai-openai-agents @opentelemetry/api dotenv
```

Set `OPENAI_API_KEY` in your environment (the OpenAI SDK reads it automatically).

## Usage

### With `config()`

```ts
import 'dotenv/config';
import { config, shutdown } from '@launchdarkly/ai-server';
import { createOpenAIAgentsHandler } from '@launchdarkly/ai-openai-agents';

const result = await config({
  key: 'my-ai-config-flag',
  handler: createOpenAIAgentsHandler(),
  toolHandlers: {
    search: async ({ query }) => { /* ... */ },
  },
}).invoke('Summarize today\'s changelog', { kind: 'user', key: 'user-123' });

console.log(result.response);
await shutdown();
```

### Convenience wrapper

```ts
import { openaiAgents } from '@launchdarkly/ai-openai-agents';

const result = await openaiAgents(
  'Summarize today\'s changelog',
  { kind: 'user', key: 'user-123' },
  { key: 'my-ai-config-flag', variables: { topic: 'changelog' } },
);
```

Like `config()`, `openaiAgents` runs the [shadow requests](../client/README.md#shadow-requests) on the rule that served the call, and it accepts `skipShadows` and `shadowTimeoutSeconds`. It brings only this package's OpenAI agent handler, so a shadow on another provider or in messages mode runs only if you pass a `registry` with a handler for it, and is skipped otherwise.

### Code-defined agents — `resolveOpenAIAgent()`

Keep your agent in code, link its instructions to an AI Config variation with `ldcli sync prompts link`, and pass it through `resolveOpenAIAgent` to get runtime control over it. You keep running it with your own `Runner`.

```ts
import { Agent, run } from '@openai/agents';
import { resolveOpenAIAgent } from '@launchdarkly/ai-openai-agents';

const supportAgent = new Agent({ name: 'support', instructions: SUPPORT_PROMPT, model: 'gpt-4o', tools: [lookup] }); // unchanged
const agent = await resolveOpenAIAgent(supportAgent, { key: 'support-agent', context, linkedVariation: 'code' });
const result = await run(agent, question);
```

- **The linked variation served, owned by code** (`_ldMeta.managedInCode` `true` or absent): a copy with your agent's own content, unchanged.
- **The linked variation served, owned by LaunchDarkly** (`_ldMeta.managedInCode: false`, for example after `ldcli sync prompts detach`): LaunchDarkly's content on a copy, exactly as for another variation below, tracked under the linked variation. When it cannot run on your agent, your own agent, untracked.
- **Another variation served** (an experiment arm, a guarded rollout's candidate): a copy with that variation's instructions (rendered with `variables` and `ldContext`), model, model settings (merged over yours) and tool selection. A variation's `tools` select your function tools by name and replace their description; a tool your agent does not define needs a `toolHandlers` entry. An empty `tools` map selects none of them, as it gives a `config()` agent no tools; a variation with no `tools` keeps all of yours. Name, handoffs, guardrails, output type and hosted tools stay yours. `max_turns` is a `Runner.run` option, so it is not applied. A provider other than OpenAI returns your agent unchanged.
- **Off, missing or unreachable:** your own agent, untracked. The condition is logged once.

Your agent is never changed. Each run of the copy, from `agent_start` to `agent_end` or a handoff away, is tracked as `config().invoke()` tracks one: one `runId`, `$ld:ai:*` events, an `invoke_agent` span with `chat` and `execute_tool` children, and the variation's judges and shadows in the background once the run succeeds and your `Runner.run` call has returned (or, for a streamed run, its stream has completed), so they never start while the Runner is still working, such as after a handoff away. After a handoff away the copy has no output to judge, so its judges are skipped, and its shadows start when the call settles, even if it rejects. The wait lasts as long as the call does. A `Runner` from another copy of `@openai/agents` gives no return signal, so the copy's judges and shadows then start, best effort, when the call returns or when `runTimeoutSeconds` passes, whichever is sooner: they start once the copy gives the call's final output, and after a handoff away they wait for `runTimeoutSeconds`. Your agent's listeners are copied onto the returned agent, ahead of the SDK's. With no model on the agent, your `Runner`'s model applies and turns get no `chat` span.

**Every failure is reported as it happens.** A run that fails or is cancelled sends `$ld:ai:generation:error` and `$ld:ai:duration:total` at once, plus the token events for the tokens it spent before it ended (none when it spent none), and its `invoke_agent` span carries that usage and ends with status ERROR and an `error.type`:

- **A failed model call** ends the run with the error's class name, such as `RateLimitError`, `AuthenticationError` or `InternalServerError`, and `http.response.status_code` when the error carries one. Its `chat` span carries the same. With the Runner's default retry settings (no retries) every failed call is final. With `modelSettings.retry` set, each failed attempt's `chat` span is ERROR, and the run fails only when the Runner gives up; a retry that succeeds reports no error. The copy's model passes the provider's `getRetryAdvice` through, so retry policies see it as they would without LaunchDarkly.
- **A cancellation**, by the `signal` you pass to `run()` or by stopping to read a streamed run, ends the run with `error.type` `cancelled` and `launchdarkly.run.cancelled`, whether it happens during a model call or between turns.
- **A tool that throws** with no error function (`errorFunction: null`) ends the run as `ToolCallError`, and a timeout with `timeoutBehavior: 'raise_exception'` as `ToolTimeoutError`. A tool error that the Agents SDK's default error function, or a timeout, turns into a message for the model does not end the run, which goes on; its `execute_tool` span is ERROR with `error.type` `tool_error`. A custom `errorFunction`'s message cannot be told from a result, so that call is recorded as a success.
- **Everything else the Runner rejects with** ends the run with that error's class, from the run's Agents SDK agent span, which the Runner creates whether or not its tracing is enabled: `MaxTurnsExceededError`, `InputGuardrailTripwireTriggered` and `OutputGuardrailTripwireTriggered` (an output guardrail runs after the model's final answer, and its tripwire is a failure, not a success), `GuardrailExecutionError`, `ModelBehaviorError`, and the like. A run whose max turns an `errorHandlers.maxTurns` answers is a success. An agent with no model fails the same way, but the Runner's model is not wrapped, so a provider error is typed by the error's own name, which is `Error` for the OpenAI SDK's errors.
- **A run that reports nothing more**, such as one whose tool never returns, is ended as a failure with `error.type` `run_unfinished` when the copy is released, after `runTimeoutSeconds` (default 600), on `shutdown()`, or when the process is about to exit with nothing left to do. A run is never ended twice.

**A string model runs on your `Runner`'s model provider.** The copy's string model is resolved the way your `Runner` resolves an agent's model: through the provider of the `Runner` that runs it, so a `Runner` with its own provider (a proxy, Azure) serves the copy too, with nothing extra to pass:

```ts
import { OpenAIProvider, Runner } from '@openai/agents';

const runner = new Runner({ modelProvider: new OpenAIProvider({ baseURL: AZURE_URL, apiKey: AZURE_KEY }) });
const agent = await resolveOpenAIAgent(supportAgent, { key: 'support-agent', context, linkedVariation: 'code' });
const result = await runner.run(agent, question);
```

A `modelProvider` you pass to `resolveOpenAIAgent` takes precedence. Pass one only for a `Runner` from another copy of `@openai/agents`, which this package cannot see: its turns otherwise use the Agents SDK's default provider.

A string model keeps the settings the Runner applies by default to a model it resolves from a name, such as the GPT-5 reasoning effort and `verbosity: 'low'`, under your `Runner`'s and agent's own settings.

`toOpenAIAgents()` takes code agents too: `agents` maps a node key to its code agent and `linkedVariations` to its linked variation, with the same ownership rule. The graph's edges replace the agent's handoffs. For offline evaluations of a code agent, `createOpenAIAgentsHandler({ agent })` runs each row on a copy of it, with the same mapping.

## How It Works

- Uses the system prompt and tools defined in your LaunchDarkly flag config.
- Template placeholders (`{{variable}}`) in the prompt are substituted using `variables` before the call.
- The OpenAI Agents SDK manages the full agentic loop — tool dispatch, re-prompting, and termination — automatically.
- Emits an OTel span and LaunchDarkly telemetry for every call.

## Choosing Between `openai-agents` and `openai-messages`

| | `openai-agents` | `openai-messages` |
|---|---|---|
| Underlying SDK | `@openai/agents` | `openai` (Responses API) |
| Tool loop | Managed by Agents SDK | Executed and fed back manually |
| Complexity | Lower (SDK manages loop) | More explicit control |

## Environment Variables

| Variable | Description |
|---|---|
| `OPENAI_API_KEY` | OpenAI API key (read automatically by the OpenAI SDK) |
| `LD_SDK_KEY` | LaunchDarkly server-side SDK key |
| `LD_SERVICE_NAME` | OTel `service.name` resource attribute (default: `nodejs-sdk`) |
| `LD_ENVIRONMENT` | `deployment.environment` attribute attached to telemetry |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP endpoint override (default: LaunchDarkly Observability backend) |
