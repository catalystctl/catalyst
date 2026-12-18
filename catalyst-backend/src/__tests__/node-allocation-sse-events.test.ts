/**
 * Editing an allocation assigned to a server must emit server_updated on the
 * global stream (plus admin/per-server, mirroring network.ts) so
 * qk.serverAllocations(serverId) refreshes without a manual reload.
 */
import 'dotenv/config';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { nodeRoutes } from '../routes/nodes.js';

const globalPushes: Array<{ eventType: string; data: Record<string, unknown> }> = [];
const adminPushes: Array<{ eventType: string; data: Record<string, unknown> }> = [];
const routed: Array<{ serverId: string; message: Record<string, unknown> }> = [];

let app: FastifyInstance;
let locationId = '';
let nodeId = '';
let templateId = '';
let userId = '';
let roleId = '';
let serverId = '';
let nextPort = 45200;

function buildApp(): FastifyInstance {
  const instance = Fastify({ logger: false });
  instance.decorate('authenticate', async (request: { user?: Record<string, unknown> }) => {
    request.user = {
      userId,
      email: 'alloc-sse@example.com',
      username: 'alloc-sse',
      permissions: ['*'],
    };
  });
  instance.decorate('wsGateway', {
    pushToAdminSubscribers: (eventType: string, data: Record<string, unknown>) => {
      adminPushes.push({ eventType, data });
    },
    pushToGlobalSubscribers: async (eventType: string, data: Record<string, unknown>) => {
      globalPushes.push({ eventType, data });
    },
    routeToClients: async (serverIdArg: string, message: Record<string, unknown>) => {
      routed.push({ serverId: serverIdArg, message });
    },
    sendToAgent: async () => true,
    requestFromAgent: async () => ({ success: true }),
  } as never);
  instance.register(nodeRoutes, { prefix: '/api/nodes' });
  return instance;
}

beforeAll(async () => {
  const location = await prisma.location.create({
    data: { name: `alloc-sse-location-${nanoid(8)}` },
  });
  locationId = location.id;

  const role = await prisma.role.create({
    data: { name: `alloc-sse-role-${nanoid(8)}`, permissions: ['*'] },
  });
  roleId = role.id;

  const user = await prisma.user.create({
    data: {
      email: `alloc-sse-${nanoid(8)}@example.com`,
      username: `allocssse${nanoid(6)}`,
      name: 'Allocation SSE User',
      emailVerified: true,
      roles: { connect: { id: roleId } },
    },
  });
  userId = user.id;

  const node = await prisma.node.create({
    data: {
      name: `alloc-sse-node-${nanoid(8)}`,
      hostname: 'alloc-sse-host',
      publicAddress: '10.20.0.1',
      secret: `alloc-sse-${nanoid(12)}`,
      maxMemoryMb: 8192,
      maxCpuCores: 4,
      locationId,
    },
  });
  nodeId = node.id;

  const template = await prisma.serverTemplate.create({
    data: {
      name: `alloc-sse-template-${nanoid(8)}`,
      author: 'Test',
      version: '1.0.0',
      image: 'alpine:3.19',
      startup: '/bin/sh',
      stopCommand: 'stop',
      sendSignalTo: 'SIGTERM',
      variables: [],
      installScript: '',
      supportedPorts: [],
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
    },
  });
  templateId = template.id;

  const server = await prisma.server.create({
    data: {
      name: `alloc-sse-server-${nanoid(6)}`,
      uuid: `alloc-sse-${nanoid(8)}`,
      templateId,
      nodeId,
      locationId,
      ownerId: userId,
      status: 'stopped',
      primaryPort: nextPort++,
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      networkMode: 'bridge',
    },
  });
  serverId = server.id;

  app = buildApp();
  await app.ready();
});

beforeEach(() => {
  globalPushes.length = 0;
  adminPushes.length = 0;
  routed.length = 0;
});

afterAll(async () => {
  if (app) await app.close();
  await prisma.nodeAllocation.deleteMany({ where: { nodeId } }).catch(() => {});
  if (serverId) await prisma.server.delete({ where: { id: serverId } }).catch(() => {});
  if (nodeId) await prisma.node.delete({ where: { id: nodeId } }).catch(() => {});
  if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {});
  if (roleId) await prisma.role.delete({ where: { id: roleId } }).catch(() => {});
  if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
});

describe('node allocation PATCH SSE emissions', () => {
  it('emits server_updated globally when the allocation belongs to a server', async () => {
    const allocation = await prisma.nodeAllocation.create({
      data: { nodeId, ip: '10.20.0.1', port: nextPort++, serverId },
    });

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/nodes/${nodeId}/allocations/${allocation.id}`,
      payload: { alias: 'primary', notes: 'edited alias' },
    });
    expect(res.statusCode, res.body).toBe(200);

    const push = globalPushes.find(
      (p) => p.eventType === 'server_updated' && p.data.serverId === serverId,
    );
    expect(push, 'expected a global server_updated push').toBeTruthy();
    expect(push!.data).toMatchObject({
      type: 'server_updated',
      serverId,
      nodeId,
      change: 'allocation_updated',
    });

    const adminPush = adminPushes.find(
      (p) => p.eventType === 'server_updated' && p.data.serverId === serverId,
    );
    expect(adminPush).toBeTruthy();
    const routedPush = routed.find(
      (r) => r.serverId === serverId && r.message.type === 'server_updated',
    );
    expect(routedPush).toBeTruthy();
  });

  it('does not emit server_updated when the allocation is unassigned', async () => {
    const allocation = await prisma.nodeAllocation.create({
      data: { nodeId, ip: '10.20.0.1', port: nextPort++ },
    });

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/nodes/${nodeId}/allocations/${allocation.id}`,
      payload: { alias: 'free', notes: 'not assigned' },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(globalPushes.filter((p) => p.eventType === 'server_updated')).toHaveLength(0);
  });
});
