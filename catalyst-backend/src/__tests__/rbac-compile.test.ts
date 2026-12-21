import { describe, expect, it } from 'vitest';
import { compileKey, compilePrincipal, createEmptyCompiled } from '../lib/rbac/compile.js';
import { flattenPrincipalForLegacy, isExactPermissionArray } from '../lib/rbac/principal.js';
import type { GrantRow, GrantScope, RoleRow, ShareRow } from '../lib/rbac/types.js';
import { NODE_PERMISSIONS, PANEL_PERMISSIONS, SERVER_PERMISSIONS } from '../lib/rbac/vocabulary.js';

const NOW = new Date('2026-06-01T00:00:00.000Z');
const LATER = new Date('2026-06-02T00:00:00.000Z');
const EARLIEST = new Date('2026-06-01T12:00:00.000Z');

function grant(
  id: string,
  scope: GrantScope,
  permissions: string[],
  target: { nodeId?: string | null; serverId?: string | null; expiresAt?: Date | null; roleId?: string } = {},
): GrantRow {
  return {
    id,
    roleId: target.roleId ?? 'role1',
    scope,
    nodeId: target.nodeId ?? null,
    serverId: target.serverId ?? null,
    permissions,
    expiresAt: target.expiresAt ?? null,
  };
}

function role(id: string, grants: GrantRow[], personalForUserId: string | null = null): RoleRow {
  return { id, name: id, grants, personalForUserId };
}

describe('compilePrincipal', () => {
  it('unions every scope across roles and explicit Direct access', () => {
    const first = grant('g1', 'panel', ['user.read']);
    const compiled = compilePrincipal({
      userId: 'user1',
      now: NOW,
      roles: [
        role('role1', [
          first,
          grant('g2', 'node', ['node.read'], { nodeId: 'node1' }),
          grant('g3', 'node_servers', ['file.read'], { nodeId: 'node1' }),
          grant('g4', 'server', ['server.start'], { serverId: 'srv1' }),
        ]),
        role('role2', [
          grant('g5', 'panel', ['role.read'], { roleId: 'role2' }),
          grant('g6', 'node', ['node.view_stats'], { roleId: 'role2' }),
          grant('g7', 'node_servers', ['backup.read'], { roleId: 'role2' }),
        ]),
      ],
      personalRole: role('direct1', [
        grant('g8', 'panel', ['settings.read'], { roleId: 'direct1' }),
        grant('g9', 'server', ['file.write'], { roleId: 'direct1', serverId: 'srv2' }),
      ], 'user1'),
      grants: [first], // Duplicate delivery is idempotent.
    });

    expect(compiled.panel).toEqual(new Set(['user.read', 'role.read', 'settings.read']));
    expect(compiled.node.get('node1')).toEqual(new Set(['node.read']));
    expect(compiled.nodeAll).toEqual(new Set(['node.view_stats']));
    expect(compiled.serversOnNode.get('node1')).toEqual(new Set(['file.read']));
    expect(compiled.serversAll).toEqual(new Set(['backup.read']));
    expect(compiled.server.get('srv1')).toEqual(new Set(['server.start']));
    expect(compiled.server.get('srv2')).toEqual(new Set(['file.write']));
    expect(compiled.activeGrants).toHaveLength(9);
    expect(compiled.activeGrants.find((entry) => entry.source.kind === 'direct')?.source.roleId).toBe('direct1');
  });

  it('never compiles a personal role belonging to another user', () => {
    const foreignGrant = grant('foreign', 'panel', ['*'], { roleId: 'direct-foreign' });
    const compiled = compilePrincipal({
      userId: 'user1',
      now: NOW,
      roles: [role('direct-foreign', [foreignGrant], 'user2')],
      personalRole: role('direct-other', [grant('other', 'panel', ['settings.write'], { roleId: 'direct-other' })], 'user3'),
      grants: [foreignGrant],
    });

    expect(compiled.superuser).toBe(false);
    expect(compiled.panel.size).toBe(0);
    expect(compiled.activeGrants).toHaveLength(0);
  });

  it('sets superuser only from a panel wildcard', () => {
    const compiled = compilePrincipal({
      userId: 'user1',
      now: NOW,
      roles: [role('role1', [grant('g1', 'panel', ['*'])])],
    });
    expect(compiled.superuser).toBe(true);
    expect(compiled.panel.has('*')).toBe(true);
  });

  it('drops grants at expiry equality and tracks the earliest active expiry', () => {
    const compiled = compilePrincipal({
      userId: 'user1',
      now: NOW,
      roles: [role('role1', [
        grant('expired', 'panel', ['user.read'], { expiresAt: NOW }),
        grant('later', 'panel', ['role.read'], { expiresAt: LATER }),
        grant('earliest', 'panel', ['settings.read'], { expiresAt: EARLIEST }),
      ])],
    });
    expect(compiled.panel.has('user.read')).toBe(false);
    expect(compiled.panel.has('role.read')).toBe(true);
    expect(compiled.panel.has('settings.read')).toBe(true);
    expect(compiled.minExpiry).toEqual(EARLIEST);
  });

  it('compiles banned, currently locked, and invalid-lock accounts to nothing', () => {
    const grants = [grant('g1', 'panel', ['*'])];
    for (const input of [
      { banned: true, lockedUntil: null },
      { banned: false, lockedUntil: LATER },
      { banned: false, lockedUntil: new Date(Number.NaN) },
    ]) {
      const compiled = compilePrincipal({ userId: 'user1', now: NOW, roles: [role('role1', grants)], ...input });
      expect(compiled.superuser).toBe(false);
      expect(compiled.activeGrants).toEqual([]);
    }

    const pastLock = compilePrincipal({
      userId: 'user1',
      now: NOW,
      lockedUntil: new Date('2026-01-01T00:00:00.000Z'),
      roles: [role('role1', grants)],
    });
    expect(pastLock.superuser).toBe(true);
  });

  it('unions duplicate wildcard rows and skips invalid targets', () => {
    const compiled = compilePrincipal({
      userId: 'user1',
      now: NOW,
      roles: [role('role1', [
        grant('g1', 'node', ['node.read']),
        grant('g2', 'node', ['node.view_stats']),
        grant('bad-panel', 'panel', ['user.read'], { nodeId: 'node1' }),
        grant('bad-server', 'server', ['server.read']),
      ])],
    });
    expect(compiled.nodeAll).toEqual(new Set(['node.read', 'node.view_stats']));
    expect(compiled.panel.size).toBe(0);
    expect(compiled.server.size).toBe(0);
  });

  it('compiles only deliberate shares for this user and records their source', () => {
    const shares: ShareRow[] = [
      { id: 'share1', userId: 'user1', serverId: 'srv1', serverOwnerId: 'owner1', permissions: ['file.read'], grantedById: 'admin1' },
      { id: 'share2', userId: 'user1', serverId: 'srv2', serverOwnerId: 'user1', permissions: ['server.delete'] },
      { id: 'share3', userId: 'user1', serverId: 'srv3', serverOwnerId: 'owner3', permissions: ['server.delete'], systemOwnerGrant: true },
      { id: 'share4', userId: 'user2', serverId: 'srv4', serverOwnerId: 'owner4', permissions: ['file.write'] },
      { id: 'share5', userId: 'user1', serverId: 'srv5', serverOwnerId: 'user1', permissions: ['file.read'], systemOwnerGrant: true },
    ];
    const compiled = compilePrincipal({ userId: 'user1', now: NOW, shares });
    expect(compiled.server.get('srv1')).toEqual(new Set(['file.read']));
    expect(compiled.server.has('srv2')).toBe(false);
    // Flagged systemOwnerGrant row for a NON-owner: migration keeps and
    // reports it (no evidence to remove), so it must still compile as a share.
    expect(compiled.server.get('srv3')).toEqual(new Set(['server.delete']));
    expect(compiled.server.has('srv4')).toBe(false);
    // Flagged row for the CURRENT owner: redundant with ownership, never compiles.
    expect(compiled.server.has('srv5')).toBe(false);
    expect(compiled.activeGrants[0]?.source).toMatchObject({ kind: 'share', shareId: 'share1', grantedById: 'admin1' });
  });
});

describe('compileKey', () => {
  it('compiles only the key grants and clamps cache expiry to the key row', () => {
    const compiled = compileKey({
      id: 'key1',
      now: NOW,
      allPermissions: false,
      grants: [
        grant('g1', 'panel', ['user.read'], { expiresAt: LATER }),
        grant('g2', 'server', ['file.read'], { serverId: 'srv1', expiresAt: LATER }),
      ],
      expiresAt: EARLIEST,
    });
    expect(compiled.userId).toBe('apikey:key1');
    expect(compiled.panel).toEqual(new Set(['user.read']));
    expect(compiled.server.get('srv1')).toEqual(new Set(['file.read']));
    expect(compiled.minExpiry).toEqual(EARLIEST);
    expect(compiled.activeGrants.every((entry) => entry.source.kind === 'api-key')).toBe(true);
  });

  it('returns an empty ceiling for expired or invalid key expiry', () => {
    for (const expiresAt of [NOW, new Date(Number.NaN)]) {
      const compiled = compileKey({
        id: 'key1',
        now: NOW,
        allPermissions: true,
        grants: [grant('g1', 'panel', ['*'])],
        expiresAt,
      });
      expect(compiled.superuser).toBe(false);
      expect(compiled.activeGrants).toEqual([]);
    }
  });

  it('creates an empty compiled value with independent collections', () => {
    const first = createEmptyCompiled('user1');
    const second = createEmptyCompiled('user1');
    first.panel.add('user.read');
    expect(second.panel.size).toBe(0);
  });
});

describe('flattenPrincipalForLegacy', () => {
  it('keeps panel and all-target grants while excluding targeted grants and shares', () => {
    const compiled = compilePrincipal({
      userId: 'user1',
      now: NOW,
      roles: [role('role1', [
        grant('panel', 'panel', ['settings.read']),
        grant('node-all', 'node', ['node.read']),
        grant('node-target', 'node', ['node.update'], { nodeId: 'node1' }),
        grant('servers-all', 'node_servers', ['file.read']),
        grant('servers-node', 'node_servers', ['server.start'], { nodeId: 'node1' }),
        grant('server-target', 'server', ['file.write'], { serverId: 'srv1' }),
      ])],
      personalRole: role('direct', [
        grant('direct-panel', 'panel', ['user.read'], { roleId: 'direct' }),
        grant('direct-target', 'server', ['server.delete'], { roleId: 'direct', serverId: 'srv2' }),
      ], 'user1'),
      shares: [{
        id: 'share1',
        userId: 'user1',
        serverId: 'srv3',
        serverOwnerId: 'owner3',
        permissions: ['backup.read'],
      }],
    });

    const flat = flattenPrincipalForLegacy({ user: compiled, key: null });
    expect(flat).toEqual(expect.arrayContaining(['settings.read', 'node.read', 'file.read', 'user.read']));
    expect(flat).not.toEqual(expect.arrayContaining([
      'node.update',
      'server.start',
      'file.write',
      'server.delete',
      'backup.read',
      'admin.read',
      'admin.write',
    ]));
    expect(isExactPermissionArray(flat)).toBe(true);
  });

  it('intersects the compatibility projection with a scoped API-key ceiling', () => {
    const user = compilePrincipal({
      userId: 'user1',
      now: NOW,
      roles: [role('role1', [
        grant('panel-settings', 'panel', ['settings.read']),
        grant('panel-users', 'panel', ['user.read']),
        grant('servers-all', 'node_servers', ['file.read']),
      ])],
    });
    const key = compileKey({
      id: 'key1',
      now: NOW,
      allPermissions: false,
      grants: [grant('key-settings', 'panel', ['settings.read'], { roleId: 'apikey:key1' })],
    });

    const flat = flattenPrincipalForLegacy({
      user,
      key: { allPermissions: false, compiled: key },
    });
    expect(flat).toEqual(['settings.read']);
    expect(isExactPermissionArray(flat)).toBe(true);
  });

  it('derives legacy admin synonyms only from the complete compatibility sets', () => {
    const full = compilePrincipal({
      userId: 'user1',
      now: NOW,
      roles: [role('role1', [
        grant('panel-all', 'panel', [...PANEL_PERMISSIONS]),
        grant('node-all', 'node', [...NODE_PERMISSIONS]),
        grant('servers-all', 'node_servers', [...SERVER_PERMISSIONS]),
      ])],
    });
    const flat = flattenPrincipalForLegacy({ user: full, key: null });
    expect(flat).toEqual(expect.arrayContaining(['admin.read', 'admin.write']));
    expect(flat).not.toContain('*');
    expect(isExactPermissionArray(flat)).toBe(true);
  });
});
