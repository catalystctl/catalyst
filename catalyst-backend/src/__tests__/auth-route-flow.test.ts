/**
 * Route-level auth flow coverage: register → email verification → login →
 * authenticated session → logout; forgot-password token → reset → existing
 * sessions revoked; registration gate, banned users and lockout.
 *
 * Mounts the real authRoutes plugin and the Better Auth catch-all proxy
 * against the worker test database. Mail delivery is stubbed so the links
 * Better Auth generates (verification/reset tokens) can be driven end to end.
 */
import 'dotenv/config';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { getAuth, initAuth } from '../auth.js';
import { authRoutes } from '../routes/auth.js';
import { createAuthenticate } from '../middleware/authenticate.js';
import { invalidateConfig } from '../lib/config-cache.js';
import { invalidateAuthSessionCache } from '../lib/auth-session-cache.js';
import { createApiKey } from '../services/api-key-service.js';

const mocks = vi.hoisted(() => ({
  sentEmails: [] as Array<{ to: string; subject: string; html: string; text?: string }>,
}));

vi.mock('../services/mailer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/mailer.js')>();
  return {
    ...actual,
    sendEmail: vi.fn(async (payload: { to: string; subject: string; html: string; text?: string }) => {
      mocks.sentEmails.push(payload);
    }),
  };
});

const PASSWORD = 'InitialPass123!';
const NEW_PASSWORD = 'ResetPass456!';
let app: FastifyInstance;
let originalSecurityRow: Record<string, unknown> | null = null;
let previousDisableRateLimit: string | undefined;
const createdUserIds: string[] = [];
const createdRoleIds: string[] = [];

function buildApp(): FastifyInstance {
  const instance = Fastify({ logger: false });

  instance.decorate(
    'authenticate',
    createAuthenticate({
      logger: { warn: () => {}, error: () => {}, info: () => {}, debug: () => {} } as never,
    }),
  );
  instance.decorate('wsGateway', {
    pushToAdminSubscribers: () => {},
    pushToGlobalSubscribers: () => {},
    routeToClients: async () => {},
  } as never);

  instance.register(authRoutes, { prefix: '/api/auth' });

  // Minimal Better Auth catch-all mirroring src/server.ts for the endpoints
  // handled by Better Auth itself (sign-out, verify-email, reset-password, ...).
  instance.route({
    method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    url: '/api/auth/*',
    handler: async (request, reply) => {
      const url = new URL(request.url, `http://${request.headers.host ?? 'localhost:3000'}`);
      const headers = new Headers();
      for (const [key, value] of Object.entries(request.headers)) {
        if (Array.isArray(value)) value.forEach((item) => headers.append(key, item));
        else if (value !== undefined) headers.set(key, String(value));
      }
      let body: string | undefined;
      if (!['GET', 'HEAD'].includes(request.method) && request.body !== null && request.body !== undefined) {
        body = typeof request.body === 'string' ? request.body : JSON.stringify(request.body);
      }
      const response = await getAuth().handler(
        new Request(url.toString(), {
          method: request.method,
          headers,
          ...(body ? { body } : {}),
        }),
      );
      reply.status(response.status);
      const setCookies: string[] = [];
      const rawCookies = (response.headers as { getSetCookie?: () => string[] }).getSetCookie?.()
        ?? (response.headers.get('set-cookie') ? [response.headers.get('set-cookie') as string] : []);
      setCookies.push(...rawCookies);
      response.headers.forEach((value, key) => {
        if (key.toLowerCase() !== 'set-cookie') reply.header(key, value);
      });
      if (setCookies.length > 0) reply.header('set-cookie', setCookies);
      if (url.pathname === '/api/auth/sign-out') invalidateAuthSessionCache();
      const text = await response.text();
      return text ? reply.send(text) : reply.send();
    },
  });

  return instance;
}

async function setSecurity(patch: Record<string, unknown>): Promise<void> {
  await prisma.systemSetting.upsert({
    where: { id: 'security' },
    create: { id: 'security', ...patch },
    update: patch,
  });
  await invalidateConfig('security');
}

function cookieHeader(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers['set-cookie'];
  const cookies = Array.isArray(raw) ? raw : raw ? [String(raw)] : [];
  const session = cookies.find((cookie) => cookie.startsWith('better-auth.session_token='));
  if (!session) throw new Error(`no session cookie in response: ${JSON.stringify(cookies)}`);
  return session.split(';')[0];
}

function uniqueUser(label: string): { email: string; username: string } {
  const id = nanoid(8).toLowerCase();
  return { email: `auth-flow-${label}-${id}@example.com`, username: `auth${label}${id}` };
}

async function register(email: string, username: string): Promise<{ status: number; body: Record<string, any> }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, username, password: PASSWORD },
  });
  const body = res.json() as Record<string, any>;
  if (res.statusCode === 200 && body.data?.userId) createdUserIds.push(body.data.userId);
  return { status: res.statusCode, body };
}

async function verifyUserViaEmail(email: string): Promise<void> {
  const before = mocks.sentEmails.length;
  const sent = await app.inject({
    method: 'POST',
    url: '/api/auth/send-verification-email',
    payload: { email },
  });
  expect(sent.statusCode, sent.body).toBe(200);
  const emailMessage = mocks.sentEmails.slice(before).find((m) => m.to === email);
  expect(emailMessage, 'verification email was not sent').toBeTruthy();
  const match = /verify-email\?token=([^"'&\s<>]+)/.exec(`${emailMessage!.html}\n${emailMessage!.text ?? ''}`);
  expect(match, 'verification link missing a token').toBeTruthy();
  const token = decodeURIComponent(match![1]);
  const verify = await app.inject({
    method: 'GET',
    url: `/api/auth/verify-email?token=${encodeURIComponent(token)}`,
  });
  expect(verify.statusCode, verify.body).toBe(200);
  const user = await prisma.user.findFirst({ where: { email } });
  expect(user?.emailVerified).toBe(true);
}

async function login(email: string, password: string) {
  return app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password },
    remoteAddress: '198.51.100.10',
  });
}

beforeAll(async () => {
  // Better Auth's in-process HTTP limiter is orthogonal to the DB lockout
  // tested below; disable it so repeated fixture logins are deterministic.
  previousDisableRateLimit = process.env.DISABLE_RATE_LIMIT;
  process.env.DISABLE_RATE_LIMIT = 'true';
  initAuth();
  originalSecurityRow = (await prisma.systemSetting.findUnique({ where: { id: 'security' } })) as Record<string, unknown> | null;
  await setSecurity({ registrationEnabled: true, requireEmailVerification: true });
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  await app?.close().catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
  await prisma.role.deleteMany({ where: { id: { in: createdRoleIds } } });
  await prisma.verification.deleteMany({ where: { value: { in: createdUserIds } } });
  await prisma.authLockout.deleteMany({ where: { email: { contains: 'auth-flow-' } } }).catch(() => {});
  if (originalSecurityRow) {
    const { id: _id, createdAt: _c, updatedAt: _u, ...rest } = originalSecurityRow;
    await prisma.systemSetting.update({ where: { id: 'security' }, data: rest });
  } else {
    await prisma.systemSetting.deleteMany({ where: { id: 'security' } });
  }
  await invalidateConfig('security');
  if (previousDisableRateLimit === undefined) delete process.env.DISABLE_RATE_LIMIT;
  else process.env.DISABLE_RATE_LIMIT = previousDisableRateLimit;
});

describe('auth route flows', () => {
  it('registers, gates login on verification, verifies, logs in, reads session and logs out', async () => {
    const { email, username } = uniqueUser('register');

    const registered = await register(email, username);
    expect(registered.status, JSON.stringify(registered.body)).toBe(200);
    expect(registered.body.success).toBe(true);
    expect(registered.body.data.email).toBe(email);

    const blocked = await login(email, PASSWORD);
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json()).toMatchObject({ code: 'EMAIL_VERIFICATION_REQUIRED' });

    await verifyUserViaEmail(email);

    const loggedIn = await login(email, PASSWORD);
    expect(loggedIn.statusCode, loggedIn.body).toBe(200);
    expect(loggedIn.json()).toMatchObject({ success: true, data: { email } });
    const cookie = cookieHeader(loggedIn);

    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(me.statusCode, me.body).toBe(200);
    expect(me.json().data.email).toBe(email);

    const anonymous = await app.inject({ method: 'GET', url: '/api/auth/me' });
    expect(anonymous.statusCode).toBe(401);

    const logout = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-out',
      headers: { cookie },
      payload: {},
    });
    expect(logout.statusCode, logout.body).toBe(200);

    const afterLogout = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(afterLogout.statusCode).toBe(401);
  });

  it('issues a reset token, resets the password and revokes old sessions', async () => {
    const { email, username } = uniqueUser('reset');
    expect((await register(email, username)).status).toBe(200);
    await verifyUserViaEmail(email);

    const loggedIn = await login(email, PASSWORD);
    expect(loggedIn.statusCode, loggedIn.body).toBe(200);
    const oldCookie = cookieHeader(loggedIn);

    // A valid session survives before the reset.
    const meBefore = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: oldCookie } });
    expect(meBefore.statusCode, meBefore.body).toBe(200);

    const before = mocks.sentEmails.length;
    const forgot = await app.inject({
      method: 'POST',
      url: '/api/auth/forgot-password',
      payload: { email },
    });
    expect(forgot.statusCode, forgot.body).toBe(200);
    expect(forgot.json()).toMatchObject({ success: true });
    const mail = mocks.sentEmails.slice(before).find((m) => m.to === email);
    expect(mail, 'reset email was not sent').toBeTruthy();
    const match = /reset-password\/([A-Za-z0-9_-]+)/.exec(`${mail!.html}\n${mail!.text ?? ''}`);
    expect(match, 'reset link missing a token').toBeTruthy();
    const token = match![1];

    const validate = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password/validate',
      payload: { token },
    });
    expect(validate.statusCode, validate.body).toBe(200);
    expect(validate.json()).toMatchObject({ valid: true });

    const invalidToken = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password/validate',
      payload: { token: 'definitely-not-a-valid-token' },
    });
    expect(invalidToken.statusCode).toBe(200);
    expect(invalidToken.json()).toMatchObject({ valid: false });

    const reset = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      payload: { token, newPassword: NEW_PASSWORD },
    });
    expect(reset.statusCode, reset.body).toBe(200);

    // Old sessions are revoked by the password reset.
    const meAfter = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: oldCookie } });
    expect(meAfter.statusCode).toBe(401);

    expect((await login(email, PASSWORD)).statusCode).toBe(401);
    const newLogin = await login(email, NEW_PASSWORD);
    expect(newLogin.statusCode, newLogin.body).toBe(200);
  });

  it('rejects registration when open registration is disabled', async () => {
    await setSecurity({ registrationEnabled: false });
    try {
      const { email, username } = uniqueUser('disabled');
      const res = await register(email, username);
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ code: 'REGISTRATION_DISABLED' });
    } finally {
      await setSecurity({ registrationEnabled: true });
    }
  });

  it('rejects banned accounts and locks out repeated failed logins', async () => {
    const banned = uniqueUser('banned');
    expect((await register(banned.email, banned.username)).status).toBe(200);
    await verifyUserViaEmail(banned.email);
    const bannedUser = await prisma.user.findFirst({ where: { email: banned.email } });
    await prisma.user.update({ where: { id: bannedUser!.id }, data: { banned: true } });
    const bannedLogin = await login(banned.email, PASSWORD);
    expect(bannedLogin.statusCode).toBe(403);
    expect(bannedLogin.json()).toMatchObject({ code: 'ACCOUNT_BANNED' });

    const locked = uniqueUser('lockout');
    expect((await register(locked.email, locked.username)).status).toBe(200);
    await verifyUserViaEmail(locked.email);
    const lockedUser = await prisma.user.findFirst({ where: { email: locked.email } });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const wrong = await login(locked.email, 'WrongPassword123!');
      expect(wrong.statusCode, `attempt ${attempt + 1}: ${wrong.body}`).toBe(401);
    }
    const afterLock = await prisma.user.findUnique({ where: { id: lockedUser!.id } });
    expect(afterLock?.lockedUntil).not.toBeNull();

    const blocked = await login(locked.email, PASSWORD);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('projects RBAC and Direct access through login and me with API-key cache isolation', async () => {
    const { email, username } = uniqueUser('rbac');
    const registered = await register(email, username);
    expect(registered.status).toBe(200);
    expect(registered.body.data.permissions).toEqual([]);
    await verifyUserViaEmail(email);

    const user = await prisma.user.findFirst({ where: { email } });
    expect(user).toBeTruthy();
    const role = await prisma.role.create({
      data: {
        name: `auth-flow-rbac-${nanoid(8)}`,
        permissions: [],
        users: { connect: { id: user!.id } },
        grants: {
          create: [
            { scope: 'panel', permissions: ['settings.read'] },
            { scope: 'node_servers', permissions: ['file.read'] },
          ],
        },
      },
    });
    createdRoleIds.push(role.id);
    await prisma.role.create({
      data: {
        name: `auth-flow-direct-${nanoid(8)}`,
        permissions: [],
        personalForUserId: user!.id,
        grants: { create: [{ scope: 'panel', permissions: ['user.read'] }] },
      },
    });

    const loggedIn = await login(email, PASSWORD);
    expect(loggedIn.statusCode, loggedIn.body).toBe(200);
    const loginPermissions = loggedIn.json().data.permissions as string[];
    expect(loginPermissions).toEqual(expect.arrayContaining(['settings.read', 'user.read', 'file.read']));
    expect(loginPermissions).not.toContain('admin.write');
    expect(loginPermissions).not.toContain('*');
    const cookie = cookieHeader(loggedIn);

    const sessionMe = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(sessionMe.statusCode, sessionMe.body).toBe(200);
    expect(sessionMe.json().data.permissions).toEqual(expect.arrayContaining(['settings.read', 'user.read', 'file.read']));

    const key = await createApiKey({
      userId: user!.id,
      name: 'auth-flow-scoped-key',
      allPermissions: false,
      permissions: ['settings.read'],
      rateLimitEnabled: false,
    });
    const keyMe = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${key.key}` },
    });
    expect(keyMe.statusCode, keyMe.body).toBe(200);
    expect(keyMe.json().data.permissions).toEqual(['settings.read']);

    const sessionMeAfterKey = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(sessionMeAfterKey.statusCode, sessionMeAfterKey.body).toBe(200);
    expect(sessionMeAfterKey.json().data.permissions).toEqual(
      expect.arrayContaining(['settings.read', 'user.read', 'file.read']),
    );
  });
});
