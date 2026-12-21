/**
 * Source-scan regression guards for the server-route authorization cutover
 * (no app boot, no DB).
 *
 * Guard 1: the legacy flat/parallel access helpers (checkPerm, checkIsAdmin,
 * ensureSuspendPermission, and the decideServerAccess re-export) are gone from
 * routes/servers/_helpers.ts, and no owned server route or server-clone
 * service calls them or reads request.user.permissions / hasGrant directly.
 *
 * Guard 2: the deprecated helpers that consumers OUTSIDE the cutover still
 * import (routes/sftp.ts, routes/console-stream.ts, authz-fixes.test.ts) —
 * checkAnyPerm, enforceKeyScope and the hasNodeAccess re-export — remain
 * exported so those files keep compiling until their own cutover.
 *
 * Guard 3: the cut-over routes resolve the request principal and use the
 * target-aware checks (canServer / canPanel / canCreateServerOn /
 * hasAnyNodeGrant / flatPrincipalPermission) instead of the removed flats.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const HERE = dirname(fileURLToPath(import.meta.url));
const BACKEND_SRC = join(HERE, '..');
const readSrc = (rel: string) => readFileSync(join(BACKEND_SRC, rel), 'utf8');

const HELPERS = readSrc('routes/servers/_helpers.ts');

/** Owned route + service files that must be free of the legacy patterns. */
const OWNED_FILES = [
  'routes/servers/clone.ts',
  'routes/servers/create.ts',
  'routes/servers/crud.ts',
  'routes/servers/databases.ts',
  'routes/servers/admin-ops.ts',
  'routes/servers/install.ts',
  'routes/servers/invites.ts',
  'routes/servers/files.ts',
  'routes/servers/network.ts',
  'routes/servers/stats.ts',
  'routes/servers/variables.ts',
  'routes/servers/power-control.ts',
  'routes/servers/power-shared.ts',
  'routes/servers/modpacks.ts',
  'routes/servers/mod-plugins-mod.ts',
  'routes/servers/mod-plugins-plugin.ts',
  'routes/servers/cs2.ts',
  'services/server-clone.ts',
  'services/server-clone-plan.ts',
  'services/server-clone-preflight.ts',
  'services/server-clone-persist.ts',
  'services/server-clone-types.ts',
];

// Legacy flat / parallel checks that must not appear as CALLS in owned files.
// (Deprecated definitions may remain in _helpers.ts for outside consumers.)
const LEGACY_CALL_PATTERNS: RegExp[] = [
  /\bcheckPerm\(/,
  /\bcheckIsAdmin\(/,
  /\bcheckAnyPerm\(/,
  /\bensureSuspendPermission\(/,
  /\benforceKeyScope\(/,
  /\bhasNodeAccess\(/,
  /\bdecideServerAccess\(/,
  /\bhasGrant\(/,
  /request\.user\.permissions/,
  /request\.user\?\.permissions/,
];

describe('server-route-rbac cutover — legacy helpers removed from _helpers.ts', () => {
  it('no longer exports checkPerm', () => {
    expect(HELPERS).not.toMatch(/export const checkPerm\b/);
  });
  it('no longer exports checkIsAdmin', () => {
    expect(HELPERS).not.toMatch(/export const checkIsAdmin\b/);
  });
  it('no longer exports ensureSuspendPermission', () => {
    expect(HELPERS).not.toMatch(/export const ensureSuspendPermission\b/);
  });
  it('no longer re-exports decideServerAccess', () => {
    expect(HELPERS).not.toMatch(/export \{ decideServerAccess \}/);
    expect(HELPERS).not.toMatch(/decideServerAccess } from/);
  });
});

describe('server-route-rbac cutover — deprecated helpers retained for outside consumers', () => {
  it('keeps checkAnyPerm exported (authz-fixes.test.ts)', () => {
    expect(HELPERS).toMatch(/export const checkAnyPerm\b/);
  });
  it('keeps enforceKeyScope exported (routes/sftp.ts, routes/console-stream.ts)', () => {
    expect(HELPERS).toMatch(/export const enforceKeyScope\b/);
  });
  it('keeps the hasNodeAccess re-export (routes/sftp.ts)', () => {
    expect(HELPERS).toMatch(/export \{ hasNodeAccess, getUserAccessibleNodes \}/);
  });
  it('keeps the mandatory actor parameter and SYSTEM_ACTOR sentinel (key-scope Guard A)', () => {
    expect(HELPERS).toContain('actor: Actor,');
    expect(HELPERS).not.toMatch(/actor\?:/);
    expect(HELPERS).toContain('export const SYSTEM_ACTOR');
  });
});

describe('server-route-rbac cutover — owned files carry no legacy calls', () => {
  for (const rel of OWNED_FILES) {
    it(`${rel} has no legacy flat/parallel access calls`, () => {
      const src = readSrc(rel);
      for (const pattern of LEGACY_CALL_PATTERNS) {
        expect(src, `${rel} matches ${pattern}`).not.toMatch(pattern);
      }
    });
  }
});

describe('server-route-rbac cutover — owned routes use principal-based checks', () => {
  it('clone.ts resolves the request principal and uses target-aware checks', () => {
    const src = readSrc('routes/servers/clone.ts');
    expect(src).toContain('resolveRequestPrincipal(request)');
    expect(src).toContain("mayHaveServerPermission(principal, 'server.clone', false)");
    expect(src).toContain("canServer(principal, 'server.migrate'");
    expect(src).toContain('canCreateServerOn(principal, targetNodeId)');
    expect(src).toContain('canAccessTargetNode: canCreate');
    // The target-aware source check required by the key-scope spot anchor.
    expect(src).toContain('canAccessServer(userId, { id: source.id, ownerId: source.ownerId, nodeId: source.nodeId }, request.user, "server.clone")');
  });

  it('create.ts uses canCreateServerOn / canPanel and declares its key-scope exemption', () => {
    const src = readSrc('routes/servers/create.ts');
    expect(src).toContain('resolveRequestPrincipal(request)');
    expect(src).toContain('canCreateServerOn(principal, nodeId)');
    expect(src).toContain("canPanel(principal, 'user.create')");
    expect(src).toMatch(/keyScopeExemptReason/);
  });

  it('crud.ts PUT /:serverId resolves the principal for the admin-tier env gate', () => {
    const src = readSrc('routes/servers/crud.ts');
    expect(src).toContain('flatPrincipalPermission(principal, "admin.write")');
  });

  it('databases.ts uses flatPrincipalPermission for the admin.read/admin.write tiers', () => {
    const src = readSrc('routes/servers/databases.ts');
    expect(src).toContain('flatPrincipalPermission(principal, "admin.read")');
    expect(src).toContain('flatPrincipalPermission(hostPrincipal, "admin.write")');
  });

  it('admin-ops.ts archive gate uses the shared target-aware action guard', () => {
    const src = readSrc('routes/servers/admin-ops.ts');
    expect(src).toContain("ensureServerAction(server, request.user.userId, ['server.archive'], reply, request.user");
    expect(src).toContain('await ensureArchivePermission(request, reply, server)');
  });

  it('install.ts derives installer trust from the request principal', () => {
    const src = readSrc('routes/servers/install.ts');
    expect(src).toContain('resolveRequestPrincipal(request)');
    expect(src).toContain("flatPrincipalPermission(principal, 'admin.write')");
    expect(src).toContain('await installTrust(request)');
  });
});
