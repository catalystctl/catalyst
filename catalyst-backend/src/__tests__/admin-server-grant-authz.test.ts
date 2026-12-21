/**
 * Regression (audit 01-backend-security #4): granting ServerAccess through
 * PUT/POST /api/admin/users' serverIds must require real server authority
 * (owner, admin, or node assignment PAIRED with node.server_manage), must
 * validate the default subuser permission set against the actor's own
 * permissions, and must not let an actor change their own server access.
 */
import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Fastify from 'fastify';
import { prisma } from '../db.js';
import { getAuth, initAuth } from '../auth.js';
import { adminRoutes } from '../routes/admin.js';
import { nanoid } from 'nanoid';

let currentUser: { userId: string; permissions: string[] } = { userId: '', permissions: [] };

function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: any) => {
    request.user = {
      userId: currentUser.userId,
      email: 'admin-grant@example.com',
      username: 'admin-grant',
      permissions: currentUser.permissions,
    };
  });
  app.decorate('wsGateway', {
    pushToAdminSubscribers: () => {},
    pushToGlobalSubscribers: () => {},
    invalidateServerAccess: () => {},
  } as any);
  app.register(adminRoutes, { prefix: '/api/admin' });
  return app;
}

async function createRole(perms: string[]) {
  return prisma.role.create({ data: { name: `test-grant-${nanoid(8)}`, permissions: perms } });
}

async function createUser(roleId?: string, name = 'grant') {
  return prisma.user.create({
    data: {
      email: `${name}-${nanoid(8)}@example.com`,
      username: `${name}${nanoid(6)}`,
      name,
      emailVerified: true,
      ...(roleId ? { roles: { connect: { id: roleId } } } : {}),
    },
  });
}

const roleIds: string[] = [];
const userIds: string[] = [];
const serverIds: string[] = [];
let templateId = '';
let nodeId = '';
let locationId = '';
let serverId = '';
let server2Id = '';
let server3Id = '';

let bareNodeActorId = '';
let ownerPartialActorId = '';
let ownerCompleteActorId = '';
let selfActorId = '';
let createOnlyActorId = '';
let superActorId = '';
let targetUserId = '';
let otherOwnerId = '';

let bareNodeRoleId = '';
let ownerPartialRoleId = '';
let ownerCompleteRoleId = '';
let selfRoleId = '';
let createOnlyRoleId = '';
let superRoleId = '';

beforeAll(async () => {
  const location = await prisma.location.create({
    data: { name: `test-grant-loc-${nanoid(8)}` },
  });
  locationId = location.id;
  const node = await prisma.node.create({
    data: {
      name: `test-grant-node-${nanoid(8)}`,
      locationId,
      hostname: 'grant.example.com',
      publicAddress: '10.0.0.9',
      secret: `secret-${nanoid(16)}`,
      maxMemoryMb: 8192,
      maxCpuCores: 4,
      isOnline: true,
    },
  });
  nodeId = node.id;
  const template = await prisma.serverTemplate.create({
    data: {
      name: `test-grant-template-${nanoid(8)}`,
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

  const otherOwner = await createUser(undefined, 'other-owner');
  otherOwnerId = otherOwner.id;
  userIds.push(otherOwner.id);

  const mkServer = async (port: number, ownerId: string) =>
    (
      await prisma.server.create({
        data: {
          uuid: `test-grant-${nanoid(12)}`,
          name: `test-grant-server-${nanoid(8)}`,
          templateId,
          nodeId,
          locationId,
          ownerId,
          allocatedMemoryMb: 512,
          allocatedCpuCores: 1,
          primaryPort: port,
          status: 'stopped',
        },
      })
    ).id;

  serverId = await mkServer(25580, otherOwnerId);
  server2Id = await mkServer(25581, otherOwnerId);
  server3Id = await mkServer(25582, otherOwnerId);
  serverIds.push(serverId, server2Id, server3Id);

  bareNodeRoleId = (
    await createRole(['user.update'])
  ).id;
  ownerPartialRoleId = (
    await createRole(['user.update', 'server.read', 'server.share'])
  ).id;
  ownerCompleteRoleId = (
    await createRole(['user.update', 'server.read', 'server.start', 'server.stop', 'alert.read'])
  ).id;
  selfRoleId = (
    await createRole(['user.update', 'node.server_manage', 'server.read'])
  ).id;
  createOnlyRoleId = (
    await createRole(['user.create'])
  ).id;
  superRoleId = (
    await createRole(['*'])
  ).id;
  roleIds.push(
    bareNodeRoleId,
    ownerPartialRoleId,
    ownerCompleteRoleId,
    selfRoleId,
    createOnlyRoleId,
    superRoleId,
  );

  bareNodeActorId = (await createUser(bareNodeRoleId, 'bare-node')).id;
  ownerPartialActorId = (await createUser(ownerPartialRoleId, 'partial-owner')).id;
  ownerCompleteActorId = (await createUser(ownerCompleteRoleId, 'complete-owner')).id;
  selfActorId = (await createUser(selfRoleId, 'self-actor')).id;
  createOnlyActorId = (await createUser(createOnlyRoleId, 'create-only')).id;
  superActorId = (await createUser(superRoleId, 'super-actor')).id;
  targetUserId = (await createUser(undefined, 'target-user')).id;
  userIds.push(
    bareNodeActorId,
    ownerPartialActorId,
    ownerCompleteActorId,
    selfActorId,
    createOnlyActorId,
    superActorId,
    targetUserId,
  );

  // Server 2 and 3 are "owned" by actors who also hold user.update.
  await prisma.server.update({ where: { id: server2Id }, data: { ownerId: ownerPartialActorId } });
  await prisma.server.update({ where: { id: server3Id }, data: { ownerId: ownerCompleteActorId } });

  // Bare node assignment for actors without node.server_manage.
  for (const userId of [bareNodeActorId, createOnlyActorId]) {
    await prisma.nodeAssignment.create({
      data: { nodeId, userId, assignedBy: otherOwnerId },
    });
  }
  await prisma.nodeAssignment.create({
    data: { nodeId, userId: selfActorId, assignedBy: otherOwnerId },
  });
});

afterAll(async () => {
  if (serverIds.length) {
    await prisma.serverAccess.deleteMany({ where: { serverId: { in: serverIds } } }).catch(() => {});
    await prisma.server.deleteMany({ where: { id: { in: serverIds } } }).catch(() => {});
  }
  if (nodeId) await prisma.nodeAssignment.deleteMany({ where: { nodeId } }).catch(() => {});
  if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  if (nodeId) await prisma.node.delete({ where: { id: nodeId } }).catch(() => {});
  if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
  if (userIds.length) {
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  }
  if (roleIds.length) {
    await prisma.role.deleteMany({ where: { id: { in: roleIds } } }).catch(() => {});
  }
});

describe('admin user ServerAccess grant authorization', () => {
  it('refuses a bare node assignment without node.server_manage (PUT)', async () => {
    const app = buildApp();
    currentUser = { userId: bareNodeActorId, permissions: ['user.update'] };
    const res = await app.inject({
      method: 'PUT',
      url: `/api/admin/users/${targetUserId}`,
      payload: { serverIds: [serverId] },
    });
    expect(res.statusCode).toBe(403);
    const rows = await prisma.serverAccess.findMany({
      where: { userId: targetUserId, serverId },
    });
    expect(rows).toHaveLength(0);
    await app.close();
  });

  it('refuses a bare node assignment without node.server_manage (POST /users)', async () => {
    const app = buildApp();
    currentUser = { userId: createOnlyActorId, permissions: ['user.create'] };
    const email = `grant-created-${nanoid(8)}@example.com`;
    const username = `grantcreated${nanoid(6)}`;
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/users',
      payload: {
        email,
        username,
        password: 'StrongPassword!123',
        serverIds: [serverId],
      },
    });
    expect(res.statusCode).toBe(403);
    const created = await prisma.user.findFirst({ where: { email } });
    expect(created).toBeNull();
    await app.close();
  });

  it('refuses granting the default subuser permission set a non-owner does not hold', async () => {
    const app = buildApp();
    currentUser = {
      userId: ownerPartialActorId,
      permissions: ['user.update', 'server.read', 'server.share'],
    };
    const res = await app.inject({
      method: 'PUT',
      url: `/api/admin/users/${targetUserId}`,
      payload: { serverIds: [serverId] },
    });
    expect(res.statusCode).toBe(403);
    const rows = await prisma.serverAccess.findMany({
      where: { userId: targetUserId, serverId },
    });
    expect(rows).toHaveLength(0);
    await app.close();
  });

  it('allows a server owner holding the default permissions to grant', async () => {
    const app = buildApp();
    currentUser = {
      userId: ownerCompleteActorId,
      permissions: ['user.update', 'server.read', 'server.start', 'server.stop', 'alert.read'],
    };
    const res = await app.inject({
      method: 'PUT',
      url: `/api/admin/users/${targetUserId}`,
      payload: { serverIds: [server3Id] },
    });
    expect(res.statusCode).toBe(200);
    const row = await prisma.serverAccess.findUnique({
      where: { userId_serverId: { userId: targetUserId, serverId: server3Id } },
    });
    expect(row?.permissions.sort()).toEqual(
      ['server.read', 'server.start', 'server.stop', 'alert.read'].sort(),
    );
    await app.close();
  });

  it('leaves password, profile, roles, and existing shares untouched when share validation fails', async () => {
    const app = buildApp();
    initAuth();
    const authApi = getAuth().api as unknown as { setUserPassword: (args: unknown) => Promise<unknown> };
    const passwordSpy = vi.spyOn(authApi, 'setUserPassword').mockResolvedValue({});
    try {
      const originalUsername = `atomic-before-${nanoid(6)}`;
      await prisma.user.update({
        where: { id: targetUserId },
        data: { username: originalUsername, roles: { set: [{ id: bareNodeRoleId }] } },
      });
      await prisma.account.create({
        data: {
          accountId: `atomic-${nanoid(8)}`,
          providerId: 'credential',
          userId: targetUserId,
          password: 'before-hash',
        },
      });
      await prisma.serverAccess.create({
        data: {
          userId: targetUserId,
          serverId: server2Id,
          permissions: ['server.read'],
          grantedById: superActorId,
          systemOwnerGrant: false,
        },
      });
      const beforeUser = await prisma.user.findUnique({
        where: { id: targetUserId },
        include: { roles: { select: { id: true } } },
      });
      const beforeShares = await prisma.serverAccess.findMany({
        where: { userId: targetUserId },
        orderBy: { serverId: 'asc' },
        select: { serverId: true, permissions: true, grantedById: true, systemOwnerGrant: true },
      });

      currentUser = { userId: superActorId, permissions: ['*'] };
      const res = await app.inject({
        method: 'PUT',
        url: `/api/admin/users/${targetUserId}`,
        payload: {
          password: 'NewStrongPassword!123',
          username: `atomic-after-${nanoid(6)}`,
          roleIds: [ownerCompleteRoleId],
          serverIds: ['missing-server'],
        },
      });
      expect(res.statusCode).toBe(400);
      expect(passwordSpy).not.toHaveBeenCalled();

      const afterUser = await prisma.user.findUnique({
        where: { id: targetUserId },
        include: { roles: { select: { id: true } } },
      });
      const afterAccount = await prisma.account.findFirst({
        where: { userId: targetUserId, providerId: 'credential' },
      });
      const afterShares = await prisma.serverAccess.findMany({
        where: { userId: targetUserId },
        orderBy: { serverId: 'asc' },
        select: { serverId: true, permissions: true, grantedById: true, systemOwnerGrant: true },
      });
      expect(afterUser?.username).toBe(beforeUser?.username);
      expect(afterUser?.roles.map((role) => role.id).sort()).toEqual(beforeUser?.roles.map((role) => role.id).sort());
      expect(afterAccount?.password).toBe('before-hash');
      expect(afterShares).toEqual(beforeShares);
    } finally {
      passwordSpy.mockRestore();
      await app.close();
    }
  });

  it('forbids changing your own serverIds', async () => {
    const app = buildApp();
    currentUser = {
      userId: selfActorId,
      permissions: ['user.update', 'node.server_manage', 'server.read'],
    };
    const res = await app.inject({
      method: 'PUT',
      url: `/api/admin/users/${selfActorId}`,
      payload: { serverIds: [serverId] },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('ADMIN_SELF_MODIFICATION');
    const rows = await prisma.serverAccess.findMany({
      where: { userId: selfActorId, serverId },
    });
    expect(rows).toHaveLength(0);
    await app.close();
  });
});
