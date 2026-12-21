import { prisma } from "../../db.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { listAvailableIps, summarizePool } from "../../utils/ipam.js";
import { serialize } from "../../utils/serialize.js";
import { parsePaginationParams, buildPaginationMeta } from "../../lib/pagination.js";
import { apiError } from "../../lib/http-error.js";
import { ErrorCodes } from "../../shared-types.js";
import { canCreateServerOn, canNode } from "../../lib/rbac/check.js";
import { resolveRequestPrincipal } from "../../lib/rbac/request.js";
import { parsePortRanges, parseAllocationIps, pushNodeUpdated, pushAllocationEvent } from './shared.js';

async function authorizeNode(
	request: FastifyRequest,
	reply: FastifyReply,
	permission: 'node.read' | 'node.manage_allocation',
	nodeId: string,
): Promise<boolean> {
	const principal = await resolveRequestPrincipal(request);
	if (canNode(principal, permission, nodeId)) return true;
	apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "You don't have access to this node");
	return false;
}

async function authorizeCreationInventory(
	request: FastifyRequest,
	reply: FastifyReply,
	nodeId: string,
): Promise<boolean> {
	const node = await prisma.node.findUnique({ where: { id: nodeId }, select: { id: true } });
	if (!node) {
		apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, 'Node not found');
		return false;
	}
	const principal = await resolveRequestPrincipal(request);
	if (canCreateServerOn(principal, nodeId)) return true;
	apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Server creation access required on this node');
	return false;
}

export async function registerNodeAllocationRoutes(app: FastifyInstance) {

	// Creation-scoped inventory: only free allocations and the pool metadata
	// needed to place a new server. Administrative notes and assigned-server
	// details are deliberately excluded.
	app.get(
		"/:nodeId/creation-inventory",
		{ schema: { summary: "List creation network inventory", description: "List free allocations and IP pools for server creation.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } }, onRequest: [app.authenticate], config: { requiredPermission: null, keyScopeExemptReason: "target-aware canCreateServerOn inventory filtering" } },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const { nodeId } = request.params as { nodeId: string };
			if (!(await authorizeCreationInventory(request, reply, nodeId))) return reply;
			const [allocations, pools] = await Promise.all([
				prisma.nodeAllocation.findMany({
					where: { nodeId, serverId: null },
					select: { id: true, ip: true, port: true, alias: true },
					orderBy: [{ ip: "asc" }, { port: "asc" }],
				}),
				prisma.ipPool.findMany({
					where: { nodeId },
					include: { allocations: { select: { id: true } } },
					orderBy: { networkName: "asc" },
				}),
			]);
			return reply.send(serialize({
				success: true,
				data: {
					allocations,
					ipPools: pools.map((pool) => {
						const summary = summarizePool(pool);
						return {
							id: pool.id,
							networkName: pool.networkName,
							cidr: pool.cidr,
							availableCount: Math.max(0, summary.total - summary.reservedCount - pool.allocations.length),
						};
					}),
				},
			}));
		},
	);

	app.get(
		"/:nodeId/creation-inventory/ips",
		{ schema: { summary: "List creation IP availability", description: "List available IPs for server creation.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } }, onRequest: [app.authenticate], config: { requiredPermission: null, keyScopeExemptReason: "target-aware canCreateServerOn inventory filtering" } },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const { nodeId } = request.params as { nodeId: string };
			if (!(await authorizeCreationInventory(request, reply, nodeId))) return reply;
			const { networkName, limit = "200" } = request.query as { networkName?: string; limit?: string };
			const resolvedNetwork = (networkName || "").trim();
			if (!resolvedNetwork) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "networkName is required");
			}
			const parsedLimit = Math.max(1, Math.min(1000, Number(limit) || 200));
			const available = await listAvailableIps(prisma, {
				nodeId,
				networkName: resolvedNetwork,
				limit: parsedLimit,
			});
			if (!available) {
				return apiError(reply, 404, ErrorCodes.NODE_IP_POOL_NOT_FOUND, "No IP pool configured for this network");
			}
			return reply.send(serialize({ success: true, data: available }));
		},
	);

	// List IP pools (macvlan interfaces) for a node
	app.get(
		"/:nodeId/ip-pools",
		{ schema: { summary: "List IP pools", description: "List IP pools.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const { nodeId } = request.params as { nodeId: string };
			if (!(await authorizeNode(request, reply, 'node.read', nodeId))) return reply;

			const node = await prisma.node.findUnique({ where: { id: nodeId } });
			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			const pools = await prisma.ipPool.findMany({
				where: { nodeId },
				include: {
					allocations: true,
				},
				orderBy: { networkName: "asc" },
			});

			const data = pools.map((pool) => {
				const summary = summarizePool(pool);
				const usedCount = pool.allocations.length;
				return {
					id: pool.id,
					networkName: pool.networkName,
					cidr: pool.cidr,
					availableCount: Math.max(
						0,
						summary.total - summary.reservedCount - usedCount,
					),
				};
			});

			return reply.send(serialize({ success: true, data }));
		},
	);

	// List available IPs from IPAM pool for a node/network
	app.get(
		"/:nodeId/ip-availability",
		{ schema: { summary: "Check IP availability", description: "Check IP availability.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const { nodeId } = request.params as { nodeId: string };
			if (!(await authorizeNode(request, reply, 'node.read', nodeId))) return reply;

			const { networkName, limit = "200" } = request.query as {
				networkName?: string;
				limit?: string;
			};
			const resolvedNetwork = (networkName || "").trim();
			if (!resolvedNetwork) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "networkName is required");
			}

			const node = await prisma.node.findUnique({ where: { id: nodeId } });
			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			const parsedLimit = Math.max(1, Math.min(1000, Number(limit) || 200));
			const available = await listAvailableIps(prisma, {
				nodeId,
				networkName: resolvedNetwork,
				limit: parsedLimit,
			});

			if (!available) {
				return apiError(reply, 404, ErrorCodes.NODE_IP_POOL_NOT_FOUND, "No IP pool configured for this network");
			}

			return reply.send(serialize({ success: true, data: available }));
		},
	);

	// Node allocations (Pterodactyl-style)
	app.get(
		"/:nodeId/allocations",
		{ schema: { summary: "Manage allocations", description: "Manage allocations.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, querystring: { type: "object", properties: { serverId: { type: "string" }, search: { type: "string" }, page: { type: "integer", minimum: 1, maximum: 100000, default: 1 }, limit: { type: "integer", minimum: 1, maximum: 100, default: 50 } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const { nodeId } = request.params as { nodeId: string };
			if (!(await authorizeNode(request, reply, 'node.read', nodeId))) return reply;

			const { serverId, search, page, limit } = request.query as {
				serverId?: string;
				search?: string;
				page?: number;
				limit?: number;
			};

			const node = await prisma.node.findUnique({ where: { id: nodeId } });
			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			const searchQuery = typeof search === "string" ? search.trim() : "";
			const where = {
				nodeId,
				...(serverId ? { serverId } : {}),
				...(searchQuery
					? {
							OR: [
								{ ip: { contains: searchQuery } },
								{
									alias: {
										contains: searchQuery,
										mode: "insensitive" as const,
									},
								},
								{
									notes: {
										contains: searchQuery,
										mode: "insensitive" as const,
									},
								},
							],
						}
					: {}),
			};

			// Use standardized pagination helper (page/limit pattern with max 100)
			const { pageNumber, pageSize, skip } = parsePaginationParams(page, limit);
			const take = pageSize;

			const [allocations, total] = await Promise.all([
				prisma.nodeAllocation.findMany({
					where,
					select: {
						id: true,
						nodeId: true,
						serverId: true,
						ip: true,
						port: true,
						alias: true,
						notes: true,
						createdAt: true,
						updatedAt: true,
						server: {
							select: {
								id: true,
								name: true,
								status: true,
							},
						},
					},
					orderBy: [{ ip: "asc" }, { port: "asc" }],
					take,
					skip,
				}),
				prisma.nodeAllocation.count({ where }),
			]);

			return reply.send(serialize({ success: true, data: allocations, pagination: buildPaginationMeta(pageNumber, pageSize, total) }));
		},
	);

	app.post(
		"/:nodeId/allocations",
		{ schema: { summary: "Create an allocation", description: "Create a node allocation.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 201: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const { nodeId } = request.params as { nodeId: string };
			const userId = request.user.userId;
			if (!(await authorizeNode(request, reply, 'node.manage_allocation', nodeId))) return reply;

			const { ip, ports, alias, notes } = request.body as {
				ip: string;
				ports: string;
				alias?: string;
				notes?: string;
			};

			if (!ip || !ports) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "ip and ports are required");
			}

			const node = await prisma.node.findUnique({ where: { id: nodeId } });
			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			let ips: string[] = [];
			let portList: number[] = [];
			try {
				ips = await parseAllocationIps(ip);
				portList = parsePortRanges(ports);
			} catch (error: any) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, error.message);
			}

			if (ips.length * portList.length > 5000) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Allocation request too large");
			}

			const created = await prisma.$transaction(async (tx) => {
				const rows = ips.flatMap((addr) =>
					portList.map((port) => ({
						nodeId,
						ip: addr,
						port,
						alias: alias || null,
						notes: notes || null,
					})),
				);
				return tx.nodeAllocation.createMany({
					data: rows,
					skipDuplicates: true,
				});
			}, { maxWait: 10_000, timeout: 60_000 });

			pushNodeUpdated(app, nodeId, userId, "allocation_created");
			pushAllocationEvent(app, "allocation_created", nodeId);

			reply
				.status(201)
				.send({ success: true, data: { created: created.count } });
		},
	);

	app.patch(
		"/:nodeId/allocations/:allocationId",
		{ schema: { summary: "Manage allocations", description: "Manage allocations.", tags: ["Nodes"], params: { type: "object", required: ['nodeId', 'allocationId'], properties: { nodeId: { type: "string" }, allocationId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const { nodeId, allocationId } = request.params as {
				nodeId: string;
				allocationId: string;
			};
			const userId = request.user.userId;
			if (!(await authorizeNode(request, reply, 'node.manage_allocation', nodeId))) return reply;

			const { alias, notes } = request.body as {
				alias?: string;
				notes?: string;
			};

			const allocation = await prisma.nodeAllocation.findUnique({
				where: { id: allocationId },
			});
			if (!allocation || allocation.nodeId !== nodeId) {
				return apiError(reply, 404, ErrorCodes.ALLOCATION_NOT_FOUND, "Allocation not found");
			}

			const updated = await prisma.nodeAllocation.update({
				where: { id: allocationId },
				data: {
					alias: alias !== undefined ? alias : allocation.alias,
					notes: notes !== undefined ? notes : allocation.notes,
				},
			});

			pushNodeUpdated(app, nodeId, userId, "allocation_updated");
			pushAllocationEvent(app, "allocation_updated", nodeId, [allocationId]);

			// Alias/notes edits on an allocation assigned to a server change the
			// server's allocations view. Mirror network.ts's 3-scope broadcast so
			// qk.serverAllocations(serverId) refreshes live.
			if (updated.serverId) {
				const serverUpdatedEvent = {
					type: "server_updated",
					serverId: updated.serverId,
					nodeId,
					updatedBy: userId,
					change: "allocation_updated",
					timestamp: new Date().toISOString(),
				};
				const wsGateway = app.wsGateway;
				if (wsGateway?.pushToAdminSubscribers) {
					wsGateway.pushToAdminSubscribers("server_updated", serverUpdatedEvent);
				}
				if (typeof wsGateway?.pushToGlobalSubscribers === "function") {
					void Promise.resolve(
						wsGateway.pushToGlobalSubscribers("server_updated", serverUpdatedEvent),
					).catch(() => {});
				}
				if (typeof wsGateway?.routeToClients === "function") {
					void Promise.resolve(
						wsGateway.routeToClients(updated.serverId, serverUpdatedEvent),
					).catch(() => {});
				}
			}

			return reply.send(serialize({ success: true, data: updated }));
		},
	);

	app.delete(
		"/:nodeId/allocations/:allocationId",
		{ schema: { summary: "Manage allocations", description: "Manage allocations.", tags: ["Nodes"], params: { type: "object", required: ['nodeId', 'allocationId'], properties: { nodeId: { type: "string" }, allocationId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const { nodeId, allocationId } = request.params as {
				nodeId: string;
				allocationId: string;
			};
			const userId = request.user.userId;
			if (!(await authorizeNode(request, reply, 'node.manage_allocation', nodeId))) return reply;

			const allocation = await prisma.nodeAllocation.findUnique({
				where: { id: allocationId },
			});
			if (!allocation || allocation.nodeId !== nodeId) {
				return apiError(reply, 404, ErrorCodes.ALLOCATION_NOT_FOUND, "Allocation not found");
			}
			if (allocation.serverId) {
				return apiError(reply, 409, ErrorCodes.ALLOCATION_IN_USE, "Allocation is assigned to a server");
			}

			await prisma.nodeAllocation.delete({ where: { id: allocationId } });
			pushNodeUpdated(app, nodeId, userId, "allocation_deleted");
			pushAllocationEvent(app, "allocation_deleted", nodeId, [allocationId]);
			return reply.send({ success: true });
		},
	);

	app.post(
		"/:nodeId/allocations/bulk-delete",
		{ schema: { summary: "Delete allocations in bulk", description: "Delete allocations in bulk.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const { nodeId } = request.params as { nodeId: string };
			const userId = request.user.userId;
			if (!(await authorizeNode(request, reply, 'node.manage_allocation', nodeId))) return reply;

			const node = await prisma.node.findUnique({ where: { id: nodeId } });
			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			const { allocationIds } = (request.body ?? {}) as { allocationIds?: unknown };
			if (!Array.isArray(allocationIds) || allocationIds.length === 0) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "allocationIds must be a non-empty array");
			}
			if (allocationIds.length > 5000) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Bulk delete limit is 5000 allocations");
			}
			if (!allocationIds.every((id): id is string => typeof id === "string" && id.length > 0)) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "allocationIds must be an array of ids");
			}
			const uniqueIds = Array.from(new Set(allocationIds));

			const existing = await prisma.nodeAllocation.findMany({
				where: { id: { in: uniqueIds }, nodeId },
				select: { id: true, serverId: true },
			});
			const deletableIds = existing.filter((a) => !a.serverId).map((a) => a.id);
			const skippedAssigned = existing.length - deletableIds.length;
			const notFound = uniqueIds.length - existing.length;

			if (deletableIds.length > 0) {
				await prisma.nodeAllocation.deleteMany({
					where: { id: { in: deletableIds }, nodeId, serverId: null },
				});
			}

			pushNodeUpdated(app, nodeId, userId, "allocation_bulk_deleted");
			if (deletableIds.length > 0) {
				pushAllocationEvent(app, "allocation_deleted", nodeId, deletableIds);
			}

			return reply.send({
				success: true,
				data: { deleted: deletableIds.length, skippedAssigned, notFound },
			});
		},
	);
}
