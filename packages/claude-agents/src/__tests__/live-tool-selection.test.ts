/**
 * Opt-in, against the CLI bundled with @anthropic-ai/claude-agent-sdk: what a variation's tool
 * selection removes from the tools the model is offered, and which calls it denies. Run with
 * `LD_LIVE_CLAUDE_TOOLS=1`. It needs no credentials: the CLI's Messages API requests go to a local
 * server, which records each request and answers either with an error (to read the tool list the
 * model would have been sent) or with a scripted streamed response that calls a tool.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createSdkMcpServer, type Options, query, tool } from '@anthropic-ai/claude-agent-sdk';
import { initClient, type LDClientInterface, shutdown } from '@launchdarkly/ai-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { mapVariationOntoOptions, resolveClaudeAgentOptions, UNSELECTED_TOOL_REASON } from '../resolve.js';

const live = process.env.LD_LIVE_CLAUDE_TOOLS === '1';
const STDIO_SERVER = fileURLToPath(new URL('./fixtures/stdio-mcp-server.mjs', import.meta.url));

describe.skipIf(!live)('Claude tool selection against the bundled CLI', () => {
  type Body = { tools?: Array<{ name: string }>; messages?: Array<{ content?: unknown }> };
  let api: Server;
  let baseUrl = '';
  let onRequest: ((tools: string[]) => void) | undefined;
  /** When set, the server streams a call to this tool, then a final answer once it sees the result. */
  let callTool: string | undefined;
  let requests: Body[] = [];

  const toolResults = (body: Body) =>
    (body.messages ?? []).flatMap((m) =>
      Array.isArray(m.content) ? (m.content as Array<{ type?: string }>).filter((c) => c.type === 'tool_result') : [],
    );

  /** A streamed Messages API response with one content block. */
  const streamed = (block: { type: 'text'; text: string } | { type: 'tool_use'; name: string }) => {
    const start =
      block.type === 'text'
        ? { type: 'text', text: '' }
        : { type: 'tool_use', id: 'toolu_1', name: block.name, input: {} };
    const delta =
      block.type === 'text'
        ? { type: 'text_delta', text: block.text }
        : { type: 'input_json_delta', partial_json: '{"q":"x"}' };
    const events = [
      {
        type: 'message_start',
        message: {
          id: `msg_${requests.length}`,
          type: 'message',
          role: 'assistant',
          model: 'claude-haiku-4-5',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 5, output_tokens: 1 },
        },
      },
      { type: 'content_block_start', index: 0, content_block: start },
      { type: 'content_block_delta', index: 0, delta },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: block.type === 'text' ? 'end_turn' : 'tool_use', stop_sequence: null },
        usage: { output_tokens: 3 },
      },
      { type: 'message_stop' },
    ];
    return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  };

  beforeAll(async () => {
    api = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        let body: Body;
        try {
          body = JSON.parse(raw) as Body;
        } catch {
          res.writeHead(404);
          res.end();
          return;
        }
        if (!body.messages) {
          res.writeHead(404);
          res.end();
          return;
        }
        requests.push(body);
        if (body.tools) onRequest?.(body.tools.map((t) => t.name));
        if (callTool) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(
            toolResults(body).length
              ? streamed({ type: 'text', text: 'done' })
              : streamed({ type: 'tool_use', name: callTool }),
          );
          return;
        }
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'test' } }));
      });
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    api.close();
  });

  /** The tool names the CLI sends the model for `options`. */
  async function offeredTools(options: Options): Promise<string[]> {
    const abortController = new AbortController();
    const offered = new Promise<string[]>((resolve) => {
      onRequest = resolve;
    });
    const run = query({
      prompt: 'hi',
      options: {
        ...options,
        abortController,
        settingSources: [],
        env: { ...process.env, ANTHROPIC_API_KEY: 'sk-ant-test', ANTHROPIC_BASE_URL: baseUrl },
      },
    });
    const drained = (async () => {
      try {
        for await (const _ of run);
      } catch {
        // Aborted below.
      }
    })();
    try {
      return await offered;
    } finally {
      abortController.abort();
      await drained;
    }
  }

  const sdkTools = () =>
    createSdkMcpServer({
      name: 'tools',
      tools: [
        tool('lookup', 'Look up', { q: z.string() }, async () => ({ content: [{ type: 'text', text: 'ok' }] })),
        tool('write', 'Write', { q: z.string() }, async () => ({ content: [{ type: 'text', text: 'ok' }] })),
      ],
    });
  const variation = {
    model: { name: 'claude-haiku-4-5' },
    provider: { name: 'Anthropic' },
    tools: { lookup: { name: 'lookup', type: 'function' }, Read: { name: 'Read', type: 'function' } },
  } as never;

  it('offers a code tool outside allowedTools: allowedTools alone removes nothing', async () => {
    const offered = await offeredTools({ tools: ['Read', 'Grep'], allowedTools: ['Read'] });
    expect(offered).toEqual(expect.arrayContaining(['Read', 'Grep']));
  }, 60_000);

  it('removes the unselected built-in and stdio MCP tools once mapped', async () => {
    const code: Options = {
      tools: ['Read', 'Grep', 'Glob'],
      mcpServers: { ext: { type: 'stdio', command: process.execPath, args: [STDIO_SERVER] } },
      allowedTools: ['mcp__ext__lookup', 'mcp__ext__write', 'Read', 'Grep'],
    };
    const offered = await offeredTools({ ...code, ...mapVariationOntoOptions(code, variation, undefined) });
    expect(offered).toEqual(expect.arrayContaining(['Read', 'mcp__ext__lookup']));
    for (const removed of ['Grep', 'Glob', 'mcp__ext__write']) expect(offered).not.toContain(removed);
  }, 60_000);

  // Pins a limit of the bundled CLI: `disallowedTools` does not remove a tool that an in-process SDK
  // MCP server (`createSdkMcpServer`) serves, so the copy denies its calls instead (below). When this
  // starts failing, the CLI removes it too.
  it('still offers an unselected tool of an in-process SDK MCP server', async () => {
    const code: Options = {
      tools: ['Read'],
      mcpServers: { tools: sdkTools() },
      allowedTools: ['mcp__tools__lookup', 'mcp__tools__write', 'Read'],
    };
    const mapped = mapVariationOntoOptions(code, variation, undefined);
    expect(mapped.disallowedTools).toEqual(['mcp__tools__write']);
    const offered = await offeredTools({ ...code, ...mapped });
    expect(offered).toEqual(expect.arrayContaining(['Read', 'mcp__tools__lookup', 'mcp__tools__write']));
  }, 60_000);

  describe('a call to an unselected tool of an in-process SDK MCP server', () => {
    const served = (key: string) => ({
      _ldMeta: { enabled: true, variationKey: key, version: 1, mode: 'agent' },
      model: { name: 'claude-haiku-4-5' },
      provider: { name: 'Anthropic' },
      instructions: 'Served.',
      tools: { lookup: { name: 'lookup', type: 'function', parameters: { type: 'object', properties: {} } } },
    });
    const serve = async (key: string) => {
      const value = served(key);
      await initClient({
        variation: async () => value,
        variationDetail: async () => ({ value, reason: { kind: 'FALLTHROUGH' } }),
        track: () => {},
        flush: async () => {},
        close: async () => {},
      } as unknown as LDClientInterface);
    };

    /** Runs `options` against the scripted model, which calls `mcp__tools__write` once. */
    const runCallingWrite = async (options: Options) => {
      requests = [];
      callTool = 'mcp__tools__write';
      const abortController = new AbortController();
      const bound = setTimeout(() => abortController.abort(), 50_000);
      try {
        for await (const message of query({
          prompt: 'hi',
          options: {
            ...options,
            abortController,
            settingSources: [],
            env: { ...process.env, ANTHROPIC_API_KEY: 'sk-ant-test', ANTHROPIC_BASE_URL: baseUrl },
          },
        })) {
          if (message.type === 'result') break;
        }
      } finally {
        clearTimeout(bound);
        callTool = undefined;
      }
      return requests.map(toolResults).find((results) => results.length > 0) ?? [];
    };

    const codeOptions = (ran: string[]): Options => ({
      tools: ['Read'],
      mcpServers: {
        tools: createSdkMcpServer({
          name: 'tools',
          tools: [
            tool('lookup', 'Look up', { q: z.string() }, async () => ({ content: [{ type: 'text', text: 'ok' }] })),
            tool('write', 'Write', { q: z.string() }, async () => {
              ran.push('write');
              return { content: [{ type: 'text', text: 'wrote' }] };
            }),
          ],
        }),
      },
      allowedTools: ['mcp__tools__lookup', 'mcp__tools__write', 'Read'],
    });

    afterAll(async () => {
      await shutdown();
    });

    it('is denied with the reason, and the tool handler never runs', async () => {
      await serve('candidate');
      const ran: string[] = [];
      const copy = await resolveClaudeAgentOptions(codeOptions(ran), {
        key: 'agent-key',
        context: { kind: 'user', key: 'u1' },
        linkedVariation: 'code',
      });
      const results = await runCallingWrite(copy);
      expect(ran).toEqual([]);
      expect(results).toEqual([
        expect.objectContaining({ type: 'tool_result', is_error: true, content: UNSELECTED_TOOL_REASON }),
      ]);
      await shutdown();
    }, 60_000);

    it('is denied when the code never lists it, read from the server, which still serves the run', async () => {
      await serve('candidate');
      const ran: string[] = [];
      const copy = await resolveClaudeAgentOptions(
        { ...codeOptions(ran), allowedTools: ['Read'] },
        { key: 'agent-key', context: { kind: 'user', key: 'u1' }, linkedVariation: 'code' },
      );
      const results = await runCallingWrite(copy);
      expect(ran).toEqual([]);
      expect(results).toEqual([
        expect.objectContaining({ type: 'tool_result', is_error: true, content: UNSELECTED_TOOL_REASON }),
      ]);
      // Reading the tool list left the server usable: the CLI still offers its tools.
      expect(requests[0].tools?.map((t) => t.name)).toEqual(expect.arrayContaining(['mcp__tools__lookup']));
      await shutdown();
    }, 60_000);

    it('runs on the linked variation, which selects nothing', async () => {
      await serve('code');
      const ran: string[] = [];
      const copy = await resolveClaudeAgentOptions(codeOptions(ran), {
        key: 'agent-key',
        context: { kind: 'user', key: 'u1' },
        linkedVariation: 'code',
      });
      await runCallingWrite(copy);
      expect(ran).toEqual(['write']);
      await shutdown();
    }, 60_000);
  });
});
