/**
 * Catalyst - Role Management API Routes
 *
 * Endpoints for managing roles and their permissions.
 * All routes require appropriate permissions.
 */

import { prisma } from '../db.js';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { captureSystemError } from '../services/error-logger.js';
import { syncUserAdminRoleColumn } from '../auth.js';
import {
  hasGrant,
  flushRbacCaches,
  } from '../lib/permissions.js';
import {
  flushPermissionsCache,
  resolveUserPermissionsLive,
  ALL_SERVER_PERMISSIONS,
  } from '../lib/permissions-catalog.js';
import { apiError } from '../lib/http-error.js';
import { ErrorCodes } from '../shared-types.js';

/**
 * Hierarchy guards (TARGET §2.14): a role holding any of these is
 * admin-equivalent — editing it, or removing it from a user, requires '*'.
 * admin.read included: a read-admin account still exposes the whole panel.
 */
const ADMIN_EQUIVALENT_PERMS = ['*', 'admin.write', 'admin.read'];

/** Permission changes must end open SFTP sessions for affected role members. */
export async function revokeSftpForRoleMembers(roleId: string): Promise<void> {
  try {
    const members = await prisma.user.findMany({
      where: { roles: { some: { id: roleId } } },
      select: { id: true },
    });
    if (members.length === 0) return;
    const { revokeSftpTokensForUser } = await import('../services/sftp-token-manager.js');
    for (const member of members) {
      await revokeSftpTokensForUser(member.id);
    }
  } catch { /* best-effort */ }
}

export async function revokeSftpForUser(userId: string): Promise<void> {
  try {
    const { revokeSftpTokensForUser } = await import('../services/sftp-token-manager.js');
    await revokeSftpTokensForUser(userId);
  } catch { /* best-effort */ }
}

function isAdminEquivalentRole(permissions: string[]): boolean {
  return permissions.some((p) => ADMIN_EQUIVALENT_PERMS.includes(p));
}

/**
 * Shared guard for admin-equivalent role edits (PUT /:roleId,
 * DELETE /:roleId/permissions/*) and role-member removal
 * (DELETE /:roleId/users/:userId). Returns true when the actor may proceed.
 */
export function assertCanAffectAdminRole(
  role: { permissions: string[] },
  actorPerms: string[]
): boolean {
  if (!isAdminEquivalentRole(role.permissions)) return true;
  return actorPerms.includes('*');
}

/**
 * Last-admin invariant for member removal: true when removing this role
 * from the target would still leave at least one admin-tier user (any
 * role holding '*' or 'admin.write'). read-tier roles are exempt — they
 * are not write authority.
 */
export async function anotherAdminTierRemains(
  roleId: string,
  targetUserId: string
): Promise<boolean> {
  const otherAdmins = await prisma.user.count({
    where: {
      id: { not: targetUserId },
      roles: { some: { permissions: { hasSome: ['*', 'admin.write'] } } },
    },
  });
  if (otherAdmins > 0) return true;
  const targetRetains = await prisma.role.count({
    where: {
      id: { not: roleId },
      users: { some: { id: targetUserId } },
      permissions: { hasSome: ['*', 'admin.write'] },
    },
  });
  return targetRetains > 0;
}

/** Role permission mutations affect admin + node-access caches too. */
export function flushAllPermissionCaches(): void {
  flushPermissionsCache();
  flushRbacCaches();
}

/**
 * F27: user-targeted global push so the affected user's clients refresh
 * their effective permissions. A global push carrying `userId` is delivered
 * only to that user's own subscribers (same pattern as the owner-visible
 * alert event in services/alert-service.ts). Best-effort.
 */
export function emitPermissionsUpdated(app: FastifyInstance, userId: string): void {
  try {
    const gw = (app as any).wsGateway;
    if (typeof gw?.pushToGlobalSubscribers !== 'function') return;
    // Never rejects (the gateway catches internally) — safe to float.
    void gw.pushToGlobalSubscribers('permissions_updated', {
      type: 'permissions_updated',
      userId,
      timestamp: Date.now(),
    });
  } catch { /* best-effort */ }
}

/** F27: notify every current member of a role that their permissions changed. */
export async function emitRoleMembersPermissionsUpdated(app: FastifyInstance, roleId: string): Promise<void> {
  try {
    const members = await prisma.user.findMany({
      where: { roles: { some: { id: roleId } } },
      select: { id: true },
    });
    for (const member of members) emitPermissionsUpdated(app, member.id);
    // Permission mutations change every member's admin tier — keep the
    // derived better-auth User.role column aligned (TARGET §2.10b).
    for (const member of members) {
      await syncUserAdminRoleColumn(member.id).catch((err) => {
        captureSystemError({
          level: 'warn',
          component: 'RbacRoleSync',
          message: 'Failed to sync derived User.role after role change',
          stack: err instanceof Error ? err.stack : undefined,
          metadata: { roleId, userId: member.id },
        }).catch(() => {});
      });
    }
  } catch { /* best-effort */ }
}

/**
 * Fresh editor permissions for escalation guards. request.user.permissions is
 * cached up to 30s, so a recently-demoted editor could otherwise still grant
 * permissions they no longer hold. Always resolve live here.
 */
export async function freshEditorPermissions(userId: string, fallback: string[]): Promise<string[]> {
  try {
    return await resolveUserPermissionsLive(userId);
  } catch {
    return fallback;
  }
}

/** Shape of the role wizard's scoped-access step (server/node grants). */
export interface RoleScopePayload {
  mode: 'none' | 'nodes' | 'servers';
  nodeIds?: string[]; // node ids; "*" = all nodes (stored as nodeId null)
  serverIds?: string[];
  permissions?: string[]; // subset of ALL_SERVER_PERMISSIONS
}

type ScopeDbClient = Pick<typeof prisma, 'roleServerGrant' | 'roleNodeGrant'>;

export interface PreparedRoleScope {
  mode: 'none' | 'nodes' | 'servers';
  nodeGrants: Array<{ nodeId: string | null; permissions: string[] }>;
  serverGrants: Array<{ serverId: string; permissions: string[] }>;
}

/**
 * Validate a role's scoped-access payload without writing anything.
 *
 * Replace-all semantics used to delete the existing grants before validating
 * the replacement, so any rejected save (bad permission, escalation attempt,
 * empty selection, unknown node/server) permanently wiped the role's scoped
 * access. Validation must run first; persistence happens only after the whole
 * payload is known to be valid, in one transaction.
 */
export async function prepareRoleScope(
  scope: RoleScopePayload,
  editorPerms: string[]
): Promise<PreparedRoleScope> {
  const mode = scope.mode ?? 'none';
  const permissions = scope.permissions ?? [];
  if (mode === 'none') {
    return { mode, nodeGrants: [], serverGrants: [] };
  }

  const invalid = permissions.filter(
    (p) => !(ALL_SERVER_PERMISSIONS as readonly string[]).includes(p)
  );
  if (invalid.length > 0) {
    throw Object.assign(
      new Error(`Invalid server permissions: ${invalid.join(', ')}`),
      { statusCode: 400 }
    );
  }
  if (permissions.length === 0) {
    throw Object.assign(new Error('Select at least one permission for the scoped access'), {
      statusCode: 400,
    });
  }

  // Same escalation guard as global permissions: editors cannot grant
  // server permissions they do not hold themselves. hasGrant semantics —
  // admin.write-only editors can grant any concrete scoped permission.
  const cantGrant = permissions.filter((p) => !hasGrant(editorPerms, p));
  if (cantGrant.length > 0) {
    throw Object.assign(
      new Error(`Cannot grant permissions you don't have: ${cantGrant.join(', ')}`),
      { statusCode: 403 }
    );
  }

  if (mode === 'nodes') {
    const ids = scope.nodeIds ?? [];
    if (ids.length === 0) {
      throw Object.assign(new Error('Select at least one node (or "All nodes")'), {
        statusCode: 400,
      });
    }
    const wildcard = ids.includes('*');
    const specific = ids.filter((id) => id !== '*');
    if (specific.length > 0) {
      const found = await prisma.node.findMany({
        where: { id: { in: specific } },
        select: { id: true },
      });
      if (found.length !== specific.length) {
        throw Object.assign(new Error('One or more selected nodes do not exist'), {
          statusCode: 400,
        });
      }
    }
    return {
      mode,
      nodeGrants: [
        ...(wildcard ? [{ nodeId: null, permissions }] : []),
        ...specific.map((nodeId) => ({ nodeId, permissions })),
      ],
      serverGrants: [],
    };
  }

  // mode === 'servers'
  const serverIds = scope.serverIds ?? [];
  if (serverIds.length === 0) {
    throw Object.assign(new Error('Select at least one server'), { statusCode: 400 });
  }
  const foundServers = await prisma.server.findMany({
    where: { id: { in: serverIds } },
    select: { id: true },
  });
  if (foundServers.length !== serverIds.length) {
    throw Object.assign(new Error('One or more selected servers do not exist'), {
      statusCode: 400,
    });
  }
  return {
    mode,
    nodeGrants: [],
    serverGrants: serverIds.map((serverId) => ({ serverId, permissions })),
  };
}

/** Replace a role's scoped grants inside an existing transaction. */
export async function writePreparedRoleScope(
  db: ScopeDbClient,
  roleId: string,
  prepared: PreparedRoleScope
): Promise<void> {
  await db.roleServerGrant.deleteMany({ where: { roleId } });
  await db.roleNodeGrant.deleteMany({ where: { roleId } });
  if (prepared.nodeGrants.length > 0) {
    await db.roleNodeGrant.createMany({
      data: prepared.nodeGrants.map((grant) => ({ roleId, ...grant })),
    });
  }
  if (prepared.serverGrants.length > 0) {
    await db.roleServerGrant.createMany({
      data: prepared.serverGrants.map((grant) => ({ roleId, ...grant })),
    });
  }
}

/** Respond from a thrown applyRoleScope validation error. */
export function respondScopeError(reply: FastifyReply, err: unknown): boolean {
  const e = err as { statusCode?: number; message?: string };
  if (e?.statusCode) {
    const code = e.statusCode === 403 ? ErrorCodes.PERMISSION_DENIED : ErrorCodes.VALIDATION_ERROR;
    apiError(reply, e.statusCode, code, e.message as string);
    return true;
  }
  return false;
}
