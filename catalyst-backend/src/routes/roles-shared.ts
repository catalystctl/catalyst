/**
 * Catalyst - Role Management API Routes
 *
 * Endpoints for managing roles and their permissions.
 * All routes require appropriate permissions.
 */

import { prisma } from '../db.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { captureSystemError } from '../services/error-logger.js';
import { syncUserAdminRoleColumn } from '../auth.js';
import {
  flushRbacCaches,
  } from '../lib/permissions.js';
import {
  flushPermissionsCache,
  resolveUserPermissionsLive,
  ALL_SERVER_PERMISSIONS,
  } from '../lib/permissions-catalog.js';
import { apiError, sendProblem } from '../lib/http-error.js';
import { ErrorCodes } from '../shared-types.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { RbacGuardError, rbacGrantsOnly } from '../lib/rbac/guards.js';
import { canNodeServersOnTarget, canServer, type CoverageContext } from '../lib/rbac/check.js';
import { expandLegacyForMigration, expandLegacyShareForMigration } from '../lib/rbac/normalize.js';
import {
  deriveHolderNodeCapabilities,
  effectiveNodeAssignmentGrants,
} from '../lib/rbac/node-pairing.js';
import { resolvePrincipal, flushRbacResolver } from '../lib/rbac/resolver.js';
import {
  expandLegacyRolePermissions,
  mergeNormalizedGrants,
  normalizeGrantInputsToRows,
} from '../lib/rbac/role-grants.js';
import type { NormalizedGrant, Principal } from '../lib/rbac/types.js';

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
  editor: Principal,
  client: Pick<PrismaClient, 'node' | 'server'> = prisma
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
      const found = await client.node.findMany({
        where: { id: { in: specific } },
        select: { id: true },
      });
      if (found.length !== specific.length) {
        throw Object.assign(new Error('One or more selected nodes do not exist'), {
          statusCode: 400,
        });
      }
    }
    const targets: Array<string | null> = [...(wildcard ? [null] : []), ...specific];
    const cantGrant = permissions.filter((permission) =>
      targets.some((nodeId) => !canNodeServersOnTarget(editor, permission, nodeId)),
    );
    if (cantGrant.length > 0) {
      throw Object.assign(
        new Error(`Cannot grant permissions you don't have on every selected node: ${cantGrant.join(', ')}`),
        { statusCode: 403 },
      );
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
  const foundServers = await client.server.findMany({
    where: { id: { in: serverIds } },
    select: { id: true, nodeId: true, ownerId: true },
  });
  if (foundServers.length !== serverIds.length) {
    throw Object.assign(new Error('One or more selected servers do not exist'), {
      statusCode: 400,
    });
  }
  const cantGrant = permissions.filter((permission) =>
    foundServers.some((server) => !canServer(editor, permission, server)),
  );
  if (cantGrant.length > 0) {
    throw Object.assign(
      new Error(`Cannot grant permissions you don't have on every selected server: ${cantGrant.join(', ')}`),
      { statusCode: 403 },
    );
  }
  return {
    mode,
    nodeGrants: [],
    serverGrants: serverIds.map((serverId) => ({ serverId, permissions })),
  };
}

/**
 * Replace a role's scoped grants inside an existing transaction.
 *
 * Legacy mode writes RoleServerGrant/RoleNodeGrant (unchanged).
 */
export async function writePreparedRoleScope(
  db: ScopeDbClient,
  roleId: string,
  prepared: PreparedRoleScope,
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

// ---------------------------------------------------------------------------
// RBAC guard helpers for the legacy role / admin-user routes.
//
// The legacy endpoints stay registered for compatibility, so every write path
// below is authorized with the same guards and resolver as the /api/rbac
// routes. The guards evaluate the live request principal (user ∧ API-key
// ceiling) and branch on rbacGrantsOnly() internally, so they hold in both
// legacy-adapter and grants-only modes.
// ---------------------------------------------------------------------------

/**
 * Resolve the acting editor's principal for guard decisions.
 *
 * Production authentication attaches the request principal (user ∧ API-key
 * ceiling); guards re-resolve it live (bypassCache) so a recently-demoted
 * editor cannot keep granting permissions they no longer hold, and so a
 * scoped API key can never exceed its own ceiling. Legacy callers and test
 * harnesses that attach no principal fall back to a live database resolution,
 * which fail-closes for unknown users.
 */
export async function resolveGuardPrincipal(request: FastifyRequest): Promise<Principal> {
  const user = request.user;
  if (user?.rbacPrincipal) {
    return resolvePrincipal({
      userId: user.userId,
      apiKeyId: user.apiKeyId ?? null,
      bypassCache: true,
    });
  }
  return resolvePrincipal({
    userId: user?.userId ?? '',
    apiKeyId: user?.apiKeyId ?? null,
    bypassCache: true,
  });
}

/**
 * Respond to an RbacGuardError with the legacy routes' problem-details shape.
 * The last-holder invariant keeps the legacy ADMIN_LAST_ADMIN code (the
 * frontend translates it) instead of the new LAST_ADMIN_HOLDER value.
 * Returns true when the error was handled.
 */
export function respondRbacGuard(reply: FastifyReply, error: unknown): boolean {
  if (!(error instanceof RbacGuardError)) return false;
  const code = error.code === 'LAST_ADMIN_HOLDER' ? ErrorCodes.ADMIN_LAST_ADMIN : error.code;
  const extras = {
    ...(error.details !== undefined ? { details: error.details } : {}),
    ...(error.params !== undefined ? { params: error.params } : {}),
  };
  sendProblem(reply, error.statusCode, code, error.message,
    Object.keys(extras).length > 0 ? extras : undefined);
  return true;
}

/** A legacy role row loaded with everything the RBAC guards evaluate. */
export interface LegacyRoleGuardRow {
  id: string;
  name: string;
  description: string | null;
  permissions: string[];
  personalForUserId: string | null;
  migratedFrom: string[];
  administratorLevel: boolean;
  grants: Array<{
    id: string;
    roleId: string;
    scope: 'panel' | 'node' | 'node_servers' | 'server';
    nodeId: string | null;
    serverId: string | null;
    permissions: string[];
    expiresAt: Date | null;
  }>;
  serverGrants: Array<{ serverId: string; permissions: string[] }>;
  nodeGrants: Array<{ nodeId: string | null; permissions: string[] }>;
  users: Array<{ id: string }>;
}

const legacyRoleGuardSelect = {
  id: true,
  name: true,
  description: true,
  permissions: true,
  personalForUserId: true,
  migratedFrom: true,
  administratorLevel: true,
  grants: {
    select: {
      id: true,
      roleId: true,
      scope: true,
      nodeId: true,
      serverId: true,
      permissions: true,
      expiresAt: true,
    },
  },
  serverGrants: { select: { serverId: true, permissions: true } },
  nodeGrants: { select: { nodeId: true, permissions: true } },
  users: { select: { id: true } },
} as const;

/**
 * Load a role for guard evaluation. Personal Direct-access roles are excluded
 * here (null result → 404) so every legacy role/assignment path rejects them,
 * matching the /api/rbac role loader.
 */
export async function loadLegacyRoleForGuard(
  roleId: string,
  client: Pick<PrismaClient, 'role'> = prisma,
): Promise<LegacyRoleGuardRow | null> {
  const role = await client.role.findFirst({
    where: { id: roleId, personalForUserId: null },
    select: legacyRoleGuardSelect,
  });
  return role as unknown as LegacyRoleGuardRow | null;
}

/**
 * Compute the grant footprint of a legacy role exactly the way the resolver's
 * legacy adapter compiles it, so role-diff guards evaluate the same targets in
 * both modes. Pure: no database access.
 *
 * - Role.permissions expand through expandLegacyForMigration (panel grants,
 *   all-server node_servers grants, scoped grants).
 * - Unscoped node permissions only take effect through node-assignment
 *   pairing; for coverage they are treated as an all-node grant, matching the
 *   old flat hasGrant gate (which also required the flat value).
 * - RoleNodeGrant rows become node_servers grants on their node.
 * - RoleServerGrant rows become server grants on their server.
 */
export function legacyRoleGrantFootprint(input: {
  permissions: readonly string[];
  nodeGrants?: readonly { nodeId: string | null; permissions: readonly string[] }[];
  serverGrants?: readonly { serverId: string; permissions: readonly string[] }[];
}): NormalizedGrant[] {
  const result: NormalizedGrant[] = [];
  const expanded = expandLegacyForMigration(input.permissions, { keepUnknownInPanel: true });
  result.push(...expanded.grants);
  if (expanded.nodePermissions.length > 0) {
    result.push({
      scope: 'node',
      nodeId: null,
      serverId: null,
      permissions: expanded.nodePermissions,
      expiresAt: null,
    });
  }
  for (const grant of input.nodeGrants ?? []) {
    const expandedNode = expandLegacyForMigration(grant.permissions);
    for (const normalized of expandedNode.grants) {
      if (normalized.scope !== 'node_servers') continue;
      result.push({ ...normalized, scope: 'node_servers', nodeId: grant.nodeId, serverId: null });
    }
  }
  for (const grant of input.serverGrants ?? []) {
    const expandedShare = expandLegacyShareForMigration(grant.serverId, grant.permissions);
    if (expandedShare.permissions.length === 0) continue;
    result.push({
      scope: 'server',
      nodeId: null,
      serverId: grant.serverId,
      permissions: expandedShare.permissions,
      expiresAt: null,
    });
  }
  return result;
}

/** Footprint of a loaded legacy role (its current authoritative legacy stores). */
export function legacyRoleFootprint(role: LegacyRoleGuardRow): NormalizedGrant[] {
  return legacyRoleGrantFootprint({
    permissions: role.permissions,
    nodeGrants: role.nodeGrants,
    serverGrants: role.serverGrants,
  });
}

/**
 * Coverage view of a grant set plus the unscoped node-family values a legacy
 * Role.permissions write carries. Those values take effect only through
 * node-assignment pairing (§7.1 steps 6/8), so the diff guard must see them as
 * a null-target `node` grant — exactly what legacyRoleGrantFootprint does in
 * legacy mode — otherwise a grants-mode write would skip their coverage check.
 * Pure: no database access. Used for guard evaluation only, never for writes.
 */
export function withLegacyNodeFamilyCoverage(
  grants: readonly NormalizedGrant[],
  nodePermissions: readonly string[],
): NormalizedGrant[] {
  if (nodePermissions.length === 0) return [...grants];
  return [
    ...grants,
    {
      scope: 'node',
      nodeId: null,
      serverId: null,
      permissions: [...nodePermissions],
      expiresAt: null,
    },
  ];
}

/** True when the footprint grants protected-class panel access ('*', role.update, user.set_roles, settings.write). */
export function footprintHasProtectedPanelAccess(grants: readonly NormalizedGrant[]): boolean {
  return grants.some(
    (grant) =>
      grant.scope === 'panel' &&
      grant.permissions.some(
        (permission) =>
          permission === '*' ||
          permission === 'role.update' ||
          permission === 'user.set_roles' ||
          permission === 'settings.write',
      ),
  );
}

/** Normalized grants from a loaded legacy role's RoleGrant rows. */
export function roleGrantsForMode(
  role: Pick<LegacyRoleGuardRow, 'grants'>,
): NormalizedGrant[] {
  return normalizeGrantInputsToRows(
    role.grants.map((grant) => ({
      scope: grant.scope,
      nodeId: grant.nodeId,
      serverId: grant.serverId,
      permissions: grant.permissions,
      expiresAt: grant.expiresAt,
    })),
  );
}

/** Minimal role shape the coverage footprint needs. Legacy tables are optional. */
export type RoleCoverageRole = Omit<LegacyRoleGuardRow, 'serverGrants' | 'nodeGrants'> & {
  serverGrants?: LegacyRoleGuardRow['serverGrants'];
  nodeGrants?: LegacyRoleGuardRow['nodeGrants'];
};

/**
 * Target-aware grant footprint of a role for coverage guards in the current
 * mode. Legacy mode uses the legacy stores (Role.permissions + legacy tables).
 * Grants mode reads the authoritative RoleGrant rows and feeds the legacy
 * column's unscoped node-family values into coverage as a null-target node
 * grant (they pair through assignments, §7.1 step 8), so assigning or
 * unassigning a role with targeted grants the editor lacks is rejected.
 *
 * Grants mode also includes the pairing grants conferred by the role's active,
 * unexpired grants-mode NodeAssignment rows: for each row, the same
 * effectiveNodeAssignmentGrants derivation the resolver uses (recorded
 * pairing ∩ live role pairing, excludeExpiringGrants: true, baseline only when
 * recorded nodePermissions is non-empty). Assigning a role therefore requires
 * coverage of exactly what its assignments actually grant.
 */
export async function roleCoverageFootprint(
  role: RoleCoverageRole,
  options: { grantsMode?: boolean; client?: PrismaClient } = {},
): Promise<NormalizedGrant[]> {
  const client = options.client ?? prisma;
  const grantsMode = options.grantsMode ?? await rbacGrantsOnly(client);
  if (!grantsMode) {
    let nodeGrants = role.nodeGrants;
    let serverGrants = role.serverGrants;
    if (nodeGrants === undefined) {
      nodeGrants = await client.roleNodeGrant.findMany({
        where: { roleId: role.id },
        select: { nodeId: true, permissions: true },
      });
    }
    if (serverGrants === undefined) {
      serverGrants = await client.roleServerGrant.findMany({
        where: { roleId: role.id },
        select: { serverId: true, permissions: true },
      });
    }
    return legacyRoleGrantFootprint({
      permissions: role.permissions,
      nodeGrants,
      serverGrants,
    });
  }
  const expanded = await expandLegacyRolePermissions(client, role.permissions, {
    keepUnknownInPanel: true,
  });
  const base = withLegacyNodeFamilyCoverage(roleGrantsForMode(role), expanded.nodePermissions);

  // Node-assignment pairing grants: what the role's active grants-mode
  // NodeAssignment rows confer on their nodes through step-8 pairing, matching
  // the resolver's effective grants for each row.
  const now = new Date();
  const assignmentRows = await client.nodeAssignment.findMany({
    where: {
      roleId: role.id,
      grantsMode: true,
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    select: {
      nodeId: true,
      expiresAt: true,
      nodePermissions: true,
      serverPermissions: true,
    },
  });
  if (assignmentRows.length === 0) return base;

  const pairingGrants: NormalizedGrant[] = [];
  const capabilityRole = {
    permissions: role.permissions,
    grants: role.grants.map((grant) => ({
      scope: grant.scope,
      nodeId: grant.nodeId,
      serverId: grant.serverId,
      permissions: grant.permissions,
      expiresAt: grant.expiresAt,
    })),
  };
  for (const row of assignmentRows) {
    const capabilities = deriveHolderNodeCapabilities([capabilityRole], row.nodeId, now);
    pairingGrants.push(...effectiveNodeAssignmentGrants(row, capabilities, now));
  }
  return mergeNormalizedGrants([...base, ...pairingGrants]);
}

/**
 * Shared post-mutation cache flush, derived-column sync, WebSocket notice and
 * SFTP revocation for a role (used by the /api/rbac role editor and the
 * grants-mode legacy role adapters).
 */
export async function afterRoleMutation(app: FastifyInstance, roleId: string): Promise<void> {
  flushAllPermissionCaches();
  flushRbacResolver();
  const members = await prisma.user.findMany({
    where: { roles: { some: { id: roleId } } },
    select: { id: true },
  });
  await Promise.all(members.map((member) => syncUserAdminRoleColumn(member.id)));
  for (const member of members) emitPermissionsUpdated(app, member.id);
  await revokeSftpForRoleMembers(roleId);
}

/**
 * Build the target-aware coverage context for a set of grants by loading the
 * referenced servers. Mirrors the /api/rbac coverageContext helper.
 */
export async function buildGrantCoverageContext(
  grants: readonly NormalizedGrant[],
  client: Pick<PrismaClient, 'server'> = prisma,
): Promise<CoverageContext> {
  const serverIds = [
    ...new Set(grants.map((grant) => grant.serverId).filter((id): id is string => Boolean(id))),
  ];
  const servers = serverIds.length > 0
    ? await client.server.findMany({
        where: { id: { in: serverIds } },
        select: { id: true, nodeId: true, ownerId: true },
      })
    : [];
  const byId = new Map(servers.map((server) => [server.id, server]));
  return { getServerTarget: (serverId: string) => byId.get(serverId) };
}
