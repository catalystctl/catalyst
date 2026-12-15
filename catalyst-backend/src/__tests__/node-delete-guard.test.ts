import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify from 'fastify';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { nodeRoutes } from '../routes/nodes.js';

/**
 * Regression for audit finding 1: deleting a node must never cascade-delete
 * the servers hosted on it. The route refuses while any server row exists
 * (stopped included) and the FK is ON DELETE RESTRICT as a second line of
 * defence for races and direct DB deletes.
 */
let roleId = '';
let userId = '';
let locationId = '';
let nodeId = '';
let templateId = '';
let serverId = '';

function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: any) => {
    request.user = { userId, email: 'nd@t.com', username: 'nd', permissions: ['*'] };
  });
  app.decorate('wsGateway', {
    pushToAdminSubscribers: () => {},
    pushToGlobalSubscribers: () => {},
    sendToAgent: async () => true,
    closeAgentConnections: () => {},
    failPendingRequestsForNodePublic: () => {},
  } as any);
  return app;
}

beforeAll(async () => {
  const role = await prisma.role.create({
    data: { name: `test-node-del-role-${nanoid(8)}`, permissions: ['*'] },
  });
  roleId = role.id;
  const user = await prisma.user.create({
    data: {
      email: `node-del-${nanoid(6)}@t.com`,
      username: `nd_${nanoid(4)}`,
      name: 'nd',
      emailVerified: true,
      roles: { connect: { id: roleId } },
    },
  });
  userId = user.id;
  const loc = await prisma.location.create({ data: { name: `node-del-loc-${nanoid(8)}` } });
  locationId = loc.id;
  const node = await prisma.node.create({
    data: {
      name: `node-del-node-${nanoid(8)}`,
      locationId,
      hostname: 'nd.example.com',
      publicAddress: '10.0.0.21',
      secret: `s-${nanoid(16)}`,
      maxMemoryMb: 8192,
      maxCpuCores: 4,
    },
  });
  nodeId = node.id;
  const template = await prisma.serverTemplate.create({
    data: {
      name: `node-del-tpl-${nanoid(8)}`,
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
  const server = await prisma.server.create({
    data: {
      uuid: `node-del-${nanoid(12)}`,
      name: `node-del-srv-${nanoid(8)}`,
      templateId,
      nodeId,
      locationId,
      ownerId: userId,
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      primaryPort: 25590,
      status: 'stopped',
    },
  });
  serverId = server.id;
});

afterAll(async () => {
  if (serverId) await prisma.server.delete({ where: { id: serverId } }).catch(() => {});
  if (nodeId) await prisma.node.delete({ where: { id: nodeId } }).catch(() => {});
  if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
  if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {});
  if (roleId) await prisma.role.delete({ where: { id: roleId } }).catch(() => {});
});

describe('DELETE /api/nodes/:nodeId', () => {
  it('refuses to delete a node that still hosts a stopped server and keeps server rows', async () => {
    const app = buildApp();
    await app.register(nodeRoutes, { prefix: '/api/nodes' });
    const res = await app.inject({ method: 'DELETE', url: `/api/nodes/${nodeId}` });
    await app.close();

    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('NODE_HAS_SERVERS');

    const node = await prisma.node.findUnique({ where: { id: nodeId } });
    const server = await prisma.server.findUnique({ where: { id: serverId } });
    expect(node).not.toBeNull();
    expect(server).not.toBeNull();
  });

  it('refuses the raw FK delete (ON DELETE RESTRICT) even outside the route', async () => {
    await expect(prisma.node.delete({ where: { id: nodeId } })).rejects.toMatchObject({
      code: 'P2003',
    });
    expect(await prisma.server.findUnique({ where: { id: serverId } })).not.toBeNull();
  });

  it('deletes the node once its servers are gone', async () => {
    await prisma.server.delete({ where: { id: serverId } });
    serverId = '';
    const app = buildApp();
    await app.register(nodeRoutes, { prefix: '/api/nodes' });
    const res = await app.inject({ method: 'DELETE', url: `/api/nodes/${nodeId}` });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(await prisma.node.findUnique({ where: { id: nodeId } })).toBeNull();
    nodeId = '';
  });
});
