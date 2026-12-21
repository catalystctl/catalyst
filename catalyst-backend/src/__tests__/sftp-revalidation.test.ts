/**
 * Regression (audit 01-backend-security #8): live SFTP sessions must be
 * revalidated — effective permissions (ServerAccess + role grants), bans,
 * locks and suspension all end the session — and permission updates must
 * revoke existing SFTP tokens, not just deleted rows.
 */
import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify from 'fastify';
import { prisma } from '../db.js';
import { serverInvitesRoutes } from '../routes/servers/invites.js';
import {
  generateSftpToken,
  getSftpTokenInfo,
  invalidateSftpToken,
  revalidateSftpSession,
} from '../services/sftp-token-manager.js';
import { invalidateUserPermissions } from '../lib/permissions-catalog.js';
import { nanoid } from 'nanoid';

let currentUser: { userId: string; permissions: string[] } = { userId: '', permissions: [] };

function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: any) => {
    request.user = {
      userId: currentUser.userId,
      email: 'sftp-reval@example.com',
      username: 'sftp-reval',
      permissions: currentUser.permissions,
    };
  });
  app.decorate('wsGateway', {
    pushToAdminSubscribers: () => {},
    pushToGlobalSubscribers: () => {},
    routeToClients: async () => {},
    invalidateServerAccess: () => {},
  } as any);
  app.register(serverInvitesRoutes, { prefix: '/api/servers' });
  return app;
}

const userIds: string[] = [];
const roleIds: string[] = [];
const serverIds: string[] = [];
let templateId = '';
let nodeId = '';
let locationId = '';
let ownerId = '';
let subuserId = '';
let roleGrantUserId = '';
let roleGrantRoleId = '';
let serverId = '';
let otherServerId = '';

async function makeUser(roleId?: string, name = 'sftp') {
  const user = await prisma.user.create({
    data: {
      email: `${name}-${nanoid(8)}@example.com`,
      username: `${name}${nanoid(6)}`,
      name,
      emailVerified: true,
      ...(roleId ? { roles: { connect: { id: roleId } } } : {}),
    },
  });
  userIds.push(user.id);
  return user.id;
}

async function makeServer(owner: string, port: number) {
  const server = await prisma.server.create({
    data: {
      uuid: `test-sftp-${nanoid(12)}`,
      name: `sftp-${nanoid(6)}`,
      templateId,
      nodeId,
      locationId,
      ownerId: owner,
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      primaryPort: port,
      status: 'stopped',
    },
  });
  serverIds.push(server.id);
  return server.id;
}

beforeAll(async () => {
  const location = await prisma.location.create({ data: { name: `test-sftp-loc-${nanoid(8)}` } });
  locationId = location.id;
  const node = await prisma.node.create({
    data: {
      name: `test-sftp-node-${nanoid(8)}`,
      locationId,
      hostname: 'sftp.example.com',
      publicAddress: '10.0.0.31',
      secret: `secret-${nanoid(16)}`,
      maxMemoryMb: 8192,
      maxCpuCores: 4,
      isOnline: true,
    },
  });
  nodeId = node.id;
  const template = await prisma.serverTemplate.create({
    data: {
      name: `test-sftp-template-${nanoid(8)}`,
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

  ownerId = await makeUser(undefined, 'sftp-owner');
  subuserId = await makeUser(undefined, 'sftp-sub');
  const role = await prisma.role.create({
    data: { name: `test-sftp-role-${nanoid(8)}`, permissions: [] },
  });
  roleIds.push(role.id);
  roleGrantRoleId = role.id;
  roleGrantUserId = await makeUser(roleGrantRoleId, 'sftp-role-grant');

  serverId = await makeServer(ownerId, 25620);
  otherServerId = await makeServer(ownerId, 25621);
});

afterAll(async () => {
  invalidateSftpToken(subuserId, serverId);
  invalidateSftpToken(subuserId, otherServerId);
  invalidateSftpToken(roleGrantUserId, serverId);
  invalidateUserPermissions(subuserId);
  invalidateUserPermissions(roleGrantUserId);
  if (serverIds.length) {
    await prisma.serverAccess.deleteMany({ where: { serverId: { in: serverIds } } }).catch(() => {});
    await prisma.roleServerGrant.deleteMany({ where: { serverId: { in: serverIds } } }).catch(() => {});
    await prisma.server.deleteMany({ where: { id: { in: serverIds } } }).catch(() => {});
  }
  if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  if (nodeId) await prisma.node.delete({ where: { id: nodeId } }).catch(() => {});
  if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
  if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  if (roleIds.length) await prisma.role.deleteMany({ where: { id: { in: roleIds } } }).catch(() => {});
});

describe('SFTP session revalidation', () => {
  it('requires an effective file permission, not just a ServerAccess row', async () => {
    await prisma.serverAccess.upsert({
      where: { userId_serverId: { userId: subuserId, serverId } },
      create: { userId: subuserId, serverId, permissions: ['file.read'] },
      update: { permissions: ['file.read'] },
    });
    generateSftpToken(subuserId, serverId);
    expect(await revalidateSftpSession(subuserId, serverId)).toBe(true);

    // Permission reduced to a non-file grant: row still exists, session must end.
    await prisma.serverAccess.update({
      where: { userId_serverId: { userId: subuserId, serverId } },
      data: { permissions: ['server.read'] },
    });
    expect(await revalidateSftpSession(subuserId, serverId)).toBe(false);
    expect(getSftpTokenInfo(subuserId, serverId)).toBeNull();
  });

  it('honors role-scoped file grants and their revocation', async () => {
    await prisma.roleServerGrant.upsert({
      where: { roleId_serverId: { roleId: roleGrantRoleId, serverId } },
      create: { roleId: roleGrantRoleId, serverId, permissions: ['file.write'] },
      update: { permissions: ['file.write'] },
    });
    invalidateUserPermissions(roleGrantUserId);
    expect(await revalidateSftpSession(roleGrantUserId, serverId)).toBe(true);
    // Server outside the role grant has no file access.
    expect(await revalidateSftpSession(roleGrantUserId, otherServerId)).toBe(false);

    await prisma.roleServerGrant.deleteMany({
      where: { roleId: roleGrantRoleId, serverId },
    });
    invalidateUserPermissions(roleGrantUserId);
    expect(await revalidateSftpSession(roleGrantUserId, serverId)).toBe(false);
  });

  it('honors target-aware RoleGrant file access and expiry without cache staleness', async () => {
    const row = await prisma.roleGrant.create({
      data: {
        roleId: roleGrantRoleId,
        scope: 'server',
        serverId,
        permissions: ['file.write'],
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    expect(await revalidateSftpSession(roleGrantUserId, serverId)).toBe(true);
    expect(await revalidateSftpSession(roleGrantUserId, otherServerId)).toBe(false);

    await prisma.roleGrant.update({
      where: { id: row.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect(await revalidateSftpSession(roleGrantUserId, serverId)).toBe(false);
    await prisma.roleGrant.delete({ where: { id: row.id } }).catch(() => {});
  });

  it('ends the session while the server is suspended', async () => {
    await prisma.server.update({
      where: { id: serverId },
      data: { suspendedAt: new Date(), status: 'suspended' },
    });
    expect(await revalidateSftpSession(ownerId, serverId)).toBe(false);
    await prisma.server.update({
      where: { id: serverId },
      data: { suspendedAt: null, status: 'stopped' },
    });
    expect(await revalidateSftpSession(ownerId, serverId)).toBe(true);
  });

  it('ends the session when the account is locked', async () => {
    await prisma.user.update({
      where: { id: subuserId },
      data: { lockedUntil: new Date(Date.now() + 60_000) },
    });
    expect(await revalidateSftpSession(subuserId, otherServerId)).toBe(false);
    await prisma.user.update({ where: { id: subuserId }, data: { lockedUntil: null } });
  });

  it('revokes existing SFTP tokens when ServerAccess permissions are updated', async () => {
    generateSftpToken(subuserId, serverId);
    expect(getSftpTokenInfo(subuserId, serverId)).not.toBeNull();
    const app = buildApp();
    currentUser = { userId: ownerId, permissions: ['*'] };
    const res = await app.inject({
      method: 'POST',
      url: `/api/servers/${serverId}/access`,
      payload: { targetUserId: subuserId, permissions: ['file.read', 'file.write'] },
    });
    expect(res.statusCode).toBe(200);
    expect(getSftpTokenInfo(subuserId, serverId)).toBeNull();
    await app.close();
  });
});
