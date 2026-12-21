import type { FastifyRequest } from 'fastify';
import type { PrismaClient } from '../../generated/prisma/client.js';
import { compileKey } from './compile.js';
import { adaptLegacyApiKey } from './legacy.js';
import { resolveUserCompiled } from './resolver.js';
import type { Principal } from './types.js';

export interface RequestWithRbacPrincipal {
  user?: {
    userId?: string;
    apiKeyId?: string | null;
    permissions?: string[];
    rbacPrincipal?: Principal;
  };
}

export function requestRbacPrincipal(request: FastifyRequest | RequestWithRbacPrincipal): Principal | null {
  return (request as RequestWithRbacPrincipal).user?.rbacPrincipal ?? null;
}

/**
 * Resolve an actor for target-aware checks. Production authentication attaches
 * the database-backed principal. The flat-array fallback exists for legacy
 * callers and test harnesses that inject an API-key ceiling directly; it never
 * adds user authority and still intersects the key with the live user.
 */
export async function resolveActorPrincipal(
  actor: NonNullable<RequestWithRbacPrincipal['user']>,
  userId = actor.userId ?? '',
  options: { client?: PrismaClient } = {},
): Promise<Principal> {
  if (actor.rbacPrincipal) return actor.rbacPrincipal;
  const now = new Date();
  const user = await resolveUserCompiled({ ...options, userId, now });
  if (!actor.apiKeyId) return { user, key: null };
  const input = adaptLegacyApiKey({
    id: actor.apiKeyId,
    now,
    allPermissions: false,
    permissions: actor.permissions ?? [],
  }).value;
  return {
    user,
    key: { allPermissions: false, compiled: compileKey(input) },
  };
}

export async function resolveRequestPrincipal(
  request: FastifyRequest | RequestWithRbacPrincipal,
): Promise<Principal> {
  const user = (request as RequestWithRbacPrincipal).user ?? {};
  return resolveActorPrincipal(user, user.userId ?? '');
}
