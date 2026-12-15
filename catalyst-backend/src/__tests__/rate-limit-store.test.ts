import { describe, expect, it } from 'vitest';
import type { RouteOptions } from 'fastify';
import type { FastifyRateLimitOptions } from '@fastify/rate-limit';
import { RedisRateLimitStore } from '../lib/rate-limit-store.js';

/**
 * Regression: @fastify/rate-limit 11 calls `store.child()` with the merged
 * params object, which carries the route shape under `routeInfo`. The store
 * used to read the shape off the argument itself, so every child fell back to
 * the same `:global` prefix — separate routes then shared one Redis bucket
 * (a per-route login budget silently consumed a profile route's budget).
 */
describe('RedisRateLimitStore route bucketing', () => {
  function childFor(route: { method: string; url: string }): RedisRateLimitStore {
    const store = new RedisRateLimitStore({} as FastifyRateLimitOptions);
    return store.child({ routeInfo: route } as unknown as RouteOptions);
  }

  it('namespaces child buckets by the route shape passed under routeInfo', () => {
    const login = childFor({ method: 'POST', url: '/api/auth/login' });
    const profile = childFor({ method: 'GET', url: '/api/auth/profile' });

    expect((login as unknown as { prefix: string }).prefix).toBe('POST:/api/auth/login');
    expect((profile as unknown as { prefix: string }).prefix).toBe('GET:/api/auth/profile');
  });

  it('still accepts a bare RouteOptions shape (older plugin versions and direct callers)', () => {
    const store = new RedisRateLimitStore({} as FastifyRateLimitOptions);
    const child = store.child({ method: 'PATCH', url: '/api/servers' } as RouteOptions);
    expect((child as unknown as { prefix: string }).prefix).toBe('PATCH:/api/servers');
  });
});
