/**
 * Database host CRUD must keep its admin-stream events (database_host_created/
 * _updated/_deleted) but must NOT push them to the global stream: the payload
 * carries host names/ids and no userId/serverId, so every global subscriber
 * (including non-admins) would receive them. GET /api/servers/database-hosts
 * deliberately restricts host visibility to admins; the global push bypassed
 * that. Non-admin pickers refresh via the 60s refetchInterval on
 * qk.databaseHosts() instead.
 */
import 'dotenv/config';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { adminRoutes } from '../routes/admin.js';

const globalPushes: Array<{ eventType: string; data: Record<string, unknown> }> = [];
const adminPushes: Array<{ eventType: string; data: Record<string, unknown> }> = [];

let currentUser: { userId: string; permissions: string[] } = { userId: '', permissions: [] };
let app: FastifyInstance;
let adminId = '';
const createdHostIds: string[] = [];

function buildApp(): FastifyInstance {
  const instance = Fastify({ logger: false });
  instance.decorate('authenticate', async (request: { user?: Record<string, unknown> }) => {
    request.user = {
      userId: currentUser.userId,
      email: 'dbhost-sse@example.com',
      username: 'dbhost-sse',
      permissions: currentUser.permissions,
    };
  });
  instance.decorate('wsGateway', {
    pushToAdminSubscribers: (eventType: string, data: Record<string, unknown>) => {
      adminPushes.push({ eventType, data });
    },
    pushToGlobalSubscribers: async (eventType: string, data: Record<string, unknown>) => {
      globalPushes.push({ eventType, data });
    },
    routeToClients: async () => {},
  } as never);
  instance.register(adminRoutes, { prefix: '/api/admin' });
  return instance;
}

beforeAll(async () => {
  const admin = await prisma.user.create({
    data: {
      email: `dbhost-sse-admin-${nanoid(8)}@example.com`,
      username: `dbhostsse${nanoid(6)}`,
      name: 'DB Host SSE Admin',
      emailVerified: true,
    },
  });
  adminId = admin.id;
  currentUser = { userId: adminId, permissions: ['admin.write'] };
  app = buildApp();
  await app.ready();
});

beforeEach(() => {
  globalPushes.length = 0;
  adminPushes.length = 0;
});

afterAll(async () => {
  if (app) await app.close();
  if (createdHostIds.length) {
    await prisma.databaseHost.deleteMany({ where: { id: { in: createdHostIds } } }).catch(() => {});
    await prisma.auditLog
      .deleteMany({ where: { resource: 'database_host', resourceId: { in: createdHostIds } } })
      .catch(() => {});
  }
  if (adminId) await prisma.user.delete({ where: { id: adminId } }).catch(() => {});
});

describe('database host SSE emissions', () => {
  it('create/update/delete push to the admin stream but NEVER to the global stream', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/admin/database-hosts',
      payload: {
        name: `sse-host-${nanoid(6)}`,
        host: 'db-sse.example.com',
        port: 3306,
        username: 'dbuser',
        password: 'db-secret',
      },
    });
    expect(createRes.statusCode, createRes.body).toBe(201);
    const hostId = (createRes.json() as { data: { id: string } }).data.id;
    createdHostIds.push(hostId);

    // Admin stream still receives the event.
    const createdAdminPush = adminPushes.find((p) => p.eventType === 'database_host_created');
    expect(createdAdminPush, 'expected database_host_created admin push').toBeTruthy();
    expect(createdAdminPush!.data).toMatchObject({
      type: 'database_host_created',
      hostId,
      createdBy: adminId,
    });

    // SECURITY: no global push — non-admins must not learn host names/ids.
    expect(
      globalPushes.filter((p) => p.eventType.startsWith('database_host_')),
      'database_host_created must not be pushed to global subscribers',
    ).toHaveLength(0);

    globalPushes.length = 0;
    adminPushes.length = 0;
    const updateRes = await app.inject({
      method: 'PUT',
      url: `/api/admin/database-hosts/${hostId}`,
      payload: { name: `sse-host-renamed-${nanoid(6)}` },
    });
    expect(updateRes.statusCode, updateRes.body).toBe(200);

    const updatedAdminPush = adminPushes.find((p) => p.eventType === 'database_host_updated');
    expect(updatedAdminPush, 'expected database_host_updated admin push').toBeTruthy();
    expect(updatedAdminPush!.data).toMatchObject({
      type: 'database_host_updated',
      hostId,
      updatedBy: adminId,
    });
    expect(
      globalPushes.filter((p) => p.eventType.startsWith('database_host_')),
      'database_host_updated must not be pushed to global subscribers',
    ).toHaveLength(0);

    globalPushes.length = 0;
    adminPushes.length = 0;
    const deleteRes = await app.inject({
      method: 'DELETE',
      url: `/api/admin/database-hosts/${hostId}`,
    });
    expect(deleteRes.statusCode, deleteRes.body).toBe(200);
    expect(await prisma.databaseHost.findUnique({ where: { id: hostId } })).toBeNull();

    const deletedAdminPush = adminPushes.find((p) => p.eventType === 'database_host_deleted');
    expect(deletedAdminPush, 'expected database_host_deleted admin push').toBeTruthy();
    expect(deletedAdminPush!.data).toMatchObject({
      type: 'database_host_deleted',
      hostId,
      deletedBy: adminId,
    });
    expect(
      globalPushes.filter((p) => p.eventType.startsWith('database_host_')),
      'database_host_deleted must not be pushed to global subscribers',
    ).toHaveLength(0);
  });

  it('does not emit when validation or lookup fails', async () => {
    const shortName = await app.inject({
      method: 'POST',
      url: '/api/admin/database-hosts',
      payload: {
        name: 'ab',
        host: 'db-sse.example.com',
        username: 'dbuser',
        password: 'db-secret',
      },
    });
    expect(shortName.statusCode).toBe(400);

    const missingUpdate = await app.inject({
      method: 'PUT',
      url: `/api/admin/database-hosts/cmissing${nanoid(8)}`,
      payload: { name: 'valid-name' },
    });
    expect(missingUpdate.statusCode).toBe(404);

    expect(
      globalPushes.filter((p) => p.eventType.startsWith('database_host_')),
    ).toHaveLength(0);
  });
});
