import { prisma } from "../../db.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { randomUUID } from "crypto";
import { serialize } from "../../utils/serialize.js";
import { normalizeCpuAffinity } from "../../lib/cpu-affinity.js";
import { createAuditLog } from "../../middleware/audit.js";
import { apiError } from "../../lib/http-error.js";
import { ErrorCodes } from "../../shared-types.js";
import { findDisallowedServerEnvironmentKeys } from "../../lib/server-environment.js";
import { ensurePermission, hasNodeScope } from './shared.js';
import { canCreateServerOn, canPanel } from "../../lib/rbac/check.js";
import { hasGrant } from "../../lib/permissions.js";
import { resolveRequestPrincipal } from "../../lib/rbac/request.js";
import { flatPrincipalPermission } from "../../lib/rbac/principal.js";

export async function registerNodeImportRoutes(app: FastifyInstance) {

	// ============================================================================
	// AUTO-IMPORT: UNREGISTERED CONTAINERS
	// ============================================================================

	// Get unregistered containers discovered on a node (containers without DB server records)
	app.get(
		"/:nodeId/unregistered-containers",
		{ schema: { summary: "List unregistered containers", description: "List unregistered containers.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.read")) return reply;
			const { nodeId } = request.params as { nodeId: string };

			// Container discovery is read-only node visibility.
			if (!(await hasNodeScope(request, nodeId, "read"))) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "You don't have access to this node");
			}

			const node = await prisma.node.findUnique({
				where: { id: nodeId },
				select: { id: true, locationId: true },
			});
			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			// Get registered server IDs for this node
			const registeredServers = await prisma.server.findMany({
				where: { nodeId },
				select: { id: true },
			});
			const registeredIds = new Set(registeredServers.map((s) => s.id));

			// Get discovered containers from gateway
			const wsGateway = app.wsGateway;
			const discovered = wsGateway?.getDiscoveredContainers?.(nodeId) ?? [];

			// Filter out containers that are already registered
			const unregistered = discovered
				.filter((c: any) => !registeredIds.has(c.containerId))
				.map((c: any) => ({
					containerId: c.containerId,
					image: c.image,
					status: c.status,
					labels: c.labels,
					networkMode: c.networkMode,
					memoryLimitMb: c.memoryLimitMb,
					cpuCores: c.cpuCores,
					cpuCpus: c.cpuCpus,
					startupCommand: c.startupCommand,
					envVarNames: c.envVarNames,
					discoveredAt: c.discoveredAt,
				}));

			return reply.send({ success: true, data: unregistered });
		},
	);

	// Suggest template match for an unregistered container
	app.get(
		"/:nodeId/unregistered-containers/:containerId/suggest-template",
		{ schema: { summary: "Suggest a template", description: "Suggest a template.", tags: ["Nodes"], params: { type: "object", required: ['nodeId', 'containerId'], properties: { nodeId: { type: "string" }, containerId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.read")) return reply;
			const { nodeId, containerId } = request.params as { nodeId: string; containerId: string };

			// Template matching is read-only node visibility.
			if (!(await hasNodeScope(request, nodeId, "read"))) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "You don't have access to this node");
			}

			// Verify node exists
			const node = await prisma.node.findUnique({
				where: { id: nodeId },
				select: { id: true },
			});
			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			const wsGateway = app.wsGateway;
			const discovered = wsGateway?.getDiscoveredContainers?.(nodeId) ?? [];
			const container = discovered.find((c: any) => c.containerId === containerId);
			if (!container) {
				return apiError(reply, 404, ErrorCodes.NODE_CONTAINER_NOT_FOUND, "Container not found");
			}

			// Fetch all templates to match against
			const templates = await prisma.serverTemplate.findMany({
				select: {
					id: true,
					name: true,
					startup: true,
					variables: true,
					image: true,
					images: true,
				},
			});

			// Score each template based on matching signals
			const results = templates.map((template) => {
				let score = 0;
				const matchReasons: string[] = [];

				// 1. Match startup command pattern
				if (container.startupCommand && template.startup) {
					const templateStartup = template.startup.toLowerCase();
					const containerStartup = container.startupCommand.toLowerCase();

					// Extract structural parts of the template startup (non-variable tokens)
					const structuralTokens = templateStartup
						.split(/[\s]+/)
						.filter((t) => !t.startsWith("{{"))
						.filter((t) => t.length > 1);

					let matchedTokens = 0;
					for (const token of structuralTokens) {
						if (containerStartup.includes(token)) {
							matchedTokens++;
						}
					}
					if (structuralTokens.length > 0 && matchedTokens > 0) {
						const tokenScore = matchedTokens / structuralTokens.length;
						score += tokenScore * 50; // Up to 50 points for startup match
						if (tokenScore > 0.5) {
							matchReasons.push(`Startup command matches ${Math.round(tokenScore * 100)}%`);
						}
					}
				}

				// 2. Match env var names
				if (container.envVarNames && container.envVarNames.length > 0) {
					const templateVars = (template.variables as any[]) || [];
					const templateVarNames = new Set(
						templateVars.map((v: any) => v?.name).filter(Boolean),
					);

					if (templateVarNames.size > 0) {
						let matchedVars = 0;
						for (const varName of templateVarNames) {
							if (container.envVarNames.includes(varName)) {
								matchedVars++;
							}
						}
						if (matchedVars > 0) {
							const varScore = matchedVars / templateVarNames.size;
							score += varScore * 30; // Up to 30 points for env var match
							if (varScore > 0.3) {
								matchReasons.push(`${matchedVars}/${templateVarNames.size} env variables match`);
							}
						}
					}
				}

				// 3. Match image name
				if (container.image && template.image) {
					const containerImage = container.image.toLowerCase();
					const templateImages = [
						template.image,
						...((template.images as any[]) || []).map((i: any) => i?.image || ""),
					].map((i) => i.toLowerCase());

					for (const templateImage of templateImages) {
						if (!templateImage) continue;
						const containerRepoTag = containerImage.split(":")[0];
						const templateRepoTag = templateImage.split(":")[0];
						if (containerRepoTag === templateRepoTag) {
							score += 20;
							matchReasons.push(`Image matches: ${containerImage}`);
							break;
						}
						if (containerRepoTag.includes(templateRepoTag) || templateRepoTag.includes(containerRepoTag)) {
							score += 10;
							matchReasons.push(`Image repo similar: ${containerImage}`);
							break;
						}
					}
				}

				return {
					templateId: template.id,
					templateName: template.name,
					score: Math.round(score),
					matchReasons,
				};
			})
				.filter((r) => r.score > 0)
				.sort((a, b) => b.score - a.score)
				.slice(0, 5); // Top 5 matches

			return reply.send({ success: true, data: results });
		},
	);

	// Import a discovered container as a server
	app.post(
		"/:nodeId/import-server",
		{ schema: { summary: "Import a server", description: "Import a server.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 201: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const { nodeId } = request.params as { nodeId: string };

			// Server creation is panel server.create OR node.create_servers on
			// this node. Legacy node managers gain create_servers by pairing.
			const actorPerms: string[] = request.user?.permissions ?? [];
			const principal = await resolveRequestPrincipal(request);
			const canCreate = canCreateServerOn(principal, nodeId) ||
				(!request.user.rbacPrincipal && hasGrant(actorPerms, "server.create"));
			if (!canCreate) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Insufficient permissions");
			}
			const {
				containerId,
				name,
				templateId,
				ownerId,
				allocatedMemoryMb,
				allocatedCpuCores,
				allocatedDiskMb,
				primaryPort,
				portBindings,
				environment,
			} = request.body as {
				containerId: string;
				name: string;
				templateId: string;
				ownerId: string;
				allocatedMemoryMb?: number;
				allocatedCpuCores?: number;
				allocatedDiskMb?: number;
				primaryPort?: number;
				portBindings?: Record<number, number>;
				environment?: Record<string, string>;
			};

			// Validate required fields
			if (!containerId || !name || !templateId || !ownerId) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "containerId, name, templateId, and ownerId are required");
			}

			// Importing for another owner is the same delegated operation as
			// normal server creation; create permission alone must not reassign
			// a container to an arbitrary account.
			if (ownerId !== request.user.userId) {
				const canSetOwner = request.user.rbacPrincipal
					? canPanel(principal, 'user.create')
					: hasGrant(actorPerms, 'user.create');
				if (!canSetOwner) {
					return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions to create server for other user');
				}
			}

			// Validate node
			const node = await prisma.node.findUnique({
				where: { id: nodeId },
				select: { id: true, locationId: true },
			});
			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			// Verify container was discovered on this node
			const wsGateway = app.wsGateway;
			const discovered = wsGateway?.getDiscoveredContainers?.(nodeId) ?? [];
			const container = discovered.find((c: any) => c.containerId === containerId);
			if (!container) {
				return apiError(reply, 400, ErrorCodes.NODE_CONTAINER_NOT_FOUND, "Container not found on node. Agent reconciliation may be needed.");
			}

			// Verify no existing server with this container ID
			const existing = await prisma.server.findUnique({
				where: { id: containerId },
			});
			if (existing) {
				return apiError(reply, 409, ErrorCodes.CONFLICT, "A server with this container ID already exists");
			}

			// Validate template
			const template = await prisma.serverTemplate.findUnique({
				where: { id: templateId },
			});
			if (!template) {
				return apiError(reply, 404, ErrorCodes.TEMPLATE_NOT_FOUND, "Template not found");
			}

			// Validate owner
			const owner = await prisma.user.findUnique({
				where: { id: ownerId },
			});
			if (!owner) {
				return apiError(reply, 404, ErrorCodes.USER_NOT_FOUND, "Owner not found");
			}

			// Resolve environment with template defaults
			const templateVariables = (template.variables as any[]) || [];
			if (request.user.rbacPrincipal
				? !flatPrincipalPermission(principal, "admin.write")
				: !hasGrant(actorPerms, "admin.write")) {
				const disallowed = findDisallowedServerEnvironmentKeys(environment, templateVariables);
				if (disallowed.length > 0) {
					return apiError(
						reply,
						400,
						ErrorCodes.SERVER_VARIABLE_INVALID,
						`Environment variables are not declared by the template: ${disallowed.join(", ")}`,
						{ params: { name: disallowed.join(", ") } },
					);
				}
			}
			const templateDefaults = templateVariables.reduce((acc: Record<string, string>, variable: any) => {
				if (variable?.name && variable?.default !== undefined) {
					acc[variable.name] = String(variable.default);
				}
				return acc;
			}, {} as Record<string, string>);
			const resolvedEnvironment = {
				...templateDefaults,
				...(environment || {}),
			};

			// Derive status from container
			const status = container.status.includes("Up") ? "running" : "stopped";

			// Use discovered resource defaults if user didn't specify values
			const resolvedMemoryMb = allocatedMemoryMb ?? container.memoryLimitMb ?? template.allocatedMemoryMb;
			// Clamp cpu cores to >= 1: a 0 or missing value (unlimited imported
			// container) reaches the agent as quota 0, which runc treats as "no
			// CFS cap" — a silently uncapped noisy neighbor. Template default
			// remains the fallback when the container exposes no quota.
			const resolvedCpuCores = Math.max(1, Math.ceil(
				allocatedCpuCores
					?? (container.cpuCores ? Math.ceil(container.cpuCores) : undefined)
					?? template.allocatedCpuCores
					?? 1,
			));

			// Carry the running container's CPU pin into the record: the container
			// keeps it until something recreates it, and without this the pin
			// silently disappears on the next start. Canonicalise and ignore an
			// unparseable value rather than failing the import.
			const resolvedCpuAffinity = (() => {
				const rawCpus = typeof container.cpuCpus === "string" ? container.cpuCpus : null;
				if (!rawCpus) return null;
				try {
					return normalizeCpuAffinity(rawCpus);
				} catch {
					return null;
				}
			})();

			// Create server record — containerId IS the server.id (critical for agent sync)
			const server = await prisma.server.create({
				data: {
					id: containerId,                    // MUST match container name for agent sync
					uuid: randomUUID(),
					name,
					templateId,
					nodeId,
					locationId: node.locationId,
					ownerId,
					status,
					allocatedMemoryMb: resolvedMemoryMb,
					allocatedCpuCores: resolvedCpuCores,
					allocatedDiskMb: allocatedDiskMb ?? 10240,
					cpuAffinity: resolvedCpuAffinity,
					containerId,
					containerName: containerId,
					networkMode: container.networkMode || "bridge",
					primaryPort: primaryPort ?? 25565,
					portBindings: portBindings ?? {},
					environment: resolvedEnvironment,
					startupCommand: template.startup,
				},
			});

			// Create system log entry
			await prisma.serverLog.create({
				data: {
					serverId: server.id,
					stream: "system",
					data: `[Import] Server imported from existing container ${containerId}`,
				},
			});

			// Audit log
			await createAuditLog(request.user.userId, {
				action: "server.import",
				resource: "server",
				resourceId: server.id,
				request,
				details: {
					serverName: server.name,
					serverUuid: server.uuid,
					containerId,
					nodeId,
					templateId,
					ownerId,
					source: "auto_import",
				},
			});

			reply.status(201).send(serialize({ success: true, data: server }));

			// Broadcast via WS
			if (wsGateway?.pushToAdminSubscribers) {
				wsGateway.pushToAdminSubscribers('server_created', {
					type: 'server_created',
					serverId: server.id,
					nodeId,
					ownerId,
					timestamp: new Date().toISOString(),
				});
			}
			// Global stream too — the importer's owner list must see the row
			// without a manual refresh (mirrors routes/servers/core.ts).
			if (wsGateway?.pushToGlobalSubscribers) {
				void wsGateway.pushToGlobalSubscribers('server_created', {
					type: 'server_created',
					serverId: server.id,
					serverName: server.name,
					nodeId,
					ownerId,
					createdBy: request.user.userId,
					timestamp: new Date().toISOString(),
				});
			}

			return reply;
		},
	);
}
