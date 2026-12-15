import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../client';
import { useAuthStore } from '../../../stores/authStore';

function stubFetch() {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const stub = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ success: true, data: {} }),
    } as Response;
  });
  vi.stubGlobal('fetch', stub);
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  useAuthStore.setState({
    user: null,
    token: null,
    rememberMe: false,
    isAuthenticated: false,
    isLoading: false,
    isReady: true,
    isRefreshing: false,
    sessionCheckFailed: false,
    error: null,
  });
});

describe('apiClient Content-Type handling', () => {
  it('omits Content-Type for FormData opted out with an empty string', async () => {
    const calls = stubFetch();
    const form = new FormData();
    form.append('file', new File(['avatar'], 'avatar.png', { type: 'image/png' }));

    await apiClient.post('/api/auth/profile/avatar', form, { headers: { 'Content-Type': '' } });

    expect(calls).toHaveLength(1);
    const headers = calls[0].init.headers as Record<string, string>;
    // The browser must set multipart/form-data with its own boundary.
    expect(headers['Content-Type']).toBeUndefined();
    expect(calls[0].init.body).toBe(form);
  });

  it('defaults to application/json for plain object bodies', async () => {
    const calls = stubFetch();

    await apiClient.post('/api/auth/profile', { username: 'kiko' });

    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');
  });

  it('preserves an explicitly set Content-Type', async () => {
    const calls = stubFetch();

    await apiClient.post('/api/auth/profile', { username: 'kiko' }, { headers: { 'Content-Type': 'application/merge-patch+json' } });

    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/merge-patch+json');
  });
});

describe('apiClient 401 handling', () => {
  it('leaves a live session alone when the session probe answers 401', async () => {
    const user = { id: 'user-1', email: 'user@example.com', username: 'user', role: 'user' as const, permissions: [] };
    useAuthStore.setState({ user, isAuthenticated: true, isReady: true });

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 401,
      headers: new Headers(),
      json: async () => ({ error: 'Unauthorized', code: 'UNAUTHORIZED' }),
    })));

    // The probe's own answer is handled by the auth store's refresh(), which
    // distinguishes a real sign-out from a transient failure. The interceptor
    // must not clear state (or the query cache) behind its back.
    await expect(apiClient.get('/api/auth/me')).rejects.toMatchObject({ status: 401 });

    const state = useAuthStore.getState();
    expect(state.isAuthenticated).toBe(true);
    expect(state.user).toEqual(user);
  });
});

describe('apiClient response schema validation (F30)', () => {
  it('rejects a payload that drifted from the expected shape with a clear ApiError', async () => {
    const { z } = await import('zod');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ success: true, data: { id: 'u1' } }),
      }) as unknown as Response),
    );

    const schema = z.object({
      success: z.boolean(),
      data: z.object({ id: z.string(), email: z.string() }),
    });

    await expect(
      apiClient.get('/api/auth/profile', { schema }),
    ).rejects.toMatchObject({
      name: 'ApiError',
      message: expect.stringContaining('Unexpected response shape for GET /api/auth/profile at data.email'),
    });
  });

  it('returns the parsed payload when the schema matches', async () => {
    const { z } = await import('zod');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ success: true, data: { id: 'u1', email: 'a@b.c' } }),
      }) as unknown as Response),
    );

    const schema = z.object({
      success: z.boolean(),
      data: z.object({ id: z.string(), email: z.string() }),
    });

    const result = await apiClient.get('/api/auth/profile', { schema });
    expect(result).toEqual({ success: true, data: { id: 'u1', email: 'a@b.c' } });
  });
});
