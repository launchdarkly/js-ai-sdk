# `@launchdarkly/ai-bedrock-messages`

Amazon Bedrock Converse handler for `@launchdarkly/ai-server`. It runs a manual tool-use loop over `ConverseCommand` / `ConverseStreamCommand`, with structured-output prompt injection, multimodal history, streaming, and caller-owned `BedrockRuntimeClient` instances.

**`providesFor`:** `['Bedrock', 'messages']` — matches flag variations where `provider.name` is `"Bedrock"` and `meta.mode` is `"messages"`.

## Installation

```bash
yarn add @launchdarkly/ai-server @launchdarkly/ai-bedrock-messages @opentelemetry/api
```

Use the normal AWS credential chain, set `AWS_BEARER_TOKEN_BEDROCK`, pass `apiKey`, or inject a configured client.

## Usage

### With `config()`

```ts
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { config } from '@launchdarkly/ai-server';
import { createBedrockMessagesHandler } from '@launchdarkly/ai-bedrock-messages';

const handler = createBedrockMessagesHandler({
  client: new BedrockRuntimeClient({ region: 'us-east-1' }),
  converseOptions: (config) => ({ requestMetadata: { model: config.model.name } }),
});

const result = await config({ key: 'bedrock-config', handler }).invoke(
  'Hello',
  { kind: 'user', key: 'user-123' },
);
```

### Convenience wrapper

```ts
import { bedrockMessages } from '@launchdarkly/ai-bedrock-messages';

const result = await bedrockMessages('bedrock-config', 'Hello', { kind: 'user', key: 'user-123' });
```

Like `config()`, `bedrockMessages` runs the [shadow requests](../client/README.md#shadow-requests) on the rule that served the call, and it accepts `skipShadows` and `shadowTimeoutSeconds`. It brings only this package's Bedrock messages handler, so a shadow on another provider or in agent mode runs only if you pass a `registry` with a handler for it, and is skipped otherwise.

## Options

- `client` — a pre-constructed `BedrockRuntimeClient`, used for every turn and stream. It remains caller-owned and is never reconfigured or destroyed.
- `apiKey` — a Bedrock bearer token. Takes precedence over `AWS_BEARER_TOKEN_BEDROCK`.
- `region` — the AWS endpoint region for the client the handler builds. It is not the inference-profile prefix.
- `converseOptions(config)` — called once per provider turn; its result is merged into the `Converse` / `ConverseStream` input after the handler's own fields.
- `captureContent` — overrides the process default for conversation content on spans.

`model.region` is an inference-profile prefix such as `us` or `global`; it is prepended to `model.name` once, and an id that already has the prefix is sent unchanged. `model.parameters` maps only the documented common inference parameters. `model.custom` is never read.
