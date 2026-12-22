import { prisma } from "../../db.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { randomBytes } from "crypto";
import { serialize } from "../../utils/serialize.js";
import { verifyAgentApiKey } from "../../lib/agent-auth.js";
import { createApiKey, deleteApiKey } from "../../services/api-key-service.js";
import { captureSystemError } from "../../services/error-logger.js";
import { invalidateNodeAutoUpdateCache } from "../../services/node-update-policy.js";
import { getUpdateStatus } from "../../services/auto-updater.js";
import { createAuditLog } from "../../middleware/audit.js";
import { SERVER_CGROUP_MEMORY_SELECT, sumCgroupMemoryMb } from "../../utils/java-memory.js";
import { parsePaginationParams, buildPaginationMeta } from "../../lib/pagination.js";
import { apiError } from "../../lib/http-error.js";
import { ErrorCodes } from "../../shared-types.js";
import { DEFAULT_SERVER_DATA_DIR, normalizeBackupLocalDirInput, validateBackupLocalDir } from "../../lib/backup-local-dir.js";
import { config } from "../../config.js";
import { hasGrant, getUserAccessibleNodes, invalidateNodeAccessCache } from "../../lib/permissions.js";
import { rbacGrantsOnly } from "../../lib/rbac/guards.js";
import { ID_PATTERN, MAX_AUTO_UPDATE_BATCH, validateOverallocatePercent, nodeListCache, invalidateNodeListCache, ensurePermission, hasNodeScope } from './shared.js';
import { canCreateServerOn, canNode, filterVisibleServers, visibleNodeIds } from "../../lib/rbac/check.js";
import { resolveRequestPrincipal, requestRbacPrincipal } from "../../lib/rbac/request.js";
import { flatPrincipalPermission, principalCacheShape } from "../../lib/rbac/principal.js";

export async function registerNodeCoreRoutes(app: FastifyInstance) {
	// Using shared prisma instance from db.ts

	// Update the automatic-agent-update opt-in for a set of nodes.
	//
	// Updating a node's agent can break a workload, so the panel no longer
	// updates every outdated node on its own. Admins approve nodes here; the
	// rest stay on "update available" until someone applies it manually via
	// POST /:nodeId/agent/update.
	app.patch(
		"/auto-update",
		{ schema: { summary: "Manage automatic updates", description: "Manage automatic updates.", tags: ["Nodes"], response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.update")) return reply;

			const { nodeIds, enabled } = (request.body ?? {}) as {
				nodeIds?: unknown;
				enabled?: unknown;
			};

			if (!Array.isArray(nodeIds)) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "nodeIds must be an array");
			}
			if (typeof enabled !== "boolean") {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "enabled must be a boolean");
			}

			const ids = Array.from(
				new Set(
					nodeIds
						.filter((id): id is string => typeof id === "string")
						.map((id) => id.trim())
						.filter((id) => ID_PATTERN.test(id)),
				),
			);
			if (ids.length !== nodeIds.length || ids.length === 0) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "nodeIds must be a non-empty list of valid node ids");
			}
			if (ids.length > MAX_AUTO_UPDATE_BATCH) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, `At most ${MAX_AUTO_UPDATE_BATCH} nodes can be changed at once`);
			}

			const found = await prisma.node.findMany({
				where: { id: { in: ids } },
				select: { id: true, name: true },
			});
			if (found.length !== ids.length) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "One or more nodes were not found");
			}
			const principal = await resolveRequestPrincipal(request);
			if (!ids.every((id) => canNode(principal, "node.update", id))) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Node update access required for every selected node");
			}

			const result = await prisma.node.updateMany({
				where: { id: { in: ids } },
				data: { autoUpdateEnabled: enabled },
			});

			// The gateway caches this flag per node; drop it so the change bites
			// on the next health report instead of after the TTL.
			for (const id of ids) invalidateNodeAutoUpdateCache(id);

			await createAuditLog(request.user.userId, {
				action: "node.auto_update.update",
				resource: "node",
				resourceId: ids.length === 1 ? ids[0] : undefined,
				request,
				details: {
					nodeIds: ids,
					nodeNames: found.map((node) => node.name),
					autoUpdateEnabled: enabled,
					updated: result.count,
				},
			});

			// Best-effort fan-out so open panels re-render the new selection.
			const gateway = app.wsGateway;
			try {
				gateway?.pushToAdminSubscribers?.("node_updated", {
					type: "node_updated",
					nodeIds: ids,
					updatedBy: request.user.userId,
					timestamp: new Date().toISOString(),
				});
			} catch {
				/* non-fatal */
			}

			return reply.send({ success: true, data: { updated: result.count, enabled } });
		},
	);

	// Create node
	app.post(
		"/",
		{ schema: { summary: "Create a node", description: "Create a node.", tags: ["Nodes"], response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.create")) return reply;
			const {
				name,
				description,
				locationId,
				hostname,
				publicAddress,
				maxMemoryMb,
				maxCpuCores,
				serverDataDir,
				backupLocalDir,
				consoleLogDir,
				cniDir,
				cniBinDir,
				cniDataDir,
				cniResultsDir,
				cniBridgeName,
				cniBridgeSubnet,
				systemdOverrideDir,
				agentConfigPath,
				agentReleaseRepo,
				memoryOverallocatePercent,
				cpuOverallocatePercent,
				sftpPort,
				sftpEnabled,
			} = request.body as {
				name: string;
				description?: string;
				locationId: string;
				hostname: string;
				publicAddress: string;
				maxMemoryMb: number;
				maxCpuCores: number;
				serverDataDir?: string;
				backupLocalDir?: string | null;
				consoleLogDir?: string;
				cniDir?: string;
				cniBinDir?: string;
				cniDataDir?: string;
				cniResultsDir?: string;
				cniBridgeName?: string;
				cniBridgeSubnet?: string;
				systemdOverrideDir?: string;
				agentConfigPath?: string;
				agentReleaseRepo?: string;
				memoryOverallocatePercent?: number;
				cpuOverallocatePercent?: number;
				sftpPort?: number;
				sftpEnabled?: boolean;
			};

			// Validate required fields
			if (
				!name ||
				!locationId ||
				!hostname ||
				!publicAddress ||
				!maxMemoryMb ||
				!maxCpuCores
			) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Missing required fields");
			}

			// Validate positive values
			if (maxMemoryMb <= 0) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "maxMemoryMb must be positive");
			}

			if (maxCpuCores <= 0) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "maxCpuCores must be positive");
			}

			let validatedMemoryOverallocatePercent = 0;
			let validatedCpuOverallocatePercent = 0;

			if (memoryOverallocatePercent !== undefined) {
				const validated = validateOverallocatePercent(memoryOverallocatePercent);
				if (validated === null) {
					return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "memoryOverallocatePercent must be an integer >= -1");
				}
				validatedMemoryOverallocatePercent = validated;
			}
			if (cpuOverallocatePercent !== undefined) {
				const validated = validateOverallocatePercent(cpuOverallocatePercent);
				if (validated === null) {
					return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "cpuOverallocatePercent must be an integer >= -1");
				}
				validatedCpuOverallocatePercent = validated;
			}

			// Validate the configurable local backup directory against the
			// serverDataDir this node is being created with (the model default
			// when omitted).
			const effectiveServerDataDir = serverDataDir || DEFAULT_SERVER_DATA_DIR;
			const normalizedBackupLocalDir = normalizeBackupLocalDirInput(backupLocalDir);
			let backupLocalDirValue: string | null | undefined = normalizedBackupLocalDir;
			if (typeof normalizedBackupLocalDir === "string") {
				const validated = validateBackupLocalDir(normalizedBackupLocalDir, effectiveServerDataDir);
				if (!validated.ok) {
					return apiError(reply, 400, ErrorCodes.BACKUP_LOCAL_DIR_INVALID, "Invalid backup directory", {
						params: { reason: validated.reason },
						details: [{ field: "backupLocalDir", code: "BACKUP_LOCAL_DIR_INVALID" }],
					});
				}
				backupLocalDirValue = validated.value;
			}

			// Check for duplicate name
			const existingNode = await prisma.node.findFirst({
				where: { name },
			});

			if (existingNode) {
				return apiError(reply, 400, ErrorCodes.NODE_NAME_TAKEN, "Node name already exists");
			}

			const location = await prisma.location.findUnique({
				where: { id: locationId },
			});

			if (!location) {
				return apiError(reply, 404, ErrorCodes.LOCATION_NOT_FOUND, "Location not found");
			}

			const secret = randomBytes(32).toString("hex");

			const node = await prisma.node.create({
				data: {
					name,
					description,
					locationId,
					hostname,
					publicAddress,
					secret,
					maxMemoryMb,
					maxCpuCores,
					sftpPort: sftpPort ?? 2022,
					sftpEnabled: sftpEnabled ?? true,
					serverDataDir: serverDataDir || undefined,
					backupLocalDir: backupLocalDirValue,
					consoleLogDir: consoleLogDir || undefined,
					cniDir: cniDir || undefined,
					cniBinDir: cniBinDir || undefined,
					cniDataDir: cniDataDir || undefined,
					cniResultsDir: cniResultsDir || undefined,
					cniBridgeName: cniBridgeName || undefined,
					cniBridgeSubnet: cniBridgeSubnet || undefined,
					systemdOverrideDir: systemdOverrideDir || undefined,
					agentConfigPath: agentConfigPath || undefined,
					agentReleaseRepo: agentReleaseRepo || undefined,
					memoryOverallocatePercent: validatedMemoryOverallocatePercent,
					cpuOverallocatePercent: validatedCpuOverallocatePercent,
				},
			});

			// A new node changes wildcard-assignment reachability — evict
			// node-access caches so accessible-node lists include it now.
			invalidateNodeAccessCache();
			invalidateNodeListCache();

			// Log warning about wildcard node assignments if any exist
			const wildcardAssignments = await prisma.nodeAssignment.findMany({
				where: {
					grantsMode: await rbacGrantsOnly(prisma),
					nodeId: null,
					OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
				},
				include: {
					user: { select: { id: true, email: true } },
					role: { select: { id: true, name: true } },
				},
			});

			if (wildcardAssignments.length > 0) {
				request.log.warn(
					{
						nodeId: node.id,
						nodeName: node.name,
						wildcardUsers: wildcardAssignments
							.filter((a) => a.userId)
							.map((a) => a.user?.email || a.userId),
						wildcardRoles: wildcardAssignments
							.filter((a) => a.roleId)
							.map((a) => a.role?.name || a.roleId),
					},
					"Node created with existing wildcard node assignments - users/roles may have implicit access",
				);

				// Audit log the security event
				await createAuditLog(request.user.userId, {
					action: "node.created.wildcard_warning",
					resource: "node",
					resourceId: node.id,
					request,
					details: {
						nodeName: node.name,
						locationId,
						wildcardAssignmentCount: wildcardAssignments.length,
						wildcardUsers: wildcardAssignments
							.filter((a) => a.userId)
							.map((a) => a.user?.email || a.userId),
						wildcardRoles: wildcardAssignments
							.filter((a) => a.roleId)
							.map((a) => a.role?.name || a.roleId),
						message:
							"Node created while wildcard assignments exist - users/roles may have implicit access",
					},
				});
			}

			const { secret: _secret, ...safeNode } = node;
			reply.send(serialize({ success: true, data: safeNode }));

			// Broadcast node_created event
			const wsGatewayNodeCreated = app.wsGateway;
			if (wsGatewayNodeCreated?.pushToAdminSubscribers) {
				wsGatewayNodeCreated.pushToAdminSubscribers('node_created', {
					type: 'node_created',
					nodeId: node.id,
					nodeName: node.name,
					locationId,
					createdBy: request.user.userId,
					timestamp: new Date().toISOString(),
				});
			}

			return reply;
		},
	);

	// Minimal node inventory for server creation, cloning and migration.
	// Administrative node visibility is intentionally not required here.
	app.get(
		"/creation-targets",
		{ schema: { summary: "List server creation targets", description: "List nodes on which the caller can create a server.", tags: ["Nodes"], response: { 200: { type: "object", additionalProperties: true } } }, onRequest: [app.authenticate], config: { requiredPermission: null, keyScopeExemptReason: "target-aware canCreateServerOn filtering with API-key intersection" } },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const principal = await resolveRequestPrincipal(request);
			const nodes = await prisma.node.findMany({
				select: {
					id: true,
					name: true,
					locationId: true,
					hostCpuSet: true,
					location: { select: { id: true, name: true } },
				},
				orderBy: { name: "asc" },
			});
			return reply.send(serialize({
				success: true,
				data: nodes.filter((node) => canCreateServerOn(principal, node.id)),
			}));
		},
	);

	// List nodes
	app.get(
		"/",
		{ schema: { summary: "List nodes", description: "List nodes.", tags: ["Nodes"], response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const attachedPrincipal = requestRbacPrincipal(request);
			// Incomplete legacy harnesses retain their old flat gate. Real
			// authentication attaches a Principal and uses visibility below.
			if (attachedPrincipal === null && !ensurePermission(request, reply, "node.read")) return reply;

			const userId = request.user.userId;
			const perms: string[] = request.user?.permissions ?? [];
			const isAdmin = attachedPrincipal !== null
				? flatPrincipalPermission(attachedPrincipal, "admin.read")
				: hasGrant(perms, "admin.read");
			const principalKey = attachedPrincipal === null
				? `legacy:${userId}`
				: `${userId}:${request.user.apiKeyId ?? 'session'}:${principalCacheShape(attachedPrincipal)}`;
			// A user-only key mixed session and scoped-key inventories. Keep
			// the key ceiling in the cache identity as well as the check.
			const cacheKey = `${isAdmin ? 'admin' : 'user'}:${principalKey}`;
			const cached = nodeListCache.get(cacheKey);
			if (cached !== undefined) {
				reply.header("X-Cache", "HIT");
				reply.header("content-type", "application/json; charset=utf-8");
				return reply.send(cached);
			}

			let nodes;
			if (isAdmin) {
				nodes = await prisma.node.findMany({
					omit: { secret: true },
					include: {
						_count: { select: { servers: true } },
						location: { select: { id: true, name: true } },
					},
				});
			} else if (attachedPrincipal !== null) {
				const [allNodes, servers] = await Promise.all([
					prisma.node.findMany({ select: { id: true } }),
					prisma.server.findMany({ select: { id: true, nodeId: true, ownerId: true } }),
				]);
				const visible = visibleNodeIds(attachedPrincipal, allNodes, servers);
				if (visible.size === 0 && attachedPrincipal.user.activeGrants.length === 0) {
					return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "You don't have access to any nodes");
				}
				const visibleServers = filterVisibleServers(attachedPrincipal, servers);
				nodes = await prisma.node.findMany({
					where: { id: { in: [...visible] } },
					omit: { secret: true },
					include: {
						_count: { select: { servers: true } },
						location: { select: { id: true, name: true } },
					},
				});
				nodes = nodes.map((node) => ({
					...node,
					_count: { servers: visibleServers.filter((server) => server.nodeId === node.id).length },
				}));
			} else {
				const accessibleResult = await getUserAccessibleNodes(prisma, userId);
				nodes = await prisma.node.findMany({
					where: { id: { in: accessibleResult.nodeIds } },
					omit: { secret: true },
					include: {
						_count: { select: { servers: true } },
						location: { select: { id: true, name: true } },
					},
				});
			}

			const responseStr = JSON.stringify(serialize({ success: true, data: nodes }));
			nodeListCache.set(cacheKey, responseStr);
			reply.header("X-Cache", "MISS");
			reply.header("content-type", "application/json; charset=utf-8");
			return reply.send(responseStr);
		},
	);

	// Get node details
	app.get(
		"/:nodeId",
		{ schema: { summary: "Get node details", description: "Get node details.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, querystring: { type: "object", properties: { page: { type: "integer", minimum: 1, maximum: 100000 }, limit: { type: "integer", minimum: 1, maximum: 100 } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.read")) return reply;
			const { nodeId } = request.params as { nodeId: string };
			const { page, limit } = request.query as { page?: number; limit?: number };
			// Use standardized pagination helper (page/limit pattern with max 100)
			const { pageNumber, pageSize, skip, paginated } = parsePaginationParams(page, limit);

			// Admin bits see every node; everyone else needs node access.
			if (!(await hasNodeScope(request, nodeId, "read"))) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "You don't have access to this node");
			}

			const node = await prisma.node.findUnique({
				where: { id: nodeId },
				omit: { secret: true },
				include: {
					servers: {
						skip: paginated ? skip : 0,
						take: paginated ? pageSize : 50,
						select: {
							id: true,
							uuid: true,
							name: true,
							status: true,
						},
					},
				},
			});

			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}
			const total = paginated ? await prisma.server.count({ where: { nodeId } }) : 0;
			return reply.send(serialize({
				success: true,
				data: node,
				...(paginated
					? { pagination: buildPaginationMeta(pageNumber, pageSize, total) }
					: {}),
			}));
		},
	);

	// Generate deployment token
	app.post(
		"/:nodeId/deployment-token",
		{ schema: { summary: "Generate a deployment token", description: "Generate a deployment token.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { keyScopeExemptReason: "target-aware node.agent_control check includes the API-key ceiling" } },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const { nodeId } = request.params as { nodeId: string };

			// Minting an agent credential makes the caller a valid agent for this
			// node. Require agent_control on the concrete node, including the key.
			const principal = await resolveRequestPrincipal(request);
			if (!canNode(principal, "node.agent_control", nodeId)) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Node agent control access required");
			}

			const node = await prisma.node.findUnique({
				where: { id: nodeId },
			});

			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			const token = randomBytes(32).toString("hex");
			const secret = randomBytes(32).toString("hex");
			const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

			const deploymentToken = await prisma.deploymentToken.create({
				data: {
					nodeId,
					token,
					secret,
					expiresAt,
				},
				omit: { token: false, secret: false },
			});

			const deployUrl = `${config.backend.url || config.backend.externalAddress}/api/deploy/${token}`;
			let apiKey = "";
			try {
				const apiKeyResponse = await createApiKey({
					name: `agent-${nodeId.slice(0, 8)}`,
					userId: request.user.userId,
					prefix: "catalyst",
					metadata: {
						nodeId,
						purpose: "agent",
					},
				});
				apiKey = apiKeyResponse.key;
				if (!apiKey) {
					request.log.error(
						{ nodeId },
						"Failed to create agent API key for deployment",
					);
					captureSystemError({
						level: 'error',
						component: 'NodeService',
						message: 'Failed to create agent API key for deployment',
						metadata: { nodeId },
					}).catch(() => {});
					return apiError(reply, 500, ErrorCodes.INTERNAL_ERROR, "Failed to create agent API key");
				}
			} catch (error) {
				request.log.error(
					{ error, nodeId },
					"Failed to create agent API key for deployment",
				);
				captureSystemError({
					level: 'error',
					component: 'NodeService',
					message: 'Failed to create agent API key for deployment',
					stack: (error as Error)?.stack,
					metadata: { nodeId },
				}).catch(() => {});
				return apiError(reply, 500, ErrorCodes.INTERNAL_ERROR, "Failed to create agent API key");
			}

			return reply.send({
				success: true,
				data: {
					deploymentToken: deploymentToken.token,
					apiKey,
					deployUrl,
					expiresAt,
				},
			});
		},
	);

	// Check if API key exists for agent
	app.get(
		"/:nodeId/api-key",
		{ schema: { summary: "Manage the node API key", description: "Manage the node API key.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.read")) return reply;
			const { nodeId } = request.params as { nodeId: string };
			if (!(await hasNodeScope(request, nodeId, "read"))) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Insufficient permissions");
			}

			const node = await prisma.node.findUnique({
				where: { id: nodeId },
			});

			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			// Find existing API key for this node via JSON path query
			const existingKey = await prisma.apikey.findFirst({
				where: {
					metadata: {
						path: ["nodeId"],
						equals: nodeId,
					},
				},
				select: {
					id: true,
					name: true,
					start: true,
					prefix: true,
					createdAt: true,
					enabled: true,
					requestCount: true,
					lastRequest: true,
				},
			});

			return reply.send({
				success: true,
				data: {
					exists: !!existingKey,
					apiKey: existingKey
						? {
								id: existingKey.id,
								name: existingKey.name,
								preview: existingKey.start
									? `${existingKey.start}${"*".repeat(40)}`
									: null,
								createdAt: existingKey.createdAt,
								enabled: existingKey.enabled,
								requestCount: existingKey.requestCount,
								lastRequest: existingKey.lastRequest,
							}
						: null,
				},
			});
		},
	);

	// Generate API key for agent
	app.post(
		"/:nodeId/api-key",
		{ schema: { summary: "Manage the node API key", description: "Manage the node API key.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { keyScopeExemptReason: "target-aware node.agent_control check includes the API-key ceiling" } },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const { nodeId } = request.params as { nodeId: string };
			const { regenerate } = (request.body as { regenerate?: boolean }) || {};

			// Agent keys are node credentials, not server-creation credentials.
			const principal = await resolveRequestPrincipal(request);
			if (!canNode(principal, "node.agent_control", nodeId)) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Node agent control access required");
			}

			const node = await prisma.node.findUnique({
				where: { id: nodeId },
			});

			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			// Check for existing API key
			// Check for existing API key via JSON path query
			const existingKey = await prisma.apikey.findFirst({
				where: {
					metadata: {
						path: ["nodeId"],
						equals: nodeId,
					},
				},
			});

			if (existingKey && !regenerate) {
				return reply.status(409).send({
					error: "API key already exists for this node",
					code: ErrorCodes.NODE_API_KEY_EXISTS,
					existingKeyId: existingKey.id,
					existingKeyPreview: existingKey.start
						? `${existingKey.start}${"*".repeat(40)}`
						: null,
				});
			}

			// If regenerating, delete the old key first
			if (existingKey && regenerate) {
				try {
					await deleteApiKey(existingKey.id);
					request.log.info(
						{ keyId: existingKey.id, nodeId },
						"Deleted old API key for regeneration",
					);
					// F18: same payload shape as routes/api-keys.ts delete.
					try {
						(app as any).wsGateway?.pushToAdminSubscribers?.("api_key_deleted", {
							type: "api_key_deleted",
							keyId: existingKey.id,
							keyName: existingKey.name,
							deletedBy: request.user.userId,
							timestamp: new Date().toISOString(),
						});
					} catch {
						/* WS push is best-effort */
					}
				} catch (error) {
					captureSystemError({
						level: 'error',
						component: 'NodeRoutes',
						message: error instanceof Error ? error.message : 'Failed to delete old API key',
						stack: error instanceof Error ? error.stack : undefined,
						metadata: { keyId: existingKey.id, context: 'api_key_delete' },
					}).catch(() => {});
					request.log.error(
						{ error, keyId: existingKey.id },
						"Failed to delete old API key",
					);
					return apiError(reply, 500, ErrorCodes.INTERNAL_ERROR, "Failed to delete old API key");
				}
			}

			try {
				const apiKeyResponse = await createApiKey({
					name: `agent-${nodeId.slice(0, 8)}`,
					userId: request.user.userId,
					prefix: "catalyst",
					metadata: {
						nodeId,
						purpose: "agent",
					},
				});
				request.log.info({ nodeId }, "API key created");
				const apiKey = apiKeyResponse.key;
				if (!apiKey) {
					return apiError(reply, 500, ErrorCodes.INTERNAL_ERROR, "Failed to create API key");
				}

				// F18: same payload shape as routes/api-keys.ts create.
				try {
					app.wsGateway?.pushToAdminSubscribers?.("api_key_created", {
						type: "api_key_created",
						keyId: apiKeyResponse.id,
						keyName: apiKeyResponse.name ?? `agent-${nodeId.slice(0, 8)}`,
						createdBy: request.user.userId,
						timestamp: new Date().toISOString(),
					});
				} catch {
					/* WS push is best-effort */
				}

				return reply.send({
					success: true,
					data: {
						apiKey,
						nodeId,
						regenerated: !!regenerate,
					},
				});
			} catch (error) {
				request.log.error({ error, nodeId }, "Failed to create agent API key");
				captureSystemError({
					level: 'error',
					component: 'NodeService',
					message: 'Failed to create agent API key',
					stack: (error as Error)?.stack,
					metadata: { nodeId },
				}).catch(() => {});
				return apiError(reply, 500, ErrorCodes.INTERNAL_ERROR, "Failed to create API key");
			}
		},
	);

	// Update node configuration
	app.put(
		"/:nodeId",
		{ schema: { summary: "Update node configuration", description: "Update node configuration.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.update")) return reply;
			const { nodeId } = request.params as { nodeId: string };
			if (!(await hasNodeScope(request, nodeId, "write"))) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Insufficient permissions");
			}
			const {
				name,
				description,
				hostname,
				publicAddress,
				maxMemoryMb,
				maxCpuCores,
				serverDataDir,
				backupLocalDir,
				consoleLogDir,
				cniDir,
				cniBinDir,
				cniDataDir,
				cniResultsDir,
				cniBridgeName,
				cniBridgeSubnet,
				systemdOverrideDir,
				agentConfigPath,
				agentReleaseRepo,
				memoryOverallocatePercent,
				cpuOverallocatePercent,
				sftpPort,
				sftpEnabled,
				locationId,
			} = request.body as {
				name?: string;
				description?: string;
				hostname?: string;
				publicAddress?: string;
				locationId?: string;
				maxMemoryMb?: number;
				maxCpuCores?: number;
				serverDataDir?: string;
				backupLocalDir?: string | null;
				consoleLogDir?: string;
				cniDir?: string;
				cniBinDir?: string;
				cniDataDir?: string;
				cniResultsDir?: string;
				cniBridgeName?: string;
				cniBridgeSubnet?: string;
				systemdOverrideDir?: string;
				agentConfigPath?: string;
				agentReleaseRepo?: string;
				memoryOverallocatePercent?: number;
				cpuOverallocatePercent?: number;
				sftpPort?: number;
				sftpEnabled?: boolean;
			};

			const node = await prisma.node.findUnique({
				where: { id: nodeId },
			});

			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			// Validate inputs
			if (maxMemoryMb !== undefined && maxMemoryMb <= 0) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "maxMemoryMb must be positive");
			}

			if (maxCpuCores !== undefined && maxCpuCores <= 0) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "maxCpuCores must be positive");
			}

			if (memoryOverallocatePercent !== undefined) {
				const validated = validateOverallocatePercent(memoryOverallocatePercent);
				if (validated === null) {
					return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "memoryOverallocatePercent must be an integer >= -1");
				}
			}
			if (cpuOverallocatePercent !== undefined) {
				const validated = validateOverallocatePercent(cpuOverallocatePercent);
				if (validated === null) {
					return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "cpuOverallocatePercent must be an integer >= -1");
				}
			}

			// Validate the configurable local backup directory. An absent value
			// leaves the stored one unchanged; null/"" clears it. On a
			// serverDataDir change the stored backupLocalDir is re-checked too,
			// so the node never ends up with a backup root inside its own server
			// data tree.
			const nextServerDataDir = serverDataDir !== undefined ? serverDataDir : node.serverDataDir;
			const effectiveServerDataDir = nextServerDataDir || DEFAULT_SERVER_DATA_DIR;
			const normalizedBackupLocalDir = normalizeBackupLocalDirInput(backupLocalDir);
			let backupLocalDirValue: string | null | undefined = normalizedBackupLocalDir;
			if (typeof normalizedBackupLocalDir === "string") {
				const validated = validateBackupLocalDir(normalizedBackupLocalDir, effectiveServerDataDir);
				if (!validated.ok) {
					return apiError(reply, 400, ErrorCodes.BACKUP_LOCAL_DIR_INVALID, "Invalid backup directory", {
						params: { reason: validated.reason },
						details: [{ field: "backupLocalDir", code: "BACKUP_LOCAL_DIR_INVALID" }],
					});
				}
				backupLocalDirValue = validated.value;
			} else if (
				normalizedBackupLocalDir === undefined &&
				serverDataDir !== undefined &&
				serverDataDir !== node.serverDataDir &&
				node.backupLocalDir
			) {
				const validated = validateBackupLocalDir(node.backupLocalDir, effectiveServerDataDir);
				if (!validated.ok) {
					return apiError(reply, 400, ErrorCodes.BACKUP_LOCAL_DIR_INVALID, "Invalid backup directory", {
						params: { reason: validated.reason },
						details: [{ field: "backupLocalDir", code: "BACKUP_LOCAL_DIR_INVALID" }],
					});
				}
			}

			// A serverDataDir change must not leave a per-server override inside
			// the new data tree either.
			if (serverDataDir !== undefined && serverDataDir !== node.serverDataDir) {
				const overrides = await prisma.server.findMany({
					where: { nodeId, backupLocalDir: { not: null } },
					select: { backupLocalDir: true },
				});
				for (const override of overrides) {
					if (!override.backupLocalDir) continue;
					const validated = validateBackupLocalDir(override.backupLocalDir, effectiveServerDataDir);
					if (!validated.ok) {
						return apiError(reply, 400, ErrorCodes.BACKUP_LOCAL_DIR_INVALID, "Invalid backup directory", {
							params: { reason: validated.reason },
							details: [{ field: "serverDataDir", code: "BACKUP_LOCAL_DIR_INVALID" }],
						});
					}
				}
			}

			// Check for duplicate name
			if (name && name !== node.name) {
				const existing = await prisma.node.findFirst({
					where: { name, id: { not: nodeId } },
				});
				if (existing) {
					return apiError(reply, 400, ErrorCodes.NODE_NAME_TAKEN, "Node name already exists");
				}
			}

			// Moving a node to another location also moves every server hosted on
			// it, so Server.locationId stays the node's location.
			let resolvedLocationId: string | undefined;
			if (locationId !== undefined && locationId !== node.locationId) {
				const location = await prisma.location.findUnique({ where: { id: locationId } });
				if (!location) {
					return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Location not found");
				}
				resolvedLocationId = locationId;
			}

			const updated = await prisma.$transaction(async (tx) => {
				const next = await tx.node.update({
					where: { id: nodeId },
					data: {
						name,
						description,
						hostname,
						publicAddress,
						maxMemoryMb,
						maxCpuCores,
						serverDataDir,
						...(backupLocalDirValue !== undefined ? { backupLocalDir: backupLocalDirValue } : {}),
						consoleLogDir,
						cniDir,
						cniBinDir,
						cniDataDir,
						cniResultsDir,
						cniBridgeName,
						cniBridgeSubnet,
						systemdOverrideDir,
						agentConfigPath,
						agentReleaseRepo,
						memoryOverallocatePercent,
						cpuOverallocatePercent,
						sftpPort,
						sftpEnabled,
						...(resolvedLocationId ? { locationId: resolvedLocationId } : {}),
					},
				});
				if (resolvedLocationId) {
					await tx.server.updateMany({
						where: { nodeId },
						data: { locationId: resolvedLocationId },
					});
				}
				return next;
			}, { maxWait: 10_000, timeout: 60_000 });

			// SECURITY: never echo the node secret back — every GET route omits
			// it via `omit: { secret: true }`; the update response must match.
			invalidateNodeListCache();
			reply.send(
				serialize({ success: true, data: { ...updated, secret: undefined } })
			);

			// Broadcast node_updated event
			const wsGatewayNodeUpdated = app.wsGateway;
			if (wsGatewayNodeUpdated?.pushToAdminSubscribers) {
				wsGatewayNodeUpdated.pushToAdminSubscribers('node_updated', {
					type: 'node_updated',
					nodeId,
					updatedBy: request.user.userId,
					timestamp: new Date().toISOString(),
				});
			}

			return reply;
		},
	);

	// Get node statistics
	app.get(
		"/:nodeId/stats",
		{ schema: { summary: "View node statistics", description: "View node statistics.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.view_stats")) return reply;
			const { nodeId } = request.params as { nodeId: string };

			// node.view_stats holders need node access; admin bits read stats
			// for every node without an assignment.
			if (!(await hasNodeScope(request, nodeId, "read"))) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "You don't have access to this node");
			}

			const node = await prisma.node.findUnique({
				where: { id: nodeId },
				include: {
					servers: {
						select: {
							id: true,
							status: true,
							allocatedCpuCores: true,
							...SERVER_CGROUP_MEMORY_SELECT,
						},
					},
				},
			});

			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			// Calculate resource usage
			const totalAllocatedMemory = sumCgroupMemoryMb(node.servers);
			const totalAllocatedCpu = node.servers.reduce(
				(sum, server) => sum + (server.allocatedCpuCores || 0),
				0,
			);

			const effectiveMaxMemoryMb = node.memoryOverallocatePercent === -1
				? Infinity
				: Math.floor(node.maxMemoryMb * (1 + node.memoryOverallocatePercent / 100));
			const effectiveMaxCpuCores = node.cpuOverallocatePercent === -1
				? Infinity
				: node.maxCpuCores * (1 + node.cpuOverallocatePercent / 100);

			const availableMemoryMb = effectiveMaxMemoryMb === Infinity
				? Infinity
				: effectiveMaxMemoryMb - totalAllocatedMemory;
			const availableCpuCores = effectiveMaxCpuCores === Infinity
				? Infinity
				: effectiveMaxCpuCores - totalAllocatedCpu;

			// Allocation ratios, not measured usage: live host percentages come
			// from the actual* fields below (agent health_report).
			const memoryUsagePercent = effectiveMaxMemoryMb === Infinity
				? 0
				: (totalAllocatedMemory / effectiveMaxMemoryMb) * 100;
			const cpuUsagePercent = effectiveMaxCpuCores === Infinity
				? 0
				: (totalAllocatedCpu / effectiveMaxCpuCores) * 100;

			const runningServers = node.servers.filter(
				(s) => s.status === "running" || s.status === "starting",
			).length;

			// Get latest metrics from database
			const latestMetrics = await prisma.nodeMetrics.findFirst({
				where: { nodeId },
				orderBy: { timestamp: "desc" },
			});

			return reply.send({
				success: true,
				data: {
					nodeId,
					isOnline: node.isOnline,
					lastSeenAt: node.lastSeenAt,
					resources: {
						maxMemoryMb: node.maxMemoryMb,
						maxCpuCores: node.maxCpuCores,
						memoryOverallocatePercent: node.memoryOverallocatePercent,
						cpuOverallocatePercent: node.cpuOverallocatePercent,
						effectiveMaxMemoryMb,
						effectiveMaxCpuCores,
						allocatedMemoryMb: totalAllocatedMemory,
						allocatedCpuCores: totalAllocatedCpu,
						availableMemoryMb,
						availableCpuCores,
						memoryUsagePercent,
						cpuUsagePercent,
						// Real-time metrics from agent
						actualMemoryUsageMb: latestMetrics?.memoryUsageMb || 0,
						actualMemoryTotalMb:
							latestMetrics?.memoryTotalMb || node.maxMemoryMb,
						actualCpuPercent: latestMetrics?.cpuPercent || 0,
						actualDiskUsageMb: latestMetrics?.diskUsageMb || 0,
						actualDiskTotalMb: latestMetrics?.diskTotalMb || 0,
					},
					servers: {
						total: node.servers.length,
						running: runningServers,
						stopped: node.servers.filter((s) => s.status === "stopped").length,
					},
					lastMetricsUpdate: latestMetrics?.timestamp || null,
					agentVersion: node.agentVersion || null,
					agentUpdateAvailable: node.agentVersion
						? (() => {
								const agentVersion = node.agentVersion;
								if (!agentVersion) return null;
								const agentParts = agentVersion.replace(/^v/, "").split(".").map(Number);
								const latestTag = getUpdateStatus().latestVersion;
								if (!latestTag) return null; // unknown — haven't checked yet
								const latestParts = latestTag.replace(/^v/, "").split(".").map(Number);
								const maxLen = Math.max(agentParts.length, latestParts.length);
								for (let i = 0; i < maxLen; i++) {
									const cur = agentParts[i] || 0;
									const lat = latestParts[i] || 0;
									if (lat > cur) return true;
									if (lat < cur) return false;
								}
								return false;
							})()
						: null,
					latestAgentVersion: getUpdateStatus().latestVersion || null,
				},
			});
		},
	);

	// Update node status (called by agent via heartbeat)
	app.post(
		"/:nodeId/heartbeat",
		{ schema: { summary: "Record a node heartbeat", description: "Record a node heartbeat.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, security: [{ nodeApiKey: [] }, { nodeLegacyKey: [] }, { bearerAuth: [] }], response: { 200: { type: "object", additionalProperties: true } } },  config: { rateLimit: { max: 120, timeWindow: "1 minute" } } },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const { nodeId } = request.params as { nodeId: string };
			const { health } = request.body as {
				health: {
					cpuPercent: number;
					memoryUsageMb: number;
					memoryTotalMb?: number;
					diskUsageMb?: number;
					diskTotalMb?: number;
					containerCount: number;
					networkRxBytes?: number;
					networkTxBytes?: number;
				};
			};

			const headerApiKey =
				typeof request.headers["x-node-api-key"] === "string"
					? request.headers["x-node-api-key"].trim()
					: typeof request.headers["x-catalyst-node-token"] === "string"
						? request.headers["x-catalyst-node-token"].trim()
						: "";
			const authHeader =
				typeof request.headers.authorization === "string"
					? request.headers.authorization.trim()
					: "";
			const bearerApiKey = authHeader.toLowerCase().startsWith("bearer ")
				? authHeader.slice(7).trim()
				: "";
			const apiKey = headerApiKey || bearerApiKey;

			if (!apiKey) {
				return apiError(reply, 401, ErrorCodes.UNAUTHORIZED, "Unauthorized");
			}

			const apiKeyValid = await verifyAgentApiKey(prisma, nodeId, apiKey);
			if (!apiKeyValid) {
				return apiError(reply, 401, ErrorCodes.UNAUTHORIZED, "Unauthorized");
			}

			const node = await prisma.node.findUnique({
				where: { id: nodeId },
			});

			if (!node) {
				return apiError(reply, 401, ErrorCodes.UNAUTHORIZED, "Unauthorized");
			}

			const INT4_MAX = 2_147_483_647;
			const INT8_MAX = 9_223_372_036_854_775_807n;
			const clampInt4 = (n: number, fallback = 0) =>
				!Number.isFinite(n) ? fallback : Math.min(INT4_MAX, Math.max(0, Math.round(n)));
			const toByteCounter = (v: unknown): bigint => {
				const n = Number(v);
				if (!Number.isFinite(n) || n <= 0) return 0n;
				const bytes = BigInt(Math.floor(n));
				return bytes > INT8_MAX ? INT8_MAX : bytes;
			};
			const cpuPercent = !Number.isFinite(Number(health?.cpuPercent))
				? 0
				: Math.min(100, Math.max(0, Number(health.cpuPercent)));
			const memoryUsageMb = clampInt4(Number(health?.memoryUsageMb));
			const memoryTotalMb = clampInt4(Number(health?.memoryTotalMb ?? node.maxMemoryMb), node.maxMemoryMb);
			const diskUsageMb = clampInt4(Number(health?.diskUsageMb ?? 0));
			const diskTotalMb = clampInt4(Number(health?.diskTotalMb ?? 0));
			const containerCount = Number(health?.containerCount);
			const networkRxBytes = toByteCounter(health?.networkRxBytes);
			const networkTxBytes = toByteCounter(health?.networkTxBytes);

			if (
				!Number.isFinite(cpuPercent) ||
				!Number.isFinite(memoryUsageMb) ||
				!Number.isFinite(memoryTotalMb) ||
				!Number.isFinite(diskUsageMb) ||
				!Number.isFinite(diskTotalMb) ||
				!Number.isFinite(containerCount)
			) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Invalid health payload");
			}

			await prisma.node.update({
				where: { id: nodeId },
				data: {
					isOnline: true,
					lastSeenAt: new Date(),
				},
			});

			await prisma.nodeMetrics.create({
				data: {
					nodeId,
					cpuPercent,
					memoryUsageMb: Math.round(memoryUsageMb),
					memoryTotalMb: Math.round(memoryTotalMb),
					diskUsageMb: Math.round(diskUsageMb),
					diskTotalMb: Math.round(diskTotalMb),
					networkRxBytes,
					networkTxBytes,
					containerCount: Math.max(0, Math.round(containerCount)),
				},
			});

			// P1-32: fan out node liveness + metrics so admin dashboards refresh
			// on the HTTP heartbeat path too. Payload mirrors the gateway's WS
			// health_report emission (node_metrics_updated); uptimeSeconds is
			// not part of the HTTP heartbeat body and is omitted.
			try {
				const wsGateway = app.wsGateway;
				wsGateway?.pushToAdminSubscribers?.("node_updated", {
					type: "node_updated",
					nodeId,
					isOnline: true,
					timestamp: Date.now(),
				});
				wsGateway?.pushToAdminSubscribers?.("node_metrics_updated", {
					type: "node_metrics_updated",
					nodeId,
					isOnline: true,
					agentVersion: node.agentVersion ?? undefined,
					cpuPercent,
					memoryUsageMb: Math.round(memoryUsageMb),
					memoryTotalMb: Math.round(memoryTotalMb),
					diskUsageMb: Math.round(diskUsageMb),
					diskTotalMb: Math.round(diskTotalMb),
					networkRxBytes: Number(networkRxBytes),
					networkTxBytes: Number(networkTxBytes),
					containerCount: Math.max(0, Math.round(containerCount)),
					timestamp: new Date().toISOString(),
				});
			} catch {
				/* WS push is best-effort */
			}

			return reply.send({ success: true });
		},
	);

	// Delete node
	app.delete(
		"/:nodeId",
		{ schema: { summary: "Delete node", description: "Delete node.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.delete")) return reply;
			const { nodeId } = request.params as { nodeId: string };
			if (!(await hasNodeScope(request, nodeId, "write"))) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Insufficient permissions");
			}

			const node = await prisma.node.findUnique({
				where: { id: nodeId },
			});

			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			// Refuse deletion while ANY server row still references this node —
			// stopped servers included. The FK is ON DELETE RESTRICT as the last
			// line of defence; this guard returns a useful 409 instead of a raw
			// constraint error.
			const serverCount = await prisma.server.count({ where: { nodeId } });

			if (serverCount > 0) {
				return apiError(
					reply,
					409,
					ErrorCodes.NODE_HAS_SERVERS,
					"Cannot delete node with servers assigned to it. Delete or move the servers first.",
					{ params: { serverCount } },
				);
			}

			// Clean up agent API keys associated with this node
			const agentKeys = await prisma.apikey.findMany({
				where: {
					metadata: {
						path: ["nodeId"],
						equals: nodeId,
					},
				},
				select: { id: true },
			});

			let deletedKeys = 0;
			if (agentKeys.length > 0) {
				const result = await prisma.apikey.deleteMany({
					where: { id: { in: agentKeys.map((k) => k.id) } },
				});
				deletedKeys = result.count;

				// Invalidate agent-auth cache so deleted keys are immediately rejected
				const { invalidateAgentApiKeyCache } = await import("../../lib/agent-auth.js");
				invalidateAgentApiKeyCache(nodeId);
			}

			try {
				await prisma.node.delete({ where: { id: nodeId } });
			} catch (err: any) {
				// A server can be created between the count above and the delete.
				// The RESTRICT foreign key turns that race into P2003 — report it
				// as the same 409 instead of a 500.
				if (err?.code === "P2003") {
					return apiError(
						reply,
						409,
						ErrorCodes.NODE_HAS_SERVERS,
						"Cannot delete node with servers assigned to it. Delete or move the servers first.",
					);
				}
				throw err;
			}

			// Immediate revoke: close live agent sockets + fail pending
			// requests so a deleted node stops receiving commands now.
			try {
				const gw = app.wsGateway as {
					closeAgentConnections?: (id: string, reason: string) => void;
					failPendingRequestsForNodePublic?: (id: string, reason: string) => void;
				} | undefined;
				gw?.closeAgentConnections?.(nodeId, "Node deleted");
				gw?.failPendingRequestsForNodePublic?.(nodeId, "Node deleted");
			} catch { /* best-effort */ }

			invalidateNodeListCache();
			reply.send({ success: true, deletedApiKeys: deletedKeys });

			// Broadcast node_deleted event
			const wsGatewayNodeDeleted = app.wsGateway;
			if (wsGatewayNodeDeleted?.pushToAdminSubscribers) {
				wsGatewayNodeDeleted.pushToAdminSubscribers('node_deleted', {
					type: 'node_deleted',
					nodeId,
					nodeName: node.name,
					deletedBy: request.user.userId,
					timestamp: new Date().toISOString(),
				});
			}

			return reply;
		},
	);
}
