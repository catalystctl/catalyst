import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { prisma } from "../../db.js";
import { createAuditLog } from '../../middleware/audit.js';
import { ModManagerTarget, buildProviderHeaders, ensureModManagerEnabled, ensureServerAccess, extractGameVersion, fileRateLimitMax, fileRateLimitWindowMs, getModManagerSettings, getProviderTargets, loadProviderConfig, normalizeTargetValue, path, resolveCurseforgeClassId, validateAndNormalizePath, resolveCurseforgeGameId, resolveCurseforgeLoaderType, resolveModManagerProvider, resolveModrinthGameVersion, resolvePaperDownload, resolveSpigotDownload, resolveTemplatePath, sanitizeFilename } from './_helpers.js';
import { apiError } from "../../lib/http-error.js";
import { ErrorCodes } from "../../shared-types.js";
import { buildModrinthSearchParams, CURSEFORGE_SORT_FIELDS, normalizeModSort, parseCategoryList } from "../../lib/mod-manager-search.js";
import { fetchModrinthCategories } from "../../services/modrinth-categories.js";
import { fetchWithTimeout } from "../../lib/http-fetch.js";
import type { ModPluginsContext } from './mod-plugins-shared.js';
import {
  getUpdateJob,
  startUpdateJob,
  updateJobProgressResponseSchema,
  updateJobStartResponseSchema,
} from '../../services/mod-update-jobs.js';

export async function modManagerRoutes(app: FastifyInstance, ctx: ModPluginsContext) {
  const { tunnelFileOp, listInstalledItems } = ctx;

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
        const files = await listInstalledItems(server, normalizedBase, { serverId });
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

  // Start a background update of specific mods to their latest versions.
  app.post(
    "/:serverId/mod-manager/update",
    { schema: { summary: "Update installed mods to their latest version", description: "Start a background job that updates the selected mods to their latest versions.", tags: ["Mod Plugins"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 202: updateJobStartResponseSchema } },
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

      const gateway = (app as any).wsGateway;
      const job = startUpdateJob({
        kind: 'mod',
        serverId,
        filenames,
        runOne: async (filename) => {
          try {
            const record = await prisma.installedMod.findFirst({
              where: { serverId, filename, type: { in: ["mod", "datapack", "modpack"] } },
            });
            if (!record || !record.latestVersionId) {
              return { filename, success: false, error: "No update info available" };
            }

            const providerConfig = await loadProviderConfig(record.provider);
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
              return { filename, success: false, error: "Could not resolve download" };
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

            return { filename, success: true };
          } catch (error: any) {
            return { filename, success: false, error: error?.message || "Update failed" };
          }
        },
        onComplete: (finished) => {
          const results = finished.results.map((r) => ({ filename: r.filename, success: r.success }));
          if (gateway?.pushToAdminSubscribers) {
            gateway.pushToAdminSubscribers('mod_update_complete', {
              serverId,
              results,
              timestamp: Date.now(),
            });
          }
          if (gateway?.pushToGlobalSubscribers) {
            gateway.pushToGlobalSubscribers('mod_update_complete', {
              serverId,
              results,
              timestamp: Date.now(),
            });
          }
        },
      });

      return reply.status(202).send({ success: true, data: { jobId: job.id, status: job.status, total: job.total } });
    }
  );

  // Poll progress of a background mod update job.
  app.get(
    "/:serverId/mod-manager/update/:jobId",
    { schema: { summary: "Get mod update job progress", description: "Status of a background mod update job.", tags: ["Mod Plugins"], params: { type: "object", required: ['serverId', 'jobId'], properties: { serverId: { type: "string" }, jobId: { type: "string" } } }, response: { 200: updateJobProgressResponseSchema } },
      onRequest: [app.authenticate],
      config: { requiredPermission: "server.read" },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId, jobId } = request.params as { serverId: string; jobId: string };
      const server = await ensureServerAccess(serverId, request.user.userId, "server.read", reply, request.user);
      if (!server) return reply;
      const job = getUpdateJob('mod', serverId, jobId);
      if (!job) {
        return apiError(reply, 404, ErrorCodes.NOT_FOUND, "Update job not found");
      }
      return reply.send({ success: true, data: job });
    }
  );
}
