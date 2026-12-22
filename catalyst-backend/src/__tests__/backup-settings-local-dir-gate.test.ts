/**
 * DB-backed tests for the PATCH /servers/:id/backup-settings gate on
 * `backupLocalDir`. Changing or clearing the per-server backup directory is a
 * storage-destination change, so it rides the same admin/node-manage privilege
 * gate as S3/SFTP credential changes: a subuser holding only backup.read +
 * backup.create must get 403, the owner and admins succeed, and an unchanged
 * re-send must not 403 (same principle as the secret-mask re-send).
 *
 * Actors are built exactly as the product resolves them: real DB users whose
 * compiled principal comes from RoleGrant rows and ServerAccess shares, read
 * back through resolveRequestPrincipal — never from the request.user
 * permissions array the test harness injects.
 */
import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify from 'fastify';
import { prisma } from '../db.js';
import { serverRoutes } from '../routes/servers.js';
import type { WebSocketGateway } from '../websocket/gateway.js';
import { nanoid } from 'nanoid';
import {
  NODE_PERMISSIONS,
  PANEL_PERMISSIONS,
  SERVER_PERMISSIONS,
} from '../lib/rbac/vocabulary.js';

let ownerUserId: string;
let limitedUserId: string;
let adminUserId: string;
let nodeManagerUserId: string;
let legacyAdminUserId: string;
let ownerRoleId: string;
let limitedRoleId: string;
let adminRoleId: string;
let nodeManagerRoleId: string;
let legacyAdminRoleId: string;
let locationId: string;
let nodeId: string;
let templateId: string;
let serverId: string;

type TestActor = 'limited' | 'owner' | 'admin' | 'nodeManager' | 'legacyAdmin';

function buildApp(actor: TestActor) {
  const app = Fastify({ logger: false });
  const userId =
    actor === 'owner' ? ownerUserId
    : actor === 'admin' ? adminUserId
    : actor === 'nodeManager' ? nodeManagerUserId
    : actor === 'legacyAdmin' ? legacyAdminUserId
    : limitedUserId;
  app.decorate('authenticate', async (request) => {
    request.user = {
      userId,
      email: `${actor}@example.com`,
      username: actor,
      permissions: [],
    };
  });
  app.decorate('wsGateway', {
    pushToAdminSubscribers: () => {},
    pushToGlobalSubscribers: () => {},
    sendToAgent: async () => true,
    requestFromAgent: async () => ({ success: true }),
    relayBackupStream: async () => {},
    routeToClients: async () => {},
  } as unknown as WebSocketGateway);
  app.decorate('webhookService', {
    serverCreated: async () => {},
    serverDeleted: async () => {},
  });
  app.decorate('fileTunnel', {
    createTunnel: async () => ({ tunnelId: 'test-tunnel' }),
  });
  app.register(serverRoutes, { prefix: '/api/servers' });
  return app;
}

beforeAll(async () => {
  const ownerRole = await prisma.role.create({
    data: { name: `test-bld-owner-${nanoid(8)}`, permissions: ['*'] },
  });
  ownerRoleId = ownerRole.id;
  const limitedRole = await prisma.role.create({
    data: { name: `test-bld-limited-${nanoid(8)}`, permissions: [] },
  });
  limitedRoleId = limitedRole.id;
  const adminRole = await prisma.role.create({
    data: { name: `test-bld-admin-${nanoid(8)}`, permissions: ['*'] },
  });
  adminRoleId = adminRole.id;
  const nodeManagerRole = await prisma.role.create({
    data: { name: `test-bld-nodemgr-${nanoid(8)}`, permissions: [] },
  });
  nodeManagerRoleId = nodeManagerRole.id;
  // Legacy admin: NOT a superuser. Compiles to hasLegacyWriteAdminSet via
  // explicit RoleGrant rows covering every panel/node/server permission —
  // the same authority 'admin.write' expands to, without using '*'.
  const legacyAdminRole = await prisma.role.create({
    data: { name: `test-bld-legacyadmin-${nanoid(8)}`, permissions: [] },
  });
  legacyAdminRoleId = legacyAdminRole.id;

  const owner = await prisma.user.create({
    data: {
      email: `bld-owner-${nanoid(8)}@example.com`,
      username: `bldowner${nanoid(4)}`,
      name: 'BLD Owner',
      emailVerified: true,
      roles: { connect: { id: ownerRoleId } },
    },
  });
  ownerUserId = owner.id;

  const limited = await prisma.user.create({
    data: {
      email: `bld-limited-${nanoid(8)}@example.com`,
      username: `bldltd${nanoid(4)}`,
      name: 'BLD Limited',
      emailVerified: true,
      roles: { connect: { id: limitedRoleId } },
    },
  });
  limitedUserId = limited.id;

  const admin = await prisma.user.create({
    data: {
      email: `bld-admin-${nanoid(8)}@example.com`,
      username: `bldadmin${nanoid(4)}`,
      name: 'BLD Admin',
      emailVerified: true,
      roles: { connect: { id: adminRoleId } },
    },
  });
  adminUserId = admin.id;

  const nodeManager = await prisma.user.create({
    data: {
      email: `bld-nodemgr-${nanoid(8)}@example.com`,
      username: `bldnm${nanoid(4)}`,
      name: 'BLD NodeManager',
      emailVerified: true,
      roles: { connect: { id: nodeManagerRoleId } },
    },
  });
  nodeManagerUserId = nodeManager.id;

  const legacyAdmin = await prisma.user.create({
    data: {
      email: `bld-legacyadmin-${nanoid(8)}@example.com`,
      username: `bldla${nanoid(4)}`,
      name: 'BLD LegacyAdmin',
      emailVerified: true,
      roles: { connect: { id: legacyAdminRoleId } },
    },
  });
  legacyAdminUserId = legacyAdmin.id;

  const location = await prisma.location.create({
    data: { name: `test-bld-loc-${nanoid(8)}` },
  });
  locationId = location.id;

  const node = await prisma.node.create({
    data: {
      name: `test-bld-node-${nanoid(8)}`,
      locationId,
      hostname: 'bld.example.com',
      publicAddress: '10.0.0.5',
      secret: `secret-${nanoid(16)}`,
      maxMemoryMb: 8192,
      maxCpuCores: 4,
      serverDataDir: '/var/lib/catalyst/servers',
    },
  });
  nodeId = node.id;

  const template = await prisma.serverTemplate.create({
    data: {
      name: `test-bld-template-${nanoid(8)}`,
      author: 'Test',
      version: '1.0.0',
      image: 'alpine:latest',
      startup: 'echo hello',
      stopCommand: 'stop',
      supportedPorts: [],
      variables: [],
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
    },
  });
  templateId = template.id;

  const server = await prisma.server.create({
    data: {
      uuid: `test-bld-${nanoid(12)}`,
      name: `test-bld-server-${nanoid(8)}`,
      templateId,
      nodeId,
      locationId,
      ownerId: ownerUserId,
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      primaryPort: 25565,
      backupStorageMode: 'local',
      backupLocalDir: '/mnt/backup/initial',
    },
  });
  serverId = server.id;

  // The limited user holds backup.read + backup.create on this server — enough
  // to pass the route's ensureServerAccess("backup.create") gate, but not
  // enough to change the storage destination.
  await prisma.serverAccess.create({
    data: {
      serverId,
      userId: limitedUserId,
      permissions: ['backup.read', 'backup.create'],
    },
  });

  // The node manager holds node.update on THIS node (RoleGrant scope=node)
  // and backup.create on THIS server (ServerAccess share). Together these
  // satisfy the route's userNodeManage branch:
  //   nodeAllows(user, 'node.update', nodeId) && serverAllows(user, 'backup.create', target)
  await prisma.roleGrant.create({
    data: {
      roleId: nodeManagerRoleId,
      scope: 'node',
      nodeId,
      permissions: ['node.update'],
    },
  });
  await prisma.serverAccess.create({
    data: {
      serverId,
      userId: nodeManagerUserId,
      permissions: ['backup.create'],
    },
  });

  // The legacy admin holds every panel permission, every node permission as an
  // all-node grant, and every server permission as an all-server grant — via
  // explicit RoleGrant rows, not '*'. hasLegacyWriteAdminSet(compiled) is true
  // while compiled.superuser is false.
  await prisma.roleGrant.create({
    data: {
      roleId: legacyAdminRoleId,
      scope: 'panel',
      permissions: [...PANEL_PERMISSIONS],
    },
  });
  await prisma.roleGrant.create({
    data: {
      roleId: legacyAdminRoleId,
      scope: 'node',
      nodeId: null,
      permissions: [...NODE_PERMISSIONS],
    },
  });
  await prisma.roleGrant.create({
    data: {
      roleId: legacyAdminRoleId,
      scope: 'node_servers',
      nodeId: null,
      permissions: [...SERVER_PERMISSIONS],
    },
  });
});

afterAll(async () => {
  if (serverId) {
    await prisma.serverAccess.deleteMany({ where: { serverId } }).catch(() => {});
    await prisma.server.delete({ where: { id: serverId } }).catch(() => {});
  }
  if (nodeId) {
    await prisma.roleGrant.deleteMany({ where: { nodeId } }).catch(() => {});
  }
  for (const rid of [ownerRoleId, limitedRoleId, adminRoleId, nodeManagerRoleId, legacyAdminRoleId]) {
    if (rid) await prisma.roleGrant.deleteMany({ where: { roleId: rid } }).catch(() => {});
  }
  if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  if (nodeId) await prisma.node.delete({ where: { id: nodeId } }).catch(() => {});
  for (const uid of [limitedUserId, adminUserId, ownerUserId, nodeManagerUserId, legacyAdminUserId]) {
    if (uid) await prisma.user.delete({ where: { id: uid } }).catch(() => {});
  }
  for (const rid of [ownerRoleId, limitedRoleId, adminRoleId, nodeManagerRoleId, legacyAdminRoleId]) {
    if (rid) await prisma.role.delete({ where: { id: rid } }).catch(() => {});
  }
  if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
});

async function getStoredBackupLocalDir(): Promise<string | null> {
  const row = await prisma.server.findUnique({
    where: { id: serverId },
    select: { backupLocalDir: true },
  });
  return row?.backupLocalDir ?? null;
}

describe('PATCH /api/servers/:id/backup-settings — backupLocalDir gate', () => {
  it('403s a backup.create-only non-owner who tries to change backupLocalDir, row unchanged', async () => {
    const before = await getStoredBackupLocalDir();
    const app = buildApp('limited');
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/servers/${serverId}/backup-settings`,
      payload: { backupLocalDir: '/mnt/attacker-controlled' },
    });
    await app.close();

    expect(res.statusCode).toBe(403);
    expect(await getStoredBackupLocalDir()).toBe(before);
  });

  it('403s a backup.create-only non-owner who tries to clear backupLocalDir, row unchanged', async () => {
    const before = await getStoredBackupLocalDir();
    const app = buildApp('limited');
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/servers/${serverId}/backup-settings`,
      payload: { backupLocalDir: null },
    });
    await app.close();

    expect(res.statusCode).toBe(403);
    expect(await getStoredBackupLocalDir()).toBe(before);
  });

  it('lets the owner change backupLocalDir', async () => {
    const app = buildApp('owner');
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/servers/${serverId}/backup-settings`,
      payload: { backupLocalDir: '/mnt/backup/owner-set' },
    });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(await getStoredBackupLocalDir()).toBe('/mnt/backup/owner-set');
  });

  it('lets an admin change backupLocalDir', async () => {
    const app = buildApp('admin');
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/servers/${serverId}/backup-settings`,
      payload: { backupLocalDir: '/mnt/backup/admin-set' },
    });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(await getStoredBackupLocalDir()).toBe('/mnt/backup/admin-set');
  });

  it('lets a non-owner with node.update on the node AND backup.create on the server change backupLocalDir', async () => {
    // The userNodeManage branch: nodeAllows(user, 'node.update', nodeId) &&
    // serverAllows(user, 'backup.create', target). Both grants are scoped to
    // this specific node/server — no global or superuser authority involved.
    const app = buildApp('nodeManager');
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/servers/${serverId}/backup-settings`,
      payload: { backupLocalDir: '/mnt/backup/nodemgr-set' },
    });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(await getStoredBackupLocalDir()).toBe('/mnt/backup/nodemgr-set');
  });

  it('lets a non-superuser legacy admin (hasLegacyWriteAdminSet, not *) change backupLocalDir', async () => {
    // The legacy admin's compiled principal satisfies hasLegacyWriteAdminSet
    // through explicit panel+node+server permission coverage, not superuser.
    const app = buildApp('legacyAdmin');
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/servers/${serverId}/backup-settings`,
      payload: { backupLocalDir: '/mnt/backup/legacyadmin-set' },
    });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(await getStoredBackupLocalDir()).toBe('/mnt/backup/legacyadmin-set');
  });

  it('lets the owner clear backupLocalDir with null → stored value null', async () => {
    // Set a known value first so the clear is a real change.
    const setupApp = buildApp('owner');
    await setupApp.inject({
      method: 'PATCH',
      url: `/api/servers/${serverId}/backup-settings`,
      payload: { backupLocalDir: '/mnt/backup/to-clear-null' },
    });
    await setupApp.close();
    expect(await getStoredBackupLocalDir()).toBe('/mnt/backup/to-clear-null');

    const app = buildApp('owner');
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/servers/${serverId}/backup-settings`,
      payload: { backupLocalDir: null },
    });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(await getStoredBackupLocalDir()).toBeNull();
  });

  it('lets the owner clear backupLocalDir with "" → stored value null', async () => {
    const setupApp = buildApp('owner');
    await setupApp.inject({
      method: 'PATCH',
      url: `/api/servers/${serverId}/backup-settings`,
      payload: { backupLocalDir: '/mnt/backup/to-clear-empty' },
    });
    await setupApp.close();
    expect(await getStoredBackupLocalDir()).toBe('/mnt/backup/to-clear-empty');

    const app = buildApp('owner');
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/servers/${serverId}/backup-settings`,
      payload: { backupLocalDir: '' },
    });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(await getStoredBackupLocalDir()).toBeNull();
  });

  it('does NOT 403 an unchanged re-send by the backup.create-only user', async () => {
    // Set a known value as owner first.
    const ownerApp = buildApp('owner');
    await ownerApp.inject({
      method: 'PATCH',
      url: `/api/servers/${serverId}/backup-settings`,
      payload: { backupLocalDir: '/mnt/backup/resend' },
    });
    await ownerApp.close();
    expect(await getStoredBackupLocalDir()).toBe('/mnt/backup/resend');

    // The limited user re-sends the exact same value — this is not a
    // credential/destination change, so it must not hit the admin gate.
    const app = buildApp('limited');
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/servers/${serverId}/backup-settings`,
      payload: { backupLocalDir: '/mnt/backup/resend' },
    });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(await getStoredBackupLocalDir()).toBe('/mnt/backup/resend');
  });

  it('rejects an invalid path with 400 BACKUP_LOCAL_DIR_INVALID and params.reason', async () => {
    const app = buildApp('owner');
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/servers/${serverId}/backup-settings`,
      payload: { backupLocalDir: '/etc/backups' },
    });
    await app.close();

    expect(res.statusCode).toBe(400);
    const body = res.json() as { code?: string; params?: { reason?: string } };
    expect(body.code).toBe('BACKUP_LOCAL_DIR_INVALID');
    expect(body.params?.reason).toBe('system_directory');
  });

  it('rejects a relative path with 400 and reason not_absolute', async () => {
    const app = buildApp('owner');
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/servers/${serverId}/backup-settings`,
      payload: { backupLocalDir: 'relative/path' },
    });
    await app.close();

    expect(res.statusCode).toBe(400);
    const body = res.json() as { code?: string; params?: { reason?: string } };
    expect(body.code).toBe('BACKUP_LOCAL_DIR_INVALID');
    expect(body.params?.reason).toBe('not_absolute');
  });
});
