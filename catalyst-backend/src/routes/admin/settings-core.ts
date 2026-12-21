import { prisma } from '../../db.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { ErrorCodes } from '../../shared-types.js';
import { apiError } from '../../lib/http-error.js';
import { createAuditLog } from '../../middleware/audit.js';
import { DEFAULT_SECURITY_SETTINGS, getSecuritySettings, isMailConfigured, upsertSecuritySettings, isValidTimeWindowMs, MAX_UPLOAD_MB_CEILING, sanitizeMaxUploadMb, maxUploadBytesFromMb } from '../../services/mailer.js';
import { getLocalizationSettings, updateLocalizationSettings } from '../../services/localization.js';
import { getMcpSettings, upsertMcpSettings } from '../../services/mcp-settings.js';
import { isSupportedLocale } from '../../i18n/locales.js';
import { serialize } from '../../utils/serialize.js';
import type { AdminDeps } from './shared.js';
import {
  adminHealthResponseSchema,
  successDataObjectSchema,
  successOnlySchema,
  validatedResponse,
} from '../../lib/response-validation.js';

export async function settingsCoreRoutes(app: FastifyInstance, deps: AdminDeps) {
  const { authenticate, checkPerm } = deps;

  // Security settings (admin only)
  app.get(
    '/security-settings',
    { preHandler: authenticate, preSerialization: validatedResponse(successDataObjectSchema, 'SecuritySettingsResponse') },
    async (request: FastifyRequest, reply: FastifyReply) => {

      if (!(checkPerm(request, 'settings.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings read permission required');
      }

      const settings = await getSecuritySettings();
      return reply.send(serialize({ success: true, data: settings }));
    }
  );

  app.put(
    '/security-settings',
    { preHandler: authenticate, preSerialization: validatedResponse(successOnlySchema, 'SecuritySettingsUpdateResponse') },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;

      if (!(checkPerm(request, 'settings.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings write permission required');
      }

      const {
        authRateLimitMax = DEFAULT_SECURITY_SETTINGS.authRateLimitMax,
        authRateLimitWindowMs = DEFAULT_SECURITY_SETTINGS.authRateLimitWindowMs,
        fileRateLimitMax = DEFAULT_SECURITY_SETTINGS.fileRateLimitMax,
        fileRateLimitWindowMs = DEFAULT_SECURITY_SETTINGS.fileRateLimitWindowMs,
        consoleRateLimitMax = DEFAULT_SECURITY_SETTINGS.consoleRateLimitMax,
        consoleRateLimitWindowMs = DEFAULT_SECURITY_SETTINGS.consoleRateLimitWindowMs,
        consoleOutputLinesMax = DEFAULT_SECURITY_SETTINGS.consoleOutputLinesMax,
        consoleOutputByteLimitBytes = DEFAULT_SECURITY_SETTINGS.consoleOutputByteLimitBytes,
        agentMessageMax = DEFAULT_SECURITY_SETTINGS.agentMessageMax,
        agentMetricsMax = DEFAULT_SECURITY_SETTINGS.agentMetricsMax,
        serverMetricsMax = DEFAULT_SECURITY_SETTINGS.serverMetricsMax,
        lockoutMaxAttempts = DEFAULT_SECURITY_SETTINGS.lockoutMaxAttempts,
        lockoutWindowMinutes = DEFAULT_SECURITY_SETTINGS.lockoutWindowMinutes,
        lockoutDurationMinutes = DEFAULT_SECURITY_SETTINGS.lockoutDurationMinutes,
        auditRetentionDays = DEFAULT_SECURITY_SETTINGS.auditRetentionDays,
        maxBufferMb = DEFAULT_SECURITY_SETTINGS.maxBufferMb,
        fileTunnelRateLimitMax = DEFAULT_SECURITY_SETTINGS.fileTunnelRateLimitMax,
        fileTunnelRateLimitWindowMs = DEFAULT_SECURITY_SETTINGS.fileTunnelRateLimitWindowMs,
        fileTunnelMaxUploadMb = DEFAULT_SECURITY_SETTINGS.fileTunnelMaxUploadMb,
        fileTunnelMaxPendingPerNode = DEFAULT_SECURITY_SETTINGS.fileTunnelMaxPendingPerNode,
        fileTunnelConcurrentMax = DEFAULT_SECURITY_SETTINGS.fileTunnelConcurrentMax,
        requireEmailVerification = DEFAULT_SECURITY_SETTINGS.requireEmailVerification,
        registrationEnabled = DEFAULT_SECURITY_SETTINGS.registrationEnabled,
        sftpPermanentTokensEnabled = DEFAULT_SECURITY_SETTINGS.sftpPermanentTokensEnabled,
      } = request.body as Partial<typeof DEFAULT_SECURITY_SETTINGS>;

      const numericFields = [
        authRateLimitMax,
        fileRateLimitMax,
        consoleRateLimitMax,
        consoleOutputLinesMax,
        consoleOutputByteLimitBytes,
        agentMessageMax,
        agentMetricsMax,
        serverMetricsMax,
        lockoutMaxAttempts,
        lockoutWindowMinutes,
        lockoutDurationMinutes,
        auditRetentionDays,
        maxBufferMb,
        fileTunnelRateLimitMax,
        fileTunnelMaxUploadMb,
        fileTunnelMaxPendingPerNode,
        fileTunnelConcurrentMax,
      ];
      if (numericFields.some((value) => !Number.isFinite(value) || Number(value) <= 0)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Security settings must be positive numbers');
      }
      if (Number(fileTunnelMaxUploadMb) > MAX_UPLOAD_MB_CEILING) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, `Max upload size cannot exceed ${MAX_UPLOAD_MB_CEILING}MB`, {
          params: { maxMb: MAX_UPLOAD_MB_CEILING },
        });
      }

      const windowFields = [authRateLimitWindowMs, fileRateLimitWindowMs, consoleRateLimitWindowMs, fileTunnelRateLimitWindowMs];
      if (windowFields.some((value) => !Number.isFinite(value) || !isValidTimeWindowMs(Number(value)))) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Time windows must be valid (1000, 60000, 3600000, 86400000, or 2592000000 ms)');
      }

      // Email verification requires SMTP to be configured. When mail is not
      // set up we silently downgrade the flag to false rather than rejecting the
      // whole payload — a stale client toggle must not block unrelated security
      // edits (rate limits, lockouts, file tunnel, …). The UI derives the toggle
      // to always be off in this state, so a hard error here only ever surfaced
      // as an unexplained failed save.
      const mailConfigured = await isMailConfigured();
      const effectiveRequireEmailVerification =
        Boolean(requireEmailVerification) && mailConfigured;

      await upsertSecuritySettings({
        authRateLimitMax: Number(authRateLimitMax),
        authRateLimitWindowMs: Number(authRateLimitWindowMs),
        fileRateLimitMax: Number(fileRateLimitMax),
        fileRateLimitWindowMs: Number(fileRateLimitWindowMs),
        consoleRateLimitMax: Number(consoleRateLimitMax),
        consoleRateLimitWindowMs: Number(consoleRateLimitWindowMs),
        consoleOutputLinesMax: Number(consoleOutputLinesMax),
        consoleOutputByteLimitBytes: Number(consoleOutputByteLimitBytes),
        agentMessageMax: Number(agentMessageMax),
        agentMetricsMax: Number(agentMetricsMax),
        serverMetricsMax: Number(serverMetricsMax),
        lockoutMaxAttempts: Number(lockoutMaxAttempts),
        lockoutWindowMinutes: Number(lockoutWindowMinutes),
        lockoutDurationMinutes: Number(lockoutDurationMinutes),
        auditRetentionDays: Number(auditRetentionDays),
        maxBufferMb: Number(maxBufferMb),
        fileTunnelRateLimitMax: Number(fileTunnelRateLimitMax),
        fileTunnelRateLimitWindowMs: Number(fileTunnelRateLimitWindowMs),
        fileTunnelMaxUploadMb: sanitizeMaxUploadMb(Number(fileTunnelMaxUploadMb)),
        fileTunnelMaxPendingPerNode: Number(fileTunnelMaxPendingPerNode),
        fileTunnelConcurrentMax: Number(fileTunnelConcurrentMax),
        requireEmailVerification: effectiveRequireEmailVerification,
        registrationEnabled: Boolean(registrationEnabled),
        sftpPermanentTokensEnabled: Boolean(sftpPermanentTokensEnabled),
      });

      await createAuditLog(user.userId, {
        request,
        action: 'security.settings.update',
        resource: 'system',
        details: {
          authRateLimitMax,
          authRateLimitWindowMs,
          fileRateLimitMax,
          fileRateLimitWindowMs,
          consoleRateLimitMax,
          consoleRateLimitWindowMs,
          consoleOutputLinesMax,
          consoleOutputByteLimitBytes,
          agentMessageMax,
          agentMetricsMax,
          serverMetricsMax,
          lockoutMaxAttempts,
          lockoutWindowMinutes,
          lockoutDurationMinutes,
          auditRetentionDays,
          maxBufferMb,
          fileTunnelRateLimitMax,
          fileTunnelRateLimitWindowMs,
          fileTunnelMaxUploadMb,
          fileTunnelMaxPendingPerNode,
          fileTunnelConcurrentMax,
          requireEmailVerification: effectiveRequireEmailVerification,
          registrationEnabled,
          sftpPermanentTokensEnabled: Boolean(sftpPermanentTokensEnabled),
        },
      });

      try {
        const wsGateway = (app as any).wsGateway;
        const maxUploadBytes = maxUploadBytesFromMb(Number(fileTunnelMaxUploadMb));
        wsGateway?.broadcastToAgents?.({ type: 'file_upload_limit', maxUploadBytes });
        wsGateway?.pushToAdminSubscribers('security_settings_updated', { updatedBy: user.userId });
      } catch { /* ignore — WS push is best-effort */ }
      return reply.send({ success: true });
    }
  );

  // Panel-hosted MCP settings (admin only). The toggle takes effect
  // immediately on every worker/host via config-cache invalidation — no
  // restart. The endpoint itself 404s while disabled.
  app.get(
    '/mcp-settings',
    { preHandler: authenticate, preSerialization: validatedResponse(successDataObjectSchema, 'McpSettingsResponse') },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(checkPerm(request, 'settings.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings read permission required');
      }

      return reply.send(serialize({ success: true, data: await getMcpSettings() }));
    }
  );

  app.put(
    '/mcp-settings',
    { preHandler: authenticate, preSerialization: validatedResponse(successDataObjectSchema, 'McpSettingsUpdateResponse') },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;

      if (!(checkPerm(request, 'settings.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings write permission required');
      }

      const { enabled, toolRateLimitMax } = request.body as {
        enabled?: unknown;
        toolRateLimitMax?: unknown;
      };
      if (typeof enabled !== 'boolean') {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'enabled must be a boolean');
      }
      if (
        toolRateLimitMax !== undefined &&
        (typeof toolRateLimitMax !== 'number' || !Number.isFinite(toolRateLimitMax))
      ) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'toolRateLimitMax must be a number');
      }

      const settings = await upsertMcpSettings({ enabled, toolRateLimitMax });

      await createAuditLog(user.userId, {
        request,
        action: 'mcp.settings.update',
        resource: 'system',
        details: { enabled, toolRateLimitMax: settings.toolRateLimitMax },
      });

      try {
        const wsGateway = (app as any).wsGateway;
        wsGateway?.pushToAdminSubscribers('mcp_settings_updated', { updatedBy: user.userId, enabled });
      } catch { /* ignore — WS push is best-effort */ }
      return reply.send(serialize({ success: true, data: settings }));
    }
  );

  // Instance language (admin only). The panel reads the public twin of this
  // (`GET /api/settings/locale`) before anyone signs in.
  app.get(
    '/localization-settings',
    { preHandler: authenticate, preSerialization: validatedResponse(successDataObjectSchema, 'LocalizationSettingsResponse') },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(checkPerm(request, 'settings.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings read permission required');
      }

      return reply.send(serialize({ success: true, data: await getLocalizationSettings() }));
    }
  );

  app.put(
    '/localization-settings',
    { preHandler: authenticate, preSerialization: validatedResponse(successDataObjectSchema, 'LocalizationSettingsUpdateResponse') },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;

      if (!(checkPerm(request, 'settings.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings write permission required');
      }

      // null clears the choice and puts the instance back on the built-in
      // default; anything else has to be a language the panel can render.
      const requested = (request.body as { defaultLocale?: unknown } | null)?.defaultLocale ?? null;
      if (requested !== null && !isSupportedLocale(requested)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Unsupported language', {
          details: { field: 'defaultLocale', value: String(requested) },
        });
      }

      await updateLocalizationSettings({ defaultLocale: requested });

      await createAuditLog(user.userId, {
        request,
        action: 'localization.settings.update',
        resource: 'system',
        details: { defaultLocale: requested },
      });

      try {
        const wsGateway = (app as any).wsGateway;
        wsGateway?.pushToAdminSubscribers('system_settings_updated', {
          type: 'system_settings_updated',
          updatedBy: user.userId,
          change: 'localization',
          defaultLocale: requested,
          timestamp: new Date().toISOString(),
        });
      } catch { /* WS push is best-effort */ }

      return reply.send({ success: true, data: { defaultLocale: requested } });
    }
  );

  // System health check (admin only)
  app.get(
    '/health',
    { preHandler: authenticate, preSerialization: validatedResponse(adminHealthResponseSchema, 'AdminHealthResponse') },
    async (request: FastifyRequest, reply: FastifyReply) => {

      // System health read — gates on settings.read like the rest of the
      // settings/logs panel section (superuser and settings.write holders pass
      // via the canonical expansion).
      if (!(checkPerm(request, 'settings.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings read permission required');
      }

      // Check database connectivity
      const dbHealthy = await prisma.$queryRaw`SELECT 1`.then(() => true).catch(() => false);

      // Check node connectivity
      const nodes = await prisma.node.findMany({
        select: {
          id: true,
          name: true,
          isOnline: true,
          lastSeenAt: true,
        },
      });

      const onlineNodes = nodes.filter((n) => n.isOnline).length;
      const offlineNodes = nodes.length - onlineNodes;

      // Check for stale nodes (no heartbeat in 5 minutes)
      const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
      const staleNodes = nodes.filter((n) => n.lastSeenAt && n.lastSeenAt < fiveMinutesAgo);

      const { getRedisStats } = await import('../../lib/redis.js');
      const { getWsGateway } = await import('../../websocket/gateway.js');
      const { getConfigCacheStats } = await import('../../lib/config-cache.js');
      const { getAllCacheStats } = await import('../../lib/cache.js');
      const redis = getRedisStats();
      const configCache = getConfigCacheStats();
      const caches = getAllCacheStats();
      const reliability = (() => {
        try {
          return getWsGateway()?.getReliabilityStats() ?? null;
        } catch {
          return null;
        }
      })();

      // Server-side Redis health (memory/evictions/clients) — best-effort
      // INFO read so eviction pressure on the ephemeral cache is visible.
      const redisInfo = await (async () => {
        try {
          const { getRedis } = await import('../../lib/redis.js');
          const client = getRedis();
          if (!client) return null;
          const [memory, stats] = await Promise.all([client.info('memory'), client.info('stats')]);
          const pick = (block: string, field: string): string | null => {
            const marker = `${field}:`;
            const line = block.split('\r\n').find((l) => l.startsWith(marker));
            return line ? line.slice(marker.length).trim() : null;
          };
          return {
            usedMemory: pick(memory, 'used_memory_human'),
            maxmemory: pick(memory, 'maxmemory_human'),
            evictedKeys: pick(stats, 'evicted_keys'),
            expiredKeys: pick(stats, 'expired_keys'),
            connectedClients: pick(memory, 'connected_clients') ?? pick(stats, 'connected_clients'),
          };
        } catch {
          return null;
        }
      })();

      return reply.send({
        status: dbHealthy && offlineNodes === 0 ? 'healthy' : 'degraded',
        database: dbHealthy ? 'connected' : 'disconnected',
        nodes: {
          total: nodes.length,
          online: onlineNodes,
          offline: offlineNodes,
          stale: staleNodes.length,
        },
        redis: {
          configured: redis.configured,
          disabledReason: redis.disabledReason,
          status: redis.status,
          commandsTotal: redis.commandsTotal,
          errorsTotal: redis.errorsTotal,
          unavailableTotal: redis.unavailableTotal,
          circuitOpensTotal: redis.circuitOpensTotal,
          avgLatencyMs: redis.avgLatencyMs,
          reconnects: redis.reconnects,
          lastError: redis.lastError,
          connectedAt: redis.connectedAt,
          configCache,
          caches,
          server: redisInfo,
        },
        realtime: reliability,
        timestamp: new Date().toISOString(),
      });
    }
  );
}
