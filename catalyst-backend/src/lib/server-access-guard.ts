import type { PrismaClient } from '../generated/prisma/client.js';
import { prisma as defaultPrisma } from "../db.js";
import { apiError } from "./http-error.js";
import { ErrorCodes } from "../shared-types.js";
import { resolveServerPermissions } from "./permissions-catalog.js";
import { hasGrant, hasNodeAccess } from "./permissions.js";
import { decideServerAccess, type ServerAccessDecision } from "./server-access.js";
import { resolvePrincipal } from './rbac/resolver.js';
import { canServer, serverAccessSources } from './rbac/check.js';
import { OWNER_IMPLICIT_PERMISSIONS } from './rbac/vocabulary.js';

export type ServerAccessTarget = {
	id?: string;
	ownerId: string;
	nodeId: string;
	access?: Array<{ userId: string; permissions: string[] }>;
};

export type ServerAccessOptions = {
	prismaClient?: PrismaClient;
	apiKeyId?: string | null;
	bypassCache?: boolean;
};

function fullClient(client: PrismaClient): boolean {
	const candidate = client as unknown as {
		user?: { findUnique?: unknown };
		roleGrant?: { findMany?: unknown };
		systemSetting?: { findFirst?: unknown };
	};
	return typeof candidate.user?.findUnique === 'function' &&
		typeof candidate.roleGrant?.findMany === 'function' &&
		typeof candidate.systemSetting?.findFirst === 'function';
}

async function legacyResolve(
	client: PrismaClient,
	userId: string,
	server: ServerAccessTarget,
	requiredPermission: string,
): Promise<ServerAccessDecision> {
	let accessRow: { permissions: string[] } | undefined;
	if (server.access) {
		accessRow = server.access.find((entry) => entry.userId === userId);
	} else if (server.id) {
		accessRow = (await client.serverAccess.findFirst({
			where: { serverId: server.id, userId },
			select: { permissions: true },
		})) ?? undefined;
	}
	const hasExplicitServerAccess = accessRow
		? hasGrant(accessRow.permissions ?? [], requiredPermission)
		: false;
	const [rolePermissions, nodeAccess] = await Promise.all([
		resolveServerPermissions(userId, server.id ?? "", server.nodeId, client),
		hasNodeAccess(client, userId, server.nodeId),
	]);
	return decideServerAccess({
		isOwner: server.ownerId === userId,
		hasExplicitServerAccess,
		rolePermissions,
		hasNodeAccess: nodeAccess,
		requiredPermission,
	});
}

/** Resolve one user/key against one concrete server target. Errors deny. */
export async function resolveServerAccess(
	userId: string,
	server: ServerAccessTarget,
	requiredPermission: string,
	options: ServerAccessOptions = {},
): Promise<ServerAccessDecision> {
	const client = options.prismaClient ?? defaultPrisma;
	if (!server.id || !fullClient(client)) {
		return legacyResolve(client, userId, server, requiredPermission);
	}
	try {
		const principal = await resolvePrincipal({
			client,
			userId,
			apiKeyId: options.apiKeyId ?? null,
			bypassCache: options.bypassCache ?? false,
			shareOverrides: server.access?.map((entry) => ({
				id: `preloaded:${server.id}:${entry.userId}`,
				userId: entry.userId,
				serverId: server.id as string,
				serverOwnerId: server.ownerId,
				permissions: entry.permissions,
				systemOwnerGrant: false,
			})),
		});
		const target = { id: server.id, nodeId: server.nodeId, ownerId: server.ownerId };
		if (!canServer(principal, requiredPermission, target)) return { allowed: false, reason: 'forbidden' };
		if (principal.user.ownerImplicit && principal.user.userId === server.ownerId && OWNER_IMPLICIT_PERMISSIONS.includes(requiredPermission)) {
			return { allowed: true, reason: 'owner' };
		}
		const sources = serverAccessSources(principal.user, requiredPermission, target);
		if (sources.some((source) => source.kind === 'superuser')) return { allowed: true, reason: 'admin' };
		if (sources.some((source) => source.kind === 'share')) return { allowed: true, reason: 'server_access' };
		return { allowed: true, reason: 'role_permission' };
	} catch {
		return { allowed: false, reason: 'forbidden' };
	}
}

/**
 * Ensure a user may perform `requiredPermission` on `server`, sending a 403
 * through `reply` when denied. Returns the decision so callers can customize.
 */
export async function ensureServerAccess(
	userId: string,
	server: ServerAccessTarget,
	requiredPermission: string,
	reply?: { status?: (code: number) => unknown } | null,
	options: ServerAccessOptions = {},
): Promise<ServerAccessDecision> {
	const decision = await resolveServerAccess(userId, server, requiredPermission, options);
	if (!decision.allowed && reply && typeof reply.status === "function") {
		apiError(reply as never, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
	}
	return decision;
}
