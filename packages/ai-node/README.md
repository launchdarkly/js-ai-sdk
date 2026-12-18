# `@launchdarkly/ai-node`

Node.js convenience wrapper for the LaunchDarkly AI SDK.

This package re-exports the full public API of [`@launchdarkly/ai-server`](../client/README.md) and carries `@launchdarkly/node-server-sdk` as a **hard dependency**. For standard Node.js applications, installing this single package is all that is needed. This package and `@launchdarkly/ai-server` require `@opentelemetry/api` as a peer dependency, which npm 7+ and pnpm 8+ install automatically; with Yarn or older package managers, add it yourself (`yarn add @opentelemetry/api`).

## When to use this package

| Runtime | Install |
|---|---|
| Node.js (server, Lambda, containers) | `@launchdarkly/ai-node` ← **this package** |
| Edge runtimes (Vercel, Cloudflare, etc.) | `@launchdarkly/ai-server` directly, then call `initClient(preInitializedClient)` |

## Installation

```bash
npm install @launchdarkly/ai-node dotenv
```

Add whichever handler package(s) your application uses:

```bash
npm install @launchdarkly/ai-openai-messages
# or
npm install @launchdarkly/ai-claude-agents
# etc.
```

Optionally, install [`@launchdarkly/ai-otel`](../ai-otel/README.md) to enable trace export to the LaunchDarkly Observability dashboard:

```bash
npm install @launchdarkly/ai-otel
```

`initClient()` detects the OTel packages at runtime and configures tracing automatically. If they are absent, a single `console.warn` is emitted and all AI calls continue normally with no-op spans.

## Usage

Import from `@launchdarkly/ai-node` exactly as you would from `@launchdarkly/ai-server` — the API surface is identical.

```ts
import 'dotenv/config';
import { config, shutdown } from '@launchdarkly/ai-node';
import { createOpenAIMessagesHandler } from '@launchdarkly/ai-openai-messages';

const caller = config({
  key: 'my-ai-config-flag',
  handler: createOpenAIMessagesHandler(),
});

const result = await caller.invoke(
  'What is feature flagging?',
  { kind: 'user', key: 'user-123' },
);

console.log(result.response);
await shutdown();
```

`@launchdarkly/node-server-sdk` is auto-discovered by `initClient()` via dynamic import. The `LD_SDK_KEY` environment variable is read automatically — no explicit `initClient()` call is required unless you need programmatic options or early startup initialization.

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `LD_SDK_KEY` | Yes | LaunchDarkly server-side SDK key |
| `LD_BASE_URI` | No | Override the LaunchDarkly polling base URI |
| `LD_STREAM_URI` | No | Override the streaming URI |
| `LD_EVENTS_URI` | No | Override the events URI |
| `LD_SERVICE_NAME` | No | OTel `service.name` resource attribute (default: `nodejs-sdk`) |
| `LD_ENVIRONMENT` | No | `deployment.environment` attribute attached to telemetry |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | No | OTLP endpoint override (default: LaunchDarkly Observability backend) |

## `inspectConfig(key, context)`

Reads an AI Config flag variation **without invoking any AI provider**. Re-exported from `@launchdarkly/ai-server` — see the [full reference there](../client/README.md#inspectconfigkey-context).

```ts
import { inspectConfig } from '@launchdarkly/ai-node';

const result = await inspectConfig('my-ai-config-flag', { kind: 'user', key: 'user-123' });
if (result.enabled) {
  console.log(result.config?.model?.name);
}
```

Never throws. Returns `{ enabled: boolean, config: AiConfigRep | null, meta: VariationMeta | null }`.

## CommonJS, AWS Lambda, and Webpack

This package publishes both an ESM entry point (`dist/index.js`) and a CommonJS one (`dist/index.cjs`), so all of these work:

```js
const { config, initClient } = require('@launchdarkly/ai-node');
const { config } = await import('@launchdarkly/ai-node');
```

```ts
import { config, initClient } from '@launchdarkly/ai-node';
```

A Lambda that emits CommonJS and bundles with Webpack + [`webpack-node-externals`](https://www.npmjs.com/package/webpack-node-externals) works whether the LaunchDarkly AI packages are left external or inlined — no allowlist is required. Versions before 0.3.0 were ESM-only and failed at load time with `ERR_PACKAGE_PATH_NOT_EXPORTED` when externalized; if you are pinned to one of those, allowlist them so the bundler inlines them instead:

```js
// webpack.config.js — only needed on 0.2.x and earlier
const nodeExternals = require('webpack-node-externals');

module.exports = {
  target: 'node22',
  externals: [nodeExternals({ allowlist: [/^@launchdarkly\/ai-/] })],
};
```

## Experimental features

Experimental features are not exported from the package root. Import them from
`@launchdarkly/ai-node/experimental`, which re-exports `@launchdarkly/ai-server/experimental`, so
you need no direct dependency on `@launchdarkly/ai-server`. Names there may change in a minor
release. No feature is experimental now. Shadow requests are part of `config()`; see the
[Shadow requests guide](../client/README.md#shadow-requests). The experimental `shadowConfig` and
`runShadow` are deprecated and kept until the next major release.

Agent Skills is no longer experimental: import it from the package root, for example
`import { InMemorySkillStore, setSkillStore } from '@launchdarkly/ai-node';`. It requires
`@launchdarkly/ai-node` 1.0.0 or later. See the
[Agent Skills guide](../client/README.md#agent-skills).

Evaluations from Code is no longer experimental: import it from the package root, for example
`import { initEvaluations } from '@launchdarkly/ai-node';`. It requires
`@launchdarkly/ai-node` 1.0.0 or later. See the
[Evaluations from Code guide](../client/README.md#evaluations-from-code).

## Full API reference

See [`@launchdarkly/ai-server`](../client/README.md) — all exports are re-exported unchanged from this package.
