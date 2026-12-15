import type { FastifyReply } from "fastify";
import { describeError } from '../../utils/describe-error.js';
import { normalizeRequestPath } from "../../lib/path-validation.js";
import { promises as fs } from "fs";
import path from "path";
import { captureSystemError } from "../../services/error-logger.js";
import { fetchWithTimeout } from "../../lib/http-fetch.js";
import { apiError } from "../../lib/http-error.js";
import { ErrorCodes } from "../../shared-types.js";
import { patchTemplateForRuntime } from "../../lib/template-runtime.js";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(path.dirname(__filename));

export const modManagerProviders = new Map<string, string>(
  [
    ["curseforge", path.resolve(__dirname, "../mod-manager/curseforge.json")],
    ["modrinth", path.resolve(__dirname, "../mod-manager/modrinth.json")],
    ["metamod", path.resolve(__dirname, "../mod-manager/metamod.json")],
    ["counterstrikesharp", path.resolve(__dirname, "../mod-manager/counterstrikesharp.json")],
    ["sourcemod", path.resolve(__dirname, "../mod-manager/sourcemod.json")],
  ] as const
);
export const cs2FrameworkProviders = new Map<string, string>(
  [
    ["metamod", path.resolve(__dirname, "../mod-manager/metamod.json")],
    ["counterstrikesharp", path.resolve(__dirname, "../mod-manager/counterstrikesharp.json")],
    ["sourcemod", path.resolve(__dirname, "../mod-manager/sourcemod.json")],
  ] as const
);
export const pluginManagerProviders = new Map<string, string>(
  [
    ["modrinth", path.resolve(__dirname, "../mod-manager/modrinth.json")],
    ["spigot", path.resolve(__dirname, "../mod-manager/spigot.json")],
    ["spiget", path.resolve(__dirname, "../mod-manager/spigot.json")],
    ["paper", path.resolve(__dirname, "../mod-manager/paper.json")],
  ] as const
);


export const loadProviderConfig = async (provider: string) => {
  const configPath = modManagerProviders.get(provider);
  if (!configPath) {
    return null;
  }
  try {
    const raw = await fs.readFile(configPath, "utf8");
    return JSON.parse(raw) as {
      id: string;
      name: string;
      baseUrl: string;
      headers: Record<string, string>;
      endpoints: Record<string, string>;
    };
  } catch (error: any) {
    captureSystemError({
      level: 'error',
      component: 'ServerRoutes',
      message: `Failed to load mod-manager provider config '${provider}': ${describeError(error)}`,
      stack: error?.stack,
    }).catch(() => {});
    return null;
  }
};
export const loadCs2ProviderConfig = async (provider: string) => {
  const configPath = cs2FrameworkProviders.get(provider);
  if (!configPath) {
    return null;
  }
  try {
    const raw = await fs.readFile(configPath, "utf8");
    return JSON.parse(raw) as {
      id: string;
      name: string;
      baseUrl: string;
      headers: Record<string, string>;
      endpoints: Record<string, string>;
    };
  } catch (error: any) {
    captureSystemError({
      level: 'error',
      component: 'ServerRoutes',
      message: `Failed to load CS2 framework provider config '${provider}': ${describeError(error)}`,
      stack: error?.stack,
    }).catch(() => {});
    return null;
  }
};
export const loadPluginProviderConfig = async (provider: string) => {
  const configPath = pluginManagerProviders.get(provider);
  if (!configPath) {
    return null;
  }
  try {
    const raw = await fs.readFile(configPath, "utf8");
    return JSON.parse(raw) as {
      id: string;
      name: string;
      baseUrl: string;
      headers: Record<string, string>;
      endpoints: Record<string, string>;
    };
  } catch (error: any) {
    captureSystemError({
      level: 'error',
      component: 'ServerRoutes',
      message: `Failed to load plugin-manager provider config '${provider}': ${describeError(error)}`,
      stack: error?.stack,
    }).catch(() => {});
    return null;
  }
};

export const buildProviderHeaders = (providerConfig: {
  headers: Record<string, string>;
}, settings: { curseforgeApiKey: string | null; modrinthApiKey: string | null }) => {
  const headers: Record<string, string> = {};
  Object.entries(providerConfig.headers || {}).forEach(([key, value]) => {
    if (value.includes("{{CURSEFORGE_API_KEY}}")) {
      if (!settings.curseforgeApiKey) {
        throw new Error("CurseForge API key not configured");
      }
      headers[key] = value.replace("{{CURSEFORGE_API_KEY}}", settings.curseforgeApiKey);
    } else if (value.includes("{{MODRINTH_API_KEY}}")) {
      if (!settings.modrinthApiKey) {
        throw new Error("Modrinth API key not configured");
      }
      headers[key] = value.replace("{{MODRINTH_API_KEY}}", settings.modrinthApiKey);
    } else {
      headers[key] = value;
    }
  });
  return headers;
};

export type ModManagerTarget = "mods" | "datapacks" | "modpacks";
export type NormalizedModManagerProvider = {
  id: string;
  label?: string;
  game?: string;
  targets?: ModManagerTarget[];
  curseforge?: {
    gameId?: string;
    gameSlug?: string;
    classIds?: Partial<Record<ModManagerTarget, string>>;
    classSlugs?: Partial<Record<ModManagerTarget, string>>;
    modLoaderMap?: Record<string, string>;
  };
};
export type NormalizedModManager = {
  providers: NormalizedModManagerProvider[];
  paths?: { mods?: string; datapacks?: string; modpacks?: string };
  targets?: ModManagerTarget[];
};

export const modManagerDefaultTargets: ModManagerTarget[] = ["mods", "datapacks", "modpacks"];

class SimpleLRU<K, V> extends Map<K, V> {
  private maxSize: number;
  constructor(maxSize: number) { super(); this.maxSize = maxSize; }
  set(key: K, value: V): this {
    if (this.size >= this.maxSize && !this.has(key)) {
      const firstKey = this.keys().next().value;
      if (firstKey !== undefined) {
        this.delete(firstKey);
      }
    }
    return super.set(key, value);
  }
}

export const curseforgeGameIdCache = new SimpleLRU<string, string>(1000);
export const curseforgeClassIdCache = new SimpleLRU<string, string>(1000);

export const normalizeTargetValue = (value: unknown): ModManagerTarget | null => {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "mods" || normalized === "datapacks" || normalized === "modpacks") {
    return normalized;
  }
  return null;
};

export const normalizeTargetList = (value: unknown): ModManagerTarget[] => {
  if (!Array.isArray(value)) return [];
  const normalized = value
    .map((entry) => normalizeTargetValue(entry))
    .filter((entry): entry is ModManagerTarget => Boolean(entry));
  return Array.from(new Set(normalized));
};

export const normalizeCurseforgeIdMap = (
  value: unknown
): Partial<Record<ModManagerTarget, string>> | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const next: Partial<Record<ModManagerTarget, string>> = {};
  for (const [rawKey, rawValue] of Object.entries(value as Record<string, unknown>)) {
    const key = normalizeTargetValue(rawKey);
    if (!key) continue;
    const normalizedValue =
      typeof rawValue === "number"
        ? String(rawValue)
        : typeof rawValue === "string"
          ? rawValue.trim()
          : "";
    if (!normalizedValue) continue;
    next[key] = normalizedValue;
  }
  return Object.keys(next).length ? next : undefined;
};

export const normalizeModLoaderMap = (value: unknown): Record<string, string> | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const entries = Object.entries(value as Record<string, unknown>)
    .map(([loader, mapped]) => {
      const normalizedLoader = loader.trim().toLowerCase();
      const normalizedMapped =
        typeof mapped === "number"
          ? String(mapped)
          : typeof mapped === "string"
            ? mapped.trim()
            : "";
      if (!normalizedLoader || !normalizedMapped) return null;
      return [normalizedLoader, normalizedMapped] as const;
    })
    .filter((entry): entry is readonly [string, string] => Boolean(entry));
  if (!entries.length) return undefined;
  return Object.fromEntries(entries);
};

export const normalizeModManagerProvider = (value: unknown): NormalizedModManagerProvider | null => {
  if (typeof value === "string") {
    const id = value.trim().toLowerCase();
    return id ? { id } : null;
  }
  if (!value || typeof value !== "object") return null;
  const source = value as Record<string, unknown>;
  const idRaw = source.id ?? source.provider;
  if (typeof idRaw !== "string" || !idRaw.trim()) return null;
  const id = idRaw.trim().toLowerCase();
  const game =
    typeof source.game === "string" && source.game.trim()
      ? source.game.trim().toLowerCase()
      : undefined;
  const label =
    typeof source.label === "string" && source.label.trim()
      ? source.label.trim()
      : undefined;

  const curseforge =
    source.curseforge && typeof source.curseforge === "object"
      ? (source.curseforge as Record<string, unknown>)
      : null;
  const gameIdRaw = curseforge?.gameId;
  const gameId =
    typeof gameIdRaw === "number"
      ? String(gameIdRaw)
      : typeof gameIdRaw === "string" && gameIdRaw.trim()
        ? gameIdRaw.trim()
        : undefined;
  const gameSlugRaw = curseforge?.gameSlug ?? game;
  const gameSlug =
    typeof gameSlugRaw === "string" && gameSlugRaw.trim()
      ? gameSlugRaw.trim().toLowerCase()
      : undefined;
  const classIds = normalizeCurseforgeIdMap(curseforge?.classIds);
  const classSlugs = normalizeCurseforgeIdMap(curseforge?.classSlugs);
  const modLoaderMap = normalizeModLoaderMap(curseforge?.modLoaderMap);

  return {
    id,
    label,
    game,
    targets: normalizeTargetList(source.targets),
    ...(gameId || gameSlug || classIds || classSlugs || modLoaderMap
      ? {
          curseforge: {
            ...(gameId ? { gameId } : {}),
            ...(gameSlug ? { gameSlug } : {}),
            ...(classIds ? { classIds } : {}),
            ...(classSlugs ? { classSlugs } : {}),
            ...(modLoaderMap ? { modLoaderMap } : {}),
          },
        }
      : {}),
  };
};

export const resolveEnabledModManager = (modManager: unknown): NormalizedModManager | null => {
  if (!modManager || typeof modManager !== "object") {
    return null;
  }
  const source = modManager as Record<string, unknown>;
  const providers = Array.isArray(source.providers)
    ? source.providers
        .map((entry) => normalizeModManagerProvider(entry))
        .filter((entry): entry is NormalizedModManagerProvider => Boolean(entry))
    : [];
  if (!providers.length) {
    return null;
  }
  const paths =
    source.paths && typeof source.paths === "object"
      ? (source.paths as { mods?: string; datapacks?: string; modpacks?: string })
      : undefined;
  const targets = normalizeTargetList(source.targets);
  return {
    providers,
    ...(paths ? { paths } : {}),
    ...(targets.length ? { targets } : {}),
  };
};

export const resolveModManagerProvider = (
  modManager: NormalizedModManager,
  provider: string,
  game?: string
) => {
  const providerId = provider.trim().toLowerCase();
  const requestedGame = game?.trim().toLowerCase() || undefined;
  const matches = modManager.providers.filter((entry) => entry.id === providerId);
  if (!matches.length) return null;
  if (requestedGame) {
    return matches.find((entry) => entry.game === requestedGame) ?? null;
  }
  return matches.find((entry) => !entry.game) ?? matches[0];
};

export const getProviderTargets = (
  modManager: NormalizedModManager,
  providerEntry: NormalizedModManagerProvider
) =>
  providerEntry.targets?.length
    ? providerEntry.targets
    : modManager.targets?.length
      ? modManager.targets
      : modManagerDefaultTargets;

export const resolveCurseforgeGameId = async (
  providerConfig: { endpoints: Record<string, string> },
  providerEntry: NormalizedModManagerProvider,
  baseUrl: string,
  headers: Record<string, string>
) => {
  const explicitGameId = providerEntry.curseforge?.gameId;
  if (explicitGameId) {
    return explicitGameId;
  }

  const gameSlug = providerEntry.curseforge?.gameSlug || providerEntry.game;
  if (!gameSlug || gameSlug === "minecraft") {
    return "432";
  }
  if (curseforgeGameIdCache.has(gameSlug)) {
    return curseforgeGameIdCache.get(gameSlug) as string;
  }

  const endpoint = providerConfig.endpoints.games || "/v1/games";
  const pageSize = 50;
  for (let index = 0; index <= 5000; index += pageSize) {
    const params = new URLSearchParams({
      index: String(index),
      pageSize: String(pageSize),
    });
    const response = await fetchWithTimeout(`${baseUrl}${endpoint}?${params.toString()}`, { headers });
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`CurseForge game lookup failed: ${body}`);
    }
    const payload = (await response.json()) as any;
    const games = Array.isArray(payload?.data) ? payload.data : [];
    if (!games.length) {
      break;
    }
    const match = games.find((entry: any) => {
      const slug = typeof entry?.slug === "string" ? entry.slug.toLowerCase() : "";
      const name = typeof entry?.name === "string" ? entry.name.toLowerCase() : "";
      return slug === gameSlug || name === gameSlug;
    });
    const matchId =
      match?.id !== undefined && match?.id !== null
        ? String(match.id).trim()
        : match?.gameId !== undefined && match?.gameId !== null
          ? String(match.gameId).trim()
          : "";
    if (matchId) {
      curseforgeGameIdCache.set(gameSlug, matchId);
      return matchId;
    }
    if (games.length < pageSize) {
      break;
    }
  }

  throw new Error(
    `Unable to resolve CurseForge game '${gameSlug}'. Configure providers[].curseforge.gameId explicitly.`
  );
};

export const resolveCurseforgeClassId = async (
  providerConfig: { endpoints: Record<string, string> },
  providerEntry: NormalizedModManagerProvider,
  target: ModManagerTarget,
  gameId: string,
  baseUrl: string,
  headers: Record<string, string>
) => {
  const explicitClassId = providerEntry.curseforge?.classIds?.[target];
  if (explicitClassId) {
    return explicitClassId;
  }

  if (gameId === "432") {
    const minecraftDefaults: Record<ModManagerTarget, string> = {
      mods: "6",
      datapacks: "512",
      modpacks: "4471",
    };
    return minecraftDefaults[target];
  }

  const classSlug = providerEntry.curseforge?.classSlugs?.[target];
  if (!classSlug) {
    return undefined;
  }

  const cacheKey = `${gameId}:${classSlug}`;
  if (curseforgeClassIdCache.has(cacheKey)) {
    return curseforgeClassIdCache.get(cacheKey);
  }

  const endpoint = providerConfig.endpoints.categories || "/v1/categories";
  const params = new URLSearchParams({
    gameId,
    classesOnly: "true",
  });
  const response = await fetchWithTimeout(`${baseUrl}${endpoint}?${params.toString()}`, { headers });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`CurseForge category lookup failed: ${body}`);
  }
  const payload = (await response.json()) as any;
  const categories = Array.isArray(payload?.data) ? payload.data : [];
  const match = categories.find((entry: any) => {
    const slug = typeof entry?.slug === "string" ? entry.slug.toLowerCase() : "";
    const name = typeof entry?.name === "string" ? entry.name.toLowerCase() : "";
    return slug === classSlug || name === classSlug;
  });
  const matchId =
    match?.id !== undefined && match?.id !== null
      ? String(match.id).trim()
      : match?.classId !== undefined && match?.classId !== null
        ? String(match.classId).trim()
        : "";
  if (!matchId) {
    throw new Error(`CurseForge class '${classSlug}' not found for game '${gameId}'`);
  }
  curseforgeClassIdCache.set(cacheKey, matchId);
  return matchId;
};

export const resolveCurseforgeLoaderType = (
  providerEntry: NormalizedModManagerProvider,
  gameId: string,
  loader: string
) => {
  const loaderKey = loader.trim().toLowerCase();
  if (!loaderKey) return undefined;
  const defaultLoaderMap =
    gameId === "432"
      ? {
          forge: "1",
          neoforge: "20",
          fabric: "4",
          quilt: "5",
        }
      : {};
  const providerMap = providerEntry.curseforge?.modLoaderMap ?? {};
  return providerMap[loaderKey] ?? defaultLoaderMap[loaderKey as keyof typeof defaultLoaderMap];
};

export const ensureModManagerEnabled = (server: any, reply: FastifyReply) => {
  // Keep mod manager checks aligned with the runtime template patching used for Hytale.
  const runtimeTemplate = patchTemplateForRuntime(server.template);
  const modManager = resolveEnabledModManager(runtimeTemplate?.features?.modManager);
  if (!modManager) {
    apiError(reply, 409, ErrorCodes.SERVER_MOD_MANAGER_NOT_ENABLED, "Mod manager not enabled for this template");
    return null;
  }
  return modManager;
};
export const ensureCs2FrameworkEnabled = (server: any, reply: FastifyReply) => {
  const templateName = String(server.template?.name || "").toLowerCase();
  const isCs2 =
    templateName.includes("counter-strike 2") ||
    templateName.includes("counter strike 2") ||
    templateName.includes("cs2") ||
    templateName.includes("counter--strike2");
  if (!isCs2) {
    const mm = resolveEnabledModManager(server.template?.features?.modManager);
    if (mm) {
      const hasCs2 = mm.providers.some((p) => cs2FrameworkProviders.has(p.id));
      if (!hasCs2) {
        apiError(reply, 409, ErrorCodes.SERVER_CS2_FRAMEWORK_NOT_ENABLED, "CS2 framework manager not enabled for this template");
        return null;
      }
      return mm;
    }
    apiError(reply, 409, ErrorCodes.SERVER_CS2_FRAMEWORK_NOT_ENABLED, "CS2 framework manager not enabled for this template");
    return null;
  }
  return { providers: [{ id: "metamod" }, { id: "counterstrikesharp" }, { id: "sourcemod" }] } as any;
};
export const ensurePluginManagerEnabled = (server: any, reply: FastifyReply) => {
  const pluginManager = server.template?.features?.pluginManager;
  if (
    !pluginManager ||
    !Array.isArray(pluginManager.providers) ||
    pluginManager.providers.length === 0
  ) {
    apiError(reply, 409, ErrorCodes.SERVER_PLUGIN_MANAGER_NOT_ENABLED, "Plugin manager not enabled for this template");
    return null;
  }
  return pluginManager as {
    providers: string[];
    paths?: { plugins?: string };
  };
};

export const extractGameVersion = (environment: any) => {
  if (!environment || typeof environment !== "object") return null;
  const candidates = [
    "MC_VERSION",
    "MINECRAFT_VERSION",
    "GAME_VERSION",
    "SERVER_VERSION",
    "VERSION",
  ];
  for (const key of candidates) {
    const value = (environment as Record<string, unknown>)[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return null;
};
export const resolveTemplatePath = (pathValue?: string, target?: string) => {
  if (pathValue) {
    return normalizeRequestPath(pathValue);
  }
  const safeTarget = target ? target.replace(/[^a-z0-9_-]/gi, "") : "mods";
  return normalizeRequestPath(`/${safeTarget}`);
};
export const sanitizeFilename = (value: string) => value.replace(/[^a-z0-9._-]/gi, "_");

/**
 * Resolve actual download URL + filename for Spigot resources.
 * Spigot version-specific download endpoints redirect to spigotmc.org which blocks programmatic access.
 * We prefer externalUrl from resource metadata, fallback to generic /download endpoint (cdn.spiget.org).
 */
export const resolveSpigotDownload = async (
  baseUrl: string,
  headers: Record<string, string>,
  projectId: string,
  versionId: string
): Promise<{ downloadUrl: string; filename: string }> => {
  const resourceUrl = `${baseUrl}/v2/resources/${encodeURIComponent(projectId)}`;
  const resourceRes = await fetchWithTimeout(resourceUrl, { headers });
  let externalUrl = "";
  if (resourceRes.ok) {
    const data = (await resourceRes.json()) as any;
    externalUrl = data?.file?.externalUrl || "";
  }
  const downloadUrl = externalUrl || `${baseUrl}/v2/resources/${encodeURIComponent(projectId)}/download`;
  const safeName = sanitizeFilename(String(versionId));
  return { downloadUrl, filename: `spigot-${projectId}-${safeName}.jar` };
};
/**
 * Resolve actual download URL + filename for Paper (Hangar) resources.
 * Many Hangar plugins have downloadUrl: null with only externalUrl pointing to GitHub release pages.
 * We resolve GitHub release URLs to actual .jar asset download URLs via GitHub API.
 */
export const resolvePaperDownload = async (
  baseUrl: string,
  headers: Record<string, string>,
  projectId: string,
  versionId: string
): Promise<{ downloadUrl: string; filename: string }> => {
  const rawProjectId = decodeURIComponent(String(projectId));
  const parts = rawProjectId.split("/");
  if (parts.length < 2) return { downloadUrl: "", filename: "" };
  const slug = parts[0];
  const encodedProjectId = parts.map(encodeURIComponent).join("/");

  // Try the standard Hangar download endpoint first
  const hangarUrl = `${baseUrl}/api/v1/projects/${encodedProjectId}/versions/${encodeURIComponent(versionId)}/PAPER/download`;
  let downloadUrl = "";
  let filename = `${slug}-${versionId}.jar`;

  try {
    const headRes = await fetchWithTimeout(hangarUrl, { headers, redirect: "manual" });
    if (headRes.status >= 200 && headRes.status < 400) {
      return { downloadUrl: hangarUrl, filename };
    }
  } catch {
    // Ignore and fall back to metadata/external URL resolution.
  }

  // Fetch version metadata to check for externalUrl
  const vUrl = `${baseUrl}/api/v1/projects/${encodeURIComponent(slug)}/versions/${encodeURIComponent(versionId)}`;
  const vRes = await fetchWithTimeout(vUrl, { headers });
  if (!vRes.ok) return { downloadUrl: "", filename };
  const vData = (await vRes.json()) as any;
  const platformDl = vData?.downloads?.PAPER;

  if (platformDl?.downloadUrl) {
    downloadUrl = platformDl.downloadUrl.startsWith("http")
      ? platformDl.downloadUrl
      : `${baseUrl}${platformDl.downloadUrl}`;
  } else if (platformDl?.externalUrl) {
    // Resolve GitHub release URLs to actual asset download
    const ghMatch = platformDl.externalUrl.match(
      /github\.com\/([^/]+)\/([^/]+)\/releases\/tag\/([^/?#]+)/
    );
    if (ghMatch) {
      const ghApiUrl = `https://api.github.com/repos/${ghMatch[1]}/${ghMatch[2]}/releases/tags/${ghMatch[3]}`;
      try {
        const ghRes = await fetchWithTimeout(ghApiUrl, { headers: { "User-Agent": "CatalystPluginManager/1.0" } });
        if (ghRes.ok) {
          const ghData = (await ghRes.json()) as any;
          const jarAsset = (ghData.assets || []).find((a: any) => a.name?.endsWith(".jar"));
          if (jarAsset) {
            downloadUrl = jarAsset.browser_download_url;
            filename = jarAsset.name;
          }
        }
      } catch {
        // Ignore GitHub resolution errors and use the external URL directly.
      }
    }
    if (!downloadUrl) downloadUrl = platformDl.externalUrl;
  }

  return { downloadUrl, filename };
};

export const resolveGitHubAsset = async (
  repo: string,
  tag: string,
  assetPattern: string,
  assetExcludePattern?: string
): Promise<{ downloadUrl: string; filename: string; tagName: string }> => {
  const apiUrl = `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`;
  const res = await fetchWithTimeout(apiUrl, {
    headers: { "User-Agent": "CatalystPluginManager/1.0", Accept: "application/vnd.github+json" },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub release lookup failed for ${repo}@${tag}: ${body}`);
  }
  const data = (await res.json()) as any;
  const assets: any[] = data?.assets || [];
  const pattern = new RegExp(assetPattern, "i");
  const exclude = assetExcludePattern ? new RegExp(assetExcludePattern, "i") : null;
  let match = assets.find((a: any) => pattern.test(a.name || "") && (!exclude || !exclude.test(a.name || "")));
  if (!match) {
    match = assets.find((a: any) => !exclude || !exclude.test(a.name || ""));
  }
  if (!match?.browser_download_url || !match?.name) {
    throw new Error(`No matching asset for ${repo}@${tag} (pattern ${assetPattern})`);
  }
  return { downloadUrl: match.browser_download_url as string, filename: match.name as string, tagName: data.tag_name as string };
};

export const fetchGitHubReleases = async (
  repo: string,
  page: number,
  perPage: number,
  search?: string
): Promise<{ releases: any[]; totalCount?: number }> => {
  const params = new URLSearchParams({ per_page: String(perPage), page: String(page) });
  const url = `https://api.github.com/repos/${repo}/releases?${params.toString()}`;
  const res = await fetchWithTimeout(url, {
    headers: { "User-Agent": "CatalystPluginManager/1.0", Accept: "application/vnd.github+json" },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub releases lookup failed for ${repo}: ${body}`);
  }
  let releases: any[] = (await res.json()) as any[];
  if (search) {
    const needle = search.toLowerCase();
    releases = releases.filter((r: any) => String(r.tag_name || "").toLowerCase().includes(needle) || String(r.name || "").toLowerCase().includes(needle) || String(r.body || "").toLowerCase().includes(needle));
  }
  return { releases, totalCount: releases.length };
};

/**
 * Download a file with appropriate headers — only sends provider-specific API headers
 * when the URL belongs to the provider's base domain. Uses generic headers for external URLs.
 */
export const fetchDownload = async (
  downloadUrl: string,
  providerBaseUrl: string,
  providerHeaders: Record<string, string>
): Promise<Response> => {
  const dlHeaders = downloadUrl.startsWith(providerBaseUrl)
    ? providerHeaders
    : { "User-Agent": "CatalystPluginManager/1.0" };
  return fetchWithTimeout(downloadUrl, { headers: dlHeaders, redirect: "follow" });
};

