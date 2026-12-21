/**
 * Canonical permission vocabulary for the RBAC core.
 *
 * Pure data + classifiers, no imports outside ./types.js. Every permission
 * belongs to exactly one family (panel / node / server) or is retired or
 * unknown. The families mirror the three UI sections; storage scopes map to
 * families in compile.ts.
 *
 * Binding rules implemented here:
 * - New writes use exact canonical permissions; the retired values
 *   (admin.read, admin.write, apikey.manage, node.assign, node.server_manage)
 *   are recognized but rejected by normalizeForWrite. Legacy alias values
 *   that remain canonical (server.stop, server.update, server.suspend,
 *   server.transfer, server.create, node.update) are INDEPENDENT in new
 *   writes — their old split targets are only added back by the explicit
 *   legacy expansion in normalize.ts.
 * - Read classification and protected-class metadata are explicit, not
 *   derived from string suffixes.
 */

import type { GrantScope } from './types.js';

export type PermissionFamily = 'panel' | 'node' | 'server';

export const SUPERUSER_PERMISSION = '*';

/** Panel family: the Panel UI section. Never implies node or server rights. */
export const PANEL_PERMISSIONS: readonly string[] = [
  'user.read', 'user.create', 'user.update', 'user.delete', 'user.ban', 'user.unban', 'user.set_roles',
  'role.read', 'role.create', 'role.update', 'role.delete',
  'template.read', 'template.create', 'template.update', 'template.delete',
  'location.read', 'location.create', 'location.update', 'location.delete',
  'apikey.read', 'apikey.write', 'apikey.read_all',
  'node.create', 'node.grant_access',
  'server.create',
  'settings.read', 'settings.write',
  'diagnostics.download', 'migration.manage', 'update.trigger',
];

/** Node family: the node itself (Nodes UI section, first column). */
export const NODE_PERMISSIONS: readonly string[] = [
  'node.read', 'node.view_stats', 'node.update', 'node.delete',
  'node.agent_control', 'node.manage_allocation', 'node.create_servers',
];

/**
 * Server family: every canonical server permission. This is the existing
 * ALL_SERVER_PERMISSIONS catalog plus server.suspend and server.share.
 * server.create is deliberately NOT here — it is a panel permission.
 */
export const SERVER_PERMISSIONS: readonly string[] = [
  'server.read', 'server.start', 'server.stop', 'server.kill',
  'server.install', 'server.reinstall', 'server.rebuild',
  'server.update', 'server.startup', 'server.resources',
  'server.network', 'server.storage', 'server.archive', 'server.migrate',
  'server.transfer', 'server.delete', 'server.schedule', 'server.clone',
  'server.suspend', 'server.share',
  'console.read', 'console.write',
  'file.read', 'file.write',
  'backup.read', 'backup.create', 'backup.restore', 'backup.delete', 'backup.download', 'backup.pin',
  'database.read', 'database.create', 'database.rotate', 'database.delete',
  'alert.read', 'alert.create', 'alert.update', 'alert.delete',
  'mods.manage', 'plugins.manage',
];

export const FAMILY_PERMISSIONS: Readonly<Record<PermissionFamily, readonly string[]>> = {
  panel: PANEL_PERMISSIONS,
  node: NODE_PERMISSIONS,
  server: SERVER_PERMISSIONS,
};

export const ALL_CANONICAL_PERMISSIONS: readonly string[] = [
  ...PANEL_PERMISSIONS,
  ...NODE_PERMISSIONS,
  ...SERVER_PERMISSIONS,
];

/**
 * Explicit read classification. Used by the admin.read legacy expansion and
 * by read-only audits; NOT derived from a '.read' suffix (node.view_stats,
 * backup.download, diagnostics.download and apikey.read_all are reads too).
 */
export const READ_PERMISSIONS: ReadonlySet<string> = new Set([
  // panel
  'user.read', 'role.read', 'template.read', 'location.read',
  'apikey.read', 'apikey.read_all', 'settings.read', 'diagnostics.download',
  // node
  'node.read', 'node.view_stats',
  // server
  'server.read', 'console.read', 'file.read',
  'backup.read', 'backup.download', 'database.read', 'alert.read',
]);

/**
 * Protected-class grants cannot carry an expiry (spec §13.2): '*',
 * role.update, user.set_roles, settings.write. normalizeForWrite rejects
 * expiresAt on any grant holding one of these.
 */
export const NO_EXPIRY_PERMISSIONS: ReadonlySet<string> = new Set([
  SUPERUSER_PERMISSION,
  'role.update',
  'user.set_roles',
  'settings.write',
]);

/**
 * Holders of any of these are protected accounts (spec §5.5): only a
 * superuser may change their password/email, delete, ban, wipe 2FA, or remove
 * their roles/direct access. Distinct from the no-expiry class on purpose.
 * settings.read alone is deliberately excluded; the explicit Role
 * administratorLevel marker is evaluated separately by the DB-bound guards.
 */
export const PROTECTED_ACCOUNT_PERMISSIONS: ReadonlySet<string> = new Set([
  SUPERUSER_PERMISSION,
  'role.update',
  'user.set_roles',
  'settings.write',
]);

export interface RetiredPermissionInfo {
  value: string;
  /**
   * Direct canonical replacements when the mapping is local. Empty when the
   * replacement is a grant-shape expansion performed by
   * expandLegacyForMigration (admin.*, node.server_manage).
   */
  replacedBy: readonly string[];
  note: string;
}

/**
 * Legacy-only values recognized as retired. normalizeForWrite rejects them
 * (ROLE_GRANT_RETIRED_PERMISSION); expandLegacyForMigration is the only path
 * that turns them into new-style grants.
 */
export const RETIRED_PERMISSIONS: readonly RetiredPermissionInfo[] = [
  {
    value: 'admin.read',
    replacedBy: [],
    note: 'Expanded into explicit read grants (panel + node + node_servers, incl. settings.read and apikey.read_all) by expandLegacyForMigration.',
  },
  {
    value: 'admin.write',
    replacedBy: [],
    note: 'Expanded into every panel permission + all-node node grant + all-server node_servers grant (incl. server.share) by expandLegacyForMigration.',
  },
  {
    value: 'apikey.manage',
    replacedBy: ['apikey.read', 'apikey.write'],
    note: 'Split into apikey.read + apikey.write.',
  },
  {
    value: 'node.assign',
    replacedBy: ['node.grant_access'],
    note: 'Replaced by the narrower panel permission node.grant_access.',
  },
  {
    value: 'node.server_manage',
    replacedBy: [],
    note: 'Becomes a node_servers grant through node-assignment pairing during migration; never expanded inside shares.',
  },
];

/**
 * Additive legacy split expansions for values that REMAIN canonical.
 * Applied only by the explicit migration/adapter expansion — new writes treat
 * the stored value as independent (granting server.stop no longer implies
 * server.kill).
 */
export const LEGACY_ADDITIVE_EXPANSIONS: Readonly<Record<string, readonly string[]>> = {
  'server.stop': ['server.kill'],
  'server.update': ['server.startup', 'server.resources', 'server.network', 'server.storage'],
  'server.suspend': ['server.archive'],
  'server.transfer': ['server.migrate'],
  'node.update': ['node.agent_control'],
  // server.create is special-cased in expandLegacyForMigration: it emits the
  // panel permission server.create plus an all-server server.clone grant.
};

/**
 * Owner implicit server set: owners are NOT unrestricted. backup.pin,
 * server.archive and server.suspend are excluded unless separately granted;
 * owners always have server.share (it is in SERVER_PERMISSIONS and not
 * excluded here).
 */
export const OWNER_IMPLICIT_EXCLUSIONS: readonly string[] = [
  'backup.pin',
  'server.archive',
  'server.suspend',
];

export const OWNER_IMPLICIT_PERMISSIONS: readonly string[] = SERVER_PERMISSIONS.filter(
  (p) => !OWNER_IMPLICIT_EXCLUSIONS.includes(p),
);

export type PermissionClassification =
  | {
      kind: 'canonical';
      value: string;
      family: PermissionFamily;
      read: boolean;
      protectedClass: boolean;
      protectedAccount: boolean;
    }
  | { kind: 'retired'; value: string; info: RetiredPermissionInfo }
  | { kind: 'unknown'; value: string };

const CANONICAL_FAMILY = new Map<string, PermissionFamily>();
for (const family of ['panel', 'node', 'server'] as const) {
  for (const value of FAMILY_PERMISSIONS[family]) {
    CANONICAL_FAMILY.set(value, family);
  }
}

const RETIRED_BY_VALUE = new Map<string, RetiredPermissionInfo>(
  RETIRED_PERMISSIONS.map((info) => [info.value, info]),
);

/** Classify any stored string: canonical family, retired, or unknown. */
export function classifyPermission(value: string): PermissionClassification {
  if (value === SUPERUSER_PERMISSION) {
    return {
      kind: 'canonical',
      value,
      family: 'panel',
      read: false,
      protectedClass: true,
      protectedAccount: true,
    };
  }
  const family = CANONICAL_FAMILY.get(value);
  if (family !== undefined) {
    return {
      kind: 'canonical',
      value,
      family,
      read: READ_PERMISSIONS.has(value),
      protectedClass: NO_EXPIRY_PERMISSIONS.has(value),
      protectedAccount: PROTECTED_ACCOUNT_PERMISSIONS.has(value),
    };
  }
  const retired = RETIRED_BY_VALUE.get(value);
  if (retired !== undefined) {
    return { kind: 'retired', value, info: retired };
  }
  return { kind: 'unknown', value };
}

/** Family of a canonical value; null for retired/unknown ('*' → 'panel'). */
export function permissionFamily(value: string): PermissionFamily | null {
  const classification = classifyPermission(value);
  return classification.kind === 'canonical' ? classification.family : null;
}

export function isCanonicalPermission(value: string): boolean {
  return classifyPermission(value).kind === 'canonical';
}

export function isRetiredPermission(value: string): boolean {
  return classifyPermission(value).kind === 'retired';
}

export function isReadPermission(value: string): boolean {
  return READ_PERMISSIONS.has(value);
}

/** True for '*', role.update, user.set_roles, settings.write (no-expiry class). */
export function isProtectedClassPermission(value: string): boolean {
  return NO_EXPIRY_PERMISSIONS.has(value);
}

export function isProtectedAccountPermission(value: string): boolean {
  return PROTECTED_ACCOUNT_PERMISSIONS.has(value);
}

/** The family a storage scope accepts, or null for panel (panel + '*'). */
export function familyForScope(scope: GrantScope): PermissionFamily {
  switch (scope) {
    case 'panel':
      return 'panel';
    case 'node':
      return 'node';
    case 'node_servers':
    case 'server':
      return 'server';
  }
}

/**
 * Split 'permission:resourceId' into base + target. A colon with an empty
 * remainder is malformed and reported as base = the whole string, target =
 * null-with-error via `malformed: true`.
 */
export function parseScopedPermission(value: string): {
  base: string;
  target: string | null;
  malformed: boolean;
} {
  const colonIndex = value.indexOf(':');
  if (colonIndex === -1) return { base: value, target: null, malformed: false };
  const base = value.slice(0, colonIndex);
  const target = value.slice(colonIndex + 1);
  if (base.length === 0 || target.length === 0) {
    return { base: value, target: null, malformed: true };
  }
  return { base, target, malformed: false };
}
