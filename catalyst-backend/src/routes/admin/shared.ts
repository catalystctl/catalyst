import { prisma } from '../../db.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { ErrorCodes } from '../../shared-types.js';
import { config } from '../../config.js';
import { hasGrant, hasNodeAccess } from '../../lib/permissions.js';
import { resolveUserPermissionsLive, isValidPermission } from '../../lib/permissions-catalog.js';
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

export async function freshActingPerms(
  userId: string,
  fallback: string[]
): Promise<string[]> {
  try {
    return await resolveUserPermissionsLive(userId);
  } catch {
    return fallback;
  }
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

/**
 * Authorize a serverIds ServerAccess rewrite on POST/PUT /api/admin/users.
 *
 * - Every target server must be one the actor can manage: owner, admin
 *   (`*` / admin.write), or node assignment PAIRED with node.server_manage
 *   (or legacy node.update). A bare NodeAssignment is not enough.
 * - The effective permission set (explicit or the default subuser set) must
 *   be catalog-valid and covered by the actor's own fresh permissions.
 */
export async function authorizeServerAccessGrant(params: {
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
  const { decideServerAccess } = await import('../../lib/server-access.js');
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
    const perms: string[] = request.user?.permissions ?? [];
    return hasGrant(perms, permission);
  };
  const checkAnyPerm = (request: FastifyRequest, permissions: string[]): boolean => {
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
