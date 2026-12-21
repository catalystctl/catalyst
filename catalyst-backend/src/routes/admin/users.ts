import { prisma } from '../../db.js';
import type { PrismaClient } from '../../generated/prisma/client.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { fromNodeHeaders } from 'better-auth/node';
import { auth, syncUserAdminRoleColumn } from '../../auth.js';
import { ErrorCodes } from '../../shared-types.js';
import { apiError } from '../../lib/http-error.js';
import { createAuditLog } from '../../middleware/audit.js';
import { revokeSftpTokensForUser } from '../../services/sftp-token-manager.js';
import { invalidateAdminUserCache, invalidateNodeAccessCache } from '../../lib/permissions.js';
import { invalidateUserPermissions } from '../../lib/permissions-catalog.js';
import { canPanel, canServer } from '../../lib/rbac/check.js';
import {
  assertCanChangeUserAccess,
  assertGrantChangesCovered,
  assertInvariantHoldersRemain,
  assertSuperuser,
  invariantHolderCounts,
  isProtectedRole,
  RbacGuardError,
  rbacGrantsOnly,
} from '../../lib/rbac/guards.js';
import { narrowAssignmentsForHolders } from '../../lib/rbac/assignment-narrowing.js';
import type { Principal } from '../../lib/rbac/types.js';
import { formatZodIssues, passwordSchema } from '../../lib/validation.js';
import { publishCacheInvalidate } from '../../lib/event-bus.js';
import { invalidateAgentApiKeyCache } from '../../lib/agent-auth.js';
import { withRegistrationBypass } from '../../lib/registration-gate.js';
import {
  buildGrantCoverageContext,
  loadLegacyRoleForGuard,
  resolveGuardPrincipal,
  respondRbacGuard,
  roleCoverageFootprint,
  type LegacyRoleGuardRow,
} from '../roles-shared.js';
import { runSerializableGrantRetry } from '../../lib/rbac/role-grants.js';
import { adminUsersCache, parsePagination, authorizeServerAccessGrant } from './shared.js';
import type { AdminDeps } from './shared.js';

async function loadAssignableRoles(
  roleIds: readonly string[],
  client: Pick<PrismaClient, 'role'> = prisma,
): Promise<LegacyRoleGuardRow[] | null> {
  const roles = await Promise.all(roleIds.map((roleId) => loadLegacyRoleForGuard(roleId, client)));
  return roles.some((role) => role === null) ? null : roles as LegacyRoleGuardRow[];
}

async function assertRoleReplacementCovered(
  editor: Principal,
  beforeRoles: readonly LegacyRoleGuardRow[],
  afterRoles: readonly LegacyRoleGuardRow[],
  client: PrismaClient = prisma,
): Promise<void> {
  // Adding or removing a protected role is superuser-only (S2).
  const beforeIds = new Set(beforeRoles.map((role) => role.id));
  const afterIds = new Set(afterRoles.map((role) => role.id));
  const changedRoles = [
    ...afterRoles.filter((role) => !beforeIds.has(role.id)),
    ...beforeRoles.filter((role) => !afterIds.has(role.id)),
  ];
  for (const role of changedRoles) {
    if (await isProtectedRole(client, role as unknown as Parameters<typeof isProtectedRole>[1])) {
      assertSuperuser(editor);
    }
  }
  const grantsMode = await rbacGrantsOnly(client);
  const before = (
    await Promise.all(beforeRoles.map((role) => roleCoverageFootprint(role, { grantsMode, client })))
  ).flat();
  const after = (
    await Promise.all(afterRoles.map((role) => roleCoverageFootprint(role, { grantsMode, client })))
  ).flat();
  assertGrantChangesCovered(editor, before, after, await buildGrantCoverageContext([...before, ...after], client));
}

export async function registerAdminUsersRoutes(app: FastifyInstance, deps: AdminDeps) {
  const { authenticate, checkPerm, canManageUsers, pushUserUpdated } = deps;

  const authorizeUserAction = async (
    request: FastifyRequest,
    reply: FastifyReply,
    userId: string,
    action: 'update' | 'delete' | 'ban' | 'unban' | 'set_roles',
  ): Promise<Principal | null> => {
    const editor = await resolveGuardPrincipal(request);
    const permission = action === 'set_roles'
      ? 'user.set_roles'
      : action === 'update'
        ? 'user.update'
        : action === 'delete'
          ? 'user.delete'
          : action === 'ban'
            ? 'user.ban'
            : 'user.unban';
    try {
      await assertCanChangeUserAccess(prisma, editor, userId, permission);
      return editor;
    } catch (error) {
      if (respondRbacGuard(reply, error)) return null;
      throw error;
    }
  };

  // Global counts are panel telemetry, not an inventory for every read holder.
  app.get(
    '/stats',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const principal = await resolveGuardPrincipal(request);
      if (!canPanel(principal, 'settings.read')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings read permission required');
      }

      // Get system statistics
      const [userCount, serverCount, nodeCount, activeServers] = await Promise.all([
        prisma.user.count(),
        prisma.server.count(),
        prisma.node.count(),
        prisma.server.count({ where: { status: 'running' } }),
      ]);

      return reply.send({
        users: userCount,
        servers: serverCount,
        nodes: nodeCount,
        activeServers,
      });
    }
  );

  // Get all users (requires user.read)
  app.get(
    '/users',
    { preHandler: authenticate, schema: { summary: 'List users', description: 'List users with page/limit pagination and optional search.', tags: ['Admin'], querystring: { type: 'object', properties: { page: { type: 'integer', minimum: 1, maximum: 100000, default: 1 }, limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 }, search: { type: 'string' } } }, response: { 200: { type: 'object', additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {

      if (!(canManageUsers(request, 'read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'User read permission required');
      }

      const { page = 1, limit = 20, search } = request.query as {
        page?: number;
        limit?: number;
        search?: string;
      };

      const searchQuery = typeof search === 'string' ? search.trim() : '';
      const where = searchQuery
        ? {
            OR: [
              { email: { contains: searchQuery, mode: 'insensitive' as const } },
              { username: { contains: searchQuery, mode: 'insensitive' as const } },
            ],
          }
        : undefined;

      const usersCacheKey = `${Number(page)}:${Number(limit)}:${searchQuery}`;
      const cachedUsers = adminUsersCache.get(usersCacheKey);
      if (cachedUsers !== undefined) {
        reply.header('content-type', 'application/json; charset=utf-8');
        return reply.send(cachedUsers);
      }

      const pagination = parsePagination(page, limit, 20);
      const { skip } = pagination;

      const [users, total] = await Promise.all([
        prisma.user.findMany({
          skip,
           take: pagination.limit,
          where,
          select: {
            id: true,
            email: true,
            username: true,
            createdAt: true,
            updatedAt: true,
            banned: true,
            banReason: true,
            banExpires: true,
            emailVerified: true,
            twoFactorEnabled: true,
            lastSuccessfulLogin: true,
            roles: {
              select: {
                id: true,
                name: true,
              },
            },
            accounts: {
              select: {
                id: true,
                providerId: true,
                accountId: true,
              },
            },
            passkeys: {
              select: {
                id: true,
                name: true,
                createdAt: true,
              },
            },
            twoFactor: {
              select: {
                id: true,
              },
            },
            _count: {
              select: {
                passkeys: true,
                sessions: true,
              },
            },
            sessions: {
              select: {
                id: true,
                ipAddress: true,
                createdAt: true,
              },
              orderBy: { createdAt: 'desc' },
              take: 1,
            },
          },
        }),
        prisma.user.count({ where }),
      ]);

      // Enrich users with last sign-in IP from most recent session
      const usersWithLastIp = users.map((u: any) => {
        const lastIp = u.sessions?.length > 0
          ? [...u.sessions].sort((a: any, b: any) =>
              new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
            )[0]?.ipAddress
          : null;
        const { sessions, ...rest } = u;
        return { ...rest, lastSignInIp: lastIp ?? null };
      });

      const payload = {
        users: usersWithLastIp,
        pagination: {
          page: pagination.page,
          limit: pagination.limit,
          total,
          totalPages: Math.ceil(total / pagination.limit),
        },
      };
      const responseStr = JSON.stringify(payload);
      adminUsersCache.set(usersCacheKey, responseStr);
      reply.header('content-type', 'application/json; charset=utf-8');
      return reply.send(responseStr);
    }
  );

  // Create user (requires user.create)
  app.post(
    '/users',
    { preHandler: authenticate, schema: { summary: 'Create a user', description: 'Create a panel user.', tags: ['Admin'], response: { 201: { type: 'object', additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;

      if (!(canManageUsers(request, 'create'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'User create permission required');
      }

      const { email, username, password, roleIds, serverIds, serverPermissions } = request.body as {
        email: string;
        username: string;
        password: string;
        roleIds?: string[];
        serverIds?: string[];
        serverPermissions?: string[];
      };

      if (!email || !username || !password) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'email, username, and password are required');
      }

      const passwordCheck = passwordSchema.safeParse(password);
      if (!passwordCheck.success) {
        return apiError(
          reply,
          400,
          ErrorCodes.VALIDATION_ERROR,
          passwordCheck.error.issues[0]?.message || 'Password does not meet the security policy',
          { details: formatZodIssues(passwordCheck.error.issues) },
        );
      }

      const existing = await prisma.user.findFirst({
        where: { OR: [{ email }, { username }] },
      });

      if (existing) {
        return apiError(reply, 409, ErrorCodes.ADMIN_USER_EXISTS, 'Email or username already in use');
      }

      const editor = await resolveGuardPrincipal(request);
      const rolesToAssign = roleIds?.length ? await loadAssignableRoles(roleIds) : [];
      if (rolesToAssign === null) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'One or more roles are invalid');
      }
      if (roleIds?.length && !canManageUsers(request, 'set_roles')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'User set_roles permission required');
      }
      if (roleIds?.length) {
        try {
          await assertRoleReplacementCovered(editor, [], rolesToAssign);
        } catch (error) {
          if (respondRbacGuard(reply, error)) return reply;
          throw error;
        }
      }

      let serverAccessIds: string[] = [];
      let defaultPermissions: string[] | undefined;
      if (serverIds?.length) {
        const grant = await authorizeServerAccessGrant({
          principal: editor,
          serverIds,
          serverPermissions,
        });
        if (!grant.ok) {
          return apiError(reply, grant.status, grant.code, grant.message, grant.params ? { params: grant.params } : undefined);
        }
        serverAccessIds = Array.from(new Set(serverIds));
        defaultPermissions = grant.permissions;
      }

      const signUpResponse = await withRegistrationBypass(() =>
        auth.api.signUpEmail({
          headers: fromNodeHeaders(request.headers as Record<string, string | string[] | undefined>),
          body: {
            email,
            password,
            name: username,
            username,
          } as any,
          returnHeaders: true,
        }),
      );

      const signUpData =
        'headers' in signUpResponse && signUpResponse.response
          ? signUpResponse.response
          : (signUpResponse as any);
      const created = signUpData?.user;
      if (!created) {
        return apiError(reply, 400, ErrorCodes.ADMIN_USER_CREATE_FAILED, 'User creation failed');
      }

      const emailWarning: string | null = null;

      try {
        // Role reads, coverage re-check and the assignment write share one
        // Serializable snapshot so a concurrent role/grant change between the
        // fast-path check above and this write cannot slip through.
        const result = await runSerializableGrantRetry(prisma, async (tx) => {
          const client = tx as unknown as PrismaClient;
          let assignRoles: LegacyRoleGuardRow[] = [];
          if (roleIds?.length) {
            const freshRoles = await loadAssignableRoles(roleIds, client);
            if (freshRoles === null) {
              throw new RbacGuardError('One or more roles are invalid', 400, ErrorCodes.VALIDATION_ERROR);
            }
            await assertRoleReplacementCovered(editor, [], freshRoles, client);
            assignRoles = freshRoles;
          }
          if (roleIds?.length) {
            await assertCanChangeUserAccess(client, editor, created.id, 'user.set_roles');
          }
          const beforeHolders = assignRoles.length > 0 ? await invariantHolderCounts(client) : null;
          const updated = await client.user.update({
            where: { id: created.id },
            data: {
              roles: assignRoles.length
                ? { connect: assignRoles.map((role) => ({ id: role.id })) }
                : undefined,
              servers: serverAccessIds.length
                ? {
                    create: serverAccessIds.map((serverIdEntry) => ({
                      serverId: serverIdEntry,
                      permissions: defaultPermissions ?? [],
                    })),
                  }
                : undefined,
            },
            select: {
              id: true,
              email: true,
              username: true,
              createdAt: true,
              updatedAt: true,
              roles: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          });
          await narrowAssignmentsForHolders(client, {
            userIds: [created.id],
            roleIds: assignRoles.map((role) => role.id),
          });
          if (beforeHolders !== null) {
            await assertInvariantHoldersRemain(client, beforeHolders);
          }
          return { updated, assignedRoleCount: assignRoles.length };
        });
        const createdUser = result.updated;
        const assignedRoleCount = result.assignedRoleCount;

        if (assignedRoleCount > 0) {
          invalidateUserPermissions(created.id);
          invalidateAdminUserCache(created.id);
          invalidateNodeAccessCache(created.id);
        }

        await createAuditLog(user.userId, {
          request,
          action: 'user_create',
          resource: 'user',
          resourceId: created.id,
          details: {
            email: createdUser.email,
            username: createdUser.username,
            roles: createdUser.roles.map((role) => role.name),
            roleIds: createdUser.roles.map((role) => role.id),
            serverIds: serverIds ?? undefined,
          },
        });

        // Keep the derived better-auth User.role column in sync (TARGET §2.10b).
        if (roleIds?.length) {
          await syncUserAdminRoleColumn(created.id);
        }

        // Broadcast user_created event to all admin SSE subscribers
        const wsGateway = (app as any).wsGateway;
        if (wsGateway?.pushToAdminSubscribers) {
          wsGateway.pushToAdminSubscribers('user_created', {
            type: 'user_created',
            user: createdUser,
            createdBy: user.userId,
            timestamp: new Date().toISOString(),
          });
        }

        return reply.status(201).send({ ...createdUser, warning: emailWarning });
      } catch (error) {
        // B2: never leave an orphan user behind if anything after signUpEmail
        // fails. Cleanup is best-effort and never replaces the original error.
        await prisma.session.deleteMany({ where: { userId: created.id } }).catch((cleanupError) => {
          request.log.error(
            { err: cleanupError, userId: created.id },
            'Failed to clean up sessions after user create failure',
          );
        });
        await prisma.user.delete({ where: { id: created.id } }).catch((cleanupError) => {
          request.log.error(
            { err: cleanupError, userId: created.id },
            'Failed to clean up user after user create failure',
          );
        });
        invalidateUserPermissions(created.id);
        invalidateAdminUserCache(created.id);
        invalidateNodeAccessCache(created.id);
        if (respondRbacGuard(reply, error)) return reply;
        throw error;
      }
    }
  );

  // Update user (requires user.update and user.set_roles for role changes)
  app.put(
    '/users/:userId',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;

      const { userId } = request.params as { userId: string };
      const {
        email,
        username,
        password,
        roleIds,
        serverIds,
        serverPermissions,
      } = request.body as {
        email?: string;
        username?: string;
        password?: string;
        roleIds?: string[];
        serverIds?: string[];
        serverPermissions?: string[];
      };

      // Body-shape permission check: roleIds requires set_roles, but profile
      // fields (password/email/username) and ServerAccess rewrites always
      // require user.update — an empty roleIds array must not downgrade the
      // gate to set_roles alone (privilege: password reset / email takeover).
      const requiresUpdate = Boolean(password || email || username || serverIds);
      if (roleIds) {
        if (!(canManageUsers(request, 'set_roles'))) {
          return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'User set_roles permission required');
        }
      }
      if (requiresUpdate || !roleIds) {
        if (!(canManageUsers(request, 'update'))) {
          return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'User update permission required');
        }
      }

      // Prevent self-modification: users cannot change their own roles or
      // grant themselves ServerAccess.
      if (roleIds && userId === user.userId) {
        return apiError(reply, 403, ErrorCodes.ADMIN_SELF_MODIFICATION, 'Cannot modify your own roles');
      }
      if (serverIds && userId === user.userId) {
        return apiError(reply, 403, ErrorCodes.ADMIN_SELF_MODIFICATION, 'Cannot modify your own server access');
      }

      const existingUser = await prisma.user.findUnique({
        where: { id: userId },
        include: { roles: { select: { id: true } } },
      });
      if (!existingUser) {
        return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');
      }

      const editor = await resolveGuardPrincipal(request);

      // Fast-path authorization before any external side effect (password
      // change). The authoritative re-check runs inside the Serializable
      // transaction below so a concurrent role/grant change cannot slip
      // between the check and the write.
      try {
        if (password) assertSuperuser(editor);
        if (roleIds !== undefined || password || email || username) {
          await assertCanChangeUserAccess(
            prisma,
            editor,
            userId,
            roleIds !== undefined ? 'user.set_roles' : 'user.update',
          );
        }
      } catch (error) {
        if (respondRbacGuard(reply, error)) return reply;
        throw error;
      }

      let sharePermissions: string[] | null = null;
      if (serverIds !== undefined) {
        const grant = await authorizeServerAccessGrant({
          principal: editor,
          targetUserId: userId,
          serverIds,
          serverPermissions,
        });
        if (!grant.ok) {
          return apiError(reply, grant.status, grant.code, grant.message, grant.params ? { params: grant.params } : undefined);
        }
        sharePermissions = grant.permissions;
      }

      if (password) {
        const passwordCheck = passwordSchema.safeParse(password);
        if (!passwordCheck.success) {
          return apiError(
            reply,
            400,
            ErrorCodes.VALIDATION_ERROR,
            passwordCheck.error.issues[0]?.message || 'Password does not meet the security policy',
            { details: formatZodIssues(passwordCheck.error.issues) },
          );
        }
      }

      if (email || username) {
        const duplicate = await prisma.user.findFirst({
          where: {
            id: { not: userId },
            OR: [email ? { email } : undefined, username ? { username } : undefined].filter(
              Boolean,
            ) as Array<{ email?: string; username?: string }>,
          },
        });
        if (duplicate) {
          return apiError(reply, 409, ErrorCodes.ADMIN_USER_EXISTS, 'Email or username already in use');
        }
      }

      if (password) {
        // Change the target user's password via better-auth's admin plugin.
        // setUserPassword({ userId, newPassword }) derives the session context
        // internally from the acting admin's headers — the previous
        // auth.api.setPassword call was an invalid method (it does not exist).
        try {
          // (admin plugin endpoints are not reflected on auth.api's type —
          // same convention as banUser/unbanUser below)
          await (auth.api as any).setUserPassword({
            headers: fromNodeHeaders(request.headers as Record<string, string | string[] | undefined>),
            body: { userId, newPassword: password },
          });
        } catch (err) {
          request.log.error({ err }, 'Failed to set user password');
          return apiError(reply, 400, ErrorCodes.ADMIN_PASSWORD_UPDATE_FAILED, err instanceof Error ? err.message : 'Failed to update user password');
        }
        // Invalidate the target user's existing sessions after a password change.
        await prisma.session.deleteMany({ where: { userId } }).catch(() => {});
        // A hijacked session's open WebSocket must not keep streaming after a
        // credential reset — mirror the ban path's live revocation.
        try { (app as any).wsGateway?.disconnectUser?.(userId); } catch { /* ignore */ }
      }

      const uniqueServerIds = serverIds === undefined ? [] : [...new Set(serverIds)];

      // Role reads, coverage footprint, holder counts and the write all share
      // one Serializable snapshot: a retry re-reads roles/grants and recomputes
      // coverage from its own snapshot instead of reusing stale pre-transaction
      // reads. A persistent P2034 maps to 409 CONFLICT via runSerializableGrantRetry.
      let updatedUser: { id: string; email: string; username: string; createdAt: Date; updatedAt: Date; roles: Array<{ id: string; name: string }> };
      let removedAccess: Array<{ serverId: string }>;
      try {
        const result = await runSerializableGrantRetry(prisma, async (tx) => {
          const client = tx as unknown as PrismaClient;

          const freshUser = await client.user.findUnique({
            where: { id: userId },
            include: { roles: { select: { id: true } } },
          });
          if (!freshUser) {
            throw new RbacGuardError('User not found', 404, ErrorCodes.ADMIN_USER_NOT_FOUND);
          }

          // Re-check access on the transaction snapshot.
          if (roleIds !== undefined || password || email || username) {
            await assertCanChangeUserAccess(
              client,
              editor,
              userId,
              roleIds !== undefined ? 'user.set_roles' : 'user.update',
            );
          }

          // Re-load roles and re-check coverage inside the transaction.
          let rolesToAssign: LegacyRoleGuardRow[] = [];
          let narrowRoleIds: string[] = [];
          if (roleIds !== undefined) {
            const currentRoles = await loadAssignableRoles(freshUser.roles.map((role) => role.id), client);
            const targetRoles = roleIds.length > 0
              ? await loadAssignableRoles(roleIds, client)
              : [];
            if (currentRoles === null || targetRoles === null) {
              throw new RbacGuardError('One or more roles are invalid', 400, ErrorCodes.VALIDATION_ERROR);
            }
            await assertRoleReplacementCovered(editor, currentRoles, targetRoles, client);
            rolesToAssign = targetRoles;
            narrowRoleIds = [...new Set([
              ...currentRoles.map((role) => role.id),
              ...targetRoles.map((role) => role.id),
            ])];
          }

          const beforeHolders = roleIds !== undefined ? await invariantHolderCounts(client) : null;

          const updated = await client.user.update({
            where: { id: userId },
            data: {
              email: email ?? undefined,
              username: username ?? undefined,
              roles: roleIds !== undefined
                ? { set: rolesToAssign.map((role) => ({ id: role.id })) }
                : undefined,
            },
            select: {
              id: true,
              email: true,
              username: true,
              createdAt: true,
              updatedAt: true,
              roles: { select: { id: true, name: true } },
            },
          });
          if (roleIds !== undefined) {
            await narrowAssignmentsForHolders(client, {
              userIds: [userId],
              roleIds: narrowRoleIds,
            });
          }
          let removed: Array<{ serverId: string }> = [];
          if (serverIds !== undefined) {
            removed = await client.serverAccess.findMany({
              where: { userId, serverId: { notIn: uniqueServerIds } },
              select: { serverId: true },
            });
            await client.serverAccess.deleteMany({
              where: { userId, serverId: { notIn: uniqueServerIds } },
            });
            for (const serverId of uniqueServerIds) {
              await client.serverAccess.upsert({
                where: { userId_serverId: { userId, serverId } },
                create: {
                  userId,
                  serverId,
                  permissions: sharePermissions ?? [],
                  grantedById: user.userId,
                  systemOwnerGrant: false,
                },
                update: {
                  permissions: sharePermissions ?? [],
                  grantedById: user.userId,
                  systemOwnerGrant: false,
                },
              });
            }
          }
          if (beforeHolders !== null) {
            await assertInvariantHoldersRemain(client, beforeHolders);
          }
          return { updatedUser: updated, removedAccess: removed };
        });
        updatedUser = result.updatedUser;
        removedAccess = result.removedAccess;
      } catch (error) {
        if (respondRbacGuard(reply, error)) return reply;
        throw error;
      }

      if (roleIds !== undefined || serverIds !== undefined || email !== undefined || username !== undefined) {
        invalidateUserPermissions(userId);
        invalidateAdminUserCache(userId);
        invalidateNodeAccessCache(userId);
      }
      if (roleIds !== undefined) {
        // Keep the derived better-auth User.role column in sync (TARGET §2.10b).
        await syncUserAdminRoleColumn(userId);
      }

      if (serverIds !== undefined) {
        // Revocation is best-effort after commit; heartbeat revalidation is the
        // fail-closed backstop if a token service is unavailable.
        for (const removed of removedAccess) {
          await revokeSftpTokensForUser(userId, removed.serverId).catch(() => {});
        }
        try {
          const gw = (app as any).wsGateway;
          for (const removed of removedAccess) gw?.invalidateServerAccess?.(removed.serverId);
          for (const sid of uniqueServerIds) gw?.invalidateServerAccess?.(sid);
        } catch { /* ignore */ }
        for (const sid of [...removedAccess.map((entry) => entry.serverId), ...uniqueServerIds]) {
          try { publishCacheInvalidate('server-access', { serverId: sid }); } catch { /* degraded */ }
        }
      }

      // F27: role or server-access changes alter the target user's effective
      // permissions — tell their own clients to refresh (user-targeted global
      // push; the gateway delivers it only to that user's subscribers).
      if (roleIds || serverIds) {
        try {
          const gwPerms = (app as any).wsGateway;
          if (typeof gwPerms?.pushToGlobalSubscribers === 'function') {
            void gwPerms.pushToGlobalSubscribers('permissions_updated', {
              type: 'permissions_updated',
              userId,
              timestamp: Date.now(),
            });
          }
        } catch { /* best-effort */ }
      }

      await createAuditLog(user.userId, {
        request,
        action: 'user_update',
        resource: 'user',
        resourceId: userId,
        details: {
          email: updatedUser.email,
          username: updatedUser.username,
          roles: updatedUser.roles.map((role) => role.name),
          roleIds: updatedUser.roles.map((role) => role.id),
          serverIds: serverIds ?? undefined,
        },
      });

      // Broadcast user_updated event
      const wsGatewayUserUpdated = (app as any).wsGateway;
      if (wsGatewayUserUpdated?.pushToAdminSubscribers) {
        wsGatewayUserUpdated.pushToAdminSubscribers('user_updated', {
          type: 'user_updated',
          userId: updatedUser.id,
          email: updatedUser.email,
          username: updatedUser.username,
          roles: updatedUser.roles,
          updatedBy: user.userId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply.send(updatedUser);
    }
  );

  // Get user server access (requires user.read)
  app.get(
    '/users/:userId/servers',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {

      if (!(canManageUsers(request, 'read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'User read permission required');
      }

      const { userId } = request.params as { userId: string };
      const existingUser = await prisma.user.findUnique({ where: { id: userId } });
      if (!existingUser) {
        return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');
      }

      const accessEntries = await prisma.serverAccess.findMany({
        where: { userId },
        select: { serverId: true },
      });

      return reply.send({ serverIds: accessEntries.map((entry) => entry.serverId) });
    }
  );

  // List roles (requires role.read)
  app.get(
    '/roles',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {

      if (!(checkPerm(request, 'role.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Role read permission required');
      }

      const roles = await prisma.role.findMany({
        orderBy: { name: 'asc' },
        select: {
          id: true,
          name: true,
          description: true,
          permissions: true,
        },
      });

      return reply.send({ roles });
    }
  );

  // Delete user (requires user.delete)
  app.post(
    '/users/:userId/delete',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;

      if (!(canManageUsers(request, 'delete'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'User delete permission required');
      }

      const { userId } = request.params as { userId: string };

      if (userId === user.userId) {
        return apiError(reply, 400, ErrorCodes.ADMIN_SELF_MODIFICATION, 'Cannot delete the current user');
      }

      const existingUser = await prisma.user.findUnique({ where: { id: userId } });
      if (!existingUser) {
        return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');
      }
      const editor = await authorizeUserAction(request, reply, userId, 'delete');
      if (editor === null) return reply;

      const ownedServers = await prisma.server.findMany({
        where: { ownerId: userId },
        select: { id: true, name: true, nodeId: true, ownerId: true },
      });
      const { force, transferToUserId } = (request.body ?? {}) as { force?: boolean; transferToUserId?: string };
      if (ownedServers.length > 0 && !(force && transferToUserId)) {
        return apiError(reply, 409, ErrorCodes.ADMIN_USER_OWNS_SERVERS, `User owns ${ownedServers.length} server(s). Transfer ownership first or use { force: true, transferToUserId: "..." } to auto-transfer.`, {
          params: { count: ownedServers.length },
          details: { ownedServers: ownedServers.map((server) => ({ id: server.id, name: server.name })) },
        });
      }
      if (ownedServers.length > 0 && transferToUserId !== undefined) {
        const targetUser = await prisma.user.findUnique({ where: { id: transferToUserId } });
        if (!targetUser) {
          return apiError(reply, 400, ErrorCodes.ADMIN_USER_NOT_FOUND, 'Transfer target user not found');
        }
        if (transferToUserId === userId) {
          return apiError(reply, 400, ErrorCodes.ADMIN_TRANSFER_TARGET_INVALID, 'Cannot transfer servers to the user being deleted');
        }
        for (const server of ownedServers) {
          if (!canServer(editor, 'server.transfer', server)) {
            return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Cannot transfer a server you do not hold server.transfer on');
          }
        }
      }

      const beforeHolders = await invariantHolderCounts(prisma);
      try {
        await prisma.$transaction(async (tx) => {
          for (const server of ownedServers) {
            const claimed = await tx.server.updateMany({
              where: { id: server.id, ownerId: userId },
              data: { ownerId: transferToUserId },
            });
            if (claimed.count !== 1) {
              throw new RbacGuardError('Server ownership changed; retry the deletion', 409, ErrorCodes.CONFLICT);
            }
            // The previous owner's row must not survive as a full share.
            await tx.serverAccess.deleteMany({ where: { serverId: server.id, userId } });
          }
          await tx.user.delete({ where: { id: userId } });
          await assertInvariantHoldersRemain(tx as unknown as PrismaClient, beforeHolders);
        }, { isolationLevel: 'Serializable' });
      } catch (error) {
        if (respondRbacGuard(reply, error)) return reply;
        throw error;
      }

      // Revoke all SFTP tokens for this user across all servers. The delete is
      // already committed, so cleanup failure must not misreport the result.
      await revokeSftpTokensForUser(userId).catch(() => {});
      // Agent API keys cascade-delete with the user, but success cache lives
      // up to 30s: flush it now so a deleted user's node key stops working.
      invalidateAgentApiKeyCache();
      try {
        const { invalidateVerifiedApiKeyCache } = await import('../../services/api-key-service.js');
        invalidateVerifiedApiKeyCache();
      } catch { /* non-critical */ }
      invalidateUserPermissions(userId);
      invalidateAdminUserCache(userId);
      invalidateNodeAccessCache(userId);
      // Drop gateway fan-out allow-lists that may still include this user.
      try { (app as any).wsGateway?.invalidateServerAccess?.(); } catch { /* ignore */ }
      try { publishCacheInvalidate('server-access', { flushAll: true }); } catch { /* degraded */ }

      // Disconnect all WebSocket sessions for this user
      const wsGateway = (app as any).wsGateway;
      if (wsGateway?.disconnectUser) {
        wsGateway.disconnectUser(userId);
      }

      await createAuditLog(user.userId, {
        request,
        action: 'user_delete',
        resource: 'user',
        resourceId: userId,
        details: {
          email: existingUser.email,
          username: existingUser.username,
          banned: existingUser.banned,
          twoFactorEnabled: existingUser.twoFactorEnabled,
          ownedServerCount: ownedServers.length,
          ownedServers: ownedServers.map(s => s.name),
        },
      });

      // Fire webhook
      const webhookService: any = (app as any).webhookService;
      if (webhookService) {
        webhookService.userDeleted(userId, existingUser.email, existingUser.username, user.userId).catch(() => {});
      }

      // Broadcast user_deleted event to all admin SSE subscribers
      if (wsGateway?.pushToAdminSubscribers) {
        wsGateway.pushToAdminSubscribers('user_deleted', {
          type: 'user_deleted',
          userId,
          email: existingUser.email,
          username: existingUser.username,
          deletedBy: user.userId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply.send({ success: true });
    }
  );

  // Ban a user (requires user.ban permission)
  // Uses Better Auth's admin plugin banUser() for DB updates + session revocation,
  // then Catalyst-specific post-processing (SFTP revocation, WebSocket disconnect,
  // audit log, admin broadcast) runs via the after hook in auth.ts.
  app.post(
    '/users/:userId/ban',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!canManageUsers(request, 'ban')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'User ban permission required');
      }

      const { userId } = request.params as { userId: string };
      const { reason, expiresInSeconds } = request.body as { reason?: string; expiresInSeconds?: number } || {};
      const user = request.user;

      if (userId === user.userId) {
        return apiError(reply, 400, ErrorCodes.ADMIN_SELF_MODIFICATION, 'Cannot ban yourself');
      }

      const existingUser = await prisma.user.findUnique({ where: { id: userId } });
      if (!existingUser) {
        return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');
      }
      const editor = await authorizeUserAction(request, reply, userId, 'ban');
      if (editor === null) return reply;

      if (existingUser.banned) {
        return apiError(reply, 400, ErrorCodes.ADMIN_USER_BANNED, 'User is already banned');
      }
      const beforeHolders = await invariantHolderCounts(prisma);
      try {
        // Project the ban before calling better-auth, whose write is outside
        // our Prisma transaction. This prevents removing the final holder.
        await assertInvariantHoldersRemain(prisma, beforeHolders, new Date(), userId);
      } catch (error) {
        if (respondRbacGuard(reply, error)) return reply;
        throw error;
      }

      // Delegate to Better Auth's admin plugin — sets banned/banReason/banExpires
      // and revokes all sessions.  Catalyst-specific post-processing (SFTP token
      // revocation, WebSocket disconnect, audit log, admin broadcast) is handled
      // by the after hook in auth.ts.
      try {
        await (auth.api as any).banUser({
          headers: fromNodeHeaders(request.headers as Record<string, string | string[] | undefined>),
          body: {
            userId,
            banReason: reason || 'No reason',
            ...(expiresInSeconds ? { banExpiresIn: expiresInSeconds } : {}),
          },
        });
      } catch (err: any) {
        // Better Auth may throw FORBIDDEN if the session user lacks admin plugin
        // permissions.  Since Catalyst uses its own permission system, fall back
        // to direct Prisma update + session revocation if the plugin rejects.
        if (err?.status === 403 || err?.statusCode === 403) {
          await prisma.user.update({
            where: { id: userId },
            data: {
              banned: true,
              banReason: reason || null,
              ...(expiresInSeconds ? { banExpires: new Date(Date.now() + expiresInSeconds * 1000) } : {}),
            },
          });
          await prisma.session.deleteMany({ where: { userId } });
          // Fallback skips auth.ts's ban after-hook, which is where the
          // better-auth path broadcasts — push the same admin event here.
          pushUserUpdated(userId, 'banned', { banned: true });
          // …and flush cached request contexts for the same reason.
          try {
            const { invalidateAuthSessionCache } = await import('../../lib/auth-session-cache.js');
            invalidateAuthSessionCache(userId);
          } catch { /* non-critical */ }
          try {
            const { invalidateVerifiedApiKeyCache } = await import('../../services/api-key-service.js');
            invalidateVerifiedApiKeyCache();
          } catch { /* non-critical */ }
        } else {
          throw err;
        }
      }

      return reply.send({ success: true });
    },
  );

  // Unban a user (requires user.unban permission)
  // Uses Better Auth's admin plugin unbanUser() for DB updates.
  // Catalyst-specific post-processing (audit log, admin broadcast) runs via
  // the after hook in auth.ts.
  app.post(
    '/users/:userId/unban',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!canManageUsers(request, 'unban')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'User unban permission required');
      }

      const { userId } = request.params as { userId: string };

      const existingUser = await prisma.user.findUnique({ where: { id: userId } });
      if (!existingUser) {
        return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');
      }
      const editor = await authorizeUserAction(request, reply, userId, 'unban');
      if (editor === null) return reply;

      if (!existingUser.banned) {
        return apiError(reply, 400, ErrorCodes.ADMIN_USER_NOT_BANNED, 'User is not banned');
      }

      // Delegate to Better Auth's admin plugin — clears banned/banReason/banExpires.
      // Catalyst-specific post-processing (audit log, admin broadcast) is handled
      // by the after hook in auth.ts.
      try {
        await (auth.api as any).unbanUser({
          headers: fromNodeHeaders(request.headers as Record<string, string | string[] | undefined>),
          body: { userId },
        });
      } catch (err: any) {
        // Better Auth may throw FORBIDDEN if the session user lacks admin plugin
        // permissions.  Since Catalyst uses its own permission system, fall back
        // to direct Prisma update if the plugin rejects.
        if (err?.status === 403 || err?.statusCode === 403) {
          await prisma.user.update({
            where: { id: userId },
            data: { banned: false, banReason: null, banExpires: null },
          });
          // Same fallback gap as ban: auth.ts's unban after-hook never runs.
          pushUserUpdated(userId, 'unbanned', { banned: false });
          try {
            const { invalidateVerifiedApiKeyCache } = await import('../../services/api-key-service.js');
            invalidateVerifiedApiKeyCache();
          } catch { /* non-critical */ }
        } else {
          throw err;
        }
      }

      return reply.send({ success: true });
    },
  );

  // ── User security management endpoints ──

  // Wipe all passkeys for a user (requires user.update)
  app.delete(
    '/users/:userId/passkeys',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(canManageUsers(request, 'update'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'User update permission required');
      }
      const { userId } = request.params as { userId: string };
      const existingUser = await prisma.user.findUnique({ where: { id: userId } });
      if (!existingUser) return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');
      const editor = await authorizeUserAction(request, reply, userId, 'update');
      if (editor === null) return reply;

      const result = await prisma.passkey.deleteMany({ where: { userId } });
      await createAuditLog((request.user as any).userId, {
        request,
        action: 'user_passkeys_wiped',
        resource: 'user',
        resourceId: userId,
        details: { username: existingUser.username, count: result.count },
      });
      pushUserUpdated(userId, 'passkeys_wiped', { count: result.count });
      // Also notify the affected user's own global stream so their profile
      // passkey list refreshes without a manual reload.
      try {
        const gw = app.wsGateway;
        if (typeof gw?.pushToGlobalSubscribers === 'function') {
          void Promise.resolve(gw.pushToGlobalSubscribers('passkeys_changed', {
            type: 'passkeys_changed',
            userId,
            timestamp: Date.now(),
          })).catch(() => {});
        }
      } catch { /* best-effort */ }
      return reply.send({ success: true, wiped: result.count });
    }
  );

  // Wipe 2FA for a user (requires user.update)
  app.delete(
    '/users/:userId/two-factor',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(canManageUsers(request, 'update'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'User update permission required');
      }
      const { userId } = request.params as { userId: string };
      const existingUser = await prisma.user.findUnique({ where: { id: userId } });
      if (!existingUser) return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');
      const editor = await authorizeUserAction(request, reply, userId, 'update');
      if (editor === null) return reply;

      await prisma.twoFactor.deleteMany({ where: { userId } });
      await prisma.user.update({ where: { id: userId }, data: { twoFactorEnabled: false } });
      await createAuditLog((request.user as any).userId, {
        request,
        action: 'user_2fa_wiped',
        resource: 'user',
        resourceId: userId,
        details: { username: existingUser.username },
      });
      pushUserUpdated(userId, 'two_factor_wiped', { twoFactorEnabled: false });
      return reply.send({ success: true });
    }
  );

  // Enforce 2FA for a user (requires user.update)
  app.put(
    '/users/:userId/enforce-2fa',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(canManageUsers(request, 'update'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'User update permission required');
      }
      const { userId } = request.params as { userId: string };
      const { enforce } = request.body as { enforce?: boolean };
      const existingUser = await prisma.user.findUnique({
        where: { id: userId },
        include: { twoFactor: true },
      });
      if (!existingUser) return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');
      const editor = await authorizeUserAction(request, reply, userId, 'update');
      if (editor === null) return reply;

      if (enforce && !existingUser.twoFactor.length) {
        return apiError(reply, 400, ErrorCodes.ADMIN_TWO_FACTOR_NOT_SET_UP, 'Cannot enforce 2FA: user has not set up 2FA yet. Set it up first, then enforce.');
      }

      await prisma.user.update({
        where: { id: userId },
        data: { twoFactorEnabled: !!enforce },
      });
      await createAuditLog((request.user as any).userId, {
        request,
        action: enforce ? 'user_2fa_enforced' : 'user_2fa_unenforced',
        resource: 'user',
        resourceId: userId,
        details: { username: existingUser.username, twoFactorEnabled: !!enforce },
      });
      pushUserUpdated(userId, enforce ? 'two_factor_enforced' : 'two_factor_unenforced', { twoFactorEnabled: !!enforce });
      return reply.send({ success: true, twoFactorEnabled: !!enforce });
    }
  );

  // Unlink an SSO account from a user (requires user.update)
  app.delete(
    '/users/:userId/accounts/:accountId',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(canManageUsers(request, 'update'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'User update permission required');
      }
      const { userId, accountId } = request.params as { userId: string; accountId: string };
      const existingUser = await prisma.user.findUnique({
        where: { id: userId },
        include: { accounts: true },
      });
      if (!existingUser) return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');
      const editor = await authorizeUserAction(request, reply, userId, 'update');
      if (editor === null) return reply;

      const account = existingUser.accounts.find((a: any) => a.id === accountId);
      if (!account) return apiError(reply, 404, ErrorCodes.ADMIN_ACCOUNT_NOT_FOUND, 'Account not found');

      // Prevent unlinking if this is the only authentication method (no password and no other accounts)
      const hasPassword = existingUser.accounts.some((a: any) => a.providerId === 'credential');
      const otherAccounts = existingUser.accounts.filter((a: any) => a.id !== accountId);
      if (!hasPassword && otherAccounts.length === 0) {
        return apiError(reply, 400, ErrorCodes.ADMIN_LAST_AUTH_METHOD, 'Cannot unlink: this is the only authentication method. Set a password first.');
      }

      await prisma.account.delete({ where: { id: accountId } });
      await createAuditLog((request.user as any).userId, {
        request,
        action: 'user_sso_unlinked',
        resource: 'user',
        resourceId: userId,
        details: { providerId: account.providerId, accountId: account.accountId },
      });
      pushUserUpdated(userId, 'sso_unlinked', { providerId: account.providerId });
      // Also notify the affected user's own global stream so their profile
      // linked-accounts list refreshes without a manual reload.
      try {
        const gw = app.wsGateway;
        if (typeof gw?.pushToGlobalSubscribers === 'function') {
          void Promise.resolve(gw.pushToGlobalSubscribers('sso_accounts_changed', {
            type: 'sso_accounts_changed',
            userId,
            timestamp: Date.now(),
          })).catch(() => {});
        }
      } catch { /* best-effort */ }
      return reply.send({ success: true });
    }
  );

  // Manually verify a user's email address (requires user.update)
  // Marks the user's email as verified without sending an email.
  app.put(
    '/users/:userId/verify-email',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(canManageUsers(request, 'update'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'User update permission required');
      }
      const { userId } = request.params as { userId: string };
      const existingUser = await prisma.user.findUnique({ where: { id: userId } });
      if (!existingUser) return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');
      const editor = await authorizeUserAction(request, reply, userId, 'update');
      if (editor === null) return reply;

      if (existingUser.emailVerified) {
        return apiError(reply, 400, ErrorCodes.ADMIN_EMAIL_ALREADY_VERIFIED, 'Email is already verified');
      }

      await prisma.user.update({
        where: { id: userId },
        data: { emailVerified: true },
      });

      await createAuditLog((request.user as any).userId, {
        request,
        action: 'user_email_verified',
        resource: 'user',
        resourceId: userId,
        details: { email: existingUser.email, username: existingUser.username, method: 'admin_manual' },
      });

      // Broadcast user_updated event
      try {
        const { getWsGateway } = await import('../../websocket/gateway.js');
        const wsGateway = getWsGateway();
        if (wsGateway?.pushToAdminSubscribers) {
          wsGateway.pushToAdminSubscribers('user_updated', {
            type: 'user_updated',
            userId,
            emailVerified: true,
            timestamp: new Date().toISOString(),
          });
        }
      } catch { /* non-critical */ }

      return reply.send({ success: true });
    }
  );

}
