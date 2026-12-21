import { prisma } from '../../db.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { ErrorCodes, CPU_DISPLAY_FORMATS } from '../../shared-types.js';
import { apiError } from '../../lib/http-error.js';
import { createAuditLog } from '../../middleware/audit.js';
import {
  SECRET_MASK,
  decryptAtRest,
  encryptAtRest,
  isMaskedSecretInput,
  maskThemeMetadata,
  mergeThemeMetadataOidcSecrets,
} from '../../lib/secrets-at-rest.js';
import { invalidateConfig } from '../../lib/config-cache.js';
import {
  BackupSecondaryPathError,
  getBackupSecondarySettings,
  resolveSecondaryBackupRoot,
  updateBackupSecondarySettings,
} from '../../services/backup-secondary.js';
import { getModManagerSettings, getSecuritySettings, getSmtpSettings, upsertModManagerSettings, upsertSmtpSettings } from '../../services/mailer.js';
import { serialize } from '../../utils/serialize.js';
import { parsePagination } from './shared.js';
import type { AdminDeps } from './shared.js';

export async function settingsMiscRoutes(app: FastifyInstance, deps: AdminDeps) {
  const { authenticate, checkPerm } = deps;

  app.get(
    '/smtp',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(checkPerm(request, 'settings.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings read permission required');
      }
      const settings = await getSmtpSettings();
      // Never return the plaintext SMTP password — send a constant mask when
      // a password is stored (the value is encrypted at rest).
      const smtpRow = await prisma.systemSetting.findUnique({
        where: { id: 'smtp' },
        select: { smtpPassword: true },
      });
      return reply.send(serialize({
        success: true,
        data: {
          ...settings,
          password: smtpRow?.smtpPassword ? SECRET_MASK : null,
        },
      }));
    }
  );

  app.put(
    '/smtp',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;
      if (!(checkPerm(request, 'settings.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings write permission required');
      }
      const {
        host,
        port,
        username,
        password,
        from,
        replyTo,
        secure,
        requireTls,
        pool,
        maxConnections,
        maxMessages,
      } = request.body as {
        host?: string;
        port?: number;
        username?: string;
        password?: string;
        from?: string;
        replyTo?: string;
        secure?: boolean;
        requireTls?: boolean;
        pool?: boolean;
        maxConnections?: number;
        maxMessages?: number;
      };

      if (host === '' || username === '' || from === '' || replyTo === '') {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'SMTP fields cannot be empty strings');
      }

      if (port !== undefined && (!Number.isInteger(port) || port <= 0 || port > 65535)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid SMTP port');
      }

      // Password preservation: the client never sees the plaintext password
      // (GET returns a constant mask), so an omitted, empty, or masked
      // password must keep the stored value instead of wiping it. Explicit
      // null still clears the stored password.
      const existingRow = await prisma.systemSetting.findUnique({
        where: { id: 'smtp' },
        select: { smtpPassword: true },
      });
      const existingPlain = decryptAtRest(existingRow?.smtpPassword ?? null) ?? null;
      const passwordToStore =
        password === undefined || password === '' || password === SECRET_MASK
          ? existingPlain
          : password;

      await upsertSmtpSettings({
        host: host ?? null,
        port: port ?? null,
        username: username ?? null,
        password: passwordToStore ?? null,
        from: from ?? null,
        replyTo: replyTo ?? null,
        secure: secure ?? false,
        requireTls: requireTls ?? false,
        pool: pool ?? false,
        maxConnections: maxConnections ?? null,
        maxMessages: maxMessages ?? null,
      });

      await createAuditLog(user.userId, {
        request,
        action: 'smtp_update',
        resource: 'system',
        details: {
          host: host ?? null,
          port: port ?? null,
          username: username ?? null,
          from: from ?? null,
          replyTo: replyTo ?? null,
          secure: secure ?? false,
          requireTls: requireTls ?? false,
          pool: pool ?? false,
          maxConnections: maxConnections ?? null,
          maxMessages: maxMessages ?? null,
        },
      });

      try {
        const wsGateway = (app as any).wsGateway;
        wsGateway?.pushToAdminSubscribers('smtp_settings_updated', { updatedBy: user.userId });
      } catch { /* ignore — WS push is best-effort */ }

      return reply.send({ success: true });
    }
  );

  app.get(
    '/mod-manager',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(checkPerm(request, 'settings.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings read permission required');
      }
      const settings = await getModManagerSettings();
      const mask = (v: string | null | undefined) =>
        !v ? null : { configured: true, last4: v.slice(-4), length: v.length };
      return reply.send(serialize({ success: true, data: { curseforgeApiKey: mask(settings.curseforgeApiKey), modrinthApiKey: mask(settings.modrinthApiKey) } }));
    }
  );

  app.put(
    '/mod-manager',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;
      if (!(checkPerm(request, 'settings.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings write permission required');
      }
      const { curseforgeApiKey, modrinthApiKey } = request.body as {
        curseforgeApiKey?: string | null;
        modrinthApiKey?: string | null;
      };

      if (curseforgeApiKey === '' || modrinthApiKey === '') {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Mod manager keys cannot be empty strings');
      }

      await upsertModManagerSettings({
        curseforgeApiKey: curseforgeApiKey ?? null,
        modrinthApiKey: modrinthApiKey ?? null,
      });

      await createAuditLog(user.userId, {
        request,
        action: 'mod_manager.settings.update',
        resource: 'system',
        details: {
          curseforgeConfigured: Boolean(curseforgeApiKey),
          modrinthConfigured: Boolean(modrinthApiKey),
        },
      });

      try {
        const wsGateway = (app as any).wsGateway;
        wsGateway?.pushToAdminSubscribers('system_settings_updated', { updatedBy: user.userId });
      } catch { /* ignore — WS push is best-effort */ }

      return reply.send({ success: true });
    }
  );

  // Secondary ("another drive") backup destination: get
  app.get(
    '/backup-secondary',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(checkPerm(request, 'settings.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings read permission required');
      }
      const settings = await getBackupSecondarySettings();
      return reply.send(serialize({ success: true, data: settings }));
    }
  );

  // Secondary ("another drive") backup destination: update
  app.put(
    '/backup-secondary',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;
      if (!(checkPerm(request, 'settings.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings write permission required');
      }

      const { enabled, path: rawPath } = request.body as {
        enabled?: boolean;
        path?: string | null;
      };
      if (enabled !== undefined && typeof enabled !== 'boolean') {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'enabled must be a boolean');
      }

      let next;
      try {
        next = await updateBackupSecondarySettings({
          enabled: enabled === true,
          path: rawPath ?? null,
        });
      } catch (error) {
        // Path shape / reserved-directory rejections are configuration errors,
        // not server failures — surface the reason to the admin.
        if (error instanceof BackupSecondaryPathError) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, error.message);
        }
        throw error;
      }

      // Enabling an unusable directory must fail loudly now rather than when
      // the next backup silently loses its extra copy. A missing directory is
      // tolerated while disabled (the drive may simply not be mounted yet).
      if (next.enabled && next.path) {
        try {
          const root = await resolveSecondaryBackupRoot();
          if (root !== next.path) {
            // The configured path resolves somewhere else (a symlink to the
            // drive); that is fine, but the admin should know what was stored.
            request.log?.info({ configured: next.path, resolved: root }, 'secondary backup directory resolved');
          }
        } catch (error) {
          return apiError(
            reply,
            400,
            ErrorCodes.VALIDATION_ERROR,
            error instanceof Error && error.message ? error.message : 'Secondary backup directory is not available',
          );
        }
      }

      await createAuditLog(user.userId, {
        request,
        action: 'backup_secondary.settings.update',
        resource: 'system',
        details: { enabled: next.enabled, configured: Boolean(next.path) },
      });

      try {
        const wsGateway = (app as any).wsGateway;
        wsGateway?.pushToAdminSubscribers('system_settings_updated', { updatedBy: user.userId });
      } catch { /* ignore — WS push is best-effort */ }

      // Explicit JSON content type: this route echoes the saved settings back,
      // and the header pins the response to JSON so no browser can sniff it as
      // HTML (CodeQL js/reflected-xss).
      reply.header('content-type', 'application/json; charset=utf-8');
      return reply.send(serialize({ success: true, data: next }));
    }
  );

  // Theme settings: get
  app.get(
    '/theme-settings',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      // metadata stores OIDC client secrets. settings.read may read settings but
      // gets masked secrets (same contract as GET /oidc-config).
      if (!(checkPerm(request, 'settings.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings read permission required');
      }

      let settings = await prisma.themeSettings.findUnique({
        where: { id: 'default' },
      });

      if (!settings) {
        settings = await prisma.themeSettings.create({
          data: { id: 'default' },
        });
      }

      let data: typeof settings = settings;
      if (settings.metadata) {
        data = {
          ...settings,
          metadata: maskThemeMetadata(settings.metadata) as any,
        };
      }

      return reply.send(serialize({ success: true, data }));
    }
  );

  // Theme settings: update
  app.patch(
    '/theme-settings',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;
      if (!(checkPerm(request, 'settings.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings write permission required');
      }

      const {
        panelName,
        logoUrl,
        faviconUrl,
        defaultTheme,
        enabledThemes,
        cpuDisplayFormat,
        customCss,
        primaryColor,
        secondaryColor,
        accentColor,
        metadata,
      } = request.body as {
        panelName?: string;
        logoUrl?: string | null;
        faviconUrl?: string | null;
        defaultTheme?: string;
        enabledThemes?: string[];
        cpuDisplayFormat?: string;
        customCss?: string | null;
        primaryColor?: string;
        secondaryColor?: string;
        accentColor?: string;
        metadata?: any;
      };

      // Validation
      if (panelName !== undefined && panelName.trim().length < 1) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Panel name cannot be empty');
      }

      if (defaultTheme !== undefined && !['light', 'dark', 'system'].includes(defaultTheme)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid default theme');
      }

      // CPU display formats. Keep this list in step with the frontend's
      // CpuDisplayFormat union (utils/cpu.ts); an unknown value would render
      // every gauge as the fallback format without telling anyone.
      if (
        cpuDisplayFormat !== undefined &&
        !(CPU_DISPLAY_FORMATS as readonly string[]).includes(cpuDisplayFormat)
      ) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid CPU display format', {
          params: { supported: CPU_DISPLAY_FORMATS.join(', ') },
        });
      }

      if (enabledThemes !== undefined) {
        if (!Array.isArray(enabledThemes) || enabledThemes.length === 0) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'At least one theme must be enabled');
        }
        const validThemes = ['light', 'dark'];
        if (!enabledThemes.every((t) => validThemes.includes(t))) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid theme in enabledThemes');
        }
      }

      const colorRegex = /^#[0-9A-Fa-f]{6}$/;
      if (primaryColor !== undefined && !colorRegex.test(primaryColor)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid primary color format');
      }
      if (secondaryColor !== undefined && !colorRegex.test(secondaryColor)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid secondary color format');
      }
      if (accentColor !== undefined && !colorRegex.test(accentColor)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid accent color format');
      }

      if (customCss !== undefined && customCss !== null && customCss.length > 100000) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Custom CSS too large (max 100KB)', {
          params: { maxKb: 100 },
        });
      }

      const updateData: any = {};
      if (panelName !== undefined) updateData.panelName = panelName.trim();
      if (logoUrl !== undefined) updateData.logoUrl = logoUrl;
      if (faviconUrl !== undefined) updateData.faviconUrl = faviconUrl;
      if (defaultTheme !== undefined) updateData.defaultTheme = defaultTheme;
      if (enabledThemes !== undefined) updateData.enabledThemes = enabledThemes;
      if (cpuDisplayFormat !== undefined) updateData.cpuDisplayFormat = cpuDisplayFormat;
      if (customCss !== undefined) updateData.customCss = customCss;
      if (primaryColor !== undefined) updateData.primaryColor = primaryColor;
      if (secondaryColor !== undefined) updateData.secondaryColor = secondaryColor;
      if (accentColor !== undefined) updateData.accentColor = accentColor;
      if (metadata !== undefined) {
        const existingTheme = await prisma.themeSettings.findUnique({
          where: { id: 'default' },
          select: { metadata: true },
        });
        const existingMeta =
          existingTheme?.metadata && typeof existingTheme.metadata === 'object' && !Array.isArray(existingTheme.metadata)
            ? (existingTheme.metadata as Record<string, unknown>)
            : {};
        // Merge top-level keys: the theme page only sends themeColors, and a
        // wholesale replace would drop oidcProviders written by /oidc-config.
        const incomingMeta =
          metadata && typeof metadata === 'object' && !Array.isArray(metadata)
            ? { ...existingMeta, ...(metadata as Record<string, unknown>) }
            : metadata;
        updateData.metadata = mergeThemeMetadataOidcSecrets(
          incomingMeta,
          existingTheme?.metadata ?? null,
        );
      }

      const settings = await prisma.themeSettings.upsert({
        where: { id: 'default' },
        update: updateData,
        create: { id: 'default', ...updateData },
      });

      // The public theme payload is cached (L1+Redis) — evict it immediately.
      await invalidateConfig('theme_default').catch(() => {});

      await createAuditLog(user.userId, {
        request,
        action: 'theme_settings.update',
        resource: 'system',
        details: updateData.metadata
          ? { ...updateData, metadata: maskThemeMetadata(updateData.metadata) }
          : updateData,
      });

      try {
        const wsGateway = (app as any).wsGateway;
        wsGateway?.pushToAdminSubscribers('theme_settings_updated', { updatedBy: user.userId });
      } catch { /* ignore — WS push is best-effort */ }

      return reply.send(serialize({
        success: true,
        data: settings.metadata
          ? { ...settings, metadata: maskThemeMetadata(settings.metadata) }
          : settings,
      }));
    }
  );

  // ── Auth Lockouts ────────────────────────────────────────────────────────────
  // List auth lockouts
  app.get(
    '/auth-lockouts',
    { preHandler: authenticate, schema: { summary: 'List auth lockouts', description: 'List failed-login lockouts with page/limit pagination.', tags: ['Admin'], querystring: { type: 'object', properties: { page: { type: 'integer', minimum: 1, maximum: 100000, default: 1 }, limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 }, search: { type: 'string' } } }, response: { 200: { type: 'object', additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(checkPerm(request, 'settings.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings read permission required');
      }

      const {
        page = 1,
        limit = 20,
        search,
      } = request.query as {
        page?: number;
        limit?: number;
        search?: string;
      };

      const pagination = parsePagination(page, limit, 20);
      const { skip } = pagination;
      const where: Prisma.AuthLockoutWhereInput = {};

      if (search) {
        where.OR = [
          { email: { contains: search, mode: 'insensitive' } },
          { ipAddress: { contains: search, mode: 'insensitive' } },
        ];
      }

      const [lockouts, total] = await Promise.all([
        prisma.authLockout.findMany({
          where,
          skip,
          take: pagination.limit,
          orderBy: { lastFailedAt: 'desc' },
        }),
        prisma.authLockout.count({ where }),
      ]);

      return reply.send({
        lockouts,
        pagination: {
          page: pagination.page,
          limit: pagination.limit,
          total,
          totalPages: Math.ceil(total / pagination.limit),
        },
      });
    }
  );

  // Delete a specific auth lockout
  app.delete(
    '/auth-lockouts/:lockoutId',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;
      if (!(checkPerm(request, 'settings.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings write permission required');
      }

      const { lockoutId } = request.params as { lockoutId: string };

      const lockout = await prisma.authLockout.findUnique({
        where: { id: lockoutId },
      });

      if (!lockout) {
        return apiError(reply, 404, ErrorCodes.ADMIN_LOCKOUT_NOT_FOUND, 'Lockout not found');
      }

      await prisma.authLockout.delete({
        where: { id: lockoutId },
      });

      await createAuditLog(user.userId, {
        request,
        action: 'auth_lockout.delete',
        resource: 'auth_lockout',
        resourceId: lockoutId,
        details: { email: lockout.email, ipAddress: lockout.ipAddress },
      });

      try {
        const wsGateway = (app as any).wsGateway;
        wsGateway?.pushToAdminSubscribers('auth_lockout_cleared', { lockoutId });
      } catch { /* ignore — WS push is best-effort */ }

      return reply.send({ success: true });
    }
  );

  // ── OIDC Provider Configuration ─────────────────────────────────────
  app.get(
    '/oidc-config',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!checkPerm(request, 'settings.read')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings read permission required');
      }

      const settings = await prisma.themeSettings.findUnique({ where: { id: 'default' } });
      const meta = (settings?.metadata as Record<string, any>) || {};
      const stored = (meta.oidcProviders as Record<string, { clientId?: string; clientSecret?: string; discoveryUrl?: string }>) || {};

      // Merge: env vars as defaults, DB overrides, mask secrets
      const result: Record<string, { clientId: string; clientSecret: string; discoveryUrl: string; source: string }> = {};
      for (const provider of ['whmcs', 'paymenter'] as const) {
        const envClientId = process.env[`${provider.toUpperCase()}_OIDC_CLIENT_ID`] || '';
        const envSecret = process.env[`${provider.toUpperCase()}_OIDC_CLIENT_SECRET`] || '';
        const envDiscovery = process.env[`${provider.toUpperCase()}_OIDC_DISCOVERY_URL`] || '';
        const db = stored[provider] || {};
        const clientId = db.clientId || envClientId;
        const clientSecret = db.clientSecret || envSecret;
        const discoveryUrl = db.discoveryUrl || envDiscovery;

        result[provider] = {
          clientId,
          clientSecret: clientSecret ? SECRET_MASK : '',
          discoveryUrl,
          source: db.clientId ? 'database' : (envClientId ? 'env' : 'none'),
        };
      }

      return reply.send(serialize({ success: true, data: result }));
    }
  );

  app.patch(
    '/oidc-config',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!checkPerm(request, 'settings.write')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings write permission required');
      }

      const { whmcs, paymenter } = request.body as {
        whmcs?: { clientId?: string; clientSecret?: string; discoveryUrl?: string };
        paymenter?: { clientId?: string; clientSecret?: string; discoveryUrl?: string };
      };

      const settings = await prisma.themeSettings.findUnique({ where: { id: 'default' } });
      const meta = { ...(settings?.metadata as Record<string, any> || {}) };
      meta.oidcProviders = { ...(meta.oidcProviders || {}) };

      // Validate and update each provider
      for (const [provider, config] of Object.entries({ whmcs, paymenter })) {
        if (!config) continue;
        const existing = (meta.oidcProviders[provider] as Record<string, string>) || {};

        if (config.clientId !== undefined) {
          if (config.clientId.trim().length === 0) {
            // Empty string = clear DB value, fall back to env
            delete existing.clientId;
          } else {
            existing.clientId = config.clientId.trim();
          }
        }

        if (config.clientSecret !== undefined) {
          if (config.clientSecret.trim().length === 0) {
            delete existing.clientSecret;
          } else if (!isMaskedSecretInput(config.clientSecret)) {
            const { isCredentialEncryptionConfigured } = await import('../../services/backup-credentials.js');
            if (!isCredentialEncryptionConfigured()) {
              return apiError(reply, 400, ErrorCodes.CREDENTIAL_ENCRYPTION_KEY_MISSING, 'OIDC client secrets cannot be stored: BACKUP_CREDENTIALS_ENCRYPTION_KEY is not configured');
            }
            // Only update if not masked; store encrypted at rest.
            existing.clientSecret = encryptAtRest(config.clientSecret.trim()) as string;
          }
          // If it is masked, user didn't change it — keep existing
        }

        if (config.discoveryUrl !== undefined) {
          if (config.discoveryUrl.trim().length === 0) {
            delete existing.discoveryUrl;
          } else {
            // Validate URL format
            if (!config.discoveryUrl.match(/^https?:\/\/[^\s]+$/)) {
              return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, `Invalid discovery URL for ${provider}`, {
                params: { provider },
              });
            }
            existing.discoveryUrl = config.discoveryUrl.trim();
          }
        }

        meta.oidcProviders[provider] = existing;
      }

      await prisma.themeSettings.upsert({
        where: { id: 'default' },
        update: { metadata: meta },
        create: { id: 'default', metadata: meta },
      });
      // Provider configuration feeds the public authProviders flags — evict.
      await invalidateConfig('theme_default').catch(() => {});

      // Bootstrap env vars for current process (decrypt DB secrets first).
      for (const [key, cfg] of Object.entries(meta.oidcProviders as Record<string, Record<string, string>>)) {
        const prefix = key.toUpperCase();
        if (cfg.clientId) process.env[`${prefix}_OIDC_CLIENT_ID`] = cfg.clientId;
        const plainSecret = decryptAtRest(cfg.clientSecret) as string | null | undefined;
        if (plainSecret) process.env[`${prefix}_OIDC_CLIENT_SECRET`] = plainSecret;
        if (cfg.discoveryUrl) process.env[`${prefix}_OIDC_DISCOVERY_URL`] = cfg.discoveryUrl;
      }

      await createAuditLog(request.user.userId, {
        request,
        action: 'oidc_config.update',
        resource: 'oidc_config',
        details: { providers: Object.keys(meta.oidcProviders) },
      });

      try {
        const wsGateway = (app as any).wsGateway;
        wsGateway?.pushToAdminSubscribers('oidc_settings_updated', { updatedBy: request.user.userId });
      } catch { /* ignore — WS push is best-effort */ }

      return reply.send(serialize({ success: true, message: 'OIDC configuration updated. Restart required for changes to take full effect.' }));
    }
  );

  // File tunnel upload size limit (available to all authenticated users)
  app.get(
    '/settings/file-tunnel-upload-limit',
    { preHandler: authenticate, config: { keyScopeExemptReason: 'operational constant (upload size ceiling) for the file-manager UI; non-sensitive, any authenticated user' }},
    async (_request: FastifyRequest, reply: FastifyReply) => {
      const settings = await getSecuritySettings();
      return reply.send({
        success: true,
        data: { maxUploadMb: settings.fileTunnelMaxUploadMb },
      });
    },
  );
}
