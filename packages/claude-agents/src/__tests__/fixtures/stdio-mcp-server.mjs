// A stdio MCP server with two tools, `lookup` and `write`, for the opt-in live tool-selection test.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'ext', version: '1.0.0' });
server.tool('lookup', 'Look up', { q: z.string() }, async () => ({ content: [{ type: 'text', text: 'ok' }] }));
server.tool('write', 'Write', { q: z.string() }, async () => ({ content: [{ type: 'text', text: 'ok' }] }));
await server.connect(new StdioServerTransport());
