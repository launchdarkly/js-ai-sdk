# `@launchdarkly/ai-bedrock-agents`

Amazon Bedrock agent handler for `@launchdarkly/ai-server`, powered by the Strands Agents SDK. It constructs a Strands `Agent` with a `BedrockModel`, forwards tools and structured history, and emits the provider-neutral span tree.

**`providesFor`:** `['Bedrock', 'agent']` — matches flag variations where `provider.name` is `"Bedrock"` and `meta.mode` is `"agent"`.

## Installation

```bash
yarn add @launchdarkly/ai-server @launchdarkly/ai-bedrock-agents @opentelemetry/api
```

Use IAM, `AWS_BEARER_TOKEN_BEDROCK`, an explicit `apiKey`, or a caller-owned `BedrockRuntimeClient`.

## Usage

### With `config()`

```ts
import { config } from '@launchdarkly/ai-server';
import { createBedrockAgentsHandler } from '@launchdarkly/ai-bedrock-agents';

const result = await config({
  key: 'bedrock-agent-config',
  handler: createBedrockAgentsHandler({ region: 'us-east-1' }),
}).invoke('Research this topic', { kind: 'user', key: 'user-123' });
```

### Convenience wrapper

```ts
import { bedrockAgents } from '@launchdarkly/ai-bedrock-agents';

const result = await bedrockAgents('bedrock-agent-config', 'Research this topic', {
  kind: 'user',
  key: 'user-123',
});
```

Like `config()`, `bedrockAgents` runs the [shadow requests](../client/README.md#shadow-requests) on the rule that served the call, and it accepts `skipShadows` and `shadowTimeoutSeconds`. It brings only this package's Bedrock agent handler, so a shadow on another provider or in messages mode runs only if you pass a `registry` with a handler for it, and is skipped otherwise.

### Graph wrapper

`bedrockGraph` pre-wires exactly one `['Bedrock', 'agent']` handler into `graph()`:

```ts
import { bedrockGraph } from '@launchdarkly/ai-bedrock-agents';

const result = await bedrockGraph('bedrock-graph', {}).invoke('Start here', {
  kind: 'user',
  key: 'user-123',
});
```

## Options

- `client` — a pre-constructed `BedrockRuntimeClient` installed on the Strands model. It remains caller-owned.
- `apiKey` — a Bedrock bearer token. Takes precedence over `AWS_BEARER_TOKEN_BEDROCK`.
- `region` — the AWS endpoint region, not the inference-profile prefix.
- `modelOptions(config)` — called per invocation; its result is merged into the Strands `BedrockModel` options. The handler-generated `modelId` stays authoritative.
- `captureContent` — overrides the process default for conversation content on spans.

`model.region` is an inference-profile prefix such as `us` or `global`; it is prepended to `model.name` once, and an id that already has the prefix is sent unchanged. Documented `model.parameters` are forwarded to the Strands model. `model.custom` is never read. When `outputFormat` is set, its schema is passed to Strands' structured-output mechanism and the parsed object is returned.
