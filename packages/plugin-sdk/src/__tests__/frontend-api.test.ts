import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPluginApi } from '../frontend/api.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createPluginApi', () => {
  it('treats 204 and empty 200 responses as success', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
    const api = createPluginApi('demo');
    expect(await api.del('/thing')).toEqual({ success: true, data: undefined });

    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 200 })));
    expect(await api.get('/thing')).toEqual({ success: true, data: undefined });
  });

  it('returns plain-text success bodies as data', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('ok', { status: 200 })));
    expect(await createPluginApi('demo').get('/text')).toEqual({ success: true, data: 'ok' });
  });

  it('encodes path segments and rejects traversal segments', async () => {
    const fetchMock = vi.fn(async (_url: string) => new Response(JSON.stringify({ success: true, data: 1 }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const api = createPluginApi('my/plugin');
    await api.get('/a b/thing?x=1#y');
    expect(fetchMock.mock.calls[0][0]).toBe('/api/plugins/my%2Fplugin/a%20b/thing%3Fx%3D1%23y');

    const traversal = await api.get('../admin/users');
    expect(traversal.success).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('normalizes object-shaped error payloads into a message string', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ error: { code: 'VALIDATION_ERROR', message: 'Bad input' } }), { status: 400 }),
      ),
    );
    const result = await createPluginApi('demo').post('/thing', {});
    expect(result).toEqual({ success: false, error: 'Bad input' });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: { code: 'X' } }), { status: 500 })),
    );
    const fallback = await createPluginApi('demo').get('/thing');
    expect(fallback.success).toBe(false);
    expect(typeof fallback.error).toBe('string');
    expect(fallback.error).toContain('X');
  });

  it('times out a stalled request', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            });
          }),
      ),
    );
    const result = await createPluginApi('demo', { timeoutMs: 5 }).get('/slow');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/timed out/);
  });
});
