/**
 * F8 — default retry policy must not retry deterministic 4xx responses.
 */
import { describe, it, expect, vi } from 'vitest';
import { shouldRetryQuery, queryClient } from '@/lib/queryClient';
import { QueryClient } from '@tanstack/react-query';

function httpError(status: number) {
  return Object.assign(new Error(`HTTP ${status}`), { status, response: { status } });
}

describe('default query retry policy (F8)', () => {
  it('never retries deterministic 4xx responses', () => {
    for (const status of [400, 401, 403, 404, 409, 422]) {
      expect(shouldRetryQuery(0, httpError(status)), `status ${status}`).toBe(false);
    }
  });

  it('retries timeouts (408), rate limits (429) and server/network errors up to two times', () => {
    expect(shouldRetryQuery(0, httpError(408))).toBe(true);
    expect(shouldRetryQuery(0, httpError(429))).toBe(true);
    expect(shouldRetryQuery(0, httpError(500))).toBe(true);
    expect(shouldRetryQuery(1, httpError(502))).toBe(true);
    expect(shouldRetryQuery(2, httpError(502))).toBe(false);
    expect(shouldRetryQuery(0, new Error('network down'))).toBe(true);
    expect(shouldRetryQuery(2, new Error('network down'))).toBe(false);
  });

  it('the app singleton wires the predicate as its default retry', () => {
    expect(queryClient.getDefaultOptions().queries?.retry).toBe(shouldRetryQuery);
  });

  it('a 404 query fires once, a 500 query retries twice (three attempts)', async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: shouldRetryQuery, retryDelay: 0 } },
    });
    const forbidden = vi.fn(async () => {
      throw httpError(403);
    });
    await expect(client.fetchQuery({ queryKey: ['f8', '403'], queryFn: forbidden })).rejects.toBeTruthy();
    expect(forbidden).toHaveBeenCalledTimes(1);

    const broken = vi.fn(async () => {
      throw httpError(503);
    });
    await expect(client.fetchQuery({ queryKey: ['f8', '503'], queryFn: broken })).rejects.toBeTruthy();
    expect(broken).toHaveBeenCalledTimes(3);
    client.clear();
  });
});
