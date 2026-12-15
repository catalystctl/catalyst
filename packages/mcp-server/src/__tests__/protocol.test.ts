import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import type { ClientOptions } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { CatalystClient } from '../client.js';
import { createCatalystMcpServer, PACKAGE_VERSION } from '../server.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

const config = {
  panelBase: 'https://panel.example.com',
  apiBase: 'https://panel.example.com/api',
  apiKey: 'catalyst_test',
};

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function connect(versionNegotiation?: ClientOptions['versionNegotiation']) {
  const pair = InMemoryTransport.createLinkedPair();
  const catalyst = new CatalystClient(config);
  const handle = serveStdio(() => createCatalystMcpServer(catalyst), { transport: pair[1] });
  const client = new Client(
    { name: 'catalyst-test-client', version: '1.0.0' },
    versionNegotiation ? { versionNegotiation } : undefined,
  );
  await client.connect(pair[0]);
  return {
    client,
    close: async () => {
      await client.close();
      await handle.close();
    },
  };
}

describe('MCP server (SDK v2, protocol 2026-07-28)', () => {
  it('negotiates the modern era via server/discover and exposes annotated tools', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ success: true, data: [{ id: 'srv_1' }] })),
    );
    const { client, close } = await connect({ mode: { pin: '2026-07-28' } });
    try {
      expect(client.getProtocolEra()).toBe('modern');
      const listed = await client.listTools();
      expect(listed.tools).toHaveLength(174);
      const listServers = listed.tools.find((tool) => tool.name === 'list_servers')!;
      expect(listServers.title).toBe('List Servers');
      expect(listServers.annotations).toMatchObject({
        title: 'List Servers',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
      expect(listServers.outputSchema).toBeDefined();
      const reinstall = listed.tools.find((tool) => tool.name === 'reinstall_server')!;
      expect(reinstall.annotations?.destructiveHint).toBe(true);
      expect(reinstall.annotations?.readOnlyHint).toBe(false);

      const result = await client.callTool({ name: 'list_servers', arguments: {} });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toEqual([{ id: 'srv_1' }]);
      expect((result.content as Array<{ text: string }>)[0].text).toContain('srv_1');
    } finally {
      await close();
    }
  });

  it('returns stable error codes and structured details to the model', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          { error: 'Access denied', code: 'PERMISSION_DENIED', details: [{ field: 'serverId' }] },
          403,
        ),
      ),
    );
    const { client, close } = await connect({ mode: 'auto' });
    try {
      expect(client.getProtocolEra()).toBe('modern');
      const result = await client.callTool({ name: 'get_server', arguments: { serverId: 'srv_1' } });
      expect(result.isError).toBe(true);
      const text = (result.content as Array<{ text: string }>)[0].text;
      expect(text).toContain('403');
      expect(text).toContain('PERMISSION_DENIED');
      expect(result.structuredContent).toMatchObject({
        error: { status: 403, code: 'PERMISSION_DENIED', details: [{ field: 'serverId' }] },
      });
    } finally {
      await close();
    }
  });

  it('still serves legacy 2025 clients from the same factory', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ success: true, data: { ok: true } })));
    const { client, close } = await connect();
    try {
      expect(client.getProtocolEra()).toBe('legacy');
      const listed = await client.listTools();
      expect(listed.tools).toHaveLength(174);
      const result = await client.callTool({ name: 'whoami', arguments: {} });
      // On the 2025 era the SDK wraps structuredContent under {result} when the
      // advertised outputSchema has a non-object root (the 2025 wire shape
      // requires an object).
      expect(result.structuredContent).toEqual({ result: { ok: true } });
    } finally {
      await close();
    }
  });

  it('validates input against the JSON Schema converted Zod schema', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ success: true, data: {} }));
    vi.stubGlobal('fetch', fetchMock);
    const { client, close } = await connect({ mode: { pin: '2026-07-28' } });
    try {
      const rejected = await client.callTool({
        name: 'create_server',
        arguments: {
          name: 'bad/name',
          templateId: 't',
          nodeId: 'n',
          locationId: 'l',
          primaryPort: 25565,
          allocatedMemoryMb: 1024,
          allocatedCpuCores: 1,
          allocatedDiskMb: 1024,
        },
      });
      // Schema rejection arrives as an isError result (SDK validates before calling).
      expect(rejected.isError).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it('reports the package.json version as serverInfo', () => {
    expect(PACKAGE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
