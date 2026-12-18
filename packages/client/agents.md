# Agent Guide — `@launchdarkly/ai-server` (Core Client)

This document describes what the core client package owns, what it exports, and what invariants agents must respect when modifying it or reading its contracts to implement handler packages.

---

## Role

This is **Tier 0** — the foundation. It owns:
- The LaunchDarkly client singleton and lifecycle
- The telemetry pipeline (OTel via `@opentelemetry/sdk-trace-node` + `@opentelemetry/exporter-trace-otlp-http`)
- All shared TypeScript types (`AiConfigRep`, `Tool`, `ProviderHandler`, etc.)
- The primary runtime entry point: `config()`
- Utility helpers: `parseTemplate`, `parseJSONWithPossibleFences`

No other `@launchdarkly/ai-*` package may define or duplicate these. They import from here.

---

## File Map

| File | Responsibility |
|---|---|
| `src/conversation.ts` | `withConversationId`, `ConversationIdSpanProcessor` — stamps `gen_ai.conversation.id`; `withSpanAttributes` (stamp a caller-supplied attribute set, write-if-absent, on SDK spans) and `countSdkSpans`, which know no feature |
| `src/sdk-info.ts` | `$ld:ai:sdk:info` package registry and flush |
| `src/lifecycle.ts` | `initClient` (options or BYOC overloads), `getClient`, `shutdown`, `waitForTelemetry`, `shutdownTelemetry`, `extractVariation` |
| `src/sdk-options.ts` | `configure` and the `SDKOptions` it stores on the lifecycle singleton; the internal resolvers (`effectiveCaptureContent`, `captureContentFor`) every content gate reads, and the invocation latch (`noteAiInvocation`) that stops `configure` changing options after the first AI call |
| `src/client.ts` | `config()` |
| `src/tracking.ts` | `executeAndTrack`, `executeAndStream`, `wrapToolHandlers` |
| `src/graph.ts` | `graph()`, `resolveGraph()` |
| `src/types.ts` | All shared TypeScript types — including owned `LDContext`, `LDClientInterface`, `LDClientInterface` — plus the Agent Skills value types, their freezing factories, and `parseAiConfig`'s validators |
| `src/utils.ts` | `parseTemplate`, `parseJSONWithPossibleFences`, `createHandler` |
| `src/registry.ts` | `Registry`, `globalRegistry`, `compose` |
| `src/shutdown-hooks.ts` | The cleanup hooks `shutdown()` runs — how `lifecycle.ts` clears feature state (Agent Skills') without importing it |
| `src/skills-core.ts` | Agent Skills internals shared by the two layers above it: the store and telemetry seams, module state, integrity verification, store resolution |
| `src/skills.ts` | `skillRefs`, the content accessors, `InMemorySkillStore`, and the documented test-injection hooks |
| `src/skills-fdv2.ts` | Agent Skills delivery transport — the FDv2 protocol, the wire-key/`version` translation, the held object set, and `LaunchDarklySkillStore`. Sits **below** the store seam; imports `skills-core` only, and nothing imports it |
| `src/skills-watch.ts` | Agent Skills eager re-reconcile — `watchSkills` / `SkillWatcher`, wiring the store's change listener, and for a `SkillSource` the base client's `update:<key>` events, to `writeSkills`. Sits **above** `skills-fs` and modifies none of it |
| `src/skills-source.ts` | `configSkills` — the `SkillSource` that evaluates one AI Config. With `skills-watch`, the only skills module that imports `lifecycle`, and only for `getClient` |
| `src/skills-fs.ts` | `writeSkills` — the manifest format, on-disk filenames, and reconcile semantics. Recognizes a `SkillSource` by shape alone and never imports `skills-source` |
| `src/evaluations.ts` | Evaluations from Code — `initEvaluations`, `EvaluationsModule.run()` and its argument validation and orchestration, the public option and result types |
| `src/evaluations-api.ts` | Evaluations from Code — the retrying management API client, its injectable `Transport` seam, `EvaluationsError`, and the strict-JSON check |
| `src/evaluations-runner.ts` | Evaluations from Code — the management API operations, row rendering, handler config, the generation phase, event payloads and flushing, and summary parsing. `canonicalJson` is RFC 8785 (JCS), the form `eventId` and `contentHash` hash in every SDK; the Python SDK's `evaluations/canonical_json.py` produces the same bytes |
| `src/evaluations-spans.ts` | Evaluations from Code — the spans `run()` exports per row: the `launchdarkly.dataset_row` root, the row binding (`gen_ai.conversation.id` as the UUIDv5 of `{runId}:{rowIndex}`, `launchdarkly.evaluation_run.*`), the `chat` / `execute_tool` spans written for a plain function, and the `evaluate` spans. Built on the feature-neutral `withSpanAttributes` and `countSdkSpans` in `conversation.ts`, which name none of its attributes |
| `src/evaluations-tools.ts` | Evaluations from Code — `EvalTool` (inline and library), tool validation, and `tools.get()` |
| `src/evaluations-criteria.ts` | Evaluations from Code — `Judge`, `Scorer`, `Criterion`, validated where constructed, and the `criteria` entries pinned on the create body |
| `src/evaluations-scoring.ts` | Evaluations from Code — the evaluation phase: judge resolution and handler selection, judge and scorer invocation, criterion event payloads |
| `src/judge-scoring.ts` | The judge contract every judge path shares: `FORMATTING_INSTRUCTIONS`, the one `message_history` builder, and `{score, reasoning}` parsing. `judges.ts` and the evaluations harness both use it, so the paths cannot drift. Non-string values are rendered by `toolResultString` (JSON), never in another language's text form |
| `src/trajectory.ts` | Tool-call trajectory capture and rendering — `TrajectoryRecorder` (one per online invocation in `tracking.ts`, one per evaluation row offline), `exposedToolKeys`, and `renderTrajectory`, the text a judge reads in `message_history`. `HANDOFF_TOOL_PREFIX` is defined here once and used by `tracking.ts` and `graph.ts` |
| `src/safe-fs.ts` | Symlink-refusing filesystem primitives. Knows nothing about skills; owns the single interceptable rename and unlink call sites |
| `src/index.ts` | Public barrel — the package root, and the only surface handler packages import from |
| `src/shadow-requests.ts` | Shadow requests — `runShadow`, the evaluation that keeps `shadowConfiguration`, the `$ld:ai-shadow:*` key mapping, sampling, timeouts, and judges on the shadow. `config()` (`client.ts`) runs them |
| `src/shadow-requests-deprecated.ts` | The deprecated experimental `shadowConfig` and `runShadow`, which delegate to `config()` and the core `runShadow` |
| `src/code-defined.ts` | Code-defined prompts and agents: `ResolveOptions`, `ResolvedSource`, and `resolveCodeDefinedInternal`, the internal entry point the framework packages share: the one evaluation (`variationDetail`), the linked-variation decision (including `_ldMeta.managedInCode`: only `false` makes the linked variation LaunchDarkly's, which then runs like any other variation), the fallback rows and their once-per-process logging, the drift signal, and one `CodeRun` per run (events, the `invoke_agent` root, judges and shadows in the background (a macrotask after success, or after `releaseAfterSuccess` when the package called `holdAfterSuccess`, bounded by `runTimeoutSeconds`), `CodeRun.fail(error, { type?, cancelled? })`, which a package calls the moment it observes a failure and which tracks the usage accumulated so far as the normal token events, once (skipped when 0), unlike `config()`, with `error.type` from `failureErrorType` and `http.response.status_code` from `markSpanFailed`, the same helpers `config()` uses, and the end-of-run fallback for a run that reports nothing more: `runTimeoutSeconds`, default 600, `FinalizationRegistry`, `shutdown()`, and `beforeExit`, which also flushes the client). A package's `onUnfinished` cleanup may return a promise, which the fallback awaits for at most `UNFINISHED_CLEANUP_MS` (2 seconds) before it sends the run's events; `shutdown()` awaits what its hooks return before telemetry shuts down and the client flushes, and a run's events go to the client it started on. Time options are in seconds and converted to milliseconds only at the timer |
| `src/resolve-prompt.ts` | `resolvePrompt`, `ResolvedPrompt`, `ResolvePromptArgs` — the prompt form, and the response readers its `track` uses |
| `src/experimental.ts` | Experimental barrel — `@launchdarkly/ai-server/experimental`. Exports only the deprecated shadow request names (`shadowConfig`, `runShadow`) |

The Agent Skills module dependencies run **one way only**:

- `types` ← `skills-core` ← `skills`, and `types` + `safe-fs` + `skills-core` ← `skills-fs`. `skills-core.ts` imports neither `skills.ts` nor `skills-fs.ts`.
- `skills-fdv2.ts` sits *below* the seam and imports only `skills-core` + `types`; nothing imports it.
- `skills-watch.ts` sits *above* `skills-fs` and imports it without being imported back.

Do not add an edge that closes a cycle. The store and the emitter live in `skills-core.ts` so the accessor and filesystem layers cannot disagree about whether one is configured.

---

## Agent Skills — the delivery transport, and the one field that will bite you

`LaunchDarklySkillStore` speaks LaunchDarkly's SDK-facing FDv2 channel (`GET /sdk/poll`, `GET /sdk/stream`, server-side SDK key in `Authorization`, a `basis` param once a payload has committed, `If-None-Match`/304). It sits below the seam and produces raw objects in the shape `SkillStore` documents; **nothing above the seam knows it exists**. If a transport change seems to require editing an accessor, verification, or `writeSkills`, the adapter boundary is wrong.

**The skill's version is in the object's `key`. `version` is the payload's.** Each version of a skill is its own object on the wire, identified as `<key>:<version>`:

```json
{"key":"pdf-extraction:3","kind":"skill","version":42,
 "object":{"contentType":"text/markdown","content":"…","contentHash":"…","name":"…"}}
```

The `3` after the delimiter is what a `{key, version}` reference pins; it becomes the seam's `version`, under the seam key `pdf-extraction`. `version` (42) is the version of the *payload*, and moves when anything in the environment moves, including an unrelated flag. Reading it as the skill's version fails **silently**: the object verifies, the hash matches, and the caller gets content under a meaningless version. Objects carry only `key`, `kind`, `version` and `object`, like a flag, so there is no other field to read.

- `splitWireKey` is the only place the wire key is read. `seamObjectFromPut` and `tombstoneFromDelete` both go through it, and the `version translation` suite asserts both directions.
- A wire key that will not split cleanly is *held*, not dropped (version-less, or with the offending text as its version), so verification withholds it as `invalid_version` under a key the caller recognises. Only a key with nothing before the delimiter is dropped.

**Skills are identified by `kind === 'skill'`; other kinds are ignored, not rejected.** Object kinds are open strings, and a skill arrives under the bare kind its producer registered. With the `kinds` declaration below, flag and segment objects should not arrive at all, but the skip stays and stays tested: throwing on an unknown kind would turn a payload that gained a new object kind into a permanent reconnect loop — a flag-delivery outage caused by a skills rollout.

**Every request declares `kinds=agent-skill`.** Delivery defaults to flags, so without it the store is served the flag payload and holds no skills while reporting healthy. It also narrows the connection to the one payload `ProtocolReader` is built for; otherwise a skill-enabled environment assigns two, and the reader warns and reads only the first. `FDV2_PAYLOAD_KIND` (the payload) and `FDV2_OBJECT_KIND` (the objects inside it) are different strings, asserted apart by source text so an alias cannot pass.

**No `mv` parameter.** It selects the *flag* data model, and delivery ignores it for non-flag payloads.

**HTTP 422 is fatal.** Delivery answers 422 when a connection's declared kinds exclude every payload assigned to it, and chose a non-400 4xx because LD SDKs treat those as terminal. `classifyStatus` returns a `FatalTransportError` and the normal give-up path runs: `failed` and `lastError` are set, `waitForSkills` resolves `false` at once, and `connectionFailures` is left untouched (it counts consecutive *recoverable* failures, and a fatal never retries).

**Polling and streaming have different default hosts.** `GET /sdk/poll` uses `SKILLS_DEFAULT_BASE_URI` (`sdk.launchdarkly.com`) and `GET /sdk/stream` uses `SKILLS_DEFAULT_STREAM_URI` (`stream.launchdarkly.com`), as in the base server-side SDK. The fake endpoint serves both from one origin, so tests cannot catch a stream request sent to the polling host. A lone `baseUri` applies to both, since a relay or private instance usually serves both from one host; `streamUri` overrides the stream origin on its own. When neither option is given, the constructor reads `LD_BASE_URI` / `LD_STREAM_URI` (blank is unset) in their place and applies the same rule; an option given turns the environment off for both, and `requireHttpsUri` names the variable when its value is refused.

**Changes commit at `payload-transferred`, not as objects arrive.** A payload version is the unit of consistency. A half-applied full transfer would publish a state the server never described and briefly empty the store, which with pruning on deletes skill files. An interrupted transfer keeps last known good. Listeners fire once per changed object, all at `payload-transferred` — which is why `watchSkills` debounces.

**A commit is the only thing that publishes a first payload, and a 304 is not one.** `isInitialized()` — the fact `writeSkills('*')` authorizes a prune on — goes true when a payload *commits*, so every other answer has to stop short of claiming one. A `payload-transferred` that applied nothing reports neither a commit nor an up-to-date answer, and does not adopt the selector of a payload it never applied: a `none` intent that no object followed builds no pending set, nor does an `intentCode` this SDK does not recognise, and a foreign payload's contents are declined. A poll adopts the response `ETag` only from a body that completed an exchange — a commit, or a `none` intent, which is the server saying the content held is what the etag describes; an unrecognised intent says the opposite, since the body carried objects `ignoreUnderUnknownIntent` dropped, and leaving that poll unconditional is what keeps the body arriving and the warning repeating instead of silenced behind a 304. And a 304 *confirms* the payload held rather than establishing one, because the exchange it stands in for cannot establish one either. Loosen any of the three and the other two carry a store that received nothing into a prune of every managed `SKILL.md` on disk: an empty committed set reads as an environment that revoked every skill, and a 304 carries nothing to notice it on. There is no cached basis to make it safe — `basis` and `etag` both start `null` with no injection point, so a 304 reaching a store that holds nothing takes a server answering a request that carried no etag at all.

**`objectsRevoked` counts revocations, not tombstones.** A full transfer revokes by omission, so `payloadTransferred` diffs the committed set against the pending one and pushes departures into `changes` as tombstones per `(key, version)`: a listener that reads versions needs both halves of a version move. The counter, which operators alert on, counts only a key the payload dropped altogether; a key surviving under a new version was not revoked. `keysFullyRevoked` is where the two granularities part.

**The first payload intent is read, and assumed to be the skill payload.** The `kinds` declaration narrows the connection to one payload and the protocol says to ignore all but the first intent, so `payloads[0]` is read. The risk: an `xfer-full` for *another* payload would start an empty pending set, and the next `payload-transferred` would publish it — every skill revoked, and with pruning on, files deleted.

- `ProtocolReader` therefore learns the skills payload (from the intent's `id` or the `(p:<id>:<version>)` selector) and declines a transfer of any other: one warning, counted in `diagnostics.payloadsIgnored`, last known good kept.
- A transfer that names no payload is applied, since one-payload delivery is the common case.
- The first transfer on a connection has nothing to compare against; the separate warning on a multi-payload intent covers it.

**A hashless object is held, not dropped.** Verification withholds it as `missing_content_hash`, and the transport makes that loud: an error per object, a summary each time the held store becomes wholly hashless or its withheld set changes, and `diagnostics.hashlessObjects`. Dropping it would report `absent` — indistinguishable from "no such skill" — and let a prune delete the last known-good copy on disk. Never synthesize a hash from the delivered content; that verifies nothing.

- Neither error repeats for a payload re-delivered unchanged, which matters in polling mode, where the same payload arrives every interval.
- What has been reported is tracked in each `ProtocolReader`'s own `HashlessMemory` (exposed to tests as `_warnedHashless`): per store, so two stores in one process do not suppress each other's reports, and capped, so a frequently versioned environment cannot grow it without bound.

**`SkillObjectSet.snapshot` collapses to one object per key, keyed by the bare skill key.** `<root>/<key>/SKILL.md` is a single path, so a whole-store consumer must see one object per key; otherwise a `'*'` reconcile writes one path twice and `allSkills` returns two versions of a skill. Both consumers also collapse for themselves through `newestByKey`, because the seam admits any store. The keys must be skill keys, not wire `key:version` keys, because `writeSkills('*')` derives its prune keep-set from them. `getObject` still resolves a pinned version from the full set.

**There is one network timeout.** `readTimeoutSeconds` is applied, converted by `secondsToMs`, through a `ReadDeadline` composed with the store's abort signal, so connect, headers and each body read share it. Its default is per mode: `DEFAULT_POLL_TIMEOUT_SECONDS` for a whole poll request, `DEFAULT_STREAM_READ_TIMEOUT_SECONDS` for the gap between reads on a stream (tripping it on a quiet stream *reconnects*). The `timeouts` suite measures the bound against a socket that accepts and never answers. Do not add a separate connect timeout.

**Every `LaunchDarklySkillStore` time option is in seconds**, as in the Python SDK and the base Node SDK: `pollIntervalSeconds`, `readTimeoutSeconds`, `initialBackoffSeconds`, `maxBackoffSeconds`, and `waitForSkills({ timeoutSeconds })`. `watchSkills`' `debounceMs` is the one millisecond option in the skills API.

- Values stay in seconds until `secondsToMs` at the `setTimeout` or `ReadDeadline` they set. It rounds rather than truncates (`1.005 * 1000` is `1004.9999999999999`) and floors a positive option at 1 ms, so a sub-millisecond value never becomes a zero delay. Validate in seconds, before converting.
- A unit change is a rename, never a reinterpretation of an existing name. The retired `...Ms` option keys are not read.
- `waitForSkills` takes an options object because a positional argument cannot be renamed: `waitForSkills(10_000)` would silently become almost three hours. A bare number rejects with a `TypeError` naming the new form.

**A body read that fails is recoverable; a protocol-reader or dispatch error is not.**

- `iterSse` wraps read failures (a reset, a truncated chunk, the read deadline) as `RecoverableTransportError`, since a live stream dies mid-body far more often than it refuses to open. The delivery loop treats anything else as a bug and stops for the process lifetime.
- A known streamed event whose `data` is not JSON is a `RecoverableTransportError` too, never skipped. Skipping it let the `payload-transferred` after it commit the transfer without it and advance `basis` past it, so a lost `delete-object` kept a revoked skill served and the reconnect never asked for it again, and a lost `put-object` in an `xfer-full` revoked that skill by omission. Ending the connection abandons the in-flight payload, and the reconnect resumes from the last committed basis, as js-sdk-common's `PayloadStreamReader` does (it reports `InvalidData` and the streaming processor stops the source). Both cases have a store-level test.
- Only the events in `EVENTS_WITH_DATA` (the six `ProtocolReader.handle` reads) are parsed. A `heart-beat` or an unknown event is yielded with `null` data, so its data cannot end the connection: unknown events are ignored by contract, and `PayloadStreamReader` attaches handlers to those six only. Empty data on one of the six is not JSON either and ends the connection the same way (`PayloadStreamReader` reports a known event with no data as an error too): read as `null`, a `delete-object` would be ignored and a `payload-transferred` would commit with no selector.
- A put or delete that is valid JSON but has no usable `key` is warned and ignored. Its transfer still commits, so a keyless `delete-object` loses its revocation, and a keyless `put-object` in an `xfer-full` revokes that skill by omission (and `writeSkills('*')` prunes it). Base `ldclient` interrupts instead. Interrupting is not strictly safer, because a server that keeps resending the object would then block every later change, so the rule was kept at promotion. Two protocol-reader tests pin it, so changing it fails them.
- An error thrown by the consumer's loop body while the generator is suspended at a `yield` passes through unwrapped, so a bug still surfaces as one.
- A poll body or streamed event over `MAX_RESPONSE_CHARS` is a `FatalTransportError`, not a read failure, and takes the give-up path like a 422 (`failed` and `lastError` set, `connectionFailures` untouched). The size belongs to the environment, so a retry would re-download up to 64 Mi characters on every backoff step, from every process, and never set `failed`.
- Every retry delay is clamped to `maxBackoffSeconds` and floored at `initialBackoffSeconds`, so `Retry-After: 0` cannot cause a tight reconnect loop. A blank `Retry-After` means "no delay given", not zero (`Number("")` is `0`).

**What resets the failure counter, and what escapes it.** The counter is reported as `connectionFailures`; it bounds nothing, and it no longer drives the backoff (see the next paragraph). Recoverable failures are retried for the life of the store, and there is no `maxConsecutiveFailures` option: a count bound would turn a short outage into a process that never sees another revocation. Only a fatal status stops delivery.

- **It resets only on a completed exchange** — a committed payload, or a `none` intent — not when a connection returns. A stream only ever ends by being dropped, so resetting on return would count every healthy, server-recycled connection as a failure.
- **`none` counts** because a reconnect whose basis is already current is answered with `none` and commits nothing; requiring a commit would report a healthy stream for an environment whose skills never change as failing.
- **A parsed `xfer-full` or `xfer-changes` intent does not reset it.** A server that announces a transfer and drops before `payload-transferred`, every time, has delivered nothing, and would otherwise read as healthy in `connectionFailures` for as long as it kept doing so (pinned by the `counts each drop of a server that announces a transfer and drops` test).
- **A non-catastrophic `goodbye` is exempt from the counter** only on a connection that completed such an exchange, tracked per attempt by `reachedServer`. Otherwise a server that says goodbye before sending any intent could reconnect without limit, never reaching `diagnostics` or `failed`. An exempt `goodbye` sets no `lastError` and logs nothing above debug: `ProtocolReader` cannot tell a recycle from a failure, so it logs the goodbye at debug and leaves the warning to the delivery loop, which warns only for a disconnect that counts.

- **A catastrophic `goodbye` is recoverable and always counted.** It sets `lastError`, logs at error level whatever `silent` says, and is never `expected`, so it counts even after a completed exchange. It is not fatal: neither js-sdk-common's protocol handler nor `StreamingProcessorFDv2` reads `catastrophe`, and the streamer sets it on its own connection-error path, so a fatal reading stopped delivery, revocations included, until `start()`.

Keep both halves — the reset rule and the `reachedServer` qualifier.

**The backoff step is not the failure counter.** `backoffAttempt` advances on every reconnect after a failure or a dropped stream, a `goodbye` recycle included, and returns to the first step only when the stream that just ended had been open for `BACKOFF_RESET_INTERVAL_MS` (60 s, as js-core's `Backoff` and the Python SDK's `BACKOFF_RESET_INTERVAL`), or when a poll completes (`pollIntervalSeconds` already spaces polls). Resetting it on a commit or a `none` instead would let a degraded server that answers and then drops be reconnected at `initialBackoffSeconds` by every process for as long as it stayed degraded, and with no failure bound nothing else would stop that. The interval is not an option; tests shorten it through the instance's `_backoffResetIntervalMs`.

**The SDK key goes only where it was pointed, enforced in two places.** Every request carries the server-side SDK key in `Authorization`.

- `requireHttpsUri` checks both `baseUri` and `streamUri` in the `LaunchDarklySkillStore` constructor (after the lone-`baseUri` resolution, even with an injected `Requester`): `https://` with a host, or plain `http://` to loopback only (`localhost`, `127.0.0.1`, `::1`, where the test doubles listen). Anything else throws with a message naming `https://` and the defaults.
- Both fetches in `FetchRequester` use `redirect: 'manual'`, because `fetch`'s default `'follow'` copies `Authorization` onto whatever host `Location` names. Any 3xx — same host included, and an `opaqueredirect` if the runtime produces one — is a `FatalTransportError` through `classifyStatus`, handled exactly like 401/403. A 304 is not a redirect and is settled first.

The Python SDK enforces the same pair with the same wording; change both or neither.

**HTTP 400 is recoverable once, and only when there was state to drop.** The `basis` selector and the `If-None-Match` etag are the only client state in a request.

- A 400 on a request carrying either arrives as `StaleRequestStateError`: the state is dropped and a full transfer is requested from scratch. A second 400 is fatal.
- A 400 on a request carrying neither is fatal at once; a retry would be byte-identical.
- Do not make 400 unconditionally fatal: a stale selector would strand delivery for the process lifetime. 405, 406, 414 and 501 stay fatal.

**`close` aborts the signal, not just a flag.** The delivery task is awaiting a stream read, so a flag it never checks would leave a healthy stream running until exit. The store's signal is the parent of every `ReadDeadline`, so one abort reaches a pending connect and a pending read alike; a closing store is not reported as a failure. Every backoff and deadline timer is `unref`ed, so a background store never keeps `node` up. The `waitForSkills` timer is the exception and stays referenced: during an outage nothing else holds the process, so an unreffed wait let `node` exit mid-`await` (exit 13 under ESM top-level await, exit 0 without running the next line in CommonJS). It is bounded by the timeout and cleared when the wait is released.

**The store refuses two things loudly rather than degrading.**

- `addListener` throws for any kind but `'skill'`, in `LaunchDarklySkillStore` and `InMemorySkillStore` alike: a listener on another kind would silently never fire. `removeListener` accepts any kind, so a consumer can detach unconditionally.
- `close` is final: `start` throws afterwards rather than opening a second delivery loop. A store that gave up on its own is different: `start` runs delivery again with the failure count and backoff started over, and clears `failed`, and is a no-op while delivery is running. Closing leaves `failed` as `null` (it is the caller's decision, not a delivery failure), and both a closed store and one that gave up answer `waitForSkills` immediately.

---

## Public Exports (`src/index.ts`)

This block is **generated from `src/index.ts`, verbatim and in its order** — it is not a curated
summary. Regenerate it rather than hand-editing, or it drifts from `index.ts`.

```ts
export type { AiConfigRep } from './client.js';
export { config, configInternal } from './client.js';
export type { ResolvedSource, ResolveOptions } from './code-defined.js';
export { resolveCodeDefinedInternal } from './code-defined.js';
export type { ContentCaptureOptions, SpanMessage, SpanMessagePart, ToolDefinitionInput } from './content.js';
export {
  langChainContentText,
  langChainFinishReasons,
  langChainSpanMessages,
  setInputContentAttributes,
  setOutputContentAttributes,
  setToolCallContentAttributes,
  setToolDefinitionAttributes,
  textMessage,
  toolResultString,
  toSemconvFinishReason,
} from './content.js';
export {
  ConversationIdSpanProcessor,
  setConversationIdIfAbsent,
  withConversationId,
} from './conversation.js';
export type {
  AIConfig,
  CriterionSummary,
  DatasetRow,
  EvalRunResult,
  EvalVerdict,
  GenerationConfig,
  GenerationMode,
  GenerationOverrides,
  InitEvaluationsOptions,
  InlineDatasetRow,
  RunOptions,
  RunSummary,
} from './evaluations.js';
export { EvaluationsError, EvaluationsModule, initEvaluations } from './evaluations.js';
export type { Criterion } from './evaluations-criteria.js';
export { Judge, Scorer } from './evaluations-criteria.js';
export { EvalTool } from './evaluations-tools.js';
export { graph, graphInternal, resolveGraph } from './graph.js';
export type { CanonicalTurn, ConfigTurn } from './history.js';
export {
  anyMultimodal,
  composeHistory,
  contentToText,
  hasMultimodalContent,
  imageBlockToUrl,
  isContentBlocks,
} from './history.js';
export { buildJudgeTasks, runJudge } from './judges.js';
export type { InspectConfigResult } from './lifecycle.js';
export {
  getClient,
  initClient,
  inspectConfig,
  inspectConfigInternal,
  shutdown,
  shutdownTelemetry,
  waitForTelemetry,
} from './lifecycle.js';
export { compose, globalRegistry, Registry } from './registry.js';
export type { ResolvedPrompt, ResolvePromptArgs } from './resolve-prompt.js';
export { resolvePrompt } from './resolve-prompt.js';
export { registerAiSdkPackage } from './sdk-info.js';
export { configure, effectiveCaptureContent, noteAiInvocation } from './sdk-options.js';
export { reportUsage } from './sdk-usage.js';
export { runShadow } from './shadow-requests.js';
export {
  allSkills,
  getSkill,
  getSkillResult,
  getSkills,
  InMemorySkillStore,
  setSkillStore,
  skillRefs,
  skillRefsInternal,
} from './skills.js';
export type {
  FDv2Mode,
  FDv2SkillStoreOptions,
  LaunchDarklySkillStoreMode,
  LaunchDarklySkillStoreOptions,
  StoreDiagnostics,
} from './skills-fdv2.js';
export {
  FDv2SkillStore,
  LaunchDarklySkillStore,
  SKILLS_DEFAULT_BASE_URI,
  SKILLS_DEFAULT_STREAM_URI,
} from './skills-fdv2.js';
export type { WriteSkillsOptions } from './skills-fs.js';
export { MANIFEST_FILENAME, MANIFEST_VERSION, SKILL_FILENAME, writeSkills, writeSkillsInternal } from './skills-fs.js';
export { configSkills } from './skills-source.js';
export type { WatchSkillsOptions } from './skills-watch.js';
export { SKILLS_DEFAULT_DEBOUNCE_MS, SkillWatcher, watchSkills } from './skills-watch.js';
export { makeGraphTrackData, makeNodeTrackData, makeRunTrackData } from './tracking.js';
export type {
  ConfigArgs,
  ConfigMessage,
  ContentBlock,
  GraphArgs,
  GraphDefinition,
  GraphEdge,
  GraphNode,
  GraphOptions,
  GraphStreamEvent,
  GraphTopology,
  HandlerStreamEvent,
  ImageContentBlock,
  JudgeCallResult,
  JudgeRunResult,
  JudgeTask,
  LDClientInterface,
  LDContext,
  LDMultiKindContext,
  LDSingleKindContext,
  LDUser,
  Message,
  MessageContent,
  OnUnavailable,
  ProviderGraphResponse,
  ProviderHandler,
  ProviderResponse,
  ProviderSetupFn,
  RawSkillObject,
  ReconcileAction,
  ReconcileActionKind,
  ReconcileReport,
  RegistryInput,
  RouteResult,
  RunNodeOptions,
  SDKOptions,
  ShadowResult,
  ShadowTask,
  Skill,
  SkillOutcome,
  SkillOutcomeReason,
  SkillReference,
  SkillSource,
  SkillStore,
  StreamEvent,
  TextContentBlock,
  TokenUsage,
  Tool,
  ToolHandlerFn,
  TrackData,
  TraverseVisitor,
  VariationMeta as LDVariationMeta,
} from './types.js';
export {
  createSkill,
  createSkillOutcome,
  createSkillReference,
  createSkillSource,
  GraphTopologySchema,
  NATIVE_TOOL_KEY,
  NativeTool,
} from './types.js';
export type { RunUsage, SpanUsage } from './utils.js';
export {
  addCachedTokensToInput,
  camelizeModelParameters,
  collapseMessagesToInstructions,
  createHandler,
  createHandlerInternal,
  createRunUsage,
  endSpanOnce,
  isFunctionTool,
  langChainSpanUsage,
  normalizeModelParameters,
  omitModelStamps,
  parseJSONWithPossibleFences,
  parseTemplate,
  pickForwardedModelParameters,
  setLdSpanAttributes,
  setModelIdentityAttributes,
  setUsageSpanAttributes,
  validateMaxRetries,
} from './utils.js';
```

## Experimental Exports (`src/experimental.ts`)

Published as `@launchdarkly/ai-server/experimental` (a subpath in `package.json` `exports`, built
alongside the root by `tsup.config.ts`). Names here may change in a minor release and are **absent
from the package root**. No feature is experimental now. Agent Skills, Evaluations from Code and
shadow requests were promoted to core. The experimental shadow request names are deprecated and
kept until the next major release.
`@launchdarkly/ai-node/experimental` re-exports this entry point. Generated from
`src/experimental.ts` the same way as the block above.

```ts
export {
  runShadow,
  type ShadowConfigArgs,
  type ShadowResult,
  type ShadowTask,
  shadowConfig,
} from './shadow-requests-deprecated.js';
```

### Shadow requests (`src/shadow-requests.ts`)

`config()` evaluates the served variation with its reason and keeps its `shadowConfiguration` apart.
After the served variation succeeds, it runs each sampled shadow variation of the matched rule or
fallthrough in the background on the same input, or, with `skipShadows: true`, returns them as
`shadowTasks` (on the `done` event for `stream()`). `shadowTimeoutSeconds` (default 30) and a
task's `timeoutSeconds` are in seconds; they become milliseconds only at the `setTimeout` in
`withDeadline`. The deprecated `shadowConfig` keeps `shadowTimeoutMs` and divides it by 1000.
A timeout is a cancellation: `withDeadline` aborts the `signal` on the run report, which each
handler gets back from `reportSpentUsage` and passes to its provider calls, then, when the handler
called `reportSpentUsage`, waits up to two seconds for it to settle before it rejects with
`timeout`, so the shadow's spans end `cancelled` and its spent tokens are known. A handler package
must pass that signal on.
A shadow's events use the `$ld:ai-shadow:*` keys instead of `$ld:ai:*` (a key already under
`$ld:ai-shadow:` is unchanged), and they carry `isShadow: true` plus the served call's `runId`. The
shadow variation's judges score the shadow's answer, and their scores and judge model calls are also
sent under `$ld:ai-shadow:*`. `runShadow()` (package root) runs a `ShadowTask` on a worker. User docs:
[Shadow requests](README.md#shadow-requests).

The stage rules, which every change here must keep:

- **Core never names experimental.** No root export, core type, function signature, or option may
  mention an experimental name.
- **An experimental field never fails a core call.** Experimental code may import core freely.
- **Core reaches feature state only through an internal hook**, and a failure there is caught and
  logged, never thrown into the core call. `lifecycle.ts` never imports a feature module: the module
  registers its cleanup with `registerShutdownHook` (`src/shutdown-hooks.ts`) when it loads, and
  `shutdown()` runs whatever is registered. Agent Skills registers one from `skills-core.ts` under the
  name `Agent Skills` (the root loads it, and a test asserts so), and shadow requests register
  `Shadow requests` from `shadow-requests.ts`, which the root loads too.
- **Both entry points are in the API report.** `etc/ai-server.api.md` (root) and
  `etc/ai-server-experimental.api.md` are checked in; CI runs
  `yarn api:check` for every package. After an intended surface change run
  `yarn workspace @launchdarkly/ai-server api:update` (or `yarn api:update` from this directory) and
  commit both reports.
- **Promotion to core** (done for Agent Skills and Evaluations from Code, before 1.0) moves the feature's names from
  `src/experimental.ts` to `src/index.ts` with the same spelling, and removes them from the
  experimental entry point; this is a breaking change (`!` in the PR title). Also remove the
  feature's rows from `changelog-sections` in `release-please-config.json`, and update both API
  reports. A test asserts the skills and evaluations names are in the root report and not in the
  experimental one.

Agent Skills still keeps one rule from its experimental stage: `AiConfigRep.skills` is typed
`unknown` and `parseAiConfig` passes it through unvalidated, so a malformed field never fails a
config call; `skillRefs` validates it and throws on a present but malformed field, rather than
returning a partial list that would authorize a prune. The store is set with `setSkillStore`, not
an `initClient` option.

When adding a new export, add it here. Handler packages must never deep-import build paths (e.g. `@launchdarkly/ai-server/dist/client`). The only sub-path anyone may import is the published `@launchdarkly/ai-server/experimental`, and a handler package does so only for an experimental feature it integrates with; everything else comes from the package root.

`MAX_SKILL_CONTENT_BYTES` and `SKILL_OBJECT_KIND` are deliberately **not** exported; both stay internal to `skills-core.ts`, and an absence assertion enforces it. Do not re-export either from `index.ts` or `experimental.ts`:

- The size cap is a local bound on content the platform produces. Exporting it would semver-lock a number this SDK does not own; the `over_size_cap` reason string already reports the bound when it withholds content.
- The kind is the SDK-side value handed to a `SkillStore`, not the wire contract, and publishing it would imply otherwise.

---

## Key Types

### `ProviderHandler`

The callable type every handler package must produce:

```ts
type ProviderHandler = ((
  config: AiConfigRep,
  userInput?: string,
  toolHandlers?: Record<string, Function | NativeTool>,
  variables?: Record<string, any>
) => Promise<{ output?: string; usage?: Record<string, any> }>)
& { providesFor?: [provider: string, type: 'agent' | 'messages'] };
```

- The function signature is the call contract.
- `providesFor` is the routing key for `config()`. It must match `config.provider.name` and `meta.mode` exactly.

### `AiConfigRep`

Validated with `parseAiConfig` in `extractVariation`. At least one of `instructions` or a non-empty `messages` array must be present. Do not relax this constraint.

### Token usage normalization

`executeAndTrack` calls `parseUsage(response.usage)` which accepts any of these key variants:
- `input_tokens` / `output_tokens`
- `inputTokens` / `outputTokens`
- `input` / `output`

Handlers may return any of these — the client normalizes them before emitting LD telemetry events.

---

## `config()` Behavior

1. Accepts a single `ProviderHandler` or an array of `ProviderHandler`s as `handler`.
2. On `.invoke(userInput, context, variables?, history?)`:
   a. Calls `extractVariation(key, context)` → validates the flag is enabled and parses `AiConfigRep`.
   b. Finds the handler whose `providesFor[0] === provider` and `providesFor[1] === normalized mode`. When a single handler is provided and it does not match, throws immediately. When an array is provided, throws if no handler matches.
   c. Calls `executeAndTrack(...)` which:
      - Records wall-clock duration, emits `$ld:ai:duration:total`
      - Calls `handler(config, userInput, toolHandlers, variables, history)`
      - On success: emits `$ld:ai:generation:success` + token tracks
      - On error, a cancellation (an abort the handler raised) included: emits `$ld:ai:generation:error`, then the token tracks for what the handler spent before it failed (read from the `RunReport` the handler fills through `reportSpentUsage(variables, runUsage)`; none when nothing was reported), then re-throws. `trackSpentOnFailure` turns this on; judges leave it off.
   d. On `.stream()`, `executeAndStream(..., { reportCancellation: true })` does the same for a stream that throws, and treats a stream the app stops reading before `done` as a cancelled call: one `$ld:ai:duration:total`, one `$ld:ai:generation:error`, and the token tracks for what it spent. The handler ends its abandoned spans with `endSpanOnce(span, tracker, true)`, which marks them ERROR with `error.type` `cancelled`, `launchdarkly.run.cancelled` and `launchdarkly.stream.abandoned`. That holds for a handler called directly too, which sends no events.
   f. `graph()` runs each node through `executeAndStream` with `reportCancellation`, so a node follows the same rules under its own run id. The graph run sends `$ld:ai:graph:duration:total` then `$ld:ai:graph:invocation_failure` once for a failure and for a stream the app stops reading before `done`, and `launchdarkly.graph` ends ERROR through `markSpanFailed` (`cancelled` and `launchdarkly.run.cancelled` for a cancellation). The native graph runners (`toOpenAIAgents`, `toLiteLLMAgents`, `toClaudeAgents`, `toLangGraph`, `toVercelAgents`) report a failed node the same way and send the same graph events.
   e. Every handler fails its spans with `markSpanFailed`: `error.type` is `failureErrorType(err)` (the class name, or `cancelled` for `AbortError` / `APIUserAbortError`), plus `http.response.status_code` when the error carries one.
3. If `judgeConfiguration.judges` is present, runs each judge handler (its `message_history` carries the invocation's rendered tool-call trajectory, recorded inside the `$ld:ai:tool_call` wrapper) (sampled by `samplingRate`) against the primary response, tracks `evaluationMetricKey`, and emits a `gen_ai.evaluation.result` span event on the judge's `invoke_agent` span (`gen_ai.evaluation.name` / `.score.value` / `.explanation`).
4. Returns `ProviderResponse`: `{ response: string, usage: { input, output, total }, trackData: TrackData, judgeResults?: Record<string, JudgeCallResult>, judgeTasks?: JudgeTask[] }`. `judgeResults` is populated when `skipJudges` is `false` (default) and judges ran; `judgeTasks` is populated when `skipJudges: true`.

---

## Conversation grouping

LaunchDarkly's conversation view groups spans on `gen_ai.conversation.id`. Bind a caller-supplied id around any `invoke()` / `stream()` / `graph().invoke()` / `graph().stream()` call:

```ts
import { withConversationId, config } from '@launchdarkly/ai-node';

await withConversationId('thread-123', () =>
  config({ key, handler }).invoke(userInput, ctx),
);
```

Call `initClient()` before binding. Until it runs there is no OTel context manager registered, and
OTel's default discards the context — so an id bound before initialization is dropped and that run's
spans go out unstamped. The SDK warns once when this happens rather than failing silently. Lazy
initialization is still supported; it just means the very first run of a process loses its id, and
every run after it is fine.

```ts
await initClient();
await withConversationId('thread-123', () => config({ key, handler }).invoke(input, ctx));
```

`stream()` binds at call time rather than on first `next()`, so handing the generator off and
iterating it later — the normal shape for a chat app — keeps the id:

```ts
const gen = withConversationId('thread-123', () => config({ key, handler }).stream(input, ctx));
for await (const event of gen) { /* spans opened here still carry thread-123 */ }
```

Only the id is re-applied per step; the ambient context at iteration time is otherwise untouched,
so streaming span parenting is the same as it is with no id bound.

`initClient()` registers a span processor that stamps the id write-if-absent on every SDK span (root, chat, execute_tool, graph). The processor is registered on the *global* tracer provider, so it is scoped to spans from `@launchdarkly/ai-*` tracers only — a caller-supplied id must not land on third-party instrumentation spans (HTTP, Postgres, the outbound provider call). No id is invented when the caller supplies none — a UUID, a trace id, or a content hash would violate the semantic conventions.

This is an OTel context value, not W3C baggage, so the id does not leak onto outbound provider HTTP calls. A multi-tenant process must bind a different id per request; do not put it on the tracer resource.

---

## OTel Setup

The core client owns all OTel initialization. `initClient()` sets up a `NodeTracerProvider` with `ConversationIdSpanProcessor` and a `BatchSpanProcessor` plus an OTLP HTTP exporter when the optional OTel peer deps are installed.

It registers the provider, an `AsyncLocalStorageContextManager` and the W3C propagators as OTel's process globals, and records which of the three it actually took: each global is one-shot, so one another library registered first stays theirs (a refused tracer provider logs a `console.warn`, since the telemetry options then have no effect). When the globals were registered by a copy of `@opentelemetry/api` this SDK's copy cannot use, every span is a no-op, and `initClient()` warns about that instead, naming the registering version and `npm ls @opentelemetry/api`. A copy reads the globals only when they were registered by the same minor version or newer, and registers into them only when the versions match exactly, patch included. Each config evaluation checks again until it has warned, so a library that registers its tracing after `initClient()` is reported too. `shutdownTelemetry()` — and so `shutdown()` — releases only the globals it took, which lets a later `initClient()` register afresh without tearing down a host application's own provider. An init that fails after building its provider tears it down, so the retry builds its own with the retry's options.

**Required packages (via `@launchdarkly/ai-otel` or installed manually):**

```sh
npm install @launchdarkly/ai-otel
# or individually:
npm install @opentelemetry/sdk-trace-node @opentelemetry/sdk-trace-base \
  @opentelemetry/exporter-trace-otlp-http @opentelemetry/otlp-exporter-base \
  @opentelemetry/resources @opentelemetry/context-async-hooks @opentelemetry/core
```

**OTLP endpoint configuration** (evaluated in this order):
1. `options.otlpEndpoint` passed to `initClient()`
2. `OTEL_EXPORTER_OTLP_ENDPOINT` env var
3. Default: `https://otel.observability.app.launchdarkly.com` (LaunchDarkly's hosted collector)

**Other env vars / options read by `initClient()`:**
- `LD_SERVICE_NAME` / `options.serviceName` — sets `service.name` resource attribute (default: `'nodejs-sdk'`)
- `LD_ENVIRONMENT` / `options.environment` — sets `deployment.environment` resource attribute
- Not configurable: the `launchdarkly.project_id` resource attribute is always set to the resolved SDK key, not the project's ID

**Graceful degradation:** if any OTel package cannot be imported, telemetry is silently skipped and a `console.warn` is emitted with the install command. The LD client still initializes and all AI API calls work normally. The exception is OTel globals this SDK's copy of the API cannot use: installing the packages would not help (under API 1.10 they cannot install, since OTel SDK 2.x peers on `@opentelemetry/api <1.10.0`), so the version warning is emitted in place of the install command.

**Handler spans:** handler packages (e.g. `@launchdarkly/ai-claude-agents`) create spans using `@opentelemetry/api`. Those spans are picked up by the tracer provider registered here — no additional setup is required in the handler packages themselves.

---

## `inspectConfig(key, context)`

Reads an AI Config variation **without invoking the model**. Use for health checks, logging, feature-gate probes, or any case where you need to know the current config state without spending AI API quota.

```ts
const result = await inspectConfig('my-flag', context);
// result: { enabled: boolean; config: AiConfigRep | null; meta: VariationMeta | null }
```

**Key guarantees:**
- Never throws — returns `{ enabled: false, config: null, meta: null }` on any error (network, bad key, unparseable config).
- Does not emit LD telemetry events.
- Does not call any AI provider.
- Lazily initializes the LD client when `LD_SDK_KEY` is set (same as other lifecycle functions).

When `enabled` is `false`, `config` is always `null`. When `enabled` is `true` but `config` is `null`, the flag variation failed schema validation.

---

## `initClient()` — When to Call It

**You do not need to call `initClient()` explicitly.** Every entry point (`config().invoke()`, `graph()`, etc.) lazily initializes the LD client on the first call, as long as `LD_SDK_KEY` is set in the environment.

**Call `initClient()` explicitly when you need to:**

- **Pass custom options** — `serviceName`, `environment`, or a custom `otlpEndpoint`:
  ```ts
  await initClient({ serviceName: 'my-service', environment: 'production' });
  ```
- **Use an edge runtime (BYOC path)** — pass any pre-initialized client that satisfies `LDClientInterface`:
  ```ts
  const ldClient = await createYourEdgeSdkClient(process.env.LD_SDK_KEY!);
  await initClient(ldClient);
  ```
  The runtime must provide Node's built-in modules. Since Agent Skills moved to core, the package root imports `node:fs`, `node:fs/promises`, `node:path`, `node:os` (through `skills-fs` and `safe-fs`) and `node:crypto` (through `skills-core`) at load, so a runtime without them fails at import. This is a known 1.0 limitation, tracked in AIC-3674. Don't add another top-level `node:` import to a root-reachable module, because that would widen it.
- **Pre-warm the connection** — call at startup to eliminate cold-start latency on the first request.

`initClient()` is idempotent — calling it twice is a no-op. It returns `Promise<LDClientInterface>`; the return value may be discarded. See full invariants below.

---

## Lifecycle Invariants

- **Lazy initialization.** Importing the package does not initialize the LD client. The first API call that needs LaunchDarkly (`extractVariation`, graph resolution, etc.) calls `initClient()` internally, provided `LD_SDK_KEY` is set.
- **Explicit initialization — Node SDK path.** `initClient(options?)` dynamically imports `@launchdarkly/node-server-sdk` at runtime (optional peer dep). If the package is not installed it throws with a clear message.
- **Explicit initialization — BYOC path.** `initClient(client, options?)` accepts any pre-initialized object that satisfies `LDClientInterface` — this is the path for Vercel, Cloudflare, or other edge runtimes whose SDK has different init semantics. No `@launchdarkly/node-server-sdk` is required. The optional second argument is the same options bag as the other overload, passed whole to telemetry setup (`otlpEndpoint`, `serviceName` and `environment` mean the same thing). Once a client is set, a repeat call — with the same client or a different one — returns the existing client and ignores the new telemetry options; call `shutdown()` first to swap clients.
- **Options are ignored once the client singleton exists.** The skill store is not an option: `setSkillStore(store)` sets it independently of `initClient`, on every call, so a client that initialized lazily can be given one later. A nullish argument never clears a configured store; only `shutdown()` does, and it clears skills state unconditionally, because that state can exist without a client. A throw from that clearing is logged and does not fail `shutdown()`. Any options key `initClient` does not read, a `skillStore` key included, is ignored with a generic warning that names the key but not the feature or its setter.
- **Return value.** `initClient()` returns `Promise<LDClientInterface>`. Callers that don't need the instance may discard the return value — this is a non-breaking change from the previous `Promise<void>` signature.
- `getClient()` throws if `initClient()` has not resolved — any code that calls `getClient()` directly must ensure initialization has occurred.
- `shutdown()` must be called before process exit. It flushes OTel spans, flushes LD events, and closes the LD client. `client.close()` runs even when `flush()` throws.

---

## Dependencies

Tier 0, so the runtime surface is deliberately tiny: no hard dependencies, one required peer, and everything else either optional or dev-only. Nothing here may grow without a reason recorded in this table.

### Required peer (`peerDependencies`)

| Package | Why |
|---|---|
| `@opentelemetry/api` | The tracer/span API used on every instrumented path (`tracking.ts`, `graph.ts`, `content.ts`, `utils.ts`). API-only — the *SDK* half is an optional peer, so a consumer that never configures OTel still gets no-op spans rather than a crash. A peer, never a `dependency`, in every package that imports it, so the application's copy is the only one: a copy reads the OTel globals only when the copy that registered them is the same minor version or newer, and otherwise every span is silently a no-op. `scripts/check-packaging.test.mjs` enforces this, and `initClient()` warns when it finds the globals unreadable anyway (`src/__tests__/otel-api-version-skew.test.ts`). |

There is deliberately no `dotenv` here: `lifecycle.ts` reads `process.env` directly, so loading a `.env` file is the application's job rather than the SDK's. Do not add `import 'dotenv/config'` to any module under `src/`; `src/__tests__/no-dotenv.test.ts` fails if either package entry pulls it in. `dotenv` stays a root devDependency for `main.ts` and `examples/` only.

### Optional peers (`peerDependencies`, every one `optional: true`)

| Package | Why |
|---|---|
| `@launchdarkly/node-server-sdk` | The default Node client, imported dynamically by `initClient()`'s options overload. Optional because the BYOC overload (`initClient(client)`) targets edge runtimes that supply their own client, and requiring it would force an unused Node SDK into every Vercel/Cloudflare install. Absent ⇒ a clear throw, only on the path that needs it. |
| `@opentelemetry/sdk-trace-node`, `@opentelemetry/sdk-trace-base`, `@opentelemetry/resources`, `@opentelemetry/core`, `@opentelemetry/context-async-hooks` | Tracer provider, span processor, resource attributes, propagators, and async context — loaded dynamically by `setupTelemetry()`. Optional so telemetry is opt-in; see [OTel Setup](#otel-setup) for the install command. |
| `@opentelemetry/exporter-trace-otlp-http`, `@opentelemetry/otlp-exporter-base` | OTLP/HTTP export and its compression enum. Same optionality, same loader. |

### Dev-only (`devDependencies`) — the ones with a contract attached

| Package | Why |
|---|---|
| the optional peers, mirrored | Each optional peer is repeated here so the test suite can import it. A peer that is *only* a peer would not be installed in this workspace and its tests could not run. |
| `vitest`, `typescript`, `@types/node` | Test runner, compiler, and Node type definitions. |
| `@launchdarkly/vercel-server-sdk`, `@launchdarkly/cloudflare-server-sdk`, `@launchdarkly/akamai-server-edgekv-sdk` | Type-only, for `src/__tests__/sdk-compat.typecheck.ts`: `yarn typecheck` fails if their clients stop satisfying `LDClientInterface`. Fastly is left out because its toolchain adds ~190 MB to every install. |

---

## Common Pitfalls

### 1. Calling `getClient()` before `initClient()` resolves

`getClient()` throws if no client has been initialized. Any code that calls `getClient()` directly (e.g. handler packages emitting LD tracking events) must only do so inside a handler call — by the time a handler runs, `config().invoke()` has already validated the flag variation, which requires an initialized client. Never call `getClient()` at module load time or in a package constructor.

### 2. Double-calling `shutdown()` in process-exit handlers

`shutdown()` is idempotent — calling it a second time is a no-op. However, if `client.flush()` throws during the first call, the singleton is still cleared so a second `shutdown()` call will not re-attempt the flush or throw. Ensure your process-exit handler does not assume `shutdown()` will re-try a failed flush. If you need guaranteed delivery, call `client.flush()` yourself and handle the error before calling `shutdown()`.

### 3. Interpreting skill content anywhere in the SDK

`Skill.content` is a `Uint8Array`: the verified verbatim bytes that were hashed. The SDK treats it as opaque — no frontmatter accessor, no YAML dependency, and no decode step (the wire string is encoded to bytes exactly once, during verification in `skills-core.ts`). Do not add a parser, a convenience accessor, or an encoding assumption; consumers who want structure parse the bytes themselves. Same contract as the Python SDK.

### 4. Assuming `writeSkills`'s `timeout` is in milliseconds

It is in **seconds**, defaulting to `10`. The signature is a cross-language contract that must match the Python SDK exactly, so the usual TypeScript `timeoutMs` instinct is wrong here.

### 4a. Passing `debounceMs` and `timeout` in the same unit

`WatchSkillsOptions` is `WriteSkillsOptions` plus two fields, so one options bag carries `debounceMs` in **milliseconds** (the TypeScript convention) beside `timeout` in **seconds** (the cross-language contract from pitfall 4). `{ debounceMs: 500, timeout: 10 }` is the sane pair; `{ debounceMs: 0.5, timeout: 10_000 }` is a 1 ms coalescing window and a nearly three-hour reconcile budget. Both are guarded for sign and finiteness, not for plausibility.

### 4a2. Assuming `shadowTimeoutSeconds` is in milliseconds

It is in **seconds**, defaulting to `30`, and so is `ShadowTask.timeoutSeconds`. This is the cross-language name, so `shadowTimeoutSeconds: 30000` is more than eight hours, not 30 seconds. Convert to milliseconds only at the timer. Only the deprecated experimental `shadowConfig` takes `shadowTimeoutMs`.

### 4b. Reading "no `removed` action" as "nothing is stale"

Prune is **suppressed** — not merely empty — whenever the run cannot tell what is still current:

- an incomplete retrieval (no store configured, a store that threw, an exhausted timeout);
- a store whose `isInitialized()` answers `false` (delivery has not sent a payload yet);
- a withholding that could not be attributed to a key (the `'*'` form's run-level `error`);
- a corrupt manifest.

Each case puts an `error` action in the report, sets `ok` to `false`, and prunes nothing — including skills that genuinely were revoked. To know whether revocation has taken effect, read `ok` and `errors`, not the absence of `removed`.

### 4c. Two watchers on one root, or `writeSkills` on a watched root

Run one reconcile per root at a time. Two interleaved runs read the same manifest and each writes it back from its own picture, so the loser's entries vanish while its files stay on disk unmanaged. `SkillWatcher` serializes its own reconciles, but cannot see a second watcher on the same root or a caller's own `writeSkills` against it. Do neither.

### 4d. Expecting revocation to reach a boot-only `writeSkills` deployment

With a fixed list, `watchSkills` does not close the gap either. A requested skill the store answers `absent` for stays in the requested set as an `error` action and is not pruned, and a fixed list never re-reads the config, so a config moving to a new version or unpinning a skill is not seen. `watchSkills('*', …)` removes a deleted skill from disk without a re-run, and `watchSkills(configSkills(key, context), …)` follows the config: a new version replaces the old file, and an unpinned skill is pruned.

Without `watchSkills`, the revocation bound is process lifetime: a skill revoked after boot stays on disk until the process reconciles again, so a restart (or an explicit re-run of `writeSkills`) is the incident-response action — and content an agent has already read into a conversation is out of reach at this layer either way.

### 4e. Feeding `skillRefs(inspectConfig(...).config)` to `watchSkills`

That list is fixed when the call is made, so the watcher never follows the config. Use `configSkills(key, context)`; at boot either form is safe, because `skillRefs` throws on a failed evaluation. No README or doc example may show the `skillRefs` form under a watcher.

### 4f. Letting a failed source read become `[]`

An empty requested set prunes every managed skill, so a source read that fails must throw, never answer `[]`:

- `configSkills` passes `null` as the `variation` default, **not** the `{ enabled: false }` that `extractVariation` and `inspectConfig` use. That default reads as a disabled variation, which answers "no skills", so a client that is not ready yet would prune everything. A default value, a non-object, and a value with no boolean `_ldMeta.enabled` all throw.
- `configSkills` never calls `initClient`. An uninitialized client is a failed read; a reconcile is the wrong place to build a base client.
- `writeSkills` treats a source that throws, rejects, or answers anything but an array of valid references and key strings as an unavailable retrieval (`unavailableRun`). One invalid entry fails the whole read; dropping it would shorten the set and prune that skill.
- `configSkills` projects through `skillRefsInternal`, so a read is never counted as an application call to `skillRefs`. It reports `client.configSkills` once, when called.

### 4g. Doing work in the config-change listener

The `update:<key>` listener only calls `watcher.notify()`. The source is read on the watcher's chain, after the listener returns, and store and config changes share one debounce. The listener is registered before the initial reconcile, like the store's, and with a non-empty `configKeys` `watchSkills` throws before attaching anything when there is no client, no `on`, or `isOffline()` is true. The base Node client detects changes only while an `update*` listener is registered, so registering is what turns detection on.

### 5. Relaxing a path or manifest check in `skills-fs.ts`

`keyRejectionReason` and `unsafePathReason` are shared by the write and prune paths so the two cannot disagree about which paths this SDK may destroy, and both are **non-relaxable**. The same goes for the manifest rules: a destructive operation is allowed only on a path the manifest lists under a matching key, and a corrupt manifest (including one larger than `MAX_MANIFEST_BYTES`, 8 MiB) suppresses every destructive action. Each has a dedicated abuse-case test in `src/__tests__/skills-fs.test.ts`; if one starts failing, the defense changed, not the test.

Three specifics a later contributor is most likely to widen:

- **The 22 Windows reserved device names** — `con`, `prn`, `aux`, `nul`, `com1`–`com9`, `lpt1`–`lpt9` — are rejected by `keyRejectionReason` on every platform.
  - No `process.platform === 'win32'` gate: a root written by a Linux container and read from a Windows host is an ordinary deployment, and with no Windows CI runner a platform branch would be untested.
  - Not in `isValidSkillKey` or `SKILL_KEY_PATTERN` either. `skillRefs` fails closed on a bad `skills` entry, so a grammar rejection would reject *every* skill reference for a customer who never touches Windows. A grammar that dropped the entry instead would shorten what `skillRefs` hands `writeSkills`, so prune deletes the skill's on-disk copy — "fails to write on Windows" becomes "deleted on Linux". The 255-byte path-component bound lives in this layer for the same reason.
  - The set is exact: `com0` and `lpt0` are not reserved, and no case folding or suffix stripping is needed because the key grammar admits no uppercase, no `.`, and no `$`.
- **Adoption narrows the clobber refusal; it is not a hole in it.** A file at a managed path with no manifest entry is adopted (recorded, reported `skipped_current`) only when its on-disk sha256 equals the resolved content hash. That lets a reconcile killed between the content writes and the final manifest write heal instead of wedging. Adopt on anything weaker than an exact hash match and the guarantee is gone. `skipped_current` is reused because a new `ReconcileActionKind` member would break every consumer with an exhaustive `switch`.
- **`readRegularFile` is what makes that read safe**, and every part is load-bearing:
  - `O_NONBLOCK`, because opening a FIFO with no writer blocks forever and would hang the reconcile and the event loop;
  - `O_NOFOLLOW`;
  - an `fstat` on the *handle*, not a `stat` on the path, refusing anything that is not a regular file.

  A failed read is a refusal, never a fall-through to the write. There is no `O_BINARY` (Node does no CRLF translation) — the one deliberate difference from the Python twin.

### 6. Bypassing `fsOps` for a destructive filesystem call

`safe-fs.ts` routes the final rename and the managed-file unlink through the `fsOps` record so tests can intercept exactly those two operations. Calling `fs.rename`/`fs.unlink` directly hides the operation from the atomicity and "no operation was attempted" assertions, which then pass vacuously.

- The orphaned-temp sweep goes through `unlinkNoFollow` for the same reason, and takes its filename pattern from `tempNamePattern` in `safe-fs.ts` rather than a copy. The sweep may only unlink a file whose *name* marks it as one this SDK created, so two spellings of the rule would eventually miss orphans or remove something it did not write.
- A **third** hook is deliberately outside `fsOps`: the root-swap races mock `mkdir` and `open` through `vi.mock('node:fs/promises')`, because they must fire *before* the root is pinned. Folding them into `fsOps` would blur what a "no filesystem operation was attempted" assertion means.

On the platform bound: Node has no `renameat`/`unlinkat`, so `SUPPORTS_DIR_FD` is `false` on every release to date. But `SUPPORTS_PROC_FD` addresses children through `/proc/self/fd/<fd>/<name>`, which the kernel resolves from the descriptor's inode rather than the name it was opened under. That **closes** the swap window on Linux, so the swap-race tests run there and skip only where neither capability exists. Two consequences:

- The `(dev, ino)` identity re-check is the macOS floor only and must not run on the fast path: `lstat` of `/proc/self/fd/<fd>` reports procfs's magic symlink, not the directory.
- A green macOS run proves nothing here: all ten of those tests skip locally and run only on Linux CI.

### 7. "Fixing" the platform bound, or adding a writability field to `ReconcileReport`

Two decisions here look like unfinished work and are not. Do not reverse either without re-examining the threat model behind it.

- **Windows reparse-point checks (`GetFileAttributesW`, `FILE_FLAG_OPEN_REPARSE_POINT`) are deliberately not implemented.** Windows is not a supported or tested platform for this release, there is no Windows CI runner, and Node has no `*at()` primitive that would make such checks meaningful: off the Linux fast path, the racy per-component `lstat` floor runs everywhere. The bound is documented in `safe-fs.ts` and the README. Keep the reserved-device-name check (it keeps a Linux-written root usable from Windows), but do not read it as Windows hardening. If Windows becomes supported, add the CI runner first, then revisit both together.
- **`ReconcileReport` must not grow a "managed root is writable" field.** The SDK knows only its *own* identity, which just wrote there, and cannot know which identity will run the agent, so any such field would create false confidence. The real mitigation is deployment-side: run the reconcile as a different identity than the agent, so the `0644`/`0755` modes stop a prompt-injected agent from rewriting its own instructions or the manifest. The operator's verification steps are in the README.

---

## Adding a New Export

1. Implement the function/type in the appropriate `src/*.ts` file.
2. Add a named export to `src/index.ts` — or to `src/experimental.ts` if the feature is experimental.
3. Rebuild: `yarn build` from this directory, then `yarn api:update` (from this directory) and commit the changed `etc/*.api.md` report.
4. All handler packages pick up the change automatically via the local `file:../client` dependency.

## Invariants to Preserve

- Do not add dependencies on any `@launchdarkly/ai-*` handler package. This package has no upward dependencies.
- Do not add a hard dependency on `@launchdarkly/node-server-sdk` or any other LD SDK. The node SDK must remain an optional peer, discovered via dynamic `import()`.
- Handler packages and consumer code must import `LDContext` from `@launchdarkly/ai-server` — not directly from any LD SDK. The owned definition in `src/types.ts` is structurally compatible with all LD SDK versions.
- Do not weaken the `parseAiConfig` validation — handler packages rely on `config` being valid when they receive it. `skills` is the one deliberate exception: `parseAiConfig` passes it through unchecked, so a malformed experimental field cannot fail `config().invoke()`, `stream()`, graph nodes or `extractVariation`. The fail-**closed** check lives in `skillRefs`: one malformed reference throws a `TypeError`, rather than silently materializing a partial skill set. Do not move that check into `parseAiConfig`.
- Skill tools are merged in one place, `withSkillTools` in `skills-tools.ts`, called from `parseVariation`, so every `config()` run, `graph()` node and native graph adapter offers the same `config.tools`. Handlers must not read skills for tools themselves. Once it has read the store, `withSkillTools` returns a new config marked with a non-enumerable symbol (`SKILL_TOOLS_MERGED`) and returns a marked config unchanged, with no store read and no warning, so a merge never runs twice. It never marks or changes the config it is given, which can be the SDK's own variation object reused across runs; the mark, not a tool comparison, is what stops it, because a second pass would see each skill tool as a variation conflict. TypeScript's public graph nodes (`resolveGraph().getNode(key).config`) are merged, so native graph adapters use `node.config.tools` and never merge. A key a variation shares with a skill always warns, even with an identical definition; only an exact duplicate between two skills is silent. `inspectConfig` and the raw variation `value` keep only the variation's own tools. Reads go through `resolveFromStore`, never `getSkill` / `getSkills`, so a run reports no skills usage. `contentHash` covers `content` only: tools have no integrity hash in v1, and bad tool data is a warning, never an integrity record.
- Do not interpret skill content anywhere — no frontmatter parsing, no YAML dependency, no encoding assumption beyond the one wire-string encode inside integrity verification. See pitfall 3.
- Skills telemetry goes through the private emitter seam in `skills-core.ts` and nowhere else.
  - **Never** call `client.track()` for a skills operation: these are LaunchDarkly product signals, and `track()` would need an LD context, spend the customer's event volume, and land in their data export. The one `track` a skills function makes is the `$ld:ai:sdk:usage` report (`reportUsage`), which `configSkills` sends once per client.
  - Exactly three signal names exist (`AgentControl Skill Integrity Failure`, `AgentControl Skill Materialized`, `AgentControl Skill Revoked Received`), an allowlist, not a floor. `AgentControl Skill SDK Reference Returned` and `AgentControl Skill Content Retrieved` must **never** be emitted.
  - Every signal is built by a `record*` function in `skills-core.ts`, so the allowlist is enforced in one place.
- No filesystem paths and no skill content in telemetry — hashes and byte counts only. Paths belong in the `ReconcileReport`, which is user-facing API.
- The `ld.skills.integrity_failure` log record is a **documented customer-facing contract**, not a debug line:
  - built only by the `record*` recorders in `skills-core.ts` — `recordIntegrityFailure` for the eight verification failures, `recordKeyMismatch` and `recordVersionMismatch` for the two boundary ones;
  - written to `console.error` on every failure, unconditionally, because it is the only detection surface a customer with telemetry off (or no reachable telemetry destination) has;
  - keys inserted in **alphabetical order**, so `JSON.stringify` is byte-identical to the Python SDK's `json.dumps(record, sort_keys=True, separators=(",", ":"))` for the same failure, modulo `language`; do not reorder them;
  - absent optional fields are omitted, never emitted as `null`.

  Renaming the event, renaming or dropping a field, or emitting a null is a breaking change to a security control customers alert on.
- `reason_code` is a **closed ten-token vocabulary**: `hash_mismatch`, `invalid_key`, `invalid_version`, `key_mismatch`, `missing_content`, `missing_content_hash`, `not_an_object`, `not_utf8`, `over_size_cap`, `version_mismatch`.
  - Eight are one per `recordIntegrityFailure` call site. `key_mismatch` and `version_mismatch` come from `recordKeyMismatch` and `recordVersionMismatch` at the retrieval boundary and write the log record without the signal (see the outcome table below).
  - The two boundary codes are reachable only after all eight verification checks pass, so they never coincide with a verification code. They can compete with each other; the key check runs first, because an answer that is not the requested skill makes its version moot.
  - An eleventh token must land in the Python SDK, the README's `reason_code` table, and the vocabulary test in `src/__tests__/skills.test.ts` in the same change; a one-sided token silently breaks a customer's cross-language alert rule.
  - `reason_code` stays **out** of telemetry properties; it belongs to the customer-owned log record, not LaunchDarkly's counter.
- `SkillOutcomeReason` is a **closed five-token vocabulary** — `absent`, `integrity_failure`, `ok`, `store_unavailable`, `wrong_version` — published by `getSkillResult`, branched on by customers, and identical in the Python SDK.
  - A sixth token must land in the Python SDK, the README's `reason` table, and the union-exhaustiveness test in `src/__tests__/skills.test.ts` in the same change.
  - It is coarser than `IntegrityReasonCode`: the ten integrity tokens say *which check failed* (for the operator, via the log record); the five outcome tokens say *what the caller got*.
  - The version mismatch has a token in each, spelled differently on purpose — `version_mismatch` the code, `wrong_version` the outcome — so a detection rule is unambiguous about which surface it matches. Do not unify them.
  - `verifyRawSkill` returns `null` without surfacing which integrity token fired, deliberately; the operator already has it from the log record.
- `Resolution.reason` is set **explicitly at every construction site**, never derived from the prose in `Resolution.error`. The field is required so a new internal outcome must pick a public token rather than inherit `'absent'` by omission. The mapping:

  | Where the resolution is built | `reason` |
  |---|---|
  | `resolveFromStore` — the store threw (also sets `unavailable`) | `store_unavailable` |
  | `resolveFromStore` — `raw` is not an object (null, an array, a scalar) | `absent` |
  | `resolveFromStore` — `verifyRawSkill` returned `null` | `integrity_failure` |
  | `resolveFromStore` — `skill.key !== key` (the store answered under another key) | `integrity_failure` |
  | `resolveFromStore` — `skill.version !== wantedVersion` (the store answered a pin with another version) | `wrong_version` |
  | `resolveFromStore` — success | `ok` |
  | `skills-fs.ts` `resolveReference` — deadline exhausted, or no store configured (both set `unavailable`) | `store_unavailable` |

  - **The two `integrity_failure` rows differ.** The `verifyRawSkill` row fires inside verification: the `AgentControl Skill Integrity Failure` signal **and** the `ld.skills.integrity_failure` log record. The key-mismatch row fires after verification passed, via `recordKeyMismatch`: **the log record only** (`reason_code: key_mismatch`, plus a `served_key` field no other record carries), no signal.
  - **The `wrong_version` row also writes a record only**, via `recordVersionMismatch`: `reason_code: version_mismatch`, a record-only `served_version` field, and a `version` field carrying the version *requested*. `getSkill` collapses `wrong_version` to `null`, so without the record an operator on the default accessor could not see a store answering pins with the wrong version.
  - **Why a record but no signal, for both boundary rows.** The record is the customer-owned detection path, and sharing the event identity lets one SIEM rule catch both, with the code as the discriminator. The usual cause is a broken custom store adapter, not an attacker, so LaunchDarkly's counter stays out — the same false positive the not-an-object row avoids by reading as `absent`. The two rows are one decision: a change that gives either a signal must justify it for both. Tests pin both directions for each row; do not emit the signal or drop the record.
  - **Shipped stores never produce the mismatch rows.** `LaunchDarklySkillStore` and `InMemorySkillStore` answer a pin with that version or nothing, so `wrong_version` needs a **hand-built** store that ignores its version argument. A test using a shipped store gets `absent` and silently stops covering the row.
  - **Keep both checks in `resolveFromStore`.** `verifyRawSkill` is unary (is one object self-consistent?); a mismatch is relational (object vs. request). Threading an expected key or version into it would make the parameter optional at every call site, and a check that vanishes when a caller forgets an argument is worse than one at the single site where both values are in hand.
  - **Adding a row** means answering "which of the five does a caller see?" before writing the code. `unavailable` stays a separate field: it is narrower, it is what suppresses pruning, and the `skills-fs.ts` row never reaches an accessor.
- `wantedVersion` is passed **into** `SkillStore.getObject(kind, key, version)`, and the post-hoc `skill.version !== wantedVersion` check is kept too. Removing either is wrong:
  - The parameter lets the store choose among several held versions. Without it, a satisfiable pin reads as `wrong_version` and writes a `version_mismatch` record accusing a correct store.
  - The check is a **defense**, because the store is untrusted. Without it, a lying store's answer gets through.

  Both shipped stores honour the parameter: a pin gets exactly that version, an omitted version gets the newest held. A pin that misses while well-formed versions exist is `absent`; a pin that matches nothing well-formed falls through to the version-less entry, so a malformed object reaches verification and is withheld with a signal instead of reading as a deletion.
- `getSkill`'s contract — "resolves to `null`, never rejects; throws only when no store is configured" — is **frozen** (documented in its JSDoc and the README). Callers treat that `null` as "no skill", so new reporting goes *alongside* it, as `getSkillResult` does. `getSkillResult` projects the same `Resolution` and shares the single throw; it records no telemetry and writes no log record of its own, because the integrity record already fired during verification. `getSkills` and `allSkills` have no reporting equivalents.
- This package has no logger abstraction; every `console.*` call site carries a `biome-ignore` saying so. A `logger` option would be a package-wide API decision, not a skills change. Until one exists, the integrity record must be self-describing in the string it logs, which is why the event name appears both in the prefix and in the JSON.
- Signal names, property keys, wire field names (`contentHash`), the manifest filename and format, and the exported constants are **identical strings** to the Python SDK. A polyglot fleet has to reconcile the same directory identically, so changing one of these is a cross-language breaking change.
- `parseUsage` must continue to accept `input_tokens/output_tokens`, `inputTokens/outputTokens`, and `input/output` as all existing handlers return one of these variants.
