import type { Registry } from './registry.js';

// ---------------------------------------------------------------------------
// LDContext — owned definition, structurally compatible with all LD SDKs.
// All LD server/edge SDKs share this same shape via @launchdarkly/js-sdk-common;
// defining it here removes the hard dependency on any specific LD SDK package
// for the public type surface.
// ---------------------------------------------------------------------------

export type LDSingleKindContext = {
  kind: string;
  key: string;
  anonymous?: boolean;
  name?: string;
  [attribute: string]: unknown;
};

export type LDMultiKindContext = {
  kind: 'multi';
  [kind: string]: LDSingleKindContext | 'multi';
};

/** @deprecated Use LDSingleKindContext instead. Kept for backward compatibility. */
export type LDUser = {
  key: string;
  anonymous?: boolean;
  name?: string;
  [attribute: string]: unknown;
};

export type LDContext = LDUser | LDSingleKindContext | LDMultiKindContext;

// ---------------------------------------------------------------------------
// LDClientInterface — minimal surface we need from any LD SDK client.
// Both @launchdarkly/node-server-sdk and all edge SDKs satisfy this interface
// structurally, so no casting is required when passing an initialized client.
// ---------------------------------------------------------------------------

export interface LDClientInterface {
  variation(key: string, context: LDContext, defaultValue: unknown): Promise<unknown>;
  track(eventName: string, context: LDContext, data?: unknown, metricValue?: number): void;
  flush(): Promise<void>;
  // Server SDKs return void; a custom client may return a Promise, and shutdown() awaits either.
  close(): void | Promise<void>;
  /**
   * Registers a change listener. `watchSkills` uses `update:<key>` to follow an
   * AI Config. Optional: a client without it cannot be followed.
   */
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  /** Unregisters a listener added with `on`. Optional. */
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  /** Whether the client is offline, and so never reports changes. Optional; absent means online. */
  isOffline?(): boolean;
}

export type RegistryInput = Registry;

/**
 * Symbol key used to attach the original `NativeTool` instance to the tracking
 * stub that `wrapToolHandlers` produces. Handler packages read this to recover
 * the provider tool name without needing a separate data channel.
 */
export const NATIVE_TOOL_KEY = Symbol('ld:native_tool');

/**
 * Top-level type for any tool handler function.
 * Equivalent to `(...args: never) => unknown` — any specific function is assignable to this type,
 * but it cannot be called directly without an explicit cast, avoiding the unsafety of `Function`.
 */
export type ToolHandlerFn = (...args: never) => unknown;

/**
 * Marker for a provider built-in tool. Place as a value in `toolHandlers` to
 * signal that the named tool is a native provider capability rather than a
 * user-supplied function. The handler package wires it to the provider SDK's
 * built-in implementation and emits `$ld:ai:tool_call` tracking when the model
 * invokes it (typically via a PreToolUse hook or equivalent provider callback).
 */
export class NativeTool {
  constructor(
    public readonly id: symbol,
    /** Exact tool name the provider SDK uses in tool_use events (e.g. 'WebSearch'). */
    public readonly toolName: string,
  ) {}
}

export type VariationMeta = {
  enabled?: boolean;
  variationKey?: string;
  version?: number;
  mode?: 'agent' | 'completion' | 'judge';
  /** Stable key of the pinned model config, delivered in `_ldMeta`. Absent when no model config is pinned. */
  modelKey?: string;
  /** Pinned model config version, delivered in `_ldMeta`. */
  modelVersion?: number;
  /**
   * Whether a repository syncs this variation (`_ldMeta.managedInCode`). Only `false` means
   * LaunchDarkly owns it; absent, or any value that is not a boolean, means code-owned.
   */
  managedInCode?: boolean;
};

export type Tool = {
  name: string;
  parameters: Record<string, unknown>;
  type: 'function';
  customParameters?: Record<string, unknown>;
  description?: string;
};

/** A block of plain text inside a multimodal message. */
export type TextContentBlock = { type: 'text'; text: string };

/**
 * An image block inside a multimodal message, in LaunchDarkly-canonical form.
 * `source.type` is either an inline base64 payload (with its media type) or a
 * URL. Handlers map this into each provider's native image shape.
 */
export type ImageContentBlock =
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
  | { type: 'image'; source: { type: 'url'; url: string } };

/** One typed block of a multimodal message. */
export type ContentBlock = TextContentBlock | ImageContentBlock;

/**
 * Message content: either a plain string (the common case, and the only shape
 * flag-delivered `AiConfigRep.messages` ever use) or an array of typed content
 * blocks for multimodal runtime `history` (text + images). `parseTemplate` is
 * only applied to string content; block arrays are passed through untouched.
 */
export type MessageContent = string | ContentBlock[];

/**
 * A config-time message from a flag variation's `AiConfigRep.messages`. Always
 * string content — flag-delivered prompts are never multimodal.
 */
export type ConfigMessage = { role: 'user' | 'assistant' | 'system'; content: string };

/**
 * A single message in a conversation. Used for the runtime `history` parameter,
 * whose content may be a plain string or an array of multimodal content blocks.
 * Flag-delivered config prompts use {@link ConfigMessage} (string-only) instead.
 */
export type Message = { role: 'user' | 'assistant' | 'system'; content: MessageContent };

export type AiConfigRep = {
  instructions?: string;
  messages?: ConfigMessage[];
  model: {
    name: string;
    region?: string;
    parameters?: Record<string, unknown>;
    custom?: Record<string, unknown>;
  };
  tools?: Record<string, Tool>;
  judgeConfiguration?: {
    judges?: Array<{ key: string; samplingRate: number }>;
  };
  evaluationMetricKey?: string;
  /**
   * Classifier questions for a TypeSafe judge. A non-empty list satisfies
   * config validation when `instructions` and `messages` are absent.
   */
  classifiers?: Array<{
    key: string;
    type: string;
    instructions: string;
    eventKey: string;
    criteria?: Record<string, string | null> | Array<string | null>;
  }>;
  provider: { name: string };
  /**
   * Optional JSON Schema (type: 'object' at root) that the model output must
   * conform to. Handlers use this to enforce structured output via their
   * provider's native API where supported, or via system-prompt injection as a
   * best-effort fallback. Ignored in streaming mode.
   */
  outputFormat?: Record<string, unknown>;
  /**
   * Optional version-pinned skill references attached to this variation, as
   * delivered. `parseAiConfig` does not validate it, so a malformed field never
   * fails a config call; read it with `skillRefs`, which does. Typed
   * `unknown` because it is unvalidated.
   */
  skills?: unknown;
};

type ParseResult<T> = { success: true; data: T } | { success: false; error: { message: string } };

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// ---------------------------------------------------------------------------
// Agent Skills — value types
// ---------------------------------------------------------------------------

/** A version-pinned pointer to a skill, as attached to an AI Config variation. */
export type SkillReference = {
  /** Immutable skill key — `^[a-z0-9][a-z0-9-]*$`, at most 256 characters. */
  readonly key: string;
  /** Immutable skill version — an integer >= 1. */
  readonly version: number;
};

/**
 * A single verified `SKILL.md` document. Frozen.
 *
 * The accessors return a `Skill` only after integrity verification, so `content`
 * is exactly the bytes LaunchDarkly delivered and `contentHash` is their sha256.
 */
export type Skill = {
  readonly key: string;
  readonly version: number;
  /** The verbatim bytes. The SDK never decodes or parses them. */
  readonly content: Uint8Array;
  /** sha256, lowercase hex, over the verbatim bytes of `content`. */
  readonly contentHash: string;
  /** Display name from LaunchDarkly metadata; never parsed from the content. */
  readonly name: string | null;
  /** Description from LaunchDarkly metadata; never parsed from the content. */
  readonly description: string | null;
  /**
   * The tool definitions this skill version pins, in the order the author set;
   * empty when it has none. Frozen, and each accessor call returns fresh copies,
   * so nothing a caller does reaches the store. Not covered by `contentHash`, and
   * never written to disk by `writeSkills`.
   */
  readonly tools: ReadonlyArray<Tool>;
};

/**
 * The outcomes `getSkillResult` reports.
 *
 * - `ok` — a verified skill was returned.
 * - `absent` — the store does not hold the key.
 * - `integrity_failure` — content failed verification and was withheld. Fail
 *   closed on this one: it can indicate tampering.
 * - `store_unavailable` — the store threw. An outage, not a deletion.
 * - `wrong_version` — the store holds a different version than the one
 *   requested, so nothing was returned.
 */
export type SkillOutcomeReason = 'absent' | 'integrity_failure' | 'ok' | 'store_unavailable' | 'wrong_version';

/**
 * The result of `getSkillResult`: the skill, plus why it was or wasn't returned.
 * Frozen.
 */
export type SkillOutcome = {
  /** The verified skill; set only when `reason === 'ok'`. */
  readonly skill: Skill | null;
  /** Which outcome happened; see {@link SkillOutcomeReason}. */
  readonly reason: SkillOutcomeReason;
  /**
   * Human-readable message, set for every reason except `'ok'`.
   *
   * Safe to log: never contains skill content or filesystem paths. Branch on
   * `reason`, not on this.
   */
  readonly detail: string | null;
};

/**
 * The per-skill outcomes `writeSkills` reports.
 *
 * - `written` — the file did not exist and now holds the resolved content.
 * - `updated` — a managed file held different bytes and was overwritten.
 * - `skipped_current` — the bytes on disk already are the resolved content.
 * - `removed` — the skill is no longer managed and is not on disk (whether this
 *   run deleted it or it was already gone).
 * - `error` — the outcome was refused or failed; see `ReconcileAction.error`.
 */
export type ReconcileActionKind = 'written' | 'updated' | 'skipped_current' | 'removed' | 'error';

/** How `writeSkills` reacts to content it could not retrieve. */
export type OnUnavailable = 'keep' | 'raise';

/** What `writeSkills` did — or refused to do — for one skill. */
export type ReconcileAction = {
  /**
   * The skill key, or `''` for a run-level failure not tied to one skill (for
   * example a corrupt or unwritable manifest, or a failed retrieval). Expect `''`
   * when grouping a report by key.
   */
  readonly key: string;
  readonly action: ReconcileActionKind;
  readonly version: number | null;
  /** Canonical resolved path, when one was determined. */
  readonly path: string | null;
  /** Failure detail, set only when `action === 'error'`. */
  readonly error: string | null;
};

/** The result of a `writeSkills` run: one action per outcome. */
export type ReconcileReport = {
  readonly actions: readonly ReconcileAction[];
  /** `true` iff no action is an `error`. */
  readonly ok: boolean;
  /** The `error` actions, in `actions` order. */
  readonly errors: readonly ReconcileAction[];
};

/**
 * A raw skill object as a `SkillStore` serves it, before verification.
 *
 * Every field is `unknown`: this is untrusted input, and the accessors verify it.
 */
export type RawSkillObject = {
  key?: unknown;
  version?: unknown;
  content?: unknown;
  contentHash?: unknown;
  name?: unknown;
  description?: unknown;
  tools?: unknown;
  [field: string]: unknown;
};

/**
 * The interface a source of skill content implements. Structurally typed: pass
 * any object with these methods. `LaunchDarklySkillStore` (LaunchDarkly delivery) and
 * `InMemorySkillStore` are the built-in implementations.
 *
 * Everything a store serves is treated as untrusted; the accessors re-verify
 * key, version, size, and content hash on every read.
 *
 * Optional methods:
 * - `addListener` / `removeListener` — needed by `watchSkills` (which throws
 *   without `addListener`); the accessors use neither. `addListener` should throw
 *   for a `kind` it cannot notify rather than accept a listener that never
 *   fires. `removeListener` removes one registration and is a no-op if `fn` is
 *   not registered.
 * - `isInitialized` — whether the store has received its initial data. Absent
 *   means initialized; a throw means not. `writeSkills` prunes nothing while the
 *   store is uninitialized, so an empty store that hasn't heard yet is not
 *   mistaken for "every skill was revoked".
 */
export type SkillStore = {
  /**
   * The object held for `key`, or `null`/`undefined` when there is none.
   *
   * `version` is the pinned version; omitted or `null` asks for the newest held.
   * A store that cannot satisfy a pin should return what it has rather than
   * nothing: the accessors withhold the mismatch and report it as
   * `wrong_version` rather than `absent`.
   */
  getObject(kind: string, key: string, version?: number | null): RawSkillObject | null | undefined;
  /** Every object held. Record keys are opaque; identity comes from each object's `key` and `version`. */
  allObjects(kind: string): Record<string, RawSkillObject>;
  addListener?(kind: string, fn: (raw: RawSkillObject) => unknown): void;
  removeListener?(kind: string, fn: (raw: RawSkillObject) => unknown): void;
  /** Whether the store has received its initial data. Absent means initialized. */
  isInitialized?(): boolean;
};

/**
 * A requested skill set that is read when it is needed, rather than fixed when
 * `writeSkills` or `watchSkills` is called. Frozen; build one with
 * {@link createSkillSource}, or use `configSkills` for the skills one AI Config
 * pins.
 *
 * `writeSkills` reads it once per call. `watchSkills` reads it on every
 * reconcile, and also reconciles when one of the `configKeys` changes, so the
 * files on disk follow the config.
 */
export interface SkillSource {
  /**
   * Returns the current references, synchronously or as a promise. A throw,
   * a rejection, or any answer that is not an array of `SkillReference` values
   * and key strings is a failed read: nothing on disk changes. It is never
   * treated as an empty list.
   */
  readonly refs: () => ReadonlyArray<SkillReference | string> | PromiseLike<ReadonlyArray<SkillReference | string>>;
  /** The AI Configs whose changes make a watcher read `refs` again. Frozen. */
  readonly configKeys: readonly string[];
}

/**
 * Builds a frozen {@link SkillSource}. `configKeys` defaults to `[]`, and is
 * copied, so changing the array passed in changes nothing.
 *
 * @throws TypeError if `refs` is not a function, or `configKeys` is not an
 *   array of non-empty strings. A bare string is rejected rather than read as
 *   one key per character.
 */
export function createSkillSource(init: { refs: SkillSource['refs']; configKeys?: readonly string[] }): SkillSource {
  const { refs, configKeys = [] } = init ?? ({} as typeof init);
  if (typeof refs !== 'function') {
    throw new TypeError(`a SkillSource needs a refs function, got ${refs === null ? 'null' : typeof refs}`);
  }
  if (typeof configKeys === 'string') {
    throw new TypeError(
      `configKeys takes an array of AI Config keys; pass [key] rather than a bare string. Got ${JSON.stringify(configKeys)}.`,
    );
  }
  if (!Array.isArray(configKeys)) {
    throw new TypeError(`configKeys must be an array of AI Config keys, got ${typeof configKeys}`);
  }
  for (const [index, key] of configKeys.entries()) {
    if (typeof key !== 'string' || key.length === 0) {
      throw new TypeError(`configKeys[${index}] must be a non-empty string, got ${JSON.stringify(key) ?? typeof key}`);
    }
  }
  return Object.freeze({ refs, configKeys: Object.freeze([...configKeys]) });
}

/**
 * Whether `value` is a {@link SkillSource}, by shape: an object with a `refs`
 * function. Arrays, `'*'` and skill values never have one.
 */
export function isSkillSource(value: unknown): value is SkillSource {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { refs?: unknown }).refs === 'function'
  );
}

/** Builds a frozen {@link SkillReference}. */
export function createSkillReference(init: { key: string; version: number }): SkillReference {
  return Object.freeze({ key: init.key, version: init.version });
}

/**
 * Freezes `value` and everything it reaches. Throws on a cycle, which
 * `structuredClone` keeps but JSON cannot carry, so the caller drops the tool.
 *
 * @internal Shared by the envelope path (`skillTools`) and `createSkill`, so
 * both freeze tool definitions to the same depth.
 */
export function deepFreeze<T>(value: T, ancestors: Set<object> = new Set()): T {
  if (typeof value === 'object' && value !== null) {
    if (ancestors.has(value)) throw new TypeError('cyclic tool definition');
    ancestors.add(value);
    for (const child of Object.values(value)) deepFreeze(child, ancestors);
    ancestors.delete(value);
    Object.freeze(value);
  }
  return value;
}

/**
 * Builds a frozen {@link Skill}.
 *
 * Does **not** verify the content; `writeSkills` re-verifies every skill before
 * writing it.
 */
export function createSkill(init: {
  key: string;
  version: number;
  content: Uint8Array;
  contentHash: string;
  name?: string | null;
  description?: string | null;
  tools?: ReadonlyArray<Tool>;
}): Skill {
  // Only the wrapper is frozen (a TypedArray can't be); `content` shares the
  // caller's bytes. Each tool definition is a deep-frozen copy, like the
  // envelope path's, so the caller's own objects stay mutable.
  return Object.freeze({
    key: init.key,
    version: init.version,
    content: init.content,
    contentHash: init.contentHash,
    name: init.name ?? null,
    description: init.description ?? null,
    tools: Object.freeze((init.tools ?? []).map((tool) => deepFreeze(structuredClone(tool)))),
  });
}

/** Builds a frozen {@link SkillOutcome}. `reason` is required. */
export function createSkillOutcome(init: {
  skill?: Skill | null;
  reason: SkillOutcomeReason;
  detail?: string | null;
}): SkillOutcome {
  return Object.freeze({
    skill: init.skill ?? null,
    reason: init.reason,
    detail: init.detail ?? null,
  });
}

/** Builds a frozen {@link ReconcileAction}. Internal to the reconcile. */
export function createReconcileAction(init: {
  key: string;
  action: ReconcileActionKind;
  version?: number | null;
  path?: string | null;
  error?: string | null;
}): ReconcileAction {
  return Object.freeze({
    key: init.key,
    action: init.action,
    version: init.version ?? null,
    path: init.path ?? null,
    error: init.error ?? null,
  });
}

/** Builds a frozen {@link ReconcileReport}, deriving `ok` and `errors`. */
export function createReconcileReport(actions: readonly ReconcileAction[]): ReconcileReport {
  const frozenActions = Object.freeze([...actions]);
  const errors = Object.freeze(frozenActions.filter((a) => a.action === 'error'));
  // `ok` is defined in terms of `errors` so the two can never disagree.
  return Object.freeze({ actions: frozenActions, ok: errors.length === 0, errors });
}

// ---------------------------------------------------------------------------
// Agent Skills — validation
// ---------------------------------------------------------------------------

/**
 * The skill key grammar. No `m` flag, so `$` cannot match before a trailing
 * newline and let `'pdf-extraction\n'` through as a directory name.
 */
const SKILL_KEY_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Longest permitted skill key. `writeSkills` applies a tighter bound, since most
 * filesystems cap a path component below 256 bytes.
 */
export const SKILL_KEY_MAX_LENGTH = 256;

/** Whether `key` is a valid skill key: `^[a-z0-9][a-z0-9-]*$`, at most 256 characters. */
export function isValidSkillKey(key: unknown): key is string {
  return typeof key === 'string' && key.length <= SKILL_KEY_MAX_LENGTH && SKILL_KEY_PATTERN.test(key);
}

/** Whether `version` is a valid skill version: an integer >= 1 (not `NaN`, `Infinity`, or a boolean). */
export function isValidSkillVersion(version: unknown): version is number {
  return typeof version === 'number' && Number.isInteger(version) && version >= 1;
}

/** Why `raw` is not a valid tool definition, or `null`; `key` names it in the message. */
export function parseTool(raw: unknown, key: string): string | null {
  if (!isObject(raw)) return `tools.${key} must be an object`;
  if (typeof raw.name !== 'string') return `tools.${key}.name must be a string`;
  if (raw.type !== 'function') return `tools.${key}.type must be "function"`;
  if (!isObject(raw.parameters)) return `tools.${key}.parameters must be an object`;
  return null;
}

/** Validates a raw LD flag variation as an AiConfigRep. */
export function parseAiConfig(raw: unknown): ParseResult<AiConfigRep> {
  if (!isObject(raw)) return { success: false, error: { message: 'Config must be an object' } };

  if (!isObject(raw.model) || typeof raw.model.name !== 'string') {
    return { success: false, error: { message: 'model.name is required and must be a string' } };
  }
  if (!isObject(raw.provider) || typeof raw.provider.name !== 'string') {
    return { success: false, error: { message: 'provider.name is required and must be a string' } };
  }

  const hasInstructions = typeof raw.instructions === 'string';
  const hasMessages = Array.isArray(raw.messages) && raw.messages.length > 0;
  const hasClassifiers = Array.isArray(raw.classifiers) && raw.classifiers.length > 0;
  if (!hasInstructions && !hasMessages && !hasClassifiers) {
    return {
      success: false,
      error: { message: 'AiConfigRep must have either instructions or a non-empty messages array' },
    };
  }

  if (Array.isArray(raw.messages)) {
    const validRoles = new Set(['user', 'assistant', 'system']);
    for (const msg of raw.messages) {
      if (!isObject(msg) || !validRoles.has(msg.role as string)) {
        return { success: false, error: { message: `Invalid message role: ${isObject(msg) ? msg.role : msg}` } };
      }
    }
  }

  if (raw.tools !== undefined) {
    if (!isObject(raw.tools)) {
      return { success: false, error: { message: 'tools must be an object' } };
    }
    for (const [k, v] of Object.entries(raw.tools)) {
      const err = parseTool(v, k);
      if (err) return { success: false, error: { message: err } };
    }
  }

  if (raw.outputFormat !== undefined && !isObject(raw.outputFormat)) {
    return { success: false, error: { message: 'outputFormat must be an object (JSON Schema)' } };
  }

  // `skills` is passed through unvalidated, so a malformed field never fails a
  // config call; `skillRefs` rejects it where the references are used.

  return { success: true, data: raw as AiConfigRep };
}

/**
 * Topology of an agent graph, as delivered in a graph flag variation.
 * Pure structure: a root config key and a map of source config key -> outgoing
 * edges. The agent configs themselves are resolved separately, per node key.
 */
export type GraphTopology = {
  root: string;
  edges?: Record<string, Array<{ key: string; handoff?: Record<string, unknown> }>>;
};

function parseGraphTopology(raw: unknown): ParseResult<GraphTopology> {
  if (!isObject(raw)) return { success: false, error: { message: 'Topology must be an object' } };
  if (typeof raw.root !== 'string') return { success: false, error: { message: 'root must be a string' } };
  return { success: true, data: raw as GraphTopology };
}

/** Exported as a public API; exposes the same safeParse/parse surface as the former zod schema. */
export const GraphTopologySchema = {
  safeParse: parseGraphTopology,
  parse(raw: unknown): GraphTopology {
    const result = parseGraphTopology(raw);
    if (!result.success) throw new Error(result.error.message);
    return result.data;
  },
};

export type TokenUsage = {
  /** Total input tokens, including uncached, cache-read, and cache-creation input. */
  input: number;
  output: number;
  total: number;
  /**
   * Provider-reported input breakdown.
   *
   * Only present for providers that report cache tokens *alongside* their input figure
   * (Anthropic, Bedrock Converse), because that is the only shape from which the split can
   * be recovered. OpenAI and LangChain count cache tokens inside `input`, so their handlers
   * must omit the cache fields to avoid double-counting — the breakdown is unavailable here
   * even though the same numbers do reach the span attributes. Read an absent `inputDetails`
   * as "not recoverable", never as "no cached tokens".
   */
  inputDetails?: {
    uncached: number;
    cacheRead: number;
    cacheCreation: number;
  };
};

/**
 * The result of a single judge evaluation — score, reasoning text, and token usage.
 * Matches the per-judge entry shape inside `ProviderResponse.judgeResults`.
 */
export type JudgeCallResult = {
  score: number;
  response: string;
  usage: { total: number; input: number; output: number };
  /** Metric name for this score. Set when the judge produced one event per label. */
  eventKey?: string;
};

export type ProviderResponse<T = string> = {
  response: T;
  usage: TokenUsage;
  /**
   * Judge evaluation results. Populated when `skipJudges` is `false` (the
   * default) and at least one judge ran during `invoke()` / `stream()`.
   */
  judgeResults?: Record<string, JudgeCallResult>;
  /**
   * Pre-packaged judge tasks produced when `skipJudges: true`. Each task is a
   * plain JSON-serialisable object that can be passed directly as `workerData`
   * to a `worker_threads.Worker` running `runJudge(task, handlers)`.
   *
   * `undefined` when `skipJudges` is `false` (judges ran inline).
   */
  judgeTasks?: JudgeTask[];
  /**
   * The sampled shadow requests, produced when `skipShadows: true`. Each task is
   * plain data that survives `structuredClone`. Run it with
   * `runShadow(task, handlers)`.
   *
   * `undefined` when `skipShadows` is `false` (shadows run in the background).
   */
  shadowTasks?: ShadowTask[];
  /**
   * Tracking payload from this invocation. Carried inside each {@link JudgeTask}
   * so that background judge results are attributed to the originating request
   * (run ID, config key, graph key, etc.).
   */
  trackData: TrackData;
};

/**
 * A fully-resolved, JSON-serializable snapshot of everything needed to execute
 * a judge evaluation in a worker thread or background process, without
 * re-fetching the variation from LaunchDarkly or re-running the main invocation.
 *
 * Produced by `config().prepareJudge()` on the main thread and passed to
 * `runJudge()` in the worker via `workerData`.
 */
export type JudgeTask = {
  /** The flag key that was used for the judge config variation. */
  configKey: string;
  /** The already-fetched judge AI config variation (plain JSON). */
  judgeConfig: AiConfigRep;
  /** Variation metadata for the judge config. */
  judgeMeta: VariationMeta;
  /**
   * The judge variation exactly as the LaunchDarkly SDK returned it. Written as
   * `feature_flag.result.value` on the judge span when the judge's handler captures content.
   */
  judgeValue?: unknown;
  /** The LLM response to evaluate. */
  actualOutput: string;
  /**
   * The user input of the originating invocation, shown to the judge before the
   * response. A TypeSafe judge reads this as Jev's `input` field.
   */
  userInput?: string;
  /**
   * The originating invocation's rendered tool-call trajectory, shown to the
   * judge between the input and the response. A string, so the task survives
   * structured clone. `''` when the invocation had no tools.
   */
  trajectory?: string;
  /** The LaunchDarkly context from the originating invocation. */
  userContext: LDContext;
  /** Optional template variables to pass to the judge handler. */
  variables?: Record<string, unknown>;
  /** Provider name from the judge config (pre-resolved for handler selection). */
  judgeProvider: string | undefined;
  /** Effective mode after normalisation (pre-resolved for handler selection). */
  judgeMode: 'agent' | 'messages';
  /**
   * When `true`, the worker must collapse the judge config's `messages` array
   * into a single `instructions` string before calling the handler. Pre-computed
   * on the main thread so the worker doesn't need to replicate the selection logic.
   */
  collapseMessages: boolean;
  /** LD metric key to track the score against. */
  evaluationMetricKey?: string;
  /**
   * Track data from the parent invocation (run ID, config key, graph key, etc.).
   * Included in the LD track call so the judge result is attributed to the
   * originating request.
   */
  parentTrackData: TrackData;
};

/**
 * Result returned by `runJudge()` — the judge score, reasoning text, token
 * usage, and the merged track data ready to pass directly to `getClient().track()`.
 */
export type JudgeRunResult = JudgeCallResult & {
  /**
   * Track data with `judgeConfigKey` merged in. Pass this directly to
   * `getClient().track(task.evaluationMetricKey, task.userContext, trackData, score)`
   * from the main thread after the worker posts its result.
   */
  trackData: TrackData & { judgeConfigKey: string };
  /**
   * Present when one judge call produced several scores, as a TypeSafe Jev
   * classifier does. Keys are `configKey.questionKey`. `score` / `response` on
   * this result are the first entry. Every entry carries the call's full usage
   * and, for a classifier, its `eventKey`.
   */
  results?: Record<string, JudgeCallResult>;
  /**
   * One LaunchDarkly metric per classifier. When this is set, track each entry's
   * `eventKey` and do not also track `evaluationMetricKey`.
   */
  metrics?: Array<{ eventKey: string; score: number; judgeConfigKey: string }>;
};

export type ProviderSetupFn = () => ProviderHandler;

/**
 * A single text-delta event emitted by a handler's streaming implementation.
 * Handlers yield these through their `stream` function; the client accumulates
 * them and re-emits them as the public {@link StreamEvent} shape.
 */
export type HandlerStreamEvent =
  | { type: 'chunk'; text: string }
  | { type: 'done'; output?: string; usage: Record<string, unknown> };

/**
 * Public stream event emitted by `model().stream()` and `routedModel().stream()`.
 * Callers iterate an `AsyncGenerator<StreamEvent>` to receive text chunks as
 * they arrive, then handle the final `done` event for usage and judge results.
 */
export type StreamEvent =
  | { type: 'chunk'; text: string }
  | {
      type: 'done';
      response: string;
      usage: TokenUsage;
      judgeResults?: ProviderResponse['judgeResults'];
      /** The sampled shadow requests, present only when `skipShadows` is `true`. See {@link ProviderResponse.shadowTasks}. */
      shadowTasks?: ShadowTask[];
    };

/**
 * Public stream event emitted by {@link graph}.stream(). Extends the single-config
 * chunk/done flow with node-boundary metadata so callers can render per-node UI
 * while the graph router still owns handoffs and graph-level telemetry.
 */
export type GraphStreamEvent =
  | { type: 'node_start'; nodeKey: string }
  | { type: 'chunk'; text: string; nodeKey: string }
  | {
      type: 'node_done';
      nodeKey: string;
      response: string;
      usage: TokenUsage;
      /** This node's own judge results. Absent when none of its judges produced one. */
      judgeResults?: ProviderResponse['judgeResults'];
    }
  | { type: 'handoff'; sourceKey: string; targetKey: string }
  | {
      type: 'done';
      response: string;
      usage: TokenUsage;
      judgeResults?: ProviderResponse['judgeResults'];
    };

export type ProviderHandler = ((
  config: AiConfigRep,
  userInput?: string,
  toolHandlers?: Record<string, ToolHandlerFn | NativeTool>,
  variables?: Record<string, unknown>,
  history?: Message[],
) => Promise<{
  output?: unknown;
  usage?: Record<string, unknown>;
}>) & {
  providesFor?: [provider: string, type: 'agent' | 'messages'];
  /**
   * Allowlist consulted only when `providesFor` starts with `'*'`. Names must match
   * `config.provider.name` exactly. Omitted means the wildcard accepts every provider.
   */
  providers?: readonly string[];
  /**
   * Whether this handler writes conversation content on its spans. Declared here so the client
   * core can apply the same gate to content it writes on the handler's behalf (notably the judge's
   * reasoning) without reaching into the handler's closure.
   *
   * On a handler built with {@link createHandler} or a handler factory, reading it returns the
   * effective value for a run starting now: the handler's explicit `true` or `false` when it has
   * one, otherwise the default from {@link configure}, otherwise `true`. Assigning `true` or
   * `false` sets this handler's override and does not change the process default. A plain function
   * that never went through `createHandler` has no value here and follows the process default.
   */
  captureContent?: boolean;
  /**
   * Optional streaming implementation. When present, `model().stream()` calls
   * this instead of the blocking handler and forwards `chunk` events to the
   * caller in real time. When absent, `model().stream()` falls back to calling
   * the blocking handler and emitting its output as a single chunk.
   */
  stream?: (
    config: AiConfigRep,
    userInput?: string,
    toolHandlers?: Record<string, ToolHandlerFn | NativeTool>,
    variables?: Record<string, unknown>,
    history?: Message[],
  ) => AsyncGenerator<HandlerStreamEvent>;
};

/** @deprecated Use `ConfigArgs` with the `config()` function instead. */
export type ModelArgs = {
  key: string;
  handler: ProviderHandler;
  toolHandlers?: Record<string, ToolHandlerFn | NativeTool>;
};

/** Instantiation args for {@link config}. */
export type ConfigArgs = {
  key: string;
  /** One handler or an ordered array of handlers. Routing selects the match by provider + mode. */
  handler?: ProviderHandler | ProviderHandler[];
  toolHandlers?: Record<string, ToolHandlerFn | NativeTool>;
  /**
   * One or more registries to source handlers and tools from. Local
   * `handler`/`toolHandlers` take precedence over registry values.
   */
  registry?: RegistryInput;
  /**
   * When `true`, automatic judge evaluations configured via `judgeConfiguration`
   * are skipped during `invoke()` and `stream()`. Use this when you intend to
   * run judges manually and asynchronously via `config().judge()` after the main
   * response has been returned to the caller.
   */
  skipJudges?: boolean;
  /**
   * When `true`, the shadow requests LaunchDarkly attached to the matched rule or
   * fallthrough are not run in the background. `invoke()` returns them as
   * `shadowTasks` instead, and `stream()` returns them on its `done` event. Run
   * each one with `runShadow(task, handlers)`, for example on a queue or a worker.
   */
  skipShadows?: boolean;
  /**
   * How long, in seconds, a shadow request may run before it is tracked as an error with
   * `error: 'timeout'`. Default 30. Fractions are allowed (`0.5` is 500 ms). `config()` throws a
   * `RangeError` unless it is finite, greater than 0 and at most 2147483.647.
   */
  shadowTimeoutSeconds?: number;
};

/**
 * Everything needed to run and track one sampled shadow request. Running it
 * evaluates no flag except the shadow's judges. Plain data, so it survives
 * `structuredClone`. `config()` returns these as `shadowTasks` when
 * `skipShadows` is `true`. Run one with `runShadow(task, handlers)`.
 */
export type ShadowTask = {
  configKey: string;
  shadowRequestId: string;
  config: AiConfigRep;
  meta: VariationMeta;
  userInput: string | undefined;
  history: Message[] | undefined;
  variables: Record<string, unknown> | undefined;
  context: LDContext;
  /** How long, in seconds, the shadow may run before it is tracked as a timeout. */
  timeoutSeconds: number;
  trackData: {
    runId: string;
    isShadow: true;
    primaryVariationKey: string;
    shadowRequestId: string;
    ownerKind: string;
    ownerId: string;
  };
  spanAttributes: Record<string, string | boolean>;
  /** The caller's conversation id when the shadow was sampled. `runShadow()` runs under exactly this id. */
  conversationId?: string;
};

/** The outcome of one shadow run. The answer is discarded, so there is none. */
export type ShadowResult = {
  usage: TokenUsage;
  trackData: TrackData & ShadowTask['trackData'];
  error?: string;
  /** The shadow's own judge scores, present only when at least one of its judges scored. */
  judgeResults?: ProviderResponse['judgeResults'];
};

/**
 * Payload attached to every LaunchDarkly tracking event. `graphKey` is present
 * only when the event was produced while executing inside an agent graph.
 */
export type TrackData = {
  runId: string;
  configKey: string;
  variationKey: string;
  version: number;
  modelName: string;
  providerName: string;
  /** Stable key of the pinned model config (from `_ldMeta.modelKey`). Omitted when absent. */
  modelKey?: string;
  /** Pinned model config version (from `_ldMeta.modelVersion`). Omitted when absent. */
  modelVersion?: number;
  graphKey?: string;
  toolKey?: string;
  judgeConfigKey?: string;
  /** LD environment MongoDB ObjectId — used to set feature_flag.set.id on OTel spans. */
  environmentId?: string;
};

// ============================================================================
// Agent graph types
// ============================================================================

/** A single directed edge between two agent configs in a graph. */
export type GraphEdge = {
  /** Stable edge identifier, of the form `${sourceKey}-${targetKey}`. */
  key: string;
  sourceKey: string;
  targetKey: string;
  /** Optional handoff data attached to the edge in the graph definition. */
  handoff?: Record<string, unknown>;
};

/** A node in a resolved agent graph: an evaluated agent config plus its edges. */
export type GraphNode = {
  key: string;
  config: AiConfigRep;
  meta: VariationMeta;
  /** Outgoing edges from this node. */
  edges: GraphEdge[];
  /** True when the node has no outgoing edges. */
  isTerminal: () => boolean;
};

/** Per-node options for {@link GraphDefinition.runNode}. */
export type RunNodeOptions = {
  variables?: Record<string, unknown>;
  toolHandlers?: Record<string, ToolHandlerFn | NativeTool>;
  /**
   * The node we are handing off from. When provided, `runNode` emits
   * `$ld:ai:graph:handoff_success` / `handoff_failure` for the transition.
   */
  from?: GraphNode;
  /**
   * Prior conversation turns to pass into this node's handler. Only the graph's
   * root node receives `history` on the first hop; subsequent nodes stay
   * oriented through the string `[Original request]` / `[Previous agent
   * response]` threading instead.
   */
  history?: Message[];
};

/**
 * Result of {@link GraphDefinition.route}: a normal node response plus the
 * edge the model chose to hand off to (`next`). `next` is undefined when the
 * model produced a terminal answer without selecting a transfer.
 */
export type RouteResult = ProviderResponse & {
  next?: GraphNode;
};

/** A visitor invoked per node by {@link GraphDefinition.traverse}. */
// biome-ignore lint/suspicious/noExplicitAny: T = any default keeps existing call-sites working without type annotations
export type TraverseVisitor<T = any> = (node: GraphNode, ctx: Record<string, unknown>) => T | Promise<T>;

/**
 * A resolved agent graph. Exposes topology accessors (parity with the Python
 * SDK), a tracked per-node executor, and the ordered-walk primitives that
 * framework packages build upon.
 */
export type GraphDefinition = {
  key: string;
  enabled: boolean;
  root: GraphNode | null;
  getNode: (key: string) => GraphNode | undefined;
  getChildNodes: (key: string) => GraphNode[];
  getParentNodes: (key: string) => GraphNode[];
  terminalNodes: () => GraphNode[];
  edgesFrom: (key: string) => GraphEdge[];
  /** Execute a single node through the tracked `config().invoke()` path. */
  runNode: (node: GraphNode, input?: string, opts?: RunNodeOptions) => Promise<ProviderResponse>;
  /**
   * Execute a node, presenting its outgoing edges to the model as handoff
   * choices, and return the response plus the chosen `next` node (if any).
   * Emits `$ld:ai:graph:handoff_*` for the edge the model actually selected.
   */
  route: (node: GraphNode, input?: string, opts?: RunNodeOptions) => Promise<RouteResult>;
  /** Walk root -> leaves (deepest last), awaiting each visitor result. */
  // biome-ignore lint/suspicious/noExplicitAny: T = any default keeps existing call-sites working without type annotations
  traverse: <T = any>(fn: TraverseVisitor<T>, ctx?: Record<string, unknown>) => Promise<T | undefined>;
  /** Walk children before parents (each node once, root last), awaiting each visitor result. */
  // biome-ignore lint/suspicious/noExplicitAny: T = any default keeps existing call-sites working without type annotations
  reverseTraverse: <T = any>(fn: TraverseVisitor<T>, ctx?: Record<string, unknown>) => Promise<T | undefined>;
};

/**
 * Options for {@link graph}. Context is passed per-call rather than at
 * instantiation, so each `.invoke()` can use a different LDContext.
 */
export type GraphOptions = {
  /**
   * Candidate handlers; each node is routed by its provider + mode.
   * Required when using `graph()` or `def.runNode()`. May be omitted when
   * passing the result of `resolveGraph` to a framework-native runner
   * (`toOpenAIAgents`, `toLangGraph`, `toClaudeAgents`) that handles
   * execution without going through `runNode`.
   */
  handlers?: ProviderHandler[];
  toolHandlers?: Record<string, ToolHandlerFn | NativeTool>;
  /** Optional graph-level judge config key, evaluated against the final output. */
  graphJudge?: string;
  /**
   * One or more registries to source handlers and tools from. Local
   * `handlers`/`toolHandlers` take precedence over registry values; when an
   * array is given, later entries override earlier ones on conflict.
   */
  registry?: RegistryInput;
};

/** Options for {@link resolveGraph}. Requires a context at resolution time. */
export type GraphArgs = GraphOptions & {
  context: LDContext;
};

/** Aggregate result returned by `graph(...).invoke()`. */
export type ProviderGraphResponse = {
  response: string;
  usage: TokenUsage;
  judgeResults?: ProviderResponse['judgeResults'];
};

/**
 * Process-wide behavior defaults, applied by {@link configure}.
 *
 * `captureContent` is the default for writing prompts, model output, tool arguments, tool results
 * and judge explanations on spans. The built-in value is `true`: a process that never calls
 * `configure` sends that text. It is a default, not a ceiling: an explicit `true` or `false` on a
 * handler factory or a convenience wrapper overrides it, and an explicit `false` removes the text
 * everywhere, including on offline evaluation spans. Further process-wide defaults are added as
 * fields on this type.
 */
export interface SDKOptions {
  /** Default for conversation content on spans. Omitted means the built-in `true`. */
  readonly captureContent?: boolean;
}

export type InitBaseClientOptions = {
  sdkKey?: string;
  baseUri?: string;
  streamUri?: string;
  eventsUri?: string;
  // Telemetry-related options
  serviceName?: string;
  environment?: string;
  otlpEndpoint?: string;
};

/** Instantiation args for {@link routedModel}. */
export type RoutedModelArgs = {
  key: string;
  handlers?: ProviderHandler[];
  toolHandlers?: Record<string, ToolHandlerFn | NativeTool>;
  /**
   * One or more registries to source handlers and tools from. Local
   * `handlers`/`toolHandlers` take precedence over registry values.
   */
  registry?: RegistryInput;
};
