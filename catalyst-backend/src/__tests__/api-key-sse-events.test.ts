/**
 * API key create/update/delete must emit user-scoped `api_keys_changed` with
 * the KEY OWNER's id (not the acting admin) and only on success, so the
 * profile API-keys list refreshes without polling.
 */
import 'dotenv/config';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { apiKeyRoutes } from '../routes/api-keys.js';

const globalPushes: Array<{ eventType: string; data: Record<string, unknown> }> = [];

let currentUser: { userId: string; permissions: string[] } = { userId: '', permissions: [] };
let app: FastifyInstance;
let ownerId = '';
let adminId = '';
let plainId = '';
const createdKeyIds: string[] = [];

function buildApp(): FastifyInstance {
  const instance = Fastify({ logger: false });
  instance.decorate('authenticate', async (request: { user?: Record<string, unknown> }) => {
    request.user = {
      userId: currentUser.userId,
      email: 'apikey-sse@example.com',
      username: 'apikey-sse',
      permissions: currentUser.permissions,
    };
  });
  instance.decorate('wsGateway', {
    pushToAdminSubscribers: () => {},
    pushToGlobalSubscribers: async (eventType: string, data: Record<string, unknown>) => {
      globalPushes.push({ eventType, data });
    },
  } as never);
  instance.register(apiKeyRoutes);
  return instance;
}

async function createUser(label: string): Promise<string> {
  const user = await prisma.user.create({
    data: {
      email: `apikey-sse-${label}-${nanoid(8)}@example.com`,
      username: `apikeysse${label}${nanoid(6)}`,
      name: label,
      emailVerified: true,
    },
  });
  return user.id;
}

async function createKeyAsCaller(): Promise<string> {
  currentUser = { userId: ownerId, permissions: ['apikey.write', 'server.read'] };
  const res = await app.inject({
    method: 'POST',
    url: '/api/admin/api-keys',
    payload: { name: `sse-key-${nanoid(6)}`, permissions: ['server.read'] },
  });
  expect(res.statusCode, res.body).toBe(200);
  const id = (res.json() as { data: { id: string } }).data.id;
  createdKeyIds.push(id);
  return id;
}

beforeAll(async () => {
  if (!process.env.API_KEY_SECRET && !process.env.BETTER_AUTH_SECRET) {
    process.env.API_KEY_SECRET = 'test-api-key-secret';
  }
  ownerId = await createUser('owner');
  adminId = await createUser('admin');
  plainId = await createUser('plain');
  app = buildApp();
  await app.ready();
});

beforeEach(() => {
  globalPushes.length = 0;
});

afterAll(async () => {
  if (app) await app.close();
  if (createdKeyIds.length) {
    await prisma.apikey.deleteMany({ where: { id: { in: createdKeyIds } } }).catch(() => {});
    await prisma.auditLog
      .deleteMany({ where: { resource: 'apikey', resourceId: { in: createdKeyIds } } })
      .catch(() => {});
  }
  const ids = [ownerId, adminId, plainId].filter(Boolean);
  if (ids.length) await prisma.user.deleteMany({ where: { id: { in: ids } } }).catch(() => {});
});

describe('API key SSE emissions', () => {
  it('creating a key emits api_keys_changed for the key owner', async () => {
    const keyId = await createKeyAsCaller();
    expect(keyId).toBeTruthy();

    const push = globalPushes.find((p) => p.eventType === 'api_keys_changed');
    expect(push, 'expected api_keys_changed global push').toBeTruthy();
    expect(push!.data).toMatchObject({
      type: 'api_keys_changed',
      userId: ownerId,
    });
    expect(typeof push!.data.timestamp).toBe('number');
  });

  it('updating a key emits api_keys_changed for the key owner, even when an admin acts', async () => {
    const keyId = await createKeyAsCaller();
    globalPushes.length = 0;

    currentUser = { userId: adminId, permissions: ['admin.write'] };
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/admin/api-keys/${keyId}`,
      payload: { name: `renamed-${nanoid(5)}` },
    });
    expect(res.statusCode, res.body).toBe(200);

    const push = globalPushes.find((p) => p.eventType === 'api_keys_changed');
    expect(push, 'expected api_keys_changed global push').toBeTruthy();
    expect(push!.data).toMatchObject({ type: 'api_keys_changed', userId: ownerId });
    expect(push!.data.userId).not.toBe(adminId);
  });

  it('deleting a key emits api_keys_changed for the key owner', async () => {
    const keyId = await createKeyAsCaller();
    globalPushes.length = 0;

    currentUser = { userId: ownerId, permissions: ['apikey.write'] };
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/admin/api-keys/${keyId}`,
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(await prisma.apikey.findUnique({ where: { id: keyId } })).toBeNull();

    const push = globalPushes.find((p) => p.eventType === 'api_keys_changed');
    expect(push, 'expected api_keys_changed global push').toBeTruthy();
    expect(push!.data).toMatchObject({ type: 'api_keys_changed', userId: ownerId });
  });

  it('does not emit on failed create/update/delete requests', async () => {
    currentUser = { userId: plainId, permissions: [] };
    const deniedCreate = await app.inject({
      method: 'POST',
      url: '/api/admin/api-keys',
      payload: { name: `denied-${nanoid(5)}`, permissions: ['server.read'] },
    });
    expect(deniedCreate.statusCode).toBe(403);

    currentUser = { userId: adminId, permissions: ['admin.write'] };
    const missingUpdate = await app.inject({
      method: 'PATCH',
      url: `/api/admin/api-keys/cmissing${nanoid(8)}`,
      payload: { name: 'nope' },
    });
    expect(missingUpdate.statusCode).toBe(404);

    const missingDelete = await app.inject({
      method: 'DELETE',
      url: `/api/admin/api-keys/cmissing${nanoid(8)}`,
    });
    expect(missingDelete.statusCode).toBe(404);

    expect(globalPushes.filter((p) => p.eventType === 'api_keys_changed')).toHaveLength(0);
  });
});
