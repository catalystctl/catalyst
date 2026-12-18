/**
 * Optimistic cache helpers for power-state (and similar) updates.
 *
 * The second argument is a single query-key prefix, e.g. `qk.servers()` or
 * `qk.server(id)`. It is NOT a list of independent prefixes — iterating
 * `['servers', id]` as `'servers'` + `id` matches every servers query and
 * lets a detail updater `{ ...srv }` turn a Server[] list into a non-array.
 */
import { type Query, type QueryKey } from '@tanstack/react-query';
import { type QueryClient } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';
import type { Server } from '@/types/server';

/** Cached values captured before an optimistic write, keyed by their query key. */
export type QuerySnapshot = Array<[QueryKey, unknown]>;

export function isServerListQueryKey(queryKey: QueryKey | readonly unknown[]): boolean {
  if (!Array.isArray(queryKey) || queryKey[0] !== 'servers') return false;
  // ['servers'] — unfiltered list
  if (queryKey.length === 1) return true;
  // ['servers', null] legacy
  if (queryKey.length === 2 && queryKey[1] === null) return true;
  // ['servers', { status: 'running' }] — filtered lists
  return queryKey.length >= 2 && typeof queryKey[1] === 'object' && queryKey[1] !== null;
}

export function optimisticSet<T>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  updater: (cached: T) => T,
) {
  // Exact key only. Prefix setQueriesData + `{ ...entity }` corrupts list caches.
  queryClient.setQueryData(queryKey, updater);
}

/** Cancel one query and snapshot its cached value for rollback. */
export async function captureQuery(
  queryClient: QueryClient,
  queryKey: QueryKey,
): Promise<QuerySnapshot> {
  await queryClient.cancelQueries({ queryKey });
  return [[queryKey, queryClient.getQueryData(queryKey)]];
}

/** Cancel the server detail query and every server list cache, then snapshot them. */
export async function captureServerUpdate(
  queryClient: QueryClient,
  serverId: string,
): Promise<QuerySnapshot> {
  await queryClient.cancelQueries({ queryKey: qk.server(serverId) });
  await queryClient.cancelQueries({
    predicate: (query: Query) => isServerListQueryKey(query.queryKey),
  });
  return [
    [qk.server(serverId), queryClient.getQueryData(qk.server(serverId))],
    ...queryClient.getQueriesData({
      predicate: (query: Query) => isServerListQueryKey(query.queryKey),
    }),
  ];
}

/**
 * Restore every query captured in a snapshot. Keys that had no data are left
 * alone: removing them could drop data a concurrent fetch just wrote, and the
 * mutation's onSettled invalidation corrects them anyway.
 */
export function restoreQuerySnapshot(
  queryClient: QueryClient,
  snapshot: QuerySnapshot | undefined,
) {
  if (!snapshot) return;
  for (const [queryKey, data] of snapshot) {
    if (data !== undefined) queryClient.setQueryData(queryKey, data);
  }
}

export function optimisticInvalidate(queryClient: QueryClient, queryKey: QueryKey) {
  void queryClient.invalidateQueries({ queryKey });
}

export function patchServerListStatus(
  queryClient: QueryClient,
  serverId: string,
  status: string,
) {
  patchServerLists(queryClient, serverId, { status: status as Server['status'] });
}

/** Patch fields on every cached server list row for one server. */
export function patchServerLists(
  queryClient: QueryClient,
  serverId: string,
  patch: Partial<Server>,
) {
  queryClient.setQueriesData(
    { predicate: (query: Query) => isServerListQueryKey(query.queryKey) },
    (servers: unknown) =>
      Array.isArray(servers)
        ? servers.map((s: { id?: string }) => (s?.id === serverId ? { ...s, ...patch } : s))
        : servers,
  );
}

/** Apply an optimistic update to one cached query and return its rollback snapshot. */
export async function optimisticQueryUpdate<T>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  updater: (cached: T | undefined) => T | undefined,
): Promise<QuerySnapshot> {
  const snapshot = await captureQuery(queryClient, queryKey);
  optimisticSet<T | undefined>(queryClient, queryKey, (cached) => updater(cached));
  return snapshot;
}

/** Apply an optimistic list update (leaving non-array cache values untouched). */
export async function optimisticListUpdate<T>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  updater: (list: T[]) => T[],
): Promise<QuerySnapshot> {
  return optimisticQueryUpdate<unknown>(queryClient, queryKey, (cached) =>
    Array.isArray(cached) ? updater(cached as T[]) : cached,
  );
}

/**
 * Apply an optimistic field patch to the server detail query. With `lists`, the
 * same patch (e.g. status or name) is written to every server list row too.
 */
export async function optimisticServerUpdate(
  queryClient: QueryClient,
  serverId: string,
  patch: Partial<Server>,
  opts: { lists?: boolean } = {},
): Promise<QuerySnapshot> {
  const snapshot = opts.lists
    ? await captureServerUpdate(queryClient, serverId)
    : await captureQuery(queryClient, qk.server(serverId));
  queryClient.setQueryData(qk.server(serverId), (srv: Server | undefined) =>
    srv ? { ...srv, ...patch } : srv,
  );
  if (opts.lists) patchServerLists(queryClient, serverId, patch);
  return snapshot;
}
