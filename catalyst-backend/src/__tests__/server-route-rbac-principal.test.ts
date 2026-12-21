/**
 * Pure (no-DB) authorization tests for the server-route RBAC cutover.
 *
 * These pin the exact principal-based checks the cut-over server routes now
 * rely on, built through the legacy adapter + compilePrincipal so the legacy
 * role-permission expansion (alias window) is exercised the same way the
 * production resolver applies it. They replace the removed flat
 * request.user.permissions gates (checkPerm / checkIsAdmin / checkAnyPerm /
 * hasNodeAccess / enforceKeyScope) with their target-aware equivalents and
 * assert the answers match the legacy behavior for the canonical personas.
 *
 * Module boundaries (permissions-implementation-rulings.md): vocabulary,
 * normalize, compile, check and legacy adaptation are zero-DB, so this suite
 * needs no database.
 */
import { describe, expect, it } from 'vitest';
import { adaptLegacyApiKey, adaptLegacyUser } from '../lib/rbac/legacy.js';
import { compileKey, compilePrincipal } from '../lib/rbac/compile.js';
import {
  canCreateServerOn,
  canPanel,
  canServer,
  hasAnyNodeGrant,
} from '../lib/rbac/check.js';
import { flatPrincipalPermission } from '../lib/rbac/principal.js';
import type { Principal } from '../lib/rbac/types.js';

const NOW = new Date('2026-01-01T00:00:00.000Z');

/** Build a session principal (no API key) from legacy flat role permissions. */
function sessionPrincipal(rolePerms: string[], userId = 'user-1'): Principal {
  const input = adaptLegacyUser({
    userId,
    now: NOW,
    roles: [{ id: 'role-1', name: 'test-role', permissions: rolePerms }],
  }).value;
  return { user: compilePrincipal(input), key: null };
}

/** Build a principal with a scoped API-key ceiling over the same user. */
function keyedPrincipal(rolePerms: string[], keyPerms: string[], userId = 'user-1'): Principal {
  const userInput = adaptLegacyUser({
    userId,
    now: NOW,
    roles: [{ id: 'role-1', name: 'test-role', permissions: rolePerms }],
  }).value;
  const keyInput = adaptLegacyApiKey({
    id: 'key-1',
    now: NOW,
    allPermissions: false,
    permissions: keyPerms,
  }).value;
  return {
    user: compilePrincipal(userInput),
    key: { allPermissions: false, compiled: compileKey(keyInput) },
  };
}

/** Build a principal with a direct legacy node assignment (assignment pairing). */
function nodeAssignedPrincipal(rolePerms: string[], nodeId: string, userId = 'user-1'): Principal {
  const input = adaptLegacyUser({
    userId,
    now: NOW,
    roles: [{ id: 'role-1', name: 'test-role', permissions: rolePerms }],
    nodeAssignments: [{ id: 'na-1', nodeId, userId }],
  }).value;
  return { user: compilePrincipal(input), key: null };
}

const TARGET = { id: 'srv-1', nodeId: 'node-1', ownerId: 'owner-1' } as const;

describe('server-route-rbac principal — clone gates', () => {
  // Replaces checkPerm(request, 'server.clone') as the pre-load clone gate.
  describe('flatPrincipalPermission(server.clone) — all-server clone capability', () => {
    it('admits a legacy server.create grant via the adapter expansion', () => {
      expect(flatPrincipalPermission(sessionPrincipal(['server.create']), 'server.clone')).toBe(true);
    });
    it('admits the exact server.clone grant', () => {
      expect(flatPrincipalPermission(sessionPrincipal(['server.clone']), 'server.clone')).toBe(true);
    });
    it('admits admin.write and *', () => {
      expect(flatPrincipalPermission(sessionPrincipal(['admin.write']), 'server.clone')).toBe(true);
      expect(flatPrincipalPermission(sessionPrincipal(['*']), 'server.clone')).toBe(true);
    });
    it('rejects server.read-only, admin.read and empty roles', () => {
      expect(flatPrincipalPermission(sessionPrincipal(['server.read']), 'server.clone')).toBe(false);
      expect(flatPrincipalPermission(sessionPrincipal(['admin.read']), 'server.clone')).toBe(false);
      expect(flatPrincipalPermission(sessionPrincipal([]), 'server.clone')).toBe(false);
    });
  });

  // Target-aware source check that follows the load (canAccessServer ... "server.clone").
  describe('canServer(server.clone) on the source target', () => {
    it('admits the owner through the owner implicit set', () => {
      expect(canServer(sessionPrincipal([], 'owner-1'), 'server.clone', TARGET)).toBe(true);
    });
    it('admits an all-server server.clone grant holder', () => {
      expect(canServer(sessionPrincipal(['server.clone']), 'server.clone', TARGET)).toBe(true);
    });
    it('rejects a server.read-only holder on the source', () => {
      expect(canServer(sessionPrincipal(['server.read']), 'server.clone', TARGET)).toBe(false);
    });
  });

  // buildCloneAuth.canTransfer — cross-node clone requires server.transfer on the source.
  describe('canServer(server.transfer) on the source target', () => {
    it('admits a legacy server.transfer grant', () => {
      expect(canServer(sessionPrincipal(['server.transfer']), 'server.transfer', TARGET)).toBe(true);
    });
    it('admits admin.write and the owner', () => {
      expect(canServer(sessionPrincipal(['admin.write']), 'server.transfer', TARGET)).toBe(true);
      expect(canServer(sessionPrincipal([], 'owner-1'), 'server.transfer', TARGET)).toBe(true);
    });
    it('rejects a server.migrate-only holder (expansion is one-directional)', () => {
      expect(canServer(sessionPrincipal(['server.migrate']), 'server.transfer', TARGET)).toBe(false);
    });
  });

  // buildCloneAuth.canAccessTargetNode — replaces hasNodeAccess(prisma, userId, nodeId).
  describe('hasAnyNodeGrant on the target node', () => {
    it('admits admin.write and admin.read (all-node grant via expansion)', () => {
      expect(hasAnyNodeGrant(sessionPrincipal(['admin.write']), 'node-1')).toBe(true);
      expect(hasAnyNodeGrant(sessionPrincipal(['admin.read']), 'node-1')).toBe(true);
    });
    it('admits a direct node assignment on that node only', () => {
      const principal = nodeAssignedPrincipal(['node.read'], 'node-1');
      expect(hasAnyNodeGrant(principal, 'node-1')).toBe(true);
      expect(hasAnyNodeGrant(principal, 'node-2')).toBe(false);
    });
    it('rejects a bare node.read role with no assignment (pairing required)', () => {
      expect(hasAnyNodeGrant(sessionPrincipal(['node.read']), 'node-1')).toBe(false);
    });
    it('rejects an empty role', () => {
      expect(hasAnyNodeGrant(sessionPrincipal([]), 'node-1')).toBe(false);
    });
  });
});

describe('server-route-rbac principal — create gates', () => {
  // create.ts: canCreateServerOn(principal, nodeId) replaces
  // isAdmin || checkPerm(server.create) || canCreateServerOn(...).
  describe('canCreateServerOn', () => {
    it('admits panel server.create', () => {
      expect(canCreateServerOn(sessionPrincipal(['server.create']), 'node-1')).toBe(true);
    });
    it('admits admin.write and *', () => {
      expect(canCreateServerOn(sessionPrincipal(['admin.write']), 'node-1')).toBe(true);
      expect(canCreateServerOn(sessionPrincipal(['*']), 'node-1')).toBe(true);
    });
    it('rejects admin.read (server.create is not a read permission)', () => {
      expect(canCreateServerOn(sessionPrincipal(['admin.read']), 'node-1')).toBe(false);
    });
    it('rejects an empty role', () => {
      expect(canCreateServerOn(sessionPrincipal([]), 'node-1')).toBe(false);
    });
  });

  // create.ts: assigning a different owner requires panel user.create.
  describe('canPanel(user.create)', () => {
    it('admits user.create and admin.write', () => {
      expect(canPanel(sessionPrincipal(['user.create']), 'user.create')).toBe(true);
      expect(canPanel(sessionPrincipal(['admin.write']), 'user.create')).toBe(true);
    });
    it('rejects admin.read and empty roles', () => {
      expect(canPanel(sessionPrincipal(['admin.read']), 'user.create')).toBe(false);
      expect(canPanel(sessionPrincipal([]), 'user.create')).toBe(false);
    });
  });
});

describe('server-route-rbac principal — archive gate (admin-ops)', () => {
  // Replaces checkAnyPerm(request, ['*', 'admin.write', 'server.archive']).
  // server.archive is excluded from the owner implicit set; legacy
  // server.suspend reaches it through the adapter additive expansion.
  describe('canServer(server.archive) on the target', () => {
    it('admits a legacy server.suspend holder (alias window preserved)', () => {
      expect(canServer(sessionPrincipal(['server.suspend']), 'server.archive', TARGET)).toBe(true);
    });
    it('admits a server.archive-only holder', () => {
      expect(canServer(sessionPrincipal(['server.archive']), 'server.archive', TARGET)).toBe(true);
    });
    it('admits admin.write and *', () => {
      expect(canServer(sessionPrincipal(['admin.write']), 'server.archive', TARGET)).toBe(true);
      expect(canServer(sessionPrincipal(['*']), 'server.archive', TARGET)).toBe(true);
    });
    it('rejects admin.read (server.archive is not a read permission)', () => {
      expect(canServer(sessionPrincipal(['admin.read']), 'server.archive', TARGET)).toBe(false);
    });
    it('rejects the plain owner (owner implicit exclusions preserved)', () => {
      expect(canServer(sessionPrincipal([], 'owner-1'), 'server.archive', TARGET)).toBe(false);
    });
    it('rejects an empty non-owner role', () => {
      expect(canServer(sessionPrincipal([]), 'server.archive', TARGET)).toBe(false);
    });
  });

  describe('canServer(server.archive) applies the API-key ceiling', () => {
    it('admits a server.suspend-scoped key when the user holds server.suspend', () => {
      expect(canServer(keyedPrincipal(['server.suspend'], ['server.suspend']), 'server.archive', TARGET)).toBe(true);
    });
    it('rejects a server.read-scoped key even when the user holds server.suspend', () => {
      expect(canServer(keyedPrincipal(['server.suspend'], ['server.read']), 'server.archive', TARGET)).toBe(false);
    });
  });
});

describe('server-route-rbac principal — admin-tier gates', () => {
  // install.ts trust + clone copyBackupCredentials / canManageSuspended /
  // canSetArbitraryEnvironment replace checkIsAdmin(request, "admin.write").
  describe('flatPrincipalPermission(admin.write)', () => {
    it('admits admin.write and *', () => {
      expect(flatPrincipalPermission(sessionPrincipal(['admin.write']), 'admin.write')).toBe(true);
      expect(flatPrincipalPermission(sessionPrincipal(['*']), 'admin.write')).toBe(true);
    });
    it('rejects admin.read and empty roles', () => {
      expect(flatPrincipalPermission(sessionPrincipal(['admin.read']), 'admin.write')).toBe(false);
      expect(flatPrincipalPermission(sessionPrincipal([]), 'admin.write')).toBe(false);
    });
    it('applies the API-key ceiling (narrow key closes the admin tier)', () => {
      expect(flatPrincipalPermission(keyedPrincipal(['admin.write'], ['admin.read']), 'admin.write')).toBe(false);
      expect(flatPrincipalPermission(keyedPrincipal(['admin.write'], ['admin.write']), 'admin.write')).toBe(true);
    });
  });

  // databases.ts GET /database-hosts + admin-ops.ts transfer-candidates
  // replace checkIsAdmin(request, "admin.read").
  describe('flatPrincipalPermission(admin.read)', () => {
    it('admits admin.read, admin.write and *', () => {
      expect(flatPrincipalPermission(sessionPrincipal(['admin.read']), 'admin.read')).toBe(true);
      expect(flatPrincipalPermission(sessionPrincipal(['admin.write']), 'admin.read')).toBe(true);
      expect(flatPrincipalPermission(sessionPrincipal(['*']), 'admin.read')).toBe(true);
    });
    it('rejects empty and non-admin roles', () => {
      expect(flatPrincipalPermission(sessionPrincipal([]), 'admin.read')).toBe(false);
      expect(flatPrincipalPermission(sessionPrincipal(['server.read']), 'admin.read')).toBe(false);
    });
  });
});
