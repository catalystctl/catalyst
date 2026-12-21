import { describe, expect, it } from 'vitest';
import { compilePrincipal } from '../lib/rbac/compile.js';
import {
  assertGrantChangesCovered,
  grantChangeRequirements,
  uncoveredGrantChanges,
} from '../lib/rbac/guards.js';
import type { GrantRow, NormalizedGrant, Principal, ServerTarget } from '../lib/rbac/types.js';

const NOW = new Date('2026-06-01T00:00:00.000Z');
const TARGET: ServerTarget = { id: 'srv1', nodeId: 'node1', ownerId: 'owner1' };

function grant(input: Partial<GrantRow> & Pick<GrantRow, 'scope' | 'permissions'>): GrantRow {
  return {
    id: input.id ?? `g-${Math.random()}`,
    roleId: 'role1',
    nodeId: null,
    serverId: null,
    expiresAt: null,
    ...input,
  };
}

function principal(grants: GrantRow[]): Principal {
  return {
    user: compilePrincipal({
      userId: 'editor',
      now: NOW,
      roles: [{ id: 'role1', name: 'Editor', grants }],
    }),
    key: null,
  };
}

function normalized(input: Partial<NormalizedGrant> & Pick<NormalizedGrant, 'scope' | 'permissions'>): NormalizedGrant {
  return {
    nodeId: null,
    serverId: null,
    expiresAt: null,
    ...input,
    permissions: [...input.permissions],
  };
}

const context = { getServerTarget: (serverId: string) => serverId === TARGET.id ? TARGET : undefined };

describe('grant diff coverage', () => {
  it('combines old and new permissions for the same target', () => {
    const before = [normalized({ scope: 'server', serverId: 'srv1', permissions: ['file.read'] })];
    const after = [normalized({ scope: 'server', serverId: 'srv1', permissions: ['file.write'] })];
    expect(grantChangeRequirements(before, after)).toEqual([
      normalized({ scope: 'server', serverId: 'srv1', permissions: ['file.read', 'file.write'] }),
    ]);
  });

  it('requires coverage for removals and narrowing, not only additions', () => {
    const before = [normalized({ scope: 'server', serverId: 'srv1', permissions: ['file.read', 'file.write'] })];
    const after = [normalized({ scope: 'server', serverId: 'srv1', permissions: ['file.read'] })];
    const editor = principal([grant({ scope: 'node_servers', permissions: ['file.read'] })]);
    // Only the changed permission (the removed file.write) must be covered;
    // unchanged file.read needs no coverage.
    expect(uncoveredGrantChanges(editor, before, after, context).map((entry) => entry.permissions)).toEqual([
      ['file.write'],
    ]);
    expect(() => assertGrantChangesCovered(editor, before, after, context)).toThrow(/add, remove, or narrow/);
  });

  it('requires only the symmetric difference per target, not unchanged permissions', () => {
    const before = [normalized({ scope: 'server', serverId: 'srv1', permissions: ['file.read'] })];
    const after = [normalized({ scope: 'server', serverId: 'srv1', permissions: ['file.read', 'file.write'] })];
    // Editor holds only the added file.write; unchanged file.read needs nothing.
    const editor = principal([grant({ scope: 'server', serverId: 'srv1', permissions: ['file.write'] })]);
    expect(uncoveredGrantChanges(editor, before, after, context)).toHaveLength(0);
    expect(grantChangeRequirements(before, after)).toEqual([
      normalized({ scope: 'server', serverId: 'srv1', permissions: ['file.write'] }),
    ]);

    // Unchanged grant sets require no coverage at all.
    expect(grantChangeRequirements(after, after)).toEqual([]);
  });

  it('requires every permission of a target whose expiry changes', () => {
    const expiresAt = new Date('2027-01-01T00:00:00.000Z');
    const before = [normalized({ scope: 'server', serverId: 'srv1', permissions: ['file.read', 'file.write'] })];
    const after = [normalized({ scope: 'server', serverId: 'srv1', permissions: ['file.read', 'file.write'], expiresAt })];
    expect(grantChangeRequirements(before, after)).toEqual([
      normalized({ scope: 'server', serverId: 'srv1', permissions: ['file.read', 'file.write'], expiresAt: null }),
    ]);
  });

  it('accepts a matching per-server grant on the same target', () => {
    const before = [normalized({ scope: 'server', serverId: 'srv1', permissions: ['file.read'] })];
    const editor = principal([grant({ scope: 'server', serverId: 'srv1', permissions: ['file.read'] })]);
    expect(() => assertGrantChangesCovered(editor, before, [], context)).not.toThrow();
  });

  it('allows ownership on the same server but not on a different server or node-wide grant', () => {
    const before = [normalized({ scope: 'server', serverId: 'srv1', permissions: ['file.read'] })];
    const owner = principal([]);
    owner.user.userId = TARGET.ownerId;
    expect(uncoveredGrantChanges(owner, before, [], context)).toHaveLength(0);
    const otherServer = principal([grant({ scope: 'server', serverId: 'srv2', permissions: ['file.read'] })]);
    expect(uncoveredGrantChanges(otherServer, before, [], context)).toHaveLength(1);
    const nodeWide = [normalized({ scope: 'node_servers', nodeId: null, permissions: ['file.read'] })];
    expect(uncoveredGrantChanges(owner, nodeWide, [], context)).toHaveLength(1);
  });

  it('requires the same broad grant for an all-node server change', () => {
    const before = [normalized({ scope: 'node_servers', nodeId: null, permissions: ['file.read'] })];
    const oneNode = principal([grant({ scope: 'node_servers', nodeId: 'node1', permissions: ['file.read'] })]);
    expect(uncoveredGrantChanges(oneNode, before, [], context)).toHaveLength(1);
    const allNodes = principal([grant({ scope: 'node_servers', nodeId: null, permissions: ['file.read'] })]);
    expect(uncoveredGrantChanges(allNodes, before, [], context)).toHaveLength(0);
  });

  it('requires superuser coverage for a wildcard panel grant', () => {
    const before = [normalized({ scope: 'panel', permissions: ['*'] })];
    const admin = principal([grant({ scope: 'panel', permissions: ['role.update', 'user.set_roles', 'settings.write'] })]);
    expect(uncoveredGrantChanges(admin, before, [], context)).toHaveLength(1);
    const superuser = principal([grant({ scope: 'panel', permissions: ['*'] })]);
    expect(uncoveredGrantChanges(superuser, before, [], context)).toHaveLength(0);
  });

  it('detects an expiry swapped between permissions on the same target (roles A/B → C/D)', () => {
    // Simulates assertRoleReplacementCovered flattening several roles together.
    // Before: role A grants file.read expiring E1, role B grants file.write expiring E2.
    // After:  role C grants file.read expiring E2, role D grants file.write expiring E1.
    // The target's expiry SET is unchanged ({E1, E2}), but each permission's
    // effective expiry moved. An editor holding only file.read must not be able
    // to move file.write's expiry.
    const E1 = new Date('2027-01-01T00:00:00.000Z');
    const E2 = new Date('2028-01-01T00:00:00.000Z');
    const before = [
      normalized({ scope: 'server', serverId: 'srv1', permissions: ['file.read'], expiresAt: E1 }),
      normalized({ scope: 'server', serverId: 'srv1', permissions: ['file.write'], expiresAt: E2 }),
    ];
    const after = [
      normalized({ scope: 'server', serverId: 'srv1', permissions: ['file.read'], expiresAt: E2 }),
      normalized({ scope: 'server', serverId: 'srv1', permissions: ['file.write'], expiresAt: E1 }),
    ];

    // Both permissions' effective expiries changed, so both require coverage.
    const requirements = grantChangeRequirements(before, after);
    expect(requirements).toHaveLength(1);
    expect(requirements[0]?.permissions.sort()).toEqual(['file.read', 'file.write']);

    // An editor holding only file.read on srv1 cannot cover the change: the
    // requirement grant lists both permissions (same target) and coversGrant
    // requires every listed permission, so the missing file.write coverage
    // rejects the whole swap.
    const editor = principal([grant({ scope: 'server', serverId: 'srv1', permissions: ['file.read'] })]);
    const uncovered = uncoveredGrantChanges(editor, before, after, context);
    expect(uncovered).toHaveLength(1);
    expect(uncovered[0]?.permissions.sort()).toEqual(['file.read', 'file.write']);
    expect(() => assertGrantChangesCovered(editor, before, after, context)).toThrow(/add, remove, or narrow/);

    // An editor holding both permissions can perform the swap.
    const fullEditor = principal([grant({ scope: 'server', serverId: 'srv1', permissions: ['file.read', 'file.write'] })]);
    expect(uncoveredGrantChanges(fullEditor, before, after, context)).toHaveLength(0);
  });

  it('does not require coverage when only the expiry row layout changes but per-permission effective expiry is stable', () => {
    // Two rows on the same (target, permission) merge null-wins: splitting or
    // joining rows without changing any permission's effective expiry is not a
    // coverage-relevant change.
    const E1 = new Date('2027-01-01T00:00:00.000Z');
    const before = [
      normalized({ scope: 'server', serverId: 'srv1', permissions: ['file.read'], expiresAt: E1 }),
      normalized({ scope: 'server', serverId: 'srv1', permissions: ['file.read'], expiresAt: null }),
    ];
    const after = [
      normalized({ scope: 'server', serverId: 'srv1', permissions: ['file.read'], expiresAt: null }),
    ];
    // Effective expiry for file.read is null in both (null wins over E1).
    expect(grantChangeRequirements(before, after)).toEqual([]);
  });
});
