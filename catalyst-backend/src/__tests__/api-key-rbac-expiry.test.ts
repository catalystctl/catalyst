/**
 * Pure tests for API-key expiry handling (ruling C12).
 *
 * - The key row's expiresAt is the only key expiry: grant-level expiresAt
 *   inside apikey.grants is rejected on writes.
 * - The stored apikey.grants JSON shape round-trips through the same
 *   normalization the resolver applies on read-back.
 * - The verification cache TTL clamps to 1s..30s and never outlives the
 *   key-row expiry; expired input is never cached as valid.
 *
 * Zero database.
 */
import { describe, expect, it } from 'vitest';
import {
  API_KEY_CACHE_TTL_DEFAULT_MS,
  API_KEY_CACHE_TTL_MAX_MS,
  API_KEY_CACHE_TTL_MIN_MS,
  cacheTtlBoundedByExpiry,
  clampApiKeyCacheTtl,
  keyGrantExpiryIssue,
  keyGrantsToJson,
  keyMintGrantInputs,
} from '../lib/api-key-rbac.js';
import { normalizeForWrite } from '../lib/rbac/normalize.js';
import type { GrantWriteInput } from '../lib/rbac/types.js';

const NOW = new Date('2026-06-01T00:00:00.000Z');

describe('keyGrantExpiryIssue (C12: key-row expiry only)', () => {
  it('accepts grants without expiry', () => {
    expect(keyGrantExpiryIssue([])).toBeNull();
    expect(keyGrantExpiryIssue([{ expiresAt: null }])).toBeNull();
    expect(keyGrantExpiryIssue([{ expiresAt: undefined }])).toBeNull();
    expect(keyGrantExpiryIssue([{}])).toBeNull();
  });

  it('rejects any grant-level expiresAt', () => {
    expect(keyGrantExpiryIssue([{ expiresAt: '2026-06-02T00:00:00.000Z' }])).toContain('expiresAt');
    expect(keyGrantExpiryIssue([{ expiresAt: new Date() }])).toContain('key-row expiry');
    expect(keyGrantExpiryIssue([{ expiresAt: null }, { expiresAt: '2026-06-02T00:00:00.000Z' }])).not.toBeNull();
  });
});

describe('keyGrantsToJson storage shape', () => {
  it('serializes normalized grants with sorted permissions and null expiry', () => {
    const json = keyGrantsToJson([
      { scope: 'node_servers', nodeId: null, serverId: null, permissions: ['server.read', 'file.read'], expiresAt: null },
      { scope: 'server', nodeId: null, serverId: 'srv1', permissions: ['file.write'], expiresAt: null },
    ]);
    expect(json).toEqual([
      { scope: 'node_servers', nodeId: null, serverId: null, permissions: ['file.read', 'server.read'], expiresAt: null },
      { scope: 'server', nodeId: null, serverId: 'srv1', permissions: ['file.write'], expiresAt: null },
    ]);
  });

  it('round-trips through the resolver read-back normalization', () => {
    // Mirror of the resolver's exactKeyGrants read-back: stored JSON entries
    // are parsed back into grant inputs and re-normalized; the result must be
    // ok so a minted key never fails closed on its own storage format.
    const stored = keyGrantsToJson(
      normalizeForWrite(keyMintGrantInputs({ permissions: ['server.read', 'apikey.read', 'node.read:node1'] }), {
        exists: () => true,
      }).grants,
    );
    const readBackInputs: GrantWriteInput[] = stored.map((entry) => ({
      scope: entry.scope,
      nodeId: entry.nodeId,
      serverId: entry.serverId,
      permissions: [...entry.permissions],
      expiresAt: entry.expiresAt === null ? null : new Date(entry.expiresAt),
    }));
    const normalized = normalizeForWrite(readBackInputs, {
      exists: () => true,
      preserveUnknownPanelTokens: true,
    });
    expect(normalized.ok).toBe(true);
    expect(normalized.grants.length).toBe(stored.length);
  });
});

describe('clampApiKeyCacheTtl (C12: 1s..30s)', () => {
  it('falls back to the default when unset or non-finite', () => {
    expect(clampApiKeyCacheTtl(undefined)).toBe(API_KEY_CACHE_TTL_DEFAULT_MS);
    expect(clampApiKeyCacheTtl(Number.NaN)).toBe(API_KEY_CACHE_TTL_DEFAULT_MS);
    expect(clampApiKeyCacheTtl('15000')).toBe(API_KEY_CACHE_TTL_DEFAULT_MS);
    expect(clampApiKeyCacheTtl(undefined, 7000)).toBe(7000);
  });

  it('disables the cache for non-positive values', () => {
    expect(clampApiKeyCacheTtl(0)).toBe(0);
    expect(clampApiKeyCacheTtl(-5)).toBe(0);
  });

  it('clamps enabled values into 1s..30s', () => {
    expect(clampApiKeyCacheTtl(1)).toBe(API_KEY_CACHE_TTL_MIN_MS);
    expect(clampApiKeyCacheTtl(500)).toBe(API_KEY_CACHE_TTL_MIN_MS);
    expect(clampApiKeyCacheTtl(15_000)).toBe(15_000);
    expect(clampApiKeyCacheTtl(30_000)).toBe(API_KEY_CACHE_TTL_MAX_MS);
    expect(clampApiKeyCacheTtl(300_000)).toBe(API_KEY_CACHE_TTL_MAX_MS);
    expect(clampApiKeyCacheTtl(15_000.9)).toBe(15_000);
  });
});

describe('cacheTtlBoundedByExpiry (C12: nearest key expiry, expired never cached)', () => {
  it('keeps the TTL when the key row has no expiry', () => {
    expect(cacheTtlBoundedByExpiry(15_000, null, NOW)).toBe(15_000);
    expect(cacheTtlBoundedByExpiry(15_000, undefined, NOW)).toBe(15_000);
  });

  it('keeps the TTL when the expiry is further out', () => {
    const later = new Date(NOW.getTime() + 60_000);
    expect(cacheTtlBoundedByExpiry(15_000, later, NOW)).toBe(15_000);
  });

  it('clamps the TTL to the remaining key-row lifetime', () => {
    const soon = new Date(NOW.getTime() + 5_000);
    expect(cacheTtlBoundedByExpiry(15_000, soon, NOW)).toBe(5_000);
  });

  it('returns 0 for expired or invalid input so it is never cached as valid', () => {
    const past = new Date(NOW.getTime() - 1_000);
    expect(cacheTtlBoundedByExpiry(15_000, past, NOW)).toBe(0);
    expect(cacheTtlBoundedByExpiry(15_000, new Date('invalid'), NOW)).toBe(0);
    expect(cacheTtlBoundedByExpiry(0, null, NOW)).toBe(0);
  });
});
