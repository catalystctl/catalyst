/**
 * SFTP route RBAC cutover — focused pure tests (no DB, no Fastify).
 *
 * Pins the decision rules src/routes/sftp.ts now implements on the request
 * Principal (permissions-implementation-contract §3, binding ruling C7):
 * - self-service gate (connection-info / rotate / permanent / list) =
 *   canUseSftp: file.read OR file.write on the concrete server target,
 *   evaluated for the session user AND the API-key ceiling;
 * - manage gate (other users' token metadata, cross-revoke, revoke-all) =
 *   canServer("server.share") on the same target;
 * - cross-revoke key ceiling = key null / allPermissions / the key's own
 *   compiled serverAllows("server.share") on the target;
 * - self-revoke stays file-access-only (no manage permission needed).
 *
 * Legacy-shaped inputs (Role.permissions, flat API-key permission arrays,
 * node-assignment pairing) go through the same legacy adapters the resolver
 * uses, so the matrix proves the cutover keeps the intended answers for
 * unmigrated rows. The file.write-only widening is intentional
 * ('sftp-file-write-widening') and pinned here.
 *
 * The static section asserts the route module no longer carries the legacy
 * decision paths and declares the any-of file.read/file.write key ceiling
 * on the self-service routes (server.share on revoke-all).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileKey, compilePrincipal } from '../lib/rbac/compile.js';
import { adaptLegacyApiKey, adaptLegacyUser } from '../lib/rbac/legacy.js';
import { canServer, canUseSftp, serverAllows } from '../lib/rbac/check.js';
import type { Compiled, GrantRow, Principal, ShareRow, ServerTarget } from '../lib/rbac/types.js';

const NOW = new Date('2026-06-01T00:00:00.000Z');
const TARGET: ServerTarget = { id: 'srv1', nodeId: 'node1', ownerId: 'owner1' };
const OTHER_TARGET: ServerTarget = { id: 'srv2', nodeId: 'node2', ownerId: 'owner2' };

function grant(
  id: string,
  scope: GrantRow['scope'],
  permissions: string[],
  target: { nodeId?: string | null; serverId?: string | null } = {},
): GrantRow {
  return {
    id,
    roleId: 'role1',
    scope,
    nodeId: target.nodeId ?? null,
    serverId: target.serverId ?? null,
    permissions,
    expiresAt: null,
  };
}

function userCompiled(userId: string, grants: GrantRow[], shares: ShareRow[] = []): Compiled {
  return compilePrincipal({ userId, now: NOW, grants, shares });
}

function principalOf(user: Compiled, key: Principal['key'] = null): Principal {
  return { user, key };
}

function legacyUser(userId: string, permissions: string[], extra: { nodeAssignments?: Array<{ id: string; nodeId: string | null; userId?: string | null; roleId?: string | null; expiresAt?: Date | null }>; shares?: Array<{ id: string; userId: string; serverId: string; serverOwnerId: string; permissions: string[] }> } = {}): Compiled {
  return compilePrincipal(
    adaptLegacyUser({
      userId,
      now: NOW,
      roles: [{ id: 'role1', name: 'Legacy role', permissions }],
      nodeAssignments: extra.nodeAssignments ?? [],
      shares: extra.shares ?? [],
    }).value,
  );
}

function legacyKey(id: string, permissions: string[], allPermissions = false): NonNullable<Principal['key']> {
  const input = adaptLegacyApiKey({ id, now: NOW, allPermissions, permissions }).value;
  return { allPermissions, compiled: compileKey(input) };
}

/** The route's self-service gate (mint / rotate / permanent / list). */
const selfServiceGate = (principal: Principal, target: ServerTarget): boolean =>
  canUseSftp(principal, target);

/** The route's manage gate (other users' entries, cross-revoke, revoke-all). */
const manageGate = (principal: Principal, target: ServerTarget): boolean =>
  canServer(principal, 'server.share', target);

/** The route's cross-revoke key ceiling (403 when false). */
const crossRevokeKeyCeiling = (principal: Principal, target: ServerTarget): boolean =>
  principal.key === null ||
  principal.key.allPermissions ||
  serverAllows(principal.key.compiled, 'server.share', target);

describe('sftp self-service gate (canUseSftp: file.read OR file.write on the target)', () => {
  it('admits the owner, superuser, and legacy admin tiers', () => {
    const owner = principalOf(userCompiled('owner1', []));
    expect(selfServiceGate(owner, TARGET)).toBe(true);

    const superuser = principalOf(userCompiled('u1', [grant('g1', 'panel', ['*'])]));
    expect(selfServiceGate(superuser, TARGET)).toBe(true);

    // Legacy admin.read expands to the read subset, which includes file.read.
    expect(selfServiceGate(principalOf(legacyUser('u2', ['admin.read'])), TARGET)).toBe(true);
    // Legacy admin.write expands to the full server set.
    expect(selfServiceGate(principalOf(legacyUser('u3', ['admin.write'])), TARGET)).toBe(true);
  });

  it('admits file.read and file.write shares on the target server', () => {
    const fileRead = principalOf(
      userCompiled('u1', [], [
        { id: 'sh1', userId: 'u1', serverId: TARGET.id, serverOwnerId: TARGET.ownerId, permissions: ['file.read'] },
      ]),
    );
    expect(selfServiceGate(fileRead, TARGET)).toBe(true);

    // C7 widening: a file.write-only share mints write-only sessions.
    const fileWriteOnly = principalOf(
      userCompiled('u2', [], [
        { id: 'sh2', userId: 'u2', serverId: TARGET.id, serverOwnerId: TARGET.ownerId, permissions: ['file.write'] },
      ]),
    );
    expect(selfServiceGate(fileWriteOnly, TARGET)).toBe(true);
    expect(canServer(fileWriteOnly, 'file.read', TARGET)).toBe(false);
  });

  it('admits legacy node-assignment + node-manage pairing on the host node', () => {
    const paired = principalOf(
      legacyUser('u1', ['node.update'], {
        nodeAssignments: [{ id: 'na1', nodeId: TARGET.nodeId, userId: 'u1' }],
      }),
    );
    expect(selfServiceGate(paired, TARGET)).toBe(true);
  });

  it('denies server.read-only users and unrelated users', () => {
    const serverReadOnly = principalOf(userCompiled('u1', [grant('g1', 'node_servers', ['server.read'])]));
    expect(selfServiceGate(serverReadOnly, TARGET)).toBe(false);

    const unrelated = principalOf(userCompiled('u2', []));
    expect(selfServiceGate(unrelated, TARGET)).toBe(false);
  });

  it('is target-aware: grants on another server or node do not leak', () => {
    const otherServerShare = principalOf(
      userCompiled('u1', [], [
        { id: 'sh1', userId: 'u1', serverId: OTHER_TARGET.id, serverOwnerId: OTHER_TARGET.ownerId, permissions: ['file.read'] },
      ]),
    );
    expect(selfServiceGate(otherServerShare, TARGET)).toBe(false);

    const otherNode = principalOf(
      userCompiled('u1', [grant('g1', 'node_servers', ['file.read'], { nodeId: OTHER_TARGET.nodeId })]),
    );
    expect(selfServiceGate(otherNode, TARGET)).toBe(false);
    expect(selfServiceGate(otherNode, OTHER_TARGET)).toBe(true);
  });
});

describe('sftp self-service gate — API-key ceiling intersection', () => {
  const owner = userCompiled('owner1', []);

  it('an allPermissions key inherits the live user answer', () => {
    expect(selfServiceGate(principalOf(owner, legacyKey('k1', [], true)), TARGET)).toBe(true);
  });

  it('a scoped key must independently cover file access on the target', () => {
    // Owner identity never bypasses a scoped key (ruling C10).
    expect(selfServiceGate(principalOf(owner, legacyKey('k1', ['file.read'])), TARGET)).toBe(true);
    expect(selfServiceGate(principalOf(owner, legacyKey('k2', ['server.read'])), TARGET)).toBe(false);
    expect(selfServiceGate(principalOf(owner, legacyKey('k3', [])), TARGET)).toBe(false);
  });

  it('a file.write-only key satisfies the ceiling (C7 key-side widening)', () => {
    const fileWriteUser = userCompiled('u1', [grant('g1', 'node_servers', ['file.write'])]);
    expect(selfServiceGate(principalOf(fileWriteUser, legacyKey('k1', ['file.write'])), TARGET)).toBe(true);
    expect(selfServiceGate(principalOf(fileWriteUser, legacyKey('k2', ['file.read'])), TARGET)).toBe(false);
  });

  it('a key scoped to another server does not widen the target answer', () => {
    // Superuser user side passes everywhere, so only the key ceiling varies.
    const superuser = userCompiled('u1', [grant('g1', 'panel', ['*'])]);
    const key = {
      allPermissions: false,
      compiled: compileKey({
        id: 'k1',
        now: NOW,
        allPermissions: false,
        grants: [grant('kg1', 'server', ['file.read'], { serverId: OTHER_TARGET.id })],
      }),
    };
    expect(selfServiceGate(principalOf(superuser, key), TARGET)).toBe(false);
    expect(selfServiceGate(principalOf(superuser, key), OTHER_TARGET)).toBe(true);
  });
});

describe('sftp token list gate (file access OR server.share)', () => {
  const listGate = (principal: Principal, target: ServerTarget): boolean =>
    canUseSftp(principal, target) || canServer(principal, 'server.share', target);

  it('admits a server.share manager without file access', () => {
    const manager = principalOf(userCompiled('u1', [
      grant('g1', 'server', ['server.share'], { serverId: TARGET.id }),
    ]));
    expect(canUseSftp(manager, TARGET)).toBe(false);
    expect(listGate(manager, TARGET)).toBe(true);
  });

  it('denies server.update-only and unrelated users', () => {
    const updateOnly = principalOf(userCompiled('u1', [
      grant('g1', 'server', ['server.update'], { serverId: TARGET.id }),
    ]));
    expect(listGate(updateOnly, TARGET)).toBe(false);
    expect(listGate(principalOf(userCompiled('u2', [])), TARGET)).toBe(false);
  });

  it('intersects a manager with the key ceiling', () => {
    const manager = userCompiled('u1', [
      grant('g1', 'server', ['server.share'], { serverId: TARGET.id }),
    ]);
    expect(listGate(principalOf(manager, legacyKey('k1', ['server.share'])), TARGET)).toBe(true);
    expect(listGate(principalOf(manager, legacyKey('k2', ['file.read'])), TARGET)).toBe(false);
  });
});

describe('sftp manage gate (canServer server.share on the target)', () => {
  it('admits owner, superuser, legacy admin.write, and server.share grantees', () => {
    expect(manageGate(principalOf(userCompiled('owner1', [])), TARGET)).toBe(true);
    expect(manageGate(principalOf(userCompiled('u1', [grant('g1', 'panel', ['*'])])), TARGET)).toBe(true);
    expect(manageGate(principalOf(legacyUser('u2', ['admin.write'])), TARGET)).toBe(true);
    expect(
      manageGate(
        principalOf(
          userCompiled('u3', [], [
            { id: 'sh1', userId: 'u3', serverId: TARGET.id, serverOwnerId: TARGET.ownerId, permissions: ['server.share'] },
          ]),
        ),
        TARGET,
      ),
    ).toBe(true);
  });

  it('denies admin.read, file-only shares, server.read-only users, and server.update-only grantees', () => {
    expect(manageGate(principalOf(legacyUser('u1', ['admin.read'])), TARGET)).toBe(false);
    expect(
      manageGate(
        principalOf(
          userCompiled('u4', [], [
            { id: 'sh2', userId: 'u4', serverId: TARGET.id, serverOwnerId: TARGET.ownerId, permissions: ['server.update'] },
          ]),
        ),
        TARGET,
      ),
    ).toBe(false);
    expect(
      manageGate(
        principalOf(
          userCompiled('u2', [], [
            { id: 'sh1', userId: 'u2', serverId: TARGET.id, serverOwnerId: TARGET.ownerId, permissions: ['file.read', 'file.write'] },
          ]),
        ),
        TARGET,
      ),
    ).toBe(false);
    expect(manageGate(principalOf(userCompiled('u3', [grant('g1', 'node_servers', ['server.read'])])), TARGET)).toBe(false);
  });

  it('intersects the key ceiling: ownership never widens a scoped key', () => {
    const owner = userCompiled('owner1', []);
    expect(manageGate(principalOf(owner, legacyKey('k1', ['server.share'])), TARGET)).toBe(true);
    expect(manageGate(principalOf(owner, legacyKey('k2', ['file.read'])), TARGET)).toBe(false);
    expect(manageGate(principalOf(owner, legacyKey('k3', [], true)), TARGET)).toBe(true);
    expect(manageGate(principalOf(owner, legacyKey('k4', ['server.update'])), TARGET)).toBe(false);
  });
});

describe('sftp revoke rules (self-service preserved)', () => {
  it('self-revoke needs only the file-access gate, never manage', () => {
    const fileWriteOnly = principalOf(
      userCompiled('u1', [], [
        { id: 'sh1', userId: 'u1', serverId: TARGET.id, serverOwnerId: TARGET.ownerId, permissions: ['file.write'] },
      ]),
    );
    // The route skips the manage ceiling when targetUserId === userId.
    expect(selfServiceGate(fileWriteOnly, TARGET)).toBe(true);
    expect(manageGate(fileWriteOnly, TARGET)).toBe(false);
  });

  it('cross-revoke key ceiling: sessions and allPermissions keys pass; scoped keys need server.share on the target', () => {
    const owner = userCompiled('owner1', []);
    expect(crossRevokeKeyCeiling(principalOf(owner), TARGET)).toBe(true);
    expect(crossRevokeKeyCeiling(principalOf(owner, legacyKey('k1', [], true)), TARGET)).toBe(true);
    expect(crossRevokeKeyCeiling(principalOf(owner, legacyKey('k2', ['server.share'])), TARGET)).toBe(true);
    expect(crossRevokeKeyCeiling(principalOf(owner, legacyKey('k3', ['file.read'])), TARGET)).toBe(false);
    expect(crossRevokeKeyCeiling(principalOf(owner, legacyKey('k5', ['server.update'])), TARGET)).toBe(false);

    // Target-aware: a key holding server.share on another server fails here.
    const otherServerKey = {
      allPermissions: false,
      compiled: compileKey({
        id: 'k4',
        now: NOW,
        allPermissions: false,
        grants: [grant('kg1', 'server', ['server.share'], { serverId: OTHER_TARGET.id })],
      }),
    };
    expect(crossRevokeKeyCeiling(principalOf(owner, otherServerKey), TARGET)).toBe(false);
    expect(crossRevokeKeyCeiling(principalOf(owner, otherServerKey), OTHER_TARGET)).toBe(true);
  });
});

describe('sftp route module static contract', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(path.join(here, '..', 'routes', 'sftp.ts'), 'utf8');

  it('carries no legacy authorization decision paths', () => {
    for (const legacy of [
      'decideServerAccess',
      'hasNodeAccess',
      'resolveServerPermissions',
      'enforceKeyScope',
      'canManageTokensFor',
      'serverAccess.findFirst',
      'serverAccess.findUnique',
    ]) {
      // The doc comment names the removed paths once; code must not call them.
      const occurrences = source.split(legacy).length - 1;
      expect(occurrences, `${legacy} must not appear in route code`).toBeLessThanOrEqual(1);
    }
  });

  it('decides through the request Principal and shared target-aware action guard', () => {
    expect(source).toContain('resolveRequestPrincipal(request)');
    expect(source).toContain('evaluateServerAction(principal, server, permissions,');
    expect(source).toContain('canServer(principal, SFTP_MANAGE_PERMISSION,');
    expect(source).not.toContain('canUseSftp(principal,');
    expect(source).not.toContain('serverAllows(principal.key.compiled,');
  });

  it('declares self-service, list/single-revoke, and revoke-all key ceilings', () => {
    expect(source).toMatch(/const SFTP_SELF_SERVICE_KEY_SCOPE = \["file\.read", "file\.write"\]/);
    expect(source).toMatch(/const SFTP_MANAGE_PERMISSION = "server\.share"/);
    expect(source).toContain('const SFTP_LIST_KEY_SCOPE = ["file.read", "file.write", SFTP_MANAGE_PERMISSION]');
    const selfServiceDeclarations = source.split('requiredPermission: SFTP_SELF_SERVICE_KEY_SCOPE').length - 1;
    // connection-info, rotate-token, permanent-token.
    expect(selfServiceDeclarations).toBe(3);
    const listDeclarations = source.split('requiredPermission: SFTP_LIST_KEY_SCOPE').length - 1;
    // list and single-revoke; the handler selects the exact branch.
    expect(listDeclarations).toBe(2);
    expect(source).toContain('requiredPermission: SFTP_MANAGE_PERMISSION');
  });
});
