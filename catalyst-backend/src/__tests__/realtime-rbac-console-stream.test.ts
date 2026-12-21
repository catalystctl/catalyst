/**
 * Realtime RBAC cutover: the console SSE stream and command routes now
 * authorize with one target-aware principal decision
 * (resolveRequestPrincipal + canServer) instead of resolveServerAccess plus
 * a separate flat enforceKeyScope check.
 *
 * Pure tests (no database): prisma is module-mocked for the server lookup
 * and the authenticate decorator injects a prebuilt rbacPrincipal, which
 * resolveRequestPrincipal returns directly — the same shape production
 * authentication attaches.
 *
 * Contract pinned here:
 * - Owner implicit set, shares, role/node-server grants and superuser
 *   compile into one decision on the concrete server target.
 * - The API-key ceiling is evaluated on the SAME target: a scoped key must
 *   independently cover console.read/console.write, and never widens the
 *   user-level answer.
 * - Console command is a write channel: admin.read must not authorize it.
 * - Suspension is checked after authorization: command input on a suspended
 *   server returns 423 SERVER_SUSPENDED.
 * - Authorization runs before the subscriber-cap check (403/404 before 503).
 */
import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocketGateway } from '../websocket/gateway.js';
import { compilePrincipal, compileKey } from '../lib/rbac/compile.js';
import { adaptLegacyUser } from '../lib/rbac/legacy.js';
import type { Principal } from '../lib/rbac/types.js';

// vi.mock hoists above the const declarations, so the stubs must read state
// captured through vi.hoisted.
const state = vi.hoisted(() => ({
  suspended: false,
  serverExists: true,
}));

vi.mock('../db.js', () => ({
  prisma: {
    server: {
      findUnique: async ({ where }: { where: { id?: string } }) => {
        if (!state.serverExists || where?.id !== 'srv1') return null;
        return {
          id: 'srv1',
          uuid: 'uuid-1',
          nodeId: 'node1',
          ownerId: 'owner1',
          suspendedAt: state.suspended ? new Date('2026-12-18T00:00:00Z') : null,
        };
      },
    },
    systemError: { create: async () => ({}) },
  },
}));

import { consoleStreamRoutes } from '../routes/console-stream.js';

const NOW = new Date('2026-12-18T00:00:00Z');

/** Principal for a user with no grants (owner implicit still applies). */
function userPrincipal(userId: string): Principal {
  return { user: compilePrincipal({ userId, now: NOW }), key: null };
}

/** Principal for a user holding an exact server share on srv1. */
function sharePrincipal(userId: string, permissions: string[]): Principal {
  return {
    user: compilePrincipal({
      userId,
      now: NOW,
      shares: [{ id: `share-${userId}`, userId, serverId: 'srv1', serverOwnerId: 'owner1', permissions }],
    }),
    key: null,
  };
}

/** Principal for a legacy role permission set, expanded by the real adapter. */
function legacyRolePrincipal(userId: string, permissions: string[]): Principal {
  const input = adaptLegacyUser({
    userId,
    now: NOW,
    roles: [{ id: 'r1', name: 'legacy', permissions }],
  }).value;
  return { user: compilePrincipal(input), key: null };
}

/** User principal intersected with a scoped API-key ceiling. */
function keyedPrincipal(user: Principal['user'], keyPermissions: string[]): Principal {
  return {
    user,
    key: {
      allPermissions: false,
      compiled: compileKey({
        id: 'k1',
        now: NOW,
        allPermissions: false,
        grants: [
          {
            id: 'kg1',
            roleId: 'apikey:k1',
            scope: 'node_servers',
            nodeId: null,
            serverId: null,
            permissions: keyPermissions,
            expiresAt: null,
          },
        ],
      }),
    },
  };
}

type ConsoleActor = FastifyRequest['user'];
type ConsoleCommand = { serverId: string; userId: string; command: string; actor: ConsoleActor };

function buildApp(actor: ConsoleActor, options?: { sseCount?: number }) {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: FastifyRequest) => {
    request.user = { ...actor };
  });
  const commands: ConsoleCommand[] = [];
  const wsGateway = {
    getSseSubscriberCount: () => options?.sseCount ?? 0,
    addSseSubscriber: () => ({ unsubscribe: () => {}, touch: () => {} }),
    sendConsoleCommand: async (serverId: string, userId: string, command: string, actorArg: ConsoleActor) => {
      commands.push({ serverId, userId, command, actor: actorArg });
    },
  } as unknown as WebSocketGateway;
  app.register((app: FastifyInstance) => consoleStreamRoutes(app, wsGateway), {
    prefix: '/api/servers',
  });
  return { app, commands };
}

describe('realtime-rbac: POST /api/servers/:serverId/console/command', () => {
  it('accepts the owner via the owner implicit set', async () => {
    const { app, commands } = buildApp({ userId: 'owner1', rbacPrincipal: userPrincipal('owner1') });

    const res = await app.inject({
      method: 'POST',
      url: '/api/servers/srv1/console/command',
      payload: { command: 'say hi' },
    });

    expect(res.statusCode).toBe(202);
    expect(commands.length).toBe(1);
    expect(commands[0].command).toBe('say hi\n');
    await app.close();
  });

  it('accepts a share holder with console.write on this server', async () => {
    const { app, commands } = buildApp({ userId: 'sub', rbacPrincipal: sharePrincipal('sub', ['console.write']) });

    const res = await app.inject({
      method: 'POST',
      url: '/api/servers/srv1/console/command',
      payload: { command: 'say hi' },
    });

    expect(res.statusCode).toBe(202);
    expect(commands.length).toBe(1);
    await app.close();
  });

  it('denies a share holder whose row only carries console.read (write channel)', async () => {
    const { app, commands } = buildApp({ userId: 'sub', rbacPrincipal: sharePrincipal('sub', ['console.read']) });

    const res = await app.inject({
      method: 'POST',
      url: '/api/servers/srv1/console/command',
      payload: { command: 'say hi' },
    });

    expect(res.statusCode).toBe(403);
    expect(commands.length).toBe(0);
    await app.close();
  });

  it('denies a legacy admin.read user but accepts admin.write', async () => {
    const readOnly = buildApp({ userId: 'ro', rbacPrincipal: legacyRolePrincipal('ro', ['admin.read']) });
    const denied = await readOnly.app.inject({
      method: 'POST',
      url: '/api/servers/srv1/console/command',
      payload: { command: 'say hi' },
    });
    expect(denied.statusCode).toBe(403);
    expect(readOnly.commands.length).toBe(0);
    await readOnly.app.close();

    const writeAdmin = buildApp({ userId: 'aw', rbacPrincipal: legacyRolePrincipal('aw', ['admin.write']) });
    const allowed = await writeAdmin.app.inject({
      method: 'POST',
      url: '/api/servers/srv1/console/command',
      payload: { command: 'say hi' },
    });
    expect(allowed.statusCode).toBe(202);
    expect(writeAdmin.commands.length).toBe(1);
    await writeAdmin.app.close();
  });

  it('denies a scoped key without console.write even when its owner owns the server', async () => {
    const principal = keyedPrincipal(userPrincipal('owner1').user, ['console.read']);
    const { app, commands } = buildApp({
      userId: 'owner1',
      apiKeyId: 'k1',
      permissions: ['console.read'],
      rbacPrincipal: principal,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/servers/srv1/console/command',
      payload: { command: 'say hi' },
    });

    expect(res.statusCode).toBe(403);
    expect(commands.length).toBe(0);
    await app.close();
  });

  it('accepts a scoped key that itself covers console.write and threads the actor', async () => {
    const principal = keyedPrincipal(userPrincipal('owner1').user, ['console.write']);
    const { app, commands } = buildApp({
      userId: 'owner1',
      apiKeyId: 'k1',
      permissions: ['console.write'],
      rbacPrincipal: principal,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/servers/srv1/console/command',
      payload: { command: 'say hi' },
    });

    expect(res.statusCode).toBe(202);
    expect(commands.length).toBe(1);
    expect(commands[0].actor).toMatchObject({ apiKeyId: 'k1' });
    await app.close();
  });

  it('never lets the key widen the user-level answer', async () => {
    const principal = keyedPrincipal(userPrincipal('stranger').user, ['console.write']);
    const { app, commands } = buildApp({
      userId: 'stranger',
      apiKeyId: 'k1',
      permissions: ['console.write'],
      rbacPrincipal: principal,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/servers/srv1/console/command',
      payload: { command: 'say hi' },
    });

    // The user cannot see the server; the key cannot make it visible.
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('SERVER_NOT_FOUND');
    expect(commands.length).toBe(0);
    await app.close();
  });

  it('keeps the suspension behavior: 423 SERVER_SUSPENDED after authorization', async () => {
    state.suspended = true;
    try {
      const { app, commands } = buildApp({ userId: 'owner1', rbacPrincipal: userPrincipal('owner1') });

      const res = await app.inject({
        method: 'POST',
        url: '/api/servers/srv1/console/command',
        payload: { command: 'say hi' },
      });

      expect(res.statusCode).toBe(423);
      expect(res.json().code).toBe('SERVER_SUSPENDED');
      expect(commands.length).toBe(0);
      await app.close();
    } finally {
      state.suspended = false;
    }
  });

  it('returns 404 for a missing server before any principal decision', async () => {
    state.serverExists = false;
    try {
      const { app } = buildApp({ userId: 'owner1', rbacPrincipal: userPrincipal('owner1') });

      const res = await app.inject({
        method: 'POST',
        url: '/api/servers/srv1/console/command',
        payload: { command: 'say hi' },
      });

      expect(res.statusCode).toBe(404);
      await app.close();
    } finally {
      state.serverExists = true;
    }
  });
});

describe('realtime-rbac: GET /api/servers/:serverId/console/stream', () => {
  // The allow side hijacks the reply into a long-lived SSE stream, so it is
  // exercised through the subscriber-cap path (503 JSON before hijack) and
  // the deny sides return plain JSON.

  it('masks a stranger without grants as not found', async () => {
    const { app } = buildApp({ userId: 'stranger', rbacPrincipal: userPrincipal('stranger') });

    const res = await app.inject({ method: 'GET', url: '/api/servers/srv1/console/stream' });

    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('SERVER_NOT_FOUND');
    await app.close();
  });

  it('denies a scoped key without console.read even for the owner', async () => {
    const principal = keyedPrincipal(userPrincipal('owner1').user, ['server.read']);
    const { app } = buildApp({
      userId: 'owner1',
      apiKeyId: 'k3',
      permissions: ['server.read'],
      rbacPrincipal: principal,
    });

    const res = await app.inject({ method: 'GET', url: '/api/servers/srv1/console/stream' });

    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('passes authorization for the owner and reaches the subscriber cap (503)', async () => {
    const { app } = buildApp(
      { userId: 'owner1', rbacPrincipal: userPrincipal('owner1') },
      { sseCount: 50 },
    );

    const res = await app.inject({ method: 'GET', url: '/api/servers/srv1/console/stream' });

    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe('CONSOLE_VIEWER_LIMIT_REACHED');
    await app.close();
  });

  it('authorizes before the cap check: a stranger at cap still gets 404', async () => {
    const { app } = buildApp(
      { userId: 'stranger', rbacPrincipal: userPrincipal('stranger') },
      { sseCount: 50 },
    );

    const res = await app.inject({ method: 'GET', url: '/api/servers/srv1/console/stream' });

    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('SERVER_NOT_FOUND');
    await app.close();
  });

  it('accepts a read-tier admin (legacy admin.read) for the console read stream', async () => {
    const { app } = buildApp(
      { userId: 'ro', rbacPrincipal: legacyRolePrincipal('ro', ['admin.read']) },
      { sseCount: 50 },
    );

    const res = await app.inject({ method: 'GET', url: '/api/servers/srv1/console/stream' });

    // Authorization passed; only the cap stops the stream.
    expect(res.statusCode).toBe(503);
    await app.close();
  });
});
