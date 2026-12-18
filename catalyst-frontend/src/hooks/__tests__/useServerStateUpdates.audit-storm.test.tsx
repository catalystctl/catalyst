// @vitest-environment jsdom
/**
 * Storm guard: a burst of user-scoped audit_log_created events (e.g. from a
 * bulk action emitting one per row) must coalesce the qk.profileAuditLog() +
 * qk.dashboardActivity() invalidations to at most one leading-edge run plus
 * one trailing-edge run per 2s window — the last event is never lost.
 *
 * The coalescer keeps module-level window state (same pattern as
 * scheduleFullResync). Each test resets modules AND re-seeds the auth store
 * after the reset, so every test gets a fresh window and a fresh store.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { QueryClient } from '@/lib/queryClient';

vi.mock('../../services/api/systemErrors', () => ({ reportSystemError: vi.fn() }));

let serverHandler: ((type: string, data: Record<string, unknown>) => void) | null = null;

vi.mock('../../services/api/server-events', () => ({
  SERVER_EVENT_TYPES: [],
  createServerEventsStream: (
    _serverId: string,
    onEvent: (t: string, d: Record<string, unknown>) => void,
  ) => {
    serverHandler = onEvent;
    return () => {};
  },
}));

vi.mock('@/i18n', () => ({
  default: { t: (key: string) => key },
}));

function makeClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 60_000, gcTime: 5000 } },
  });
}

function wrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client, children });
  };
}

function recordInvalidations(client: QueryClient) {
  const keys: unknown[][] = [];
  const original = client.invalidateQueries.bind(client);
  vi.spyOn(client, 'invalidateQueries').mockImplementation((filters, options) => {
    if (filters?.queryKey) keys.push([...filters.queryKey]);
    return original(filters, options);
  });
  return { keys };
}

function fireAuditEvent(userId = 'u1') {
  serverHandler!('audit_log_created', {
    type: 'audit_log_created',
    id: `a-${Math.random()}`,
    userId,
    resource: 'server',
    resourceId: 's1',
  });
}

/**
 * Fresh module state per test: reset modules, then re-seed the auth store on
 * the fresh instance, then import the hook (which reads the fresh store).
 */
async function setup() {
  vi.resetModules();
  const { useAuthStore } = await import('../../stores/authStore');
  useAuthStore.setState({ user: { id: 'u1', permissions: [] } as never });
  const { useServerStateUpdates } = await import('../useServerStateUpdates');
  const { qk } = await import('@/lib/queryKeys');
  const client = makeClient();
  const { keys } = recordInvalidations(client);
  const { unmount } = renderHook(() => useServerStateUpdates(), { wrapper: wrapper(client) });
  return { client, keys, unmount, qk };
}

describe('useServerStateUpdates — audit_log_created storm guard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    serverHandler = null;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    serverHandler = null;
  });

  it('coalesces a burst of audit_log_created events into one leading + one trailing invalidation', async () => {
    const { keys, unmount, qk } = await setup();

    const profileKey = JSON.stringify(qk.profileAuditLog());
    const dashboardKey = JSON.stringify(qk.dashboardActivity());
    const countKeys = () => ({
      profile: keys.filter((k) => JSON.stringify(k) === profileKey).length,
      dashboard: keys.filter((k) => JSON.stringify(k) === dashboardKey).length,
    });

    // First event: leading edge fires immediately.
    await act(async () => {
      fireAuditEvent();
    });
    expect(countKeys()).toEqual({ profile: 1, dashboard: 1 });

    // Burst of 5 more events within the 2s window: no additional immediate runs.
    await act(async () => {
      for (let i = 0; i < 5; i++) fireAuditEvent();
    });
    expect(countKeys()).toEqual({ profile: 1, dashboard: 1 });

    // Trailing edge: after the 2s window closes, exactly one more run fires
    // (the last event is never lost).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(countKeys()).toEqual({ profile: 2, dashboard: 2 });

    // No further runs without new events.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(countKeys()).toEqual({ profile: 2, dashboard: 2 });

    unmount();
  });

  it('a new event after the window closes starts a fresh leading-edge run', async () => {
    const { keys, unmount, qk } = await setup();

    const profileKey = JSON.stringify(qk.profileAuditLog());
    const countProfile = () => keys.filter((k) => JSON.stringify(k) === profileKey).length;

    await act(async () => {
      fireAuditEvent();
    });
    expect(countProfile()).toBe(1);

    // Let the window fully close. A single event schedules no trailing timer.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(countProfile()).toBe(1);

    // New event after the window: fresh leading edge.
    await act(async () => {
      fireAuditEvent();
    });
    expect(countProfile()).toBe(2);

    unmount();
  });

  it('does not invalidate for a different user', async () => {
    const { keys, unmount, qk } = await setup();

    await act(async () => {
      fireAuditEvent('u2');
      await vi.advanceTimersByTimeAsync(3_000);
    });

    expect(keys).not.toContainEqual(qk.profileAuditLog());
    expect(keys).not.toContainEqual(qk.dashboardActivity());
    unmount();
  });
});
