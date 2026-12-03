/**
 * Exercises the real Strands Agent/BedrockModel — no SDK mock — with a fake Bedrock client, so the
 * outbound Converse request is the one Strands actually builds.
 */
import { describe, expect, it, vi } from 'vitest';
import { createBedrockAgentsHandler } from '../handler.js';

const baseConfig = {
  model: { name: 'anthropic.claude-sonnet-4-5', region: 'us', parameters: {} },
  provider: { name: 'Bedrock' },
  instructions: 'Be concise.',
};

function textResponse(text = 'done') {
  return {
    output: { message: { role: 'assistant', content: [{ text }] } },
    stopReason: 'end_turn',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  };
}

function toolUseResponse(name: string) {
  return {
    output: { message: { role: 'assistant', content: [{ toolUse: { toolUseId: 'tool-1', name, input: {} } }] } },
    stopReason: 'tool_use',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  };
}

/** Responses are returned in send order; `stream: false` keeps the model on plain Converse. */
function fakeClient(responses: unknown[]) {
  return {
    config: { region: () => Promise.resolve('us-east-1') },
    send: vi.fn(async () => responses.shift()),
  };
}

function handlerFor(client: ReturnType<typeof fakeClient>) {
  return createBedrockAgentsHandler({ client: client as any, modelOptions: () => ({ stream: false }) });
}

const sentInput = (call: unknown) => (call as { input: Record<string, unknown> }).input;

describe('real Strands tool loop', () => {
  for (const [label, definition] of [
    ['absent', { name: 'lookup', parameters: { type: 'object' } }],
    ['empty', { name: 'lookup', description: '', parameters: { type: 'object' } }],
  ] as const) {
    it(`registers a tool with an ${label} description and reaches the provider`, async () => {
      const client = fakeClient([textResponse()]);
      const config = { ...baseConfig, tools: { lookup: definition } };

      await expect(handlerFor(client)(config as any, 'hello', { lookup: vi.fn() })).resolves.toMatchObject({
        output: 'done',
      });

      expect(client.send).toHaveBeenCalledTimes(1);
      const toolSpec = (
        sentInput(client.send.mock.calls[0][0]).toolConfig as {
          tools: { toolSpec: { name: string; description?: string } }[];
        }
      ).tools[0].toolSpec;
      expect(toolSpec.name).toBe('lookup');
      // Omitted, as Go drops an empty description from the request.
      expect(toolSpec.description).toBeUndefined();
    });
  }

  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const cases: Array<[string, unknown, string]> = [
    ['a non-ASCII object as JSON text', { temp: 72, city: 'Zürich' }, '{"temp":72,"city":"Zürich"}'],
    ['null as empty text', null, ''],
    ['a cyclic object as its safe string', cyclic, '[object Object]'],
    ['a BigInt as a string', 10n, '10'],
  ];

  for (const [label, value, expected] of cases) {
    it(`sends ${label}`, async () => {
      const client = fakeClient([toolUseResponse('lookup'), textResponse()]);
      const config = {
        ...baseConfig,
        tools: { lookup: { name: 'lookup', description: 'Find one', parameters: { type: 'object' } } },
      };

      await handlerFor(client)(config as any, 'hello', { lookup: vi.fn().mockResolvedValue(value) });

      const messages = sentInput(client.send.mock.calls[1][0]).messages as Array<{
        content: Array<{ toolResult: { content: unknown } }>;
      }>;
      expect(messages[messages.length - 1].content[0].toolResult.content).toEqual([{ text: expected }]);
    });
  }
});
