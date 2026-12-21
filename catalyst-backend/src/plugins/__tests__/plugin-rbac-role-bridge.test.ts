import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Logger } from 'pino';
import type { EventEmitter } from 'events';
import type { PrismaClient } from '../../generated/prisma/client.js';
import type { WebSocketGateway } from '../../websocket/gateway.js';
import { createPluginContext } from '../context.js';
import { syncUserAdminRoleColumn } from '../../auth.js';

/**
 * Plugin role bridge RBAC contract (design §13.9/§14.2/§15.3/§15.10/§16.3,
 * rulings C8 + contract §6): the bridge keeps its roles.assign capability
 * gate, but the plugin principal never holds superuser — protected roles are
 * refused for assign and remove, personal Direct-access roles are rejected by
 * every assignment path, and removing a role from a protected account is
 * superuser-only. Successful writes run the same cache invalidation and
 * derived User.role sync as any membership change.
 */

vi.mock('../../auth.js', () => ({
  syncUserAdminRoleColumn: vi.fn(async () => {}),
  getAuth: () => ({}),
}));

function makeLogger(): Logger {
  const logger = {
    child: vi.fn(() => logger),
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  };
  return logger as unknown as Logger;
}

interface UserRow {
  id: string;
  banned?: boolean;
  lockedUntil?: Date | null;
  roles?: Array<{
    id?: string;
    name?: string;
    description?: string | null;
    administratorLevel?: boolean;
    personalForUserId?: string | null;
  }>;
  personalRole?: { administratorLevel?: boolean; personalForUserId?: string | null } | null;
}

interface RoleRow {
  id: string;
  name: string;
  description?: string | null;
  personalForUserId?: string | null;
  administratorLevel?: boolean;
  migratedFrom?: string[];
  permissions?: string[];
  grants?: Array<{
    id: string;
    roleId: string;
    scope: 'panel' | 'node' | 'node_servers' | 'server';
    nodeId: string | null;
    serverId: string | null;
    permissions: string[];
    expiresAt: Date | null;
  }>;
}

function memberRole(overrides: Partial<RoleRow> = {}): RoleRow {
  return {
    id: 'r_1',
    name: 'Member',
    description: null,
    personalForUserId: null,
    administratorLevel: false,
    migratedFrom: [],
    permissions: [],
    grants: [],
    ...overrides,
  };
}

function panelGrant(roleId: string, permissions: string[]) {
  return {
    id: `g_${roleId}_${permissions.join('_')}`,
    roleId,
    scope: 'panel' as const,
    nodeId: null,
    serverId: null,
    permissions,
    expiresAt: null,
  };
}

function createHarness(options: {
  grants?: string[];
  roles?: RoleRow[];
  userRow?: UserRow;
  grantsOnly?: boolean;
  systemSettingError?: Error;
} = {}) {
  const state = {
    roles: options.roles ?? [memberRole()],
    userRow: options.userRow ?? {
      id: 'u_1',
      banned: false,
      lockedUntil: null,
      roles: [],
      personalRole: null,
    },
  };
  const prisma = {
    role: {
      findMany: vi.fn(async () => state.roles),
    },
    user: {
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => state.userRow),
      update: vi.fn(async () => ({})),
    },
    systemSetting: {
      findFirst: vi.fn(async () => {
        if (options.systemSettingError) throw options.systemSettingError;
        return options.grantsOnly ? { id: 'settings_1' } : null;
      }),
    },
    // Legacy-mode resolver reads used by isProtectedAccount.
    roleGrant: { findMany: vi.fn(async () => []) },
    roleServerGrant: { findMany: vi.fn(async () => []) },
    roleNodeGrant: { findMany: vi.fn(async () => []) },
    nodeAssignment: { findMany: vi.fn(async () => []) },
    serverAccess: { findMany: vi.fn(async () => []) },
    plugin: { findUnique: vi.fn(), update: vi.fn(), upsert: vi.fn() },
    pluginStorage: { findUnique: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn(), findMany: vi.fn() },
    pluginActionAudit: { create: vi.fn(async () => ({})) },
  } as unknown as PrismaClient;
  (prisma as unknown as { $transaction: unknown }).$transaction = vi.fn(
    async (callback: (tx: PrismaClient) => Promise<unknown>) => callback(prisma),
  );

  let currentGrants = options.grants ?? ['roles.assign'];
  const ctx = createPluginContext(
    {
      name: 'oauth-plugin',
      version: '1.0.0',
      displayName: 'OAuth',
      description: '',
      author: '',
      catalystVersion: '>=1.0.0',
      permissions: [...currentGrants],
    },
    undefined,
    prisma,
    makeLogger(),
    {} as WebSocketGateway,
    [],
    [],
    new Map(),
    new Map(),
    new Map(),
    { emit: vi.fn(), on: vi.fn() } as unknown as EventEmitter,
    undefined,
    undefined,
    () => currentGrants,
  );
  return {
    ctx,
    prisma,
    state,
    setGrants(next: string[]) {
      currentGrants = next;
    },
  };
}

beforeEach(() => {
  vi.mocked(syncUserAdminRoleColumn).mockClear();
});

describe('plugin-rbac role bridge — capability gate precedence', () => {
  it('rejects on the roles.assign gate before any role evaluation', async () => {
    const { ctx } = createHarness({
      grants: [],
      roles: [memberRole({ administratorLevel: true })],
    });
    await expect(ctx.auth!.assignRoles('u_1', ['r_1'])).rejects.toThrow(/roles\.assign/);
  });
});

describe('plugin-rbac role bridge — protected and personal roles', () => {
  it('assigns a non-protected role and runs membership sync', async () => {
    const { ctx, prisma } = createHarness();
    await expect(ctx.auth!.assignRoles('u_1', ['r_1'], { reason: 'test' })).resolves.toBeUndefined();
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'u_1' },
      data: { roles: { connect: [{ id: 'r_1' }] } },
    });
    expect(syncUserAdminRoleColumn).toHaveBeenCalledWith('u_1');
    expect(prisma.pluginActionAudit.create).toHaveBeenCalled();
  });

  it('refuses a role with the administratorLevel marker', async () => {
    const { ctx, prisma } = createHarness({
      roles: [memberRole({ administratorLevel: true })],
    });
    await expect(ctx.auth!.assignRoles('u_1', ['r_1'])).rejects.toThrow(/protected/);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('refuses a legacy role holding * (legacy resolver mode)', async () => {
    const { ctx, prisma } = createHarness({
      roles: [memberRole({ permissions: ['*'] })],
    });
    await expect(ctx.auth!.assignRoles('u_1', ['r_1'])).rejects.toThrow(/protected/);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('refuses a legacy role holding role.update (legacy resolver mode)', async () => {
    const { ctx } = createHarness({
      roles: [memberRole({ permissions: ['role.update'] })],
    });
    await expect(ctx.auth!.assignRoles('u_1', ['r_1'])).rejects.toThrow(/protected/);
  });

  it('refuses a grants-mode role whose grants hold a protected permission', async () => {
    const { ctx, prisma } = createHarness({
      grantsOnly: true,
      roles: [memberRole({ grants: [panelGrant('r_1', ['user.set_roles'])] })],
    });
    await expect(ctx.auth!.assignRoles('u_1', ['r_1'])).rejects.toThrow(/protected/);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('assigns a grants-mode role holding only non-protected permissions', async () => {
    const { ctx, prisma } = createHarness({
      grantsOnly: true,
      roles: [memberRole({ grants: [panelGrant('r_1', ['server.create'])] })],
    });
    await expect(ctx.auth!.assignRoles('u_1', ['r_1'])).resolves.toBeUndefined();
    expect(prisma.user.update).toHaveBeenCalled();
  });

  it('rejects personal Direct-access roles on every assignment path', async () => {
    const { ctx, prisma } = createHarness({
      roles: [memberRole({ personalForUserId: 'u_owner' })],
    });
    await expect(ctx.auth!.assignRoles('u_1', ['r_1'])).rejects.toThrow(/personal Direct access/);
    await expect(ctx.auth!.removeRoles('u_1', ['r_1'])).rejects.toThrow(/personal Direct access/);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('fails closed when the protection lookup errors', async () => {
    const { ctx, prisma } = createHarness({
      systemSettingError: new Error('db down'),
    });
    await expect(ctx.auth!.assignRoles('u_1', ['r_1'])).rejects.toThrow('db down');
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('keeps unknown role ids a no-op', async () => {
    const { ctx, prisma } = createHarness({ roles: [] });
    await expect(ctx.auth!.assignRoles('u_1', ['unknown'])).resolves.toBeUndefined();
    expect(prisma.user.update).not.toHaveBeenCalled();
    await expect(ctx.auth!.assignRoles('u_1', [])).resolves.toBeUndefined();
  });
});

describe('plugin-rbac role bridge — removal from protected accounts', () => {
  it('refuses to remove a role from a protected account', async () => {
    const { ctx, prisma } = createHarness({
      userRow: { id: 'u_1', roles: [{ administratorLevel: true }], personalRole: null },
    });
    await expect(ctx.auth!.removeRoles('u_1', ['r_1'])).rejects.toThrow(/protected account/);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('removes a non-protected role from a non-protected account with sync', async () => {
    const { ctx, prisma } = createHarness();
    await expect(ctx.auth!.removeRoles('u_1', ['r_1'])).resolves.toBeUndefined();
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'u_1' },
      data: { roles: { disconnect: [{ id: 'r_1' }] } },
    });
    expect(syncUserAdminRoleColumn).toHaveBeenCalledWith('u_1');
  });

  it('still refuses protected roles on removal even for non-protected accounts', async () => {
    const { ctx, prisma } = createHarness({
      roles: [memberRole({ administratorLevel: true })],
    });
    await expect(ctx.auth!.removeRoles('u_1', ['r_1'])).rejects.toThrow(/protected/);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });
});

describe('plugin-rbac role bridge — role lists exclude personal roles', () => {
  it('listRoles queries out personal Direct-access roles', async () => {
    const { ctx, prisma } = createHarness();
    await expect(ctx.auth!.listRoles()).resolves.toEqual([
      expect.objectContaining({ id: 'r_1', name: 'Member' }),
    ]);
    expect(prisma.role.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { personalForUserId: null } }),
    );
  });

  it('listUserRoles filters the personal role out of the returned list', async () => {
    const { ctx } = createHarness({
      userRow: {
        id: 'u_1',
        roles: [
          { id: 'r_1', name: 'Member', description: null, personalForUserId: null },
          { id: 'r_2', name: 'Direct', description: null, personalForUserId: 'u_1' },
        ],
      },
    });
    await expect(ctx.auth!.listUserRoles('u_1')).resolves.toEqual([
      { id: 'r_1', name: 'Member', description: null },
    ]);
  });
});
