import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import {
	getUpdateStatus,
	getUpdateState,
	performUpdate,
	checkForUpdate,
	applyAutoUpdateScheme,
} from '../services/auto-updater.js';
import {
	getAutoUpdateSettings,
	readStoredAutoUpdateSettings,
	updateAutoUpdateSettings,
	clampAutoUpdateInterval,
	DEFAULT_AUTO_UPDATE_INTERVAL_MS,
	MIN_AUTO_UPDATE_INTERVAL_MS,
	MAX_AUTO_UPDATE_INTERVAL_MS,
} from '../services/auto-update-settings.js';
import { createAuditLog } from '../middleware/audit.js';
import { resolveUpdateCapability, invalidateUpdateCapability } from '../services/update-capability.js';
import type { UpdateLevel } from '../lib/update-levels.js';
import { hasGrant } from '../lib/permissions.js';
import { apiError } from '../lib/http-error.js';
import { ErrorCodes } from '../shared-types.js';
import { flatPrincipalPermission } from '../lib/rbac/principal.js';
import { requestRbacPrincipal } from '../lib/rbac/request.js';

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

function isCacheStale(status: ReturnType<typeof getUpdateStatus>): boolean {
	if (!status.lastCheckedAt) return true;
	return Date.now() - new Date(status.lastCheckedAt).getTime() > CACHE_TTL_MS;
}

export async function updateRoutes(app: FastifyInstance) {
	const authenticate = (app as any).authenticate;

	// The attached request Principal is authoritative when present (exact
	// canonical match, intersected with the API-key ceiling); the flat-array
	// hasGrant path is the legacy/test fallback ('*' / admin.write satisfy
	// anything, admin.read satisfies read-class requirements only).
	const checkPerm = (request: any, permission: string): boolean => {
		const principal = requestRbacPrincipal(request);
		if (principal !== null) return flatPrincipalPermission(principal, permission);
		const perms: string[] = request.user?.permissions ?? [];
		return hasGrant(perms, permission);
	};

	// Get update status (admin read)
	app.get(
		'/status',
		{ schema: { summary: 'Get panel update status', tags: ['Update'], response: { 200: { type: 'object', additionalProperties: true }, 403: { type: 'object', additionalProperties: true } } }, preHandler: [authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!checkPerm(request, 'settings.read')) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings read permission required');
			}

			if (isCacheStale(getUpdateStatus())) {
				await checkForUpdate(app.log);
			}

			const status = getUpdateStatus();
			const capability = await resolveUpdateCapability();
			return reply.send({
				...capability,
				currentVersion: status.currentVersion,
				latestVersion: status.latestVersion,
				updateAvailable: status.updateAvailable,
				availableUpdates: status.availableUpdates,
				lastCheckedAt: status.lastCheckedAt,
				releaseUrl: status.releaseUrl,
				isDocker: status.isDocker,
				autoUpdateEnabled: status.autoUpdateEnabled,
				autoUpdateAutoTrigger: status.autoUpdateAutoTrigger,
				autoUpdateIntervalMs: status.autoUpdateIntervalMs,
				autoUpdatePolling: status.autoUpdatePolling,
			});
		},
	);

	// Read the stored update-automation settings (admin read). Unlike
	// /status these come straight from the database, so the panel can render
	// the editable controls without triggering a release check.
	app.get(
		'/settings',
		{ schema: { summary: 'Get automatic update settings', tags: ['Update'], response: { 200: { type: 'object', additionalProperties: true }, 403: { type: 'object', additionalProperties: true } } }, preHandler: [authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!checkPerm(request, 'settings.read')) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings read permission required');
			}

			const stored = await readStoredAutoUpdateSettings();
			const effective = await getAutoUpdateSettings();
			const capability = await resolveUpdateCapability();
			return reply.send({
				...effective,
				managedBy: capability.managedByHost ? 'host-timer' : 'panel',
				editable: !capability.managedByHost,
				/** False when the row has never been written and env vars seeded it. */
				configured: stored !== null,
				limits: {
					minIntervalMs: MIN_AUTO_UPDATE_INTERVAL_MS,
					maxIntervalMs: MAX_AUTO_UPDATE_INTERVAL_MS,
					defaultIntervalMs: DEFAULT_AUTO_UPDATE_INTERVAL_MS,
				},
			});
		},
	);

	// Change the update-automation settings at runtime (admin only). Takes
	// effect immediately: the poller is restarted or stopped in this process
	// and the change is published so other workers drop their cached copy.
	app.put(
		'/settings',
     { schema: { summary: 'Update automatic update settings', tags: ['Update'], response: { 200: { type: 'object', additionalProperties: true }, 400: { type: 'object', additionalProperties: true }, 403: { type: 'object', additionalProperties: true }, 409: { type: 'object', additionalProperties: true } } }, preHandler: [authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!checkPerm(request, 'settings.write')) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings write permission required');
			}

			const capability = await resolveUpdateCapability();
			if (capability.managedByHost) {
				return apiError(
					reply,
					409,
					ErrorCodes.UPDATE_SETTINGS_MANAGED_BY_HOST,
					'Automatic updates are managed by the host timer; change them on the server',
				);
			}

			const body = (request.body ?? {}) as {
				enabled?: unknown;
				autoTrigger?: unknown;
				intervalMs?: unknown;
			};

			const current = await getAutoUpdateSettings();
			const enabled = body.enabled === undefined ? current.enabled : body.enabled;
			const autoTrigger =
				body.autoTrigger === undefined ? current.autoTrigger : body.autoTrigger;

			if (typeof enabled !== 'boolean' || typeof autoTrigger !== 'boolean') {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'enabled and autoTrigger must be booleans');
			}

			let intervalMs = current.intervalMs;
			if (body.intervalMs !== undefined) {
				if (typeof body.intervalMs !== 'number' || !Number.isFinite(body.intervalMs)) {
					return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'intervalMs must be a number');
				}
				if (body.intervalMs < MIN_AUTO_UPDATE_INTERVAL_MS || body.intervalMs > MAX_AUTO_UPDATE_INTERVAL_MS) {
					return apiError(
						reply,
						400,
						ErrorCodes.VALIDATION_ERROR,
						`intervalMs must be between ${MIN_AUTO_UPDATE_INTERVAL_MS} and ${MAX_AUTO_UPDATE_INTERVAL_MS}`,
					);
				}
				intervalMs = clampAutoUpdateInterval(body.intervalMs);
			}

			const saved = await updateAutoUpdateSettings({ enabled, autoTrigger, intervalMs });

			// Restart polling with the new cadence (or stop it) right away.
			const status = await applyAutoUpdateScheme(app.log);

			await createAuditLog(request.user.userId, {
				action: 'update.settings.update',
				resource: 'system',
				request,
				details: { ...saved },
			});

			try {
				(app as any).wsGateway?.pushToAdminSubscribers?.('system_settings_updated', {
					updatedBy: request.user.userId,
				});
			} catch {
				/* non-fatal */
			}

			return reply.send({
				...saved,
				configured: true,
				autoUpdatePolling: status.autoUpdatePolling,
			});
		},
	);

	// Force a release check now. update.trigger is the canonical gate;
	// admin.write and * still pass because their expansion includes it.
	app.post(
		'/check',
		{ schema: { summary: 'Check for a panel update', tags: ['Update'], response: { 200: { type: 'object', additionalProperties: true }, 403: { type: 'object', additionalProperties: true } } }, preHandler: [authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!checkPerm(request, 'update.trigger')) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Update trigger permission required');
			}
			const status = await checkForUpdate(app.log);
			return reply.send({
				currentVersion: status.currentVersion,
				latestVersion: status.latestVersion,
				updateAvailable: status.updateAvailable,
				availableUpdates: status.availableUpdates,
				lastCheckedAt: status.lastCheckedAt,
				releaseUrl: status.releaseUrl,
				isDocker: status.isDocker,
			});
		},
	);

	// Trigger update (update.trigger; admin.write/* still pass because their
	// expansion includes it). Optional `level` restricts how far the update may go:
	// patch (same major.minor), minor (same major) or major (latest overall).
	// The host service still resolves and verifies the actual release.
	app.post(
		'/trigger',
		{ schema: { summary: 'Trigger a panel update', tags: ['Update'], response: { 200: { type: 'object', additionalProperties: true }, 400: { type: 'object', additionalProperties: true }, 403: { type: 'object', additionalProperties: true }, 409: { type: 'object', additionalProperties: true } } }, preHandler: [authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!checkPerm(request, 'update.trigger')) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Update trigger permission required');
			}

			// Strict optional body: only {"level":"patch|minor|major"}.
			const rawBody = (request.body ?? {}) as unknown;
			let level: UpdateLevel | undefined;
			if (rawBody !== null && typeof rawBody !== 'object') {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Request body must be a JSON object');
			}
			for (const [key, value] of Object.entries((rawBody as Record<string, unknown>) ?? {})) {
				if (key !== 'level') {
					return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, `Unexpected field: ${key}`);
				}
				if (value !== 'patch' && value !== 'minor' && value !== 'major') {
					return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'level must be patch, minor or major');
				}
				level = value;
			}

			const capability = await resolveUpdateCapability(process.env, { useCache: false });
			if (!capability.canTriggerUpdate) {
				return apiError(
					reply,
					409,
					ErrorCodes.UPDATE_UNAVAILABLE,
					capability.updateUnavailableReason ?? 'Panel updates are not available',
					{ params: { mode: capability.updateMode } },
				);
			}
			invalidateUpdateCapability();

			let status = getUpdateStatus();
			// The attempt records the release it is applying, and the next
			// process compares against it before reporting completion. Refresh
			// the check first when the cached status has no release or is stale
			// (a stale latestVersion would record the wrong target).
			if (!status.latestVersion || isCacheStale(status)) {
				try {
					status = await checkForUpdate(app.log);
				} catch {
					/* keep the cached status */
				}
			}
			const targetVersion = level
				? (status.availableUpdates?.[level] ?? null)
				: status.latestVersion;
			const result = await performUpdate(app.log, {
				targetVersion,
				level,
			});
			await createAuditLog(request.user.userId, {
				action: result.success ? 'panel.update.triggered' : 'panel.update.failed',
				resource: 'system',
				request,
				details: { mode: capability.updateMode, target: targetVersion ?? null, level: level ?? null },
			});
			if (result.success) {
				return reply.send({
					success: true,
					message: result.message,
					started: result.started !== false,
				});
			}
			return reply.status(400).send({
				success: false,
				message: result.message,
				code: ErrorCodes.UPDATE_FAILED,
			});
		},
	);

	// Live update progress (admin read) — polled by the frontend while an
	// update is running so users can see what the panel is doing.
	app.get(
		'/state',
		{ schema: { summary: 'Get live panel update state', tags: ['Update'], response: { 200: { type: 'object', additionalProperties: true }, 403: { type: 'object', additionalProperties: true } } }, preHandler: [authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!checkPerm(request, 'settings.read')) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings read permission required');
			}
			return reply.send(getUpdateState());
		},
	);
}
