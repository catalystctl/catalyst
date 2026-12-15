import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { prisma } from "../../db.js";
import { createAuditLog } from '../../middleware/audit.js';
import { buildProviderHeaders, ensurePluginManagerEnabled, ensureServerAccess, extractGameVersion, fileRateLimitMax, fileRateLimitWindowMs, getModManagerSettings, loadPluginProviderConfig, path, validateAndNormalizePath, resolveModrinthGameVersion, resolvePaperDownload, resolveSpigotDownload, resolveTemplatePath, sanitizeFilename } from './_helpers.js';
import { apiError } from "../../lib/http-error.js";
import { ErrorCodes } from "../../shared-types.js";
import { fetchWithTimeout } from "../../lib/http-fetch.js";
import { PLUGIN_SORT_OPTIONS, MODRINTH_SORT_INDEX, SPIGOT_SORT_PARAM, HANGAR_SORT_PARAM } from './mod-plugins-shared.js';
import type { ModPluginsContext } from './mod-plugins-shared.js';
import {
  getUpdateJob,
  startUpdateJob,
  updateJobProgressResponseSchema,
  updateJobStartResponseSchema,
} from '../../services/mod-update-jobs.js';

export async function pluginManagerRoutes(app: FastifyInstance, ctx: ModPluginsContext) {
  const { tunnelFileOp, listInstalledItems } = ctx;

  // Get valid game version tags for a provider (used for autocomplete)
  app.get(
    "/:serverId/plugin-manager/game-versions",
    { schema: { summary: "List game versions", description: "List game versions.", tags: ["Mod Plugins"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { requiredPermission: "server.read" },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const { provider: rawProvider } = request.query as { provider?: string };
      const provider = rawProvider === "spiget" ? "spigot" : rawProvider;
      const userId = request.user.userId;

      if (!provider) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "provider is required");
      }

      const server = await ensureServerAccess(serverId, userId, "server.read", reply, request.user);
      if (!server) return reply;
      const pluginManager = ensurePluginManagerEnabled(server, reply);
      if (!pluginManager) return reply;

      // Game-version tags describe Minecraft releases, which are provider-agnostic.
      // Resolve them from Modrinth's tag API regardless of the selected provider so
      // the game-version filter also works for Paper/Spigot browse flows.
      const providerConfig = await loadPluginProviderConfig("modrinth");
      if (!providerConfig) {
        return apiError(reply, 404, ErrorCodes.MOD_PROVIDER_NOT_FOUND, "Provider not found");
      }
      let headers: Record<string, string>;
      try {
        const settings = await getModManagerSettings();
        headers = buildProviderHeaders(providerConfig, settings);
      } catch {
        // The tag endpoint is public — a missing Modrinth key must not block
        // the version filter for Paper/Spigot-only templates.
        headers = { "User-Agent": "CatalystPluginManager/1.0" };
      }

      const baseUrl = providerConfig.baseUrl.replace(/\/$/, "");
      const url = `${baseUrl}/v2/tag/game_version`;
      try {
        const response = await fetchWithTimeout(url, { headers });
        if (!response.ok) {
          return reply.send({ success: true, data: [] });
        }
        const data = (await response.json()) as any[];
        const releases = data
          .filter((v) => v.version_type === "release")
          .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
          .map((v) => v.version);
        return reply.send({ success: true, data: releases });
      } catch {
        return reply.send({ success: true, data: [] });
      }
    }
  );

  app.get(
    "/:serverId/plugin-manager/search",
    { schema: { summary: "Search plugin packages", description: "Search available plugin packages for a server.", tags: ["Mod Plugins"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs }, requiredPermission: "server.read" },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const { provider: rawProvider, query, page, gameVersion, sort } = request.query as {
        provider?: string;
        query?: string;
        gameVersion?: string;
        page?: string | number;
        sort?: string;
      };
      const provider = rawProvider === "spiget" ? "spigot" : rawProvider;
      const userId = request.user.userId;

      if (!provider) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "provider is required");
      }

      const server = await ensureServerAccess(serverId, userId, "server.read", reply, request.user);
      if (!server) return reply;
      const pluginManager = ensurePluginManagerEnabled(server, reply);
      if (!pluginManager) return reply;
      const allowedProviders = pluginManager.providers.map((entry) =>
        entry === "spiget" ? "spigot" : entry
      );
      if (!allowedProviders.includes(provider)) {
        return apiError(reply, 400, ErrorCodes.MOD_PROVIDER_NOT_ENABLED, "Provider not enabled for this template");
      }

      const providerConfig = await loadPluginProviderConfig(provider);
      if (!providerConfig) {
        return apiError(reply, 404, ErrorCodes.MOD_PROVIDER_NOT_FOUND, "Provider not found");
      }
      let headers: Record<string, string>;
      try {
        const settings = await getModManagerSettings();
        headers = buildProviderHeaders(providerConfig, settings);
      } catch (error: any) {
        return apiError(reply, 409, ErrorCodes.MOD_PROVIDER_API_KEY_MISSING, error?.message || "Missing provider API key");
      }

      const pageValue = typeof page === "string" ? Number(page) : page ?? 1;
      const baseUrl = providerConfig.baseUrl.replace(/\/$/, "");
      const searchQuery = typeof query === "string" ? query.trim() : "";
      const rawGameVersion = gameVersion?.trim() || extractGameVersion(server.environment);
      const isTrending = !searchQuery;

      // ── Sort ──
      const requestedSort = typeof sort === "string" ? sort.trim().toLowerCase() : "";
      if (requestedSort && !PLUGIN_SORT_OPTIONS.has(requestedSort)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, `Invalid sort '${requestedSort}'. Valid options: ${[...PLUGIN_SORT_OPTIONS].join(", ")}`, { params: { sort: requestedSort, options: [...PLUGIN_SORT_OPTIONS].join(", ") } });
      }
      const sortValue = requestedSort || (isTrending ? "trending" : "relevance");

      let url = "";
      if (provider === "modrinth") {
        // Resolve game version (handles "latest", partial versions like "1.21")
        const resolvedGameVersion = rawGameVersion
          ? await resolveModrinthGameVersion(rawGameVersion, baseUrl, headers)
          : "";
        const facets: string[][] = [["project_type:plugin"]];
        if (resolvedGameVersion) {
          facets.push([`versions:${resolvedGameVersion}`]);
        }
        const modrinthIndex = MODRINTH_SORT_INDEX[sortValue];
        const params = new URLSearchParams({
          query: searchQuery,
          limit: "20",
          facets: JSON.stringify(facets),
          offset: String(Math.max(0, (Number(pageValue) - 1) * 20)),
          ...(modrinthIndex ? { index: modrinthIndex } : {}),
        });
        url = `${baseUrl}${providerConfig.endpoints.search}?${params.toString()}`;
      } else if (provider === "spigot") {
        const spigotSort = SPIGOT_SORT_PARAM[sortValue];
        const params = new URLSearchParams({
          size: "20",
          page: String(Math.max(0, Number(pageValue) - 1)),
          ...(spigotSort ? { sort: spigotSort } : {}),
        });
        if (searchQuery) {
          url = `${baseUrl}${providerConfig.endpoints.search.replace(
            "{query}",
            encodeURIComponent(searchQuery)
          )}?${params.toString()}`;
        } else {
          url = `${baseUrl}${providerConfig.endpoints.resources}?${params.toString()}`;
        }
      } else if (provider === "paper") {
        const hangarSort = HANGAR_SORT_PARAM[sortValue];
        const params = new URLSearchParams({
          limit: "20",
          offset: String(Math.max(0, (Number(pageValue) - 1) * 20)),
          ...(searchQuery ? { q: searchQuery } : {}),
          ...(hangarSort ? { sort: hangarSort } : {}),
        });
        url = `${baseUrl}${providerConfig.endpoints.projects}?${params.toString()}`;
      } else {
        return apiError(reply, 400, ErrorCodes.MOD_PROVIDER_UNSUPPORTED, "Unsupported provider");
      }

      const response = await fetchWithTimeout(url, { headers });
      if (!response.ok) {
        const body = await response.text();
        return apiError(reply, response.status, ErrorCodes.MOD_PROVIDER_ERROR, `Provider error: ${body}`, { params: { reason: body } });
      }
      const payload = await response.json() as any;
      if (provider === "spigot" && Array.isArray(payload)) {
        const filtered = payload.filter((entry: any) => entry?.premium !== true);
        return reply.send({ success: true, data: filtered });
      }
      if (provider === "spigot" && payload && Array.isArray(payload?.data)) {
        const filtered = payload.data.filter((entry: any) => entry?.premium !== true);
        return reply.send({ success: true, data: { ...payload, data: filtered } });
      }
      // Paper: keep the full payload — the frontend reads `result` plus
      // `pagination.count` for correct page totals.
      return reply.send({ success: true, data: payload });
    }
  );

  app.get(
    "/:serverId/plugin-manager/versions",
    { schema: { summary: "List versions", description: "List versions.", tags: ["Mod Plugins"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs }, requiredPermission: "server.read" },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const { provider: rawProvider, projectId } = request.query as {
        provider?: string;
        projectId?: string;
      };
      const provider = rawProvider === "spiget" ? "spigot" : rawProvider;
      const userId = request.user.userId;

      if (!provider || !projectId) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "provider and projectId are required");
      }

      const server = await ensureServerAccess(serverId, userId, "server.read", reply, request.user);
      if (!server) return reply;
      const pluginManager = ensurePluginManagerEnabled(server, reply);
      if (!pluginManager) return reply;
      const allowedProviders = pluginManager.providers.map((entry) =>
        entry === "spiget" ? "spigot" : entry
      );
      if (!allowedProviders.includes(provider)) {
        return apiError(reply, 400, ErrorCodes.MOD_PROVIDER_NOT_ENABLED, "Provider not enabled for this template");
      }

      const providerConfig = await loadPluginProviderConfig(provider);
      if (!providerConfig) {
        return apiError(reply, 404, ErrorCodes.MOD_PROVIDER_NOT_FOUND, "Provider not found");
      }
      let headers: Record<string, string>;
      try {
        const settings = await getModManagerSettings();
        headers = buildProviderHeaders(providerConfig, settings);
      } catch (error: any) {
        return apiError(reply, 409, ErrorCodes.MOD_PROVIDER_API_KEY_MISSING, error?.message || "Missing provider API key");
      }

      const baseUrl = providerConfig.baseUrl.replace(/\/$/, "");
      const endpoint = providerConfig.endpoints.versions || providerConfig.endpoints.files;
      const rawProjectId =
        provider === "paper" ? decodeURIComponent(String(projectId)) : String(projectId);
      const encodedProjectId =
        provider === "paper"
          ? rawProjectId.split("/").map(encodeURIComponent).join("/")
          : encodeURIComponent(rawProjectId);
      const url = `${baseUrl}${endpoint.replace("{projectId}", encodedProjectId)}`;

      const response = await fetchWithTimeout(url, { headers });
      if (!response.ok) {
        const body = await response.text();
        return apiError(reply, response.status, ErrorCodes.MOD_PROVIDER_ERROR, `Provider error: ${body}`, { params: { reason: body } });
      }
      const payload = await response.json() as any;
      return reply.send({ success: true, data: payload });
    }
  );

  app.post(
    "/:serverId/plugin-manager/install",
    { schema: { summary: "Install a plugin package", description: "Install a selected plugin package on a server.", tags: ["Mod Plugins"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs }, requiredPermission: "plugins.manage" },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const { provider: rawProvider, projectId, versionId, projectName } = request.body as {
        provider?: string;
        projectId?: string;
        versionId?: string | number;
        projectName?: string;
      };
      const provider = rawProvider === "spiget" ? "spigot" : rawProvider;
      const userId = request.user.userId;

      if (!provider || !projectId || !versionId) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "provider, projectId, and versionId are required");
      }

      const server = await ensureServerAccess(serverId, userId, "plugins.manage", reply, request.user);
      if (!server) return reply;
      const pluginManager = ensurePluginManagerEnabled(server, reply);
      if (!pluginManager) return reply;
      const allowedProviders = pluginManager.providers.map((entry) =>
        entry === "spiget" ? "spigot" : entry
      );
      if (!allowedProviders.includes(provider)) {
        return apiError(reply, 400, ErrorCodes.MOD_PROVIDER_NOT_ENABLED, "Provider not enabled for this template");
      }

      const providerConfig = await loadPluginProviderConfig(provider);
      if (!providerConfig) {
        return apiError(reply, 404, ErrorCodes.MOD_PROVIDER_NOT_FOUND, "Provider not found");
      }
      let headers: Record<string, string>;
      try {
        const settings = await getModManagerSettings();
        headers = buildProviderHeaders(providerConfig, settings);
      } catch (error: any) {
        return apiError(reply, 409, ErrorCodes.MOD_PROVIDER_API_KEY_MISSING, error?.message || "Missing provider API key");
      }

      const baseUrl = providerConfig.baseUrl.replace(/\/$/, "");
      let downloadUrl = "";
      let filename = "";
      if (provider === "modrinth") {
        const metadataUrl = `${baseUrl}${providerConfig.endpoints.version.replace(
          "{versionId}",
          encodeURIComponent(String(versionId))
        )}`;
        const metadataResponse = await fetchWithTimeout(metadataUrl, { headers });
        if (!metadataResponse.ok) {
          const body = await metadataResponse.text();
          return apiError(reply, metadataResponse.status, ErrorCodes.MOD_PROVIDER_ERROR, `Provider error: ${body}`, { params: { reason: body } });
        }
        const metadata = await metadataResponse.json() as any;
        const files = metadata?.files ?? [];
        const file = files.find((entry: any) => entry.primary) ?? files[0];
        downloadUrl = file?.url ?? "";
        filename = file?.filename ?? "";
      } else if (provider === "spigot") {
        const resolved = await resolveSpigotDownload(baseUrl, headers, String(projectId), String(versionId));
        downloadUrl = resolved.downloadUrl;
        filename = resolved.filename;
      } else if (provider === "paper") {
        const rawProjectId = decodeURIComponent(String(projectId));
        const encodedProjectId = rawProjectId
          .split("/")
          .map(encodeURIComponent)
          .join("/");
        const metadataUrl = `${baseUrl}${providerConfig.endpoints.version
          .replace("{projectId}", encodedProjectId)
          .replace("{versionId}", encodeURIComponent(String(versionId)))}`;
        const metadataResponse = await fetchWithTimeout(metadataUrl, { headers });
        if (!metadataResponse.ok) {
          const body = await metadataResponse.text();
          return apiError(reply, metadataResponse.status, ErrorCodes.MOD_PROVIDER_ERROR, `Provider error: ${body}`, { params: { reason: body } });
        }
        const metadata = await metadataResponse.json() as any;
        const downloads = metadata?.downloads ?? {};
        const downloadEntry =
          downloads?.PAPER ||
          downloads?.paper ||
          Object.values(downloads || {})[0];
        downloadUrl = downloadEntry?.downloadUrl ?? "";
        const externalUrl = downloadEntry?.externalUrl ?? "";

        // If no direct download URL, try to resolve external URL
        if (!downloadUrl && externalUrl) {
          // Convert GitHub release page URLs to API asset download
          const ghMatch = externalUrl.match(
            /github\.com\/([^/]+)\/([^/]+)\/releases\/tags?\/([^/?#]+)/
          );
          if (ghMatch) {
            const [, owner, repo, tag] = ghMatch;
            const ghApiUrl = `https://api.github.com/repos/${owner}/${repo}/releases/tags/${tag}`;
            const ghRes = await fetchWithTimeout(ghApiUrl, {
              headers: { "User-Agent": "CatalystPluginManager/1.0", Accept: "application/vnd.github+json" },
            });
            if (ghRes.ok) {
              const ghData = (await ghRes.json()) as any;
              const assets = ghData?.assets ?? [];
              const jarAsset = assets.find((a: any) => a.name?.endsWith(".jar")) ?? assets[0];
              if (jarAsset?.browser_download_url) {
                downloadUrl = jarAsset.browser_download_url;
                filename = jarAsset.name;
              }
            }
          }
          if (!downloadUrl) {
            downloadUrl = externalUrl;
          }
        }

        if (!filename) {
          filename =
            downloadEntry?.fileInfo?.name ||
            metadata?.name ||
            `paper-${projectId}-${versionId}.jar`;
        }
        if (filename && !filename.endsWith(".jar")) {
          filename = `${filename}-${versionId}.jar`;
        }
      } else {
        return apiError(reply, 400, ErrorCodes.MOD_PROVIDER_UNSUPPORTED, "Unsupported provider");
      }

      if (!downloadUrl || !filename) {
        return apiError(reply, 409, ErrorCodes.MOD_DOWNLOAD_ASSET_UNRESOLVED, "Unable to resolve download asset");
      }

      const normalizedBase = resolveTemplatePath(pluginManager.paths?.plugins, "plugins");
      const normalizedFile = validateAndNormalizePath(path.posix.join(normalizedBase, filename), server.uuid);

      try {
        const result = await tunnelFileOp(server.nodeId, "install-url", server.uuid, normalizedFile, { url: downloadUrl });
        if (!result.success) {
          return apiError(reply, 400, ErrorCodes.MOD_INSTALL_FAILED, result.error || "Failed to install asset");
        }
        await createAuditLog(userId, {
          action: "plugin_manager.install",
          resource: "server",
          resourceId: serverId,
          request,
          details: { provider, projectId, versionId, target: normalizedFile },
        });
        await prisma.installedMod.upsert({
          where: { serverId_filename: { serverId, filename } },
          update: {
            provider: provider as string,
            projectId: String(projectId),
            versionId: String(versionId),
            projectName: projectName || undefined,
            type: "plugin",
            hasUpdate: false,
            latestVersionId: null,
            latestVersionName: null,
          },
          create: {
            serverId,
            filename,
            provider: provider as string,
            projectId: String(projectId),
            versionId: String(versionId),
            projectName: projectName || null,
            type: "plugin",
          },
        });
        reply.send({ success: true, data: { path: normalizedFile } });

        // Emit SSE event for plugin install completion
        const gateway = (app as any).wsGateway;
        if (gateway?.pushToAdminSubscribers) {
          gateway.pushToAdminSubscribers('plugin_install_complete', {
            serverId,
            target: normalizedFile,
            filename,
            projectName: projectName || undefined,
            timestamp: Date.now(),
          });
        }
        if (gateway?.pushToGlobalSubscribers) {
          gateway.pushToGlobalSubscribers('plugin_install_complete', {
            serverId,
            target: normalizedFile,
            filename,
            projectName: projectName || undefined,
            timestamp: Date.now(),
          });
        }
        return reply;
      } catch (error: any) {
        return apiError(reply, 400, ErrorCodes.MOD_INSTALL_FAILED, error?.message || "Failed to install asset");
      }
    }
  );

  app.get(
    "/:serverId/plugin-manager/installed",
    { schema: { summary: "List installed items", description: "List installed items.", tags: ["Mod Plugins"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs }, requiredPermission: "server.read" },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;

      const server = await ensureServerAccess(serverId, userId, "server.read", reply, request.user);
      if (!server) return reply;
      const pluginManager = ensurePluginManagerEnabled(server, reply);
      if (!pluginManager) return reply;

      const normalizedBase = resolveTemplatePath(pluginManager.paths?.plugins, "plugins");
      try {
        const files = await listInstalledItems(server, normalizedBase, { serverId, type: "plugin" });
        return reply.send({ success: true, data: files });
      } catch {
        return reply.send({ success: true, data: [] });
      }
    }
  );

  // Uninstall (delete) a plugin from the server
  app.post(
    "/:serverId/plugin-manager/uninstall",
    { schema: { summary: "Uninstall a plugin package", description: "Remove an installed plugin package from a server.", tags: ["Mod Plugins"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs }, requiredPermission: "plugins.manage" },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const { filename } = request.body as { filename?: string };
      const userId = request.user.userId;

      if (!filename) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "filename is required");
      }

      const server = await ensureServerAccess(serverId, userId, "plugins.manage", reply, request.user);
      if (!server) return reply;
      const pluginManager = ensurePluginManagerEnabled(server, reply);
      if (!pluginManager) return reply;

      const normalizedBase = resolveTemplatePath(pluginManager.paths?.plugins, "plugins");
      const safeName = sanitizeFilename(filename);
      const normalizedFile = validateAndNormalizePath(path.posix.join(normalizedBase, safeName), server.uuid);

      try {
        const result = await tunnelFileOp(server.nodeId, "delete", server.uuid, normalizedFile);
        if (!result.success) {
          return apiError(reply, 400, ErrorCodes.MOD_UNINSTALL_FAILED, result.error || "Failed to uninstall plugin");
        }
        await prisma.installedMod.deleteMany({ where: { serverId, filename: safeName } });
        await createAuditLog(userId, {
          action: "plugin_manager.uninstall",
          resource: "server",
          resourceId: serverId,
          request,
          details: { filename: safeName },
        });
        reply.send({ success: true });

        // Emit SSE event for plugin uninstall completion
        const gateway = (app as any).wsGateway;
        if (gateway?.pushToAdminSubscribers) {
          gateway.pushToAdminSubscribers('plugin_uninstall_complete', {
            serverId,
            filename: safeName,
            timestamp: Date.now(),
          });
        }
        if (gateway?.pushToGlobalSubscribers) {
          gateway.pushToGlobalSubscribers('plugin_uninstall_complete', {
            serverId,
            filename: safeName,
            timestamp: Date.now(),
          });
        }
        return reply;
      } catch (error: any) {
        return apiError(reply, 400, ErrorCodes.MOD_UNINSTALL_FAILED, error?.message || "Failed to uninstall plugin");
      }
    }
  );

  // Check for updates on installed plugins
  app.post(
    "/:serverId/plugin-manager/check-updates",
    { schema: { summary: "Check for updates", description: "Check for updates.", tags: ["Mod Plugins"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { rateLimit: { max: 15, timeWindow: fileRateLimitWindowMs }, requiredPermission: "server.read" },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;

      const server = await ensureServerAccess(serverId, userId, "server.read", reply, request.user);
      if (!server) return reply;
      const pluginManager = ensurePluginManagerEnabled(server, reply);
      if (!pluginManager) return reply;

      const records = await prisma.installedMod.findMany({
        where: { serverId, type: "plugin" },
      });
      if (!records.length) {
        return reply.send({ success: true, data: { checked: 0, updatesAvailable: 0 } });
      }

      let settings: any;
      try {
        settings = await getModManagerSettings();
      } catch (error: any) {
        return apiError(reply, 409, ErrorCodes.MOD_PROVIDER_API_KEY_MISSING, error?.message || "Missing provider API key");
      }

      let updatesAvailable = 0;
      for (const record of records) {
        try {
          const providerConfig = await loadPluginProviderConfig(record.provider);
          if (!providerConfig) continue;
          const headers = buildProviderHeaders(providerConfig, settings);
          const baseUrl = providerConfig.baseUrl.replace(/\/$/, "");
          const endpoint = providerConfig.endpoints.versions || providerConfig.endpoints.files;
          if (!endpoint) continue;
          const encodedProjectId = encodeURIComponent(record.projectId);
          const url = `${baseUrl}${endpoint.replace("{projectId}", encodedProjectId)}`;
          const response = await fetchWithTimeout(url, { headers });
          if (!response.ok) continue;
          const payload = (await response.json()) as any;

          let latestVersionId: string | null = null;
          let latestVersionName: string | null = null;

          if (record.provider === "modrinth") {
            const versions = Array.isArray(payload) ? payload : [];
            // Resolve server game version for filtering
            const serverGameVer = extractGameVersion(server.environment);
            const resolvedGameVer = serverGameVer
              ? await resolveModrinthGameVersion(serverGameVer, baseUrl, headers)
              : null;
            // Filter versions matching the server's game version
            const matching = resolvedGameVer
              ? versions.filter((v: any) =>
                  Array.isArray(v.game_versions) &&
                  v.game_versions.some((gv: string) => gv === resolvedGameVer || gv.startsWith(`${resolvedGameVer  }.`))
                )
              : versions;
            // Prefer release versions, then most recent by date
            const releases = matching.filter((v: any) => v.version_type === "release");
            const candidates = releases.length ? releases : matching;
            const latest = candidates[0];
            if (latest) {
              latestVersionId = latest.id;
              latestVersionName = latest.version_number ?? latest.name ?? null;
            }
          } else if (record.provider === "paper") {
            const versions = Array.isArray(payload?.result) ? payload.result : (Array.isArray(payload) ? payload : []);
            const latest = versions[0];
            if (latest) {
              latestVersionId = latest.name ?? String(latest.id ?? "");
              latestVersionName = latest.name ?? null;
            }
          } else if (record.provider === "spigot") {
            const versions = Array.isArray(payload) ? payload : [];
            const latest = versions[0];
            if (latest) {
              latestVersionId = String(latest.id);
              latestVersionName = latest.name ?? null;
            }
          }

          const hasUpdate = latestVersionId !== null && latestVersionId !== record.versionId;
          if (hasUpdate) updatesAvailable++;

          await prisma.installedMod.update({
            where: { id: record.id },
            data: {
              latestVersionId,
              latestVersionName,
              hasUpdate,
              updateCheckedAt: new Date(),
            },
          });
        } catch {
          // Skip failed checks
        }
      }

      return reply.send({ success: true, data: { checked: records.length, updatesAvailable } });
    }
  );

  // Start a background update of specific plugins to their latest versions.
  app.post(
    "/:serverId/plugin-manager/update",
    { schema: { summary: "Update installed plugins to their latest version", description: "Start a background job that updates the selected plugins to their latest versions.", tags: ["Mod Plugins"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 202: updateJobStartResponseSchema } },
      onRequest: [app.authenticate],
      config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs }, requiredPermission: "plugins.manage" },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const { filenames } = request.body as { filenames?: string[] };
      const userId = request.user.userId;

      if (!filenames?.length) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "filenames array is required");
      }

      const server = await ensureServerAccess(serverId, userId, "plugins.manage", reply, request.user);
      if (!server) return reply;
      const pluginManager = ensurePluginManagerEnabled(server, reply);
      if (!pluginManager) return reply;

      let settings: any;
      try {
        settings = await getModManagerSettings();
      } catch (error: any) {
        return apiError(reply, 409, ErrorCodes.MOD_PROVIDER_API_KEY_MISSING, error?.message || "Missing provider API key");
      }

      const normalizedBase = resolveTemplatePath(pluginManager.paths?.plugins, "plugins");
      const gateway = (app as any).wsGateway;
      const job = startUpdateJob({
        kind: 'plugin',
        serverId,
        filenames,
        runOne: async (filename) => {
          try {
            const record = await prisma.installedMod.findFirst({
              where: { serverId, filename, type: "plugin" },
            });
            if (!record || !record.latestVersionId) {
              return { filename, success: false, error: "No update info available" };
            }

            const providerConfig = await loadPluginProviderConfig(record.provider);
            if (!providerConfig) {
              return { filename, success: false, error: "Provider not found" };
            }
            const headers = buildProviderHeaders(providerConfig, settings);
            const baseUrl = providerConfig.baseUrl.replace(/\/$/, "");

            let downloadUrl = "";
            let newFilename = "";

            if (record.provider === "modrinth") {
              const versionEndpoint = providerConfig.endpoints.version || "/v2/version/{versionId}";
              const vUrl = `${baseUrl}${versionEndpoint.replace("{versionId}", encodeURIComponent(record.latestVersionId))}`;
              const vRes = await fetchWithTimeout(vUrl, { headers });
              if (!vRes.ok) throw new Error("Failed to fetch version info");
              const vData = (await vRes.json()) as any;
              const file = vData.files?.[0];
              if (file) {
                downloadUrl = file.url;
                newFilename = file.filename;
              }
            } else if (record.provider === "paper") {
              const resolved = await resolvePaperDownload(baseUrl, headers, record.projectId, record.latestVersionId);
              downloadUrl = resolved.downloadUrl;
              newFilename = resolved.filename;
            } else if (record.provider === "spigot") {
              const resolved = await resolveSpigotDownload(baseUrl, headers, record.projectId, record.latestVersionId);
              downloadUrl = resolved.downloadUrl;
              newFilename = resolved.filename;
            }

            if (!downloadUrl || !newFilename) {
              return { filename, success: false, error: "Could not resolve download" };
            }

            // Delete old file via tunnel
            try {
              const oldFile = validateAndNormalizePath(path.posix.join(normalizedBase, record.filename), server.uuid);
              await tunnelFileOp(server.nodeId, "delete", server.uuid, oldFile);
            } catch {
              // Best-effort cleanup before writing the new file.
            }

            // Download new file via tunnel
            const normalizedFile = validateAndNormalizePath(path.posix.join(normalizedBase, newFilename), server.uuid);
            const installResult = await tunnelFileOp(server.nodeId, "install-url", server.uuid, normalizedFile, { url: downloadUrl });
            if (!installResult.success) throw new Error(installResult.error || "Download failed");

            // Update DB record
            await prisma.installedMod.update({
              where: { id: record.id },
              data: {
                filename: newFilename,
                versionId: record.latestVersionId,
                hasUpdate: false,
                latestVersionId: null,
                latestVersionName: null,
              },
            });

            return { filename, success: true };
          } catch (error: any) {
            return { filename, success: false, error: error?.message || "Update failed" };
          }
        },
        onComplete: (finished) => {
          const updatedBy = userId;
          const event = {
            type: 'plugin_update_complete',
            serverId,
            updatedBy,
            timestamp: new Date().toISOString(),
          };
          if (gateway?.pushToAdminSubscribers) {
            gateway.pushToAdminSubscribers('plugin_update_complete', event);
          }
          if (gateway?.pushToGlobalSubscribers) {
            gateway.pushToGlobalSubscribers('plugin_update_complete', event);
          }
          void finished;
        },
      });

      return reply.status(202).send({ success: true, data: { jobId: job.id, status: job.status, total: job.total } });
    }
  );

  // Poll progress of a background plugin update job.
  app.get(
    "/:serverId/plugin-manager/update/:jobId",
    { schema: { summary: "Get plugin update job progress", description: "Status of a background plugin update job.", tags: ["Mod Plugins"], params: { type: "object", required: ['serverId', 'jobId'], properties: { serverId: { type: "string" }, jobId: { type: "string" } } }, response: { 200: updateJobProgressResponseSchema } },
      onRequest: [app.authenticate],
      config: { requiredPermission: "server.read" },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId, jobId } = request.params as { serverId: string; jobId: string };
      const server = await ensureServerAccess(serverId, request.user.userId, "server.read", reply, request.user);
      if (!server) return reply;
      const job = getUpdateJob('plugin', serverId, jobId);
      if (!job) {
        return apiError(reply, 404, ErrorCodes.NOT_FOUND, "Update job not found");
      }
      return reply.send({ success: true, data: job });
    }
  );
}
