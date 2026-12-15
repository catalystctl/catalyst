/**
 * Regression (audit 01-backend-security #12): account deletion re-auth must
 * verify the password without starting a sign-in flow. Better Auth's
 * signInEmail resolves with `{ twoFactorRedirect: true }` for 2FA accounts,
 * which the old code treated as a successful password check.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

const { mockApi } = vi.hoisted(() => ({
  mockApi: {
    signInEmail: vi.fn(),
    verifyPassword: vi.fn(),
  },
}));

vi.mock('../auth', () => ({ getAuth: () => ({ api: mockApi }) }));

import { authRoutes } from '../routes/auth.js';

function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: any) => {
    request.user = {
      userId: 'account-delete-test-user',
      email: 'delete-me@example.com',
      username: 'delete-me',
      permissions: [],
    };
  });
  app.decorate('wsGateway', {
    disconnectUser: async () => {},
    invalidateServerAccess: () => {},
    pushToAdminSubscribers: () => {},
  } as any);
  app.register(authRoutes, { prefix: '/api/auth' });
  return app;
}

beforeEach(() => {
  mockApi.signInEmail.mockReset();
  mockApi.verifyPassword.mockReset();
});

describe('account deletion password re-auth', () => {
  it('uses verifyPassword and never signInEmail (no 2FA partial-sign-in shortcut)', async () => {
    mockApi.signInEmail.mockResolvedValue({ twoFactorRedirect: true });
    mockApi.verifyPassword.mockRejectedValue(new Error('INVALID_PASSWORD'));
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/profile/delete',
      payload: { confirm: 'DELETE', currentPassword: 'wrong-password' },
    });
    expect(res.statusCode).toBe(401);
    expect(mockApi.signInEmail).not.toHaveBeenCalled();
    expect(mockApi.verifyPassword).toHaveBeenCalledTimes(1);
    expect(mockApi.verifyPassword.mock.calls[0][0]).toMatchObject({
      body: { password: 'wrong-password' },
    });
    await app.close();
  });
});
