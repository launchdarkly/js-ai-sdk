import { tool } from '@langchain/core/tools';
import {
  isFunctionTool,
  type NativeTool,
  type Tool,
  type ToolHandlerFn,
  toolResultString,
} from '@launchdarkly/ai-server';

export const offeredToolEntries = (
  configTools: Record<string, Tool> | undefined,
  toolHandlers: Record<string, ToolHandlerFn | NativeTool>,
) =>
  Object.entries(configTools ?? {}).filter(
    ([name]) => Object.hasOwn(toolHandlers, name) && isFunctionTool(name, toolHandlers[name]),
  );

export const buildAgentTools = (
  entries: [string, Tool][],
  toolHandlers: Record<string, ToolHandlerFn | NativeTool>,
  aliases: ReadonlyMap<string, string>,
) =>
  entries.map(([name, toolConfig]) =>
    tool(
      async (args: Record<string, unknown>) => {
        const result = await (toolHandlers[name] as (...args: unknown[]) => unknown)(args);
        return toolResultString(result);
      },
      {
        name: aliases.get(name) ?? name,
        description: toolConfig.description ?? '',
        // biome-ignore lint/suspicious/noExplicitAny: LangChain tool schema type does not accept Record<string, unknown>
        schema: toolConfig.parameters as any,
      },
    ),
  );
