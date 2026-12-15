/**
 * Catalyst Sync React hook tests (useQuery / useMutation / provider).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../services/api/systemErrors', () => ({ reportSystemError: vi.fn() }));
import { renderHook, waitFor, act } from '@testing-library/react';
import { createElement, ReactNode } from 'react';
import { QueryClient } from '@/lib/queryClient';
import { QueryClientProvider, useQuery, useMutation, useQueryClient } from '@tanstack/react-query';

function createWrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client, children });
  };
}

describe('csync react hooks', () => {
  let client: QueryClient;

  beforeEach(() => {
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 0 } },
    });
  });

  afterEach(() => {
    client.clear();
  });

  it('useQuery loads data and exposes success state', async () => {
    const queryFn = vi.fn(async () => ({ ok: true }));
    const { result } = renderHook(
      () =>
        useQuery({
          queryKey: ['hook-test'],
          queryFn,
        }),
      { wrapper: createWrapper(client) },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual({ ok: true });
    expect(queryFn).toHaveBeenCalled();
  });

  it('useQuery respects enabled: false', async () => {
    const queryFn = vi.fn(async () => 1);
    const { result } = renderHook(
      () =>
        useQuery({
          queryKey: ['disabled'],
          queryFn,
          enabled: false,
        }),
      { wrapper: createWrapper(client) },
    );

    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(queryFn).not.toHaveBeenCalled();
    expect(result.current.fetchStatus).toBe('idle');
  });

  it('useQueryClient returns the provider client', () => {
    const { result } = renderHook(() => useQueryClient(), {
      wrapper: createWrapper(client),
    });
    expect(result.current).toBe(client);
  });

  it('useQuery.refetch identity is stable across re-renders (no effect spam)', async () => {
    // Regression: queryKey arrays are recreated every render; depending on queryKey
    // (not its hash) made refetch a new function every time → effects that listed
    // refetch as a dep hammered the network (console /logs?lines=2000 spam).
    const queryFn = vi.fn(async () => ({ n: 1 }));
    const { result, rerender } = renderHook(
      () =>
        useQuery({
          queryKey: ['servers', 'abc', 'logs', 2000],
          queryFn,
          staleTime: 60_000,
        }),
      { wrapper: createWrapper(client) },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const first = result.current.refetch;
    rerender();
    rerender();
    expect(result.current.refetch).toBe(first);
    // initial fetch only — re-renders must not auto-refetch via identity churn
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('useMutation runs mutateAsync and onSuccess', async () => {
    const onSuccess = vi.fn();
    const { result } = renderHook(
      () =>
        useMutation({
          mutationFn: async (n: number) => n * 2,
          onSuccess,
        }),
      { wrapper: createWrapper(client) },
    );

    let value = 0;
    await act(async () => {
      value = await result.current.mutateAsync(21);
    });
    expect(value).toBe(42);
    await waitFor(() => expect(onSuccess).toHaveBeenCalled());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
  });

  it('useMutation surfaces errors and calls onError', async () => {
    const onError = vi.fn();
    const { result } = renderHook(
      () =>
        useMutation({
          mutationFn: async () => {
            throw new Error('boom');
          },
          onError,
        }),
      { wrapper: createWrapper(client) },
    );

    await act(async () => {
      await result.current.mutateAsync().catch(() => undefined);
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(onError).toHaveBeenCalled();
  });

  it('keyless mutation failures still produce a readable system-error component', async () => {
    const { reportSystemError } = await import('../../services/api/systemErrors');
    const autoClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const apiError = Object.assign(new Error('auto-key-boom'), {
      method: 'POST',
      path: '/api/servers',
    });

    const { result } = renderHook(
      () =>
        useMutation({
          mutationFn: async () => {
            throw apiError;
          },
        }),
      { wrapper: createWrapper(autoClient) },
    );

    await act(async () => {
      await result.current.mutateAsync().catch(() => undefined);
    });

    expect(reportSystemError).toHaveBeenCalledTimes(1);
    const reported = (reportSystemError as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
      component: string;
      message: string;
    };
    expect(reported.component).toBe('Mutation:POST /api/servers');
    expect(reported.message).toContain('auto-key-boom');
    autoClient.clear();
  });

  it('useQuery select normalizes data on every read (including setQueryData)', async () => {
    // Regression: task list cache can hold `{ tasks: [...] }` from raw API/SSE
    // writers. select must run on every observer read so consumers always get arrays.
    const queryFn = vi.fn(async () => ({ tasks: [{ id: 'a' }] }));
    const { result } = renderHook(
      () =>
        useQuery({
          queryKey: ['servers', 's1', 'tasks'],
          queryFn,
          staleTime: 60_000,
          select: (data: unknown) => {
            if (Array.isArray(data)) return data;
            if (data && typeof data === 'object' && Array.isArray((data as any).tasks)) {
              return (data as any).tasks;
            }
            return [];
          },
        }),
      { wrapper: createWrapper(client) },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(Array.isArray(result.current.data)).toBe(true);
    expect(result.current.data).toEqual([{ id: 'a' }]);

    // Simulate a non-array cache write (what a buggy SSE patch might do)
    act(() => {
      client.setQueryData(['servers', 's1', 'tasks'], { tasks: [{ id: 'b' }, { id: 'c' }] });
    });

    await waitFor(() => expect(result.current.data).toEqual([{ id: 'b' }, { id: 'c' }]));
    expect(Array.isArray(result.current.data)).toBe(true);
    // .find must not throw — same contract ServerTasksTab relies on
    expect((result.current.data as any)!.find((t: any) => t.id === 'c')).toEqual({ id: 'c' });
  });

  it('useQuery with staleTime 0 does not refetch in a loop after success', async () => {
    // Regression: fetch effect listed dataUpdatedAt as a dep. After each success
    // that field changes, and staleTime: 0 makes isStale always true → infinite
    // GET loop that retained response bodies until the tab hit multi-GB RSS.
    const queryFn = vi.fn(async () => ({ n: 1 }));
    const { result } = renderHook(
      () =>
        useQuery({
          queryKey: ['stale-zero-loop'],
          queryFn,
          staleTime: 0,
        }),
      { wrapper: createWrapper(client) },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(queryFn).toHaveBeenCalledTimes(1);

    await act(async () => {
      await new Promise((r) => setTimeout(r, 80));
    });
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('useQuery refetches once when invalidated, then stops', async () => {
    const queryFn = vi.fn(async () => ({ n: 1 }));
    const { result } = renderHook(
      () =>
        useQuery({
          queryKey: ['invalidate-once'],
          queryFn,
          staleTime: 60_000,
        }),
      { wrapper: createWrapper(client) },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(queryFn).toHaveBeenCalledTimes(1);

    await act(async () => {
      await client.invalidateQueries({ queryKey: ['invalidate-once'] });
    });
    await waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));

    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(queryFn).toHaveBeenCalledTimes(2);
  });

  it('useQuery result object identity is stable across no-op re-renders', async () => {
    const queryFn = vi.fn(async () => ({ n: 1 }));
    const { result, rerender } = renderHook(
      () =>
        useQuery({
          queryKey: ['stable-result'],
          queryFn,
          staleTime: 60_000,
        }),
      { wrapper: createWrapper(client) },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const first = result.current;
    rerender();
    rerender();
    // TanStack returns a stable result snapshot while nothing changed.
    expect(result.current.data).toBe(first.data);
    expect(result.current.refetch).toBe(first.refetch);
    expect(result.current.dataUpdatedAt).toBe(first.dataUpdatedAt);
    expect(result.current.status).toBe('success');
  });

  it('setQueryData triggers useQuery observers', async () => {
    const { result } = renderHook(
      () =>
        useQuery({
          queryKey: ['live'],
          queryFn: async () => ({ v: 1 }),
          staleTime: Infinity,
        }),
      { wrapper: createWrapper(client) },
    );

    await waitFor(() => expect(result.current.data).toEqual({ v: 1 }));

    act(() => {
      client.setQueryData(['live'], { v: 2 });
      client.flush();
    });

    await waitFor(() => expect(result.current.data).toEqual({ v: 2 }));
  });
});
