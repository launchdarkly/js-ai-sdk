import { type AiConfigRep, type ToolHandlerFn, toolResultString } from '@launchdarkly/ai-server';
import type { Agent, AgentConfiguration, FunctionTool, Tool } from '@openai/agents';
import { tool } from '@openai/agents';
import { buildMaxTurns, buildModelSettings } from './model-parameters.js';

// biome-ignore lint/suspicious/noExplicitAny: an Agent of any context and output type
export type AnyAgent = Agent<any, any>;

/** What the variation mapping needs besides the agent and the config. */
type MapOptions = {
  /** The variation's prompt as one instruction string, already rendered. */
  instructions: string | undefined;
  /** Implementations of variation tools the code agent does not define. */
  toolHandlers?: Record<string, ToolHandlerFn>;
  /** Logs a warning once. */
  warnOnce?: (id: string, message: string) => void;
};

/** Thrown when a variation cannot run on the code's agent. Its message is the reason. */
export class CannotRunError extends Error {
  override name = 'CannotRunError';
}

export const isFunctionTool = (t: Tool): t is FunctionTool => (t as { type?: string }).type === 'function';

/**
 * The one mapping of an AI Config variation onto a copy of a code-defined agent: the changes to
 * pass to `agent.clone()`. It replaces only what the variation defines, the prompt, model, model
 * settings and tool selection, and keeps everything else the code set: name, handoffs, guardrails,
 * output type and hosted tools. `resolveOpenAIAgent`, the handler's `agent` option and the native
 * graph's code agents all use it. Throws {@link CannotRunError} for a provider the Agents SDK
 * cannot reach.
 */
export function mapVariationOntoAgent(
  agent: AnyAgent,
  config: AiConfigRep,
  { instructions, toolHandlers = {}, warnOnce = () => {} }: MapOptions,
): Partial<AgentConfiguration> {
  const provider = (config.provider?.name ?? '').toLowerCase();
  if (provider !== '' && provider !== 'openai') {
    throw new CannotRunError(`provider ${config.provider.name} is not reachable from the OpenAI Agents SDK`);
  }
  const changes: Partial<AgentConfiguration> = {};
  if (instructions !== undefined) changes.instructions = instructions;
  if (config.model?.name) changes.model = config.model.name;

  const settings = buildModelSettings(config.model?.parameters);
  if (settings) changes.modelSettings = { ...agent.modelSettings, ...settings };
  if (buildMaxTurns(config.model?.parameters) !== undefined) {
    // biome-ignore lint/suspicious/noConsole: this package has no logger abstraction
    console.debug('[LaunchDarkly] max_turns is a Runner.run option, which the app owns. It is not applied.');
  }

  if (config.tools) {
    const codeTools = new Map(agent.tools.filter(isFunctionTool).map((t) => [t.name, t]));
    const selected: Tool[] = [];
    for (const [name, variationTool] of Object.entries(config.tools)) {
      const codeTool = codeTools.get(name);
      if (codeTool) {
        selected.push(variationTool.description ? { ...codeTool, description: variationTool.description } : codeTool);
      } else if (Object.hasOwn(toolHandlers, name) && typeof toolHandlers[name] === 'function') {
        // Own entries only, so `constructor` or `toString` never resolves to `Object.prototype`.
        const handler = toolHandlers[name];
        selected.push(
          tool({
            name,
            description: variationTool.description ?? '',
            strict: false,
            // biome-ignore lint/suspicious/noExplicitAny: OpenAI Agents SDK tool parameters type does not accept Record<string, unknown>
            parameters: variationTool.parameters as any,
            errorFunction: null,
            execute: async (args) => toolResultString(await (handler as (...a: unknown[]) => unknown)(args)),
          }),
        );
      } else {
        warnOnce(
          `tool-dropped\0${name}`,
          `The variation's tool "${name}" has no code tool and no toolHandlers entry. It is not offered.`,
        );
      }
    }
    // Hosted tools, computer tools and the like are the code's and are kept.
    changes.tools = [...agent.tools.filter((t) => !isFunctionTool(t)), ...selected];
  }
  return changes;
}
