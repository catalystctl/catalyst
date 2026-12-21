/**
 * Realtime RBAC cutover: the agent SFTP validate-token route
 * (routes/server-inline.ts) now derives the session's file capability and
 * permission set from one compiled principal on the concrete server target
 * (resolvePrincipal + canUseSftp + effectiveServerPermissions) instead of a
 * raw ServerAccess lookup plus a parallel star/admin.write/file includes
 * check.
 *
 * The route harness itself needs the agent-auth and token-manager modules,
 * so these pure tests pin the exact decision the route now makes, on the
 * same primitives, for each caller class. The route's fail-closed recheck
 * (revalidateSftpSession: account status, suspension, file capability) still
 * runs before this derivation and is unchanged.
 *
 * Contract pinned here (ruling C7): SFTP self-service is file.read OR
 * file.write on the target server.
 */
import { describe, it, expect } from 'vitest';
import { compilePrincipal } from '../lib/rbac/compile.js';
import { adaptLegacyUser } from '../lib/rbac/legacy.js';
import { canUseSftp, effectiveServerPermissions } from '../lib/rbac/check.js';
import type { Principal, ServerTarget } from '../lib/rbac/types.js';

const NOW = new Date('2026-12-18T00:00:00Z');

const target: ServerTarget = { id: 'srv1', nodeId: 'node1', ownerId: 'owner1' };

function principalOf(userId: string, input: Omit<Parameters<typeof compilePrincipal>[0], 'userId' | 'now'> = {}): Principal {
  return { user: compilePrincipal({ userId, now: NOW, ...input }), key: null };
}

function legacyPrincipal(userId: string, permissions: string[], extra: { banned?: boolean } = {}): Principal {
  const adapted = adaptLegacyUser({
    userId,
    now: NOW,
    banned: extra.banned,
    roles: [{ id: 'r1', name: 'legacy', permissions }],
  }).value;
  return { user: compilePrincipal(adapted), key: null };
}

describe('realtime-rbac: SFTP validate-token file capability (canUseSftp)', () => {
  it('allows the owner via the owner implicit set', () => {
    const principal = principalOf('owner1');
    expect(canUseSftp(principal, target)).toBe(true);
    const permissions = effectiveServerPermissions(principal, target);
    expect(permissions.has('file.read')).toBe(true);
    expect(permissions.has('file.write')).toBe(true);
  });

  it('allows a share holder with file.write only (C7 widening)', () => {
    const principal = principalOf('sub', {
      shares: [{ id: 's1', userId: 'sub', serverId: 'srv1', serverOwnerId: 'owner1', permissions: ['file.write'] }],
    });
    expect(canUseSftp(principal, target)).toBe(true);
    const permissions = effectiveServerPermissions(principal, target);
    expect(permissions.has('file.write')).toBe(true);
    expect(permissions.has('console.read')).toBe(false);
  });

  it('allows a share holder with file.read only', () => {
    const principal = principalOf('sub', {
      shares: [{ id: 's1', userId: 'sub', serverId: 'srv1', serverOwnerId: 'owner1', permissions: ['file.read'] }],
    });
    expect(canUseSftp(principal, target)).toBe(true);
  });

  it('denies a share holder whose row carries no file capability', () => {
    const principal = principalOf('sub', {
      shares: [{ id: 's1', userId: 'sub', serverId: 'srv1', serverOwnerId: 'owner1', permissions: ['console.read'] }],
    });
    expect(canUseSftp(principal, target)).toBe(false);
  });

  it('denies a stranger with no grants', () => {
    expect(canUseSftp(principalOf('stranger'), target)).toBe(false);
  });

  it('keeps legacy admin.read on SFTP (read subset includes file.read)', () => {
    expect(canUseSftp(legacyPrincipal('ro', ['admin.read']), target)).toBe(true);
  });

  it('keeps legacy admin.write on SFTP', () => {
    const principal = legacyPrincipal('aw', ['admin.write']);
    expect(canUseSftp(principal, target)).toBe(true);
    expect(effectiveServerPermissions(principal, target).has('file.write')).toBe(true);
  });

  it('compiles banned users to no grant-based authority', () => {
    const principal = principalOf('sub', {
      banned: true,
      shares: [{ id: 's1', userId: 'sub', serverId: 'srv1', serverOwnerId: 'owner1', permissions: ['file.read', 'file.write'] }],
    });
    expect(canUseSftp(principal, target)).toBe(false);
    expect(effectiveServerPermissions(principal, target).size).toBe(0);
  });

  it('does not compile a current-owner ServerAccess row as a shortcut', () => {
    // Ownership comes from Server.ownerId; a redundant owner row adds nothing.
    const principal = principalOf('owner1', {
      shares: [{ id: 's1', userId: 'owner1', serverId: 'srv1', serverOwnerId: 'owner1', permissions: ['file.read'] }],
    });
    expect(canUseSftp(principal, target)).toBe(true); // via owner implicit, not the row
    const permissions = effectiveServerPermissions(principal, target);
    expect(permissions.has('backup.pin')).toBe(false); // owner exclusions hold
  });

  it('scopes a share to its own server only', () => {
    const principal = principalOf('sub', {
      shares: [{ id: 's1', userId: 'sub', serverId: 'srv1', serverOwnerId: 'owner1', permissions: ['file.write'] }],
    });
    const otherTarget: ServerTarget = { id: 'srv2', nodeId: 'node1', ownerId: 'owner1' };
    expect(canUseSftp(principal, target)).toBe(true);
    expect(canUseSftp(principal, otherTarget)).toBe(false);
  });
});
