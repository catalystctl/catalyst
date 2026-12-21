/**
 * Admin passkey-wipe / SSO-unlink routes must push user-scoped global events
 * (passkeys_changed / sso_accounts_changed) carrying the TARGET user's id —
 * not the acting admin's — and only after the mutation succeeds.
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
let adminRoleId = '';
const userIds: string[] = [];

function buildApp(): FastifyInstance {
  const instance = Fastify({ logger: false });
  instance.decorate('authenticate', async (request: { user?: Record<string, unknown> }) => {
    request.user = {
      userId: currentUser.userId,
      email: 'admin-sse@example.com',
      username: 'admin-sse',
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

async function createUser(label: string): Promise<string> {
  const user = await prisma.user.create({
    data: {
      email: `admin-sse-${label}-${nanoid(8)}@example.com`,
      username: `adminsse${label}${nanoid(6)}`,
      name: label,
      emailVerified: true,
    },
  });
  userIds.push(user.id);
  return user.id;
}

beforeAll(async () => {
  adminId = await createUser('admin');
  const adminRole = await prisma.role.create({
    data: { name: `admin-sse-role-${nanoid(8)}`, permissions: ['*'] },
  });
  adminRoleId = adminRole.id;
  await prisma.user.update({
    where: { id: adminId },
    data: { roles: { connect: { id: adminRoleId } } },
  });
  currentUser = { userId: adminId, permissions: ['*'] };
  app = buildApp();
  await app.ready();
});

beforeEach(() => {
  globalPushes.length = 0;
  adminPushes.length = 0;
});

afterAll(async () => {
  if (app) await app.close();
  if (userIds.length) {
    await prisma.auditLog.deleteMany({ where: { resourceId: { in: userIds } } }).catch(() => {});
    await prisma.passkey.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.account.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  }
  if (adminRoleId) await prisma.role.delete({ where: { id: adminRoleId } }).catch(() => {});
});

describe('admin user security SSE emissions', () => {
  it('wiping a target user passkeys emits passkeys_changed for the TARGET user', async () => {
    const targetId = await createUser('passkeytarget');
    for (let i = 0; i < 2; i += 1) {
      await prisma.passkey.create({
        data: {
          id: `pk-${nanoid(12)}`,
          name: `Passkey ${i}`,
          publicKey: 'test-public-key',
          userId: targetId,
          credentialID: `cred-${nanoid(12)}`,
          counter: 0,
          deviceType: 'singleDevice',
          backedUp: false,
        },
      });
    }

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/admin/users/${targetId}/passkeys`,
    });
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { wiped: number }).wiped).toBe(2);
    expect(await prisma.passkey.count({ where: { userId: targetId } })).toBe(0);

    const push = globalPushes.find((p) => p.eventType === 'passkeys_changed');
    expect(push, 'expected passkeys_changed global push').toBeTruthy();
    expect(push!.data).toMatchObject({
      type: 'passkeys_changed',
      userId: targetId,
    });
    expect(push!.data.userId).not.toBe(adminId);
    expect(typeof push!.data.timestamp).toBe('number');
  });

  it('wiping passkeys for an unknown user emits nothing', async () => {
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/admin/users/cmissing${nanoid(8)}/passkeys`,
    });
    expect(res.statusCode).toBe(404);
    expect(globalPushes.find((p) => p.eventType === 'passkeys_changed')).toBeUndefined();
  });

  it('unlinking a target user SSO account emits sso_accounts_changed for the TARGET user', async () => {
    const targetId = await createUser('ssotarget');
    await prisma.account.create({
      data: {
        id: `acc-${nanoid(12)}`,
        accountId: targetId,
        providerId: 'credential',
        userId: targetId,
      },
    });
    const ssoAccountId = `acc-${nanoid(12)}`;
    await prisma.account.create({
      data: {
        id: ssoAccountId,
        accountId: `sso-${nanoid(12)}`,
        providerId: 'whmcs',
        userId: targetId,
      },
    });

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/admin/users/${targetId}/accounts/${ssoAccountId}`,
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(await prisma.account.findUnique({ where: { id: ssoAccountId } })).toBeNull();

    const push = globalPushes.find((p) => p.eventType === 'sso_accounts_changed');
    expect(push, 'expected sso_accounts_changed global push').toBeTruthy();
    expect(push!.data).toMatchObject({
      type: 'sso_accounts_changed',
      userId: targetId,
    });
    expect(push!.data.userId).not.toBe(adminId);
  });

  it('refusing to unlink the last auth method emits nothing', async () => {
    const targetId = await createUser('lastauth');
    const ssoAccountId = `acc-${nanoid(12)}`;
    await prisma.account.create({
      data: {
        id: ssoAccountId,
        accountId: `sso-${nanoid(12)}`,
        providerId: 'whmcs',
        userId: targetId,
      },
    });

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/admin/users/${targetId}/accounts/${ssoAccountId}`,
    });
    expect(res.statusCode).toBe(400);
    expect(await prisma.account.findUnique({ where: { id: ssoAccountId } })).not.toBeNull();
    expect(globalPushes.find((p) => p.eventType === 'sso_accounts_changed')).toBeUndefined();
  });
});
