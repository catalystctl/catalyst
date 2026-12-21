import { describe, expect, it } from 'vitest';
import { adaptLegacyApiKey, adaptLegacyUser, type LegacyUserFixture } from '../lib/rbac/legacy.js';
import { compileKey, compilePrincipal } from '../lib/rbac/compile.js';
import { canNode, canPanel, canServer } from '../lib/rbac/check.js';
import type { Principal, ServerTarget } from '../lib/rbac/types.js';
import { PANEL_PERMISSIONS, SERVER_PERMISSIONS } from '../lib/rbac/vocabulary.js';
import { decideServerAccess } from '../lib/server-access.js';
import { hasGrant, permissionMatches } from '../lib/permissions.js';
import { mergeServerPermissions } from '../lib/permissions-catalog.js';

const NOW = new Date('2026-06-01T00:00:00.000Z');
const TARGET: ServerTarget = { id: 'srv1', nodeId: 'node1', ownerId: 'owner1' };

function adapt(fixture: LegacyUserFixture): { principal: Principal; issues: string[] } {
  const result = adaptLegacyUser(fixture);
  return {
    principal: { user: compilePrincipal(result.value), key: null },
    issues: result.issues.map((issue) => issue.code),
  };
}

function fixture(roles: LegacyUserFixture['roles'], extra: Partial<LegacyUserFixture> = {}): LegacyUserFixture {
  return { userId: 'user1', now: NOW, roles, ...extra };
}

describe('legacy role and grant adaptation', () => {
  it('preserves panel/server separation and additive server aliases', () => {
    const { principal } = adapt(fixture([
      { id: 'r1', name: 'Role', permissions: ['user.read', 'server.stop', 'server.update', 'server.create'] },
    ]));
    expect(canPanel(principal, 'user.read')).toBe(true);
    expect(canPanel(principal, 'server.create')).toBe(true);
    expect(canPanel(principal, 'server.start')).toBe(false);
    for (const permission of ['server.stop', 'server.kill', 'server.startup', 'server.resources', 'server.network', 'server.storage', 'server.clone']) {
      expect(canServer(principal, permission, TARGET), permission).toBe(true);
    }
    expect(canServer(principal, 'server.read', TARGET)).toBe(false);
  });

  it('retargets RoleServerGrant and RoleNodeGrant rows to their actual targets', () => {
    const { principal } = adapt(fixture([{ id: 'r1', name: 'Role', permissions: [] }], {
      roleServerGrants: [{ id: 'sg1', roleId: 'r1', serverId: 'srv1', permissions: ['file.read'] }],
      roleNodeGrants: [
        { id: 'ng1', roleId: 'r1', nodeId: 'node1', permissions: ['backup.read'] },
        { id: 'ng2', roleId: 'r1', nodeId: 'node2', permissions: ['server.start'] },
      ],
    }));
    expect(canServer(principal, 'file.read', TARGET)).toBe(true);
    expect(canServer(principal, 'backup.read', TARGET)).toBe(true);
    expect(canServer(principal, 'server.start', TARGET)).toBe(false);
    expect(canServer(principal, 'server.start', { id: 'srv2', nodeId: 'node2', ownerId: 'owner2' })).toBe(true);
    expect(canServer(principal, 'file.read', { id: 'srv2', nodeId: 'node2', ownerId: 'owner2' })).toBe(false);
    expect(canServer(principal, 'file.read', { id: 'srv3', nodeId: 'node3', ownerId: 'owner3' })).toBe(false);
  });

  it('keeps scoped legacy strings narrow and target-bound', () => {
    const { principal } = adapt(fixture([
      { id: 'r1', name: 'Role', permissions: ['node.read:node1', 'node.update:node1', 'server.start:srv1'] },
    ]));
    expect(canNode(principal, 'node.read', 'node1')).toBe(true);
    expect(canNode(principal, 'node.read', 'node2')).toBe(false);
    expect(canNode(principal, 'node.agent_control', 'node1')).toBe(false);
    expect(canServer(principal, 'server.start', TARGET)).toBe(true);
    expect(canServer(principal, 'server.start', { ...TARGET, id: 'srv2' })).toBe(false);
    expect(permissionMatches('node.update:node1', 'node.agent_control', 'node1')).toBe(false);
    expect(permissionMatches('server.start:srv1', 'server.start', 'srv1')).toBe(true);
  });
});

describe('legacy node assignment pairing', () => {
  it('preserves cross-role permission and assignment pairing', () => {
    const roles = [
      { id: 'r1', name: 'Manager', permissions: ['node.update'] },
      { id: 'r2', name: 'Reader', permissions: ['node.read'] },
    ];
    const { principal } = adapt(fixture(roles, {
      nodeAssignments: [{ id: 'a1', nodeId: 'node1', roleId: 'r1' }],
    }));
    expect(canNode(principal, 'node.update', 'node1')).toBe(true);
    expect(canNode(principal, 'node.read', 'node1')).toBe(true);
    expect(canNode(principal, 'node.read', 'node2')).toBe(false);
    expect(canServer(principal, 'file.write', TARGET)).toBe(true);
    expect(canServer(principal, 'file.write', { ...TARGET, nodeId: 'node2' })).toBe(false);
  });

  it('does not activate node permissions without an assignment', () => {
    const { principal } = adapt(fixture([{ id: 'r1', name: 'Manager', permissions: ['node.update'] }]));
    expect(canNode(principal, 'node.update', 'node1')).toBe(false);
    expect(canServer(principal, 'file.write', TARGET)).toBe(false);
  });

  it('adds only read/viewStats visibility for an assignment without node permissions', () => {
    const { principal } = adapt(fixture([{ id: 'r1', name: 'Empty', permissions: [] }], {
      nodeAssignments: [{ id: 'a1', nodeId: 'node1', userId: 'user1' }],
    }));
    expect(canNode(principal, 'node.read', 'node1')).toBe(true);
    expect(canNode(principal, 'node.view_stats', 'node1')).toBe(true);
    expect(canNode(principal, 'node.update', 'node1')).toBe(false);
    expect(canServer(principal, 'server.read', TARGET)).toBe(false);
  });

  it('drops expired assignments and preserves the active expiry', () => {
    const roles = [{ id: 'r1', name: 'Reader', permissions: ['node.read'] }];
    const expired = adapt(fixture(roles, {
      nodeAssignments: [{ id: 'a1', nodeId: 'node1', userId: 'user1', expiresAt: NOW }],
    }));
    expect(canNode(expired.principal, 'node.read', 'node1')).toBe(false);

    const expiresAt = new Date('2026-06-02T00:00:00.000Z');
    const active = adapt(fixture(roles, {
      nodeAssignments: [{ id: 'a1', nodeId: 'node1', userId: 'user1', expiresAt }],
    }));
    expect(canNode(active.principal, 'node.read', 'node1')).toBe(true);
    expect(active.principal.user.minExpiry).toEqual(expiresAt);
  });
});

describe('legacy admin bits and shares', () => {
  it('expands admin.write without making it the superuser bit', () => {
    const { principal } = adapt(fixture([{ id: 'r1', name: 'Admin', permissions: ['admin.write'] }]));
    expect(principal.user.superuser).toBe(false);
    expect(canPanel(principal, 'settings.write')).toBe(true);
    expect(canNode(principal, 'node.delete', 'node9')).toBe(true);
    expect(canServer(principal, 'server.share', TARGET)).toBe(true);
  });

  it('expands admin.read into read-only grants', () => {
    const { principal } = adapt(fixture([{ id: 'r1', name: 'Read admin', permissions: ['admin.read'] }]));
    expect(canPanel(principal, 'settings.read')).toBe(true);
    expect(canPanel(principal, 'settings.write')).toBe(false);
    expect(canNode(principal, 'node.read', 'node9')).toBe(true);
    expect(canNode(principal, 'node.update', 'node9')).toBe(false);
    expect(canServer(principal, 'server.read', TARGET)).toBe(true);
    expect(canServer(principal, 'file.write', TARGET)).toBe(false);
  });

  it('normalizes share aliases and drops admin values with an issue', () => {
    const { principal, issues } = adapt(fixture([{ id: 'r1', name: 'Empty', permissions: [] }], {
      shares: [
        { id: 's1', userId: 'user1', serverId: 'srv1', serverOwnerId: 'owner1', permissions: ['server.stop'] },
        { id: 's2', userId: 'user1', serverId: 'srv2', serverOwnerId: 'owner2', permissions: ['admin.write'] },
      ],
    }));
    expect(canServer(principal, 'server.stop', TARGET)).toBe(true);
    expect(canServer(principal, 'server.kill', TARGET)).toBe(true);
    expect(canServer(principal, 'server.start', { ...TARGET, id: 'srv2' })).toBe(false);
    expect(issues).toContain('RETIRED_PERMISSION');
  });
});

describe('legacy API-key adaptation', () => {
  it('intersects scoped keys instead of rejecting over-scoped keys wholesale', () => {
    const user = adapt(fixture([{ id: 'r1', name: 'User', permissions: ['file.read', 'file.write'] }]));
    const key = adaptLegacyApiKey({ id: 'key1', now: NOW, allPermissions: false, permissions: ['file.read', 'server.delete'] });
    const principal: Principal = { user: user.principal.user, key: { allPermissions: false, compiled: compileKey(key.value) } };
    expect(canServer(principal, 'file.read', TARGET)).toBe(true);
    expect(canServer(principal, 'file.write', TARGET)).toBe(false);
    expect(canServer(principal, 'server.delete', TARGET)).toBe(false);
  });

  it('maps key node permissions to a null-target ceiling restricted by the user', () => {
    const user = adapt(fixture([{ id: 'r1', name: 'User', permissions: ['node.read'] }], {
      nodeAssignments: [{ id: 'a1', nodeId: 'node1', userId: 'user1' }],
    }));
    const key = adaptLegacyApiKey({ id: 'key1', now: NOW, allPermissions: false, permissions: ['node.read', 'node.update'] });
    const principal: Principal = { user: user.principal.user, key: { allPermissions: false, compiled: compileKey(key.value) } };
    expect(canNode(principal, 'node.read', 'node1')).toBe(true);
    expect(canNode(principal, 'node.read', 'node2')).toBe(false);
    expect(key.issues).not.toContain('PAIRING_REQUIRED');
  });

  it('allPermissions inherits the live user answer', () => {
    const user = adapt(fixture([{ id: 'r1', name: 'User', permissions: ['file.write'] }]));
    const key = adaptLegacyApiKey({ id: 'key1', now: NOW, allPermissions: true, permissions: [] });
    const principal: Principal = { user: user.principal.user, key: { allPermissions: true, compiled: compileKey(key.value) } };
    expect(canServer(principal, 'file.write', TARGET)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Deterministic property comparison against the actual legacy pure decisions.
// ---------------------------------------------------------------------------

let seed = 0x5eed1234;
function random(): number {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 0x100000000;
}

function subset<T>(values: readonly T[]): T[] {
  return values.filter(() => random() > 0.55);
}

describe('legacy equivalence properties', () => {
  it('matches legacy server decisions across generated roles, grants, and shares', () => {
    const targets: ServerTarget[] = [
      { id: 'srv1', nodeId: 'node1', ownerId: 'owner1' },
      { id: 'srv2', nodeId: 'node2', ownerId: 'owner2' },
    ];
    const flatValues = [...SERVER_PERMISSIONS, 'server.create'];
    for (let index = 0; index < 40; index += 1) {
      const rolePermissions = subset(flatValues);
      const roleServerGrants = targets.map((target, targetIndex) => ({
        id: `sg-${index}-${targetIndex}`,
        roleId: 'r1',
        serverId: target.id,
        permissions: subset(SERVER_PERMISSIONS),
      })).filter(() => random() > 0.5);
      const roleNodeGrants = ['node1', 'node2'].map((nodeId, nodeIndex) => ({
        id: `ng-${index}-${nodeIndex}`,
        roleId: 'r1',
        nodeId,
        permissions: subset(SERVER_PERMISSIONS),
      })).filter(() => random() > 0.5);
      const shares = targets.map((target, targetIndex) => ({
        id: `s-${index}-${targetIndex}`,
        userId: 'user1',
        serverId: target.id,
        serverOwnerId: target.ownerId,
        permissions: subset(SERVER_PERMISSIONS),
      })).filter(() => random() > 0.65);
      const adapted = adapt(fixture([{ id: 'r1', name: 'Generated', permissions: rolePermissions }], {
        roleServerGrants,
        roleNodeGrants,
        shares,
      }));

      for (const target of targets) {
        const oldRolePermissions = mergeServerPermissions(
          rolePermissions,
          roleServerGrants.filter((grant) => grant.serverId === target.id).map((grant) => grant.permissions),
          roleNodeGrants.filter((grant) => grant.nodeId === null || grant.nodeId === target.nodeId).map((grant) => grant.permissions),
        );
        const share = shares.find((entry) => entry.serverId === target.id);
        for (const permission of SERVER_PERMISSIONS) {
          const oldAnswer = decideServerAccess({
            isOwner: false,
            hasExplicitServerAccess: share ? hasGrant(share.permissions, permission) : false,
            rolePermissions: oldRolePermissions,
            hasNodeAccess: false,
            requiredPermission: permission,
          }).allowed;
          const newAnswer = canServer(adapted.principal, permission, target);
          expect(newAnswer, `fixture ${index}, ${target.id}, ${permission}`).toBe(oldAnswer);
        }
      }
    }
  });

  it('matches legacy panel decisions across generated flat role grants', () => {
    const values = [...PANEL_PERMISSIONS, 'apikey.manage'];
    for (let index = 0; index < 40; index += 1) {
      const rolePermissions = subset(values);
      const adapted = adapt(fixture([{ id: 'r1', name: 'Generated', permissions: rolePermissions }]));
      for (const permission of PANEL_PERMISSIONS) {
        expect(canPanel(adapted.principal, permission), `fixture ${index}, ${permission}`)
          .toBe(hasGrant(rolePermissions, permission));
      }
    }
  });
});
