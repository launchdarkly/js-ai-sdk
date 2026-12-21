# `@launchdarkly/ai-claude-agents`

Anthropic Claude handler for `@launchdarkly/ai-server` using the **Claude Agent SDK** (`@anthropic-ai/claude-agent-sdk`). Runs an agentic query loop with native MCP tool support.

**`providesFor`:** `['Anthropic', 'agent']` — matches flag variations where `provider.name` is `"Anthropic"` and `meta.mode` is `"agent"`.

## Installation

```bash
yarn add @launchdarkly/ai-server @launchdarkly/ai-claude-agents @opentelemetry/api dotenv
```

Set `ANTHROPIC_API_KEY` in your environment (the Anthropic SDK reads it automatically).

## Usage

### With `config()`

```ts
import 'dotenv/config';
import { config, shutdown } from '@launchdarkly/ai-server';
import { createClaudeAgentsHandler } from '@launchdarkly/ai-claude-agents';

// Single handler
const result = await config({
  key: 'my-ai-config-flag',
  handler: createClaudeAgentsHandler(),
  toolHandlers: {
    search: async ({ query }) => { /* ... */ },
  },
}).invoke('What is feature flagging?', { kind: 'user', key: 'user-123' });

console.log(result.response);
await shutdown();
```

### Handler options

`createClaudeAgentsHandler(options?)` accepts:

| Option | Default | Description |
|---|---|---|
| `captureContent` | unset (follows `configure()`, which defaults to `true`) | Put prompts, model output, and tool arguments and results on the emitted spans. Pass `false` to keep this handler to metadata only. |
| `cwd` | `process.cwd()` | Working directory for the Claude Code process the Agent SDK starts. |
| `settingSources` | `[]` (none) | Which Claude Code settings sources to load: `'user'` (`~/.claude/settings.json`), `'project'` (`.claude/settings.json`, and `CLAUDE.md`), `'local'` (`.claude/settings.local.json`). |

These configure the host process, not the model, so only your application can set them. A flag's model parameters can't set or override either one. `claudeAgents()`, `claudeGraph()` and `toClaudeAgents()` take `cwd` and `settingSources` too, with the same defaults.

> **A run loads none of the host's Claude Code settings unless you opt in.** The Claude Agent SDK's own default loads the user, project and local settings of the machine it runs on, including their plugins, skills, hooks, permission rules and `CLAUDE.md`. This handler sends `settingSources: []` instead, so an agent runs from its LaunchDarkly config alone. To load host settings, name the sources:
>
> ```ts
> createClaudeAgentsHandler({ settingSources: ['user', 'project', 'local'] });
> ```
>
> The Agent SDK still reads the managed-settings policy tier (managed settings files and MDM) whatever you pass.

#### Migrating from a version that loaded host settings

Earlier versions left `settingSources` unset, so the Agent SDK loaded every settings source on the host. A run now loads none of them. Anything a deployment configured through those files stops applying, including:

- plugins, skills, hooks, permission rules and `CLAUDE.md`
- the `env` block, for example `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK` or `CLAUDE_CODE_USE_VERTEX`, and proxy variables
- `apiKeyHelper` and `model`

A deployment that reaches Bedrock, Vertex or a gateway through `~/.claude/settings.json` fails to authenticate after the upgrade. To fix it, either set those variables in the process environment, or load the source that holds them:

```ts
createClaudeAgentsHandler({ settingSources: ['user'] });
claudeAgents('my-ai-config-flag', input, context, { settingSources: ['user'] });
claudeGraph('support-graph', { settingSources: ['user'] });
toClaudeAgents(resolveGraph('support-graph', { context }), { context, settingSources: ['user'] });
```

Like `config()`, `claudeAgents` runs the [shadow requests](../client/README.md#shadow-requests) on the rule that served the call, and it accepts `skipShadows` and `shadowTimeoutSeconds`. It brings only this package's Anthropic agent handler, so a shadow on another provider or in messages mode runs only if you pass a `registry` with a handler for it, and is skipped otherwise.

### Output limit and thinking

- `max_tokens` in the config's model parameters sets the output-token limit for each model request. The Agent SDK has no option for it, so the handler sets `CLAUDE_CODE_MAX_OUTPUT_TOKENS` in the environment of the Claude Code process. Without `max_tokens`, Claude Code uses its own default. A `CLAUDE_CODE_MAX_OUTPUT_TOKENS` in the `env` of a Claude Code settings file, including `~/.claude.json`, wins over `max_tokens`.
- Thinking is off unless the config sets `thinking` or `max_thinking_tokens`. Models that reject disabled thinking, such as `claude-fable-5`, still use their own default. Claude Code lowers a thinking budget to one less than `max_tokens`, so when a config sets both, keep `max_tokens` above the budget.

#### Migrating from a version that used Claude Code's thinking default

Earlier versions passed no thinking setting when the config had none, so Claude Code chose one: adaptive thinking on models that support it, and a 31,999-token budget on others such as `claude-haiku-4-5`. A run now thinks only when its config asks. To keep thinking, set it in the config's model parameters, for example `{"thinking": {"type": "adaptive"}}`.

### Built-in tools

A run has no Claude Code built-in tools (`Read`, `Bash`, and the rest) unless its config attaches them. Attach one by mapping a tool key to its exported sentinel, such as `ClaudeRead` or `ClaudeBash`, in `toolHandlers`. Tools you define in the flag config are always available to the model through the handler's MCP server, whatever built-ins are attached.

### Convenience wrapper

```ts
import { claudeAgents } from '@launchdarkly/ai-claude-agents';

const result = await claudeAgents(
  'What is feature flagging?',
  { kind: 'user', key: 'user-123' },
  { key: 'my-ai-config-flag', variables: { topic: 'feature flagging' } },
);
```

### Agent graphs — `claudeGraph()`

Runs a LaunchDarkly agent graph with the Claude agent handler pre-bound. Equivalent to calling the base `graph()` with `handlers: [createClaudeAgentsHandler()]`. See the [core client docs](../client/README.md#graphkey-options) for the full `graph()` API.

```ts
import { claudeGraph } from '@launchdarkly/ai-claude-agents';

const result = await claudeGraph('support-graph', {}).invoke(
  'I was double charged',
  { kind: 'user', key: 'user-123' },
);
```

## Code-defined agents — `resolveClaudeAgentOptions()`

Keep your `query()` options in code, link the system prompt to an AI Config variation with `ldcli sync prompts link`, and pass the options through `resolveClaudeAgentOptions` to get runtime control over them. You keep calling `query()` yourself.

```ts
import { query } from '@anthropic-ai/claude-agent-sdk';
import { resolveClaudeAgentOptions } from '@launchdarkly/ai-claude-agents';

const options = await resolveClaudeAgentOptions(
  { systemPrompt: CODING_PROMPT, model: 'claude-haiku-4-5', allowedTools: ['Read', 'Grep'] },
  { key: 'coding-agent', context, linkedVariation: 'code' },
);
for await (const message of query({ prompt, options })) { /* ... */ }
```

- **The linked variation served, owned by code** (`_ldMeta.managedInCode` `true` or absent): a copy with your own content, unchanged.
- **The linked variation served, owned by LaunchDarkly** (`_ldMeta.managedInCode: false`, for example after `ldcli sync prompts detach`): LaunchDarkly's content on a copy, exactly as for another variation below, tracked under the linked variation. When it cannot run on your options, your own options, untracked.
- **Another variation served:** a copy with that variation's system prompt (appended to a `preset` system prompt instead of replacing it), model, the model parameters the handler forwards (merged over yours), and the variation's tool selection. An empty `tools` map selects none of your tools, as it gives a `config()` agent none, so each is disallowed and its calls denied, while `Skill` stays as described below; a variation with no `tools` keeps all of yours. A permission rule in `allowedTools`, such as `Bash(git status:*)`, is matched by its tool: it stays when the variation selects `Bash`, and an unselected tool is disallowed by its name. `allowedTools` only pre-approves a tool, so the copy also puts each of your tools the variation does not select (from `allowedTools` and a `tools` list) into `disallowedTools`, which removes it from what the model is offered, and filters `allowedTools`, and `tools` when you set it, to the selected ones. A variation key matches one of your MCP server tools by its short name (`search` for `mcp__files__search`) and is translated to the qualified name; when two of your servers define the same short name, only the qualified key matches, and the short key matches neither and is logged once. The tools of your in-process SDK MCP servers (`createSdkMcpServer`) are read from each server's own tool registry, without connecting to it, so a tool you never list is still matched and, when unselected, denied. That registry is a private field of `@modelcontextprotocol/sdk`, so the read is best-effort: if it is missing or has changed, or for any other server whose tool list the SDK can't see, a tool you don't list is matched when it is called, by its qualified name. A short key then matches it unless another of your servers has been seen with the same short name, in which case only the qualified key matches and the ambiguity is logged once. For such a server, `allowedTools` keeps each qualified `mcp__<server>__<tool>` entry you set whose short name is a selected key, and drops the rest. A key that is a built-in's own name, such as `Read`, selects the built-in only, even when one of your MCP tools has the same short name (`mcp__files__Read`): that tool is selected only by its qualified key, and the overlap is logged once. When your run may use skills, `Skill` is added to `tools` (also when you leave `tools` unset or use a preset), and is never disallowed or denied; `allowedTools` and `skills` are not changed for it. Your run may use skills when you set `skills` to `'all'` or a non-empty list, or list `Skill` in `allowedTools` or `tools`, and also when you leave `skills` unset and Claude Code can find skills itself: through the filesystem settings it loads (all of them when `settingSources` is unset) or through `plugins`. Skills are off only with `skills: []`, with `settingSources: []` and no plugins, or with a `tools` list that leaves out `Skill`. Your MCP servers are kept. When you leave `tools` unset or use a preset, Claude Code would offer its default built-in tools, so the copy sets `tools` to every tool key the variation selects (Claude Code ignores a name that is not one of its built-ins). The bundled Claude Code CLI (Agent SDK 0.3.220) removes a disallowed built-in or stdio MCP tool from the model's request, but not a tool of an in-process SDK MCP server (`createSdkMcpServer`): the model can still see such a tool. So the copy also adds a `PreToolUse` hook, after yours, that denies a call to any tool the variation does not select with the reason "This tool is not enabled for this configuration.", and the tool never runs. A denied call counts as finished at once, so it never keeps a run from ending at `maxTurns`. Your own hooks still run, and the copy never allows a call your hooks deny. A provider other than Anthropic or Bedrock returns your options unchanged.
- **Off, missing or unreachable:** your own options, untracked. The condition is logged once.

Your options are never changed. The copy's `hooks` gain LaunchDarkly's matchers after yours for each event. Each run, from `UserPromptSubmit` to `Stop`, is tracked as `config().invoke()` tracks one, with the variation's judges and shadows in the background. `chat` spans and token usage are read from the session transcript (`transcript_path`) at `Stop`, which is the Claude Code CLI's own format and not a documented contract. An older CLI writes the final response after `Stop`, so the run waits up to 5 seconds for it, then ends with the turns already read and logs that at debug level. A `shutdown()` during that wait waits at most 2 seconds and still ends the run as a success. If the next prompt arrives first, a final response written after it is counted on the earlier run only when the transcript's `parentUuid` links lead back to that run; anything else after the prompt belongs to the next run. Each shadow starts its own Claude Code process.

**Failures are reported as they happen.** A failed or cancelled run sends `$ld:ai:generation:error` and `$ld:ai:duration:total` at once, plus the token events for the turns it completed before it ended (none when there are none), and its `invoke_agent` span carries that usage and ends with status ERROR and an `error.type`:

- **An API error** ends the run through Claude Code's `StopFailure` hook, with its error category as `error.type`: `rate_limit`, `authentication_failed`, `overloaded`, `server_error`, and so on.
- **Reaching `maxTurns`** ends the run as `error_max_turns` once the tool calls of the last allowed turn have run. Claude Code fires no hook for it, so the SDK reads the turn count from the transcript.
- **An abort** through the `abortController` you pass in your options ends every open run of those options as `cancelled`. Without one, Claude Code aborts with no signal the SDK can see.
- **An interrupted run** (`query.interrupt()`) that you follow with another prompt on the same session ends as `cancelled` when that prompt arrives.
- **A tool call that fails** marks its `execute_tool` span ERROR with `error.type` `tool_error`; the run goes on.
- **A run that reports nothing more**, such as an interrupt with no next prompt, ends as `run_unfinished` when the options are released, after `runTimeoutSeconds` (default 600), on `shutdown()`, or when the process is about to exit with nothing left to do. The SDK first reads the turns the run completed from the transcript, waiting at most 2 seconds, so their tokens are tracked too, before `shutdown()` or the exit flushes the client.

## Agent Skills

`createClaudeAgentsHandler` doesn't give the model a variation's skills. `createClaudeAgentsSkillsHandler` does. It takes the same options, plus `skillsTempDir`.

```ts
import { config, LaunchDarklySkillStore, setSkillStore } from '@launchdarkly/ai-server';
import { createClaudeAgentsSkillsHandler } from '@launchdarkly/ai-claude-agents';

const store = new LaunchDarklySkillStore(process.env.LD_SDK_KEY!).start();
await store.waitForSkills({ timeoutSeconds: 10 });
setSkillStore(store);

const triage = config({
  key: 'triage-agent',
  handler: createClaudeAgentsSkillsHandler({ settingSources: [] }),
});
```

On every invoke and stream it:

1. Writes the variation's `skills` into a new directory under `skillsTempDir` (default: the OS temp directory), through the store you configured with `setSkillStore`. Pinned versions are honored.
2. Hands that directory to the Claude Agent SDK as a local plugin named `launchdarkly`, enables only those skills (`launchdarkly:<key>`), and turns on the `Skill` tool.
3. Removes the directory when the run ends, whether it succeeded, failed, or a stream was abandoned.

Each run has its own directory, so concurrent runs and different variations never share files, and nothing needs to watch for changes. Detaching a skill from a variation takes effect on the next run.

**A run whose skills can't be written doesn't start.** The handler throws before the model is called if no store is configured, the store hasn't received its first payload, a skill fails integrity verification, or a pinned version isn't in the store. The error names each skill. A variation with no skills runs exactly as it would with `createClaudeAgentsHandler`, and needs no store.

A `Skill` call shows up in traces as an `execute_tool Skill` span.

**Not covered yet:** `claudeAgents()`, `claudeGraph()` and `toClaudeAgents()` use the core handler, so a variation run through them doesn't get its skills.

## How It Works

- Uses the system prompt and conversation history defined in your LaunchDarkly flag config.
- Template placeholders (`{{variable}}`) in the prompt are substituted using `variables` before the call.
- If tools are defined in the flag config, the Claude Agent SDK handles all tool dispatch and the agentic loop automatically — no extra wiring needed.
- Emits an OTel span and LaunchDarkly telemetry for every call.
- For a Bedrock variation with a bare `anthropic.*` model id, the variation's `model.region` (`us`, `global`, ...) is added as a prefix, because Claude Code sends that id unchanged. Prefixed ids, ARNs and Anthropic-format names are sent as configured. The handler routes the `Anthropic` provider, so to serve a Bedrock variation wrap it: `createHandler(['Bedrock', 'agent'], createClaudeAgentsHandler())`.

## Environment Variables

| Variable | Description |
|---|---|
| `ANTHROPIC_API_KEY` | Anthropic API key (read automatically by the Anthropic SDK) |
| `LD_SDK_KEY` | LaunchDarkly server-side SDK key |
| `LD_SERVICE_NAME` | OTel `service.name` resource attribute (default: `nodejs-sdk`) |
| `LD_ENVIRONMENT` | `deployment.environment` attribute attached to telemetry |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP endpoint override (default: LaunchDarkly Observability backend) |
