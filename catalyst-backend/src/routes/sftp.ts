import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { prisma } from "../db.js";
import {
	generateSftpToken,
	generatePermanentSftpToken,
	getPermanentSftpToken,
	listPermanentSftpTokensForServer,
	revokePermanentSftpToken,
	rotateSftpToken,
	listSftpTokensForServer,
	revokeSftpToken,
	revokeAllSftpTokensForServer,
	SFTP_TTL_OPTIONS,
} from "../services/sftp-token-manager.js";
import { decryptSftpToken } from "../lib/sftp-token-vault.js";
import { apiError } from "../lib/http-error.js";
import { ErrorCodes } from "../shared-types.js";
import { canServer, evaluateServerAction, type ServerActionFailure, type ServerActionTarget } from "../lib/rbac/check.js";
import { resolveRequestPrincipal } from "../lib/rbac/request.js";
import type { Principal, ServerTarget } from "../lib/rbac/types.js";
import { isSuspensionEnforced } from "../config.js";

/**
 * Panel-side SFTP routes, extracted from server.ts (behavior-preserving
 * move, per key-scope-impl-plan §3 / test-plan §5i).
 *
 * Authorization contract (RBAC cutover — permissions-implementation-contract
 * §3, ruling C7): every route resolves the request Principal and decides
 * against the concrete server target ({ id, nodeId, ownerId }); no legacy
 * decideServerAccess / raw ServerAccess / hasNodeAccess decisions remain.
 * - mint/rotate/permanent and self-revoke require file.read OR file.write;
 *   the file.write-only widening is intentional ('sftp-file-write-widening');
 * - listing accepts file access OR server.share; managers see other users'
 *   metadata, while non-managers see only their own entries;
 * - cross-revoke and revoke-all require canServer("server.share");
 * - every branch uses visibility -> permission -> suspension ordering and
 *   intersects the session user with the API-key ceiling on the same target.
 *   Raw token values remain visible only to their owner.
 */

/** Self-service key ceiling: file.read OR file.write (any-of) on the target. */
const SFTP_SELF_SERVICE_KEY_SCOPE = ["file.read", "file.write"];

/** Manage actions (other users' entries, cross-revoke, revoke-all). */
const SFTP_MANAGE_PERMISSION = "server.share";

const canManageSftpTokens = (principal: Principal, target: ServerTarget): boolean =>
	canServer(principal, SFTP_MANAGE_PERMISSION, target);

/** List/single-revoke allow either self-service file access or token management. */
const SFTP_LIST_KEY_SCOPE = ["file.read", "file.write", SFTP_MANAGE_PERMISSION];

/**
 * Resolve the request principal and apply the canonical server-action order.
 * The handler still chooses the exact self-service or manage permission set;
 * this helper only supplies the shared 404/403/423 behavior.
 */
async function authorizeSftpRequest(
	request: FastifyRequest,
	reply: FastifyReply,
	server: ServerActionTarget | null,
	permissions: readonly string[],
	options: { mode?: 'all' | 'any'; deniedMessage?: string } = {},
): Promise<{ principal: Principal; failure: ServerActionFailure | null }> {
	const principal = await resolveRequestPrincipal(request);
	const failure = evaluateServerAction(principal, server, permissions, {
		mode: options.mode ?? 'all',
		suspensionEnforced: isSuspensionEnforced(),
	});
	if (failure === 'not_found') {
		apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, 'Server not found');
	} else if (failure === 'forbidden') {
		apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, options.deniedMessage ?? 'Forbidden');
	} else if (failure === 'suspended') {
		reply.status(423).send({
			error: 'Server is suspended',
			code: ErrorCodes.SERVER_SUSPENDED,
			suspendedAt: server?.suspendedAt ?? null,
			suspensionReason: server?.suspensionReason ?? null,
		});
	}
	return { principal, failure };
}

export async function sftpRoutes(app: FastifyInstance) {
	const authenticate = (app as any).authenticate;

	// Server-scoped live invalidation for SFTP token changes (connection info
	// and token list queries on every viewer of this server).
	const pushSftpTokensChanged = (serverId: string): void => {
		try {
			const wsGateway = app.wsGateway;
			if (typeof wsGateway?.routeToClients === "function") {
				void Promise.resolve(
					wsGateway.routeToClients(serverId, {
						type: "sftp_tokens_changed",
						serverId,
						timestamp: Date.now(),
					}),
				).catch(() => {});
			}
		} catch {
			/* WS push is best-effort */
		}
	};

	// SFTP connection info endpoint (authenticated)
	// Uses a dedicated SFTP token manager with per-user configurable expiry.
	// SFTP now runs on the node (not the backend), so we look up the
	// server's assigned node and return the node's hostname + SFTP port.
	app.get(
		"/api/sftp/connection-info",
		{
           schema: { summary: "Get SFTP connection information", tags: ["SFTP"], querystring: { type: "object", required: ["serverId"], properties: { serverId: { type: "string" }, ttl: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true }, 400: { type: "object", additionalProperties: true }, 403: { type: "object", additionalProperties: true }, 404: { type: "object", additionalProperties: true } } },
			preHandler: [authenticate],
			config: { requiredPermission: SFTP_SELF_SERVICE_KEY_SCOPE },
		},
		async (request: FastifyRequest, reply: FastifyReply) => {
			const userId = request.user?.userId;
			const serverId = (request.query as { serverId?: string }).serverId;

			if (!userId || !serverId) {
				return reply
					.status(400)
					.send({ error: "serverId query parameter is required" });
			}

			// SECURITY: only callers with file access to this server may mint an
			// SFTP token for it. Without this check any authenticated user
			// could generate tokens bound to arbitrary server IDs (and learn
			// node host/port metadata via the response).
			const sftpServerRow = await prisma.server.findUnique({
				where: { id: serverId },
				select: { id: true, ownerId: true, nodeId: true, suspendedAt: true, suspensionReason: true },
			});
			if (!sftpServerRow) {
				return reply.status(404).send({ error: "Server not found" });
			}
			// Write-only subusers legitimately mint write-only sessions (the
			// agent denies their reads per-op), so file.write counts too.
			const { failure } = await authorizeSftpRequest(
				request,
				reply,
				sftpServerRow,
				['file.read', 'file.write'],
				{ mode: 'any' },
			);
			if (failure !== null) return reply;

			// Look up the server's node for SFTP host/port
			const server = await prisma.server.findUnique({
				where: { id: serverId },
				select: {
					node: {
						select: {
							hostname: true,
							publicAddress: true,
							sftpPort: true,
							sftpEnabled: true,
						},
					},
				},
			});

			let enabled = true;
			let host = "unknown";
			let port = 2022;

			if (server?.node) {
				enabled = server.node.sftpEnabled;
				// Prefer publicAddress (IP) for SFTP, fallback to hostname
				host = server.node.publicAddress || server.node.hostname;
				port = server.node.sftpPort;
			}

			const ttlMs =
				Number((request.query as { ttl?: string }).ttl) || undefined;
			const result = generateSftpToken(userId, serverId, ttlMs);

			// Permanent tokens are an admin opt-in. Read the setting for every
			// caller so the tab can show/hide the option without a second query.
			const { getSecuritySettings } = await import("../services/mailer.js");
			const security = await getSecuritySettings();
			const permanentTokensEnabled = Boolean(security.sftpPermanentTokensEnabled);
			const permanentToken = permanentTokensEnabled
				? await getPermanentSftpToken(userId, serverId)
				: null;

			return reply.send({
				success: true,
				data: {
					enabled,
					host,
					port,
					// SFTP login username is the server id (agent scopes the session by it)
					username: serverId,
					sftpPassword: result.token,
					expiresAt: result.expiresAt,
					ttlMs: result.ttlMs,
					ttlOptions: SFTP_TTL_OPTIONS.map((o) => ({
						label: o.label,
						value: o.value,
					})),
					permanentTokensEnabled,
					permanentToken: permanentToken ? { ...permanentToken, userId } : null,
				},
			});
		},
	);

	// SFTP token rotation endpoint (authenticated)
	app.post(
		"/api/sftp/rotate-token",
		{
			schema: { summary: "Rotate an SFTP token", tags: ["SFTP"], body: { type: "object", required: ["serverId"], properties: { serverId: { type: "string" }, ttlMs: { type: "number" } } }, response: { 200: { type: "object", additionalProperties: true }, 400: { type: "object", additionalProperties: true }, 403: { type: "object", additionalProperties: true }, 404: { type: "object", additionalProperties: true } } },
			preHandler: [authenticate],
			config: { requiredPermission: SFTP_SELF_SERVICE_KEY_SCOPE },
		},
		async (request: FastifyRequest, reply: FastifyReply) => {
			const userId = request.user?.userId;
			const { serverId, ttlMs } = request.body as {
				serverId: string;
				ttlMs?: number;
			};

			if (!userId || !serverId) {
				return reply.status(400).send({ error: "serverId is required" });
			}

			// SECURITY: mirror connection-info access check for rotation.
			const rotServerRow = await prisma.server.findUnique({
				where: { id: serverId },
				select: { id: true, ownerId: true, nodeId: true, suspendedAt: true, suspensionReason: true },
			});
			if (!rotServerRow) {
				return reply.status(404).send({ error: "Server not found" });
			}
			const { failure } = await authorizeSftpRequest(
				request,
				reply,
				rotServerRow,
				['file.read', 'file.write'],
				{ mode: 'any' },
			);
			if (failure !== null) return reply;

			const result = rotateSftpToken(userId, serverId, ttlMs);
			pushSftpTokensChanged(serverId);

			return reply.send({
				success: true,
				data: {
					sftpPassword: result.token,
					expiresAt: result.expiresAt,
					ttlMs: result.ttlMs,
				},
			});
		},
	);

	// Create or rotate the caller's non-expiring SFTP password. Admin-gated:
	// the security setting must be on, and the caller needs the same effective
	// file access as a normal mint.
	app.post(
		"/api/sftp/permanent-token",
		{
			schema: {
				summary: "Create or rotate a permanent SFTP token",
				tags: ["SFTP"],
				body: { type: "object", required: ["serverId"], properties: { serverId: { type: "string" } } },
				response: { 200: { type: "object", additionalProperties: true }, 400: { type: "object", additionalProperties: true }, 403: { type: "object", additionalProperties: true }, 404: { type: "object", additionalProperties: true } },
			},
			preHandler: [authenticate],
			config: { requiredPermission: SFTP_SELF_SERVICE_KEY_SCOPE },
		},
		async (request: FastifyRequest, reply: FastifyReply) => {
			const userId = request.user?.userId;
			const { serverId } = request.body as { serverId?: string };
			if (!userId || !serverId) {
				return reply.status(400).send({ error: "serverId is required" });
			}

			const { getSecuritySettings } = await import("../services/mailer.js");
			const security = await getSecuritySettings();
			if (!security.sftpPermanentTokensEnabled) {
				return apiError(
					reply,
					403,
					ErrorCodes.SFTP_PERMANENT_TOKENS_DISABLED,
					"Permanent SFTP tokens are disabled by the panel administrator",
				);
			}

			const permServerRow = await prisma.server.findUnique({
				where: { id: serverId },
				select: { id: true, ownerId: true, nodeId: true, suspendedAt: true, suspensionReason: true },
			});
			if (!permServerRow) {
				return reply.status(404).send({ error: "Server not found" });
			}
			// Same capability as minting a short-lived token: file access is
			// the SFTP capability, and the admin opt-in is the extra guard for
			// a credential that does not expire.
			const { failure } = await authorizeSftpRequest(
				request,
				reply,
				permServerRow,
				['file.read', 'file.write'],
				{ mode: 'any' },
			);
			if (failure !== null) return reply;

			const minted = await generatePermanentSftpToken(userId, serverId);
			pushSftpTokensChanged(serverId);
			return reply.send({ success: true, data: minted });
		},
	);

	// List all SFTP tokens for a server (metadata for all, raw values for
	// the caller's own entries; non-managers see only their own entries)
	app.get(
		"/api/sftp/tokens",
		{
			schema: { summary: "List SFTP tokens", tags: ["SFTP"], querystring: { type: "object", required: ["serverId"], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true }, 400: { type: "object", additionalProperties: true }, 403: { type: "object", additionalProperties: true }, 404: { type: "object", additionalProperties: true }, 423: { type: "object", additionalProperties: true } } },
			preHandler: [authenticate],
			config: { requiredPermission: SFTP_LIST_KEY_SCOPE },
		},
		async (request: FastifyRequest, reply: FastifyReply) => {
			const userId = request.user?.userId;
			const serverId = (request.query as { serverId?: string }).serverId;

			if (!userId || !serverId) {
				return reply
					.status(400)
					.send({ error: "serverId query parameter is required" });
			}

			const server = await prisma.server.findUnique({
				where: { id: serverId },
				select: { id: true, ownerId: true, nodeId: true, suspendedAt: true, suspensionReason: true },
			});
			if (!server) {
				return reply.status(404).send({ error: "Server not found" });
			}

			const { principal, failure } = await authorizeSftpRequest(
				request,
				reply,
				server,
				['file.read', 'file.write', SFTP_MANAGE_PERMISSION],
				{ mode: 'any' },
			);
			if (failure !== null) return reply;
			// Managers (server.share on this target, key ceiling included) see
			// every user's metadata; everyone else sees only their own entries.
			// Token *values* stay visible to their owner only.
			const canManageTokens = canManageSftpTokens(principal, server);
			const ephemeralTokens = listSftpTokensForServer(
				serverId,
				userId,
			).filter((t) => canManageTokens || t.userId === userId);

			// Permanent tokens live in the database. They are only listed while
			// the admin setting is on; a disabled feature makes them inert and
			// hides them rather than showing credentials that cannot be used.
			const { getSecuritySettings } = await import("../services/mailer.js");
			const security = await getSecuritySettings();
			const permanentRows = security.sftpPermanentTokensEnabled
				? (await listPermanentSftpTokensForServer(serverId)).filter(
						(row) => canManageTokens || row.userId === userId,
					)
				: [];

            // Enrich tokens with user info in one query instead of one query
            // per token.
            const userIds = [
                ...new Set([
                    ...ephemeralTokens.map((token) => token.userId),
                    ...permanentRows.map((row) => row.userId),
                ]),
            ];
            const users = userIds.length
                ? await prisma.user.findMany({
                    where: { id: { in: userIds } },
                    select: { id: true, email: true, username: true },
                })
                : [];
            const usersById = new Map(users.map((user) => [user.id, user]));
            const enriched = [
                ...ephemeralTokens.map((t) => {
                    const user = usersById.get(t.userId);
                    return {
                        userId: t.userId,
                        email: user?.email ?? t.userId,
                        username: user?.username ?? null,
                        expiresAt: t.expiresAt,
                        ttlMs: t.ttlMs,
                        createdAt: t.createdAt,
                        lastUsedAt: null,
                        permanent: false,
                        // Raw token values are visible to their owner only.
                        ...(t.isSelf ? { token: t.token } : {}),
                        isSelf: t.isSelf,
                    };
                }),
                ...permanentRows.map((row) => {
                    const user = usersById.get(row.userId);
                    const isSelf = row.userId === userId;
                    return {
                        userId: row.userId,
                        email: user?.email ?? row.userId,
                        username: user?.username ?? null,
                        expiresAt: null,
                        ttlMs: null,
                        createdAt: row.createdAt.getTime(),
                        lastUsedAt: row.lastUsedAt?.getTime() ?? null,
                        permanent: true,
                        ...(isSelf ? { token: decryptSftpToken(row.tokenCiphertext) } : {}),
                        isSelf,
                    };
                }),
            ];

			return reply.send({ success: true, data: enriched });
		},
	);

	// Revoke a specific user's SFTP token for a server (owner, manager, or self)
	app.delete(
		"/api/sftp/tokens/:targetUserId",
		{
			preHandler: [authenticate],
			config: { requiredPermission: SFTP_LIST_KEY_SCOPE },
		},
		async (request: FastifyRequest, reply: FastifyReply) => {
			const userId = request.user?.userId;
			const { targetUserId } = request.params as { targetUserId: string };
			const serverId = (request.query as { serverId?: string }).serverId;

			if (!userId || !serverId || !targetUserId) {
				return reply
					.status(400)
					.send({ error: "serverId and targetUserId are required" });
			}

			const server = await prisma.server.findUnique({
				where: { id: serverId },
				select: { id: true, ownerId: true, nodeId: true, suspendedAt: true, suspensionReason: true },
			});
			if (!server) {
				return reply.status(404).send({ error: "Server not found" });
			}

			// Self-revoke needs file access; cross-revoke needs server.share.
			// evaluateServerAction intersects both with the API-key ceiling.
			const isCrossRevoke = targetUserId !== userId;
			const { principal, failure } = await authorizeSftpRequest(
				request,
				reply,
				server,
				isCrossRevoke ? [SFTP_MANAGE_PERMISSION] : ['file.read', 'file.write'],
				{ mode: isCrossRevoke ? 'all' : 'any' },
			);
			if (failure !== null) return reply;
			const canManageTokens = canManageSftpTokens(principal, server);
			const revoked = revokeSftpToken(
				targetUserId,
				serverId,
				userId,
				canManageTokens,
			);
			// A permanent token is a separate credential; revoking a user's
			// access must kill both or the "permanent" one survives the action.
			const revokedPermanent =
				targetUserId === userId || canManageTokens
					? await revokePermanentSftpToken(targetUserId, serverId)
					: false;

			if (!revoked && !revokedPermanent) {
				return reply
					.status(404)
					.send({ error: "No active token found, or not authorized" });
			}

			pushSftpTokensChanged(serverId);
			return reply.send({ success: true });
		},
	);

	// Revoke ALL SFTP tokens for a server (owner or panel-side manager)
	app.delete(
		"/api/sftp/tokens",
		{
			preHandler: [authenticate],
			config: { requiredPermission: SFTP_MANAGE_PERMISSION },
		},
		async (request: FastifyRequest, reply: FastifyReply) => {
			const userId = request.user?.userId;
			const serverId = (request.query as { serverId?: string }).serverId;

			if (!userId || !serverId) {
				return reply
					.status(400)
					.send({ error: "serverId query parameter is required" });
			}

			const server = await prisma.server.findUnique({
				where: { id: serverId },
				select: { id: true, ownerId: true, nodeId: true, suspendedAt: true, suspensionReason: true },
			});
			if (!server) {
				return reply.status(404).send({ error: "Server not found" });
			}

			const { failure } = await authorizeSftpRequest(
				request,
				reply,
				server,
				[SFTP_MANAGE_PERMISSION],
				{ deniedMessage: 'Only the server owner or a server.share manager can revoke all tokens' },
			);
			if (failure !== null) return reply;

			const count = await revokeAllSftpTokensForServer(serverId);
			pushSftpTokensChanged(serverId);
			return reply.send({ success: true, data: { revoked: count } });
		},
	);
}
