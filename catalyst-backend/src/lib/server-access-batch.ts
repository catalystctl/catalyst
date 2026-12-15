import type { PrismaClient } from '../generated/prisma/client.js';
import { decideServerAccess } from "./server-access.js";
import { mergeServerPermissions } from "./permissions-catalog.js";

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
 *   baseline = owner + explicit access rows (console.* additionally requires
 *              the row itself to carry the permission)
 *   candidates = role grants (global, RoleServerGrant, RoleNodeGrant),
 *                node assignments (direct or via a role), admin bits
 */
export async function resolveAllowedUsersForServerBatch(
	prisma: PrismaClient,
	server: BatchServerRow,
	requiredPermission: string,
	candidateIds: Iterable<string>,
): Promise<Set<string>> {
	const requireExplicit = requiredPermission === "console.read" || requiredPermission === "console.write";
	const baselineAccess = requireExplicit
		? server.access.filter((a) => (a.permissions ?? []).includes(requiredPermission))
		: server.access;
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
		const hasExplicitServerAccess = requireExplicit
			? Boolean(explicitRow?.permissions?.includes(requiredPermission))
			: Boolean(explicitRow);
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
