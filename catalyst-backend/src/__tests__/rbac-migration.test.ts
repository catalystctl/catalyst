import { describe, expect, it } from 'vitest';
import {
  applyPlanToSnapshot,
  buildRbacMigrationPlan,
  canonicalizeJson,
  checksumRbacSnapshot,
  deterministicPersonalRoleId,
  GRANT_WRITE_ID_PREFIX,
  PERSONAL_ROLE_ID_PREFIX,
  type RbacMigrationSnapshot,
  type SnapshotRole,
  type SnapshotUser,
} from '../lib/rbac/migration.js';
import { compilePrincipal } from '../lib/rbac/compile.js';
import { adaptLegacyApiKey } from '../lib/rbac/legacy.js';
import { SERVER_PERMISSIONS } from '../lib/rbac/vocabulary.js';

const NOW = new Date('2026-06-01T00:00:00.000Z');
const T1 = new Date('2026-06-08T00:00:00.000Z');
const T2 = new Date('2026-06-15T00:00:00.000Z');

function user(id: string, roleIds: string[] = [], extra: Partial<SnapshotUser> = {}): SnapshotUser {
  return { id, username: id, banned: false, lockedUntil: null, roleIds, ...extra };
}

function role(id: string, permissions: string[] = [], extra: Partial<SnapshotRole> = {}): SnapshotRole {
  return {
    id,
    name: id,
    permissions,
    personalForUserId: null,
    migratedFrom: [],
    administratorLevel: false,
    grants: [],
    serverGrants: [],
    nodeGrants: [],
    ...extra,
  };
}

function snapshot(partial: Partial<RbacMigrationSnapshot>): RbacMigrationSnapshot {
  return {
    users: [],
    roles: [],
    nodeAssignments: [],
    servers: [],
    shares: [],
    invites: [],
    apiKeys: [],
    nodeIds: [],
    ...partial,
  };
}

function writesFor(plan: ReturnType<typeof buildRbacMigrationPlan>, roleId: string) {
  return plan.grantWrites.filter((write) => write.roleId === roleId);
}

describe('node pairing: same-role vs cross-role', () => {
  it('writes same-role pairing from the role OWN node permissions plus read/view_stats', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('u1', ['r1'])],
        roles: [role('r1', ['node.update'])],
        nodeAssignments: [{ id: 'a1', nodeId: 'n1', userId: null, roleId: 'r1', expiresAt: null }],
        nodeIds: ['n1'],
      }),
      NOW,
    );
    const writes = writesFor(plan, 'r1');
    const nodeWrite = writes.find((write) => write.scope === 'node');
    expect(nodeWrite).toBeDefined();
    expect(nodeWrite?.nodeId).toBe('n1');
    // node.update expands additively to node.agent_control; read/view_stats
    // added; legacy manage adds node.create_servers + node.agent_control.
    expect(nodeWrite?.permissions).toEqual([
      'node.agent_control',
      'node.create_servers',
      'node.read',
      'node.update',
      'node.view_stats',
    ]);
    expect(nodeWrite?.expiresAt).toBeNull();
    expect(nodeWrite?.origins).toEqual(['role-pairing']);
    // node.update is legacy manage → full node_servers on the same target.
    const serversWrite = writes.find((write) => write.scope === 'node_servers');
    expect(serversWrite?.permissions).toEqual([...SERVER_PERMISSIONS].sort());
    // The same-role grant covers the whole union → no personal remainder.
    expect(plan.personalRoles).toEqual([]);
    expect(plan.unexplainedDifferences).toEqual([]);
  });

  it('snapshots the cross-role remainder into the personal Direct access role', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('u1', ['r1', 'r2'])],
        roles: [role('r1', ['node.update']), role('r2', ['node.read'])],
        // Only r2 is assigned; legacy pairs the assignment with r1's permissions.
        nodeAssignments: [{ id: 'a1', nodeId: 'n1', userId: null, roleId: 'r2', expiresAt: null }],
        nodeIds: ['n1'],
      }),
      NOW,
    );
    // Same-role pairing: r2 gets only its own node permissions.
    const r2Writes = writesFor(plan, 'r2');
    expect(r2Writes.find((write) => write.scope === 'node')?.permissions).toEqual(['node.read', 'node.view_stats']);
    expect(r2Writes.find((write) => write.scope === 'node_servers')).toBeUndefined();
    // r1 has no assignment → no pairing grants at all.
    expect(writesFor(plan, 'r1')).toEqual([]);

    // The missing remainder lands in the personal role.
    expect(plan.personalRoles).toHaveLength(1);
    const personal = plan.personalRoles[0];
    expect(personal.roleId).toBe(deterministicPersonalRoleId('u1'));
    expect(personal.create).toBe(true);
    expect(personal.migratedFrom).toEqual(['r1', 'r2']);
    const personalWrites = writesFor(plan, personal.roleId);
    const nodeWrite = personalWrites.find((write) => write.scope === 'node');
    // Cross-role manage adds node.create_servers + node.agent_control to the union.
    expect(nodeWrite?.permissions).toEqual(['node.agent_control', 'node.create_servers', 'node.update']);
    expect(nodeWrite?.origins).toEqual(['personal-remainder']);
    // Cross-role manage: r1 manages, so the legacy union had full servers.
    const serversWrite = personalWrites.find((write) => write.scope === 'node_servers');
    expect(serversWrite?.permissions).toEqual([...SERVER_PERMISSIONS].sort());

    // Equivalence proof: legacy adaptLegacyUser compile == migrated compile.
    expect(plan.unexplainedDifferences).toEqual([]);
    expect(plan.notes.some((note) => note.kind === 'rbac-cross-role-remainder')).toBe(true);
    const snapshotChange = plan.intentionalChanges.find((change) => change.id === 'cross-role-pairing-snapshot');
    expect(snapshotChange?.entries).toHaveLength(1);
  });

  it('grants read/view_stats on direct assignments even with no node permissions anywhere', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('u1', ['r1'])],
        roles: [role('r1', ['user.read'])],
        nodeAssignments: [{ id: 'a1', nodeId: 'n1', userId: 'u1', roleId: null, expiresAt: null }],
        nodeIds: ['n1'],
      }),
      NOW,
    );
    const personal = plan.personalRoles[0];
    expect(personal).toBeDefined();
    const nodeWrite = writesFor(plan, personal.roleId).find((write) => write.scope === 'node');
    expect(nodeWrite?.permissions).toEqual(['node.read', 'node.view_stats']);
    expect(plan.unexplainedDifferences).toEqual([]);
  });
});

describe('expiry handling', () => {
  it('tags pairing and remainder grants with the assignment expiry', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('u1', ['r1', 'r2'])],
        roles: [role('r1', ['node.update']), role('r2', ['node.read'])],
        nodeAssignments: [{ id: 'a1', nodeId: 'n1', userId: null, roleId: 'r2', expiresAt: T1 }],
        nodeIds: ['n1'],
      }),
      NOW,
    );
    expect(writesFor(plan, 'r2').find((write) => write.scope === 'node')?.expiresAt).toEqual(T1);
    const personal = plan.personalRoles[0];
    for (const write of writesFor(plan, personal.roleId)) {
      expect(write.expiresAt).toEqual(T1);
    }
    expect(plan.unexplainedDifferences).toEqual([]);
  });

  it('uses the latest assignment expiry and stays equivalent at every boundary', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('u1', ['r1'])],
        roles: [role('r1', ['node.read'])],
        nodeAssignments: [
          { id: 'a1', nodeId: 'n1', userId: null, roleId: 'r1', expiresAt: T1 },
          { id: 'a2', nodeId: 'n1', userId: 'u1', roleId: null, expiresAt: T2 },
        ],
        nodeIds: ['n1'],
      }),
      NOW,
    );
    // Role pairing expires at T1; the personal remainder carries the union
    // until the latest expiry T2 (the direct assignment keeps legacy access
    // alive between T1 and T2).
    expect(writesFor(plan, 'r1').find((write) => write.scope === 'node')?.expiresAt).toEqual(T1);
    const personal = plan.personalRoles[0];
    const remainder = writesFor(plan, personal.roleId).find((write) => write.scope === 'node');
    expect(remainder?.expiresAt).toEqual(T2);
    expect(remainder?.permissions).toEqual(['node.read', 'node.view_stats']);
    // Dry run evaluated now, T1 and T2: no unexplained difference.
    expect(plan.unexplainedDifferences).toEqual([]);
    const evaluatedAt = new Set(plan.differences.map((difference) => difference.at));
    expect(evaluatedAt.size).toBe(0); // no differences at all in this fixture
  });

  it('merges duplicate role/target rows: null expiry wins, otherwise latest', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('u1', ['r1'])],
        roles: [role('r1', ['node.read'])],
        nodeAssignments: [
          { id: 'a1', nodeId: null, userId: null, roleId: 'r1', expiresAt: T1 },
          { id: 'a2', nodeId: null, userId: null, roleId: 'r1', expiresAt: null },
        ],
        nodeIds: ['n1'],
      }),
      NOW,
    );
    const nodeWrites = writesFor(plan, 'r1').filter((write) => write.scope === 'node');
    expect(nodeWrites).toHaveLength(1);
    expect(nodeWrites[0].expiresAt).toBeNull();
    expect(nodeWrites[0].nodeId).toBeNull();
    expect(plan.unexplainedDifferences).toEqual([]);
  });

  it('F1 scenario A: expiring pre-existing row + null-expiry draft → row unchanged, review note, blocking difference', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('u1', ['r1'])],
        roles: [
          role('r1', ['node.read'], {
            grants: [
              {
                id: 'existing-1',
                roleId: 'r1',
                scope: 'node',
                nodeId: 'n1',
                serverId: null,
                permissions: ['node.delete'],
                expiresAt: T2,
              },
            ],
          }),
        ],
        // Null-expiry assignment → null-expiry pairing draft on the same key.
        nodeAssignments: [{ id: 'a1', nodeId: 'n1', userId: null, roleId: 'r1', expiresAt: null }],
        nodeIds: ['n1'],
      }),
      NOW,
    );
    // The pre-existing row must NOT be erased (null) or moved: no write for that key.
    const keyWrites = plan.grantWrites.filter(
      (write) => write.roleId === 'r1' && write.scope === 'node' && write.nodeId === 'n1',
    );
    expect(keyWrites).toEqual([]);
    // Explicit review issue + blocking dry-run difference.
    const reviewNote = plan.notes.find((note) => note.kind === 'rbac-grant-expiry-conflict');
    expect(reviewNote?.detail).toMatchObject({
      existingGrantId: 'existing-1',
      existingExpiresAt: T2.toISOString(),
      draftExpiresAt: null,
    });
    const blocking = plan.unexplainedDifferences.filter((difference) => difference.dimension === 'grant-expiry-conflict');
    expect(blocking).toHaveLength(1);
    expect(blocking[0].intentionalId).toBeNull();
  });

  it('F1 scenario B: pre-existing expiry T2 + draft expiry T3 → conflict, never moved', () => {
    const T3 = new Date('2026-07-01T00:00:00.000Z');
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('u1', ['r1'])],
        roles: [
          role('r1', ['node.read'], {
            grants: [
              {
                id: 'existing-1',
                roleId: 'r1',
                scope: 'node',
                nodeId: 'n1',
                serverId: null,
                permissions: ['node.delete'],
                expiresAt: T2,
              },
            ],
          }),
        ],
        nodeAssignments: [{ id: 'a1', nodeId: 'n1', userId: null, roleId: 'r1', expiresAt: T3 }],
        nodeIds: ['n1'],
      }),
      NOW,
    );
    expect(
      plan.grantWrites.filter((write) => write.roleId === 'r1' && write.scope === 'node' && write.nodeId === 'n1'),
    ).toEqual([]);
    const reviewNote = plan.notes.find((note) => note.kind === 'rbac-grant-expiry-conflict');
    expect(reviewNote?.detail).toMatchObject({
      existingExpiresAt: T2.toISOString(),
      draftExpiresAt: T3.toISOString(),
    });
    expect(plan.unexplainedDifferences.some((difference) => difference.dimension === 'grant-expiry-conflict')).toBe(true);
  });

  it('F1: exact-expiry merges may proceed (permissions union, expiry untouched) + original saved for rollback', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('u1', ['r1'])],
        roles: [
          role('r1', ['node.read'], {
            grants: [
              {
                id: 'existing-1',
                roleId: 'r1',
                scope: 'node',
                nodeId: 'n1',
                serverId: null,
                permissions: ['node.delete'],
                expiresAt: T1,
              },
            ],
          }),
        ],
        nodeAssignments: [{ id: 'a1', nodeId: 'n1', userId: null, roleId: 'r1', expiresAt: T1 }],
        nodeIds: ['n1'],
      }),
      NOW,
    );
    const keyWrites = plan.grantWrites.filter(
      (write) => write.roleId === 'r1' && write.scope === 'node' && write.nodeId === 'n1',
    );
    expect(keyWrites).toHaveLength(1);
    expect(keyWrites[0].operation).toBe('update');
    expect(keyWrites[0].id).toBe('existing-1');
    expect(keyWrites[0].permissions).toEqual(['node.delete', 'node.read', 'node.view_stats']);
    expect(keyWrites[0].expiresAt).toEqual(T1); // never erased or moved
    expect(plan.notes.some((note) => note.kind === 'rbac-grant-expiry-conflict')).toBe(false);
    // F3: the original row values are saved for rollback.
    const original = plan.notes.find((note) => note.kind === 'rbac-grant-original');
    expect(original?.detail).toMatchObject({
      grantId: 'existing-1',
      permissions: ['node.delete'],
      expiresAt: T1.toISOString(),
    });
    expect(plan.unexplainedDifferences).toEqual([]);
  });

  it('F1: dry-run boundaries include pre-existing grant expiries sampled just after', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('u1', ['r1'])],
        roles: [
          role('r1', ['node.read'], {
            grants: [
              {
                id: 'existing-1',
                roleId: 'r1',
                scope: 'node',
                nodeId: 'n2',
                serverId: null,
                permissions: ['node.delete'],
                expiresAt: T1,
              },
            ],
          }),
        ],
        nodeAssignments: [{ id: 'a1', nodeId: 'n1', userId: null, roleId: 'r1', expiresAt: T2 }],
        nodeIds: ['n1', 'n2'],
      }),
      NOW,
    );
    expect(plan.dryRunEvaluatedAt).toContain(NOW.toISOString());
    expect(plan.dryRunEvaluatedAt).toContain(new Date(T1.getTime() + 1).toISOString());
    expect(plan.dryRunEvaluatedAt).toContain(new Date(T2.getTime() + 1).toISOString());
  });

  it('ignores assignments that already expired at now', () => {
    const past = new Date('2026-05-01T00:00:00.000Z');
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('u1', ['r1'])],
        roles: [role('r1', ['node.read'])],
        nodeAssignments: [{ id: 'a1', nodeId: 'n1', userId: null, roleId: 'r1', expiresAt: past }],
        nodeIds: ['n1'],
      }),
      NOW,
    );
    expect(writesFor(plan, 'r1')).toEqual([]);
    expect(plan.personalRoles).toEqual([]);
    expect(plan.unexplainedDifferences).toEqual([]);
  });
});

describe('shares', () => {
  const servers = [{ id: 's1', nodeId: 'n1', ownerId: 'owner1' }];

  it('preserves legitimate full-control shares', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('owner1'), user('u1')],
        servers,
        shares: [
          {
            id: 'sh1',
            userId: 'u1',
            serverId: 's1',
            permissions: [...SERVER_PERMISSIONS],
            grantedById: 'owner1',
            systemOwnerGrant: false,
          },
        ],
        nodeIds: ['n1'],
      }),
      NOW,
    );
    expect(plan.quarantines).toEqual([]);
    expect(plan.shareUpdates).toEqual([]);
    expect(plan.unexplainedDifferences).toEqual([]);
  });

  it('expands server aliases in place and saves the original for rollback', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('owner1'), user('u1')],
        servers,
        shares: [
          { id: 'sh1', userId: 'u1', serverId: 's1', permissions: ['server.stop'], grantedById: null, systemOwnerGrant: false },
        ],
        nodeIds: ['n1'],
      }),
      NOW,
    );
    expect(plan.shareUpdates).toHaveLength(1);
    expect(plan.shareUpdates[0].before).toEqual(['server.stop']);
    expect(plan.shareUpdates[0].after).toEqual(['server.kill', 'server.stop']);
    const note = plan.notes.find((entry) => entry.kind === 'rbac-share-original');
    expect(note?.detail).toMatchObject({ shareId: 'sh1', permissions: ['server.stop'] });
    expect(plan.unexplainedDifferences).toEqual([]);
  });

  it('drops and reports out-of-family values as an explicit intentional change', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('owner1'), user('u1')],
        servers,
        shares: [
          {
            id: 'sh1',
            userId: 'u1',
            serverId: 's1',
            permissions: ['node.read', 'server.read'],
            grantedById: null,
            systemOwnerGrant: false,
          },
        ],
        nodeIds: ['n1'],
      }),
      NOW,
    );
    expect(plan.shareUpdates[0].after).toEqual(['server.read']);
    expect(plan.shareUpdates[0].dropped.map((drop) => drop.value)).toEqual(['node.read']);
    const intentional = plan.intentionalChanges.find((change) => change.id === 'out-of-family-share-drops');
    expect(intentional?.entries).toHaveLength(1);
    expect(plan.unexplainedDifferences).toEqual([]);
  });

  it('quarantines only evidence-backed systemOwnerGrant owner rows', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('owner1'), user('u1'), user('u2')],
        servers,
        shares: [
          // Evidence: flag set AND user is the current owner → quarantine.
          {
            id: 'sh1',
            userId: 'owner1',
            serverId: 's1',
            permissions: ['server.read'],
            grantedById: null,
            systemOwnerGrant: true,
          },
          // Flag set but not the owner → kept and reported, never removed.
          {
            id: 'sh2',
            userId: 'u1',
            serverId: 's1',
            permissions: [...SERVER_PERMISSIONS],
            grantedById: null,
            systemOwnerGrant: true,
          },
          // Full set without the flag → legitimate full-control share, kept.
          {
            id: 'sh3',
            userId: 'u2',
            serverId: 's1',
            permissions: [...SERVER_PERMISSIONS],
            grantedById: null,
            systemOwnerGrant: false,
          },
        ],
        nodeIds: ['n1'],
      }),
      NOW,
    );
    expect(plan.quarantines.map((quarantine) => quarantine.shareId)).toEqual(['sh1']);
    expect(plan.shareUpdates.map((update) => update.shareId)).toEqual([]);
    expect(plan.issues.some((issue) => issue.message.includes('sh2'))).toBe(true);
    const intentional = plan.intentionalChanges.find((change) => change.id === 'owner-row-quarantine');
    expect(intentional?.entries).toHaveLength(1);
  });

  it('attributes row-exists visibility loss to the explicit intentional change', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('owner1'), user('u1')],
        servers,
        shares: [
          // Every value drops → the row no longer compiles to any grant.
          { id: 'sh1', userId: 'u1', serverId: 's1', permissions: ['node.read'], grantedById: null, systemOwnerGrant: false },
        ],
        nodeIds: ['n1'],
      }),
      NOW,
    );
    const visibility = plan.differences.filter((difference) => difference.dimension === 'server-visibility');
    expect(visibility.length).toBeGreaterThan(0);
    expect(visibility.every((difference) => difference.intentionalId === 'row-exists-share-visibility')).toBe(true);
    expect(plan.unexplainedDifferences).toEqual([]);
  });
});

describe('API keys', () => {
  it('converts legacy flat permissions to exact normalized grants JSON', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('u1')],
        apiKeys: [
          {
            id: 'k1',
            userId: 'u1',
            enabled: true,
            expiresAt: null,
            allPermissions: false,
            permissions: ['user.read', 'server.stop'],
            grants: null,
          },
        ],
      }),
      NOW,
    );
    expect(plan.apiKeyGrants).toHaveLength(1);
    const grants = plan.apiKeyGrants[0].grants;
    expect(grants).toEqual([
      { scope: 'panel', nodeId: null, serverId: null, permissions: ['user.read'], expiresAt: null },
      { scope: 'node_servers', nodeId: null, serverId: null, permissions: ['server.kill', 'server.stop'], expiresAt: null },
    ]);
    expect(plan.notes.some((note) => note.kind === 'rbac-apikey-original')).toBe(true);
    expect(plan.unexplainedDifferences).toEqual([]);
  });

  it('leaves allPermissions keys and already-migrated keys untouched', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('u1')],
        apiKeys: [
          { id: 'k1', userId: 'u1', enabled: true, expiresAt: null, allPermissions: true, permissions: [], grants: null },
          {
            id: 'k2',
            userId: 'u1',
            enabled: true,
            expiresAt: null,
            allPermissions: false,
            permissions: ['user.read'],
            grants: [{ scope: 'panel', nodeId: null, serverId: null, permissions: ['user.read'], expiresAt: null }],
          },
        ],
      }),
      NOW,
    );
    expect(plan.apiKeyGrants).toEqual([]);
  });
});

describe('checksum', () => {
  const base = snapshot({
    users: [user('u1', ['r1'])],
    roles: [role('r1', ['node.read', 'user.read'])],
    nodeAssignments: [{ id: 'a1', nodeId: 'n1', userId: null, roleId: 'r1', expiresAt: T1 }],
    nodeIds: ['n1'],
  });

  it('is deterministic and stable under array/permission reordering', () => {
    const first = checksumRbacSnapshot(base);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(checksumRbacSnapshot(base)).toBe(first);
    const shuffled: RbacMigrationSnapshot = {
      ...base,
      users: [...base.users].reverse(),
      roles: base.roles.map((entry) => ({ ...entry, permissions: [...entry.permissions].reverse() })),
      nodeIds: [...base.nodeIds].reverse(),
    };
    expect(checksumRbacSnapshot(shuffled)).toBe(first);
  });

  it('changes when any migration-relevant store changes (staleness detection)', () => {
    const first = checksumRbacSnapshot(base);
    const changedRole = snapshot({
      ...base,
      roles: base.roles.map((entry) => ({ ...entry, permissions: [...entry.permissions, 'node.delete'] })),
    });
    expect(checksumRbacSnapshot(changedRole)).not.toBe(first);
    const changedAssignment = snapshot({
      ...base,
      nodeAssignments: base.nodeAssignments.map((entry) => ({ ...entry, expiresAt: T2 })),
    });
    expect(checksumRbacSnapshot(changedAssignment)).not.toBe(first);
    const changedShare = snapshot({
      ...base,
      shares: [{ id: 'sh1', userId: 'u1', serverId: 's1', permissions: [], grantedById: null, systemOwnerGrant: false }],
    });
    expect(checksumRbacSnapshot(changedShare)).not.toBe(first);
  });

  it('postChecksum equals the checksum of the plan applied to the snapshot', () => {
    const plan = buildRbacMigrationPlan(base, NOW);
    const post = applyPlanToSnapshot(base, plan);
    expect(checksumRbacSnapshot(post)).toBe(plan.postChecksum);
    expect(plan.postChecksum).not.toBe(plan.checksum);
  });

  it('produces byte-identical plans for identical input', () => {
    const a = buildRbacMigrationPlan(base, NOW);
    const b = buildRbacMigrationPlan(base, NOW);
    expect(canonicalizeJson(a)).toBe(canonicalizeJson(b));
  });
});

describe('generated old-vs-new equivalence', () => {
  it('attributes every difference to an explicit intentional change', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [
          user('owner1'),
          user('u1', ['rAdmin', 'rScoped', 'rServerGrant', 'rNodeGrant']),
          user('u2', ['rStop']),
        ],
        roles: [
          role('rAdmin', ['admin.read']),
          role('rScoped', ['server.start:s1', 'node.read:n1']),
          role('rServerGrant', [], {
            serverGrants: [{ id: 'sg1', roleId: 'rServerGrant', serverId: 's1', permissions: ['file.read'] }],
          }),
          role('rNodeGrant', [], {
            nodeGrants: [{ id: 'ng1', roleId: 'rNodeGrant', nodeId: 'n1', permissions: ['backup.read'] }],
          }),
          role('rStop', ['server.stop']),
        ],
        servers: [
          { id: 's1', nodeId: 'n1', ownerId: 'owner1' },
          { id: 's2', nodeId: 'n2', ownerId: 'owner1' },
        ],
        shares: [
          { id: 'sh1', userId: 'u2', serverId: 's1', permissions: ['server.stop'], grantedById: 'owner1', systemOwnerGrant: false },
        ],
        invites: [
          {
            id: 'in1',
            serverId: 's1',
            email: 'new@example.com',
            permissions: ['server.update', 'node.read'],
            expiresAt: T2,
            acceptedAt: null,
            cancelledAt: null,
          },
        ],
        apiKeys: [
          {
            id: 'k1',
            userId: 'u2',
            enabled: true,
            expiresAt: null,
            allPermissions: false,
            permissions: ['server.stop', 'admin.read'],
            grants: null,
          },
        ],
        nodeIds: ['n1', 'n2'],
      }),
      NOW,
    );

    // Every observed difference is explicit; nothing unexplained blocks apply.
    expect(plan.unexplainedDifferences).toEqual([]);
    expect(plan.differences.length).toBeGreaterThan(0);
    expect(plan.differences.every((difference) => difference.intentionalId !== null)).toBe(true);

    // Owner exclusions surface for backup.pin / server.archive / server.suspend.
    const ownerDiffs = plan.differences.filter(
      (difference) => difference.userId === 'owner1' && difference.dimension === 'server',
    );
    const excluded = new Set(ownerDiffs.map((difference) => difference.permission));
    expect(excluded).toEqual(new Set(['backup.pin', 'server.archive', 'server.suspend']));
    expect(ownerDiffs.every((difference) => difference.intentionalId === 'owner-implicit-exclusions')).toBe(true);

    // Invite normalized in place with the original saved.
    expect(plan.inviteUpdates).toHaveLength(1);
    expect(plan.inviteUpdates[0].after).toEqual(
      ['server.network', 'server.resources', 'server.startup', 'server.storage', 'server.update'].sort(),
    );
    expect(plan.notes.some((note) => note.kind === 'rbac-invite-original')).toBe(true);

    // Role expansion produced grants for every legacy store.
    expect(writesFor(plan, 'rAdmin').length).toBeGreaterThan(0);
    expect(writesFor(plan, 'rScoped').some((write) => write.scope === 'server' && write.serverId === 's1')).toBe(true);
    expect(writesFor(plan, 'rScoped').some((write) => write.scope === 'node' && write.nodeId === 'n1')).toBe(true);
    expect(writesFor(plan, 'rServerGrant').some((write) => write.scope === 'server' && write.serverId === 's1')).toBe(true);
    expect(writesFor(plan, 'rNodeGrant').some((write) => write.scope === 'node_servers' && write.nodeId === 'n1')).toBe(true);
  });

  it('attributes the SFTP file.write widening when included', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('owner1'), user('u1', ['r1'])],
        roles: [role('r1', [], {
          serverGrants: [{ id: 'sg1', roleId: 'r1', serverId: 's1', permissions: ['file.write'] }],
        })],
        servers: [{ id: 's1', nodeId: 'n1', ownerId: 'owner1' }],
        nodeIds: ['n1'],
      }),
      NOW,
    );
    const sftp = plan.differences.filter((difference) => difference.dimension === 'sftp' && difference.userId === 'u1');
    expect(sftp.length).toBeGreaterThan(0);
    expect(sftp.every((difference) => difference.intentionalId === 'sftp-file-write-widening')).toBe(true);
    expect(sftp.every((difference) => difference.legacy === false && difference.migrated === true)).toBe(true);
    expect(plan.unexplainedDifferences).toEqual([]);
  });

  it('attributes the SFTP manage gate move from server.update to server.share', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('owner1'), user('uUpdate', ['rUpdate']), user('uShare', ['rShare'])],
        roles: [
          role('rUpdate', [], {
            serverGrants: [{ id: 'sgUpdate', roleId: 'rUpdate', serverId: 's1', permissions: ['server.update'] }],
          }),
          role('rShare', [], {
            serverGrants: [{ id: 'sgShare', roleId: 'rShare', serverId: 's1', permissions: ['server.share'] }],
          }),
        ],
        servers: [{ id: 's1', nodeId: 'n1', ownerId: 'owner1' }],
        nodeIds: ['n1'],
      }),
      NOW,
    );

    const manage = plan.differences.filter((difference) => difference.dimension === 'sftp-manage');
    expect(manage).toEqual(expect.arrayContaining([
      expect.objectContaining({ userId: 'uUpdate', legacy: true, migrated: false, intentionalId: 'sftp-manage-share' }),
      expect.objectContaining({ userId: 'uShare', legacy: false, migrated: true, intentionalId: 'sftp-manage-share' }),
    ]));
    expect(plan.intentionalChanges.find((change) => change.id === 'sftp-manage-share')?.entries).toHaveLength(2);
    expect(plan.unexplainedDifferences).toEqual([]);
  });

  it('reports roles with node permissions but no assignment', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('u1', ['r1'])],
        roles: [role('r1', ['node.update'])],
        nodeIds: ['n1'],
      }),
      NOW,
    );
    const note = plan.notes.find((entry) => entry.kind === 'rbac-role-node-perms-unassigned');
    expect(note?.roleId).toBe('r1');
    // Nothing granted (as today) and no access appears out of nowhere.
    expect(writesFor(plan, 'r1')).toEqual([]);
    expect(plan.unexplainedDifferences).toEqual([]);
  });
});

describe('F4: plugin-token preservation for API keys', () => {
  it('keeps unknown panel tokens (plugin.panel_token) in the grants JSON and compares them in the dry run', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('u1')],
        apiKeys: [
          {
            id: 'k1',
            userId: 'u1',
            enabled: true,
            expiresAt: null,
            allPermissions: false,
            permissions: ['user.read', 'plugin.panel_token'],
            grants: null,
          },
        ],
      }),
      NOW,
    );
    expect(plan.apiKeyGrants).toHaveLength(1);
    const keyGrant = plan.apiKeyGrants[0];
    const panelGrant = keyGrant.grants.find((grant) => grant.scope === 'panel');
    expect(panelGrant?.permissions).toContain('plugin.panel_token');
    expect(panelGrant?.permissions).toContain('user.read');
    expect(keyGrant.preservedUnknown).toEqual(['plugin.panel_token']);
    // Not silently dropped: no UNKNOWN_PERMISSION drop recorded for it.
    expect(keyGrant.dropped.map((drop) => drop.value)).not.toContain('plugin.panel_token');
    // Dry-run compares stored unknown panel values beyond the canonical lists.
    expect(plan.unexplainedDifferences).toEqual([]);
    expect(plan.differences.filter((difference) => difference.permission === 'plugin.panel_token')).toEqual([]);
  });

  it('preserves unknown panel tokens on roles through RoleGrant rows', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('u1', ['r1'])],
        roles: [role('r1', ['plugin.panel_token', 'user.read'])],
      }),
      NOW,
    );
    const panelWrite = writesFor(plan, 'r1').find((write) => write.scope === 'panel');
    expect(panelWrite?.permissions).toContain('plugin.panel_token');
    expect(plan.unexplainedDifferences).toEqual([]);
  });
});

describe('F5: checksum username + personal-role naming', () => {
  it('includes User.username in the snapshot checksum', () => {
    const base = snapshot({ users: [user('u1')] });
    const renamed = snapshot({ users: [{ ...user('u1'), username: 'someone-else' }] });
    expect(checksumRbacSnapshot(base)).not.toBe(checksumRbacSnapshot(renamed));
  });

  it('loops the Direct access name fallback until unique', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('u1', ['r1', 'r2'])],
        roles: [
          role('r1', ['node.update']),
          role('r2', ['node.read']),
          role('taken-1', [], { name: 'Direct access: u1' }),
          role('taken-2', [], { name: 'Direct access: u1 (u1)' }),
          role('taken-3', [], { name: 'Direct access: u1 (u1) #2' }),
        ],
        nodeAssignments: [{ id: 'a1', nodeId: 'n1', userId: null, roleId: 'r2', expiresAt: null }],
        nodeIds: ['n1'],
      }),
      NOW,
    );
    const personal = plan.personalRoles.find((entry) => entry.userId === 'u1');
    expect(personal?.name).toBe('Direct access: u1 (u1) #3');
  });
});

describe('F6: quarantine state in the checksum baseline', () => {
  const base = snapshot({
    users: [user('owner1'), user('u1')],
    servers: [{ id: 's1', nodeId: 'n1', ownerId: 'owner1' }],
    nodeIds: ['n1'],
  });

  it('changes the checksum when quarantine rows change', () => {
    const without = checksumRbacSnapshot(base);
    const withRow = checksumRbacSnapshot({
      ...base,
      quarantinedShares: [
        {
          id: 'q1',
          originalShareId: 'sh1',
          userId: 'u1',
          serverId: 's1',
          permissions: ['server.read'],
          grantedById: null,
          systemOwnerGrant: true,
          reason: 'system-owner-row',
        },
      ],
    });
    expect(without).not.toBe(withRow);
  });

  it('applyPlanToSnapshot adds planned quarantines to the post-state', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('owner1')],
        servers: [{ id: 's1', nodeId: 'n1', ownerId: 'owner1' }],
        shares: [
          { id: 'sh1', userId: 'owner1', serverId: 's1', permissions: ['server.read'], grantedById: null, systemOwnerGrant: true },
        ],
        nodeIds: ['n1'],
      }),
      NOW,
    );
    const post = applyPlanToSnapshot(
      snapshot({
        users: [user('owner1')],
        servers: [{ id: 's1', nodeId: 'n1', ownerId: 'owner1' }],
        shares: [
          { id: 'sh1', userId: 'owner1', serverId: 's1', permissions: ['server.read'], grantedById: null, systemOwnerGrant: true },
        ],
        nodeIds: ['n1'],
      }),
      plan,
    );
    expect(post.quarantinedShares).toHaveLength(1);
    expect(post.quarantinedShares?.[0].originalShareId).toBe('sh1');
    expect(checksumRbacSnapshot(post)).toBe(plan.postChecksum);
  });
});

describe('F3: rollback originals are planned for updated pre-existing rows', () => {
  it('saves migratedFrom originals when a pre-existing personal role is updated', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('u1', ['r1', 'r2'])],
        roles: [
          role('r1', ['node.update']),
          role('r2', ['node.read']),
          role('personal-1', [], { personalForUserId: 'u1', migratedFrom: ['seed-role'] }),
        ],
        nodeAssignments: [{ id: 'a1', nodeId: 'n1', userId: null, roleId: 'r2', expiresAt: null }],
        nodeIds: ['n1'],
      }),
      NOW,
    );
    const entry = plan.personalRoles.find((role) => role.userId === 'u1');
    expect(entry?.create).toBe(false);
    expect(entry?.roleId).toBe('personal-1');
    expect(entry?.migratedFrom).toEqual(['r1', 'r2', 'seed-role']);
    const original = plan.notes.find((note) => note.kind === 'rbac-role-original');
    expect(original?.detail).toMatchObject({ roleId: 'personal-1', migratedFrom: ['seed-role'] });
  });

  it('does not emit a role-original note when migratedFrom is unchanged', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('u1', ['r1', 'r2'])],
        roles: [
          role('r1', ['node.update']),
          role('r2', ['node.read']),
          role('personal-1', [], { personalForUserId: 'u1', migratedFrom: ['r1', 'r2'] }),
        ],
        nodeAssignments: [{ id: 'a1', nodeId: 'n1', userId: null, roleId: 'r2', expiresAt: null }],
        nodeIds: ['n1'],
      }),
      NOW,
    );
    expect(plan.personalRoles).toEqual([]);
    expect(plan.notes.some((note) => note.kind === 'rbac-role-original')).toBe(false);
  });
});

describe('note ids', () => {
  it('are deterministic content-based hashes, stable across runs', () => {
    const base = snapshot({
      users: [user('owner1'), user('u1')],
      servers: [{ id: 's1', nodeId: 'n1', ownerId: 'owner1' }],
      shares: [
        { id: 'sh1', userId: 'u1', serverId: 's1', permissions: ['server.stop'], grantedById: null, systemOwnerGrant: false },
      ],
      nodeIds: ['n1'],
    });
    const a = buildRbacMigrationPlan(base, NOW);
    const b = buildRbacMigrationPlan(base, NOW);
    expect(a.notes.length).toBeGreaterThan(0);
    for (const note of a.notes) {
      expect(note.id).toMatch(/^rbac-mig:note:[0-9a-f]{64}$/);
    }
    expect(a.notes.map((note) => note.id)).toEqual(b.notes.map((note) => note.id));
  });
});

describe('scoped unknown/plugin token drops', () => {
  it('drops a scoped role plugin token without widening it and reports the intentional change', () => {
    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('u1', ['r1'])],
        roles: [role('r1', ['user.read', 'plugin.panel_token', 'plugin.special:s1'])],
      }),
      NOW,
    );
    const panelWrite = writesFor(plan, 'r1').find((write) => write.scope === 'panel');
    expect(panelWrite?.permissions).toEqual(expect.arrayContaining(['user.read', 'plugin.panel_token']));
    expect(panelWrite?.permissions).not.toContain('plugin.special:s1');
    expect(panelWrite?.permissions).not.toContain('plugin.special');
    expect(plan.issues).toContainEqual(
      expect.objectContaining({ code: 'SCOPED_PANEL_STRING', permission: 'plugin.special:s1', target: 's1' }),
    );
    const intentional = plan.intentionalChanges.find((change) => change.id === 'scoped-unknown-drops');
    expect(intentional?.entries).toContainEqual(expect.objectContaining({ permission: 'plugin.special:s1', target: 's1' }));
    expect(plan.unexplainedDifferences).toEqual([]);
  });

  it('keeps scoped plugin tokens out of both the legacy API-key adapter and migrated grants JSON', () => {
    const permissions = ['user.read', 'plugin.panel_token', 'plugin.special:s1'];
    const adapted = adaptLegacyApiKey({
      id: 'k1',
      now: NOW,
      allPermissions: false,
      permissions,
      expiresAt: null,
    });
    const adaptedPanel = adapted.value.grants
      .filter((grant) => grant.scope === 'panel')
      .flatMap((grant) => grant.permissions);
    expect(adaptedPanel).toEqual(expect.arrayContaining(['user.read', 'plugin.panel_token']));
    expect(adaptedPanel).not.toContain('plugin.special:s1');
    expect(adaptedPanel).not.toContain('plugin.special');
    expect(adapted.issues).toContainEqual(
      expect.objectContaining({ code: 'SCOPED_PANEL_STRING', permission: 'plugin.special:s1', target: 's1' }),
    );

    const plan = buildRbacMigrationPlan(
      snapshot({
        users: [user('u1')],
        apiKeys: [
          {
            id: 'k1',
            userId: 'u1',
            enabled: true,
            expiresAt: null,
            allPermissions: false,
            permissions,
            grants: null,
          },
        ],
      }),
      NOW,
    );
    expect(plan.apiKeyGrants).toHaveLength(1);
    const keyGrant = plan.apiKeyGrants[0];
    const panelGrant = keyGrant.grants.find((grant) => grant.scope === 'panel');
    expect(panelGrant?.permissions).toEqual(expect.arrayContaining(['user.read', 'plugin.panel_token']));
    expect(panelGrant?.permissions).not.toContain('plugin.special:s1');
    expect(panelGrant?.permissions).not.toContain('plugin.special');
    expect(keyGrant.preservedUnknown).toEqual(['plugin.panel_token']);
    expect(plan.issues).toContainEqual(
      expect.objectContaining({ code: 'SCOPED_PANEL_STRING', permission: 'plugin.special:s1', target: 's1' }),
    );
    const intentional = plan.intentionalChanges.find((change) => change.id === 'scoped-unknown-drops');
    expect(intentional?.entries).toContainEqual(expect.objectContaining({ permission: 'plugin.special:s1', target: 's1' }));
    expect(plan.unexplainedDifferences).toEqual([]);
  });
});

describe('share compile preservation', () => {
  it('keeps a flagged non-owner share compilable and old-vs-new equivalent', () => {
    const base = snapshot({
      users: [user('owner1'), user('u1')],
      servers: [{ id: 's1', nodeId: 'n1', ownerId: 'owner1' }],
      shares: [
        {
          id: 'sh-flagged',
          userId: 'u1',
          serverId: 's1',
          permissions: ['file.read'],
          grantedById: 'owner1',
          systemOwnerGrant: true,
        },
      ],
      nodeIds: ['n1'],
    });
    const plan = buildRbacMigrationPlan(base, NOW);
    expect(plan.quarantines).toEqual([]);
    expect(plan.shareUpdates).toEqual([]);
    expect(plan.issues.some((issue) => issue.message.includes('sh-flagged'))).toBe(true);

    const post = applyPlanToSnapshot(base, plan);
    const compiled = compilePrincipal({
      userId: 'u1',
      now: NOW,
      shares: post.shares.map((share) => ({ ...share, serverOwnerId: 'owner1' })),
    });
    expect(compiled.server.get('s1')).toEqual(new Set(['file.read']));
    expect(plan.differences.filter((difference) => difference.userId === 'u1')).toEqual([]);
    expect(plan.unexplainedDifferences).toEqual([]);
  });
});

describe('rollback integrity baseline', () => {
  it('includes notes in postChecksum and detects post-apply note insertion or edit', () => {
    const base = snapshot({
      users: [user('owner1'), user('u1')],
      servers: [{ id: 's1', nodeId: 'n1', ownerId: 'owner1' }],
      shares: [
        {
          id: 'sh1',
          userId: 'u1',
          serverId: 's1',
          permissions: ['server.stop'],
          grantedById: null,
          systemOwnerGrant: false,
        },
      ],
      nodeIds: ['n1'],
    });
    const plan = buildRbacMigrationPlan(base, NOW);
    const post = applyPlanToSnapshot(base, plan);
    expect(post.notes?.length).toBe(plan.notes.length);
    expect(checksumRbacSnapshot(post)).toBe(plan.postChecksum);

    const inserted = {
      ...post,
      notes: [
        ...(post.notes ?? []),
        {
          id: 'rbac-mig:note:post-apply-insert',
          kind: 'rbac-share-original',
          userId: null,
          roleId: null,
          detail: { shareId: 'sh1', permissions: ['*'] },
        },
      ],
    };
    expect(checksumRbacSnapshot(inserted)).not.toBe(plan.postChecksum);

    const edited = {
      ...post,
      notes: (post.notes ?? []).map((note) =>
        note.kind === 'rbac-share-original'
          ? { ...note, detail: { ...note.detail, permissions: ['server.delete'] } }
          : note,
      ),
    };
    expect(checksumRbacSnapshot(edited)).not.toBe(plan.postChecksum);
  });

  it('records exact created IDs in the manifest and excludes pre-existing prefixed rows', () => {
    const preExistingGrantId = `${GRANT_WRITE_ID_PREFIX}pre-existing`;
    const preExistingRoleId = `${PERSONAL_ROLE_ID_PREFIX}pre-existing`;
    const preExistingNoteId = 'rbac-mig:note:pre-existing';
    const base = snapshot({
      users: [user('u1', ['r1', 'r2']), user('u2')],
      roles: [
        role('r1', ['node.update']),
        role('r2', ['node.read']),
        role(preExistingRoleId, [], {
          personalForUserId: 'u2',
          grants: [
            {
              id: preExistingGrantId,
              roleId: preExistingRoleId,
              scope: 'panel',
              nodeId: null,
              serverId: null,
              permissions: ['user.read'],
              expiresAt: null,
            },
          ],
        }),
      ],
      nodeAssignments: [{ id: 'a1', nodeId: 'n1', userId: null, roleId: 'r2', expiresAt: null }],
      nodeIds: ['n1'],
      notes: [
        {
          id: preExistingNoteId,
          kind: 'rbac-share-original',
          userId: null,
          roleId: null,
          detail: { shareId: 'sh-pre-existing', permissions: ['user.read'] },
        },
      ],
    });
    const plan = buildRbacMigrationPlan(base, NOW);
    const manifest = plan.notes.find((note) => note.kind === 'rbac-created-ids');
    if (manifest === undefined) throw new Error('expected an rbac-created-ids manifest note');
    const detail = manifest.detail as { grantIds: string[]; personalRoleIds: string[]; noteIds: string[] };

    expect(detail.grantIds).toEqual(
      plan.grantWrites.filter((write) => write.operation === 'create').map((write) => write.id).sort(),
    );
    expect(detail.personalRoleIds).toEqual(
      plan.personalRoles.filter((role) => role.create).map((role) => role.roleId).sort(),
    );
    expect(detail.noteIds).toEqual(
      plan.notes.filter((note) => note.kind !== 'rbac-created-ids').map((note) => note.id).sort(),
    );
    expect(detail.grantIds).not.toContain(preExistingGrantId);
    expect(detail.personalRoleIds).not.toContain(preExistingRoleId);
    expect(detail.noteIds).not.toContain(preExistingNoteId);
    expect(detail.noteIds).not.toContain(manifest.id);

    const post = applyPlanToSnapshot(base, plan);
    expect(post.notes?.some((note) => note.id === preExistingNoteId)).toBe(true);
    expect(post.roles.find((role) => role.id === preExistingRoleId)?.grants.some((grant) => grant.id === preExistingGrantId)).toBe(true);
  });

  it('includes quarantine review detail and original timestamps in the checksum', () => {
    const row = {
      id: 'q1',
      originalShareId: 'sh1',
      userId: 'u1',
      serverId: 's1',
      permissions: ['file.read'],
      grantedById: null,
      systemOwnerGrant: true,
      reason: 'current-owner row',
      detail: { reviewed: false },
      originalCreatedAt: T1,
      originalUpdatedAt: null,
    };
    const base = snapshot({ quarantinedShares: [row] });
    const reviewed = snapshot({ quarantinedShares: [{ ...row, detail: { reviewed: true } }] });
    const redated = snapshot({ quarantinedShares: [{ ...row, originalUpdatedAt: T2 }] });
    expect(checksumRbacSnapshot(reviewed)).not.toBe(checksumRbacSnapshot(base));
    expect(checksumRbacSnapshot(redated)).not.toBe(checksumRbacSnapshot(base));
  });
});
