/**
 * Catalyst - Role Management API Routes
 *
 * Endpoints for managing roles and their permissions.
 * All routes require appropriate permissions.
 */

import { prisma } from '../db.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { createAuditLog } from '../middleware/audit.js';
import { captureSystemError } from '../services/error-logger.js';
import { syncUserAdminRoleColumn } from '../auth.js';
import {
  hasGrant,
  getUserPermissions,
  PERMISSION_PRESETS,
  flushRbacCaches,
  invalidateAdminUserCache,
  invalidateNodeAccessCache,
} from '../lib/permissions.js';
import {
  hasPermission,
  invalidateUserPermissions,
  flushPermissionsCache,
  resolveUserPermissionsLive,
  ALL_SERVER_PERMISSIONS,
  PERMISSION_CATEGORIES,
} from '../lib/permissions-catalog.js';
import { apiError } from '../lib/http-error.js';
import { ErrorCodes } from '../shared-types.js';
import {
  buildPluginPermissionCategory,
  type PluginPermissionSource,
} from '../plugins/custom-permissions.js';

/**
 * Hierarchy guards (TARGET §2.14): a role holding any of these is
 * admin-equivalent — editing it, or removing it from a user, requires '*'.
 * admin.read included: a read-admin account still exposes the whole panel.
 */
const ADMIN_EQUIVALENT_PERMS = ['*', 'admin.write', 'admin.read'];

/** Permission changes must end open SFTP sessions for affected role members. */
async function revokeSftpForRoleMembers(roleId: string): Promise<void> {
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

async function revokeSftpForUser(userId: string): Promise<void> {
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
function assertCanAffectAdminRole(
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
async function anotherAdminTierRemains(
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
function flushAllPermissionCaches(): void {
  flushPermissionsCache();
  flushRbacCaches();
}

/**
 * F27: user-targeted global push so the affected user's clients refresh
 * their effective permissions. A global push carrying `userId` is delivered
 * only to that user's own subscribers (same pattern as the owner-visible
 * alert event in services/alert-service.ts). Best-effort.
 */
function emitPermissionsUpdated(app: FastifyInstance, userId: string): void {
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
async function emitRoleMembersPermissionsUpdated(app: FastifyInstance, roleId: string): Promise<void> {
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
async function freshEditorPermissions(userId: string, fallback: string[]): Promise<string[]> {
  try {
    return await resolveUserPermissionsLive(userId);
  } catch {
    return fallback;
  }
}

/** Shape of the role wizard's scoped-access step (server/node grants). */
interface RoleScopePayload {
  mode: 'none' | 'nodes' | 'servers';
  nodeIds?: string[]; // node ids; "*" = all nodes (stored as nodeId null)
  serverIds?: string[];
  permissions?: string[]; // subset of ALL_SERVER_PERMISSIONS
}

type ScopeDbClient = Pick<typeof prisma, 'roleServerGrant' | 'roleNodeGrant'>;

interface PreparedRoleScope {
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
async function prepareRoleScope(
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
async function writePreparedRoleScope(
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
function respondScopeError(reply: FastifyReply, err: unknown): boolean {
  const e = err as { statusCode?: number; message?: string };
  if (e?.statusCode) {
    const code = e.statusCode === 403 ? ErrorCodes.PERMISSION_DENIED : ErrorCodes.VALIDATION_ERROR;
    apiError(reply, e.statusCode, code, e.message as string);
    return true;
  }
  return false;
}
import { serialize } from '../utils/serialize.js';

/**
 * @param options.pluginLoader Live plugin registry. Supplied so the permission
 *   catalog can also offer the permissions installed plugins expose — a
 *   plugin's own UI is gated on them, and nothing else lists them. Optional:
 *   Fastify passes its own register options here when the plugin is registered
 *   as `app.register(roleRoutes, { prefix })`.
 */
export async function roleRoutes(
  app: FastifyInstance,
  options?: { pluginLoader?: PluginPermissionSource },
) {
  const pluginLoader = options?.pluginLoader;
  const authenticate = (app as any).authenticate;

  // Request-based permission gate (Phase 3 key-scope swap): reads
  // request.user.permissions — the API key's own scope for key auth, the
  // role-resolved set for sessions — instead of re-resolving the owner's
  // DB permissions. Escalation guards below intentionally stay on live DB
  // resolution (freshEditorPermissions).
  const checkPermission = (
    request: FastifyRequest,
    permission: string,
    reply: FastifyReply
  ): boolean => {
    if (!hasPermission(request, permission)) {
      apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions');
      return false;
    }
    return true;
  };

  // GET /api/roles - List all roles
  app.get(
    '/',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!checkPermission(request, 'role.read', reply)) return reply;

      const roles = await prisma.role.findMany({
        orderBy: { name: 'asc' },
        include: {
          _count: {
            select: { users: true, serverGrants: true, nodeGrants: true },
          },
        },
      });

      return reply.send({
        success: true,
        data: roles.map((role) => ({
          id: role.id,
          name: role.name,
          description: role.description,
          permissions: role.permissions,
          userCount: role._count.users,
          serverGrantCount: role._count.serverGrants,
          nodeGrantCount: role._count.nodeGrants,
          createdAt: role.createdAt,
          updatedAt: role.updatedAt,
        })),
      });
    }
  );

  // GET /api/roles/:roleId - Get role details
  app.get(
    '/:roleId',
    { onRequest: [authenticate], schema: { summary: 'Get role details', description: 'Get role details with optional relation pagination.', tags: ['Roles'], params: { type: 'object', required: ['roleId'], properties: { roleId: { type: 'string' } } }, querystring: { type: 'object', properties: { relationPage: { type: 'integer', minimum: 1, maximum: 100000 }, relationLimit: { type: 'integer', minimum: 1, maximum: 100 } } }, response: { 200: { type: 'object', additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!checkPermission(request, 'role.read', reply)) return reply;

      const { roleId } = request.params as { roleId: string };
      const query = request.query as { relationPage?: number; relationLimit?: number };
      const paginatedRelations = query.relationPage !== undefined || query.relationLimit !== undefined;
      const relationPage = Math.max(1, Math.floor(Number(query.relationPage ?? 1)) || 1);
      const relationLimit = Math.min(100, Math.max(1, Math.floor(Number(query.relationLimit ?? 50)) || 50));

      const role = await prisma.role.findUnique({
        where: { id: roleId },
        include: {
          _count: {
            select: { users: true, serverGrants: true, nodeGrants: true },
          },
          users: {
            select: {
              id: true,
              email: true,
              username: true,
            },
            orderBy: { username: 'asc' },
            ...(paginatedRelations ? { skip: (relationPage - 1) * relationLimit, take: relationLimit } : {}),
          },
          serverGrants: {
            select: {
              serverId: true,
              permissions: true,
              server: { select: { name: true, node: { select: { name: true } } } },
            },
            ...(paginatedRelations ? { skip: (relationPage - 1) * relationLimit, take: relationLimit } : {}),
          },
          nodeGrants: {
            select: {
              nodeId: true,
              permissions: true,
              node: { select: { name: true } },
            },
            ...(paginatedRelations ? { skip: (relationPage - 1) * relationLimit, take: relationLimit } : {}),
          },
        },
      });

      if (!role) {
        return apiError(reply, 404, ErrorCodes.ROLE_NOT_FOUND, 'Role not found');
      }

      // Keep the wizard's scope complete even when the display relations are
      // explicitly paginated. These lean queries avoid loading related server
      // and node objects while preserving the existing scope contract.
      const scopeRelations: [
        Array<{ serverId: string; permissions: string[] }>,
        Array<{ nodeId: string | null; permissions: string[] }>,
      ] = paginatedRelations
        ? await Promise.all([
            prisma.roleServerGrant.findMany({ where: { roleId }, select: { serverId: true, permissions: true } }),
            prisma.roleNodeGrant.findMany({ where: { roleId }, select: { nodeId: true, permissions: true } }),
          ])
        : [role.serverGrants, role.nodeGrants];
      const [scopeServerGrants, scopeNodeGrants] = scopeRelations;

      // Derive the wizard scope shape from the stored grants (single mode).
      const scopePermissions = [
        ...new Set(
          [...scopeServerGrants, ...scopeNodeGrants].flatMap((g) => g.permissions)
        ),
      ];
      const scope =
        scopeServerGrants.length > 0
          ? {
              mode: 'servers' as const,
              serverIds: scopeServerGrants.map((g) => g.serverId),
              permissions: scopePermissions,
            }
          : scopeNodeGrants.length > 0
            ? {
                mode: 'nodes' as const,
                nodeIds: scopeNodeGrants.map((g) => g.nodeId ?? '*'),
                permissions: scopePermissions,
              }
            : { mode: 'none' as const, permissions: [] };

      return reply.send(serialize({
        success: true,
        data: {
          id: role.id,
          name: role.name,
          description: role.description,
          permissions: role.permissions,
          userCount: role._count.users,
          users: role.users,
          scope,
          serverGrants: role.serverGrants,
          nodeGrants: role.nodeGrants,
          ...(paginatedRelations
            ? {
                relationPagination: {
                  page: relationPage,
                  limit: relationLimit,
                  users: { total: role._count.users, totalPages: Math.ceil(role._count.users / relationLimit) },
                  serverGrants: { total: role._count.serverGrants, totalPages: Math.ceil(role._count.serverGrants / relationLimit) },
                  nodeGrants: { total: role._count.nodeGrants, totalPages: Math.ceil(role._count.nodeGrants / relationLimit) },
                },
              }
            : {}),
          createdAt: role.createdAt,
          updatedAt: role.updatedAt,
        },
      }));
    }
  );

  // POST /api/roles - Create role
  app.post(
    '/',
    { onRequest: [authenticate], schema: { summary: 'Create a role', description: 'Create a role with permissions and optional scope.', tags: ['Roles'], response: { 201: { type: 'object', additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user.userId;

      if (!checkPermission(request, 'role.create', reply)) return reply;

      const { name, description, permissions } = request.body as {
        name: string;
        description?: string;
        permissions: string[];
      };

      if (!name || name.trim().length === 0) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Role name is required');
      }

      if (!Array.isArray(permissions)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Permissions must be an array');
      }

      // Validate user can grant these permissions (prevent privilege
      // escalation). Freshly resolved perms + hasGrant semantics: an
      // admin.write-only editor can grant any concrete permission and
      // legacy alias holders can grant the split values; '*' still needs '*'.
      const userPerms: string[] = await freshEditorPermissions(userId, request.user?.permissions ?? []);
      const cantGrant = permissions.filter(
        (p) => !hasGrant(userPerms, p),
      );
      if (cantGrant.length > 0) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, `Cannot grant permissions you don't have: ${cantGrant.join(', ')}`, {
          params: { permissions: cantGrant.join(', ') },
        });
      }

      // Check for duplicate name
      const existing = await prisma.role.findFirst({
        where: { name: { equals: name.trim(), mode: 'insensitive' } },
      });

      if (existing) {
        return apiError(reply, 409, ErrorCodes.ROLE_NAME_TAKEN, 'Role with this name already exists');
      }

      // Scoped access (role wizard step 3) — optional on create. Validate it
      // before creating the role so a rejected scope never leaves a row behind.
      const scope = (request.body as { scope?: RoleScopePayload }).scope;
      let preparedScope: PreparedRoleScope | null = null;
      if (scope) {
        try {
          preparedScope = await prepareRoleScope(scope, userPerms);
        } catch (err) {
          if (respondScopeError(reply, err)) return reply;
          throw err;
        }
      }

      const role = await prisma.$transaction(async (tx) => {
        const created = await tx.role.create({
          data: {
            name: name.trim(),
            description: description?.trim() || null,
            permissions,
          },
        });
        if (preparedScope) {
          await writePreparedRoleScope(tx, created.id, preparedScope);
        }
        return created;
      }, { maxWait: 10_000, timeout: 60_000 });

      await createAuditLog(userId, {
        request,
        action: 'role.create',
        resource: 'role',
        resourceId: role.id,
        details: {
          name: role.name,
          permissions,
          scope: scope ? { mode: scope.mode } : undefined,
        },
      });

      // Scoped grants change what members can do — flush caches
      if (scope) {
        flushAllPermissionCaches();
      }

      reply.status(201).send(serialize({
        success: true,
        data: role,
      }));

      // Broadcast role_created event
      const wsGatewayRoleCreated = (app as any).wsGateway;
      if (wsGatewayRoleCreated?.pushToAdminSubscribers) {
        wsGatewayRoleCreated.pushToAdminSubscribers('role_created', {
          type: 'role_created',
          roleId: role.id,
          roleName: role.name,
          createdBy: userId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );
  app.put(
    '/:roleId',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user.userId;

      if (!checkPermission(request, 'role.update', reply)) return reply;

      const { roleId } = request.params as { roleId: string };
      const { name, description, permissions, scope } = request.body as {
        name?: string;
        description?: string;
        permissions?: string[];
        scope?: RoleScopePayload;
      };

      const role = await prisma.role.findUnique({
        where: { id: roleId },
      });

      if (!role) {
        return apiError(reply, 404, ErrorCodes.ROLE_NOT_FOUND, 'Role not found');
      }

      // Hierarchy guard (TARGET §2.14): editing an admin-equivalent role
      // (any role holding '*', admin.write or admin.read) requires '*'.
      if (!assertCanAffectAdminRole(role, request.user?.permissions ?? [])) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions to modify an admin-equivalent role');
      }

      // Prevent self-modification: users cannot update a role they are assigned to
      const selfAssigned = await prisma.user.findFirst({
        where: { id: userId, roles: { some: { id: roleId } } },
      });
      if (selfAssigned) {
        return apiError(reply, 403, ErrorCodes.ADMIN_SELF_MODIFICATION, 'Cannot modify a role you are assigned to');
      }

      // Check for duplicate name
      if (name && name.trim() !== role.name) {
        const existing = await prisma.role.findFirst({
          where: {
            name: { equals: name.trim(), mode: 'insensitive' },
            id: { not: roleId },
          },
        });

        if (existing) {
          return apiError(reply, 409, ErrorCodes.ROLE_NAME_TAKEN, 'Role with this name already exists');
        }
      }

      const updateData: any = {};
      if (name !== undefined) updateData.name = name.trim();
      if (description !== undefined) updateData.description = description?.trim() || null;
      if (permissions !== undefined) {
        if (!Array.isArray(permissions)) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Permissions must be an array');
        }

        // Validate user can grant these permissions (prevent privilege
        // escalation). Freshly resolved perms + hasGrant semantics — an
        // admin.write-only editor can grant any concrete permission;
        // '*' still needs '*'.
        const userPerms: string[] = await freshEditorPermissions(userId, request.user?.permissions ?? []);
        const cantGrant = permissions.filter(
          (p) => !hasGrant(userPerms, p),
        );
        if (cantGrant.length > 0) {
          return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, `Cannot grant permissions you don't have: ${cantGrant.join(', ')}`, {
            params: { permissions: cantGrant.join(', ') },
          });
        }

        updateData.permissions = permissions;
      }

      // Validate the scoped-access payload BEFORE any write. A rejected scope
      // must leave both the role row and its existing grants untouched.
      let preparedScope: PreparedRoleScope | null = null;
      if (scope !== undefined) {
        try {
          const editorPerms: string[] = await freshEditorPermissions(userId, request.user?.permissions ?? []);
          preparedScope = await prepareRoleScope(scope, editorPerms);
        } catch (err) {
          if (respondScopeError(reply, err)) return reply;
          throw err;
        }
      }

      const updated = await prisma.$transaction(async (tx) => {
        const next = await tx.role.update({
          where: { id: roleId },
          data: updateData,
        });
        if (preparedScope) {
          await writePreparedRoleScope(tx, roleId, preparedScope);
        }
        return next;
      }, { maxWait: 10_000, timeout: 60_000 });

      // Scoped access replace-all (role wizard step 3)
      const scopeChanged = preparedScope !== null;

      // Role permission changes affect all assigned users — flush cache
      if (permissions !== undefined || scopeChanged) {
        flushAllPermissionCaches();
        void emitRoleMembersPermissionsUpdated(app, roleId);
        await revokeSftpForRoleMembers(roleId);
      }

      await createAuditLog(userId, {
        request,
        action: 'role.update',
        resource: 'role',
        resourceId: roleId,
        details: {
          name: role.name,
          changes: updateData,
          scope: scopeChanged && scope ? { mode: scope.mode } : undefined,
        },
      });

      reply.send(serialize({
        success: true,
        data: updated,
      }));

      // Broadcast role_updated event
      const wsGatewayRoleUpdated = (app as any).wsGateway;
      if (wsGatewayRoleUpdated?.pushToAdminSubscribers) {
        wsGatewayRoleUpdated.pushToAdminSubscribers('role_updated', {
          type: 'role_updated',
          roleId: updated.id,
          roleName: updated.name,
          updatedBy: userId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );
  app.delete(
    '/:roleId',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user.userId;

      if (!checkPermission(request, 'role.delete', reply)) return reply;

      const { roleId } = request.params as { roleId: string };

      const role = await prisma.role.findUnique({
        where: { id: roleId },
        include: {
          _count: {
            select: { users: true },
          },
        },
      });

      if (!role) {
        return apiError(reply, 404, ErrorCodes.ROLE_NOT_FOUND, 'Role not found');
      }

      if (role._count.users > 0) {
        return apiError(reply, 409, ErrorCodes.ROLE_IN_USE, 'Cannot delete role with assigned users', {
          params: { userCount: role._count.users },
        });
      }

      // F27: capture members before the delete (the guard above rejects
      // assigned roles, so normally none; this stays correct under races).
      const memberIds = await prisma.user
        .findMany({ where: { roles: { some: { id: roleId } } }, select: { id: true } })
        .catch(() => [] as { id: string }[]);

      await prisma.role.delete({
        where: { id: roleId },
      });

      // Grants cascade with the role; members may lose scoped access
      flushAllPermissionCaches();
      for (const member of memberIds) {
        emitPermissionsUpdated(app, member.id);
        await revokeSftpForUser(member.id);
      }

      await createAuditLog(userId, {
        request,
        action: 'role.delete',
        resource: 'role',
        resourceId: roleId,
        details: { name: role.name },
      });

      reply.send({ success: true });

      // Broadcast role_deleted event
      const wsGatewayRoleDeleted = (app as any).wsGateway;
      if (wsGatewayRoleDeleted?.pushToAdminSubscribers) {
        wsGatewayRoleDeleted.pushToAdminSubscribers('role_deleted', {
          type: 'role_deleted',
          roleId,
          roleName: role.name,
          deletedBy: userId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );
  app.post(
    '/:roleId/permissions',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user.userId;

      if (!checkPermission(request, 'role.update', reply)) return reply;

      const { roleId } = request.params as { roleId: string };
      const { permission } = request.body as { permission: string };

      if (!permission || typeof permission !== 'string') {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Permission is required');
      }

      // Validate user can grant this permission (prevent privilege
      // escalation). Freshly resolved perms + hasGrant semantics.
      const userPerms: string[] = await freshEditorPermissions(userId, request.user?.permissions ?? []);
      if (!hasGrant(userPerms, permission)) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, `Cannot grant permission you don't have: ${permission}`, {
          params: { permission },
        });
      }

      const role = await prisma.role.findUnique({
        where: { id: roleId },
      });

      if (!role) {
        return apiError(reply, 404, ErrorCodes.ROLE_NOT_FOUND, 'Role not found');
      }

      // Hierarchy guard (TARGET §2.14): adding permissions to an
      // admin-equivalent role requires '*'.
      if (!assertCanAffectAdminRole(role, request.user?.permissions ?? [])) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions to modify an admin-equivalent role');
      }

      // Prevent self-modification: users cannot add permissions to a role they are assigned to
      const selfAssigned = await prisma.user.findFirst({
        where: { id: userId, roles: { some: { id: roleId } } },
      });
      if (selfAssigned) {
        return apiError(reply, 403, ErrorCodes.ADMIN_SELF_MODIFICATION, 'Cannot modify a role you are assigned to');
      }

      if (role.permissions.includes(permission)) {
        return apiError(reply, 409, ErrorCodes.ROLE_PERMISSION_EXISTS, 'Role already has this permission');
      }

      const updated = await prisma.role.update({
        where: { id: roleId },
        data: {
          permissions: [...role.permissions, permission],
        },
      });

      // Permission set changed for all users with this role
      flushAllPermissionCaches();
      void emitRoleMembersPermissionsUpdated(app, roleId);
      await revokeSftpForRoleMembers(roleId);

      await createAuditLog(userId, {
        request,
        action: 'role.permission.add',
        resource: 'role',
        resourceId: roleId,
        details: { name: role.name, permission },
      });

      reply.send(serialize({
        success: true,
        data: updated,
      }));

      // Broadcast role_updated event (permission added)
      const wsGatewayPermAdded = (app as any).wsGateway;
      if (wsGatewayPermAdded?.pushToAdminSubscribers) {
        wsGatewayPermAdded.pushToAdminSubscribers('role_updated', {
          type: 'role_updated',
          roleId,
          roleName: updated.name,
          updatedBy: userId,
          change: 'permission_added',
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );

  // DELETE /api/roles/:roleId/permissions/:permission - Remove permission from role
  // We need to encode the permission in the URL path
  app.delete(
    '/:roleId/permissions/*',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user.userId;

      if (!checkPermission(request, 'role.update', reply)) return reply;

      const { roleId } = request.params as { roleId: string };
      // Get the wildcard param which contains our permission
      const permission = (request.params as any)['*'];

      if (!permission) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Permission is required');
      }

      const role = await prisma.role.findUnique({
        where: { id: roleId },
      });

      if (!role) {
        return apiError(reply, 404, ErrorCodes.ROLE_NOT_FOUND, 'Role not found');
      }

      // Hierarchy guard (TARGET §2.14): removing a permission from an
      // admin-equivalent role requires '*'.
      if (!assertCanAffectAdminRole(role, request.user?.permissions ?? [])) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions to modify an admin-equivalent role');
      }

      // Prevent self-modification: users cannot remove permissions from a role they are assigned to
      const selfAssigned = await prisma.user.findFirst({
        where: { id: userId, roles: { some: { id: roleId } } },
      });
      if (selfAssigned) {
        return apiError(reply, 403, ErrorCodes.ADMIN_SELF_MODIFICATION, 'Cannot modify a role you are assigned to');
      }

      if (!role.permissions.includes(permission)) {
        return apiError(reply, 404, ErrorCodes.ROLE_PERMISSION_NOT_FOUND, 'Role does not have this permission');
      }

      // Last-admin guard: stripping '*' or 'admin.write' from the last
      // admin-capable role that still has members would lock the panel.
      if ((permission === '*' || permission === 'admin.write') && role.permissions.includes(permission)) {
        const remaining = role.permissions.filter((p) => p !== permission);
        const roleStillAdminCapable = remaining.includes('*') || remaining.includes('admin.write');
        if (!roleStillAdminCapable) {
          const otherAdminCapableRoles = await prisma.role.count({
            where: {
              id: { not: roleId },
              permissions: { hasSome: ['*', 'admin.write'] },
            },
          });
          const memberCount = await prisma.user.count({
            where: { roles: { some: { id: roleId } } },
          });
          if (otherAdminCapableRoles === 0 && memberCount > 0) {
            return apiError(reply, 409, ErrorCodes.ADMIN_LAST_ADMIN, 'Cannot remove the last admin-capable permission from the last admin role');
          }
        }
      }

      const updated = await prisma.role.update({
        where: { id: roleId },
        data: {
          permissions: role.permissions.filter((p) => p !== permission),
        },
      });

      flushAllPermissionCaches();
      void emitRoleMembersPermissionsUpdated(app, roleId);
      await revokeSftpForRoleMembers(roleId);

      await createAuditLog(userId, {
        request,
        action: 'role.permission.remove',
        resource: 'role',
        resourceId: roleId,
        details: { name: role.name, permission },
      });

      reply.send(serialize({
        success: true,
        data: updated,
      }));

      // Broadcast role_updated event (permission removed)
      const wsGatewayPermRemoved = (app as any).wsGateway;
      if (wsGatewayPermRemoved?.pushToAdminSubscribers) {
        wsGatewayPermRemoved.pushToAdminSubscribers('role_updated', {
          type: 'role_updated',
          roleId,
          roleName: updated.name,
          updatedBy: userId,
          change: 'permission_removed',
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );

  // POST /api/roles/:roleId/users/:userId - Assign role to user
  app.post(
    '/:roleId/users/:userId',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const currentUserId = request.user.userId;

      if (!checkPermission(request, 'user.set_roles', reply)) return reply;

      const { roleId, userId } = request.params as { roleId: string; userId: string };

      const [role, user] = await Promise.all([
        prisma.role.findUnique({ where: { id: roleId } }),
        prisma.user.findUnique({ where: { id: userId } }),
      ]);

      if (!role) {
        return apiError(reply, 404, ErrorCodes.ROLE_NOT_FOUND, 'Role not found');
      }

      if (!user) {
        return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');
      }

      // Prevent self-assignment: users cannot assign roles to themselves
      if (userId === currentUserId) {
        return apiError(reply, 403, ErrorCodes.ADMIN_SELF_MODIFICATION, 'Cannot assign roles to yourself');
      }

      // Validate current user has all permissions in the target role
      // This prevents privilege escalation via role assignment.
      // Freshly resolved perms + hasGrant semantics — an admin.write-only
      // assigner can assign roles holding concrete permissions.
      const currentUserPerms: string[] = await freshEditorPermissions(currentUserId, request.user?.permissions ?? []);
      const hasWildcard = currentUserPerms.includes('*');
      if (!hasWildcard && role.permissions.length > 0) {
        const cantGrant = role.permissions.filter(
          (p) => !hasGrant(currentUserPerms, p),
        );
        if (cantGrant.length > 0) {
          return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, `Cannot assign role with permissions you don't have: ${cantGrant.join(', ')}`, {
            params: { permissions: cantGrant.join(', ') },
          });
        }
      }

      // SECURITY: role scopes carry their own permissions (RoleServerGrant /
      // RoleNodeGrant) that the global-permission check above never sees.
      // A functionary holding only user.set_roles could otherwise assign a
      // scoped role granting file.write/backup.restore on servers or nodes
      // they do not manage. Require the assigner to hold every scoped
      // permission too (wildcard still bypasses).
      if (!hasWildcard) {
        const scopedGrants = await prisma.roleServerGrant.findMany({
          where: { roleId },
          select: { permissions: true },
        });
        const scopedNodeGrants = await prisma.roleNodeGrant.findMany({
          where: { roleId },
          select: { permissions: true },
        });
        const scopedPerms = [
          ...new Set(
            [...scopedGrants, ...scopedNodeGrants].flatMap((g) => g.permissions),
          ),
        ];
        const cantGrantScoped = scopedPerms.filter(
          (p) => !hasGrant(currentUserPerms, p),
        );
        if (cantGrantScoped.length > 0) {
          return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, `Cannot assign role with scoped permissions you don't have: ${cantGrantScoped.join(', ')}`, {
            params: { permissions: cantGrantScoped.join(', ') },
          });
        }
      }

      // Check if user already has this role
      const existingRole = await prisma.user.findFirst({
        where: {
          id: userId,
          roles: { some: { id: roleId } },
        },
      });

      if (existingRole) {
        return apiError(reply, 409, ErrorCodes.ROLE_ALREADY_ASSIGNED, 'User already has this role');
      }

      await prisma.user.update({
        where: { id: userId },
        data: {
          roles: { connect: { id: roleId } },
        },
      });

      invalidateUserPermissions(userId);
      invalidateAdminUserCache(userId);
      invalidateNodeAccessCache(userId);
      emitPermissionsUpdated(app, userId);
      await revokeSftpForUser(userId);
      // Keep the derived better-auth User.role column in sync (TARGET §2.10b).
      await syncUserAdminRoleColumn(userId);

      await createAuditLog(currentUserId, {
        request,
        action: 'user.role.assign',
        resource: 'user',
        resourceId: userId,
        details: { roleId, roleName: role.name },
      });

      reply.send({ success: true });

      // Broadcast user_updated event (role assigned)
      const wsGatewayRoleAssign = (app as any).wsGateway;
      if (wsGatewayRoleAssign?.pushToAdminSubscribers) {
        wsGatewayRoleAssign.pushToAdminSubscribers('user_updated', {
          type: 'user_updated',
          userId,
          updatedBy: currentUserId,
          change: 'role_assigned',
          roleId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );

  // DELETE /api/roles/:roleId/users/:userId - Remove role from user
  app.delete(
    '/:roleId/users/:userId',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const currentUserId = request.user.userId;

      if (!checkPermission(request, 'user.set_roles', reply)) return reply;

      const { roleId, userId } = request.params as { roleId: string; userId: string };

      const role = await prisma.role.findUnique({ where: { id: roleId } });

      if (!role) {
        return apiError(reply, 404, ErrorCodes.ROLE_NOT_FOUND, 'Role not found');
      }

      // Check if user has this role
      const userWithRole = await prisma.user.findFirst({
        where: {
          id: userId,
          roles: { some: { id: roleId } },
        },
      });

      if (!userWithRole) {
        return apiError(reply, 404, ErrorCodes.ROLE_NOT_ASSIGNED, 'User does not have this role');
      }

      // Prevent self-removal: users cannot remove roles from themselves
      if (userId === currentUserId) {
        return apiError(reply, 403, ErrorCodes.ADMIN_SELF_MODIFICATION, 'Cannot remove roles from yourself');
      }

      // Hierarchy guard (TARGET §2.14, mirrors admin.ts PUT /users demotion
      // guard): removing an admin-equivalent role from a user requires '*'.
      if (!assertCanAffectAdminRole(role, request.user?.permissions ?? [])) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions to remove an admin-equivalent role');
      }

      // Last-admin guard (mirrors admin.ts:951-970): removing the last
      // admin-tier role from the last admin-tier user locks the panel.
      const roleIsAdminTier = role.permissions.includes('*') || role.permissions.includes('admin.write');
      if (roleIsAdminTier && !(await anotherAdminTierRemains(roleId, userId))) {
        return apiError(reply, 409, ErrorCodes.ADMIN_LAST_ADMIN, 'Cannot remove the last administrator');
      }

      await prisma.user.update({
        where: { id: userId },
        data: {
          roles: { disconnect: { id: roleId } },
        },
      });

      invalidateUserPermissions(userId);
      invalidateAdminUserCache(userId);
      invalidateNodeAccessCache(userId);
      emitPermissionsUpdated(app, userId);
      await revokeSftpForUser(userId);
      // Keep the derived better-auth User.role column in sync (TARGET §2.10b).
      await syncUserAdminRoleColumn(userId);

      await createAuditLog(currentUserId, {
        request,
        action: 'user.role.remove',
        resource: 'user',
        resourceId: userId,
        details: { roleId, roleName: role.name },
      });

      reply.send({ success: true });

      // Broadcast user_updated event (role removed)
      const wsGatewayRoleRemove = (app as any).wsGateway;
      if (wsGatewayRoleRemove?.pushToAdminSubscribers) {
        wsGatewayRoleRemove.pushToAdminSubscribers('user_updated', {
          type: 'user_updated',
          userId,
          updatedBy: currentUserId,
          change: 'role_removed',
          roleId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );

  // GET /api/users/:userId/roles - Get user roles
  app.get(
    '/users/:userId/roles',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!checkPermission(request, 'user.read', reply)) return reply;

      const { userId } = request.params as { userId: string };

      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          email: true,
          username: true,
          roles: {
            select: {
              id: true,
              name: true,
              description: true,
              permissions: true,
            },
          },
        },
      });

      if (!user) {
        return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');
      }

      // Also return aggregated permissions from all roles
      const permissions = await getUserPermissions(prisma, userId);

      return reply.send(serialize({
        success: true,
        data: {
          user: {
            id: user.id,
            email: user.email,
            username: user.username,
          },
          roles: user.roles,
          permissions: Array.from(permissions),
        },
      }));
    }
  );

  // GET /api/roles/permissions-catalog - Serve the canonical permission
  // catalog to the role editor (frontend dependency, TARGET §3). Any
  // role read/create/update holder (hasGrant) — admin bits included.
  app.get(
    '/permissions-catalog',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const perms: string[] = request.user?.permissions ?? [];
      const allowed = ['role.read', 'role.create', 'role.update'].some((p) =>
        hasGrant(perms, p)
      );
      if (!allowed) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions');
      }

      // Built-in categories first, then one extra category for the custom
      // tokens enabled plugins declare — otherwise they are unassignable.
      const pluginCategory = buildPluginPermissionCategory(pluginLoader);

      return reply.send({
        success: true,
        data: pluginCategory ? [...PERMISSION_CATEGORIES, pluginCategory] : PERMISSION_CATEGORIES,
      });
    }
  );

  // GET /api/roles/presets - Get available role presets
  app.get(
    '/presets',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!checkPermission(request, 'role.read', reply)) return reply;

      return reply.send({
        success: true,
        data: Object.entries(PERMISSION_PRESETS).map(([key, preset]) => ({
          key,
          ...preset,
        })),
      });
    }
  );

  // GET /api/roles/:roleId/nodes - Get nodes assigned to a role
  app.get(
    '/:roleId/nodes',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!checkPermission(request, 'node.read', reply)) return reply;

      const { roleId } = request.params as { roleId: string };

      const role = await prisma.role.findUnique({
        where: { id: roleId },
      });

      if (!role) {
        return apiError(reply, 404, ErrorCodes.ROLE_NOT_FOUND, 'Role not found');
      }

      // Check for wildcard assignment first
      const wildcardAssignment = await prisma.nodeAssignment.findFirst({
        where: {
          roleId,
          nodeId: null,
          OR: [
            { expiresAt: null },
            { expiresAt: { gt: new Date() } },
          ],
        },
      });

      // If wildcard exists, return all nodes with wildcard indicator
      if (wildcardAssignment) {
        const allNodes = await prisma.node.findMany({
          select: {
            id: true,
            name: true,
            description: true,
            isOnline: true,
            location: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        });

        const nodes = allNodes.map((node) => ({
          ...node,
          assignmentId: wildcardAssignment.id,
          assignedAt: wildcardAssignment.assignedAt,
          expiresAt: wildcardAssignment.expiresAt,
          isWildcard: true,
        }));

        return reply.send(serialize({
          success: true,
          data: nodes,
          hasWildcard: true,
          wildcardAssignmentId: wildcardAssignment.id,
        }));
      }

      // Get all nodes assigned to this role (specific nodes)
      const assignments = await prisma.nodeAssignment.findMany({
        where: {
          roleId,
          nodeId: { not: null },
          OR: [
            { expiresAt: null },
            { expiresAt: { gt: new Date() } },
          ],
        },
        include: {
          node: {
            select: {
              id: true,
              name: true,
              description: true,
              isOnline: true,
              location: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          },
        },
      });

      const nodes = assignments.map((a) => ({
        ...a.node,
        assignmentId: a.id,
        assignedAt: a.assignedAt,
        expiresAt: a.expiresAt,
      }));

      return reply.send(serialize({
        success: true,
        data: nodes,
        hasWildcard: false,
      }));
    }
  );

  // GET /api/users/:userId/nodes - Get nodes accessible to a user
  app.get(
    '/users/:userId/nodes',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const currentUserId = request.user.userId;

      // Users can view their own accessible nodes
      if (currentUserId !== (request.params as any).userId) {
        if (!checkPermission(request, 'node.read', reply)) return reply;
      }

      const { userId } = request.params as { userId: string };

      const user = await prisma.user.findUnique({
        where: { id: userId },
      });

      if (!user) {
        return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');
      }

      // Get user's roles
      const userRoleIds = (await prisma.role.findMany({
        where: {
          users: {
            some: { id: userId },
          },
        },
        select: { id: true },
      })).map((r) => r.id);

      // Check for wildcard assignment (direct or role-based)
      const directWildcard = await prisma.nodeAssignment.findFirst({
        where: {
          userId,
          nodeId: null,
          OR: [
            { expiresAt: null },
            { expiresAt: { gt: new Date() } },
          ],
        },
      });

      const roleWildcard = await prisma.nodeAssignment.findFirst({
        where: {
          roleId: { in: userRoleIds },
          nodeId: null,
          OR: [
            { expiresAt: null },
            { expiresAt: { gt: new Date() } },
          ],
        },
      });

      const wildcardAssignment = directWildcard || roleWildcard;

      // If wildcard exists, return all nodes
      if (wildcardAssignment) {
        // Get role name if wildcard is from a role
        let roleName: string | null = null;
        if (roleWildcard) {
          const role = await prisma.role.findUnique({
            where: { id: roleWildcard.roleId || '' },
            select: { name: true },
          });
          roleName = role?.name ?? null;
        }

        const allNodes = await prisma.node.findMany({
          omit: { secret: true },
          include: {
            location: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        });

        const nodesWithAssignments = allNodes.map((node) => ({
          ...node,
          assignments: [{
            id: wildcardAssignment.id,
            userId: wildcardAssignment.userId,
            roleId: wildcardAssignment.roleId,
            roleName: roleName,
            assignedBy: wildcardAssignment.assignedBy,
            assignedAt: wildcardAssignment.assignedAt,
            expiresAt: wildcardAssignment.expiresAt,
            source: wildcardAssignment.userId ? 'user' : 'role',
          }],
        }));

        return reply.send(serialize({
          success: true,
          data: nodesWithAssignments,
          hasWildcard: true,
          wildcardSource: wildcardAssignment.userId ? 'user' : 'role',
        }));
      }

      // Get all node assignments for this user (direct + role-based)
      const allAssignments = await prisma.nodeAssignment.findMany({
        where: {
          nodeId: { not: null },
          OR: [
            { expiresAt: null },
            { expiresAt: { gt: new Date() } },
          ],
        },
        include: {
          node: {
            select: {
              id: true,
              name: true,
              description: true,
              isOnline: true,
              location: {
                select: {
                  id: true,
                  name: true,
                },
              },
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

      // Filter assignments that apply to this user
      const applicableAssignments = allAssignments.filter((a) => {
        if (a.userId === userId) return true;
        if (a.roleId && userRoleIds.includes(a.roleId)) return true;
        return false;
      });

      // Get unique node details
      const nodeIds = [...new Set(applicableAssignments.map((a) => a.nodeId).filter(id => id !== null))];
      const nodes = await prisma.node.findMany({
        where: {
          id: { in: nodeIds },
        },
        omit: { secret: true },
        include: {
          location: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      });

      // Add assignment info to each node
      const nodesWithAssignments = nodes.map((node) => {
        const nodeAssignments = applicableAssignments
          .filter((a) => a.nodeId === node.id)
          .map((a) => ({
            id: a.id,
            userId: a.userId,
            roleId: a.roleId,
            roleName: a.role?.name || null,
            assignedBy: a.assignedBy,
            assignedAt: a.assignedAt,
            expiresAt: a.expiresAt,
            source: a.userId ? 'user' : 'role',
          }));
        return {
          ...node,
          assignments: nodeAssignments,
        };
      });

      return reply.send(serialize({
        success: true,
        data: nodesWithAssignments,
        hasWildcard: false,
      }));
    }
  );
}
