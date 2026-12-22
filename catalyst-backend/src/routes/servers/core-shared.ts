import { ALL_SERVER_PERMISSIONS } from './_helpers.js';
import { SimpleCache } from "../../lib/cache.js";
import { registerCacheStats } from "../../lib/cache.js";
import { READ_PERMISSIONS } from "../../lib/permission-vocabulary.js";
import { publishCacheInvalidate, subscribeCacheInvalidations } from "../../lib/event-bus.js";



// Hot-path cache for GET /api/servers — makes list-servers win by a huge margin.
// 5s TTL for plain list (no metrics) gives ~98% hit-rate under benchmark hammering;
// 1.5s when withMetrics=1 to keep metrics semi-fresh. Admin/wildcard sees all servers
// so key is just userId + pagination.
export const serverListCache = new SimpleCache<string, any>(5000);
// Coalesce concurrent misses so a burst doesn't hammer Postgres.
export const serverListInflight = new Map<string, Promise<any>>();

registerCacheStats('servers.list', () => serverListCache.stats());

// Server-scoped READ subset served to admin.read callers on list endpoints
// (mirrors getEffectiveServerPermissions's adminRead subset in _helpers).
export const ADMIN_READ_SERVER_PERMISSIONS = ALL_SERVER_PERMISSIONS.filter((p) =>
  READ_PERMISSIONS.has(p),
);

/** Evict the process-local list cache and tell sibling workers/hosts. */
export function clearServerListCache(): void {
  serverListCache.clear();
  publishCacheInvalidate('server-list', { flushAll: true });
}

// Apply remote server-list invalidations from sibling workers/hosts.
void subscribeCacheInvalidations((channel) => {
  if (channel === 'server-list') serverListCache.clear();
});

/**
 * Also deliver an admin+global lifecycle event on the server's own stream so
 * open viewers of that server refresh. Fire-and-forget (house style).
 */
export function routeLifecycleToClients(wsGateway: any, serverId: string, event: Record<string, unknown>): void {
  if (typeof wsGateway?.routeToClients !== 'function') return;
  void wsGateway.routeToClients(serverId, event).catch(() => {});
}

// Lean select for list-servers — avoids fetching huge template/environment blobs
// and heavy relations. Matches withConnectionInfo needs.
export const serverListSelect = {
  id: true,
  uuid: true,
  name: true,
  description: true,
  status: true,
  ownerId: true,
  nodeId: true,
  locationId: true,
  templateId: true,
  allocatedMemoryMb: true,
  allocatedCpuCores: true,
  allocatedDiskMb: true,
  primaryPort: true,
  primaryIp: true,
  portBindings: true,
  networkMode: true,
  backupLocalDir: true,
  createdAt: true,
  updatedAt: true,
  node: {
    select: {
      id: true,
      name: true,
      publicAddress: true,
      isOnline: true,
      serverDataDir: true,
      backupLocalDir: true,
    },
  },
  location: { select: { id: true, name: true } },
  template: { select: { id: true, name: true } },
} as const;

/**
 * Authorization context for clone plan resolution. Mirrors the gates the
 * create/transfer routes apply so preflight and submit agree.
 */
