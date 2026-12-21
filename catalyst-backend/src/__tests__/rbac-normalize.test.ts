/**
 * Normalisation tests: write-time validation (families, scopes, retired
 * values, scoped strings, existence callback, protected-class expiry,
 * idempotency) and the separate explicit legacy expansion.
 *
 * Pure: no DB — entity existence is an injected callback.
 */
import { describe, expect, it } from 'vitest';
import {
  expandLegacyForMigration,
  expandLegacyShareForMigration,
  normalizeForWrite,
  normalizeShareForWrite,
} from '../lib/rbac/normalize.js';
import type { ExistsCallback, NormalizeIssueCode } from '../lib/rbac/normalize.js';
import {
  NODE_PERMISSIONS,
  PANEL_PERMISSIONS,
  SERVER_PERMISSIONS,
} from '../lib/rbac/vocabulary.js';
import type { GrantWriteInput } from '../lib/rbac/types.js';

const LATER = new Date('2027-01-01T00:00:00.000Z');

/** Existence callback over a fixed set of entity ids. */
function existsWith(nodes: readonly string[], servers: readonly string[]): ExistsCallback {
  return ({ kind, id }) => (kind === 'node' ? nodes.includes(id) : servers.includes(id));
}

const EXISTS = existsWith(['node1', 'node2'], ['srv1', 'srv2']);

function codes(issues: readonly { code: NormalizeIssueCode }[]): NormalizeIssueCode[] {
  return issues.map((i) => i.code);
}

function grant(
  scope: GrantWriteInput['scope'],
  permissions: readonly string[],
  target: { nodeId?: string | null; serverId?: string | null; expiresAt?: Date | null } = {},
): GrantWriteInput {
  return { scope, permissions, ...target };
}

describe('normalizeForWrite: families and scopes', () => {
  it('accepts canonical permissions of the matching family', () => {
    const result = normalizeForWrite([
      grant('panel', ['user.read', 'settings.write', 'server.create']),
      grant('node', ['node.read', 'node.create_servers'], { nodeId: 'node1' }),
      grant('node_servers', ['server.read', 'file.write'], { nodeId: 'node1' }),
      grant('server', ['server.read', 'server.share'], { serverId: 'srv1' }),
    ]);
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.grants).toHaveLength(4);
  });

  it('rejects out-of-family values per scope', () => {
    const result = normalizeForWrite([
      grant('panel', ['server.read', 'node.read']),
      grant('node', ['server.read', 'user.read'], { nodeId: 'node1' }),
      grant('node_servers', ['node.read'], { nodeId: 'node1' }),
      grant('server', ['user.read'], { serverId: 'srv1' }),
    ]);
    expect(result.ok).toBe(false);
    expect(result.grants).toEqual([]);
    expect(codes(result.issues)).toEqual([
      'FAMILY_MISMATCH',
      'FAMILY_MISMATCH',
      'FAMILY_MISMATCH',
      'FAMILY_MISMATCH',
      'FAMILY_MISMATCH',
      'FAMILY_MISMATCH',
    ]);
  });

  it('accepts * only in panel scope', () => {
    const panel = normalizeForWrite([grant('panel', ['*'])]);
    expect(panel.ok).toBe(true);
    expect(panel.grants[0]?.permissions).toEqual(['*']);

    const node = normalizeForWrite([grant('node', ['*'], { nodeId: 'node1' })]);
    expect(node.ok).toBe(false);
    expect(codes(node.issues)).toEqual(['FAMILY_MISMATCH']);
  });

  it('validates target shape per scope', () => {
    const result = normalizeForWrite([
      grant('panel', ['user.read'], { nodeId: 'node1' }),
      grant('panel', ['user.read'], { serverId: 'srv1' }),
      grant('node', ['node.read'], { serverId: 'srv1' }),
      grant('node_servers', ['server.read'], { serverId: 'srv1' }),
      grant('server', ['server.read']),
      grant('server', ['server.read'], { serverId: 'srv1', nodeId: 'node1' }),
    ]);
    expect(result.ok).toBe(false);
    expect(result.grants).toEqual([]);
    expect(codes(result.issues)).toEqual([
      'INVALID_TARGET',
      'INVALID_TARGET',
      'INVALID_TARGET',
      'INVALID_TARGET',
      'INVALID_TARGET',
      'INVALID_TARGET',
    ]);
  });

  it('allows null nodeId (all nodes) on node and node_servers scopes', () => {
    const result = normalizeForWrite([
      grant('node', ['node.read'], { nodeId: null }),
      grant('node_servers', ['server.read'], { nodeId: null }),
    ]);
    expect(result.ok).toBe(true);
    expect(result.grants.map((g) => g.nodeId)).toEqual([null, null]);
  });

  it('drops empty-permission grants silently', () => {
    const result = normalizeForWrite([grant('panel', [])]);
    expect(result.ok).toBe(true);
    expect(result.grants).toEqual([]);
  });
});

describe('normalizeForWrite: retired and unknown values', () => {
  it('rejects every retired value in every scope', () => {
    const retired = ['admin.read', 'admin.write', 'apikey.manage', 'node.assign', 'node.server_manage'];
    for (const value of retired) {
      const result = normalizeForWrite([
        grant('panel', [value]),
        grant('node', [value], { nodeId: 'node1' }),
        grant('server', [value], { serverId: 'srv1' }),
      ]);
      expect(result.ok, value).toBe(false);
      expect(result.grants, value).toEqual([]);
      expect(codes(result.issues).every((c) => c === 'RETIRED_PERMISSION'), value).toBe(true);
      expect(codes(result.issues)).toHaveLength(3);
    }
  });

  it('rejects unknown values', () => {
    const result = normalizeForWrite([grant('panel', ['plugin.foo', 'user.read'])]);
    expect(result.ok).toBe(false);
    expect(codes(result.issues)).toEqual(['UNKNOWN_PERMISSION']);
    // The valid value survives; only the unknown one is dropped.
    expect(result.grants).toHaveLength(1);
    expect(result.grants[0]?.permissions).toEqual(['user.read']);
  });

  it('preserves only unscoped unknown panel tokens on the migration read-back path', () => {
    const result = normalizeForWrite(
      [grant('panel', ['plugin.panel_token', 'plugin.special:s1', 'user.read'])],
      { preserveUnknownPanelTokens: true },
    );
    expect(result.ok).toBe(false);
    expect(result.grants).toHaveLength(1);
    expect(result.grants[0]?.permissions).toEqual(['plugin.panel_token', 'user.read']);
    expect(result.preservedUnknown).toEqual(['plugin.panel_token']);
    expect(codes(result.issues)).toEqual(['SCOPED_PANEL_STRING']);
    expect(result.issues[0]).toMatchObject({ permission: 'plugin.special:s1', target: 's1' });
  });

  it('rejects malformed strings', () => {
    const result = normalizeForWrite([grant('panel', ['user.read:', ':x', ''])]);
    expect(result.ok).toBe(false);
    expect(codes(result.issues)).toEqual([
      'UNKNOWN_PERMISSION',
      'UNKNOWN_PERMISSION',
      'UNKNOWN_PERMISSION',
    ]);
  });

  it('does NOT expand legacy aliases on new writes (exact canonical only)', () => {
    // server.stop is canonical and independent: no server.kill is added.
    const result = normalizeForWrite([grant('server', ['server.stop'], { serverId: 'srv1' })]);
    expect(result.ok).toBe(true);
    expect(result.grants[0]?.permissions).toEqual(['server.stop']);
  });
});

describe('normalizeForWrite: scoped strings', () => {
  it('rejects scoped panel strings, never widens them', () => {
    const result = normalizeForWrite([
      grant('panel', ['user.read:x']),
      grant('panel', ['node.read:node1']),
      grant('panel', ['*:x']),
    ]);
    expect(result.ok).toBe(false);
    expect(result.grants).toEqual([]);
    expect(codes(result.issues)).toEqual([
      'SCOPED_PANEL_STRING',
      'SCOPED_PANEL_STRING',
      'SCOPED_PANEL_STRING',
    ]);
  });

  it('accepts scoped node strings matching the grant target', () => {
    const result = normalizeForWrite(
      [grant('node', ['node.update:node1', 'node.read'], { nodeId: 'node1' })],
      { exists: EXISTS },
    );
    expect(result.ok).toBe(true);
    expect(result.grants[0]?.permissions).toEqual(['node.update', 'node.read']);
  });

  it('rejects scoped strings whose target mismatch the grant', () => {
    const result = normalizeForWrite(
      [grant('node', ['node.update:node2'], { nodeId: 'node1' })],
      { exists: EXISTS },
    );
    expect(result.ok).toBe(false);
    expect(codes(result.issues)).toEqual(['SCOPED_TARGET_MISMATCH']);
  });

  it('rejects scoped strings on all-target (null) grants', () => {
    const result = normalizeForWrite([grant('node', ['node.update:node1'], { nodeId: null })]);
    expect(result.ok).toBe(false);
    expect(codes(result.issues)).toEqual(['SCOPED_TARGET_MISMATCH']);
  });

  it('validates scoped server strings against the existence callback', () => {
    const okResult = normalizeForWrite(
      [grant('server', ['file.read:srv1'], { serverId: 'srv1' })],
      { exists: EXISTS },
    );
    expect(okResult.ok).toBe(true);
    expect(okResult.grants[0]?.permissions).toEqual(['file.read']);

    const missing = normalizeForWrite(
      [grant('server', ['file.read:srv9'], { serverId: 'srv9' })],
      { exists: EXISTS },
    );
    expect(missing.ok).toBe(false);
    expect(codes(missing.issues)).toEqual(['TARGET_NOT_FOUND']);
  });

  it('treats node_servers scoped targets as node ids', () => {
    const result = normalizeForWrite(
      [grant('node_servers', ['server.read:node1'], { nodeId: 'node1' })],
      { exists: EXISTS },
    );
    expect(result.ok).toBe(true);
    expect(result.grants[0]?.permissions).toEqual(['server.read']);
  });

  it('rejects scoped strings of the wrong family for the scope', () => {
    const result = normalizeForWrite(
      [grant('node', ['server.read:node1'], { nodeId: 'node1' })],
      { exists: EXISTS },
    );
    expect(result.ok).toBe(false);
    expect(codes(result.issues)).toEqual(['FAMILY_MISMATCH']);
  });
});

describe('normalizeForWrite: existence callback', () => {
  it('rejects grants targeting missing entities', () => {
    const result = normalizeForWrite(
      [
        grant('node', ['node.read'], { nodeId: 'node9' }),
        grant('node_servers', ['server.read'], { nodeId: 'node9' }),
        grant('server', ['server.read'], { serverId: 'srv9' }),
      ],
      { exists: EXISTS },
    );
    expect(result.ok).toBe(false);
    expect(result.grants).toEqual([]);
    expect(codes(result.issues)).toEqual(['TARGET_NOT_FOUND', 'TARGET_NOT_FOUND', 'TARGET_NOT_FOUND']);
  });

  it('accepts existing targets and skips validation without a callback', () => {
    const withCallback = normalizeForWrite(
      [grant('node', ['node.read'], { nodeId: 'node1' }), grant('server', ['server.read'], { serverId: 'srv1' })],
      { exists: EXISTS },
    );
    expect(withCallback.ok).toBe(true);

    const withoutCallback = normalizeForWrite([
      grant('node', ['node.read'], { nodeId: 'anything' }),
      grant('server', ['server.read'], { serverId: 'anything' }),
    ]);
    expect(withoutCallback.ok).toBe(true);
  });
});

describe('normalizeForWrite: protected-class expiry', () => {
  it('rejects expiring grants holding *, role.update, user.set_roles or settings.write', () => {
    for (const permission of ['*', 'role.update', 'user.set_roles', 'settings.write']) {
      const result = normalizeForWrite([grant('panel', [permission], { expiresAt: LATER })]);
      expect(result.ok, permission).toBe(false);
      expect(result.grants, permission).toEqual([]);
      expect(codes(result.issues), permission).toEqual(['PROTECTED_CLASS_EXPIRY']);
    }
  });

  it('allows expiry on non-protected grants, including settings.read', () => {
    const result = normalizeForWrite([
      grant('panel', ['settings.read', 'user.read'], { expiresAt: LATER }),
      grant('server', ['server.read'], { serverId: 'srv1', expiresAt: LATER }),
    ]);
    expect(result.ok).toBe(true);
    expect(result.grants[0]?.expiresAt).toEqual(LATER);
  });

  it('rejects invalid expiry dates fail-closed', () => {
    const result = normalizeForWrite([
      grant('panel', ['user.read'], { expiresAt: new Date(Number.NaN) }),
    ]);
    expect(result.ok).toBe(false);
    expect(codes(result.issues)).toEqual(['INVALID_EXPIRY']);
    expect(result.grants).toEqual([]);
  });
});

describe('normalizeForWrite: merging and idempotency', () => {
  it('unions duplicate grants with the same target and expiry', () => {
    const result = normalizeForWrite([
      grant('panel', ['user.read', 'role.read']),
      grant('panel', ['role.read', 'user.create']),
      grant('node', ['node.read'], { nodeId: 'node1' }),
      grant('node', ['node.update'], { nodeId: 'node1' }),
    ]);
    expect(result.ok).toBe(true);
    expect(result.grants).toHaveLength(2);
    expect(result.grants[0]).toMatchObject({
      scope: 'panel',
      permissions: ['user.read', 'role.read', 'user.create'],
    });
    expect(result.grants[1]).toMatchObject({
      scope: 'node',
      nodeId: 'node1',
      permissions: ['node.read', 'node.update'],
    });
  });

  it('keeps grants with different expiries separate', () => {
    const result = normalizeForWrite([
      grant('panel', ['user.read'], { expiresAt: LATER }),
      grant('panel', ['user.read']),
    ]);
    expect(result.grants).toHaveLength(2);
  });

  it('is idempotent', () => {
    const first = normalizeForWrite(
      [
        grant('panel', ['user.read', 'user.read', 'role.read']),
        grant('panel', ['user.create']),
        grant('node', ['node.read', 'node.update:node1'], { nodeId: 'node1' }),
        grant('server', ['file.read:srv1', 'file.write'], { serverId: 'srv1' }),
        grant('panel', ['admin.read']), // dropped + reported
      ],
      { exists: EXISTS },
    );
    expect(first.ok).toBe(false);
    const second = normalizeForWrite(first.grants, { exists: EXISTS });
    expect(second.ok).toBe(true);
    expect(second.issues).toEqual([]);
    expect(second.grants).toEqual(first.grants);
  });
});

describe('normalizeShareForWrite', () => {
  it('accepts server-family values only', () => {
    const ok = normalizeShareForWrite({ serverId: 'srv1', permissions: ['server.read', 'file.write'] });
    expect(ok.ok).toBe(true);
    expect(ok.grants[0]).toMatchObject({ scope: 'server', serverId: 'srv1' });
  });

  it('drops and reports out-of-family values without expanding them', () => {
    const result = normalizeShareForWrite({
      serverId: 'srv1',
      permissions: ['server.read', 'user.read', 'node.update', 'admin.write', 'apikey.manage', 'plugin.x'],
    });
    expect(result.ok).toBe(false);
    expect(result.grants[0]?.permissions).toEqual(['server.read']);
    expect(codes(result.issues)).toEqual([
      'OUT_OF_FAMILY_SHARE',
      'OUT_OF_FAMILY_SHARE',
      'RETIRED_PERMISSION',
      'RETIRED_PERMISSION',
      'UNKNOWN_PERMISSION',
    ]);
  });

  it('validates the server target through the existence callback', () => {
    const result = normalizeShareForWrite(
      { serverId: 'srv9', permissions: ['server.read'] },
      { exists: EXISTS },
    );
    expect(result.ok).toBe(false);
    expect(codes(result.issues)).toEqual(['TARGET_NOT_FOUND']);
  });
});

describe('expandLegacyForMigration', () => {
  it('maps * to a panel superuser grant', () => {
    const result = expandLegacyForMigration(['*']);
    expect(result.issues).toEqual([]);
    expect(result.grants).toEqual([
      { scope: 'panel', nodeId: null, serverId: null, permissions: ['*'], expiresAt: null },
    ]);
  });

  it('rejects scoped *', () => {
    const result = expandLegacyForMigration(['*:x']);
    expect(codes(result.issues)).toEqual(['INVALID_TARGET']);
    expect(result.grants).toEqual([]);
  });

  it('expands admin.write into full panel + all-node + all-server grants', () => {
    const result = expandLegacyForMigration(['admin.write']);
    expect(result.issues).toEqual([]);
    const panel = result.grants.find((g) => g.scope === 'panel');
    const node = result.grants.find((g) => g.scope === 'node');
    const nodeServers = result.grants.find((g) => g.scope === 'node_servers');
    expect(panel?.permissions.sort()).toEqual([...PANEL_PERMISSIONS].sort());
    expect(node?.permissions.sort()).toEqual([...NODE_PERMISSIONS].sort());
    expect(node?.nodeId).toBeNull();
    expect(nodeServers?.permissions.sort()).toEqual([...SERVER_PERMISSIONS].sort());
    expect(nodeServers?.permissions).toContain('server.share');
    expect(nodeServers?.nodeId).toBeNull();
  });

  it('expands admin.read into explicit read grants incl. settings.read and apikey.read_all', () => {
    const result = expandLegacyForMigration(['admin.read']);
    const panel = result.grants.find((g) => g.scope === 'panel');
    const node = result.grants.find((g) => g.scope === 'node');
    const nodeServers = result.grants.find((g) => g.scope === 'node_servers');
    expect(panel?.permissions).toContain('settings.read');
    expect(panel?.permissions).toContain('apikey.read_all');
    expect(panel?.permissions).not.toContain('settings.write');
    expect(panel?.permissions).not.toContain('user.create');
    expect(node?.permissions.sort()).toEqual(['node.read', 'node.view_stats']);
    expect(nodeServers?.permissions).toContain('server.read');
    expect(nodeServers?.permissions).toContain('backup.download');
    expect(nodeServers?.permissions).not.toContain('server.start');
    expect(nodeServers?.permissions).not.toContain('server.share');
  });

  it('maps apikey.manage and node.assign to their canonical replacements', () => {
    const result = expandLegacyForMigration(['apikey.manage', 'node.assign']);
    expect(result.issues).toEqual([]);
    const panel = result.grants.find((g) => g.scope === 'panel');
    expect(panel?.permissions.sort()).toEqual(['apikey.read', 'apikey.write', 'node.grant_access'].sort());
  });

  it('reports unscoped node.server_manage as pairing-required, expands scoped ones', () => {
    const unscoped = expandLegacyForMigration(['node.server_manage']);
    expect(codes(unscoped.issues)).toEqual(['PAIRING_REQUIRED']);
    expect(unscoped.grants).toEqual([]);
    expect(unscoped.legacyNodeManage).toBe(true);

    const scoped = expandLegacyForMigration(['node.server_manage:node1'], { exists: EXISTS });
    expect(scoped.issues).toEqual([]);
    expect(scoped.grants).toHaveLength(1);
    expect(scoped.grants[0]).toMatchObject({ scope: 'node_servers', nodeId: 'node1' });
    expect(scoped.grants[0]?.permissions.sort()).toEqual([...SERVER_PERMISSIONS].sort());
    expect(scoped.grants[0]?.permissions).toContain('server.share');
  });

  it('expands legacy server.create into panel server.create plus all-server server.clone', () => {
    const result = expandLegacyForMigration(['server.create']);
    expect(result.issues).toEqual([]);
    const panel = result.grants.find((g) => g.scope === 'panel');
    const nodeServers = result.grants.find((g) => g.scope === 'node_servers');
    expect(panel?.permissions).toEqual(['server.create']);
    expect(nodeServers?.nodeId).toBeNull(); // all servers
    expect(nodeServers?.permissions).toEqual(['server.clone']);
  });

  it('additively expands server aliases but returns unscoped node permissions for pairing', () => {
    const result = expandLegacyForMigration(['server.stop', 'server.update', 'server.suspend', 'server.transfer', 'node.update']);
    const nodeServers = result.grants.filter((g) => g.scope === 'node_servers');
    const allServerPerms = nodeServers.flatMap((g) => g.permissions);
    expect(allServerPerms).toContain('server.stop');
    expect(allServerPerms).toContain('server.kill');
    expect(allServerPerms).toContain('server.startup');
    expect(allServerPerms).toContain('server.resources');
    expect(allServerPerms).toContain('server.network');
    expect(allServerPerms).toContain('server.storage');
    expect(allServerPerms).toContain('server.archive');
    expect(allServerPerms).toContain('server.migrate');
    expect(result.grants.some((g) => g.scope === 'node')).toBe(false);
    expect(result.nodePermissions.sort()).toEqual(['node.agent_control', 'node.update'].sort());
    expect(result.legacyNodeManage).toBe(true);
    expect(codes(result.issues)).toEqual(['PAIRING_REQUIRED']);
  });

  it('maps unscoped server-family values to all-server node_servers grants', () => {
    const result = expandLegacyForMigration(['file.read']);
    expect(result.grants).toEqual([
      { scope: 'node_servers', nodeId: null, serverId: null, permissions: ['file.read'], expiresAt: null },
    ]);
  });

  it('maps scoped node/server values to targeted grants with existence checks', () => {
    const result = expandLegacyForMigration(['node.read:node1', 'server.read:srv1'], { exists: EXISTS });
    expect(result.issues).toEqual([]);
    expect(result.grants).toContainEqual({
      scope: 'node',
      nodeId: 'node1',
      serverId: null,
      permissions: ['node.read'],
      expiresAt: null,
    });
    expect(result.grants).toContainEqual({
      scope: 'server',
      nodeId: null,
      serverId: 'srv1',
      permissions: ['server.read'],
      expiresAt: null,
    });

    const missing = expandLegacyForMigration(['node.read:node9', 'server.read:srv9'], { exists: EXISTS });
    expect(codes(missing.issues)).toEqual(['TARGET_NOT_FOUND', 'TARGET_NOT_FOUND']);
    expect(missing.grants).toEqual([]);
  });

  it('keeps scoped legacy aliases narrow', () => {
    const result = expandLegacyForMigration(['node.update:node1', 'server.stop:srv1'], { exists: EXISTS });
    expect(result.issues).toEqual([]);
    expect(result.grants).toContainEqual({
      scope: 'node',
      nodeId: 'node1',
      serverId: null,
      permissions: ['node.update'],
      expiresAt: null,
    });
    expect(result.grants).toContainEqual({
      scope: 'server',
      nodeId: null,
      serverId: 'srv1',
      permissions: ['server.stop'],
      expiresAt: null,
    });
  });

  it('drops scoped panel strings, never widens them', () => {
    const result = expandLegacyForMigration(['user.read:x', 'admin.write:node1']);
    expect(codes(result.issues)).toEqual(['SCOPED_PANEL_STRING', 'SCOPED_PANEL_STRING']);
    expect(result.grants).toEqual([]);
  });

  it('reports unknown values and drops them by default', () => {
    const result = expandLegacyForMigration(['plugin.foo']);
    expect(codes(result.issues)).toEqual(['UNKNOWN_PERMISSION']);
    expect(result.grants).toEqual([]);
  });

  it('can keep unknown values verbatim in panel when explicitly requested', () => {
    const result = expandLegacyForMigration(['plugin.foo'], { keepUnknownInPanel: true });
    expect(codes(result.issues)).toEqual(['UNKNOWN_PERMISSION']);
    expect(result.grants).toContainEqual({
      scope: 'panel',
      nodeId: null,
      serverId: null,
      permissions: ['plugin.foo'],
      expiresAt: null,
    });
  });

  it('drops scoped unknown plugin tokens instead of widening them panel-wide', () => {
    const result = expandLegacyForMigration(['plugin.foo:srv1'], { keepUnknownInPanel: true });
    expect(codes(result.issues)).toEqual(['SCOPED_PANEL_STRING']);
    expect(result.issues[0]).toMatchObject({ permission: 'plugin.foo:srv1', target: 'srv1' });
    expect(result.grants).toEqual([]);
  });

  it('unions duplicate wildcard rows', () => {
    const result = expandLegacyForMigration(['server.stop', 'server.kill']);
    const nodeServers = result.grants.filter((g) => g.scope === 'node_servers');
    expect(nodeServers).toHaveLength(1);
    expect(nodeServers[0]?.permissions.sort()).toEqual(['server.kill', 'server.stop'].sort());
  });
});

describe('expandLegacyShareForMigration', () => {
  it('keeps server-family values and additively expands legacy splits', () => {
    const result = expandLegacyShareForMigration('srv1', ['server.read', 'server.stop']);
    expect(result.issues).toEqual([]);
    expect(result.permissions.sort()).toEqual(['server.kill', 'server.read', 'server.stop'].sort());
  });

  it('drops out-of-family, retired and unknown values without admin expansion', () => {
    const result = expandLegacyShareForMigration('srv1', [
      'server.read',
      'user.read',
      'node.update',
      'admin.read',
      'admin.write',
      'apikey.manage',
      'node.server_manage',
      'plugin.foo',
    ]);
    expect(result.permissions).toEqual(['server.read']);
    expect(codes(result.issues)).toEqual([
      'OUT_OF_FAMILY_SHARE',
      'OUT_OF_FAMILY_SHARE',
      'RETIRED_PERMISSION',
      'RETIRED_PERMISSION',
      'RETIRED_PERMISSION',
      'RETIRED_PERMISSION',
      'UNKNOWN_PERMISSION',
    ]);
    // No admin.expand: nothing but server.read survives.
    expect(result.permissions).not.toContain('settings.read');
    expect(result.permissions).not.toContain('server.share');
  });

  it('enforces scoped strings against the share server', () => {
    const mismatch = expandLegacyShareForMigration('srv1', ['file.read:srv2']);
    expect(codes(mismatch.issues)).toEqual(['SCOPED_TARGET_MISMATCH']);
    expect(mismatch.permissions).toEqual([]);

    const match = expandLegacyShareForMigration('srv1', ['file.read:srv1'], { exists: EXISTS });
    expect(match.issues).toEqual([]);
    expect(match.permissions).toEqual(['file.read']);

    const missing = expandLegacyShareForMigration('srv1', ['file.read:srv1'], {
      exists: existsWith(['node1'], []),
    });
    expect(codes(missing.issues)).toEqual(['TARGET_NOT_FOUND']);
  });
});
