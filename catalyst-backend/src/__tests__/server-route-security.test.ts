/**
 * Regressions for server-route security fixes:
 *  - audit #10: /logs clamps lines to 1..5000 and rejects non-integer input
 *  - audit #11: suspend/unsuspend enforce per-server authorization
 *  - audit #15: clone retry also authorizes the target clone server
 */
import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import Fastify from 'fastify';
import { prisma } from '../db.js';
import { serverRoutes } from '../routes/servers.js';
import { bulkServerRoutes } from '../routes/bulk-servers.js';
import { storeCloneProvenance, clearCloneProvenanceMemory } from '../services/server-clone.js';
import { nanoid } from 'nanoid';

let currentUser: { userId: string; permissions: string[]; apiKeyId?: string } = {
  userId: '',
  permissions: [],
};

function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: any) => {
    const base = {
      userId: currentUser.userId,
      email: 'route-sec@example.com',
      username: 'route-sec',
    };
    if (currentUser.apiKeyId) {
      request.user = { ...base, permissions: currentUser.permissions, apiKeyId: currentUser.apiKeyId };
      return;
    }
    const user = await prisma.user.findUnique({
      where: { id: currentUser.userId },
      select: { roles: { select: { permissions: true } } },
    });
    request.user = {
      ...base,
      permissions: user?.roles.flatMap((role) => role.permissions) ?? [],
    };
  });
  app.decorate('wsGateway', {
    pushToAdminSubscribers: () => {},
    pushToGlobalSubscribers: () => {},
    routeToClients: async () => {},
    sendToAgent: async () => true,
    requestFromAgent: async () => ({ success: true }),
    invalidateServerAccess: () => {},
  } as any);
  app.decorate('webhookService', {
    serverCreated: async () => {},
    serverDeleted: async () => {},
    serverSuspended: async () => {},
    serverUnsuspended: async () => {},
  });
  app.decorate('fileTunnel', {
    createTunnel: async () => ({ tunnelId: 'test-tunnel' }),
  });
  app.register(serverRoutes, { prefix: '/api/servers' });
  app.register(bulkServerRoutes, { prefix: '/api/servers' });
  return app;
}

const roleIds: string[] = [];
const userIds: string[] = [];
const serverIds: string[] = [];
let templateId = '';
let nodeId = '';
let locationId = '';

let ownerId = '';
let subuserId = '';
let scopedGrantUserId = '';
let cloneActorId = '';
let cloneOwnerId = '';
let cloneRoleId = '';
let subuserRoleId = '';
let scopedGrantRoleId = '';

let serverAId = '';
let serverBId = '';
let cloneSourceId = '';
let cloneId = '';

async function makeRole(perms: string[]) {
  const role = await prisma.role.create({
    data: { name: `test-route-sec-${nanoid(8)}`, permissions: perms },
  });
  roleIds.push(role.id);
  return role.id;
}

async function makeUser(roleId: string | undefined, name: string) {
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

async function makeServer(name: string, ownerIdValue: string, port: number) {
  const server = await prisma.server.create({
    data: {
      uuid: `test-rsec-${nanoid(12)}`,
      name: `${name}-${nanoid(6)}`,
      templateId,
      nodeId,
      locationId,
      ownerId: ownerIdValue,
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
  const location = await prisma.location.create({
    data: { name: `test-rsec-loc-${nanoid(8)}` },
  });
  locationId = location.id;
  const node = await prisma.node.create({
    data: {
      name: `test-rsec-node-${nanoid(8)}`,
      locationId,
      hostname: 'rsec.example.com',
      publicAddress: '10.0.0.11',
      secret: `secret-${nanoid(16)}`,
      maxMemoryMb: 8192,
      maxCpuCores: 4,
      isOnline: true,
    },
  });
  nodeId = node.id;
  const template = await prisma.serverTemplate.create({
    data: {
      name: `test-rsec-template-${nanoid(8)}`,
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

  ownerId = await makeUser(undefined, 'owner');
  subuserRoleId = await makeRole(['server.read']);
  subuserId = await makeUser(subuserRoleId, 'subuser');
  scopedGrantRoleId = await makeRole(['server.read']);
  scopedGrantUserId = await makeUser(scopedGrantRoleId, 'scoped');
  cloneRoleId = await makeRole(['server.clone']);
  cloneActorId = await makeUser(cloneRoleId, 'clone-actor');
  cloneOwnerId = await makeUser(undefined, 'clone-owner');

  serverAId = await makeServer('rsec-a', ownerId, 25590);
  serverBId = await makeServer('rsec-b', ownerId, 25591);
  cloneSourceId = await makeServer('rsec-source', cloneActorId, 25592);
  cloneId = await makeServer('rsec-clone', cloneOwnerId, 25593);

  // Subuser: explicit per-server grant of server.suspend on A only.
  await prisma.serverAccess.create({
    data: { serverId: serverAId, userId: subuserId, permissions: ['server.suspend'] },
  });
  // Scoped role grant of server.suspend on A only.
  await prisma.roleServerGrant.create({
    data: { roleId: scopedGrantRoleId, serverId: serverAId, permissions: ['server.suspend'] },
  });
});

afterAll(async () => {
  clearCloneProvenanceMemory();
  if (serverIds.length) {
    await prisma.serverLog.deleteMany({ where: { serverId: { in: serverIds } } }).catch(() => {});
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

afterEach(async () => {
  currentUser = { userId: '', permissions: [] };
});

describe('/logs lines clamp (audit #10)', () => {
  it('clamps lines to 1..5000', async () => {
    const app = buildApp();
    currentUser = { userId: ownerId, permissions: [] };
    const res = await app.inject({
      method: 'GET',
      url: `/api/servers/${serverAId}/logs?lines=1000000000`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.requestedLines).toBe(5000);
    await app.close();
  });

  it('rejects non-integer lines with 400', async () => {
    const app = buildApp();
    currentUser = { userId: ownerId, permissions: [] };
    const res = await app.inject({
      method: 'GET',
      url: `/api/servers/${serverAId}/logs?lines=abc`,
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('clamps 0 and negative lines to 1', async () => {
    const app = buildApp();
    currentUser = { userId: ownerId, permissions: [] };
    for (const value of ['0', '-5']) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/servers/${serverAId}/logs?lines=${value}`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.requestedLines).toBe(1);
    }
    await app.close();
  });
});

describe('suspend/unsuspend per-server authorization (audit #11)', () => {
  it('lets a subuser with a ServerAccess server.suspend grant suspend that server', async () => {
    const app = buildApp();
    currentUser = { userId: subuserId, permissions: [] };
    const res = await app.inject({
      method: 'POST',
      url: `/api/servers/${serverAId}/suspend`,
      payload: { stopServer: false },
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('denies that same subuser suspending a server without a grant', async () => {
    const app = buildApp();
    currentUser = { userId: subuserId, permissions: [] };
    const res = await app.inject({
      method: 'POST',
      url: `/api/servers/${serverBId}/suspend`,
      payload: { stopServer: false },
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('lets that subuser unsuspend the server they may suspend', async () => {
    const app = buildApp();
    currentUser = { userId: subuserId, permissions: [] };
    const res = await app.inject({
      method: 'POST',
      url: `/api/servers/${serverAId}/unsuspend`,
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('honors a server-scoped RoleServerGrant and denies servers outside it', async () => {
    const app = buildApp();
    currentUser = { userId: scopedGrantUserId, permissions: [] };
    const allowed = await app.inject({
      method: 'POST',
      url: `/api/servers/${serverAId}/suspend`,
      payload: { stopServer: false },
    });
    expect(allowed.statusCode).toBe(200);
    const denied = await app.inject({
      method: 'POST',
      url: `/api/servers/${serverBId}/suspend`,
      payload: { stopServer: false },
    });
    expect(denied.statusCode).toBe(403);
    await app.close();
    // Reset serverA state for later tests.
    await prisma.server.update({
      where: { id: serverAId },
      data: { status: 'stopped', suspendedAt: null, suspendedByUserId: null, suspensionReason: null },
    });
  });
});

describe('clone retry target authorization (audit #15)', () => {
  it('refuses retrying a file copy into a clone the caller cannot access', async () => {
    await prisma.server.update({ where: { id: cloneSourceId }, data: { status: 'stopped' } });
    await prisma.server.update({ where: { id: cloneId }, data: { status: 'stopped' } });
    await storeCloneProvenance(cloneId, {
      sourceId: cloneSourceId,
      targetNodeId: nodeId,
      mode: 'full',
    });
    const app = buildApp();
    currentUser = { userId: cloneActorId, permissions: ['server.clone'] };
    const res = await app.inject({
      method: 'POST',
      url: `/api/servers/${cloneSourceId}/clone/${cloneId}/retry`,
      payload: {},
    });
    expect(res.statusCode).toBe(403);
    const clone = await prisma.server.findUnique({ where: { id: cloneId } });
    expect(clone?.status).toBe('stopped');
    await app.close();
  });
});
