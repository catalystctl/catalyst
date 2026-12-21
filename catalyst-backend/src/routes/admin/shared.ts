import { prisma } from '../../db.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { ErrorCodes } from '../../shared-types.js';
import { config } from '../../config.js';
import { hasGrant } from '../../lib/permissions.js';
import { canServer } from '../../lib/rbac/check.js';
import { assertGrantChangesCovered, RbacGuardError } from '../../lib/rbac/guards.js';
import { expandLegacyShareForMigration, normalizeShareForWrite } from '../../lib/rbac/normalize.js';
import { flatPrincipalPermission } from '../../lib/rbac/principal.js';
import { requestRbacPrincipal } from '../../lib/rbac/request.js';
import type { NormalizedGrant, Principal, ServerTarget } from '../../lib/rbac/types.js';
import { SimpleCache } from '../../lib/cache.js';
import { onCacheInvalidate } from '../../lib/cache-bus.js';

// Pre-serialized GET /api/admin/users responses, 5s TTL. The list fans out
// six relation includes + a count query; the admin users page polls it.
// Every user mutation already broadcasts on the 'admin-user' cache-bus
// channel (via invalidateAdminUserCache), which flushes this cache
// process-locally and across workers/hosts — the TTL only bounds drift for
// side effects that do not broadcast (new sessions, last sign-in IP).
export const adminUsersCache = new SimpleCache<string, string>(5_000, 200);
onCacheInvalidate('admin-user', () => adminUsersCache.clear());


export const ADMIN_PAGE_MAX = 100;
const ADMIN_WORKER_COUNT = 8;

export function parsePagination(page: unknown, limit: unknown, defaultLimit: number): { page: number; limit: number; skip: number } {
  const parsedPage = Number(page ?? 1);
  const parsedLimit = Number(limit ?? defaultLimit);
  const safePage = Number.isInteger(parsedPage) && parsedPage > 0 ? parsedPage : 1;
  const safeLimit = Number.isInteger(parsedLimit) && parsedLimit > 0
    ? Math.min(parsedLimit, ADMIN_PAGE_MAX)
    : defaultLimit;
  return { page: safePage, limit: safeLimit, skip: (safePage - 1) * safeLimit };
}

export async function mapWithConcurrency<T, R>(items: T[], worker: (item: T) => Promise<R>): Promise<R[]> {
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

export const DEFAULT_SUBUSER_SERVER_PERMISSIONS = [
  'server.read',
  'server.start',
  'server.stop',
  'alert.read',
];

export type ServerGrantResult =
  | { ok: true; permissions: string[] }
  | {
      ok: false;
      status: number;
      code: typeof ErrorCodes[keyof typeof ErrorCodes];
      message: string;
      params?: Record<string, unknown>;
    };

/** Authorize the complete before/after ServerAccess diff for every target. */
export async function authorizeServerAccessGrant(params: {
  principal: Principal;
  targetUserId?: string;
  serverIds: string[];
  serverPermissions?: string[];
}): Promise<ServerGrantResult> {
  const desiredIds = new Set(params.serverIds);
  const existingShares = params.targetUserId === undefined ? [] : await prisma.serverAccess.findMany({
    where: { userId: params.targetUserId },
    select: { serverId: true, permissions: true, systemOwnerGrant: true },
  });
  const affectedIds = [...new Set([...desiredIds, ...existingShares.map((share) => share.serverId)])];
  if (affectedIds.length === 0) return { ok: true, permissions: [] };

  const existingServers = await prisma.server.findMany({
    where: { id: { in: affectedIds } },
    select: { id: true, ownerId: true, nodeId: true },
    orderBy: { id: 'asc' },
  });
  if (existingServers.length !== affectedIds.length) {
    return {
      ok: false,
      status: 400,
      code: ErrorCodes.VALIDATION_ERROR,
      message: 'One or more servers are invalid',
    };
  }
  const targets = new Map<string, ServerTarget>(existingServers.map((server) => [server.id, server]));
  const sharesByServer = new Map(existingShares.map((share) => [share.serverId, share]));
  const effective = params.serverPermissions && params.serverPermissions.length > 0
    ? params.serverPermissions
    : [...DEFAULT_SUBUSER_SERVER_PERMISSIONS];
  let normalizedPermissions: string[] = [];

  for (const server of existingServers) {
    const share = sharesByServer.get(server.id);
    const beforePermissions = share === undefined || share.systemOwnerGrant || params.targetUserId === server.ownerId
      ? []
      : expandLegacyShareForMigration(server.id, share.permissions).permissions;
    const before: NormalizedGrant[] = beforePermissions.length === 0 ? [] : [{
      scope: 'server',
      nodeId: null,
      serverId: server.id,
      permissions: beforePermissions,
      expiresAt: null,
    }];
    const afterResult = desiredIds.has(server.id)
      ? normalizeShareForWrite({ serverId: server.id, permissions: effective })
      : { ok: true, grants: [], issues: [] };
    if (!afterResult.ok) {
      return {
        ok: false,
        status: 400,
        code: ErrorCodes.VALIDATION_ERROR,
        message: afterResult.issues.map((issue) => issue.message).join('; '),
      };
    }
    const after: NormalizedGrant[] = afterResult.grants;
    if (!canServer(params.principal, 'server.share', server)) {
      return {
        ok: false,
        status: 403,
        code: ErrorCodes.PERMISSION_DENIED,
        message: `Cannot change access to server ${server.id}`,
        params: { serverId: server.id },
      };
    }
    try {
      assertGrantChangesCovered(params.principal, before, after, {
        getServerTarget: (serverId) => targets.get(serverId),
      });
    } catch (error) {
      if (error instanceof RbacGuardError) {
        return {
          ok: false,
          status: error.statusCode,
          code: ErrorCodes.PERMISSION_DENIED,
          message: error.message,
          params: { serverId: server.id },
        };
      }
      throw error;
    }
    if (desiredIds.has(server.id)) {
      normalizedPermissions = [...new Set(after.flatMap((grant) => grant.permissions))];
    }
  }
  return { ok: true, permissions: normalizedPermissions };
}

export interface AdminDeps {
  authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  isSuspensionEnforced: () => boolean;
  isSuspensionDeleteBlocked: () => boolean;
  checkPerm: (request: FastifyRequest, permission: string) => boolean;
  checkAnyPerm: (request: FastifyRequest, permissions: string[]) => boolean;
  canManageUsers: (
    request: FastifyRequest,
    action?: 'read' | 'create' | 'update' | 'delete' | 'ban' | 'unban' | 'set_roles',
  ) => boolean;
  pushUserUpdated: (userId: string, change: string, extra?: Record<string, unknown>) => void;
}

export function createAdminDeps(app: FastifyInstance): AdminDeps {
  const authenticate = app.authenticate;
  const isSuspensionEnforced = () => config.suspension.enforced;
  const isSuspensionDeleteBlocked = () => config.suspension.deleteBlocked;
  const checkPerm = (request: FastifyRequest, permission: string): boolean => {
    const principal = requestRbacPrincipal(request);
    if (principal !== null) return flatPrincipalPermission(principal, permission);
    const perms: string[] = request.user?.permissions ?? [];
    return hasGrant(perms, permission);
  };
  const checkAnyPerm = (request: FastifyRequest, permissions: string[]): boolean => {
    const principal = requestRbacPrincipal(request);
    if (principal !== null) return permissions.some((permission) => flatPrincipalPermission(principal, permission));
    const perms: string[] = request.user?.permissions ?? [];
    return permissions.some((p) => hasGrant(perms, p));
  };
  const canManageUsers = (
    request: FastifyRequest,
    action: 'read' | 'create' | 'update' | 'delete' | 'ban' | 'unban' | 'set_roles' = 'read',
  ): boolean => checkPerm(request, `user.${action}`);
  const pushUserUpdated = (userId: string, change: string, extra: Record<string, unknown> = {}) => {
    try {
      const wsGateway = app.wsGateway;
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
  return {
    authenticate,
    isSuspensionEnforced,
    isSuspensionDeleteBlocked,
    checkPerm,
    checkAnyPerm,
    canManageUsers,
    pushUserUpdated,
  };
}
