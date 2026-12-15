/**
 * Regression (audit 01-backend-security #2): the Better Auth catch-all sign-in
 * (/api/auth/sign-in/email) must enforce banned/locked accounts, record failed
 * password attempts through the same lockout machinery as custom /login, apply
 * the password policy on sign-up, and key its rate limit on the trusted client
 * IP rather than a caller-supplied X-Forwarded-For.
 */
import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { nanoid } from 'nanoid';
import { hashPassword } from 'better-auth/crypto';
import { prisma } from '../db.js';
import { auth, initAuth } from '../auth.js';
import { withRegistrationBypass } from '../lib/registration-gate.js';
import { AUTH_CLIENT_IP_HEADER } from '../lib/auth-forward-headers.js';

const STRONG_PASSWORD = 'StrongPassword!123';
const EMAIL_PREFIX = 'authpolicy-';
const userIds: string[] = [];

async function createUser(opts: {
  password?: string;
  banned?: boolean;
  lockedUntil?: Date | null;
  failedLoginAttempts?: number;
}) {
  const email = `${EMAIL_PREFIX}${nanoid(10)}@example.com`;
  const user = await prisma.user.create({
    data: {
      email,
      username: `authpol${nanoid(6)}`,
      name: 'auth policy test',
      emailVerified: true,
      banned: opts.banned ?? false,
      lockedUntil: opts.lockedUntil ?? null,
      failedLoginAttempts: opts.failedLoginAttempts ?? 0,
    },
  });
  userIds.push(user.id);
  await prisma.account.create({
    data: {
      accountId: user.id,
      providerId: 'credential',
      userId: user.id,
      password: await hashPassword(opts.password ?? STRONG_PASSWORD),
    },
  });
  return user;
}

function signIn(email: string, password: string, ip: string, extraHeaders: Record<string, string> = {}) {
  return auth.handler(
    new Request('http://localhost:3000/api/auth/sign-in/email', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTH_CLIENT_IP_HEADER]: ip,
        ...extraHeaders,
      },
      body: JSON.stringify({ email, password }),
    }),
  );
}

function signUp(email: string, password: string, ip: string) {
  return withRegistrationBypass(() =>
    auth.handler(
      new Request('http://localhost:3000/api/auth/sign-up/email', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [AUTH_CLIENT_IP_HEADER]: ip,
        },
        body: JSON.stringify({
          email,
          password,
          name: 'signup policy',
          username: `sgnpol${nanoid(6)}`,
        }),
      }),
    ),
  );
}

beforeAll(async () => {
  initAuth();
  await prisma.authLockout.deleteMany({ where: { email: { startsWith: '__ip__:198.51.100.' } } });
});

afterAll(async () => {
  await prisma.authLockout
    .deleteMany({
      where: {
        OR: [
          { email: { startsWith: '__ip__:198.51.100.' } },
          { email: { startsWith: EMAIL_PREFIX } },
        ],
      },
    })
    .catch(() => {});
  if (userIds.length) {
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  }
  await prisma.user.deleteMany({ where: { email: { startsWith: EMAIL_PREFIX } } }).catch(() => {});
});

describe('Better Auth catch-all sign-in policy', () => {
  it('refuses a temporarily locked account', async () => {
    const user = await createUser({ lockedUntil: new Date(Date.now() + 10 * 60_000) });
    const res = await signIn(user.email, STRONG_PASSWORD, '198.51.100.201');
    expect(res.status).toBe(403);
    expect(((await res.json()) as any).code).toBe('ACCOUNT_LOCKED');
  });

  it('refuses a banned account', async () => {
    const user = await createUser({ banned: true });
    const res = await signIn(user.email, STRONG_PASSWORD, '198.51.100.202');
    expect(res.status).toBe(403);
    expect(((await res.json()) as any).code).toBe('ACCOUNT_BANNED');
  });

  it('records failed attempts and locks the account after five failures', async () => {
    const user = await createUser({});
    for (let i = 0; i < 5; i += 1) {
      const res = await signIn(user.email, 'WrongPassword!123', `198.51.100.${210 + i}`);
      expect(res.status).toBe(401);
    }
    const locked = await prisma.user.findUnique({
      where: { id: user.id },
      select: { failedLoginAttempts: true, lockedUntil: true },
    });
    expect(locked?.failedLoginAttempts).toBe(5);
    expect(locked?.lockedUntil).toBeTruthy();
    expect(locked!.lockedUntil!.getTime()).toBeGreaterThan(Date.now());

    const res = await signIn(user.email, STRONG_PASSWORD, '198.51.100.230');
    expect(res.status).toBe(403);
    expect(((await res.json()) as any).code).toBe('ACCOUNT_LOCKED');
  });

  it('keys its rate/account bucket on the trusted IP, ignoring spoofed X-Forwarded-For', async () => {
    const user = await createUser({});
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const res = await signIn(user.email, 'WrongPassword!123', '198.51.100.240', {
        'x-forwarded-for': `203.0.113.${i + 1}`,
        'x-real-ip': `203.0.113.${i + 1}`,
      });
      statuses.push(res.status);
    }
    // The 6th attempt must not get a fresh bucket from a new XFF value.
    expect([403, 429]).toContain(statuses[5]);
  });
});

describe('Better Auth catch-all sign-up password policy', () => {
  it('rejects a weak password on /sign-up/email', async () => {
    const email = `${EMAIL_PREFIX}weak-${nanoid(8)}@example.com`;
    const res = await signUp(email, 'weakpass', '198.51.100.250');
    expect(res.status).toBe(400);
    const created = await prisma.user.findUnique({ where: { email } });
    expect(created).toBeNull();
  });
});
