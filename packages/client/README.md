# `@launchdarkly/ai-server` — Core Client

The core package for the LaunchDarkly AI SDK. It owns the LaunchDarkly client lifecycle, telemetry pipeline, all shared types, and the primary entry points that handler packages depend on.

All handler packages (`@launchdarkly/ai-*`) depend on this package.

> **Node.js users:** consider installing [`@launchdarkly/ai-node`](../ai-node/README.md) instead. It re-exports this package's full API and bundles `@launchdarkly/node-server-sdk` as a hard dependency, so no peer dependency setup is needed.

## Installation

### Without telemetry

```bash
npm install @launchdarkly/ai-server @opentelemetry/api dotenv
```

`@launchdarkly/node-server-sdk` is an optional peer dependency — include it for standard Node.js, or pass a pre-initialized client from another LD SDK (e.g. `@launchdarkly/vercel-server-sdk`) to `initClient(client)` for edge runtimes.

The SDK works fully without the OpenTelemetry packages — feature flags evaluate, handlers run, and LaunchDarkly AI events are tracked. Spans are created as no-ops. If you start `initClient()` without the OTel SDK packages installed, the SDK logs a single `console.warn` and continues normally.

### With telemetry (recommended for production)

To export traces to the LaunchDarkly Observability dashboard (or any OTLP-compatible backend), install [`@launchdarkly/ai-otel`](../ai-otel/README.md), which bundles the OTel SDK peer dependencies:

```bash
npm install @launchdarkly/ai-server @launchdarkly/ai-otel @opentelemetry/api dotenv
```

No code changes are required — `initClient()` detects the packages at runtime and sets up the tracer provider automatically.

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `LD_SDK_KEY` | Yes | LaunchDarkly server-side SDK key |
| `LD_BASE_URI` | No | Override the LaunchDarkly polling base URI (e.g. for staging). `LaunchDarklySkillStore` reads it too when given no URI option |
| `LD_STREAM_URI` | No | Override the streaming URI. `LaunchDarklySkillStore` reads it too when given no URI option |
| `LD_EVENTS_URI` | No | Override the events URI |
| `LD_SERVICE_NAME` | No | OTel `service.name` resource attribute (default: `nodejs-sdk`) |
| `LD_ENVIRONMENT` | No | `deployment.environment` resource attribute attached to telemetry |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | No | OTLP endpoint override (default: LaunchDarkly Observability backend) |
| `LD_PROJECT_KEY` | For evaluations | Project that holds the evaluations, datasets and tools (see [Evaluations from Code](#evaluations-from-code)) |
| `LD_API_TOKEN` | For evaluations | Management API access token used by the evaluations harness |
| `LD_API_BASE_URI` | No | Evaluations management API host override; separate from `LD_BASE_URI` |
| `LD_UI_BASE_URI` | No | Host for evaluation run links (default: `https://app.launchdarkly.com`) |

The SDK reads these from `process.env` and never loads a `.env` file itself. If you want `.env` loading, install `dotenv` (`npm install dotenv`) and add `import 'dotenv/config';` to your own entrypoint before importing the SDK, as the examples below do.

`initClient()` also sets the `launchdarkly.project_id` resource attribute to the resolved SDK key, not the project's ID.

The client uses **lazy initialization**: importing the package does not connect to LaunchDarkly. The singleton is created automatically on the first API call that needs it (`config().invoke()`, `graph().invoke()`, `resolveGraph()`, etc.), as long as `LD_SDK_KEY` is set in the environment.

Call `initClient()` explicitly when you want to:
- Pass SDK or telemetry options programmatically (overriding env vars)
- Initialize at startup before the first AI call (e.g. to avoid latency on the first request)
- Fail fast at boot if `LD_SDK_KEY` is missing

```ts
import { initClient, shutdown, waitForTelemetry, shutdownTelemetry } from '@launchdarkly/ai-server';

// Standard Node.js path — auto-discovers @launchdarkly/node-server-sdk.
// Returns the initialized LDClientInterface for further use if needed.
const client = await initClient({
  sdkKey: 'sdk-...',
  serviceName: 'my-service',
  environment: 'production',
});

// Or skip initClient() and let the first model/graph call initialize lazily.

// Edge / custom runtime path — pass an already-initialized client.
// @launchdarkly/node-server-sdk is NOT required in this case. The runtime must still
// provide Node's built-in modules (node:fs, node:path, node:os, node:crypto): the
// package root imports them for Agent Skills when it loads.
// import { init } from '@launchdarkly/vercel-server-sdk';
// const vercelClient = init(clientSideId, edgeConfigClient);
// await initClient(vercelClient);

// Flush telemetry, flush LD events, and close the client.
await shutdown();
```

| Export | Description |
|---|---|
| `initClient(options?)` | Auto-discover and initialize `@launchdarkly/node-server-sdk`. Optional — the first AI API call triggers lazy init when `LD_SDK_KEY` is set. Returns `Promise<LDClientInterface>`. |
| `initClient(client, options?)` | **BYOC overload** — accept a pre-initialized `LDClientInterface` (e.g. from `@launchdarkly/vercel-server-sdk` or any edge runtime). Skips SDK auto-discovery. |
| `getClient()` | Return the initialized `LDClientInterface`. Throws if `initClient` has not completed. |
| `shutdown()` | Flush all events and telemetry, then close the client. Also restores the `configure()` defaults. Call before process exit. |
| `configure({ options })` | Set process-wide behavior defaults (`SDKOptions`). See [Conversation content on spans](#conversation-content-on-spans-configure). |
| `waitForTelemetry()` | Wait for the OTel provider to be ready. Useful to avoid dropping early spans. |
| `shutdownTelemetry()` | Flush and stop the OTel exporter independently of the LD client, and release the OTel globals the SDK registered. |
| `inspectConfig(key, context)` | Read an AI Config variation without invoking the model. Never throws. Returns `{ enabled, config, meta }`. |

### Conversation content on spans: `configure`

Handler spans carry the conversation by default: prompts and system instructions, model output, tool definitions, tool arguments and results, and judge explanations. The AI Config variation itself also goes out, as `feature_flag.result.value` on each span's `feature_flag` event; with capture off, that attribute carries only the variation key, and is left out when there is no key. Model names, token counts, timings and tool names are written either way.

Turn the default off for the whole process with `configure`, once at startup, before the first AI call:

```ts
import { configure } from '@launchdarkly/ai-server';

configure({ options: { captureContent: false } });
```

`captureContent` is a default, not a ceiling. The first of these that is set wins for a run:

1. `captureContent` on a convenience wrapper (`openaiMessages`, `claudeAgents`, and the others).
2. `captureContent` on a handler factory (`createOpenAIMessagesHandler({ captureContent: false })`) or the `captureContent` option of `createHandler` (`createHandler(providesFor, fn, { captureContent: false })`).
3. The options from the latest accepted `configure`.
4. The built-in `true`.

Leaving the option out means unset, not `false`. A handler reads the default when it runs, so a handler built before `configure` still follows it, and `handler.captureContent` returns the value a run starting now would use. `configure` can replace its options until the first AI invocation (a handler call, or the start of a handler's stream). After that, identical options are accepted and different ones throw. `shutdown()` restores the built-in defaults. `initClient` does not take this option.

Migrating from an earlier version:

- The default used to be off. To keep content off spans, call `configure({ options: { captureContent: false } })` at startup.
- `createHandler` now returns a new function instead of adding `providesFor` to the one you pass in, so the function you passed no longer carries `providesFor`. Use the handler `createHandler` returns.

### `config(args)`

The primary entry point for AI config invocations. Accepts either a single handler or an array of handlers and routes to the correct one at invoke-time based on the flag variation's provider and mode.

```ts
import { config } from '@launchdarkly/ai-server';
import { createOpenAIMessagesHandler } from '@launchdarkly/ai-openai-messages';
import { createOpenAIAgentsHandler } from '@launchdarkly/ai-openai-agents';
import { createClaudeAgentsHandler } from '@launchdarkly/ai-claude-agents';

// Single handler — must match the flag variation's provider+mode, or throws.
const caller = config({
  key: 'my-ai-config-flag',
  handler: createOpenAIMessagesHandler(),
  toolHandlers: { myTool: myToolFn },      // optional: tool implementations
});

const result = await caller.invoke(
  'What is feature flagging?',
  { kind: 'user', key: 'user-123' },
  { userName: 'Alice' },                   // optional: template substitutions
);
console.log(result.response); // string
console.log(result.usage);    // { input, output, total }

// Multiple handlers — routing selects the match by provider + mode.
const router = config({
  key: 'my-ai-config-flag',
  toolHandlers: { search: searchFn },
  handler: [
    createOpenAIMessagesHandler(),        // providesFor: ['OpenAI', 'messages']
    createOpenAIAgentsHandler(),   // providesFor: ['OpenAI', 'agent']
    createClaudeAgentsHandler(),  // providesFor: ['Anthropic', 'agent']
  ],
});

const result2 = await router.invoke('Summarize this document', { kind: 'user', key: 'user-123' });
console.log(result2.judgeResults); // judge evaluation results when skipJudges is false (default)
console.log(result2.trackData);    // run ID, config key, model name, etc.

// Multi-turn conversation — pass prior turns as history (4th arg after variables).
const history = [
  { role: 'user', content: 'What is feature flagging?' },
  { role: 'assistant', content: 'Feature flagging is a technique for safely releasing features...' },
];
const result3 = await caller.invoke('Can you give me an example?', { kind: 'user', key: 'user-123' }, undefined, history);

await shutdown();
```

**Failed and cancelled calls.** Each call sends `$ld:ai:duration:total` once, then `$ld:ai:generation:success` or `$ld:ai:generation:error` once. A call your app cancels is a failure: an abort the handler raises (an `AbortError`, or the OpenAI or Anthropic SDK's `APIUserAbortError`), or a `stream()` you stop reading before its `done` event, by `break`, `return()`, or a throw in the loop body. A cancelled call's handler root span ends with status ERROR, `error.type` `cancelled` and `launchdarkly.run.cancelled: true`. Every other failure's root span carries `error.type`, the error's class name, and `http.response.status_code` when the error has one. Tokens a call spent before it failed or was cancelled were billed, so it also sends `$ld:ai:tokens:total`, `$ld:ai:tokens:input` and `$ld:ai:tokens:output` once for them, and the root span carries the same usage: a stream that reported usage and then errored, or an agent run whose first model turn succeeded and whose second failed. A call that fails before any model turn reports usage sends no token events. Agent graph nodes follow the same rules under each node's own run id, both in `graph()` and in the framework-native runners, and a failed or cancelled graph run sends `$ld:ai:graph:duration:total` and `$ld:ai:graph:invocation_failure` once, with `error.type` on the `launchdarkly.graph` span. A handler you call directly, outside `config()`, also ends the spans of a stream you abandon with status ERROR, `error.type` `cancelled` and `launchdarkly.run.cancelled: true`, but sends no events.

**Judges see the tool calls.** A judge attached to the config is shown, in `{{message_history}}`, the user input, then the tools the config offered and every call the handler made to them, then the response, then the format instructions. That lets a rubric grade how the answer was reached, not only the text. Only the config's own tools are listed, not the rest of a registry, and a `NativeTool` is left out because the provider runs it where the SDK cannot see it. A config with no tools gets the history it had before. With `skipJudges: true`, each `JudgeTask` carries `userInput` and the rendered `trajectory`, so `runJudge` shows a deferred judge the same history. In a graph, each node's judge sees that node's calls; a `graphJudge` sees none, because it grades the answer of the whole run.

### `graph(key, options)`

Runs a multi-agent workflow defined in a LaunchDarkly agent graph flag. The SDK uses a **model-driven router**: it starts at the root node, presents outgoing edges as handoff choices to the model, and follows whichever edge the model selects — threading both the original user request and the previous node's response into each subsequent node. The loop terminates when the model produces a final answer, a leaf is reached, a cycle is detected, or the step cap is hit.

Each node runs through the same tracked path as `config().invoke()`, so every node emits its own telemetry and judges, tagged with the graph key. Graph-level `$ld:ai:graph:*` events wrap the full run. A failed or cancelled run, including a `stream()` you stop reading before its `done` event, sends `$ld:ai:graph:duration:total` and then `$ld:ai:graph:invocation_failure` once, and its `launchdarkly.graph` span ends with status ERROR and `error.type` (`cancelled` for a cancellation). A node that failed or was cancelled sends its own `$ld:ai:generation:error` and the tokens it spent, and nodes that already finished keep their success.

```ts
import { graph, shutdown } from '@launchdarkly/ai-server';
import { createClaudeAgentsHandler } from '@launchdarkly/ai-claude-agents';

const g = graph('support-graph', {
  handlers: [createClaudeAgentsHandler()], // pass multiple for mixed-provider graphs
  toolHandlers: { search: searchFn },
});

const result = await g.invoke(
  'I was double charged',
  { kind: 'user', key: 'user-123' },
  { account_tier: 'pro' },   // optional variables
);

console.log(result.response); // final output
console.log(result.usage);    // aggregate { input, output, total }

// Stream tokens while traversing the same graph path (node boundaries included):
for await (const event of g.stream('I was double charged', { kind: 'user', key: 'user-123' })) {
  if (event.type === 'chunk') process.stdout.write(event.text);
  if (event.type === 'done') console.log('\n', event.usage);
}

await shutdown();
```

Routing is by each node config's `provider.name` + `meta.mode`, so a single graph can mix providers when you pass multiple handlers. Provider packages also export a single-provider convenience (e.g. `claudeGraph`, `openaiGraph`, `langchainGraph`) that pre-binds their handler.

`graph(...).stream()` yields `GraphStreamEvent` values (`node_start`, `chunk` with `nodeKey`, `node_done`, `handoff`, final `done`) while keeping the same handoff / path / graph-level telemetry as `invoke()`. Handlers without `.stream` fall back to a single chunk per node, matching `config().stream()`.

A node's own judges are reported on its `node_done` event as `judgeResults`, which is omitted when none of them produced a result. `done.judgeResults` holds only the graph-level judge (`graphJudge`), so to collect every score, read each `node_done`.

`resolveGraph(key, options)` returns a `GraphDefinition` without executing it. It still requires `context` at resolution time (it has no deferred `.invoke()`). The definition carries `.enabled` so you can branch on a disabled graph before traversing. `graph(...).invoke()` / `.stream()` throw if the graph is disabled.

### `Registry` / `globalRegistry` / `compose`

A `Registry` bundles handlers and tool implementations that can be shared across `config()`, `graph()`, and `resolveGraph()` calls. Pass it as `options.registry`; local `handler`/`toolHandlers` always take precedence.

```ts
import { Registry, globalRegistry, compose, config } from '@launchdarkly/ai-server';
import { createClaudeAgentsHandler } from '@launchdarkly/ai-claude-agents';

// Build a reusable registry
const myRegistry = new Registry({
  handlers: [createClaudeAgentsHandler()],
  tools: { myTool: myToolFn },
});

// Or register incrementally
myRegistry.register({ tools: { anotherTool: anotherFn } });

// Use globalRegistry as a process-wide default
globalRegistry.register({ handlers: [createClaudeAgentsHandler()] });

// Combine two registries — b wins over a on conflict, neither is mutated
const combined = compose(myRegistry, anotherRegistry);

const router = config({ key: 'my-flag', registry: myRegistry });
```

### `inspectConfig(key, context)`

Reads an AI Config flag variation **without invoking any AI provider**. Use this for health checks, logging, feature-gate probes, or any situation where you need to know whether a config is enabled or what model it points to — without spending API quota.

```ts
import { inspectConfig } from '@launchdarkly/ai-server';

const result = await inspectConfig('my-ai-config-flag', { kind: 'user', key: 'user-123' });

if (!result.enabled) {
  console.log('Flag is off — skipping AI call');
} else {
  console.log(result.config?.model?.name); // e.g. 'claude-opus-4-5'
  console.log(result.meta?.variationKey);
}
```

**Guarantees:**
- Never throws — returns `{ enabled: false, config: null, meta: null }` on any error (network failure, bad key, schema mismatch, etc.)
- Does not emit LD telemetry events
- Does not call any AI provider
- Lazily initializes the LD client (same as all other entry points)

| Return field | Type | Description |
|---|---|---|
| `enabled` | `boolean` | Whether the flag variation is active |
| `config` | `AiConfigRep \| null` | The parsed AI config, or `null` when disabled or invalid |
| `meta` | `VariationMeta \| null` | Variation metadata (key, version, mode), or `null` when unreachable |

---

### Agent Skills

> **Requires `@launchdarkly/ai-server` 1.0.0 or later** (or `@launchdarkly/ai-node` 1.0.0 or later). Earlier versions do not include Agent Skills in core.

Import every name in this section from `@launchdarkly/ai-server` (or `@launchdarkly/ai-node` if you install `@launchdarkly/ai-node`).

Agent Skills are versioned `SKILL.md` documents managed in LaunchDarkly and attached to AI Config variations by reference. This package tells you which skills a config references, retrieves their content, and writes them to `<root>/<key>/SKILL.md`, where agent runtimes such as the Claude Agent SDK discover them.

**Everything below goes through a `SkillStore`.** None is configured by default, so the accessors throw an actionable error until you set one. Use `InMemorySkillStore` for local development, tests, and bring-your-own-content, and `LaunchDarklySkillStore` to receive content from LaunchDarkly — see [Receiving skills from LaunchDarkly](#receiving-skills-from-launchdarkly).

```ts
import { createHash } from 'node:crypto';
import {
  allSkills,
  getSkill,
  getSkillResult,
  getSkills,
  InMemorySkillStore,
  setSkillStore,
  skillRefs,
  writeSkills,
} from '@launchdarkly/ai-server';

// A store serves wire-shaped raw objects. `contentHash` is sha256, lowercase
// hex, over the verbatim UTF-8 bytes of `content`. Content that does not hash
// to it is withheld.
const content = '---\nname: PDF Extraction\n---\nExtract text from PDFs.\n';
const store = new InMemorySkillStore();
store.put({
  key: 'pdf-extraction',
  version: 2,
  content,
  contentHash: createHash('sha256').update(Buffer.from(content, 'utf-8')).digest('hex'),
});

// Configure it. This is independent of initClient: it can run before or after
// the client is initialized, on any runtime. A later call replaces the store;
// a nullish argument is ignored. shutdown() clears it.
setSkillStore(store);

// Which skills does a resolved config reference? A pure projection — no I/O,
// and it works before any client exists.
const refs = skillRefs({
  model: { name: 'claude-opus-4-5' },
  provider: { name: 'Anthropic' },
  instructions: 'Summarize the attached document.',
  skills: [{ key: 'pdf-extraction', version: 2 }],
}); // [{ key: 'pdf-extraction', version: 2 }]

// In real use the config comes from LaunchDarkly. inspectConfig answers
// `config: null` when the config could not be resolved, and skillRefs throws a
// TypeError for it rather than returning [], which writeSkills would read as
// "prune every skill it manages". Check first to handle it without the throw:
// const info = await inspectConfig('doc-agent', { kind: 'user', key: 'user-123' });
// if (!info.config) return; // unresolved: leave the skills on disk as they are
// const refs = skillRefs(info.config);

// Retrieve content. Every skill is hash-verified before you see it.
// `Skill.content` is a Uint8Array of the verified verbatim bytes; the SDK never
// interprets them.
const newest = await getSkill('pdf-extraction'); // newest available
const pinned = await getSkill('pdf-extraction', { version: 2 }); // exact version, or null
const batch = await getSkills(refs); // input order; misses omitted
// `getSkill` returns null for four different reasons. To tell them apart (for
// example, to fail closed on suspected tampering), ask for the outcome instead.
const outcome = await getSkillResult('pdf-extraction', { version: 2 });
if (outcome.reason === 'integrity_failure') throw new Error(outcome.detail ?? 'withheld');
const everything = await allSkills();
const text = new TextDecoder().decode(newest?.content); // if you want a string

// Materialize onto disk at <root>/<key>/SKILL.md. Only the leaf directory is
// created, so `.claude` must already exist.
const report = await writeSkills(refs, '.claude/skills');
if (!report.ok) {
  for (const action of report.errors) {
    console.error(`skill ${action.key}: ${action.error}`);
  }
}
```

`writeSkills` is a **reconcile**, not a copy. It records what it wrote in `<root>/.launchdarkly-skills.json` and overwrites or deletes **only** paths that manifest lists under a matching key. A file you placed yourself is reported as an error and left alone. Revocation is pruning: a skill absent from the resolved set is removed on the next run.

**One exception: byte-identical files are adopted.** A file at a managed path whose bytes already equal the resolved content is recorded in the manifest and reported `skipped_current` instead of refused. This lets a reconcile that crashed after writing a skill file, but before writing the manifest, recover on the next run. A file whose bytes differ, or that cannot be read, is still refused and left untouched.

```ts
// Everything the store holds, materialized at boot.
const report = await writeSkills('*', '.claude/skills', {
  prune: true,          // default — remove formerly-managed skills no longer resolved
  timeout: 10,          // seconds, not milliseconds
  onUnavailable: 'keep', // 'keep' reports a failed retrieval; 'raise' throws
});
```

**Know what `'*'` asks for.** It writes the **whole project library**, which puts every skill's `description` into the agent's context, including skills no AI Config references and skills belonging to other teams. `writeSkills(skillRefs(config), root)`, as in the first example, writes only what the resolved variation asked for. At boot that is safe, because `skillRefs` throws for a config that could not be resolved. Under `watchSkills`, use `configSkills` instead: a list from `skillRefs` is fixed, so the watcher never sees the config change (see [Following an AI Config](#following-an-ai-config-configskills)).

| Export | Description |
|---|---|
| `setSkillStore(store)` | Set the `SkillStore` the accessors, `writeSkills`, and `watchSkills` read from. Applies on every call; a nullish argument never clears the configured store, and `shutdown()` does. Throws `TypeError` for anything else without `getObject` and `allObjects` methods. Replacing a store does not close the old one, and a running watcher keeps the store it started with. Not an `initClient` option. |
| `skillRefs(config)` | Project a config's `skills` array into typed `SkillReference[]`. Pure — no client, no store, no telemetry. `[]` when the field is absent. Throws `TypeError` when `config` is not an object, `null` and `undefined` included, since that is what `inspectConfig` answers for a config it could not resolve, and when the field is present but malformed (including `null`, or one bad entry). Either way `writeSkills` never receives an empty or partial list that would prune skills the config still references. `parseAiConfig` does not check `skills`, so a malformed field never fails `config().invoke()` or other core calls. |
| `getSkill(key, { version? })` | One verified skill. Omit `version` for the newest available. Resolves to `null` when the skill is unavailable; throws only when no store is configured. |
| `getSkillResult(key, { version? })` | The same retrieval, reporting **why**: resolves to `{ skill, reason, detail }`, where `reason` is `ok` / `absent` / `integrity_failure` / `store_unavailable` / `wrong_version`. Throws only when no store is configured. See [fail closed on tampering](#fail-closed-on-tampering-getskillresult). |
| `getSkills(refs)` | Batch form. Accepts `SkillReference` values and bare key strings (string = latest). Results follow input order; missing or unverifiable entries are omitted, and a warning logs how many failed verification. |
| `allSkills()` | Every verified skill the store holds, newest version per key. |
| `writeSkills(skills, root, options?)` | Materialize to `<root>/<key>/SKILL.md`. Accepts `Skill` / `SkillReference` / key strings, the literal `'*'`, or a `SkillSource`, which it reads once. Returns a `ReconcileReport`. Throws for a caller error (an unusable `root`, a bare string other than `'*'`), distinct from the per-skill `error` actions in the report. A source that throws, rejects, or answers anything but an array of references and key strings is reported like an unavailable store: one run-level `error`, and nothing on disk changes. |
| `InMemorySkillStore` | An in-memory `SkillStore` for local development and testing: `put(raw)`, `getObject(kind, key, version?)`, `allObjects(kind)`, `addListener(kind, fn)`, `removeListener(kind, fn)`. Holds several versions of a key: `getObject` answers a pin with exactly that version and an omitted version with the newest. `addListener` throws for any kind but `'skill'`. |
| `LaunchDarklySkillStore(sdkKey, options?)` | The delivery transport: a `SkillStore` fed by LaunchDarkly over the SDK-facing FDv2 channel. `start()`, `waitForSkills({ timeoutSeconds })`, `isInitialized()`, `close()`, `diagnostics`, `failed`, `addListener` / `removeListener`. `close()` is **final** — `start()` throws afterwards. Options (`LaunchDarklySkillStoreOptions`): `mode` (`'stream'` default, or `'poll'`), `baseUri`, `streamUri`, `pollIntervalSeconds`, `readTimeoutSeconds`, `initialBackoffSeconds`, `maxBackoffSeconds` (all in seconds, each positive and finite, with `initialBackoffSeconds` no greater than `maxBackoffSeconds`; the constructor throws otherwise). **Server-side only.** See [Receiving skills from LaunchDarkly](#receiving-skills-from-launchdarkly). |
| `watchSkills(skills, root, options?)` | `writeSkills` plus a re-reconcile on every delivery change, and, for a `SkillSource`, on every change to one of its `configKeys`. Which changes in LaunchDarkly reach disk depends on the form of `skills`; see [Which changes reach disk](#which-changes-reach-disk). Resolves to `{ report, watcher }`; `await watcher.close()` when done. Options (`WatchSkillsOptions`): everything `writeSkills` takes, plus `debounceMs` (milliseconds, default `SKILLS_DEFAULT_DEBOUNCE_MS`) and `onReconcile`. One watcher per root. |
| `SkillWatcher` | Returned by `watchSkills`: `reconciles` (re-reconciles completed, excluding the initial one), `notify()` (schedules a reconcile through the same debounce as a change; call it from your own listener), `close()` (idempotent; detaches from the store and the base client, and awaits any reconcile in flight). |
| `configSkills(key, context)` | A `SkillSource` for the skills AI Config `key` pins for `context`, following that config. Each read evaluates the config afresh. See [Following an AI Config](#following-an-ai-config-configskills). |
| `createSkillSource({ refs, configKeys })` / `SkillSource` | Build a frozen source by hand: `refs` is a function returning the current references (or a promise of them), and `configKeys` (default `[]`) names the AI Configs whose changes make a watcher read it again. Throws `TypeError` for a `refs` that is not a function, or a `configKeys` that is a bare string or holds anything but non-empty strings. |
| `StoreDiagnostics` | What the transport has seen: `payloadsTransferred`, `skillObjectsReceived`, `objectsIgnored`, `objectsRevoked` (keys removed by a `delete-object` or dropped by a full transfer; a version bump or a tombstone for an unknown key does not count), `payloadsIgnored`, `hashlessObjects`, `connectionFailures`, `lastError`. |
| `SKILLS_DEFAULT_BASE_URI` / `SKILLS_DEFAULT_STREAM_URI` | `'https://sdk.launchdarkly.com'` and `'https://stream.launchdarkly.com'`, the default hosts for `GET /sdk/poll` and `GET /sdk/stream`. |
| `SKILLS_DEFAULT_DEBOUNCE_MS` | `500` — the `watchSkills` coalescing window in milliseconds. |
| `createSkill(init)` / `createSkillReference(init)` | Build frozen `Skill` / `SkillReference` values. Use `createSkill` to hand `writeSkills` content you already have. |
| `createSkillOutcome(init)` | Build a frozen `SkillOutcome`, for tests or for wrapping your own retrieval in the same shape. |
| `SKILL_FILENAME` | `'SKILL.md'`. |
| `MANIFEST_FILENAME` | `'.launchdarkly-skills.json'` — add this to your `.gitignore` if you do not commit materialized skills. |
| `MANIFEST_VERSION` | `1`. |

Two internal constants are **not** exported:

- `MAX_SKILL_CONTENT_BYTES` (10 MiB) is a local backstop above which content is withheld. The platform enforces its own, lower limit before delivery, so do not pre-flight against this one. When it withholds content, the `over_size_cap` reason string names the bound.
- `SKILL_OBJECT_KIND` (`'skill'`) is the kind this SDK passes to a store. A store adapter maps whatever its transport calls a skill onto it; it is not the wire contract.

`ReconcileReport` exposes `actions`, `ok` (true when no action is an `error`), and `errors` (the error actions, in order). Each `ReconcileAction` has `key`, `action` (`written` | `updated` | `skipped_current` | `removed` | `error`), and nullable `version` / `path` / `error`. A failure that belongs to the whole run, such as a corrupt manifest, has the **empty string** as its `key`.

**Security posture.** `writeSkills` fails closed:

- skill keys are re-validated locally, and content is hash-verified again immediately before writing;
- writes go to a temp file in the target's own directory, then an atomic rename, at mode `0644`;
- symlinked roots, directories, and targets are refused, as is a target that is not a regular file (a FIFO, a device node);
- a corrupt manifest suppresses every destructive action.

Node exposes no `renameat`/`unlinkat`/`openat`, so how well a directory swap is defended depends on the platform:

- **On Linux, the swap window is closed.** The managed root is opened once (`O_RDONLY|O_DIRECTORY|O_NOFOLLOW`) and held for the whole reconcile, and every child (each `<root>/<key>/`, `SKILL.md`, temp file, and the manifest) is addressed as `/proc/self/fd/<fd>/<name>`. The kernel resolves that to the inode the descriptor holds, so renaming the root or replacing it with a symlink after validation cannot redirect a write or a delete.
- **On macOS and Windows, the window is narrowed but not closed.** `/dev/fd/<fd>/<name>` does not resolve, so each step is preceded by a per-component `lstat` — a check-then-use race that an attacker with **write permission on the managed root, or on any of its ancestor directories**, can win to redirect a write or delete outside the root. Windows also has no reparse-point checks (`GetFileAttributesW` / `FILE_FLAG_OPEN_REPARSE_POINT`) in this release and is not a tested platform.

On macOS and Windows, write permission on the managed root **and its ancestors** is therefore *the* security boundary. Keep them writable only by the identity running the reconcile — see [privilege separation](#privilege-separation-the-agent-must-not-be-able-to-rewrite-its-own-skills). For a root of `.claude/skills` the parent is `.claude`, which an agent identity often owns.

**Some valid keys cannot be directory names.** Each key becomes one directory name, so `writeSkills` rejects, as a per-skill `error` action, a key over 255 bytes and the 22 Windows reserved device names (`con`, `prn`, `aux`, `nul`, `com1`–`com9`, `lpt1`–`lpt9`). The check runs on every platform. The key stays valid everywhere else: an AI Config referencing `aux` still parses, and its other skills still materialize. The 255-byte limit is per path component, so `<root>/<key>/SKILL.md` can still exceed Windows' 260-character `MAX_PATH`; keep the root short.

**Skill content is opaque to the SDK.** `Skill.content` is a `Uint8Array` of the exact bytes that were hashed, and the SDK never parses or decodes it. There is no frontmatter accessor or YAML dependency; decode and parse the bytes yourself with a parser you trust.

**A skill can carry tools.** `Skill.tools` is the frozen, ordered list of tool definitions the skill version pins (the same shape as a variation's `config.tools`), empty when it has none. When the client resolves an AI Config whose variation attaches skills, and a skill store is configured, it offers each skill's tools after the variation's own `config.tools`, in the variation's `skills` order, so every handler and native graph adapter sees them and `toolHandlers` is scoped to them like any other config tool. An exact duplicate two skills share is offered once, with no warning. If a variation and a skill share a tool key, even with an identical definition, or two skills define one differently (the server rejects both at save, so only older data can), the earlier definition (the variation's first) is offered and a warning is logged. A malformed tool (a `tools` that is not an array, or an entry with no string `name` or no object `parameters`) is dropped with a warning naming the skill and the tool; the skill itself is still returned. Limits: tools are not covered by `contentHash`, which hashes only the markdown, and `writeSkills` writes no tools to disk or to the manifest, since a tool on disk is not callable without a handler. A handler called directly with a config you built yourself gets only that config's `tools`. The same merged `tools` appear on each node's `config` from `resolveGraph()` (`getNode(key).config.tools`), which is how the native graph adapters offer them; `inspectConfig` returns only the variation's own tools, and judges, evaluation judges and shadow variations are offered no skill tools.

**No LaunchDarkly telemetry is emitted for skills.** Signals go through an internal no-op emitter, and no LD context is involved. The exception is `configSkills`: calling it sends one `$ld:ai:sdk:usage` event, and each read of its source is a real `variation` evaluation, which records an evaluation event in the base SDK just as `inspectConfig` does.

#### Receiving skills from LaunchDarkly

`InMemorySkillStore` is for tests and bring-your-own-content. In production, skill content arrives through `LaunchDarklySkillStore`, which uses LaunchDarkly's SDK-facing FDv2 delivery channel (the `GET /sdk/poll` and `GET /sdk/stream` endpoints the base SDK's FDv2 data source uses), authenticated with the environment's server-side SDK key.

```ts
import { LaunchDarklySkillStore, setSkillStore, watchSkills } from '@launchdarkly/ai-server';

const store = new LaunchDarklySkillStore(process.env.LD_SDK_KEY!).start();
if (!(await store.waitForSkills({ timeoutSeconds: 10 }))) {
  // No payload arrived. Reconciling now would find an empty store; see below.
  console.warn(`skill delivery has not answered yet: ${store.failed ?? 'still waiting'}`);
}
setSkillStore(store);

// Materialize now, and re-materialize whenever delivery changes. The report is
// the initial reconcile's; `onReconcile` sees the delivery-triggered ones.
const { report, watcher } = await watchSkills('*', '.claude/skills', {
  debounceMs: 500, // the default: how long a burst of changes waits before one reconcile runs
  onReconcile: (next) => {
    if (!next.ok) for (const action of next.errors) console.error(`skill ${action.key}: ${action.error}`);
  },
});
try {
  // ...
} finally {
  await watcher.close();
  await store.close();
}
```

**A reconcile that runs before delivery answers does not prune.** A store still waiting for its first payload looks the same as an environment with no skills, and `writeSkills('*')` would otherwise treat that as every skill revoked and delete the files from a previous run. `LaunchDarklySkillStore` reports readiness through the optional `isInitialized()`; until it is true, a reconcile reports the retrieval unavailable (`report.ok` is `false`, and the error names the remedy) and leaves the disk alone. A store without `isInitialized()`, such as `InMemorySkillStore`, is treated as initialized.

**`watchSkills` is one watcher per root.** It registers the store's change listener, runs `writeSkills` once, and returns that report with a `SkillWatcher`.

- The store must implement the optional `addListener`; otherwise `watchSkills` throws rather than degrading to a one-shot reconcile.
- Delivery changes are coalesced over `debounceMs` (default `SKILLS_DEFAULT_DEBOUNCE_MS`, 500 ms), so a payload of forty objects runs one reconcile, not forty. `onReconcile` receives each of those reports, never the initial one.
- The watcher exposes `reconciles` (re-reconciles completed), `notify()` (schedules a reconcile through the same debounce), and `close()`, which detaches and awaits any reconcile in flight.
- Do not point two watchers at one root, or call `writeSkills` on a watched root yourself: two interleaved reconciles of one root lose manifest entries.
- `debounceMs` is in **milliseconds**, while `timeout` in the same options is in **seconds**, as are every `LaunchDarklySkillStore` time option and `waitForSkills`' `timeoutSeconds`. The debounce is the one millisecond value in the skills API.

**`waitForSkills` orders boot against the first payload.** It takes `{ timeoutSeconds }` (default 10 seconds), like the base SDK's `waitForInitialization`, and rejects a bare number. It resolves `true` once a payload is committed, or a `304` confirms the held payload is current. It resolves `false` on timeout, or immediately once the store is closed or delivery stops for good on a fatal status (for example, an unauthorized key), including for waits already pending, so a boot gated on it does not proceed on a dead store. Read `failed` to tell a store that gave up from one that timed out; closing a store yourself leaves `failed` as `null`.

**`close()` is final.** `start()` throws on a closed store rather than opening a second connection. A closed store still answers from the content it received, so construct a new store only if you need delivery again.

**`addListener` observes skill changes only.** Only `'skill'` objects are dispatched, so registering under any other kind throws rather than silently never firing. `removeListener` accepts any kind, so detaching on close can be unconditional. `watchSkills` is the intended consumer of both.

**A 422 means this connection will never be assigned a skill payload, and delivery stops.** Every request declares the payload it wants (`kinds=agent-skill`), and LaunchDarkly answers HTTP 422 when it will not serve one.

- **Causes:** a view-scoped SDK key, which cannot be assigned a skill payload (use a key that is not view-scoped), or Agent Skills delivery not being enabled for your account (contact LaunchDarkly support).
- **What the store does:** retrying cannot help, so it gives up. `failed` carries the reason, `lastError` is set, and `waitForSkills` resolves `false` immediately instead of at your timeout. The 422 does not count toward `connectionFailures`, which tracks recoverable failures only.
- **Not the empty case:** an environment with zero skills is served an empty payload that commits normally.
- **Recovery:** once the cause is fixed, call `start()` on the same store. Only `close()` is final: a restart clears `failed`, starts `connectionFailures` and the backoff over, and held content stays readable throughout. Restarting the process also works.

**A response over the transport's memory bound also stops delivery.** The store holds at most 64 Mi characters from one poll body or one streamed event, far above any real payload. Past that, nothing from the response is applied, and it is accounted like a 422: `failed` and `lastError` are set, `connectionFailures` does not move, and the store keeps serving what it already held. The payload's size belongs to the environment, not the connection, so a retry would download it again only to be refused the same way. Recovery is the same as for a 422: once the payload is back under the bound, call `start()` on the same store, or restart the process.

**Nothing above the store changes.** The accessors, integrity verification, and `writeSkills` see raw objects through the `SkillStore` interface and cannot tell which store produced them.

**Server-side only.** Skills are for server-side agent runtimes and skill content is customer-confidential. A mobile key (`mob-…`) or a client-side environment ID throws from the constructor.

**The SDK key goes only where you pointed it.** `baseUri` and `streamUri` must be `https://` (plain `http://` is allowed only to a loopback host, for a local test double). Redirects are never followed, so a 3xx stops delivery instead of forwarding the key to the `Location` host.

**Polling and streaming have separate hosts.** By default `/sdk/poll` goes to `https://sdk.launchdarkly.com` and `/sdk/stream` to `https://stream.launchdarkly.com`. Pass `baseUri` alone to use one host for both, or `streamUri` as well to set them independently. With neither option, the store reads `LD_BASE_URI` and `LD_STREAM_URI` in their place, once, when it is constructed, the same variables `initClient()` reads. So a process pointed at a staging or private instance by its environment gets its skills from there too. `LD_BASE_URI` alone moves both endpoints, as `baseUri` alone does. That differs from `initClient()`, where flag streaming stays on its default host unless `LD_STREAM_URI` is set.

**Streaming is the default, and it is what makes revocation fast.** A `delete-object` reaches a live stream in seconds; with `mode: 'poll'` it arrives within one `pollIntervalSeconds` (default 30). With `watchSkills('*', …)`, a revoked skill's `SKILL.md` leaves the disk without a restart. With a fixed list such as `skillRefs(config)` it does not: a requested skill the store no longer holds stays in the requested set as an `error` action and is not pruned, and a fixed list never re-reads the config, so a config moving to a new version or dropping a skill is not seen either. Use `configSkills` for a config-scoped watcher; see [Which changes reach disk](#which-changes-reach-disk). During an outage the store keeps serving its last content, and `writeSkills`' default `onUnavailable: 'keep'` leaves managed files alone, so an outage does not read as "everything was revoked".

**Without the watcher, the revocation bound is process lifetime.** If you call `writeSkills` once at boot and never run `watchSkills`, a skill revoked after boot stays on disk, and in the agent's context, until the process reconciles again. To pull a skill immediately, restart or re-run `writeSkills`. Neither recalls content an agent has already read into a conversation.

**One network timeout, and its default depends on the mode.** `readTimeoutSeconds` bounds every step of a request, connecting included. In `mode: 'poll'` it bounds the whole request (default 10 seconds); in `mode: 'stream'` it bounds each wait for the next bytes (default 300 seconds, well beyond LaunchDarkly's heartbeat interval). A stream that goes quiet past it, or dies mid-body, reconnects. Every retry delay, including one requested with `Retry-After`, is capped at `maxBackoffSeconds` (default 30). Both backoff options must be positive and finite, and `initialBackoffSeconds` (default 1) may not exceed `maxBackoffSeconds`: with no failure bound, they are the only limit on how fast a failing connection is retried. The delay grows on every reconnect, including a server-initiated recycle, and starts over at `initialBackoffSeconds` only after a stream has stayed open for 60 seconds, or a poll has completed. Recoverable failures are retried for the life of the store, so during an outage `failed` stays `null`, `connectionFailures` keeps counting, and `waitForSkills` runs to its timeout; only a fatal status stops delivery.

**The connection carries only skills.** Every request declares the skill payload, so flag and segment objects do not arrive on it. Any other object kind is skipped, not rejected, and counted in `diagnostics.objectsIgnored`; a nonzero count means the payload has a kind this version does not recognise, not that something failed.

> **Beta caveats, worth knowing before you deploy.** Payload signing does not exist on this channel yet, so delivery is TLS-only and the content hash establishes self-consistency, not origin authenticity. The SDK-facing FDv2 endpoints are available to every account. An account without Agent Skills access receives no skill content rather than an error status. An HTTP 403 is reported as a fatal error explaining what to check. `ld-relay` does not speak the FDv2 endpoints, so relay-only deployments cannot receive skills.

**If every skill comes back empty, check `diagnostics.hashlessObjects`.** Objects without a `contentHash` are withheld, so a nonzero count means skills are being withheld, not that the environment has none. The count is cumulative, not the current size of the withheld set. The store logs an error per hashless object, plus a summary when its contents become wholly hashless or the withheld set changes (not repeated for an unchanged re-delivery). There is no fallback that skips verification.

#### Following an AI Config: `configSkills`

`watchSkills(configSkills(key, context), root)` keeps `root` in step with the skills one AI Config pins for one context. It is the form to use for config-scoped materialization under the watcher.

```ts
import { configSkills, LaunchDarklySkillStore, initClient, setSkillStore, watchSkills } from '@launchdarkly/ai-server';

await initClient(); // a base LaunchDarkly client: the watcher hears config changes from it
const store = new LaunchDarklySkillStore(process.env.LD_SDK_KEY!).start();
await store.waitForSkills({ timeoutSeconds: 10 });
setSkillStore(store);

const { report, watcher } = await watchSkills(
  configSkills('support-agent', { kind: 'user', key: 'user-123' }),
  '.claude/skills',
);
```

The watcher subscribes to the base client's `update:support-agent` event before the initial reconcile. On that event, and on every skill-store change, it evaluates the config again and reconciles against the answer. The config and the skill content arrive on separate connections, in no fixed order, and both orders converge: a new version that is not in the store yet reports `error` and leaves the old file in place until it arrives, then replaces it. The old version is overwritten, never pruned first.

**A read that fails changes nothing on disk.** No initialized AI client (`configSkills` never initializes one), a `variation` that throws or returns its default, a value that is not an AI Config, and an enabled config with a malformed `skills` field are all failed reads. Under `onUnavailable: 'keep'` the report carries one run-level `error` (empty key) and `ok` is `false`; under `'raise'` it throws. Only an answer from LaunchDarkly empties the set: a disabled variation, or an enabled config with no `skills`, reads as `[]`, and its skills leave disk.

**Each read is a real evaluation.** It calls `variation(key, context, null)` on the base client, which records an evaluation event, as `inspectConfig` does. Under a watcher that is once per reconcile, and the debounce bounds it.

**`watchSkills` throws if nothing would report a config change.** With a non-empty `configKeys`, it throws when no AI client is initialized, when the client has no `on` method (a client passed to `initClient` that implements only `variation`), and when `isOffline()` is true. A watcher that never hears about config changes looks exactly like one whose config never changed. To follow a config some other way, pass a source with an empty `configKeys` and call `watcher.notify()` from your own listener.

**Daemon mode is not detected.** A base client with `useLdd: true` evaluates from a persistent store with no data source, so it has `on` and is not offline, but it never reports a change. A watcher on such a client follows skill-store changes only.

**Several configs, or your own resolution, take a hand-built source.**

```ts
import { createSkillSource } from '@launchdarkly/ai-server';

const source = createSkillSource({
  refs: async () => resolveMySkills(), // an array of SkillReference values and key strings
  configKeys: ['planner-agent', 'writer-agent'],
});
```

`refs` must throw or reject when it cannot answer, rather than return `[]`: an empty answer prunes every managed skill. Any answer that is not an array of references and valid key strings, including one valid entry beside a malformed one, is a failed read. `writeSkills`' `timeout` bounds the read: `timeout: 0` never calls `refs`, and a promise still pending at the deadline is abandoned (it cannot be cancelled) and its result discarded, so a source with side effects must tolerate a result nobody reads. A synchronous `refs` cannot be interrupted.

#### Which changes reach disk

The form of `skills` decides which changes in LaunchDarkly a watcher ever writes:

| Change in LaunchDarkly | `'*'` | fixed list | `SkillSource` |
| --- | --- | --- | --- |
| A skill is deleted (possible only once nothing pins it) | pruned | stays on disk, reported `error` on every run | already pruned, when the config stopped referencing it |
| A config moves `pdf-extraction` v2 → v3 | unaffected: `'*'` already follows the newest version | v2 stays on disk, reported `error`; v3 is never written | v3 replaces v2 |
| A config stops referencing a skill | unaffected: `'*'` asks for the whole library | stays on disk | pruned |

A fixed list, `skillRefs(config)` included, is for a set that does not change for the life of the process.

#### Observability: integrity failures are logged for your SIEM

Integrity verification covers the markdown `content` only. A skill's `tools` have no hash in this release: they are protected by the transport (TLS), not by a hash you can check on disk, and bad tool data drops only that tool, with a warning and no integrity record.

A skill that fails integrity verification is **withheld**: the accessor returns `null`, `writeSkills` reports an `error` action, and no unverified byte reaches your agent. Each failure also writes one machine-parseable line to `console.error`:

```text
[LaunchDarkly] ld.skills.integrity_failure {"action":"withheld","event":"ld.skills.integrity_failure","expected_hash":"5f2b...","language":"typescript","observed_hash":"9c14...","reason":"content hash mismatch","reason_code":"hash_mismatch","skill_key":"pdf-extraction","version":2}
```

The line is a `[LaunchDarkly] ` prefix, the event name, a space, and one JSON object. To ingest it, match `ld.skills.integrity_failure` and parse from the first `{`.

**The record is written regardless of telemetry configuration.** It is not sampled, batched, or dependent on a LaunchDarkly connection. If you send LaunchDarkly nothing, this record is your complete detection surface for tampered or malformed skill content.

**Changes to `ld.skills.integrity_failure` are always announced.** The event name and its fields are public API like every name in this section: a rename or removal is a breaking change with a changelog entry, so check the changelog before upgrading if you alert on this record.

| Field | Always present | Value |
|---|---|---|
| `event` | yes | `ld.skills.integrity_failure`. |
| `action` | yes | `withheld` — the content was not returned or written to disk. |
| `skill_key` | yes | The skill key **requested**, or `<invalid-key>` when the key itself failed validation. |
| `reason_code` | yes | A stable token from the vocabulary below. Alert on this, not on `reason`. |
| `reason` | yes | Human-readable detail, including byte counts. Wording may change between releases. |
| `language` | yes | `typescript`. The Python SDK emits the same record with `python`. |
| `served_key` | no | Only on `key_mismatch`: the key the store answered under, redacted like `skill_key`. |
| `served_version` | no | Only on `version_mismatch`: the version the store answered with, as an integer, or `<invalid-version>`. Never on the same record as `served_key`. |
| `version` | no | The delivered version, or on `version_mismatch` the version **requested**. Always an integer. Omitted when not an integer >= 1, and on `key_mismatch`. |
| `expected_hash` | no | The delivered `contentHash`, or `<not-a-sha256-digest>` when it was not 64 lowercase hex characters. Omitted when the failure happened before any hash was read. |
| `observed_hash` | no | The sha256 this SDK computed. Omitted when the failure happened before hashing. |

Optional fields are **omitted, never null**, so an absent `observed_hash` means no hash was computed. The record never contains skill content, filesystem paths, or credentials; the key and expected hash are shape-checked and replaced with the placeholders above when malformed, so a hostile store cannot use the log line to exfiltrate a skill body.

| `reason_code` | What happened |
|---|---|
| `not_an_object` | The store served something that is not an object. |
| `invalid_key` | The key does not match `^[a-z0-9][a-z0-9-]*$` within 256 characters. |
| `invalid_version` | The version is not an integer >= 1. |
| `missing_content` | `content` is absent or not a string. |
| `missing_content_hash` | `contentHash` is absent or not a string. |
| `not_utf8` | The content has no UTF-8 encoding (a lone surrogate), so there are no bytes LaunchDarkly could have hashed. |
| `over_size_cap` | The content exceeds the internal `MAX_SKILL_CONTENT_BYTES` cap, whatever it hashes to. The reason string names the bound. |
| `hash_mismatch` | The content does not hash to the delivered `contentHash`. |
| `key_mismatch` | The store answered under a different key than requested. Adds `served_key`; records **no** `AgentControl Skill Integrity Failure` signal. |
| `version_mismatch` | The store answered a version pin with a different version. Adds `served_version` (`version` is the one requested); records **no** `AgentControl Skill Integrity Failure` signal. Reported to callers as `wrong_version`. |

These ten tokens are the whole vocabulary. The Python SDK emits the same ten for the same conditions, with identical JSON key order, so one parser and one alert rule cover both.

**Page on `hash_mismatch`.** It means content and its declared digest disagree, a possible sign of **active tampering** in transit, in a cache, or in whatever backs your `SkillStore`. Most other codes indicate a malformed store, a bad deployment, or a truncated response. If all your content comes from LaunchDarkly, `over_size_cap` and `not_utf8` should never occur and are worth alerting on too.

**`key_mismatch` and `version_mismatch` skip the product signal.** Both are detected after verification passes, and the usual cause is a bug in a custom `SkillStore` adapter (a stale cache entry, a colliding key, a wrong index lookup) rather than tampering, so neither inflates LaunchDarkly's integrity counter. Both still write this record, so a rule on `ld.skills.integrity_failure` catches them. Neither is reachable through `LaunchDarklySkillStore`, so if it is your only store, treat them like `hash_mismatch`; behind a custom adapter, suspect the adapter first.

`getSkill` returns `null` for a `version_mismatch` like any other failure, so this record is the only place it is visible unless you use `getSkillResult`, which reports it as the `wrong_version` outcome (below).

#### Fail closed on tampering: `getSkillResult`

The log record is for operators; `getSkillResult` is for your application. It runs the same retrieval and verification as `getSkill`, but reports which of five outcomes happened instead of collapsing them all to `null`.

```ts
import { getSkillResult } from '@launchdarkly/ai-server';

const outcome = await getSkillResult('pdf-extraction', { version: 2 });

switch (outcome.reason) {
  case 'ok':
    return outcome.skill; // non-null exactly here
  case 'integrity_failure':
    // Content and its declared digest disagreed, or the store answered under a
    // different key than requested. Treat skill delivery as tampered with.
    console.error(`refusing to start: ${outcome.detail}`);
    process.exit(1);
  case 'absent':
    // Nobody configured this skill, or it was revoked. Ordinary; carry on.
    return null;
  case 'wrong_version':
    // The store answered the pin with a *different* version. This also writes
    // an `ld.skills.integrity_failure` record for your SIEM.
    return null;
  case 'store_unavailable':
    // The store could not answer. An outage, not a revocation — retry or run
    // degraded.
    return null;
}
```

| `reason` | `skill` | What happened |
|---|---|---|
| `ok` | the skill | Retrieved and verified. |
| `absent` | `null` | The store holds nothing under that key: not configured, not yet delivered, or revoked. |
| `integrity_failure` | `null` | Content was delivered and did not verify, or the store answered under a different key (`reason_code: key_mismatch`), so it was withheld. **The one to fail closed on.** |
| `store_unavailable` | `null` | The store threw. Nothing was retrieved, so nothing is known either way. An outage, not a deletion. |
| `wrong_version` | `null` | A version was pinned and the store answered with a different one, so the answer was withheld. Also logged, as `reason_code: version_mismatch`. |

`detail` is human-readable and safe to log or show an operator: it names the key, the requested and held versions, and the failure category, never skill content or a filesystem path. It is `null` for `ok`. Branch on `reason`, not `detail`.

**`getSkill` is unchanged.** It still resolves to `null` for all four failures and rejects only when no store is configured. Both accessors run the same lookup and verification; `getSkillResult` adds no second log record or signal, so switching to it does not double-count anything.

`getSkills` and `allSkills` have no outcome-reporting form: they omit entries they could not return. Use `getSkillResult` per key when you need the reason.

#### Privilege separation: the agent must not be able to rewrite its own skills

**Run `writeSkills` as a different identity than the agent.** Reconcile as one user, run the agent as another. The reconcile sets modes explicitly rather than from the process umask: skill files and the manifest at `0644` (applied to the open file handle, so it cannot be redirected), per-skill `<root>/<key>/` directories at `0755` (keeping a setgid bit inherited from a setgid root, so a shared group still propagates), and never the execute bit. Those modes only protect anything if the two identities differ.

**What to verify, as the identity that will run the agent.** The SDK cannot check this for you (see below), so make it a deployment step. The agent's identity must have no write access to:

- the managed root itself,
- the per-skill directories `<root>/<key>/` and the files `<root>/<key>/SKILL.md`,
- the manifest at `<root>/.launchdarkly-skills.json`,
- **the root's parent, and every ancestor directory above it.** Write access there lets the root be renamed aside and replaced with a symlink, redirecting the agent's own skill lookups to a directory the agent controls, and on macOS and Windows the reconcile's writes and deletes as well. In the layout `<app>/.claude/skills` the parent is `.claude`, which an agent identity is likely to own.

```bash
# Run as the agent's user. Every line should print DENIED.
root=.claude/skills
targets="$root $root/.launchdarkly-skills.json $root/*/ $root/*/SKILL.md"

# Every ancestor of the root, up to /: write access to any of them is enough to
# swap the root itself for a symlink.
ancestor=$(dirname "$(cd "$(dirname "$root")" && pwd)/$(basename "$root")")
while :; do
  targets="$targets $ancestor"
  [ "$ancestor" = / ] && break
  ancestor=$(dirname "$ancestor")
done

for target in $targets; do
  [ -e "$target" ] || continue
  if [ -w "$target" ]; then echo "WRITABLE — fix this: $target"; else echo "DENIED: $target"; fi
done
```

The managed root's own mode is **yours, not the SDK's**: `writeSkills` creates only that leaf directory, with the process umask, because you chose the path. `chown reconcile-user:agent-group` and `chmod 0755` on the root is what makes the rest of the tree's modes meaningful, and it is what denies the macOS and Windows race described under *Security posture*.

**Why this is the mitigation that matters.** A `SKILL.md` is agent *instructions*: an agent that can write its skills directory can rewrite its own instructions, and an agent handling untrusted input may be induced to. The manifest is more sensitive still, because it tells the next reconcile which paths the SDK owns and may delete; editing it can keep a revoked skill or aim the SDK's delete at something else. `writeSkills` re-validates every manifest entry as untrusted input, but an agent that cannot edit it at all is the stronger position.

Ancestors matter for the same reason. An identity that can rename a directory above the root can substitute the whole tree, with no race involved, and the agent then loads skills it wrote itself. Descriptor pinning inside `writeSkills` cannot prevent that, because the substituted tree is what the agent reads.

**The SDK does not report whether the root is writable.** It knows only its own identity, which just wrote there. It cannot know which identity will run the agent, so any check would answer the wrong question and look like reassurance where caution is needed.

---

### Evaluations from Code

> **Requires `@launchdarkly/ai-server` 1.0.0 or later** (or `@launchdarkly/ai-node` 1.0.0 or later). Earlier versions do not include Evaluations from Code in core.

Import every name in this section from `@launchdarkly/ai-server` (or `@launchdarkly/ai-node` if you install `@launchdarkly/ai-node`).

An evaluation from code runs a dataset through your own code and reports the results to LaunchDarkly. One `run()` call:

1. reconciles a **stable evaluation** by `key` (`@launchdarkly/ai-server` 1.2.0 or later) on `…/offline-evaluations`, then creates a new run;
2. **generates**: calls your handler once per dataset row;
3. **evaluates**: scores each generated output against your criteria, LaunchDarkly AI Judges and local scorer functions, if you pass any;
4. waits for LaunchDarkly to account for every row, and returns the outcome.

Reuse the same `key` across CI runs so trends and history stay attached to one evaluation. Keys must match `^[a-z0-9][a-z0-9._-]*$` and be at most 128 characters (checked before any network I/O). On first use the SDK GETs by key and POSTs create with `key` + `name` on a miss; every reuse PATCHes the full desired config snapshot in place — without rewriting `name`, so a renamed evaluation keeps its display name — and the server no-ops when nothing changed (never PUT). A 429, a 5xx, a timeout or a network error on the PATCH is retried, up to 3 times. Each `run()` still starts a new run.

Results reach LaunchDarkly only as SDK events. LaunchDarkly rules on each row and on the run. The SDK reports the scores and returns LaunchDarkly's verdict; it never computes one itself.

Each row is also exported as one trace on the tracer provider `initClient()` registered: a `launchdarkly.dataset_row` root with the generation, its tool calls and each criterion's `evaluate` span beneath it, all sharing the row's `gen_ai.conversation.id`. A provider handler traces its own call; for a plain function the runner writes the `chat` and `execute_tool` spans. By default the transcript is sent: prompts, the row input, model output, tool arguments and results, judge prompts and completions, and judge explanations are written on the spans, the evaluation spans included. Setting `captureContent: false` on a handler removes them for that handler's calls, on the evaluation spans too, and `configure({ options: { captureContent: false } })` removes them for every handler that does not say otherwise. A plain function has no handler flag, so its runner-written spans follow the `configure()` default. The result events never carry the transcript. The row root's `gen_ai.operation.name` is `invoke_workflow`, so a failed row reads as a failed run even when every span under it succeeded. Each criterion's score is a `gen_ai.evaluation.result` event on its `evaluate` span, with `launchdarkly.evaluation.score.min` `0` and `launchdarkly.evaluation.score.max` `1`.

```ts
import { createOpenAIMessagesHandler } from '@launchdarkly/ai-openai-messages';
import { initEvaluations } from '@launchdarkly/ai-server';

// Reads LD_PROJECT_KEY, LD_API_TOKEN and LD_SDK_KEY unless you pass them.
const evals = initEvaluations({ projectKey: 'my-project' });

const result = await evals.run({
  key: 'support-qa', // stable identity across CI; SDK reconciles via offline-evaluations
  dataset: 'support-golden', // the key of a dataset in LaunchDarkly
  handler: createOpenAIMessagesHandler(),
  generation: {
    provider: 'OpenAI',
    model: 'gpt-4o',
    mode: 'completion',
    messages: [
      { role: 'system', content: 'You are a support agent.' },
      { role: 'user', content: '{{input}}' },
    ],
  },
});

console.log(result.url, result.summary);
process.exit(result.passed ? 0 : 1);
```

`initEvaluations()` performs no network I/O. It throws straight away when the project key, the API access token or the SDK key is missing. The SDK key can be left out only when a client is already initialized with `initClient(client)`, because without one no result could ever reach LaunchDarkly.

| Option | Environment variable | Description |
|---|---|---|
| `projectKey` | `LD_PROJECT_KEY` | Project that holds the evaluations, datasets and tools |
| `apiKey` | `LD_API_TOKEN` | Management API access token |
| `sdkKey` | `LD_SDK_KEY` | SDK key for the client that sends result events. Ignored, with a warning, when a client is already initialized |
| `apiBaseUri` | `LD_API_BASE_URI` | Management API host (default `https://app.launchdarkly.com`). Separate from `LD_BASE_URI`, which points at event delivery |
| `uiBaseUri` | `LD_UI_BASE_URI` | Host for the run link in the result (default `https://app.launchdarkly.com`). Set it for a non-production instance, or its links point at production |
| `logEvents` | — | Log each result event with its `emittedAt` and `eventId` through `console.info` (default `false`) |
| `transport` | — | Replaces the `fetch`-based management API transport, for tests |

#### Choosing a mode and handlers

`generation.mode` is required and has no default:

- `'completion'` when the prompt is a list of `messages` and the handler sends one request to a chat or messages API;
- `'agent'` when the prompt is one `instructions` block and an agent framework runs the model, such as OpenAI Agents, Claude Agents or LangChain agents.

When you are not sure, use the mode the AI Config has in LaunchDarkly. The prompt must be the field the mode reads; the harness never turns `instructions` into `messages` or the reverse.

Pass `handler` for one handler, or `handlers` for several. Each config in the run, generation and every judge, picks its handler from this pool by provider and mode, using the same rule as `config()`: a handler that names the provider wins over a `'*'` handler, and the mode must match exactly. So one pool can hold an OpenAI handler for generation and an Anthropic handler for a judge. Every handler must declare `providesFor`, so build it with a provider package's factory or with `createHandler`. To evaluate application code that does not read the config, wrap it:

```ts
import { createHandler } from '@launchdarkly/ai-server';

const handler = createHandler(['OpenAI', 'messages'], async (_config, input) => ({
  output: await myApp.answer(input ?? ''),
}));
```

A handler is called once per row as `handler(config, input, toolHandlers, variables)` and is never retried, because a retry could repeat tool side effects. A handler that throws, or returns something other than an object, marks its row `ERROR`; the other rows still run. Rows run `concurrency` at a time (default 10).

#### Starting from an AI Config

Pass `aiConfig` instead of a full `generation` to evaluate a variation you already have. Its model, provider, parameters, prompt and output format become the defaults, read from the latest version of the variation. `generation` can then override single fields; `parameters` merge key by key. The AI Config supplies the mode, so `generation.mode` is not allowed here.

```ts
await evals.run({
  key: 'support-qa',
  dataset: 'support-golden',
  handler: createOpenAIMessagesHandler(),
  aiConfig: { key: 'support-agent', variation: 'candidate' },
  generation: { parameters: { temperature: 0.2 } },
});
```

The variation's tools and judges are the defaults too. If it lists tools, pass `tools` with an implementation for each, or `tools: []` to run without them. Its judges become criteria with default thresholds unless you pass `criteria`; `criteria: []` runs without them.

#### Datasets in code

Pass an array of rows as `dataset` instead of a dataset key. Each row has a non-empty `input`, and optionally `expectedOutput`, `variables` and `metadata`. A row's index is its position in the array.

```ts
await evals.run({
  key: 'support-qa',
  dataset: [
    { input: 'How do I reset my password?', expectedOutput: 'Use the reset link.' },
    { input: 'Where is order {{order_id}}?', variables: { order_id: 'A-17' } },
  ],
  handler: createOpenAIMessagesHandler(),
  generation: { provider: 'OpenAI', model: 'gpt-4o', mode: 'completion', messages: [{ role: 'user', content: '{{input}}' }] },
});
```

Rows are uploaded to the run before any row generates, in batches of up to 500. They are uploaded as written, and `{{…}}` placeholders render the same way as in a stored dataset. A malformed row, or a `variables` or `metadata` value that is not plain JSON (`NaN`, `Infinity`, a `Date`, a `Map`), fails the run before anything is created. If an upload fails, the run is cancelled and `run()` throws.

Your handler receives each row's rendered input, plus its variables with `input` and `expected_output` added.

#### Tools

Pass `tools` as an array of `EvalTool`. Construct one to define a tool in code, or `await evals.tools.get()` to read one from your project's AI library, which pins its version then. One array can hold both kinds.

```ts
import { EvalTool } from '@launchdarkly/ai-server';

const searchDocs = await evals.tools.get('search_docs', { implementation: searchDocsImpl });

const lookupOrder = new EvalTool(
  'lookup_order',
  async ({ order_id }: { order_id: string }) => `order ${order_id} shipped`,
  { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  'Look up an order by id',
);

await evals.run({ /* … */ tools: [searchDocs, lookupOrder] });
```

The handler receives the same `{ key: implementation }` map either way. The array is checked before any request: a blank or uppercase key, a key listed twice (compared without case), a schema that is not a plain JSON object, or an implementation that is not a function each throw. A tool implementation that throws or rejects does not fail the row: the model gets `Error: <Type>: <message>` as the tool result. A `NativeTool` works only as a library tool, because the provider supplies its schema.

#### Scoring with judges and scorers

Pass `criteria` to score every generated row. A `Judge` refers to an AI Judge config that already exists in your project; the SDK creates and ships no judges. A `Scorer` wraps a local function.

```ts
import { createClaudeMessagesHandler } from '@launchdarkly/ai-claude-messages';
import { Judge, Scorer } from '@launchdarkly/ai-server';

await evals.run({
  key: 'support-qa',
  dataset: 'support-golden',
  // The judge is served by Anthropic, so the pool has a handler for it too.
  handlers: [createOpenAIMessagesHandler(), createClaudeMessagesHandler()],
  generation: { provider: 'OpenAI', model: 'gpt-4o', mode: 'completion', messages: [{ role: 'user', content: '{{input}}' }] },
  criteria: [
    new Judge('accuracy-judge', { threshold: 0.8 }),
    new Scorer('mentions-policy', (_row, output) => (String(output).includes('refund policy') ? 1 : 0)),
  ],
});
```

| | `Judge` | `Scorer` |
|---|---|---|
| `threshold`: score a row must reach | default `0.5` | default `1.0` |
| `passRateThreshold`: share of rows that must pass | default `0.95` | default `0.95` |
| Direction | Set on the judge's AI Config in LaunchDarkly | `successDirection`, default `'higher_is_better'`. Use `'lower_is_better'` for a scorer that counts something unwanted |
| Other | `groundTruthContext`: what to grade against, when it is not the row's expected output | `fn(row, output)` may be async and must return a number from 0 to 1. Booleans are not accepted: return `1` or `0` |

Thresholds must be finite numbers from 0 to 1. A run where only 95% of rows pass can still pass under the default `passRateThreshold`. To require every row to pass, as releases before the default did, set `passRateThreshold: 1.0` on every criterion. Errored rows count against the pass rate, so the run then fails unless every row passes every criterion. Judge keys and scorer names must be unique within a run, compared without case.

Judges are resolved through flag delivery once per run, before anything is created. A judge that does not exist or is turned off, a judge no handler in the pool can run, or a judge whose prompt does not match its handler's mode fails the run straight away, with every such judge named in one error. After that, a failure is recorded against its row instead of thrown: an unparseable judge reply, a score that is not a number from 0 to 1, or a judge or scorer that throws each becomes an `ERROR` result. A row whose generation failed is not scored.

A judge never gets tools. Its config is passed to the handler unrendered, so the handler's own template pass is the only one, and a `{{…}}` in generated output stays literal. A judge rubric can use these variables, in addition to the row's own:

| Variable | Value |
|---|---|
| `{{input}}` | The rendered row input |
| `{{response_to_evaluate}}` | The generated output |
| `{{expected_output}}` | The row's expected output, or `""` |
| `{{ground_truth_context}}` | The judge's `groundTruthContext` rendered against the row, else the expected output, else `""` |
| `{{message_history}}` | The row input, the tool calls the row made, the output, then the `{ "score", "reasoning" }` format instructions |
| `{{formatting_instructions}}` | The format instructions on their own |

`{{message_history}}` is built the same way as for online judges, so a rubric reads the same conversation in a production sample and in a dataset replay. When the row had tools, it lists them and each call in order:

```
Tools available: lookup_order, issue_refund
Tool calls made while producing the response, in order:
1. lookup_order
   arguments: {"order_id":"A-17"}
   result: order A-17 shipped
2. issue_refund
   arguments: {"amount":19.99,"order_id":"A-17"}
   error: refund window closed
```

At most 50 calls per row are listed, and each argument list or result is cut at 2000 characters. Calls past the limit still run and are counted. A `NativeTool` runs inside the provider, so it is not listed.

#### Link the run to GitHub

> **Requires `@launchdarkly/ai-server` 1.3.0 or later** (or `@launchdarkly/ai-node` 1.1.0 or later). Earlier versions do not record the GitHub source of a run.

In GitHub Actions, `run()` records the repository, commit and pull request the run came from, so a run in LaunchDarkly can be traced back to the change that produced it. It reads `GITHUB_REPOSITORY`, `GITHUB_SHA`, and the pull request number from `GITHUB_REF` (`refs/pull/<n>/merge`) or from `pull_request.number` in the event payload at `GITHUB_EVENT_PATH`. A run with any of these is recorded with source `github`. Nothing else about the run changes.

Pass `github` to set the fields yourself. A field set here overrides the detected value, and outside GitHub Actions only the fields set here are sent. Pass `github: false` to turn detection off and record an ordinary API run.

```typescript
await evals.run({
  /* … */
  github: { repository: 'acme/support-bot', commitSha: '3f2a9c1', pullRequestNumber: 42 },
});
```

`repository` is `owner/name` (at most 200 characters), `commitSha` a lowercase hex SHA of 7 to 64 characters, and `pullRequestNumber` an integer from 1 to 2147483647. A value you pass that breaks these rules throws before any network I/O. A detected value that breaks them is dropped, so detection never fails a run.

#### Results and events

Each generated row sends one `$ld:ai:offline-evals:generation` event, and each `(row, criterion)` pair one `$ld:ai:offline-evals:criterion` event. Events carry the run and row identity, the output or error, usage, timings and a stable `eventId`. They do not repeat the row's input, expected output, variables or metadata, which the dataset already holds. Events are flushed in batches of at most 500 and before the run is polled. No feature flag gates them.

`run()` then polls the run summary every `pollIntervalSeconds` (default 2) until every row is accounted for, for up to `pollTimeoutSeconds` (default 180). Raise both for large datasets. The result has `passed`, `url`, `runId`, `summary` (`totalRows`, `passedRows`, `failedRows`, `errorRows`, `pendingRows`, and `criteria`: each criterion's counts and pass-rate outcome where LaunchDarkly reports them) and `verdict`. When the summary reports a criterion with a pass rate threshold, `run()` then waits up to 30 seconds for LaunchDarkly's verdict on the run and returns it as `verdict` (`'pass'` or `'fail'`), and `passed` follows it. The run fails when any criterion's pass rate, with errored rows counted against it, is below its threshold. If no verdict arrives, or LaunchDarkly returns a verdict this release does not recognise, `verdict` is `null`, a warning is logged, and `passed` is true only when no row errored or failed. An unrecognised verdict ends the wait at once, because LaunchDarkly records a run's verdict only once.

A timeout almost always means LaunchDarkly did not receive some events, not that it is slow. The error says whether no rows arrived at all, which points at the event transport or a key and token from different projects, or only some did. Pass `logEvents: true` to `initEvaluations()` to log each event's `emittedAt` and `eventId`, so you can compare when the SDK sent an event with when LaunchDarkly received it.

---

### Code-defined prompts: `resolvePrompt`

When you keep a prompt in code and publish it to an AI Config variation with `ldcli sync prompts link`, pass it through `resolvePrompt` to get runtime control over it. Without that call, a synced prompt gets offline evaluations and visibility only. The code's prompt is the default, and LaunchDarkly decides per request, as with a feature flag. You keep calling your provider yourself. For an OpenAI Agents agent, Claude Agent SDK options or a LangChain prompt, use `resolveOpenAIAgent`, `resolveClaudeAgentOptions` or `resolveLangChainPrompt` from that framework's package instead.

```ts
import { resolvePrompt } from '@launchdarkly/ai-server';

const resolved = await resolvePrompt(SYSTEM_PROMPT, {
  key: 'support-prompt',
  context,
  linkedVariation: 'code', // the variation ldcli sync prompts link publishes this prompt to
  model: 'gpt-4o',
  provider: 'OpenAI',
});
const completion = await resolved.track(
  () =>
    openai.chat.completions.create({
      model: resolved.model ?? 'gpt-4o',
      messages: [
        { role: 'system', content: resolved.prompt },
        { role: 'user', content: question },
      ],
      ...resolved.parameters,
    }),
  { input: question },
);
```

| LaunchDarkly serves | `resolvePrompt` returns | Tracked |
| --- | --- | --- |
| `linkedVariation`, owned by code (`_ldMeta.managedInCode` is `true` or absent) | The code's prompt, unchanged, with `source: 'linked'`. LaunchDarkly's copy is never applied to it, even when the two differ | Yes, under the linked variation |
| `linkedVariation`, owned by LaunchDarkly (`_ldMeta.managedInCode` is `false`, for example after `ldcli sync prompts detach`) | LaunchDarkly's content, exactly as for another variation, with `source: 'variation'`. Logged once at info per variation version | Yes, under the linked variation |
| Another variation, such as an experiment arm or a guarded rollout's candidate | That variation's prompt, rendered with `variables` and `ldContext`, in the shape you passed, with its model, provider and parameters merged over yours, and `source: 'variation'`. Only the config's model settings (temperature, token limits, stop sequences, reasoning and the like) are returned as parameters; credentials, endpoints and headers in the config never are | Yes, under that variation |
| Nothing the code can run: the config is off, missing, invalid, or the client is unreachable | Your own values, with `source: 'fallback'` | No. The condition is logged once |

- **`linkedVariation` is required.** An empty value rejects, as a programming error. The only other arguments that reject are `skipJudges` or `skipShadows` without their callback, and `skipShadows` without `handlers`. A served variation whose key differs only by case is another variation.
- **Who owns the linked variation** is read from `_ldMeta.managedInCode` on every evaluation. Only an explicit `false` hands it to LaunchDarkly; a missing field or a value that is not a boolean means the code owns it, so payloads from older servers and caches keep running the code. A detach therefore needs no app change: the same call starts running LaunchDarkly's content, and later edits to it reach production with no deploy.
- **No kill switch.** A turned-off config runs your code. To stop it from LaunchDarkly, check `inspectConfig` yourself.
- **Drift.** When the code-owned linked variation is served and its prompt or model differs from yours, the root span carries `launchdarkly.code.drift = true`, and the SDK logs at info once per variation version. Your prompt still runs. A linked run's events and root span name your model, the one that ran, not the variation's, and leave out the variation's model-config key.
- **`track(call, { input, history })`** runs your provider call as one run: one `runId`, the `$ld:ai:*` events `config().invoke()` sends, and an `invoke_agent` span with one `chat` child, under the span that is current. It returns the call's response unchanged, or rejects with its error. Usage and output are read from OpenAI Chat Completions and Responses, Anthropic Messages, Bedrock Converse and LangChain `AIMessage` responses. A call that rejects has no response to read usage from, so its failed run sends no token events. On `fallback`, `track` runs the call and records nothing. Tracking never fails the call.
- **Shadows run on `input` and `history`.** A shadow runs the candidate variation on the `input` you pass to `track`, plus `history`, the conversation's earlier turns, when you pass it. It never gets the resolved prompt's messages, which on another variation are its template turns, not conversation.
- **A variation with no prompt keeps yours.** When the served variation defines no prompt (no instructions or messages, as a classifiers-only variation has, empty instructions, or no system text for an instruction string), `resolvePrompt` returns your prompt, still tracked under that variation with its model and parameters. A variation that is invalid for any other reason falls back.
- **Judges and shadows** of the served variation run in the background once the call succeeds, after `track` has returned. They need `handlers`, and shadows need `input` too. `skipJudges` with `onJudgeTask`, and `skipShadows` with `onShadowTask`, hand you each task for `runJudge` / `runShadow` instead. A judge task needs no `handlers`, since you pass them to `runJudge`. `skipShadows` needs `handlers` (`resolvePrompt` rejects without them), so a shadow task you're handed always has something to run on; a framework package's own handler counts, and shadows are checked only against the handlers you pass.
- **Content capture** follows `captureContent`, or the process setting (`configure()`) when it is not set.
- **Timeouts are in seconds.** `shadowTimeoutSeconds` (default 30) is how long each shadow may run. `runTimeoutSeconds` (default 600) is how long a framework run may go without reporting anything (a model turn, a tool call or its result) before it is ended as a failure, so it counts from the run's last signal, not its start, and a long run that keeps reporting stays open. `track` and LangChain's root chain report every end exactly, so the prompt and LangChain forms accept it and ignore it: a provider call that runs longer is never ended early. Each must be a finite number greater than 0 and at most 2147483.647, or the call rejects with a `RangeError`.

---

### Shadow requests

> **Requires `@launchdarkly/ai-server` 1.3.0 or later** (or `@launchdarkly/ai-node` 1.1.0 or later). Earlier versions do not run shadow requests from `config()`.

A shadow request runs another variation of an AI Config on the same input as the variation you serve, so you can compare it with the served variation without showing its answer to anyone. You set up shadows on a targeting rule or the fallthrough in LaunchDarkly, and `config()` runs them. There is nothing to opt into.

```ts
import { config } from '@launchdarkly/ai-server';

const support = config({ key: 'support-agent', handler: [openaiHandler, anthropicHandler] });
const { response } = await support.invoke(userInput, context);
```

`invoke()` and `stream()` return the served answer as usual. After the served variation returns, or its stream reaches `done`, the SDK starts each sampled shadow in the background. Shadows never delay the served answer, and none run when the served variation fails. `shutdown()` stops tracking running shadows, but a promise can't be cancelled, so if you call `initClient()` again before a shadow's timeout, that shadow's events go to the new client. A shadow gets the same input, history and variables, but no tools, and it always runs as a plain invoke. Its answer is discarded, and nothing is added to history.

Sampling is sticky per context. A shadow is skipped when it has ended, when no handler you passed matches its provider, or when the context has no key. Each shadow sends the events a normal call would for its own variation, under `$ld:ai-shadow:*` keys instead of `$ld:ai:*`, including the token events a failed or cancelled shadow spent before it ended, so nothing that reads AI events counts shadow traffic unless it reads those keys on purpose. `$ld:ai:generation:success` is sent as `$ld:ai-shadow:generation:success`, any other key, such as a custom judge metric key `my-relevance`, is sent as `$ld:ai-shadow:my-relevance`, and a key already under `$ld:ai-shadow:` is sent unchanged. The events carry the served call's `runId`, `isShadow: true`, `primaryVariationKey`, `shadowRequestId`, `ownerKind` and `ownerId`. The served call's events do not change, and the SDK usage event stays on `$ld:ai:sdk:usage`: a shadow started by `config()` reports `client.config.invoke` or `client.config.stream`, and only a direct `runShadow()` call reports `client.runShadow`.

When the shadow variation has judges, they score the shadow's answer once it succeeds, the same way `config()` scores the served one, with each judge's own sampling rate. Each score is sent on the judge's metric key under `$ld:ai-shadow:` and carries the shadow's tracking data, so it lands under the shadow variation with `isShadow: true`. Each judge's own model call sends its generation, duration and token events under `$ld:ai-shadow:` too, with the judge config's tracking data and run id plus the five shadow fields. The judges run inside the shadow, after it, so they never delay the served answer. `skipJudges` applies only to the served variation. No judge runs when the shadow fails or times out. Each judge runs on its own, so a judge that fails is logged without failing the shadow or dropping the other judges' scores. The judges run outside `shadowTimeoutSeconds`, and they are skipped if `shutdown()` has closed the client by the time they start.

- `shadowTimeoutSeconds` (default 30) is how long, in seconds, a shadow may run before it is cancelled and tracked as an error with `error: 'timeout'`. The LaunchDarkly handlers abort the shadow's model call, so its spans end ERROR with `error.type` `cancelled`, and the error sends the tokens it spent before the timeout. Fractions are allowed, so `0.5` is 500 ms. `config()` throws a `RangeError` unless it is finite, greater than 0 and at most 2147483.647. A `ShadowTask` carries it as `timeoutSeconds`.
- `skipShadows: true` runs shadows yourself, for example on a queue. The SDK then runs nothing in the background. `invoke()` returns the sampled shadows as `shadowTasks`, and `stream()` puts them on its `done` event, as `skipJudges` does with `judgeTasks`. A `ShadowTask` is plain data that survives `structuredClone`. Run it with `runShadow(task, handlers)`, which never rejects and returns `{ usage, trackData, error?, judgeResults? }`. The worker needs an initialized client, which also evaluates the shadow's judges. Pass `handlers` for the judges' providers as well as the shadow's, or the judges are skipped.

```ts
import { config, runShadow } from '@launchdarkly/ai-server';

const { response, shadowTasks } = await config({ key: 'support-agent', handler, skipShadows: true }).invoke(userInput, context);
for (const task of shadowTasks ?? []) queue.push(task); // later, on a worker: await runShadow(task, handlers)
```

The provider wrappers, such as `openaiMessages()`, run shadows the same way and accept the same two options. Each brings only its own package's handler, so a shadow that handler does not serve, such as one on another provider, runs only if you pass a `registry` with a handler for it, and is skipped otherwise.

`shadowConfig()` and `runShadow()` on `@launchdarkly/ai-server/experimental` are deprecated and kept until the next major release. `shadowConfig()` now behaves as `config()`, and its `onTask` callback receives the tasks `skipShadows` would return. It still takes the deprecated `shadowTimeoutMs` in milliseconds and passes it to `config()` divided by 1000.

`shutdown()` drops shadows that are still running.

---

### Utility Helpers

```ts
import { parseTemplate, parseJSONWithPossibleFences } from '@launchdarkly/ai-server';

// Replaces {{variable}} placeholders, supports dot-notation ({{user.name}})
const prompt = parseTemplate('Hello, {{name}}!', { name: 'Alice' });

// Parses JSON that may be wrapped in ```json fences
const data = parseJSONWithPossibleFences<{ score: number }>(modelOutput);
```

## Shared Types

All types are re-exported from this package. Handler packages import them from here and never redefine them.

| Type | Description |
|---|---|
| `AiConfigRep` | The AI configuration object fetched from a LaunchDarkly flag variation |
| `Tool` | A tool definition (name, description, JSON Schema parameters) |
| `ProviderHandler` | The callable type that all handler packages produce |
| `ProviderResponse` | The value returned to callers: `{ response, usage, trackData, judgeResults?, judgeTasks? }`. `judgeResults` is populated when `skipJudges` is `false`; `judgeTasks` (a `JudgeTask[]`) is populated when `skipJudges: true`. |
| `ConfigArgs` | Arguments accepted by `config()` (key, handler, toolHandlers, registry) |
| `LDVariationMeta` | LaunchDarkly metadata on a flag variation (enabled, variationKey, version, mode) |
| `LDContext` | Owned by this package (structurally compatible with all LD SDK versions). Import from `@launchdarkly/ai-server` instead of directly from the LD SDK. |
| `LDClientInterface` | Minimal interface `(variation, track, flush, close)` that any LD SDK client satisfies structurally, plus optional `on`, `off` and `isOffline`, which `watchSkills` uses to follow an AI Config. Returned by `initClient()` and `getClient()`. |
| `GraphOptions` | Options accepted by `graph()` (handlers, toolHandlers, graphJudge — no context) |
| `GraphArgs` | Options accepted by `resolveGraph()` — extends `GraphOptions` with a required `context` |
| `GraphDefinition` | A resolved agent graph: topology accessors, `runNode`, and the traverse primitives |
| `GraphNode` / `GraphEdge` | A node (evaluated agent config + edges) and a directed edge (with handoff data) |
| `ProviderGraphResponse` | The value returned by `graph(...).invoke()`: `{ response, usage, judgeResults? }` |
| `GraphStreamEvent` | Events yielded by `graph(...).stream()`: `node_start` / `chunk` / `node_done` / `handoff` / `done` |
| `GraphTopology` | The parsed graph flag shape (`root` + `edges`) |
| `Skill` | A verified skill document: `key`, `version`, `content` (`Uint8Array` — the verified verbatim bytes), `contentHash`, `name`, `description`, `tools` (frozen, ordered tool definitions; empty when none) |
| `SkillReference` | A version-pinned pointer to a skill: `{ key, version }` |
| `SkillSource` | A requested set read when it is needed: `{ refs, configKeys }`, built with `createSkillSource` or `configSkills` |
| `SkillOutcome` | What `getSkillResult()` resolves to: `{ skill, reason, detail }`. `skill` is non-null exactly when `reason` is `'ok'` |
| `SkillOutcomeReason` | The closed set of retrieval outcomes: `'absent' \| 'integrity_failure' \| 'ok' \| 'store_unavailable' \| 'wrong_version'` |
| `SkillStore` | The structural seam skill content is retrieved through: `getObject(kind, key, version?)`, `allObjects`, optional `isInitialized()`, `addListener` / `removeListener`. A store without `isInitialized()` is treated as initialized. |
| `RawSkillObject` | The wire shape a `SkillStore` serves, before verification. Every field is untrusted. |
| `ReconcileReport` | The result of `writeSkills()`: `{ actions, ok, errors }` |
| `ReconcileAction` | One outcome from a reconcile: `{ key, action, version, path, error }` |
| `ReconcileActionKind` | The closed set of reconcile outcomes: `'written' \| 'updated' \| 'skipped_current' \| 'removed' \| 'error'` |
| `OnUnavailable` | `'keep' \| 'raise'` — how `writeSkills` reacts to content it could not retrieve |
| `WriteSkillsOptions` | Options accepted by `writeSkills()` (`prune`, `timeout` in seconds, `onUnavailable`) |
| `WatchSkillsOptions` | `WriteSkillsOptions` plus `debounceMs` (milliseconds) and `onReconcile` — what `watchSkills()` accepts |
| `LaunchDarklySkillStoreMode` | `'stream' \| 'poll'` — the `mode` option of `LaunchDarklySkillStore` |
| `LaunchDarklySkillStoreOptions` | Options accepted by the `LaunchDarklySkillStore` constructor (`mode`, `baseUri`, `streamUri`, `pollIntervalSeconds`, `readTimeoutSeconds`, `initialBackoffSeconds`, `maxBackoffSeconds`, all in seconds) |
| `StoreDiagnostics` | The read-only counters `LaunchDarklySkillStore.diagnostics` returns |
| `FDv2SkillStore`, `FDv2SkillStoreOptions`, `FDv2Mode` | **Deprecated** aliases of `LaunchDarklySkillStore`, `LaunchDarklySkillStoreOptions` and `LaunchDarklySkillStoreMode`, kept so 0.5.0 code still compiles. They are removed in the next major release |
