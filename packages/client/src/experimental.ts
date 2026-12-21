/**
 * Experimental features of the LaunchDarkly AI SDK core client.
 *
 * Import from `@launchdarkly/ai-server/experimental`. Every name here is
 * published, but may change in a minor release. None of these names is
 * exported from the package root.
 *
 * Shadow requests are part of `config()` now. The names below are deprecated
 * and delegate to the core API. They are kept until the next major release.
 */

export {
  runShadow,
  type ShadowConfigArgs,
  type ShadowResult,
  type ShadowTask,
  shadowConfig,
} from './shadow-requests-deprecated.js';
