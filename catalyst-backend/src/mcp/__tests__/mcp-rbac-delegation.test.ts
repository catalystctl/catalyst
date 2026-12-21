import { describe, it, expect, vi } from 'vitest';
import { MCP_TOOLS, getMcpTool, planUpstreamRequest, type McpUpstreamRequest } from '../tools.js';
import { handleMcpMessage, type McpContext } from '../protocol.js';

type McpToolResult = {
  isError?: boolean;
  structuredContent?: {
    error?: { code?: string; status?: number };
    [key: string]: unknown;
  };
  tools?: unknown[];
};

async function mcpResult(msg: unknown, ctx: McpContext): Promise<McpToolResult> {
  const response = await handleMcpMessage(msg, ctx);
  if (response === null || response.result === null || typeof response.result !== 'object' || Array.isArray(response.result)) {
    throw new Error('Expected an MCP result envelope');
  }
  return response.result as McpToolResult;
}

/**
 * MCP RBAC delegation contract (design §13.9/§14.7): the panel-hosted MCP
 * layer adds NO authorization path of its own. Tool calls re-enter the panel
 * REST surface via app.inject with the caller's own API key, so the RBAC
 * principal resolved by the authenticate middleware and every route-level
 * gate apply unchanged. These tests pin that delegation:
 * - every tool plans onto the panel HTTP surface (/api/*, or /health);
 * - the destructive-confirm gate is an MCP-layer guard, and `confirm` is
 *   stripped before forwarding;
 * - upstream authorization answers (403/404/423…) pass through verbatim;
 * - tools/list is not permission-filtered at the MCP layer.
 */

function stubCtx(callUpstream: McpContext['callUpstream']): McpContext {
  return { toolRateLimitMax: 1000, keyHash: 'test-key-hash', callUpstream };
}

function toolsCall(name: string, args: Record<string, unknown>) {
  return { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
}

describe('mcp-rbac delegation — tools plan onto the panel HTTP surface', () => {
  it('every catalog tool resolves to /api/* or the unauthenticated /health probe', () => {
    // A Proxy supplies a placeholder value for every path/query argument so
    // each template resolves without knowing its required keys.
    const anyArgs = new Proxy({}, { get: () => 'x' }) as Record<string, unknown>;
    for (const tool of MCP_TOOLS) {
      const resolved = tool.path(anyArgs);
      const onPanelSurface = resolved === '/health' || resolved.startsWith('/api/');
      expect(onPanelSurface, `${tool.name} resolved to ${resolved}`).toBe(true);
      expect(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).toContain(tool.method);
    }
  });

  it('the only non-/api path is the explicitly unauthenticated health probe', () => {
    const outside = MCP_TOOLS.filter((tool) => {
      const resolved = tool.path(new Proxy({}, { get: () => 'x' }) as Record<string, unknown>);
      return !resolved.startsWith('/api/');
    });
    expect(outside.map((tool) => tool.name)).toEqual(['panel_health']);
  });
});

describe('mcp-rbac delegation — destructive confirm gate', () => {
  it('refuses a destructive tool without confirm:true', async () => {
    const callUpstream = vi.fn(async () => ({ status: 200, payload: { ok: true } }));
    const result = await mcpResult(toolsCall('delete_server', { serverId: 'srv1' }), stubCtx(callUpstream));
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'CONFIRMATION_REQUIRED' } },
    });
    expect(callUpstream).not.toHaveBeenCalled();
  });

  it('strips confirm before forwarding to the upstream REST request', async () => {
    const tool = getMcpTool('reinstall_server');
    expect(tool?.destructive).toBe(true);
    const plan = planUpstreamRequest(tool!, { serverId: 'srv1', confirm: true });
    expect(plan.path).toBe('/api/servers/srv1/reinstall');
    expect(JSON.stringify(plan.body ?? {})).not.toContain('confirm');
    expect(JSON.stringify(plan.query)).not.toContain('confirm');
    expect(plan.path).not.toContain('confirm');
  });

  it('forwards a confirmed destructive call upstream', async () => {
    const callUpstream = vi.fn(async (_plan: McpUpstreamRequest, _toolName: string) => ({
      status: 200,
      payload: { success: true, data: { deleted: true } },
    }));
    const result = await mcpResult(
      toolsCall('delete_server', { serverId: 'srv1', confirm: true }),
      stubCtx(callUpstream),
    );
    expect(callUpstream).toHaveBeenCalledTimes(1);
    const [plan] = callUpstream.mock.calls[0];
    expect(plan.method).toBe('DELETE');
    expect(plan.path).toBe('/api/servers/srv1');
    expect(result.isError).toBeUndefined();
  });
});

describe('mcp-rbac delegation — upstream authorization answers pass through', () => {
  it('surfaces an upstream 403 permission denial as an in-band tool error', async () => {
    const callUpstream = vi.fn(async () => ({
      status: 403,
      payload: { code: 'PERMISSION_DENIED', error: 'Forbidden' },
    }));
    const result = await mcpResult(toolsCall('list_servers', {}), stubCtx(callUpstream));
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: { status: 403, code: 'PERMISSION_DENIED' } },
    });
  });

  it('surfaces an upstream 404 for an invisible target without modification', async () => {
    const callUpstream = vi.fn(async () => ({
      status: 404,
      payload: { code: 'NOT_FOUND', error: 'Not Found' },
    }));
    const result = await mcpResult(toolsCall('get_server', { serverId: 'srv1' }), stubCtx(callUpstream));
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: { status: 404 } },
    });
  });

  it('unwraps the panel success envelope on a 2xx answer', async () => {
    const callUpstream = vi.fn(async () => ({
      status: 200,
      payload: { success: true, data: { servers: [] } },
    }));
    const result = await mcpResult(toolsCall('list_servers', {}), stubCtx(callUpstream));
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ servers: [] });
  });
});

describe('mcp-rbac delegation — no MCP-layer permission filtering', () => {
  it('tools/list returns the full catalog; authorization is delegated upstream', async () => {
    // The MCP context carries no principal or permission input at all: the
    // layer cannot filter tools per caller, by design.
    const result = await mcpResult(
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      stubCtx(vi.fn()),
    );
    expect(result.tools).toHaveLength(MCP_TOOLS.length);
  });
});
