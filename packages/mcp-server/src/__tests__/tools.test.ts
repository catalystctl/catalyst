import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MCP_CATALOG,
  buildToolPath,
  getCatalogTool,
  planRequest,
} from '../catalog.js';
import { CatalystClient } from '../client.js';
import { executeCatalogTool } from '../register.js';
import { sampleArgs } from './helpers.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

const config = {
  panelBase: 'https://panel.example.com',
  apiBase: 'https://panel.example.com/api',
  apiKey: 'catalyst_test',
};

function envelope(tool: string): Response {
  return new Response(JSON.stringify({ success: true, data: { ok: true, tool } }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function expectedUrl(tool: (typeof MCP_CATALOG)[number], args: Record<string, unknown>): string {
  const plan = planRequest(tool, args);
  const base = plan.panelScoped ? config.panelBase : config.apiBase;
  const url = new URL(`${base}${plan.path}`);
  for (const [key, value] of Object.entries(plan.query)) url.searchParams.set(key, value);
  return url.toString();
}

describe.each(MCP_CATALOG.map((tool) => [tool.name, tool] as const))(
  'tool %s',
  (name, tool) => {
    it('calls the REST endpoint with the planned method, path, query and body', async () => {
      const args = sampleArgs(tool.inputSchema);
      const fetchMock = vi.fn(async () => envelope(name));
      vi.stubGlobal('fetch', fetchMock);

      const client = new CatalystClient(config);
      const result = await executeCatalogTool(tool, client, args);

      expect(result.isError, JSON.stringify(result)).toBeUndefined();
      expect(fetchMock).toHaveBeenCalledOnce();
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe(expectedUrl(tool, args));
      expect(init.method).toBe(tool.method);
      const plan = planRequest(tool, args);
      if (plan.body === undefined) {
        expect(init.body).toBeUndefined();
      } else {
        expect(JSON.parse(String(init.body))).toEqual(JSON.parse(JSON.stringify(plan.body)));
      }
      if (plan.panelScoped) {
        expect(result.structuredContent).toMatchObject({ ok: true, status: 200 });
      } else {
        expect(result.structuredContent).toEqual({ ok: true, tool: name });
        expect(result.content[0].text).toContain(name);
      }
    });
  },
);

describe('catalog metadata', () => {
  it('gives every tool a title, description, annotations and output schema', () => {
    expect(MCP_CATALOG).toHaveLength(174);
    expect(new Set(MCP_CATALOG.map((t) => t.name)).size).toBe(174);
    for (const tool of MCP_CATALOG) {
      expect(tool.title.length, tool.name).toBeGreaterThan(2);
      expect(tool.description.length, tool.name).toBeGreaterThan(10);
      expect(tool.outputSchema).toMatchObject({ description: expect.any(String) });
      expect(tool.annotations).toEqual({
        title: tool.title,
        readOnlyHint: tool.method === 'GET',
        destructiveHint: tool.destructive,
        idempotentHint: tool.method === 'GET' || tool.method === 'PUT' || tool.method === 'DELETE',
        openWorldHint: expect.any(Boolean),
      });
      if (tool.method === 'GET') expect(tool.annotations.readOnlyHint).toBe(true);
    }
    expect(MCP_CATALOG.filter((t) => t.destructive)).toHaveLength(28);
  });
});

describe('explicit request planning fixes', () => {
  it('remaps create_file_or_directory to the REST body keys', async () => {
    const fetchMock = vi.fn(async () => envelope('create_file_or_directory'));
    vi.stubGlobal('fetch', fetchMock);
    const client = new CatalystClient(config);
    await executeCatalogTool(getCatalogTool('create_file_or_directory')!, client, {
      serverId: 'srv1',
      path: '/plugins',
      isDirectory: true,
      content: 'x',
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://panel.example.com/api/servers/srv1/files/create');
    expect(JSON.parse(String(init.body))).toEqual({ path: '/plugins', isDirectory: true, content: 'x' });
  });

  it('sends update_server_variables as a flat variable map', async () => {
    const fetchMock = vi.fn(async () => envelope('update_server_variables'));
    vi.stubGlobal('fetch', fetchMock);
    const client = new CatalystClient(config);
    await executeCatalogTool(getCatalogTool('update_server_variables')!, client, {
      serverId: 'srv1',
      variables: { MAX_PLAYERS: '20' },
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://panel.example.com/api/servers/srv1/variables');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(String(init.body))).toEqual({ MAX_PLAYERS: '20' });
  });

  it('sends GET/DELETE parameters as query, not body', async () => {
    const fetchMock = vi.fn(async () => envelope('delete_file'));
    vi.stubGlobal('fetch', fetchMock);
    const client = new CatalystClient(config);
    await executeCatalogTool(getCatalogTool('delete_file')!, client, {
      serverId: 'srv1',
      path: '/config.yml',
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe('DELETE');
    expect(url).toBe('https://panel.example.com/api/servers/srv1/files/delete?path=%2Fconfig.yml');
    expect(init.body).toBeUndefined();
  });

  it('encodes path parameters and rejects traversal', async () => {
    const fetchMock = vi.fn(async () => envelope('get_server'));
    vi.stubGlobal('fetch', fetchMock);
    const client = new CatalystClient(config);
    const tool = getCatalogTool('get_server')!;
    await executeCatalogTool(tool, client, { serverId: 'my server' });
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe(
      'https://panel.example.com/api/servers/my%20server',
    );

    fetchMock.mockClear();
    const rejected = await executeCatalogTool(tool, client, { serverId: 'x/../../admin/users' });
    expect(rejected.isError).toBe(true);
    expect((rejected.structuredContent as { error: Record<string, unknown> }).error).toMatchObject({
      status: 400,
      code: 'INVALID_TOOL_ARGUMENT',
    });
    expect(fetchMock).not.toHaveBeenCalled();

    expect(() => buildToolPath(tool, { serverId: '..' })).toThrow(/Invalid value/);
  });

  it('keeps backup and clone extras in the request body', async () => {
    const fetchMock = vi.fn(async () => envelope('create_backup'));
    vi.stubGlobal('fetch', fetchMock);
    const client = new CatalystClient(config);
    await executeCatalogTool(getCatalogTool('create_backup')!, client, {
      serverId: 'srv1',
      name: 'nightly',
      compressed: false,
      secondaryDrive: true,
    });
    const backupCall = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(backupCall[1].body))).toEqual({
      name: 'nightly',
      compressed: false,
      secondaryDrive: true,
    });

    fetchMock.mockClear();
    await executeCatalogTool(getCatalogTool('clone_server_preflight')!, client, {
      serverId: 'srv1',
      mode: 'configuration',
      targetNodeId: 'node2',
      cpuAffinity: '0-1',
    });
    const cloneCall = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(cloneCall[1].body))).toMatchObject({
      mode: 'configuration',
      targetNodeId: 'node2',
      cpuAffinity: '0-1',
    });
  });

  it('uses GET for ping_db_host', () => {
    expect(getCatalogTool('ping_db_host')!.method).toBe('GET');
  });
});

describe('error handling keeps stable codes', () => {
  it('surfaces status, code and details in structuredContent', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            error: 'Access denied',
            code: 'PERMISSION_DENIED',
            details: { required: ['server.delete'] },
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );
    const client = new CatalystClient(config);
    const result = await executeCatalogTool(getCatalogTool('delete_server')!, client, { serverId: 'srv1' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('403');
    expect(result.content[0].text).toContain('PERMISSION_DENIED');
    expect(result.structuredContent).toMatchObject({
      error: {
        status: 403,
        code: 'PERMISSION_DENIED',
        details: { required: ['server.delete'] },
      },
    });
  });

  it('maps network/timeout failures to stable codes', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED'); }));
    const client = new CatalystClient(config);
    const result = await executeCatalogTool(getCatalogTool('whoami')!, client, {});
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { status: 0, code: 'NETWORK_ERROR' },
    });
  });

  it('sets isError when panel_health receives a non-2xx response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ error: 'down' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );
    const client = new CatalystClient(config);
    const result = await executeCatalogTool(getCatalogTool('panel_health')!, client, {});
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { status: 503, code: 'HEALTH_CHECK_FAILED' },
    });
  });
});
