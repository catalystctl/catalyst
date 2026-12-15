import crypto from 'crypto';
import { getRedis } from '../lib/redis.js';
import { cacheKey } from '../lib/cache-keys.js';
import { type CloneMode, type ClonePlan } from './server-clone-types.js';
import { cloneFingerprint } from './server-clone-plan.js';

const PREFLIGHT_TTL_SEC = 600;
const PREFLIGHT_NAMESPACE = 'clone';
export const ESTIMATED_THROUGHPUT_BYTES_PER_SEC = 40 * 1024 * 1024;

// ── Preflight store (Redis, memory fallback) ────────────────────────────────

type MemoryPreflight = { value: string; expiresAt: number };
const memoryPreflights = new Map<string, MemoryPreflight>();

function preflightKey(id: string): string {
  return cacheKey(PREFLIGHT_NAMESPACE, 'preflight', id);
}

/** Non-consuming read used before ownership is confirmed. */
function memoryPeek(id: string): string | null {
  const entry = memoryPreflights.get(id);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    memoryPreflights.delete(id);
    return null;
  }
  return entry.value;
}

/** Persist a plan for confirmation and return the plan with its `preflightId`. */
export async function storeClonePreflight(
  plan: ClonePlan,
  userId: string,
): Promise<ClonePlan & { preflightId: string; fingerprint: string }> {
  const preflightId = crypto.randomUUID();
  const fingerprint = cloneFingerprint(plan);
  const record = JSON.stringify({ userId, plan, fingerprint });
  const redis = getRedis();
  if (redis) {
    try {
      await redis.set(preflightKey(preflightId), record, PREFLIGHT_TTL_SEC);
    } catch {
      memoryPreflights.set(preflightId, { value: record, expiresAt: Date.now() + PREFLIGHT_TTL_SEC * 1000 });
    }
  } else {
    memoryPreflights.set(preflightId, { value: record, expiresAt: Date.now() + PREFLIGHT_TTL_SEC * 1000 });
  }
  // Opportunistic sweep so the fallback map cannot grow unbounded.
  if (memoryPreflights.size > 5000) {
    const now = Date.now();
    for (const [key, entry] of memoryPreflights) {
      if (now > entry.expiresAt) memoryPreflights.delete(key);
    }
  }
  return Object.assign(plan, { preflightId, fingerprint });
}

/** Single-use read. Returns null for unknown, expired or foreign preflights. */
export async function takeClonePreflight(
  preflightId: string,
  userId: string,
): Promise<{ plan: ClonePlan; fingerprint: string } | null> {
  const redis = getRedis();
  let raw: string | null = null;
  let fromRedis = false;
  if (redis) {
    try {
      raw = await redis.get(preflightKey(preflightId));
      fromRedis = true;
    } catch {
      fromRedis = false;
    }
  }
  if (raw === null && !fromRedis) {
    // Redis miss (or unavailable): fall back to the process-local store.
    raw = memoryPeek(preflightId);
  }
  if (!raw) return null;
  let parsed: { userId: string; plan: ClonePlan; fingerprint: string };
  try {
    parsed = JSON.parse(raw) as { userId: string; plan: ClonePlan; fingerprint: string };
  } catch {
    return null;
  }
  // Ownership is checked BEFORE consuming: a foreign caller must not be able to
  // burn another user's preflight by guessing its id.
  if (parsed.userId !== userId) return null;
  if (fromRedis && redis) {
    await redis.del(preflightKey(preflightId)).catch(() => {});
  } else {
    memoryPreflights.delete(preflightId);
  }
  return { plan: parsed.plan, fingerprint: parsed.fingerprint };
}

/** Exposed for tests: clear the in-memory fallback store. */
export function clearClonePreflightMemory(): void {
  memoryPreflights.clear();
}

// ── Clone provenance (retry support) ────────────────────────────────────────
//
// A finished clone is a normal server; the panel only needs to remember which
// server it came from so a failed file copy can be retried. Kept in Redis (with
// a process-local fallback) rather than a schema column so no migration is
// needed and the data is purely operational.

export interface CloneProvenance {
  sourceId: string;
  targetNodeId: string;
  mode: CloneMode;
}

const PROVENANCE_TTL_SEC = 30 * 24 * 3600;
type MemoryProvenance = { value: string; expiresAt: number };
const memoryProvenance = new Map<string, MemoryProvenance>();

function provenanceKey(cloneServerId: string): string {
  return cacheKey('clone', 'provenance', cloneServerId);
}

export async function storeCloneProvenance(
  cloneServerId: string,
  value: CloneProvenance,
): Promise<void> {
  const record = JSON.stringify(value);
  const redis = getRedis();
  if (redis) {
    try {
      await redis.set(provenanceKey(cloneServerId), record, PROVENANCE_TTL_SEC);
      return;
    } catch {
      /* fall through to memory */
    }
  }
  memoryProvenance.set(cloneServerId, {
    value: record,
    expiresAt: Date.now() + PROVENANCE_TTL_SEC * 1000,
  });
}

export async function getCloneProvenance(cloneServerId: string): Promise<CloneProvenance | null> {
  const redis = getRedis();
  if (redis) {
    try {
      const raw = await redis.get(provenanceKey(cloneServerId));
      if (raw) return JSON.parse(raw) as CloneProvenance;
    } catch {
      /* fall through to memory */
    }
  }
  const entry = memoryProvenance.get(cloneServerId);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    memoryProvenance.delete(cloneServerId);
    return null;
  }
  try {
    return JSON.parse(entry.value) as CloneProvenance;
  } catch {
    return null;
  }
}

/** Exposed for tests. */
export function clearCloneProvenanceMemory(): void {
  memoryProvenance.clear();
}

// ── Mode + source loading ───────────────────────────────────────────────────

/** Map the legacy `copyFiles` boolean onto the explicit clone modes. */
