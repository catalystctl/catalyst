/**
 * F15/F16 — non-serializable DOM nodes and cross-tab plumbing must not live
 * in zustand state: mutating them must never notify subscribers, and store
 * snapshots should stay serializable.
 */
import { describe, expect, it } from 'vitest';
import { useAuthStore } from '../authStore';
import { useThemeStore } from '../themeStore';

describe('store state hygiene (F15/F16)', () => {
  it('themeStore keeps the injected <style> element out of state (F15)', () => {
    const state = useThemeStore.getState() as unknown as Record<string, unknown>;
    expect('customCssElement' in state).toBe(false);
  });

  it('authStore keeps the BroadcastChannel and logout controller out of state (F16)', () => {
    const state = useAuthStore.getState() as unknown as Record<string, unknown>;
    expect('_broadcast' in state).toBe(false);
    expect('_pendingLogoutController' in state).toBe(false);
    // State payload stays serializable.
    expect(() => JSON.stringify(state)).not.toThrow();
  });
});
