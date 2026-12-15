/**
 * Regression (audit 01-backend-security #5): the shared session resolver used
 * by WebSocket and SSE authentication must enforce the same banned/locked
 * account policy as the REST authenticate middleware.
 */
import 'dotenv/config';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { nanoid } from 'nanoid';

const { getSessionMock } = vi.hoisted(() => ({ getSessionMock: vi.fn() }));
vi.mock('../auth', () => ({ auth: { api: { getSession: getSessionMock } } }));

import { prisma } from '../db.js';
import { resolveSessionUserFromHeaders } from '../lib/session-user.js';

const userIds: string[] = [];

async function createUser(overrides: Record<string, unknown>) {
  const user = await prisma.user.create({
    data: {
      email: `session-policy-${nanoid(8)}@example.com`,
      username: `sesspol${nanoid(6)}`,
      name: 'session policy',
      emailVerified: true,
      ...overrides,
    },
  });
  userIds.push(user.id);
  return user;
}

beforeAll(async () => {
  await prisma.user.deleteMany({ where: { email: { startsWith: 'session-policy-' } } });
});
afterAll(async () => {
  if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
});
beforeEach(() => {
  getSessionMock.mockReset();
});

describe('resolveSessionUserFromHeaders account policy', () => {
  it('rejects a banned account even with a valid session', async () => {
    const user = await createUser({ banned: true });
    getSessionMock.mockResolvedValue({ user: { id: user.id } });
    const res = await resolveSessionUserFromHeaders(new Headers({ cookie: 'x=y' }));
    expect(res).toEqual({ ok: false, reason: 'ACCOUNT_BANNED' });
  });

  it('rejects a locked account even with a valid session', async () => {
    const user = await createUser({ lockedUntil: new Date(Date.now() + 60_000) });
    getSessionMock.mockResolvedValue({ user: { id: user.id } });
    const res = await resolveSessionUserFromHeaders(new Headers({ cookie: 'x=y' }));
    expect(res).toEqual({ ok: false, reason: 'ACCOUNT_LOCKED' });
  });

  it('accepts an active account and returns permissions', async () => {
    const user = await createUser({});
    getSessionMock.mockResolvedValue({ user: { id: user.id } });
    const res = await resolveSessionUserFromHeaders(new Headers({ cookie: 'x=y' }));
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.user.userId).toBe(user.id);
      expect(Array.isArray(res.user.permissions)).toBe(true);
    }
  });

  it('returns unauthorized when the session lookup fails or is missing', async () => {
    getSessionMock.mockResolvedValue(null);
    expect(await resolveSessionUserFromHeaders(new Headers())).toEqual({
      ok: false,
      reason: 'UNAUTHORIZED',
    });
    getSessionMock.mockRejectedValue(new Error('boom'));
    expect(await resolveSessionUserFromHeaders(new Headers())).toEqual({
      ok: false,
      reason: 'UNAUTHORIZED',
    });
  });
});
