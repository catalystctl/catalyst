import { prisma } from "../../db.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { getCurrentVersion } from "../../lib/panel-version.js";
import { createAuditLog } from "../../middleware/audit.js";
import { openSseStream } from "../../utils/sse.js";
import { apiError } from "../../lib/http-error.js";
import { ErrorCodes } from "../../shared-types.js";
import { ensurePermission, hasNodeScope, pushNodeUpdated, MAX_AGENT_LOG_VIEWERS_PER_NODE, agentLogStreams, createAgentLogStream } from './shared.js';
import type { AgentLogPusher } from './shared.js';

export async function registerNodeAgentRoutes(app: FastifyInstance) {

	// ── Agent Control Endpoints ────────────────────────────────────────────

	// Get detailed agent status
	app.get(
		"/:nodeId/agent/status",
		{ schema: { summary: "View status", description: "View status.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.read")) return reply;
			const { nodeId } = request.params as { nodeId: string };

			// Agent visibility is node-scoped: admin bits or node access.
			if (!(await hasNodeScope(request, nodeId, "read"))) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "You don't have access to this node");
			}

			const node = await prisma.node.findUnique({
				where: { id: nodeId },
				select: {
					id: true,
					isOnline: true,
					agentVersion: true,
					lastSeenAt: true,
					hostname: true,
					sftpEnabled: true,
					sftpPort: true,
					agentConfigPath: true,
					_count: { select: { servers: true } },
					servers: { select: { status: true } },
				},
			});

			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			const currentPanel = getCurrentVersion();
			const panelVersion = currentPanel === "unknown" ? null : currentPanel;
			const runningContainers = node.servers.filter((s: any) => s.status === "running").length;

			// Base data from DB
			const data: any = {
				nodeId: node.id,
				connected: node.isOnline,
				agentVersion: node.agentVersion,
				panelVersion,
				updateAvailable: panelVersion && node.agentVersion
					? (() => {
						const ap = node.agentVersion.replace(/^v/, '').split('.').map(Number);
						const pp = panelVersion.replace(/^v/, '').split('.').map(Number);
						for (let i = 0; i < Math.max(ap.length, pp.length); i++) {
							if ((pp[i] || 0) > (ap[i] || 0)) return true;
							if ((pp[i] || 0) < (ap[i] || 0)) break;
						}
						return false;
					})()
					: false,
				latestVersion: panelVersion,
				uptime: null,
				lastSeenAt: node.lastSeenAt,
				osInfo: null,
				kernelVersion: null,
				containerRuntime: null,
				runningContainers,
				totalContainers: node._count.servers,
				configPath: node.agentConfigPath,
				sftpPort: node.sftpPort,
				sftpEnabled: node.sftpEnabled,
			};

			// If agent is online, query it for rich system info
			if (node.isOnline) {
				const gateway = app.wsGateway;
				if (gateway) {
					try {
						const agentData = await gateway.requestFromAgent(nodeId, {
							type: "agent_status",
						});

						if (agentData) {
							// Merge agent-provided fields over the DB defaults
							if (agentData.uptime !== null && agentData.uptime !== undefined) data.uptime = agentData.uptime;
							if (agentData.osInfo) data.osInfo = agentData.osInfo;
							if (agentData.kernelVersion) data.kernelVersion = agentData.kernelVersion;
							if (agentData.containerRuntime) data.containerRuntime = agentData.containerRuntime;
							if (agentData.configPath) data.configPath = agentData.configPath;
							if (agentData.sftpEnabled !== null && agentData.sftpEnabled !== undefined) data.sftpEnabled = agentData.sftpEnabled;
							if (agentData.sftpPort !== null && agentData.sftpPort !== undefined) data.sftpPort = agentData.sftpPort;
						}
					} catch {
						// Agent may not support this request type yet — fall through with DB-only data
					}
				}
			}

			return reply.send({ success: true, data });
		},
	);

	// Get agent logs (initial batch)
	app.get(
		"/:nodeId/agent/logs",
		{ schema: { summary: "View agent logs", description: "View agent logs.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.read")) return reply;
			const { nodeId } = request.params as { nodeId: string };
			const { lines } = request.query as { lines?: string };

			// Agent visibility is node-scoped: admin bits or node access.
			if (!(await hasNodeScope(request, nodeId, "read"))) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "You don't have access to this node");
			}

			const node = await prisma.node.findUnique({ where: { id: nodeId } });
			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			if (!node.isOnline) {
				return reply.send({ success: true, data: [] });
			}

			const gateway = (app as any).wsGateway;
			if (!gateway) {
				return apiError(reply, 503, ErrorCodes.WEBSOCKET_GATEWAY_UNAVAILABLE, "WebSocket gateway unavailable");
			}

			try {
				const response = await gateway.requestFromAgent(nodeId, {
					type: "agent_logs",
					lines: Number(lines) || 200,
				});

				if (response?.logs) {
					return reply.send({ success: true, data: response.logs });
				}
				return reply.send({ success: true, data: [] });
			} catch {
				return apiError(reply, 503, ErrorCodes.NODE_AGENT_UNREACHABLE, "Failed to request logs from agent");
			}
		},
	);

	// Live agent log tail (SSE) — panel pulls from agent and pushes to browser.
	// Agents do not open a dedicated log socket; this is the true stream surface.
	app.get(
		"/:nodeId/agent/logs/stream",
		{ schema: { summary: "Stream agent logs", description: "Stream agent logs.", tags: ["Nodes"], produces: ["text/event-stream"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 200: { type: "string" }, 403: { type: "object", additionalProperties: true }, 404: { type: "object", additionalProperties: true }, 503: { type: "object", additionalProperties: true } } },
			onRequest: [app.authenticate],
			config: { rateLimit: false },
		},
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.read")) return reply;
			const { nodeId } = request.params as { nodeId: string };

			// Agent visibility is node-scoped: admin bits or node access.
			if (!(await hasNodeScope(request, nodeId, "read"))) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "You don't have access to this node");
			}

			const node = await prisma.node.findUnique({ where: { id: nodeId } });
			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			const gateway = (app as any).wsGateway;
			if (!gateway) {
				return apiError(reply, 503, ErrorCodes.WEBSOCKET_GATEWAY_UNAVAILABLE, "WebSocket gateway unavailable");
			}

			// Cap viewers per node BEFORE hijacking so a full stream still
			// returns JSON 503 (per-worker cap, like the console/admin streams).
			if ((agentLogStreams.get(nodeId)?.pushers.size ?? 0) >= MAX_AGENT_LOG_VIEWERS_PER_NODE) {
				return apiError(
					reply,
					503,
					ErrorCodes.SSE_SUBSCRIBER_LIMIT_REACHED,
					"Too many agent log viewers. Please try again later.",
				);
			}

			const sse = openSseStream(request, reply);
			sse.comment("connected");
			const writeEvent = (event: string, data: unknown) => {
				sse.push(event, data);
			};
			writeEvent("connected", { nodeId, timestamp: new Date().toISOString() });

			// Per-viewer dedupe: a joining viewer receives the current log
			// window as fresh lines, then only new ones.
			const seen = new Set<string>();
			const keyOf = (l: any) =>
				`${l?.timestamp ?? ""}|${l?.target ?? ""}|${l?.message ?? ""}`;

			const deliver: AgentLogPusher = (kind, logs) => {
				if (kind === "offline") {
					writeEvent("agent_logs", { nodeId, logs: [], offline: true });
					return;
				}
				if (kind === "error") {
					writeEvent("agent_logs_error", { nodeId, error: "pull_failed" });
					return;
				}
				const fresh: unknown[] = [];
				for (const l of logs) {
					const k = keyOf(l);
					if (seen.has(k)) continue;
					seen.add(k);
					fresh.push(l);
				}
				// Cap seen set
				if (seen.size > 5000) {
					const keep = [...seen].slice(-2000);
					seen.clear();
					for (const k of keep) seen.add(k);
				}
				if (fresh.length > 0) {
					writeEvent("agent_logs", { nodeId, logs: fresh });
				}
			};

			// Shared pull loop: one 2s poll per node across all viewers.
			const existingStream = agentLogStreams.get(nodeId);
			if (existingStream && existingStream.pushers.size >= MAX_AGENT_LOG_VIEWERS_PER_NODE) {
				// Cap TOCTOU between the pre-hijack check and registration.
				try {
					sse.push("error", {
						type: "error",
						error: ErrorCodes.SSE_SUBSCRIBER_LIMIT_REACHED,
						code: ErrorCodes.SSE_SUBSCRIBER_LIMIT_REACHED,
						timestamp: Date.now(),
					});
				} catch {
					/* socket already gone */
				}
				request.raw.destroy();
				return;
			}
			if (existingStream) {
				existingStream.pushers.add(deliver);
			} else {
				createAgentLogStream(nodeId, gateway, deliver);
			}

			let detached = false;
			const detach = () => {
				if (detached) return;
				detached = true;
				const entry = agentLogStreams.get(nodeId);
				if (!entry) return;
				entry.pushers.delete(deliver);
				if (entry.pushers.size === 0) {
					clearInterval(entry.timer);
					agentLogStreams.delete(nodeId);
				}
			};

			const heartbeat = setInterval(() => {
				try {
					sse.comment("heartbeat");
					// Named-event heartbeat: the FE half-open watchdog (P2.5)
					// needs a dispatched event, not just an SSE comment.
					sse.push("ping", { t: Date.now() });
				} catch {
					clearInterval(heartbeat);
					detach();
				}
			}, 25_000);

			request.raw.on("close", () => {
				clearInterval(heartbeat);
				detach();
			});
		},
	);

	// Restart agent
	app.post(
		"/:nodeId/agent/restart",
		{ schema: { summary: "Restart the agent", description: "Restart the agent.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.agent_control")) return reply;
			const { nodeId } = request.params as { nodeId: string };

			// Agent control is node-scoped: write-admin or node access.
			if (!(await hasNodeScope(request, nodeId, "write"))) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "You don't have access to this node");
			}

			const node = await prisma.node.findUnique({ where: { id: nodeId } });
			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			if (!node.isOnline) {
				return apiError(reply, 409, ErrorCodes.NODE_OFFLINE, "Agent is offline");
			}

			const gateway = (app as any).wsGateway;
			if (!gateway) {
				return apiError(reply, 503, ErrorCodes.WEBSOCKET_GATEWAY_UNAVAILABLE, "WebSocket gateway unavailable");
			}

			const sent = await gateway.sendToAgent(nodeId, {
				type: "restart_agent",
			});

			if (!sent) {
				return apiError(reply, 503, ErrorCodes.NODE_AGENT_UNREACHABLE, "Failed to send restart command to agent");
			}

			await createAuditLog(request.user.userId, {
				action: "agent.restart",
				resource: "node",
				resourceId: nodeId,
				request,
				details: {
					nodeName: node.name,
					publicAddress: node.publicAddress,
					isOnline: node.isOnline,
					agentVersion: (node as any).agentVersion ?? undefined,
				},
			});

			return reply.send({ success: true, data: { sent: true } });
		},
	);

	// Trigger agent update
	app.post(
		"/:nodeId/agent/update",
		{ schema: { summary: "Trigger a node agent update", description: "Trigger a node agent update.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.agent_control")) return reply;
			const { nodeId } = request.params as { nodeId: string };
			const { targetVersion } = request.body as { targetVersion?: string };

			// Agent control is node-scoped: write-admin or node access.
			if (!(await hasNodeScope(request, nodeId, "write"))) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "You don't have access to this node");
			}

			const node = await prisma.node.findUnique({ where: { id: nodeId } });
			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			if (!node.isOnline) {
				return apiError(reply, 409, ErrorCodes.NODE_OFFLINE, "Agent is offline");
			}

			const gateway = (app as any).wsGateway;
			if (!gateway) {
				return apiError(reply, 503, ErrorCodes.WEBSOCKET_GATEWAY_UNAVAILABLE, "WebSocket gateway unavailable");
			}

			const currentPanel = getCurrentVersion();
			// GitHub tags are v-prefixed ("v1.50.3"); the agent's updater only
			// accepts digits and dots, so normalize before forwarding. The
			// panel's latestVersion field is a raw tag_name.
			const requested = typeof targetVersion === "string"
				? targetVersion.trim().replace(/^v/i, "")
				: "";
			if (requested && !/^\d+(\.\d+)+$/.test(requested)) {
				return apiError(
					reply,
					400,
					ErrorCodes.VALIDATION_ERROR,
					"targetVersion must be a version like 1.50.3",
				);
			}
			const version =
				requested ||
				(currentPanel === "unknown" ? undefined : currentPanel);
			const sent = await gateway.sendToAgent(nodeId, {
				type: "update_agent",
				targetVersion: version,
			});

			if (!sent) {
				return apiError(reply, 503, ErrorCodes.NODE_AGENT_UNREACHABLE, "Failed to send update command to agent");
			}

			// Optimistic admin SSE so the control panel flips to "updating" immediately.
			try {
				gateway.pushToAdminSubscribers?.("agent_update_started", {
					type: "agent_update_started",
					nodeId,
					targetVersion: version ?? null,
					progress: 0,
					timestamp: new Date().toISOString(),
				});
			} catch {
				/* non-fatal */
			}

			await createAuditLog(request.user.userId, {
				action: "agent.update",
				resource: "node",
				resourceId: nodeId,
				request,
				details: {
					nodeName: node.name,
					publicAddress: node.publicAddress,
					targetVersion: version,
					previousVersion: (node as any).agentVersion ?? undefined,
				},
			});

			return reply.send({ success: true, data: { sent: true } });
		},
	);

	// Get agent update status
	app.get(
		"/:nodeId/agent/update-status",
		{ schema: { summary: "View update status", description: "View update status.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.read")) return reply;
			const { nodeId } = request.params as { nodeId: string };

			// Agent visibility is node-scoped: admin bits or node access.
			if (!(await hasNodeScope(request, nodeId, "read"))) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "You don't have access to this node");
			}

			const node = await prisma.node.findUnique({ where: { id: nodeId } });
			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			const gateway = (app as any).wsGateway;
			if (!gateway || !node.isOnline) {
				return reply.send({
					success: true,
					data: {
						currentVersion: node.agentVersion,
						targetVersion: null,
						status: "idle",
						progress: 0,
						error: null,
						startedAt: null,
					},
				});
			}

			try {
				const response = await gateway.requestFromAgent(nodeId, {
					type: "agent_update_status",
				});

				if (response) {
					return reply.send({ success: true, data: response });
				}
			} catch {
				// Agent might not support this request type yet
			}

			return reply.send({
				success: true,
				data: {
					currentVersion: node.agentVersion,
					targetVersion: null,
					status: "idle",
					progress: 0,
					error: null,
					startedAt: null,
				},
			});
		},
	);

	// Ping agent
	app.post(
		"/:nodeId/agent/ping",
		{ schema: { summary: "Ping the agent", description: "Ping the agent.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.read")) return reply;
			const { nodeId } = request.params as { nodeId: string };

			// Agent visibility is node-scoped: admin bits or node access.
			if (!(await hasNodeScope(request, nodeId, "read"))) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "You don't have access to this node");
			}

			const node = await prisma.node.findUnique({ where: { id: nodeId } });
			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			if (!node.isOnline) {
				return apiError(reply, 409, ErrorCodes.NODE_OFFLINE, "Agent is offline");
			}

			const gateway = (app as any).wsGateway;
			if (!gateway) {
				return apiError(reply, 503, ErrorCodes.WEBSOCKET_GATEWAY_UNAVAILABLE, "WebSocket gateway unavailable");
			}

			const start = Date.now();
			try {
				const response = await gateway.requestFromAgent(nodeId, {
					type: "ping",
				});
				const latencyMs = Date.now() - start;

				if (response) {
					return reply.send({ success: true, data: { latencyMs } });
				}
			} catch {
				// fall through
			}

			return apiError(reply, 504, ErrorCodes.NODE_AGENT_UNREACHABLE, "Agent did not respond to ping");
		},
	);

	// Get agent config
	app.get(
		"/:nodeId/agent/config",
		{ schema: { summary: "Manage agent configuration", description: "Manage agent configuration.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.read")) return reply;
			const { nodeId } = request.params as { nodeId: string };

			// Agent config is node-scoped read visibility (admin.read or node
			// access) per audit TARGET-§2.6.
			if (!(await hasNodeScope(request, nodeId, "read"))) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "You don't have access to this node");
			}

			const node = await prisma.node.findUnique({ where: { id: nodeId } });
			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			if (!node.isOnline) {
				return apiError(reply, 409, ErrorCodes.NODE_OFFLINE, "Agent is offline");
			}

			const gateway = (app as any).wsGateway;
			if (!gateway) {
				return apiError(reply, 503, ErrorCodes.WEBSOCKET_GATEWAY_UNAVAILABLE, "WebSocket gateway unavailable");
			}

			try {
				const response = await gateway.requestFromAgent(nodeId, {
					type: "agent_config",
				});

				if (response) {
					return reply.send({ success: true, data: response });
				}
			} catch {
				// Agent might not support this yet
			}

			return apiError(reply, 503, ErrorCodes.NODE_AGENT_UNREACHABLE, "Failed to retrieve agent config");
		},
	);

	// Update agent config
	app.put(
		"/:nodeId/agent/config",
		{ schema: { summary: "Manage agent configuration", description: "Manage agent configuration.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.agent_control")) return reply;
			const { nodeId } = request.params as { nodeId: string };
			const { content, allowUnsafe } = request.body as {
				content: string;
				allowUnsafe?: boolean;
			};

			// Agent config writes are node-scoped: write-admin or node access.
			if (!(await hasNodeScope(request, nodeId, "write"))) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "You don't have access to this node");
			}

			if (!content || typeof content !== 'string') {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Config content is required");
			}

			const node = await prisma.node.findUnique({ where: { id: nodeId } });
			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			if (!node.isOnline) {
				return apiError(reply, 409, ErrorCodes.NODE_OFFLINE, "Agent is offline");
			}

			const gateway = (app as any).wsGateway;
			if (!gateway) {
				return apiError(reply, 503, ErrorCodes.WEBSOCKET_GATEWAY_UNAVAILABLE, "WebSocket gateway unavailable");
			}

			try {
				const response = await gateway.requestFromAgent(nodeId, {
					type: "agent_config_update",
					content,
					// The editor round-trips the whole file, which always contains
					// security-sensitive keys (release_repo, sftp, cni_*, systemd,
					// config_path). The agent accepts those only with this explicit
					// opt-in, which also makes it back up the current config.
					allowUnsafe: allowUnsafe === true,
				});

				if (response?.saved) {
					await createAuditLog(request.user.userId, {
						action: "agent.config_update",
						resource: "node",
						resourceId: nodeId,
						request,
						details: {
							nodeName: node.name,
							publicAddress: node.publicAddress,
							configBytes: content.length,
							allowUnsafe: allowUnsafe === true,
						},
					});

					pushNodeUpdated(app, nodeId, request.user.userId, "agent_config_updated");

					return reply.send({ success: true, data: { saved: true } });
				}

				if (typeof response?.error === 'string' && response.error) {
					return apiError(
						reply,
						400,
						ErrorCodes.AGENT_CONFIG_REJECTED,
						`Agent rejected the config: ${response.error}`,
						{ params: { reason: response.error } },
					);
				}
			} catch {
				// fall through
			}

			return apiError(reply, 503, ErrorCodes.NODE_AGENT_UNREACHABLE, "Failed to update agent config");
		},
	);

	// Enable/disable host networking on the node (agent network policy).
	// The agent applies it live and persists it to config.toml, so servers
	// using networkMode "host" can start without an agent restart.
	app.post(
		"/:nodeId/host-network",
		{ schema: { summary: "View host networking", description: "View host networking.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.agent_control")) return reply;
			const { nodeId } = request.params as { nodeId: string };
			const body = request.body as { enabled?: unknown } | undefined;

			// Host-network rewrites are node-scoped: write-admin or node access.
			if (!(await hasNodeScope(request, nodeId, "write"))) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "You don't have access to this node");
			}

			if (typeof body?.enabled !== "boolean") {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "enabled (boolean) is required");
			}
			const enabled = body.enabled;

			const node = await prisma.node.findUnique({ where: { id: nodeId } });
			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			if (!node.isOnline) {
				return apiError(reply, 409, ErrorCodes.NODE_OFFLINE, "Agent is offline");
			}

			const gateway = (app as any).wsGateway;
			if (!gateway) {
				return apiError(reply, 503, ErrorCodes.WEBSOCKET_GATEWAY_UNAVAILABLE, "WebSocket gateway unavailable");
			}

			try {
				const response = await gateway.requestFromAgent(nodeId, {
					type: "set_host_network",
					enabled,
				});

				if (response?.success) {
					await createAuditLog(request.user.userId, {
						action: "node.host_network.update",
						resource: "node",
						resourceId: nodeId,
						request,
						details: {
							nodeName: node.name,
							enabled,
							persisted: response.persisted ?? false,
						},
					});

					pushNodeUpdated(app, nodeId, request.user.userId, "host_network_updated");

					return reply.send({
						success: true,
						data: {
							allowHostNetwork: response.allowHostNetwork ?? enabled,
							persisted: response.persisted ?? false,
						},
					});
				}

				if (response && response.success === false) {
					return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR,
						typeof response.error === "string" ? response.error : "Agent rejected the request");
				}
			} catch {
				// Older agents do not know this command.
			}

			return apiError(reply, 503, ErrorCodes.NODE_AGENT_UNREACHABLE, "Agent did not respond to the host-network update");
		},
	);
}
