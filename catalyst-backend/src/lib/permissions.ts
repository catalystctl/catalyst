/**
 * Catalyst - RBAC Permission Utilities
 *
 * Provides permission checking with scoped permission support.
 *
 * Scope format: "permission:resourceId"
 * - "*" = wildcard, grants all permissions
 * - "node.delete" = grants delete access to ALL nodes
 * - "node.delete:node_abc123" = grants delete access ONLY to node_abc123
 *
 * Checking "node.delete" for "node_xyz789":
 * 1. Check for "node.delete:*" (wildcard resource)
 * 2. Check for "node.delete:node_xyz789" (specific resource)
 * 3. Check for "node.delete" (all resources)
 */

import type { PrismaClient } from '../generated/prisma/client.js';
import { SimpleCache } from "./cache.js";
import { broadcastCacheInvalidate, onCacheInvalidate } from "./cache-bus.js";
import { registerCacheStats } from "./cache.js";
import {
  READ_PERMISSIONS,
  satisfiesLegacyAlias,
} from "./permission-vocabulary.js";
import { isExactPermissionArray, isExactPermissionCollection, exactPermissionSet, flattenCompiledForLegacy, hasLegacyReadAdminSet, hasLegacyWriteAdminSet } from "./rbac/principal.js";
import {
  flushRbacResolver,
  invalidateRbacResolver,
  resolvePrincipal,
  resolveUserCompiled,
} from "./rbac/resolver.js";
import { canNodeOnTarget, canNodeServersOnTarget, canPanel, canServer } from "./rbac/check.js";
import { permissionFamily } from "./rbac/vocabulary.js";
import { rbacGrantsOnly } from "./rbac/guards.js";
import {
  assignNodeGrant,
  getGrantsNodeAssignments,
  getGrantsUserNodeAssignments,
  removeGrantAssignment,
} from "./rbac/node-assignment-adapter.js";

// Canonical preset list (single source: permission-vocabulary.ts, re-exported
// by permissions-catalog.ts). Re-exported here for the existing roles.ts import.
export { PERMISSION_PRESETS } from "./permission-vocabulary.js";

// 30-second TTL cache for isAdminUser results
const adminUserCache = new SimpleCache<string, boolean>(30_000);

// In-memory permission caches to avoid N+1 queries.
// TTL of 30s balances freshness with query reduction.
const nodeAccessCache = new SimpleCache<string, boolean>(30_000);
const userAccessibleNodesCache = new SimpleCache<string, { nodeIds: string[]; hasWildcard: boolean }>(30_000);

registerCacheStats('permissions.adminUser', () => adminUserCache.stats());
registerCacheStats('permissions.nodeAccess', () => nodeAccessCache.stats());
registerCacheStats('permissions.accessibleNodes', () => userAccessibleNodesCache.stats());

/** Local-only clear (no broadcast) — used by IPC receivers. */
function clearAdminUserCacheLocal(userId?: string): void {
  if (!userId) {
    adminUserCache.clear();
    return;
  }
  // Keys are `${userId}:true` / `${userId}:false`
  adminUserCache.delete(`${userId}:true`);
  adminUserCache.delete(`${userId}:false`);
}

function clearNodeAccessCachesLocal(userId?: string): void {
  if (!userId) {
    nodeAccessCache.clear();
    userAccessibleNodesCache.clear();
    return;
  }
  // nodeAccess keys are `${userId}:${nodeId}` — scan prefix
  // SimpleCache has no iterator export; clear whole map on user-scoped for safety.
  // TTL is 30s; user-scoped precision is best-effort via full clear of related maps.
  nodeAccessCache.clear();
  // Keys include the access mode so invalidate both read and write results.
  userAccessibleNodesCache.delete(`getUserAccessibleNodes:read:${userId}`);
  userAccessibleNodesCache.delete(`getUserAccessibleNodes:write:${userId}`);
}

/**
 * Invalidate isAdminUser cache for a user (or all users).
 * Broadcasts to sibling workers when clustered.
 */
export function invalidateAdminUserCache(userId?: string): void {
  clearAdminUserCacheLocal(userId);
  broadcastCacheInvalidate("admin-user", userId ? { userId } : { flushAll: true });
}

/**
 * Invalidate node-access caches for a user (or all).
 * Broadcasts to sibling workers when clustered.
 */
export function invalidateNodeAccessCache(userId?: string): void {
  clearNodeAccessCachesLocal(userId);
  broadcastCacheInvalidate("node-access", userId ? { userId } : { flushAll: true });
}

/** Keep the WebSocket gateway's server-access allowlist coherent on assignment writes. */
function notifyServerAccessChanged(): void {
  try {
    broadcastCacheInvalidate("server-access", { flushAll: true });
  } catch {
    /* cache bus is best-effort */
  }
}

/** Flush all RBAC process-local caches and broadcast. */
export function flushRbacCaches(): void {
  clearAdminUserCacheLocal();
  clearNodeAccessCachesLocal();
  broadcastCacheInvalidate("admin-user", { flushAll: true });
  broadcastCacheInvalidate("node-access", { flushAll: true });
}

onCacheInvalidate("admin-user", (payload) => {
  if (payload.flushAll || !payload.userId) clearAdminUserCacheLocal();
  else clearAdminUserCacheLocal(payload.userId);
});

onCacheInvalidate("node-access", (payload) => {
  if (payload.flushAll || !payload.userId) clearNodeAccessCachesLocal();
  else clearNodeAccessCachesLocal(payload.userId);
});

/**
 * Parse a permission string with optional scope
 * @param perm - Permission string like "node.delete" or "node.delete:node_abc123"
 * @returns Parsed permission and optional resource ID
 */
export function parseScopedPermission(
  perm: string
): { permission: string; resourceId?: string } {
  const colonIndex = perm.indexOf(":");
  if (colonIndex === -1) {
    return { permission: perm };
  }
  return {
    permission: perm.slice(0, colonIndex),
    resourceId: perm.slice(colonIndex + 1) || undefined,
  };
}

/**
 * Build a scoped permission string
 * @param permission - Base permission
 * @param resourceId - Optional resource ID for scoping
 * @returns Scoped permission string
 */
export function buildScopedPermission(
  permission: string,
  resourceId?: string
): string {
  if (!resourceId) return permission;
  return `${permission}:${resourceId}`;
}

/**
 * True for permissions that only observe state. `admin.read` grants these
 * (it is the read-everything admin grant); everything else is a write.
 * Delegates to the canonical READ_PERMISSIONS set — the single source lives
 * in permission-vocabulary.ts (re-exported by permissions-catalog.ts).
 */
export function isReadPermission(permission: string): boolean {
  return READ_PERMISSIONS.has(permission);
}

/**
 * True when a granted permission set satisfies `required`.
 * `*` grants everything; `admin.write` grants every concrete permission;
 * `admin.read` grants every read permission; legacy split values keep
 * satisfying the values they were split into (one-directional — new narrow
 * values never satisfy the old broad checks).
 */
export function hasGrant(granted: readonly string[], required: string): boolean {
  if (isExactPermissionArray(granted)) {
    return granted.includes("*") || granted.includes(required);
  }
  if (granted.includes("*")) return true;
  if (granted.includes(required)) return true;
  if (granted.some((p) => satisfiesLegacyAlias(p, required))) return true;
  if (required !== "*" && granted.includes("admin.write")) return true;
  if (granted.includes("admin.read") && isReadPermission(required)) return true;
  return false;
}

/**
 * Check if a permission string matches a required permission
 * Handles wildcards and scoping
 *
 * @param userPermission - Permission from user's roles (e.g., "node.delete:node_abc123")
 * @param requiredPermission - Required permission (e.g., "node.delete")
 * @param resourceId - Optional specific resource to check
 * @returns True if permission matches
 */
export function permissionMatches(
  userPermission: string,
  requiredPermission: string,
  resourceId?: string
): boolean {
  const { permission: userPerm, resourceId: userResourceId } =
    parseScopedPermission(userPermission);

  // Wildcard grants all permissions
  if (userPerm === "*") return true;

  // admin.write = every concrete permission; admin.read = every read.
  // Unscoped or wildcard-scoped only — a resource-scoped admin bit must not
  // silently widen to all resources.
  if (!userResourceId || userResourceId === "*") {
    if (userPerm === "admin.write" && requiredPermission !== "*") return true;
    if (userPerm === "admin.read" && isReadPermission(requiredPermission)) return true;
  }

  // Exact permission match, including unscoped legacy split aliases: a role
  // still holding 'server.update' matches a 'server.network' requirement.
  // Scoped legacy grants are not expanded — scope-suffixed strings stay narrow.
  const matchesRequired =
    userPerm === requiredPermission ||
    (!userResourceId && satisfiesLegacyAlias(userPerm, requiredPermission));
  if (matchesRequired) {
    // If we have a scoped user permission, check if it applies to the resource
    if (userResourceId) {
      // User permission is scoped to a specific resource
      // It only matches if:
      // 1. We're checking for that specific resource
      // 2. The user has wildcard resource access
      if (userResourceId === "*") {
        return true;
      }
      // If checking without resourceId, a scoped permission does NOT grant access
      if (resourceId === undefined) {
        return false;
      }
      return userResourceId === resourceId;
    }
    // User permission applies to all resources (no scoping)
    return true;
  }

  // If user permission is scoped with wildcard resource
  if (userResourceId === "*" && userPerm === requiredPermission) {
    return true;
  }

  return false;
}

/**
 * Check if a user has a specific permission
 *
 * @param prisma - Prisma client
 * @param userId - User ID to check
 * @param requiredPermission - Required permission string
 * @param resourceId - Optional resource ID for scoped permission check
 * @returns True if user has the permission
 */
function supportsRbacResolver(client: PrismaClient): boolean {
  const candidate = client as unknown as {
    user?: { findUnique?: unknown };
    roleGrant?: { findMany?: unknown };
    systemSetting?: { findFirst?: unknown };
  };
  return typeof candidate.user?.findUnique === 'function' &&
    typeof candidate.roleGrant?.findMany === 'function' &&
    typeof candidate.systemSetting?.findFirst === 'function';
}

function exactPreResolvedAnswer(granted: Iterable<string>, required: string): boolean {
  const values = new Set(granted);
  return values.has('*') || values.has(required);
}

async function principalPermission(
  prisma: PrismaClient,
  userId: string,
  requiredPermission: string,
  resourceId?: string,
): Promise<boolean> {
  const principal = await resolvePrincipal({ client: prisma, userId });
  const family = permissionFamily(requiredPermission);
  if (requiredPermission === 'admin.write') return hasLegacyWriteAdminSet(principal.user);
  if (requiredPermission === 'admin.read') return hasLegacyReadAdminSet(principal.user);
  if (family === 'panel' || family === null) {
    return resourceId === undefined && canPanel(principal, requiredPermission);
  }
  if (family === 'node') {
    return canNodeOnTarget(principal, requiredPermission, resourceId ?? null);
  }
  if (resourceId === undefined) {
    return canNodeServersOnTarget(principal, requiredPermission, null);
  }
  const server = await prisma.server.findUnique({
    where: { id: resourceId },
    select: { id: true, nodeId: true, ownerId: true },
  });
  return server !== null && canServer(principal, requiredPermission, server);
}

export async function hasPermission(
  prisma: PrismaClient,
  userId: string,
  requiredPermission: string,
  resourceId?: string,
  preResolved?: Iterable<string>,
): Promise<boolean> {
  if (preResolved !== undefined) {
    if (isExactPermissionCollection(preResolved)) {
      return exactPreResolvedAnswer(preResolved, requiredPermission);
    }
    for (const userPerm of preResolved) {
      if (permissionMatches(userPerm, requiredPermission, resourceId)) return true;
    }
    return false;
  }
  if (!supportsRbacResolver(prisma)) {
    const allPermissions = await getUserPermissions(prisma, userId);
    for (const userPerm of allPermissions) {
      if (permissionMatches(userPerm, requiredPermission, resourceId)) return true;
    }
    return false;
  }
  try {
    return await principalPermission(prisma, userId, requiredPermission, resourceId);
  } catch {
    return false;
  }
}

export async function hasAnyPermission(
  prisma: PrismaClient,
  userId: string,
  requiredPermissions: string[],
  resourceId?: string,
  preResolved?: Iterable<string>,
): Promise<boolean> {
  for (const permission of requiredPermissions) {
    if (await hasPermission(prisma, userId, permission, resourceId, preResolved)) return true;
  }
  return false;
}

export async function hasAllPermissions(
  prisma: PrismaClient,
  userId: string,
  requiredPermissions: string[],
  resourceId?: string,
  preResolved?: Iterable<string>,
): Promise<boolean> {
  for (const permission of requiredPermissions) {
    if (!await hasPermission(prisma, userId, permission, resourceId, preResolved)) return false;
  }
  return true;
}

/**
 * Get all permissions for a user (including role permissions)
 *
 * @param prisma - Prisma client
 * @param userId - User ID
 * @returns Set of all permission strings
 */
export async function getUserPermissions(
  prisma: PrismaClient,
  userId: string
): Promise<Set<string>> {
  if (supportsRbacResolver(prisma)) {
    try {
      const compiled = await resolveUserCompiled({ client: prisma, userId });
      return exactPermissionSet(flattenCompiledForLegacy(compiled));
    } catch {
      return exactPermissionSet([]);
    }
  }
  const { resolveUserPermissionsWithClient } = await import('./permissions-catalog.js');
  return new Set(await resolveUserPermissionsWithClient(prisma, userId));
}

/**
 * Get all roles for a user with their permissions
 *
 * @param prisma - Prisma client
 * @param userId - User ID
 * @returns Array of roles with permissions
 */
export async function getUserRoles(
  prisma: PrismaClient,
  userId: string
): Promise<Array<{ id: string; name: string; description: string | null; permissions: string[] }>> {
  return prisma.role.findMany({
    where: {
      users: {
        some: { id: userId },
      },
    },
    select: {
      id: true,
      name: true,
      description: true,
      permissions: true,
    },
  });
}

/**
 * Check if a user is an administrator by permission bits only — never role
 * names (a user-created role can be named "Administrator").
 * An admin has either:
 * - The "*" wildcard permission
 * - The "admin.write" permission
 * - The "admin.read" permission (only when requireWrite is false)
 *
 * @param prisma - Prisma client
 * @param userId - User ID
 * @param requireWrite - Whether to require admin.write (vs admin.read)
 * @returns True if user is an admin
 */
export async function isAdminUser(
  prisma: PrismaClient,
  userId: string,
  requireWrite: boolean = false
): Promise<boolean> {
  const cacheKey = `${userId}:${requireWrite}`;
  const cached = adminUserCache.get(cacheKey);
  if (cached !== undefined) return cached;

  if (supportsRbacResolver(prisma)) {
    try {
      const compiled = await resolveUserCompiled({ client: prisma, userId });
      const answer = requireWrite ? hasLegacyWriteAdminSet(compiled) : hasLegacyReadAdminSet(compiled);
      adminUserCache.set(cacheKey, answer);
      return answer;
    } catch {
      adminUserCache.set(cacheKey, false);
      return false;
    }
  }

  const userRoles = await prisma.role.findMany({
    where: {
      users: {
        some: { id: userId },
      },
    },
  });

  // Check for wildcard or admin permissions
  for (const role of userRoles) {
    const permissions = role.permissions;

    // Wildcard grants admin access
    if (permissions.includes("*")) {
      adminUserCache.set(cacheKey, true);
      return true;
    }

    // admin.write grants all admin access
    if (permissions.includes("admin.write")) {
      adminUserCache.set(cacheKey, true);
      return true;
    }

    // admin.read grants read-only admin access
    if (!requireWrite && permissions.includes("admin.read")) {
      adminUserCache.set(cacheKey, true);
      return true;
    }
  }

  adminUserCache.set(cacheKey, false);
  return false;
}

/**
 * Filter permissions based on resource ownership
 * For permissions scoped to specific resources, check if user owns the resource
 *
 * @param prisma - Prisma client
 * @param userId - User ID
 * @param requiredPermission - Permission to check
 * @param resourceOwnerId - Owner of the resource
 * @param ownsAllResource - If user can manage all resources of this type
 * @returns True if user has permission for this resource
 */
export async function hasResourcePermission(
  prisma: PrismaClient,
  userId: string,
  requiredPermission: string,
  _resourceOwnerId?: string,
  ownsAllResource?: boolean
): Promise<boolean> {
  // Ownership alone never grants a permission. Every caller must hold the
  // required permission explicitly; the owner id is accepted only so existing
  // signatures keep compiling while callers migrate to decideServerAccess.
  void _resourceOwnerId;
  void ownsAllResource;
  return hasPermission(prisma, userId, requiredPermission);
}

// The stale duplicate PERMISSION_CATEGORIES / PERMISSION_PRESETS that used
// to live here was removed (wave 1). The canonical catalog and presets live
// in lib/permissions-catalog.ts, backed by lib/permission-vocabulary.ts;
// PERMISSION_PRESETS is re-exported above for existing importers.

// ============================================================================
// NODE ASSIGNMENT & ACCESS
// ============================================================================

/**
 * Node assignment type for user responses
 */
export interface NodeAssignmentInfo {
  id: string;
  nodeId: string | null; // null for wildcard (all nodes)
  nodeName: string;
  userId?: string | null;
  roleId?: string | null;
  roleName?: string | null;
  assignedBy: string | null;
  assignedAt: Date;
  expiresAt?: Date | null;
  source: "user" | "role";
}

/**
 * Check if a user has access to a specific node
 * Access is granted if:
 * 1. User has a direct assignment to the node (not expired)
 * 2. User has a wildcard node assignment (all nodes) (not expired)
 * 3. User has a role that is assigned to the node (not expired)
 * 4. User has a role with wildcard node assignment (not expired)
 * 5. User has admin permissions (admin.write or wildcard; admin.read with
 *    mode "read")
 *
 * @param prisma - Prisma client
 * @param userId - User ID to check
 * @param nodeId - Node ID to check
 * @param mode - "write" (default, unchanged behavior) counts only write-level
 *   admins; "read" also counts admin.read for read/visibility callers
 * @returns True if user has access to the node
 */
async function legacyHasNodeAccess(
  prisma: PrismaClient,
  userId: string,
  nodeId: string,
  mode: "read" | "write" = "write"
): Promise<boolean> {
  const cacheKey = `hasNodeAccess:${mode}:${userId}:${nodeId}`;
  const cached = nodeAccessCache.get(cacheKey);
  if (cached !== undefined) return cached;

  // First check if user is admin (write-tier by default; read mode lets
  // read-admins pass for visibility decisions only)
  const isAdmin = await isAdminUser(prisma, userId, mode === "write");
  if (isAdmin) {
    nodeAccessCache.set(cacheKey, true);
    return true;
  }

  const now = new Date();

  // Check for wildcard node assignment (all nodes) for user
  const userWildcard = await prisma.nodeAssignment.findFirst({
    where: {
      grantsMode: false,
      userId,
      nodeId: null,
      OR: [
        { expiresAt: null },
        { expiresAt: { gt: now } },
      ],
    },
  });

  if (userWildcard) {
    const ttl = userWildcard.expiresAt
      ? Math.max(1000, Math.min(30_000, new Date(userWildcard.expiresAt).getTime() - Date.now()))
      : 30_000;
    nodeAccessCache.set(cacheKey, true, ttl);
    return true;
  }

  // Check direct user assignment (highest priority)
  const userAssignment = await prisma.nodeAssignment.findFirst({
    where: {
      grantsMode: false,
      nodeId,
      userId,
      OR: [
        { expiresAt: null },
        { expiresAt: { gt: now } },
      ],
    },
  });

  if (userAssignment) {
    const ttl = userAssignment.expiresAt
      ? Math.max(1000, Math.min(30_000, new Date(userAssignment.expiresAt).getTime() - Date.now()))
      : 30_000;
    nodeAccessCache.set(cacheKey, true, ttl);
    return true;
  }

  // Check role-based assignments
  const userRoles = await prisma.role.findMany({
    where: {
      users: {
        some: { id: userId },
      },
    },
    select: { id: true },
  });

  if (userRoles.length > 0) {
    const roleIds = userRoles.map((r) => r.id);

    // Check for wildcard node assignment for roles
    const roleWildcard = await prisma.nodeAssignment.findFirst({
      where: {
        grantsMode: false,
        roleId: { in: roleIds },
        nodeId: null,
        OR: [
          { expiresAt: null },
          { expiresAt: { gt: now } },
        ],
      },
    });

    if (roleWildcard) {
      const ttl = (roleWildcard as { expiresAt?: Date | string | null }).expiresAt
        ? Math.max(1000, Math.min(30_000, new Date((roleWildcard as { expiresAt?: Date | string | null }).expiresAt as Date).getTime() - Date.now()))
        : 30_000;
      nodeAccessCache.set(cacheKey, true, ttl);
      return true;
    }

    // Check specific node assignments for roles
    const roleAssignment = await prisma.nodeAssignment.findFirst({
      where: {
        grantsMode: false,
        nodeId,
        roleId: { in: roleIds },
        OR: [
          { expiresAt: null },
          { expiresAt: { gt: now } },
        ],
      },
    });

    if (roleAssignment) {
      const ttl = (roleAssignment as { expiresAt?: Date | string | null }).expiresAt
        ? Math.max(1000, Math.min(30_000, new Date((roleAssignment as { expiresAt?: Date | string | null }).expiresAt as Date).getTime() - Date.now()))
        : 30_000;
      nodeAccessCache.set(cacheKey, true, ttl);
      return true;
    }
  }

  nodeAccessCache.set(cacheKey, false);
  return false;
}

export async function hasNodeAccess(
  prisma: PrismaClient,
  userId: string,
  nodeId: string,
  mode: "read" | "write" = "write"
): Promise<boolean> {
  const cacheKey = `hasNodeAccess:${mode}:${userId}:${nodeId}`;
  const cached = nodeAccessCache.get(cacheKey);
  if (cached !== undefined) return cached;
  if (!supportsRbacResolver(prisma)) return legacyHasNodeAccess(prisma, userId, nodeId, mode);
  try {
    const compiled = await resolveUserCompiled({ client: prisma, userId });
    const admin = mode === 'write' ? hasLegacyWriteAdminSet(compiled) : hasLegacyReadAdminSet(compiled);
    const answer = admin || compiled.nodeAll.size > 0 || (compiled.node.get(nodeId)?.size ?? 0) > 0;
    const ttl = compiled.minExpiry === null
      ? 30_000
      : Math.max(1000, Math.min(30_000, compiled.minExpiry.getTime() - Date.now()));
    nodeAccessCache.set(cacheKey, answer, ttl);
    return answer;
  } catch {
    return false;
  }
}

/**
 * Cache TTL clamped to a node assignment's expiry (min 1s, max 30s) so an
 * expiring grant cannot stay effective for the full cache TTL.
 */
function assignmentTtlMs(expiresAt?: Date | string | null): number {
  if (!expiresAt) return 30_000;
  const ms = new Date(expiresAt).getTime() - Date.now();
  return Math.max(1000, Math.min(30_000, ms));
}

/**
 * Get all nodes accessible to a user
 * Includes nodes from direct assignments and role assignments
 * Wildcard assignments grant access to all nodes
 *
 * @param prisma - Prisma client
 * @param userId - User ID
 * @param mode - "write" (default, unchanged behavior) counts only write-level
 *   admins as wildcard; "read" also counts admin.read for read/visibility
 *   callers
 * @returns Object with array of node IDs and whether user has wildcard access
 */
async function legacyGetUserAccessibleNodes(
  prisma: PrismaClient,
  userId: string,
  mode: "read" | "write" = "write"
): Promise<{ nodeIds: string[]; hasWildcard: boolean }> {
  const cacheKey = `getUserAccessibleNodes:${mode}:${userId}`;
  const cached = userAccessibleNodesCache.get(cacheKey);
  if (cached) return cached;

  const isAdmin = await isAdminUser(prisma, userId, mode === "write");
  if (isAdmin) {
    // Admins have access to all nodes (effectively wildcard)
    const allNodes = await prisma.node.findMany({
      select: { id: true },
    });
    const result = { nodeIds: allNodes.map((n) => n.id), hasWildcard: true };
    userAccessibleNodesCache.set(cacheKey, result);
    return result;
  }

  const now = new Date();
  const accessibleNodeIds = new Set<string>();
  const hasWildcard = false;
  // The whole cached result must expire no later than the soonest expiring
  // assignment that contributed to it.
  let minTtlMs = 30_000;

  // Check for wildcard assignment for user
  const userWildcard = await prisma.nodeAssignment.findFirst({
    where: {
      grantsMode: false,
      userId,
      nodeId: null,
      OR: [
        { expiresAt: null },
        { expiresAt: { gt: now } },
      ],
    },
    select: { expiresAt: true },
  });

  if (userWildcard) {
    // User has wildcard - return all nodes
    const allNodes = await prisma.node.findMany({
      select: { id: true },
    });
    const result = { nodeIds: allNodes.map((n) => n.id), hasWildcard: true };
    minTtlMs = Math.min(minTtlMs, assignmentTtlMs(userWildcard.expiresAt));
    userAccessibleNodesCache.set(cacheKey, result, minTtlMs);
    return result;
  }

  // Get direct user assignments (specific nodes)
  const userAssignments = await prisma.nodeAssignment.findMany({
    where: {
      grantsMode: false,
      userId,
      nodeId: { not: null },
      OR: [
        { expiresAt: null },
        { expiresAt: { gt: now } },
      ],
    },
    select: { nodeId: true, expiresAt: true },
  });

  for (const assignment of userAssignments) {
    if (assignment.nodeId) {
      accessibleNodeIds.add(assignment.nodeId);
    }
    minTtlMs = Math.min(minTtlMs, assignmentTtlMs(assignment.expiresAt));
  }

  // Get role-based assignments
  const userRoles = await prisma.role.findMany({
    where: {
      users: {
        some: { id: userId },
      },
    },
    select: { id: true },
  });

  if (userRoles.length > 0) {
    const roleIds = userRoles.map((r) => r.id);

    // Check for wildcard assignment for roles
    const roleWildcard = await prisma.nodeAssignment.findFirst({
      where: {
        grantsMode: false,
        roleId: { in: roleIds },
        nodeId: null,
        OR: [
          { expiresAt: null },
          { expiresAt: { gt: now } },
        ],
      },
      select: { expiresAt: true },
    });

    if (roleWildcard) {
      // Role has wildcard - return all nodes
      const allNodes = await prisma.node.findMany({
        select: { id: true },
      });
      const result = { nodeIds: allNodes.map((n) => n.id), hasWildcard: true };
      minTtlMs = Math.min(minTtlMs, assignmentTtlMs(roleWildcard.expiresAt));
      userAccessibleNodesCache.set(cacheKey, result, minTtlMs);
      return result;
    }

    const roleAssignments = await prisma.nodeAssignment.findMany({
      where: {
        grantsMode: false,
        roleId: { in: roleIds },
        nodeId: { not: null },
        OR: [
          { expiresAt: null },
          { expiresAt: { gt: now } },
        ],
      },
      select: { nodeId: true, expiresAt: true },
    });

    for (const assignment of roleAssignments) {
      if (assignment.nodeId) {
        accessibleNodeIds.add(assignment.nodeId);
      }
      minTtlMs = Math.min(minTtlMs, assignmentTtlMs(assignment.expiresAt));
    }
  }

  const result = { nodeIds: Array.from(accessibleNodeIds), hasWildcard };
  userAccessibleNodesCache.set(cacheKey, result, minTtlMs);
  return result;
}

export async function getUserAccessibleNodes(
  prisma: PrismaClient,
  userId: string,
  mode: "read" | "write" = "write"
): Promise<{ nodeIds: string[]; hasWildcard: boolean }> {
  const cacheKey = `getUserAccessibleNodes:${mode}:${userId}`;
  const cached = userAccessibleNodesCache.get(cacheKey);
  if (cached) return cached;
  if (!supportsRbacResolver(prisma)) return legacyGetUserAccessibleNodes(prisma, userId, mode);
  try {
    const compiled = await resolveUserCompiled({ client: prisma, userId });
    const admin = mode === 'write' ? hasLegacyWriteAdminSet(compiled) : hasLegacyReadAdminSet(compiled);
    const wildcard = admin || compiled.nodeAll.size > 0;
    const nodeIds = wildcard
      ? (await prisma.node.findMany({ select: { id: true } })).map((node) => node.id)
      : (await prisma.node.findMany({
          where: { id: { in: [...compiled.node.keys()] } },
          select: { id: true },
        })).map((node) => node.id);
    const result = { nodeIds, hasWildcard: wildcard };
    const ttl = compiled.minExpiry === null
      ? 30_000
      : Math.max(1000, Math.min(30_000, compiled.minExpiry.getTime() - Date.now()));
    userAccessibleNodesCache.set(cacheKey, result, ttl);
    return result;
  } catch {
    return { nodeIds: [], hasWildcard: false };
  }
}

/**
 * Get all node assignments for a user
 * Includes both direct assignments and inherited role assignments
 *
 * @param prisma - Prisma client
 * @param userId - User ID
 * @returns Array of node assignment info
 */
export async function getUserNodeAssignments(
  prisma: PrismaClient,
  userId: string
): Promise<NodeAssignmentInfo[]> {
  if (supportsRbacResolver(prisma) && await rbacGrantsOnly(prisma)) {
    const { assignments } = await getGrantsUserNodeAssignments(prisma, userId);
    return assignments.map((assignment) => ({
      id: assignment.id,
      nodeId: assignment.nodeId,
      nodeName: assignment.nodeName ?? '',
      userId: assignment.userId,
      roleId: assignment.roleId,
      roleName: assignment.roleName,
      assignedBy: assignment.assignedBy,
      assignedAt: assignment.assignedAt,
      expiresAt: assignment.expiresAt,
      source: assignment.source,
    }));
  }
  const now = new Date();
  const assignments: NodeAssignmentInfo[] = [];

  // Get direct user assignments
  const userAssignments = await prisma.nodeAssignment.findMany({
    where: {
      grantsMode: false,
      userId,
      nodeId: { not: null }, // Exclude wildcard assignments
      OR: [
        { expiresAt: null },
        { expiresAt: { gt: now } },
      ],
    },
    include: {
      node: {
        select: {
          id: true,
          name: true,
        },
      },
    },
  });

  for (const assignment of userAssignments) {
    if (assignment.node) {
      assignments.push({
        id: assignment.id,
        nodeId: assignment.nodeId,
        nodeName: assignment.node.name,
        userId: assignment.userId,
        roleId: assignment.roleId,
        assignedBy: assignment.assignedBy,
        assignedAt: assignment.assignedAt,
        expiresAt: assignment.expiresAt,
        source: "user",
      });
    }
  }

  // Get role-based assignments
  const userRoles = await prisma.role.findMany({
    where: {
      users: {
        some: { id: userId },
      },
    },
    select: { id: true, name: true },
  });

  if (userRoles.length > 0) {
    const roleIds = userRoles.map((r) => r.id);

    const roleAssignments = await prisma.nodeAssignment.findMany({
      where: {
        grantsMode: false,
        roleId: { in: roleIds },
        nodeId: { not: null }, // Exclude wildcard assignments
        OR: [
          { expiresAt: null },
          { expiresAt: { gt: now } },
        ],
      },
      include: {
        node: {
          select: {
            id: true,
            name: true,
          },
        },
        role: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });

    for (const assignment of roleAssignments) {
      if (assignment.node) {
        assignments.push({
          id: assignment.id,
          nodeId: assignment.nodeId,
          nodeName: assignment.node.name,
          userId: assignment.userId,
          roleId: assignment.roleId,
          roleName: assignment.role?.name || null,
          assignedBy: assignment.assignedBy,
          assignedAt: assignment.assignedAt,
          expiresAt: assignment.expiresAt,
          source: "role",
        });
      }
    }
  }

  return assignments;
}

/**
 * Get all assignments for a specific node
 *
 * @param prisma - Prisma client
 * @param nodeId - Node ID
 * @returns Array of node assignment info
 */
export async function getNodeAssignments(
  prisma: PrismaClient,
  nodeId: string
): Promise<NodeAssignmentInfo[]> {
  if (supportsRbacResolver(prisma) && await rbacGrantsOnly(prisma)) {
    const records = await getGrantsNodeAssignments(prisma, nodeId);
    return records.map((assignment) => ({
      id: assignment.id,
      nodeId: assignment.nodeId,
      nodeName: assignment.nodeName ?? '',
      userId: assignment.userId,
      roleId: assignment.roleId,
      roleName: assignment.roleName,
      assignedBy: assignment.assignedBy,
      assignedAt: assignment.assignedAt,
      expiresAt: assignment.expiresAt,
      source: assignment.source,
    }));
  }
  const now = new Date();
  const assignments: NodeAssignmentInfo[] = [];

  const allAssignments = await prisma.nodeAssignment.findMany({
    where: {
      grantsMode: false,
      nodeId,
      OR: [
        { expiresAt: null },
        { expiresAt: { gt: now } },
      ],
    },
    include: {
      node: {
        select: {
          id: true,
          name: true,
        },
      },
      role: {
        select: {
          id: true,
          name: true,
        },
      },
    },
    orderBy: {
      assignedAt: "desc",
    },
  });

  for (const assignment of allAssignments) {
    if (assignment.node) {
      assignments.push({
        id: assignment.id,
        nodeId: assignment.nodeId,
        nodeName: assignment.node.name,
        userId: assignment.userId,
        roleId: assignment.roleId,
        roleName: assignment.role?.name || null,
        assignedBy: assignment.assignedBy,
        assignedAt: assignment.assignedAt,
        expiresAt: assignment.expiresAt,
        source: assignment.userId ? "user" : "role",
      });
    }
  }

  return assignments;
}

/**
 * Assign a node to a user or role
 *
 * @param prisma - Prisma client
 * @param nodeId - Node ID to assign, or null for wildcard (all nodes)
 * @param targetType - "user" or "role"
 * @param targetId - User ID or Role ID
 * @param assignedBy - User ID making the assignment
 * @param expiresAt - Optional expiration date
 * @returns The created assignment
 */
export async function assignNode(
  prisma: PrismaClient,
  nodeId: string | null,
  targetType: "user" | "role",
  targetId: string,
  assignedBy: string,
  expiresAt?: Date,
  apiKeyId?: string | null
) {
  if (supportsRbacResolver(prisma) && await rbacGrantsOnly(prisma)) {
    const created = await assignNodeGrant(prisma, {
      nodeId,
      targetType,
      targetId,
      assignedBy,
      expiresAt: expiresAt ?? null,
      apiKeyId: apiKeyId ?? null,
    });
    // Node access is cached 30s: invalidate immediately so grant/revoke applies.
    if (targetType === "user") {
      invalidateNodeAccessCache(targetId);
    } else {
      invalidateNodeAccessCache();
    }
    return created;
  }
  // Check for existing wildcard assignment if trying to assign specific node
  if (nodeId !== null) {
    const existingWildcard = await prisma.nodeAssignment.findFirst({
      where: {
        grantsMode: false,
        [targetType === "user" ? "userId" : "roleId"]: targetId,
        nodeId: null,
        OR: [
          { expiresAt: null },
          { expiresAt: { gt: new Date() } },
        ],
      },
    });

    if (existingWildcard) {
      // Remove wildcard since we're adding specific assignments
      await prisma.nodeAssignment.delete({
        where: { id: existingWildcard.id },
      });
    }
  } else {
    // Creating wildcard - remove all existing specific assignments
    const existingAssignments = await prisma.nodeAssignment.findMany({
      where: {
        grantsMode: false,
        [targetType === "user" ? "userId" : "roleId"]: targetId,
        nodeId: { not: null },
      },
    });

    if (existingAssignments.length > 0) {
      await prisma.nodeAssignment.deleteMany({
        where: {
          id: { in: existingAssignments.map((a) => a.id) },
        },
      });
    }
  }

  const created = await prisma.nodeAssignment.create({
    data: {
      nodeId,
      userId: targetType === "user" ? targetId : null,
      roleId: targetType === "role" ? targetId : null,
      assignedBy,
      expiresAt,
    },
  });

  // Node access is cached 30s: invalidate immediately so grant/revoke applies.
  // Role assignments affect unknown member sets, so flush broadly.
  if (targetType === "user") {
    invalidateNodeAccessCache(targetId);
    invalidateRbacResolver(targetId);
  } else {
    invalidateNodeAccessCache();
    flushRbacResolver();
  }
  notifyServerAccessChanged();
  return created;
}

/**
 * Remove a node assignment
 *
 * @param prisma - Prisma client
 * @param assignmentId - Assignment ID to remove
 * @returns The deleted assignment
 */
export async function removeNodeAssignment(
  prisma: PrismaClient,
  assignmentId: string,
  actorUserId?: string,
  apiKeyId?: string | null
) {
  if (supportsRbacResolver(prisma) && await rbacGrantsOnly(prisma)) {
    const deleted = await removeGrantAssignment(prisma, assignmentId, actorUserId, apiKeyId ?? null);
    if (deleted === null) {
      throw Object.assign(new Error('Assignment not found'), {
        code: 'NODE_ASSIGNMENT_NOT_FOUND',
        statusCode: 404,
      });
    }
    if (deleted.userId) {
      invalidateNodeAccessCache(deleted.userId);
    } else {
      invalidateNodeAccessCache();
    }
    return deleted;
  }
  const deleted = await prisma.nodeAssignment.delete({
    where: { id: assignmentId },
  });
  if (deleted.userId) {
    invalidateNodeAccessCache(deleted.userId);
    invalidateRbacResolver(deleted.userId);
  } else {
    invalidateNodeAccessCache();
    flushRbacResolver();
  }
  notifyServerAccessChanged();
  return deleted;
}
