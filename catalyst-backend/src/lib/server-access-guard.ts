import type { PrismaClient } from '../generated/prisma/client.js';
import { prisma as defaultPrisma } from "../db.js";
import { apiError } from "./http-error.js";
import { ErrorCodes } from "../shared-types.js";
import { resolveServerPermissions } from "./permissions-catalog.js";
import { hasNodeAccess } from "./permissions.js";
import { decideServerAccess, type ServerAccessDecision } from "./server-access.js";

export type ServerAccessTarget = {
	id?: string;
	ownerId: string;
	nodeId: string;
	access?: Array<{ userId: string; permissions: string[] }>;
};

export type ServerAccessOptions = {
	prismaClient?: PrismaClient;
};

/** Console streams require console.read/console.write on explicit rows too. */
function requiresExplicitPermission(requiredPermission: string): boolean {
	return requiredPermission === "console.read" || requiredPermission === "console.write";
}

/**
 * Single canonical server authorization check: loads the explicit access row,
 * resolves server-scoped role permissions and node access, then applies
 * decideServerAccess with the required permission.
 */
export async function resolveServerAccess(
	userId: string,
	server: ServerAccessTarget,
	requiredPermission: string,
	options: ServerAccessOptions = {},
): Promise<ServerAccessDecision> {
	const client = options.prismaClient ?? defaultPrisma;
	let accessRow: { permissions: string[] } | undefined;
	if (server.access) {
		accessRow = server.access.find((a) => a.userId === userId);
	} else if (server.id) {
		accessRow =
			(await client.serverAccess.findFirst({
				where: { serverId: server.id, userId },
				select: { permissions: true },
			})) ?? undefined;
	}
	const hasExplicitServerAccess = requiresExplicitPermission(requiredPermission)
		? Boolean(accessRow?.permissions?.includes(requiredPermission))
		: Boolean(accessRow);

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
