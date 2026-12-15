# `@launchdarkly/ai-litellm-messages`

**Experimental.** This package stays on 0.x until the Python and JavaScript LiteLLM integrations match.

LiteLLM messages integration for `@launchdarkly/ai-server`. It uses the OpenAI
chat-completions client while requiring a user-owned OpenAI-compatible LiteLLM
proxy. Evaluated LaunchDarkly model names are passed through unchanged, except that a Bedrock model
gets the variation's `model.region` prefix (see below).

## Installation

```bash
npm install @launchdarkly/ai-node @launchdarkly/ai-litellm-messages
```

Run a LiteLLM proxy and set its OpenAI-compatible endpoint:

```bash
LITELLM_BASE_URL=http://localhost:4000/v1
# Only required when the proxy has authentication enabled:
LITELLM_API_KEY=your-proxy-key
```

Provider credentials such as `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` belong on
the proxy, not in the Node.js application.

## Usage

```ts
import { config } from '@launchdarkly/ai-server';
import { createLiteLLMMessagesHandler } from '@launchdarkly/ai-litellm-messages';

const result = await config({
  key: 'ai-config',
  handler: createLiteLLMMessagesHandler(),
}).invoke('Hello', { kind: 'user', key: 'user-123' });
```

Like `config()`, `litellmMessages` runs the [shadow requests](../client/README.md#shadow-requests) on the rule that served the call, and it accepts `skipShadows` and `shadowTimeoutSeconds`. It brings only this package's handler, which serves any provider in messages mode, so a shadow in agent mode runs only if you pass a `registry` with a handler for it, and is skipped otherwise.

The handler advertises `['*', 'messages']`, supports tools, structured output,
multimodal history, streaming, and `captureContent` (unset follows the `configure()`
default, which is on). `baseURL` (or
`LITELLM_BASE_URL`) is mandatory unless `client` or `clientFactory` is supplied,
and `createLiteLLMMessagesHandler` throws at creation when it is missing. The
agents package throws at creation the same way.
It reads the optional proxy credential from `LITELLM_API_KEY`; an unauthenticated
proxy needs no key. Internally, unauthenticated proxies receive a non-secret
placeholder rather than an unrelated provider credential. Explicit `baseURL`
and `apiKey` options override the environment.

`maxRetries` sets how many times the client the handler builds retries a failed request (a
rate limit, a timeout, a 5xx); omit it to keep the client's default of 2. It cannot be combined
with `client` or `clientFactory`: set the retry count on that client instead.

For a Bedrock model, the variation's `model.region` (`us`, `global`, ...) is added once as a
prefix on the Bedrock model id; an id that already has a known prefix, and an ARN, are sent unchanged.

Because this is a wildcard messages handler, do not register it together with
another `['*', 'messages']` handler such as LangChain in the same registry.
