/**
 * P0-D — removeQueries must not detach mounted observers.
 *
 * Inactive cache entries are evicted; entries with mounted observers are reset
 * in place to an empty, invalidated state and refetched so observers keep
 * receiving updates and cache-wide passes (invalidateQueries, focus/reconnect)
 * still reach them.
 */
// @vitest-environment jsdom
import { hashQueryKey } from '@/lib/queryClient';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import { QueryClient } from '@/lib/queryClient';

function createWrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client, children });
  };
}

describe('removeQueries with mounted observers (P0-D)', () => {
  let client: QueryClient;

  beforeEach(() => {
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000, gcTime: 60_000 } },
    });
  });

  afterEach(() => {
    client.clear();
  });

  it('resets the active cache entry and refetches for the mounted observer', async () => {
    let n = 0;
    const queryFn = vi.fn(async () => ({ n: ++n }));
    const { result } = renderHook(() => useQuery({ queryKey: ['p0d'], queryFn }), {
      wrapper: createWrapper(client),
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(queryFn).toHaveBeenCalledTimes(1);

    const hash = hashQueryKey(['p0d']);
    const original = client.getQueryCache().get(hash)!;
    act(() => {
      client.removeQueries({ queryKey: ['p0d'] });
    });

    // Still cached, still observed, and reset (not evicted).
    const current = client.getQueryCache().get(hash)!;
    expect(current).toBeDefined();
    expect(current.getObserversCount()).toBe(1);

    // The observer stays attached and fetches fresh data despite staleTime.
    await waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.data).toEqual({ n: 2 }));
    expect(result.current.isSuccess).toBe(true);
    expect(original).toBe(current);
  });

  it('subsequent invalidateQueries reaches the mounted observer', async () => {
    let n = 0;
    const queryFn = vi.fn(async () => ({ n: ++n }));
    const { result } = renderHook(() => useQuery({ queryKey: ['p0d-inv'], queryFn }), {
      wrapper: createWrapper(client),
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    act(() => {
      client.removeQueries({ queryKey: ['p0d-inv'] });
    });
    await waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.data).toEqual({ n: 2 }));

    // Cache-wide invalidation still finds and refetches the observed query.
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['p0d-inv'] });
    });
    await waitFor(() => expect(queryFn).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(result.current.data).toEqual({ n: 3 }));
  });

  it('two consecutive removeQueries do not strand the observer', async () => {
    let n = 0;
    const queryFn = vi.fn(async () => ({ n: ++n }));
    const { result } = renderHook(() => useQuery({ queryKey: ['p0d-twice'], queryFn }), {
      wrapper: createWrapper(client),
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    act(() => {
      client.removeQueries({ queryKey: ['p0d-twice'] });
    });
    await waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));
    act(() => {
      client.removeQueries({ queryKey: ['p0d-twice'] });
    });
    await waitFor(() => expect(queryFn).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(result.current.data).toEqual({ n: 3 }));

    const current = client.getQueryCache().get(hashQueryKey(['p0d-twice']))!;
    expect(current.getObserversCount()).toBe(1);
  });

  it('keeps polling after removeQueries and detaches on unmount', async () => {
    let n = 0;
    const queryFn = vi.fn(async () => ({ n: ++n }));
    const { unmount } = renderHook(
      () => useQuery({ queryKey: ['p0d-poll'], queryFn, refetchInterval: 30 }),
      { wrapper: createWrapper(client) },
    );
    await waitFor(() => expect(queryFn).toHaveBeenCalledTimes(1));

    act(() => {
      client.removeQueries({ queryKey: ['p0d-poll'] });
    });
    await waitFor(() => expect(queryFn.mock.calls.length).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(queryFn.mock.calls.length).toBeGreaterThan(2), { timeout: 2_000 });

    unmount();
    const current = client.getQueryCache().get(hashQueryKey(['p0d-poll']))!;
    expect(current.getObserversCount()).toBe(0);
    const callsAfterUnmount = queryFn.mock.calls.length;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 120));
    });
    expect(queryFn.mock.calls.length).toBe(callsAfterUnmount);
  });
});
