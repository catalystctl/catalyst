// Load .env before anything else — Bun did this automatically, Node.js does not
import "dotenv/config";

import cluster from "cluster";
import Fastify from "fastify";
import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from "fastify";
import fastifyCompress from "@fastify/compress";
import fastifyWebsocket from "@fastify/websocket";
import fastifyCors from "@fastify/cors";
import fastifyRateLimit from "@fastify/rate-limit";
import { RedisRateLimitStore } from "./lib/rate-limit-store.js";
import { buildRateLimitKey } from "./lib/rate-limit-key.js";
import { copyAuthProxyHeaders } from "./lib/auth-forward-headers.js";
import fastifyHelmet from "@fastify/helmet";
import fastifyMultipart from "@fastify/multipart";
import fastifySwagger from "@fastify/swagger";
import { describeError } from "./utils/describe-error.js";
import { redactUrlForLog } from "./lib/secret-redaction.js";
import fastifySwaggerUi from "@fastify/swagger-ui";
import { createLogger } from "./lib/logging.js";
import { prisma } from "./db.js";
import "./types.js"; // Load type augmentations
import { WebSocketGateway, setWsGateway } from "./websocket/gateway.js";
import { setErrorLoggerGateway, captureSystemError } from "./services/error-logger.js";
import { mapHttpError, sendProblem, notFoundHandler, registerProblemDetailsHook } from "./lib/http-error.js";
import { registerApiVersioning, rewriteVersionedApiUrl } from "./lib/api-version.js";
import { ServerState } from "./shared-types.js";
import { ServerStateMachine } from "./services/state-machine.js";
import { applyRemoteCacheInvalidate, onCacheInvalidate } from "./lib/cache-bus.js";
import { subscribeCacheInvalidations } from "./lib/event-bus.js";

import { createAuthenticate, enforceRouteKeyScope } from "./middleware/authenticate.js";

import { closeRedis, getRedis, getRedisStats } from "./lib/redis.js";
import { authRoutes } from "./routes/auth.js";
import { nodeRoutes } from "./routes/nodes.js";
import { serverRoutes } from "./routes/servers.js";
import { templateRoutes } from "./routes/templates.js";
import { nestRoutes } from "./routes/nests.js";
import { locationRoutes } from "./routes/locations.js";
import { metricsRoutes } from "./routes/metrics.js";
import { adminEventsRoutes } from "./routes/admin-events.js";
import { metricsStreamRoutes } from "./routes/metrics-stream.js";
import { backupRoutes } from "./routes/backups.js";
import { adminRoutes } from "./routes/admin.js";
import { envRoutes } from "./routes/env.js";
import { roleRoutes } from "./routes/roles.js";
import { rbacRoutes } from "./routes/rbac.js";
import { taskRoutes } from "./routes/tasks.js";
import { bulkServerRoutes } from "./routes/bulk-servers.js";
import { consoleStreamRoutes } from "./routes/console-stream.js";
import { sseEventsRoutes } from "./routes/sse-events.js";
import { WebhookService } from "./services/webhook-service.js";
import { TaskScheduler } from "./services/task-scheduler.js";
import { alertRoutes } from "./routes/alerts.js";
import { dashboardRoutes } from "./routes/dashboard.js";
import { providerKeyRoutes } from "./routes/provider-keys.js";
import { setupRoutes } from "./routes/setup.js";
import { settingsRoutes } from "./routes/settings.js";
import { resolveApiKeySecret } from "./services/api-key-service.js";
import { apiKeyRoutes } from "./routes/api-keys.js";
import { AlertService } from "./services/alert-service.js";
import { getSecuritySettings, MAX_UPLOAD_MB_CEILING } from "./services/mailer.js";
import {
	bootstrapCluster,
	shouldRunBackgroundJobs,
	backgroundJobOwnerLabel,
} from "./cluster.js";
import { createServerBackup } from "./services/create-backup.js";

import { startAuditRetention } from "./services/audit-retention.js";
import { startStatRetention } from "./services/stat-retention.js";
import { startBackupRetention, startStuckBackupStateWatchdog } from "./services/backup-retention.js";
import { startLogRetention } from "./services/log-retention.js";
import { startMetricsRetention } from "./services/metrics-retention.js";
import { startAuthRetention } from "./services/auth-retention.js";
import { auth } from "./auth.js";
import { PluginLoader } from "./plugins/loader.js";

import { DISCLAIMER_VERSION } from "./plugins/safety.js";
import { pluginRoutes } from "./routes/plugins.js";
import { FileTunnelService } from "./services/file-tunnel.js";
import { buildServerStartMessage } from "./services/start-message.js";
import { fileTunnelRoutes } from "./routes/file-tunnel.js";
import { migrationRoutes } from "./routes/migration.js";
import { mcpRoutes } from "./routes/mcp.js";
import { registerServerInlineRoutes } from "./routes/server-inline.js";
import { updateRoutes } from "./routes/update.js";

import { verifyAgentApiKey } from "./lib/agent-auth.js";
import { getCurrentVersion } from "./lib/panel-version.js";

import { initializeMetrics, registerMetricsEndpoint } from "./services/metrics-exporter.js";
import { requestIdMiddleware, generateRequestId } from "./middleware/request-id.js";
import { createProbeHandlers, evaluateReadiness } from "./lib/health.js";
import { isShuttingDown, markShuttingDown } from "./lib/lifecycle-state.js";
import { isTracingActive, shutdownTracing } from "./lib/tracing.js";
import { closeLiveStreams } from "./lib/live-streams.js";
import { createShutdownRunner } from "./lib/shutdown.js";
import { resolveMetricsRoute } from "./lib/metrics-route.js";

import { config, isFairMode, isSuspensionEnforced } from "./config.js";


// Resolve API_KEY_SECRET early (falls back to BETTER_AUTH_SECRET). Fail fast if
// neither is set so deployment-token / API-key routes never 500 mid-request.
if (process.env.NODE_ENV !== "test") {
	resolveApiKeySecret();
}

const logger = createLogger();
/** How long a scheduled "stop before backup" waits for the graceful stop. */
const SCHEDULED_BACKUP_STOP_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Wait for a server's status to reach `target`, error out, or time out.
 * Uses the gateway's server_state_update events (no 2 s DB polling): subscribe
 * first, then read the current row once to close the subscribe/emit race.
 * Scheduled "stop before backup" uses it so the backup only starts once the
 * agent has confirmed the container is down.
 */
async function waitForServerState(
	serverId: string,
	target: ServerState,
	timeoutMs: number,
): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		let settled = false;
		let unsubscribe: () => void = () => {};
		const finish = (value: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			unsubscribe();
			resolve(value);
		};
		const timer = setTimeout(() => finish(false), timeoutMs);
		unsubscribe = wsGateway.onServerStateUpdate(serverId, (state) => {
			if (state === target) finish(true);
			else if (state === ServerState.ERROR) finish(false);
		});
		void prisma.server
			.findUnique({ where: { id: serverId }, select: { status: true } })
			.then((row) => {
				if (row?.status === target) finish(true);
				else if (row?.status === ServerState.ERROR) finish(false);
			})
			.catch(() => finish(false));
	});
}

// TRUST_PROXY config contract (config.server.trustProxy) — defaults FALSE:
// client IPs must not be taken from X-Forwarded-* unless the process is behind
// a known proxy (1/true/yes/on enables it).
const trustProxy = config.server.trustProxy;

const app = Fastify({
	// Share the module logger with Fastify so request logs honor LOG_LEVEL and
	// go through pino-pretty in dev (previously `logger: true` built a second,
	// default pino instance that logged every request at info in production).
	// The cast is type-only: pino's Logger satisfies FastifyBaseLogger at
	// runtime, but pino 10's BaseLogger declares msgPrefix which Fastify's
	// structural type does not.
	loggerInstance: logger as FastifyBaseLogger,
	// Request logging (the default incoming/completed lines) is the largest
	// fixed per-request cost once handlers are cached — 2 log lines × every
	// request. Errors still log via the error handler and request.log.* calls.
	// Production defaults to OFF (opt back in with REQUEST_LOGGING=true); dev
	// keeps it ON; REQUEST_LOGGING=false disables everywhere.
	disableRequestLogging:
		process.env.REQUEST_LOGGING === "false" ||
		(process.env.NODE_ENV === "production" &&
			process.env.REQUEST_LOGGING !== "true"),
	// Honor an inbound x-request-id (safe token only) so every access-log line
	// carries the caller's correlation id; otherwise generate one.
	genReqId: (req) =>
		generateRequestId(
			req.headers as Record<string, string | string[] | undefined>,
		),
	bodyLimit: 10485760, // 10MB global — upload/file routes override with a higher per-route limit
	trustProxy,
	// Keep client connections (and idle pooled connections from reverse
	// proxies) alive across Node's 5s default so benchmark/load traffic does
	// not churn TCP handshakes; aligned above the typical nginx 60s upstream
	// idle timeout.
	keepAliveTimeout: 61_000,
	// Bound request upload/read time so a stalled client cannot hold a socket
	// and its handler open indefinitely. Overridable via REQUEST_TIMEOUT_MS.
	requestTimeout: config.server.requestTimeoutMs,
	// Canonical API surface is /api/v1; legacy /api paths remain aliases.
	rewriteUrl: (req) => rewriteVersionedApiUrl(req.url ?? ""),
});
registerApiVersioning(app);
registerProblemDetailsHook(app);

// Parse application/octet-stream as raw Buffer (used by file tunnel stream responses)
app.addContentTypeParser(
	"application/octet-stream",
	(_request, payload, done) => {
		// Keep the body as a readable stream. Consumers which need a durable body
		// (file tunnel responses) spool it to disk with their own byte limit. The
		// old parser concatenated arbitrarily large agent responses in the heap.
		done(null, payload);
	},
);

app.setErrorHandler((error, request, reply) => {
	const mapped = mapHttpError(error);
	const requestId =
		typeof request.id === "string" && request.id.length > 0
			? request.id
			: undefined;
	const logPayload = {
		err: error,
		statusCode: mapped.status,
		code: mapped.code,
		url: redactUrlForLog(request.url),
		method: request.method,
		requestId,
	};
	if (mapped.status >= 500) {
		logger.error(logPayload, "HTTP error");
	} else {
		logger.warn(logPayload, "HTTP client error");
	}
	// Persist 5xx always. Persist mapped Prisma 4xx as warn so unique-constraint
	// / FK failures remain visible in the admin feed without 401/404 spam.
	if (mapped.status >= 500 || mapped.prismaCode) {
		captureSystemError({
			level: mapped.status >= 500 ? "error" : "warn",
			component: "HTTP",
			message: (error as Error).message || "Internal Server Error",
			stack: (error as Error).stack,
			requestId,
			metadata: {
				statusCode: mapped.status,
				code: mapped.code,
				prismaCode: mapped.prismaCode,
				url: redactUrlForLog(request.url),
				method: request.method,
			},
			userId: (request as { user?: { userId?: string } }).user?.userId,
		}).catch(() => {});
	}
	sendProblem(reply, mapped.status, mapped.code, mapped.message, {
		requestId,
	});
});

app.setNotFoundHandler(notFoundHandler);

const wsGateway = new WebSocketGateway(prisma, logger);
setWsGateway(wsGateway);
setErrorLoggerGateway(wsGateway);
// Cross-host cache coherence: apply Redis invalidations locally (no-op without REDIS_URL).
subscribeCacheInvalidations((channel, payload) => {
  // Routes into the onCacheInvalidate handlers, including 'server-access' below.
  applyRemoteCacheInvalidate(channel, payload);
}).catch(() => { /* degraded mode */ });
// Keep the gateway's server-access allowlist coherent across workers/hosts:
// a revocation on instance A must not keep streaming on instance B for 30s.
// cache-bus relays invalidations over cluster IPC (same-host multi-worker,
// works WITHOUT Redis) and over Redis pub/sub (cross-host, applied through
// applyRemoteCacheInvalidate above) — this handler covers both paths exactly
// once, plus the mutating worker's own local broadcast.
onCacheInvalidate('server-access', (payload) => {
  wsGateway.invalidateServerAccess(payload.flushAll ? undefined : payload.serverId);
});
// Best-effort Redis connect so the first command does not pay dial latency.
getRedis()?.connect().catch(() => { /* degraded mode */ });
// Bounded observability for Redis outages: at most one warn log / SystemError
// per 30s window (enforced by the client), plus a signal when the circuit opens.
const redisClient = getRedis();
if (redisClient) {
  redisClient.failureEventSink = (event) => {
    const message = event === 'circuit-open'
      ? 'Redis circuit opened — degraded mode until it recovers'
      : 'Redis failure — operating in degraded mode';
    logger.warn({ component: 'Redis', event }, message);
    if (event === 'circuit-open') {
      void captureSystemError({
        component: 'Redis',
        level: 'warn',
        message,
        metadata: { stats: getRedisStats() },
      });
    }
  };
}
const taskScheduler = new TaskScheduler(prisma, logger);
const webhookService = new WebhookService(prisma, logger);
const alertService = new AlertService(prisma, logger);
const fileTunnel = new FileTunnelService(logger);
const pluginLoader = new PluginLoader(
	process.env.PLUGINS_DIR || "/var/lib/catalyst/plugins",
	prisma,
	logger,
	wsGateway,
	app,
	{ hotReload: process.env.PLUGIN_HOT_RELOAD !== "false" },
);
const retentionIntervals: Array<ReturnType<typeof setInterval>> = [];
const retentionStartTimers: Array<ReturnType<typeof setTimeout>> = [];

// Set task executor for the scheduler
taskScheduler.setTaskExecutor({
	executeTask: async (task: any) => {
		const action = task.action;
		if (!action) {
			logger.warn({ taskId: task.id }, "Scheduled task missing action");
			return;
		}
		const server = task.serverId
			? await prisma.server.findUnique({
					where: { id: task.serverId },
					include: { template: true, node: true },
				})
			: null;
		if (!server) {
			logger.warn({ taskId: task.id }, "Scheduled task server not found");
			return;
		}
		if (isSuspensionEnforced() && server.suspendedAt) {
			logger.warn(
				{ taskId: task.id, serverId: server.id },
				"Scheduled task blocked: server suspended",
			);
			return;
		}
		if (action === "backup") {
			const stopBeforeBackup = task.payload?.stopBeforeBackup === true;
			const startAfterBackup = task.payload?.startAfterBackup === true;
			// Compression is opt-out (matches the manual create-backup default):
			// only an explicit false stores a plain, uncompressed .tar.
			const compressed = task.payload?.compressed !== false;

			if (stopBeforeBackup) {
				// A backup can only be taken from STOPPED: gracefully stop a running
				// server first and wait for the agent to report it down before
				// creating the archive.
				const current = await prisma.server.findUnique({
					where: { id: server.id },
					select: { status: true },
				});
				const status = current?.status as ServerState | undefined;
				if (status && status !== ServerState.STOPPED) {
					if (!ServerStateMachine.canStop(status)) {
						throw new Error(
							`Scheduled backup cannot stop the server (state: ${status})`,
						);
					}
					await wsGateway.sendToAgent(server.nodeId, {
						type: "stop_server",
						serverId: server.id,
						serverUuid: server.uuid,
					});
					logger.info(
						{ taskId: task.id, serverId: server.id, status },
						"Scheduled backup: gracefully stopping server first",
					);
					const stopped = await waitForServerState(
						server.id,
						ServerState.STOPPED,
						SCHEDULED_BACKUP_STOP_TIMEOUT_MS,
					);
					if (!stopped) {
						throw new Error(
							"Server did not stop in time for the scheduled backup",
						);
					}
				}
			}

			// Use the same locking / quota / DB-row path as HTTP create-backup.
			const result = await createServerBackup({
				prisma,
				logger,
				server,
				name: typeof task.payload?.name === "string" ? task.payload.name : undefined,
				compressed,
				startAfterBackup,
				sendToAgent: (nodeId, message) => wsGateway.sendToAgent(nodeId, message),
				onStarted: async ({ serverId, backupId, backupName }) => {
					if (wsGateway.routeToClients) {
						await wsGateway
							.routeToClients(serverId, {
								type: "backup_started",
								serverId,
								backupId,
								backupName,
								timestamp: Date.now(),
								scheduled: true,
								taskId: task.id,
							})
							.catch(() => {});
					}
				},
			});
			if (!result.ok) {
				logger.warn(
					{ taskId: task.id, serverId: server.id, error: result.error, statusCode: result.statusCode },
					"Scheduled backup failed pre-checks or agent dispatch",
				);
				throw new Error(result.error);
			}
			logger.info(
				{
					taskId: task.id,
					serverId: server.id,
					backupId: result.backupId,
					compressed,
					startAfterBackup,
				},
				"Scheduled backup started",
			);
			return;
		}

		if (action === "command") {
			const command = task.payload?.command;
			if (!command) {
				logger.warn(
					{ taskId: task.id },
					"Scheduled task command missing payload.command",
				);
				return;
			}
			await wsGateway.sendToAgent(server.nodeId, {
				type: "console_input",
				serverId: server.id,
				serverUuid: server.uuid,
				data: `${command}\n`,
			});
			return;
		}

		if (action === "restart" || action === "start") {
			// Same payload builder as the HTTP power routes: a task must not
			// start the server with a different image, startup command or
			// environment than a manual start would.
			const { message, hostNetworkIpError } = buildServerStartMessage({
				type: action === "restart" ? "restart_server" : "start_server",
				server,
			});
			if (hostNetworkIpError) {
				logger.warn(
					{ taskId: task.id, serverId: server.id, error: hostNetworkIpError },
					"Scheduled start without CATALYST_NETWORK_IP: invalid host network IP",
				);
			}
			await wsGateway.sendToAgent(server.nodeId, message);
			return;
		}

		if (action === "stop") {
			await wsGateway.sendToAgent(server.nodeId, {
				type: "stop_server",
				serverId: server.id,
				serverUuid: server.uuid,
			});
			return;
		}

		logger.warn({ taskId: task.id, action }, "Unknown scheduled task action");
	},
});

// ============================================================================
// MIDDLEWARE
// ============================================================================

const authenticate = createAuthenticate({ logger });

(app as any).authenticate = authenticate;
// Key-scope ceiling: API-key requests must hold the route's declared
// permission(s) via config.requiredPermission (the same route config
// object as rateLimit). App-level preHandler hooks run before
// route-level preHandlers, so routes that authenticate via preHandler
// are covered by the tail-check inside authenticate itself; both
// checks are idempotent.
app.addHook("preHandler", async (request: FastifyRequest, reply: FastifyReply) => {
	if (!await enforceRouteKeyScope(request, reply)) return reply;
});
(app as any).wsGateway = wsGateway;
(app as any).fileTunnel = fileTunnel;
(app as any).taskScheduler = taskScheduler;
(app as any).webhookService = webhookService;
(app as any).alertService = alertService;
// (app as any).auth is set after initAuth() below
(app as any).prisma = prisma;
(app as any).pluginLoader = pluginLoader;

// ============================================================================
// SETUP
// ============================================================================

function getPanelVersion(): string {
	return getCurrentVersion();
}

async function bootstrap() {
	try {
		logger.info(`Catalyst Backend v${getPanelVersion()}`);
		logger.info(
			{ tracing: isTracingActive() ? "enabled" : "disabled" },
			"OpenTelemetry tracing status",
		);
		
		// Initialize Prometheus metrics exporter
		const metricsExporter = initializeMetrics();
		
		// Add request ID middleware for distributed tracing
		app.addHook("onRequest", requestIdMiddleware);
		
		// Track HTTP request duration and count for Prometheus
		app.addHook("onRequest", async (request) => {
			(request as any).startTime = process.hrtime.bigint();
		});
		app.addHook("onResponse", async (request, reply) => {
			const startTime = (request as any).startTime;
			if (startTime && metricsExporter) {
				const durationNs = process.hrtime.bigint() - startTime;
				const durationSeconds = Number(durationNs) / 1_000_000_000;
				metricsExporter.recordHttpRequest(
					request.method,
					resolveMetricsRoute(request),
					reply.statusCode,
					durationSeconds,
				);
			}
		});
		
		// Register security plugins
		// Response compression — gzip/br/deflate for smaller payloads
		// Enabled by default; set ENABLE_COMPRESSION=false to disable.
		if (process.env.ENABLE_COMPRESSION !== "false") {
			await app.register(fastifyCompress, {
				global: true,
				encodings: ["gzip", "br", "deflate"],
				threshold: 1024, // Only compress responses > 1KB
				// Never compress SSE or raw binary downloads — curl -f / mid-stream
				// gzip aborts look like HTTP 200 with a truncated body.
				customTypes: /^(?!text\/event-stream)(?!application\/octet-stream).*/i,
			} as any);
			app.addHook("onSend", async (_request, reply, _payload) => {
				const ct = reply.getHeader("content-type")?.toString() ?? "";
				if (
					ct.includes("text/event-stream") ||
					ct.includes("application/octet-stream")
				) {
					reply.removeHeader("content-encoding");
					reply.header("content-encoding", "identity");
				}
			});
		}

		await app.register(fastifyHelmet, {
			contentSecurityPolicy: {
				directives: {
					defaultSrc: ["'self'"],
					styleSrc: ["'self'"],
					scriptSrc: ["'self'"],
					imgSrc: ["'self'", "data:", "https:"],
				},
			},
			crossOriginEmbedderPolicy: false, // Allow WebSocket connections
			hsts:
				process.env.NODE_ENV === "production"
					? { maxAge: 31536000, includeSubDomains: true, preload: true }
					: false,
		});

		// --- Benchmark fair mode: disable rate limiting for max-throughput tests ---
		// Single policy in config.isFairMode() (never honored in production).
		const fairMode = isFairMode();
		if (fairMode) {
			logger.warn("BENCHMARK FAIR MODE active: rate limiting disabled, external polling suppressed");
		}

		await app.register(fastifyRateLimit, {
			global: true,
			max: fairMode ? 1_000_000 : 1200, // 1M/min in fair mode = effectively disabled; 1200 normal
			timeWindow: "1 minute",
			// Shared counters across workers/hosts via Redis (atomic INCR+PEXPIRE
			// Lua); the store falls back to per-process memory when Redis is
			// unavailable, so degraded mode keeps single-process behavior.
			store: fairMode ? undefined : RedisRateLimitStore,
			// In fair mode, never block on errors — ensure max throughput
			skipOnError: !!fairMode,
			errorResponseBuilder: (_req, context) => {
				const err = new Error("Too many requests. Please try again later.");
				(err as any).statusCode = context.statusCode;
				return err;
			},
			keyGenerator: (request) => buildRateLimitKey(request),
			allowList: async (request) => {
				// Benchmark fair mode: bypass ALL rate limiting for max throughput
				if (fairMode) return true;

				// Only bypass rate limiting for internal/agent endpoints.
				// User-facing endpoints are rate-limited even when agent headers are present,
				// to prevent abuse if an agent API key is compromised.
				const url = request.url ?? "";
				const isAgentEndpoint =
					url.startsWith("/api/internal/") ||
					url.startsWith("/api/agent/") ||
					url.startsWith("/ws") ||
					url.startsWith("/api/sftp/") ||
					(url.startsWith("/api/servers/") && url.includes("/file-tunnel"));
				if (!isAgentEndpoint) {
					return false;
				}

				// Node agent API keys bypass rate limiting for agent-internal endpoints
				const query =
					(request.query as { nodeId?: string; token?: string }) || {};
				const headerNodeId =
					typeof (
						request.headers["x-catalyst-node-id"] ??
						request.headers["x-catalyst-nodeid"]
					) === "string"
						? (request.headers["x-catalyst-node-id"] ??
							request.headers["x-catalyst-nodeid"])
						: null;
				const headerToken =
					typeof request.headers["x-catalyst-node-token"] === "string"
						? request.headers["x-catalyst-node-token"]
						: typeof request.headers["x-node-api-key"] === "string"
							? request.headers["x-node-api-key"]
							: null;
				const nodeId =
					headerNodeId ??
					(typeof query.nodeId === "string" ? query.nodeId : null);
				const token =
					headerToken ?? (typeof query.token === "string" ? query.token : null);
				if (!nodeId || !token) {
					return false;
				}
				return verifyAgentApiKey(prisma, nodeId as string, token);
			},
		});

		await app.register(fastifyMultipart, {
			limits: {
				fileSize: MAX_UPLOAD_MB_CEILING * 1024 * 1024,
			},
			attachFieldsToBody: false,
		});

		// Register plugins
		const allowedOrigins = [
			...(process.env.CORS_ORIGIN?.split(",").map((s) => s.trim()) ?? []),
			...(process.env.PUBLIC_URL ? [process.env.PUBLIC_URL] : []),
			...(process.env.FRONTEND_URL ? [process.env.FRONTEND_URL] : []),
			// Allow localhost origins only in development
			...(process.env.NODE_ENV !== "production"
				? [
						"http://localhost:3000",
						"http://localhost:5173",
						"http://127.0.0.1:3000",
						"http://127.0.0.1:5173",
						...(process.env.DEV_EXTRA_ORIGINS
							? process.env.DEV_EXTRA_ORIGINS.split(",").map((s) => s.trim())
							: []),
					]
				: []),
		].filter(Boolean) as string[];
		const isAllowedOrigin = (origin?: string) =>
			Boolean(origin && allowedOrigins.includes(origin));

		await app.register(fastifyCors, {
			origin: (origin, callback) => {
				callback(null, isAllowedOrigin(origin));
			},
			methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
			allowedHeaders: [
				"Content-Type",
				"Authorization",
				"X-Requested-With",
				"X-Client-Info",
			],
			credentials: true,
			maxAge: 86400,
		});
		// NOTE: Agent auth headers (X-Catalyst-Node-Id, X-Catalyst-Node-Token, X-Node-Api-Key)
		// are intentionally NOT included in allowedHeaders. Agent requests are server-to-server
		// and never originate from browsers. Exposing them in CORS would allow malicious
		// web pages to probe agent authentication from a user's browser.

		await app.register(fastifySwagger, {
			openapi: {
				info: {
					title: "Catalyst API",
					description: "Catalyst backend API documentation",
					version: "1.0.0",
				},
			},
		});

		await app.register(fastifySwaggerUi, {
			routePrefix: "/docs",
			uiConfig: {
				docExpansion: "list",
				deepLinking: false,
			},
		});
		app.addHook("onRequest", async (request, reply) => {
			if (request.url === "/docs" || request.url.startsWith("/docs/")) {
				if (process.env.DOCS_ENABLED !== "true" && process.env.NODE_ENV === "production") {
					return reply.status(404).send({ error: "Not found" });
				}
			}
		});

		const wsMinPayload = 1 * 1024 * 1024;
		const wsMaxAllowed = 2 * 1024 * 1024;
		const wsConfigured = Number(process.env.WS_MAX_PAYLOAD_BYTES);
		const wsMaxPayload = Number.isFinite(wsConfigured) && wsConfigured > 0
			? Math.min(wsMaxAllowed, Math.max(wsMinPayload, wsConfigured))
			: wsMaxAllowed;
		await app.register(fastifyWebsocket, {
			options: {
				maxPayload: wsMaxPayload,
				idleTimeout: 120_000,
				perMessageDeflate: { threshold: 1024, concurrencyLimit: 4, maxPayload: wsMaxPayload },
			},
			errorHandler: (error) => {
				captureSystemError({
					level: 'error',
					component: 'Index',
					message: (error as Error)?.message || 'WebSocket error handler',
					stack: (error as Error)?.stack,
					metadata: { context: 'websocket' },
				}).catch(() => {});
				logger.error(error, "WebSocket error handler");
			},
		});

		// Probes (audit O4).
		// /livez: process only — 200 unless this process is shutting down.
		// /readyz: database reachable AND Prisma migrations applied (no
		//   unfinished/failed migration row and no committed migration pending).
		// /health and /api/health stay as aliases of readiness for existing
		//   healthchecks; the panel update dialog also verifies the running
		//   version there (#393), so the version field stays on that alias.
		// Redis is OPTIONAL: degraded Redis never fails readiness, it is
		//   reported.
		// Healthy results are cached briefly (HEALTH_DB_CACHE_MS, default 2s,
		//   0 disables); failures are never cached.
		const healthDbCacheMs = Math.max(
			0,
			Number(process.env.HEALTH_DB_CACHE_MS ?? 2000),
		);
		const probeHandlers = createProbeHandlers({
			checkReadiness: () => evaluateReadiness(prisma),
			redisStatus: () => {
				const redis = getRedisStats();
				return redis.configured ? redis.status : "disabled";
			},
			version: () => getCurrentVersion(),
			isShuttingDown,
			cacheTtlMs: healthDbCacheMs,
			onDatabaseError: (report) => {
				captureSystemError({
					level: "error",
					component: "Index",
					message: report.error || "Health check: database unreachable",
					metadata: { context: "health_check", checks: report.checks },
				}).catch(() => {});
			},
		});
		const probeRateLimit = { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } };
		const healthConfig = {
			config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
			schema: {
				summary: "Check panel readiness (database and migrations)",
				tags: ["Health"],
				response: {
					200: { type: "object", required: ["status", "redis", "version"], properties: { status: { type: "string", const: "ok" }, redis: { type: "string" }, version: { type: "string" }, checks: { type: "object", properties: { database: { type: "string" }, migrations: { type: "string" } } } } },
					503: { type: "object", required: ["status"], properties: { status: { type: "string", const: "unhealthy" }, checks: { type: "object", properties: { database: { type: "string" }, migrations: { type: "string" } } } } },
				},
			},
		};
		const livezSchema = { summary: "Check panel process liveness", tags: ["Health"], response: { 200: { type: "object", required: ["status"], properties: { status: { type: "string", const: "ok" } } }, 503: { type: "object", required: ["status"], properties: { status: { type: "string", const: "shutting_down" } } } } };
		const readyzSchema = { summary: "Check panel readiness (database and migrations)", tags: ["Health"], response: { 200: { type: "object", required: ["status", "redis", "checks"], properties: { status: { type: "string", const: "ok" }, redis: { type: "string" }, checks: { type: "object", properties: { database: { type: "string" }, migrations: { type: "string" } } } } }, 503: { type: "object", required: ["status"], properties: { status: { type: "string", const: "unhealthy" }, checks: { type: "object", properties: { database: { type: "string" }, migrations: { type: "string" } } } } } } };
		app.get("/livez", { ...probeRateLimit, schema: livezSchema }, probeHandlers.liveness);
		app.get("/api/livez", { ...probeRateLimit, schema: livezSchema }, probeHandlers.liveness);
		app.get("/readyz", { ...probeRateLimit, schema: readyzSchema }, probeHandlers.readiness);
		app.get("/api/readyz", { ...probeRateLimit, schema: readyzSchema }, probeHandlers.readiness);
		app.get("/health", healthConfig, probeHandlers.readiness);
		app.get("/api/health", healthConfig, probeHandlers.readiness);

		// WebSocket gateway - exempt from global rate limiting (authentication happens via handshake)
		app.register(async (app) => {
			app.get(
				"/ws",
				{
					websocket: true,
					config: { rateLimit: { max: 10000, timeWindow: "1 minute" } },
				},
				async (socket, request) => {
					await wsGateway.handleConnection(socket, request);
				},
			);
		});

		// API Routes
		const authRateLimit = {
			config: {
				rateLimit: {
					max: async () => {
						const settings = await getSecuritySettings();
						return settings.authRateLimitMax;
					},
					timeWindow: async () => {
						const settings = await getSecuritySettings();
						return settings.authRateLimitWindowMs;
					},
					allowList: (request: FastifyRequest) => request.url.startsWith("/api/auth/passkey/"),
				},
			},
		};
		await app.register(authRoutes, { prefix: "/api/auth", ...authRateLimit });
		await app.register(setupRoutes, { prefix: "/api/setup" });
await app.register(settingsRoutes, { prefix: "/api/settings" });
		app.route({
			method: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
			url: "/api/auth/*",
			config: authRateLimit.config,
			handler: async (request, reply) => {
				if (request.method === "OPTIONS") {
					return reply.status(204).send();
				}
				// Routes handled by custom authRoutes above — skip the catch-all proxy.
				// Fastify's route matching already prioritises specific routes over wildcards,
				// but this guard prevents accidentally reaching the proxy on edge cases.
				// Safety net: Fastify already prioritises specific routes registered by
				// the authRoutes plugin over this wildcard catch-all.  This guard is a
				// redundant backstop — if a request somehow reaches the proxy for a path
				// that has a custom handler, return 404 instead of forwarding it to
				// better-auth (which would produce confusing errors).
				//
				// NOTE: This list does NOT need to be exhaustive.  Missing a path here
				// won't cause a bug — Fastify will route to the correct handler anyway.
				// The guard only prevents unauthenticated requests from reaching the
				// Better Auth catch-all when a custom Fastify route exists for the same path.
				//
				// Routes NOT listed here that are registered as Fastify routes:
				//   PATCH /profile, POST /profile/avatar, DELETE /profile/avatar,
				//   PATCH /profile/preferences, POST /profile/sso/unlink,
				//   DELETE /profile/sessions/:id, POST /profile/delete,
				//   GET /profile/audit-log, GET /profile/export, GET /profile/api-keys
				// These are safe because Fastify matches them before the catch-all.
				//
				// Better Auth's catch-all proxy natively handles:
				//   sign-in, sign-up, sign-out, change-password, set-password,
				//   reset-password, 2FA (enable/disable/backup-codes), passkeys,
				//   sessions (list/revoke), SSO (link/list-accounts/unlink-account),
				//   send-verification-email, admin (ban/unban/set-role/list-users/...)
				const customAuthPaths = [
					"/api/auth/login",       // brute-force + permission enrichment
					"/api/auth/register",     // welcome email + duplicate detection
					"/api/auth/me",           // permissions + role enrichment
					"/api/auth/profile",      // cross-cutting aggregation (preferences, accounts, etc.)
					"/api/auth/forgot-password", // email normalization
					"/api/auth/reset-password/validate", // timing-safe token check (POST)
				];
				if (
					customAuthPaths.some(
						(p) => request.url === p || request.url.startsWith(`${p  }/`),
					)
				) {
					return reply.status(404).send({ error: "Not found" });
				}
				const url = new URL(
					request.url,
					`http://${request.headers.host ?? "localhost:3000"}`,
				);
				const headers = new Headers();
				copyAuthProxyHeaders(headers, request);
				const body =
					request.method === "GET" ||
					request.method === "HEAD" ||
					request.body === null
						? undefined
						: typeof request.body === "string"
							? request.body
							: Buffer.isBuffer(request.body)
								? request.body
								: JSON.stringify(request.body);
				const req = new Request(url.toString(), {
					method: request.method,
					headers,
					...(body
						? { body: Buffer.isBuffer(body) ? body.toString() : body }
						: {}),
				});
				const response = await auth.handler(req);
				reply.status(response.status);

				const rawSetCookie =
					typeof (response.headers as any).getSetCookie === "function"
						? (response.headers as any).getSetCookie()
						: response.headers.get("set-cookie");
				const setCookies: string[] = [];
				if (rawSetCookie) {
					if (Array.isArray(rawSetCookie)) {
						setCookies.push(...rawSetCookie);
					} else {
						setCookies.push(
							...rawSetCookie
								.split(/,(?=[^;]+=[^;]+)/)
								.map((cookie: unknown) => String(cookie).trim())
								.filter(Boolean),
						);
					}
				}
				if (url.pathname === "/api/auth/sign-out") {
					setCookies.push(
						"better-auth-passkey=; Max-Age=0; Path=/; SameSite=Lax; HttpOnly",
					);
					// Keep the session cache coherent even if Better Auth's sign-out
					// response was served by another worker or its cookie was stale.
					const { invalidateAuthSessionCache } = await import("./lib/auth-session-cache.js");
					invalidateAuthSessionCache();
				}
				if (setCookies.length > 0) {
					setCookies.forEach((cookie) => reply.header("set-cookie", cookie));
				}
				response.headers.forEach((value, key) => {
					if (key.toLowerCase() === "set-cookie") {
						return;
					}
					reply.header(key, value);
				});
				const text = await response.text();
				return reply.send(text || null);
			},
		});
		await app.register(nodeRoutes, { prefix: "/api/nodes" });
		await app.register(serverRoutes, {
			prefix: "/api/servers",
		});
		// SSE console streaming — GET stream + POST command
		await app.register((app) => consoleStreamRoutes(app, wsGateway), {
			prefix: "/api/servers",
		});
		// SSE events: server → client real-time push (state, backups, alerts, EULA)
		await app.register((app) => sseEventsRoutes(app, wsGateway), {
			prefix: "/api/servers",
		});
		await app.register((app) => metricsStreamRoutes(app, wsGateway), {
			prefix: "/api/servers",
		});
		await app.register(templateRoutes, { prefix: "/api/templates" });
		await app.register(nestRoutes, { prefix: "/api/nests" });
		await app.register(locationRoutes, { prefix: "/api/locations" });
		await app.register(metricsRoutes, { prefix: "/api" });
		await app.register(backupRoutes, { prefix: "/api/servers" });
		await app.register(adminRoutes, { prefix: "/api/admin" });
		await app.register(envRoutes, { prefix: "/api/admin/environment" });
		await app.register(updateRoutes, { prefix: "/api/admin/update" });
		await app.register((app) => adminEventsRoutes(app, wsGateway), {
			prefix: "/api/admin/events",
		});
		await app.register((app) => roleRoutes(app, { pluginLoader }), { prefix: "/api/roles" });
		await app.register(rbacRoutes, { prefix: "/api/rbac" });
		await app.register(taskRoutes, { prefix: "/api/servers" });
		await app.register(bulkServerRoutes, { prefix: "/api/servers" });
		await app.register(alertRoutes, { prefix: "/api" });
		await app.register(dashboardRoutes, { prefix: "/api/dashboard" });
await app.register(providerKeyRoutes, { prefix: "/api/providers" });
		await app.register(apiKeyRoutes);
		await app.register((app) => pluginRoutes(app, pluginLoader, prisma));
		// File tunnel routes need a high body limit; the panel setting is
		// enforced in FileTunnelService so changing it does not require a restart.
		const fileTunnelBodyLimit = MAX_UPLOAD_MB_CEILING * 1024 * 1024;
		await app.register(
			(app) => fileTunnelRoutes(app, prisma, logger, fileTunnel),
			{ bodyLimit: fileTunnelBodyLimit },
		);

		// Migration routes (Pterodactyl → Catalyst)
		await app.register((app) => migrationRoutes(app));

		// Panel-hosted MCP (Streamable HTTP, stateless). Bearer-key only,
		// master switch in MCP settings; 404s while disabled.
		await app.register(mcpRoutes, { prefix: "/api" });

		// Prometheus metrics endpoint (unauthenticated, for scraping)
		registerMetricsEndpoint(app);

		await registerServerInlineRoutes(app, { authenticate, logger, pluginLoader });

		// Initialize plugin system BEFORE starting server
		try {
			const { migratePlaintextSecretsAtRest } = await import("./lib/secrets-at-rest.js");
			const migrated = await migratePlaintextSecretsAtRest(prisma);
			if (migrated.smtp || migrated.oidc || migrated.databaseHosts) {
				logger.info({ migrated }, "Encrypted legacy plaintext secrets at rest");
			}
		} catch (err: any) {
			logger.warn(
				{ error: err?.message },
				"Legacy secret encryption backfill skipped — check BACKUP_CREDENTIALS_ENCRYPTION_KEY",
			);
		}
		await pluginLoader.initialize();
		logger.info("Plugin system initialized");

		// Auto-enable plugins that were previously enabled. Plugins enabled
		// before the safety-disclaimer feature existed are grandfathered: a
		// backfill acceptance (no accepting user) is recorded once so they
		// keep starting, and the UI flags them for permission review.
		const enabledPlugins = await prisma.plugin.findMany({
			where: { enabled: true },
		});
		for (const plugin of enabledPlugins) {
			try {
				if (!plugin.safetyAcceptedAt && typeof plugin.version === "string") {
					const manifest = pluginLoader.getRegistry().get(plugin.name)?.manifest;
					await prisma.plugin.update({
						where: { name: plugin.name },
						data: {
							safetyAcceptedAt: new Date(),
							safetyAcceptedBy: null,
							safetyDisclaimerVersion: DISCLAIMER_VERSION,
							safetyAcceptedPluginVersion: plugin.version,
							safetyAcceptedPermissions:
								(manifest?.permissions as string[] | undefined) ?? [],
						},
					});
					logger.warn(
						{ plugin: plugin.name },
						"Grandfathered previously-enabled plugin without disclaimer acceptance — flagged for admin review",
					);
				}
				await pluginLoader.enablePlugin(plugin.name);
			} catch (error: any) {
				logger.error(
					{ plugin: plugin.name, error: error.message },
					"Failed to auto-enable plugin",
				);
				captureSystemError({
					level: 'error',
					component: 'PluginLoader',
					message: `Failed to auto-enable plugin ${plugin.name}: ${error.message}`,
					stack: error.stack,
					metadata: { pluginName: plugin.name },
				}).catch(() => {});
			}
		}

		// Bootstrap OIDC config from DB (falls back to env vars already set)
		try {
			const dbSettings = await prisma.themeSettings.findUnique({
				where: { id: "default" },
			});
			const meta = dbSettings?.metadata as Record<string, unknown> | null;
			if (meta?.oidcProviders && typeof meta.oidcProviders === "object") {
				const { decryptAtRest } = await import("./lib/secrets-at-rest.js");
				const providers = meta.oidcProviders as Record<
					string,
					Record<string, string>
				>;
				for (const [key, cfg] of Object.entries(providers)) {
					const prefix = key.toUpperCase();
					if (cfg.clientId && !process.env[`${prefix}_OIDC_CLIENT_ID`])
						process.env[`${prefix}_OIDC_CLIENT_ID`] = cfg.clientId;
					const plainSecret = decryptAtRest(cfg.clientSecret) as string | null | undefined;
					if (plainSecret && !process.env[`${prefix}_OIDC_CLIENT_SECRET`])
						process.env[`${prefix}_OIDC_CLIENT_SECRET`] = plainSecret;
					if (cfg.discoveryUrl && !process.env[`${prefix}_OIDC_DISCOVERY_URL`])
						process.env[`${prefix}_OIDC_DISCOVERY_URL`] = cfg.discoveryUrl;
				}
				logger.info("OIDC config bootstrapped from database");
			}
		} catch (err: any) {
			logger.warn(
				{ error: err.message },
				"Failed to bootstrap OIDC config from DB, using env vars",
			);
		}

		// Initialize auth after OIDC env vars have been bootstrapped from DB
		const authModule = await import("./auth.js");
		authModule.initAuth();
		// Update app.auth reference now that initAuth() has reassigned the module-level auth
		(app as any).auth = authModule.auth;
		logger.info("Auth initialized");

		// Start server
		await app.listen({
			port: config.server.port,
			host: config.server.host,
		});
		logger.info(
			`Catalyst Backend running on http://${config.server.host}:${config.server.port}`,
		);

		// SFTP server has been moved to the node agent.
		// The backend no longer runs its own SFTP server.
		// Token generation and validation remain in the backend;
		// the agent validates tokens via /api/agent/sftp/validate-token.

		// Background jobs must run on exactly one process. When WORKERS>0,
		// only worker id=1 owns schedulers/retention (see cluster.ts).
		// HTTP handling still runs on every worker.
		const runBackgroundJobs = shouldRunBackgroundJobs();
		if (runBackgroundJobs) {
			logger.info(
				{ owner: backgroundJobOwnerLabel() },
				"This process owns background jobs (scheduler/alerts/retention)",
			);

			// Start task scheduler
			await taskScheduler.start();
			logger.info(
				`Task scheduler started with ${taskScheduler.getScheduledTasksCount()} active tasks`,
			);

			// Recover servers whose clone/transfer was interrupted by a restart.
			try {
				const { reconcileStuckOperations } = await import("./lib/reconcile-operations.js");
				await reconcileStuckOperations(prisma, logger);
			} catch (error) {
				logger.warn({ error }, "Stuck-operation reconciliation failed");
			}

			// Start alert service
			await alertService.start();
			logger.info("Alert monitoring service started");

			// Reconcile release polling with the stored update settings. Saved
			// settings win; the AUTO_UPDATE_* env vars only seed the row on the
			// first read so upgraded installs keep their previous behaviour.
			// Skipped entirely in benchmark fair mode to eliminate external
			// GitHub polling that steals network/CPU from throughput tests.
			if (!fairMode) {
				const { applyAutoUpdateScheme, emitUpdateCompletedFromBoot } = await import("./services/auto-updater.js");
				await applyAutoUpdateScheme(logger);
				// The previous process may have died mid-panel-update (compose
				// recreated this container). Now that this one is serving, close
				// out the state stream so the admin UI can auto-reload.
				emitUpdateCompletedFromBoot();
			} else {
				logger.info("Benchmark fair mode: auto-update polling disabled");
			}

			const retentionJitter = () => Math.floor(Math.random() * 60_000);
			const scheduleRetention = (
				start: () => ReturnType<typeof setInterval>,
				label: string,
			) => {
				const timer = setTimeout(() => {
					const idx = retentionStartTimers.indexOf(timer);
					if (idx >= 0) retentionStartTimers.splice(idx, 1);
					retentionIntervals.push(start());
					logger.info(`${label} scheduled`);
				}, retentionJitter());
				(timer as { unref?: () => void }).unref?.();
				retentionStartTimers.push(timer);
			};
			scheduleRetention(() => startAuditRetention(prisma, logger), "Audit retention job");
			scheduleRetention(() => startStatRetention(prisma, logger), "Stat retention job");
			scheduleRetention(() => startBackupRetention(prisma, logger, wsGateway), "Backup retention job");
			scheduleRetention(() => startStuckBackupStateWatchdog(prisma, logger, wsGateway), "Stuck backup state watchdog");
			scheduleRetention(() => startLogRetention(prisma, logger), "Log retention job");
			scheduleRetention(() => startMetricsRetention(prisma, logger), "Metrics retention job");
			scheduleRetention(() => startAuthRetention(prisma, logger), "Auth retention job");
		} else {
			logger.info(
				{ owner: backgroundJobOwnerLabel() },
				"Skipping background jobs on this worker (owned by worker id=1)",
			);
		}
	} catch (err) {
		logger.error(err, "Failed to start server");
		captureSystemError({
			level: 'critical',
			component: 'Bootstrap',
			message: describeError(err),
			stack: err instanceof Error ? err.stack : undefined,
		}).catch(() => {});
		process.exit(1);
	}
}

// ── Graceful shutdown (audit P1) ─────────────────────────────────────────
// Ordered teardown with a hard timeout: close long-lived streams and
// WebSocket/tunnel connections first so app.close() does not wait on them,
// stop schedulers, unload plugins (bounded), close the HTTP server, then
// release Redis/Postgres and flush tracing. On timeout the process force-closes
// connections and exits non-zero.
const SHUTDOWN_TIMEOUT_MS = Math.max(
	1000,
	Number(process.env.SHUTDOWN_TIMEOUT_MS ?? 15_000) || 15_000,
);
const runShutdown = createShutdownRunner({
	timeoutMs: SHUTDOWN_TIMEOUT_MS,
	logger,
	steps: [
		{
			name: "connections",
			run: async () => {
				const closedStreams = closeLiveStreams();
				wsGateway?.destroy();
				await fileTunnel?.destroy();
				if (closedStreams > 0) {
					logger.info({ closedStreams }, "Closed open SSE streams");
				}
			},
		},
		{
			name: "schedulers",
			run: () => {
				taskScheduler?.stop();
				alertService?.stop();
				for (const timer of retentionStartTimers) clearTimeout(timer);
				retentionStartTimers.length = 0;
				for (const interval of retentionIntervals) clearInterval(interval);
				retentionIntervals.length = 0;
			},
		},
		{
			name: "plugins",
			timeoutMs: 5000,
			run: async () => {
				await pluginLoader?.shutdown();
			},
		},
		{
			name: "http-server",
			run: async () => {
				const closePromise = app.close();
				// Idle keep-alive sockets must not hold app.close() open.
				const idleTimer = setTimeout(() => {
					try {
						(app.server as { closeIdleConnections?: () => void }).closeIdleConnections?.();
					} catch {
						/* ignore */
					}
				}, 500);
				(idleTimer as { unref?: () => void }).unref?.();
				try {
					await closePromise;
				} finally {
					clearTimeout(idleTimer);
				}
			},
		},
		{
			name: "redis",
			run: async () => {
				await closeRedis();
			},
		},
		{
			name: "database",
			run: async () => {
				await prisma.$disconnect();
			},
		},
		{
			name: "tracing",
			run: async () => {
				await shutdownTracing();
			},
		},
	],
	onTimeout: () => {
		try {
			(app.server as { closeAllConnections?: () => void }).closeAllConnections?.();
		} catch {
			/* ignore */
		}
	},
});

// The cluster primary only supervises workers; its signal handling lives in
// cluster.ts (forward SIGTERM to workers, bounded wait, then exit).
const runningAsClusterPrimary =
	Number(process.env.WORKERS || 0) > 0 && cluster.isPrimary;
if (!runningAsClusterPrimary) {
	process.on("SIGTERM", () => {
		markShuttingDown();
		void runShutdown("SIGTERM");
	});
	process.on("SIGINT", () => {
		markShuttingDown();
		void runShutdown("SIGINT");
	});
}

let capturingFatal = false;
function captureFatalProcessError(
	kind: "unhandledRejection" | "uncaughtException",
	reason: unknown,
) {
	if (capturingFatal) {
		logger.error({ kind, reason }, `Recursive ${kind} while capturing fatal error`);
		return;
	}
	capturingFatal = true;
	try {
		const err = reason instanceof Error ? reason : new Error(describeError(reason));
		logger.error({ err, kind }, kind);
		void captureSystemError({
			level: "critical",
			component: "Process",
			message: describeError(reason) || kind,
			stack: err.stack,
			metadata: { kind },
		})
			.catch((captureErr) => {
				logger.error({ err: captureErr, kind }, "Failed to persist fatal process error");
			})
			.finally(() => {
				capturingFatal = false;
			});
	} catch (handlerErr) {
		logger.error({ err: handlerErr, kind }, `Fatal ${kind} handler failed`);
		capturingFatal = false;
	}
}

process.on("unhandledRejection", (reason) => {
	captureFatalProcessError("unhandledRejection", reason);
});
process.on("uncaughtException", (error) => {
	captureFatalProcessError("uncaughtException", error);
});

const run = () => bootstrap().catch((err) => {
	logger.error(err, "Bootstrap error");
	captureSystemError({
		level: 'critical',
		component: 'Bootstrap',
		message: describeError(err),
		stack: err instanceof Error ? err.stack : undefined,
	}).catch(() => {});
	process.exit(1);
});

if (Number(process.env.WORKERS || 0) > 0) {
	bootstrapCluster(run);
} else {
	void run();
}
