import { prisma } from '../db.js';
import { Prisma } from '@prisma/client';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { fromNodeHeaders } from 'better-auth/node';
import { auth, syncUserAdminRoleColumn } from '../auth.js';
import { ErrorCodes, ServerState, CPU_DISPLAY_FORMATS } from '../shared-types.js';
import { apiError } from '../lib/http-error.js';
import { ServerStateMachine } from '../services/state-machine.js';
import { buildServerStartMessage } from '../services/start-message.js';
import { releaseIpForServer, summarizePool } from '../utils/ipam.js';
import { describeError } from '../utils/describe-error.js';
import { createAuditLog, buildServerAuditDetails } from '../middleware/audit.js';
import { revokeSftpTokensForUser } from '../services/sftp-token-manager.js';
import { config } from '../config.js';
import {
  hasGrant,
  hasNodeAccess,
  invalidateAdminUserCache,
  invalidateNodeAccessCache,
} from '../lib/permissions.js';
import { invalidateUserPermissions, resolveUserPermissionsLive, isValidPermission } from '../lib/permissions-catalog.js';
import { formatZodIssues, passwordSchema } from '../lib/validation.js';
import {
  SECRET_MASK,
  decryptAtRest,
  encryptAtRest,
  isMaskedSecretInput,
  maskThemeMetadata,
  mergeThemeMetadataOidcSecrets,
} from '../lib/secrets-at-rest.js';
import { publishCacheInvalidate } from '../lib/event-bus.js';
import { invalidateConfig } from '../lib/config-cache.js';
import {
  BackupSecondaryPathError,
  getBackupSecondarySettings,
  resolveSecondaryBackupRoot,
  updateBackupSecondarySettings,
} from '../services/backup-secondary.js';
import { invalidateAgentApiKeyCache } from '../lib/agent-auth.js';
import { captureSystemError } from '../services/error-logger.js';
import { SimpleCache } from '../lib/cache.js';
import { onCacheInvalidate } from '../lib/cache-bus.js';

// Pre-serialized GET /api/admin/users responses, 5s TTL. The list fans out
// six relation includes + a count query; the admin users page polls it.
// Every user mutation already broadcasts on the 'admin-user' cache-bus
// channel (via invalidateAdminUserCache), which flushes this cache
// process-locally and across workers/hosts — the TTL only bounds drift for
// side effects that do not broadcast (new sessions, last sign-in IP).
const adminUsersCache = new SimpleCache<string, string>(5_000, 200);
onCacheInvalidate('admin-user', () => adminUsersCache.clear());

const ADMIN_PAGE_MAX = 100;
const ADMIN_WORKER_COUNT = 8;

function parsePagination(page: unknown, limit: unknown, defaultLimit: number): { page: number; limit: number; skip: number } {
  const parsedPage = Number(page ?? 1);
  const parsedLimit = Number(limit ?? defaultLimit);
  const safePage = Number.isInteger(parsedPage) && parsedPage > 0 ? parsedPage : 1;
  const safeLimit = Number.isInteger(parsedLimit) && parsedLimit > 0
    ? Math.min(parsedLimit, ADMIN_PAGE_MAX)
    : defaultLimit;
  return { page: safePage, limit: safeLimit, skip: (safePage - 1) * safeLimit };
}

async function mapWithConcurrency<T, R>(items: T[], worker: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const run = async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(ADMIN_WORKER_COUNT, items.length) }, run));
  return results;
}
import {
  collectDiagnostics,
  DIAGNOSTICS_SECTIONS,
  type DiagnosticsNodeTarget,
  type DiagnosticsSection,
  type DiagnosticsServerTarget,
} from '../services/diagnostics/collect.js';
import { createDiagnosticsArchive } from '../services/diagnostics/archive.js';
// Permission checks use request.user.permissions (populated by auth middleware)
// No DB queries needed — works for both session and API key auth.
import {
  DEFAULT_SECURITY_SETTINGS,
  getModManagerSettings,
  getSecuritySettings,
  getSmtpSettings,
  isMailConfigured,
  upsertModManagerSettings,
  upsertSecuritySettings,
  upsertSmtpSettings,
  isValidTimeWindowMs,
  MAX_UPLOAD_MB_CEILING,
  sanitizeMaxUploadMb,
  maxUploadBytesFromMb,
} from '../services/mailer.js';
import { getLocalizationSettings, updateLocalizationSettings } from '../services/localization.js';
import { getMcpSettings, upsertMcpSettings } from '../services/mcp-settings.js';
import { isSupportedLocale } from '../i18n/locales.js';
import { serialize } from '../utils/serialize.js';
import { withRegistrationBypass } from '../lib/registration-gate.js';

/**
 * Live-resolved acting permissions for grant/escalation guards (roles.ts /
 * api-keys.ts parity). The request snapshot can be up to 30s stale after a
 * demotion — always resolve fresh when deciding what someone may grant.
 */
async function freshActingPerms(
  userId: string,
  fallback: string[]
): Promise<string[]> {
  try {
    return await resolveUserPermissionsLive(userId);
  } catch {
    return fallback;
  }
}

const DEFAULT_SUBUSER_SERVER_PERMISSIONS = [
  'server.read',
  'server.start',
  'server.stop',
  'alert.read',
];

type ServerGrantResult =
  | { ok: true; permissions: string[] }
  | {
      ok: false;
      status: number;
      code: typeof ErrorCodes[keyof typeof ErrorCodes];
      message: string;
      params?: Record<string, unknown>;
    };

/**
 * Authorize a serverIds ServerAccess rewrite on POST/PUT /api/admin/users.
 *
 * - Every target server must be one the actor can manage: owner, admin
 *   (`*` / admin.write), or node assignment PAIRED with node.server_manage
 *   (or legacy node.update). A bare NodeAssignment is not enough.
 * - The effective permission set (explicit or the default subuser set) must
 *   be catalog-valid and covered by the actor's own fresh permissions.
 */
async function authorizeServerAccessGrant(params: {
  actorId: string;
  actingPerms: string[];
  serverIds: string[];
  serverPermissions?: string[];
}): Promise<ServerGrantResult> {
  const uniqueServerIds = Array.from(new Set(params.serverIds));
  if (uniqueServerIds.length === 0) {
    return { ok: true, permissions: [] };
  }
  const existingServers = await prisma.server.findMany({
    where: { id: { in: uniqueServerIds } },
    select: { id: true, ownerId: true, nodeId: true },
  });
  if (existingServers.length !== uniqueServerIds.length) {
    return {
      ok: false,
      status: 400,
      code: ErrorCodes.VALIDATION_ERROR,
      message: 'One or more servers are invalid',
    };
  }
  const { decideServerAccess } = await import('../lib/server-access.js');
  const nodeAccess = new Map<string, Promise<boolean>>();
  for (const server of existingServers) {
    let nodeAccessResult = nodeAccess.get(server.nodeId);
    if (!nodeAccessResult) {
      nodeAccessResult = hasNodeAccess(prisma, params.actorId, server.nodeId);
      nodeAccess.set(server.nodeId, nodeAccessResult);
    }
    const decision = decideServerAccess({
      isOwner: server.ownerId === params.actorId,
      hasExplicitServerAccess: false,
      rolePermissions: params.actingPerms,
      hasNodeAccess: await nodeAccessResult,
    });
    if (!decision.allowed) {
      return {
        ok: false,
        status: 403,
        code: ErrorCodes.PERMISSION_DENIED,
        message: `Cannot grant access to server ${server.id}`,
        params: { serverId: server.id },
      };
    }
  }
  const effective =
    params.serverPermissions && params.serverPermissions.length > 0
      ? params.serverPermissions
      : [...DEFAULT_SUBUSER_SERVER_PERMISSIONS];
  const invalidPerms = effective.filter((p) => !isValidPermission(p));
  if (invalidPerms.length > 0) {
    return {
      ok: false,
      status: 400,
      code: ErrorCodes.VALIDATION_ERROR,
      message: `Invalid server permissions: ${invalidPerms.join(', ')}`,
      params: { permissions: invalidPerms.join(', ') },
    };
  }
  const cantGrant = effective.filter((p) => !hasGrant(params.actingPerms, p));
  if (cantGrant.length > 0) {
    return {
      ok: false,
      status: 403,
      code: ErrorCodes.PERMISSION_DENIED,
      message: `Cannot grant server permissions you don't have: ${cantGrant.join(', ')}`,
      params: { permissions: cantGrant.join(', ') },
    };
  }
  return { ok: true, permissions: effective };
}

export async function adminRoutes(app: FastifyInstance) {
  // Using shared prisma instance from db.ts
  const authenticate = (app as any).authenticate;

  const isSuspensionEnforced = () => config.suspension.enforced;
  const isSuspensionDeleteBlocked = () => config.suspension.deleteBlocked;

  // Check permissions from request.user.permissions (populated by auth middleware)
  // Works for both session and API key auth without extra DB queries.
  // admin.write satisfies any concrete permission; admin.read any read.
  const checkPerm = (request: any, permission: string): boolean => {
    const perms: string[] = request.user?.permissions ?? [];
    return hasGrant(perms, permission);
  };

  const checkAnyPerm = (request: any, permissions: string[]): boolean => {
    const perms: string[] = request.user?.permissions ?? [];
    return permissions.some((p) => hasGrant(perms, p));
  };

  // Helper to check user management permissions.
  // hasGrant semantics: admin.write satisfies any concrete permission,
  // admin.read the read verbs — owner contract §0.1/§0.2.
  const canManageUsers = (request: any, action: 'read' | 'create' | 'update' | 'delete' | 'ban' | 'unban' | 'set_roles' = 'read'): boolean => {
    return checkPerm(request, `user.${action}`);
  };

  // User security-state edits below run outside auth.ts's ban/unban after-hook
  // broadcast — push user_updated so admin viewers refresh instead of relying
  // on the 5-min user poll.
  const pushUserUpdated = (userId: string, change: string, extra: Record<string, unknown> = {}) => {
    try {
      const wsGateway = (app as any).wsGateway;
      if (!wsGateway?.pushToAdminSubscribers) return;
      wsGateway.pushToAdminSubscribers('user_updated', {
        type: 'user_updated',
        userId,
        change,
        ...extra,
        timestamp: new Date().toISOString(),
      });
    } catch { /* WS push is best-effort */ }
  };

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
        } catch (err: any) {
          request.log.error({ err }, 'Failed to set user password');
          return apiError(reply, 400, ErrorCodes.ADMIN_PASSWORD_UPDATE_FAILED, err?.message || 'Failed to update user password');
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
        const { invalidateVerifiedApiKeyCache } = await import('../services/api-key-service.js');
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
            const { invalidateAuthSessionCache } = await import('../lib/auth-session-cache.js');
            invalidateAuthSessionCache(userId);
          } catch { /* non-critical */ }
          try {
            const { invalidateVerifiedApiKeyCache } = await import('../services/api-key-service.js');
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
            const { invalidateVerifiedApiKeyCache } = await import('../services/api-key-service.js');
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
        const { getWsGateway } = await import('../websocket/gateway.js');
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

  // Get all nodes with details (requires node.read)
  app.get(
    '/nodes',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {

      if (!(checkPerm(request, 'node.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Node read permission required');
      }

      const { search } = request.query as {
        search?: string;
      };

      const searchQuery = typeof search === 'string' ? search.trim() : '';
      const where = searchQuery
        ? {
            OR: [
              { name: { contains: searchQuery, mode: 'insensitive' as const } },
              { hostname: { contains: searchQuery, mode: 'insensitive' as const } },
            ],
          }
        : undefined;

      const nodes = await prisma.node.findMany({
        where,
        omit: { secret: true },
        include: {
          location: true,
          servers: {
            take: 50,
            select: {
              id: true,
              name: true,
              status: true,
            },
          },
          _count: {
            select: {
              servers: true,
            },
          },
        },
      });

      return reply.send({ nodes });
    }
  );

  // Get all servers across nodes (requires server.read)
  app.get(
    '/servers',
    { preHandler: authenticate, schema: { summary: 'List admin servers', description: 'List servers across nodes with page/limit pagination.', tags: ['Admin'], querystring: { type: 'object', properties: { page: { type: 'integer', minimum: 1, maximum: 100000, default: 1 }, limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 }, status: { type: 'string' }, search: { type: 'string' }, owner: { type: 'string' } } }, response: { 200: { type: 'object', additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {

      if (!(checkPerm(request, 'server.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Server read permission required');
      }

      const { page = 1, limit = 20, status, search, owner } = request.query as {
        page?: number;
        limit?: number;
        status?: string;
        search?: string;
        owner?: string;
      };

      const pagination = parsePagination(page, limit, 20);
      const { skip } = pagination;

      const searchQuery = typeof search === 'string' ? search.trim() : '';
      const ownerQuery = typeof owner === 'string' ? owner.trim() : '';
      const ownerMatches = ownerQuery
        ? await prisma.user.findMany({
            where: {
              OR: [
                { username: { contains: ownerQuery, mode: 'insensitive' } },
                { email: { contains: ownerQuery, mode: 'insensitive' } },
              ],
            },
            select: { id: true },
            take: 50,
          })
        : [];
      const ownerFilterIds = ownerMatches.map((entry) => entry.id);
      if (ownerQuery && ownerFilterIds.length === 0) {
        return reply.send({
          servers: [],
          pagination: {
            page: pagination.page,
            limit: pagination.limit,
            total: 0,
            totalPages: 0,
          },
        });
      }
      const where = {
        ...(status ? { status } : {}),
        ...(searchQuery
          ? {
              OR: [
                { name: { contains: searchQuery, mode: 'insensitive' as const } },
                { id: { contains: searchQuery, mode: 'insensitive' as const } },
                { node: { name: { contains: searchQuery, mode: 'insensitive' as const } } },
              ],
            }
          : {}),
        ...(ownerFilterIds.length ? { ownerId: { in: ownerFilterIds } } : {}),
      };

        const [servers, total] = await Promise.all([
          prisma.server.findMany({
            where,
            skip,
             take: pagination.limit,
            include: {
              node: {
                select: {
                  id: true,
                  name: true,
                  hostname: true,
                },
              },
              template: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          }),
          prisma.server.count({ where }),
        ]);

        const ownerIds = Array.from(new Set(servers.map((server) => server.ownerId).filter(Boolean)));
        const owners = ownerIds.length
          ? await prisma.user.findMany({
              where: { id: { in: ownerIds } },
              select: { id: true, username: true, email: true },
            })
          : [];
        const ownerMap = new Map(owners.map((owner) => [owner.id, owner]));
        const serversWithOwners = servers.map((server) => ({
          ...server,
          owner: ownerMap.get(server.ownerId) ?? null,
        }));

      return reply.send({
        servers: serversWithOwners,
        pagination: {
             page: pagination.page,
             limit: pagination.limit,
          total,
          totalPages: Math.ceil(total / pagination.limit),
        },
      });
    }
  );

  // Bulk server actions (requires appropriate server permissions)
  app.post(
    '/servers/actions',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;

      const { serverIds, action, reason } = request.body as {
        serverIds?: string[];
        action?: 'start' | 'stop' | 'kill' | 'restart' | 'suspend' | 'unsuspend' | 'delete';
        reason?: string;
      };

      if (!serverIds || serverIds.length === 0) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'serverIds is required');
      }

      // Map actions to required permissions
      const actionPermissions: Record<string, string> = {
        start: 'server.start',
        stop: 'server.stop',
        kill: 'server.stop',
        restart: 'server.start',
        suspend: 'server.suspend',
        unsuspend: 'server.suspend',
        delete: 'server.delete',
      };
      // Keep the action's requiredPermission explicit for the scoped access
      // decision below; this also documents the permission ceiling contract.

      const requiredPerm = action ? actionPermissions[action] || 'server.read' : 'server.read';
      if (!(checkPerm(request, requiredPerm))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, `Server ${action} permission required`, {
          params: { action },
        });
      }

      // API-key scope: a key minted with a narrower set must not exercise
      // broader power actions (same contract as enforceKeyScope in servers/_helpers).
      const actorPerms: string[] = request.user?.permissions ?? [];
      if (request.user?.apiKeyId && !actorPerms.includes('*') && !actorPerms.includes('admin.write') && !actorPerms.includes(requiredPerm)) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'API key does not include the required permission', {
          params: { action, permission: requiredPerm },
        });
      }

      if (!Array.isArray(serverIds) || serverIds.length === 0) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'serverIds are required');
      }

      const uniqueServerIds = Array.from(new Set(serverIds.filter((id) => typeof id === 'string')));
      if (uniqueServerIds.length === 0) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'serverIds are required');
      }

      const allowedActions = new Set(['start', 'stop', 'kill', 'restart', 'suspend', 'unsuspend', 'delete']);
      if (!action || !allowedActions.has(action)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid action');
      }

      const servers = await prisma.server.findMany({
        where: { id: { in: uniqueServerIds } },
        select: {
          id: true, uuid: true, name: true, templateId: true, nodeId: true, ownerId: true,
          status: true, suspendedAt: true, environment: true, networkMode: true,
          suspensionReason: true,
          primaryIp: true, allocatedMemoryMb: true, allocatedCpuCores: true,
          allocatedDiskMb: true, primaryPort: true, portBindings: true,
          node: { select: { id: true, name: true, hostname: true, publicAddress: true, isOnline: true } },
          template: { select: { id: true, name: true, image: true, images: true, defaultImage: true, variables: true } },
        },
      });

      // Validate per-server access for non-admin users via decideServerAccess:
      // owner | explicit grant | admin | role permission | node.manage
      // (node assignment + node.update). Bare node access alone denies.
      const isAdmin = checkPerm(request, 'admin.write');
      if (!isAdmin) {
        const { resolveServerPermissions } = await import('../lib/permissions-catalog.js');
        const { decideServerAccess } = await import('../lib/server-access.js');
        const nodeAccess = new Map<string, Promise<boolean>>();
        const accessResults = await mapWithConcurrency(servers, async (server) => {
          let nodeAccessResult = nodeAccess.get(server.nodeId);
          if (!nodeAccessResult) {
            nodeAccessResult = hasNodeAccess(prisma, user.userId, server.nodeId);
            nodeAccess.set(server.nodeId, nodeAccessResult);
          }
          const [access, rolePerms, hasNode] = await Promise.all([
            prisma.serverAccess.findUnique({
              where: { userId_serverId: { userId: user.userId, serverId: server.id } },
              select: { permissions: true },
            }),
            resolveServerPermissions(user.userId, server.id, server.nodeId),
            nodeAccessResult,
          ]);
          const decision = decideServerAccess({
            isOwner: server.ownerId === user.userId,
            hasExplicitServerAccess: Boolean(access?.permissions.includes(requiredPerm)),
            rolePermissions: rolePerms,
            hasNodeAccess: hasNode,
            requiredPermission: requiredPerm,
          });
          return { server, allowed: decision.allowed };
        });
        const denied = accessResults.find((entry) => !entry.allowed);
        if (denied) {
          return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, `Cannot perform ${action} on server ${denied.server.id}: access denied`, {
            params: { action, serverId: denied.server.id },
          });
        }
      }

      const serverMap = new Map(servers.map((server) => [server.id, server]));
      const missing = uniqueServerIds.filter((id) => !serverMap.has(id));
      if (missing.length) {
        return apiError(reply, 404, ErrorCodes.NOT_FOUND, 'One or more servers were not found', {
          details: { missing },
        });
      }

      const gateway = app.wsGateway;
      const results = await mapWithConcurrency(servers, async (server) => {
          try {
            if (action === 'start') {
              if (!ServerStateMachine.canStart(server.status as ServerState)) {
                return { serverId: server.id, status: 'skipped', error: 'Invalid server state' };
              }
              if (!server.node?.isOnline) {
                return { serverId: server.id, status: 'skipped', error: 'Node is offline' };
              }
              if (!gateway) {
                return { serverId: server.id, status: 'failed', error: 'WebSocket gateway not available' };
              }
              const { message: startMessage, hostNetworkIpError } = buildServerStartMessage({
                type: 'start_server',
                server,
              });
              if (hostNetworkIpError) {
                return { serverId: server.id, status: 'failed', error: hostNetworkIpError };
              }
              const success = await gateway.sendToAgent(server.nodeId, startMessage);
              if (!success) {
                return { serverId: server.id, status: 'failed', error: 'Failed to send command to agent' };
              }
              await prisma.server.update({
                where: { id: server.id },
                data: { status: 'starting' },
              });
              if (gateway?.routeToClients) {
                void gateway.routeToClients(server.id, {
                  type: 'server_state_update',
                  serverId: server.id,
                  state: 'starting',
                  timestamp: Date.now(),
                }).catch(() => {});
              }
              await createAuditLog(user.userId, {
                action: 'server.start',
                resource: 'server',
                resourceId: server.id,
                request,
                details: buildServerAuditDetails(server, {
                  bulk: true,
                  bulkAction: action,
                  newStatus: 'starting',
                  nodeOnline: server.node?.isOnline,
                }),
              });
              return { serverId: server.id, status: 'success' };
            }

            if (action === 'stop') {
              if (!ServerStateMachine.canStop(server.status as ServerState)) {
                return { serverId: server.id, status: 'skipped', error: 'Invalid server state' };
              }
              if (!server.node?.isOnline) {
                return { serverId: server.id, status: 'skipped', error: 'Node is offline' };
              }
              if (!gateway) {
                return { serverId: server.id, status: 'failed', error: 'WebSocket gateway not available' };
              }
              const success = await gateway.sendToAgent(server.nodeId, {
                type: 'stop_server',
                serverId: server.id,
                serverUuid: server.uuid,
                template: server.template,
              });
              if (!success) {
                return { serverId: server.id, status: 'failed', error: 'Failed to send command to agent' };
              }
              await prisma.server.update({
                where: { id: server.id },
                data: { status: 'stopping' },
              });
              if (gateway?.routeToClients) {
                void gateway.routeToClients(server.id, {
                  type: 'server_state_update',
                  serverId: server.id,
                  state: 'stopping',
                  timestamp: Date.now(),
                }).catch(() => {});
              }
              await createAuditLog(user.userId, {
                action: 'server.stop',
                resource: 'server',
                resourceId: server.id,
                request,
                details: buildServerAuditDetails(server, {
                  bulk: true,
                  bulkAction: action,
                  force: false,
                  newStatus: 'stopping',
                }),
              });
              return { serverId: server.id, status: 'success' };
            }

            if (action === 'kill') {
              const canKill =
                ServerStateMachine.canStop(server.status as ServerState) ||
                server.status === ServerState.STOPPING;
              if (!canKill) {
                return { serverId: server.id, status: 'skipped', error: 'Invalid server state' };
              }
              if (!server.node?.isOnline) {
                return { serverId: server.id, status: 'skipped', error: 'Node is offline' };
              }
              if (!gateway) {
                return { serverId: server.id, status: 'failed', error: 'WebSocket gateway not available' };
              }
              const success = await gateway.sendToAgent(server.nodeId, {
                type: 'kill_server',
                serverId: server.id,
                serverUuid: server.uuid,
                template: server.template,
              });
              if (!success) {
                return { serverId: server.id, status: 'failed', error: 'Failed to send command to agent' };
              }
              await prisma.server.update({
                where: { id: server.id },
                data: { status: 'stopping' },
              });
              if (gateway?.routeToClients) {
                void gateway.routeToClients(server.id, {
                  type: 'server_state_update',
                  serverId: server.id,
                  state: 'stopping',
                  timestamp: Date.now(),
                }).catch(() => {});
              }
              await createAuditLog(user.userId, {
                action: 'server.kill',
                resource: 'server',
                resourceId: server.id,
                request,
                details: buildServerAuditDetails(server, {
                  bulk: true,
                  bulkAction: action,
                  force: true,
                  newStatus: 'stopping',
                }),
              });
              return { serverId: server.id, status: 'success' };
            }

            if (action === 'restart') {
              if (!ServerStateMachine.canRestart(server.status as ServerState)) {
                return { serverId: server.id, status: 'skipped', error: 'Invalid server state' };
              }
              if (!server.node?.isOnline) {
                return { serverId: server.id, status: 'skipped', error: 'Node is offline' };
              }
              if (!gateway) {
                return { serverId: server.id, status: 'failed', error: 'WebSocket gateway not available' };
              }
              if (server.status === ServerState.RUNNING) {
                await gateway.sendToAgent(server.nodeId, {
                  type: 'stop_server',
                  serverId: server.id,
                  serverUuid: server.uuid,
                  template: server.template,
                });
                await prisma.server.update({
                  where: { id: server.id },
                  data: { status: 'stopping' },
                });
                if (gateway?.routeToClients) {
                  void gateway.routeToClients(server.id, {
                    type: 'server_state_update',
                    serverId: server.id,
                    state: 'stopping',
                    timestamp: Date.now(),
                  }).catch(() => {});
                }
              }
              const { message: restartMessage, hostNetworkIpError } = buildServerStartMessage({
                type: 'restart_server',
                server,
              });
              if (hostNetworkIpError) {
                return { serverId: server.id, status: 'failed', error: hostNetworkIpError };
              }
              const success = await gateway.sendToAgent(server.nodeId, restartMessage);
              if (!success) {
                return { serverId: server.id, status: 'failed', error: 'Failed to send command to agent' };
              }
              await createAuditLog(user.userId, {
                action: 'server.restart',
                resource: 'server',
                resourceId: server.id,
                request,
                details: buildServerAuditDetails(server, {
                  bulk: true,
                  bulkAction: action,
                  wasRunning: server.status === ServerState.RUNNING,
                  newStatus: 'starting',
                }),
              });
              return { serverId: server.id, status: 'success' };
            }

            if (action === 'suspend') {
              if (server.suspendedAt) {
                return { serverId: server.id, status: 'skipped', error: 'Server already suspended' };
              }
              if ((server.status === 'running' || server.status === 'starting') && gateway) {
                if (!server.node?.isOnline) {
                  return { serverId: server.id, status: 'skipped', error: 'Node is offline' };
                }
                await gateway.sendToAgent(server.nodeId, {
                  type: 'stop_server',
                  serverId: server.id,
                  serverUuid: server.uuid,
                });
              }
              await prisma.server.update({
                where: { id: server.id },
                data: {
                  status: 'suspended',
                  suspendedAt: new Date(),
                  suspendedByUserId: user.userId,
                  suspensionReason: reason?.trim() || null,
                },
              });
              await createAuditLog(user.userId, {
                action: 'server.suspend',
                resource: 'server',
                resourceId: server.id,
                request,
                details: buildServerAuditDetails(server, {
                  bulk: true,
                  bulkAction: action,
                  reason: reason?.trim() || undefined,
                  newStatus: 'suspended',
                  previousStatus: server.status,
                }),
              });
              await prisma.serverLog.create({
                data: {
                  serverId: server.id,
                  stream: 'system',
                  data: `Server suspended${reason?.trim() ? `: ${reason.trim()}` : ''}`,
                },
              });

              // Broadcast server_suspended event for bulk action
              const wsGatewayBulkSuspend = (app as any).wsGateway;
              if (wsGatewayBulkSuspend?.pushToAdminSubscribers) {
                wsGatewayBulkSuspend.pushToAdminSubscribers('server_suspended', {
                  type: 'server_suspended',
                  serverId: server.id,
                  serverName: server.name,
                  nodeId: server.nodeId,
                  suspendedBy: user.userId,
                  timestamp: new Date().toISOString(),
                });
              }
              if (wsGatewayBulkSuspend?.pushToGlobalSubscribers) {
                wsGatewayBulkSuspend.pushToGlobalSubscribers('server_suspended', {
                  type: 'server_suspended',
                  serverId: server.id,
                  serverName: server.name,
                  nodeId: server.nodeId,
                  suspendedBy: user.userId,
                  timestamp: new Date().toISOString(),
                });
              }
              if (wsGatewayBulkSuspend?.routeToClients) {
                void wsGatewayBulkSuspend
                  .routeToClients(server.id, {
                    type: 'server_suspended',
                    serverId: server.id,
                    serverName: server.name,
                    nodeId: server.nodeId,
                    suspendedBy: user.userId,
                    timestamp: new Date().toISOString(),
                  })
                  .catch(() => {});
              }

              return { serverId: server.id, status: 'success' };
            }

            if (action === 'unsuspend') {
              if (!server.suspendedAt) {
                return { serverId: server.id, status: 'skipped', error: 'Server is not suspended' };
              }
              await prisma.server.update({
                where: { id: server.id },
                data: {
                  status: 'stopped',
                  suspendedAt: null,
                  suspendedByUserId: null,
                  suspensionReason: null,
                },
              });
              await createAuditLog(user.userId, {
                action: 'server.unsuspend',
                resource: 'server',
                resourceId: server.id,
                request,
                details: buildServerAuditDetails(server, {
                  bulk: true,
                  bulkAction: action,
                  previousSuspensionReason: server.suspensionReason ?? undefined,
                  newStatus: 'stopped',
                }),
              });
              await prisma.serverLog.create({
                data: {
                  serverId: server.id,
                  stream: 'system',
                  data: 'Server unsuspended',
                },
              });

              // Broadcast server_unsuspended event for bulk action
              const wsGatewayBulkUnsuspend = (app as any).wsGateway;
              if (wsGatewayBulkUnsuspend?.pushToAdminSubscribers) {
                wsGatewayBulkUnsuspend.pushToAdminSubscribers('server_unsuspended', {
                  type: 'server_unsuspended',
                  serverId: server.id,
                  serverName: server.name,
                  nodeId: server.nodeId,
                  unsuspendedBy: user.userId,
                  timestamp: new Date().toISOString(),
                });
              }
              if (wsGatewayBulkUnsuspend?.pushToGlobalSubscribers) {
                wsGatewayBulkUnsuspend.pushToGlobalSubscribers('server_unsuspended', {
                  type: 'server_unsuspended',
                  serverId: server.id,
                  serverName: server.name,
                  nodeId: server.nodeId,
                  unsuspendedBy: user.userId,
                  timestamp: new Date().toISOString(),
                });
              }
              if (wsGatewayBulkUnsuspend?.routeToClients) {
                void wsGatewayBulkUnsuspend
                  .routeToClients(server.id, {
                    type: 'server_unsuspended',
                    serverId: server.id,
                    serverName: server.name,
                    nodeId: server.nodeId,
                    unsuspendedBy: user.userId,
                    timestamp: new Date().toISOString(),
                  })
                  .catch(() => {});
              }

              return { serverId: server.id, status: 'success' };
            }

            if (action === 'delete') {
              if (isSuspensionEnforced() && server.suspendedAt && isSuspensionDeleteBlocked()) {
                return { serverId: server.id, status: 'skipped', error: 'Server is suspended' };
              }
              if (server.status !== 'stopped') {
                return { serverId: server.id, status: 'skipped', error: 'Server must be stopped' };
              }

              // Drop provisioned MySQL databases BEFORE cascade-deleting the Server row,
              // otherwise host-side DB/user rows are orphaned permanently.
              const { dropDatabase } = await import('../services/mysql.js');
              const serverDatabases = await prisma.serverDatabase.findMany({
                where: { serverId: server.id },
                include: { host: true },
              });
              const dbDropFailures: Array<{ id: string; name: string; error: string }> = [];
              for (const database of serverDatabases) {
                try {
                  await dropDatabase(database.host, database.name, database.username);
                } catch (error: any) {
                  const msg = describeError(error);
                  dbDropFailures.push({ id: database.id, name: database.name, error: msg });
                  app.log?.warn?.({
                    serverId: server.id,
                    databaseId: database.id,
                    error: msg,
                  }, 'Failed to drop server database during admin bulk delete — continuing');
                  captureSystemError({
                    level: 'warn',
                    component: 'AdminRoutes',
                    message: `dropDatabase failed during admin bulk delete: ${msg}`,
                    metadata: {
                      serverId: server.id,
                      databaseId: database.id,
                      databaseName: database.name,
                    },
                  }).catch(() => {});
                }
              }

              // Best-effort agent cleanup before cascade delete.
              const wsGatewayDel = (app as any).wsGateway;
              let agentOffline = false;
              if (wsGatewayDel && server.nodeId) {
                if (wsGatewayDel.removeDiscoveredContainer) {
                  wsGatewayDel.removeDiscoveredContainer(server.nodeId, server.id);
                }
                if (typeof wsGatewayDel.sendToAgent === 'function') {
                  const sent = await wsGatewayDel.sendToAgent(server.nodeId, {
                    type: 'delete_server',
                    serverId: server.id,
                    serverUuid: server.uuid,
                  });
                  if (!sent) {
                    agentOffline = true;
                    app.log?.warn?.({
                      serverId: server.id,
                      nodeId: server.nodeId,
                    }, 'Agent offline during admin bulk delete — container cleanup skipped');
                  }
                }
              }

              // Per-server viewers get server_deleted while the row still
              // exists — routeToClients re-checks access against it, so a push
              // after the delete below would be dropped.
              const wsGatewayBeforeDelete = (app as any).wsGateway;
              if (wsGatewayBeforeDelete?.routeToClients) {
                void wsGatewayBeforeDelete
                  .routeToClients(server.id, {
                    type: 'server_deleted',
                    serverId: server.id,
                    serverName: server.name,
                    nodeId: server.nodeId,
                    deletedBy: user.userId,
                    timestamp: new Date().toISOString(),
                  })
                  .catch(() => {});
              }

              await prisma.$transaction(async (tx) => {
                await releaseIpForServer(tx, server.id);
                await tx.server.delete({ where: { id: server.id } });
              }, { maxWait: 10_000, timeout: 60_000 });

              await createAuditLog(user.userId, {
                action: 'server.delete',
                resource: 'server',
                resourceId: server.id,
                request,
                details: buildServerAuditDetails(server, {
                  bulk: true,
                  bulkAction: action,
                  serverName: server.name,
                  ...(agentOffline ? { agentCleanup: false, warning: 'agent offline' } : { agentCleanup: true }),
                  ...(dbDropFailures.length > 0
                    ? { databaseWarnings: dbDropFailures }
                    : {}),
                }),
              });

              const wsGateway = (app as any).wsGateway;
              if (wsGateway?.pushToAdminSubscribers) {
                wsGateway.pushToAdminSubscribers('server_deleted', { type: 'server_deleted', serverId: server.id, serverName: server.name, nodeId: server.nodeId, deletedBy: user.userId, timestamp: new Date().toISOString() });
              }
              if (wsGateway?.pushToGlobalSubscribers) {
                wsGateway.pushToGlobalSubscribers('server_deleted', { type: 'server_deleted', serverId: server.id, serverName: server.name, nodeId: server.nodeId, deletedBy: user.userId, timestamp: new Date().toISOString() });
              }
              return {
                serverId: server.id,
                status: 'success',
                ...(agentOffline ? { agentCleanup: false } : {}),
                ...(dbDropFailures.length > 0
                  ? {
                      databaseWarnings: dbDropFailures,
                      warning: `${dbDropFailures.length} database(s) could not be dropped on the host and may need manual cleanup.`,
                    }
                  : {}),
              };
            }

            return { serverId: server.id, status: 'skipped', error: 'Unsupported action' };
          } catch (error: any) {
            return {
              serverId: server.id,
              status: 'failed',
              error: error?.message || 'Action failed',
            };
          }
        });

      const summary = results.reduce(
        (acc, entry) => {
          acc[entry.status] = (acc[entry.status] || 0) + 1;
          return acc;
        },
        {} as Record<string, number>,
      );

      return reply.send({ success: true, results, summary });
    },
  );

  // Get audit logs (requires admin.read)
  app.get(
    '/audit-logs',
    {
      preHandler: authenticate,
      schema: {
        summary: 'List audit logs',
        description:
          'Paginated audit log with optional user/action/resource/date filters and a free-text `q` searched across action, resource, ids, actor and stored details.',
        tags: ['Admin'],
        querystring: {
          type: 'object',
          properties: {
            page: { type: 'integer', minimum: 1, maximum: 100000, default: 1 },
            limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
            userId: { type: 'string' },
            action: { type: 'string' },
            resource: { type: 'string' },
            from: { type: 'string' },
            to: { type: 'string' },
            q: { type: 'string' },
          },
        },
        response: { 200: { type: 'object', additionalProperties: true } },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {

      if (!(checkPerm(request, 'admin.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin read permission required');
      }

      const {
        page = 1,
        limit = 50,
        userId,
        action,
        resource,
        from,
        to,
        q,
      } = request.query as {
        page?: number;
        limit?: number;
        userId?: string;
        action?: string;
        resource?: string;
        from?: string;
        to?: string;
        q?: string;
      };

      const pagination = parsePagination(page, limit, 50);
      const { skip } = pagination;

      const where: any = {};
      if (userId) where.userId = userId;
      // Prefix match uses the (action, timestamp) B-tree; substring matching
      // would force a full scan. Free-text q search keeps its trigram index.
      if (action) where.action = { startsWith: action };
      if (resource) where.resource = resource;
      // Free-text search runs as one parameterized SQL predicate (including
      // the JSON details text) instead of a full-table id pre-query plus a
      // 5000-parameter IN list. The list itself is still capped to one page.
      const search = typeof q === 'string' ? q.trim() : '';
      let searchWhereSql: Prisma.Sql | null = null;
      if (search) {
        const pattern = `%${search}%`;
        const conditions: Prisma.Sql[] = [];
        if (userId) conditions.push(Prisma.sql`"userId" = ${userId}`);
        if (action) conditions.push(Prisma.sql`"action" LIKE ${`%${action}%`}`);
        if (resource) conditions.push(Prisma.sql`"resource" = ${resource}`);
        if (from || to) {
          const parsedFrom = from ? new Date(from) : undefined;
          const parsedTo = to ? new Date(to) : undefined;
          if (parsedFrom && Number.isNaN(parsedFrom.getTime())) {
            return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid from timestamp');
          }
          if (parsedTo && Number.isNaN(parsedTo.getTime())) {
            return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid to timestamp');
          }
          if (parsedFrom) conditions.push(Prisma.sql`"timestamp" >= ${parsedFrom}`);
          if (parsedTo) conditions.push(Prisma.sql`"timestamp" <= ${parsedTo}`);
        }
        conditions.push(Prisma.sql`(
          "action" ILIKE ${pattern}
          OR "resource" ILIKE ${pattern}
          OR "resourceId" ILIKE ${pattern}
          OR "userId" ILIKE ${pattern}
          OR "details"::text ILIKE ${pattern}
          OR EXISTS (
            SELECT 1 FROM "User" u
            WHERE u.id = "AuditLog"."userId"
              AND (u.username ILIKE ${pattern} OR u.email ILIKE ${pattern})
          )
        )`);
        searchWhereSql = Prisma.join(conditions, ' AND ');
      }
      if (!searchWhereSql && (from || to)) {
        const parsedFrom = from ? new Date(from) : undefined;
        const parsedTo = to ? new Date(to) : undefined;
        if (parsedFrom && Number.isNaN(parsedFrom.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid from timestamp');
        }
        if (parsedTo && Number.isNaN(parsedTo.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid to timestamp');
        }
        where.timestamp = {
          ...(parsedFrom ? { gte: parsedFrom } : {}),
          ...(parsedTo ? { lte: parsedTo } : {}),
        };
      }

      let logs: any[];
      let total: number;
      if (searchWhereSql) {
        const [idRows, countRows] = await Promise.all([
          prisma.$queryRaw<Array<{ id: string }>>`
            SELECT "id" FROM "AuditLog"
            WHERE ${searchWhereSql}
            ORDER BY "timestamp" DESC
            LIMIT ${pagination.limit} OFFSET ${skip}
          `,
          prisma.$queryRaw<Array<{ count: bigint }>>`
            SELECT COUNT(*)::bigint AS count FROM "AuditLog" WHERE ${searchWhereSql}
          `,
        ]);
        total = Number(countRows[0]?.count ?? 0);
        const ids = idRows.map((row) => row.id);
        const rows = ids.length
          ? await prisma.auditLog.findMany({
              where: { id: { in: ids } },
              include: {
                user: { select: { id: true, username: true, email: true } },
              },
            })
          : [];
        const byId = new Map(rows.map((row) => [row.id, row] as const));
        logs = ids.map((id) => byId.get(id)).filter(Boolean) as typeof rows;
      } else {
        [logs, total] = await Promise.all([
          prisma.auditLog.findMany({
            where,
            skip,
            take: pagination.limit,
            include: {
              user: {
                select: {
                  id: true,
                  username: true,
                  email: true,
                },
              },
            },
            orderBy: {
              timestamp: 'desc',
            },
          }),
          prisma.auditLog.count({ where }),
        ]);
      }

      // Expose details under both `details` and `metadata` so FE/clients never miss payload.
      return reply.send({
        logs: logs.map((log) => ({
          ...log,
          details: log.details ?? null,
          metadata: log.details ?? null,
          // Convenience top-level IP when present in details
          ipAddress:
            (log.details && typeof log.details === 'object' && !Array.isArray(log.details)
              ? ((log.details as any).ip || (log.details as any)?._request?.ip)
              : null) ?? null,
        })),
        pagination: {
           page: pagination.page,
           limit: pagination.limit,
          total,
           totalPages: Math.ceil(total / pagination.limit),
        },
      });
    }
  );

  // Export audit logs (read-only download — admin.read per TARGET §2.1,
  // consistent with /system-errors/export)
  app.get(
    '/audit-logs/export',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {

      if (!(checkPerm(request, 'admin.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin read permission required');
      }

      const {
        userId,
        action,
        resource,
        from,
        to,
        format = 'csv',
      } = request.query as {
        userId?: string;
        action?: string;
        resource?: string;
        from?: string;
        to?: string;
        format?: string;
      };

      const where: any = {};
      if (userId) where.userId = userId;
      // Prefix match uses the (action, timestamp) B-tree; substring matching
      // would force a full scan. Free-text q search keeps its trigram index.
      if (action) where.action = { startsWith: action };
      if (resource) where.resource = resource;
      if (from || to) {
        const parsedFrom = from ? new Date(from) : undefined;
        const parsedTo = to ? new Date(to) : undefined;
        if (parsedFrom && Number.isNaN(parsedFrom.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid from timestamp');
        }
        if (parsedTo && Number.isNaN(parsedTo.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid to timestamp');
        }
        where.timestamp = {
          ...(parsedFrom ? { gte: parsedFrom } : {}),
          ...(parsedTo ? { lte: parsedTo } : {}),
        };
      }

      const logs = await prisma.auditLog.findMany({
        where,
        include: {
          user: {
            select: {
              id: true,
              username: true,
              email: true,
            },
          },
        },
        orderBy: { timestamp: 'desc' },
        take: 2000,
      });

      if (format !== 'csv' && format !== 'json') {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid export format');
      }

      if (format === 'json') {
        return reply.type('application/json').send({ logs });

      }

      const rows = ['id,timestamp,action,resource,resourceId,userId,username,email,details'];
      for (const log of logs) {
        const details = log.details ? JSON.stringify(log.details).replace(/"/g, '""') : '';
        rows.push(
          [
            log.id,
            log.timestamp.toISOString(),
            log.action,
            log.resource,
            log.resourceId ?? '',
            log.userId ?? '',
            log.user?.username ?? '',
            log.user?.email ?? '',
            `"${details}"`,
          ].join(','),
        );
      }
      return reply.type('text/csv').send(rows.join('\n'));
    }
  );

  // Get system errors (requires admin.read)
  app.get(
    '/system-errors',
    { preHandler: authenticate, schema: { summary: 'List system errors', description: 'List captured system errors with page/limit pagination.', tags: ['Admin'], querystring: { type: 'object', properties: { page: { type: 'integer', minimum: 1, maximum: 100000, default: 1 }, limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 }, level: { type: 'string' }, component: { type: 'string' }, nodeId: { type: 'string' }, resolved: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' } } }, response: { 200: { type: 'object', additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {

      if (!(checkPerm(request, 'admin.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin read permission required');
      }

      const {
        page = 1,
        limit = 50,
        level,
        component,
        nodeId,
        resolved,
        from,
        to,
      } = request.query as {
        page?: number;
        limit?: number;
        level?: string;
        component?: string;
        nodeId?: string;
        resolved?: string;
        from?: string;
        to?: string;
      };

      const pagination = parsePagination(page, limit, 50);
      const { skip } = pagination;

      const where: any = {};
      if (level) where.level = level;
      if (component) where.component = { contains: component };
      if (nodeId) where.nodeId = { contains: nodeId };
      if (resolved !== undefined) where.resolved = resolved === 'true';
      if (from || to) {
        const parsedFrom = from ? new Date(from) : undefined;
        const parsedTo = to ? new Date(to) : undefined;
        if (parsedFrom && Number.isNaN(parsedFrom.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid from timestamp');
        }
        if (parsedTo && Number.isNaN(parsedTo.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid to timestamp');
        }
        where.createdAt = {
          ...(parsedFrom ? { gte: parsedFrom } : {}),
          ...(parsedTo ? { lte: parsedTo } : {}),
        };
      }

      const [errors, total] = await Promise.all([
        prisma.systemError.findMany({
          where,
          skip,
            take: pagination.limit,
          orderBy: {
            createdAt: 'desc',
          },
        }),
        prisma.systemError.count({ where }),
      ]);

      return reply.send({
        errors,
        pagination: {
          page: pagination.page,
          limit: pagination.limit,
          total,
          totalPages: Math.ceil(total / pagination.limit),
        },
      });
    }
  );

  // Export system errors (requires admin.read)
  app.get(
    '/system-errors/export',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(checkPerm(request, 'admin.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin read permission required');
      }

      const {
        level,
        component,
        nodeId,
        resolved,
        from,
        to,
        format = 'json',
      } = request.query as {
        level?: string;
        component?: string;
        nodeId?: string;
        resolved?: string;
        from?: string;
        to?: string;
        format?: string;
      };

      if (format !== 'json' && format !== 'markdown') {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid export format');
      }

      const where: any = {};
      if (level) where.level = level;
      if (component) where.component = { contains: component };
      if (nodeId) where.nodeId = { contains: nodeId };
      if (resolved !== undefined) where.resolved = resolved === 'true';
      if (from || to) {
        const parsedFrom = from ? new Date(from) : undefined;
        const parsedTo = to ? new Date(to) : undefined;
        if (parsedFrom && Number.isNaN(parsedFrom.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid from timestamp');
        }
        if (parsedTo && Number.isNaN(parsedTo.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid to timestamp');
        }
        where.createdAt = {
          ...(parsedFrom ? { gte: parsedFrom } : {}),
          ...(parsedTo ? { lte: parsedTo } : {}),
        };
      }

      const errors = await prisma.systemError.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: 5000,
      });

      if (format === 'json') {
        return reply.send({
          exportedAt: new Date().toISOString(),
          count: errors.length,
          filters: { level, component, nodeId, resolved, from, to },
          errors,
        });

      }

      const fence = (value: string) => value.replace(/```/g, "'''");
      const lines: string[] = [];
      lines.push(`# System Errors Export`);
      lines.push(``);
      lines.push(`Exported: ${new Date().toISOString()}`);
      lines.push(`Count: ${errors.length}`);
      lines.push(``);
      for (const error of errors) {
        lines.push(`## [${error.level}] ${error.component}`);
        lines.push(`- ID: ${error.id}`);
        lines.push(`- Status: ${error.resolved ? 'Resolved' : 'Unresolved'}`);
        lines.push(`- Timestamp: ${error.createdAt.toISOString()}`);
        if (error.requestId) lines.push(`- Request ID: ${error.requestId}`);
        if (error.userId) lines.push(`- User ID: ${error.userId}`);
        if (error.nodeId) lines.push(`- Node ID: ${error.nodeId}`);
        lines.push(``);
        lines.push(`Message:`);
        lines.push('```');
        lines.push(fence(error.message));
        lines.push('```');
        if (error.stack) {
          lines.push(``);
          lines.push(`Stack:`);
          lines.push('```');
          lines.push(fence(error.stack));
          lines.push('```');
        }
        if (error.metadata && typeof error.metadata === 'object' && Object.keys(error.metadata as object).length > 0) {
          lines.push(``);
          lines.push(`Metadata:`);
          lines.push('```json');
          lines.push(fence(JSON.stringify(error.metadata, null, 2)));
          lines.push('```');
        }
        lines.push(``);
        lines.push(`---`);
        lines.push(``);
      }
      return reply.type('text/markdown').send(lines.join('\n'));
    }
  );

  // Download a full troubleshooting bundle as a redacted ZIP (requires admin.read).
  // Contains panel container logs, system errors, node agent logs and per-server
  // console output for a time window. Admin-only: it crosses tenant boundaries by
  // design. Every section is best-effort — an unreachable node or a missing
  // container runtime becomes a manifest warning instead of failing the export.
  app.get(
    '/diagnostics/export',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(checkPerm(request, 'admin.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin read permission required');
      }

      const query = request.query as Record<string, string | undefined>;

      const now = new Date();
      let from: Date;
      let to: Date;
      if (query.from) {
        from = new Date(query.from);
        if (Number.isNaN(from.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid from timestamp');
        }
        to = query.to ? new Date(query.to) : now;
        if (Number.isNaN(to.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid to timestamp');
        }
      } else {
        const parsedHours = Number.parseInt(query.hours ?? '', 10);
        const hours = Number.isFinite(parsedHours) ? Math.min(Math.max(parsedHours, 1), 720) : 24;
        to = now;
        from = new Date(now.getTime() - hours * 3_600_000);
      }
      if (from.getTime() >= to.getTime()) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'from must be earlier than to');
      }

      if (query.redaction !== undefined && query.redaction !== 'standard' && query.redaction !== 'strict') {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid redaction mode');
      }
      const redaction = query.redaction === 'strict' ? 'strict' : 'standard';

      let sections: Set<DiagnosticsSection>;
      if (!query.sections || query.sections.trim() === '') {
        sections = new Set(DIAGNOSTICS_SECTIONS);
      } else {
        const requested = query.sections.split(',').map((value) => value.trim()).filter(Boolean);
        const invalid = requested.filter(
          (value) => !(DIAGNOSTICS_SECTIONS as readonly string[]).includes(value),
        );
        if (invalid.length > 0) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, `Invalid sections: ${invalid.join(', ')}`);
        }
        sections = new Set(requested as DiagnosticsSection[]);
      }

      // Selection helpers: `all` (default) or `none`, else an explicit id list.
      const resolveSelection = <T extends { id: string }>(
        all: T[],
        param: string | undefined,
      ): { items: T[] } | { invalid: string[] } => {
        const value = param?.trim();
        if (!value || value === 'all') return { items: all };
        if (value === 'none') return { items: [] };
        const ids = value.split(',').map((id) => id.trim()).filter(Boolean);
        const invalid = ids.filter((id) => !all.some((item) => item.id === id));
        if (invalid.length > 0) return { invalid };
        return { items: all.filter((item) => ids.includes(item.id)) };
      };

      let nodeTargets: DiagnosticsNodeTarget[] = [];
      if (sections.has('nodes')) {
        const nodes = await prisma.node.findMany({
          select: { id: true, name: true, isOnline: true },
          orderBy: { name: 'asc' },
        });
        const selection = resolveSelection(nodes, query.nodes);
        if ('invalid' in selection) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, `Unknown node ids: ${selection.invalid.join(', ')}`);
        }
        nodeTargets = selection.items.map((node) => ({
          id: node.id,
          name: node.name,
          online: node.isOnline,
        }));
      }

      let serverTargets: DiagnosticsServerTarget[] = [];
      if (sections.has('servers')) {
        const servers = await prisma.server.findMany({
          select: { id: true, name: true, uuid: true, nodeId: true },
          orderBy: { name: 'asc' },
        });
        const selection = resolveSelection(servers, query.servers);
        if ('invalid' in selection) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, `Unknown server ids: ${selection.invalid.join(', ')}`);
        }
        // Reading `.env` goes through the node agent; knowing liveness up front
        // avoids a 60s tunnel timeout per server on an offline node.
        const onlineByNode = new Map<string, boolean>();
        if (sections.has('env')) {
          const nodes = await prisma.node.findMany({ select: { id: true, isOnline: true } });
          for (const node of nodes) onlineByNode.set(node.id, node.isOnline);
        }
        serverTargets = selection.items.map((server) => ({
          id: server.id,
          name: server.name,
          uuid: server.uuid,
          nodeId: server.nodeId,
          includeEnv: true,
          nodeOnline: onlineByNode.get(server.nodeId),
        }));
      }

      let entries;
      try {
        const result = await collectDiagnostics(
          {
            prisma,
            wsGateway: (app as any).wsGateway,
            fileTunnel: (app as any).fileTunnel,
            logger: request.log,
          },
          {
            from,
            to,
            redaction,
            sections,
            nodes: nodeTargets,
            servers: serverTargets,
            actor: { userId: request.user.userId, username: request.user.username },
          },
        );
        entries = result.entries;
        for (const warning of result.manifest.warnings) {
          request.log.warn({ warning }, 'Diagnostics bundle warning');
        }
      } catch (error: any) {
        captureSystemError({
          level: 'error',
          component: 'AdminRoutes',
          message: `Failed to build diagnostics bundle: ${describeError(error)}`,
          stack: error?.stack,
          userId: request.user.userId,
        }).catch(() => {});
        request.log.error({ err: error }, 'Failed to build diagnostics bundle');
        return apiError(reply, 500, ErrorCodes.INTERNAL_ERROR, 'Failed to build diagnostics bundle');
      }

      const archive = createDiagnosticsArchive(entries);
      archive.on('error', (error: Error) => {
        request.log.error({ err: error }, 'Diagnostics archive stream failed');
        reply.raw.destroy(error);
      });

      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      reply.header('Content-Type', 'application/zip');
      reply.header('Content-Disposition', `attachment; filename="catalyst-diagnostics-${stamp}.zip"`);
      return reply.send(archive);
    }
  );

  // Resolve a system error (requires admin.write)
  app.post(
    '/system-errors/:id/resolve',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {

      if (!(checkPerm(request, 'admin.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin write permission required');
      }

      const { id } = request.params as { id: string };

      const error = await prisma.systemError.findUnique({ where: { id } });
      if (!error) {
        return apiError(reply, 404, ErrorCodes.ADMIN_SYSTEM_ERROR_NOT_FOUND, 'System error not found');
      }

      const updated = await prisma.systemError.update({
        where: { id },
        data: { resolved: true },
      });

      const wsGatewaySysErr = (app as any).wsGateway;
      if (wsGatewaySysErr?.pushToAdminSubscribers) {
        wsGatewaySysErr.pushToAdminSubscribers('system_error_resolved', {
          type: 'system_error_resolved',
          errorId: id,
          timestamp: new Date().toISOString(),
        });
      }

      return reply.send({ success: true, error: updated });
    }
  );

  // Resolve all matching system errors (requires admin.write)
  app.post(
    '/system-errors/resolve-all',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(checkPerm(request, 'admin.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin write permission required');
      }

      const { level, component, nodeId, resolved, from, to } = (request.body ?? {}) as {
        level?: string;
        component?: string;
        nodeId?: string;
        resolved?: string | boolean;
        from?: string;
        to?: string;
      };

      const where: any = {};
      if (level) where.level = level;
      if (component) where.component = { contains: component };
      if (nodeId) where.nodeId = { contains: nodeId };
      if (resolved !== undefined && resolved !== '' && resolved !== null) {
        where.resolved = resolved === true || resolved === 'true';
      } else {
        where.resolved = false;
      }
      if (from || to) {
        const parsedFrom = from ? new Date(from) : undefined;
        const parsedTo = to ? new Date(to) : undefined;
        if (parsedFrom && Number.isNaN(parsedFrom.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid from timestamp');
        }
        if (parsedTo && Number.isNaN(parsedTo.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid to timestamp');
        }
        where.createdAt = {
          ...(parsedFrom ? { gte: parsedFrom } : {}),
          ...(parsedTo ? { lte: parsedTo } : {}),
        };
      }

      // Count + a bounded sample of affected ids: never load or broadcast the
      // whole matching id set to every admin SSE subscriber.
      const { sampleIds, resolvedCount } = await prisma.$transaction(async (tx) => {
        const sample = await tx.systemError.findMany({
          where,
          select: { id: true },
          take: 100,
          orderBy: { createdAt: 'desc' },
        });
        const result = await tx.systemError.updateMany({
          where,
          data: { resolved: true },
        });
        return { sampleIds: sample.map((entry) => entry.id), resolvedCount: result.count };
      });

      const wsGatewayResolveAll = (app as any).wsGateway;
      if (wsGatewayResolveAll?.pushToAdminSubscribers) {
        wsGatewayResolveAll.pushToAdminSubscribers('system_error_resolved', {
          type: 'system_error_resolved',
          errorIds: sampleIds,
          errorIdsSample: true,
          resolvedCount,
          timestamp: new Date().toISOString(),
        });
      }

      return reply.send({ success: true, resolvedCount });
    }
  );

  // Security settings (admin only)
  app.get(
    '/security-settings',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {

      if (!(checkPerm(request, 'admin.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin read permission required');
      }

      const settings = await getSecuritySettings();
      return reply.send(serialize({ success: true, data: settings }));
    }
  );

  app.put(
    '/security-settings',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;

      if (!(checkPerm(request, 'admin.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin write permission required');
      }

      const {
        authRateLimitMax = DEFAULT_SECURITY_SETTINGS.authRateLimitMax,
        authRateLimitWindowMs = DEFAULT_SECURITY_SETTINGS.authRateLimitWindowMs,
        fileRateLimitMax = DEFAULT_SECURITY_SETTINGS.fileRateLimitMax,
        fileRateLimitWindowMs = DEFAULT_SECURITY_SETTINGS.fileRateLimitWindowMs,
        consoleRateLimitMax = DEFAULT_SECURITY_SETTINGS.consoleRateLimitMax,
        consoleRateLimitWindowMs = DEFAULT_SECURITY_SETTINGS.consoleRateLimitWindowMs,
        consoleOutputLinesMax = DEFAULT_SECURITY_SETTINGS.consoleOutputLinesMax,
        consoleOutputByteLimitBytes = DEFAULT_SECURITY_SETTINGS.consoleOutputByteLimitBytes,
        agentMessageMax = DEFAULT_SECURITY_SETTINGS.agentMessageMax,
        agentMetricsMax = DEFAULT_SECURITY_SETTINGS.agentMetricsMax,
        serverMetricsMax = DEFAULT_SECURITY_SETTINGS.serverMetricsMax,
        lockoutMaxAttempts = DEFAULT_SECURITY_SETTINGS.lockoutMaxAttempts,
        lockoutWindowMinutes = DEFAULT_SECURITY_SETTINGS.lockoutWindowMinutes,
        lockoutDurationMinutes = DEFAULT_SECURITY_SETTINGS.lockoutDurationMinutes,
        auditRetentionDays = DEFAULT_SECURITY_SETTINGS.auditRetentionDays,
        maxBufferMb = DEFAULT_SECURITY_SETTINGS.maxBufferMb,
        fileTunnelRateLimitMax = DEFAULT_SECURITY_SETTINGS.fileTunnelRateLimitMax,
        fileTunnelRateLimitWindowMs = DEFAULT_SECURITY_SETTINGS.fileTunnelRateLimitWindowMs,
        fileTunnelMaxUploadMb = DEFAULT_SECURITY_SETTINGS.fileTunnelMaxUploadMb,
        fileTunnelMaxPendingPerNode = DEFAULT_SECURITY_SETTINGS.fileTunnelMaxPendingPerNode,
        fileTunnelConcurrentMax = DEFAULT_SECURITY_SETTINGS.fileTunnelConcurrentMax,
        requireEmailVerification = DEFAULT_SECURITY_SETTINGS.requireEmailVerification,
        registrationEnabled = DEFAULT_SECURITY_SETTINGS.registrationEnabled,
        sftpPermanentTokensEnabled = DEFAULT_SECURITY_SETTINGS.sftpPermanentTokensEnabled,
      } = request.body as Partial<typeof DEFAULT_SECURITY_SETTINGS>;

      const numericFields = [
        authRateLimitMax,
        fileRateLimitMax,
        consoleRateLimitMax,
        consoleOutputLinesMax,
        consoleOutputByteLimitBytes,
        agentMessageMax,
        agentMetricsMax,
        serverMetricsMax,
        lockoutMaxAttempts,
        lockoutWindowMinutes,
        lockoutDurationMinutes,
        auditRetentionDays,
        maxBufferMb,
        fileTunnelRateLimitMax,
        fileTunnelMaxUploadMb,
        fileTunnelMaxPendingPerNode,
        fileTunnelConcurrentMax,
      ];
      if (numericFields.some((value) => !Number.isFinite(value) || Number(value) <= 0)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Security settings must be positive numbers');
      }
      if (Number(fileTunnelMaxUploadMb) > MAX_UPLOAD_MB_CEILING) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, `Max upload size cannot exceed ${MAX_UPLOAD_MB_CEILING}MB`, {
          params: { maxMb: MAX_UPLOAD_MB_CEILING },
        });
      }

      const windowFields = [authRateLimitWindowMs, fileRateLimitWindowMs, consoleRateLimitWindowMs, fileTunnelRateLimitWindowMs];
      if (windowFields.some((value) => !Number.isFinite(value) || !isValidTimeWindowMs(Number(value)))) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Time windows must be valid (1000, 60000, 3600000, 86400000, or 2592000000 ms)');
      }

      // Email verification requires SMTP to be configured. When mail is not
      // set up we silently downgrade the flag to false rather than rejecting the
      // whole payload — a stale client toggle must not block unrelated security
      // edits (rate limits, lockouts, file tunnel, …). The UI derives the toggle
      // to always be off in this state, so a hard error here only ever surfaced
      // as an unexplained failed save.
      const mailConfigured = await isMailConfigured();
      const effectiveRequireEmailVerification =
        Boolean(requireEmailVerification) && mailConfigured;

      await upsertSecuritySettings({
        authRateLimitMax: Number(authRateLimitMax),
        authRateLimitWindowMs: Number(authRateLimitWindowMs),
        fileRateLimitMax: Number(fileRateLimitMax),
        fileRateLimitWindowMs: Number(fileRateLimitWindowMs),
        consoleRateLimitMax: Number(consoleRateLimitMax),
        consoleRateLimitWindowMs: Number(consoleRateLimitWindowMs),
        consoleOutputLinesMax: Number(consoleOutputLinesMax),
        consoleOutputByteLimitBytes: Number(consoleOutputByteLimitBytes),
        agentMessageMax: Number(agentMessageMax),
        agentMetricsMax: Number(agentMetricsMax),
        serverMetricsMax: Number(serverMetricsMax),
        lockoutMaxAttempts: Number(lockoutMaxAttempts),
        lockoutWindowMinutes: Number(lockoutWindowMinutes),
        lockoutDurationMinutes: Number(lockoutDurationMinutes),
        auditRetentionDays: Number(auditRetentionDays),
        maxBufferMb: Number(maxBufferMb),
        fileTunnelRateLimitMax: Number(fileTunnelRateLimitMax),
        fileTunnelRateLimitWindowMs: Number(fileTunnelRateLimitWindowMs),
        fileTunnelMaxUploadMb: sanitizeMaxUploadMb(Number(fileTunnelMaxUploadMb)),
        fileTunnelMaxPendingPerNode: Number(fileTunnelMaxPendingPerNode),
        fileTunnelConcurrentMax: Number(fileTunnelConcurrentMax),
        requireEmailVerification: effectiveRequireEmailVerification,
        registrationEnabled: Boolean(registrationEnabled),
        sftpPermanentTokensEnabled: Boolean(sftpPermanentTokensEnabled),
      });

      await createAuditLog(user.userId, {
        request,
        action: 'security.settings.update',
        resource: 'system',
        details: {
          authRateLimitMax,
          authRateLimitWindowMs,
          fileRateLimitMax,
          fileRateLimitWindowMs,
          consoleRateLimitMax,
          consoleRateLimitWindowMs,
          consoleOutputLinesMax,
          consoleOutputByteLimitBytes,
          agentMessageMax,
          agentMetricsMax,
          serverMetricsMax,
          lockoutMaxAttempts,
          lockoutWindowMinutes,
          lockoutDurationMinutes,
          auditRetentionDays,
          maxBufferMb,
          fileTunnelRateLimitMax,
          fileTunnelRateLimitWindowMs,
          fileTunnelMaxUploadMb,
          fileTunnelMaxPendingPerNode,
          fileTunnelConcurrentMax,
          requireEmailVerification: effectiveRequireEmailVerification,
          registrationEnabled,
          sftpPermanentTokensEnabled: Boolean(sftpPermanentTokensEnabled),
        },
      });

      try {
        const wsGateway = (app as any).wsGateway;
        const maxUploadBytes = maxUploadBytesFromMb(Number(fileTunnelMaxUploadMb));
        wsGateway?.broadcastToAgents?.({ type: 'file_upload_limit', maxUploadBytes });
        wsGateway?.pushToAdminSubscribers('security_settings_updated', { updatedBy: user.userId });
      } catch { /* ignore — WS push is best-effort */ }
      return reply.send({ success: true });
    }
  );

  // Panel-hosted MCP settings (admin only). The toggle takes effect
  // immediately on every worker/host via config-cache invalidation — no
  // restart. The endpoint itself 404s while disabled.
  app.get(
    '/mcp-settings',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(checkPerm(request, 'admin.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin read permission required');
      }

      return reply.send(serialize({ success: true, data: await getMcpSettings() }));
    }
  );

  app.put(
    '/mcp-settings',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;

      if (!(checkPerm(request, 'admin.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin write permission required');
      }

      const { enabled, toolRateLimitMax } = request.body as {
        enabled?: unknown;
        toolRateLimitMax?: unknown;
      };
      if (typeof enabled !== 'boolean') {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'enabled must be a boolean');
      }
      if (
        toolRateLimitMax !== undefined &&
        (typeof toolRateLimitMax !== 'number' || !Number.isFinite(toolRateLimitMax))
      ) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'toolRateLimitMax must be a number');
      }

      const settings = await upsertMcpSettings({ enabled, toolRateLimitMax });

      await createAuditLog(user.userId, {
        request,
        action: 'mcp.settings.update',
        resource: 'system',
        details: { enabled, toolRateLimitMax: settings.toolRateLimitMax },
      });

      try {
        const wsGateway = (app as any).wsGateway;
        wsGateway?.pushToAdminSubscribers('mcp_settings_updated', { updatedBy: user.userId, enabled });
      } catch { /* ignore — WS push is best-effort */ }
      return reply.send(serialize({ success: true, data: settings }));
    }
  );

  // Instance language (admin only). The panel reads the public twin of this
  // (`GET /api/settings/locale`) before anyone signs in.
  app.get(
    '/localization-settings',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(checkPerm(request, 'admin.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin read permission required');
      }

      return reply.send(serialize({ success: true, data: await getLocalizationSettings() }));
    }
  );

  app.put(
    '/localization-settings',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;

      if (!(checkPerm(request, 'admin.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin write permission required');
      }

      // null clears the choice and puts the instance back on the built-in
      // default; anything else has to be a language the panel can render.
      const requested = (request.body as { defaultLocale?: unknown } | null)?.defaultLocale ?? null;
      if (requested !== null && !isSupportedLocale(requested)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Unsupported language', {
          details: { field: 'defaultLocale', value: String(requested) },
        });
      }

      await updateLocalizationSettings({ defaultLocale: requested });

      await createAuditLog(user.userId, {
        request,
        action: 'localization.settings.update',
        resource: 'system',
        details: { defaultLocale: requested },
      });

      try {
        const wsGateway = (app as any).wsGateway;
        wsGateway?.pushToAdminSubscribers('system_settings_updated', {
          type: 'system_settings_updated',
          updatedBy: user.userId,
          change: 'localization',
          defaultLocale: requested,
          timestamp: new Date().toISOString(),
        });
      } catch { /* WS push is best-effort */ }

      return reply.send({ success: true, data: { defaultLocale: requested } });
    }
  );

  // System health check (admin only)
  app.get(
    '/health',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {

      // Check admin permissions
      if (!(checkAnyPerm(request, ['*', 'admin.read']))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin access required');
      }

      // Check database connectivity
      const dbHealthy = await prisma.$queryRaw`SELECT 1`.then(() => true).catch(() => false);

      // Check node connectivity
      const nodes = await prisma.node.findMany({
        select: {
          id: true,
          name: true,
          isOnline: true,
          lastSeenAt: true,
        },
      });

      const onlineNodes = nodes.filter((n) => n.isOnline).length;
      const offlineNodes = nodes.length - onlineNodes;

      // Check for stale nodes (no heartbeat in 5 minutes)
      const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
      const staleNodes = nodes.filter((n) => n.lastSeenAt && n.lastSeenAt < fiveMinutesAgo);

      const { getRedisStats } = await import('../lib/redis.js');
      const { getWsGateway } = await import('../websocket/gateway.js');
      const { getConfigCacheStats } = await import('../lib/config-cache.js');
      const { getAllCacheStats } = await import('../lib/cache.js');
      const redis = getRedisStats();
      const configCache = getConfigCacheStats();
      const caches = getAllCacheStats();
      const reliability = (() => {
        try {
          return getWsGateway()?.getReliabilityStats() ?? null;
        } catch {
          return null;
        }
      })();

      // Server-side Redis health (memory/evictions/clients) — best-effort
      // INFO read so eviction pressure on the ephemeral cache is visible.
      const redisInfo = await (async () => {
        try {
          const { getRedis } = await import('../lib/redis.js');
          const client = getRedis();
          if (!client) return null;
          const [memory, stats] = await Promise.all([client.info('memory'), client.info('stats')]);
          const pick = (block: string, field: string): string | null => {
            const marker = `${field}:`;
            const line = block.split('\r\n').find((l) => l.startsWith(marker));
            return line ? line.slice(marker.length).trim() : null;
          };
          return {
            usedMemory: pick(memory, 'used_memory_human'),
            maxmemory: pick(memory, 'maxmemory_human'),
            evictedKeys: pick(stats, 'evicted_keys'),
            expiredKeys: pick(stats, 'expired_keys'),
            connectedClients: pick(memory, 'connected_clients') ?? pick(stats, 'connected_clients'),
          };
        } catch {
          return null;
        }
      })();

      return reply.send({
        status: dbHealthy && offlineNodes === 0 ? 'healthy' : 'degraded',
        database: dbHealthy ? 'connected' : 'disconnected',
        nodes: {
          total: nodes.length,
          online: onlineNodes,
          offline: offlineNodes,
          stale: staleNodes.length,
        },
        redis: {
          configured: redis.configured,
          disabledReason: redis.disabledReason,
          status: redis.status,
          commandsTotal: redis.commandsTotal,
          errorsTotal: redis.errorsTotal,
          unavailableTotal: redis.unavailableTotal,
          circuitOpensTotal: redis.circuitOpensTotal,
          avgLatencyMs: redis.avgLatencyMs,
          reconnects: redis.reconnects,
          lastError: redis.lastError,
          connectedAt: redis.connectedAt,
          configCache,
          caches,
          server: redisInfo,
        },
        realtime: reliability,
        timestamp: new Date().toISOString(),
      });
    }
  );

  // IPAM: list pools
  app.get(
    '/ip-pools',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {

      if (!(checkPerm(request, 'admin.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin read permission required');
      }

      const pools = await prisma.ipPool.findMany({
        include: {
          node: true,
          allocations: {
            include: {
              server: {
                select: {
                  id: true,
                  name: true,
                  status: true,
                },
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      });

      const data = pools.map((pool) => {
        const summary = summarizePool(pool);
        const usedCount = pool.allocations.length;
        const availableCount = Math.max(
          0,
          summary.total - summary.reservedCount - usedCount
        );
        return {
          id: pool.id,
          nodeId: pool.nodeId,
          nodeName: pool.node.name,
          networkName: pool.networkName,
          cidr: pool.cidr,
          gateway: pool.gateway,
          startIp: pool.startIp,
          endIp: pool.endIp,
          reserved: pool.reserved,
          rangeStart: summary.rangeStart,
          rangeEnd: summary.rangeEnd,
          total: summary.total,
          reservedCount: summary.reservedCount,
          usedCount,
          availableCount,
          createdAt: pool.createdAt,
          updatedAt: pool.updatedAt,
          allocations: pool.allocations.map((alloc) => ({
            id: alloc.id,
            ip: alloc.ip,
            serverId: alloc.serverId,
            serverName: alloc.server?.name,
            serverStatus: alloc.server?.status,
            createdAt: alloc.createdAt,
          })),
        };
      });

      return reply.send({ success: true, data });
    }
  );

  // Node interface listing (admin)

  // IPAM: create pool
  app.post(
    '/ip-pools',
    { preHandler: authenticate, schema: { summary: 'Create an IP pool', description: 'Create an IPAM pool on a node.', tags: ['Admin'], response: { 201: { type: 'object', additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;

      if (!(checkPerm(request, 'admin.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin write permission required');
      }

      const {
        nodeId,
        networkName,
        cidr,
        gateway,
        startIp,
        endIp,
        reserved,
      } = request.body as {
        nodeId: string;
        networkName: string;
        cidr: string;
        gateway?: string;
        startIp?: string;
        endIp?: string;
        reserved?: string[];
      };

      if (!nodeId || !networkName || !cidr) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'nodeId, networkName, and cidr are required');
      }

      const node = await prisma.node.findUnique({ where: { id: nodeId } });
      if (!node) {
        return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, 'Node not found');
      }

      try {
        summarizePool({
          cidr,
          startIp: startIp || null,
          endIp: endIp || null,
          gateway: gateway || null,
          reserved: reserved || [],
        });
      } catch (error: any) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, error.message);
      }

      const pool = await prisma.ipPool.create({
        data: {
          nodeId,
          networkName,
          cidr,
          gateway: gateway || null,
          startIp: startIp || null,
          endIp: endIp || null,
          reserved: reserved || [],
        },
      });

      // Wait for agent ack so panel knows CNI create succeeded/failed.
      const wsGateway = app.wsGateway;
      if (wsGateway?.requestFromAgent) {
        try {
          const agentResult = await wsGateway.requestFromAgent(nodeId, {
            type: 'create_network',
            networkName,
            cidr,
            gateway: gateway || undefined,
            rangeStart: startIp || undefined,
            rangeEnd: endIp || undefined,
          }, 30000);
          if (agentResult && agentResult.success === false) {
            captureSystemError({
              level: 'warn',
              component: 'AdminRoutes',
              message: `Agent failed to create network: ${agentResult.error || 'unknown'}`,
              metadata: { nodeId, networkName, error: agentResult.error },
            }).catch(() => {});
            console.error('Agent failed to create network', { nodeId, networkName, error: agentResult.error });
          }
        } catch (err: any) {
          captureSystemError({
            level: 'warn',
            component: 'AdminRoutes',
            message: `Failed to create network on agent: ${err?.message || err}`,
            stack: err?.stack,
            metadata: { nodeId, error: err?.message },
          }).catch(() => {});
          console.error('Failed to create network on agent', { nodeId, error: err?.message });
        }
      }

      reply.status(201).send({ success: true, data: pool });

      // Broadcast ip_pool_created event
      const wsGatewayIpPoolCreated = (app as any).wsGateway;
      if (wsGatewayIpPoolCreated?.pushToAdminSubscribers) {
        wsGatewayIpPoolCreated.pushToAdminSubscribers('ip_pool_created', {
          type: 'ip_pool_created',
          poolId: pool.id,
          nodeId,
          createdBy: user.userId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );

  // IPAM: update pool
  app.put(
    '/ip-pools/:poolId',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;

      if (!(checkPerm(request, 'admin.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin write permission required');
      }

      const { poolId } = request.params as { poolId: string };

      const pool = await prisma.ipPool.findUnique({
        where: { id: poolId },
      });

      if (!pool) {
        return apiError(reply, 404, ErrorCodes.ADMIN_IP_POOL_NOT_FOUND, 'IP pool not found');
      }

      const {
        cidr,
        gateway,
        startIp,
        endIp,
        reserved,
      } = request.body as {
        cidr?: string;
        gateway?: string | null;
        startIp?: string | null;
        endIp?: string | null;
        reserved?: string[];
      };

      try {
        summarizePool({
          cidr: cidr ?? pool.cidr,
          startIp: startIp ?? pool.startIp,
          endIp: endIp ?? pool.endIp,
          gateway: gateway ?? pool.gateway,
          reserved: reserved ?? pool.reserved,
        });
      } catch (error: any) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, error.message);
      }

      const updated = await prisma.ipPool.update({
        where: { id: poolId },
        data: {
          cidr: cidr ?? pool.cidr,
          gateway: gateway ?? pool.gateway,
          startIp: startIp ?? pool.startIp,
          endIp: endIp ?? pool.endIp,
          reserved: reserved ?? pool.reserved,
        },
      });

      // Wait for agent ack so panel knows CNI update succeeded/failed.
      const wsGateway = app.wsGateway;
      if (wsGateway?.requestFromAgent) {
        try {
          const agentResult = await wsGateway.requestFromAgent(pool.nodeId, {
            type: 'update_network',
            oldName: pool.networkName,
            networkName: updated.networkName,
            cidr: updated.cidr,
            gateway: updated.gateway || undefined,
            rangeStart: updated.startIp || undefined,
            rangeEnd: updated.endIp || undefined,
          }, 30000);
          if (agentResult && agentResult.success === false) {
            captureSystemError({
              level: 'warn',
              component: 'AdminRoutes',
              message: `Agent failed to update network: ${agentResult.error || 'unknown'}`,
              metadata: { nodeId: pool.nodeId, error: agentResult.error },
            }).catch(() => {});
            console.error(`Agent failed to update network on ${pool.nodeId}:`, agentResult.error);
          }
        } catch (err: any) {
          captureSystemError({
            level: 'warn',
            component: 'AdminRoutes',
            message: `Failed to update network on agent ${pool.nodeId}: ${err?.message || err}`,
            stack: err?.stack,
            metadata: { nodeId: pool.nodeId, error: err?.message },
          }).catch(() => {});
          console.error(`Failed to update network on agent ${pool.nodeId}:`, err);
        }
      }

      reply.send(serialize({ success: true, data: updated }));

      // Broadcast ip_pool_updated event
      const wsGatewayIpPoolUpdated = (app as any).wsGateway;
      if (wsGatewayIpPoolUpdated?.pushToAdminSubscribers) {
        wsGatewayIpPoolUpdated.pushToAdminSubscribers('ip_pool_updated', {
          type: 'ip_pool_updated',
          poolId,
          updatedBy: user.userId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );

  // IPAM: delete pool
  app.delete(
    '/ip-pools/:poolId',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;

      if (!(checkPerm(request, 'admin.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin write permission required');
      }

      const { poolId } = request.params as { poolId: string };

      const activeAllocations = await prisma.ipAllocation.count({
        where: { poolId },
      });

      if (activeAllocations > 0) {
        return apiError(reply, 409, ErrorCodes.ADMIN_IP_POOL_IN_USE, 'Pool has active allocations');
      }

      // Get pool info before deletion for agent notification
      const pool = await prisma.ipPool.findUnique({
        where: { id: poolId },
      });

      await prisma.ipPool.delete({ where: { id: poolId } });

      // Wait for agent ack so panel knows CNI delete succeeded/failed.
      if (pool) {
        const wsGateway = app.wsGateway;
        if (wsGateway?.requestFromAgent) {
          try {
            const agentResult = await wsGateway.requestFromAgent(pool.nodeId, {
              type: 'delete_network',
              networkName: pool.networkName,
            }, 30000);
            if (agentResult && agentResult.success === false) {
              captureSystemError({
                level: 'warn',
                component: 'AdminRoutes',
                message: `Agent failed to delete network: ${agentResult.error || 'unknown'}`,
                metadata: { nodeId: pool.nodeId, error: agentResult.error },
              }).catch(() => {});
              console.error(`Agent failed to delete network on ${pool.nodeId}:`, agentResult.error);
            }
          } catch (err: any) {
            captureSystemError({
              level: 'warn',
              component: 'AdminRoutes',
              message: `Failed to delete network on agent ${pool.nodeId}: ${err?.message || err}`,
              stack: err?.stack,
              metadata: { nodeId: pool.nodeId, error: err?.message },
            }).catch(() => {});
            console.error(`Failed to delete network on agent ${pool.nodeId}:`, err);
          }
        }
      }

      reply.send({ success: true });

      // Broadcast ip_pool_deleted event
      const wsGatewayIpPoolDeleted = (app as any).wsGateway;
      if (wsGatewayIpPoolDeleted?.pushToAdminSubscribers) {
        wsGatewayIpPoolDeleted.pushToAdminSubscribers('ip_pool_deleted', {
          type: 'ip_pool_deleted',
          poolId,
          deletedBy: user.userId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );

  // Database hosts: list
  app.get(
    '/database-hosts',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {

      if (!(checkPerm(request, 'admin.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin read permission required');
      }

      const hosts = await prisma.databaseHost.findMany({
        orderBy: { createdAt: 'desc' },
        omit: { password: true },
        include: { _count: { select: { databases: true } } },
      });

      return reply.send(serialize({ success: true, data: hosts }));
    }
  );

  // Database hosts: create
  app.post(
    '/database-hosts',
    { preHandler: authenticate, schema: { summary: 'Create a database host', description: 'Register a database host.', tags: ['Admin'], response: { 201: { type: 'object', additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;

      if (!(checkPerm(request, 'admin.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin write permission required');
      }

      const { name, host, port, username, password, engine, database } = request.body as {
        name: string;
        host: string;
        port?: number;
        username: string;
        password: string;
        engine?: string;
        database?: string;
      };

      if (!name || !host || !username || !password) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'name, host, username, and password are required');
      }

      if (name.trim().length < 3) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'name must be at least 3 characters', {
          params: { min: 3 },
        });
      }

      if (port !== undefined && (port <= 0 || port > 65535)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'port must be between 1 and 65535', {
          params: { min: 1, max: 65535 },
        });
      }

      const validEngines = ['mysql', 'postgresql', 'postgres'];
      const resolvedEngine = engine?.toLowerCase();
      if (resolvedEngine && !validEngines.includes(resolvedEngine)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, `engine must be one of: ${validEngines.join(', ')}`, {
          params: { engines: validEngines.join(', ') },
        });
      }

      const trimmedHost = host.trim();
      if (!/^[a-z0-9.-]+$/i.test(trimmedHost)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'host must be a valid hostname or IP');
      }

      try {
        const created = await prisma.databaseHost.create({
          data: {
            name: name.trim(),
            host: trimmedHost,
            port: port ?? (resolvedEngine === 'postgresql' || resolvedEngine === 'postgres' ? 5432 : 3306),
            username: username.trim(),
            password: encryptAtRest(password) as string,
            engine: resolvedEngine === 'postgres' ? 'postgresql' : (resolvedEngine || 'mysql'),
            database: database?.trim() || (resolvedEngine === 'postgresql' || resolvedEngine === 'postgres' ? 'postgres' : undefined),
          },
          omit: { password: true },
        });

        await createAuditLog(user.userId, {
        request,
          action: 'database.host.create',
          resource: 'database_host',
          resourceId: created.id,
          details: { name: created.name, host: created.host, port: created.port, engine: created.engine, username: created.username },
        });

        // Broadcast database_host_created event
        const wsGatewayDbHostCreated = (app as any).wsGateway;
        if (wsGatewayDbHostCreated?.pushToAdminSubscribers) {
          wsGatewayDbHostCreated.pushToAdminSubscribers('database_host_created', {
            type: 'database_host_created',
            hostId: created.id,
            hostName: created.name,
            createdBy: user.userId,
            timestamp: new Date().toISOString(),
          });
        }

        return reply.status(201).send({ success: true, data: created });
      } catch (error: any) {
        return apiError(reply, 409, ErrorCodes.ADMIN_DATABASE_HOST_NAME_TAKEN, 'Database host name already exists');
      }
    }
  );

  // Database hosts: update
  app.put(
    '/database-hosts/:hostId',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;

      if (!(checkPerm(request, 'admin.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin write permission required');
      }

      const { hostId } = request.params as { hostId: string };
      const { name, host, port, username, password, engine, database } = request.body as {
        name?: string;
        host?: string;
        port?: number;
        username?: string;
        password?: string;
        engine?: string;
        database?: string;
      };

      const existing = await prisma.databaseHost.findUnique({
        where: { id: hostId },
      });

      if (!existing) {
        return apiError(reply, 404, ErrorCodes.ADMIN_DATABASE_HOST_NOT_FOUND, 'Database host not found');
      }

      if (name !== undefined && name.trim().length < 3) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'name must be at least 3 characters', {
          params: { min: 3 },
        });
      }

      if (port !== undefined && (port <= 0 || port > 65535)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'port must be between 1 and 65535', {
          params: { min: 1, max: 65535 },
        });
      }

      const validEngines = ['mysql', 'postgresql', 'postgres'];
      const resolvedEngine = engine?.toLowerCase();
      if (resolvedEngine && !validEngines.includes(resolvedEngine)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, `engine must be one of: ${validEngines.join(', ')}`, {
          params: { engines: validEngines.join(', ') },
        });
      }

      if (host !== undefined) {
        const trimmedHost = host.trim();
        if (!/^[a-z0-9.-]+$/i.test(trimmedHost)) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'host must be a valid hostname or IP');
        }
      }

      try {
        // Password preservation: the list endpoints never return the plaintext
        // password, so a masked or empty value must keep the stored password.
        // Secrets are stored encrypted at rest; re-encrypt when unchanged.
        const existingPlainPassword =
          password === undefined || password === '' || password === SECRET_MASK
            ? (decryptAtRest(existing.password) as string | null)
            : password;
        const passwordToStore = encryptAtRest(existingPlainPassword ?? '') as string;
        const updated = await prisma.databaseHost.update({
          where: { id: hostId },
          data: {
            name: name !== undefined ? name.trim() : existing.name,
            host: host !== undefined ? host.trim() : existing.host,
            port: port ?? existing.port,
            username: username !== undefined ? username.trim() : existing.username,
            password: passwordToStore,
            engine: resolvedEngine === 'postgres' ? 'postgresql' : (resolvedEngine || existing.engine),
            database: database !== undefined ? database.trim() : existing.database,
          },
          omit: { password: true },
        });

        await createAuditLog(user.userId, {
        request,
          action: 'database.host.update',
          resource: 'database_host',
          resourceId: updated.id,
          details: { name: updated.name, host: updated.host, port: updated.port, engine: updated.engine, username: updated.username },
        });

        // Broadcast database_host_updated event
        const wsGatewayDbHostUpdated = (app as any).wsGateway;
        if (wsGatewayDbHostUpdated?.pushToAdminSubscribers) {
          wsGatewayDbHostUpdated.pushToAdminSubscribers('database_host_updated', {
            type: 'database_host_updated',
            hostId: updated.id,
            updatedBy: user.userId,
            timestamp: new Date().toISOString(),
          });
        }

        return reply.send(serialize({ success: true, data: updated }));
      } catch (error: any) {
        return apiError(reply, 409, ErrorCodes.ADMIN_DATABASE_HOST_NAME_TAKEN, 'Database host name already exists');
      }
    }
  );

  // Database hosts: delete
  app.delete(
    '/database-hosts/:hostId',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;

      if (!(checkPerm(request, 'admin.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin write permission required');
      }

      const { hostId } = request.params as { hostId: string };

      const databasesCount = await prisma.serverDatabase.count({
        where: { hostId },
      });

      if (databasesCount > 0) {
        return apiError(reply, 409, ErrorCodes.ADMIN_DATABASE_HOST_IN_USE, 'Database host has active databases');
      }

      const deleted = await prisma.databaseHost.delete({ where: { id: hostId } });

      await createAuditLog(user.userId, {
        request,
        action: 'database.host.delete',
        resource: 'database_host',
        resourceId: hostId,
        details: { name: deleted.name },
      });

      reply.send({ success: true });

      // Broadcast database_host_deleted event
      const wsGatewayDbHostDeleted = (app as any).wsGateway;
      if (wsGatewayDbHostDeleted?.pushToAdminSubscribers) {
        wsGatewayDbHostDeleted.pushToAdminSubscribers('database_host_deleted', {
          type: 'database_host_deleted',
          hostId,
          deletedBy: user.userId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );

  // Database host: test connection (ping)
  app.get(
    '/database-hosts/:hostId/ping',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      // The probe opens an authenticated connection with the stored password
      // and reports server version and schema layout — read-only, so admin.read.
      if (!(checkPerm(request, 'admin.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin read permission required');
      }

      const { hostId } = request.params as { hostId: string };
      const host = await prisma.databaseHost.findUnique({ where: { id: hostId } });
      if (!host) {
        return apiError(reply, 404, ErrorCodes.ADMIN_DATABASE_HOST_NOT_FOUND, 'Database host not found');
      }

      const engine = host.engine || 'mysql';
      const start = Date.now();

      try {
        if (engine === 'postgresql' || engine === 'postgres') {
          // PostgreSQL connection test
          const { Client } = await import('pg');
          const client = new Client({
            host: host.host,
            port: host.port,
            user: host.username,
            password: host.password,
            database: host.database || 'postgres',
            connectionTimeoutMillis: 5000,
          });

          await client.connect();

          const versionResult = await client.query('SELECT version() AS version');
          const dbResult = await client.query(
            "SELECT COUNT(*)::int AS count FROM pg_database WHERE datistemplate = false AND datname NOT IN ('postgres')"
          );
          const tableResult = await client.query(
            "SELECT COUNT(*)::int AS count FROM information_schema.tables WHERE table_schema NOT IN ('information_schema', 'pg_catalog')"
          );

          await client.end();
          const latency = Date.now() - start;

          return reply.send(serialize({
            success: true,
            data: {
              connected: true,
              latency,
              version: versionResult.rows?.[0]?.version || null,
              databaseCount: dbResult.rows?.[0]?.count ?? 0,
              tableCount: tableResult.rows?.[0]?.count ?? 0,
              engine: 'postgresql',
            },
          }));
        } else {
          // MySQL connection test
          const mysql = await import('mysql2/promise');
          const connection = await mysql.createConnection({
            host: host.host,
            port: host.port,
            user: host.username,
            password: host.password,
            connectTimeout: 5000,
          });

          const [versionRows] = await connection.query('SELECT VERSION() AS version') as any;
          const [dbRows] = await connection.query(
            "SELECT COUNT(*) AS count FROM information_schema.schemata WHERE schema_name NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')"
          ) as any;
          const [tableRows] = await connection.query(
            "SELECT COUNT(*) AS count FROM information_schema.tables WHERE table_schema NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')"
          ) as any;

          await connection.end();
          const latency = Date.now() - start;

          return reply.send(serialize({
            success: true,
            data: {
              connected: true,
              latency,
              version: versionRows?.[0]?.version || null,
              databaseCount: Number(dbRows?.[0]?.count ?? 0),
              tableCount: Number(tableRows?.[0]?.count ?? 0),
              engine: 'mysql',
            },
          }));
        }
      } catch (err: any) {
        const latency = Date.now() - start;
        return reply.send(serialize({
          success: true,
          data: {
            connected: false,
            latency,
            error: err.message || 'Connection failed',
            version: null,
            databaseCount: 0,
            tableCount: 0,
            engine,
          },
        }));
      }
    },
  );

  // Catalyst internal database status
  app.get(
    '/db-status',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(checkPerm(request, 'admin.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin read permission required');
      }

      const start = Date.now();
      try {
        const dbHealthy = await prisma.$queryRaw`SELECT 1`.then(() => true).catch(() => false);
        const latency = Date.now() - start;

        // Count tables in the Catalyst database
        const tableCount = await prisma.$queryRaw`SELECT COUNT(*)::int AS count FROM information_schema.tables WHERE table_schema = 'public'` as any;

        // Get database size
        const dbSize = await prisma.$queryRaw`SELECT pg_database_size(current_database())::bigint AS size` as any;

        // Get active connections count
        const connections = await prisma.$queryRaw`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database()` as any;

        // Count rows per major table
        const [users, servers, nodes, sessions] = await Promise.all([
          prisma.user.count(),
          prisma.server.count(),
          prisma.node.count(),
          prisma.session.count(),
        ]);

        return reply.send(serialize({
          success: true,
          data: {
            connected: dbHealthy,
            latency,
            engine: 'postgresql',
            tableCount: tableCount?.[0]?.count ?? 0,
            sizeBytes: Number(dbSize?.[0]?.size ?? 0),
            activeConnections: Number(connections?.[0]?.count ?? 0),
            rowCounts: { users, servers, nodes, sessions },
          },
        }));
      } catch (err: any) {
        return reply.send(serialize({
          success: true,
          data: {
            connected: false,
            latency: Date.now() - start,
            engine: 'postgresql',
            error: err.message || 'Connection failed',
            tableCount: 0,
            sizeBytes: 0,
            activeConnections: 0,
            rowCounts: { users: 0, servers: 0, nodes: 0, sessions: 0 },
          },
        }));
      }
    },
  );

  app.get(
    '/smtp',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(checkPerm(request, 'admin.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin read permission required');
      }
      const settings = await getSmtpSettings();
      // Never return the plaintext SMTP password — send a constant mask when
      // a password is stored (the value is encrypted at rest).
      const smtpRow = await prisma.systemSetting.findUnique({
        where: { id: 'smtp' },
        select: { smtpPassword: true },
      });
      return reply.send(serialize({
        success: true,
        data: {
          ...settings,
          password: smtpRow?.smtpPassword ? SECRET_MASK : null,
        },
      }));
    }
  );

  app.put(
    '/smtp',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;
      if (!(checkPerm(request, 'admin.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin write permission required');
      }
      const {
        host,
        port,
        username,
        password,
        from,
        replyTo,
        secure,
        requireTls,
        pool,
        maxConnections,
        maxMessages,
      } = request.body as {
        host?: string;
        port?: number;
        username?: string;
        password?: string;
        from?: string;
        replyTo?: string;
        secure?: boolean;
        requireTls?: boolean;
        pool?: boolean;
        maxConnections?: number;
        maxMessages?: number;
      };

      if (host === '' || username === '' || from === '' || replyTo === '') {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'SMTP fields cannot be empty strings');
      }

      if (port !== undefined && (!Number.isInteger(port) || port <= 0 || port > 65535)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid SMTP port');
      }

      // Password preservation: the client never sees the plaintext password
      // (GET returns a constant mask), so an omitted, empty, or masked
      // password must keep the stored value instead of wiping it. Explicit
      // null still clears the stored password.
      const existingRow = await prisma.systemSetting.findUnique({
        where: { id: 'smtp' },
        select: { smtpPassword: true },
      });
      const existingPlain = decryptAtRest(existingRow?.smtpPassword ?? null) ?? null;
      const passwordToStore =
        password === undefined || password === '' || password === SECRET_MASK
          ? existingPlain
          : password;

      await upsertSmtpSettings({
        host: host ?? null,
        port: port ?? null,
        username: username ?? null,
        password: passwordToStore ?? null,
        from: from ?? null,
        replyTo: replyTo ?? null,
        secure: secure ?? false,
        requireTls: requireTls ?? false,
        pool: pool ?? false,
        maxConnections: maxConnections ?? null,
        maxMessages: maxMessages ?? null,
      });

      await createAuditLog(user.userId, {
        request,
        action: 'smtp_update',
        resource: 'system',
        details: {
          host: host ?? null,
          port: port ?? null,
          username: username ?? null,
          from: from ?? null,
          replyTo: replyTo ?? null,
          secure: secure ?? false,
          requireTls: requireTls ?? false,
          pool: pool ?? false,
          maxConnections: maxConnections ?? null,
          maxMessages: maxMessages ?? null,
        },
      });

      try {
        const wsGateway = (app as any).wsGateway;
        wsGateway?.pushToAdminSubscribers('smtp_settings_updated', { updatedBy: user.userId });
      } catch { /* ignore — WS push is best-effort */ }

      return reply.send({ success: true });
    }
  );

  app.get(
    '/mod-manager',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(checkPerm(request, 'admin.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin read permission required');
      }
      const settings = await getModManagerSettings();
      const mask = (v: string | null | undefined) =>
        !v ? null : { configured: true, last4: v.slice(-4), length: v.length };
      return reply.send(serialize({ success: true, data: { curseforgeApiKey: mask(settings.curseforgeApiKey), modrinthApiKey: mask(settings.modrinthApiKey) } }));
    }
  );

  app.put(
    '/mod-manager',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;
      if (!(checkPerm(request, 'admin.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin write permission required');
      }
      const { curseforgeApiKey, modrinthApiKey } = request.body as {
        curseforgeApiKey?: string | null;
        modrinthApiKey?: string | null;
      };

      if (curseforgeApiKey === '' || modrinthApiKey === '') {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Mod manager keys cannot be empty strings');
      }

      await upsertModManagerSettings({
        curseforgeApiKey: curseforgeApiKey ?? null,
        modrinthApiKey: modrinthApiKey ?? null,
      });

      await createAuditLog(user.userId, {
        request,
        action: 'mod_manager.settings.update',
        resource: 'system',
        details: {
          curseforgeConfigured: Boolean(curseforgeApiKey),
          modrinthConfigured: Boolean(modrinthApiKey),
        },
      });

      try {
        const wsGateway = (app as any).wsGateway;
        wsGateway?.pushToAdminSubscribers('system_settings_updated', { updatedBy: user.userId });
      } catch { /* ignore — WS push is best-effort */ }

      return reply.send({ success: true });
    }
  );

  // Secondary ("another drive") backup destination: get
  app.get(
    '/backup-secondary',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(checkPerm(request, 'admin.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin read permission required');
      }
      const settings = await getBackupSecondarySettings();
      return reply.send(serialize({ success: true, data: settings }));
    }
  );

  // Secondary ("another drive") backup destination: update
  app.put(
    '/backup-secondary',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;
      if (!(checkPerm(request, 'admin.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin write permission required');
      }

      const { enabled, path: rawPath } = request.body as {
        enabled?: boolean;
        path?: string | null;
      };
      if (enabled !== undefined && typeof enabled !== 'boolean') {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'enabled must be a boolean');
      }

      let next;
      try {
        next = await updateBackupSecondarySettings({
          enabled: enabled === true,
          path: rawPath ?? null,
        });
      } catch (error: any) {
        // Path shape / reserved-directory rejections are configuration errors,
        // not server failures — surface the reason to the admin.
        if (error instanceof BackupSecondaryPathError) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, error.message);
        }
        throw error;
      }

      // Enabling an unusable directory must fail loudly now rather than when
      // the next backup silently loses its extra copy. A missing directory is
      // tolerated while disabled (the drive may simply not be mounted yet).
      if (next.enabled && next.path) {
        try {
          const root = await resolveSecondaryBackupRoot();
          if (root !== next.path) {
            // The configured path resolves somewhere else (a symlink to the
            // drive); that is fine, but the admin should know what was stored.
            request.log?.info({ configured: next.path, resolved: root }, 'secondary backup directory resolved');
          }
        } catch (error: any) {
          return apiError(
            reply,
            400,
            ErrorCodes.VALIDATION_ERROR,
            error?.message || 'Secondary backup directory is not available',
          );
        }
      }

      await createAuditLog(user.userId, {
        request,
        action: 'backup_secondary.settings.update',
        resource: 'system',
        details: { enabled: next.enabled, configured: Boolean(next.path) },
      });

      try {
        const wsGateway = (app as any).wsGateway;
        wsGateway?.pushToAdminSubscribers('system_settings_updated', { updatedBy: user.userId });
      } catch { /* ignore — WS push is best-effort */ }

      // Explicit JSON content type: this route echoes the saved settings back,
      // and the header pins the response to JSON so no browser can sniff it as
      // HTML (CodeQL js/reflected-xss).
      reply.header('content-type', 'application/json; charset=utf-8');
      return reply.send(serialize({ success: true, data: next }));
    }
  );

  // Theme settings: get
  app.get(
    '/theme-settings',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      // metadata stores OIDC client secrets. admin.read may read settings but
      // gets masked secrets (same contract as GET /oidc-config).
      if (!(checkPerm(request, 'admin.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin read permission required');
      }

      let settings = await prisma.themeSettings.findUnique({
        where: { id: 'default' },
      });

      if (!settings) {
        settings = await prisma.themeSettings.create({
          data: { id: 'default' },
        });
      }

      let data: typeof settings = settings;
      if (settings.metadata) {
        data = {
          ...settings,
          metadata: maskThemeMetadata(settings.metadata) as any,
        };
      }

      return reply.send(serialize({ success: true, data }));
    }
  );

  // Theme settings: update
  app.patch(
    '/theme-settings',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;
      if (!(checkPerm(request, 'admin.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin write permission required');
      }

      const {
        panelName,
        logoUrl,
        faviconUrl,
        defaultTheme,
        enabledThemes,
        cpuDisplayFormat,
        customCss,
        primaryColor,
        secondaryColor,
        accentColor,
        metadata,
      } = request.body as {
        panelName?: string;
        logoUrl?: string | null;
        faviconUrl?: string | null;
        defaultTheme?: string;
        enabledThemes?: string[];
        cpuDisplayFormat?: string;
        customCss?: string | null;
        primaryColor?: string;
        secondaryColor?: string;
        accentColor?: string;
        metadata?: any;
      };

      // Validation
      if (panelName !== undefined && panelName.trim().length < 1) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Panel name cannot be empty');
      }

      if (defaultTheme !== undefined && !['light', 'dark', 'system'].includes(defaultTheme)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid default theme');
      }

      // CPU display formats. Keep this list in step with the frontend's
      // CpuDisplayFormat union (utils/cpu.ts); an unknown value would render
      // every gauge as the fallback format without telling anyone.
      if (
        cpuDisplayFormat !== undefined &&
        !(CPU_DISPLAY_FORMATS as readonly string[]).includes(cpuDisplayFormat)
      ) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid CPU display format', {
          params: { supported: CPU_DISPLAY_FORMATS.join(', ') },
        });
      }

      if (enabledThemes !== undefined) {
        if (!Array.isArray(enabledThemes) || enabledThemes.length === 0) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'At least one theme must be enabled');
        }
        const validThemes = ['light', 'dark'];
        if (!enabledThemes.every((t) => validThemes.includes(t))) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid theme in enabledThemes');
        }
      }

      const colorRegex = /^#[0-9A-Fa-f]{6}$/;
      if (primaryColor !== undefined && !colorRegex.test(primaryColor)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid primary color format');
      }
      if (secondaryColor !== undefined && !colorRegex.test(secondaryColor)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid secondary color format');
      }
      if (accentColor !== undefined && !colorRegex.test(accentColor)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid accent color format');
      }

      if (customCss !== undefined && customCss !== null && customCss.length > 100000) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Custom CSS too large (max 100KB)', {
          params: { maxKb: 100 },
        });
      }

      const updateData: any = {};
      if (panelName !== undefined) updateData.panelName = panelName.trim();
      if (logoUrl !== undefined) updateData.logoUrl = logoUrl;
      if (faviconUrl !== undefined) updateData.faviconUrl = faviconUrl;
      if (defaultTheme !== undefined) updateData.defaultTheme = defaultTheme;
      if (enabledThemes !== undefined) updateData.enabledThemes = enabledThemes;
      if (cpuDisplayFormat !== undefined) updateData.cpuDisplayFormat = cpuDisplayFormat;
      if (customCss !== undefined) updateData.customCss = customCss;
      if (primaryColor !== undefined) updateData.primaryColor = primaryColor;
      if (secondaryColor !== undefined) updateData.secondaryColor = secondaryColor;
      if (accentColor !== undefined) updateData.accentColor = accentColor;
      if (metadata !== undefined) {
        const existingTheme = await prisma.themeSettings.findUnique({
          where: { id: 'default' },
          select: { metadata: true },
        });
        updateData.metadata = mergeThemeMetadataOidcSecrets(
          metadata,
          existingTheme?.metadata ?? null,
        );
      }

      const settings = await prisma.themeSettings.upsert({
        where: { id: 'default' },
        update: updateData,
        create: { id: 'default', ...updateData },
      });

      // The public theme payload is cached (L1+Redis) — evict it immediately.
      await invalidateConfig('theme_default').catch(() => {});

      await createAuditLog(user.userId, {
        request,
        action: 'theme_settings.update',
        resource: 'system',
        details: updateData.metadata
          ? { ...updateData, metadata: maskThemeMetadata(updateData.metadata) }
          : updateData,
      });

      try {
        const wsGateway = (app as any).wsGateway;
        wsGateway?.pushToAdminSubscribers('theme_settings_updated', { updatedBy: user.userId });
      } catch { /* ignore — WS push is best-effort */ }

      return reply.send(serialize({
        success: true,
        data: settings.metadata
          ? { ...settings, metadata: maskThemeMetadata(settings.metadata) }
          : settings,
      }));
    }
  );

  // ── Auth Lockouts ────────────────────────────────────────────────────────────
  // List auth lockouts
  app.get(
    '/auth-lockouts',
    { preHandler: authenticate, schema: { summary: 'List auth lockouts', description: 'List failed-login lockouts with page/limit pagination.', tags: ['Admin'], querystring: { type: 'object', properties: { page: { type: 'integer', minimum: 1, maximum: 100000, default: 1 }, limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 }, search: { type: 'string' } } }, response: { 200: { type: 'object', additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(checkPerm(request, 'admin.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin read permission required');
      }

      const {
        page = 1,
        limit = 20,
        search,
      } = request.query as {
        page?: number;
        limit?: number;
        search?: string;
      };

      const pagination = parsePagination(page, limit, 20);
      const { skip } = pagination;
      const where: any = {};

      if (search) {
        where.OR = [
          { email: { contains: search, mode: 'insensitive' } },
          { ipAddress: { contains: search, mode: 'insensitive' } },
        ];
      }

      const [lockouts, total] = await Promise.all([
        prisma.authLockout.findMany({
          where,
          skip,
          take: pagination.limit,
          orderBy: { lastFailedAt: 'desc' },
        }),
        prisma.authLockout.count({ where }),
      ]);

      return reply.send({
        lockouts,
        pagination: {
          page: pagination.page,
          limit: pagination.limit,
          total,
          totalPages: Math.ceil(total / pagination.limit),
        },
      });
    }
  );

  // Delete a specific auth lockout
  app.delete(
    '/auth-lockouts/:lockoutId',
    { preHandler: authenticate },
    async (request: FastifyRequest<{ Params: { lockoutId: string } }>, reply: FastifyReply) => {
      const user = request.user;
      if (!(checkPerm(request, 'admin.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin write permission required');
      }

      const { lockoutId } = request.params;

      const lockout = await prisma.authLockout.findUnique({
        where: { id: lockoutId },
      });

      if (!lockout) {
        return apiError(reply, 404, ErrorCodes.ADMIN_LOCKOUT_NOT_FOUND, 'Lockout not found');
      }

      await prisma.authLockout.delete({
        where: { id: lockoutId },
      });

      await createAuditLog(user.userId, {
        request,
        action: 'auth_lockout.delete',
        resource: 'auth_lockout',
        resourceId: lockoutId,
        details: { email: lockout.email, ipAddress: lockout.ipAddress },
      });

      try {
        const wsGateway = (app as any).wsGateway;
        wsGateway?.pushToAdminSubscribers('auth_lockout_cleared', { lockoutId });
      } catch { /* ignore — WS push is best-effort */ }

      return reply.send({ success: true });
    }
  );

  // ── OIDC Provider Configuration ─────────────────────────────────────
  app.get(
    '/oidc-config',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!checkPerm(request, 'admin.read')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin read permission required');
      }

      const settings = await prisma.themeSettings.findUnique({ where: { id: 'default' } });
      const meta = (settings?.metadata as Record<string, any>) || {};
      const stored = (meta.oidcProviders as Record<string, { clientId?: string; clientSecret?: string; discoveryUrl?: string }>) || {};

      // Merge: env vars as defaults, DB overrides, mask secrets
      const result: Record<string, { clientId: string; clientSecret: string; discoveryUrl: string; source: string }> = {};
      for (const provider of ['whmcs', 'paymenter'] as const) {
        const envClientId = process.env[`${provider.toUpperCase()}_OIDC_CLIENT_ID`] || '';
        const envSecret = process.env[`${provider.toUpperCase()}_OIDC_CLIENT_SECRET`] || '';
        const envDiscovery = process.env[`${provider.toUpperCase()}_OIDC_DISCOVERY_URL`] || '';
        const db = stored[provider] || {};
        const clientId = db.clientId || envClientId;
        const clientSecret = db.clientSecret || envSecret;
        const discoveryUrl = db.discoveryUrl || envDiscovery;

        result[provider] = {
          clientId,
          clientSecret: clientSecret ? SECRET_MASK : '',
          discoveryUrl,
          source: db.clientId ? 'database' : (envClientId ? 'env' : 'none'),
        };
      }

      return reply.send(serialize({ success: true, data: result }));
    }
  );

  app.patch(
    '/oidc-config',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!checkPerm(request, 'admin.write')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin write permission required');
      }

      const { whmcs, paymenter } = request.body as {
        whmcs?: { clientId?: string; clientSecret?: string; discoveryUrl?: string };
        paymenter?: { clientId?: string; clientSecret?: string; discoveryUrl?: string };
      };

      const settings = await prisma.themeSettings.findUnique({ where: { id: 'default' } });
      const meta = { ...(settings?.metadata as Record<string, any> || {}) };
      meta.oidcProviders = { ...(meta.oidcProviders || {}) };

      // Validate and update each provider
      for (const [provider, config] of Object.entries({ whmcs, paymenter })) {
        if (!config) continue;
        const existing = (meta.oidcProviders[provider] as Record<string, string>) || {};

        if (config.clientId !== undefined) {
          if (config.clientId.trim().length === 0) {
            // Empty string = clear DB value, fall back to env
            delete existing.clientId;
          } else {
            existing.clientId = config.clientId.trim();
          }
        }

        if (config.clientSecret !== undefined) {
          if (config.clientSecret.trim().length === 0) {
            delete existing.clientSecret;
          } else if (!isMaskedSecretInput(config.clientSecret)) {
            // Only update if not masked; store encrypted at rest.
            existing.clientSecret = encryptAtRest(config.clientSecret.trim()) as string;
          }
          // If it is masked, user didn't change it — keep existing
        }

        if (config.discoveryUrl !== undefined) {
          if (config.discoveryUrl.trim().length === 0) {
            delete existing.discoveryUrl;
          } else {
            // Validate URL format
            if (!config.discoveryUrl.match(/^https?:\/\/[^\s]+$/)) {
              return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, `Invalid discovery URL for ${provider}`, {
                params: { provider },
              });
            }
            existing.discoveryUrl = config.discoveryUrl.trim();
          }
        }

        meta.oidcProviders[provider] = existing;
      }

      await prisma.themeSettings.upsert({
        where: { id: 'default' },
        update: { metadata: meta },
        create: { id: 'default', metadata: meta },
      });
      // Provider configuration feeds the public authProviders flags — evict.
      await invalidateConfig('theme_default').catch(() => {});

      // Bootstrap env vars for current process (decrypt DB secrets first).
      for (const [key, cfg] of Object.entries(meta.oidcProviders as Record<string, Record<string, string>>)) {
        const prefix = key.toUpperCase();
        if (cfg.clientId) process.env[`${prefix}_OIDC_CLIENT_ID`] = cfg.clientId;
        const plainSecret = decryptAtRest(cfg.clientSecret) as string | null | undefined;
        if (plainSecret) process.env[`${prefix}_OIDC_CLIENT_SECRET`] = plainSecret;
        if (cfg.discoveryUrl) process.env[`${prefix}_OIDC_DISCOVERY_URL`] = cfg.discoveryUrl;
      }

      await createAuditLog(request.user.userId, {
        request,
        action: 'oidc_config.update',
        resource: 'oidc_config',
        details: { providers: Object.keys(meta.oidcProviders) },
      });

      try {
        const wsGateway = (app as any).wsGateway;
        wsGateway?.pushToAdminSubscribers('oidc_settings_updated', { updatedBy: request.user.userId });
      } catch { /* ignore — WS push is best-effort */ }

      return reply.send(serialize({ success: true, message: 'OIDC configuration updated. Restart required for changes to take full effect.' }));
    }
  );

  // File tunnel upload size limit (available to all authenticated users)
  app.get(
    '/settings/file-tunnel-upload-limit',
    { preHandler: authenticate, config: { keyScopeExemptReason: 'operational constant (upload size ceiling) for the file-manager UI; non-sensitive, any authenticated user' }},
    async (_request: FastifyRequest, reply: FastifyReply) => {
      const settings = await getSecuritySettings();
      return reply.send({
        success: true,
        data: { maxUploadMb: settings.fileTunnelMaxUploadMb },
      });
    },
  );
}
