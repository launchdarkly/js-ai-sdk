# LaunchDarkly AI SDK — Agent Guide

This document describes the architecture of the LaunchDarkly AI SDK and defines the contracts that all packages must satisfy. It is intended as a reference for AI agents and contributors adding new functionality, particularly new handler packages.

---

---

## Code Quality: Linting, Formatting, and Common Pitfalls

This repo uses **Biome** for formatting + linting and **Sherif** for workspace `package.json` consistency. Always run `make code-fix` before committing to auto-fix issues, and `make code-check` to verify in CI mode (no writes).

### Biome Pitfalls

#### Arrow functions in Vitest mocks break `new` calls

Biome reformats `function()` implementations to arrow functions. Arrow functions **cannot be used as constructors** — any mock called with `new` will throw `TypeError: ... is not a constructor`.

```typescript
// ❌ Biome formats this — but new SomeClass() will throw
SomeClass: vi.fn().mockImplementation(() => ({ method: vi.fn() }))

// ✅ Use class syntax for constructors
SomeClass: class {
  method = vi.fn();
}

// ✅ When the mock also needs spy recording (toHaveBeenCalledWith)
SomeClass: vi.fn(class {
  field: string;
  constructor(args: any) { this.field = args.field; }
})
```

Class **property initializers** are evaluated at instantiation time (not when the class is defined), so variables referenced inside them don't need `vi.hoisted()` — the variables are already initialized by the time any test runs `new SomeClass()`.

However, if you pass a value **eagerly** to `vi.fn().mockReturnValue({...})` inside a `vi.mock` factory, the value is evaluated during hoisting before `const` declarations run. In that case, promote the variable with `vi.hoisted()`:

```typescript
// ❌ Fails: mockFn is in TDZ when the factory runs
const mockFn = vi.fn();
vi.mock('some-module', () => ({
  default: vi.fn().mockReturnValue({ fn: mockFn }),
}));

// ✅ Hoist it
const { mockFn } = vi.hoisted(() => ({ mockFn: vi.fn() }));
vi.mock('some-module', () => ({
  default: class { fn = mockFn; },
}));
```

#### `noConsole` autofix silently removes intentional `console.*` calls

`biome check --write` (and `biome lint --write`) will delete `console.warn`, `console.error`, and similar calls that match the `noConsole` rule. Preserve intentional logging with a suppression comment on the line above:

```typescript
// biome-ignore lint/suspicious/noConsole: intentional warning for user misconfiguration
console.warn('Multiple handlers registered...');

// biome-ignore lint/suspicious/noConsole: intentional error logging
console.error(err);
```

#### `noUnusedVariables` renames catch-clause variables — and `noConsole` compounds it

When Biome removes a `console.error(err)` call, `err` becomes unused and gets renamed to `_err`. If you restore the `console.error`, also remove the `_` prefix. The same applies to module-level constants: if Biome renames `LD_OTEL_PEER_DEPS` to `_LD_OTEL_PEER_DEPS` because the only reference was removed, restoring the reference also requires restoring the original name — otherwise you get a `ReferenceError` at runtime.

```typescript
// ❌ After Biome auto-fixes noConsole + noUnusedVariables
} catch (_err) {
  return fallback;
}

// ✅ Restored consistently
} catch (err) {
  // biome-ignore lint/suspicious/noConsole: intentional error logging
  console.error(err);
  return fallback;
}
```

#### Optional chaining vs. non-null assertion — semantics differ

Biome converts non-null assertions `foo!.bar()` to optional chaining `foo?.bar()`. These are **not equivalent**:

- `foo!.bar()` — throws if `foo` is `null` / `undefined`
- `foo?.bar()` — returns `undefined` silently if `foo` is absent

Review these conversions in test assertions — `handler.stream?.(args)` returns `undefined` when `stream` is absent, while `handler.stream!(args)` would throw.

#### Import order is re-sorted alphabetically

Biome organises imports alphabetically within each group. Vitest's `vi.mock` calls are **hoisted to the top of the file** regardless of source order. If mock setup depends on import order, rely on `vi.hoisted()` rather than declaration order.

## Language idioms

The public contract is shared with the Python and Go SDKs. Everything else is written the way a TypeScript developer expects: see the [TypeScript Handbook](https://www.typescriptlang.org/docs/handbook/intro.html). `biome.json` and `tsconfig.json` are the enforced subset. Emitted JavaScript should read as if it were written by hand. Do not port another SDK's shape into TypeScript. If the contract and an idiom conflict, the contract wins: raise the conflict.

### What never varies

Public behaviour, defaults, telemetry (span names, attributes, events), wire payloads, usage IDs and error *conditions* (what fails, and before or after which I/O). A name is the contract's camelCase name.

### Errors

A feature whose callers need to tell its failures apart exports an `Error` subclass that sets `name` (`EvaluationsError`, `TypesafeQuestionError`). Other code throws `Error`, `TypeError` or `RangeError`. Pass `{ cause }` when wrapping a caught error. An async API rejects its promise and never throws synchronously. Catch an error only to handle it, to wrap it, to return a fallback the contract defines, or to keep an optional step (telemetry, usage reporting, cleanup) from failing the call.

### Layout

Public names are exported from the package's `index.ts`. Experimental names are exported only from the `/experimental` subpath. Files are kebab-case, grouped by feature (`evaluations-tools.ts`). Shipped code never deep-imports another package; tests may import shared helpers from `client/src/__tests__`. API Extractor reports record the surface.

### Naming

camelCase values and functions, PascalCase types and classes. No TypeScript `enum`: use a union of string literals. Most public data shapes are `type` aliases, and new ones should be. Use `interface` for a shape that is extended or implemented (`ContentCaptureOptions`, `LDClientInterface`). `private` and `readonly` do not exist at runtime, so freeze objects that must not change (`Object.freeze`).

### Concurrency

`async`/`await` and `Promise`. Streams are async generators (`AsyncGenerator`) and release what they hold in `finally`. State that must survive the package loading twice (dual ESM/CJS or duplicate installs) lives on a `Symbol.for(...)` slot on `globalThis` (the client singleton in `lifecycle.ts`, the hooks in `shutdown-hooks.ts`). Other module state is a plain module-level value (`globalRegistry`).

### Options

A public function takes its required inputs positionally and its optional settings in one options object, the last parameter. A function whose inputs are all one config or init shape takes that single object instead (`config(args)`, `createSkill(init)`). A duration uses the contract's unit and names it in a suffix, `Ms` or `Seconds` (`debounceMs`, `timeoutSeconds`). `writeSkills`' `timeout` (seconds) is a contract name without a suffix, not a pattern to copy. Optional fields are `?:`, not `| undefined`.

### Testing

Vitest, under `src/__tests__/`. No test touches the external network or a LaunchDarkly endpoint. A fake server binds to loopback on an ephemeral port and is closed in teardown (`skills-fdv2.test.ts`). Write `it('does …')` so the test reads as a sentence. `describe` groups the tests for one function or behaviour. Mocks called with `new` use class syntax (see Biome Pitfalls).

### Docs

TSDoc on every public export, `@deprecated` on deprecated ones. Some older exports have none: add it when you change one. Reuse the other SDKs' wording for the same concept.

### Dependencies

Avoid them: weigh size, maintenance, security, platform support and conflicts with the application's own dependencies. A provider SDK is a dependency only of the handler packages that call it (`openai` for the OpenAI and LiteLLM handlers), never of `@launchdarkly/ai-server`.

### References

`make code-check` (Biome), `make lint-packages` (Sherif), `make typecheck`, `make test`, `yarn api:check`.


## PR Titles and the Changelog

PRs are squash-merged with the PR title as the commit message, and release-please builds each package's changelog from those messages.

- **A change to an experimental feature uses that feature's scope.** `feat`, `fix` and `perf` commits with that scope are listed under **Experimental** once the feature has a row in `changelog-sections` (`release-please-config.json`). No feature is experimental now: there are no rows, and the `/experimental` subpath holds only the deprecated shadow wrappers, which delegate to core. Any other scope, such as `client`, `skills` (Agent Skills) or `evaluations` (Evaluations from Code), lists the change as a core feature or fix.
- **Use exactly one scope.** `feat(beta,client):` matches no Experimental row, so it lands under Features.
- **A PR that changes both core and experimental behaviour** should be split. If it can't be, add a `BEGIN_COMMIT_OVERRIDE` block to its description with one conventional-commit line per change. An override also corrects a merged PR's title, as long as the release PR hasn't merged yet.
- **A breaking experimental change** uses `!` while the package is 0.x: `feat(beta)!:` bumps the minor version, which is what an experimental break is allowed. After 1.0, `!` would force a major release. Use `feat(beta):` without `!` instead, and say the change is breaking in the title.
- **When a feature is promoted to core,** remove its rows from `changelog-sections`.

## Public API Reports

Every public entry point has a committed API Extractor report at `packages/<package>/etc/<name>.api.md`: every exported name, type-only names included, with its full declaration. `<name>` is the package name without `@launchdarkly/`, plus `-experimental` for the `./experimental` entry point. The reports are the public API contract. `@launchdarkly/ai-node` re-exports `@launchdarkly/ai-server`, whose reports cover it, and `@launchdarkly/ai-otel` exports nothing, so neither has a report.

- **Change a public name or signature, then run `yarn api:update`** and commit the updated report in the same PR. `yarn api:check`, which CI runs, fails while a report is out of date. Each package also has its own `api:check` / `api:update`.
- **The reports are owned by `@launchdarkly/team-ai-agents`** in `.github/CODEOWNERS`, so their approval of the report diff is how public API changes are reviewed.
- **A breaking change must be declared.** On every PR, `scripts/api-breaking.mjs` (the API compatibility workflow) compares each report with the PR's base. API Extractor does not classify changes, so every removed or changed declaration counts as breaking, and so does a removed report; an added declaration does not. It fails unless the PR title has `!` (`feat!: ...`, `fix(scope)!: ...`) or an owner applied the `api-compatible` label because they judge the change compatible, for example a new optional parameter. On the release PR it compares each released package with its last release tag, and fails on a breaking change unless the new version is a major one (a minor one before 1.0.0) or the release PR has `api-compatible`. Experimental reports are skipped. `yarn test:api-breaking` tests the check.
- **Never edit a report by hand.** Each package's `api-extractor*.json` extends `api-extractor.base.json`; a new package or entry point adds its config and commits its report in the same PR.

## Public API Surface

The approved public names of each entry point are the lists in `api-surface/`, copied in by sync PRs and never edited by hand. `yarn api:surface` compares each list with the names its entry point's API Extractor report (`packages/<package>/etc/*.api.md`) exports, type-only names included, and fails on an exported name the list does not allow or an unmarked name that is no longer exported. Regenerate the reports with `yarn api:update` first. `API_SURFACE_DIR=<dir>` reads the lists from another directory, and `API_SURFACE_STRICT=1`, set for every major release, also fails on any `-` or `+` marker. The entry points it covers are listed in `ENTRY_POINTS` in `scripts/api-surface.mjs`. `yarn test:api-surface` tests the check itself. CI runs both, after `api:check`.

The `usage=` fields on the lists drive every package's `sdk-usage.test.ts`: `usageRows()` from `scripts/api-surface.mjs` turns a list into one row per usage ID, and each suite's `CALLS` table says only how to call the function the package exports under that name. A usage ID with no entry in `CALLS`, or an entry for an ID the list no longer reports, fails the suite, so adding a reporting helper means adding its call there.

## Package Hierarchy

The monorepo is organized into three tiers plus a convenience wrapper. Dependencies only flow **downward** — never sideways between packages in the same tier, and never upward.

```mermaid
graph TD
 subgraph tier2 ["Tier 2 — Consumer"]
 app["Consumer Application\n(main.ts, downstream code)"]
 end
 subgraph tier1 ["Tier 1 — Handler Packages"]
 claude["ai-claude-agents"]
 openai["ai-openai-agents"]
 langchain["ai-langchain-agents"]
 vercel["ai-vercel-agents"]
 litellm["ai-litellm-agents"]
 googleAdk["ai-google-adk-agents"]
 newHandler["ai-new-provider\n(future)"]
 end
 subgraph tier0 ["Tier 0 — Core"]
 ainode["@launchdarkly/ai-node\n(Node.js convenience wrapper)"]
 client["@launchdarkly/ai-server"]
 end

 app --> claude
 app --> openai
 app --> langchain
 app --> vercel
 app --> litellm
 app --> googleAdk
 app --> newHandler
 app --> ainode
 claude --> client
 openai --> client
 langchain --> client
 vercel --> client
 litellm --> client
 googleAdk --> client
 newHandler --> client
 ainode --> client
```

### Tiers

- **Tier 0 — Core** (`@launchdarkly/ai-server`): The foundation. Owns all LaunchDarkly integration, telemetry orchestration, shared data types, and the primary entry points (`config()`, `graph()`, `resolveGraph()`, `resolvePrompt()`). Has no dependency on any other `@launchdarkly/ai-server` package.
- **Tier 0 — Convenience wrapper** (`@launchdarkly/ai-node`): A pure barrel that re-exports everything from `@launchdarkly/ai-server` and carries `@launchdarkly/node-server-sdk` as a hard dependency. No new logic — intended as the default install for Node.js applications so consumers do not need to manage the `node-server-sdk` peer dependency themselves.
- **Tier 1 — Handler packages** (`@launchdarkly/ai-claude-*`, `@launchdarkly/ai-openai-*`, `@launchdarkly/ai-langchain-*`, `@launchdarkly/ai-vercel-*`, `@launchdarkly/ai-litellm-*`, `@launchdarkly/ai-bedrock-*`, `@launchdarkly/ai-google-adk-agents`, …): Each wraps a specific AI provider SDK. Depends on `@launchdarkly/ai-server` for shared types and utilities. Must not depend on other Tier 1 packages.
- **Tier 2 — Consumer applications** (e.g. `main.ts`, downstream projects): Imports from one or more handler packages and either `@launchdarkly/ai-node` (standard Node.js) or `@launchdarkly/ai-server` (edge/custom runtime). Owns tool implementations and orchestration logic. No `@launchdarkly/ai` package should ever depend on Tier 2 code.

### Rules

- All shared data types and utilities belong in `@launchdarkly/ai-server`. Handler packages must not re-export or duplicate them.
- A new handler package needs to import `createHandler`, `AiConfigRep`, `parseTemplate`, and optionally `config` from the client. `ProviderHandler` is used as the return type annotation; `createHandler` is always used to produce the actual value.

---

## Client Package (`@launchdarkly/ai-server`)

### Lifecycle

The client manages a singleton connection to LaunchDarkly and the associated telemetry pipeline.

| Export | Description |
|---|---|
| `initClient(options?)` | Auto-discovers and initializes `@launchdarkly/node-server-sdk` (optional peer dep, loaded via dynamic import). Optional — the first AI API call triggers lazy init when `LD_SDK_KEY` is set. Accepts optional overrides for SDK key, base URIs, service name, environment, and OTLP endpoint. Returns `Promise<LDClientInterface>`. On every successful path, including the already-initialized path, flushes `$ld:ai:sdk:info` for any LaunchDarkly AI packages that have not yet reported. |
| `initClient(client, options?)` | **BYOC overload** — accepts a pre-initialized `LDClientInterface` (e.g. from `@launchdarkly/vercel-server-sdk`). Stores it directly without calling the node SDK. Flushes pending `$ld:ai:sdk:info` events. The optional second argument is the same options bag as the other overload. Idempotent like that overload: once a client is set, a second call returns it and ignores both a different client and the new telemetry options — `shutdown()` first to swap clients. |
| `getClient()` | Returns the initialized `LDClientInterface`. Throws if initialization has not completed. |
| `shutdown()` | Flushes all pending events and telemetry, then closes the client. Must be called before the process exits. Clears sdk-info reporting so a later client reports again. |
| `waitForTelemetry()` | Waits for the OTel provider to be ready. Useful when spans must not be dropped at startup. |
| `shutdownTelemetry()` | Flushes and stops the OTel exporter independently of the LD client, and releases the OTel globals the SDK registered. |
| `registerAiSdkPackage(name, version)` | Records a LaunchDarkly AI package identity. Handler and convenience packages call this at import time. |

### Core Data Types

These types are the shared contract between the client and all handler packages. They are the canonical definitions — handler packages import them, never redefine them.

#### `LDContext`

Owned by `@launchdarkly/ai-server` in `src/types.ts`. Import from this package — **not** directly from any LD SDK. The definition is structurally compatible with all LD SDK versions (`@launchdarkly/node-server-sdk`, `@launchdarkly/vercel-server-sdk`, etc.) so any SDK's context object can be passed to our functions without casting.

```ts
type LDContext = LDUser | LDSingleKindContext | LDMultiKindContext;
```

#### `LDClientInterface`

The minimal interface that any LD SDK client must satisfy to be used with this package. `initClient()` and `getClient()` return this type rather than the concrete `LDClient` from any specific SDK.

```ts
interface LDClientInterface {
  variation(key: string, context: LDContext, defaultValue: unknown): Promise<unknown>;
  track(eventName: string, context: LDContext, data?: unknown, metricValue?: number): void;
  flush(): Promise<void>;
  close(): Promise<void>;
}
```

All current LD server/edge SDKs satisfy this interface structurally. Handler packages never need to import or reference the concrete `LDClient` type.

#### `AiConfigRep`

The AI configuration object fetched from a LaunchDarkly flag variation. Represents everything a handler needs to make a provider call.

| Field | Type | Required | Description |
|---|---|---|---|
| `model` | `{ name, region?, parameters?, custom? }` | yes | Provider model to invoke. |
| `provider` | `{ name }` | yes | Identifies the AI provider (e.g. `"Anthropic"`, `"OpenAI"`). Used for handler routing. |
| `instructions` | string | one of | System prompt, may contain `{{variable}}` template placeholders. LD context attributes are also available as `{{ldContext.key}}`, `{{ldContext.email}}`, etc. |
| `messages` | `Array<{ role, content }>` | one of | Conversation history. Roles: `user`, `assistant`, `system`. Message content may use the same `{{variable}}` and `{{ldContext.xxx}}` placeholders. |
| `tools` | `Record<string, Tool>` | no | Named tool definitions available to the model. When the variation attaches skills and a skill store is configured, the client appends each skill's `tools` here when it resolves the config. |
| `judgeConfiguration` | `{ judges: Array<{ key, samplingRate }> }` | no | Controls automatic evaluation judges. |
| `evaluationMetricKey` | string | no | LaunchDarkly metric key for tracking evaluation scores. |
| `outputFormat` | object | no | Optional JSON Schema the model output must conform to. Handlers enforce structured output via the provider's native API where supported, or via system-prompt injection as a fallback. Ignored in streaming mode. |

At least one of `instructions` or a non-empty `messages` array must be present.

A judge is an ordinary AI Config and can carry `outputFormat` too, but the client drops it on every judge path (inline, deferred and offline evaluations) and logs a `console.warn` naming the judge: the judge verdict contract is fixed at `{ score, reasoning }`, so set `outputFormat` on the primary config being evaluated, not on a judge.

#### `Tool`

A tool definition that can be registered with a provider.

| Field | Type | Description |
|---|---|---|
| `name` | string | Unique tool name. |
| `type` | `"function"` | Always `"function"`. |
| `parameters` | object | JSON Schema describing the tool's input parameters. |
| `description` | string? | Human-readable description passed to the model. |
| `customParameters` | object? | Provider-specific extra configuration. |

#### `VariationMeta`

LaunchDarkly metadata attached to a flag variation.

| Field | Type | Description |
|---|---|---|
| `enabled` | boolean? | Whether this variation is active. |
| `variationKey` | string? | Identifier for the specific variation. |
| `version` | number? | Variation version number. |
| `mode` | `'agent' \| 'completion' \| 'judge'` | Execution mode, used alongside `provider.name` to select a handler. |
| `modelKey` | string? | Stable key of the pinned model config, from `_ldMeta.modelKey`. Absent when the variation has no linked model config. Copied onto `TrackData`. |
| `modelVersion` | number? | Pinned model config version, from `_ldMeta.modelVersion`. Copied onto `TrackData`. |

#### `ProviderResponse`

The value returned to callers of `config().invoke()`.

| Field | Type | Description |
|---|---|---|
| `response` | string | The final text output from the model. |
| `usage` | `{ input, output, total, inputDetails? }` | Normalized token counts. `input` includes all billed input categories; cache-capable providers expose `{ uncached, cacheRead, cacheCreation }` in `inputDetails`. |
| `trackData` | `TrackData` | Tracking payload from this invocation (run ID, config key, etc.). Carried inside each `JudgeTask` so background judge results are attributed to the originating request. |
| `judgeResults` | `Record<string, { usage, response, score }>?` | Results from inline judge evaluations. Present when `skipJudges` is `false` (default) and judges ran. |
| `judgeTasks` | `JudgeTask[]?` | Pre-packaged judge tasks. Present (as an array) when `skipJudges: true`. Each task is fully serialisable and can be passed directly as `workerData` to a `worker_threads.Worker` running `runJudge(task, handlers)`. `undefined` when `skipJudges` is `false`. |

#### `ProviderGraphResponse`

The value returned by `graph().invoke()`.

| Field | Type | Description |
|---|---|---|
| `response` | string | The final text output (from the last node executed). |
| `usage` | `{ input, output, total }` | Aggregate token counts across all nodes. |
| `judgeResults` | `ProviderResponse['judgeResults']?` | Results from a graph-level judge, if configured. |

#### `ConfigArgs`

Arguments accepted by `config()`.

| Field | Type | Description |
|---|---|---|
| `key` | string | LaunchDarkly flag key for the AI config. |
| `handler` | `ProviderHandler \| ProviderHandler[]`? | One handler or an ordered array of handlers. Routing selects the match by provider + mode. |
| `toolHandlers` | `Record<string, Function \| NativeTool>`? | Map of tool name → implementation function (or `NativeTool` sentinel). |
| `registry` | `RegistryInput`? | One or more registries to source handlers and tools from. Local `handler`/`toolHandlers` take precedence. |
| `skipJudges` | `boolean`? | When `true`, `invoke()` does not run judges inline. Instead it returns `judgeTasks: JudgeTask[]` — pre-packaged tasks ready for background thread execution via `runJudge(task, handlers)`. Default: `false`. |

#### `TrackData`

Payload attached to every LaunchDarkly tracking event.

| Field | Type | Description |
|---|---|---|
| `runId` | string | Unique ID for this invocation. |
| `configKey` | string | The flag key that produced the config. |
| `variationKey` | string | The specific variation key. |
| `version` | number | Variation version number. |
| `modelName` | string | Model name from the config. |
| `providerName` | string | Provider name from the config. |
| `modelKey` | string? | Stable key of the pinned model config, read from `_ldMeta.modelKey`. Omitted when the variation has no pinned model config. |
| `modelVersion` | number? | Pinned model config version, read from `_ldMeta.modelVersion`. Omitted when absent. |
| `graphKey` | string? | Present when the event was produced inside an agent graph. |
| `toolKey` | string? | Present when the event is for a tool call. |
| `judgeConfigKey` | string? | Present when the event is from a judge execution. |

#### `NativeTool`

A marker class for provider built-in tools. Place an instance as a value in `toolHandlers` to signal that the named tool is a native provider capability rather than a user-supplied function.

```ts
new NativeTool(id: symbol, toolName: string)
```

- `id` — a unique symbol identifying the built-in type.
- `toolName` — the exact tool name the provider SDK uses (e.g. `'WebSearch'`, `'Bash'`).

The handler package wires it to the provider SDK's built-in implementation and emits `$ld:ai:tool_call` tracking when the model invokes it.

`NATIVE_TOOL_KEY` is a `Symbol` used internally to attach the original `NativeTool` instance to tracking stubs. Handler packages use it to recover the provider tool name.

#### `ProviderHandler`

The callable data type that handler packages produce. Use `createHandler(providesFor, fn)` to construct one — it returns a new function, a typed `ProviderHandler` that carries `providesFor` and calls yours. See [Handler Package Contract](#handler-package-contract) for full details.

---

### Agent Graph Types

The graph system resolves a multi-agent topology from a LaunchDarkly flag and provides primitives to execute or walk it.

#### `GraphTopology`

The structure delivered by a graph flag variation.

| Field | Type | Description |
|---|---|---|
| `root` | string | Config key of the root node. |
| `edges` | `Record<string, Array<{ key, handoff? }>>` | Adjacency list: source config key → outgoing edges. |

#### `GraphNode`

A node in a resolved agent graph: an evaluated agent config plus its outgoing edges.

| Field | Type | Description |
|---|---|---|
| `key` | string | The node's config key. |
| `config` | `AiConfigRep` | Evaluated agent config for this node. Its `tools` include the tools of the skills the node's variation attaches, which is how native graph adapters offer them; `inspectConfig` returns only the variation's own tools. |
| `meta` | `VariationMeta` | Variation metadata for this node. |
| `edges` | `GraphEdge[]` | Outgoing edges from this node. |
| `isTerminal()` | `() => boolean` | Returns `true` when the node has no outgoing edges. |

#### `GraphEdge`

A directed edge between two agent configs.

| Field | Type | Description |
|---|---|---|
| `key` | string | Stable edge identifier (`${sourceKey}-${targetKey}`). |
| `sourceKey` | string | Source node config key. |
| `targetKey` | string | Target node config key. |
| `handoff` | `Record<string, any>?` | Optional handoff data from the graph definition. |

#### `GraphDefinition`

A resolved agent graph returned by `resolveGraph()`. Exposes topology accessors and execution primitives.

| Method/Field | Description |
|---|---|
| `key` | The graph flag key. |
| `enabled` | Whether the graph is active. |
| `root` | The root `GraphNode`, or `null` if disabled. |
| `getNode(key)` | Returns a node by config key. |
| `getChildNodes(key)` | Returns all outgoing neighbor nodes. |
| `getParentNodes(key)` | Returns all incoming neighbor nodes. |
| `terminalNodes()` | Returns all leaf nodes (no outgoing edges). |
| `edgesFrom(key)` | Returns outgoing edges from a node. |
| `runNode(node, input?, opts?)` | Executes a single node through the tracked `config().invoke()` path. |
| `route(node, input?, opts?)` | Executes a node, presenting outgoing edges as handoff choices; returns the response plus the chosen `next` node. |
| `traverse(fn, ctx?)` | Walks root → leaves (BFS order), awaiting each visitor. |
| `reverseTraverse(fn, ctx?)` | Walks children before parents (post-order from the root, each node once, root last), awaiting each visitor. |

#### `GraphOptions`

Options for `graph()` and `resolveGraph()`. Context is passed per-call.

| Field | Type | Description |
|---|---|---|
| `handlers` | `ProviderHandler[]?` | Candidate handlers for node execution. Required when using `runNode`; may be omitted for framework-native runners. |
| `toolHandlers` | `Record<string, Function \| NativeTool>`? | Global tool handlers shared across all nodes. |
| `graphJudge` | string? | Config key for a graph-level judge evaluated against the final output. |
| `registry` | `Registry`? | Registry to source handlers and tools from. Local values take precedence. |

---

### `config(args)`

The primary entry point for AI config invocations. Accepts either a single handler or an array of handlers and routes to the correct one based on the flag variation's provider and mode. Context is supplied per call so the same instance can serve different users.

| Argument | Description |
|---|---|
| `key` | LaunchDarkly flag key for the AI config. |
| `handler` | One `ProviderHandler` or an array of `ProviderHandler` values (each with `providesFor` set). Optional when using a `registry`. |
| `toolHandlers` | Optional map of tool name → implementation (or `NativeTool`). |
| `registry` | Optional `Registry` to source handlers and tools from. Local `handler`/`toolHandlers` take precedence. |

Returns:

```
{
  invoke(userInput: string | undefined, context: LDContext, variables?: Record<string, any>, history?: Message[]): Promise<ProviderResponse>
  stream(userInput: string | undefined, context: LDContext, variables?: Record<string, any>, history?: Message[]): AsyncGenerator<StreamEvent>
}
```

**Behavior when `.invoke()` is called:**

1. Fetches and validates the `AiConfigRep` variation from LaunchDarkly using `args.key` and the supplied `context`. Throws if the variation is disabled or invalid.
2. Selects the handler by matching on `[config.provider.name, normalized mode]`. Selection priority: (a) exact provider match, ignoring any `providers` list; (b) a wildcard `['*', mode]` whose `providers` list contains the name, shortest list first and earlier registration on a tie; (c) an unscoped wildcard `['*', mode]`. Throws if no matching handler is found.
3. Invokes the selected handler with the config, user input, tool handlers, variables, and history. The `context` passed to `.invoke()` is automatically merged into `variables` under the key `ldContext`, so templates can reference `{{ldContext.key}}`, `{{ldContext.email}}`, etc. Any caller-supplied `ldContext` variable is silently overwritten. If `history` is provided, it is passed to the handler as the 5th positional argument — messages-mode handlers splice it into the messages array; agent-mode handlers append it to the system prompt.
4. Emits LaunchDarkly telemetry events: duration (`$ld:ai:duration:total`), outcome (`$ld:ai:generation:success` / `$ld:ai:generation:error`), and token counts (`$ld:ai:tokens:*`). A cancelled call (an abort the handler raises, or a `.stream()` the app stops reading before `done`) is a failure: one error, one duration, and the handler's root span ends ERROR with `error.type` `cancelled` and `launchdarkly.run.cancelled: true`. A failed or cancelled call also sends the token events, once, for what it spent before it ended; a failure before any usage sends none. Every failed root span carries `error.type` (the error's class name) and `http.response.status_code` when the error has one. Graph nodes, in `graph()` and in the native runners, follow the same rules under their own run ids; a failed or cancelled graph run sends `$ld:ai:graph:duration:total` and `$ld:ai:graph:invocation_failure` once and its `launchdarkly.graph` span carries `error.type`.
5. If `judgeConfiguration` is present:
   - **Default (`skipJudges: false`):** runs each configured judge inline at its `samplingRate`. Results are returned in `ProviderResponse.judgeResults`.
   - **`skipJudges: true`:** builds serialisable `JudgeTask` objects for each judge (no AI calls). Returns them in `ProviderResponse.judgeTasks`. Pass each task to a worker thread calling `runJudge(task, handlers)` for background evaluation.
6. Returns a `ProviderResponse` (always includes `response`, `usage`, and `trackData`).

### `graph(key, options)`

Creates an agent graph caller bound to a graph flag key. Uses a model-driven router: starts at the root node and lets the model choose which outgoing edge to follow at each step, threading each node's output into the next. Stops when the model produces a terminal answer, a leaf is reached, a node is revisited (cycle guard), or the step cap is hit.

Returns `{ invoke(input: string | undefined, context: LDContext, variables?: Record<string, any>): Promise<ProviderGraphResponse>, stream(input: string | undefined, context: LDContext, variables?: Record<string, any>): AsyncGenerator<GraphStreamEvent> }`.

Requires `handlers` (either in `options` or via `options.registry`) to be set. For framework packages that need to walk the topology and build their own execution structure, use `resolveGraph` instead.

### `resolveGraph(key, options)`

Resolves an agent graph's topology and node configs without executing it. The returned `GraphDefinition` carries `.enabled`; callers should branch on it before traversing. The `options` object extends `GraphOptions` with a required `context: LDContext`.

This is the entrypoint that framework-native runners (`toClaudeAgents`, `toOpenAIAgents`, `toLangGraph`, `toLiteLLMAgents`, `toAdkAgents`) use to build their own execution structure.

### `Registry` / `globalRegistry` / `compose`

A `Registry` collects handlers and tool handlers that can be shared across multiple `config()`, `graph()`, and `resolveGraph()` calls.

```ts
const registry = new Registry({
  handlers: [createClaudeAgentsHandler()],
  tools: { myTool: myToolFn },
});
```

`.register(config)` can be called multiple times to add more handlers or tools. Handler identity is `providesFor` plus the provider set: two wildcards of the same mode with different `providers` lists both stay registered, while the same set (order-independent; repeated names collapse) or two unscoped wildcards warn and the last registration wins, taking the earlier one's place in the order. A `providers` list on an exact handler is not part of its identity. Duplicate tool names do the same.

`globalRegistry` is a pre-constructed singleton `Registry` instance.

Pass a registry as `options.registry` to any of the top-level APIs. Local `handler`/`toolHandlers` take precedence over registry values.

To combine two registries, use `compose(a, b)`. It returns a new `Registry` whose contents are the union of both, with `b` taking precedence over `a` on any conflict. Neither input is mutated.

```ts
import { compose, globalRegistry } from '@launchdarkly/ai-server';

const combined = compose(globalRegistry, localRegistry);
```

### Utility Helpers

| Export | Description |
|---|---|
| `createHandler(providesFor, handler, options?)` | Returns a new `ProviderHandler` that carries `providesFor` and calls `handler`; `handler` itself is not changed. `options` is `{ stream?, captureContent?, providers? }`; a third argument that is not an object, or a fourth argument, throws a `TypeError`. This is the canonical way to build any handler — both package-internal factories and user-supplied custom handlers. See [Factory Function](#factory-function). |
| `makeNodeTrackData(node, graphKey, runId)` | Builds the standard `TrackData` for a graph node event (including the `_ldMeta` model stamps). Native graph adapter packages must use this instead of building their own payload. |
| `parseTemplate(template, variables)` | Replaces `{{variable}}` placeholders in a string. Supports dot-notation for nested values (e.g. `{{user.name}}`). Unrecognized placeholders are left as-is. |
| `parseJSONWithPossibleFences(text)` | Parses a JSON string that may be wrapped in markdown code fences (` ```json ` or ` ``` `). Returns `null` if the text is not valid JSON. |

---

## Handler Package Contract

A handler package bridges a specific AI provider SDK to the `@launchdarkly/ai-server` runtime. This section defines everything a new handler package must implement.

### The Handler Type (`ProviderHandler`)

A handler is a **callable that also carries metadata**. It must be both invokable as a function and have a `providesFor` property attached to it.

**Call signature:**

```
(
  config: AiConfigRep,
  userInput?: string,
  toolHandlers?: Record<string, Function | NativeTool>,
  variables?: Record<string, any>,
  history?: Message[]
) => Promise<{ output?: string; usage?: Record<string, any> }>
```

**Metadata property:**

```
providesFor: [providerName: string, mode: 'agent' | 'messages']
```

The `providesFor` tuple is how `config()` routes to the correct handler at runtime. The mode element must exactly match the normalized `meta.mode`. The provider element must either exactly match `config.provider.name` **or** be the wildcard `'*'`. A wildcard handler is chosen only when no handler with an exact provider name matches — it acts as a fallback for multi-provider adapters like LangChain. Pass `{ providers: ['Bedrock'] }` as the third-argument options object, `createHandler(providesFor, fn, { providers: ['Bedrock'] })`, to limit which `config.provider.name` values that wildcard accepts; names must match exactly, and an empty list or a blank name is rejected. Omit `providers` to leave the property unset, which accepts every provider. **Always attach `providesFor` using `createHandler` rather than direct property assignment.**

### Factory Function

Each handler package must export a **factory function** that:

- Accepts optional configuration for the provider SDK client (e.g. API keys, base URLs).
- Initializes any provider-specific resources.
- Returns the handler callable with `providesFor` attached via `createHandler`.

The naming convention is `create<Provider>Handler()`. For example: `createClaudeAgentsHandler()`, `createOpenAIAgentsHandler()`.

**Always use `createHandler` to build and return the handler.** It returns a new function, a properly typed `ProviderHandler` that carries `providesFor` and calls yours. The function you pass in is not changed, so always use the returned handler. Passing a returned handler through `createHandler` again keeps its `stream`, explicit `captureContent` and `providers` unless the new options replace them. Do not manually assign `handler.providesFor` — `createHandler` is the single canonical path.

```ts
import { createHandler, parseTemplate } from '@launchdarkly/ai-server';
import type { ProviderHandler } from '@launchdarkly/ai-server';

export function createMyProviderHandler(): ProviderHandler {
  return createHandler(['MyProvider', 'messages'], async (config, userInput = '', toolHandlers = {}, variables = {}, history) => {
    const systemPrompt = config.instructions ? parseTemplate(config.instructions, variables) : undefined;
    // ... call your provider SDK ...
    return { output: '...', usage: { input_tokens: 10, output_tokens: 20 } };
  });
}
```

`createHandler` is also the recommended pattern for **user-supplied custom handlers** at the application layer — any handler that needs to participate in `config()` routing must have `providesFor` set, and `createHandler` is the right way to do that.

### Prompt Construction

The handler is responsible for translating `AiConfigRep` fields into the prompt format the provider expects:

- If `config.instructions` is present, treat it as the system prompt. Run it through `parseTemplate(config.instructions, variables)` before sending.
- If `config.messages` is present, separate by role: `system`-role messages form the system prompt; `user` and `assistant` messages form the conversation history. Apply `parseTemplate` to each message's content.
- `userInput` is always appended as the final user turn.

> **`ldContext` is always present in `variables`.** The client automatically injects the caller's LD context as `ldContext` before invoking the handler, so `{{ldContext.key}}`, `{{ldContext.email}}`, and any other context attribute are available in every template without any handler-side changes. Handlers must not overwrite or strip `ldContext` from the variables they pass to `parseTemplate`.

### Tool Handling

The client has already added the tools of the variation's skills to `config.tools` (after the variation's own, in `skills` order, skipping exact duplicates between skills; the variation's definition wins a key it shares with a skill, with a warning), so handlers treat that one map as the allowlist and need no skill-specific code.

If `config.tools` is present, the handler must:

1. Select tools whose names are callable own properties of `toolHandlers`. This request-scoped selection is the authorization boundary; inherited properties and handlers not attached to the active config are excluded.
2. Convert that selection into the format the provider SDK accepts, using each tool's `name`, `description`, and `parameters` (JSON Schema).
3. When the provider requests a tool call, resolve it only from the same request-scoped selection and invoke the matching function with the arguments the model provided. Treat provider-returned names as untrusted and fail closed if a name was not offered for this request.
4. Submit the tool output back to the provider and continue — repeating until the provider produces a final text response (agentic loop).

If `config.tools` is absent or empty, tool handling should be skipped entirely.

**Native tools:** A `toolHandlers` value may be a `NativeTool` instance rather than a plain function. The same `config.tools` allowlist applies: a native tool whose key is not in `config.tools` must not be enabled. When encountered, the handler should wire it to the provider SDK's built-in capability (not invoke it as a function), and emit `$ld:ai:tool_call` tracking when the model invokes it. Read the `NATIVE_TOOL_KEY` symbol off the tracking stub to recover the original `NativeTool` instance and its `toolName`.

### Telemetry

Handlers must wrap the provider call in an OTel span, following [Gen AI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/):

Agent handlers must separate orchestration from operations: one
LaunchDarkly-correlated `invoke_agent` root, child spans for each provider
turn, and child spans for each tool execution. Conversation content goes on span
attributes, never on span events; model and tool operations must not be
represented only as events.

**One span vocabulary, across every handler.** All six emit `invoke_agent`, one
`chat` per model response, and `execute_tool <name>` per tool call — and
nothing else. A handler must never forward another tool's instrumentation into the
trace: `claude-agents` deliberately leaves the Claude Code CLI's own exporter off,
because its `claude_code.*` span names are outside the semantic conventions, only
become `chat` / `execute_tool` after a LaunchDarkly-specific ingest translation,
and duplicate spans the handler already emits. A trace this SDK produces has to
read the same way on any OTel backend.

Where a handler's SDK hides the request — `claude-agents`, whose Claude Code CLI
assembles it in another process — the `chat` span reports the conversation it
watched arrive rather than the request it cannot see. Every user and assistant turn
reaches the handler on the message stream, so each `chat` span carries the turns
that preceded its own response as `gen_ai.input.messages`. What stays out of reach
is the CLI's own system prompt and the schemas for its built-in tools; those live
only in that process, and no span here claims otherwise. A description built from
messages the handler actually received is honest; inventing the request would not
be.

**Span attributes:**
- `gen_ai.system` — provider identifier (e.g. `"anthropic"`, `"openai"`)
- `gen_ai.operation.name` — operation type (e.g. `"chat"`)
- `gen_ai.request.model` — the model name from `config.model.name`
- `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.total_tokens`
- Provider-specific cache-token attributes when available; for Anthropic,
  `gen_ai.usage.input_tokens` includes uncached, cache-read, and cache-creation
  input, with the breakdown in `gen_ai.usage.cache_read.input_tokens` and
  `gen_ai.usage.cache_creation.input_tokens`

**One prefix for everything LaunchDarkly owns: `launchdarkly.`** Anything that is
not an OTel semantic convention goes under it — `launchdarkly.config.key`,
`launchdarkly.variation.key`, `launchdarkly.run.id`, `launchdarkly.graph.key`,
`launchdarkly.environment.id`, `launchdarkly.graph.path`, `launchdarkly.operation.type`,
`launchdarkly.stream.abandoned`, `launchdarkly.run.cancelled` — and so do span names this SDK invents, such as
`launchdarkly.graph`.

`ld.ai.` is a different namespace with a different job: LaunchDarkly **metric and
event** keys live there (`$ld:ai:tool_call`, `$ld.ai.judge.*`,
`ld.ai.provider.error`). Reusing it for a span attribute is how the graph span
ended up with `ld.ai.graph.key` while the root carried `launchdarkly.graph.key` —
two names for one concept. Don't reintroduce it: a reader filtering on
`launchdarkly.` should see everything this SDK owns and nothing should hide
elsewhere.

**Failed tool spans.** An `execute_tool` span that ends ERROR also carries
`error.type` = `tool_error`, beside the recorded exception and never in place of it,
and writes no `gen_ai.tool.call.result` even with content capture on. `tool_error` is
for a tool that failed on its own. A tool call a cancellation stopped (an `AbortError`
or `APIUserAbortError`, a run whose signal aborted, a sibling still open when the run
aborted, or a stream the consumer abandoned) ends ERROR with `error.type` `cancelled`
and `launchdarkly.run.cancelled`, plus `launchdarkly.stream.abandoned` on abandonment;
it is never left UNSET. When a tool failed and the run was cancelled, cancellation wins.

**Content attributes** — written unless capture is off for the run. Each handler
resolves its effective `captureContent` when it runs: an explicit `true` or
`false` from the factory (or convenience wrapper), otherwise the process default
from `configure({ options })`, otherwise `true`. Factories leave the option unset
by default and read `handler.captureContent` at the start of each run, so a
`configure()` after construction applies. Every write goes through
`client/src/content.ts`, which takes the resolved flag as an argument:
- `gen_ai.system_instructions` — the system prompt, as a JSON part array
- `gen_ai.input.messages` / `gen_ai.output.messages` — the canonical
  `[{ role, parts }]` JSON from the OTel GenAI semconv
- `gen_ai.tool.definitions` — the catalog as offered to the model, not as
  configured
- `gen_ai.tool.call.arguments` / `gen_ai.tool.call.result` — on `execute_tool`
  spans. A string is written as is and anything else as JSON. A value that
  encodes to nothing (`null`, `undefined`, or an object whose `toJSON()` returns
  `null`) writes no attribute, and a value JSON cannot encode (a circular
  object, a `BigInt`, a non-finite number) is written with `String(value)`
- `gen_ai.prompt.{i}.role|content` / `gen_ai.completion.{i}.role|content` — the
  older flat shape, written alongside the canonical one because LaunchDarkly's
  trace view parses only this pair today

Span events are not a content carrier. OTEP 4430 deprecated the span-event
recording API, and the `gen_ai.content.prompt` / `gen_ai.content.completion`
events these handlers used to emit were read by nothing on the LaunchDarkly
side. The only event a handler emits is `feature_flag`, on the root, for
trace correlation. It carries `feature_flag.result.variant` (the served
variation key) whenever that key is non-empty; graph spans can have an empty
one, and then it is left off. It also carries `feature_flag.result.value`.
When `variables.__ldValue` is present, it is `JSON.stringify` of that raw
variation (messages or instructions, model, provider, `_ldMeta`, judge
configuration), the same string the LaunchDarkly OTel `TracingHook` writes
with `includeValue: true`. Otherwise it is `JSON.stringify` of the variation
key (for example `"\"opus\""`), and it is left off when there is neither.
The core client sets `__ldValue`, beside `__ld`, only when the handler that
runs has `captureContent` on (`ProviderHandler.captureContent`, the same gate
judge reasoning uses), so the raw config never reaches a capture-off handler.
A deferred judge carries its variation on `JudgeTask.judgeValue`, and
`runJudge` applies the same gate with the judge's handler. The
`launchdarkly.graph` root span has no single handler, so it gets the graph
flag's raw variation only when the process-wide default captures content.
It is not in `TrackData`, because `TrackData` is the `$ld:ai:*` event payload.
When `variables.ldContext` has a usable identity, that
event also carries `feature_flag.context.id` and `feature_flag.contextKeys`,
and the root span gets `context.contextKeys.<kind>`. Child spans must not.

That rule is about handlers. The core client emits one more event, on judge
`invoke_agent` spans only: `gen_ai.evaluation.result`, written by
`withJudgeEvaluation` in `client/src/conversation.ts`. It carries
`gen_ai.evaluation.name` and `gen_ai.evaluation.score.value` — a config key and
a number, no conversation content — and the same two keys are mirrored as span
attributes. It is defined by the GenAI semantic conventions and read by the
conversation view's turn badges, so do not "fix" it by deleting it.

The judge's reasoning, `gen_ai.evaluation.explanation`, is model-generated
prose about the user's conversation, which makes it a content attribute under
the rule above. It is written on the span and the event only when the judge
handler's effective capture flag is true (`handler.captureContent`, or the
process default for a plain function). The reasoning always reaches the caller
in `judgeResults`.

A judge runs after the graded handler has ended its span, so its spans start a
trace of their own, with their own `launchdarkly.run.id`. To tie them back,
`runJudges` (inline) and `runJudge` (deferred) wrap each judge's run in
`withSpanAttributes`, so every span of that run carries the graded run's
identity: `launchdarkly.judge.target.run.id`,
`launchdarkly.judge.target.config.key` and
`launchdarkly.judge.target.variation.key` (constants `LD_JUDGE_TARGET_*` in
`client/src/judges.ts`). Each is written only when the graded run's `TrackData`
has the value. They are identifiers, not content, so capture settings do not
gate them. The judge's metric event already carries the graded `runId` in its
`TrackData`; these attributes put the same link on the trace.

**Span status:**
- Set to OK on success.
- Set to ERROR and record the exception on failure. Re-throw the error after recording.

### Return Shape

The handler must return:

```
{ output?: string; usage?: Record<string, any> }
```

- `output` is the final text response from the model.
- `usage` should include token count fields. The client normalizes these common key variants automatically: `input_tokens`/`output_tokens`, `inputTokens`/`outputTokens`, `input`/`output`.

### Streaming (optional)

A handler package may implement real-time token streaming by passing a streaming generator as the **`stream` option** to `createHandler`. When present, `config().stream()` calls this instead of the blocking handler and forwards `chunk` events to the caller in real time.

**Type:**

```ts
stream?: (
  config: AiConfigRep,
  userInput?: string,
  toolHandlers?: Record<string, Function | NativeTool>,
  variables?: Record<string, any>,
) => AsyncGenerator<HandlerStreamEvent>
```

**`HandlerStreamEvent`** (from `@launchdarkly/ai-server`):

```ts
type HandlerStreamEvent =
  | { type: 'chunk'; text: string }          // text delta — yield one per streamed token
  | { type: 'done'; output?: string; usage: Record<string, any> }  // final event
```

**Requirements for the streaming generator:**

1. Yield `{ type: 'chunk', text }` for each token or text delta received from the provider.
2. Handle tool loops between stream turns: execute tool calls synchronously (or with `await`), then start the next streaming turn. Chunks from each turn are forwarded sequentially.
3. Yield exactly one `{ type: 'done', output, usage }` event as the last item. `output` may be omitted if the accumulated chunks are sufficient; `usage` should include token counts using any of the standard key variants (`input_tokens`/`output_tokens`, `inputTokens`/`outputTokens`, or `input`/`output`).
4. Manage the OTel span manually (`startSpan` / `span.end()`) rather than using `startActiveSpan`, since the generator yields across suspension points.
5. On error: record the exception (`span.recordException`), set status to `ERROR`, call `span.end()`, and re-throw.

**Example pattern:**

```ts
export function createMyProviderHandler(): ProviderHandler {
  return createHandler(
    ['MyProvider', 'messages'],
    async (config, userInput = '', toolHandlers = {}, variables = {}, history) => {
      // ... blocking implementation ...
    },
    {
      stream: async function* streamHandler(config, userInput = '', toolHandlers = {}, variables = {}, history) {
        const span = trace.getTracer('my-package').startSpan('my.stream');
        try {
          // ... stream from provider SDK ...
          for await (const chunk of providerStream) {
            yield { type: 'chunk', text: chunk.text };
          }
          yield { type: 'done', output: fullText, usage: { input_tokens: 10, output_tokens: 20 } };
          span.setStatus({ code: SpanStatusCode.OK });
        } catch (err) {
          span.recordException(err as Error);
          span.setStatus({ code: SpanStatusCode.ERROR, message: String(err) });
          throw err;
        } finally {
          span.end();
        }
      },
    },
  );
}
```

When a handler does **not** implement `stream`, `config().stream()` falls back to the blocking handler and emits its full output as a single `chunk` before the `done` event.

### Convenience Export (optional)

A handler package may optionally export a thin wrapper that pre-wires the handler into `config()`, for callers that only ever use one provider:

```
xxx(configKey: string, userInput: string, context: LDContext, options?: Omit<ConfigArgs, 'handler' | 'key'>) => Promise<ProviderResponse>
```

For example, `claudeAgents(configKey, userInput, context, options)` is equivalent to `config({ ...options, key: configKey, handler: createClaudeAgentsHandler() }).invoke(userInput, context)`.

The naming convention matches the package suffix: `claudeAgents`, `claudeMessages`, `openaiAgents`, `openaiMessages`, `langchainAgents`, `langchainMessages`, `vercelAgents`, `vercelMessages`, `googleAdkAgents`.

This is a convenience only — it is not required and must not contain any logic beyond wiring the handler.

### Graph Export (optional)

An agent-mode handler package may export a graph convenience wrapper:

```
xxxGraph(key, options) => { invoke(input, context, variables?): Promise<ProviderGraphResponse> }
```

For example, `claudeGraph(key, options)` is equivalent to `graph(key, { ...options, handlers: [createClaudeAgentsHandler()] })`.

Naming convention: `claudeGraph`, `openaiGraph`, `langchainGraph`, `vercelGraph`, `litellmGraph`, `googleAdkGraph`.

### Native Graph Adapter (optional)

An agent-mode handler package may export a native graph adapter function `to<Provider>(def, options)` that accepts a `GraphDefinition` from `resolveGraph()` and builds a framework-native execution structure (e.g. OpenAI Agents SDK swarm, LangGraph state machine, Claude code-agents graph). This allows the graph topology to be expressed in LaunchDarkly flags while execution is handled by the provider's own framework.

Current adapters:
- `toClaudeAgents(def, options)` — exported from `@launchdarkly/ai-claude-agents`
- `toOpenAIAgents(def, options)` — exported from `@launchdarkly/ai-openai-agents`
- `toLangGraph(def, options)` — exported from `@launchdarkly/ai-langchain-agents`
- `toVercelAgents(def, options)` — exported from `@launchdarkly/ai-vercel-agents`
- `toLiteLLMAgents(def, options)` — exported from `@launchdarkly/ai-litellm-agents`
- `toAdkAgents(def, options)` — exported from `@launchdarkly/ai-google-adk-agents`

---

## Claude Provider Built-ins (`@launchdarkly/ai-claude-agents`)

The Claude agents package exports pre-constructed `NativeTool` sentinels for Claude Code built-in capabilities. Place these as values in `toolHandlers` to enable the corresponding native Claude tool without writing a handler function. Like any tool, a native tool is enabled only for a variation whose `config.tools` has its `toolHandlers` key; registering it is not enough:

| Export | Claude SDK tool name |
|---|---|
| `ClaudeBash` | `Bash` |
| `ClaudeRead` | `Read` |
| `ClaudeEdit` | `Edit` |
| `ClaudeWrite` | `Write` |
| `ClaudeGlob` | `Glob` |
| `ClaudeGrep` | `Grep` |
| `ClaudeWebFetch` | `WebFetch` |
| `ClaudeWebSearch` | `WebSearch` |
| `ClaudeTodoWrite` | `TodoWrite` |
| `ClaudeNotebookEdit` | `NotebookEdit` |

Example:

```ts
import { ClaudeWebSearch, ClaudeBash } from '@launchdarkly/ai-claude-agents';

const response = await graph('my-flag', {
  handlers: [createClaudeAgentsHandler()],
  toolHandlers: {
    'web-search': ClaudeWebSearch,
    'run-bash':   ClaudeBash,
  },
}).invoke(userInput, context);
```
