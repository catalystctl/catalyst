/**
 * Idempotency store (SET NX EX + GET). Used for operations that clients may
 * safely retry: migration create, transfer/clone, restore, template import.
 *
 * Backends:
 *  - Redis (SET NX EX) when available — shared by every worker/host.
 *  - Postgres `IdempotencyKey` when Redis is unavailable/unreachable, so a
 *    retried mutation routed to another worker is still recognised as a
 *    replay instead of being applied twice.
 *  - Process-local memory only as a last resort when the database itself
 *    cannot be reached (or when a caller explicitly passes `redis = null` in
 *    tests to exercise the local fallback).
 *
 * Keys combine a scope with a SHA-256 of the stable request fingerprint so
 * different users/servers never collide.
 */

import { createHash } from 'crypto';
import { RedisKeys, RedisTTL } from './cache-keys.js';
import { getRedis, type CatalystRedis } from './redis.js';
import { prisma } from '../db.js';

export function fingerprintRequest(parts: Array<string | number | boolean | null | undefined>): string {
  const hash = createHash('sha256');
  hash.update(parts.map((p) => String(p ?? '')).join('|'));
  return hash.digest('hex').slice(0, 32);
}

type MemoryRecord = { value: string; expiresAt: number };
const memoryStore = new Map<string, MemoryRecord>();

function memoryGet(key: string): string | null {
  const entry = memoryStore.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    memoryStore.delete(key);
    return null;
  }
  return entry.value;
}

function memorySetNx(key: string, value: string, ttlSec: number): boolean {
  if (memoryGet(key) !== null) return false;
  memoryStore.set(key, { value, expiresAt: Date.now() + ttlSec * 1000 });
  if (memoryStore.size > 5000) {
    const now = Date.now();
    for (const [k, v] of memoryStore) {
      if (now > v.expiresAt) memoryStore.delete(k);
    }
  }
  return true;
}

// ── Postgres fallback ───────────────────────────────────────────────────────

async function dbClaim(key: string, ttlSec: number): Promise<boolean | null> {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + Math.max(1, ttlSec) * 1000);
  try {
    await prisma.idempotencyKey.deleteMany({
      where: { key, expiresAt: { lt: now } },
    });
    await prisma.idempotencyKey.create({
      data: { key, value: 'claimed', expiresAt },
    });
    // Best-effort expired-row cleanup without a separate cron.
    if (Math.random() < 0.01) {
      void prisma.idempotencyKey
        .deleteMany({ where: { expiresAt: { lt: now } } })
        .catch(() => {});
    }
    return true;
  } catch (err: any) {
    if (err?.code === 'P2002') return false;
    return null;
  }
}

async function dbComplete(key: string, value: string, ttlSec: number): Promise<boolean> {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + Math.max(1, ttlSec) * 1000);
  try {
    const updated = await prisma.idempotencyKey.updateMany({
      where: { key, value: 'claimed' },
      data: { value, expiresAt },
    });
    if (updated.count === 0) {
      const existing = await prisma.idempotencyKey.findUnique({ where: { key } });
      if (!existing) {
        await prisma.idempotencyKey
          .create({ data: { key, value, expiresAt } })
          .catch(() => {});
      }
    }
    return true;
  } catch {
    return false;
  }
}

async function dbGet(key: string): Promise<string | null | undefined> {
  try {
    const row = await prisma.idempotencyKey.findUnique({ where: { key } });
    if (!row) return null;
    if (row.expiresAt.getTime() <= Date.now()) return null;
    return row.value;
  } catch {
    return undefined;
  }
}

async function dbRelease(key: string): Promise<boolean> {
  try {
    await prisma.idempotencyKey.deleteMany({ where: { key, value: 'claimed' } });
    return true;
  } catch {
    return false;
  }
}

async function fallbackClaim(
  key: string,
  ttlSec: number,
  explicitMemory: boolean,
): Promise<boolean> {
  if (!explicitMemory) {
    const dbResult = await dbClaim(key, ttlSec);
    if (dbResult !== null) return dbResult;
  }
  return memorySetNx(key, 'claimed', ttlSec);
}

/** Claim a key. Returns true when this caller owns it, false on replay. */
export async function claimIdempotency(
  scope: string,
  keyHash: string,
  ttlSec = RedisTTL.idempotencySec,
  redis?: CatalystRedis | null,
): Promise<boolean> {
  const key = RedisKeys.idempotency(scope, keyHash);
  const explicitMemory = redis === null;
  const client: CatalystRedis | null = redis !== undefined ? redis : getRedis();
  if (!client) return fallbackClaim(key, ttlSec, explicitMemory);
  try {
    return await client.set(key, 'claimed', ttlSec, true);
  } catch {
    return fallbackClaim(key, ttlSec, explicitMemory);
  }
}

const COMPLETE_LUA = `
local current = redis.call("GET", KEYS[1])
if current == false or current == ARGV[1] then
  redis.call("SET", KEYS[1], ARGV[2], "EX", ARGV[3])
  return 1
end
return 0`;

export async function completeIdempotency(
  scope: string,
  keyHash: string,
  resultJson: string,
  ttlSec = RedisTTL.idempotencySec,
  redis?: CatalystRedis | null,
): Promise<void> {
  const key = RedisKeys.idempotency(scope, keyHash);
  const explicitMemory = redis === null;
  const client: CatalystRedis | null = redis !== undefined ? redis : getRedis();
  if (!client) {
    if (!explicitMemory && (await dbComplete(key, resultJson, ttlSec))) return;
    const existing = memoryGet(key);
    if (existing === null || existing === 'claimed') {
      memoryStore.set(key, { value: resultJson, expiresAt: Date.now() + ttlSec * 1000 });
    }
    return;
  }
  try {
    // Only replace the 'claimed' sentinel (or a missing key). A concurrent
    // winner's stored result is never overwritten by the loser.
    await client.evalSha<number>(COMPLETE_LUA, [key], ['claimed', resultJson, String(Math.max(1, Math.round(ttlSec)))]);
  } catch {
    if (!explicitMemory && (await dbComplete(key, resultJson, ttlSec))) return;
    const existing = memoryGet(key);
    if (existing === null || existing === 'claimed') {
      memoryStore.set(key, { value: resultJson, expiresAt: Date.now() + ttlSec * 1000 });
    }
  }
}

export async function getIdempotency(
  scope: string,
  keyHash: string,
  redis?: CatalystRedis | null,
): Promise<string | null> {
  const key = RedisKeys.idempotency(scope, keyHash);
  const explicitMemory = redis === null;
  const client: CatalystRedis | null = redis !== undefined ? redis : getRedis();
  if (!client) {
    if (!explicitMemory) {
      const dbResult = await dbGet(key);
      if (dbResult !== undefined) return dbResult;
    }
    return memoryGet(key);
  }
  try {
    const remote = await client.get(key);
    if (remote !== null) return remote;
  } catch {
    /* fall through to database/memory */
  }
  if (!explicitMemory) {
    const dbResult = await dbGet(key);
    if (dbResult !== undefined && dbResult !== null) return dbResult;
  }
  return memoryGet(key);
}

/**
 * Release a claim that never produced a result (validation failure, crash
 * before persist) so the client can retry with the same key.
 */
export async function releaseIdempotency(
  scope: string,
  keyHash: string,
  redis?: CatalystRedis | null,
): Promise<void> {
  const key = RedisKeys.idempotency(scope, keyHash);
  const explicitMemory = redis === null;
  const client: CatalystRedis | null = redis !== undefined ? redis : getRedis();
  if (client) {
    try {
      // Only drop the sentinel; never clobber a stored result.
      const current = await client.get(key);
      if (current === 'claimed') await client.del(key);
      return;
    } catch {
      /* fall through to database/memory */
    }
  }
  if (!explicitMemory) {
    const released = await dbRelease(key);
    if (released) return;
  }
  const entry = memoryGet(key);
  if (entry === 'claimed') memoryStore.delete(key);
}

/** Test helper. */
export function clearIdempotencyMemory(): void {
  memoryStore.clear();
}
