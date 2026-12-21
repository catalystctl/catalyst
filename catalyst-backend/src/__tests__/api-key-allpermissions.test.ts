/**
 * Regression (audit 01-backend-security #1): a scoped API key must not mint an
 * allPermissions key that resolves to the owner's full permission set, bad
 * permission strings are rejected with 400, and a Zod failure returns 400
 * instead of bubbling up as 500.
 */
import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify from 'fastify';
import { prisma } from '../db.js';
import { apiKeyRoutes } from '../routes/api-keys.js';
import { nanoid } from 'nanoid';
import { config } from '../config.js';

const previousApiKeySecret = config.auth.apiKeySecret;

type ActingUser = {
  userId: string;
  permissions: string[];
  apiKeyId?: string;
};

let currentUser: ActingUser = { userId: '', permissions: [] };

function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: any) => {
    request.user = {
      userId: currentUser.userId,
      email: 'api-key-allperms@example.com',
      username: 'api-key-allperms',
      permissions: currentUser.permissions,
      ...(currentUser.apiKeyId ? { apiKeyId: currentUser.apiKeyId } : {}),
    };
  });
  app.decorate('wsGateway', { pushToAdminSubscribers: () => {} } as any);
  app.register(apiKeyRoutes);
  return app;
}

async function asUser(userId: string, permissions: string[], apiKeyId?: string) {
  currentUser = { userId, permissions, apiKeyId };
}

async function postCreate(payload: any) {
  const app = buildApp();
  const res = await app.inject({ method: 'POST', url: '/api/admin/api-keys', payload });
  await app.close();
  return res;
}

let scopedUserId: string;
let scopedRoleId: string;
let coveringUserId: string;
let coveringRoleId: string;
const createdKeyIds: string[] = [];

beforeAll(async () => {
  config.auth.apiKeySecret = 'test-api-key-secret';
  const scopedRole = await prisma.role.create({
    data: {
      name: `test-allperm-scoped-${nanoid(8)}`,
      permissions: ['apikey.write', 'server.delete'],
    },
  });
  scopedRoleId = scopedRole.id;
  scopedUserId = (
    await prisma.user.create({
      data: {
        email: `allperm-scoped-${nanoid(8)}@example.com`,
        username: `allpermscoped${nanoid(6)}`,
        name: 'allperm scoped',
        emailVerified: true,
        roles: { connect: { id: scopedRoleId } },
      },
    })
  ).id;

  const coveringRole = await prisma.role.create({
    data: {
      name: `test-allperm-covering-${nanoid(8)}`,
      permissions: ['apikey.write', 'apikey.read', 'server.read'],
    },
  });
  coveringRoleId = coveringRole.id;
  coveringUserId = (
    await prisma.user.create({
      data: {
        email: `allperm-covering-${nanoid(8)}@example.com`,
        username: `allpermcover${nanoid(6)}`,
        name: 'allperm covering',
        emailVerified: true,
        roles: { connect: { id: coveringRoleId } },
      },
    })
  ).id;
});

afterAll(async () => {
  config.auth.apiKeySecret = previousApiKeySecret;
  if (createdKeyIds.length > 0) {
    await prisma.apikey.deleteMany({ where: { id: { in: createdKeyIds } } }).catch(() => {});
  }
  await prisma.user
    .deleteMany({ where: { id: { in: [scopedUserId, coveringUserId].filter(Boolean) } } })
    .catch(() => {});
  await prisma.role
    .deleteMany({ where: { id: { in: [scopedRoleId, coveringRoleId].filter(Boolean) } } })
    .catch(() => {});
});

describe('API key creation hardening', () => {
  it('rejects allPermissions=true from a narrowed API key', async () => {
    await asUser(scopedUserId, ['apikey.write'], 'key-narrow-1');
    const res = await postCreate({ name: `escalate-${nanoid(4)}`, allPermissions: true });
    expect(res.statusCode).toBe(403);
    const body = res.json();
    expect(body.code).toBe('PERMISSION_DENIED');
  });

  it('denies allPermissions=true from a non-superuser key even when its scope covers the owner permissions', async () => {
    await asUser(
      coveringUserId,
      ['apikey.write', 'apikey.read', 'server.read'],
      'key-covering-1',
    );
    const res = await postCreate({ name: `cover-${nanoid(4)}`, allPermissions: true });
    expect(res.statusCode).toBe(403);
  });

  it('allows a session user to mint an allPermissions key for themselves', async () => {
    await asUser(coveringUserId, ['apikey.write', 'apikey.read', 'server.read']);
    const res = await postCreate({ name: `session-${nanoid(4)}`, allPermissions: true });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    if (body.data?.id) createdKeyIds.push(body.data.id);
  });

  it('rejects an unknown permission string with 400', async () => {
    await asUser(scopedUserId, ['apikey.write', 'server.read']);
    const res = await postCreate({
      name: `bogus-${nanoid(4)}`,
      permissions: ['not.a.real.permission'],
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 instead of 500 on a malformed create body', async () => {
    await asUser(scopedUserId, ['apikey.write']);
    const res = await postCreate({ permissions: ['server.read'] });
    expect(res.statusCode).toBe(400);
  });
});
