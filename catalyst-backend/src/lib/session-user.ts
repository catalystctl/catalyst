import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyRequest } from 'fastify';
import { prisma } from '../db.js';
import { auth } from '../auth.js';
import { resolvePrincipal } from './rbac/resolver.js';
import { flattenPrincipalForLegacy } from './rbac/principal.js';
import type { Principal } from './rbac/types.js';

export interface ResolvedSessionUser {
  userId: string;
  email: string;
  username: string;
  permissions: string[];
  rbacPrincipal?: Principal;
}

export type SessionResolutionFailureReason =
  | 'UNAUTHORIZED'
  | 'ACCOUNT_BANNED'
  | 'ACCOUNT_LOCKED';

export type SessionResolution =
  | { ok: true; user: ResolvedSessionUser }
  | { ok: false; reason: SessionResolutionFailureReason };

/**
 * Resolve a session from arbitrary request headers (cookie or Bearer) and
 * enforce the account status policy in one place: a valid session must still
 * fail when the account is banned or temporarily locked, and the lookup is
 * fail-closed on DB errors.
 *
 * Used by the WebSocket gateway (cookie + token handshake) and the SSE routes,
 * which previously called `auth.api.getSession` directly and skipped the
 * banned/locked checks the REST authenticate middleware performs.
 */
export async function resolveSessionUserFromHeaders(
  headers: Headers,
): Promise<SessionResolution> {
  let session: { user: { id: string } } | null = null;
  try {
    session = (await auth.api.getSession({ headers })) as { user: { id: string } } | null;
  } catch {
    return { ok: false, reason: 'UNAUTHORIZED' };
  }
  if (!session?.user?.id) return { ok: false, reason: 'UNAUTHORIZED' };

  let account: {
    email: string;
    username: string;
    banned: boolean;
    lockedUntil: Date | null;
  } | null = null;
  try {
    account = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { email: true, username: true, banned: true, lockedUntil: true },
    });
  } catch {
    // Fail closed: an unreadable account row must not authenticate.
    return { ok: false, reason: 'UNAUTHORIZED' };
  }
  if (!account) return { ok: false, reason: 'UNAUTHORIZED' };
  if (account.banned) return { ok: false, reason: 'ACCOUNT_BANNED' };
  if (account.lockedUntil && account.lockedUntil > new Date()) {
    return { ok: false, reason: 'ACCOUNT_LOCKED' };
  }

  let principal: Principal;
  try {
    principal = await resolvePrincipal({ userId: session.user.id });
  } catch {
    return { ok: false, reason: 'UNAUTHORIZED' };
  }

  return {
    ok: true,
    user: {
      userId: session.user.id,
      email: account.email,
      username: account.username,
      permissions: flattenPrincipalForLegacy(principal),
      rbacPrincipal: principal,
    },
  };
}

/**
 * Resolve the caller's session without replying — the non-failing half of the
 * `authenticate` middleware. Used by the plugin route dispatcher for routes
 * registered with `config.auth: 'optional'`: a valid session populates
 * `request.user`, an absent/invalid/locked one is silently skipped (the plugin
 * handler decides what an anonymous caller may do).
 */
export async function resolveSessionUser(request: FastifyRequest): Promise<ResolvedSessionUser | null> {
  const result = await resolveSessionUserFromHeaders(
    fromNodeHeaders(
      request.headers as Record<string, string | string[] | undefined>,
    ),
  );
  return result.ok ? result.user : null;
}
