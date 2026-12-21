import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { prisma } from '../db.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { createAuditLog } from '../middleware/audit.js';
import { syncAllUserAdminRoleColumns, syncUserAdminRoleColumn } from '../auth.js';
import { apiError, sendProblem } from '../lib/http-error.js';
import { ErrorCodes } from '../shared-types.js';
import { serialize } from '../utils/serialize.js';
import { stripNodeFamilyLegacyPermissions } from '../lib/rbac/node-pairing.js';
import { narrowAssignmentsForHolders } from '../lib/rbac/assignment-narrowing.js';
import { ensurePersonalRole } from '../lib/rbac/personal-role.js';
import {
  expandLegacyRolePermissions,
  flattenGrantsForLegacy,
  normalizeGrantInputsToRows,
  normalizeGrantsForWrite,
  replaceRoleGrants,
  runSerializableGrantRetry,
} from '../lib/rbac/role-grants.js';
import {
  canNode,
  canPanel,
  canServer,
  isServerVisible,
  nodeAccessSources,
  panelAccessSources,
  serverAccessSources,
  visibleNodeIds,
} from '../lib/rbac/check.js';
import {
  assertCanChangeUserAccess,
  assertCanEditRole,
  assertGrantChangesCovered,
  assertInvariantHoldersRemain,
  assertSuperuser,
  invariantHolderCounts,
  isProtectedAccount,
  isProtectedRole,
  RbacGuardError,
  rbacGrantsOnly,
} from '../lib/rbac/guards.js';
import { resolvePrincipal, flushRbacResolver, invalidateRbacResolver } from '../lib/rbac/resolver.js';
import type { GrantRow, NormalizedGrant, Principal } from '../lib/rbac/types.js';
import {
  NODE_PERMISSIONS,
  PANEL_PERMISSIONS,
  SERVER_PERMISSIONS,
} from '../lib/rbac/vocabulary.js';
import {
  NODE_LEVELS,
  PANEL_LEVEL_GROUPS,
  PANEL_TOGGLES,
  SERVER_LEVELS,
} from '../lib/rbac/levels.js';
import {
  afterRoleMutation,
  buildGrantCoverageContext,
  emitPermissionsUpdated,
  flushAllPermissionCaches,
  footprintHasProtectedPanelAccess,
  revokeSftpForUser,
  roleCoverageFootprint,
  withLegacyNodeFamilyCoverage,
} from './roles-shared.js';
import {
  applyRbacMigration,
  getRbacMigrationStatus,
  planRbacMigration,
  rollbackRbacMigration,
  RbacMigrationChecksumError,
  RbacMigrationDiffError,
  RbacMigrationError,
} from '../services/rbac-migration.js';
import {
  discardQuarantinedShare,
  listRbacMigrationReview,
  restoreQuarantinedShare,
  setRbacMigrationNoteDismissal,
} from '../services/rbac-migration-review.js';

const grantSchema = z.object({
  scope: z.enum(['panel', 'node', 'node_servers', 'server']),
  nodeId: z.string().min(1).nullable().optional(),
  serverId: z.string().min(1).nullable().optional(),
  permissions: z.array(z.string().min(1)).min(1).max(200),
  expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
});

const roleWriteSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  administratorLevel: z.boolean().optional(),
  grants: z.array(grantSchema).max(1000).optional(),
});

const directWriteSchema = z.object({
  grants: z.array(grantSchema).max(1000),
});

const checksumSchema = z.string().regex(/^[0-9a-f]{64}$/);
const migrationChecksumSchema = z.object({ checksum: checksumSchema });
const migrationDismissalSchema = z.object({ dismissed: z.boolean().optional().default(true) });

const roleSelect = {
  id: true,
  name: true,
  description: true,
  permissions: true,
  personalForUserId: true,
  migratedFrom: true,
  administratorLevel: true,
  createdAt: true,
  updatedAt: true,
  grants: {
    select: {
      id: true,
      roleId: true,
      scope: true,
      nodeId: true,
      serverId: true,
      permissions: true,
      expiresAt: true,
      createdAt: true,
      updatedAt: true,
    },
  },
  users: { select: { id: true, email: true, username: true } },
  _count: { select: { users: true, grants: true } },
} as const;

type RoleRecord = {
  id: string;
  name: string;
  description: string | null;
  permissions: string[];
  personalForUserId: string | null;
  migratedFrom: string[];
  administratorLevel: boolean;
  createdAt: Date;
  updatedAt: Date;
  grants: GrantRow[];
  users: Array<{ id: string; email: string; username: string }>;
  _count?: { users: number; grants: number };
};

function respondGuard(reply: FastifyReply, error: unknown): boolean {
  if (error instanceof RbacGuardError) {
    sendProblem(reply, error.statusCode, error.code, error.message);
    return true;
  }
  if (error instanceof RbacMigrationError) {
    const details = error instanceof RbacMigrationDiffError
      ? { differences: error.differences }
      : error instanceof RbacMigrationChecksumError
        ? { expected: error.expected, actual: error.actual }
        : undefined;
    sendProblem(reply, error.statusCode, error.code, error.message, { details });
    return true;
  }
  return false;
}

async function actor(request: FastifyRequest, live = false): Promise<Principal> {
  return resolvePrincipal({
    userId: request.user.userId,
    apiKeyId: request.user.apiKeyId ?? null,
    bypassCache: live,
  });
}

async function requireGrantsMode(reply: FastifyReply): Promise<boolean> {
  if (await rbacGrantsOnly(prisma)) return true;
  sendProblem(reply, 409, 'RBAC_MIGRATION_REQUIRED', 'Run the RBAC migration dry run and apply it before changing grants');
  return false;
}

/**
 * True when Prisma reports a unique violation on the Role name column (P2002).
 * The role create/update writes only touch `name` among the unique columns, so
 * a missing target list still maps to the name conflict.
 */
function isRoleNameUniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if ((error as { code?: unknown }).code !== 'P2002') return false;
  const target = (error as { meta?: { target?: unknown } }).meta?.target;
  if (target === undefined || target === null) return true;
  const fields = Array.isArray(target) ? target : [target];
  return fields.some((field) => String(field).toLowerCase().includes('name'));
}

function normalizedInputs(body: unknown): Array<z.infer<typeof grantSchema>> {
  return (body as Array<z.infer<typeof grantSchema>>).map((grant) => ({
    ...grant,
    nodeId: grant.nodeId ?? null,
    serverId: grant.serverId ?? null,
    expiresAt: grant.expiresAt ?? null,
  }));
}

function normalizeGrants(
  inputs: Array<z.infer<typeof grantSchema>>,
  client: Pick<PrismaClient, 'node' | 'server'> = prisma,
): Promise<NormalizedGrant[]> {
  return normalizeGrantsForWrite(client, inputs);
}

async function coverageContext(
  grants: readonly NormalizedGrant[],
  client: Pick<PrismaClient, 'server'> = prisma,
) {
  return buildGrantCoverageContext(grants, client);
}

function existingGrants(role: RoleRecord): NormalizedGrant[] {
  return normalizeGrantInputsToRows(role.grants);
}

function serializeRole(role: RoleRecord) {
  return {
    id: role.id,
    name: role.name,
    description: role.description,
    administratorLevel: role.administratorLevel,
    personalForUserId: role.personalForUserId,
    migratedFrom: role.migratedFrom,
    grants: role.grants,
    users: role.users,
    userCount: role._count?.users ?? role.users?.length ?? 0,
    grantCount: role._count?.grants ?? role.grants.length,
    createdAt: role.createdAt,
    updatedAt: role.updatedAt,
  };
}

async function loadRole(
  roleId: string,
  client: Pick<PrismaClient, 'role'> = prisma,
): Promise<RoleRecord | null> {
  return client.role.findFirst({
    where: { id: roleId, personalForUserId: null },
    select: roleSelect,
  }) as unknown as RoleRecord | null;
}

async function replaceGrants(tx: PrismaClient, roleId: string, grants: readonly NormalizedGrant[]): Promise<void> {
  await replaceRoleGrants(tx, roleId, grants);
}

function grantsHaveProtectedPanelAccess(grants: readonly NormalizedGrant[]): boolean {
  return footprintHasProtectedPanelAccess(grants);
}

export async function rbacRoutes(app: FastifyInstance): Promise<void> {
  const authenticate = app.authenticate;

  app.get('/catalog', { onRequest: [authenticate], config: { keyScopeExemptReason: 'handler authorizes with the target-aware request principal and API-key ceiling' } }, async (_request, reply) => {
    return reply.send(serialize({
      success: true,
      data: {
        panelPermissions: PANEL_PERMISSIONS,
        nodePermissions: NODE_PERMISSIONS,
        serverPermissions: SERVER_PERMISSIONS,
        panelGroups: PANEL_LEVEL_GROUPS,
        panelToggles: PANEL_TOGGLES,
        nodeLevels: NODE_LEVELS,
        serverLevels: SERVER_LEVELS,
      },
    }));
  });

  app.get('/roles', { onRequest: [authenticate], config: { keyScopeExemptReason: 'handler authorizes with the target-aware request principal and API-key ceiling' } }, async (request, reply) => {
    const editor = await actor(request);
    if (!canPanel(editor, 'role.read')) {
      return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Requires role.read permission');
    }
    if (!await requireGrantsMode(reply)) return reply;
    const roles = await prisma.role.findMany({
      where: { personalForUserId: null },
      select: roleSelect,
      orderBy: { name: 'asc' },
    }) as unknown as RoleRecord[];
    return reply.send(serialize({ success: true, data: roles.map(serializeRole) }));
  });

  app.get('/roles/:roleId', { onRequest: [authenticate], config: { keyScopeExemptReason: 'handler authorizes with the target-aware request principal and API-key ceiling' } }, async (request, reply) => {
    const editor = await actor(request);
    if (!canPanel(editor, 'role.read')) {
      return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Requires role.read permission');
    }
    if (!await requireGrantsMode(reply)) return reply;
    const { roleId } = request.params as { roleId: string };
    const role = await loadRole(roleId);
    if (role === null) return apiError(reply, 404, ErrorCodes.ROLE_NOT_FOUND, 'Role not found');
    return reply.send(serialize({ success: true, data: serializeRole(role) }));
  });

  app.post('/roles', { onRequest: [authenticate], config: { keyScopeExemptReason: 'handler authorizes with the target-aware request principal and API-key ceiling' } }, async (request, reply) => {
    try {
      const editor = await actor(request, true);
      if (!canPanel(editor, 'role.create')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Requires role.create permission');
      }
      // Legacy-mode callers get RBAC_MIGRATION_REQUIRED before any validation
      // or coverage error.
      if (!await requireGrantsMode(reply)) return reply;
      const body = roleWriteSchema.parse(request.body);
      if (!body.name) throw new RbacGuardError('Role name is required', 400, 'VALIDATION_ERROR');
      const name = body.name;
      // Reads, normalisation, coverage and holder counts all run inside the
      // transaction callback so a Serializable retry recomputes from its
      // snapshot instead of reusing a stale pre-transaction read.
      const created = await runSerializableGrantRetry(prisma, async (tx) => {
        const client = tx as unknown as PrismaClient;
        // Case-insensitive duplicate-name pre-check, mirroring the legacy
        // POST /api/roles route (ROLE_NAME_TAKEN).
        const duplicate = await tx.role.findFirst({
          where: { name: { equals: name, mode: 'insensitive' } },
          select: { id: true },
        });
        if (duplicate !== null) {
          throw new RbacGuardError('Role with this name already exists', 409, ErrorCodes.ROLE_NAME_TAKEN);
        }
        const grants = await normalizeGrants(normalizedInputs(body.grants ?? []), client);
        if (body.administratorLevel === true || grantsHaveProtectedPanelAccess(grants)) assertSuperuser(editor);
        assertGrantChangesCovered(editor, [], grants, await coverageContext(grants, client));
        // Keep the legacy Role.permissions column consistent with the grants this
        // write stores: the /auth/me flatten of the grants, node-family values
        // stripped (they pair through assignments, never through the column).
        const legacyPermissions = stripNodeFamilyLegacyPermissions(flattenGrantsForLegacy(grants));
        const role = await tx.role.create({
          data: {
            name,
            description: body.description || null,
            permissions: legacyPermissions,
            administratorLevel: body.administratorLevel ?? false,
            grants: { create: grants },
          },
          select: roleSelect,
        }) as unknown as RoleRecord;
        await narrowAssignmentsForHolders(client, { roleIds: [role.id] });
        return { role, grants };
      });
      await createAuditLog(request.user.userId, {
        request,
        action: 'role.create',
        resource: 'role',
        resourceId: created.role.id,
        details: { name: created.role.name, grants: created.grants },
      });
      flushAllPermissionCaches();
      flushRbacResolver();
      return reply.status(201).send(serialize({ success: true, data: serializeRole(created.role) }));
    } catch (error) {
      if (isRoleNameUniqueViolation(error)) {
        return sendProblem(reply, 409, ErrorCodes.ROLE_NAME_TAKEN, 'Role with this name already exists');
      }
      if (respondGuard(reply, error)) return reply;
      if (error instanceof z.ZodError) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid role grants', { details: error.issues });
      }
      throw error;
    }
  });

  app.put('/roles/:roleId', { onRequest: [authenticate], config: { keyScopeExemptReason: 'handler authorizes with the target-aware request principal and API-key ceiling' } }, async (request, reply) => {
    try {
      const editor = await actor(request, true);
      const { roleId } = request.params as { roleId: string };
      // Pre-check preserves the existing authorization-before-grants-mode error
      // order; the transaction callback re-reads the role and re-evaluates
      // every guard and grant diff on its own snapshot.
      const role = await loadRole(roleId);
      if (role === null) return apiError(reply, 404, ErrorCodes.ROLE_NOT_FOUND, 'Role not found');
      await assertCanEditRole(prisma, editor, role, { editorUserId: request.user.userId });
      // Legacy-mode callers get RBAC_MIGRATION_REQUIRED before any validation
      // or coverage error.
      if (!await requireGrantsMode(reply)) return reply;
      const body = roleWriteSchema.parse(request.body);
      const updatedResult = await runSerializableGrantRetry(prisma, async (tx) => {
        const client = tx as unknown as PrismaClient;
        const freshRole = await loadRole(roleId, client);
        if (freshRole === null) {
          throw new RbacGuardError('Role not found', 404, ErrorCodes.ROLE_NOT_FOUND);
        }
        await assertCanEditRole(client, editor, freshRole, { editorUserId: request.user.userId });
        // Case-insensitive duplicate-name pre-check (ROLE_NAME_TAKEN). A
        // case-only rename of the same role is not a duplicate.
        if (body.name !== undefined && body.name !== freshRole.name) {
          const duplicate = await tx.role.findFirst({
            where: {
              name: { equals: body.name, mode: 'insensitive' },
              id: { not: roleId },
            },
            select: { id: true },
          });
          if (duplicate !== null) {
            throw new RbacGuardError('Role with this name already exists', 409, ErrorCodes.ROLE_NAME_TAKEN);
          }
        }
        const before = existingGrants(freshRole);
        const after = body.grants === undefined ? before : await normalizeGrants(normalizedInputs(body.grants), client);
        if (body.administratorLevel === true || grantsHaveProtectedPanelAccess(after)) assertSuperuser(editor);
        // Name/description-only edits (grants undefined) change no grants and
        // skip the coverage check entirely. A grants edit also strips legacy
        // node-family values from Role.permissions, so the pre-edit column's
        // node-family expansion is part of `before` and the stripped state is
        // part of `after`: removing them requires coverage like legacy routes.
        if (body.grants !== undefined) {
          const legacyColumn = await expandLegacyRolePermissions(client, freshRole.permissions, {
            keepUnknownInPanel: true,
          });
          const coverageBefore = withLegacyNodeFamilyCoverage(before, legacyColumn.nodePermissions);
          const coverageAfter = withLegacyNodeFamilyCoverage(after, []);
          assertGrantChangesCovered(
            editor,
            coverageBefore,
            coverageAfter,
            await coverageContext([...coverageBefore, ...coverageAfter], client),
          );
        }
        const beforeHolders = await invariantHolderCounts(client);
        // Keep the legacy Role.permissions column consistent with the grants this
        // write stores: the /auth/me flatten of the grants, node-family values
        // stripped (they pair through assignments, never through the column).
        const derivedLegacyPermissions = body.grants === undefined
          ? undefined
          : stripNodeFamilyLegacyPermissions(flattenGrantsForLegacy(after));
        const next = await tx.role.update({
          where: { id: roleId },
          data: {
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.description !== undefined ? { description: body.description || null } : {}),
            ...(body.administratorLevel !== undefined ? { administratorLevel: body.administratorLevel } : {}),
            ...(derivedLegacyPermissions !== undefined ? { permissions: derivedLegacyPermissions } : {}),
          },
          select: roleSelect,
        }) as unknown as RoleRecord;
        if (body.grants !== undefined) await replaceGrants(client, roleId, after);
        await narrowAssignmentsForHolders(client, {
          userIds: freshRole.users.map((user) => user.id),
          roleIds: [roleId],
        });
        await assertInvariantHoldersRemain(client, beforeHolders);
        return { next, before, after };
      });
      await createAuditLog(request.user.userId, {
        request,
        action: 'role.update',
        resource: 'role',
        resourceId: roleId,
        details: { before: updatedResult.before, after: updatedResult.after, administratorLevel: updatedResult.next.administratorLevel },
      });
      await afterRoleMutation(app, roleId);
      const fresh = await loadRole(roleId);
      return reply.send(serialize({ success: true, data: serializeRole(fresh ?? updatedResult.next) }));
    } catch (error) {
      if (isRoleNameUniqueViolation(error)) {
        return sendProblem(reply, 409, ErrorCodes.ROLE_NAME_TAKEN, 'Role with this name already exists');
      }
      if (respondGuard(reply, error)) return reply;
      if (error instanceof z.ZodError) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid role grants', { details: error.issues });
      }
      throw error;
    }
  });

  app.get('/users/:userId/direct-access', { onRequest: [authenticate], config: { keyScopeExemptReason: 'handler authorizes with the target-aware request principal and API-key ceiling' } }, async (request, reply) => {
    try {
      const editor = await actor(request);
      const { userId } = request.params as { userId: string };
      if (userId !== request.user.userId) await assertCanChangeUserAccess(prisma, editor, userId);
      const role = await prisma.role.findUnique({
        where: { personalForUserId: userId },
        select: roleSelect,
      }) as unknown as RoleRecord | null;
      return reply.send(serialize({
        success: true,
        data: { userId, grants: role?.grants ?? [], migratedFrom: role?.migratedFrom ?? [] },
      }));
    } catch (error) {
      if (respondGuard(reply, error)) return reply;
      throw error;
    }
  });

  app.put('/users/:userId/direct-access', { onRequest: [authenticate], config: { keyScopeExemptReason: 'handler authorizes with the target-aware request principal and API-key ceiling' } }, async (request, reply) => {
    try {
      const editor = await actor(request, true);
      const { userId } = request.params as { userId: string };
      await assertCanChangeUserAccess(prisma, editor, userId);
      // Legacy-mode callers get RBAC_MIGRATION_REQUIRED before any validation
      // or coverage error.
      if (!await requireGrantsMode(reply)) return reply;
      const body = directWriteSchema.parse(request.body);
      // Reads, normalisation, coverage and holder counts all run inside the
      // transaction callback so a Serializable retry recomputes from its
      // snapshot instead of reusing a stale pre-transaction read.
      const result = await runSerializableGrantRetry(prisma, async (tx) => {
        const client = tx as unknown as PrismaClient;
        const after = await normalizeGrants(normalizedInputs(body.grants), client);
        if (grantsHaveProtectedPanelAccess(after)) assertSuperuser(editor);
        const existing = await client.role.findUnique({
          where: { personalForUserId: userId },
          select: roleSelect,
        }) as unknown as RoleRecord | null;
        const before = existing ? existingGrants(existing) : [];
        assertGrantChangesCovered(editor, before, after, await coverageContext([...before, ...after], client));
        const target = await client.user.findUnique({ where: { id: userId }, select: { id: true, username: true } });
        if (target === null) {
          throw new RbacGuardError('User not found', 404, ErrorCodes.USER_NOT_FOUND);
        }
        const beforeHolders = await invariantHolderCounts(client);
        const role = await ensurePersonalRole(client, userId);
        await replaceGrants(client, role.id, after);
        await narrowAssignmentsForHolders(client, { userIds: [userId] });
        await assertInvariantHoldersRemain(client, beforeHolders);
        return { before, after };
      });
      await createAuditLog(request.user.userId, {
        request,
        action: 'user.direct_access.update',
        resource: 'user',
        resourceId: userId,
        details: { before: result.before, after: result.after },
      });
      flushAllPermissionCaches();
      invalidateRbacResolver(userId);
      await syncUserAdminRoleColumn(userId);
      emitPermissionsUpdated(app, userId);
      await revokeSftpForUser(userId);
      return reply.send(serialize({ success: true, data: { userId, grants: result.after } }));
    } catch (error) {
      if (respondGuard(reply, error)) return reply;
      if (error instanceof z.ZodError) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid Direct access grants', { details: error.issues });
      }
      throw error;
    }
  });

  app.post('/users/:userId/roles/:roleId', { onRequest: [authenticate], config: { keyScopeExemptReason: 'handler authorizes with the target-aware request principal and API-key ceiling' } }, async (request, reply) => {
    try {
      const editor = await actor(request, true);
      const { userId, roleId } = request.params as { userId: string; roleId: string };
      await assertCanChangeUserAccess(prisma, editor, userId);
      // Legacy-mode callers get RBAC_MIGRATION_REQUIRED before coverage errors.
      if (!await requireGrantsMode(reply)) return reply;
      // Role read, coverage footprint and holder counts all run inside the
      // transaction callback so a Serializable retry recomputes from its
      // snapshot instead of reusing a stale pre-transaction read.
      await runSerializableGrantRetry(prisma, async (tx) => {
        const client = tx as unknown as PrismaClient;
        await assertCanChangeUserAccess(client, editor, userId);
        const role = await loadRole(roleId, client);
        if (role === null) {
          throw new RbacGuardError('Role not found', 404, ErrorCodes.ROLE_NOT_FOUND);
        }
        if (await isProtectedRole(client, role)) assertSuperuser(editor);
        const grants = await roleCoverageFootprint(role, { grantsMode: true, client });
        assertGrantChangesCovered(editor, [], grants, await coverageContext(grants, client));
        const beforeHolders = await invariantHolderCounts(client);
        await client.user.update({ where: { id: userId }, data: { roles: { connect: { id: roleId } } } });
        await narrowAssignmentsForHolders(client, { userIds: [userId], roleIds: [roleId] });
        await assertInvariantHoldersRemain(client, beforeHolders);
      });
      flushAllPermissionCaches();
      invalidateRbacResolver(userId);
      await syncUserAdminRoleColumn(userId);
      emitPermissionsUpdated(app, userId);
      await revokeSftpForUser(userId);
      await createAuditLog(request.user.userId, {
        request, action: 'role.assign', resource: 'role', resourceId: roleId, details: { userId },
      });
      return reply.send({ success: true });
    } catch (error) {
      if (respondGuard(reply, error)) return reply;
      throw error;
    }
  });

  app.delete('/users/:userId/roles/:roleId', { onRequest: [authenticate], config: { keyScopeExemptReason: 'handler authorizes with the target-aware request principal and API-key ceiling' } }, async (request, reply) => {
    try {
      const editor = await actor(request, true);
      const { userId, roleId } = request.params as { userId: string; roleId: string };
      await assertCanChangeUserAccess(prisma, editor, userId);
      // Legacy-mode callers get RBAC_MIGRATION_REQUIRED before coverage errors.
      if (!await requireGrantsMode(reply)) return reply;
      await runSerializableGrantRetry(prisma, async (tx) => {
        const client = tx as unknown as PrismaClient;
        await assertCanChangeUserAccess(client, editor, userId);
        const role = await loadRole(roleId, client);
        if (role === null) {
          throw new RbacGuardError('Role not found', 404, ErrorCodes.ROLE_NOT_FOUND);
        }
        if (await isProtectedRole(client, role)) assertSuperuser(editor);
        const grants = await roleCoverageFootprint(role, { grantsMode: true, client });
        assertGrantChangesCovered(editor, grants, [], await coverageContext(grants, client));
        const beforeHolders = await invariantHolderCounts(client);
        await client.user.update({ where: { id: userId }, data: { roles: { disconnect: { id: roleId } } } });
        await narrowAssignmentsForHolders(client, { userIds: [userId], roleIds: [roleId] });
        await assertInvariantHoldersRemain(client, beforeHolders);
      });
      flushAllPermissionCaches();
      invalidateRbacResolver(userId);
      await syncUserAdminRoleColumn(userId);
      emitPermissionsUpdated(app, userId);
      await revokeSftpForUser(userId);
      await createAuditLog(request.user.userId, {
        request, action: 'role.unassign', resource: 'role', resourceId: roleId, details: { userId },
      });
      return reply.send({ success: true });
    } catch (error) {
      if (respondGuard(reply, error)) return reply;
      throw error;
    }
  });

  app.get('/migration/status', { onRequest: [authenticate], config: { keyScopeExemptReason: 'superuser-only migration status uses the live request principal' } }, async (request, reply) => {
    try {
      assertSuperuser(await actor(request, true));
      return reply.send(serialize({ success: true, data: await getRbacMigrationStatus(prisma) }));
    } catch (error) {
      if (respondGuard(reply, error)) return reply;
      throw error;
    }
  });

  app.get('/migration/plan', { onRequest: [authenticate], config: { keyScopeExemptReason: 'superuser-only migration dry run uses the live request principal' } }, async (request, reply) => {
    try {
      assertSuperuser(await actor(request, true));
      const plan = await planRbacMigration(prisma);
      return reply.send(serialize({ success: true, data: plan }));
    } catch (error) {
      if (respondGuard(reply, error)) return reply;
      throw error;
    }
  });

  app.post('/migration/apply', { onRequest: [authenticate], config: { keyScopeExemptReason: 'superuser-only checksummed migration apply uses the live request principal' } }, async (request, reply) => {
    try {
      assertSuperuser(await actor(request, true));
      const body = migrationChecksumSchema.parse(request.body);
      const plan = await planRbacMigration(prisma);
      const result = await applyRbacMigration(plan, { confirmedChecksum: body.checksum });
      flushAllPermissionCaches();
      flushRbacResolver();
      await syncAllUserAdminRoleColumns();
      await createAuditLog(request.user.userId, {
        request,
        action: 'rbac.migration.apply',
        resource: 'systemSetting',
        resourceId: 'security',
        details: { checksum: result.checksum, appliedChecksum: result.appliedChecksum },
      });
      return reply.send(serialize({
        success: true,
        data: {
          checksum: result.checksum,
          appliedChecksum: result.appliedChecksum,
          counts: result.counts,
          stats: result.plan.stats,
        },
      }));
    } catch (error) {
      if (respondGuard(reply, error)) return reply;
      if (error instanceof z.ZodError) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'A valid migration checksum is required', { details: error.issues });
      }
      throw error;
    }
  });

  app.post('/migration/rollback', { onRequest: [authenticate], config: { keyScopeExemptReason: 'superuser-only checksummed migration rollback uses the live request principal' } }, async (request, reply) => {
    try {
      assertSuperuser(await actor(request, true));
      const body = migrationChecksumSchema.parse(request.body);
      await rollbackRbacMigration({ expectedChecksum: body.checksum });
      flushAllPermissionCaches();
      flushRbacResolver();
      await syncAllUserAdminRoleColumns();
      await createAuditLog(request.user.userId, {
        request,
        action: 'rbac.migration.rollback',
        resource: 'systemSetting',
        resourceId: 'security',
        details: { checksum: body.checksum },
      });
      return reply.send(serialize({ success: true, data: await getRbacMigrationStatus(prisma) }));
    } catch (error) {
      if (respondGuard(reply, error)) return reply;
      if (error instanceof z.ZodError) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'A valid migration checksum is required', { details: error.issues });
      }
      throw error;
    }
  });

  app.get('/migration/review', { onRequest: [authenticate], config: { keyScopeExemptReason: 'superuser-only migration review uses the live request principal' } }, async (request, reply) => {
    try {
      assertSuperuser(await actor(request, true));
      return reply.send(serialize({
        success: true,
        data: await listRbacMigrationReview(request.user.userId, prisma),
      }));
    } catch (error) {
      if (respondGuard(reply, error)) return reply;
      throw error;
    }
  });

  app.post('/migration/notes/:noteId/dismiss', { onRequest: [authenticate], config: { keyScopeExemptReason: 'superuser-only per-admin review dismissal uses the live request principal' } }, async (request, reply) => {
    try {
      assertSuperuser(await actor(request, true));
      const { noteId } = request.params as { noteId: string };
      const body = migrationDismissalSchema.parse(request.body);
      await setRbacMigrationNoteDismissal({
        noteId,
        userId: request.user.userId,
        dismissed: body.dismissed,
        client: prisma,
      });
      await createAuditLog(request.user.userId, {
        request,
        action: body.dismissed ? 'rbac.migration.note.dismiss' : 'rbac.migration.note.undismiss',
        resource: 'rbacMigrationNote',
        resourceId: noteId,
        details: {},
      });
      return reply.send({ success: true });
    } catch (error) {
      if (respondGuard(reply, error)) return reply;
      if (error instanceof z.ZodError) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid review dismissal', { details: error.issues });
      }
      throw error;
    }
  });

  app.post('/migration/quarantines/:quarantineId/restore', { onRequest: [authenticate], config: { keyScopeExemptReason: 'superuser-only checksummed quarantine restore uses the live request principal' } }, async (request, reply) => {
    try {
      assertSuperuser(await actor(request, true));
      const { quarantineId } = request.params as { quarantineId: string };
      const body = migrationChecksumSchema.parse(request.body);
      const restored = await restoreQuarantinedShare({ quarantineId, expectedChecksum: body.checksum, client: prisma });
      flushAllPermissionCaches();
      flushRbacResolver();
      emitPermissionsUpdated(app, restored.userId);
      await createAuditLog(request.user.userId, {
        request,
        action: 'rbac.migration.quarantine.restore',
        resource: 'serverAccess',
        resourceId: restored.id,
        details: { quarantineId, userId: restored.userId, serverId: restored.serverId },
      });
      return reply.send(serialize({ success: true, data: restored }));
    } catch (error) {
      if (respondGuard(reply, error)) return reply;
      if (error instanceof z.ZodError) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'A valid migration checksum is required', { details: error.issues });
      }
      throw error;
    }
  });

  app.post('/migration/quarantines/:quarantineId/discard', { onRequest: [authenticate], config: { keyScopeExemptReason: 'superuser-only checksummed quarantine discard uses the live request principal' } }, async (request, reply) => {
    try {
      assertSuperuser(await actor(request, true));
      const { quarantineId } = request.params as { quarantineId: string };
      const body = migrationChecksumSchema.parse(request.body);
      const discarded = await discardQuarantinedShare({ quarantineId, expectedChecksum: body.checksum, client: prisma });
      flushAllPermissionCaches();
      flushRbacResolver();
      emitPermissionsUpdated(app, discarded.userId);
      await revokeSftpForUser(discarded.userId);
      await createAuditLog(request.user.userId, {
        request,
        action: 'rbac.migration.quarantine.discard',
        resource: 'rbacQuarantinedShare',
        resourceId: quarantineId,
        details: { userId: discarded.userId, serverId: discarded.serverId },
      });
      return reply.send({ success: true });
    } catch (error) {
      if (respondGuard(reply, error)) return reply;
      if (error instanceof z.ZodError) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'A valid migration checksum is required', { details: error.issues });
      }
      throw error;
    }
  });

  async function effectiveAccess(request: FastifyRequest, reply: FastifyReply, targetUserId: string) {
    try {
      const editor = await actor(request, true);
      if (targetUserId !== request.user.userId) {
        if (!canPanel(editor, 'user.read')) {
          return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Requires user.read permission');
        }
        if (await isProtectedAccount(prisma, targetUserId)) assertSuperuser(editor);
      }
      const isSelf = targetUserId === request.user.userId;
      // Self-read is the caller's effective document, so a scoped API key is a
      // ceiling here too. Other-user reads describe the target user's access;
      // the editor's key authorizes and limits that view separately below.
      const targetPrincipal: Principal = isSelf
        ? editor
        : await resolvePrincipal({ userId: targetUserId, bypassCache: true });
      const [nodes, servers, personalRole] = await Promise.all([
        prisma.node.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } }),
        prisma.server.findMany({ select: { id: true, name: true, nodeId: true, ownerId: true } }),
        prisma.role.findUnique({ where: { personalForUserId: targetUserId }, select: { grants: true, migratedFrom: true } }),
      ]);
      const targetVisibleServers = servers.filter((server) => isServerVisible(targetPrincipal, server));
      const targetVisibleNodes = visibleNodeIds(targetPrincipal, nodes, servers);
      const visibleServers = isSelf
        ? targetVisibleServers
        : targetVisibleServers.filter((server) => isServerVisible(editor, server));
      const editorVisibleNodes = isSelf ? targetVisibleNodes : visibleNodeIds(editor, nodes, servers);
      const visibleNodes = new Set([...targetVisibleNodes].filter((id) => editorVisibleNodes.has(id)));
      const panel = PANEL_PERMISSIONS.map((permission) => ({
        permission,
        allowed: canPanel(targetPrincipal, permission),
        sources: panelAccessSources(targetPrincipal.user, permission),
      }));
      const nodeRows = nodes.filter((node) => visibleNodes.has(node.id)).map((node) => ({
        nodeId: node.id,
        nodeName: node.name,
        permissions: NODE_PERMISSIONS.map((permission) => ({
          permission,
          allowed: canNode(targetPrincipal, permission, node.id),
          sources: nodeAccessSources(targetPrincipal.user, permission, node.id),
        })).filter((row) => row.allowed),
      }));
      const serverRows = visibleServers.map((server) => ({
        serverId: server.id,
        serverName: server.name,
        nodeId: server.nodeId,
        permissions: SERVER_PERMISSIONS.map((permission) => ({
          permission,
          allowed: canServer(targetPrincipal, permission, server),
          sources: serverAccessSources(targetPrincipal.user, permission, server),
        })).filter((row) => row.allowed),
      }));
      return reply.send(serialize({
        success: true,
        data: {
          userId: targetUserId,
          superuser: targetPrincipal.user.superuser && (
            targetPrincipal.key === null ||
            targetPrincipal.key.allPermissions ||
            targetPrincipal.key.compiled.superuser
          ),
          panel,
          nodes: nodeRows,
          servers: serverRows,
          directAccess: personalRole?.grants ?? [],
          migratedFrom: personalRole?.migratedFrom ?? [],
          inventoryLimited: targetUserId !== request.user.userId && !editor.user.superuser,
        },
      }));
    } catch (error) {
      if (respondGuard(reply, error)) return reply;
      throw error;
    }
  }

  app.get('/effective-access', { onRequest: [authenticate], config: { keyScopeExemptReason: 'handler authorizes with the target-aware request principal and API-key ceiling' } }, async (request, reply) => {
    return effectiveAccess(request, reply, request.user.userId);
  });

  app.get('/users/:userId/effective-access', { onRequest: [authenticate], config: { keyScopeExemptReason: 'handler authorizes with the target-aware request principal and API-key ceiling' } }, async (request, reply) => {
    const { userId } = request.params as { userId: string };
    return effectiveAccess(request, reply, userId);
  });
}
