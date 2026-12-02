/**
 * Host-port allocation helpers shared by server creation, clone, transfer and
 * the network routes.
 *
 * These used to live in `routes/servers/_helpers.ts`, which meant the clone
 * service had to import the HTTP route module just to reason about port
 * collisions. They are pure functions over a usage map (no Fastify, no
 * database, no mail), so they live here and `_helpers.ts` re-exports them for
 * the route modules that still import them by name.
 */

import { shouldUseIpam } from "../utils/ipam.js";
import { parsePortValue, parseStoredPortBindings } from "./template-runtime.js";

export const WILDCARD_HOST = "*";

export const collectUsedHostPortsByIp = (
  servers: Array<{
    id: string;
    primaryPort?: number | null;
    primaryIp?: string | null;
    portBindings?: unknown;
    networkMode?: string | null;
  }>,
  excludeId?: string,
  /**
   * Host-network servers are normally skipped: server creation never checks
   * host ports because the host network namespace is shared with the node, and
   * the create route guards host mode separately. Callers that DO need to know
   * which host ports are taken (clone port-block shifting) pass `includeHost`.
   */
  options?: { includeHost?: boolean },
) => {
  const includeHost = options?.includeHost === true;
  const used = new Map<string, Set<number>>();
  // Track network modes that use shared IP pools so we can catch conflicts
  // even when primaryIp is null but servers share the same network.
  const networkModePorts = new Map<string, Set<number>>();
  for (const server of servers) {
    if (excludeId && server.id === excludeId) {
      continue;
    }
    if (shouldUseIpam(server.networkMode ?? undefined)) {
      continue;
    }
    if (server.networkMode === "host" && !includeHost) {
      continue;
    }
    const bindings = parseStoredPortBindings(server.portBindings);
    const hostPorts = Object.values(bindings);
    const ports =
      hostPorts.length > 0
        ? hostPorts
        : parsePortValue(server.primaryPort ?? undefined)
          ? [parsePortValue(server.primaryPort ?? undefined) as number]
          : [];
    if (ports.length === 0) {
      continue;
    }
    // Always record by explicit IP or wildcard
    const hostKey = server.primaryIp || WILDCARD_HOST;
    const bucket = used.get(hostKey) ?? new Set<number>();
    ports.forEach((port) => bucket.add(port));
    used.set(hostKey, bucket);
    // Also record by network mode for shared-network conflict detection.
    // When multiple servers use the same custom network without explicit IPs,
    // they share the same CNI IP pool and ports can collide.
    if (!server.primaryIp && server.networkMode) {
      const netKey = `network:${server.networkMode}`;
      const netBucket = networkModePorts.get(netKey) ?? new Set<number>();
      ports.forEach((port) => netBucket.add(port));
      networkModePorts.set(netKey, netBucket);
    }
  }
  // Merge network-mode buckets into the wildcard bucket so that
  // findPortConflict will detect cross-network collisions.
  const wildcard = used.get(WILDCARD_HOST) ?? new Set<number>();
  for (const ports of networkModePorts.values()) {
    for (const port of ports) {
      wildcard.add(port);
    }
  }
  used.set(WILDCARD_HOST, wildcard);
  return used;
};

export const findPortConflict = (
  usage: Map<string, Set<number>>,
  hostIp: string | null,
  ports: number[]
) => {
  if (!ports.length) return null;
  const key = hostIp || WILDCARD_HOST;
  if (key === WILDCARD_HOST) {
    for (const port of ports) {
      for (const bucket of usage.values()) {
        if (bucket.has(port)) {
          return port;
        }
      }
    }
    return null;
  }
  const hostBucket = usage.get(key);
  const wildcardBucket = usage.get(WILDCARD_HOST);
  return (
    ports.find((port) => hostBucket?.has(port) || wildcardBucket?.has(port)) ?? null
  );
};

/**
 * Find the next free host port at or after `startPort`, scanning down from 1024
 * as a fallback. Shared by create/clone/transfer port assignment.
 */
export const findAvailableHostPort = (
  usedPorts: Map<string, Set<number>>,
  hostIp: string | null,
  startPort: number,
  maxPort = 65535,
): number => {
  for (let port = startPort; port <= maxPort; port++) {
    if (!findPortConflict(usedPorts, hostIp, [port])) return port;
  }
  for (let port = 1024; port < startPort; port++) {
    if (!findPortConflict(usedPorts, hostIp, [port])) return port;
  }
  throw new Error('No available host port found on this node');
};

