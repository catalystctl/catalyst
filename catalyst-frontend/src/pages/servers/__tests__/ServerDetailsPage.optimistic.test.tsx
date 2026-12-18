/**
 * Optimistic mutations on the server details page: every listed action writes
 * to the query cache before the API resolves and restores on failure.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';

const mocks = vi.hoisted(() => {
  type Captured = Record<string, Record<string, unknown>>;
  const captured: Captured = {};
  const params = { serverId: 'srv-1', tab: 'tasks' };
  const state = {
    server: undefined as unknown,
    tasks: [] as unknown,
  };
  const api = {
    suspend: vi.fn(),
    unsuspend: vi.fn(),
    archive: vi.fn(),
    restore: vi.fn(),
    removeAllocation: vi.fn(),
    setPrimaryAllocation: vi.fn(),
    updateRestartPolicy: vi.fn(),
    resetCrashCount: vi.fn(),
    update: vi.fn(),
    cancelInvite: vi.fn(),
    upsertAccess: vi.fn(),
    removeAccess: vi.fn(),
    permissions: vi.fn(),
    listInvites: vi.fn(),
    allocations: vi.fn(),
    getSftpConnectionInfo: vi.fn(),
    createInvite: vi.fn(),
    regenerateInvite: vi.fn(),
    addAllocation: vi.fn(),
    taskUpdate: vi.fn(),
    taskRemove: vi.fn(),
    nodesAllocations: vi.fn(),
    dbList: vi.fn(),
    dbCreate: vi.fn(),
    dbRotate: vi.fn(),
    dbRemove: vi.fn(),
  };
  return { captured, params, state, api };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('react-router', () => ({
  useNavigate: () => vi.fn(),
  useParams: () => mocks.params,
}));
vi.mock('../../../stores/authStore', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { id: 'user-1', permissions: ['*'] } }),
}));
vi.mock('../../../hooks/useServer', () => ({
  useServer: () => ({
    data: mocks.state.server,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
}));
vi.mock('../../../hooks/useServerMetrics', () => ({
  useServerMetrics: () => ({ metrics: null, status: 'disconnected' }),
}));
vi.mock('../../../hooks/useServerMetricsHistory', () => ({
  useServerMetricsHistory: () => ({ data: undefined }),
}));
vi.mock('../../../hooks/useTasks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../hooks/useTasks')>();
  return {
    ...actual,
    useTasks: () => ({ data: mocks.state.tasks, isLoading: false }),
  };
});
vi.mock('../../../hooks/useServerDatabases', () => ({
  useServerDatabases: () => ({ data: [], isLoading: false, isError: false }),
  useAvailableDatabaseHosts: () => ({ data: [], isFetched: true }),
}));
vi.mock('../../../hooks/useConsole', () => ({
  useConsole: () => ({
    entries: [],
    send: vi.fn(),
    isConnected: true,
    streamStatus: 'connected',
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
    clear: vi.fn(),
  }),
}));
vi.mock('../../../lib/serverPermissions', () => ({
  useServerPermissionOptions: () => ({ data: [] }),
}));
vi.mock('../../../plugins/hooks', () => ({
  usePluginTabs: () => [],
}));
vi.mock('../../../utils/notify', () => ({
  notifyError: vi.fn(),
  notifySuccess: vi.fn(),
}));
vi.mock('../../../services/api/systemErrors', () => ({
  reportSystemError: vi.fn(),
}));
vi.mock('../../../services/api/servers', () => ({
  serversApi: {
    suspend: mocks.api.suspend,
    unsuspend: mocks.api.unsuspend,
    archive: mocks.api.archive,
    restore: mocks.api.restore,
    removeAllocation: mocks.api.removeAllocation,
    setPrimaryAllocation: mocks.api.setPrimaryAllocation,
    updateRestartPolicy: mocks.api.updateRestartPolicy,
    resetCrashCount: mocks.api.resetCrashCount,
    update: mocks.api.update,
    cancelInvite: mocks.api.cancelInvite,
    upsertAccess: mocks.api.upsertAccess,
    removeAccess: mocks.api.removeAccess,
    permissions: mocks.api.permissions,
    listInvites: mocks.api.listInvites,
    allocations: mocks.api.allocations,
    getSftpConnectionInfo: mocks.api.getSftpConnectionInfo,
    createInvite: mocks.api.createInvite,
    regenerateInvite: mocks.api.regenerateInvite,
    addAllocation: mocks.api.addAllocation,
  },
}));
vi.mock('../../../services/api/tasks', () => ({
  tasksApi: {
    update: mocks.api.taskUpdate,
    remove: mocks.api.taskRemove,
  },
}));
vi.mock('../../../services/api/nodes', () => ({
  nodesApi: {
    allocations: mocks.api.nodesAllocations,
  },
}));
vi.mock('../../../services/api/databases', () => ({
  databasesApi: {
    list: mocks.api.dbList,
    create: mocks.api.dbCreate,
    rotatePassword: mocks.api.dbRotate,
    remove: mocks.api.dbRemove,
    listHosts: vi.fn(async () => []),
  },
}));
vi.mock('../../../components/servers/ServerControls', () => ({ default: () => null }));
vi.mock('../../../components/servers/ServerStatusBadge', () => ({ default: () => null }));
vi.mock('../../../components/servers/ServerHeaderStats', () => ({ default: () => null }));
vi.mock('../../../components/servers/ServerTabBar', () => ({ default: () => null }));
vi.mock('../../../components/layout/WorkspaceHeader', () => ({ default: () => null }));
vi.mock('../../../components/auth/ProtectedRoute', () => ({
  hasAnyPermission: (perms: string[] | undefined, required: string[]) =>
    Boolean(perms?.includes('*') || required.some((p) => perms?.includes(p))),
}));
vi.mock('../../../components/servers/serverDetailsConfig.js', () => {
  const capture = (name: string) => (props: Record<string, unknown>) => {
    mocks.captured[name] = props;
    return null;
  };
  return {
    ServerOverviewTab: () => null,
    ServerConsoleTab: () => null,
    ServerSftpTab: () => null,
    ServerTasksTab: capture('ServerTasksTab'),
    ServerDatabasesTab: capture('ServerDatabasesTab'),
    ServerMetricsTab: () => null,
    ServerSettingsTab: capture('ServerSettingsTab'),
    ServerAdminTab: capture('ServerAdminTab'),
    ServerUsersTab: capture('ServerUsersTab'),
    ServerConfigurationTab: capture('ServerConfigurationTab'),
    ServerModManagerTab: () => null,
    ServerPluginManagerTab: () => null,
    ServerActivityLogTab: () => null,
    AlertsPage: () => null,
    FileManager: () => null,
    BackupSection: () => null,
    TabSkeleton: () => null,
  };
});

import { QueryClient } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';
import type {
  Server,
  ServerAccessEntry,
  ServerAllocation,
  ServerInvite,
  ServerPermissionsResponse,
} from '@/types/server';
import ServerDetailsPage from '../ServerDetailsPage';

const SERVER_ID = 'srv-1';

type Deferred<T = unknown> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function deferred<T = unknown>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeServer(overrides: Partial<Server> = {}): Server {
  return {
    id: SERVER_ID,
    name: 'Alpha',
    status: 'running',
    nodeId: 'node-1',
    templateId: 'tpl-1',
    node: { name: 'Node 1', sftpEnabled: true },
    template: { name: 'Paper', startup: 'java -jar server.jar' },
    restartPolicy: 'on-failure',
    maxCrashCount: 5,
    crashCount: 2,
    lastCrashAt: '2026-01-01T00:00:00.000Z',
    startupCommand: 'java -Xmx1G -jar server.jar',
    ...overrides,
  };
}

function makeClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
}

function seedServer(client: QueryClient, server: Server) {
  client.setQueryData(qk.server(server.id), server);
  client.setQueryData(qk.servers(), [server]);
  client.setQueryData(qk.servers({ status: 'running' }), [server]);
}

function renderDetails(client: QueryClient, tab: string) {
  mocks.params.serverId = SERVER_ID;
  mocks.params.tab = tab;
  return render(
    <QueryClientProvider client={client}>
      <ServerDetailsPage />
    </QueryClientProvider>,
  );
}

function propsOf<T = Record<string, unknown>>(name: string): T {
  const props = mocks.captured[name];
  expect(props).toBeDefined();
  return props as T;
}

const serverPermissions = (data: ServerAccessEntry[]): ServerPermissionsResponse => ({
  success: true,
  data,
  presets: { readOnly: [], power: [], full: [] },
});

const accessEntry: ServerAccessEntry = {
  id: 'acc-1',
  userId: 'user-2',
  serverId: SERVER_ID,
  permissions: ['server.read'],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  user: { id: 'user-2', email: 'user@example.com', username: 'user2' },
};

const invites: ServerInvite[] = [
  {
    id: 'inv-1',
    serverId: SERVER_ID,
    email: 'one@example.com',
    token: 'tok-1',
    permissions: [],
    invitedByUserId: 'user-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-02T00:00:00.000Z',
  },
  {
    id: 'inv-2',
    serverId: SERVER_ID,
    email: 'two@example.com',
    token: 'tok-2',
    permissions: [],
    invitedByUserId: 'user-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-02T00:00:00.000Z',
  },
];

const allocations: ServerAllocation[] = [
  { containerPort: 25565, hostPort: 25565, isPrimary: true },
  { containerPort: 25566, hostPort: 25566, isPrimary: false },
];

beforeEach(() => {
  for (const key of Object.keys(mocks.captured)) delete mocks.captured[key];
  for (const mock of Object.values(mocks.api)) mock.mockReset();
  mocks.state.server = makeServer();
  mocks.state.tasks = [];
  mocks.api.permissions.mockResolvedValue(serverPermissions([]));
  mocks.api.listInvites.mockResolvedValue([]);
  mocks.api.allocations.mockResolvedValue([]);
  mocks.api.nodesAllocations.mockResolvedValue([]);
  mocks.api.dbList.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
});

describe('ServerDetailsPage optimistic mutations', () => {
  it('pauses a task optimistically and rolls back on error', async () => {
    const client = makeClient();
    const server = makeServer();
    mocks.state.server = server;
    seedServer(client, server);
    const tasks = [
      { id: 'task-1', name: 'Backup', enabled: true, schedule: '0 0 * * *' },
      { id: 'task-2', name: 'Restart', enabled: false, schedule: '0 0 * * *' },
    ];
    client.setQueryData(qk.tasks(SERVER_ID), tasks);
    const pending = deferred();
    mocks.api.taskUpdate.mockReturnValue(pending.promise);

    renderDetails(client, 'tasks');
    const props = propsOf<{ onPause: (task: { id: string; enabled: boolean }) => void }>('ServerTasksTab');
    act(() => props.onPause({ id: 'task-1', enabled: true }));

    await waitFor(() => {
      const cached = client.getQueryData<Array<{ id: string; enabled: boolean }>>(qk.tasks(SERVER_ID));
      expect(cached?.find((t) => t.id === 'task-1')?.enabled).toBe(false);
    });

    pending.reject(new Error('boom'));
    await waitFor(() => {
      const cached = client.getQueryData<Array<{ id: string; enabled: boolean }>>(qk.tasks(SERVER_ID));
      expect(cached?.find((t) => t.id === 'task-1')?.enabled).toBe(true);
    });
  });

  it('deletes a task optimistically and rolls back on error', async () => {
    const client = makeClient();
    const server = makeServer();
    mocks.state.server = server;
    seedServer(client, server);
    const tasks = [
      { id: 'task-1', name: 'Backup', enabled: true, schedule: '0 0 * * *' },
      { id: 'task-2', name: 'Restart', enabled: false, schedule: '0 0 * * *' },
    ];
    client.setQueryData(qk.tasks(SERVER_ID), tasks);
    const pending = deferred();
    mocks.api.taskRemove.mockReturnValue(pending.promise);

    renderDetails(client, 'tasks');
    const props = propsOf<{ onDelete: (taskId: string) => void }>('ServerTasksTab');
    act(() => props.onDelete('task-1'));

    await waitFor(() => {
      const cached = client.getQueryData<Array<{ id: string }>>(qk.tasks(SERVER_ID));
      expect(cached?.map((t) => t.id)).toEqual(['task-2']);
    });

    pending.reject(new Error('boom'));
    await waitFor(() => {
      const cached = client.getQueryData<Array<{ id: string }>>(qk.tasks(SERVER_ID));
      expect(cached?.map((t) => t.id)).toEqual(['task-1', 'task-2']);
    });
  });

  it('suspends optimistically on detail and list caches and rolls back on error', async () => {
    const client = makeClient();
    const server = makeServer();
    mocks.state.server = server;
    seedServer(client, server);
    const pending = deferred();
    mocks.api.suspend.mockReturnValue(pending.promise);

    renderDetails(client, 'admin');
    const props = propsOf<{ onSuspend: (reason?: string) => void }>('ServerAdminTab');
    act(() => props.onSuspend('maintenance'));

    await waitFor(() => {
      expect(client.getQueryData<Server>(qk.server(SERVER_ID))?.status).toBe('suspended');
      expect(client.getQueryData<Server[]>(qk.servers())?.[0]?.status).toBe('suspended');
      expect(client.getQueryData<Server[]>(qk.servers({ status: 'running' }))?.[0]?.status).toBe('suspended');
    });

    pending.reject(new Error('boom'));
    await waitFor(() => {
      expect(client.getQueryData<Server>(qk.server(SERVER_ID))?.status).toBe('running');
      expect(client.getQueryData<Server[]>(qk.servers())?.[0]?.status).toBe('running');
      expect(client.getQueryData<Server[]>(qk.servers({ status: 'running' }))?.[0]?.status).toBe('running');
    });
  });

  it('unsuspends optimistically to stopped and rolls back on error', async () => {
    const client = makeClient();
    const server = makeServer({
      status: 'suspended',
      suspendedAt: '2026-01-01T00:00:00.000Z',
      suspensionReason: 'maintenance',
    });
    mocks.state.server = server;
    seedServer(client, server);
    const pending = deferred();
    mocks.api.unsuspend.mockReturnValue(pending.promise);

    renderDetails(client, 'admin');
    const props = propsOf<{ onUnsuspend: () => void }>('ServerAdminTab');
    act(() => props.onUnsuspend());

    await waitFor(() => {
      expect(client.getQueryData<Server>(qk.server(SERVER_ID))?.status).toBe('stopped');
      expect(client.getQueryData<Server[]>(qk.servers())?.[0]?.status).toBe('stopped');
    });

    pending.reject(new Error('boom'));
    await waitFor(() => {
      expect(client.getQueryData<Server>(qk.server(SERVER_ID))?.status).toBe('suspended');
      expect(client.getQueryData<Server[]>(qk.servers())?.[0]?.status).toBe('suspended');
    });
  });

  it('archives optimistically and rolls back on error', async () => {
    const client = makeClient();
    const server = makeServer();
    mocks.state.server = server;
    seedServer(client, server);
    const pending = deferred();
    mocks.api.archive.mockReturnValue(pending.promise);

    renderDetails(client, 'admin');
    const props = propsOf<{ onArchive: () => void }>('ServerAdminTab');
    act(() => props.onArchive());

    await waitFor(() => {
      expect(client.getQueryData<Server>(qk.server(SERVER_ID))?.status).toBe('archived');
      expect(client.getQueryData<Server[]>(qk.servers())?.[0]?.status).toBe('archived');
    });

    pending.reject(new Error('boom'));
    await waitFor(() => {
      expect(client.getQueryData<Server>(qk.server(SERVER_ID))?.status).toBe('running');
      expect(client.getQueryData<Server[]>(qk.servers())?.[0]?.status).toBe('running');
    });
  });

  it('restores from archive optimistically to stopped and rolls back on error', async () => {
    const client = makeClient();
    const server = makeServer({ status: 'archived' });
    mocks.state.server = server;
    seedServer(client, server);
    const pending = deferred();
    mocks.api.restore.mockReturnValue(pending.promise);

    renderDetails(client, 'admin');
    const props = propsOf<{ onRestore: () => void }>('ServerAdminTab');
    act(() => props.onRestore());

    await waitFor(() => {
      expect(client.getQueryData<Server>(qk.server(SERVER_ID))?.status).toBe('stopped');
      expect(client.getQueryData<Server[]>(qk.servers())?.[0]?.status).toBe('stopped');
    });

    pending.reject(new Error('boom'));
    await waitFor(() => {
      expect(client.getQueryData<Server>(qk.server(SERVER_ID))?.status).toBe('archived');
      expect(client.getQueryData<Server[]>(qk.servers())?.[0]?.status).toBe('archived');
    });
  });

  it('removes an allocation from the list cache and rolls back on error', async () => {
    const client = makeClient();
    const server = makeServer();
    mocks.state.server = server;
    seedServer(client, server);
    client.setQueryData(qk.serverAllocations(SERVER_ID), allocations);
    mocks.api.allocations.mockResolvedValue(allocations);
    const pending = deferred();
    mocks.api.removeAllocation.mockReturnValue(pending.promise);

    renderDetails(client, 'admin');
    const props = propsOf<{ onRemoveAllocation: (port: number) => void }>('ServerAdminTab');
    act(() => props.onRemoveAllocation(25566));

    await waitFor(() => {
      const cached = client.getQueryData<ServerAllocation[]>(qk.serverAllocations(SERVER_ID));
      expect(cached?.map((a) => a.containerPort)).toEqual([25565]);
    });

    pending.reject(new Error('boom'));
    await waitFor(() => {
      const cached = client.getQueryData<ServerAllocation[]>(qk.serverAllocations(SERVER_ID));
      expect(cached?.map((a) => a.containerPort)).toEqual([25565, 25566]);
    });
  });

  it('moves the primary allocation flag optimistically and rolls back on error', async () => {
    const client = makeClient();
    const server = makeServer();
    mocks.state.server = server;
    seedServer(client, server);
    client.setQueryData(qk.serverAllocations(SERVER_ID), allocations);
    mocks.api.allocations.mockResolvedValue(allocations);
    const pending = deferred();
    mocks.api.setPrimaryAllocation.mockReturnValue(pending.promise);

    renderDetails(client, 'admin');
    const props = propsOf<{ onSetPrimary: (port: number) => void }>('ServerAdminTab');
    act(() => props.onSetPrimary(25566));

    await waitFor(() => {
      const cached = client.getQueryData<ServerAllocation[]>(qk.serverAllocations(SERVER_ID));
      expect(cached?.find((a) => a.containerPort === 25566)?.isPrimary).toBe(true);
      expect(cached?.find((a) => a.containerPort === 25565)?.isPrimary).toBe(false);
    });

    pending.reject(new Error('boom'));
    await waitFor(() => {
      const cached = client.getQueryData<ServerAllocation[]>(qk.serverAllocations(SERVER_ID));
      expect(cached?.find((a) => a.containerPort === 25566)?.isPrimary).toBe(false);
      expect(cached?.find((a) => a.containerPort === 25565)?.isPrimary).toBe(true);
    });
  });

  it('patches restart policy optimistically and rolls back on error', async () => {
    const client = makeClient();
    const server = makeServer();
    mocks.state.server = server;
    seedServer(client, server);
    const pending = deferred();
    mocks.api.updateRestartPolicy.mockReturnValue(pending.promise);

    renderDetails(client, 'admin');
    const props = propsOf<{
      onRestartPolicyChange: (value: 'always' | 'on-failure' | 'never') => void;
      onMaxCrashCountChange: (value: string) => void;
      onSaveRestartPolicy: () => void;
    }>('ServerAdminTab');
    act(() => {
      props.onRestartPolicyChange('never');
      props.onMaxCrashCountChange('9');
    });
    act(() => props.onSaveRestartPolicy());

    await waitFor(() => {
      const cached = client.getQueryData<Server>(qk.server(SERVER_ID));
      expect(cached?.restartPolicy).toBe('never');
      expect(cached?.maxCrashCount).toBe(9);
    });

    pending.reject(new Error('boom'));
    await waitFor(() => {
      const cached = client.getQueryData<Server>(qk.server(SERVER_ID));
      expect(cached?.restartPolicy).toBe('on-failure');
      expect(cached?.maxCrashCount).toBe(5);
    });
  });

  it('resets the crash count optimistically and rolls back on error', async () => {
    const client = makeClient();
    const server = makeServer();
    mocks.state.server = server;
    seedServer(client, server);
    const pending = deferred();
    mocks.api.resetCrashCount.mockReturnValue(pending.promise);

    renderDetails(client, 'admin');
    const props = propsOf<{ onResetCrashCount: () => void }>('ServerAdminTab');
    act(() => props.onResetCrashCount());

    await waitFor(() => {
      const cached = client.getQueryData<Server>(qk.server(SERVER_ID));
      expect(cached?.crashCount).toBe(0);
      expect(cached?.lastCrashAt).toBeNull();
    });

    pending.reject(new Error('boom'));
    await waitFor(() => {
      const cached = client.getQueryData<Server>(qk.server(SERVER_ID));
      expect(cached?.crashCount).toBe(2);
      expect(cached?.lastCrashAt).toBe('2026-01-01T00:00:00.000Z');
    });
  });

  it('renames optimistically on detail and list caches and rolls back on error', async () => {
    const client = makeClient();
    const server = makeServer();
    mocks.state.server = server;
    seedServer(client, server);
    const pending = deferred();
    mocks.api.update.mockReturnValue(pending.promise);

    renderDetails(client, 'settings');
    const props = propsOf<{
      onServerNameChange: (value: string) => void;
      onRename: () => void;
    }>('ServerSettingsTab');
    act(() => props.onServerNameChange('Beta'));
    act(() => props.onRename());

    await waitFor(() => {
      expect(client.getQueryData<Server>(qk.server(SERVER_ID))?.name).toBe('Beta');
      expect(client.getQueryData<Server[]>(qk.servers())?.[0]?.name).toBe('Beta');
      expect(client.getQueryData<Server[]>(qk.servers({ status: 'running' }))?.[0]?.name).toBe('Beta');
    });

    pending.reject(new Error('boom'));
    await waitFor(() => {
      expect(client.getQueryData<Server>(qk.server(SERVER_ID))?.name).toBe('Alpha');
      expect(client.getQueryData<Server[]>(qk.servers())?.[0]?.name).toBe('Alpha');
      expect(client.getQueryData<Server[]>(qk.servers({ status: 'running' }))?.[0]?.name).toBe('Alpha');
    });
  });

  it('patches the startup command optimistically and rolls back on error', async () => {
    const client = makeClient();
    const server = makeServer();
    mocks.state.server = server;
    seedServer(client, server);
    const pending = deferred();
    mocks.api.update.mockReturnValue(pending.promise);

    renderDetails(client, 'configuration');
    const props = propsOf<{
      onStartupCommandChange: (value: string) => void;
      onSaveStartupCommand: () => void;
    }>('ServerConfigurationTab');
    act(() => props.onStartupCommandChange('java -Xmx2G -jar server.jar'));
    act(() => props.onSaveStartupCommand());

    await waitFor(() => {
      expect(client.getQueryData<Server>(qk.server(SERVER_ID))?.startupCommand).toBe(
        'java -Xmx2G -jar server.jar',
      );
    });

    pending.reject(new Error('boom'));
    await waitFor(() => {
      expect(client.getQueryData<Server>(qk.server(SERVER_ID))?.startupCommand).toBe(
        'java -Xmx1G -jar server.jar',
      );
    });
  });

  it('cancels an invite from the invites cache and rolls back on error', async () => {
    const client = makeClient();
    const server = makeServer();
    mocks.state.server = server;
    seedServer(client, server);
    client.setQueryData(qk.serverInvites(SERVER_ID), invites);
    mocks.api.listInvites.mockResolvedValue(invites);
    const pending = deferred();
    mocks.api.cancelInvite.mockReturnValue(pending.promise);

    renderDetails(client, 'users');
    const props = propsOf<{ onCancelInvite: (inviteId: string) => void }>('ServerUsersTab');
    act(() => props.onCancelInvite('inv-1'));

    await waitFor(() => {
      const cached = client.getQueryData<ServerInvite[]>(qk.serverInvites(SERVER_ID));
      expect(cached?.map((i) => i.id)).toEqual(['inv-2']);
    });

    pending.reject(new Error('boom'));
    await waitFor(() => {
      const cached = client.getQueryData<ServerInvite[]>(qk.serverInvites(SERVER_ID));
      expect(cached?.map((i) => i.id)).toEqual(['inv-1', 'inv-2']);
    });
  });

  it('saves access permissions optimistically and rolls back on error', async () => {
    const client = makeClient();
    const server = makeServer();
    mocks.state.server = server;
    seedServer(client, server);
    const original = serverPermissions([accessEntry]);
    client.setQueryData(qk.serverPermissions(SERVER_ID), original);
    mocks.api.permissions.mockResolvedValue(original);
    const pending = deferred();
    mocks.api.upsertAccess.mockReturnValue(pending.promise);

    renderDetails(client, 'users');
    const props = propsOf<{
      onAccessPermissionsChange: (next: Record<string, string[]>) => void;
      onSaveAccess: (entry: { userId: string }) => void;
    }>('ServerUsersTab');
    act(() => props.onAccessPermissionsChange({ 'user-2': ['server.read', 'server.start'] }));
    act(() => props.onSaveAccess({ userId: 'user-2' }));

    await waitFor(() => {
      const cached = client.getQueryData<ServerPermissionsResponse>(qk.serverPermissions(SERVER_ID));
      expect(cached?.data[0]?.permissions).toEqual(['server.read', 'server.start']);
    });

    pending.reject(new Error('boom'));
    await waitFor(() => {
      const cached = client.getQueryData<ServerPermissionsResponse>(qk.serverPermissions(SERVER_ID));
      expect(cached?.data[0]?.permissions).toEqual(['server.read']);
    });
  });

  it('removes access permissions optimistically and rolls back on error', async () => {
    const client = makeClient();
    const server = makeServer();
    mocks.state.server = server;
    seedServer(client, server);
    const original = serverPermissions([accessEntry]);
    client.setQueryData(qk.serverPermissions(SERVER_ID), original);
    mocks.api.permissions.mockResolvedValue(original);
    const pending = deferred();
    mocks.api.removeAccess.mockReturnValue(pending.promise);

    renderDetails(client, 'users');
    const props = propsOf<{ onRemoveAccess: (userId: string) => void }>('ServerUsersTab');
    act(() => props.onRemoveAccess('user-2'));

    await waitFor(() => {
      const cached = client.getQueryData<ServerPermissionsResponse>(qk.serverPermissions(SERVER_ID));
      expect(cached?.data).toEqual([]);
    });

    pending.reject(new Error('boom'));
    await waitFor(() => {
      const cached = client.getQueryData<ServerPermissionsResponse>(qk.serverPermissions(SERVER_ID));
      expect(cached?.data.map((entry) => entry.userId)).toEqual(['user-2']);
    });
  });
});
