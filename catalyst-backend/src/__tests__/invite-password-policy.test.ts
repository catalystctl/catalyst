/**
 * Regression (audit 01-backend-security #2): invite registration must enforce
 * the full password policy (12+ chars, upper/lower/digit/special), not only a
 * bare minimum length of 8.
 */
import { describe, it, expect } from 'vitest';
import Fastify from 'fastify';
import { serverInvitesRoutes } from '../routes/servers/invites.js';

function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: any) => {
    request.user = { userId: 'invite-policy-test', email: 'i@example.com', username: 'i', permissions: [] };
  });
  app.decorate('wsGateway', {
    pushToAdminSubscribers: () => {},
    pushToGlobalSubscribers: () => {},
    routeToClients: async () => {},
  } as any);
  app.register(serverInvitesRoutes, { prefix: '/api/servers' });
  return app;
}

describe('invite registration password policy', () => {
  it('rejects an 8-character weak password before looking up the invite', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/servers/invites/register',
      payload: { token: 'no-such-token', username: 'weakpassuser', password: 'password' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('VALIDATION_ERROR');
    await app.close();
  });
});
