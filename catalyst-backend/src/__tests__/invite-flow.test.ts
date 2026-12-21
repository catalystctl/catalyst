/**
 * Server invite flow regressions.
 *
 * The invite page routes the invitee by comparing the invited email with the
 * session account, so the backend must give it the facts to route on:
 * - GET /invites/:token reports hasAccount so a signed-out invitee lands on
 *   "sign in" (account exists) instead of a register form that 409s.
 * - POST /invites/register returns INVITE_EMAIL_HAS_ACCOUNT (not generic
 *   CONFLICT) when the invited email already has an account.
 * - POST /invites/accept keeps failing 403 INVITE_NOT_VALID_FOR_ACCOUNT for
 *   a wrong-email session, now with the invited email as error params.
 * - Invite-based self-registration must still work while open registration is
 *   disabled (withRegistrationBypass) — the invite is the override.
 */
import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify from 'fastify';
import { prisma } from '../db.js';
import { initAuth } from '../auth.js';
import { serverInvitesRoutes } from '../routes/servers/invites.js';
import { withRegistrationBypass } from '../lib/registration-gate.js';
import { nanoid } from 'nanoid';

const suffix = nanoid(8).toLowerCase();
let ownerUserId: string;
let wrongEmailUserId: string;
let existingAccountUserId: string;
let serverId: string;
let freshInviteToken: string;
let existingAccountInviteToken: string;
/** Separate token for the accept tests — accepting consumes an invite. */
let acceptInviteToken: string;
let serverName: string;
let currentUserId = '';
let currentUserEmail = '';

function buildApp(actor?: {
  userId: string;
  email?: string;
  permissions?: string[];
  apiKeyId?: string;
}) {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: any) => {
    request.user = actor ?? {
      userId: currentUserId,
      email: currentUserEmail,
      username: 'invite-test',
      permissions: [],
    };
  });
  app.decorate('wsGateway', {
    pushToAdminSubscribers: () => {},
    pushToGlobalSubscribers: () => {},
    routeToClients: async () => {},
    invalidateServerAccess: () => {},
  } as any);
  app.register(serverInvitesRoutes, { prefix: '/api/servers' });
  return app;
}

async function createInvite(email: string): Promise<string> {
  const invite = await prisma.serverAccessInvite.create({
    omit: { token: false },
    data: {
      serverId,
      email: email.toLowerCase(),
      token: `inv-${nanoid(24)}`,
      permissions: ['server.read', 'console.read'],
      invitedByUserId: ownerUserId,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    },
  });
  return invite.token;
}

async function createShareUser(label: string, permissions: string[]) {
  const role = await prisma.role.create({
    data: { name: `test-invite-${label}-${suffix}`, permissions: [] },
  });
  const user = await prisma.user.create({
    data: {
      email: `test-invite-${label}-${suffix}@example.com`,
      username: `invite${label}${suffix}`,
      name: label,
      emailVerified: true,
      roles: { connect: { id: role.id } },
    },
  });
  await prisma.serverAccess.create({
    data: { serverId, userId: user.id, permissions, systemOwnerGrant: false },
  });
  return { user, role };
}

beforeAll(async () => {
  initAuth();

  const ownerRole = await prisma.role.create({
    data: { name: `test-invite-owner-${suffix}`, permissions: ['*'] },
  });
  const readerRole = await prisma.role.create({
    data: { name: `test-invite-reader-${suffix}`, permissions: ['server.read'] },
  });

  const owner = await prisma.user.create({
    data: {
      email: `test-invite-owner-${suffix}@example.com`,
      username: `inviteowner${suffix}`,
      name: 'Invite Owner',
      emailVerified: true,
      roles: { connect: { id: ownerRole.id } },
    },
  });
  ownerUserId = owner.id;

  const wrongEmailUser = await prisma.user.create({
    data: {
      email: `test-invite-wrong-${suffix}@example.com`,
      username: `invitewrong${suffix}`,
      name: 'Wrong Email',
      emailVerified: true,
      roles: { connect: { id: readerRole.id } },
    },
  });
  wrongEmailUserId = wrongEmailUser.id;

  // An account for the "invited email already registered" branches.
  const invitedEmail = `test-invite-existing-${suffix}@example.com`;
  const existingAccount = await prisma.user.create({
    data: {
      email: invitedEmail,
      username: `inviteexist${suffix}`,
      name: 'Existing Invitee',
      emailVerified: true,
      roles: { connect: { id: readerRole.id } },
    },
  });
  existingAccountUserId = existingAccount.id;

  const location = await prisma.location.create({
    data: { name: `test-invite-loc-${suffix}` },
  });
  const node = await prisma.node.create({
    data: {
      name: `test-invite-node-${suffix}`,
      locationId: location.id,
      hostname: 'invite.example.com',
      publicAddress: '10.0.0.9',
      secret: `secret-${nanoid(16)}`,
      maxMemoryMb: 4096,
      maxCpuCores: 2,
      isOnline: true,
    },
  });
  const template = await prisma.serverTemplate.create({
    data: {
      name: `test-invite-template-${suffix}`,
      author: 'Test',
      version: '1.0.0',
      image: 'alpine:latest',
      startup: 'echo hello',
      stopCommand: 'stop',
      supportedPorts: [],
      variables: [],
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
    },
  });
  const server = await prisma.server.create({
    data: {
      uuid: `test-invite-${suffix}`,
      name: `test-invite-server-${suffix}`,
      templateId: template.id,
      nodeId: node.id,
      locationId: location.id,
      ownerId: ownerUserId,
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      primaryPort: 25580,
    },
  });
  serverId = server.id;
  serverName = server.name;

  freshInviteToken = await createInvite(`test-invite-fresh-${suffix}@example.com`);
  existingAccountInviteToken = await createInvite(invitedEmail);
  acceptInviteToken = await createInvite(invitedEmail);

  currentUserId = ownerUserId;
  currentUserEmail = owner.email;
});

afterAll(async () => {
  // Every fixture email ends with -<suffix>@example.com; the registered
  // invitee (created by better-auth) follows the same pattern.
  await prisma.serverAccessInvite.deleteMany({ where: { serverId } });
  await prisma.serverAccess.deleteMany({ where: { serverId } });
  await prisma.server.deleteMany({ where: { id: serverId } });
  await prisma.serverTemplate.deleteMany({ where: { name: `test-invite-template-${suffix}` } });
  await prisma.node.deleteMany({ where: { name: `test-invite-node-${suffix}` } });
  await prisma.location.deleteMany({ where: { name: `test-invite-loc-${suffix}` } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `-${suffix}@example.com` } } });
  await prisma.role.deleteMany({ where: { name: { endsWith: suffix } } });
  await prisma.auditLog.deleteMany({ where: { resourceId: serverId } });
});

describe('invite flow routing facts', () => {
  it('preview reports hasAccount=false when the invited email is unregistered', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/servers/invites/${freshInviteToken}` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.email).toBe(`test-invite-fresh-${suffix}@example.com`);
    expect(body.data.hasAccount).toBe(false);
    expect(body.data.serverName).toBe(serverName);
    await app.close();
  });

  it('preview reports hasAccount=true when the invited email already has an account', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/servers/invites/${existingAccountInviteToken}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.hasAccount).toBe(true);
    await app.close();
  });

  it('accept with a wrong-email session fails 403 and names the invited email', async () => {
    const app = await buildApp();
    currentUserId = wrongEmailUserId;
    currentUserEmail = `test-invite-wrong-${suffix}@example.com`;
    const res = await app.inject({
      method: 'POST',
      url: '/api/servers/invites/accept',
      payload: { token: acceptInviteToken },
    });
    expect(res.statusCode).toBe(403);
    const body = res.json();
    expect(body.code).toBe('INVITE_NOT_VALID_FOR_ACCOUNT');
    expect(body.params?.email).toBe(`test-invite-existing-${suffix}@example.com`);
    await app.close();
  });

  it('accept with the matching account grants access and consumes the invite', async () => {
    const app = await buildApp();
    currentUserId = existingAccountUserId;
    currentUserEmail = `test-invite-existing-${suffix}@example.com`;
    const res = await app.inject({
      method: 'POST',
      url: '/api/servers/invites/accept',
      payload: { token: acceptInviteToken },
    });
    expect(res.statusCode).toBe(200);

    const access = await prisma.serverAccess.findUnique({
      where: { userId_serverId: { userId: existingAccountUserId, serverId } },
    });
    expect(access?.permissions).toEqual(['server.read', 'console.read']);
    expect(access?.grantedById).toBe(ownerUserId);
    expect(access?.systemOwnerGrant).toBe(false);
    const invite = await prisma.serverAccessInvite.findUnique({ where: { token: acceptInviteToken } });
    expect(invite?.acceptedAt).not.toBeNull();
    await app.close();
  });
});

describe('invite-based registration', () => {
  it('returns INVITE_EMAIL_HAS_ACCOUNT (not generic CONFLICT) when the invited email is registered', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/servers/invites/register',
      payload: { token: existingAccountInviteToken, username: `someone${suffix}`, password: 'StrongPassword!123' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('INVITE_EMAIL_HAS_ACCOUNT');
    await app.close();
  });

  it('reports a taken username as a plain conflict', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/servers/invites/register',
      payload: { token: freshInviteToken, username: `inviteowner${suffix}`, password: 'StrongPassword!123' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('CONFLICT');
    await app.close();
  });

  it('registers the invited email and accepts the invite even with open registration disabled', async () => {
    // The dev database ships security.registrationEnabled=false (also the
    // fallback default) — exactly the panel configuration where invite-based
    // self-registration must keep working. Assert the gate really is closed
    // for the plain path, then prove the invite is the override.
    const { getSecuritySettings } = await import('../services/mailer.js');
    const security = await getSecuritySettings();
    expect(security.registrationEnabled).toBe(false);

    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/servers/invites/register',
      payload: {
        token: freshInviteToken,
        username: `invitereg${suffix}`,
        password: 'StrongPassword!123',
      },
    });
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data.email).toBe(`test-invite-fresh-${suffix}@example.com`);
    expect(data.userId).toBeTruthy();
    expect(data.emailVerificationRequired).toBe(false);
    // The invited address is verified immediately (the invite token proves
    // mailbox ownership), so the route may return an initial session token
    // regardless of requireEmailVerification; sign-in must work either way.
    expect(data.token === null || typeof data.token === 'string').toBe(true);
    expect(typeof data.mailConfigured).toBe('boolean');

    const created = await prisma.user.findUnique({ where: { email: `test-invite-fresh-${suffix}@example.com` } });
    expect(created?.username).toBe(`invitereg${suffix}`);
    expect(created?.emailVerified).toBe(true);
    const access = await prisma.serverAccess.findUnique({
      where: { userId_serverId: { userId: data.userId, serverId } },
    });
    expect(access?.permissions).toEqual(['server.read', 'console.read']);
    const invite = await prisma.serverAccessInvite.findUnique({ where: { token: freshInviteToken } });
    expect(invite?.acceptedAt).not.toBeNull();
    await app.close();
  });
});

describe('targeted server.share authorization', () => {
  it('allows a targeted session manager and redacts invite tokens from read-only users', async () => {
    const manager = await createShareUser('session-manager', ['server.read', 'server.share', 'console.read']);
    const reader = await createShareUser('session-reader', ['server.read']);
    const managerApp = buildApp({ userId: manager.user.id, email: manager.user.email });
    const readerApp = buildApp({ userId: reader.user.id, email: reader.user.email });
    try {
      const created = await managerApp.inject({
        method: 'POST',
        url: `/api/servers/${serverId}/invites`,
        payload: {
          email: `test-invite-session-invitee-${suffix}@example.com`,
          permissions: ['console.read'],
        },
      });
      expect(created.statusCode).toBe(201);
      const createdToken = created.json().data.token as string;
      expect(createdToken).toBeTruthy();

      const managerList = await managerApp.inject({
        method: 'GET',
        url: `/api/servers/${serverId}/invites`,
      });
      expect(managerList.statusCode).toBe(200);
      expect(managerList.json().data.some((invite: any) => invite.token === createdToken)).toBe(true);

      const readerList = await readerApp.inject({
        method: 'GET',
        url: `/api/servers/${serverId}/invites`,
      });
      expect(readerList.statusCode).toBe(200);
      expect(readerList.json().data.length).toBeGreaterThan(0);
      expect(readerList.json().data.every((invite: any) => !('token' in invite))).toBe(true);
    } finally {
      await managerApp.close();
      await readerApp.close();
    }
  });

  it('intersects invite grant coverage and share management with the scoped key', async () => {
    const manager = await createShareUser('key-manager', [
      'server.read',
      'server.share',
      'console.read',
      'server.delete',
    ]);
    const allowedApp = buildApp({
      userId: manager.user.id,
      apiKeyId: 'invite-key-allowed',
      permissions: [
        `server.read:${serverId}`,
        `server.share:${serverId}`,
        `console.read:${serverId}`,
      ],
    });
    const deniedApp = buildApp({
      userId: manager.user.id,
      apiKeyId: 'invite-key-no-delete',
      permissions: [`server.read:${serverId}`, `server.share:${serverId}`, `console.read:${serverId}`],
    });
    const updateOnlyApp = buildApp({
      userId: manager.user.id,
      apiKeyId: 'invite-key-update-only',
      permissions: [`server.read:${serverId}`, `server.update:${serverId}`, `console.read:${serverId}`],
    });
    try {
      const allowed = await allowedApp.inject({
        method: 'POST',
        url: `/api/servers/${serverId}/invites`,
        payload: {
          email: `test-invite-key-allowed-${suffix}@example.com`,
          permissions: ['console.read'],
        },
      });
      expect(allowed.statusCode).toBe(201);

      const denied = await deniedApp.inject({
        method: 'POST',
        url: `/api/servers/${serverId}/invites`,
        payload: {
          email: `test-invite-key-denied-${suffix}@example.com`,
          permissions: ['server.delete'],
        },
      });
      expect(denied.statusCode).toBe(403);
      expect(denied.json().code).toBe('SERVER_PERMISSIONS_NOT_GRANTABLE');

      const updateOnly = await updateOnlyApp.inject({
        method: 'POST',
        url: `/api/servers/${serverId}/invites`,
        payload: {
          email: `test-invite-key-update-only-${suffix}@example.com`,
          permissions: ['console.read'],
        },
      });
      expect(updateOnly.statusCode).toBe(403);
    } finally {
      await allowedApp.close();
      await deniedApp.close();
      await updateOnlyApp.close();
    }
  });

  it('requires coverage for share narrowing and removal as well as additions', async () => {
    const manager = await createShareUser('removal-manager', ['server.read', 'server.share', 'console.read']);
    const target = await createShareUser('removal-target', ['server.delete']);
    const app = buildApp({ userId: manager.user.id, email: manager.user.email });
    try {
      const narrowed = await app.inject({
        method: 'POST',
        url: `/api/servers/${serverId}/access`,
        payload: { targetUserId: target.user.id, permissions: ['console.read'] },
      });
      expect(narrowed.statusCode).toBe(403);
      expect(narrowed.json().code).toBe('SERVER_PERMISSIONS_NOT_GRANTABLE');

      const removed = await app.inject({
        method: 'DELETE',
        url: `/api/servers/${serverId}/access/${target.user.id}`,
      });
      expect(removed.statusCode).toBe(403);
      expect(removed.json().code).toBe('SERVER_PERMISSIONS_NOT_GRANTABLE');

      const stored = await prisma.serverAccess.findUnique({
        where: { userId_serverId: { userId: target.user.id, serverId } },
      });
      expect(stored?.permissions).toEqual(['server.delete']);
    } finally {
      await app.close();
    }
  });
});

// The gate helper itself: closed settings must not leak inside a bypass.
describe('registration gate bypass scope', () => {
  it('is active only inside the callback', async () => {
    const { isRegistrationBypassed } = await import('../lib/registration-gate.js');
    expect(isRegistrationBypassed()).toBe(false);
    const inner = await withRegistrationBypass(async () => isRegistrationBypassed());
    expect(inner).toBe(true);
    expect(isRegistrationBypassed()).toBe(false);
  });
});
