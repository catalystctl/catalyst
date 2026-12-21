import fs from "fs";
import path from "path";
import { prisma } from "../db.js";
import { captureSystemError } from "../services/error-logger.js";
import { apiError } from "../lib/http-error.js";
import { ErrorCodes } from "../shared-types.js";
import { cachedConfig } from "../lib/config-cache.js";
import { hasGrant } from "../lib/permissions.js";
import { revalidateSftpSession, validateSftpTokenAsync } from "../services/sftp-token-manager.js";
import { collectAuthProviders } from "../plugins/auth-providers.js";
import { sftpRoutes } from "../routes/sftp.js";
import { verifyAgentApiKey } from "../lib/agent-auth.js";
import { getCurrentVersion, normalizePanelVersion } from "../lib/panel-version.js";
import {
	agentBinaryDir,
	agentMuslAssetName,
	agentReleaseRepo,
	defaultAgentVersion,
	githubReleaseAssetUrl,
	normalizeAgentArch,
	resolveLocalAgentBinary,
	resolveLocalAgentChecksum,
} from "../lib/agent-binary.js";
import { sendRemoteBody } from "../lib/remote-stream.js";
import { isSuspensionEnforced } from "../config.js";
import { generateDeploymentScript } from "../lib/deploy-script.js";
import { resolvePrincipal } from "../lib/rbac/resolver.js";
import { requestRbacPrincipal } from "../lib/rbac/request.js";
import { flatPrincipalPermission } from "../lib/rbac/principal.js";
import { canUseSftp, effectiveServerPermissions } from "../lib/rbac/check.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { PluginLoader } from '../plugins/loader.js';
import type { createLogger } from '../lib/logging.js';
import { successDataStringArraySchema, validatedResponse } from '../lib/response-validation.js';

export interface ServerInlineRouteDeps {
  authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  logger: ReturnType<typeof createLogger>;
  pluginLoader: PluginLoader;
}

export async function registerServerInlineRoutes(app: FastifyInstance, deps: ServerInlineRouteDeps) {
  const { authenticate, logger, pluginLoader } = deps;
	// Panel + agent version (authenticated; bootstrap uses AGENT_VERSION env or default binary).
	app.get(
		"/api/agent/version",
		{
			schema: { summary: "Get the installed agent version", tags: ["Agent"], response: { 200: { type: "object", required: ["version", "agentVersion", "releaseRepo"], properties: { version: { type: ["string", "null"] }, agentVersion: { type: ["string", "null"] }, releaseRepo: { type: "string" } } } } },
			preHandler: [(app as any).authenticate], config: { rateLimit: { max: 60, timeWindow: "1 minute" }, keyScopeExemptReason: 'auth-only informational: agent version constant' },
		},
		async (_request, reply) => {
			const version = getCurrentVersion();
			return reply.send({
				version,
				agentVersion: normalizePanelVersion(version) ?? null,
				releaseRepo: agentReleaseRepo(),
			});
		},
	);

	// Agent binary download endpoint (public)
	// Priority: 1) local binary (air-gapped / self-hosted), 2) GitHub Releases proxy
	// Default version is the running panel so a 1.18.x panel never installs 1.19.x.
	app.get(
		"/api/agent/download",
		{
			schema: { summary: "Download the node agent", tags: ["Agent"], querystring: { type: "object", properties: { arch: { type: "string", enum: ["x86_64", "aarch64", "arm64", "amd64"] }, version: { type: "string", pattern: "^v?[0-9]+\\.[0-9]+\\.[0-9]+" } } }, response: { 200: { type: "string", format: "binary", contentMediaType: "application/octet-stream" }, 400: { type: "object", properties: { error: { type: "string" } } }, 502: { type: "object", properties: { error: { type: "string" } } } } },
			config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
		},
		async (request, reply) => {
		const query = request.query as { arch?: string; version?: string };
		const requested = query.version;
		if (requested && !normalizePanelVersion(requested)) {
			return reply.status(400).send({
				error: "Invalid version format",
			});
		}

		const version = defaultAgentVersion(requested);
		const normalizedArch = normalizeAgentArch(query.arch);
		const assetName = agentMuslAssetName(normalizedArch);
		const localDir = agentBinaryDir();

		const localPath = resolveLocalAgentBinary(localDir, normalizedArch, assetName);
		if (localPath) {
			app.log.info(`Serving agent binary from local file: ${localPath}`);
			const stat = await fs.promises.stat(localPath);
			reply.header("Content-Type", "application/octet-stream");
			reply.header(
				"Content-Disposition",
				`attachment; filename=${assetName}`,
			);
			reply.header("Content-Encoding", "identity");
			reply.header("Content-Length", String(stat.size));
			return reply.send(fs.createReadStream(localPath));
		}

		const githubUrl = githubReleaseAssetUrl(
			agentReleaseRepo(),
			assetName,
			version,
		);

		app.log.info(
			`No local binary found — proxying from GitHub Releases: ${githubUrl}`,
		);

		try {
			const response = await fetch(githubUrl, {
				redirect: "follow",
				signal: AbortSignal.timeout(120_000),
			});

			if (!response.ok) {
				app.log.error(
					`GitHub Releases returned ${response.status} for ${githubUrl}`,
				);
				return reply.status(502).send({
					error: `Failed to download agent binary`,
				});
			}

			reply.header("Content-Type", "application/octet-stream");
			reply.header(
				"Content-Disposition",
				`attachment; filename=${assetName}`,
			);
			reply.header("Content-Encoding", "identity");

			// Stream the upstream body instead of buffering the whole
			// binary in memory for every concurrent download.
			return sendRemoteBody(response, reply);
		} catch (err) {
			app.log.error(
				{ err },
				"Failed to proxy agent binary from GitHub Releases",
			);
			return reply.status(502).send({
				error: "Failed to download agent binary",
			});
		}
	});

	// Agent binary checksum endpoint — mirrors /api/agent/download
	// but serves the .sha256 sidecar file for integrity verification.
	app.get(
		"/api/agent/download-checksum",
		{
			schema: { summary: "Download the node agent checksum", tags: ["Agent"], querystring: { type: "object", properties: { arch: { type: "string", enum: ["x86_64", "aarch64", "arm64", "amd64"] }, version: { type: "string", pattern: "^v?[0-9]+\\.[0-9]+\\.[0-9]+" } } }, response: { 200: { type: "string", contentMediaType: "text/plain" }, 400: { type: "object", properties: { error: { type: "string" } } }, 502: { type: "object", properties: { error: { type: "string" } } } } },
			config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
		},
		async (request, reply) => {
		const query = request.query as { arch?: string; version?: string };
		const requested = query.version;
		if (requested && !normalizePanelVersion(requested)) {
			return reply.status(400).send({ error: "Invalid version format" });
		}

		const version = defaultAgentVersion(requested);
		const normalizedArch = normalizeAgentArch(query.arch);
		const assetName = agentMuslAssetName(normalizedArch);

		const localChecksum = resolveLocalAgentChecksum(agentBinaryDir(), assetName);
		if (localChecksum) {
			return reply.type("text/plain").send(fs.createReadStream(localChecksum));
		}

		const githubUrl = `${githubReleaseAssetUrl(
			agentReleaseRepo(),
			assetName,
			version,
		)}.sha256`;

		try {
			const response = await fetch(githubUrl, {
				redirect: "follow",
				signal: AbortSignal.timeout(30_000),
			});
			if (!response.ok) {
				return reply.status(502).send({ error: `Failed to fetch agent checksum` });
			}
			const text = await response.text();
			return reply.type("text/plain").send(text);
		} catch (err) {
			return reply.status(502).send({
				error: "Failed to fetch agent checksum",
			});
		}
	});

	// Canonical node deployment script endpoint (public)
	app.get(
		"/api/agent/deploy-script",
		{
			schema: { summary: "Download the agent deployment script", tags: ["Agent"], response: { 200: { type: "string", contentMediaType: "text/x-shellscript" }, 404: { type: "object", properties: { error: { type: "string" } } } } },
			config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
		},
		async (_request, reply) => {
		const deployScriptPath =
			process.env.DEPLOY_SCRIPT_PATH ||
			path.resolve(process.cwd(), "..", "scripts", "deploy-agent.sh");

		if (!fs.existsSync(deployScriptPath)) {
			return reply.status(404).send({ error: "Deploy script not found" });
		}

		reply.header("Content-Type", "text/x-shellscript");
		reply.header(
			"Content-Disposition",
			"attachment; filename=deploy-agent.sh",
		);
		reply.header("Cache-Control", "no-store");
		return reply.send(fs.createReadStream(deployScriptPath));
	});

	// Node deployment script endpoint (public). Single-use short-lived
	// token in the URL only; the long-lived agent API key travels via the
	// Authorization Bearer header (or not at all — the response is the
	// rendered script). Query strings are logged by proxies; the API key
	// must never appear there.
	app.get(
		"/api/deploy/:token",
		{
			schema: { summary: "Fetch a single-use node deployment script", tags: ["Agent"], params: { type: "object", required: ["token"], properties: { token: { type: "string" } } }, headers: { type: "object", properties: { authorization: { type: "string", description: "Bearer node API key." } } }, response: { 200: { type: "string", contentMediaType: "text/plain" }, 400: { type: "object", properties: { error: { type: "string" } } }, 401: { type: "object", properties: { error: { type: "string" } } } } },
			config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
		},
		async (request, reply) => {
		const { token } = request.params as { token: string };
		const authHeader = typeof request.headers.authorization === "string"
			? request.headers.authorization
			: "";
		const bearerKey = authHeader.toLowerCase().startsWith("bearer ")
			? authHeader.slice(7).trim()
			: "";

		const deployToken = await prisma.deploymentToken.findUnique({
			where: { token },
			include: { node: true },
		});

		if (!deployToken || new Date() > deployToken.expiresAt) {
			return reply.status(401).send({ error: "Invalid deployment credentials" });
		}

		// Single-use: reject tokens already consumed by a successful deploy script fetch.
		if (deployToken.usedAt) {
			return reply.status(401).send({ error: "Invalid deployment credentials" });
		}

		const apiKeyValue = bearerKey;
		if (!apiKeyValue) {
			return reply
				.status(401)
				.send({ error: "Invalid deployment credentials" });
		}
		// Refuse a key echoed back in the query string: proxies log URLs,
		// so ?apiKey= would leak the long-lived credential.
		const queryKey = (request.query as { apiKey?: string })?.apiKey;
		if (typeof queryKey === "string" && queryKey.trim()) {
			request.log.warn("Deploy script requested with apiKey in query string");
			return reply
				.status(401)
				.send({ error: "Invalid deployment credentials" });
		}

		const apiKeyValid = await verifyAgentApiKey(
			prisma,
			deployToken.node.id,
			apiKeyValue,
		);
		if (!apiKeyValid) {
			return reply
				.status(401)
				.send({ error: "Invalid deployment credentials" });
		}

		// Atomically mark the token used before emitting the script so concurrent
		// fetches cannot both succeed (usedAt null → set once).
		const consume = await prisma.deploymentToken.updateMany({
			where: { id: deployToken.id, usedAt: null },
			data: { usedAt: new Date() },
		});
		if (consume.count !== 1) {
			return reply.status(401).send({ error: "Invalid deployment credentials" });
		}

		// For the deploy script, use the externally-reachable address.
		// BACKEND_URL is typically the server's internal listen address (e.g. localhost),
		// so prefer the request host or BACKEND_EXTERNAL_ADDRESS so the remote node
		// can actually reach the server.
		const externalBase =
			process.env.BACKEND_EXTERNAL_ADDRESS ||
			`${request.protocol}://${request.headers.host}`;
		const baseUrl = externalBase;
		if (/[;&|`$()\[\]{}]/.test(baseUrl)) {
			return reply.status(400).send({ error: 'Invalid backend URL' });
		}
		const script = generateDeploymentScript(
			baseUrl,
			deployToken.node.id,
			deployToken.node.hostname,
			apiKeyValue,
			deployToken.node,
		);

		return reply.type("text/plain").send(script);
	});

	// ── Agent SFTP token validation (internal — agent-authenticated) ──
	// The SFTP server now runs on each node. When an SFTP client connects,
	// the node calls this endpoint to validate the token and get the
	// associated userId + permissions without exposing the token manager
	// internals to the agent.
	app.post(
		"/api/agent/sftp/validate-token",
		{
			schema: { summary: "Validate an agent SFTP token", tags: ["Agent"], headers: { type: "object", required: ["x-catalyst-node-id", "x-catalyst-node-token"], properties: { "x-catalyst-node-id": { type: "string" }, "x-catalyst-node-token": { type: "string" } } }, body: { type: "object", required: ["token", "serverId"], properties: { token: { type: "string" }, serverId: { type: "string" } } }, response: { 200: { type: "object", required: ["success", "data"], properties: { success: { type: "boolean" }, data: { type: "object", required: ["valid"], properties: { valid: { type: "boolean" }, userId: { type: "string" }, serverId: { type: "string" }, serverUuid: { type: "string" }, permissions: { type: "array", items: { type: "string" } } } } } }, 400: { type: "object", properties: { error: { type: "string" } } }, 401: { type: "object", properties: { error: { type: "string" } } }, 404: { type: "object", properties: { success: { type: "boolean" }, data: { type: "object", additionalProperties: true } } } } },
		},
		async (request, reply) => {
			// Agent auth: verify x-catalyst-node-id + x-catalyst-node-token
			const headerNodeId =
				typeof (
					request.headers["x-catalyst-node-id"] ??
					request.headers["x-catalyst-nodeid"]
				) === "string"
					? (request.headers["x-catalyst-node-id"] ??
						request.headers["x-catalyst-nodeid"]) as string
					: null;
			const headerToken =
				typeof request.headers["x-catalyst-node-token"] === "string"
					? request.headers["x-catalyst-node-token"] as string
					: typeof request.headers["x-node-api-key"] === "string"
						? request.headers["x-node-api-key"] as string
						: null;

			if (!headerNodeId || !headerToken) {
				return reply
					.status(401)
					.send({ error: "Missing agent credentials" });
			}

			const apiKeyValid = await verifyAgentApiKey(
				prisma,
				headerNodeId,
				headerToken,
			);
			if (!apiKeyValid) {
				return reply.status(401).send({ error: "Invalid agent credentials" });
			}

			const { token, serverId } = request.body as {
				token: string;
				serverId: string;
			};

			if (!token || !serverId) {
				return reply
					.status(400)
					.send({ error: "token and serverId are required" });
			}

			const result = await validateSftpTokenAsync(token, serverId);
			if (!result) {
				return reply.send({ success: true, data: { valid: false } });
			}

			// Live revalidation parity: a short-lived token that still
			// exists in cache must also pass the same account/suspension/
			// effective-permission checks as a heartbeat revalidation, so
			// permission reductions and role-grant revocation take effect
			// on the next connection or heartbeat.
			if (!(await revalidateSftpSession(result.userId, result.serverId))) {
				return reply.send({ success: true, data: { valid: false } });
			}

			// SEC-M-01: bind the token's server to the calling node. A token
			// minted for server S on node A must not validate when presented
			// by node B (cross-node replay). Look up the server's nodeId and
			// reject mismatches explicitly (401) vs unknown servers (404).
			// SECURITY: a suspended server must not accept SFTP sessions —
			// the HTTP file routes already 423 on suspension, and SFTP would
			// otherwise bypass that enforcement for the lifetime of a minted
			// token (up to 24 h).
			const sftpvServer = await prisma.server.findUnique({
				where: { id: result.serverId },
				select: { uuid: true, suspendedAt: true, nodeId: true, ownerId: true },
			});
			if (!sftpvServer) {
				return reply.status(404).send({ success: true, data: { valid: false } });
			}
			if (sftpvServer.nodeId !== headerNodeId) {
				request.log.warn(
					{ serverId: result.serverId, expectedNodeId: sftpvServer.nodeId, actualNodeId: headerNodeId },
					"SFTP validate-token node mismatch",
				);
				return reply.status(401).send({ success: true, data: { valid: false } });
			}
			if (
				isSuspensionEnforced() &&
				sftpvServer?.suspendedAt
			) {
				return reply.send({ success: true, data: { valid: false } });
			}

			// Derive the session's permissions from the caller's compiled
			// principal on this target (owner implicit set, explicit shares,
			// role/node-server grants, superuser) — never raw user roles or a
			// raw ServerAccess row: the old isAdmin?["*"]:row derivation
			// handed owners and read-admins an empty set, which the agent
			// froze into the SFTP session.
			const principal = await resolvePrincipal({ userId: result.userId });
			const target = {
				id: result.serverId,
				nodeId: sftpvServer.nodeId,
				ownerId: sftpvServer.ownerId,
			};

			// A permanent token outlives the grant that created it, and a
			// stale short-lived token can outlive a revoked grant by seconds.
			// No file capability means no SFTP session, regardless of how the
			// token was minted: file.read OR file.write on this server.
			if (!canUseSftp(principal, target)) {
				return reply.send({ success: true, data: { valid: false } });
			}
			const permissions = [...effectiveServerPermissions(principal, target)];

			// The server UUID names the agent's FileManager data directory
			// (e.g. /var/lib/catalyst/<uuid>).

			return reply.send({
				success: true,
				data: {
					valid: true,
					userId: result.userId,
					serverId: result.serverId,
					serverUuid: sftpvServer?.uuid ?? result.serverId,
					permissions,
				},
			});
		},
	);

	// SFTP routes extracted to src/routes/sftp.ts (mint/rotate gate on
	// effective file.read, key-scope enforced, token-value visibility).
	await app.register(sftpRoutes);

	// ── Server permission catalog (the shared subuser/role checklist) ──
	// Single source: ALL_SERVER_PERMISSIONS in lib/permissions-catalog.ts.
	// Consumed by the subuser UI and the role wizard's scoped-access step,
	// so new server permissions appear in both automatically.
	app.get(
		"/api/permissions/server",
		{ schema: { summary: "List server permissions", tags: ["Permissions"], response: { 200: { type: "object", required: ["success", "data"], properties: { success: { type: "boolean" }, data: { type: "array", items: { type: "string" } } } } } }, preHandler: [authenticate], preSerialization: validatedResponse(successDataStringArraySchema, 'ServerPermissionsResponse'), config: { keyScopeExemptReason: 'auth-only: server-scoped permission list for the subuser UI checklist' }},
		async (_request, reply) => {
			const { ALL_SERVER_PERMISSIONS } = await import(
				"../lib/permissions-catalog.js"
			);
			return reply.send({ success: true, data: ALL_SERVER_PERMISSIONS });
		}
	);


	// Update status (authenticated; restart probe uses /health for liveness).
	app.get("/api/update/check", { schema: { summary: "Check for a panel update", tags: ["Updates"], response: { 200: { type: "object", required: ["currentVersion", "latestVersion", "updateAvailable", "isDocker"], properties: { currentVersion: { type: "string" }, latestVersion: { type: ["string", "null"] }, updateAvailable: { type: "boolean" }, isDocker: { type: "boolean" }, canTriggerUpdate: { type: "boolean" }, updateMode: { type: "string" }, availableUpdates: { type: "object", properties: { patch: { type: ["string", "null"] }, minor: { type: ["string", "null"] }, major: { type: ["string", "null"] } } } } } } }, preHandler: [(app as any).authenticate], config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request, reply) => {
		// Panel update state is settings.read in the split vocabulary. The
		// flat admin.read fallback is only for legacy/test authentication.
		const principal = requestRbacPrincipal(request);
		const perms: string[] = request.user?.permissions ?? [];
		const canReadUpdate = principal !== null
			? flatPrincipalPermission(principal, "settings.read")
			: hasGrant(perms, "admin.read");
		if (!canReadUpdate) {
			return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Settings read permission required");
		}
		const { getUpdateStatus, checkForUpdate } = await import("../services/auto-updater.js");
		const status = getUpdateStatus();
		// Refresh cache if stale (> 5 min) so the frontend gets real data
		const isStale =
			!status.lastCheckedAt ||
			Date.now() - new Date(status.lastCheckedAt).getTime() > 5 * 60 * 1000;
		if (isStale) {
			await checkForUpdate(logger);
		}
		const fresh = getUpdateStatus();
		const { resolveUpdateCapability } = await import("../services/update-capability.js");
		const capability = await resolveUpdateCapability();
		return reply.send({
			canTriggerUpdate: capability.canTriggerUpdate,
			updateMode: capability.updateMode,
			currentVersion: fresh.currentVersion,
			latestVersion: fresh.latestVersion,
			updateAvailable: fresh.updateAvailable,
			availableUpdates: fresh.availableUpdates,
			isDocker: fresh.isDocker,
		});
	});

	// Public theme settings endpoint (unauthenticated, display fields only).
	// The computed public payload is cached (L1 process-local + L2 Redis);
	// the raw DB row is NOT cached because metadata holds OIDC secrets.
	app.get("/api/theme-settings/public", { schema: { summary: "Get public theme settings", tags: ["Theme"], response: { 200: { type: "object", required: ["success", "data"], properties: { success: { type: "boolean" }, data: { type: "object", additionalProperties: true } } } } }, config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (_request, reply) => {
		const data = await cachedConfig("theme_default", async () => {
			const settings = await prisma.themeSettings.findUnique({
				where: { id: "default" },
			});

			// Return only public fields
			const oidcMeta = (settings?.metadata as Record<string, any>) || {};
			const oidcDb =
				(oidcMeta.oidcProviders as Record<string, Record<string, string>>) ||
				{};
			const isProviderConfigured = (p: string) => {
				const db = oidcDb[p];
				return !!(
					(db?.clientId || process.env[`${p.toUpperCase()}_OIDC_CLIENT_ID`]) &&
					(db?.clientSecret ||
						process.env[`${p.toUpperCase()}_OIDC_CLIENT_SECRET`]) &&
					(db?.discoveryUrl ||
						process.env[`${p.toUpperCase()}_OIDC_DISCOVERY_URL`])
				);
			};
			const rawCss = typeof settings?.customCss === "string" ? settings.customCss : null;

			return {
				panelName: settings?.panelName ?? "Catalyst",
				logoUrl: settings?.logoUrl ?? null,
				faviconUrl: settings?.faviconUrl ?? null,
				defaultTheme: settings?.defaultTheme ?? "dark",
				// How server CPU is rendered panel-wide; a user's own
				// preference (in their profile) takes precedence over this.
				cpuDisplayFormat: settings?.cpuDisplayFormat ?? "cores",
				enabledThemes: settings?.enabledThemes ?? null,
				primaryColor: settings?.primaryColor ?? null,
				secondaryColor: settings?.secondaryColor ?? null,
				accentColor: settings?.accentColor ?? null,
				// Expose which OAuth/SSO providers are configured so the frontend
				// can hide login buttons and profile linking UI when not set up.
				authProviders: {
					whmcs: isProviderConfigured("whmcs"),
					paymenter: isProviderConfigured("paymenter"),
				},
				// Extended theme customization stored in metadata
				themeColors: (settings?.metadata as any)?.themeColors || null,
				customCss: rawCss && rawCss.length > 20000 ? rawCss.slice(0, 20000) : rawCss,
			};
		});

		reply.header("Cache-Control", "no-store");
		return reply.send({
			success: true,
			data,
		});
	});

	// Public OAuth/SSO provider list (unauthenticated). Plugins that declare
	// manifest.authProviders appear here while enabled, powering the
	// login-page "Continue with …" buttons. No plugin secrets involved —
	// just id/label/authorize URL.
	app.get(
		"/api/auth/oauth-providers",
		{ schema: { summary: "List configured OAuth providers", tags: ["Auth"], response: { 200: { type: "object", required: ["success", "providers"], properties: { success: { type: "boolean" }, providers: { type: "array", items: { type: "object", additionalProperties: true } } } } } }, config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
		async (_request, reply) => {
			const providers = collectAuthProviders(
				pluginLoader.getRegistry().getAll(),
			);
			reply.header("Cache-Control", "no-store");
			return reply.send({ success: true, providers });
		},
	);

	// Frontend error reporting endpoint (unauthenticated, rate-limited)
	app.post(
		"/api/system-errors/report",
		{
			schema: { summary: "Report a frontend system error", tags: ["Diagnostics"], body: { type: "object", required: ["component", "message"], properties: { level: { type: "string", enum: ["error", "warn", "critical"] }, component: { type: "string", minLength: 1, maxLength: 128 }, message: { type: "string", minLength: 1, maxLength: 2000 }, stack: { type: "string", maxLength: 10000 }, metadata: {} } }, response: { 200: { type: "object", properties: { success: { type: "boolean" } } }, 400: { type: "object", properties: { error: { type: "string" } } }, 500: { type: "object", properties: { error: { type: "string" } } } } },
			config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
		},
		async (request, reply) => {
			try {
				const body = request.body as {
					level?: "error" | "warn" | "critical";
					component: string;
					message: string;
					stack?: string;
					metadata?: any;
				};

				if (
					typeof body.component !== "string" ||
					body.component.trim().length === 0 ||
					typeof body.message !== "string" ||
					body.message.trim().length === 0
				) {
					return reply
						.status(400)
						.send({ error: "Invalid request" });
				}

				// SECURITY: this endpoint is unauthenticated. Cap every field
				// (mirroring /api/client-errors) so it cannot be used to flood
				// the SystemError table with multi-MB rows or amplify into the
				// admin WS feed.
				const safeComponent = body.component.trim().slice(0, 128);
				const safeStack =
					typeof body.stack === "string"
						? body.stack.slice(0, 10_000)
						: undefined;
				let safeMetadata: unknown = body.metadata;
				if (safeMetadata !== undefined && safeMetadata !== null) {
					try {
						const serialized = JSON.stringify(safeMetadata);
						if (serialized.length > 4096) {
							safeMetadata = {
								truncated: true,
								preview: serialized.slice(0, 2048),
							};
						}
					} catch {
						safeMetadata = { error: "unserializable metadata dropped" };
					}
				}

				await captureSystemError({
					level: body.level || "error",
					component: safeComponent,
					message: (body.message as string).slice(0, 2000),
					stack: safeStack,
					metadata: safeMetadata,
					...(request.user?.userId ? { userId: request.user.userId } : {}),
				});

				logger.info(
					{ component: safeComponent, level: body.level || "error" },
					"Frontend error reported",
				);

				return { success: true };
			} catch (err: any) {
				logger.error(err, "Failed to report frontend error");
				return reply.status(500).send({ error: "Failed to report error" });
			}
		},
	);

	// Client-side error ingest (unauthenticated, rate-limited). Accepts the
	// compact {message, stack, component, url, level} payload used by the SPA.
	app.post(
		"/api/client-errors",
		{
			schema: { summary: "Report a client-side error", tags: ["Diagnostics"], body: { type: "object", required: ["message"], properties: { message: { type: "string", minLength: 1, maxLength: 2000 }, stack: { type: "string", maxLength: 10000 }, component: { type: "string", maxLength: 128 }, url: { type: "string", maxLength: 2048 }, level: { type: "string", enum: ["error", "warn", "critical"] } } }, response: { 200: { type: "object", properties: { success: { type: "boolean" } } }, 400: { type: "object", properties: { error: { type: "string" } } } } },
			config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
		},
		async (request, reply) => {
			const body = (request.body ?? {}) as {
				message?: unknown;
				stack?: unknown;
				component?: unknown;
				url?: unknown;
				level?: unknown;
			};

			const message =
				typeof body.message === "string" ? body.message.trim() : "";
			if (!message) {
				return reply.status(400).send({ error: "Invalid request" });
			}

			const allowedLevels = new Set(["error", "warn", "critical"]);
			const requestedLevel =
				typeof body.level === "string" ? body.level : "error";
			const level = allowedLevels.has(requestedLevel)
				? (requestedLevel as "error" | "warn" | "critical")
				: "error";
			const component =
				typeof body.component === "string" && body.component.trim()
					? body.component.trim().slice(0, 128)
					: "frontend";
			const stack =
				typeof body.stack === "string"
					? body.stack.slice(0, 10_000)
					: undefined;
			const url =
				typeof body.url === "string" ? body.url.slice(0, 2048) : undefined;

			await captureSystemError({
				level: "error",
				component: "frontend",
				message: message.slice(0, 2000),
				stack,
				metadata: {
					sourceComponent: component,
					url,
					reportedLevel: level,
				},
				...(request.user?.userId ? { userId: request.user.userId } : {}),
			});

			return { success: true };
		},
	);

}
