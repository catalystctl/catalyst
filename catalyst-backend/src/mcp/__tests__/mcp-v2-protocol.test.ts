import { describe, expect, it } from 'vitest';
import { MCP_TOOLS, getMcpTool, planUpstreamRequest } from '../tools.js';
import { clearMcpToolRateLimits, handleMcpMessage, type McpContext } from '../protocol.js';

const stubCtx: McpContext = {
  toolRateLimitMax: 1000,
  keyHash: 'v2-test-key',
  callUpstream: async () => ({ status: 200, payload: { success: true, data: { ok: true } } }),
};

function rpc(method: string, params: unknown, id: unknown = 1) {
  return { jsonrpc: '2.0', id, method, params };
}

const modernMeta = (protocolVersion = '2026-07-28') => ({
  _meta: { 'io.modelcontextprotocol/protocolVersion': protocolVersion },
});

describe('MCP protocol 2026-07-28 (modern era)', () => {
  it('implements server/discover with supported versions and server identity', async () => {
    const res = (await handleMcpMessage(rpc('server/discover', {}), stubCtx))!;
    const result = res.result as Record<string, any>;
    expect(result.supportedVersions).toContain('2026-07-28');
    expect(result.capabilities).toEqual({ tools: { listChanged: false } });
    expect(result.resultType).toBe('complete');
    expect(result._meta['io.modelcontextprotocol/serverInfo']).toMatchObject({
      name: 'catalyst-panel',
      version: expect.any(String),
    });
  });

  it('marks results with resultType and serverInfo for modern per-request envelopes', async () => {
    const res = (await handleMcpMessage(rpc('tools/list', modernMeta()), stubCtx))!;
    const result = res.result as Record<string, any>;
    expect(result.resultType).toBe('complete');
    expect(result._meta['io.modelcontextprotocol/serverInfo'].name).toBe('catalyst-panel');
    expect(result.tools).toHaveLength(174);
    const listServers = result.tools.find((tool: any) => tool.name === 'list_servers');
    expect(listServers.title).toBe('List Servers');
    expect(listServers.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(listServers.outputSchema).toBeDefined();
  });

  it('keeps legacy results in the 2025 shape (no resultType/_meta)', async () => {
    const res = (await handleMcpMessage(rpc('tools/list', {}), stubCtx))!;
    const result = res.result as Record<string, unknown>;
    expect(result.resultType).toBeUndefined();
    expect(result._meta).toBeUndefined();
  });

  it('returns structuredContent and stable error codes', async () => {
    const ok = (await handleMcpMessage(
      rpc('tools/call', { name: 'whoami', arguments: {}, ...modernMeta() }),
      stubCtx,
    ))!;
    const okResult = ok.result as Record<string, any>;
    expect(okResult.isError).toBeUndefined();
    expect(okResult.structuredContent).toEqual({ ok: true });
    expect(okResult.resultType).toBe('complete');

    const failing: McpContext = {
      ...stubCtx,
      callUpstream: async () => ({
        status: 403,
        payload: { error: 'Access denied', code: 'PERMISSION_DENIED', details: [{ field: 'serverId' }] },
      }),
    };
    const denied = (await handleMcpMessage(
      rpc('tools/call', { name: 'whoami', arguments: {}, ...modernMeta() }),
      failing,
    ))!;
    const deniedResult = denied.result as Record<string, any>;
    expect(deniedResult.isError).toBe(true);
    expect(deniedResult.content[0].text).toContain('HTTP 403');
    expect(deniedResult.content[0].text).toContain('PERMISSION_DENIED');
    expect(deniedResult.structuredContent.error).toMatchObject({
      status: 403,
      code: 'PERMISSION_DENIED',
      details: [{ field: 'serverId' }],
    });
  });

  it('rejects unsupported protocol versions with -32022', async () => {
    const res = (await handleMcpMessage(rpc('tools/list', modernMeta('1900-01-01')), stubCtx))!;
    expect(res.error).toMatchObject({
      code: -32022,
      data: { requested: '1900-01-01' },
    });
    expect((res.error as any).data.supported).toContain('2026-07-28');
  });

  it('honours the MCP-Protocol-Version header for era selection', async () => {
    const res = (await handleMcpMessage(rpc('tools/list', {}), {
      ...stubCtx,
      protocolVersion: '2026-07-28',
    }))!;
    expect((res.result as Record<string, any>).resultType).toBe('complete');
  });

  it('encodes path parameters and rejects traversal in upstream plans', () => {
    const tool = getMcpTool('get_server')!;
    expect(planUpstreamRequest(tool, { serverId: 'my server' }).path).toBe('/api/servers/my%20server');
    expect(() => planUpstreamRequest(tool, { serverId: 'x/../../admin/users' })).toThrow(/Invalid value/);
    expect(() => planUpstreamRequest(tool, { serverId: '..' })).toThrow(/Invalid value/);
  });

  it('keeps the catalog aligned with the stdio server (no hardcoded drift)', () => {
    expect(MCP_TOOLS).toHaveLength(174);
    const destructive = new Set(MCP_TOOLS.filter((tool) => tool.destructive).map((tool) => tool.name));
    expect(destructive.size).toBe(28);
    for (const tool of MCP_TOOLS) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.outputSchema, tool.name).toBeDefined();
      expect(tool.annotations.title, tool.name).toBe(tool.title);
      expect(tool.annotations.readOnlyHint, tool.name).toBe(tool.method === 'GET');
      expect(tool.annotations.destructiveHint, tool.name).toBe(!!tool.destructive);
    }
  });

  it('returns structured error codes for confirm and unknown-tool gates', async () => {
    clearMcpToolRateLimits();
    const confirm = (await handleMcpMessage(
      rpc('tools/call', { name: 'delete_server', arguments: { serverId: 'x' } }),
      stubCtx,
    ))!;
    expect((confirm.result as any).structuredContent.error.code).toBe('CONFIRMATION_REQUIRED');
    const missing = (await handleMcpMessage(
      rpc('tools/call', { name: 'does_not_exist', arguments: {} }),
      stubCtx,
    ))!;
    expect((missing.result as any).structuredContent.error.code).toBe('TOOL_NOT_FOUND');
  });
});
