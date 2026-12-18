// @vitest-environment jsdom
/**
 * SSE → query-invalidation coverage for events that previously left caches
 * stale until a manual refresh button was pressed:
 *
 *  - panel_update_available        → update-check (UpdateSettings / flyout)
 *  - plugin_updated                → plugins/marketplace + marketplace-sources
 *  - plugin_install/uninstall/update_complete → same marketplace caches
 *    (admin stream; refreshed even without a serverId — they are not
 *    per-server caches)
 *  - database_host_updated/deleted → per-host ping caches
 *    (['admin-database-host-ping', hostId]) via a prefix predicate
 *  - mod_install/uninstall/update_complete   → mod-updates-summary
 *    (ServerTabBar "N updates" badge) on BOTH the admin and the global
 *    server stream
 *
 * Pattern mirrors src/lib/__tests__/realtime-invalidations.test.tsx: mock the
 * stream factories, drive a real event through the hook's handler, and assert
 * on the query keys the invalidateQueries spy was asked to drop.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../services/api/systemErrors', () => ({ reportSystemError: vi.fn() }));
import { renderHook, act } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { QueryClient } from '@/lib/queryClient';

/** Captured admin-stream handler (installed by createAdminEventsStream). */
let adminHandler: ((type: string, data: Record<string, unknown>) => void) | null = null;
/** Captured global server-stream handler (installed by createServerEventsStream). */
let serverHandler: ((type: string, data: Record<string, unknown>) => void) | null = null;

vi.mock('../../services/api/admin-events', () => ({
  ADMIN_EVENT_TYPES: [],
  hasAdminReadPermission: () => true,
  createAdminEventsStream: (onEvent: (t: string, d: Record<string, unknown>) => void) => {
    adminHandler = onEvent;
    return () => {};
  },
}));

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

const { useSseAdminEvents } = await import('../useSseAdminEvents');
const { useServerStateUpdates } = await import('../useServerStateUpdates');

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

/** Minimal view of a query the captured predicates inspect. */
type KeyPredicate = (query: { queryKey: unknown }) => boolean;

/**
 * Collect the query keys and predicates invalidateOnce/invalidateQueries was
 * asked to drop. Both arrays are filled live by the spy implementation, so
 * they must be read only after the event has been fired.
 */
function recordInvalidations(client: QueryClient) {
  const keys: unknown[][] = [];
  const predicates: KeyPredicate[] = [];
  const original = client.invalidateQueries.bind(client);
  vi.spyOn(client, 'invalidateQueries').mockImplementation((filters, options) => {
    if (filters?.queryKey) keys.push([...filters.queryKey]);
    if (typeof filters?.predicate === 'function') {
      predicates.push(filters.predicate as KeyPredicate);
    }
    return original(filters, options);
  });
  return { keys, predicates };
}

/** Drive the admin stream handler and let the rAF/microtask scheduler flush. */
async function fireAdmin(type: string, data: Record<string, unknown> = {}) {
  expect(adminHandler, 'admin stream handler was not installed').toBeTruthy();
  await act(async () => {
    adminHandler!(type, data);
    // createAdminWorkScheduler batches into rAF → microtask (or a 50ms timer
    // while the document is hidden). Flush both.
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
}

/** Drive the global server stream handler (synchronous, no scheduler). */
async function fireServer(type: string, data: Record<string, unknown> = {}) {
  expect(serverHandler, 'server stream handler was not installed').toBeTruthy();
  await act(async () => {
    serverHandler!(type, data);
  });
}

async function seedAdminAuth() {
  const { useAuthStore } = await import('../../stores/authStore');
  useAuthStore.setState({ user: { id: 'u1', permissions: ['admin.read'] } as never });
}

describe('useSseAdminEvents — panel update available', () => {
  beforeEach(async () => {
    adminHandler = null;
    await seedAdminAuth();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    adminHandler = null;
  });

  it('panel_update_available invalidates the update-check cache', async () => {
    const client = makeClient();
    const { keys } = recordInvalidations(client);
    const { unmount } = renderHook(() => useSseAdminEvents(), { wrapper: wrapper(client) });

    await fireAdmin('panel_update_available', {
      currentVersion: '1.0.0',
      latestVersion: '1.1.0',
    });

    expect(keys).toContainEqual(['update-check']);
    // …alongside the status cache it already dropped.
    expect(keys).toContainEqual(['admin-update-status']);
    unmount();
  });
});

describe('useSseAdminEvents — plugin marketplace invalidations', () => {
  beforeEach(async () => {
    adminHandler = null;
    await seedAdminAuth();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    adminHandler = null;
  });

  it('plugin_updated invalidates marketplace + marketplace-sources', async () => {
    const client = makeClient();
    const { keys } = recordInvalidations(client);
    const { unmount } = renderHook(() => useSseAdminEvents(), { wrapper: wrapper(client) });

    await fireAdmin('plugin_updated', { name: 'essentials' });

    expect(keys).toContainEqual(['plugins', 'marketplace']);
    expect(keys).toContainEqual(['plugins', 'marketplace-sources']);
    // …alongside the admin plugin caches it already dropped.
    expect(keys).toContainEqual(['admin-plugins']);
    unmount();
  });

  it.each(['plugin_install_complete', 'plugin_uninstall_complete', 'plugin_update_complete'])(
    '%s (game-server plugin manager) leaves the panel marketplace caches alone',
    async (type) => {
      const client = makeClient();
      const { keys } = recordInvalidations(client);
      const { unmount } = renderHook(() => useSseAdminEvents(), { wrapper: wrapper(client) });

      await fireAdmin(type, { serverId: 's1' });

      expect(keys).toContainEqual(['servers', 's1', 'plugin-manager', 'installed']);
      expect(keys).not.toContainEqual(['plugins', 'marketplace']);
      expect(keys).not.toContainEqual(['plugins', 'marketplace-sources']);
      unmount();
    },
  );
});

describe('useSseAdminEvents — database host ping invalidations', () => {
  beforeEach(async () => {
    adminHandler = null;
    await seedAdminAuth();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    adminHandler = null;
  });

  it('database_host_updated re-pings only the changed host', async () => {
    const client = makeClient();
    const { keys } = recordInvalidations(client);
    const { unmount } = renderHook(() => useSseAdminEvents(), { wrapper: wrapper(client) });

    await fireAdmin('database_host_updated', { hostId: 'h1' });

    expect(keys).toContainEqual(['database-hosts']);
    expect(keys).toContainEqual(['admin-database-hosts']);
    expect(keys).toContainEqual(['admin-database-host-ping', 'h1']);
    expect(keys).not.toContainEqual(['admin-database-host-ping', 'h2']);
    unmount();
  });

  it('database_host_deleted does not ping the deleted host', async () => {
    const client = makeClient();
    const { keys } = recordInvalidations(client);
    const { unmount } = renderHook(() => useSseAdminEvents(), { wrapper: wrapper(client) });

    await fireAdmin('database_host_deleted', { hostId: 'h1' });

    expect(keys).toContainEqual(['admin-database-hosts']);
    expect(keys).not.toContainEqual(['admin-database-host-ping', 'h1']);
    unmount();
  });
});

describe('mod complete events — no check-updates fan-out', () => {
  beforeEach(async () => {
    adminHandler = null;
    serverHandler = null;
    await seedAdminAuth();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    adminHandler = null;
    serverHandler = null;
  });

  // The summary query runs a provider API walk per installed mod; it keeps
  // its own 5-minute staleness window instead of refetching on every event.
  it.each(['mod_install_complete', 'mod_uninstall_complete', 'mod_update_complete'])(
    'admin stream: %s refreshes installed mods but not the updates summary',
    async (type) => {
      const client = makeClient();
      const { keys } = recordInvalidations(client);
      const { unmount } = renderHook(() => useSseAdminEvents(), { wrapper: wrapper(client) });

      await fireAdmin(type, { serverId: 's1' });

      expect(keys).toContainEqual(['servers', 's1', 'mod-manager', 'installed']);
      expect(keys).not.toContainEqual(['mod-updates-summary', 's1']);
      unmount();
    },
  );

  it.each(['mod_install_complete', 'mod_uninstall_complete', 'mod_update_complete'])(
    'global server stream: %s refreshes installed mods but not the updates summary',
    async (type) => {
      const client = makeClient();
      const { keys } = recordInvalidations(client);
      const { unmount } = renderHook(() => useServerStateUpdates(), { wrapper: wrapper(client) });

      await fireServer(type, { serverId: 's1' });

      expect(keys).toContainEqual(['servers', 's1', 'mod-manager', 'installed']);
      expect(keys).not.toContainEqual(['mod-updates-summary', 's1']);
      unmount();
    },
  );
});

describe('useServerStateUpdates — user-scoped profile events', () => {
  beforeEach(async () => {
    serverHandler = null;
    const { useAuthStore } = await import('../../stores/authStore');
    useAuthStore.setState({ user: { id: 'u1', permissions: [] } as never });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    serverHandler = null;
  });

  it('passkeys_changed invalidates the passkeys cache for the matching user', async () => {
    const client = makeClient();
    const { keys } = recordInvalidations(client);
    const { unmount } = renderHook(() => useServerStateUpdates(), { wrapper: wrapper(client) });

    await fireServer('passkeys_changed', { type: 'passkeys_changed', userId: 'u1', timestamp: Date.now() });

    expect(keys).toContainEqual(['profile', 'passkeys']);
    unmount();
  });

  it('passkeys_changed does NOT invalidate for a different user', async () => {
    const client = makeClient();
    const { keys } = recordInvalidations(client);
    const { unmount } = renderHook(() => useServerStateUpdates(), { wrapper: wrapper(client) });

    await fireServer('passkeys_changed', { type: 'passkeys_changed', userId: 'u2', timestamp: Date.now() });

    expect(keys).not.toContainEqual(['profile', 'passkeys']);
    unmount();
  });

  it('sso_accounts_changed invalidates the SSO accounts cache for the matching user', async () => {
    const client = makeClient();
    const { keys } = recordInvalidations(client);
    const { unmount } = renderHook(() => useServerStateUpdates(), { wrapper: wrapper(client) });

    await fireServer('sso_accounts_changed', { type: 'sso_accounts_changed', userId: 'u1', timestamp: Date.now() });

    expect(keys).toContainEqual(['profile-sso-accounts']);
    unmount();
  });

  it('sso_accounts_changed does NOT invalidate for a different user', async () => {
    const client = makeClient();
    const { keys } = recordInvalidations(client);
    const { unmount } = renderHook(() => useServerStateUpdates(), { wrapper: wrapper(client) });

    await fireServer('sso_accounts_changed', { type: 'sso_accounts_changed', userId: 'u2', timestamp: Date.now() });

    expect(keys).not.toContainEqual(['profile-sso-accounts']);
    unmount();
  });

  it('sessions_changed invalidates the sessions cache for the matching user', async () => {
    const client = makeClient();
    const { keys } = recordInvalidations(client);
    const { unmount } = renderHook(() => useServerStateUpdates(), { wrapper: wrapper(client) });

    await fireServer('sessions_changed', { type: 'sessions_changed', userId: 'u1', timestamp: Date.now() });

    expect(keys).toContainEqual(['profile-sessions']);
    unmount();
  });

  it('sessions_changed does NOT invalidate for a different user', async () => {
    const client = makeClient();
    const { keys } = recordInvalidations(client);
    const { unmount } = renderHook(() => useServerStateUpdates(), { wrapper: wrapper(client) });

    await fireServer('sessions_changed', { type: 'sessions_changed', userId: 'u2', timestamp: Date.now() });

    expect(keys).not.toContainEqual(['profile-sessions']);
    unmount();
  });
});

describe('useServerStateUpdates — audit, API key and SFTP events', () => {
  beforeEach(async () => {
    serverHandler = null;
    const { useAuthStore } = await import('../../stores/authStore');
    useAuthStore.setState({ user: { id: 'u1', permissions: [] } as never });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    serverHandler = null;
  });

  it('audit_log_created invalidates profile audit and dashboard activity for the acting user', async () => {
    const client = makeClient();
    const { keys } = recordInvalidations(client);
    const { unmount } = renderHook(() => useServerStateUpdates(), { wrapper: wrapper(client) });

    await fireServer('audit_log_created', {
      type: 'audit_log_created',
      id: 'a1',
      userId: 'u1',
      resource: 'user',
      resourceId: 'u1',
    });

    expect(keys).toContainEqual(['profile-audit-log']);
    expect(keys).toContainEqual(['dashboard-activity']);
    unmount();
  });

  it('audit_log_created does NOT invalidate for a different user', async () => {
    const client = makeClient();
    const { keys } = recordInvalidations(client);
    const { unmount } = renderHook(() => useServerStateUpdates(), { wrapper: wrapper(client) });

    await fireServer('audit_log_created', {
      type: 'audit_log_created',
      id: 'a2',
      userId: 'u2',
      resource: 'user',
      resourceId: 'u2',
    });

    expect(keys).not.toContainEqual(['profile-audit-log']);
    expect(keys).not.toContainEqual(['dashboard-activity']);
    unmount();
  });

  it('server_activity_changed invalidates the server activity cache', async () => {
    const client = makeClient();
    const { keys } = recordInvalidations(client);
    const { unmount } = renderHook(() => useServerStateUpdates(), { wrapper: wrapper(client) });

    await fireServer('server_activity_changed', {
      type: 'server_activity_changed',
      serverId: 's1',
      timestamp: Date.now(),
    });

    expect(keys).toContainEqual(['servers', 's1', 'activity']);
    unmount();
  });

  it('api_keys_changed invalidates the profile API keys cache for the key owner', async () => {
    const client = makeClient();
    const { keys } = recordInvalidations(client);
    const { unmount } = renderHook(() => useServerStateUpdates(), { wrapper: wrapper(client) });

    await fireServer('api_keys_changed', { type: 'api_keys_changed', userId: 'u1', timestamp: Date.now() });

    expect(keys).toContainEqual(['profile-api-keys']);
    unmount();
  });

  it('api_keys_changed does NOT invalidate for a different user', async () => {
    const client = makeClient();
    const { keys } = recordInvalidations(client);
    const { unmount } = renderHook(() => useServerStateUpdates(), { wrapper: wrapper(client) });

    await fireServer('api_keys_changed', { type: 'api_keys_changed', userId: 'u2', timestamp: Date.now() });

    expect(keys).not.toContainEqual(['profile-api-keys']);
    unmount();
  });

  it('sftp_tokens_changed invalidates both SFTP caches for the server', async () => {
    const client = makeClient();
    const { keys } = recordInvalidations(client);
    const { unmount } = renderHook(() => useServerStateUpdates(), { wrapper: wrapper(client) });

    await fireServer('sftp_tokens_changed', {
      type: 'sftp_tokens_changed',
      serverId: 's1',
      timestamp: Date.now(),
    });

    expect(keys).toContainEqual(['servers', 's1', 'sftp-connection-info']);
    expect(keys).toContainEqual(['servers', 's1', 'sftp-tokens']);
    unmount();
  });
});

describe('useSseAdminEvents — security settings invalidate SFTP caches', () => {
  beforeEach(async () => {
    adminHandler = null;
    await seedAdminAuth();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    adminHandler = null;
  });

  it('security_settings_updated invalidates every server SFTP cache via predicate', async () => {
    const client = makeClient();
    const { keys, predicates } = recordInvalidations(client);
    const { unmount } = renderHook(() => useSseAdminEvents(), { wrapper: wrapper(client) });

    await fireAdmin('security_settings_updated', { updatedBy: 'u1' });

    expect(keys).toContainEqual(['admin-security-settings']);
    const matches = (key: unknown[]) =>
      predicates.some((predicate) => predicate({ queryKey: key }));
    expect(matches(['servers', 's1', 'sftp-connection-info', 60000])).toBe(true);
    expect(matches(['servers', 's1', 'sftp-tokens'])).toBe(true);
    expect(matches(['servers', 's1', 'variables'])).toBe(false);
    unmount();
  });
});
