/**
 * Permissions Catalog
 *
 * Central definition of all permission categories and their individual permissions.
 * Used by:
 *   - API key creation (frontend selector + backend validation)
 *   - Role management UI
 *   - Permission display throughout the app
 */

export interface PermissionCategory {
  id: string;
  label: string;
  description: string;
  permissions: { value: string; label: string }[];
}

export const PERMISSION_CATEGORIES: PermissionCategory[] = [
  {
    id: 'admin',
    label: 'Administration',
    description: 'Full admin access to all system features',
    permissions: [
      { value: '*', label: 'Super Admin (all permissions)' },
      { value: 'admin.read', label: 'View admin panel' },
      { value: 'admin.write', label: 'Manage admin settings' },
    ],
  },
  {
    id: 'servers',
    label: 'Servers',
    description: 'Create, manage, and delete game servers',
    permissions: [
      { value: 'server.read', label: 'View servers' },
      { value: 'server.create', label: 'Create servers' },
      { value: 'server.start', label: 'Start servers' },
      { value: 'server.stop', label: 'Stop servers' },
      { value: 'server.delete', label: 'Delete servers' },
      { value: 'server.suspend', label: 'Suspend servers' },
      { value: 'server.share', label: 'Manage server access and sharing' },
      { value: 'server.transfer', label: 'Transfer ownership' },
      { value: 'server.schedule', label: 'Manage schedules/tasks' },
      { value: 'server.update', label: 'Update server settings' },
      { value: 'server.startup', label: 'Edit startup command and variables' },
      { value: 'server.resources', label: 'Change memory/CPU/disk and allocations' },
      { value: 'server.install', label: 'Install servers' },
      { value: 'server.reinstall', label: 'Reinstall servers' },
      { value: 'server.rebuild', label: 'Rebuild servers' },
      { value: 'server.clone', label: 'Clone servers' },
      { value: 'server.kill', label: 'Force-kill servers' },
      { value: 'server.network', label: 'Manage allocations and ports' },
      { value: 'server.storage', label: 'Resize server storage' },
      { value: 'server.archive', label: 'Archive and restore servers' },
      { value: 'server.migrate', label: 'Move servers between nodes' },
    ],
  },
  {
    id: 'nodes',
    label: 'Nodes',
    description: 'Manage compute nodes',
    permissions: [
      { value: 'node.read', label: 'View nodes' },
      { value: 'node.create', label: 'Create nodes' },
      { value: 'node.update', label: 'Update nodes' },
      { value: 'node.delete', label: 'Delete nodes' },
      { value: 'node.view_stats', label: 'View node statistics' },
      { value: 'node.manage_allocation', label: 'Manage allocations' },
      { value: 'node.assign', label: 'Assign nodes' },
      { value: 'node.server_manage', label: 'Manage servers on assigned nodes' },
      { value: 'node.agent_control', label: 'Restart and update node agents' },
    ],
  },
  {
    id: 'locations',
    label: 'Locations',
    description: 'Manage server locations',
    permissions: [
      { value: 'location.read', label: 'View locations' },
      { value: 'location.create', label: 'Create locations' },
      { value: 'location.update', label: 'Update locations' },
      { value: 'location.delete', label: 'Delete locations' },
    ],
  },
  {
    id: 'templates',
    label: 'Templates',
    description: 'Manage game server templates',
    permissions: [
      { value: 'template.read', label: 'View templates' },
      { value: 'template.create', label: 'Create templates' },
      { value: 'template.update', label: 'Update templates' },
      { value: 'template.delete', label: 'Delete templates' },
    ],
  },
  {
    id: 'users',
    label: 'Users',
    description: 'Manage user accounts',
    permissions: [
      { value: 'user.read', label: 'View users' },
      { value: 'user.create', label: 'Create users' },
      { value: 'user.update', label: 'Update users' },
      { value: 'user.delete', label: 'Delete users' },
      { value: 'user.ban', label: 'Ban users' },
      { value: 'user.unban', label: 'Unban users' },
      { value: 'user.set_roles', label: 'Assign roles' },
    ],
  },
  {
    id: 'roles',
    label: 'Roles',
    description: 'Manage permission roles',
    permissions: [
      { value: 'role.read', label: 'View roles' },
      { value: 'role.create', label: 'Create roles' },
      { value: 'role.update', label: 'Update roles' },
      { value: 'role.delete', label: 'Delete roles' },
    ],
  },
  {
    id: 'backups',
    label: 'Backups',
    description: 'Manage server backups',
    permissions: [
      { value: 'backup.read', label: 'View backups' },
      { value: 'backup.create', label: 'Create backups' },
      { value: 'backup.delete', label: 'Delete backups' },
      { value: 'backup.restore', label: 'Restore backups' },
      { value: 'backup.download', label: 'Download backups' },
      { value: 'backup.pin', label: 'Pin backups (ignore retention limit)' },
    ],
  },
  {
    id: 'files',
    label: 'Files',
    description: 'Access server file manager',
    permissions: [
      { value: 'file.read', label: 'Read files' },
      { value: 'file.write', label: 'Write files' },
    ],
  },
  {
    id: 'console',
    label: 'Console',
    description: 'Access server console',
    permissions: [
      { value: 'console.read', label: 'View console' },
      { value: 'console.write', label: 'Send commands' },
    ],
  },
  {
    id: 'databases',
    label: 'Databases',
    description: 'Manage server databases',
    permissions: [
      { value: 'database.read', label: 'View databases' },
      { value: 'database.create', label: 'Create databases' },
      { value: 'database.delete', label: 'Delete databases' },
      { value: 'database.rotate', label: 'Rotate passwords' },
    ],
  },
  {
    id: 'alerts',
    label: 'Alerts',
    description: 'Manage server alerts',
    permissions: [
      { value: 'alert.read', label: 'View alerts' },
      { value: 'alert.create', label: 'Create alerts' },
      { value: 'alert.update', label: 'Update alerts' },
      { value: 'alert.delete', label: 'Delete alerts' },
    ],
  },
  {
    id: 'apikeys',
    label: 'API Keys',
    description: 'Manage API keys',
    permissions: [
      // apikey.manage stays listed during the split alias window (wave 2
      // removes it; legacy grants keep working via LEGACY_ALIASES).
      { value: 'apikey.manage', label: 'Create and manage API keys' },
      { value: 'apikey.read', label: 'View API keys' },
      { value: 'apikey.write', label: 'Create and manage own API keys' },
    ],
  },
  {
    id: 'server-content',
    label: 'Server Content',
    description: 'Install and remove mods and plugins on servers',
    permissions: [
      { value: 'mods.manage', label: 'Manage mods and datapacks' },
      { value: 'plugins.manage', label: 'Manage server plugins' },
    ],
  },
  {
    id: 'operations',
    label: 'Panel Operations',
    description: 'Run migrations, trigger panel updates, download diagnostics',
    permissions: [
      { value: 'migration.manage', label: 'Run Pterodactyl migrations' },
      { value: 'update.trigger', label: 'Trigger panel updates' },
      { value: 'diagnostics.download', label: 'Download diagnostics bundles' },
    ],
  },
];

/** All valid permission values (flat list) */
export const ALL_PERMISSIONS = PERMISSION_CATEGORIES.flatMap((c) =>
  c.permissions.map((p) => p.value),
);

// Vocabulary single source: the pure data lives in permission-vocabulary.ts
// (dependency-free) so lib/permissions.ts can consume it without an import
// cycle. This module re-exports it as the public source.
export {
  READ_PERMISSIONS,
  LEGACY_ALIASES,
  PERMISSION_PRESETS,
  satisfiesLegacyAlias,
  expandPermissionAliases,
} from './permission-vocabulary.js';

import { LEGACY_ALIASES as LEGACY_ALIAS_MAP } from './permission-vocabulary.js';

/**
 * True for '*', any catalog value, any legacy split value, or a scoped form
 * 'value:resourceId' of either. Validation schemas use this so unknown
 * permission strings stop entering the grant stores.
 */
export function isValidPermission(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (value === '*') return true;
  const colonIndex = value.indexOf(':');
  if (colonIndex === -1) {
    return (
      ALL_PERMISSIONS.includes(value) ||
      Object.prototype.hasOwnProperty.call(LEGACY_ALIAS_MAP, value)
    );
  }
  const base = value.slice(0, colonIndex);
  const scope = value.slice(colonIndex + 1);
  if (scope.length === 0 || base === '*') return false;
  return (
    ALL_PERMISSIONS.includes(base) ||
    Object.prototype.hasOwnProperty.call(LEGACY_ALIAS_MAP, base)
  );
}

/** Get human-readable label for a permission value */
export function getPermissionLabel(value: string): string {
  if (value === '*') return 'Super Admin';
  for (const cat of PERMISSION_CATEGORIES) {
    const perm = cat.permissions.find((p) => p.value === value);
    if (perm) return perm.label;
  }
  return value;
}

/** Get category for a permission value */
export function getPermissionCategory(value: string): PermissionCategory | undefined {
  for (const cat of PERMISSION_CATEGORIES) {
    if (cat.permissions.some((p) => p.value === value)) return cat;
  }
  return undefined;
}

/**
 * Check if a request's user has a specific permission.
 * Uses request.user.permissions which is populated by the auth middleware
 * for both session and API key authentication.
 * `admin.write` satisfies any concrete permission; `admin.read` any read.
 */
export function hasPermission(request: any, permission: string): boolean {
  const principal = requestRbacPrincipal(request);
  if (principal !== null) return flatPrincipalPermission(principal, permission);
  const perms: string[] = request.user?.permissions ?? [];
  return hasGrant(perms, permission);
}

/**
 * Check if a request's user has admin-level access.
 */
export function isAdmin(request: any): boolean {
  const principal = requestRbacPrincipal(request);
  if (principal !== null) return flatPrincipalPermission(principal, 'admin.read');
  const perms: string[] = request.user?.permissions ?? [];
  return perms.includes('*') || perms.includes('admin.write') || perms.includes('admin.read');
}

/**
 * Check if a request's user has any of the specified permissions.
 */
export function hasAnyPermission(request: any, permissions: string[]): boolean {
  const principal = requestRbacPrincipal(request);
  if (principal !== null) return permissions.some((permission) => flatPrincipalPermission(principal, permission));
  const perms: string[] = request.user?.permissions ?? [];
  return permissions.some((p) => hasGrant(perms, p));
}

import { prisma } from '../db.js';
import { SimpleCache } from './cache.js';
import { registerCacheStats } from './cache.js';
import { onCacheInvalidate } from './cache-bus.js';
import { hasGrant } from './permissions.js';
import { requestRbacPrincipal } from './rbac/request.js';
import {
  exactPermissionArray,
  flatPrincipalPermission,
  flattenCompiledForLegacy,
  hasLegacyReadAdminSet,
  hasLegacyWriteAdminSet,
} from './rbac/principal.js';
import { flushRbacResolver, invalidateRbacResolver, resolveUserCompiled } from './rbac/resolver.js';
import { effectiveServerPermissionsUser, nodeAllows } from './rbac/check.js';

/**
 * The canonical server-scoped permission set — the "subuser permission list".
 *
 * Single source of truth for:
 *   - ServerAccess (subuser) grants
 *   - Role-scoped grants (RoleServerGrant / RoleNodeGrant validation)
 *   - getEffectiveServerPermissions mapping
 *   - GET /api/permissions/server → the frontend permission checklist
 *     (subuser UI + role wizard consume this, so new permissions appear
 *     in both automatically)
 */
export const ALL_SERVER_PERMISSIONS = [
  'server.read', 'server.start', 'server.stop', 'server.kill',
  'server.install', 'server.reinstall', 'server.rebuild', 'server.update',
  'server.startup', 'server.resources',
  'server.network', 'server.storage', 'server.archive', 'server.migrate',
  'server.transfer', 'server.delete', 'server.schedule', 'server.clone',
  'server.suspend', 'server.share',
  'console.read', 'console.write',
  'file.read', 'file.write',
  'backup.read', 'backup.create', 'backup.restore', 'backup.delete', 'backup.download',
  'backup.pin',
  'database.read', 'database.create', 'database.rotate', 'database.delete',
  'alert.read', 'alert.create', 'alert.update', 'alert.delete',
  'mods.manage', 'plugins.manage',
] as const;

// 30-second TTL cache for resolved user permissions
const permissionsCache = new SimpleCache<string, string[]>(30_000);
// Shorter TTL for server/node-scoped resolutions (key
// `${userId}:${serverId}:${nodeId}`); role-grant mutations flush this cache
// explicitly.
const scopedPermissionsCache = new SimpleCache<string, string[]>(15_000);

registerCacheStats('permissions.user', () => permissionsCache.stats());
registerCacheStats('permissions.scoped', () => scopedPermissionsCache.stats());

/**
 * Resolve a user's effective permissions from their roles, bypassing the
 * 30s cache. Use only for privilege-escalation guards where a stale snapshot
 * could let a recently-demoted editor grant permissions they no longer hold.
 */
export async function resolveUserPermissionsLive(userId: string): Promise<string[]> {
  const compiled = await resolveUserCompiled({ userId, bypassCache: true });
  return flattenCompiledForLegacy(compiled);
}

/**
 * Resolve a user's effective permissions from their roles.
 * Returns a flat array of unique permission strings.
 */
export async function resolveUserPermissions(
  userId: string,
): Promise<string[]> {
  const cached = permissionsCache.get(userId);
  if (cached) return cached;
  const compiled = await resolveUserCompiled({ userId });
  const result = flattenCompiledForLegacy(compiled);
  permissionsCache.set(userId, result);
  return result;
}

/**
 * Same as resolveUserPermissions but with a caller-supplied Prisma client
 * (used by lib/permissions.hasPermission and tests that inject fakes).
 * Cache entries share the user-keyed store; invalidation hooks cover both.
 */
export async function resolveUserPermissionsWithClient(
  client: { role: { findMany: Function } },
  userId: string,
): Promise<string[]> {
  const candidate = client as unknown as {
    user?: { findUnique?: unknown };
    roleGrant?: { findMany?: unknown };
    systemSetting?: { findFirst?: unknown };
  };
  if (typeof candidate.user?.findUnique === 'function' &&
      typeof candidate.roleGrant?.findMany === 'function' &&
      typeof candidate.systemSetting?.findFirst === 'function') {
    const compiled = await resolveUserCompiled({ client: client as unknown as typeof prisma, userId });
    return flattenCompiledForLegacy(compiled);
  }
  const cached = permissionsCache.get(userId);
  if (cached) return cached;
  const roles = await client.role.findMany({
    where: { users: { some: { id: userId } } },
    select: { permissions: true },
  });
  const permissions = new Set<string>();
  for (const role of roles) {
    for (const perm of role.permissions) permissions.add(perm);
  }
  const result = [...permissions];
  permissionsCache.set(userId, result);
  return result;
}

/**
 * Pure merge of global role permissions with server-scoped and node-scoped
 * role grants (RoleServerGrant / RoleNodeGrant). Kept pure for unit tests.
 */
export function mergeServerPermissions(
  globalPerms: string[],
  serverGrantRows: string[][],
  nodeGrantRows: string[][],
): string[] {
  const set = new Set<string>(globalPerms);
  for (const row of serverGrantRows) for (const p of row) set.add(p);
  for (const row of nodeGrantRows) for (const p of row) set.add(p);
  return [...set];
}

/**
 * Resolve a user's effective permissions for a SPECIFIC server:
 * global role permissions UNION RoleServerGrant rows for this server
 * UNION RoleNodeGrant rows covering this server's node (wildcard
 * "all nodes" grants have nodeId null).
 *
 * Powers the requiredPermission branch of decideServerAccess and
 * getEffectiveServerPermissions, so role-scoped grants apply consistently
 * across every per-server check.
 */
export async function resolveServerPermissions(
  userId: string,
  serverId: string,
  nodeId: string | null,
  client: Pick<typeof prisma, "roleServerGrant" | "roleNodeGrant"> = prisma,
): Promise<string[]> {
  // SECURITY: the key must include both targets. Node-scoped resolutions pass
  // a serverId of "" with a real nodeId; keying only on userId made a grant on
  // one target authorize another target through a cache collision.
  const cacheKey = `${userId}:${serverId}:${nodeId ?? ''}`;
  const cached = scopedPermissionsCache.get(cacheKey);
  if (cached) return cached;

  const candidate = client as unknown as {
    user?: { findUnique?: unknown };
    roleGrant?: { findMany?: unknown };
    systemSetting?: { findFirst?: unknown };
    server?: { findUnique?: unknown };
  };
  const fullClient = typeof candidate.user?.findUnique === 'function' &&
    typeof candidate.roleGrant?.findMany === 'function' &&
    typeof candidate.systemSetting?.findFirst === 'function' &&
    typeof candidate.server?.findUnique === 'function';

  if (fullClient) {
    const full = client as unknown as typeof prisma;
    const compiled = await resolveUserCompiled({ client: full, userId });
    let targetNodeId = nodeId;
    const values = new Set<string>();

    if (serverId) {
      const server = await full.server.findUnique({
        where: { id: serverId },
        select: { id: true, nodeId: true, ownerId: true },
      });
      // A missing target must not fall back to a global permission set.
      if (server === null) return exactPermissionArray([]);
      targetNodeId = server.nodeId;
      for (const permission of effectiveServerPermissionsUser(compiled, server)) values.add(permission);
    } else {
      for (const permission of compiled.serversAll) values.add(permission);
      if (targetNodeId !== null) {
        for (const permission of compiled.serversOnNode.get(targetNodeId) ?? []) values.add(permission);
      }
    }

    // Compatibility markers for older raw-includes callers. The array is
    // exact-marked below, so these markers never re-enable alias expansion.
    if (compiled.superuser) values.add('*');
    if (hasLegacyWriteAdminSet(compiled)) values.add('admin.write');
    if (hasLegacyReadAdminSet(compiled)) values.add('admin.read');
    if (targetNodeId !== null && nodeAllows(compiled, 'node.update', targetNodeId)) values.add('node.update');

    const result = exactPermissionArray(values);
    scopedPermissionsCache.set(cacheKey, result);
    return result;
  }

  // Incomplete mock clients retain the old store-specific behavior. Real
  // Prisma clients always take the target-aware branch above.
  const [globalPerms, serverGrants, nodeGrants] = await Promise.all([
    resolveUserPermissions(userId),
    client.roleServerGrant.findMany({
      where: {
        serverId,
        role: { users: { some: { id: userId } } },
      },
      select: { permissions: true },
    }),
    client.roleNodeGrant.findMany({
      where: {
        role: { users: { some: { id: userId } } },
        OR: [{ nodeId: null }, ...(nodeId ? [{ nodeId }] : [])],
      },
      select: { permissions: true },
    }),
  ]);

  const result = mergeServerPermissions(
    globalPerms,
    serverGrants.map((g) => g.permissions),
    nodeGrants.map((g) => g.permissions),
  );
  scopedPermissionsCache.set(cacheKey, result);
  return result;
}

/**
 * Invalidate cached permissions for a specific user.
 * Broadcasts to sibling workers when clustered.
 */
export function invalidateUserPermissions(userId: string): void {
  permissionsCache.delete(userId);
  // Scoped entries are keyed `${userId}:${serverId}` with no prefix scan, so
  // clear the scoped map locally instead of relying on the broadcast round-trip.
  scopedPermissionsCache.clear();
  invalidateRbacResolver(userId);
}

/**
 * Flush the entire permissions cache (global + server-scoped).
 * Broadcasts to sibling workers when clustered.
 */
export function flushPermissionsCache(): void {
  permissionsCache.clear();
  scopedPermissionsCache.clear();
  flushRbacResolver();
}

// Multi-worker IPC handlers (local-only apply; broadcast already done by sender)
onCacheInvalidate('permissions', (payload) => {
  if (payload.flushAll || !payload.userId) {
    permissionsCache.clear();
    scopedPermissionsCache.clear();
  } else {
    permissionsCache.delete(payload.userId);
    // Scoped entries are keyed `${userId}:${serverId}` — no prefix scan on
    // SimpleCache, so a user-targeted invalidation clears the scoped map too.
    scopedPermissionsCache.clear();
  }
});
