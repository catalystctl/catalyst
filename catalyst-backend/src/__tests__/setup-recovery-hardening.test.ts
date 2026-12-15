/**
 * Regression (audit 01-backend-security #6): the setup recovery branch must
 * require the out-of-band SETUP_TOKEN (even when the named account's password
 * is valid), and the "has an administrator" check must use permission bits
 * rather than the literal role name "Administrator".
 */
import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';
import { prisma } from '../db.js';
import { setupRoutes } from '../routes/setup.js';
import { nanoid } from 'nanoid';

const SETUP_TOKEN = 'test-setup-token-0123456789';

function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('wsGateway', {
    pushToAdminSubscribers: () => {},
  } as any);
  app.register(setupRoutes, { prefix: '/api/setup' });
  return app;
}

let plainUserId = '';
let adminRoleId = '';
let adminUserId = '';

const validPayload = (overrides: Record<string, unknown> = {}) => ({
  email: `setup-${nanoid(6)}@example.com`,
  username: `setup${nanoid(5)}`,
  password: 'StrongPassword!123',
  ...overrides,
});

beforeAll(async () => {
  process.env.SETUP_TOKEN = SETUP_TOKEN;
  await prisma.systemSetting.deleteMany({ where: { id: 'setup' } });
  await prisma.user.deleteMany({ where: { email: { startsWith: 'setup-regression-' } } });
  const plain = await prisma.user.create({
    data: {
      email: `setup-regression-${nanoid(8)}@example.com`,
      username: `setupreg${nanoid(6)}`,
      name: 'setup regression user',
      emailVerified: true,
    },
  });
  plainUserId = plain.id;
});
afterAll(async () => {
  delete process.env.SETUP_TOKEN;
  await prisma.systemSetting.deleteMany({ where: { id: 'setup' } }).catch(() => {});
  if (adminUserId) await prisma.user.delete({ where: { id: adminUserId } }).catch(() => {});
  if (plainUserId) await prisma.user.delete({ where: { id: plainUserId } }).catch(() => {});
  if (adminRoleId) await prisma.role.delete({ where: { id: adminRoleId } }).catch(() => {});
});
beforeEach(async () => {
  await prisma.systemSetting.deleteMany({ where: { id: 'setup' } });
});
afterEach(async () => {
  await prisma.systemSetting.deleteMany({ where: { id: 'setup' } });
});

describe('setup partial-recovery hardening', () => {
  it('refuses recovery without the setup token', async () => {
    const app = buildApp();
    const user = await prisma.user.findUnique({ where: { id: plainUserId } });
    const res = await app.inject({
      method: 'POST',
      url: '/api/setup/complete',
      payload: validPayload({ email: user!.email }),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('SETUP_TOKEN_REQUIRED');
    await app.close();
  });

  it('refuses recovery with a wrong setup token', async () => {
    const app = buildApp();
    const user = await prisma.user.findUnique({ where: { id: plainUserId } });
    const res = await app.inject({
      method: 'POST',
      url: '/api/setup/complete',
      payload: validPayload({ email: user!.email, setupToken: 'wrong-token' }),
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('SETUP_TOKEN_INVALID');
    const still = await prisma.user.findUnique({ where: { id: plainUserId } });
    expect(still?.role).not.toBe('administrator');
    await app.close();
  });

  it('accepts the configured token but still requires the existing account', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/setup/complete',
      payload: validPayload({ setupToken: SETUP_TOKEN }),
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('SETUP_OPERATOR_VERIFICATION_FAILED');
    await app.close();
  });

  it('treats a differently named wildcard/admin role as an existing administrator', async () => {
    const role = await prisma.role.create({
      data: { name: `test-setup-panel-admins-${nanoid(8)}`, permissions: ['*'] },
    });
    adminRoleId = role.id;
    const admin = await prisma.user.create({
      data: {
        email: `setup-regression-admin-${nanoid(8)}@example.com`,
        username: `setupregadmin${nanoid(6)}`,
        name: 'renamed admin',
        emailVerified: true,
        roles: { connect: { id: role.id } },
      },
    });
    adminUserId = admin.id;
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/setup/complete',
      payload: validPayload(),
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('SETUP_ALREADY_COMPLETED');
    await app.close();
  });
});
