import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import Fastify, { type FastifyRequest } from 'fastify';
import type { WebSocketGateway } from '../websocket/gateway.js';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { serverRoutes } from '../routes/servers.js';
import { OWNER_SERVER_PERMISSIONS } from '../lib/server-lifecycle.js';
import { storeCloneProvenance } from '../services/server-clone.js';
import {
  generatePermanentSftpToken,
  generateSftpToken,
  validateSftpToken,
} from '../services/sftp-token-manager.js';

let locationId: string;
let nodeId: string;
let templateId: string;
let ownerId: string;
let clonerId: string;
let detailUserId: string;
let oldOwnerId: string;
let newOwnerId: string;
let sourceServerId: string;
let targetServerId: string;
let transferServerId: string;
let currentUserId = '';
let nextPort = 27000;

const roleIds: string[] = [];
const userIds: string[] = [];
const serverIds: string[] = [];

async function createUser(name: string, permissions: string[]): Promise<string> {
  const role = await prisma.role.create({
    data: { name: `share-regression-${name}-${nanoid(8)}`, permissions },
  });
  roleIds.push(role.id);
  const user = await prisma.user.create({
    data: {
      email: `${name}-${nanoid(8)}@example.com`,
      username: `${name}${nanoid(4)}`,
      name,
      emailVerified: true,
      roles: { connect: { id: role.id } },
    },
  });
  userIds.push(user.id);
  return user.id;
}

async function createServer(owner: string): Promise<string> {
  const port = nextPort++;
  const server = await prisma.server.create({
    data: {
      uuid: `share-regression-${nanoid(12)}`,
      name: `share-regression-${nanoid(6)}`,
      templateId,
      nodeId,
      locationId,
      ownerId: owner,
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      allocatedDiskMb: 1024,
      primaryPort: port,
      portBindings: { [port]: port },
      networkMode: 'bridge',
      environment: {},
      status: 'stopped',
    },
  });
  serverIds.push(server.id);
  return server.id;
}

async function setShare(serverId: string, userId: string, permissions: string[]) {
  await prisma.serverAccess.upsert({
    where: { userId_serverId: { userId, serverId } },
    create: { userId, serverId, permissions },
    update: { permissions },
  });
}

async function clearShare(serverId: string, userId: string) {
  await prisma.serverAccess.deleteMany({ where: { serverId, userId } });
}

function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: FastifyRequest) => {
    const user = await prisma.user.findUnique({
      where: { id: currentUserId },
      select: {
        email: true,
        username: true,
        roles: { select: { permissions: true } },
      },
    });
    request.user = {
      userId: currentUserId,
      email: user?.email ?? 'share-regression@example.com',
      username: user?.username ?? 'share-regression',
      permissions: user?.roles.flatMap((role) => role.permissions) ?? [],
    };
  });
  app.decorate('wsGateway', {
    pushToAdminSubscribers: () => {},
    pushToGlobalSubscribers: () => {},
    routeToClients: async () => {},
    sendToAgent: async () => true,
    requestFromAgent: async () => ({ success: true }),
    relayBackupStream: async () => {},
    invalidateServerAccess: () => {},
  } as unknown as WebSocketGateway);
  app.decorate('webhookService', {
    serverCreated: async () => {},
    serverDeleted: async () => {},
    serverCloned: async () => {},
  });
  app.decorate('fileTunnel', { createTunnel: async () => ({ tunnelId: 'test' }) });
  app.register(serverRoutes, { prefix: '/api/servers' });
  return app;
}

beforeAll(async () => {
  ownerId = await createUser('owner', ['*']);
  clonerId = await createUser('cloner', ['server.clone']);
  detailUserId = await createUser('detail', []);
  oldOwnerId = await createUser('old-owner', []);
  newOwnerId = await createUser('new-owner', []);

  const location = await prisma.location.create({
    data: { name: `share-regression-location-${nanoid(6)}` },
  });
  locationId = location.id;
  const node = await prisma.node.create({
    data: {
      name: `share-regression-node-${nanoid(6)}`,
      locationId,
      hostname: 'share-regression.example.com',
      publicAddress: '10.0.0.8',
      secret: `secret-${nanoid(16)}`,
      maxMemoryMb: 1_000_000,
      maxCpuCores: 1024,
      hostCpuSet: '0-63',
      isOnline: true,
    },
  });
  nodeId = node.id;
  const template = await prisma.serverTemplate.create({
    data: {
      name: `share-regression-template-${nanoid(6)}`,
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

  sourceServerId = await createServer(ownerId);
  targetServerId = await createServer(ownerId);
  transferServerId = await createServer(oldOwnerId);
});

afterEach(() => {
  currentUserId = '';
});

afterAll(async () => {
  await prisma.auditLog.deleteMany({ where: { resourceId: { in: serverIds } } }).catch(() => {});
  await prisma.server.deleteMany({ where: { id: { in: serverIds } } }).catch(() => {});
  await prisma.node.deleteMany({ where: { id: nodeId } }).catch(() => {});
  await prisma.serverTemplate.deleteMany({ where: { id: templateId } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  await prisma.role.deleteMany({ where: { id: { in: roleIds } } }).catch(() => {});
  await prisma.location.deleteMany({ where: { id: locationId } }).catch(() => {});
});

describe('server detail authorization', () => {
  it('denies a file.read-only share and allows a server.read share', async () => {
    await setShare(sourceServerId, detailUserId, ['file.read']);
    try {
      currentUserId = detailUserId;
      let app = buildApp();
      const denied = await app.inject({ method: 'GET', url: `/api/servers/${sourceServerId}` });
      expect(denied.statusCode).toBe(403);
      await app.close();

      await setShare(sourceServerId, detailUserId, ['server.read']);
      app = buildApp();
      const allowed = await app.inject({ method: 'GET', url: `/api/servers/${sourceServerId}` });
      expect(allowed.statusCode).toBe(200);
      expect(JSON.parse(allowed.body).data.effectivePermissions).toContain('server.read');
      await app.close();
    } finally {
      await clearShare(sourceServerId, detailUserId);
    }
  });

  it('does not treat an unrelated server role grant as detail read access', async () => {
    currentUserId = clonerId;
    const app = buildApp();
    const response = await app.inject({ method: 'GET', url: `/api/servers/${sourceServerId}` });
    expect(response.statusCode).toBe(403);
    await app.close();
  });
});

describe('clone share authorization', () => {
  it('denies a file.read-only source share to a global clone holder', async () => {
    await setShare(sourceServerId, clonerId, ['file.read']);
    try {
      currentUserId = clonerId;
      const app = buildApp();
      const response = await app.inject({
        method: 'POST',
        url: `/api/servers/${sourceServerId}/clone/preflight`,
        payload: { mode: 'configuration', targetNodeId: nodeId },
      });
      expect(response.statusCode).toBe(403);
      await app.close();
    } finally {
      await clearShare(sourceServerId, clonerId);
    }
  });

  it('denies retry when the target share is read-only', async () => {
    await setShare(sourceServerId, clonerId, ['server.read', 'server.clone']);
    await setShare(targetServerId, clonerId, ['file.read']);
    await storeCloneProvenance(targetServerId, {
      sourceId: sourceServerId,
      targetNodeId: nodeId,
      mode: 'full',
    });
    try {
      currentUserId = clonerId;
      const app = buildApp();
      const response = await app.inject({
        method: 'POST',
        url: `/api/servers/${sourceServerId}/clone/${targetServerId}/retry`,
      });
      expect(response.statusCode).toBe(403);
      await app.close();
    } finally {
      await clearShare(sourceServerId, clonerId);
      await clearShare(targetServerId, clonerId);
    }
  });
});

describe('deliberate share writers', () => {
  it('rejects panel permissions and attributes valid direct shares', async () => {
    currentUserId = ownerId;
    const app = buildApp();
    const denied = await app.inject({
      method: 'POST',
      url: `/api/servers/${sourceServerId}/access`,
      payload: { targetUserId: detailUserId, permissions: ['admin.write'] },
    });
    expect(denied.statusCode).toBe(400);

    const allowed = await app.inject({
      method: 'POST',
      url: `/api/servers/${sourceServerId}/access`,
      payload: { targetUserId: detailUserId, permissions: ['file.read'] },
    });
    expect(allowed.statusCode).toBe(200);
    await app.close();

    const share = await prisma.serverAccess.findUnique({
      where: { userId_serverId: { userId: detailUserId, serverId: sourceServerId } },
    });
    expect(share?.grantedById).toBe(ownerId);
    expect(share?.systemOwnerGrant).toBe(false);
    await clearShare(sourceServerId, detailUserId);
  });

  it('rejects panel permissions on invites', async () => {
    currentUserId = ownerId;
    const app = buildApp();
    const response = await app.inject({
      method: 'POST',
      url: `/api/servers/${sourceServerId}/invites`,
      payload: {
        email: `invalid-share-${nanoid(8)}@example.com`,
        permissions: ['admin.read'],
      },
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });
});

describe('ownership transfer cleanup', () => {
  it('removes the previous owner row, SFTP tokens, and their server access', async () => {
    await setShare(transferServerId, oldOwnerId, [...OWNER_SERVER_PERMISSIONS]);
    const ephemeralToken = generateSftpToken(oldOwnerId, transferServerId).token;
    await generatePermanentSftpToken(oldOwnerId, transferServerId);
    expect(validateSftpToken(ephemeralToken, transferServerId)?.userId).toBe(oldOwnerId);
    currentUserId = oldOwnerId;
    let app = buildApp();
    const transferred = await app.inject({
      method: 'POST',
      url: `/api/servers/${transferServerId}/transfer-ownership`,
      payload: { newOwnerId },
    });
    expect(transferred.statusCode).toBe(200);
    await app.close();

    expect(
      await prisma.serverAccess.findUnique({
        where: { userId_serverId: { userId: oldOwnerId, serverId: transferServerId } },
      }),
    ).toBeNull();
    expect(
      await prisma.serverAccess.findUnique({
        where: { userId_serverId: { userId: newOwnerId, serverId: transferServerId } },
      }),
    ).toBeNull();
    expect(validateSftpToken(ephemeralToken, transferServerId)).toBeNull();
    expect(
      await prisma.sftpPermanentToken.findUnique({
        where: { userId_serverId: { userId: oldOwnerId, serverId: transferServerId } },
      }),
    ).toBeNull();
    expect(
      (await prisma.server.findUnique({ where: { id: transferServerId } }))?.ownerId,
    ).toBe(newOwnerId);

    currentUserId = oldOwnerId;
    app = buildApp();
    const formerOwner = await app.inject({ method: 'GET', url: `/api/servers/${transferServerId}` });
    expect(formerOwner.statusCode).toBe(404);
    expect(formerOwner.json().code).toBe('SERVER_NOT_FOUND');
    await app.close();

    currentUserId = newOwnerId;
    app = buildApp();
    const currentOwner = await app.inject({ method: 'GET', url: `/api/servers/${transferServerId}` });
    expect(currentOwner.statusCode).toBe(200);
    await app.close();
  });

  it('does not leave a full-access row for the loser of a concurrent transfer', async () => {
    const recipientA = await createUser('recipient-a', []);
    const recipientB = await createUser('recipient-b', []);
    const serverId = await createServer(oldOwnerId);
    currentUserId = oldOwnerId;
    const app = buildApp();

    const responses = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/servers/${serverId}/transfer-ownership`,
        payload: { newOwnerId: recipientA },
      }),
      app.inject({
        method: 'POST',
        url: `/api/servers/${serverId}/transfer-ownership`,
        payload: { newOwnerId: recipientB },
      }),
    ]);
    await app.close();

    expect(responses.filter((response) => response.statusCode === 200)).toHaveLength(1);
    expect([403, 409]).toContain(
      responses.find((response) => response.statusCode !== 200)?.statusCode,
    );

    const finalOwnerId = (await prisma.server.findUnique({ where: { id: serverId } }))?.ownerId;
    expect([recipientA, recipientB]).toContain(finalOwnerId);
    const losingOwnerId = finalOwnerId === recipientA ? recipientB : recipientA;
    expect(
      await prisma.serverAccess.findUnique({
        where: { userId_serverId: { userId: losingOwnerId, serverId } },
      }),
    ).toBeNull();
    expect(
      await prisma.serverAccess.count({
        where: { serverId, userId: { in: [recipientA, recipientB] } },
      }),
    ).toBe(0);
  });
});
