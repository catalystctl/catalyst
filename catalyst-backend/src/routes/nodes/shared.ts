import { prisma } from "../../db.js";
import type { FastifyInstance, FastifyReply } from "fastify";
import { parseCidr, parseIp, formatIp } from "../../utils/ipam.js";
import { apiError } from "../../lib/http-error.js";
import { ErrorCodes } from "../../shared-types.js";
import { hasGrant, hasNodeAccess } from "../../lib/permissions.js";
import { SimpleCache } from "../../lib/cache.js";
import { broadcastCacheInvalidate, onCacheInvalidate } from "../../lib/cache-bus.js";
import { canNodeOnTarget, canPanel, hasAnyNodeGrant } from "../../lib/rbac/check.js";
import { isProtectedAccount, isProtectedRole } from "../../lib/rbac/guards.js";
import { flatPrincipalPermission } from "../../lib/rbac/principal.js";
import { requestRbacPrincipal } from "../../lib/rbac/request.js";
import { permissionFamily } from "../../lib/rbac/vocabulary.js";





















// ID format validation — accepts UUID, Cuid2, and other safe identifier formats.
export const ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

/** Ceiling for a single bulk auto-update selection change. */
export const MAX_AUTO_UPDATE_BATCH = 200;

export const validateOverallocatePercent = (value: unknown): number | null => {
	if (value === undefined || value === null) return null;
	if (!Number.isInteger(value) || (value as number) < -1) {
		return null;
	}
	return value as number;
};





// Pre-serialized node-list responses (GET /), 5s TTL. Node create/update/
// delete and assignment mutations flush it via the 'node-list' cache-bus
// channel; the TTL bounds drift for anything that only changes the per-node
// server _count (server create/delete elsewhere).
export const nodeListCache = new SimpleCache<string, string>(5_000, 200);

export function invalidateNodeListCache(): void {
	nodeListCache.clear();
	broadcastCacheInvalidate("node-list", { flushAll: true });
}

onCacheInvalidate("node-list", () => nodeListCache.clear());

const approvedNodePermissions = new WeakMap<object, readonly string[]>();

function canonicalNodeGate(permission: string): string {
	return permission === 'node.assign' ? 'node.grant_access' : permission;
}

export const ensurePermission = (
	request: any,
	reply: FastifyReply,
	requiredPermission: string | string[],
): boolean => {
	const perms: string[] = request.user?.permissions ?? [];
	const required = Array.isArray(requiredPermission)
		? requiredPermission
		: [requiredPermission];
	const principal = requestRbacPrincipal(request);
	if (principal === null) {
		// Legacy/test authentication without an attached principal retains the
		// old flat-array behavior. Production authentication always attaches one.
		if (required.some((permission) => hasGrant(perms, permission))) return true;
		apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Insufficient permissions");
		return false;
	}

	const canonical = required.map(canonicalNodeGate);
	const nodeId = (request.params as { nodeId?: string } | undefined)?.nodeId;
	const allowed = canonical.some((permission) => {
		if (permissionFamily(permission) === 'node' && nodeId !== undefined) {
			return canNodeOnTarget(principal, permission, nodeId);
		}
		return flatPrincipalPermission(principal, permission);
	});
	if (allowed) {
		approvedNodePermissions.set(request, canonical);
		return true;
	}
	apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Insufficient permissions");
	return false;
};

// Re-check the exact permission approved by ensurePermission on this node.
// Panel-level assignment rights additionally need some node grant on the target.
export const hasNodeScope = async (
	request: any,
	nodeId: string,
	mode: "read" | "write",
): Promise<boolean> => {
	const principal = requestRbacPrincipal(request);
	if (principal !== null) {
		const required = approvedNodePermissions.get(request) ?? [];
		return required.some((permission) => {
			if (permissionFamily(permission) === 'node') {
				return canNodeOnTarget(principal, permission, nodeId);
			}
			if (permission === 'admin.read' || permission === 'admin.write' || permission === '*') {
				return flatPrincipalPermission(principal, permission);
			}
			return flatPrincipalPermission(principal, permission) && hasAnyNodeGrant(principal, nodeId);
		});
	}
	const perms: string[] = request.user?.permissions ?? [];
	if (hasGrant(perms, mode === "read" ? "admin.read" : "admin.write")) {
		return true;
	}
	return hasNodeAccess(prisma, request.user.userId, nodeId, mode);
};

// Hierarchy guard (audit/permission-audit/TARGET-VOCABULARY.md §2.7):
// assignments touching admin-tier principals are '*'-only to modify.
export const assertCanAffectAssignmentTarget = async (
	request: any,
	targetType: "user" | "role",
	targetId: string,
	reply: FastifyReply,
): Promise<boolean> => {
	const principal = requestRbacPrincipal(request);
	const actorPerms: string[] = request.user?.permissions ?? [];
	if (principal ? canPanel(principal, '*') : actorPerms.includes("*")) return true;

	if (targetType === "user") {
		if (await isProtectedAccount(prisma, targetId)) {
			apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Cannot modify protected-account assignments");
			return false;
		}
		return true;
	}

	const role = await prisma.role.findUnique({
		where: { id: targetId },
		select: {
			id: true,
			name: true,
			permissions: true,
			personalForUserId: true,
			migratedFrom: true,
			administratorLevel: true,
			grants: {
				select: {
					id: true,
					roleId: true,
					scope: true,
					nodeId: true,
					serverId: true,
					permissions: true,
					expiresAt: true,
				},
			},
		},
	});
	if (role?.personalForUserId) {
		apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Personal Direct access roles cannot be assigned");
		return false;
	}
	if (role && await isProtectedRole(prisma, role)) {
		apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Cannot modify protected-role assignments");
		return false;
	}
	return true;
};

export const PORT_FLOOR = 1024;
export const PORT_CEIL = 65535;
export const MAX_PORT_RANGE = 200;

export const isValidPort = (value: number) =>
	Number.isInteger(value) && value >= PORT_FLOOR && value <= PORT_CEIL;

export const parsePortRanges = (input: string): number[] => {
	const entries = input
		.split(/[,\s]+/)
		.map((entry) => entry.trim())
		.filter(Boolean);
	const ports = new Set<number>();
	for (const entry of entries) {
		if (entry.includes("-")) {
			const [startRaw, endRaw] = entry.split("-");
			const start = Number(startRaw);
			const end = Number(endRaw);
			if (!isValidPort(start) || !isValidPort(end) || start > end) {
				throw new Error(`Invalid port range: ${entry}`);
			}
			if (end - start + 1 > MAX_PORT_RANGE) {
				throw new Error(`Port range too large: ${entry}`);
			}
			for (let port = start; port <= end; port += 1) {
				ports.add(port);
			}
			continue;
		}
		const port = Number(entry);
		if (!isValidPort(port)) {
			throw new Error(`Invalid port: ${entry}`);
		}
		ports.add(port);
	}
	return Array.from(ports);
};

export const MAX_CIDR_EXPAND = 5000;

export const parseAllocationIps = async (input: string): Promise<string[]> => {
	const entries = input
		.split(/[,\s]+/)
		.map((entry) => entry.trim())
		.filter(Boolean);
	const ips: string[] = [];

	for (const entry of entries) {
		if (entry.includes("/")) {
			let range: ReturnType<typeof parseCidr>;
			try {
				range = parseCidr(entry);
			} catch {
				throw new Error(`Invalid CIDR: ${entry}`);
			}

			let count = 0;
			if (range.family === 'v6') {
				let value = range.start as bigint;
				const end = range.end as bigint;
				while (value <= end) {
					if (count >= MAX_CIDR_EXPAND) {
						throw new Error(`CIDR expansion too large: ${entry}`);
					}
					ips.push(formatIp(value, range.family));
					value += 1n;
					count++;
				}
			} else {
				for (let value = range.start as number; value <= (range.end as number); value += 1) {
					if (count >= MAX_CIDR_EXPAND) {
						throw new Error(`CIDR expansion too large: ${entry}`);
					}
					ips.push(formatIp(value, range.family));
					count++;
				}
			}
			continue;
		}

		try {
			parseIp(entry);
			ips.push(entry);
			continue;
		} catch {
			throw new Error(`Unsupported host entry: ${entry}`);
		}
	}
	return ips;
};

/**
 * Push node_updated to admin SSE after node-scoped edits (allocations,
 * agent config, host networking). The FE node_updated handler invalidates
 * the node + allocations queries keyed by nodeId.
 */
export const pushNodeUpdated = (app: FastifyInstance, nodeId: string, userId: string, change: string): void => {
	try {
		app.wsGateway?.pushToAdminSubscribers?.("node_updated", {
			type: "node_updated",
			nodeId,
			change,
			updatedBy: userId,
			timestamp: new Date().toISOString(),
		});
	} catch {
		/* WS push is best-effort */
	}
};

/**
 * Push allocation CRUD events to admin SSE (P0-F). FE contract payload:
 * {type, nodeId, allocationIds?, timestamp}. allocationIds is omitted when
 * the write path doesn't produce ids (bulk createMany).
 */
export const pushAllocationEvent = (
	app: FastifyInstance,
	type: "allocation_created" | "allocation_updated" | "allocation_deleted",
	nodeId: string,
	allocationIds?: string[],
): void => {
	try {
		app.wsGateway?.pushToAdminSubscribers?.(type, {
			type,
			nodeId,
			...(allocationIds ? { allocationIds } : {}),
			timestamp: new Date().toISOString(),
		});
	} catch {
		/* WS push is best-effort */
	}
};

// ── Shared agent-log tail plumbing ──────────────────────────────────────────
// One requestFromAgent poll per node every 2s, fanned out to every viewer
// (ref-counted). Viewers keep their own dedupe set so a joining viewer still
// receives the current log window as fresh lines. Per-worker maps/cap.
export const MAX_AGENT_LOG_VIEWERS_PER_NODE = 20; // per worker

export type AgentLogPusher = (kind: "logs" | "offline" | "error", logs: unknown[]) => void;

export const agentLogStreams = new Map<
	string,
	{ pushers: Set<AgentLogPusher>; timer: ReturnType<typeof setInterval> }
>();

export function createAgentLogStream(
	nodeId: string,
	gateway: { requestFromAgent: (nodeId: string, message: Record<string, unknown>) => Promise<any> },
	firstPusher: AgentLogPusher,
): { pushers: Set<AgentLogPusher>; timer: ReturnType<typeof setInterval> } {
	// The first pusher is registered synchronously so the initial pull below
	// never sees an empty stream (which would tear the loop down immediately).
	const entry = { pushers: new Set<AgentLogPusher>([firstPusher]), timer: undefined as unknown as ReturnType<typeof setInterval> };
	agentLogStreams.set(nodeId, entry);
	const cleanupIfEmpty = () => {
		if (entry.pushers.size === 0 && agentLogStreams.get(nodeId) === entry) {
			clearInterval(entry.timer);
			agentLogStreams.delete(nodeId);
		}
	};
	const pull = async () => {
		if (agentLogStreams.get(nodeId) !== entry) return;
		const broadcast = (kind: "logs" | "offline" | "error", logs: unknown[]) => {
			for (const p of [...entry.pushers]) {
				try {
					p(kind, logs);
				} catch {
					// Viewer socket died between pulls — drop it.
					entry.pushers.delete(p);
				}
			}
			cleanupIfEmpty();
		};
		try {
			const online = (await prisma.node.findUnique({ where: { id: nodeId }, select: { isOnline: true } }))?.isOnline;
			if (!online) {
				broadcast("offline", []);
				return;
			}
			const response = await gateway.requestFromAgent(nodeId, {
				type: "agent_logs",
				lines: 150,
			});
			const logs: unknown[] = Array.isArray(response?.logs) ? response.logs : [];
			broadcast("logs", logs);
		} catch {
			broadcast("error", []);
		}
	};
	entry.timer = setInterval(() => void pull(), 2000);
	void pull();
	return entry;
}
