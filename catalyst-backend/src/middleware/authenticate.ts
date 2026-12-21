import type { FastifyReply, FastifyRequest } from "fastify";
import { prisma } from "../db.js";
import { verifyApiKey as verifyApiKeyService } from "../services/api-key-service.js";
import {
	cacheSessionUser,
	extractSessionToken,
	getCachedSessionUser,
} from "../lib/auth-session-cache.js";
import { resolveSessionUserFromHeaders, type SessionResolutionFailureReason } from "../lib/session-user.js";
import { hasGrant } from "../lib/permissions.js";
import { resolvePrincipal } from "../lib/rbac/resolver.js";
import { flattenPrincipalForLegacy, flatPrincipalPermission } from "../lib/rbac/principal.js";
import { requestRbacPrincipal } from "../lib/rbac/request.js";
import { canNodeOnTarget, canServer } from "../lib/rbac/check.js";
import { permissionFamily } from "../lib/rbac/vocabulary.js";
import type { Principal } from "../lib/rbac/types.js";
import { auth } from "../auth.js";
import { fromNodeHeaders } from "better-auth/node";
import { captureSystemError } from "../services/error-logger.js";
import { apiError } from "../lib/http-error.js";
import { ErrorCodes } from "../shared-types.js";

/**
 * Route-level key-scope declaration, carried on the route's `config` object
 * (same mechanism as config.rateLimit). For API-key requests the key itself
 * must hold the declared permission(s); sessions are never checked here.
 *  - requiredPermission: single value, or an array with ANY-of semantics.
 *  - requiredAllPermissions: array with ALL-of semantics (e.g. restart =
 *    server.start + server.stop).
 *  - requiredPermission: null + keyScopeExemptReason: dynamic
 *    (owner|subuser|role-perm) routes that thread the actor through their
 *    access helper instead of faking a static permission.
 */
declare module "fastify" {
	interface FastifyContextConfig {
		requiredPermission?: string | string[] | null;
		requiredAllPermissions?: string[];
		keyScopeExemptReason?: string;
	}
}

// Rollout flag: KEY_SCOPE_ENFORCE=false disables key ceilings for
// false-positive auditing. Sessions are unaffected either way.
export const KEY_SCOPE_ENFORCED = process.env.KEY_SCOPE_ENFORCE !== "false";

/**
 * Enforce the route's declared key-scope ceiling. No-op for sessions,
 * unauthenticated routes (their own auth will 401), routes without a
 * declaration, and explicit null exemptions. Sends the 403 itself and
 * returns false when the key's scope is insufficient.
 */
const deferredKeyScope = new WeakSet<object>();

function canonicalKeyPermission(permission: string): string {
	if (permission === 'node.assign') return 'node.grant_access';
	if (permission === 'apikey.manage') return 'apikey.write';
	return permission;
}

function stringValue(value: unknown): string | null {
	return typeof value === 'string' && value.length > 0 ? value : null;
}

function stringArray(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
		: [];
}

export async function enforceRouteKeyScope(
	request: FastifyRequest,
	reply: FastifyReply,
): Promise<boolean> {
	if (!KEY_SCOPE_ENFORCED) return true;
	const user = (request as { user?: { apiKeyId?: string; permissions?: unknown } }).user;
	// Sessions and routes without authenticate have no key scope to enforce.
	if (!user?.apiKeyId) return true;
	const config = (request.routeOptions?.config ?? {}) as {
		requiredPermission?: string | string[] | null;
		requiredAllPermissions?: string[];
	};
	const required = config.requiredPermission;
	const requiredAll = config.requiredAllPermissions;
	// Dynamic routes thread the actor through their access helper instead:
	// no declaration at all (undefined AND no all-of list) means exempt.
	if ((required === null || required === undefined) && !requiredAll) return true;
	const perms: string[] = Array.isArray(user.permissions) ? user.permissions : [];
	const principal = requestRbacPrincipal(request);
	if (principal === null) {
		const denied = (permission: string) => !hasGrant(perms, permission);
		if (
			(typeof required === "string" && denied(required)) ||
			(Array.isArray(required) && required.length > 0 && required.every(denied)) ||
			(requiredAll?.some(denied) ?? false)
		) {
			apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
			return false;
		}
		return true;
	}

	const params = (request.params ?? {}) as Record<string, unknown>;
	const query = (request.query ?? {}) as Record<string, unknown>;
	const body = (request.body ?? {}) as Record<string, unknown>;
	const serverIds = [...new Set([
		...stringArray(params.serverIds),
		...stringArray(query.serverIds),
		...stringArray(body.serverIds),
		...[stringValue(params.serverId), stringValue(query.serverId), stringValue(body.serverId)].filter((id): id is string => id !== null),
	])];
	const nodeIds = [...new Set([
		...stringArray(params.nodeIds),
		...stringArray(query.nodeIds),
		...stringArray(body.nodeIds),
		...[stringValue(params.nodeId), stringValue(query.nodeId), stringValue(body.nodeId)].filter((id): id is string => id !== null),
	])];

	const denied = async (rawPermission: string): Promise<boolean> => {
		const permission = canonicalKeyPermission(rawPermission);
		const family = permissionFamily(permission);
		if (family === 'server' && serverIds.length > 0) {
			const servers = await prisma.server.findMany({
				where: { id: { in: serverIds } },
				select: { id: true, nodeId: true, ownerId: true },
			});
			if (servers.length !== serverIds.length) return true;
			return servers.some((server) => !canServer(principal, permission, server));
		}
		if (family === 'node' && nodeIds.length > 0) {
			return nodeIds.some((nodeId) => !canNodeOnTarget(principal, permission, nodeId));
		}
		if ((family === 'server' || family === 'node') && request.body === undefined && !deferredKeyScope.has(request)) {
			// onRequest runs before body parsing. Defer target-less checks to the
			// app preHandler (or to route-level authentication, which runs later).
			deferredKeyScope.add(request);
			return false;
		}
		return !flatPrincipalPermission(principal, permission);
	};

	if (typeof required === "string" && await denied(required)) {
		apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
		return false;
	}
	if (Array.isArray(required) && required.length > 0) {
		const answers = await Promise.all(required.map((permission) => denied(permission)));
		if (answers.every(Boolean)) {
			apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
			return false;
		}
	}
	if (requiredAll) {
		for (const permission of requiredAll) {
			if (await denied(permission)) {
				apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
				return false;
			}
		}
	}
	return true;
}

export interface SessionUser {
	userId: string;
	email: string;
	username?: string;
	permissions: string[];
	rbacPrincipal?: Principal;
}

export type SessionUserResolution =
	| ({ ok: true } & SessionUser)
	| {
			ok: false;
			reason: SessionResolutionFailureReason;
			userId?: string;
			email?: string;
			username?: string;
			permissions?: string[];
	  };

/**
 * Resolve the session cookie to a user using the same 10s L1 session cache
 * as the request authenticate middleware. Used by long-lived SSE routes so
 * reconnects do not pay an uncached better-auth DB round trip per retry.
 * Delegates to resolveSessionUserFromHeaders so the banned/locked account
 * policy and its distinct reasons apply on the cached path too.
 */
export async function requireSessionUser(request: {
	headers?: Record<string, string | string[] | undefined>;
}): Promise<SessionUserResolution> {
	const cookie = request.headers?.cookie;
	const sessionToken = extractSessionToken(cookie);
	if (sessionToken) {
		const cachedUser = getCachedSessionUser(sessionToken);
		if (cachedUser) return { ok: true, ...cachedUser };
	}
	try {
		const resolution = await resolveSessionUserFromHeaders(
			fromNodeHeaders(
				(request.headers ?? {}) as Record<string, string | string[] | undefined>,
			),
		);
		if (!resolution.ok) return resolution;
		const user: SessionUser = {
			userId: resolution.user.userId,
			email: resolution.user.email,
			username: resolution.user.username,
			permissions: resolution.user.permissions,
			rbacPrincipal: resolution.user.rbacPrincipal,
		};
		if (sessionToken) cacheSessionUser(sessionToken, user);
		return { ok: true, ...user };
	} catch {
		return { ok: false, reason: "UNAUTHORIZED" };
	}
}

export interface AuthenticateLogger {
	warn: (obj: unknown, msg?: string) => void;
	error: (obj: unknown, msg?: string) => void;
}

/**
 * Request authentication: API key (Bearer catalyst…) or session cookie.
 * Extracted verbatim from server.ts (behavior-preserving). On the API-key
 * path request.user.permissions is the KEY's scope (validated live against
 * the owner's permissions); on the session path it is the owner's full
 * role set. The key path additionally runs enforceRouteKeyScope so routes
 * that authorize via route-level preHandler are covered regardless of
 * Fastify's app-level-before-route-level preHandler hook order.
 */
export function createAuthenticate(deps: { logger: AuthenticateLogger }) {
	const { logger } = deps;
	const authenticate = async (request: any, reply: any) => {
		const authHeader = request.headers.authorization;

		// Try API key authentication if header matches Bearer pattern
		if (authHeader?.startsWith("Bearer ")) {
			const token = authHeader.substring(7);

			// Check if it's an API key (starts with prefix)
			if (token.startsWith("catalyst")) {
				try {
					const verification = await verifyApiKeyService(token);

					if (!verification?.valid || !verification?.key || !verification?.user) {
						return reply.status(401).send({ error: "Invalid API key" });

					}

					// Reject banned or locked accounts before accepting API key auth.
					// The banned/locked state travels with the cached key payload
					// (invalidated on ban/lock/revoke) instead of a per-request query.
					if (verification.user.banned) {
						return reply.status(403).send({ error: "Account is banned", code: "ACCOUNT_BANNED" });

					}
					if (
						verification.user.lockedUntil &&
						new Date(verification.user.lockedUntil) > new Date()
					) {
						return reply.status(403).send({ error: "Account is locked", code: "ACCOUNT_LOCKED" });

					}

					// Attach user info and resolved permissions from the API key
					const principal = await resolvePrincipal({
						userId: verification.user.id,
						apiKeyId: verification.key.id,
					});
					request.user = {
						userId: verification.user.id,
						email: verification.user.email,
						username: verification.user.username,
						apiKeyId: verification.key.id,
						permissions: flattenPrincipalForLegacy(principal),
						rbacPrincipal: principal,
					};
					// Key-scope ceiling for statically-declared routes. Also runs in the
					// global preHandler hook; both checks are idempotent.
					if (!await enforceRouteKeyScope(request, reply)) return reply;
					return; // API key auth successful
				} catch (error: any) {
					captureSystemError({
						level: 'error',
						component: 'Index',
						message: error?.message || 'API key authentication error',
						stack: error?.stack,
						metadata: { context: 'api_key_auth' },
					}).catch(() => {});
					logger.error(error, "API key authentication error");
					return reply.status(401).send({ error: "Invalid or expired API key" });

				}
			}
		}

		// Fall back to session authentication.
		// Short-TTL L1 cache keyed by the session cookie: a warm request skips the
		// better-auth session/user queries and the banned/locked lookup entirely
		// (2-3 SQL round trips). Revocations flush it via the 'auth-session'
		// cache-bus channel; see lib/auth-session-cache.ts for the staleness bound.
		const sessionToken = extractSessionToken(request.headers.cookie);
		if (sessionToken) {
			const cachedUser = getCachedSessionUser(sessionToken);
			if (cachedUser) {
				request.user = { ...cachedUser };
				return;
			}
		}
		try {
			const session = await auth.api.getSession({
				headers: fromNodeHeaders(
					request.headers as Record<string, string | string[] | undefined>,
				),
			});
			if (!session) {
				return reply.status(401).send({ error: "Unauthorized" });

			}

			// Reject banned or locked accounts on the main session auth path
			const account = await prisma.user.findUnique({
				where: { id: session.user.id },
				select: { banned: true, lockedUntil: true },
			});
			if (account?.banned) {
				return reply.status(403).send({ error: "Account is banned", code: "ACCOUNT_BANNED" });

			}
			if (account?.lockedUntil && new Date(account.lockedUntil) > new Date()) {
				return reply.status(403).send({ error: "Account is locked", code: "ACCOUNT_LOCKED" });

			}

			const principal = await resolvePrincipal({ userId: session.user.id });
			request.user = {
				userId: session.user.id,
				email: session.user.email,
				username: (session.user as any).username,
				permissions: flattenPrincipalForLegacy(principal),
				rbacPrincipal: principal,
			};
			if (sessionToken) {
				cacheSessionUser(sessionToken, { ...request.user });
			}
		} catch {
			return reply.status(401).send({ error: "Unauthorized" });

		}
	};

	return authenticate;
}
