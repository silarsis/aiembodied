#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const baseUrl = process.env.AIEMBODIED_DIAGNOSTICS_URL ?? 'http://127.0.0.1:8791';
const token = process.env.AIEMBODIED_DIAGNOSTICS_TOKEN;
if (!token)
  throw new Error(
    'AIEMBODIED_DIAGNOSTICS_TOKEN is required. Create a scoped observer credential in Activity & Diagnostics.',
  );
const base = new URL(baseUrl);
if (base.hostname !== '127.0.0.1' && base.hostname !== '::1' && base.hostname !== 'localhost') {
  throw new Error('The diagnostics MCP adapter only accepts a loopback room hub URL.');
}

const server = new Server(
  { name: 'aiembodied-diagnostics', version: '1.0.0' },
  { capabilities: { tools: {} } },
);
const tools = [
  {
    name: 'diagnostics_capabilities',
    description: 'Read the observer protocol, scope, and limits.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'diagnostics_snapshot',
    description: 'Read the current bounded diagnostics snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 500 },
        avatarId: { type: 'string' },
        component: { type: 'string' },
        level: { type: 'string' },
        outcome: { type: 'string' },
        afterTime: { type: 'integer' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'diagnostics_query',
    description: 'Read a bounded diagnostics page after an opaque cursor.',
    inputSchema: {
      type: 'object',
      properties: {
        cursor: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 500 },
        avatarId: { type: 'string' },
        component: { type: 'string' },
        level: { type: 'string' },
        outcome: { type: 'string' },
        afterTime: { type: 'integer' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'diagnostics_trace',
    description: 'Look up a trace or activity and page its correlated records.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        cursor: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 500 },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'diagnostics_watch',
    description: 'Wait for new scoped records or an explicit retention gap.',
    inputSchema: {
      type: 'object',
      properties: {
        cursor: { type: 'string' },
        timeoutMs: { type: 'integer', minimum: 0, maximum: 10000 },
      },
      additionalProperties: false,
    },
  },
];
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;
  const url = new URL(`/v1/diagnostics/${name.replace('diagnostics_', '')}`, base);
  for (const [key, value] of Object.entries(args))
    if (value !== undefined) url.searchParams.set(key, String(value));
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(12000),
  });
  const text = await response.text();
  if (!response.ok)
    throw new Error(`Diagnostics request failed (${response.status}): ${text.slice(0, 500)}`);
  return { content: [{ type: 'text', text }] };
});
await server.connect(new StdioServerTransport());
