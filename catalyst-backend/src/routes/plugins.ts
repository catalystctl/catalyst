import type { FastifyInstance, FastifyReply } from 'fastify';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { PluginLoader } from '../plugins/loader.js';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { z } from 'zod';
import { getWsGateway } from '../websocket/gateway.js';
import { isValidPluginName } from '../plugins/validator.js';
import { apiError } from '../lib/http-error.js';
import { ErrorCodes } from '../shared-types.js';
import { formatZodIssues } from '../lib/validation.js';
import { PluginMarketplaceService, browseMarketplaces, annotateMarketplaceEntries, PackagingError, listMarketplaceSources, addMarketplaceSource, setMarketplaceSourceEnabled, removeMarketplaceSource } from '../plugins/marketplace/service.js';
import { config } from '../config.js';
import {
  DISCLAIMER_VERSION,
  computeConsentState,
  diffGrants,
  normalizePermissionList,
  resolveCapabilitySummaries,
} from '../plugins/safety.js';
import { summarizeLicensing } from '../plugins/licensing.js';
import { summarizeExecutionTrust } from '../plugins/trust.js';
import { hasGrant } from '../lib/permissions.js';
import { flatPrincipalPermission } from '../lib/rbac/principal.js';
import { requestRbacPrincipal } from '../lib/rbac/request.js';

const EnablePluginSchema = z.object({
  enabled: z.boolean(),
  safety: z
    .object({
      disclaimerVersion: z.string(),
    })
    .optional(),
});

const UpdatePluginConfigSchema = z.object({
  config: z.record(z.string(), z.any()),
});

const UpdatePluginPermissionsSchema = z.object({
  granted: z.array(z.string()),
});

// Panel-plugin surfaces gate on settings.read / settings.write (design spec
// §3.1: "panel plugins"). The attached request Principal is authoritative when
// present (exact canonical match, intersected with the API-key ceiling, so
// targeted settings grants work); the flat-array hasGrant path is the
// legacy/test fallback and still admits '*' and admin.write for any concrete
// permission and admin.read for reads.
const ensureAdmin = (
  request: any,
  reply: FastifyReply,
  requiredPermission: 'settings.read' | 'settings.write' = 'settings.read',
) => {
  const principal = requestRbacPrincipal(request);
  const allowed = principal !== null
    ? flatPrincipalPermission(principal, requiredPermission)
    : hasGrant(request.user?.permissions ?? [], requiredPermission);
  if (!allowed) {
    reply.status(403).send({
      success: false,
      error: 'Admin access required',
      code: ErrorCodes.PERMISSION_DENIED,
    });
    return false;
  }
  return true;
};

/**
 * Pure admin predicate — unlike ensureAdmin it does NOT send a 403, so it is
 * safe to use inside expressions where the response body is still being built
 * (read endpoints that degrade gracefully for non-admin callers).
 */
const isAdminCaller = (
  request: any,
  requiredPermission: 'settings.read' | 'settings.write' = 'settings.read',
) => {
  const principal = requestRbacPrincipal(request);
  return principal !== null
    ? flatPrincipalPermission(principal, requiredPermission)
    : hasGrant(request.user?.permissions ?? [], requiredPermission);
};

/**
 * Mask substituted for a stored password-typed plugin config value when the
 * caller may read plugin config but not write it (GHSA-35wg-f6pg-pwwh). It is
 * the same "********" mask the panel already uses for backup and SMTP
 * credentials (routes/servers/admin-ops.ts), so a settings form shows "a secret
 * is stored" without ever holding the value, and PUT /api/plugins/:name/config
 * reads the mask back as "keep the stored value".
 */
const PLUGIN_SECRET_MASK = '********';

/** Whether a config entry holds a stored value (used to report masked state). */
function hasStoredValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  return true;
}

/**
 * SECURITY: strip runtime config VALUES of password-typed fields from plugin
 * manifests before returning them to callers that may not write plugin config.
 * After loader rehydration `manifest.config` maps field keys to plain runtime
 * values (e.g. `ghToken: "ghp_…"`), so password-typed entries (egg-explorer's
 * ghToken) would otherwise leak live secrets. The schema (originalConfig)
 * declares which keys are password-typed; keys absent from the schema are also
 * dropped (fail closed) since their sensitivity is unknown.
 *
 * Password-typed keys are NOT dropped outright: each is reported as the mask
 * when a value is stored and as `null` when it is not, so an admin with only
 * `settings.read` can still see that a token is set (GHSA-35wg-f6pg-pwwh). The
 * mask never carries any part of the secret.
 */
function redactPluginConfigForNonAdmin(
  config: unknown,
  configSchema: unknown,
): Record<string, unknown> {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return {};
  }
  const passwordKeys = new Set<string>();
  let schemaIsObject = false;
  if (configSchema && typeof configSchema === 'object' && !Array.isArray(configSchema)) {
    schemaIsObject = true;
    for (const [key, field] of Object.entries(configSchema)) {
      if (
        field &&
        typeof field === 'object' &&
        (field as Record<string, unknown>).type === 'password'
      ) {
        passwordKeys.add(key);
      }
    }
  }
  if (!schemaIsObject) {
    // No schema available → sensitivity of every value is unknown. Fail closed.
    return {};
  }
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config as Record<string, unknown>)) {
    if (passwordKeys.has(key)) {
      // Configured or not — never the value itself.
      safe[key] = hasStoredValue(value) ? PLUGIN_SECRET_MASK : null;
      continue;
    }
    // Not declared in the schema → unknown sensitivity, fail closed.
    if (!(key in (configSchema as Record<string, unknown>))) {
      continue;
    }
    safe[key] = value;
  }
  // A declared password field the runtime config does not carry at all is
  // "not set" too — report it so the settings form can say so.
  for (const key of passwordKeys) {
    if (!(key in safe)) safe[key] = null;
  }
  return safe;
}

/**
 * True when the plugin declares `key` as a password-typed config field, i.e. a
 * field whose value is write-only for callers that cannot write plugin config.
 * Reads the immutable schema snapshot (`context.originalConfig`), never the
 * rehydrated runtime values.
 */
function isPasswordConfigKey(plugin: { context?: { originalConfig?: unknown } }, key: string): boolean {
  const schema = plugin.context?.originalConfig;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return false;
  const field = (schema as Record<string, unknown>)[key];
  return (
    !!field &&
    typeof field === 'object' &&
    !Array.isArray(field) &&
    (field as Record<string, unknown>).type === 'password'
  );
}

/**
 * Config schema projection for a caller that may read plugin config but not
 * write it (`settings.read`).
 *
 * Deliberate decision (GHSA-35wg-f6pg-pwwh): the schema is plugin.json metadata
 * — field names, types, options, descriptions and defaults — and carries no
 * stored secret, so a read-only admin may receive it. Without it the settings
 * form cannot render the plugin's fields at all, which is worse for operators
 * than the disclosure of a field name. Password-typed `default` values are
 * still dropped: the loader persists plugin.json defaults as the initial stored
 * value on first load, so such a default can BE the live secret. Everything
 * else is passed through unchanged. Callers below `settings.read` never reach this
 * function — they get no schema at all.
 */
function readOnlyPluginConfigSchema(schema: unknown): Record<string, unknown> | undefined {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return undefined;
  }
  const projected: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(schema as Record<string, unknown>)) {
    if (
      field &&
      typeof field === 'object' &&
      !Array.isArray(field) &&
      (field as Record<string, unknown>).type === 'password'
    ) {
      const { default: _ignoredDefault, ...metadata } = field as Record<string, unknown>;
      projected[key] = metadata;
      continue;
    }
    projected[key] = field;
  }
  return projected;
}

/** Safety-relevant columns from the Plugin table. */
const SAFETY_SELECT = {
  safetyAcceptedAt: true,
  safetyAcceptedBy: true,
  safetyDisclaimerVersion: true,
  safetyAcceptedPluginVersion: true,
  safetyAcceptedPermissions: true,
  grantedPermissions: true,
} as const;

type PluginSafetyRow = {
  safetyAcceptedAt: Date | null;
  safetyAcceptedBy: string | null;
  safetyDisclaimerVersion: string | null;
  safetyAcceptedPluginVersion: string | null;
  safetyAcceptedPermissions: unknown;
  grantedPermissions: unknown;
};

/** Fire-and-forget audit trail entry for admin plugin actions. */
async function writeAudit(
  prisma: PrismaClient,
  action: string,
  pluginName: string,
  details: Record<string, unknown>,
  userId?: string,
): Promise<void> {
  try {
    await prisma.pluginActionAudit.create({
      data: {
        pluginName,
        action,
        details: details as any,
        userId: userId ?? null,
        success: true,
      },
    });
  } catch {
    // Audit logging must never fail the request
  }
}

/**
 * Permission/consent summary shared by list and detail endpoints. All consent
 * conclusions are computed server-side so the UI cannot bypass them.
 */
function buildConsentSummary(plugin: any, row: PluginSafetyRow | null) {
  const declaredPermissions = normalizePermissionList(plugin.manifest.permissions ?? []);
  const storedGrants = Array.isArray(row?.grantedPermissions)
    ? normalizePermissionList(row.grantedPermissions as unknown[])
    : null;
  const effectiveGrants = storedGrants ?? [...declaredPermissions];
  const { granted, revoked } = diffGrants(declaredPermissions, effectiveGrants);

  const state = computeConsentState({
    hasAcceptance: !!row?.safetyAcceptedAt,
    acceptedDisclaimerVersion: row?.safetyDisclaimerVersion ?? null,
    acceptedPluginVersion: row?.safetyAcceptedPluginVersion ?? null,
    acceptedPermissions: Array.isArray(row?.safetyAcceptedPermissions)
      ? normalizePermissionList(row.safetyAcceptedPermissions as unknown[])
      : null,
    manifestPermissions: declaredPermissions,
    manifestVersion: plugin.manifest.version,
  });

  // Reviewer-facing capability copy: builtin scopes come pre-described;
  // plugin-provided descriptions (validated against declared at discovery)
  // cover custom scopes.
  const manifestDescriptions = plugin.manifest.permissionDescriptions ?? {};
  const permissionDescriptions = Object.fromEntries(
    Object.entries(manifestDescriptions).filter(([key]) => declaredPermissions.includes(key)),
  ) as Record<string, string>;

  return {
    // Permissions
    declaredPermissions,
    grantedPermissions: granted,
    revokedPermissions: revoked,
    /** Fully-resolved reviewer copy for each declared scope. */
    permissionSummaries: resolveCapabilitySummaries(declaredPermissions, permissionDescriptions),
    permissionDescriptions,
    /**
     * Declared licensing / phone-home disclosure, or null for the common case
     * of a plugin with no `licensing` block. Shown verbatim in the consent
     * dialog so an admin knows before enabling where the plugin will connect.
     */
    licensing: summarizeLicensing(plugin.manifest.licensing),
    /**
     * Where this plugin's code runs. A plugin that ships `backend.entry` is
     * imported into the panel process and inherits the database connection and
     * authentication secrets, so the capability grants reviewed alongside this
     * summary cannot constrain it. Derived from the manifest by the loader's
     * own rule, never from an admin- or plugin-supplied flag.
     */
    execution: summarizeExecutionTrust(plugin.manifest),
    // Consent
    consentRequired: state.consentRequired,
    consentReason: state.reason ?? null,
    disclaimerVersion: DISCLAIMER_VERSION,
    safetyAcceptedAt: row?.safetyAcceptedAt ?? null,
    legacyAcceptance: !!row?.safetyAcceptedAt && !row?.safetyAcceptedBy,
  };
}

/**
 * Plugin management routes
 */
export async function pluginRoutes(app: FastifyInstance, pluginLoader: PluginLoader, prisma: PrismaClient) {
  // ── Marketplace plumbing ────────────────────────────────────────────────
  const marketplaceService = new PluginMarketplaceService(
    pluginLoader.getPluginsDir(),
    prisma,
    app.log,
    (name) => pluginLoader.discoverSingle(name),
    { allowLocalDownloads: config.plugin.marketplaceAllowLocal },
  );
  /**
   * GET /api/plugins/marketplace
   * Browse configured marketplace indexes together (official index first
   * unless PLUGIN_MARKETPLACE_DISABLE_OFFICIAL is set, plus comma-separated
   * PLUGIN_MARKETPLACE_URLS and panel-added sources). Cached per source for
   * 5 minutes.
   */
  app.get(
    '/api/plugins/marketplace',
    {
      schema: { summary: 'Browse plugin marketplaces', tags: ['Plugins'], querystring: { type: 'object', properties: { forceRefresh: { type: 'string', enum: ['true', 'false'] } } }, response: { 200: { type: 'object', additionalProperties: true }, 403: { type: 'object', additionalProperties: true } } },
      onRequest: [app.authenticate],
    },
    async (request, reply) => {
      const isAdmin = ensureAdmin(request, reply, 'settings.read');
      if (!isAdmin) return reply;
      const { forceRefresh } = request.query as { forceRefresh?: string };
      const result = await browseMarketplaces(app.log, { forceRefresh: forceRefresh === 'true', prisma });
      const installedVersions = new Map(
        pluginLoader.getRegistry().getAll().map((p) => [p.manifest.name, p.manifest.version]),
      );
      return {
        success: true,
        data: {
          sources: result.sources,
          entries: annotateMarketplaceEntries(result.entries, installedVersions),
        },
      };
    },
  );

  /**
   * GET /api/plugins/marketplace/sources
   * List every marketplace source: official + env (read-only) plus sources
   * added from the panel (editable). Powers the in-panel source manager.
   */
  app.get(
    '/api/plugins/marketplace/sources',
    {
      schema: { summary: 'List plugin marketplace sources', tags: ['Plugins'], response: { 200: { type: 'object', additionalProperties: true }, 403: { type: 'object', additionalProperties: true } } },
      onRequest: [app.authenticate],
    },
    async (request, reply) => {
      const isAdmin = ensureAdmin(request, reply, 'settings.read');
      if (!isAdmin) return reply;
      const sources = await listMarketplaceSources(prisma);
      return { success: true, data: sources };
    },
  );

  const AddMarketplaceSourceSchema = z.object({
    url: z.string().min(1).max(2048),
    label: z.string().max(100).optional(),
  });

  /**
   * POST /api/plugins/marketplace/sources
   * Add a marketplace index from the panel — no env edit or restart needed.
   */
  app.post(
    '/api/plugins/marketplace/sources',
    {
      schema: { summary: 'Add a plugin marketplace source', tags: ['Plugins'], body: {}, response: { 200: { type: 'object', additionalProperties: true }, 400: { type: 'object', additionalProperties: true }, 403: { type: 'object', additionalProperties: true }, 409: { type: 'object', additionalProperties: true } } },
      onRequest: [app.authenticate],
    },
    async (request, reply) => {
      const isAdmin = ensureAdmin(request, reply, 'settings.write');
      if (!isAdmin) return reply;
      const userId: string | undefined = request.user?.userId;
      const parsed = AddMarketplaceSourceSchema.safeParse(request.body);
      if (!parsed.success) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid request body', {
          details: formatZodIssues(parsed.error.issues),
        });
      }
      const body = parsed.data;
      try {
        const created = await addMarketplaceSource(prisma, body.url, body.label ?? null, userId ?? null);
        await writeAudit(prisma, 'marketplace.source.added', 'marketplace', { url: created.url, label: created.label }, userId);
        try {
          getWsGateway()?.pushToAdminSubscribers('plugin_updated', {
            type: 'plugin_updated',
            name: created.label || created.url,
            action: 'marketplace_source_added',
            sourceId: created.id,
            updatedBy: userId,
            timestamp: new Date().toISOString(),
          });
        } catch { /* ignore — WS push is best-effort */ }
        return { success: true, data: created };
      } catch (error: any) {
        if (error?.message === 'That marketplace is already configured') {
          return reply.status(409).send({ success: false, error: error.message, code: ErrorCodes.PLUGIN_MARKETPLACE_ALREADY_CONFIGURED });
        }
        return reply.status(400).send({ success: false, error: error.message, code: ErrorCodes.PLUGIN_MARKETPLACE_SOURCE_INVALID });
      }
    },
  );

  const UpdateMarketplaceSourceSchema = z.object({
    enabled: z.boolean(),
  });

  /**
   * PATCH /api/plugins/marketplace/sources/:id
   * Enable or disable a panel-added source.
   */
  app.patch(
    '/api/plugins/marketplace/sources/:id',
    {
      schema: { summary: 'Enable or disable a plugin marketplace source', tags: ['Plugins'], params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }, body: {}, response: { 200: { type: 'object', additionalProperties: true }, 400: { type: 'object', additionalProperties: true }, 403: { type: 'object', additionalProperties: true }, 404: { type: 'object', additionalProperties: true } } },
      onRequest: [app.authenticate],
    },
    async (request, reply) => {
      const isAdmin = ensureAdmin(request, reply, 'settings.write');
      if (!isAdmin) return reply;
      const userId: string | undefined = request.user?.userId;
      const { id } = request.params as { id: string };
      const parsed = UpdateMarketplaceSourceSchema.safeParse(request.body);
      if (!parsed.success) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid request body', {
          details: formatZodIssues(parsed.error.issues),
        });
      }
      const body = parsed.data;
      try {
        const updated = await setMarketplaceSourceEnabled(prisma, id, body.enabled);
        await writeAudit(prisma, 'marketplace.source.updated', 'marketplace', { url: updated.url, enabled: body.enabled }, userId);
        try {
          getWsGateway()?.pushToAdminSubscribers('plugin_updated', {
            type: 'plugin_updated',
            name: updated.label || updated.url,
            action: 'marketplace_source_updated',
            sourceId: updated.id,
            enabled: body.enabled,
            updatedBy: userId,
            timestamp: new Date().toISOString(),
          });
        } catch { /* ignore — WS push is best-effort */ }
        return { success: true, data: updated };
      } catch {
        return reply.status(404).send({ success: false, error: 'Marketplace source not found', code: ErrorCodes.PLUGIN_MARKETPLACE_SOURCE_NOT_FOUND });
      }
    },
  );

  /**
   * DELETE /api/plugins/marketplace/sources/:id
   * Remove a panel-added source. Official and env sources are read-only.
   */
  app.delete(
    '/api/plugins/marketplace/sources/:id',
    {
      onRequest: [app.authenticate],
    },
    async (request, reply) => {
      const isAdmin = ensureAdmin(request, reply, 'settings.write');
      if (!isAdmin) return reply;
      const userId: string | undefined = request.user?.userId;
      const { id } = request.params as { id: string };
      if (id === 'official' || id.startsWith('env:')) {
        return reply.status(400).send({ success: false, error: 'That marketplace source is managed outside the panel', code: ErrorCodes.PLUGIN_MARKETPLACE_SOURCE_MANAGED });
      }
      try {
        const removed = await removeMarketplaceSource(prisma, id);
        await writeAudit(prisma, 'marketplace.source.removed', 'marketplace', { url: removed.url }, userId);
        try {
          getWsGateway()?.pushToAdminSubscribers('plugin_updated', {
            type: 'plugin_updated',
            name: removed.label || removed.url,
            action: 'marketplace_source_removed',
            sourceId: removed.id,
            updatedBy: userId,
            timestamp: new Date().toISOString(),
          });
        } catch { /* ignore — WS push is best-effort */ }
        return { success: true, data: { id } };
      } catch {
        return reply.status(404).send({ success: false, error: 'Marketplace source not found', code: ErrorCodes.PLUGIN_MARKETPLACE_SOURCE_NOT_FOUND });
      }
    },
  );

  const InstallPluginSchema = z.object({
    url: z.string().url(),
    // Required: an unverified package is refused. The digest must match the
    // marketplace-pinned sha256 before the downloaded bytes are accepted.
    sha256: z.string().regex(/^[0-9a-fA-F]{64}$/),
  });

  /**
   * POST /api/plugins/install
   * Download, verify and stage a plugin package (.catpkg.zip). The request
   * MUST pin a 64-hex sha256 checksum — an unverified package is refused and
   * the download is aborted on any redirect so a first-hop host cannot
   * re-point the fetch at a private/metadata address. The code lands inert:
   * it cannot execute until an admin accepts the safety disclaimer and
   * enables it via the normal gate.
   */
  app.post(
    '/api/plugins/install',
    {
      onRequest: [app.authenticate],
    },
    async (request, reply) => {
      const isAdmin = ensureAdmin(request, reply, 'settings.write');
      if (!isAdmin) return reply;
      const userId: string | undefined = request.user?.userId;
      const parsed = InstallPluginSchema.safeParse(request.body);
      if (!parsed.success) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid request body', {
          details: formatZodIssues(parsed.error.issues),
        });
      }
      const body = parsed.data;

      try {
        const result = await marketplaceService.installFromUrl(body.url, body.sha256);

        await writeAudit(prisma, result.upgraded ? 'plugin.upgraded' : 'plugin.installed', result.name, {
          url: body.url,
          version: result.version,
          sha256: result.sha256,
          // Declared phone-home destination, so a licensed install is
          // traceable. Key material is never present here or anywhere in the
          // audit trail.
          ...(result.licensing
            ? { licensing: { encrypted: result.licensing.encrypted, licenseServerHost: result.licensing.licenseServerHost } }
            : {}),
          // What the admin is about to enable: backend code is imported into the
          // panel process and cannot be constrained by its capability grants.
          execution: {
            executionModel: result.execution.executionModel,
            fullProcessTrust: result.execution.fullProcessTrust,
          },
        }, userId);

        try {
          const wsGateway = getWsGateway();
          wsGateway?.pushToAdminSubscribers('plugin_updated', {
            name: result.name,
            action: result.upgraded ? 'upgraded' : 'installed',
            version: result.version,
          });
        } catch { /* ignore — WS push is best-effort */ }

        return {
          success: true,
          message: result.execution.executionModel === 'in-process'
            ? `Plugin ${result.name}@${result.version} ${result.upgraded ? 'upgraded' : 'installed'}. It ships backend code that runs inside the panel process with full trust; accept the safety disclaimer to enable it.`
            : result.execution.executionModel === 'worker'
              ? `Plugin ${result.name}@${result.version} ${result.upgraded ? 'upgraded' : 'installed'}. It ships backend code that runs in a worker thread on the panel host without the panel's JavaScript environment, but with native file, network and process access — host secrets remain readable via /proc; accept the safety disclaimer to enable it.`
              : `Plugin ${result.name}@${result.version} ${result.upgraded ? 'upgraded' : 'installed'} (frontend only — no server-side code). Accept the safety disclaimer to enable it.`,
          data: result,
        };
      } catch (error: any) {
        if (error instanceof PackagingError) {
          return reply.status(400).send({ success: false, code: error.code, error: error.message });
        }
        return reply.status(400).send({ success: false, error: error.message, code: ErrorCodes.PLUGIN_INSTALL_FAILED });
      }
    },
  );

  const UninstallPluginSchema = z.object({
    purgeData: z.boolean().optional(),
  });

  /**
   * POST /api/plugins/:name/uninstall
   * Disable (if needed), remove the plugin directory and drop it from the
   * registry. `purgeData` also deletes persisted storage + the Plugin row.
   */
  app.post(
    '/api/plugins/:name/uninstall',
    {
      onRequest: [app.authenticate],
    },
    async (request, reply) => {
      const isAdmin = ensureAdmin(request, reply, 'settings.write');
      if (!isAdmin) return reply;
      const userId: string | undefined = request.user?.userId;
      const { name } = request.params as { name: string };
      if (!isValidPluginName(name)) {
        return reply.status(400).send({ success: false, error: 'Invalid plugin name', code: ErrorCodes.PLUGIN_INVALID_NAME });
      }
      // Never allow uninstalling a directory outside pluginsDir canon
      const pluginsRoot = path.resolve(pluginLoader.getPluginsDir());
      const targetDir = path.join(pluginsRoot, name);
      if (path.dirname(targetDir) !== pluginsRoot || targetDir === pluginsRoot) {
        return reply.status(400).send({ success: false, error: 'Invalid plugin name', code: ErrorCodes.PLUGIN_INVALID_NAME });
      }
      const parsed = UninstallPluginSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid request body', {
          details: formatZodIssues(parsed.error.issues),
        });
      }
      const body = parsed.data;

      try {
        const loaded = pluginLoader.getRegistry().get(name);
        if (loaded?.status === 'enabled') {
          await pluginLoader.disablePlugin(name);
        }
        try {
          await marketplaceService.uninstall(name, { purgeData: body.purgeData });
        } catch (uninstallError: any) {
          // A registry-only copy (on-disk dir already gone) still needs to be
          // dropped from memory so reinstalls start clean.
          if (uninstallError instanceof PackagingError && uninstallError.code === 'NOT_FOUND' && loaded) {
            await pluginLoader.unloadPlugin(name).catch(() => {});
            await writeAudit(prisma, 'plugin.uninstalled', name, { purgeData: !!body.purgeData }, userId);
            return { success: true, message: `Plugin ${name} uninstalled` };
          }
          throw uninstallError;
        }
        try {
          await pluginLoader.unloadPlugin(name);
        } catch { /* not loaded — fine */ }

        await writeAudit(prisma, 'plugin.uninstalled', name, { purgeData: !!body.purgeData }, userId);
        try {
          const wsGateway = getWsGateway();
          wsGateway?.pushToAdminSubscribers('plugin_updated', { name, action: 'uninstalled' });
        } catch { /* ignore */ }

        return { success: true, message: `Plugin ${name} uninstalled` };
      } catch (error: any) {
        if (error instanceof PackagingError && error.code === 'NOT_FOUND') {
          return reply.status(404).send({ success: false, error: error.message, code: ErrorCodes.PLUGIN_NOT_FOUND });
        }
        return reply.status(400).send({ success: false, error: error.message, code: ErrorCodes.PLUGIN_UNINSTALL_FAILED });
      }
    },
  );

  /**
   * GET /plugins-assets/:name/:filename
   * Serves runtime frontend bundles for INSTALLED plugins
   * (`frontend/frontend.mjs` convention). Authenticated like every other
   * plugin surface; strictly single-segment names with an extension allowlist.
   */
  const ASSET_EXTENSIONS = new Set(['.mjs', '.js', '.css', '.map', '.svg', '.png', '.woff2']);
  const CONTENT_TYPES: Record<string, string> = {
    '.mjs': 'text/javascript',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.map': 'application/json',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.woff2': 'font/woff2',
  };

  app.get(
    '/plugins-assets/:name/:filename',
    {
      onRequest: [app.authenticate],
    },
    async (request, reply) => {
      const { name, filename } = request.params as { name: string; filename: string };
      if (!isValidPluginName(name)) {
        return reply.status(404).send({ success: false, code: ErrorCodes.NOT_FOUND });
      }
      const ext = path.extname(filename).toLowerCase();
      if (
        !ASSET_EXTENSIONS.has(ext) ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(filename)
      ) {
        return reply.status(404).send({ success: false, code: ErrorCodes.NOT_FOUND });
      }

      const admin = isAdminCaller(request, 'settings.read');
      // Sourcemaps embed the plugin's original source — settings.read-tier.
      if (ext === '.map' && !admin) {
        return reply.status(403).send({
          success: false,
          error: 'Admin access required',
          code: ErrorCodes.PERMISSION_DENIED,
        });
      }
      // Bundles are the plugin's browser UI and ship to every signed-in user,
      // because a plugin may target them (see GET /api/plugins). Non-admins
      // reach only the frontend of an enabled plugin.
      if (!admin) {
        const entry = pluginLoader.getRegistry().get(name);
        if (!entry || entry.status !== 'enabled' || !entry.manifest.frontend) {
          return reply.status(404).send({ success: false, code: ErrorCodes.NOT_FOUND });
        }
      }

      const pluginsRoot = path.resolve(pluginLoader.getPluginsDir());
      const candidate = path.join(pluginsRoot, name, 'frontend', filename);
      if (path.dirname(candidate) !== path.join(pluginsRoot, name, 'frontend')) {
        return reply.status(404).send({ success: false, code: ErrorCodes.NOT_FOUND });
      }

      let stat;
      try {
        stat = await fsp.stat(candidate);
        if (!stat.isFile()) throw new Error('not a file');
      } catch {
        return reply.status(404).send({ success: false, code: ErrorCodes.NOT_FOUND });
      }

      const stream = fs.createReadStream(candidate);
      return reply
        .header('content-type', CONTENT_TYPES[ext])
        .header('content-length', stat.size)
        .header('cache-control', 'no-cache')
        .send(stream);
    },
  );

  /**
   * GET /api/plugins
   * List all plugins with permission/consent state.
   *
   * Admins get the full inventory (capabilities, consent state, licensing).
   * Every other signed-in user gets a reduced, frontend-only list so the panel
   * can bootstrap the plugin store for them: a plugin decides who sees its
   * tabs, pages and slot components through `requiredPermissions`, which the
   * panel cannot evaluate if it never learns the plugin exists. The reduced
   * shape carries no consent, licensing, capability or config data, and lists
   * only enabled plugins that ship a frontend — a disabled or backend-only
   * plugin has nothing to render and is not disclosed.
   */
  app.get(
    '/api/plugins',
    {
      onRequest: [app.authenticate],
    },
    async (request, reply) => {
      const registry = pluginLoader.getRegistry();
      const plugins = registry.getAll();

      if (!isAdminCaller(request, 'settings.read')) {
        const renderable = plugins.filter(
          (p) => p.status === 'enabled' && Boolean(p.manifest.frontend),
        );
        return {
          success: true,
          data: renderable.map((p) => ({
            name: p.manifest.name,
            version: p.manifest.version,
            displayName: p.manifest.displayName,
            description: p.manifest.description,
            author: p.manifest.author,
            status: p.status,
            enabled: true,
            hasBackend: Boolean(p.manifest.backend),
            hasFrontend: true,
          })),
        };
      }

      const rows = await prisma.plugin.findMany({ select: { name: true, ...SAFETY_SELECT } });
      const rowsByName = new Map(rows.map((r) => [r.name, r]));

      const pluginList = plugins.map((p) => {
        const summary = buildConsentSummary(p, rowsByName.get(p.manifest.name) ?? null);
        return {
          name: p.manifest.name,
          version: p.manifest.version,
          displayName: p.manifest.displayName,
          description: p.manifest.description,
          author: p.manifest.author,
          status: p.status,
          enabled: p.status === 'enabled',
          loadedAt: p.loadedAt,
          enabledAt: p.enabledAt,
          error: p.error?.message,
          hasBackend: !!p.manifest.backend,
          hasFrontend: !!p.manifest.frontend,
          dependencies: p.manifest.dependencies,
          capabilityCounts: {
            routes: p.routes.length,
            tasks: p.tasks.size,
            wsHandlers: p.wsHandlers.size,
            events: p.manifest.events ? Object.keys(p.manifest.events).length : 0,
          },
          ...summary,
        };
      });

      return {
        success: true,
        data: pluginList,
      };
    },
  );

  /**
   * GET /api/plugins/:name
   * Get plugin details including capabilities and permission/consent state
   */
  app.get(
    '/api/plugins/:name',
    {
      onRequest: [app.authenticate],
    },
    async (request, reply) => {
      // Plugin detail (capabilities, consent, licensing) is settings.read-tier
      // (TARGET-VOCABULARY §2.1).
      if (!ensureAdmin(request, reply, 'settings.read')) return reply;
      const { name } = request.params as { name: string };
      const registry = pluginLoader.getRegistry();
      const plugin = registry.get(name);

      if (!plugin) {
        return reply.status(404).send({
          success: false,
          error: 'Plugin not found',
          code: ErrorCodes.PLUGIN_NOT_FOUND,
        });
      }

      const row = await prisma.plugin.findUnique({ where: { name }, select: SAFETY_SELECT });

      // GHSA-35wg-f6pg-pwwh: `settings.read` is the read-only delegated tier and
      // must not receive reusable credentials. Only a caller holding
      // `settings.write` (or `*`) gets the fully merged runtime config.
      const canWriteConfig = isAdminCaller(request, 'settings.write');
      const canReadConfig = isAdminCaller(request, 'settings.read');

      return {
        success: true,
        data: {
          name: plugin.manifest.name,
          version: plugin.manifest.version,
          displayName: plugin.manifest.displayName,
          description: plugin.manifest.description,
          author: plugin.manifest.author,
          catalystVersion: plugin.manifest.catalystVersion,
          status: plugin.status,
          enabled: plugin.status === 'enabled',
          loadedAt: plugin.loadedAt,
          enabledAt: plugin.enabledAt,
          error: plugin.error?.message,
          hasBackend: !!plugin.manifest.backend,
          hasFrontend: !!plugin.manifest.frontend,
          // SECURITY: password-typed config values (live secrets after loader
          // rehydration) are only revealed to config writers. A read-only
          // admin gets the mask instead and still sees that a secret is set.
          config: canWriteConfig
            ? plugin.manifest.config
            : redactPluginConfigForNonAdmin(
                plugin.manifest.config,
                plugin.context.originalConfig,
              ),
          // The schema is plugin.json metadata, not secret material, so a
          // read-only admin receives it (minus password defaults) — see
          // readOnlyPluginConfigSchema. Writers get it byte-identically.
          configSchema: canWriteConfig
            ? plugin.context.originalConfig
            : canReadConfig
              ? readOnlyPluginConfigSchema(plugin.context.originalConfig)
              : undefined,
          capabilities: {
            routes: plugin.routes.map((r) => ({ method: r.method, url: r.url })),
            tasks: Array.from(plugin.tasks.values()).map((t) => ({ cron: t.cron })),
            wsHandlers: Array.from(plugin.wsHandlers.keys()),
            events: plugin.manifest.events,
            exposedApis: registry.getExposedApiNames(name),
          },
          dependencies: plugin.manifest.dependencies,
          ...buildConsentSummary(plugin, row),
        },
      };
    },
  );

  /**
   * POST /api/plugins/:name/enable
   * Enable or disable a plugin. Enabling requires an up-to-date acceptance of
   * the plugin safety disclaimer; clients send `safety.disclaimerVersion` to
   * record the acceptance alongside the enable request.
   */
  app.post(
    '/api/plugins/:name/enable',
    {
      onRequest: [app.authenticate],
    },
    async (request, reply) => {
      const isAdmin = ensureAdmin(request, reply, 'settings.write');
      if (!isAdmin) return reply;
      const userId: string | undefined = request.user?.userId;
      const { name } = request.params as { name: string };
      const parsed = EnablePluginSchema.safeParse(request.body);
      if (!parsed.success) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid request body', {
          details: formatZodIssues(parsed.error.issues),
        });
      }
      const body = parsed.data;

      try {
        if (body.enabled) {
          // ── Safety consent gate ────────────────────────────────────────
          const plugin = pluginLoader.getRegistry().get(name);
          if (!plugin || plugin.status === 'error') {
            throw new Error(plugin ? `Cannot enable plugin in error state` : 'Plugin not found');
          }
          const row = await prisma.plugin.findUnique({ where: { name }, select: SAFETY_SELECT });
          const summary = buildConsentSummary(plugin, row);
          if (summary.consentRequired && body.safety?.disclaimerVersion !== DISCLAIMER_VERSION) {
            return reply.status(409).send({
              success: false,
              code: 'SAFETY_CONSENT_REQUIRED',
              reason: summary.consentReason,
              error: 'Safety disclaimer must be accepted before enabling this plugin',
              requestedPermissions: summary.declaredPermissions,
              /** Reviewer-ready copy for the consent dialog. */
              requestedCapabilities: summary.permissionSummaries,
              /** Declared phone-home / licensing disclosure. */
              licensing: summary.licensing,
              /**
               * Where the code runs. `fullProcessTrust: true` means the
               * capabilities above cannot sandbox it (see plugins/trust.ts).
               */
              execution: summary.execution,
              disclaimerVersion: DISCLAIMER_VERSION,
              author: plugin.manifest.author,
              version: plugin.manifest.version,
            });
          }
          if (summary.consentRequired) {
            // Record who accepted what — prevents silent re-enables by others
            // claiming an earlier blanket acceptance.
            await prisma.plugin.update({
              where: { name },
              data: {
                safetyAcceptedAt: new Date(),
                safetyAcceptedBy: userId ?? null,
                safetyDisclaimerVersion: DISCLAIMER_VERSION,
                safetyAcceptedPluginVersion: plugin.manifest.version,
                safetyAcceptedPermissions: summary.declaredPermissions,
              },
            });
            await writeAudit(prisma, 'safety.accepted', name, {
              disclaimerVersion: DISCLAIMER_VERSION,
              pluginVersion: plugin.manifest.version,
              permissions: summary.declaredPermissions,
            }, userId);
          }

          await pluginLoader.enablePlugin(name);
        } else {
          await pluginLoader.disablePlugin(name);
        }

        // Report where the plugin's code runs so the enable flow can state the
        // trust it just granted — including the one-click re-enable path where
        // no consent dialog is shown.
        const enabledEntry = pluginLoader.getRegistry().get(name);
        const execution = enabledEntry ? summarizeExecutionTrust(enabledEntry.manifest) : null;

        try {
          const wsGateway = getWsGateway();
          wsGateway?.pushToAdminSubscribers('plugin_updated', { name, action: body.enabled ? 'enabled' : 'disabled' });
        } catch { /* ignore — WS push is best-effort */ }

        return {
          success: true,
          message: `Plugin ${body.enabled ? 'enabled' : 'disabled'} successfully`,
          enabled: body.enabled,
          execution,
        };
      } catch (error: any) {
        return reply.status(400).send({
          success: false,
          error: error.message,
          code: ErrorCodes.PLUGIN_ENABLE_FAILED,
        });
      }
    },
  );

  /**
   * POST /api/plugins/:name/reload
   * Reload a plugin (hot-reload)
   */
  app.post(
    '/api/plugins/:name/reload',
    {
      onRequest: [app.authenticate],
    },
    async (request, reply) => {
      const isAdmin = ensureAdmin(request, reply, 'settings.write');
      if (!isAdmin) return reply;
      const { name } = request.params as { name: string };
      if (!isValidPluginName(name)) {
        return reply.status(400).send({
          success: false,
          error: 'Invalid plugin name',
          code: ErrorCodes.PLUGIN_INVALID_NAME,
        });
      }

      try {
        await pluginLoader.reloadPlugin(name);

        try {
          const wsGateway = getWsGateway();
          wsGateway?.pushToAdminSubscribers('plugin_updated', { name, action: 'reloaded' });
        } catch { /* ignore — WS push is best-effort */ }

        return {
          success: true,
          message: 'Plugin reloaded successfully',
        };
      } catch (error: any) {
        return reply.status(400).send({
          success: false,
          error: error.message,
          code: ErrorCodes.PLUGIN_RELOAD_FAILED,
        });
      }
    },
  );

  /**
   * PUT /api/plugins/:name/permissions
   * Replace the admin-controlled effective grants for a plugin. Grants must be
   * a subset of the manifest's declared permissions. Revocations take effect
   * immediately for the plugin's data/RPC access; mounted routes, scheduled
   * tasks and event handlers remain until the plugin is disabled.
   */
  app.put(
    '/api/plugins/:name/permissions',
    {
      onRequest: [app.authenticate],
    },
    async (request, reply) => {
      const isAdmin = ensureAdmin(request, reply, 'settings.write');
      if (!isAdmin) return reply;
      const userId: string | undefined = request.user?.userId;
      const { name } = request.params as { name: string };
      if (!isValidPluginName(name)) {
        return reply.status(400).send({
          success: false,
          error: 'Invalid plugin name',
          code: ErrorCodes.PLUGIN_INVALID_NAME,
        });
      }

      const parsed = UpdatePluginPermissionsSchema.safeParse(request.body);
      if (!parsed.success) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid request body', {
          details: formatZodIssues(parsed.error.issues),
        });
      }
      const body = parsed.data;
      const plugin = pluginLoader.getRegistry().get(name);
      if (!plugin || plugin.status === 'error') {
        return reply.status(404).send({
          success: false,
          error: 'Plugin not found or in error state',
          code: ErrorCodes.PLUGIN_NOT_FOUND,
        });
      }

      const declared = normalizePermissionList(plugin.manifest.permissions ?? []);
      const grants = normalizePermissionList(body.granted);
      const invalid = grants.filter((g) => !declared.includes(g));
      if (invalid.length > 0) {
        return reply.status(400).send({
          success: false,
          error: `Grant list contains undeclared permissions: ${invalid.join(', ')}`,
          code: ErrorCodes.PLUGIN_UNDECLARED_PERMISSIONS,
          params: { permissions: invalid.join(', ') },
        });
      }

      const previous = new Set(pluginLoader.getEffectivePermissions(name));
      const added = grants.filter((g) => !previous.has(g));
      const removed = [...previous].filter((p) => !grants.includes(p));

      try {
        // Persist first (source of truth across restarts), then apply live.
        await prisma.plugin.update({
          where: { name },
          data: { grantedPermissions: grants },
        });
        pluginLoader.setEffectivePermissions(name, grants);

        if (added.length > 0 || removed.length > 0) {
          await writeAudit(prisma, 'permissions.updated', name, {
            granted: grants,
            added,
            removed,
          }, userId);
        }

        try {
          const wsGateway = getWsGateway();
          wsGateway?.pushToAdminSubscribers('plugin_updated', { name, action: 'permissions_updated' });
        } catch { /* ignore — WS push is best-effort */ }

        const { granted: grantedList, revoked } = diffGrants(declared, grants);
        return {
          success: true,
          message: 'Plugin permissions updated',
          data: {
            declaredPermissions: declared,
            grantedPermissions: grantedList,
            revokedPermissions: revoked,
          },
        };
      } catch (error: any) {
        return reply.status(400).send({
          success: false,
          error: error.message,
          code: ErrorCodes.PLUGIN_PERMISSIONS_UPDATE_FAILED,
        });
      }
    },
  );

  /**
   * PUT /api/plugins/:name/config
   * Update plugin configuration
   */
  app.put(
    '/api/plugins/:name/config',
    {
      onRequest: [app.authenticate],
    },
    async (request, reply) => {
      const isAdmin = ensureAdmin(request, reply, 'settings.write');
      if (!isAdmin) return reply;
      const { name } = request.params as { name: string };
      const parsed = UpdatePluginConfigSchema.safeParse(request.body);
      if (!parsed.success) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid request body', {
          details: formatZodIssues(parsed.error.issues),
        });
      }
      const body = parsed.data;

      const registry = pluginLoader.getRegistry();
      const plugin = registry.get(name);

      if (!plugin) {
        return reply.status(404).send({
          success: false,
          error: 'Plugin not found',
          code: ErrorCodes.PLUGIN_NOT_FOUND,
        });
      }

      try {
        // Write-only secrets (GHSA-35wg-f6pg-pwwh): a masked value means "keep
        // the stored secret". The mask can only come back to a caller that may
        // read the config, and re-sending it (or a settings form round-trip)
        // must never overwrite the real credential with '********'. Only
        // password-typed fields are affected — a non-password field legitimately
        // holding the mask literal is stored verbatim.
        const skippedMasked = new Set<string>();
        for (const [key, value] of Object.entries(body.config)) {
          if (value === PLUGIN_SECRET_MASK && isPasswordConfigKey(plugin, key)) {
            skippedMasked.add(key);
            continue;
          }
          await plugin.context.setConfig(key, value);
        }
        if (skippedMasked.size > 0) {
          request.log.info(
            { plugin: name, fields: [...skippedMasked] },
            'Plugin config save carried masked secrets — kept stored values',
          );
        }

        try {
          const wsGateway = getWsGateway();
          wsGateway?.pushToAdminSubscribers('plugin_updated', { name, action: 'config_updated' });
        } catch { /* ignore — WS push is best-effort */ }

        return {
          success: true,
          message: 'Plugin configuration updated',
        };
      } catch (error: any) {
        return reply.status(400).send({
          success: false,
          error: error.message,
          code: ErrorCodes.PLUGIN_CONFIG_UPDATE_FAILED,
        });
      }
    },
  );

  /**
   * GET /api/plugins/:name/frontend-manifest
   * Get plugin frontend manifest with real data from plugin.json
   */
  app.get(
    '/api/plugins/:name/frontend-manifest',
    {
      onRequest: [app.authenticate],
    },
    async (request, reply) => {
      // Frontend manifests are settings.read-tier (TARGET-VOCABULARY §2.1) —
      // the redaction below stays as defense-in-depth.
      if (!ensureAdmin(request, reply, 'settings.read')) return reply;
      const { name } = request.params as { name: string };
      const registry = pluginLoader.getRegistry();
      const plugin = registry.get(name);

      if (!plugin) {
        return reply.status(404).send({
          success: false,
          error: 'Plugin not found',
          code: ErrorCodes.PLUGIN_NOT_FOUND,
        });
      }

      if (!plugin.manifest.frontend) {
        return reply.status(404).send({
          success: false,
          error: 'Plugin has no frontend',
          code: ErrorCodes.PLUGIN_NO_FRONTEND,
        });
      }

      return {
        success: true,
        data: {
          name: plugin.manifest.name,
          displayName: plugin.manifest.displayName,
          entry: plugin.manifest.frontend.entry,
          // SECURITY: see redactPluginConfigForNonAdmin — stored secret values
          // (password fields) are masked unless the caller may write plugin
          // config (GHSA-35wg-f6pg-pwwh).
          config: isAdminCaller(request, 'settings.write')
            ? plugin.manifest.config
            : redactPluginConfigForNonAdmin(
                plugin.manifest.config,
                plugin.context.originalConfig,
              ),
          permissions: plugin.manifest.permissions ?? [],
          // Role-facing permissions the plugin exposes for the role editor.
          userPermissions: plugin.manifest.userPermissions ?? [],
          events: plugin.manifest.events,
        },
      };
    },
  );
}
