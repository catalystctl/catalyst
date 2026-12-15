import { afterEach, describe, expect, it, vi } from 'vitest';
import { serversApi } from '../servers';
import type { Server } from '../../../types/server';

/**
 * GET /api/servers caps a single response (max 100 rows), so serversApi.list
 * follows page/limit pages until a short page. These tests stub fetch and drive
 * the loop: page merging, the short-page stop, the explicit-limit cap and
 * the runaway guard.
 */

function serverRow(id: string): Server {
  return { id, name: `srv-${id}`, status: 'stopped' } as unknown as Server;
}

function callsOf(calls: string[]) {
  return calls.map((full) => {
    const url = new URL(full, 'http://localhost.test');
    return {
      path: url.pathname,
      params: Object.fromEntries(url.searchParams.entries()),
    };
  });
}

/** Stub fetch so /api/servers answers from a queue of pages keyed by page. */
function stubServerPages(pagesByPage: Record<number, Server[]>) {
  const calls: string[] = [];
  const stub = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost.test');
    calls.push(url.pathname + url.search);
    const page = Number(url.searchParams.get('page') ?? 1);
    const rows = pagesByPage[page] ?? [];
    const total = Object.values(pagesByPage).reduce((count, list) => count + list.length, 0);
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        success: true,
        data: rows,
        pagination: { page, limit: 100, total, totalPages: Math.max(1, Math.ceil(total / 100)) },
      }),
    } as Response;
  });
  vi.stubGlobal('fetch', stub);
  return { calls, stub };
}

/** Stub fetch so /api/servers always answers a full page (runaway backend). */
function stubAlwaysFullPage() {
  const calls: string[] = [];
  const fullPage = Array.from({ length: 100 }, (_, i) => serverRow(`p${i}`));
  const stub = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost.test');
    calls.push(url.pathname + url.search);
    const page = Number(url.searchParams.get('page') ?? 1);
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        success: true,
        data: fullPage,
        pagination: { page, limit: 100, total: 10000, totalPages: 100 },
      }),
    } as Response;
  });
  vi.stubGlobal('fetch', stub);
  return { calls, stub };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('serversApi.list pagination', () => {
  it('follows pages until a short page and merges them in order', async () => {
    const firstPage = Array.from({ length: 100 }, (_, i) => serverRow(`a${i}`));
    const lastPage = [serverRow('b0'), serverRow('b1'), serverRow('b2')];
    const { calls } = stubServerPages({ 1: firstPage, 2: lastPage });

    const servers = await serversApi.list();

    expect(servers).toHaveLength(103);
    expect(servers[0]).toEqual(serverRow('a0'));
    expect(servers.slice(-3)).toEqual(lastPage);
    const requests = callsOf(calls);
    expect(requests).toHaveLength(2);
    expect(requests[0].path).toBe('/api/servers');
    expect(requests[0].params).toMatchObject({ limit: '100', page: '1', withMetrics: '1' });
    expect(requests[1].params).toMatchObject({ limit: '100', page: '2', withMetrics: '1' });
  });

  it('stops after one request when the first page is short', async () => {
    const page = [serverRow('x1'), serverRow('x2'), serverRow('x3'), serverRow('x4')];
    const { calls } = stubServerPages({ 1: page });

    const servers = await serversApi.list();

    expect(servers).toEqual(page);
    const requests = callsOf(calls);
    expect(requests).toHaveLength(1);
    expect(requests[0].params).toMatchObject({ limit: '100', page: '1', withMetrics: '1' });
  });

  it('forwards filter params and an explicit limit caps the total', async () => {
    const firstPage = Array.from({ length: 100 }, (_, i) => serverRow(`c${i}`));
    const secondPage = Array.from({ length: 20 }, (_, i) => serverRow(`d${i}`));
    const { calls } = stubServerPages({ 1: firstPage, 2: secondPage });

    const servers = await serversApi.list({ limit: 120, search: 'mc' });

    expect(servers).toHaveLength(120);
    const requests = callsOf(calls);
    expect(requests).toHaveLength(2);
    expect(requests[0].params).toMatchObject({
      limit: '100',
      page: '1',
      withMetrics: '1',
      search: 'mc',
    });
    expect(requests[1].params).toMatchObject({
      limit: '20',
      page: '2',
      withMetrics: '1',
      search: 'mc',
    });
  });

  it('stops at the page guard when the backend never returns a short page', async () => {
    const { calls } = stubAlwaysFullPage();

    const servers = await serversApi.list();

    // 100-page guard: a pathological backend must not loop forever.
    expect(calls).toHaveLength(100);
    expect(servers).toHaveLength(100 * 100);
  });
});
