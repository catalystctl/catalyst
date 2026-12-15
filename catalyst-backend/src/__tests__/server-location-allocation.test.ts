import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify from 'fastify';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { serverCoreRoutes } from '../routes/servers/core.js';
import { nodeRoutes } from '../routes/nodes.js';

/**
 * Regression for audit finding 22: Server.locationId was a client-supplied
 * denormalization of Node.locationId. Creation now rejects a mismatched
 * location (and stores the node's), and moving a node to another location
 * moves its servers with it.
 * Regression for finding 8: concurrent server creates serialize on the node
 * advisory lock so two requests cannot overcommit memory.
 */
let roleId = '';
let userId = '';
let locationAId = '';
let locationBId = '';
let nodeId = '';
let templateId = '';
const serverIds: string[] = [];

function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: any) => {
    request.user = {
      userId,
      email: 'loc@t.com',
      username: 'loc',
      permissions: ['*'],
    };
  });
  app.decorate('wsGateway', {
    pushToAdminSubscribers: () => {},
    pushToGlobalSubscribers: () => {},
    routeToClients: async () => {},
    sendToAgent: async () => true,
  } as any);
  app.register(serverCoreRoutes, { prefix: '/api/servers' });
  app.register(nodeRoutes, { prefix: '/api/nodes' });
  return app;
}

beforeAll(async () => {
  const role = await prisma.role.create({
    data: { name: `test-loc-role-${nanoid(8)}`, permissions: ['*'] },
  });
  roleId = role.id;
  const user = await prisma.user.create({
    data: {
      email: `loc-${nanoid(6)}@t.com`,
      username: `lc_${nanoid(4)}`,
      name: 'lc',
      emailVerified: true,
      roles: { connect: { id: roleId } },
    },
  });
  userId = user.id;
  const locA = await prisma.location.create({ data: { name: `loc-a-${nanoid(8)}` } });
  locationAId = locA.id;
  const locB = await prisma.location.create({ data: { name: `loc-b-${nanoid(8)}` } });
  locationBId = locB.id;
  const node = await prisma.node.create({
    data: {
      name: `loc-node-${nanoid(8)}`,
      locationId: locationAId,
      hostname: 'loc.example.com',
      publicAddress: '10.0.0.91',
      secret: `s-${nanoid(16)}`,
      maxMemoryMb: 800,
      maxCpuCores: 8,
      memoryOverallocatePercent: 0,
      cpuOverallocatePercent: 0,
    },
  });
  nodeId = node.id;
  const template = await prisma.serverTemplate.create({
    data: {
      name: `loc-tpl-${nanoid(8)}`,
      author: 'T',
      version: '1.0.0',
      image: 'alpine:latest',
      startup: 'echo hi',
      stopCommand: 'stop',
      supportedPorts: [],
      variables: [],
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
    },
  });
  templateId = template.id;
});

afterAll(async () => {
  await prisma.auditLog
    .deleteMany({ where: { resourceId: { in: serverIds } } })
    .catch(() => {});
  await prisma.server.deleteMany({ where: { id: { in: serverIds } } }).catch(() => {});
  if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  if (nodeId) await prisma.node.delete({ where: { id: nodeId } }).catch(() => {});
  if (locationAId) await prisma.location.delete({ where: { id: locationAId } }).catch(() => {});
  if (locationBId) await prisma.location.delete({ where: { id: locationBId } }).catch(() => {});
  if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {});
  if (roleId) await prisma.role.delete({ where: { id: roleId } }).catch(() => {});
});

function createBody(overrides: Record<string, unknown> = {}) {
  return {
    name: `loc-srv-${nanoid(6)}`,
    templateId,
    nodeId,
    locationId: locationAId,
    allocatedMemoryMb: 512,
    allocatedCpuCores: 1,
    allocatedDiskMb: 1024,
    primaryPort: 25620,
    networkMode: 'bridge',
    environment: {},
    ...overrides,
  };
}

describe('server location derives from its node', () => {
  it('rejects a create whose locationId does not match the node', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/servers',
      payload: createBody({ locationId: locationBId }),
    });
    await app.close();
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('VALIDATION_ERROR');
    expect(await prisma.server.count({ where: { ownerId: userId } })).toBe(0);
  });

  it('moves servers with their node when the node changes location', async () => {
    const app = buildApp();
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/servers',
      payload: createBody({ primaryPort: 25621 }),
    });
    expect(createRes.statusCode, createRes.body).toBe(201);
    const serverId = createRes.json().data.id;
    serverIds.push(serverId);
    expect(createRes.json().data.locationId).toBe(locationAId);

    const moveRes = await app.inject({
      method: 'PUT',
      url: `/api/nodes/${nodeId}`,
      payload: { locationId: locationBId },
    });
    expect(moveRes.statusCode, moveRes.body).toBe(200);
    const moved = await prisma.server.findUniqueOrThrow({ where: { id: serverId } });
    expect(moved.locationId).toBe(locationBId);
    const node = await prisma.node.findUniqueOrThrow({ where: { id: nodeId } });
    expect(node.locationId).toBe(locationBId);
    // Move back so cleanup order is untouched, then remove the created server.
    await prisma.node.update({ where: { id: nodeId }, data: { locationId: locationAId } });
    await prisma.server.update({ where: { id: serverId }, data: { locationId: locationAId } });
    await app.close();
    await prisma.auditLog.deleteMany({ where: { resourceId: serverId } }).catch(() => {});
    await prisma.server.delete({ where: { id: serverId } }).catch(() => {});
    serverIds.splice(serverIds.indexOf(serverId), 1);
  });
});

describe('concurrent server creation does not overcommit the node', () => {
  it('serializes two concurrent creates and lets only one fit the 800MB node', async () => {
    const app = buildApp();
    const [a, b] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/servers',
        payload: createBody({ primaryPort: 25630 }),
      }),
      app.inject({
        method: 'POST',
        url: '/api/servers',
        payload: createBody({ primaryPort: 25631 }),
      }),
    ]);
    await app.close();
    const statuses = [a.statusCode, b.statusCode].sort((x, y) => x - y);
    expect(statuses).toEqual([201, 400]);
    const failed = a.statusCode === 400 ? a : b;
    expect(failed.json().code).toBe('INSUFFICIENT_RESOURCES');
    const created = a.statusCode === 201 ? a : b;
    serverIds.push(created.json().data.id);
    const servers = await prisma.server.findMany({ where: { nodeId } });
    expect(servers).toHaveLength(1);
    await prisma.auditLog.deleteMany({
      where: { resourceId: created.json().data.id },
    }).catch(() => {});
    await prisma.server.delete({ where: { id: created.json().data.id } }).catch(() => {});
    serverIds.splice(serverIds.indexOf(created.json().data.id), 1);
  });
});
