/**
 * Bulk server operations (suspend/unsuspend/delete) write audit rows via
 * prisma.auditLog.createMany. After each createMany they must emit the same
 * SSE fan-out createAuditLog uses, coalesced: one user-scoped
 * audit_log_created global push per distinct userId and one
 * server_activity_changed routeToClients per distinct server id — not one
 * event per row.
 */
import 'dotenv/config';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { bulkServerRoutes } from '../routes/bulk-servers.js';
import { setWsGateway } from '../websocket/gateway.js';
import { apiKeyEditorPrincipal } from '../lib/api-key-rbac.js';

const captures = {
  admin: [] as Array<{ eventType: string; data: Record<string, unknown> }>,
  global: [] as Array<{ eventType: string; data: Record<string, unknown> }>,
  routed: [] as Array<{ serverId: string; message: Record<string, unknown> }>,
};

const testName = `bulk-audit-sse-${nanoid(8)}`;
let app: FastifyInstance;
let userId = '';
let locationId = '';
let nodeId = '';
let templateId = '';
const serverIds: string[] = [];
const usedActions: string[] = [];

function buildApp(): FastifyInstance {
  const instance = Fastify({ logger: false });
  instance.decorate('authenticate', async (request: { user?: Record<string, unknown> }) => {
    request.user = {
      userId,
      email: `${testName}@example.com`,
      username: testName,
      permissions: ['*'],
      rbacPrincipal: apiKeyEditorPrincipal({ userId, permissions: ['*'] }),
    };
  });
  const gatewayMock = {
    pushToAdminSubscribers: (eventType: string, data: Record<string, unknown>) => {
      captures.admin.push({ eventType, data });
    },
    pushToGlobalSubscribers: async (eventType: string, data: Record<string, unknown>) => {
      captures.global.push({ eventType, data });
    },
    routeToClients: async (serverId: string, message: Record<string, unknown>) => {
      captures.routed.push({ serverId, message });
    },
    sendToAgent: async () => true,
  };
  instance.decorate('wsGateway', gatewayMock as never);
  // emitAuditLogSse reads the module-level singleton, not app.wsGateway.
  setWsGateway(gatewayMock as never);
  instance.register(bulkServerRoutes, { prefix: '/api/servers' });
  return instance;
}

beforeAll(async () => {
  const user = await prisma.user.create({
    data: {
      email: `${testName}@example.com`,
      username: `bulkaudit${nanoid(6)}`,
      name: 'Bulk Audit SSE User',
      emailVerified: true,
    },
  });
  userId = user.id;

  const location = await prisma.location.create({
    data: { name: `${testName}-location` },
  });
  locationId = location.id;

  const node = await prisma.node.create({
    data: {
      name: `${testName}-node`,
      locationId,
      hostname: 'bulk-audit-sse.example.com',
      publicAddress: '10.99.0.14',
      secret: `bulk-audit-sse-${nanoid(16)}`,
      maxMemoryMb: 1_000_000,
      maxCpuCores: 1024,
      isOnline: false,
    },
  });
  nodeId = node.id;

  const template = await prisma.serverTemplate.create({
    data: {
      name: `${testName}-template`,
      author: 'Test',
      version: '1.0.0',
      image: 'alpine:latest',
      images: [{ name: 'main', image: 'alpine:latest' }],
      startup: 'echo template',
      stopCommand: 'stop',
      supportedPorts: [25565],
      variables: [],
      allocatedMemoryMb: 1024,
      allocatedCpuCores: 1,
    },
  });
  templateId = template.id;

  app = buildApp();
  await app.ready();
});

beforeEach(() => {
  captures.admin.length = 0;
  captures.global.length = 0;
  captures.routed.length = 0;
});

afterAll(async () => {
  if (app) await app.close();
  setWsGateway(null as never);
  for (const sid of serverIds) {
    await prisma.server.delete({ where: { id: sid } }).catch(() => {});
  }
  if (usedActions.length) {
    await prisma.auditLog.deleteMany({ where: { action: { in: usedActions } } }).catch(() => {});
  }
  if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  if (nodeId) await prisma.node.delete({ where: { id: nodeId } }).catch(() => {});
  if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
  if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {});
});

async function createServer(status: string): Promise<string> {
  const server = await prisma.server.create({
    data: {
      name: `${testName}-server-${nanoid(6)}`,
      uuid: `uuid-${nanoid(12)}`,
      templateId,
      nodeId,
      locationId,
      ownerId: userId,
      status,
      allocatedMemoryMb: 1024,
      allocatedCpuCores: 1,
      allocatedDiskMb: 10240,
      primaryPort: 25700 + serverIds.length,
      networkMode: 'bridge',
      environment: {},
      ...(status === 'suspended' ? { suspendedAt: new Date() } : {}),
    },
  });
  serverIds.push(server.id);
  return server.id;
}

describe('bulk audit SSE emissions', () => {
  it('bulk suspend emits one coalesced audit_log_created and one server_activity_changed per server', async () => {
    const s1 = await createServer('running');
    const s2 = await createServer('running');
    usedActions.push('server.bulk_suspend');

    const res = await app.inject({
      method: 'POST',
      url: '/api/servers/bulk/suspend',
      payload: { serverIds: [s1, s2], stopServer: false },
    });
    expect(res.statusCode, res.body).toBe(200);

    // One coalesced user-scoped global push (not one per row).
    const globalAudit = captures.global.filter((p) => p.eventType === 'audit_log_created');
    expect(globalAudit).toHaveLength(1);
    expect(globalAudit[0].data).toMatchObject({
      type: 'audit_log_created',
      action: 'server.bulk_suspend',
      userId,
      resource: 'server',
    });

    // One server_activity_changed per distinct server id.
    const activityEvents = captures.routed.filter(
      (r) => r.message.type === 'server_activity_changed',
    );
    expect(activityEvents).toHaveLength(2);
    expect(activityEvents.map((r) => r.serverId).sort()).toEqual([s1, s2].sort());

    // Admin stream still gets per-row detail.
    const adminAudit = captures.admin.filter((p) => p.eventType === 'audit_log_created');
    expect(adminAudit.length).toBeGreaterThanOrEqual(2);
  });

  it('bulk unsuspend emits one coalesced audit_log_created and one server_activity_changed per server', async () => {
    const s1 = await createServer('suspended');
    const s2 = await createServer('suspended');
    usedActions.push('server.bulk_unsuspend');

    const res = await app.inject({
      method: 'POST',
      url: '/api/servers/bulk/unsuspend',
      payload: { serverIds: [s1, s2] },
    });
    expect(res.statusCode, res.body).toBe(200);

    const globalAudit = captures.global.filter((p) => p.eventType === 'audit_log_created');
    expect(globalAudit).toHaveLength(1);
    expect(globalAudit[0].data).toMatchObject({
      type: 'audit_log_created',
      action: 'server.bulk_unsuspend',
      userId,
      resource: 'server',
    });

    const activityEvents = captures.routed.filter(
      (r) => r.message.type === 'server_activity_changed',
    );
    expect(activityEvents).toHaveLength(2);
    expect(activityEvents.map((r) => r.serverId).sort()).toEqual([s1, s2].sort());
  });

  it('emits nothing when every server fails', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/servers/bulk/suspend',
      payload: { serverIds: [`cmissing${nanoid(8)}`] },
    });
    expect(res.statusCode, res.body).toBe(200);

    expect(captures.global.filter((p) => p.eventType === 'audit_log_created')).toHaveLength(0);
    expect(
      captures.routed.filter((r) => r.message.type === 'server_activity_changed'),
    ).toHaveLength(0);
  });
});
