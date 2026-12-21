import type { PrismaClient } from '../generated/prisma/client.js';
import { decideServerAccess } from "./server-access.js";
import { mergeServerPermissions } from "./permissions-catalog.js";
import { hasGrant } from "./permissions.js";
import { resolvePrincipal } from "./rbac/resolver.js";
import { canServer } from "./rbac/check.js";

export type BatchServerRow = {
	id: string;
	ownerId: string;
	nodeId: string;
	access: Array<{ userId: string; permissions: string[] }>;
};

/**
 * Resolve the set of users allowed to access `server` for `requiredPermission`
 * in a fixed number of database round trips (4), independent of how many
 * connected clients/subscribers are candidates.
 *
 * Mirrors resolveServerAccess/decideServerAccess exactly:
 *   baseline = owner + explicit access rows carrying the required permission
 *   candidates = role grants (global, RoleServerGrant, RoleNodeGrant),
 *                node assignments (direct or via a role), admin bits
 */
async function legacyResolveAllowedUsersForServerBatch(
	prisma: PrismaClient,
	server: BatchServerRow,
	requiredPermission: string,
	candidateIds: Iterable<string>,
): Promise<Set<string>> {
	const baselineAccess = server.access.filter((a) =>
		hasGrant(a.permissions ?? [], requiredPermission),
	);
	const allowedUsers = new Set<string>([server.ownerId, ...baselineAccess.map((a) => a.userId)]);

	const ids = [...new Set(candidateIds)].filter((id) => !allowedUsers.has(id));
	if (ids.length === 0) return allowedUsers;

	const now = new Date();
	const activeAssignment = { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] };
	const nodeFilter = { OR: [{ nodeId: null }, { nodeId: server.nodeId }] };
	const userOrRoleFilter = {
		OR: [
			{ userId: { in: ids } },
			{ role: { users: { some: { id: { in: ids } } } } },
		],
	};

	const [roles, serverGrants, nodeGrants, assignments] = await Promise.all([
		prisma.role.findMany({
			where: { users: { some: { id: { in: ids } } } },
			select: {
				id: true,
				permissions: true,
				users: { where: { id: { in: ids } }, select: { id: true } },
			},
		}),
		prisma.roleServerGrant.findMany({
			where: {
				serverId: server.id,
				role: { users: { some: { id: { in: ids } } } },
			},
			select: {
				permissions: true,
				role: { select: { users: { where: { id: { in: ids } }, select: { id: true } } } },
			},
		}),
		prisma.roleNodeGrant.findMany({
			where: {
				role: { users: { some: { id: { in: ids } } } },
				OR: [{ nodeId: null }, { nodeId: server.nodeId }],
			},
			select: {
				permissions: true,
				role: { select: { users: { where: { id: { in: ids } }, select: { id: true } } } },
			},
		}),
		prisma.nodeAssignment.findMany({
			where: {
				grantsMode: false,
				AND: [userOrRoleFilter, nodeFilter, activeAssignment],
			},
			select: {
				userId: true,
				role: { select: { users: { where: { id: { in: ids } }, select: { id: true } } } },
			},
		}),
	]);

	const globalPerms = new Map<string, string[]>();
	const serverGrantPerms = new Map<string, string[][]>();
	const nodeGrantPerms = new Map<string, string[][]>();
	const nodeAccess = new Set<string>();

	for (const role of roles) {
		for (const u of role.users) {
			const list = globalPerms.get(u.id) ?? [];
			for (const p of role.permissions) if (!list.includes(p)) list.push(p);
			globalPerms.set(u.id, list);
		}
	}
	for (const grant of serverGrants) {
		for (const u of grant.role.users) {
			const list = serverGrantPerms.get(u.id) ?? [];
			list.push(grant.permissions);
			serverGrantPerms.set(u.id, list);
		}
	}
	for (const grant of nodeGrants) {
		for (const u of grant.role.users) {
			const list = nodeGrantPerms.get(u.id) ?? [];
			list.push(grant.permissions);
			nodeGrantPerms.set(u.id, list);
		}
	}
	for (const assignment of assignments) {
		if (assignment.userId) nodeAccess.add(assignment.userId);
		for (const u of assignment.role?.users ?? []) nodeAccess.add(u.id);
	}

	for (const candidate of ids) {
		const rolePermissions = mergeServerPermissions(
			globalPerms.get(candidate) ?? [],
			serverGrantPerms.get(candidate) ?? [],
			nodeGrantPerms.get(candidate) ?? [],
		);
		const explicitRow = server.access.find((a) => a.userId === candidate);
		const hasExplicitServerAccess = explicitRow
			? hasGrant(explicitRow.permissions ?? [], requiredPermission)
			: false;
		const isWriteAdmin =
			rolePermissions.includes("*") || rolePermissions.includes("admin.write");
		const decision = decideServerAccess({
			isOwner: false,
			hasExplicitServerAccess,
			rolePermissions,
			hasNodeAccess: isWriteAdmin || nodeAccess.has(candidate),
			requiredPermission,
		});
		if (decision.allowed) allowedUsers.add(candidate);
	}
	return allowedUsers;
}


export const BATCH_MIN_EXPIRY = Symbol.for('catalyst.rbac.batchMinExpiry');

export function batchMinExpiry(allowed: Set<string>): Date | null {
  const value = (allowed as unknown as Record<symbol, unknown>)[BATCH_MIN_EXPIRY];
  return value instanceof Date ? value : null;
}

function fullClient(prisma: PrismaClient): boolean {
  const candidate = prisma as unknown as {
    user?: { findUnique?: unknown };
    roleGrant?: { findMany?: unknown };
    systemSetting?: { findFirst?: unknown };
  };
  return typeof candidate.user?.findUnique === 'function' &&
    typeof candidate.roleGrant?.findMany === 'function' &&
    typeof candidate.systemSetting?.findFirst === 'function';
}

export async function resolveAllowedUsersForServerBatch(
  prisma: PrismaClient,
  server: BatchServerRow,
  requiredPermission: string,
  candidateIds: Iterable<string>,
  bypassCache = false,
): Promise<Set<string>> {
  if (!fullClient(prisma)) {
    return legacyResolveAllowedUsersForServerBatch(prisma, server, requiredPermission, candidateIds);
  }
  const ids = [...new Set([
    server.ownerId,
    ...candidateIds,
    ...server.access.map((entry) => entry.userId),
  ])];
  const target = { id: server.id, nodeId: server.nodeId, ownerId: server.ownerId };
  const results = await Promise.all(ids.map(async (userId) => {
    const principal = await resolvePrincipal({ client: prisma, userId, bypassCache });
    return {
      userId,
      allowed: canServer(principal, requiredPermission, target),
      minExpiry: principal.user.minExpiry,
    };
  }));
  const allowed = new Set(results.filter((result) => result.allowed).map((result) => result.userId));
  const expiries = results.map((result) => result.minExpiry).filter((date): date is Date => date !== null);
  if (expiries.length > 0) {
    const minExpiry = new Date(Math.min(...expiries.map((date) => date.getTime())));
    Object.defineProperty(allowed, BATCH_MIN_EXPIRY, { value: minExpiry, enumerable: false });
  }
  return allowed;
}
