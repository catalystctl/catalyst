// @vitest-environment jsdom
/**
 * F9 — `useQueryFreshness` receives freshly allocated `qk.*(...)` arrays from
 * every `LastUpdated` caller; the cache subscription must be keyed on the
 * hashed key, not array identity, so ordinary rerenders do not tear down and
 * re-register the global listener on every metric tick.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { queryClient } from '@/lib/queryClient';
import { useQueryFreshness } from '../useDataFreshness';

beforeEach(() => {
  queryClient.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  queryClient.clear();
});

describe('useQueryFreshness subscription stability (F9)', () => {
  it('does not re-subscribe when a freshly allocated query key is passed on rerender', async () => {
    const subscribe = vi.spyOn(queryClient.getQueryCache(), 'subscribe');
    const serverId = 'server-1';

    const { result, rerender, unmount } = renderHook(
      ({ tick }: { tick: number }) => {
        void tick;
        // Mirrors LastUpdated / ServerHeaderStats: qk.* allocates a new array
        // on every render.
        return useQueryFreshness(['servers', serverId, 'activity']);
      },
      { initialProps: { tick: 0 } },
    );

    expect(subscribe).toHaveBeenCalledTimes(1);
    rerender({ tick: 1 });
    rerender({ tick: 2 });
    rerender({ tick: 3 });
    expect(subscribe).toHaveBeenCalledTimes(1);

    // The single live subscription still tracks cache updates.
    // The state update is deferred to a microtask; async act flushes it.
    await act(async () => {
      queryClient.setQueryData(['servers', serverId, 'activity'], { ok: true });
    });
    expect(result.current.updatedAt).toBeGreaterThan(0);

    unmount();
  });

  it('re-subscribes when the key contents actually change', () => {
    const subscribe = vi.spyOn(queryClient.getQueryCache(), 'subscribe');
    const { rerender, unmount } = renderHook(
      ({ id }: { id: string }) => useQueryFreshness(['servers', id, 'activity']),
      { initialProps: { id: 'server-1' } },
    );
    expect(subscribe).toHaveBeenCalledTimes(1);
    rerender({ id: 'server-2' });
    expect(subscribe).toHaveBeenCalledTimes(2);
    unmount();
  });
});
