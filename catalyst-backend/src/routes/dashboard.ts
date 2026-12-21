import { prisma } from '../db.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { SimpleCache } from '../lib/cache.js';
import { getUserAccessibleNodes, hasGrant } from '../lib/permissions.js';
import { flatPrincipalPermission, principalCacheShape } from '../lib/rbac/principal.js';
import { requestRbacPrincipal } from '../lib/rbac/request.js';
import { canNode, canServer, filterVisibleServers, visibleNodeIds } from '../lib/rbac/check.js';
import type { Principal } from '../lib/rbac/types.js';

// Per-viewer+permission-shape cache (10s TTL). A single-entry slot thrashed
// to 0% hit rate with two alternating users; a capped multi-entry map keeps
// every dashboard viewer's poll on-cache. Entries are pre-serialized
// response strings so warm hits skip re-stringification.
const dashboardCache = new SimpleCache<string, string>(10_000, 200);
// Recent-activity feed (5s TTL, key: viewer scope + limit). Polled by every
// open dashboard; entries are pre-serialized response strings.
const activityCache = new SimpleCache<string, string>(5_000, 200);

// /resources aggregates are viewer- and target-scoped. The single-entry cache
// is keyed by the complete compiled scope so one viewer's aggregate can never
// be served to another viewer or API key.
let resourcesCache: { key: string; data: any; timestamp: number } | null = null;
let resourcesRequest: { key: string; promise: Promise<any> } | null = null;
const RESOURCES_CACHE_TTL = 10_000;

function buildCacheKey(user: any, principal: Principal | null = null): string {
  const perms: string[] = [...(user?.permissions ?? [])].sort();
  const base = `${user?.userId ?? 'anon'}:${user?.apiKeyId ?? 'session'}:${perms.join(',')}`;
  return principal === null ? base : `${base}:${principalCacheShape(principal)}`;
}

export async function dashboardRoutes(app: FastifyInstance) {
  const authenticate = (app as any).authenticate;

  // Dashboard gates read the attached request Principal when present (exact
  // canonical match, intersected with the API-key ceiling, so targeted grants
  // are honored); the flat-array hasGrant path is the legacy/test fallback.
  // Node-access scoping itself goes through getUserAccessibleNodes, which
  // already resolves the compiled principal.
  const checkPerm = (request: FastifyRequest, permission: string): boolean => {
    const principal = requestRbacPrincipal(request);
    if (principal !== null) return flatPrincipalPermission(principal, permission);
    return hasGrant((request.user as { permissions?: string[] } | undefined)?.permissions ?? [], permission);
  };

  const serveScopedStats = async (
    request: FastifyRequest,
    reply: FastifyReply,
    cacheKey: string,
  ): Promise<boolean> => {
    const principal = requestRbacPrincipal(request);
    if (principal === null) return false;
    const cached = dashboardCache.get(cacheKey);
    if (cached !== undefined) {
      reply.header('content-type', 'application/json; charset=utf-8');
      reply.send(cached);
      return true;
    }

    const isGlobalAdmin = flatPrincipalPermission(principal, 'admin.read');
    const [servers, nodes] = await Promise.all([
      prisma.server.findMany({ select: { id: true, nodeId: true, ownerId: true, status: true } }),
      prisma.node.findMany({ select: { id: true, isOnline: true } }),
    ]);
    const visibleServers = isGlobalAdmin
      ? servers
      : filterVisibleServers(principal, servers);
    const visibleNodeIdSet = isGlobalAdmin
      ? new Set(nodes.map((node) => node.id))
      : visibleNodeIds(principal, nodes, servers);
    const visibleNodes = nodes.filter((node) => visibleNodeIdSet.has(node.id));
    const alertServers = isGlobalAdmin
      ? servers
      : servers.filter((server) => canServer(principal, 'alert.read', server));
    const alertNodes = isGlobalAdmin
      ? nodes
      : nodes.filter((node) => canNode(principal, 'node.read', node.id));
    const serverIds = visibleServers.map((server) => server.id);
    const nodeIds = visibleNodes.map((node) => node.id);
    const alertServerIds = alertServers.map((server) => server.id);
    const alertNodeIds = alertNodes.map((node) => node.id);

    let alertWhere: Record<string, unknown>;
    if (isGlobalAdmin) {
      alertWhere = {};
    } else {
      const clauses: Array<Record<string, unknown>> = [];
      // Ownership is a user-side shortcut, never a capability inherited by a
      // scoped key. Targeted alert clauses below still admit owned alerts when
      // the key independently covers their server or node.
      if (principal.key === null || principal.key.allPermissions) {
        clauses.push({ userId: request.user.userId });
      }
      if (alertServerIds.length > 0) clauses.push({ serverId: { in: alertServerIds } });
      if (alertNodeIds.length > 0) clauses.push({ nodeId: { in: alertNodeIds } });
      if (flatPrincipalPermission(principal, 'settings.read')) {
        clauses.push({ serverId: null, nodeId: null });
      }
      if (clauses.length === 0) clauses.push({ id: { in: [] } });
      alertWhere = { OR: clauses };
    }

    const [serverCount, serversOnline, nodeCount, nodesOnline, alertCount, alertsUnacknowledged] = await Promise.all([
      prisma.server.count({ where: { id: { in: serverIds } } }),
      prisma.server.count({ where: { id: { in: serverIds }, status: 'running' } }),
      prisma.node.count({ where: { id: { in: nodeIds } } }),
      prisma.node.count({ where: { id: { in: nodeIds }, isOnline: true } }),
      prisma.alert.count({ where: alertWhere }),
      prisma.alert.count({ where: { ...alertWhere, resolved: false } }),
    ]);
    const responseStr = JSON.stringify({ data: {
      servers: serverCount,
      serversOnline,
      nodes: nodeCount,
      nodesOnline,
      alerts: alertCount,
      alertsUnacknowledged,
    } });
    dashboardCache.set(cacheKey, responseStr);
    reply.header('content-type', 'application/json; charset=utf-8');
    reply.send(responseStr);
    return true;
  };

  // Get dashboard statistics
  app.get(
    '/stats',
    { preHandler: authenticate, schema: { summary: 'Get dashboard statistics', description: 'Get permission-scoped dashboard counts.', tags: ['Dashboard'], response: { 200: { type: 'object', properties: { data: { type: 'object', properties: { servers: { type: 'integer' }, serversOnline: { type: 'integer' }, nodes: { type: 'integer' }, nodesOnline: { type: 'integer' }, alerts: { type: 'integer' }, alertsUnacknowledged: { type: 'integer' } } } } } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;
      const cacheKey = buildCacheKey(user, requestRbacPrincipal(request));
      if (await serveScopedStats(request, reply, cacheKey)) return;

      const cachedStats = dashboardCache.get(cacheKey);
      if (cachedStats !== undefined) {
        reply.header('content-type', 'application/json; charset=utf-8');
        return reply.send(cachedStats);
      }

      // Check if user has any relevant permission (via the request Principal
      // when attached, so targeted grants and the API-key ceiling apply).
      const canReadServers = checkPerm(request, 'server.read');
      const canReadNodes = checkPerm(request, 'node.read');
      const canReadAlerts = checkPerm(request, 'alert.read');
      // Global server counts: the read-everything admin tier sees the
      // panel-wide inventory just like the write tier. A bare server.read must
      // NOT. flatPrincipalPermission('admin.read') evaluates the compiled
      // read-admin set intersected with the API-key ceiling.
      const isGlobalAdmin = checkPerm(request, 'admin.read');
      const isAdmin = isGlobalAdmin;

      // Scope server counts to accessible servers unless the caller is an
      // admin-tier reader. server.read alone must NOT expose panel-wide
      // inventory.
      let serverWhere: Record<string, unknown>;
      if (isGlobalAdmin) {
        serverWhere = {};
      } else {
        const accessRows = await prisma.serverAccess.findMany({
          where: { userId: user.userId },
          select: { serverId: true },
        });
        const accessIds = accessRows.map((r) => r.serverId);
        // Include nodes the user is assigned to (node operators managing those hosts).
        const accessible = await getUserAccessibleNodes(prisma, user.userId);
        const orClauses: Array<Record<string, unknown>> = [{ ownerId: user.userId }];
        if (accessIds.length > 0) {
          orClauses.push({ id: { in: accessIds } });
        }
        if (accessible.hasWildcard) {
          // Node wildcard still does not mean global panel admin for inventory —
          // only count servers on assigned nodes when we have concrete ids; if
          // hasWildcard with empty nodeIds, fall back to owner+access only.
        } else if (accessible.nodeIds.length > 0) {
          orClauses.push({ nodeId: { in: accessible.nodeIds } });
        }
        serverWhere = { OR: orClauses };
      }

      // canReadServers kept for backward-compat of other UI gates; counts always scoped above.
      void canReadServers;

      const wantNodes = canReadNodes || isAdmin;
      const wantAlerts = canReadAlerts || isAdmin;

      // One round trip for the fleet-global counts (scalar subqueries)
      // instead of one count() query per figure. Scoped server counts below
      // still use Prisma's where builder for the per-user OR clauses.
      // $queryRaw resolves to the array of result rows — take the first row.
      const globalCounts =
        isGlobalAdmin || wantNodes || wantAlerts
          ? (
              await prisma.$queryRaw<Array<{
                servers: number;
                servers_online: number;
                nodes: number;
                nodes_online: number;
                alerts: number;
                alerts_unack: number;
              }>>`
                SELECT
                  (SELECT COUNT(*)::int FROM "Server") AS servers,
                  (SELECT COUNT(*)::int FROM "Server" WHERE status = 'running') AS servers_online,
                  (SELECT COUNT(*)::int FROM "Node") AS nodes,
                  (SELECT COUNT(*)::int FROM "Node" WHERE "isOnline" = true) AS nodes_online,
                  (SELECT COUNT(*)::int FROM "Alert") AS alerts,
                  (SELECT COUNT(*)::int FROM "Alert" WHERE resolved = false) AS alerts_unack
              `
            )[0]
          : null;

      // The ternary above guarantees a row whenever any of the three flags
      // is set, so the ?? 0 fallbacks below are unreachable-defensive only.
      const [serverCount, serversOnline] = isGlobalAdmin
        ? [globalCounts?.servers ?? 0, globalCounts?.servers_online ?? 0]
        : await Promise.all([
            prisma.server.count({ where: serverWhere }),
            prisma.server.count({ where: { ...serverWhere, status: 'running' } }),
          ]);
      const nodeCount = wantNodes ? globalCounts?.nodes ?? 0 : 0;
      const nodesOnline = wantNodes ? globalCounts?.nodes_online ?? 0 : 0;
      const alertCount = wantAlerts ? globalCounts?.alerts ?? 0 : 0;
      const alertsUnacknowledged = wantAlerts ? globalCounts?.alerts_unack ?? 0 : 0;

      const data = {
        servers: serverCount,
        serversOnline,
        nodes: nodeCount,
        nodesOnline,
        alerts: alertCount,
        alertsUnacknowledged,
      };

      const responseStr = JSON.stringify({ data });
      dashboardCache.set(cacheKey, responseStr);

      reply.header('content-type', 'application/json; charset=utf-8');
      return reply.send(responseStr);
    }
  );

  // Get recent activity
  app.get(
    '/activity',
    { preHandler: authenticate, schema: { summary: 'Get recent activity', description: 'Get recent permission-scoped audit activity.', tags: ['Dashboard'], querystring: { type: 'object', properties: { limit: { type: 'string' } } }, response: { 200: { type: 'object', properties: { data: { type: 'array', items: { type: 'object', additionalProperties: true } } } } } } },
    async (request: FastifyRequest<{ Querystring: { limit?: string } }>, reply: FastifyReply) => {
      const user = request.user;
      const limit = Math.min(20, parseInt(request.query.limit || '5', 10));
      // Global audit feed requires settings.read in the split vocabulary;
      // legacy admin.read expands to it. Own rows remain the fallback.
      const principal = requestRbacPrincipal(request);
      const isAdmin = principal !== null
        ? flatPrincipalPermission(principal, 'settings.read')
        : checkPerm(request, 'admin.read');

      const activityCacheKey = `${isAdmin ? 'admin' : 'user'}:${user.userId}:${user.apiKeyId ?? 'session'}:${limit}`;
      const cachedActivity = activityCache.get(activityCacheKey);
      if (cachedActivity !== undefined) {
        reply.header('content-type', 'application/json; charset=utf-8');
        return reply.send(cachedActivity);
      }

      // Get recent audit logs as activity. Select only fields used below;
      // audit details can contain comparatively large JSON payloads.
      const auditWhere = isAdmin ? {} : { userId: user.userId };

      const recentLogs = await prisma.auditLog.findMany({
        where: auditWhere,
        take: limit,
        orderBy: { timestamp: 'desc' },
        select: {
          id: true,
          action: true,
          resource: true,
          resourceId: true,
          details: true,
          timestamp: true,
        },
      });

      const activities = recentLogs.map((log) => {
        const timeAgo = getTimeAgo(log.timestamp);

        return {
          id: log.id,
          title: formatAction(log.action),
          detail: log.resourceId
            ? `${log.resource}: ${shortId(log.resourceId)}`
            : formatDetails(log.details) ?? 'System action',
          // `time` stays for API compatibility; clients format `timestamp`
          // themselves so it follows the active interface language.
          time: timeAgo,
          timestamp: log.timestamp,
          type: getResourceType(log.resource),
        };
      });

      const responseStr = JSON.stringify({ data: activities });
      activityCache.set(activityCacheKey, responseStr);
      reply.header('content-type', 'application/json; charset=utf-8');
      return reply.send(responseStr);
    }
  );

  // Get resource utilization (aggregated across nodes)
  app.get(
    '/resources',
    { preHandler: authenticate, schema: { summary: 'Get resource utilization', description: 'Get aggregated resource utilization across accessible nodes.', tags: ['Dashboard'], response: { 200: { type: 'object', additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;
      const principal = requestRbacPrincipal(request);
      const resourceKey = buildCacheKey(user, principal);
      const canReadNodes = principal !== null
        ? flatPrincipalPermission(principal, 'node.read') || flatPrincipalPermission(principal, 'node.view_stats')
        : checkPerm(request, 'node.read') || checkPerm(request, 'node.view_stats');
      const isAdmin = principal !== null
        ? flatPrincipalPermission(principal, 'admin.read')
        : checkPerm(request, 'admin.read');

      if (!canReadNodes && !isAdmin) {
        return reply.send({ data: { cpuUtilization: 0, memoryUtilization: 0, networkThroughput: 0 } });
      }

      let resourceNodeIds: string[] | null = null;
      if (principal !== null && !isAdmin) {
        const candidates = await prisma.node.findMany({ where: { isOnline: true }, select: { id: true } });
        resourceNodeIds = candidates
          .filter((node) => canNode(principal, 'node.read', node.id) || canNode(principal, 'node.view_stats', node.id))
          .map((node) => node.id);
        if (resourceNodeIds.length === 0) {
          return reply.send({ data: { cpuUtilization: 0, memoryUtilization: 0, networkThroughput: 0 } });
        }
      }

      if (resourcesCache?.key === resourceKey && Date.now() - resourcesCache.timestamp < RESOURCES_CACHE_TTL) {
        return reply.send({ data: resourcesCache.data });
      }

      // Coalesce only requests for the same viewer/key. A shared fleet cache
      // would otherwise disclose one viewer's aggregate to another viewer.
      if (resourcesRequest?.key !== resourceKey) {
        const requestKey = resourceKey;
        const promise = (async () => {
          // Get nodes with their latest resource usage metrics.
          const nodes = await prisma.node.findMany({
            where: { isOnline: true, ...(resourceNodeIds === null ? {} : { id: { in: resourceNodeIds } }) },
            select: {
              maxCpuCores: true,
              maxMemoryMb: true,
              metrics: {
                select: {
                  cpuPercent: true,
                  memoryUsageMb: true,
                  memoryTotalMb: true,
                  networkRxBytes: true,
                  networkTxBytes: true,
                  timestamp: true,
                },
                orderBy: { timestamp: 'desc' },
                take: 2,
              },
            },
          });

          // Calculate aggregate utilization
          let totalCpuUsed = 0;
          let totalCpuLimit = 0;
          let totalMemoryUsed = 0;
          let totalMemoryLimit = 0;
          // Sum of per-node RX+TX rates (MB/s) derived from the last two
          // cumulative counters per node. Nodes with <2 samples contribute 0
          // (unknown, not idle); counter resets clamp at 0.
          let networkThroughput = 0;

          for (const node of nodes) {
            const latestMetrics = node.metrics[0];

            const cpuLimitCores = node.maxCpuCores ?? 0;
            const cpuPercent = latestMetrics?.cpuPercent ?? 0;

            totalCpuUsed += (cpuPercent / 100) * cpuLimitCores;
            totalCpuLimit += cpuLimitCores;

            const memoryLimitMb = latestMetrics?.memoryTotalMb ?? node.maxMemoryMb ?? 0;
            const memoryUsedMb = latestMetrics?.memoryUsageMb ?? 0;

            totalMemoryUsed += memoryUsedMb;
            totalMemoryLimit += memoryLimitMb;

            const newest = node.metrics[0];
            const older = node.metrics[1];
            if (newest && older) {
              const elapsedSec = Math.max(1, (newest.timestamp.getTime() - older.timestamp.getTime()) / 1000);
              const rxDelta = Number(newest.networkRxBytes - older.networkRxBytes) / elapsedSec / (1024 * 1024);
              const txDelta = Number(newest.networkTxBytes - older.networkTxBytes) / elapsedSec / (1024 * 1024);
              if (Number.isFinite(rxDelta) && rxDelta > 0) networkThroughput += rxDelta;
              if (Number.isFinite(txDelta) && txDelta > 0) networkThroughput += txDelta;
            }
          }

          const cpuUtilization = totalCpuLimit > 0 ? clampPercent((totalCpuUsed / totalCpuLimit) * 100) : 0;
          const memoryUtilization = totalMemoryLimit > 0 ? clampPercent((totalMemoryUsed / totalMemoryLimit) * 100) : 0;
          networkThroughput = Math.round(networkThroughput * 100) / 100;

          const payload = { cpuUtilization, memoryUtilization, networkThroughput };
          resourcesCache = { key: requestKey, data: payload, timestamp: Date.now() };
          return payload;
        })();
        resourcesRequest = { key: requestKey, promise };
      }

      const pending = resourcesRequest;
      if (pending === null) throw new Error('Resource request was not initialized');
      try {
        return reply.send({ data: await pending.promise });
      } finally {
        if (resourcesRequest === pending) resourcesRequest = null;
      }
    }
  );
}

/**
 * Test-only: vitest runs with a shared module cache, so another suite's
 * privileged /resources call can cache a zero aggregate before this
 * module's tests plant their node metrics. Tests reset the caches to stay
 * order-independent.
 */
export function __resetDashboardCachesForTests(): void {
  dashboardCache.clear();
  resourcesCache = null;
  resourcesRequest = null;
  activityCache.clear();
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function shortId(id: string): string {
  const prefix = id.length > 8 ? `${id.slice(0, 8)}...` : id;
  return prefix;
}

function formatDetails(details: unknown): string | null {
  if (details === null || details === undefined) return null;
  if (typeof details === 'string') return details;
  if (typeof details === 'number' || typeof details === 'boolean') return String(details);
  try {
    const json = JSON.stringify(details);
    return json.length > 120 ? `${json.slice(0, 117)}...` : json;
  } catch {
    return String(details);
  }
}

function getTimeAgo(date: Date): string {
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000);

  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function formatAction(action: string): string {
  const actionMap: Record<string, string> = {
    'server.start': 'Server started',
    'server.stop': 'Server stopped',
    'server.create': 'Server created',
    'server.delete': 'Server deleted',
    'backup.create': 'Backup created',
    'backup.restore': 'Backup restored',
    'user.login': 'User logged in',
    'user.create': 'User created',
    'node.connect': 'Node connected',
    'node.disconnect': 'Node disconnected',
  };

  if (actionMap[action]) return actionMap[action];

  // Default: accept either `foo.bar` or `foo_bar`.
  return action
    .split(/[._]/g)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function getResourceType(resourceType: string | null): 'server' | 'backup' | 'node' | 'alert' | 'user' {
  if (!resourceType) return 'server';

  const normalized = resourceType.toLowerCase();

  const typeMap: Record<string, 'server' | 'backup' | 'node' | 'alert' | 'user'> = {
    server: 'server',
    backup: 'backup',
    node: 'node',
    alert: 'alert',
    user: 'user',
    role: 'user',
  };

  return typeMap[normalized] || 'server';
}
