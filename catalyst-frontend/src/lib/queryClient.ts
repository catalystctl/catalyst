/**
 * App-wide TanStack Query client.
 *
 * The query/virtual layer is @tanstack/react-query v5 + @tanstack/react-virtual.
 * This module only adds the few Catalyst-specific helpers the panel needs on top:
 *  - a default retry predicate that never retries deterministic 4xx responses,
 *  - tag invalidation (`revalidateTags` over `meta.tags` / first key segment),
 *  - freshness aggregation (`getLatestDataUpdatedAt`) for the "last updated" chip,
 *  - no-op `setQueryData` writes so SSE patches that change nothing cannot fake freshness,
 *  - focus catch-up for interval-polled queries (tab return after hidden time).
 */
import {
  MutationCache,
  QueryClient as TanstackQueryClient,
  focusManager,
  hashKey,
  type DefaultOptions,
  type InferDataFromTag,
  type InvalidateQueryFilters,
  type Mutation,
  type Query,
  type QueryFilters,
  type QueryKey,
  type QueryOptions,
  type QueryClientConfig,
  type SetDataOptions,
  type Updater,
} from '@tanstack/react-query';
import { reportSystemError } from '../services/api/systemErrors';
import { describeError, describeMutationComponent } from '../utils/errors';

export type { QueryKey, QueryFilters, QueryOptions, DefaultOptions, QueryClientConfig };

/** Stable key hash (object keys sorted) — TanStack's `hashKey`. */
export const hashQueryKey = hashKey;

function errorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const e = error as { status?: unknown; response?: { status?: unknown } };
  if (typeof e.status === 'number') return e.status;
  if (typeof e.response?.status === 'number') return e.response.status;
  return undefined;
}

/**
 * Default retry predicate (audit F8): deterministic client errors (4xx except
 * 408 timeout / 429 rate-limit) must not be retried — a 403/404/422 is stable
 * and retrying only delays the error state and multiplies SSE invalidation
 * storms. Server/network failures keep the previous two-retry budget.
 */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  const status = errorStatus(error);
  if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return false;
  }
  return failureCount < 2;
}

function mutationErrorDetails(error: unknown): string {
  const details = (error as { response?: { data?: { details?: unknown } } })?.response?.data?.details;
  if (!Array.isArray(details) || details.length === 0) return '';
  const parts = details.slice(0, 5).map((detail: unknown) =>
    detail && typeof detail === 'object'
      ? `${(detail as { field?: string }).field ? `${(detail as { field?: string }).field}: ` : ''}${(detail as { message?: string }).message ?? ''}`.trim()
      : String(detail),
  );
  return ` [${parts.join('; ')}${details.length > 5 ? ` (+${details.length - 5})` : ''}]`;
}

/** Per-client focus cleanup, kept out of the class so the subclass stays structurally assignable. */
const focusCleanups = new WeakMap<object, () => void>();

function catchUpIntervals(client: TanstackQueryClient): void {
  for (const query of client.getQueryCache().getAll()) {
    if (query.getObserversCount() === 0) continue;
    if (!query.isActive()) continue;
    const raw = (query.options as { refetchInterval?: number | false | ((q: Query) => number | false | undefined) }).refetchInterval;
    if (raw === undefined || raw === false) continue;
    let ms: number | false | undefined;
    try {
      ms = typeof raw === 'function' ? raw(query) : raw;
    } catch {
      ms = undefined;
    }
    if (typeof ms !== 'number' || ms <= 0) continue;
    if (Date.now() - query.state.dataUpdatedAt < ms) continue;
    void client
      .fetchQuery({
        ...(query.options as Record<string, unknown>),
        queryKey: query.queryKey,
        queryFn: query.options.queryFn,
        enabled: true,
        staleTime: 0,
      } as never)
      .catch(() => {});
  }
}

type DistributiveNoInfer<T> = T extends unknown ? NoInfer<T> : never;

export class QueryClient extends TanstackQueryClient {
  constructor(config: QueryClientConfig = {}) {
    super({
      ...config,
      mutationCache:
        config.mutationCache ??
        new MutationCache({
          onError: (error, _variables, _onMutateResult, mutation: Mutation<unknown, unknown, unknown, unknown>) => {
            // A schema rejection carries the offending fields in `details`; without
            // them the System Errors row is a bare "Invalid request body" and cannot
            // be acted on (this is how the image-variant regression was reported).
            const fieldSummary = mutationErrorDetails(error);
            reportSystemError({
              level: 'error',
              component: describeMutationComponent(mutation.options.mutationKey, error),
              message: `${describeError(error)}${fieldSummary}`,
              stack: error instanceof Error ? error.stack : undefined,
              metadata: { mutationKey: String(mutation.options.mutationKey ?? 'unknown') },
            });
          },
        }),
    });
  }

  /**
   * TanStack mounts focus/online plumbing here; the panel additionally catches
   * up interval-polled queries that missed ticks while the tab was hidden
   * (intervals keep their phase, so the first tick after return can land a full
   * interval late).
   */
  mount(): void {
    super.mount();
    if (focusCleanups.has(this) || typeof window === 'undefined') return;
    const onFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      // parity with the previous sync layer: window `focus` was a refetch
      // trigger alongside `visibilitychange` (TanStack's default focusManager
      // only listens to visibilitychange).
      focusManager.onFocus();
      catchUpIntervals(this);
    };
    window.addEventListener('visibilitychange', onFocus);
    window.addEventListener('focus', onFocus);
    focusCleanups.set(this, () => {
      window.removeEventListener('visibilitychange', onFocus);
      window.removeEventListener('focus', onFocus);
    });
  }

  /**
   * P0-D: removing a query that still has mounted observers must not strand
   * them. Inactive entries are evicted as usual; active entries are reset in
   * place to an empty, invalidated state and refetched, so the mounted
   * observer keeps receiving updates and cache-wide passes reach it.
   */
  override removeQueries<TTaggedQueryKey extends QueryKey = QueryKey>(
    filters?: QueryFilters<TTaggedQueryKey>,
  ): void {
    const cache = this.getQueryCache();
    const matched = cache.findAll(filters ?? {});
    const active = matched.filter((query) => query.getObserversCount() > 0);
    if (active.length === 0) {
      super.removeQueries(filters);
      return;
    }
    const activeSet = new Set<Query>(active);
    for (const query of matched) {
      if (!activeSet.has(query)) cache.remove(query);
    }
    for (const query of active) {
      query.setState({
        data: undefined,
        dataUpdateCount: 0,
        dataUpdatedAt: 0,
        error: null,
        errorUpdateCount: 0,
        errorUpdatedAt: 0,
        fetchFailureCount: 0,
        fetchFailureReason: null,
        fetchMeta: null,
        isInvalidated: true,
        status: 'pending',
        fetchStatus: 'idle',
      });
      if (!query.options.queryFn || !query.isActive()) continue;
      const options = query.options as Record<string, unknown>;
      queueMicrotask(() => {
        if (cache.get(query.queryHash) !== query) return;
        if (query.getObserversCount() === 0 || !query.isActive()) return;
        if (!query.options.queryFn) return;
        void this.fetchQuery({
          ...options,
          queryKey: query.queryKey,
          enabled: true,
          staleTime: 0,
        } as never).catch(() => {});
      });
    }
  }

  unmount(): void {
    super.unmount();
    focusCleanups.get(this)?.();
    focusCleanups.delete(this);
  }

  /**
   * P2-13: a patch returning the identical reference changes nothing — skip the
   * write entirely so it cannot stamp dataUpdatedAt / clear isInvalidated and
   * fake freshness that no fetch ever produced.
   */
  override setQueryData<
    TQueryFnData = unknown,
    TTaggedQueryKey extends QueryKey = QueryKey,
    TInferredQueryFnData = InferDataFromTag<TQueryFnData, TTaggedQueryKey>,
  >(
    queryKey: TTaggedQueryKey,
    updater: Updater<
      InferDataFromTag<NoInfer<TQueryFnData>, TTaggedQueryKey> | undefined,
      DistributiveNoInfer<TInferredQueryFnData> | undefined
    >,
    options?: SetDataOptions,
  ): NoInfer<TInferredQueryFnData> | undefined {
    const prev = this.getQueryData(queryKey) as TInferredQueryFnData | undefined;
    const next = typeof updater === 'function'
      ? (updater as (old: TInferredQueryFnData | undefined) => TInferredQueryFnData | undefined)(prev)
      : updater;
    if (next === undefined) return prev;
    if (next === prev) return prev;
    return super.setQueryData(queryKey, next as never, options) as TInferredQueryFnData | undefined;
  }

  /** SSE-friendly alias: patch existing cache rows with a mapper. */
  patchQueriesData<TData>(filters: QueryFilters, patcher: (data: TData) => TData): void {
    this.setQueriesData<TData>(filters, (old) => {
      if (old === undefined || old === null) return old;
      return patcher(old);
    });
  }

  /** Invalidate every query tagged with any of `tags` (first key segment or meta.tags). */
  async revalidateTags(tags: string[], opts?: { refetchType?: 'active' | 'none' | 'all' }): Promise<void> {
    const tagSet = new Set(tags);
    const filters: InvalidateQueryFilters = {
      predicate: (query) => {
        if (typeof query.queryKey[0] === 'string' && tagSet.has(query.queryKey[0] as string)) return true;
        const metaTags = (query.options.meta?.tags as string[] | undefined) ?? [];
        return metaTags.some((tag) => tagSet.has(tag));
      },
    };
    if (opts?.refetchType) filters.refetchType = opts.refetchType;
    await this.invalidateQueries(filters);
  }

  /**
   * Newest `dataUpdatedAt` across queries matching `filters`, so the
   * "last refreshed" indicator shows one timestamp for a scope.
   */
  getLatestDataUpdatedAt(filters?: QueryFilters): number {
    let latest = 0;
    for (const query of this.getQueryCache().findAll(filters ?? {})) {
      if (query.state.dataUpdatedAt > latest) latest = query.state.dataUpdatedAt;
    }
    return latest;
  }

  /** Ensure a cache entry exists for the key without fetching. */
  ensureQuery<
    TQueryFnData = unknown,
    TError = Error,
    TData = TQueryFnData,
    TQueryKey extends QueryKey = QueryKey,
  >(
    options: QueryOptions<TQueryFnData, TError, TData, TQueryKey>,
  ): Query<TQueryFnData, TError, TData, TQueryKey> {
    const existing = this.getQueryCache().find({ queryKey: options.queryKey as QueryKey, exact: true });
    if (existing) return existing as unknown as Query<TQueryFnData, TError, TData, TQueryKey>;
    return this.getQueryCache().build(this, options as never) as unknown as Query<TQueryFnData, TError, TData, TQueryKey>;
  }

  /** Compatibility with the previous sync layer: TanStack notifies synchronously. */
  flush(): void {
    /* no-op: notifications are delivered synchronously */
  }
}

declare module '@tanstack/query-core' {
  interface QueryClient {
    patchQueriesData<TData>(filters: QueryFilters, patcher: (data: TData) => TData): void;
    revalidateTags(tags: string[], opts?: { refetchType?: 'active' | 'none' | 'all' }): Promise<void>;
    getLatestDataUpdatedAt(filters?: QueryFilters): number;
    ensureQuery<TQueryFnData = unknown, TError = Error, TData = TQueryFnData, TQueryKey extends QueryKey = QueryKey>(
      options: QueryOptions<TQueryFnData, TError, TData, TQueryKey>,
    ): Query<TQueryFnData, TError, TData, TQueryKey>;
    flush(): void;
  }
}

/**
 * App-wide singleton. Import this from non-React code (API client, auth store, dialogs).
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 60_000,
      gcTime: 10 * 60 * 1000,
      retry: shouldRetryQuery,
      // Returning to the tab is the cheapest freshness floor available.
      // Individual call sites that must not refetch on focus pass
      // `refetchOnWindowFocus: false` explicitly; those are honored as-is.
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
    },
    mutations: {
      retry: 0,
    },
  },
});

/** Dev helper */
if (typeof window !== 'undefined') {
  (window as unknown as { __QUERY_CLIENT__?: unknown }).__QUERY_CLIENT__ = {
    client: queryClient,
    dump: () =>
      queryClient.getQueryCache().getAll().map((q) => ({
        key: q.queryKey,
        status: q.state.status,
        observers: q.getObserversCount(),
        updatedAt: q.state.dataUpdatedAt,
        data: q.state.data,
      })),
  };
}

export default QueryClient;
