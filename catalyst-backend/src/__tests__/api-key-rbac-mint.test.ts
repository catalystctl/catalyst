/**
 * Pure tests for target-aware API-key mint coverage (rulings C10/C11).
 *
 * Covers the flat-permission → grant mapping, the normalize pipeline for
 * scoped key writes, and decideKeyMint: session self allPermissions mint
 * allowed, cross-user/all-permission mint superuser-only, and scoped keys
 * limited to grants the editor covers with the target-aware coversGrant
 * relation (live user AND key ceiling on the same target).
 *
 * Zero database: all principals are compiled in memory.
 */
import { describe, expect, it } from 'vitest';
import {
  decideKeyMint,
  flatPermissionsToGrantInputs,
  keyMintGrantInputs,
} from '../lib/api-key-rbac.js';
import { compileKey, compilePrincipal } from '../lib/rbac/compile.js';
import { normalizeForWrite } from '../lib/rbac/normalize.js';
import type { GrantRow, GrantScope, Principal, ServerTarget } from '../lib/rbac/types.js';

const NOW = new Date('2026-06-01T00:00:00.000Z');
const SRV1: ServerTarget = { id: 'srv1', nodeId: 'node1', ownerId: 'owner1' };
const SRV2: ServerTarget = { id: 'srv2', nodeId: 'node2', ownerId: 'owner2' };

function grant(
  id: string,
  scope: GrantScope,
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

function makePrincipal(options: {
  userId?: string;
  userGrants?: GrantRow[];
  keyGrants?: GrantRow[] | null;
  allPermissions?: boolean;
}): Principal {
  const userId = options.userId ?? 'user1';
  const user = compilePrincipal({
    userId,
    now: NOW,
    roles: [{ id: 'role1', name: 'Role', grants: options.userGrants ?? [] }],
  });
  if (options.keyGrants === null || options.keyGrants === undefined) return { user, key: null };
  return {
    user,
    key: {
      allPermissions: options.allPermissions ?? false,
      compiled: compileKey({
        id: 'key1',
        now: NOW,
        allPermissions: options.allPermissions ?? false,
        grants: options.keyGrants,
      }),
    },
  };
}

const context = {
  getServerTarget: (serverId: string) =>
    serverId === SRV1.id ? SRV1 : serverId === SRV2.id ? SRV2 : undefined,
};

const existsAll = () => true;
const existsNone = () => false;

describe('flatPermissionsToGrantInputs mapping (new-write semantics)', () => {
  it('maps panel values to panel grants', () => {
    expect(flatPermissionsToGrantInputs(['apikey.read'])).toEqual([
      { scope: 'panel', nodeId: null, serverId: null, permissions: ['apikey.read'] },
    ]);
    expect(flatPermissionsToGrantInputs(['*'])).toEqual([
      { scope: 'panel', nodeId: null, serverId: null, permissions: ['*'] },
    ]);
  });

  it('maps unscoped node values to null-target node grants (all nodes)', () => {
    expect(flatPermissionsToGrantInputs(['node.read'])).toEqual([
      { scope: 'node', nodeId: null, serverId: null, permissions: ['node.read'] },
    ]);
  });

  it('maps unscoped server values to null-target node_servers grants (all servers)', () => {
    expect(flatPermissionsToGrantInputs(['server.read'])).toEqual([
      { scope: 'node_servers', nodeId: null, serverId: null, permissions: ['server.read'] },
    ]);
  });

  it('maps scoped strings to targeted grants of the matching family', () => {
    expect(flatPermissionsToGrantInputs(['node.read:node1'])).toEqual([
      { scope: 'node', nodeId: 'node1', serverId: null, permissions: ['node.read'] },
    ]);
    expect(flatPermissionsToGrantInputs(['server.read:srv1'])).toEqual([
      { scope: 'server', nodeId: null, serverId: 'srv1', permissions: ['server.read'] },
    ]);
  });

  it('passes retired, unknown, malformed and scoped-panel values through for the normalizer to reject', () => {
    expect(flatPermissionsToGrantInputs(['admin.write'])[0]).toMatchObject({ scope: 'panel', permissions: ['admin.write'] });
    expect(flatPermissionsToGrantInputs(['not.a.real'])[0]).toMatchObject({ scope: 'panel', permissions: ['not.a.real'] });
    expect(flatPermissionsToGrantInputs(['apikey.read:x'])[0]).toMatchObject({ scope: 'panel', permissions: ['apikey.read:x'] });
    expect(flatPermissionsToGrantInputs(['server.read:'])[0]).toMatchObject({ scope: 'panel' });
  });
});

describe('scoped key write normalization pipeline', () => {
  const normalize = (permissions: string[], exists = existsAll) =>
    normalizeForWrite(keyMintGrantInputs({ permissions }), { exists });

  it('accepts canonical values and merges them per target', () => {
    const result = normalize(['server.read', 'file.read', 'apikey.read']);
    expect(result.ok).toBe(true);
    const servers = result.grants.find((g) => g.scope === 'node_servers');
    expect(servers?.permissions.sort()).toEqual(['file.read', 'server.read']);
    expect(result.grants.find((g) => g.scope === 'panel')?.permissions).toEqual(['apikey.read']);
  });

  it('does not expand legacy aliases on new writes (server.stop stays independent)', () => {
    const result = normalize(['server.stop']);
    expect(result.ok).toBe(true);
    expect(result.grants).toHaveLength(1);
    expect(result.grants[0].permissions).toEqual(['server.stop']);
  });

  it('rejects retired values', () => {
    for (const retired of ['admin.read', 'admin.write', 'apikey.manage', 'node.assign', 'node.server_manage']) {
      const result = normalize([retired]);
      expect(result.ok).toBe(false);
      expect(result.issues.some((issue) => issue.code === 'RETIRED_PERMISSION')).toBe(true);
    }
  });

  it('rejects unknown values', () => {
    const result = normalize(['not.a.real.permission']);
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === 'UNKNOWN_PERMISSION')).toBe(true);
  });

  it('rejects scoped panel strings', () => {
    const result = normalize(['apikey.read:x']);
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === 'SCOPED_PANEL_STRING')).toBe(true);
  });

  it('accepts scoped server strings only when the target exists', () => {
    const ok = normalize(['server.read:srv1'], existsAll);
    expect(ok.ok).toBe(true);
    expect(ok.grants[0]).toMatchObject({ scope: 'server', serverId: 'srv1', permissions: ['server.read'] });

    const missing = normalize(['server.read:srv1'], existsNone);
    expect(missing.ok).toBe(false);
    expect(missing.issues.some((issue) => issue.code === 'TARGET_NOT_FOUND')).toBe(true);
  });

  it('rejects out-of-family values per scope', () => {
    const result = normalizeForWrite(
      keyMintGrantInputs({ grants: [{ scope: 'panel', permissions: ['server.read'] }] }),
      { exists: existsAll },
    );
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === 'FAMILY_MISMATCH')).toBe(true);
  });
});

describe('decideKeyMint — allPermissions mints (C11)', () => {
  const allPerms = (editor: Principal, overrides: Partial<Parameters<typeof decideKeyMint>[1]> = {}) =>
    decideKeyMint(editor, {
      actorUserId: 'user1',
      targetUserId: 'user1',
      viaApiKey: false,
      allPermissions: true,
      grants: [],
      ...overrides,
    }, context);

  it('allows a session user to mint an allPermissions key for themselves', () => {
    const editor = makePrincipal({ userGrants: [grant('g1', 'panel', ['apikey.write'])] });
    expect(allPerms(editor)).toEqual({ ok: true });
  });

  it('denies an allPermissions mint authenticated by a scoped key for a non-superuser', () => {
    const editor = makePrincipal({
      userGrants: [grant('g1', 'panel', ['apikey.write'])],
      keyGrants: [grant('k1', 'panel', ['apikey.write'])],
    });
    const decision = allPerms(editor, { viaApiKey: true });
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.status).toBe(403);
  });

  it('denies an allPermissions mint authenticated by an allPermissions key for a non-superuser', () => {
    const editor = makePrincipal({
      userGrants: [grant('g1', 'panel', ['apikey.write'])],
      keyGrants: [],
      allPermissions: true,
    });
    const decision = allPerms(editor, { viaApiKey: true });
    expect(decision.ok).toBe(false);
  });

  it('allows a superuser session to mint allPermissions', () => {
    const editor = makePrincipal({ userGrants: [grant('g1', 'panel', ['*'])] });
    expect(allPerms(editor)).toEqual({ ok: true });
  });

  it('allows a superuser via an allPermissions key to mint allPermissions', () => {
    const editor = makePrincipal({
      userGrants: [grant('g1', 'panel', ['*'])],
      keyGrants: [],
      allPermissions: true,
    });
    expect(allPerms(editor, { viaApiKey: true })).toEqual({ ok: true });
  });

  it('denies a superuser via a scoped key without * (key ceiling still applies)', () => {
    const editor = makePrincipal({
      userGrants: [grant('g1', 'panel', ['*'])],
      keyGrants: [grant('k1', 'panel', ['apikey.write'])],
    });
    const decision = allPerms(editor, { viaApiKey: true });
    expect(decision.ok).toBe(false);
  });

  it('allows a superuser via a scoped key containing * to mint allPermissions', () => {
    const editor = makePrincipal({
      userGrants: [grant('g1', 'panel', ['*'])],
      keyGrants: [grant('k1', 'panel', ['*'])],
    });
    expect(allPerms(editor, { viaApiKey: true })).toEqual({ ok: true });
  });
});

describe('decideKeyMint — cross-user mints (C11)', () => {
  it('denies cross-user scoped mints for a non-superuser', () => {
    const editor = makePrincipal({ userGrants: [grant('g1', 'panel', ['apikey.write', 'user.read'])] });
    const decision = decideKeyMint(editor, {
      actorUserId: 'user1',
      targetUserId: 'user2',
      viaApiKey: false,
      allPermissions: false,
      grants: [{ scope: 'panel', nodeId: null, serverId: null, permissions: ['user.read'], expiresAt: null }],
    }, context);
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.message).toContain('superuser');
  });

  it('denies cross-user allPermissions mints for a non-superuser', () => {
    const editor = makePrincipal({ userGrants: [grant('g1', 'panel', ['apikey.write'])] });
    const decision = decideKeyMint(editor, {
      actorUserId: 'user1',
      targetUserId: 'user2',
      viaApiKey: false,
      allPermissions: true,
      grants: [],
    }, context);
    expect(decision.ok).toBe(false);
  });

  it('allows a superuser to mint for another user', () => {
    const editor = makePrincipal({ userGrants: [grant('g1', 'panel', ['*'])] });
    const decision = decideKeyMint(editor, {
      actorUserId: 'user1',
      targetUserId: 'user2',
      viaApiKey: false,
      allPermissions: true,
      grants: [],
    }, context);
    expect(decision.ok).toBe(true);
  });
});

describe('decideKeyMint — scoped coverage (C10/C11)', () => {
  const scoped = (editor: Principal, grants: Parameters<typeof decideKeyMint>[1]['grants']) =>
    decideKeyMint(editor, {
      actorUserId: 'user1',
      targetUserId: 'user1',
      viaApiKey: false,
      allPermissions: false,
      grants,
    }, context);

  it('allows grants the editor covers on the same panel target', () => {
    const editor = makePrincipal({ userGrants: [grant('g1', 'panel', ['apikey.write', 'user.read'])] });
    expect(scoped(editor, [
      { scope: 'panel', nodeId: null, serverId: null, permissions: ['user.read'], expiresAt: null },
    ])).toEqual({ ok: true });
  });

  it('denies panel grants the editor does not hold, naming them in the message', () => {
    const editor = makePrincipal({ userGrants: [grant('g1', 'panel', ['apikey.write'])] });
    const decision = scoped(editor, [
      { scope: 'panel', nodeId: null, serverId: null, permissions: ['user.read'], expiresAt: null },
    ]);
    expect(decision.ok).toBe(false);
    if (!decision.ok) {
      expect(decision.message).toContain("Cannot grant permissions you don't have");
      expect(decision.message).toContain('user.read');
    }
  });

  it('requires the all-node grant for null-target node grants', () => {
    const specific = makePrincipal({ userGrants: [grant('g1', 'node', ['node.read'], { nodeId: 'node1' })] });
    expect(scoped(specific, [
      { scope: 'node', nodeId: null, serverId: null, permissions: ['node.read'], expiresAt: null },
    ]).ok).toBe(false);

    const all = makePrincipal({ userGrants: [grant('g1', 'node', ['node.read'], { nodeId: null })] });
    expect(scoped(all, [
      { scope: 'node', nodeId: null, serverId: null, permissions: ['node.read'], expiresAt: null },
    ]).ok).toBe(true);
  });

  it('evaluates server grants on the concrete target, not globally', () => {
    const editor = makePrincipal({
      userGrants: [grant('g1', 'node_servers', ['file.read'], { nodeId: 'node1' })],
    });
    // Covered on a server of node1…
    expect(scoped(editor, [
      { scope: 'server', nodeId: null, serverId: 'srv1', permissions: ['file.read'], expiresAt: null },
    ]).ok).toBe(true);
    // …but not on a server of node2.
    expect(scoped(editor, [
      { scope: 'server', nodeId: null, serverId: 'srv2', permissions: ['file.read'], expiresAt: null },
    ]).ok).toBe(false);
  });

  it('lets ownership cover server grants only when no scoped key narrows it (C10)', () => {
    const ownerGrants = { userId: 'owner1', userGrants: [] as GrantRow[] };
    // Session owner: implicit owner set covers file.read on the owned server.
    expect(scoped(makePrincipal(ownerGrants), [
      { scope: 'server', nodeId: null, serverId: 'srv1', permissions: ['file.read'], expiresAt: null },
    ]).ok).toBe(true);
    // Scoped key without file.read: ownership never bypasses the key ceiling.
    const narrowed = makePrincipal({ ...ownerGrants, keyGrants: [] });
    expect(scoped(narrowed, [
      { scope: 'server', nodeId: null, serverId: 'srv1', permissions: ['file.read'], expiresAt: null },
    ]).ok).toBe(false);
    // allPermissions key: the live user answer (including ownership) applies.
    const allKey = makePrincipal({ ...ownerGrants, keyGrants: [], allPermissions: true });
    expect(scoped(allKey, [
      { scope: 'server', nodeId: null, serverId: 'srv1', permissions: ['file.read'], expiresAt: null },
    ]).ok).toBe(true);
  });

  it('a scoped key mints only within its own grants (user AND key on the same target)', () => {
    const editor = makePrincipal({
      userGrants: [grant('g1', 'panel', ['apikey.write', 'user.read', 'user.update'])],
      keyGrants: [grant('k1', 'panel', ['apikey.write', 'user.read'])],
    });
    expect(scoped(editor, [
      { scope: 'panel', nodeId: null, serverId: null, permissions: ['user.read'], expiresAt: null },
    ]).ok).toBe(true);
    const decision = scoped(editor, [
      { scope: 'panel', nodeId: null, serverId: null, permissions: ['user.update'], expiresAt: null },
    ]);
    expect(decision.ok).toBe(false);
  });

  it('a scoped key containing * is mintable only by a superuser-owned principal', () => {
    const starGrant = [{ scope: 'panel' as const, nodeId: null, serverId: null, permissions: ['*'], expiresAt: null }];
    const nonSuper = makePrincipal({ userGrants: [grant('g1', 'panel', ['apikey.write'])] });
    expect(scoped(nonSuper, starGrant).ok).toBe(false);

    const superSession = makePrincipal({ userGrants: [grant('g1', 'panel', ['*'])] });
    expect(scoped(superSession, starGrant).ok).toBe(true);

    // Superuser user side, but the scoped key lacks *: the intersection denies.
    const superNarrowKey = makePrincipal({
      userGrants: [grant('g1', 'panel', ['*'])],
      keyGrants: [grant('k1', 'panel', ['apikey.write'])],
    });
    expect(scoped(superNarrowKey, starGrant).ok).toBe(false);
  });

  it('allows an empty scoped mint (a key with no grants)', () => {
    const editor = makePrincipal({ userGrants: [grant('g1', 'panel', ['apikey.write'])] });
    expect(scoped(editor, [])).toEqual({ ok: true });
  });
});
