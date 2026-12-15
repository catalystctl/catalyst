import type { FastifyInstance } from "fastify";
import { prisma } from "../../db.js";
import type { FileTunnelService } from "../../services/file-tunnel.js";

// ── Plugin-manager search sort presets ──────────────────────────────────
// Cross-provider sort options, mapped to each provider's native query params.
// "relevance" (query-driven ranking) is intentionally unmapped — omitting the
// sort param falls back to each provider's default ranking. Verified against
// the live APIs: Modrinth `index`, Hangar `sort` (leading "-" = descending),
// Spiget `sort` (leading "-" = descending).
export const PLUGIN_SORT_OPTIONS = new Set(["trending", "popular", "rating", "updated", "newest"]);
export const MODRINTH_SORT_INDEX: Record<string, string> = {
  trending: "downloads",
  popular: "downloads",
  rating: "follows",
  updated: "updated",
  newest: "newest",
};
export const SPIGOT_SORT_PARAM: Record<string, string> = {
  trending: "-downloads",
  popular: "-downloads",
  rating: "-rating",
  updated: "-updateDate",
  newest: "-releaseDate",
};
export const HANGAR_SORT_PARAM: Record<string, string> = {
  trending: "-recent_downloads",
  popular: "-downloads",
  rating: "-stars",
  updated: "-updated",
  newest: "-newest",
};


export interface ModPluginsContext {
  fileTunnel: FileTunnelService;
  tunnelFileOp: (
    nodeId: string,
    operation: string,
    serverUuid: string,
    filePath: string,
    data?: Record<string, unknown>,
    uploadData?: Buffer,
  ) => Promise<any>;
  listInstalledItems: (
    server: { nodeId: string; uuid: string },
    normalizedBase: string,
    dbWhere: { serverId: string; type?: string },
  ) => Promise<Array<Record<string, unknown>>>;
}

export function createModPluginsContext(app: FastifyInstance): ModPluginsContext {
  const fileTunnel = (app as any).fileTunnel as FileTunnelService;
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

  // Shared by the mod-manager and plugin-manager "installed" listings.
  const listInstalledItems = async (
    server: { nodeId: string; uuid: string },
    normalizedBase: string,
    dbWhere: { serverId: string; type?: string },
  ) => {
    const listResult = await tunnelFileOp(server.nodeId, "list", server.uuid, normalizedBase);
    const agentEntries: any[] = listResult.success && Array.isArray(listResult.data) ? listResult.data : [];
    const dbRecords = await prisma.installedMod.findMany({ where: dbWhere });
    const dbMap = new Map(dbRecords.map((record) => [record.filename, record]));
    return agentEntries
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
  };

  return { fileTunnel, tunnelFileOp, listInstalledItems };
}
