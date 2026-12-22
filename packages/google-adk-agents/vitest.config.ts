import { createRequire } from 'node:module';
import { defineConfig } from 'vitest/config';

// `@google/adk` pins its own `@opentelemetry/api` 1.9.0, so next to the root copy there are two API
// instances, and ADK's tracer then talks to a no-op provider. Route ADK's import to the one copy
// the handler uses so the real-runner tests see the spans ADK really emits.
const api = createRequire(import.meta.url).resolve('@opentelemetry/api');

export default defineConfig({
  resolve: { alias: { '@opentelemetry/api': api } },
  test: { server: { deps: { inline: [/@google\/adk/] } } },
});
