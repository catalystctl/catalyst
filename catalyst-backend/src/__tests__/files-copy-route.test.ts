/**
 * Route tests for POST /api/servers/:serverId/files/copy.
 *
 * Mirrors the rename route contract: file.write gate, path normalization,
 * self-copy rejection, tunnel forwarding ("copy" operation), audit log.
 * Uses the real dev database; all created rows are removed in afterAll.
 */
import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import Fastify, { type FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { prisma } from '../db.js';
import { serverRoutes } from '../routes/servers.js';
import { mapHttpError } from '../lib/http-error.js';
import type { WebSocketGateway } from '../websocket/gateway.js';
import { nanoid } from 'nanoid';

let currentUser: { userId: string; permissions: string[]; apiKeyId?: string } = {
  userId: '',
  permissions: [],
};

let tunnelResult: { success: boolean; error?: string } = { success: true };
let tunnelCalls: unknown[][] = [];

function buildApp() {
  const app = Fastify({ logger: false });
  // Mirror server.ts: schema rejections become VALIDATION_ERROR problems.
  app.setErrorHandler((error, _request, reply) => {
    const mapped = mapHttpError(error);
    void reply.status(mapped.status).send({ code: mapped.code, error: mapped.code, message: mapped.message });
  });
  app.decorate('authenticate', async (request: FastifyRequest) => {
    const base = {
      userId: currentUser.userId,
      email: 'files-copy@example.com',
      username: 'files-copy',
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
  } as unknown as WebSocketGateway);
  app.decorate('webhookService', {
    serverCreated: async () => {},
    serverDeleted: async () => {},
    serverSuspended: async () => {},
    serverUnsuspended: async () => {},
  });
  app.decorate('fileTunnel', {
    createTunnel: async () => ({ tunnelId: 'test-tunnel' }),
    isNodeConnected: () => true,
    queueRequest: async (...args: unknown[]) => {
      tunnelCalls.push(args);
      return tunnelResult;
    },
  });
  app.register(serverRoutes, { prefix: '/api/servers' });
  return app;
}

const roleIds: string[] = [];
const userIds: string[] = [];
const serverIds: string[] = [];
let templateId = '';
let nodeId = '';
let locationId = '';

let ownerId = '';
let readerId = '';
let serverId = '';
let serverUuid = '';

async function makeRole(perms: string[]) {
  const role = await prisma.role.create({
    data: { name: `test-files-copy-${nanoid(8)}`, permissions: perms },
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

beforeAll(async () => {
  const location = await prisma.location.create({
    data: { name: `test-fcopy-loc-${nanoid(8)}` },
  });
  locationId = location.id;
  const node = await prisma.node.create({
    data: {
      name: `test-fcopy-node-${nanoid(8)}`,
      locationId,
      hostname: 'fcopy.example.com',
      publicAddress: '10.0.0.12',
      secret: `secret-${nanoid(16)}`,
      maxMemoryMb: 8192,
      maxCpuCores: 4,
      isOnline: true,
    },
  });
  nodeId = node.id;
  const template = await prisma.serverTemplate.create({
    data: {
      name: `test-fcopy-template-${nanoid(8)}`,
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

  ownerId = await makeUser(undefined, 'fcopy-owner');
  const readerRoleId = await makeRole(['server.read', 'file.read']);
  readerId = await makeUser(readerRoleId, 'fcopy-reader');

  const server = await prisma.server.create({
    data: {
      // validateAndNormalizePath requires a 36-char hex-dash UUID here.
      uuid: randomUUID(),
      name: `fcopy-${nanoid(6)}`,
      templateId,
      nodeId,
      locationId,
      ownerId,
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      primaryPort: 25594,
      status: 'stopped',
    },
  });
  serverId = server.id;
  serverUuid = server.uuid;
  serverIds.push(server.id);

  // Reader can see the server and read files, but holds no file.write.
  await prisma.serverAccess.create({
    data: { serverId, userId: readerId, permissions: ['file.read'] },
  });
});

afterAll(async () => {
  if (serverIds.length) {
    await prisma.auditLog.deleteMany({ where: { resourceId: { in: serverIds } } }).catch(() => {});
    await prisma.serverAccess.deleteMany({ where: { serverId: { in: serverIds } } }).catch(() => {});
    await prisma.roleServerGrant.deleteMany({ where: { serverId: { in: serverIds } } }).catch(() => {});
    await prisma.serverLog.deleteMany({ where: { serverId: { in: serverIds } } }).catch(() => {});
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
  tunnelResult = { success: true };
  tunnelCalls = [];
});

describe('POST /api/servers/:serverId/files/copy', () => {
  it('forwards a "copy" tunnel op with normalized paths and returns 200', async () => {
    const app = buildApp();
    currentUser = { userId: ownerId, permissions: [] };
    const res = await app.inject({
      method: 'POST',
      url: `/api/servers/${serverId}/files/copy`,
      payload: { from: '/dir/../a.txt', to: './b.txt' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true, message: 'Copied successfully' });
    expect(tunnelCalls).toHaveLength(1);
    const [callNodeId, operation, callUuid, fromPath, data] = tunnelCalls[0];
    expect(callNodeId).toBe(nodeId);
    expect(operation).toBe('copy');
    expect(callUuid).toBe(serverUuid);
    expect(fromPath).toBe('/a.txt');
    expect(data).toEqual({ to: '/b.txt' });
    const audit = await prisma.auditLog.findFirst({
      where: { action: 'file.copy', resourceId: serverId },
      orderBy: { timestamp: 'desc' },
    });
    expect(audit).not.toBeNull();
    expect(audit?.details).toMatchObject({ from: '/a.txt', to: '/b.txt' });
    await app.close();
  });

  it('allows a sibling whose name shares the source prefix (/a -> /ab)', async () => {
    const app = buildApp();
    currentUser = { userId: ownerId, permissions: [] };
    const res = await app.inject({
      method: 'POST',
      url: `/api/servers/${serverId}/files/copy`,
      payload: { from: '/a', to: '/ab' },
    });
    expect(res.statusCode).toBe(200);
    expect(tunnelCalls).toHaveLength(1);
    await app.close();
  });

  it('rejects a POST without a body with 400 VALIDATION_ERROR', async () => {
    const app = buildApp();
    currentUser = { userId: ownerId, permissions: [] };
    const res = await app.inject({
      method: 'POST',
      url: `/api/servers/${serverId}/files/copy`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('VALIDATION_ERROR');
    expect(tunnelCalls).toHaveLength(0);
    await app.close();
  });

  it('rejects a missing to path with 400 VALIDATION_ERROR', async () => {
    const app = buildApp();
    currentUser = { userId: ownerId, permissions: [] };
    const res = await app.inject({
      method: 'POST',
      url: `/api/servers/${serverId}/files/copy`,
      payload: { from: '/a.txt' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('VALIDATION_ERROR');
    expect(tunnelCalls).toHaveLength(0);
    await app.close();
  });

  it('rejects a missing from path with 400 VALIDATION_ERROR', async () => {
    const app = buildApp();
    currentUser = { userId: ownerId, permissions: [] };
    const res = await app.inject({
      method: 'POST',
      url: `/api/servers/${serverId}/files/copy`,
      payload: { to: '/b.txt' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('VALIDATION_ERROR');
    await app.close();
  });

  it('rejects a to path that resolves to root with 400 FILE_INVALID_PATH', async () => {
    const app = buildApp();
    currentUser = { userId: ownerId, permissions: [] };
    // ".." segments collapse under the logical root; an escape attempt that
    // collapses to "/" is rejected by the route's root check.
    const res = await app.inject({
      method: 'POST',
      url: `/api/servers/${serverId}/files/copy`,
      payload: { from: '/a.txt', to: '/../../' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('FILE_INVALID_PATH');
    expect(tunnelCalls).toHaveLength(0);
    await app.close();
  });

  it('rejects a null byte in to with 400 FILE_INVALID_PATH', async () => {
    const app = buildApp();
    currentUser = { userId: ownerId, permissions: [] };
    const res = await app.inject({
      method: 'POST',
      url: `/api/servers/${serverId}/files/copy`,
      payload: { from: '/a.txt', to: '/a\0b.txt' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('FILE_INVALID_PATH');
    expect(tunnelCalls).toHaveLength(0);
    await app.close();
  });

  it('rejects copying a path onto itself with 400 VALIDATION_ERROR', async () => {
    const app = buildApp();
    currentUser = { userId: ownerId, permissions: [] };
    const res = await app.inject({
      method: 'POST',
      url: `/api/servers/${serverId}/files/copy`,
      payload: { from: '/a.txt', to: '/a.txt' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('VALIDATION_ERROR');
    expect(tunnelCalls).toHaveLength(0);
    await app.close();
  });

  it('rejects copying a directory into itself with 400 VALIDATION_ERROR', async () => {
    const app = buildApp();
    currentUser = { userId: ownerId, permissions: [] };
    const res = await app.inject({
      method: 'POST',
      url: `/api/servers/${serverId}/files/copy`,
      payload: { from: '/dir', to: '/dir/sub' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('VALIDATION_ERROR');
    expect(tunnelCalls).toHaveLength(0);
    await app.close();
  });

  it('maps an agent success:false to 400 FILE_OPERATION_FAILED', async () => {
    const app = buildApp();
    currentUser = { userId: ownerId, permissions: [] };
    tunnelResult = { success: false, error: 'agent exploded' };
    const res = await app.inject({
      method: 'POST',
      url: `/api/servers/${serverId}/files/copy`,
      payload: { from: '/a.txt', to: '/b.txt' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('FILE_OPERATION_FAILED');
    await app.close();
  });

  it('denies a user without file.write (403)', async () => {
    const app = buildApp();
    currentUser = { userId: readerId, permissions: [] };
    const res = await app.inject({
      method: 'POST',
      url: `/api/servers/${serverId}/files/copy`,
      payload: { from: '/a.txt', to: '/b.txt' },
    });
    expect(res.statusCode).toBe(403);
    expect(tunnelCalls).toHaveLength(0);
    await app.close();
  });
});
