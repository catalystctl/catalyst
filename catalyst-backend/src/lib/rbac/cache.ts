import { registerCacheStats, type SimpleCacheStats } from '../cache.js';
import { onCacheInvalidate } from '../cache-bus.js';

export const RBAC_RESOLVER_CACHE_TTL_MS = 30_000;
const RBAC_RESOLVER_CACHE_MAX_SIZE = 1_000;

interface CacheEntry {
  value: unknown;
  userId: string;
  /** The caller-time at which the snapshot was loaded. */
  resolvedAt: number;
  /** The first time at which the snapshot can change, in caller-time. */
  validUntil: number;
  /** The independent real-time TTL, capped at 30 seconds. */
  realExpiresAt: number;
}

export interface ResolverCacheSetOptions {
  userId: string;
  now: Date;
  /** Null means that no grant, account lock, or key expiry bounds the entry. */
  validUntil: number | null;
}

/**
 * Process-local snapshot cache for the DB resolver.
 *
 * Entries carry both caller-time and real-time expiry. The former makes an
 * injected `now` safe for expiry tests and callers; the latter ensures that a
 * future-dated `now` cannot extend the real cache TTL beyond 30 seconds.
 */
export class RbacResolverCache {
  private readonly entries = new Map<string, CacheEntry>();
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  get<T>(key: string, now: Date): T | undefined {
    const entry = this.entries.get(key);
    const nowMs = now.getTime();
    if (entry === undefined || Number.isNaN(nowMs)) {
      this.misses += 1;
      return undefined;
    }

    if (Date.now() >= entry.realExpiresAt || nowMs >= entry.validUntil) {
      this.entries.delete(key);
      this.misses += 1;
      return undefined;
    }

    // A snapshot loaded at a later caller-time cannot answer an earlier one:
    // grants which were already expired in the snapshot may have been active.
    if (nowMs < entry.resolvedAt) {
      this.misses += 1;
      return undefined;
    }

    this.hits += 1;
    return entry.value as T;
  }

  set<T>(key: string, value: T, options: ResolverCacheSetOptions): void {
    const nowMs = options.now.getTime();
    if (Number.isNaN(nowMs)) return;
    const validUntil = options.validUntil ?? Number.POSITIVE_INFINITY;
    const ttl = Math.min(RBAC_RESOLVER_CACHE_TTL_MS, validUntil - nowMs);
    if (!(ttl > 0) || Number.isNaN(ttl)) return;

    this.entries.delete(key);
    this.entries.set(key, {
      value,
      userId: options.userId,
      resolvedAt: nowMs,
      validUntil,
      realExpiresAt: Date.now() + ttl,
    });

    if (this.entries.size > RBAC_RESOLVER_CACHE_MAX_SIZE) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) {
        this.entries.delete(oldest.value);
        this.evictions += 1;
      }
    }
  }

  invalidate(userId?: string): void {
    if (userId === undefined) {
      this.clear();
      return;
    }
    for (const [key, entry] of this.entries) {
      if (entry.userId === userId) this.entries.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  stats(): SimpleCacheStats {
    const total = this.hits + this.misses;
    return {
      size: this.entries.size,
      hits: this.hits,
      misses: this.misses,
      hitRate: total > 0 ? Math.round((this.hits / total) * 1000) / 1000 : 0,
      evictions: this.evictions,
    };
  }
}

export const rbacResolverCache = new RbacResolverCache();

registerCacheStats('rbac.resolver', () => rbacResolverCache.stats());

// Use the existing permissions channel, but keep this cache independent of
// the legacy permissions caches and their entries.
onCacheInvalidate('permissions', (payload) => {
  if (payload.flushAll || !payload.userId) {
    rbacResolverCache.clear();
  } else {
    rbacResolverCache.invalidate(payload.userId);
  }
});
