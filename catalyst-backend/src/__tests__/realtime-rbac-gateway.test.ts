/**
 * Realtime RBAC cutover: WebSocket gateway authorization now resolves a
 * target-aware principal (resolvePrincipal + canServer/isServerVisible)
 * instead of raw ServerAccess rows, hasNodeAccess, and parallel
 * owner/admin/node-manage composition.
 *
 * These tests are pure (no database): the gateway is constructed with a
 * full-client Prisma stub that satisfies the RBAC resolver's loader, so the
 * real resolver + legacy adapter + compiler + checker run end to end.
 *
 * Contract pinned here:
 * - Owner implicit set, explicit shares, role/node-server grants and
 *   superuser compile into one target-aware decision.
 * - A bare node assignment makes a server visible but grants no console or
 *   server read; only the node-manage pairing (node.server_manage / legacy
 *   node.update) compiles to node_servers grants.
 * - admin.read stays observation-only on write channels (server_control,
 *   console_input, sendConsoleCommand).
 * - sendConsoleCommand enforces the API-key ceiling on the same target: a
 *   scoped key must independently cover console.write, and the key never
 *   widens the user-level answer.
 * - WS kill aligns with the REST power routes (server.kill); legacy
 *   server.stop grants keep satisfying it through the adapter's additive
 *   expansion, while exact new-style grants do not.
 */
import { describe, it, expect } from 'vitest';
import type { Logger } from 'pino';
import type { PrismaClient } from '../generated/prisma/client.js';
import { WebSocketGateway } from '../websocket/gateway.js';
import type { ClientConnection, ConnectedAgent } from '../websocket/gateway-shared.js';
import { compilePrincipal, compileKey } from '../lib/rbac/compile.js';
import type { Principal } from '../lib/rbac/types.js';

type SocketMessage = { type?: string; error?: string; code?: string; action?: string; data?: string };
type MockSocket = {
  readyState: number;
  sent: string[];
  on: () => void;
  once: () => void;
  off: () => void;
  send: (data: string) => number;
  close: () => void;
  terminate: () => void;
  ping: () => void;
};

const loggerStub = {
  child: () => loggerStub,
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
} as unknown as Logger;

function makeSocket(): MockSocket {
  const sent: string[] = [];
  return {
    readyState: 1,
    sent,
    on: () => {},
    once: () => {},
    off: () => {},
    send: (data: string) => sent.push(data),
    close: () => {},
    terminate: () => {},
    ping: () => {},
  };
}

function parseMessages(socket: MockSocket): SocketMessage[] {
  return socket.sent.flatMap((data) => {
    try {
      return [JSON.parse(data) as SocketMessage];
    } catch {
      return [];
    }
  });
}

interface StubRole {
  id: string;
  name: string;
  permissions: string[];
}

interface StubOptions {
  server?: { id: string; uuid: string; nodeId: string; ownerId: string; suspendedAt: Date | null } | null;
  users?: Record<string, { banned?: boolean; lockedUntil?: Date | null; roles?: StubRole[] }>;
  assignments?: Array<{ id: string; nodeId: string | null; userId?: string | null; roleId?: string | null; expiresAt?: Date | null }>;
  shares?: Array<{ id: string; userId: string; serverId: string; serverOwnerId: string; permissions: string[] }>;
  /** When true, systemSetting reports the migration marker (grants mode). */
  grantsMode?: boolean;
  roleGrants?: Array<{ id: string; roleId: string; scope: string; nodeId: string | null; serverId: string | null; permissions: string[]; expiresAt: Date | null }>;
}

/**
 * Full-client stub: exposes exactly the loader surface resolvePrincipal
 * uses (systemSetting.findFirst, user.findUnique, roleGrant/roleServerGrant/
 * roleNodeGrant/nodeAssignment/serverAccess.findMany) plus the gateway's own
 * server.lookup. Legacy mode expands role.permissions through the real
 * adapter; grants mode reads exact RoleGrant rows.
 */
function makeRbacPrisma(options: StubOptions): PrismaClient {
  const users = options.users ?? {};
  const assignments = options.assignments ?? [];
  const shares = options.shares ?? [];
  const roleGrants = options.roleGrants ?? [];
  return {
    systemSetting: {
      findUnique: async () => null,
      findFirst: async () => (options.grantsMode ? { id: 'rbac-marker' } : null),
    },
    node: { findUnique: async () => null, update: async () => ({}) },
    server: {
      findUnique: async ({ where }: { where: { id?: string } }) => {
        const server = options.server === undefined
          ? { id: 's1', uuid: 'u1', nodeId: 'n1', ownerId: 'owner1', suspendedAt: null }
          : options.server;
        if (!server || server.id !== where?.id) return null;
        return server;
      },
      findMany: async () => [],
    },
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        const record = users[where.id];
        if (!record) return null;
        return {
          id: where.id,
          banned: record.banned ?? false,
          lockedUntil: record.lockedUntil ?? null,
          roles: (record.roles ?? []).map((role) => ({
            id: role.id,
            name: role.name,
            permissions: [...role.permissions],
            personalForUserId: null,
            migratedFrom: [],
            administratorLevel: false,
          })),
          personalRole: null,
        };
      },
    },
    roleGrant: {
      findMany: async ({ where }: { where?: { roleId?: { in?: string[] } } }) =>
        roleGrants.filter((grant) => !where?.roleId?.in || where.roleId.in.includes(grant.roleId)),
    },
    roleServerGrant: { findMany: async () => [] },
    roleNodeGrant: { findMany: async () => [] },
    nodeAssignment: {
      findMany: async ({ where }: { where?: { OR?: Array<{ userId?: string; roleId?: { in?: string[] } }> } }) => {
        const userId = where?.OR?.[0]?.userId;
        const roleIds: string[] = where?.OR?.[1]?.roleId?.in ?? [];
        return assignments.filter(
          (assignment) =>
            assignment.userId === userId ||
            (assignment.roleId !== null && assignment.roleId !== undefined && roleIds.includes(assignment.roleId)),
        );
      },
      findFirst: async () => null,
    },
    serverAccess: {
      findMany: async ({ where }: { where?: { userId?: string } }) =>
        shares
          .filter((share) => share.userId === where?.userId)
          .map((share) => ({
            id: share.id,
            userId: share.userId,
            serverId: share.serverId,
            permissions: [...share.permissions],
            grantedById: null,
            systemOwnerGrant: false,
            server: { ownerId: share.serverOwnerId },
          })),
      findUnique: async () => null,
      findFirst: async () => null,
    },
    apikey: { findUnique: async () => null },
  } as unknown as PrismaClient;
}

class TestGateway extends WebSocketGateway {
  addTestClient(clientId: string, client: ClientConnection): void {
    this.clients.set(clientId, client);
  }

  addTestAgent(nodeId: string, agent: ConnectedAgent): void {
    this.agents.set(nodeId, agent);
  }
}

function makeGateway(prisma: PrismaClient): TestGateway {
  const gw = new TestGateway(prisma, loggerStub);
  // Isolate the authorization decision from agent I/O.
  gw.requestConsoleStream = async () => {};
  gw.sendToAgent = async () => true;
  return gw;
}

function addClient(gw: TestGateway, clientId: string, userId: string) {
  const socket = makeSocket();
  const client: ClientConnection = {
    userId,
    socket,
    authenticated: true,
    subscriptions: new Set<string>(),
    consoleSubscriptions: new Set<string>(),
  };
  gw.addTestClient(clientId, client);
  return { client, socket };
}

function addAgent(gw: TestGateway, nodeId = 'n1') {
  const socket = makeSocket();
  gw.addTestAgent(nodeId, { nodeId, socket, authenticated: true, lastHeartbeat: Date.now() });
  return socket;
}

function sentErrors(socket: MockSocket): SocketMessage[] {
  return parseMessages(socket).filter((message) => message.type === 'error');
}

const shareRow = (userId: string, permissions: string[]) => ({
  id: `share-${userId}`,
  userId,
  serverId: 's1',
  serverOwnerId: 'owner1',
  permissions,
});

describe('realtime-rbac: WS subscribe uses target-aware principals', () => {
  it('allows the owner via the owner implicit set', async () => {
    const gw = makeGateway(makeRbacPrisma({ users: { owner1: {} } }));
    const { client, socket } = addClient(gw, 'c1', 'owner1');

    await gw.handleClientMessage('c1', JSON.stringify({ type: 'subscribe', serverId: 's1' }));

    expect(sentErrors(socket)).toEqual([]);
    expect(client.subscriptions.has('s1')).toBe(true);
    expect(client.consoleSubscriptions.has('s1')).toBe(true);
    gw.destroy();
  });

  it('allows a share holder whose row carries console.read', async () => {
    const gw = makeGateway(
      makeRbacPrisma({ users: { sub: {} }, shares: [shareRow('sub', ['console.read'])] }),
    );
    const { client, socket } = addClient(gw, 'c1', 'sub');

    await gw.handleClientMessage('c1', JSON.stringify({ type: 'subscribe', serverId: 's1' }));

    expect(sentErrors(socket)).toEqual([]);
    expect(client.subscriptions.has('s1')).toBe(true);
    expect(client.consoleSubscriptions.has('s1')).toBe(true);
    gw.destroy();
  });

  it('denies a share holder whose row lacks console.read and server.read', async () => {
    const gw = makeGateway(
      makeRbacPrisma({ users: { sub: {} }, shares: [shareRow('sub', ['file.read'])] }),
    );
    const { client, socket } = addClient(gw, 'c1', 'sub');

    await gw.handleClientMessage('c1', JSON.stringify({ type: 'subscribe', serverId: 's1' }));

    expect(sentErrors(socket).some((e) => e.error === 'PERMISSION_DENIED')).toBe(true);
    expect(client.subscriptions.has('s1')).toBe(false);
    gw.destroy();
  });

  it('denies a bare node assignment: visible but no console/server read', async () => {
    const gw = makeGateway(
      makeRbacPrisma({
        users: { nodeuser: {} },
        assignments: [{ id: 'na1', nodeId: 'n1', userId: 'nodeuser', expiresAt: null }],
      }),
    );
    const { client, socket } = addClient(gw, 'c1', 'nodeuser');

    await gw.handleClientMessage('c1', JSON.stringify({ type: 'subscribe', serverId: 's1' }));

    expect(sentErrors(socket).some((e) => e.error === 'PERMISSION_DENIED')).toBe(true);
    expect(client.subscriptions.has('s1')).toBe(false);
    gw.destroy();
  });

  it('allows the node-manage pairing (assignment + node.server_manage)', async () => {
    const gw = makeGateway(
      makeRbacPrisma({
        users: { nm: { roles: [{ id: 'r1', name: 'ops', permissions: ['node.server_manage'] }] } },
        assignments: [{ id: 'na1', nodeId: 'n1', userId: 'nm', expiresAt: null }],
      }),
    );
    const { client, socket } = addClient(gw, 'c1', 'nm');

    await gw.handleClientMessage('c1', JSON.stringify({ type: 'subscribe', serverId: 's1' }));

    expect(sentErrors(socket)).toEqual([]);
    expect(client.subscriptions.has('s1')).toBe(true);
    expect(client.consoleSubscriptions.has('s1')).toBe(true);
    gw.destroy();
  });

  it('allows the legacy node.update split value in the pairing', async () => {
    const gw = makeGateway(
      makeRbacPrisma({
        users: { leg: { roles: [{ id: 'r1', name: 'ops', permissions: ['node.update'] }] } },
        assignments: [{ id: 'na1', nodeId: 'n1', userId: 'leg', expiresAt: null }],
      }),
    );
    const { client, socket } = addClient(gw, 'c1', 'leg');

    await gw.handleClientMessage('c1', JSON.stringify({ type: 'subscribe', serverId: 's1' }));

    expect(sentErrors(socket)).toEqual([]);
    expect(client.subscriptions.has('s1')).toBe(true);
    gw.destroy();
  });

  it('allows a read-tier admin (legacy admin.read) to subscribe console', async () => {
    const gw = makeGateway(
      makeRbacPrisma({ users: { ro: { roles: [{ id: 'r1', name: 'readers', permissions: ['admin.read'] }] } } }),
    );
    const { client, socket } = addClient(gw, 'c1', 'ro');

    await gw.handleClientMessage('c1', JSON.stringify({ type: 'subscribe', serverId: 's1' }));

    expect(sentErrors(socket)).toEqual([]);
    expect(client.subscriptions.has('s1')).toBe(true);
    expect(client.consoleSubscriptions.has('s1')).toBe(true);
    gw.destroy();
  });

  it('masks a stranger with no grants as not found', async () => {
    const gw = makeGateway(makeRbacPrisma({ users: { stranger: {} } }));
    const { client, socket } = addClient(gw, 'c1', 'stranger');

    await gw.handleClientMessage('c1', JSON.stringify({ type: 'subscribe', serverId: 's1' }));

    expect(sentErrors(socket).some((e) => e.error === 'SERVER_NOT_FOUND')).toBe(true);
    expect(client.subscriptions.has('s1')).toBe(false);
    gw.destroy();
  });
});

describe('realtime-rbac: WS server_control uses target-aware principals', () => {
  it('forwards stop for the owner', async () => {
    const gw = makeGateway(makeRbacPrisma({ users: { owner1: {} } }));
    const agent = addAgent(gw);
    addClient(gw, 'c1', 'owner1');

    await gw.handleClientMessage('c1', JSON.stringify({ type: 'server_control', serverId: 's1', action: 'stop' }));

    const forwarded = parseMessages(agent);
    expect(forwarded.some((m) => m.type === 'server_control' && m.action === 'stop')).toBe(true);
    gw.destroy();
  });

  it('denies stop to a read-tier admin (admin.read is observation-only)', async () => {
    const gw = makeGateway(
      makeRbacPrisma({ users: { ro: { roles: [{ id: 'r1', name: 'readers', permissions: ['admin.read'] }] } } }),
    );
    addAgent(gw);
    const { socket } = addClient(gw, 'c1', 'ro');

    await gw.handleClientMessage('c1', JSON.stringify({ type: 'server_control', serverId: 's1', action: 'stop' }));

    expect(sentErrors(socket).some((e) => e.error === 'PERMISSION_DENIED')).toBe(true);
    gw.destroy();
  });

  it('requires both server.start and server.stop for restart', async () => {
    const stopOnly = makeGateway(
      makeRbacPrisma({ users: { sub: {} }, shares: [shareRow('sub', ['server.stop'])] }),
    );
    addAgent(stopOnly);
    const denied = addClient(stopOnly, 'c1', 'sub');
    await stopOnly.handleClientMessage('c1', JSON.stringify({ type: 'server_control', serverId: 's1', action: 'restart' }));
    expect(sentErrors(denied.socket).some((e) => e.error === 'PERMISSION_DENIED')).toBe(true);
    stopOnly.destroy();

    const both = makeGateway(
      makeRbacPrisma({ users: { sub: {} }, shares: [shareRow('sub', ['server.start', 'server.stop'])] }),
    );
    const agent = addAgent(both);
    addClient(both, 'c2', 'sub');
    await both.handleClientMessage('c2', JSON.stringify({ type: 'server_control', serverId: 's1', action: 'restart' }));
    const forwarded = parseMessages(agent);
    expect(forwarded.some((m) => m.type === 'server_control' && m.action === 'restart')).toBe(true);
    both.destroy();
  });

  it('lets legacy server.stop grants satisfy kill via adapter expansion', async () => {
    const gw = makeGateway(
      makeRbacPrisma({ users: { sub: {} }, shares: [shareRow('sub', ['server.stop'])] }),
    );
    const agent = addAgent(gw);
    addClient(gw, 'c1', 'sub');

    await gw.handleClientMessage('c1', JSON.stringify({ type: 'server_control', serverId: 's1', action: 'kill' }));

    const forwarded = parseMessages(agent);
    expect(forwarded.some((m) => m.type === 'server_control' && m.action === 'kill')).toBe(true);
    gw.destroy();
  });

  it('denies kill to an exact new-style server.stop grant (grants mode)', async () => {
    const gw = makeGateway(
      makeRbacPrisma({
        grantsMode: true,
        users: { sub: { roles: [{ id: 'r1', name: 'ops', permissions: [] }] } },
        roleGrants: [
          { id: 'g1', roleId: 'r1', scope: 'server', nodeId: null, serverId: 's1', permissions: ['server.stop'], expiresAt: null },
        ],
      }),
    );
    const agent = addAgent(gw);
    const { socket } = addClient(gw, 'c1', 'sub');

    await gw.handleClientMessage('c1', JSON.stringify({ type: 'server_control', serverId: 's1', action: 'kill' }));
    expect(sentErrors(socket).some((e) => e.error === 'PERMISSION_DENIED')).toBe(true);
    expect(agent.sent.length).toBe(0);

    // The same exact grant still authorizes stop: no new error, agent receives it.
    await gw.handleClientMessage('c1', JSON.stringify({ type: 'server_control', serverId: 's1', action: 'stop' }));
    expect(sentErrors(socket).length).toBe(1);
    const forwarded = parseMessages(agent);
    expect(forwarded.some((m) => m.type === 'server_control' && m.action === 'stop')).toBe(true);
    gw.destroy();
  });

  it('allows power actions through the node-manage pairing', async () => {
    const gw = makeGateway(
      makeRbacPrisma({
        users: { nm: { roles: [{ id: 'r1', name: 'ops', permissions: ['node.server_manage'] }] } },
        assignments: [{ id: 'na1', nodeId: 'n1', userId: 'nm', expiresAt: null }],
      }),
    );
    const agent = addAgent(gw);
    addClient(gw, 'c1', 'nm');

    await gw.handleClientMessage('c1', JSON.stringify({ type: 'server_control', serverId: 's1', action: 'stop' }));

    const forwarded = parseMessages(agent);
    expect(forwarded.some((m) => m.type === 'server_control' && m.action === 'stop')).toBe(true);
    gw.destroy();
  });

  it('rejects power actions on a suspended server after authorization', async () => {
    const gw = makeGateway(
      makeRbacPrisma({
        server: { id: 's1', uuid: 'u1', nodeId: 'n1', ownerId: 'owner1', suspendedAt: new Date() },
        users: { owner1: {} },
      }),
    );
    addAgent(gw);
    const { socket } = addClient(gw, 'c1', 'owner1');

    await gw.handleClientMessage('c1', JSON.stringify({ type: 'server_control', serverId: 's1', action: 'stop' }));

    expect(sentErrors(socket).some((e) => e.code === 'SERVER_SUSPENDED')).toBe(true);
    gw.destroy();
  });
});

describe('realtime-rbac: WS console_input uses target-aware principals', () => {
  it('forwards console input for a share holder with console.write', async () => {
    const gw = makeGateway(
      makeRbacPrisma({ users: { sub: {} }, shares: [shareRow('sub', ['console.write'])] }),
    );
    const agent = addAgent(gw);
    addClient(gw, 'c1', 'sub');

    await gw.handleClientMessage('c1', JSON.stringify({ type: 'console_input', serverId: 's1', data: 'help\n' }));

    const forwarded = parseMessages(agent);
    expect(forwarded.some((m) => m.type === 'console_input' && m.data === 'help\n')).toBe(true);
    gw.destroy();
  });

  it('denies console input to a console.read-only share (write channel)', async () => {
    const gw = makeGateway(
      makeRbacPrisma({ users: { sub: {} }, shares: [shareRow('sub', ['console.read'])] }),
    );
    addAgent(gw);
    const { socket } = addClient(gw, 'c1', 'sub');

    await gw.handleClientMessage('c1', JSON.stringify({ type: 'console_input', serverId: 's1', data: 'help\n' }));

    expect(sentErrors(socket).some((e) => e.error === 'PERMISSION_DENIED')).toBe(true);
    gw.destroy();
  });

  it('denies console input to a bare node assignment but allows the pairing', async () => {
    const bare = makeGateway(
      makeRbacPrisma({
        users: { nodeuser: {} },
        assignments: [{ id: 'na1', nodeId: 'n1', userId: 'nodeuser', expiresAt: null }],
      }),
    );
    addAgent(bare);
    const denied = addClient(bare, 'c1', 'nodeuser');
    await bare.handleClientMessage('c1', JSON.stringify({ type: 'console_input', serverId: 's1', data: 'help\n' }));
    expect(sentErrors(denied.socket).some((e) => e.error === 'PERMISSION_DENIED')).toBe(true);
    bare.destroy();

    const paired = makeGateway(
      makeRbacPrisma({
        users: { nm: { roles: [{ id: 'r1', name: 'ops', permissions: ['node.server_manage'] }] } },
        assignments: [{ id: 'na1', nodeId: 'n1', userId: 'nm', expiresAt: null }],
      }),
    );
    const agent = addAgent(paired);
    addClient(paired, 'c2', 'nm');
    await paired.handleClientMessage('c2', JSON.stringify({ type: 'console_input', serverId: 's1', data: 'help\n' }));
    const forwarded = parseMessages(agent);
    expect(forwarded.some((m) => m.type === 'console_input')).toBe(true);
    paired.destroy();
  });
});

describe('realtime-rbac: sendConsoleCommand enforces the key ceiling on the target', () => {
  const now = new Date('2026-12-18T00:00:00Z');

  const ownerUser = () => compilePrincipal({ userId: 'owner1', now });
  const strangerUser = () => compilePrincipal({ userId: 'stranger', now });
  const keyWith = (permissions: string[]): Principal['key'] => ({
    allPermissions: false,
    compiled: compileKey({
      id: 'k1',
      now,
      allPermissions: false,
      grants: [
        {
          id: 'kg1',
          roleId: 'apikey:k1',
          scope: 'node_servers',
          nodeId: null,
          serverId: null,
          permissions,
          expiresAt: null,
        },
      ],
    }),
  });

  it('rejects a key without console.write even when its owner owns the server', async () => {
    const gw = makeGateway(makeRbacPrisma({ users: { owner1: {} } }));
    const principal: Principal = { user: ownerUser(), key: keyWith(['console.read']) };

    await expect(
      gw.sendConsoleCommand('s1', 'owner1', 'help\n', { apiKeyId: 'k1', permissions: ['console.read'], rbacPrincipal: principal }),
    ).rejects.toMatchObject({ code: 403 });
    gw.destroy();
  });

  it('forwards when the key itself covers console.write on the server', async () => {
    const gw = makeGateway(makeRbacPrisma({ users: { owner1: {} } }));
    const agent = addAgent(gw);
    const principal: Principal = { user: ownerUser(), key: keyWith(['console.write']) };

    await gw.sendConsoleCommand('s1', 'owner1', 'help\n', { apiKeyId: 'k1', permissions: ['console.write'], rbacPrincipal: principal });

    const forwarded = parseMessages(agent);
    expect(forwarded.some((m) => m.type === 'console_input' && m.data === 'help\n')).toBe(true);
    gw.destroy();
  });

  it('never lets the key widen the user-level answer or reveal an invisible server', async () => {
    const gw = makeGateway(makeRbacPrisma({ users: { stranger: {} } }));
    const principal: Principal = { user: strangerUser(), key: keyWith(['console.write']) };

    await expect(
      gw.sendConsoleCommand('s1', 'stranger', 'help\n', { apiKeyId: 'k1', permissions: ['console.write'], rbacPrincipal: principal }),
    ).rejects.toMatchObject({ code: 404 });
    gw.destroy();
  });

  it('passes sessions (no apiKeyId) through on the user answer alone', async () => {
    const gw = makeGateway(
      makeRbacPrisma({ users: { sub: {} }, shares: [shareRow('sub', ['console.write'])] }),
    );
    const agent = addAgent(gw);
    // Session-shaped actor: no apiKeyId, principal resolved for the user.
    const user = compilePrincipal({
      userId: 'sub',
      now,
      shares: [{ id: 'share-sub', userId: 'sub', serverId: 's1', serverOwnerId: 'owner1', permissions: ['console.write'] }],
    });

    await gw.sendConsoleCommand('s1', 'sub', 'help\n', { rbacPrincipal: { user, key: null } });

    const forwarded = parseMessages(agent);
    expect(forwarded.some((m) => m.type === 'console_input')).toBe(true);
    gw.destroy();
  });
});
