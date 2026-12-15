/**
 * F13 — useProfileSync no longer polls /api/auth/me; it keeps the shared
 * profile query active from the app shell so user_updated invalidations
 * refetch on every page, and syncs display fields into the auth store.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';

const h = vi.hoisted(() => ({ getProfile: vi.fn() }));

vi.mock('../../services/api/profile', () => ({
  profileApi: { getProfile: (...args: unknown[]) => h.getProfile(...args) },
}));

import { useProfileSync } from '../useProfileSync';
import { profileQueryOptions } from '../profileQuery';
import { useAuthStore } from '../../stores/authStore';

const profile = (username: string) => ({
  id: 'u1',
  email: 'a@b.c',
  username,
  name: username,
  firstName: 'New',
  lastName: 'Name',
  image: null,
  emailVerified: true,
  twoFactorEnabled: false,
  hasPassword: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  failedLoginAttempts: 0,
  lastFailedLogin: null,
  lastSuccessfulLogin: null,
  preferences: {},
  accounts: [],
});

beforeEach(() => {
  h.getProfile.mockReset().mockResolvedValue(profile('fetched-name'));
  useAuthStore.setState({
    user: {
      id: 'u1',
      username: 'old-name',
      firstName: 'Old',
      lastName: 'Name',
      image: null,
      permissions: ['server.read'],
    } as never,
    isAuthenticated: true,
  });
});

afterEach(() => {
  useAuthStore.setState({ user: null, isAuthenticated: false });
});

describe('useProfileSync (F13)', () => {
  it('keeps the profile query mounted so invalidations refetch without a poll', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);

    const { unmount } = renderHook(() => useProfileSync(), { wrapper });

    await waitFor(() => expect(h.getProfile).toHaveBeenCalledTimes(1));
    // The query is active (observed) rather than an imperative cache read.
    expect(
      client.getQueryCache().find({ queryKey: profileQueryOptions.queryKey })?.getObserversCount(),
    ).toBe(1);

    // The fetched profile patches the display fields in the auth store and
    // preserves the session's permissions.
    await waitFor(() => expect(useAuthStore.getState().user?.username).toBe('fetched-name'));
    expect(useAuthStore.getState().user?.permissions).toEqual(['server.read']);

    // A later cache update (SSE invalidation / refetch) patches again.
    client.setQueryData(profileQueryOptions.queryKey, profile('refetched-name'));
    await waitFor(() => expect(useAuthStore.getState().user?.username).toBe('refetched-name'));

    unmount();
    expect(client.getQueryCache().find({ queryKey: profileQueryOptions.queryKey })?.getObserversCount()).toBe(0);
  });
});
