/**
 * Auth after-hook SSE event emission: passkey add/delete/update, SSO account
 * unlink, and session revoke/revoke-other/revoke-all must push a user-scoped
 * global event (passkeys_changed / sso_accounts_changed / sessions_changed)
 * carrying the session user's id — and only when the endpoint succeeds.
 *
 * Drives the real Better Auth catch-all (same mount as auth-route-flow) with
 * a mock wsGateway singleton capturing pushToGlobalSubscribers calls.
 * Passkey rows and SSO account rows are seeded directly via Prisma (a full
 * WebAuthn registration ceremony is out of scope for this test); the
 * verify-registration path shares the same matcher branch as
 * delete/update-passkey.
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
import { setWsGateway } from '../websocket/gateway.js';

const mocks = vi.hoisted(() => ({
  sentEmails: [] as Array<{ to: string; subject: string; html: string; text?: string }>,
  globalPushes: [] as Array<{ eventType: string; data: Record<string, unknown> }>,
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
let app: FastifyInstance;
let originalSecurityRow: Record<string, unknown> | null = null;
let previousDisableRateLimit: string | undefined;
const createdUserIds: string[] = [];
const createdPasskeyIds: string[] = [];
const createdAccountIds: string[] = [];

function buildApp(): FastifyInstance {
  const instance = Fastify({ logger: false });

  instance.decorate(
    'authenticate',
    createAuthenticate({
      logger: { warn: () => {}, error: () => {}, info: () => {}, debug: () => {} } as never,
    }),
  );

  instance.register(authRoutes, { prefix: '/api/auth' });

  // Better Auth catch-all — mirrors src/server.ts for endpoints handled by
  // Better Auth itself (revoke-session, unlink-account, passkey/*, ...).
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
  return { email: `sse-auth-${label}-${id}@example.com`, username: `sse${label}${id}` };
}

async function registerAndVerify(email: string, username: string): Promise<string> {
  const reg = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, username, password: PASSWORD },
  });
  expect(reg.statusCode, reg.body).toBe(200);
  const body = reg.json() as Record<string, unknown>;
  const userId = (body.data as Record<string, unknown>)?.userId as string;
  createdUserIds.push(userId);

  // Verify email via the mail stub.
  const before = mocks.sentEmails.length;
  await app.inject({ method: 'POST', url: '/api/auth/send-verification-email', payload: { email } });
  const msg = mocks.sentEmails.slice(before).find((m) => m.to === email);
  const match = /verify-email\?token=([^"'&\s<>]+)/.exec(`${msg!.html}\n${msg!.text ?? ''}`);
  const token = decodeURIComponent(match![1]);
  await app.inject({ method: 'GET', url: `/api/auth/verify-email?token=${encodeURIComponent(token)}` });

  return userId;
}

async function login(email: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: PASSWORD },
    remoteAddress: '198.51.100.10',
  });
  expect(res.statusCode, res.body).toBe(200);
  return cookieHeader(res);
}

/** Seed a passkey row directly (WebAuthn ceremony is out of scope here). */
async function seedPasskey(userId: string): Promise<string> {
  const id = `pk-${nanoid(12)}`;
  await prisma.passkey.create({
    data: {
      id,
      name: 'Test Passkey',
      publicKey: 'test-public-key',
      userId,
      credentialID: `cred-${nanoid(12)}`,
      counter: 0,
      deviceType: 'singleDevice',
      backedUp: false,
    },
  });
  createdPasskeyIds.push(id);
  return id;
}

/** Seed an SSO account row directly. */
async function seedAccount(userId: string): Promise<string> {
  const id = `acc-${nanoid(12)}`;
  await prisma.account.create({
    data: {
      id,
      accountId: `sso-${nanoid(12)}`,
      providerId: 'whmcs',
      userId,
    },
  });
  createdAccountIds.push(id);
  return id;
}

beforeAll(async () => {
  previousDisableRateLimit = process.env.DISABLE_RATE_LIMIT;
  process.env.DISABLE_RATE_LIMIT = 'true';
  initAuth();

  // Capture pushToGlobalSubscribers via the module singleton the auth
  // after-hook reads (getWsGateway).
  setWsGateway({
    pushToGlobalSubscribers: (eventType: string, data: Record<string, unknown>) => {
      mocks.globalPushes.push({ eventType, data });
      return Promise.resolve();
    },
  } as never);

  originalSecurityRow = (await prisma.systemSetting.findUnique({ where: { id: 'security' } })) as Record<string, unknown> | null;
  await setSecurity({ registrationEnabled: true, requireEmailVerification: true });
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  await app?.close().catch(() => {});
  setWsGateway(null as never);
  await prisma.passkey.deleteMany({ where: { id: { in: createdPasskeyIds } } }).catch(() => {});
  await prisma.account.deleteMany({ where: { id: { in: createdAccountIds } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } }).catch(() => {});
  await prisma.verification.deleteMany({ where: { value: { in: createdUserIds } } }).catch(() => {});
  if (originalSecurityRow) {
    const { id: _id, createdAt: _c, updatedAt: _u, ...rest } = originalSecurityRow;
    await prisma.systemSetting.update({ where: { id: 'security' }, data: rest }).catch(() => {});
  } else {
    await prisma.systemSetting.deleteMany({ where: { id: 'security' } }).catch(() => {});
  }
  await invalidateConfig('security');
  if (previousDisableRateLimit === undefined) delete process.env.DISABLE_RATE_LIMIT;
  else process.env.DISABLE_RATE_LIMIT = previousDisableRateLimit;
});

describe('auth after-hook SSE events', () => {
  it('passkey delete emits passkeys_changed with the session userId on success', async () => {
    const { email, username } = uniqueUser('pkdel');
    const userId = await registerAndVerify(email, username);
    const cookie = await login(email);
    const passkeyId = await seedPasskey(userId);

    mocks.globalPushes.length = 0;
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/passkey/delete-passkey',
      headers: { cookie },
      payload: { id: passkeyId },
    });
    expect(res.statusCode, res.body).toBe(200);

    const push = mocks.globalPushes.find((p) => p.eventType === 'passkeys_changed');
    expect(push, 'expected a passkeys_changed push').toBeTruthy();
    expect(push!.data).toMatchObject({ type: 'passkeys_changed', userId });
    expect(typeof push!.data.timestamp).toBe('number');
  });

  it('passkey delete does NOT emit when the passkey does not exist', async () => {
    const { email, username } = uniqueUser('pkdel404');
    await registerAndVerify(email, username);
    const cookie = await login(email);

    mocks.globalPushes.length = 0;
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/passkey/delete-passkey',
      headers: { cookie },
      payload: { id: 'nonexistent-passkey-id' },
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);

    expect(mocks.globalPushes.find((p) => p.eventType === 'passkeys_changed')).toBeUndefined();
  });

  it('passkey update emits passkeys_changed with the session userId on success', async () => {
    const { email, username } = uniqueUser('pkupd');
    const userId = await registerAndVerify(email, username);
    const cookie = await login(email);
    const passkeyId = await seedPasskey(userId);

    mocks.globalPushes.length = 0;
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/passkey/update-passkey',
      headers: { cookie },
      payload: { id: passkeyId, name: 'Renamed Passkey' },
    });
    expect(res.statusCode, res.body).toBe(200);

    const push = mocks.globalPushes.find((p) => p.eventType === 'passkeys_changed');
    expect(push, 'expected a passkeys_changed push').toBeTruthy();
    expect(push!.data).toMatchObject({ type: 'passkeys_changed', userId });
  });

  it('passkey update does NOT emit when the passkey does not exist', async () => {
    const { email, username } = uniqueUser('pkupd404');
    await registerAndVerify(email, username);
    const cookie = await login(email);

    mocks.globalPushes.length = 0;
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/passkey/update-passkey',
      headers: { cookie },
      payload: { id: 'nonexistent-passkey-id', name: 'Nope' },
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);

    expect(mocks.globalPushes.find((p) => p.eventType === 'passkeys_changed')).toBeUndefined();
  });

  it('account unlink emits sso_accounts_changed with the session userId on success', async () => {
    const { email, username } = uniqueUser('unlink');
    const userId = await registerAndVerify(email, username);
    const cookie = await login(email);
    const accountId = await seedAccount(userId);

    mocks.globalPushes.length = 0;
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/unlink-account',
      headers: { cookie },
      payload: { accountId },
    });
    expect(res.statusCode, res.body).toBe(200);

    const push = mocks.globalPushes.find((p) => p.eventType === 'sso_accounts_changed');
    expect(push, 'expected a sso_accounts_changed push').toBeTruthy();
    expect(push!.data).toMatchObject({ type: 'sso_accounts_changed', userId });
  });

  it('account unlink does NOT emit when the account does not exist', async () => {
    const { email, username } = uniqueUser('unlink404');
    const userId = await registerAndVerify(email, username);
    const cookie = await login(email);
    // Seed a second account so unlinking the nonexistent one is not blocked
    // by the "cannot unlink last account" guard.
    await seedAccount(userId);

    mocks.globalPushes.length = 0;
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/unlink-account',
      headers: { cookie },
      payload: { accountId: 'nonexistent-account-id' },
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);

    expect(mocks.globalPushes.find((p) => p.eventType === 'sso_accounts_changed')).toBeUndefined();
  });

  it('session revoke emits sessions_changed with the session userId on success', async () => {
    const { email, username } = uniqueUser('revoke');
    const userId = await registerAndVerify(email, username);
    const cookie = await login(email);

    // Find the session token to revoke.
    const session = await prisma.session.findFirst({ where: { userId } });
    expect(session).toBeTruthy();

    mocks.globalPushes.length = 0;
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/revoke-session',
      headers: { cookie },
      payload: { token: session!.token },
    });
    expect(res.statusCode, res.body).toBe(200);

    const push = mocks.globalPushes.find((p) => p.eventType === 'sessions_changed');
    expect(push, 'expected a sessions_changed push').toBeTruthy();
    expect(push!.data).toMatchObject({ type: 'sessions_changed', userId });
  });

  it('session revoke does NOT emit when unauthenticated', async () => {
    mocks.globalPushes.length = 0;
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/revoke-session',
      payload: { token: 'some-token' },
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);

    expect(mocks.globalPushes.find((p) => p.eventType === 'sessions_changed')).toBeUndefined();
  });

  it('revoke-sessions emits sessions_changed with the session userId on success', async () => {
    const { email, username } = uniqueUser('revokeall');
    const userId = await registerAndVerify(email, username);
    const cookie = await login(email);

    mocks.globalPushes.length = 0;
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/revoke-sessions',
      headers: { cookie },
      payload: {},
    });
    expect(res.statusCode, res.body).toBe(200);

    const push = mocks.globalPushes.find((p) => p.eventType === 'sessions_changed');
    expect(push, 'expected a sessions_changed push').toBeTruthy();
    expect(push!.data).toMatchObject({ type: 'sessions_changed', userId });
  });

  it('revoke-other-sessions emits sessions_changed with the session userId on success', async () => {
    const { email, username } = uniqueUser('revokeother');
    const userId = await registerAndVerify(email, username);
    const cookie = await login(email);

    mocks.globalPushes.length = 0;
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/revoke-other-sessions',
      headers: { cookie },
      payload: {},
    });
    expect(res.statusCode, res.body).toBe(200);

    const push = mocks.globalPushes.find((p) => p.eventType === 'sessions_changed');
    expect(push, 'expected a sessions_changed push').toBeTruthy();
    expect(push!.data).toMatchObject({ type: 'sessions_changed', userId });
  });

  it('change-password with revokeOtherSessions emits sessions_changed with the session userId', async () => {
    const { email, username } = uniqueUser('chpwrevoke');
    const userId = await registerAndVerify(email, username);
    const cookie = await login(email);

    mocks.globalPushes.length = 0;
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { cookie },
      payload: {
        currentPassword: PASSWORD,
        newPassword: 'ChangedPass456!',
        revokeOtherSessions: true,
      },
    });
    expect(res.statusCode, res.body).toBe(200);

    const push = mocks.globalPushes.find((p) => p.eventType === 'sessions_changed');
    expect(push, 'expected a sessions_changed push').toBeTruthy();
    expect(push!.data).toMatchObject({ type: 'sessions_changed', userId });
  });

  it('change-password without revokeOtherSessions does NOT emit sessions_changed', async () => {
    const { email, username } = uniqueUser('chpwnorevoke');
    await registerAndVerify(email, username);
    const cookie = await login(email);

    mocks.globalPushes.length = 0;
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { cookie },
      payload: {
        currentPassword: PASSWORD,
        newPassword: 'ChangedPass456!',
        revokeOtherSessions: false,
      },
    });
    expect(res.statusCode, res.body).toBe(200);

    expect(mocks.globalPushes.find((p) => p.eventType === 'sessions_changed')).toBeUndefined();
  });

  it('failed change-password with revokeOtherSessions does NOT emit sessions_changed', async () => {
    const { email, username } = uniqueUser('chpwfail');
    await registerAndVerify(email, username);
    const cookie = await login(email);

    mocks.globalPushes.length = 0;
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { cookie },
      payload: {
        currentPassword: 'WrongPassword123!',
        newPassword: 'ChangedPass456!',
        revokeOtherSessions: true,
      },
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);

    expect(mocks.globalPushes.find((p) => p.eventType === 'sessions_changed')).toBeUndefined();
  });
});
