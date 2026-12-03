import { afterEach, describe, expect, it, vi } from 'vitest';
import { serversApi } from '../servers';

/**
 * Rebuild/reinstall accept an optional "pull latest image" flag. The agent
 * force-refreshes the cached image tag only when the flag is true, so the API
 * client sends `{ pullLatestImage: true }` exactly when requested. When the
 * flag is omitted or false, send `{}` because Fastify requires an object body.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubPost() {
  const calls: Array<{ url: string; body: unknown; contentType: string | null }> = [];
  const stub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost.test');
    let body: unknown;
    if (typeof init?.body === 'string') {
      body = JSON.parse(init.body);
    }
    calls.push({
      url: url.pathname,
      body,
      contentType: new Headers(init?.headers).get('content-type'),
    });
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ success: true, data: undefined }),
    } as Response;
  });
  vi.stubGlobal('fetch', stub);
  return calls;
}

describe('serversApi rebuild/reinstall pullLatestImage', () => {
  it('sends pullLatestImage:true when requested', async () => {
    const calls = stubPost();
    await serversApi.rebuild('s1', { pullLatestImage: true });
    await serversApi.reinstall('s2', { pullLatestImage: true });
    expect(calls[0]).toEqual({
      url: '/api/servers/s1/rebuild',
      body: { pullLatestImage: true },
      contentType: 'application/json',
    });
    expect(calls[1]).toEqual({
      url: '/api/servers/s2/reinstall',
      body: { pullLatestImage: true },
      contentType: 'application/json',
    });
  });

  it('sends an empty object when the flag is omitted', async () => {
    const calls = stubPost();
    await serversApi.rebuild('s1');
    await serversApi.reinstall('s2');
    expect(calls).toEqual([
      { url: '/api/servers/s1/rebuild', body: {}, contentType: 'application/json' },
      { url: '/api/servers/s2/reinstall', body: {}, contentType: 'application/json' },
    ]);
  });

  it('sends an empty object when the flag is false', async () => {
    const calls = stubPost();
    await serversApi.rebuild('s1', { pullLatestImage: false });
    await serversApi.reinstall('s2', { pullLatestImage: false });
    expect(calls).toEqual([
      { url: '/api/servers/s1/rebuild', body: {}, contentType: 'application/json' },
      { url: '/api/servers/s2/reinstall', body: {}, contentType: 'application/json' },
    ]);
  });
});
