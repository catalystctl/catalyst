import { describe, expect, it } from 'vitest';
import { compileKey, compilePrincipal, createEmptyCompiled } from '../lib/rbac/compile.js';
import {
  canCreateServerOn,
  canNode,
  canPanel,
  canServer,
  canUseSftp,
  coversGrant,
  effectiveServerPermissions,
  evaluateServerAction,
  filterVisibleServers,
  isServerVisible,
  nodeAccessSources,
  panelAccessSources,
  requireServer,
  serverAccessSources,
  visibleNodeIds,
} from '../lib/rbac/check.js';
import type { GrantRow, GrantScope, Principal, ServerTarget } from '../lib/rbac/types.js';

const NOW = new Date('2026-06-01T00:00:00.000Z');
const TARGET: ServerTarget = { id: 'srv1', nodeId: 'node1', ownerId: 'owner1' };

function grant(
  id: string,
  scope: GrantScope,
  permissions: string[],
  target: { nodeId?: string | null; serverId?: string | null; roleId?: string } = {},
): GrantRow {
  return {
    id,
    roleId: target.roleId ?? 'role1',
    scope,
    nodeId: target.nodeId ?? null,
    serverId: target.serverId ?? null,
    permissions,
    expiresAt: null,
  };
}

function principal(
  grants: GrantRow[],
  options: { userId?: string; keyGrants?: GrantRow[]; allPermissions?: boolean } = {},
): Principal {
  const userId = options.userId ?? 'user1';
  const user = compilePrincipal({
    userId,
    now: NOW,
    roles: [{ id: 'role1', name: 'Role', grants }],
  });
  const key = options.keyGrants === undefined ? null : {
    allPermissions: options.allPermissions ?? false,
    compiled: compileKey({ id: 'key1', now: NOW, allPermissions: options.allPermissions ?? false, grants: options.keyGrants }),
  };
  return { user, key };
}

const context = { getServerTarget: (serverId: string) => serverId === TARGET.id ? TARGET : undefined };

describe('scope separation and superuser', () => {
  it('does not leak panel, node, and server grants into each other', () => {
    const panel = principal([grant('g1', 'panel', ['user.read'])]);
    expect(canPanel(panel, 'user.read')).toBe(true);
    expect(canNode(panel, 'node.read', 'node1')).toBe(false);
    expect(canServer(panel, 'server.read', TARGET)).toBe(false);

    const node = principal([grant('g1', 'node', ['node.read'], { nodeId: 'node1' })]);
    expect(canNode(node, 'node.read', 'node1')).toBe(true);
    expect(canNode(node, 'node.read', 'node2')).toBe(false);
    expect(canServer(node, 'server.read', TARGET)).toBe(false);
    expect(isServerVisible(node, TARGET)).toBe(true);

    const servers = principal([grant('g1', 'node_servers', ['file.read'], { nodeId: 'node1' })]);
    expect(canServer(servers, 'file.read', TARGET)).toBe(true);
    expect(canNode(servers, 'node.read', 'node1')).toBe(false);
    expect(canPanel(servers, 'user.read')).toBe(false);
  });

  it('short-circuits superuser on the user side in every scope', () => {
    const admin = principal([grant('g1', 'panel', ['*'])]);
    expect(canPanel(admin, 'settings.write')).toBe(true);
    expect(canNode(admin, 'node.delete', 'node9')).toBe(true);
    expect(canServer(admin, 'backup.pin', TARGET)).toBe(true);
  });
});

describe('owner semantics', () => {
  it('grants the implicit owner set without pin, archive, or suspend', () => {
    const owner = principal([], { userId: TARGET.ownerId });
    expect(canServer(owner, 'server.delete', TARGET)).toBe(true);
    expect(canServer(owner, 'server.share', TARGET)).toBe(true);
    expect(canServer(owner, 'backup.pin', TARGET)).toBe(false);
    expect(canServer(owner, 'server.archive', TARGET)).toBe(false);
    expect(canServer(owner, 'server.suspend', TARGET)).toBe(false);
    const effective = effectiveServerPermissions(owner, TARGET);
    expect(effective.has('server.share')).toBe(true);
    expect(effective.has('backup.pin')).toBe(false);
    expect(effective.has('server.archive')).toBe(false);
  });

  it('does not retain ownership for banned, locked, or failed-resolution principals', () => {
    const principals = [
      compilePrincipal({ userId: TARGET.ownerId, now: NOW, banned: true }),
      compilePrincipal({ userId: TARGET.ownerId, now: NOW, lockedUntil: new Date(NOW.getTime() + 60_000) }),
      createEmptyCompiled(TARGET.ownerId),
    ];
    for (const user of principals) {
      const principal: Principal = { user, key: null };
      expect(canServer(principal, 'server.delete', TARGET)).toBe(false);
      expect(isServerVisible(principal, TARGET)).toBe(false);
      expect(effectiveServerPermissions(principal, TARGET).size).toBe(0);
    }
  });

  it('allows excluded capabilities when separately granted', () => {
    const owner = principal([
      grant('g1', 'node_servers', ['backup.pin', 'server.archive', 'server.suspend']),
    ], { userId: TARGET.ownerId });
    expect(canServer(owner, 'backup.pin', TARGET)).toBe(true);
    expect(canServer(owner, 'server.archive', TARGET)).toBe(true);
    expect(canServer(owner, 'server.suspend', TARGET)).toBe(true);
  });
});

describe('API-key ceilings', () => {
  it('intersects user and scoped key on the same target', () => {
    const limited = principal([
      grant('g1', 'node_servers', ['file.read', 'file.write', 'server.start']),
    ], {
      keyGrants: [grant('k1', 'server', ['file.read'], { serverId: 'srv1', roleId: 'key1' })],
    });
    expect(canServer(limited, 'file.read', TARGET)).toBe(true);
    expect(canServer(limited, 'file.write', TARGET)).toBe(false);
    expect(canServer(limited, 'file.read', { ...TARGET, id: 'srv2' })).toBe(false);
    expect(effectiveServerPermissions(limited, TARGET)).toEqual(new Set(['file.read']));
  });

  it('allPermissions inherits live ownership; a scoped key does not', () => {
    const grants = [grant('g1', 'panel', ['user.read'])];
    const all = principal(grants, { userId: TARGET.ownerId, keyGrants: [], allPermissions: true });
    expect(canServer(all, 'server.delete', TARGET)).toBe(true);

    const scoped = principal(grants, { userId: TARGET.ownerId, keyGrants: [], allPermissions: false });
    expect(canServer(scoped, 'server.delete', TARGET)).toBe(false);
    expect(isServerVisible(scoped, TARGET)).toBe(false);
  });

  it('a key wildcard never widens the user, and a limited key narrows a superuser', () => {
    const userLimited = principal([grant('g1', 'panel', ['user.read'])], {
      keyGrants: [grant('k1', 'panel', ['*'], { roleId: 'key1' })],
    });
    expect(canPanel(userLimited, 'user.read')).toBe(true);
    expect(canPanel(userLimited, 'settings.write')).toBe(false);

    const keyLimited = principal([grant('g1', 'panel', ['*'])], {
      keyGrants: [grant('k1', 'panel', ['user.read'], { roleId: 'key1' })],
    });
    expect(canPanel(keyLimited, 'user.read')).toBe(true);
    expect(canPanel(keyLimited, 'settings.write')).toBe(false);
  });
});

describe('visibility, creation, and transport checks', () => {
  it('separates visibility from server.read and filters nodes and servers', () => {
    const access = principal([
      grant('g1', 'server', ['server.start'], { serverId: 'srv1' }),
      grant('g2', 'node_servers', ['file.read'], { nodeId: 'node2' }),
    ]);
    const servers = [TARGET, { id: 'srv2', nodeId: 'node2', ownerId: 'owner2' }, { id: 'srv3', nodeId: 'node3', ownerId: 'owner3' }];
    expect(isServerVisible(access, TARGET)).toBe(true);
    expect(canServer(access, 'server.read', TARGET)).toBe(false);
    expect(filterVisibleServers(access, servers).map((server) => server.id)).toEqual(['srv1', 'srv2']);
    expect([...visibleNodeIds(access, [{ id: 'node1' }, { id: 'node2' }, { id: 'node3' }], servers)].sort()).toEqual(['node1', 'node2']);
  });

  it('orders action failures as invisible 404, unauthorized 403, then suspended 423', () => {
    const suspended = { ...TARGET, suspendedAt: NOW };
    const stranger = principal([]);
    expect(evaluateServerAction(stranger, null, ['server.start'])).toBe('not_found');
    expect(evaluateServerAction(stranger, suspended, ['server.start'])).toBe('not_found');

    const visibleOnly = principal([grant('g1', 'node', ['node.read'], { nodeId: TARGET.nodeId })]);
    expect(evaluateServerAction(visibleOnly, suspended, ['server.start'])).toBe('forbidden');

    const authorized = principal([grant('g1', 'server', ['server.start'], { serverId: TARGET.id })]);
    expect(evaluateServerAction(authorized, suspended, ['server.start'])).toBe('suspended');
    expect(evaluateServerAction(authorized, suspended, ['server.start'], { allowSuspended: true })).toBeNull();
    expect(evaluateServerAction(authorized, suspended, ['server.start'], { suspensionEnforced: false })).toBeNull();
  });

  it('applies visibility and any-of requirements through the API-key ceiling', () => {
    const suspended = { ...TARGET, suspendedAt: NOW };
    const ownerWithEmptyKey = principal([], {
      userId: TARGET.ownerId,
      keyGrants: [],
      allPermissions: false,
    });
    expect(evaluateServerAction(ownerWithEmptyKey, suspended, ['server.start'])).toBe('not_found');

    const anyOf = principal([
      grant('g1', 'server', ['server.stop'], { serverId: TARGET.id }),
    ], {
      keyGrants: [grant('k1', 'server', ['server.stop'], { serverId: TARGET.id, roleId: 'key1' })],
    });
    expect(evaluateServerAction(anyOf, suspended, ['server.start', 'server.stop'], { mode: 'any' })).toBe('suspended');
    expect(evaluateServerAction(anyOf, suspended, ['server.start', 'server.stop'], { mode: 'all' })).toBe('forbidden');
  });

  it('supports both server-creation branches with the key ceiling', () => {
    const panelCreator = principal([grant('g1', 'panel', ['server.create'])]);
    expect(canCreateServerOn(panelCreator, 'node1')).toBe(true);

    const nodeCreator = principal([grant('g1', 'node', ['node.create_servers'], { nodeId: 'node1' })]);
    expect(canCreateServerOn(nodeCreator, 'node1')).toBe(true);
    expect(canCreateServerOn(nodeCreator, 'node2')).toBe(false);

    const limited = principal([grant('g1', 'panel', ['server.create'])], { keyGrants: [] });
    expect(canCreateServerOn(limited, 'node1')).toBe(false);
  });

  it('allows file.write-only SFTP and implements all/any requirements', () => {
    const writer = principal([grant('g1', 'server', ['file.write'], { serverId: 'srv1' })]);
    expect(canUseSftp(writer, TARGET)).toBe(true);
    expect(canServer(writer, 'file.read', TARGET)).toBe(false);
    expect(requireServer(writer, TARGET, ['file.write', 'file.read'], 'all')).toBe(false);
    expect(requireServer(writer, TARGET, ['file.write', 'file.read'], 'any')).toBe(true);
  });
});

describe('target-aware escalation coverage', () => {
  it('checks panel, node, node_servers, and server grants on the same target', () => {
    const editor = principal([
      grant('g1', 'panel', ['user.read']),
      grant('g2', 'node', ['node.read'], { nodeId: 'node1' }),
      grant('g3', 'node_servers', ['file.read'], { nodeId: 'node1' }),
      grant('g4', 'node_servers', ['backup.read']),
      grant('g5', 'server', ['server.start'], { serverId: 'srv1' }),
    ]);
    expect(coversGrant(editor, { scope: 'panel', nodeId: null, serverId: null, permissions: ['user.read'], expiresAt: null }, context)).toBe(true);
    expect(coversGrant(editor, { scope: 'panel', nodeId: null, serverId: null, permissions: ['user.create'], expiresAt: null }, context)).toBe(false);
    expect(coversGrant(editor, { scope: 'node', nodeId: 'node1', serverId: null, permissions: ['node.read'], expiresAt: null }, context)).toBe(true);
    expect(coversGrant(editor, { scope: 'node', nodeId: null, serverId: null, permissions: ['node.read'], expiresAt: null }, context)).toBe(false);
    expect(coversGrant(editor, { scope: 'node_servers', nodeId: 'node1', serverId: null, permissions: ['file.read'], expiresAt: null }, context)).toBe(true);
    expect(coversGrant(editor, { scope: 'node_servers', nodeId: null, serverId: null, permissions: ['file.read'], expiresAt: null }, context)).toBe(false);
    expect(coversGrant(editor, { scope: 'node_servers', nodeId: null, serverId: null, permissions: ['backup.read'], expiresAt: null }, context)).toBe(true);
    expect(coversGrant(editor, { scope: 'server', nodeId: null, serverId: 'srv1', permissions: ['server.start'], expiresAt: null }, context)).toBe(true);
    expect(coversGrant(editor, { scope: 'server', nodeId: null, serverId: 'srv2', permissions: ['server.start'], expiresAt: null }, context)).toBe(false);
  });

  it('does not let ownership of one server cover a node-wide server grant', () => {
    const owner = principal([], { userId: TARGET.ownerId });
    expect(canServer(owner, 'file.read', TARGET)).toBe(true);
    expect(coversGrant(owner, {
      scope: 'node_servers', nodeId: 'node1', serverId: null, permissions: ['file.read'], expiresAt: null,
    }, context)).toBe(false);
  });
});

describe('access explanations', () => {
  it('returns role, Direct access, share, owner, and superuser sources', () => {
    const access = principal([
      grant('g1', 'panel', ['*']),
      grant('g2', 'node', ['node.read'], { nodeId: 'node1' }),
      grant('g3', 'server', ['file.read'], { serverId: 'srv1' }),
    ], { userId: TARGET.ownerId });
    access.user.activeGrants.push({
      scope: 'server', nodeId: null, serverId: 'srv1', permissions: ['file.read'], expiresAt: null,
      source: { kind: 'share', shareId: 'share1', grantedById: 'admin1' },
    });
    expect(panelAccessSources(access.user, 'settings.write')[0]?.kind).toBe('superuser');
    expect(nodeAccessSources(access.user, 'node.read', 'node1')[0]?.kind).toBe('superuser');
    const sources = serverAccessSources(access.user, 'file.read', TARGET);
    expect(sources.some((source) => source.kind === 'owner')).toBe(true);
    expect(sources.some((source) => source.kind === 'role')).toBe(true);
    expect(sources.some((source) => source.kind === 'share' && source.grantedById === 'admin1')).toBe(true);
  });
});
