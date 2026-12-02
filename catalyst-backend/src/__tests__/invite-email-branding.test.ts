/**
 * Both invite delivery paths must render the same branded invitation (#389).
 *
 * Creating an invite and resending one (the `regenerate` route) each send mail
 * through `renderInviteEmail`, which owns panel branding — the logo and name
 * come from the theme row, not from the route. Route-local HTML would silently
 * reintroduce the stale Catalyst-only template, so this pins the wiring: the
 * mailer is mocked and every path must hand back exactly what the renderer
 * produced.
 */
import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Fastify from 'fastify';
import { prisma } from '../db.js';
import { initAuth } from '../auth.js';
import { nanoid } from 'nanoid';

vi.mock('../services/mailer.js', () => ({
  isMailConfigured: vi.fn(async () => true),
  renderInviteEmail: vi.fn(async (args: { serverName: string; inviteUrl: string }) => ({
    subject: `You're invited to ${args.serverName}`,
    html: `<p>branded invite for ${args.serverName}</p>`,
    text: `invite ${args.inviteUrl}`,
  })),
  sendEmail: vi.fn(async () => undefined),
  getSecuritySettings: vi.fn(async () => ({ requireEmailVerification: false })),
  getModManagerSettings: vi.fn(async () => ({})),
}));

const { serverInvitesRoutes } = await import('../routes/servers/invites.js');
const { renderInviteEmail, sendEmail } = await import('../services/mailer.js');

const suffix = nanoid(8).toLowerCase();
let ownerUserId: string;
let ownerEmail: string;
let serverId: string;
let serverName: string;

function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: any) => {
    request.user = { userId: ownerUserId, email: ownerEmail, username: 'invite-branding', permissions: [] };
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

beforeAll(async () => {
  initAuth();

  const role = await prisma.role.create({
    data: { name: `test-invite-branding-${suffix}`, permissions: ['*'] },
  });
  const owner = await prisma.user.create({
    data: {
      email: `test-invite-branding-${suffix}@example.com`,
      username: `invbrand${suffix}`,
      name: 'Invite Branding Owner',
      emailVerified: true,
      roles: { connect: { id: role.id } },
    },
  });
  ownerUserId = owner.id;
  ownerEmail = owner.email;

  const location = await prisma.location.create({ data: { name: `test-invite-branding-loc-${suffix}` } });
  const node = await prisma.node.create({
    data: {
      name: `test-invite-branding-node-${suffix}`,
      locationId: location.id,
      hostname: 'invite-branding.example.com',
      publicAddress: '10.0.0.11',
      secret: `secret-${nanoid(16)}`,
      maxMemoryMb: 4096,
      maxCpuCores: 2,
      isOnline: true,
    },
  });
  const template = await prisma.serverTemplate.create({
    data: {
      name: `test-invite-branding-template-${suffix}`,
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
      uuid: `test-invite-branding-${suffix}`,
      name: `test-invite-branding-server-${suffix}`,
      templateId: template.id,
      nodeId: node.id,
      locationId: location.id,
      ownerId: ownerUserId,
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      primaryPort: 25581,
    },
  });
  serverId = server.id;
  serverName = server.name;
});

afterAll(async () => {
  await prisma.serverAccessInvite.deleteMany({ where: { serverId } });
  await prisma.server.deleteMany({ where: { id: serverId } });
  await prisma.serverTemplate.deleteMany({ where: { name: `test-invite-branding-template-${suffix}` } });
  await prisma.node.deleteMany({ where: { name: `test-invite-branding-node-${suffix}` } });
  await prisma.location.deleteMany({ where: { name: `test-invite-branding-loc-${suffix}` } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `-${suffix}@example.com` } } });
  await prisma.role.deleteMany({ where: { name: `test-invite-branding-${suffix}` } });
  await prisma.auditLog.deleteMany({ where: { resourceId: serverId } });
});

describe('invitation delivery uses the branded renderer', () => {
  it('sends a new invitation through renderInviteEmail', async () => {
    const app = await buildApp();
    vi.mocked(renderInviteEmail).mockClear();
    vi.mocked(sendEmail).mockClear();

    const res = await app.inject({
      method: 'POST',
      url: `/api/servers/${serverId}/invites`,
      payload: { email: `test-invite-branding-guest-${suffix}@example.com`, permissions: ['server.read'] },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().mailSent).toBe(true);

    expect(renderInviteEmail).toHaveBeenCalledTimes(1);
    const args = vi.mocked(renderInviteEmail).mock.calls[0][0] as { serverName: string; inviteUrl: string };
    expect(args.serverName).toBe(serverName);
    expect(args.inviteUrl).toContain('/invites/');

    // The route sends the renderer's output verbatim — it owns the branding.
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: `test-invite-branding-guest-${suffix}@example.com`,
        html: `<p>branded invite for ${serverName}</p>`,
      }),
    );
    await app.close();
  });

  it('resends through the same branded renderer', async () => {
    const app = await buildApp();
    vi.mocked(renderInviteEmail).mockClear();
    vi.mocked(sendEmail).mockClear();

    const invite = await prisma.serverAccessInvite.findFirst({
      where: { serverId, email: `test-invite-branding-guest-${suffix}@example.com` },
    });
    expect(invite).not.toBeNull();

    const res = await app.inject({
      method: 'POST',
      url: `/api/servers/${serverId}/invites/${invite!.id}/regenerate`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().mailSent).toBe(true);

    expect(renderInviteEmail).toHaveBeenCalledTimes(1);
    const args = vi.mocked(renderInviteEmail).mock.calls[0][0] as { serverName: string; inviteUrl: string };
    expect(args.serverName).toBe(serverName);
    expect(args.inviteUrl).toContain('/invites/');
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ html: `<p>branded invite for ${serverName}</p>` }),
    );
    await app.close();
  });
});