# `@launchdarkly/ai-openai-agents`

OpenAI handler for `@launchdarkly/ai-server` using the **OpenAI Agents SDK** (`@openai/agents`). Delegates the full agentic loop — tool calls, retries, and orchestration — to the Agents SDK.

**`providesFor`:** `['OpenAI', 'agent']` — matches flag variations where `provider.name` is `"OpenAI"` and `meta.mode` is `"agent"`.

## Installation

```bash
yarn add @launchdarkly/ai-server @launchdarkly/ai-openai-agents dotenv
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
- **Another variation served** (an experiment arm, a guarded rollout's candidate): a copy with that variation's instructions (rendered with `variables` and `ldContext`), model, model settings (merged over yours) and tool selection. A variation's `tools` select your function tools by name and replace their description; a tool your agent does not define needs a `toolHandlers` entry. Name, handoffs, guardrails, output type and hosted tools stay yours. `max_turns` is a `Runner.run` option, so it is not applied. A provider other than OpenAI returns your agent unchanged.
- **Off, missing or unreachable:** your own agent, untracked. The condition is logged once.

Your agent is never changed. Each run of the copy, from `agent_start` to `agent_end` or a handoff away, is tracked as `config().invoke()` tracks one: one `runId`, `$ld:ai:*` events, an `invoke_agent` span with `chat` and `execute_tool` children, and the variation's judges and shadows in the background once the run succeeds. The Agents SDK reports no failed run to the agent, so a run that throws is ended as a failure when the copy is released, after `runTimeoutMs` (default 10 minutes), or on `shutdown()`. Your agent's listeners are copied onto the returned agent, ahead of the SDK's. A string model is resolved through the Agents SDK's default model provider; pass `modelProvider` when your `Runner` uses its own. With no model, your `Runner`'s model applies and turns get no `chat` span.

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
