/**
 * F14 — zustand v5 selectors must return stable snapshots: returning a fresh
 * object/array from the selector breaks useSyncExternalStore caching and
 * causes infinite re-renders. These hooks select raw slices and derive with
 * useMemo instead.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { useEnabledPlugins, usePluginLoading } from '../hooks';
import { usePluginStore } from '../store';

const plugin = (name: string, enabled: boolean) => ({
  manifest: { name, enabled, version: '1.0.0', entry: 'index.js' },
  routes: [],
  tabs: [],
  components: [],
});

afterEach(() => {
  cleanup();
  usePluginStore.setState({ plugins: [], loading: false, error: null } as never);
});

describe('plugin selector hooks (F14)', () => {
  it('returns the same loading snapshot while the store is unchanged', () => {
    usePluginStore.setState({ loading: false, error: null } as never);
    const { result, rerender } = renderHook(() => usePluginLoading());
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
  });

  it('derives the enabled plugin list without identity churn', () => {
    usePluginStore.setState({ plugins: [plugin('a', true), plugin('b', false)] } as never);
    const { result, rerender } = renderHook(() => useEnabledPlugins());
    const first = result.current;
    expect(first.map((p) => p.manifest.name)).toEqual(['a']);

    // An unrelated store field change must not rebuild the derived array.
    act(() => usePluginStore.setState({ loading: true } as never));
    rerender();
    expect(result.current).toBe(first);
  });
});
