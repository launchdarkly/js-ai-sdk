/**
 * LaunchDarkly AI SDK integration for Google ADK agents.
 */
import { registerAiSdkPackage } from '@launchdarkly/ai-server';
import { LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION } from './version.js';

registerAiSdkPackage(LD_AI_PACKAGE_NAME, LD_AI_PACKAGE_VERSION);

export { type GoogleAdkGraphOptions, googleAdkGraph } from './graph.js';
export {
  createGoogleAdkAgentsHandler,
  type GoogleAdkAgentsOptions,
  googleAdkAgents,
} from './handler.js';
export {
  type AdkGraphCallOptions,
  type AdkGraphDefinition,
  type AdkGraphNode,
  type AdkGraphOptions,
  toAdkAgents,
} from './native-graph.js';
