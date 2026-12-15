/**
 * F39 — the shared media-query hook (used by AppLayout and Sidebar) tracks
 * matchMedia changes through useSyncExternalStore.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useIsMobile, useMediaQuery } from '../useMediaQuery';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('useMediaQuery / useIsMobile (F39)', () => {
  it('reports the current match and updates when the query changes', () => {
    let matches = true;
    const listeners = new Set<() => void>();
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches,
      media: query,
      addEventListener: (_event: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_event: string, listener: () => void) => listeners.delete(listener),
      addListener: (listener: () => void) => listeners.add(listener),
      removeListener: (listener: () => void) => listeners.delete(listener),
      dispatchEvent: () => false,
    }));

    const { result } = renderHook(() => useIsMobile());
    expect(result.current).toBe(true);

    matches = false;
    act(() => {
      for (const listener of [...listeners]) listener();
    });
    expect(result.current).toBe(false);

    const { result: wide } = renderHook(() => useMediaQuery('(min-width: 1280px)'));
    expect(wide.current).toBe(false);
  });
});
