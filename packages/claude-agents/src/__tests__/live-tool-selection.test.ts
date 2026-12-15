/**
 * Opt-in, against the CLI bundled with @anthropic-ai/claude-agent-sdk: what a variation's tool
 * selection removes from the tools the model is offered. Run with `LD_LIVE_CLAUDE_TOOLS=1`. It needs
 * no credentials: the CLI's first Messages API request goes to a local server that records the
 * request's `tools` and answers with an error, so the tool list checked is the one the model would
 * have been sent.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createSdkMcpServer, type Options, query, tool } from '@anthropic-ai/claude-agent-sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { mapVariationOntoOptions } from '../resolve.js';

const live = process.env.LD_LIVE_CLAUDE_TOOLS === '1';
const STDIO_SERVER = fileURLToPath(new URL('./fixtures/stdio-mcp-server.mjs', import.meta.url));

describe.skipIf(!live)('Claude tool selection against the bundled CLI', () => {
  let api: Server;
  let baseUrl = '';
  let onRequest: ((tools: string[]) => void) | undefined;

  beforeAll(async () => {
    api = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body) as { tools?: Array<{ name: string }> };
          if (parsed.tools) onRequest?.(parsed.tools.map((t) => t.name));
        } catch {
          // Not a Messages request.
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
  // MCP server (`createSdkMcpServer`) serves. When this starts failing, the CLI removes it too.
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
});
