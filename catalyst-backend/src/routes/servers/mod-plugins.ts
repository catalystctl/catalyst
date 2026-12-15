import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { prisma } from "../../db.js";
import { createAuditLog } from '../../middleware/audit.js';
import { ModManagerTarget, buildProviderHeaders, ensureModManagerEnabled, ensurePluginManagerEnabled, ensureServerAccess, extractGameVersion, fileRateLimitMax, fileRateLimitWindowMs, getModManagerSettings, getProviderTargets, loadPluginProviderConfig, loadProviderConfig, normalizeTargetValue, path, resolveCurseforgeClassId, validateAndNormalizePath, resolveCurseforgeGameId, resolveCurseforgeLoaderType, resolveModManagerProvider, resolveModrinthGameVersion, resolvePaperDownload, resolveSpigotDownload, resolveTemplatePath, sanitizeFilename } from './_helpers.js';
import { apiError } from "../../lib/http-error";
import { ErrorCodes } from "../../shared-types";
import { buildModrinthSearchParams, CURSEFORGE_SORT_FIELDS, normalizeModSort, parseCategoryList } from "../../lib/mod-manager-search.js";
import { fetchModrinthCategories } from "../../services/modrinth-categories.js";
import { fetchWithTimeout } from "../../lib/http-fetch.js";

// ── Plugin-manager search sort presets ──────────────────────────────────
// Cross-provider sort options, mapped to each provider's native query params.
// "relevance" (query-driven ranking) is intentionally unmapped — omitting the
// sort param falls back to each provider's default ranking. Verified against
// the live APIs: Modrinth `index`, Hangar `sort` (leading "-" = descending),
// Spiget `sort` (leading "-" = descending).
const PLUGIN_SORT_OPTIONS = new Set(["trending", "popular", "rating", "updated", "newest"]);
const MODRINTH_SORT_INDEX: Record<string, string> = {
  trending: "downloads",
  popular: "downloads",
  rating: "follows",
  updated: "updated",
  newest: "newest",
};
const SPIGOT_SORT_PARAM: Record<string, string> = {
  trending: "-downloads",
  popular: "-downloads",
  rating: "-rating",
  updated: "-updateDate",
  newest: "-releaseDate",
};
const HANGAR_SORT_PARAM: Record<string, string> = {
  trending: "-recent_downloads",
  popular: "-downloads",
  rating: "-stars",
  updated: "-updated",
  newest: "-newest",
};

export async function serverModpluginsRoutes(app: FastifyInstance) {
  const fileTunnel = (app as any).fileTunnel as import("../../services/file-tunnel").FileTunnelService;
  const tunnelFileOp = async (
    nodeId: string,
    operation: string,
    serverUuid: string,
    filePath: string,
    data?: Record<string, unknown>,
    uploadData?: Buffer,
  ) => {
    return fileTunnel.queueRequest(nodeId, operation, serverUuid, filePath, data, uploadData);
  };

  app.get(
    "/:serverId/mod-manager/game-versions",
    { schema: { summary: "List game versions", description: "List game versions.", tags: ["Mod Plugins"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { requiredPermission: "server.read" },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const { provider, game } = request.query as { provider?: string; game?: string };
      const userId = request.user.userId;

      if (!provider) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "provider is required");
      }

      const server = await ensureServerAccess(serverId, userId, "server.read", reply, request.user);
      if (!server) return reply;
      const modManager = ensureModManagerEnabled(server, reply);
      if (!modManager) return reply;
      const providerEntry = resolveModManagerProvider(modManager, provider, game);
      if (!providerEntry) {
        return apiError(reply, 400, ErrorCodes.MOD_PROVIDER_NOT_ENABLED, "Provider or game not enabled for this template");
      }
      const providerId = providerEntry.id;

      if (providerId !== "modrinth") {
        // Non-Modrinth providers don't support game version tag resolution
        return reply.send({ success: true, data: [] });
      }

      const providerConfig = await loadProviderConfig(providerId);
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
      const url = `${baseUrl}/v2/tag/game_version`;
      try {
        const response = await fetchWithTimeout(url, { headers });
        if (!response.ok) {
          return reply.send({ success: true, data: [] });
        }
        const data = (await response.json()) as any[];
        // Return release versions only, sorted by date descending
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
    "/:serverId/mod-manager/search",
    { schema: { summary: "Search mod packages", description: "Search available mod packages for a server.", tags: ["Mod Plugins"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs }, requiredPermission: "server.read" },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const { provider, game, query, page, gameVersion, loader, sort, categories } = request.query as {
        provider?: string;
        game?: string;
        query?: string;
        target?: ModManagerTarget;
        gameVersion?: string;
        page?: string | number;
        loader?: string;
        sort?: string;
        categories?: string;
      };
      const userId = request.user.userId;

      if (!provider) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "provider is required");
      }

      const server = await ensureServerAccess(serverId, userId, "server.read", reply, request.user);
      if (!server) return reply;
      const modManager = ensureModManagerEnabled(server, reply);
      if (!modManager) return reply;
      const providerEntry = resolveModManagerProvider(modManager, provider, game);
      if (!providerEntry) {
        return apiError(reply, 400, ErrorCodes.MOD_PROVIDER_NOT_ENABLED, "Provider or game not enabled for this template");
      }
      const allowedTargets = getProviderTargets(modManager, providerEntry);
      const rawTarget = (request.query as { target?: string }).target;
      const requestedTarget = normalizeTargetValue(rawTarget);
      if (rawTarget && !requestedTarget) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Invalid target");
      }
      const targetValue = requestedTarget ?? allowedTargets[0] ?? "mods";
      if (!allowedTargets.includes(targetValue)) {
        return reply.status(400).send({
          error: `Target '${targetValue}' is not enabled for ${providerEntry.id}${
            providerEntry.game ? ` (${providerEntry.game})` : ""
          }`,
          code: ErrorCodes.MOD_TARGET_NOT_ENABLED,
          allowedTargets,
        });
      }
      const providerId = providerEntry.id;

      const providerConfig = await loadProviderConfig(providerId);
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
      const isTrending = !searchQuery;
      const requestedSort = normalizeModSort(sort);
      if (sort !== undefined && !requestedSort) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Invalid sort");
      }
      const requestedCategories = parseCategoryList(categories);
      // Only an explicit game version filters results. Falling back to the
      // server's own version silently hid almost every modpack (they lag far
      // behind the newest MC release), so "latest" on the server turned every
      // search into a near-empty list.
      const rawGameVersion = gameVersion?.trim() || "";
      let url = "";
      if (providerId === "modrinth") {
        // Resolve game version (handles "latest", partial versions like "1.21")
        const resolvedGameVersion = rawGameVersion
          ? await resolveModrinthGameVersion(rawGameVersion, baseUrl, headers)
          : "";
        const params = buildModrinthSearchParams({
          target: targetValue,
          query: searchQuery,
          gameVersion: resolvedGameVersion,
          loader: typeof loader === "string" ? loader : undefined,
          categories: requestedCategories,
          gameTag: providerEntry.game,
          sort: requestedSort ?? undefined,
          page: Number(pageValue),
        });
        url = `${baseUrl}${providerConfig.endpoints.search}?${params.toString()}`;
      } else {
        const loaderValue = typeof loader === "string" ? loader.trim().toLowerCase() : "";
        let gameId: string;
        let classId: string | undefined;
        try {
          gameId = await resolveCurseforgeGameId(providerConfig, providerEntry, baseUrl, headers);
          classId = await resolveCurseforgeClassId(
            providerConfig,
            providerEntry,
            targetValue,
            gameId,
            baseUrl,
            headers
          );
        } catch (error: any) {
          return apiError(reply, 409, ErrorCodes.MOD_METADATA_RESOLVE_FAILED, error?.message || "Failed to resolve game metadata");
        }
        if (!classId && targetValue !== "mods") {
          return apiError(reply, 409, ErrorCodes.MOD_GAME_METADATA_UNRESOLVED, `No CurseForge class configured for target '${targetValue}' in game '${providerEntry.game || gameId}'`, { params: { target: targetValue, game: providerEntry.game || gameId } });
        }

        const modLoaderType = loaderValue
          ? resolveCurseforgeLoaderType(providerEntry, gameId, loaderValue)
          : undefined;
        // CurseForge sorts by a numeric field id; `relevance` means "leave it
        // to CurseForge", and an empty query keeps falling back to popularity.
        const sortField =
          (requestedSort && CURSEFORGE_SORT_FIELDS[requestedSort]) ??
          (isTrending ? "2" : undefined);
        const params = new URLSearchParams({
          gameId,
          pageSize: "20",
          index: String(Math.max(0, (Number(pageValue) - 1) * 20)),
          ...(searchQuery ? { searchFilter: searchQuery } : {}),
          ...(rawGameVersion ? { gameVersion: rawGameVersion } : {}),
          ...(sortField ? { sortField, sortOrder: "desc" } : {}),
          ...(classId ? { classId } : {}),
          ...(modLoaderType ? { modLoaderType } : {}),
        });
        url = `${baseUrl}${providerConfig.endpoints.search}?${params.toString()}`;
      }

      const response = await fetchWithTimeout(url, { headers });
      if (!response.ok) {
        const body = await response.text();
        return apiError(reply, response.status, ErrorCodes.MOD_PROVIDER_ERROR, `Provider error: ${body}`, { params: { reason: body } });
      }
      const payload = await response.json() as any;
      if (providerId === "paper" && payload && Array.isArray(payload?.result)) {
        return reply.send({ success: true, data: payload.result });
      }
      return reply.send({ success: true, data: payload });
    }
  );

  app.get(
    "/:serverId/mod-manager/categories",
    { schema: { summary: "List filter categories", description: "List the provider categories available for a search target (Modrinth only).", tags: ["Mod Plugins"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { requiredPermission: "server.read" },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const { provider, game, target } = request.query as { provider?: string; game?: string; target?: string };
      const userId = request.user.userId;

      if (!provider) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "provider is required");
      }

      const server = await ensureServerAccess(serverId, userId, "server.read", reply, request.user);
      if (!server) return reply;
      const modManager = ensureModManagerEnabled(server, reply);
      if (!modManager) return reply;
      const providerEntry = resolveModManagerProvider(modManager, provider, game);
      if (!providerEntry) {
        return apiError(reply, 400, ErrorCodes.MOD_PROVIDER_NOT_ENABLED, "Provider or game not enabled for this template");
      }

      const requestedTarget = normalizeTargetValue(target);
      const allowedTargets = getProviderTargets(modManager, providerEntry);
      const targetValue = requestedTarget ?? allowedTargets[0] ?? "mods";
      if (requestedTarget && !allowedTargets.includes(requestedTarget)) {
        return apiError(reply, 400, ErrorCodes.MOD_TARGET_NOT_ENABLED, "Target not enabled for this provider");
      }

      // Only Modrinth publishes a category taxonomy; other providers return an
      // empty list so the UI simply hides the filter.
      if (providerEntry.id !== "modrinth") {
        return reply.send({ success: true, data: [] });
      }

      const providerConfig = await loadProviderConfig(providerEntry.id);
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
      const categories = await fetchModrinthCategories(baseUrl, headers, targetValue);
      return reply.send({ success: true, data: categories });
    }
  );

  app.get(
    "/:serverId/mod-manager/versions",
    { schema: { summary: "List versions", description: "List versions.", tags: ["Mod Plugins"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs }, requiredPermission: "server.read" },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const { provider, game, projectId } = request.query as {
        provider?: string;
        game?: string;
        projectId?: string;
      };
      const userId = request.user.userId;

      if (!provider || !projectId) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "provider and projectId are required");
      }

      const server = await ensureServerAccess(serverId, userId, "server.read", reply, request.user);
      if (!server) return reply;
      const modManager = ensureModManagerEnabled(server, reply);
      if (!modManager) return reply;
      const providerEntry = resolveModManagerProvider(modManager, provider, game);
      if (!providerEntry) {
        return apiError(reply, 400, ErrorCodes.MOD_PROVIDER_NOT_ENABLED, "Provider or game not enabled for this template");
      }
      const providerId = providerEntry.id;

      const providerConfig = await loadProviderConfig(providerId);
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
      const encodedProjectId =
        providerId === "paper"
          ? String(projectId).split("/").map(encodeURIComponent).join("/")
          : encodeURIComponent(projectId);
      const url = `${baseUrl}${endpoint.replace("{projectId}", encodedProjectId)}`;

      const response = await fetchWithTimeout(url, { headers });
      if (!response.ok) {
        const body = await response.text();
        return apiError(reply, response.status, ErrorCodes.MOD_PROVIDER_ERROR, `Provider error: ${body}`, { params: { reason: body } });
      }
      const payload = await response.json() as any;
      if (providerId === "paper" && payload && Array.isArray(payload?.result)) {
        return reply.send({ success: true, data: payload.result });
      }
      return reply.send({ success: true, data: payload });
    }
  );

  app.post(
    "/:serverId/mod-manager/install",
    { schema: { summary: "Install a mod package", description: "Install a selected mod package on a server.", tags: ["Mod Plugins"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs }, requiredPermission: "mods.manage" },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const { provider, game, projectId, versionId, target, projectName } = request.body as {
        provider?: string;
        game?: string;
        projectId?: string;
        versionId?: string | number;
        target?: ModManagerTarget;
        projectName?: string;
      };
      const userId = request.user.userId;

      if (!provider || !projectId || !versionId || !target) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "provider, projectId, versionId, and target are required");
      }

      const server = await ensureServerAccess(serverId, userId, "mods.manage", reply, request.user);
      if (!server) return reply;
      const modManager = ensureModManagerEnabled(server, reply);
      if (!modManager) return reply;
      const providerEntry = resolveModManagerProvider(modManager, provider, game);
      if (!providerEntry) {
        return apiError(reply, 400, ErrorCodes.MOD_PROVIDER_NOT_ENABLED, "Provider or game not enabled for this template");
      }
      const allowedTargets = getProviderTargets(modManager, providerEntry);
      if (!allowedTargets.includes(target)) {
        return reply.status(400).send({
          error: `Target '${target}' is not enabled for ${providerEntry.id}${
            providerEntry.game ? ` (${providerEntry.game})` : ""
          }`,
          code: ErrorCodes.MOD_TARGET_NOT_ENABLED,
          allowedTargets,
        });
      }
      const providerId = providerEntry.id;

      const providerConfig = await loadProviderConfig(providerId);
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
      let metadataUrl = "";
      if (providerId === "modrinth") {
        metadataUrl = `${baseUrl}${providerConfig.endpoints.version.replace("{versionId}", encodeURIComponent(String(versionId)))}`;
      } else {
        metadataUrl = `${baseUrl}${providerConfig.endpoints.file
          .replace("{projectId}", encodeURIComponent(projectId))
          .replace("{fileId}", encodeURIComponent(String(versionId)))}`;
      }

      const metadataResponse = await fetchWithTimeout(metadataUrl, { headers });
      if (!metadataResponse.ok) {
        const body = await metadataResponse.text();
        return apiError(reply, metadataResponse.status, ErrorCodes.MOD_PROVIDER_ERROR, `Provider error: ${body}`, { params: { reason: body } });
      }
      const metadata = await metadataResponse.json() as any;

      let downloadUrl = "";
      let filename = "";
      if (providerId === "modrinth") {
        const files = metadata?.files ?? [];
        const file = files.find((entry: any) => entry.primary) ?? files[0];
        downloadUrl = file?.url ?? "";
        filename = file?.filename ?? "";
      } else {
        downloadUrl = metadata?.data?.downloadUrl ?? "";
        filename = metadata?.data?.fileName ?? "";
      }

      if (!downloadUrl || !filename) {
        return apiError(reply, 409, ErrorCodes.MOD_DOWNLOAD_ASSET_UNRESOLVED, "Unable to resolve download asset");
      }

      const normalizedBase = resolveTemplatePath(modManager.paths?.[target], target);
      const normalizedFile = validateAndNormalizePath(path.posix.join(normalizedBase, filename), server.uuid);

      try {
        const result = await tunnelFileOp(server.nodeId, "install-url", server.uuid, normalizedFile, { url: downloadUrl });
        if (!result.success) {
          return apiError(reply, 400, ErrorCodes.MOD_INSTALL_FAILED, result.error || "Failed to install asset");
        }
        await createAuditLog(userId, {
          action: "mod_manager.install",
          resource: "server",
          resourceId: serverId,
          request,
          details: {
              provider: providerId,
              game: providerEntry.game ?? game ?? null,
              projectId,
              versionId,
              target: normalizedFile,
            },
        });
        await prisma.installedMod.upsert({
          where: { serverId_filename: { serverId, filename } },
          update: {
            provider: providerId,
            game: providerEntry.game ?? game ?? null,
            projectId: String(projectId),
            versionId: String(versionId),
            projectName: projectName || undefined,
            type: target === "datapacks" ? "datapack" : target === "modpacks" ? "modpack" : "mod",
            hasUpdate: false,
            latestVersionId: null,
            latestVersionName: null,
          },
          create: {
            serverId,
            filename,
            provider: providerId,
            game: providerEntry.game ?? game ?? null,
            projectId: String(projectId),
            versionId: String(versionId),
            projectName: projectName || null,
            type: target === "datapacks" ? "datapack" : target === "modpacks" ? "modpack" : "mod",
          },
        });
        reply.send({ success: true, data: { path: normalizedFile } });

        // Emit SSE event for mod install completion
        const gateway = (app as any).wsGateway;
        if (gateway?.pushToAdminSubscribers) {
          gateway.pushToAdminSubscribers('mod_install_complete', {
            serverId,
            target: normalizedFile,
            filename,
            projectName: projectName || undefined,
            timestamp: Date.now(),
          });
        }
        if (gateway?.pushToGlobalSubscribers) {
          gateway.pushToGlobalSubscribers('mod_install_complete', {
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

  // List installed mods/plugins in a target directory
  app.get(
    "/:serverId/mod-manager/installed",
    { schema: { summary: "List installed items", description: "List installed items.", tags: ["Mod Plugins"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs }, requiredPermission: "server.read" },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const { target } = request.query as { target?: string };
      const userId = request.user.userId;

      const server = await ensureServerAccess(serverId, userId, "server.read", reply, request.user);
      if (!server) return reply;
      const modManager = ensureModManagerEnabled(server, reply);
      if (!modManager) return reply;

      const targetValue = normalizeTargetValue(target) ?? "mods";
      const normalizedBase = resolveTemplatePath(modManager.paths?.[targetValue], targetValue);
      try {
        const listResult = await tunnelFileOp(server.nodeId, "list", server.uuid, normalizedBase);
        const agentEntries: any[] = listResult.success && Array.isArray(listResult.data) ? listResult.data : [];
        const dbRecords = await prisma.installedMod.findMany({
          where: { serverId },
        });
        const dbMap = new Map(dbRecords.map((record) => [record.filename, record]));
        const files = agentEntries
          .filter((entry: any) => !entry.isDirectory)
          .map((entry: any) => {
              const meta = dbMap.get(entry.name);
              return {
                name: entry.name,
                size: entry.size ?? 0,
                modifiedAt: entry.modified ?? null,
                provider: meta?.provider ?? null,
                projectId: meta?.projectId ?? null,
                versionId: meta?.versionId ?? null,
                projectName: meta?.projectName ?? null,
                hasUpdate: meta?.hasUpdate ?? false,
                latestVersionId: meta?.latestVersionId ?? null,
                latestVersionName: meta?.latestVersionName ?? null,
                updateCheckedAt: meta?.updateCheckedAt?.toISOString() ?? null,
              };
          });
        return reply.send({ success: true, data: files });
      } catch {
        return reply.send({ success: true, data: [] });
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
        const listResult = await tunnelFileOp(server.nodeId, "list", server.uuid, normalizedBase);
        const agentEntries: any[] = listResult.success && Array.isArray(listResult.data) ? listResult.data : [];
        const dbRecords = await prisma.installedMod.findMany({
          where: { serverId, type: "plugin" },
        });
        const dbMap = new Map(dbRecords.map((record) => [record.filename, record]));
        const files = agentEntries
          .filter((entry: any) => !entry.isDirectory)
          .map((entry: any) => {
              const meta = dbMap.get(entry.name);
              return {
                name: entry.name,
                size: entry.size ?? 0,
                modifiedAt: entry.modified ?? null,
                provider: meta?.provider ?? null,
                projectId: meta?.projectId ?? null,
                versionId: meta?.versionId ?? null,
                projectName: meta?.projectName ?? null,
                hasUpdate: meta?.hasUpdate ?? false,
                latestVersionId: meta?.latestVersionId ?? null,
                latestVersionName: meta?.latestVersionName ?? null,
                updateCheckedAt: meta?.updateCheckedAt?.toISOString() ?? null,
              };
          });
        return reply.send({ success: true, data: files });
      } catch {
        return reply.send({ success: true, data: [] });
      }
    }
  );

  // Uninstall (delete) a mod from the server
  app.post(
    "/:serverId/mod-manager/uninstall",
    { schema: { summary: "Uninstall a mod package", description: "Remove an installed mod package from a server.", tags: ["Mod Plugins"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs }, requiredPermission: "mods.manage" },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const { filename, target } = request.body as { filename?: string; target?: string };
      const userId = request.user.userId;

      if (!filename) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "filename is required");
      }

      const server = await ensureServerAccess(serverId, userId, "mods.manage", reply, request.user);
      if (!server) return reply;
      const modManager = ensureModManagerEnabled(server, reply);
      if (!modManager) return reply;

      const targetValue = normalizeTargetValue(target) ?? "mods";
      const normalizedBase = resolveTemplatePath(modManager.paths?.[targetValue], targetValue);
      const safeName = sanitizeFilename(filename);
      const normalizedFile = validateAndNormalizePath(path.posix.join(normalizedBase, safeName), server.uuid);

      try {
        const result = await tunnelFileOp(server.nodeId, "delete", server.uuid, normalizedFile);
        if (!result.success) {
          return apiError(reply, 400, ErrorCodes.MOD_UNINSTALL_FAILED, result.error || "Failed to uninstall mod");
        }
        await prisma.installedMod.deleteMany({ where: { serverId, filename: safeName } });
        await createAuditLog(userId, {
          action: "mod_manager.uninstall",
          resource: "server",
          resourceId: serverId,
          request,
          details: { filename: safeName, target: targetValue },
        });
        reply.send({ success: true });

        // Emit SSE event for mod uninstall completion
        const gateway = (app as any).wsGateway;
        if (gateway?.pushToAdminSubscribers) {
          gateway.pushToAdminSubscribers('mod_uninstall_complete', {
            serverId,
            target: targetValue,
            filename: safeName,
            timestamp: Date.now(),
          });
        }
        if (gateway?.pushToGlobalSubscribers) {
          gateway.pushToGlobalSubscribers('mod_uninstall_complete', {
            serverId,
            target: targetValue,
            filename: safeName,
            timestamp: Date.now(),
          });
        }
        return reply;
      } catch (error: any) {
        return apiError(reply, 400, ErrorCodes.MOD_UNINSTALL_FAILED, error?.message || "Failed to uninstall mod");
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

  // Check for updates on installed mods
  app.post(
    "/:serverId/mod-manager/check-updates",
    { schema: { summary: "Check for updates", description: "Check for updates.", tags: ["Mod Plugins"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { rateLimit: { max: 15, timeWindow: fileRateLimitWindowMs }, requiredPermission: "server.read" },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;

      const server = await ensureServerAccess(serverId, userId, "server.read", reply, request.user);
      if (!server) return reply;
      const modManager = ensureModManagerEnabled(server, reply);
      if (!modManager) return reply;

      const records = await prisma.installedMod.findMany({
        where: { serverId, type: { in: ["mod", "datapack", "modpack"] } },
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
          const providerConfig = await loadProviderConfig(record.provider);
          if (!providerConfig) continue;
          const headers = buildProviderHeaders(providerConfig, settings);
          const baseUrl = providerConfig.baseUrl.replace(/\/$/, "");
          const endpoint = providerConfig.endpoints.versions || providerConfig.endpoints.files;
          if (!endpoint) continue;
          const encodedProjectId =
            record.provider === "paper"
              ? String(record.projectId).split("/").map(encodeURIComponent).join("/")
              : encodeURIComponent(record.projectId);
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
          } else if (record.provider === "curseforge") {
            const files = Array.isArray(payload?.data) ? payload.data : [];
            const latest = files[0];
            if (latest) {
              latestVersionId = String(latest.id);
              latestVersionName = latest.displayName ?? latest.fileName ?? null;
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
          // Skip failed checks for individual mods
        }
      }

      return reply.send({ success: true, data: { checked: records.length, updatesAvailable } });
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

  // Update a specific mod to its latest version
  app.post(
    "/:serverId/mod-manager/update",
    { schema: { summary: "Update an installed mod to its latest version", description: "Update an installed mod to its latest version.", tags: ["Mod Plugins"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs }, requiredPermission: "mods.manage" },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const { filenames } = request.body as { filenames?: string[] };
      const userId = request.user.userId;

      if (!filenames?.length) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "filenames array is required");
      }

      const server = await ensureServerAccess(serverId, userId, "mods.manage", reply, request.user);
      if (!server) return reply;
      const modManager = ensureModManagerEnabled(server, reply);
      if (!modManager) return reply;

      let settings: any;
      try {
        settings = await getModManagerSettings();
      } catch (error: any) {
        return apiError(reply, 409, ErrorCodes.MOD_PROVIDER_API_KEY_MISSING, error?.message || "Missing provider API key");
      }

      const results: { filename: string; success: boolean; error?: string }[] = [];

      for (const filename of filenames) {
        try {
          const record = await prisma.installedMod.findFirst({
            where: { serverId, filename, type: { in: ["mod", "datapack", "modpack"] } },
          });
          if (!record || !record.latestVersionId) {
            results.push({ filename, success: false, error: "No update info available" });
            continue;
          }

          const providerConfig = await loadProviderConfig(record.provider);
          if (!providerConfig) {
            results.push({ filename, success: false, error: "Provider not found" });
            continue;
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
          } else if (record.provider === "curseforge") {
            const fileEndpoint = providerConfig.endpoints.file || "/v1/mods/{projectId}/files/{fileId}";
            const fUrl = `${baseUrl}${fileEndpoint.replace("{projectId}", encodeURIComponent(record.projectId)).replace("{fileId}", encodeURIComponent(record.latestVersionId))}`;
            const fRes = await fetchWithTimeout(fUrl, { headers });
            if (!fRes.ok) throw new Error("Failed to fetch file info");
            const fData = (await fRes.json()) as any;
            downloadUrl = fData.data?.downloadUrl ?? "";
            newFilename = fData.data?.fileName ?? "";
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
            results.push({ filename, success: false, error: "Could not resolve download" });
            continue;
          }

          // Determine target directory from type
          const targetValue = record.type === "datapack" ? "datapacks" : record.type === "modpack" ? "modpacks" : "mods";
          const normalizedBase = resolveTemplatePath(modManager.paths?.[targetValue], targetValue);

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

          results.push({ filename, success: true });
        } catch (error: any) {
          results.push({ filename, success: false, error: error?.message || "Update failed" });
        }
      }

      reply.send({ success: true, data: results });

      // Emit SSE event for mod update completion
      const gateway = (app as any).wsGateway;
      if (gateway?.pushToAdminSubscribers) {
        gateway.pushToAdminSubscribers('mod_update_complete', {
          serverId,
          results: results.map((r: { filename: string; success: boolean }) => ({ filename: r.filename, success: r.success })),
          timestamp: Date.now(),
        });
      }
      if (gateway?.pushToGlobalSubscribers) {
        gateway.pushToGlobalSubscribers('mod_update_complete', {
          serverId,
          results: results.map((r: { filename: string; success: boolean }) => ({ filename: r.filename, success: r.success })),
          timestamp: Date.now(),
        });
      }

      return reply;
    }
  );

  // Update a specific plugin to its latest version
  app.post(
    "/:serverId/plugin-manager/update",
    { schema: { summary: "Update an installed plugin to its latest version", description: "Update an installed plugin to its latest version.", tags: ["Mod Plugins"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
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
      const results: { filename: string; success: boolean; error?: string }[] = [];

      for (const filename of filenames) {
        try {
          const record = await prisma.installedMod.findFirst({
            where: { serverId, filename, type: "plugin" },
          });
          if (!record || !record.latestVersionId) {
            results.push({ filename, success: false, error: "No update info available" });
            continue;
          }

          const providerConfig = await loadPluginProviderConfig(record.provider);
          if (!providerConfig) {
            results.push({ filename, success: false, error: "Provider not found" });
            continue;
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
            results.push({ filename, success: false, error: "Could not resolve download" });
            continue;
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

          results.push({ filename, success: true });
        } catch (error: any) {
          results.push({ filename, success: false, error: error?.message || "Update failed" });
        }
      }

      // Broadcast plugin_update_complete event
      const wsGatewayPluginUpdate = (app as any).wsGateway;
      if (wsGatewayPluginUpdate?.pushToAdminSubscribers) {
        wsGatewayPluginUpdate.pushToAdminSubscribers('plugin_update_complete', {
          type: 'plugin_update_complete',
          serverId,
          updatedBy: userId,
          timestamp: new Date().toISOString(),
        });
      }
      if (wsGatewayPluginUpdate?.pushToGlobalSubscribers) {
        wsGatewayPluginUpdate.pushToGlobalSubscribers('plugin_update_complete', {
          type: 'plugin_update_complete',
          serverId,
          updatedBy: userId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply.send({ success: true, data: results });
    }
  );

  // Download server file
}
