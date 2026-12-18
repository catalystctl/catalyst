import { prisma } from '../../db.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { fromNodeHeaders } from 'better-auth/node';
import { auth, syncUserAdminRoleColumn } from '../../auth.js';
import { ErrorCodes } from '../../shared-types.js';
import { apiError } from '../../lib/http-error.js';
import { createAuditLog } from '../../middleware/audit.js';
import { revokeSftpTokensForUser } from '../../services/sftp-token-manager.js';
import { hasGrant, invalidateAdminUserCache, invalidateNodeAccessCache } from '../../lib/permissions.js';
import { invalidateUserPermissions } from '../../lib/permissions-catalog.js';
import { formatZodIssues, passwordSchema } from '../../lib/validation.js';
import { publishCacheInvalidate } from '../../lib/event-bus.js';
import { invalidateAgentApiKeyCache } from '../../lib/agent-auth.js';
import { withRegistrationBypass } from '../../lib/registration-gate.js';
import { adminUsersCache, parsePagination, freshActingPerms, authorizeServerAccessGrant } from './shared.js';
import type { AdminDeps } from './shared.js';

export async function registerAdminUsersRoutes(app: FastifyInstance, deps: AdminDeps) {
  const { authenticate, checkPerm, checkAnyPerm, canManageUsers, pushUserUpdated } = deps;

  // Get system-wide stats (requires any admin permission)
  app.get(
    '/stats',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {

      // Check if user has any admin permission
      const hasAny = checkAnyPerm(request, [
        'admin.read', 'user.read', 'role.read', 'node.read', 'location.read',
        'template.read', 'server.read', 'apikey.manage'
      ]);
      if (!hasAny) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin read permission required');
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

      const rolesToAssign = roleIds?.length
        ? await prisma.role.findMany({ where: { id: { in: roleIds } } })
        : [];

      if (roleIds?.length && rolesToAssign.length !== roleIds.length) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'One or more roles are invalid');
      }

      // Validate that the acting user can grant all permissions in the
      // assigned roles. hasGrant semantics (roles.ts / api-keys.ts parity):
      // an admin.write-tier editor can delegate any concrete permission,
      // '*' still requires a '*' holder. Fresh DB resolution — the request
      // snapshot can be stale after a demotion.
      if (roleIds?.length) {
        const actingPerms = await freshActingPerms(user.userId, user?.permissions ?? []);
        for (const role of rolesToAssign) {
          const cantGrant = (role.permissions as string[]).filter(
            (p) => !hasGrant(actingPerms, p),
          );
          if (cantGrant.length > 0) {
            return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, `Cannot assign role with permissions you don't have: ${cantGrant.join(', ')}`, {
              params: { permissions: cantGrant.join(', ') },
            });
          }
        }
        // SECURITY: scoped grants (RoleServerGrant / RoleNodeGrant) carry
        // permissions the global role.permissions array never shows. Same
        // authority rule as the roles-assignment route: the creator must
        // hold every scoped permission too (hasGrant, fresh-resolved).
        const scopedGrants = await prisma.roleServerGrant.findMany({
          where: { roleId: { in: roleIds } },
          select: { permissions: true },
        });
        const scopedNodeGrants = await prisma.roleNodeGrant.findMany({
          where: { roleId: { in: roleIds } },
          select: { permissions: true },
        });
        const scopedPerms = [
          ...new Set(
            [...scopedGrants, ...scopedNodeGrants].flatMap((g) => g.permissions),
          ),
        ];
        const cantGrantScoped = scopedPerms.filter(
          (p) => !hasGrant(actingPerms, p),
        );
        if (cantGrantScoped.length > 0) {
          return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, `Cannot assign role with scoped permissions you don't have: ${cantGrantScoped.join(', ')}`, {
            params: { permissions: cantGrantScoped.join(', ') },
          });
        }
      }

      let serverAccessIds: string[] = [];
      let defaultPermissions: string[] | undefined;
      if (serverIds?.length) {
        const actingPerms = await freshActingPerms(user.userId, request.user?.permissions ?? []);
        const grant = await authorizeServerAccessGrant({
          actorId: user.userId,
          actingPerms,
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

      const createdUser = await prisma.user.update({
        where: { id: created.id },
        data: {
          roles: rolesToAssign.length
            ? { connect: rolesToAssign.map((role) => ({ id: role.id })) }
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

      if (rolesToAssign.length) {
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
        include: { roles: { select: { id: true, permissions: true } } },
      });

      if (!existingUser) {
        return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');
      }
      // Admin-equivalent targets: holders of '*', admin.write or admin.read.
      // admin.read included because a read-admin account still exposes the
      // whole panel — password reset OR email/username change hands over that
      // access (email change → forgot-password flow, no better-auth involved).
      const targetPerms = existingUser.roles.flatMap((role) => (role.permissions as string[]) ?? []);
      const targetIsAdminEquivalent =
        targetPerms.includes('*') || targetPerms.includes('admin.write') || targetPerms.includes('admin.read');
      if ((password || email || username) && targetIsAdminEquivalent && !(user.permissions ?? []).includes('*')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions to modify this user');
      }

      // Role-change guards for Administrator demotion: removing the
      // Administrator role from a user who currently holds it requires the
      // wildcard permission and must never remove the last administrator.
      if (roleIds) {
        const adminRole = await prisma.role.findUnique({ where: { name: 'Administrator' } });
        if (adminRole) {
          const targetHasAdmin = existingUser.roles.some((role) => role.id === adminRole.id);
          const newRolesIncludeAdmin = roleIds.includes(adminRole.id);
          if (targetHasAdmin && !newRolesIncludeAdmin) {
            if (!(user.permissions ?? []).includes('*')) {
              return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions to demote this administrator');
            }
            const adminCount = await prisma.user.count({
              where: { roles: { some: { name: 'Administrator' } } },
            });
            if (adminCount <= 1) {
              return apiError(reply, 409, ErrorCodes.ADMIN_LAST_ADMIN, 'Cannot remove the last administrator');
            }
          }
        }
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

      const rolesToAssign = roleIds?.length
        ? await prisma.role.findMany({ where: { id: { in: roleIds } } })
        : [];

      if (roleIds?.length && rolesToAssign.length !== roleIds.length) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'One or more roles are invalid');
      }

      // Validate that the acting user can grant all permissions in the
      // assigned roles. hasGrant semantics (roles.ts / api-keys.ts parity):
      // an admin.write-tier editor can delegate any concrete permission,
      // '*' still requires a '*' holder. Fresh DB resolution — the request
      // snapshot can be stale after a demotion.
      if (roleIds?.length) {
        const actingPerms = await freshActingPerms(user.userId, user?.permissions ?? []);
        for (const role of rolesToAssign) {
          const cantGrant = (role.permissions as string[]).filter(
            (p) => !hasGrant(actingPerms, p),
          );
          if (cantGrant.length > 0) {
            return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, `Cannot assign role with permissions you don't have: ${cantGrant.join(', ')}`, {
              params: { permissions: cantGrant.join(', ') },
            });
          }
        }
        // SECURITY: scoped grants (RoleServerGrant / RoleNodeGrant) carry
        // permissions the global role.permissions array never shows — same
        // authority rule as POST /users and the roles-assignment route.
        const scopedGrants = await prisma.roleServerGrant.findMany({
          where: { roleId: { in: roleIds } },
          select: { permissions: true },
        });
        const scopedNodeGrants = await prisma.roleNodeGrant.findMany({
          where: { roleId: { in: roleIds } },
          select: { permissions: true },
        });
        const scopedPerms = [
          ...new Set(
            [...scopedGrants, ...scopedNodeGrants].flatMap((g) => g.permissions),
          ),
        ];
        const cantGrantScoped = scopedPerms.filter(
          (p) => !hasGrant(actingPerms, p),
        );
        if (cantGrantScoped.length > 0) {
          return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, `Cannot assign role with scoped permissions you don't have: ${cantGrantScoped.join(', ')}`, {
            params: { permissions: cantGrantScoped.join(', ') },
          });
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

      const updatedUser = await prisma.user.update({
        where: { id: userId },
        data: {
          email: email ?? undefined,
          username: username ?? undefined,
          roles: roleIds
            ? {
                set: rolesToAssign.map((role) => ({ id: role.id })),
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

      if (roleIds) {
        invalidateUserPermissions(userId);
        invalidateAdminUserCache(userId);
        invalidateNodeAccessCache(userId);
        // Keep the derived better-auth User.role column in sync (TARGET §2.10b).
        await syncUserAdminRoleColumn(userId);
      }

      if (serverIds) {
        const grant = await authorizeServerAccessGrant({
          actorId: user.userId,
          actingPerms: await freshActingPerms(user.userId, request.user?.permissions ?? []),
          serverIds,
          serverPermissions,
        });
        if (!grant.ok) {
          return apiError(reply, grant.status, grant.code, grant.message, grant.params ? { params: grant.params } : undefined);
        }
        const uniqueServerIds = Array.from(new Set(serverIds));
        const defaultPermissions = grant.permissions;

        const removedAccess = await prisma.serverAccess.findMany({
          where: { userId, serverId: { notIn: uniqueServerIds } },
          select: { serverId: true },
        });
        await prisma.serverAccess.deleteMany({
          where: { userId, serverId: { notIn: uniqueServerIds } },
        });
        // Instantly revoke SFTP tokens for all removed server assignments
        for (const removed of removedAccess) {
          await revokeSftpTokensForUser(userId, removed.serverId);
        }
        try {
          const gw = (app as any).wsGateway;
          for (const removed of removedAccess) gw?.invalidateServerAccess?.(removed.serverId);
          for (const sid of uniqueServerIds) gw?.invalidateServerAccess?.(sid);
        } catch { /* ignore */ }
        // P1-33: drop cached server-access allowlists on sibling workers/hosts
        // for every affected server (removed + granted), not just locally.
        for (const sid of [...removedAccess.map((entry) => entry.serverId), ...uniqueServerIds]) {
          try { publishCacheInvalidate('server-access', { serverId: sid }); } catch { /* degraded */ }
        }
        const existingAccess = await prisma.serverAccess.findMany({
          where: { userId, serverId: { in: uniqueServerIds } },
          select: { serverId: true, permissions: true },
        });
        await prisma.serverAccess.createMany({
          data: uniqueServerIds.map((serverIdEntry) => ({
            userId,
            serverId: serverIdEntry,
            permissions: defaultPermissions,
          })),
          skipDuplicates: true,
        });
        await Promise.all(
          existingAccess
            .filter((entry) => entry.permissions.join(',') !== defaultPermissions.join(','))
            .map((entry) =>
              prisma.serverAccess.update({
                where: { userId_serverId: { userId, serverId: entry.serverId } },
                data: { permissions: defaultPermissions },
              }),
            ),
        );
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

      const existingUser = await prisma.user.findUnique({
        where: { id: userId },
        include: { roles: true },
      });
      if (!existingUser) {
        return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');
      }

      // Hierarchy guard: deleting an admin-equivalent user (any role holding
      // '*', admin.write or admin.read — wildcard counts via any role name)
      // requires the wildcard permission.
      const targetEffectivePerms = existingUser.roles.flatMap(
        (role) => (role.permissions as string[]) ?? [],
      );
      const targetIsAdminEquivalent =
        targetEffectivePerms.includes('*') ||
        targetEffectivePerms.includes('admin.write') ||
        targetEffectivePerms.includes('admin.read');
      if (targetIsAdminEquivalent && !(user.permissions ?? []).includes('*')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions to delete this user');
      }

      // Last-admin guard: never allow deleting the final Administrator.
      if (existingUser.roles.some((role) => role.name === 'Administrator')) {
        const adminCount = await prisma.user.count({
          where: { roles: { some: { name: 'Administrator' } } },
        });
        if (adminCount <= 1) {
          return apiError(reply, 409, ErrorCodes.ADMIN_LAST_ADMIN, 'Cannot delete the last administrator');
        }
      }

      // Check if the user owns any servers — block deletion unless force-transferring
      const ownedServers = await prisma.server.findMany({
        where: { ownerId: userId },
        select: { id: true, name: true },
      });

      if (ownedServers.length > 0) {
        const { force, transferToUserId } = request.body as { force?: boolean; transferToUserId?: string };

        if (force && transferToUserId) {
          // Validate target user exists
          const targetUser = await prisma.user.findUnique({ where: { id: transferToUserId } });
          if (!targetUser) {
            return apiError(reply, 400, ErrorCodes.ADMIN_USER_NOT_FOUND, 'Transfer target user not found');
          }
          if (transferToUserId === userId) {
            return apiError(reply, 400, ErrorCodes.ADMIN_TRANSFER_TARGET_INVALID, 'Cannot transfer servers to the user being deleted');
          }

          // Transfer ownership of all servers
          const serverIds = ownedServers.map(s => s.id);
          await prisma.$transaction([
            ...serverIds.map(id =>
              prisma.server.update({
                where: { id },
                data: { ownerId: transferToUserId },
              }),
            ),
          ]);

          // Ensure the target user has ServerAccess for each transferred server
          // (trimmed default set per TARGET §2.9 — ownership itself carries the
          // full effective permission set, this row covers the subuser view).
          for (const id of serverIds) {
            await prisma.serverAccess.upsert({
              where: { userId_serverId: { userId: transferToUserId, serverId: id } },
              create: {
                userId: transferToUserId,
                serverId: id,
                permissions: [
                  'server.read', 'server.start', 'server.stop', 'alert.read',
                ],
              },
              update: {}, // Keep existing permissions
            });
          }
        } else {
          // Return helpful error with server list
          return apiError(reply, 409, ErrorCodes.ADMIN_USER_OWNS_SERVERS, `User owns ${ownedServers.length} server(s). Transfer ownership first or use { force: true, transferToUserId: "..." } to auto-transfer.`, {
            params: { count: ownedServers.length },
            details: { ownedServers: ownedServers.map(s => ({ id: s.id, name: s.name })) },
          });
        }
      }

      // Revoke all SFTP tokens for this user across all servers
      await revokeSftpTokensForUser(userId);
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

      // Delete the user (cascades: sessions, apikeys, passkeys, 2fa, serverAccess, nodeAssignments, etc.)
      await prisma.user.delete({ where: { id: userId } });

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

      const existingUser = await prisma.user.findUnique({ where: { id: userId }, include: { roles: { select: { permissions: true } } } });
      if (!existingUser) {
        return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');
      }
      const banTargetPerms = existingUser.roles.flatMap((role) => (role.permissions as string[]) ?? []);
      if ((banTargetPerms.includes('*') || banTargetPerms.includes('admin.write') || banTargetPerms.includes('admin.read')) && !(user.permissions ?? []).includes('*')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions to ban this user');
      }

      if (existingUser.banned) {
        return apiError(reply, 400, ErrorCodes.ADMIN_USER_BANNED, 'User is already banned');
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

      const existingUser = await prisma.user.findUnique({ where: { id: userId }, include: { roles: { select: { permissions: true } } } });
      if (!existingUser) {
        return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');
      }

      if (!existingUser.banned) {
        return apiError(reply, 400, ErrorCodes.ADMIN_USER_NOT_BANNED, 'User is not banned');
      }

      // Hierarchy guard mirrors ban: unbanning an admin-equivalent user
      // (any role holding '*', admin.write or admin.read) requires '*'.
      const unbanTargetPerms = existingUser.roles.flatMap((role) => (role.permissions as string[]) ?? []);
      if ((unbanTargetPerms.includes('*') || unbanTargetPerms.includes('admin.write') || unbanTargetPerms.includes('admin.read')) && !((request.user as any).permissions ?? []).includes('*')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions to unban this user');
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
      const existingUser = await prisma.user.findUnique({ where: { id: userId }, include: { roles: { select: { permissions: true } } } });
      if (!existingUser) return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');
      const targetPerms = existingUser.roles.flatMap((role) => (role.permissions as string[]) ?? []);
      if ((targetPerms.includes('*') || targetPerms.includes('admin.write') || targetPerms.includes('admin.read')) && !((request.user as any).permissions ?? []).includes('*')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions to modify this user');
      }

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
      const existingUser = await prisma.user.findUnique({ where: { id: userId }, include: { roles: { select: { permissions: true } } } });
      if (!existingUser) return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');
      const targetPerms = existingUser.roles.flatMap((role) => (role.permissions as string[]) ?? []);
      if ((targetPerms.includes('*') || targetPerms.includes('admin.write') || targetPerms.includes('admin.read')) && !((request.user as any).permissions ?? []).includes('*')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions to modify this user');
      }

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
        include: { twoFactor: true, roles: { select: { permissions: true } } },
      });
      if (!existingUser) return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');

      // Hierarchy guard: toggling 2FA on an admin-equivalent user (any role
      // holding '*', admin.write or admin.read) requires '*'. Weakening 2FA
      // on the most powerful accounts must not ride user.update alone.
      const enforceTargetPerms = existingUser.roles.flatMap((role) => (role.permissions as string[]) ?? []);
      if (!enforce && (enforceTargetPerms.includes('*') || enforceTargetPerms.includes('admin.write') || enforceTargetPerms.includes('admin.read')) && !((request.user as any).permissions ?? []).includes('*')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions to modify this user');
      }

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
        include: { accounts: true, roles: { select: { permissions: true } } },
      });
      if (!existingUser) return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');

      // Hierarchy guard: stripping SSO from an admin-equivalent user (any
      // role holding '*', admin.write or admin.read) requires '*'.
      const unlinkTargetPerms = existingUser.roles.flatMap((role) => (role.permissions as string[]) ?? []);
      if ((unlinkTargetPerms.includes('*') || unlinkTargetPerms.includes('admin.write') || unlinkTargetPerms.includes('admin.read')) && !((request.user as any).permissions ?? []).includes('*')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions to modify this user');
      }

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
