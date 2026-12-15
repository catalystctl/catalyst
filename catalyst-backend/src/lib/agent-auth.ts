import type { PrismaClient } from '../generated/prisma/client.js';
import { createHash } from "crypto";
import {
  apiKeyLookupValue,
  hashApiKeyLegacyUnsalted,
  isLegacyHashAllowed,
  matchApiKeyHash,
  warnApiKeySecretRotationNeeded,
} from "../services/api-key-service.js";
import { broadcastCacheInvalidate, onCacheInvalidate } from "./cache-bus.js";

function parseApiKeyMetadata(rawMetadata: unknown): Record<string, unknown> | null {
  if (rawMetadata && typeof rawMetadata === "object" && !Array.isArray(rawMetadata)) {
    return rawMetadata as Record<string, unknown>;
  }

  if (typeof rawMetadata === "string") {
    try {
      const parsed = JSON.parse(rawMetadata) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Legacy hash used by early Better Auth-style keys: SHA-256 → base64url.
 * Kept for backward compatibility while migrating to HMAC-SHA256.
 */
function hashApiKeyLegacy(key: string): string {
  const hash = createHash("sha256").update(key).digest();
  return hash.toString("base64url");
}

/**
 * SEC-C-01: proof the agent expects in node_handshake_response — lowercase
 * hex SHA-256 over api_key || nonce || node_id. Agents since v1.46.0 drop
 * every frame until this verifies, so it must match the agent's
 * compute_handshake_tag() byte for byte.
 */
export function computeAgentHandshakeTag(apiKey: string, nonce: string, nodeId: string): string {
  return createHash("sha256").update(`${apiKey}${nonce}${nodeId}`).digest("hex");
}

// In-memory cache for verified agent API keys: "nodeId:sha256(presentedKey)"
// → expiry timestamp. Keyed on the presented secret so the cache is consulted
// BEFORE any database work.
const verifiedKeyCache = new Map<string, number>();
const CACHE_TTL_MS = 30_000; // 30 seconds

function presentedKeyCacheId(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex");
}

function getCachedVerification(nodeId: string, presentedHash: string): boolean | null {
  const cacheKey = `${nodeId}:${presentedHash}`;
  const expiry = verifiedKeyCache.get(cacheKey);
  if (expiry === undefined) return null;
  if (Date.now() > expiry) {
    verifiedKeyCache.delete(cacheKey);
    return null;
  }
  return true;
}

function setCachedVerification(nodeId: string, presentedHash: string, ttlMs = CACHE_TTL_MS): void {
  const cacheKey = `${nodeId}:${presentedHash}`;
  verifiedKeyCache.set(cacheKey, Date.now() + Math.max(1000, Math.min(CACHE_TTL_MS, ttlMs)));
  // Periodically prune stale entries
  if (verifiedKeyCache.size > 1000) {
    const now = Date.now();
    for (const [k, v] of verifiedKeyCache) {
      if (now > v) verifiedKeyCache.delete(k);
    }
  }
}

type AgentKeySelect = {
  id: string;
  key: string;
  enabled: boolean;
  expiresAt: Date | null;
  metadata: unknown;
  userId: string;
  user: { banned: boolean | null };
};

/**
 * Validates that an API key is active and assigned to the given node.
 * Cache-first (keyed by sha256 of the presented key), then one indexed
 * lookup by the non-secret keyLookup id and a single HMAC comparison.
 */
export async function verifyAgentApiKey(
  prisma: PrismaClient,
  nodeId: string,
  apiKey: string,
): Promise<boolean> {
  if (!nodeId || !apiKey) {
    return false;
  }

  try {
    const presentedHash = presentedKeyCacheId(apiKey);
    const cached = getCachedVerification(nodeId, presentedHash);
    if (cached === true) return true;

    const select = {
      id: true,
      key: true,
      enabled: true,
      expiresAt: true,
      metadata: true,
      userId: true,
      user: { select: { banned: true } },
    } as const;

    const lookup = apiKeyLookupValue(apiKey);
    let apiKeyRecord: AgentKeySelect | null = await prisma.apikey.findUnique({
      where: { keyLookup: lookup },
      select,
    });
    if (apiKeyRecord && !matchApiKeyHash(apiKey, apiKeyRecord.key, apiKeyRecord.metadata).matched) {
      apiKeyRecord = null;
    }

    // Legacy rows without a lookup id: bounded scan with a null filter and a
    // one-time backfill so subsequent requests use the indexed path.
    if (!apiKeyRecord) {
      const prefix = apiKey.includes("_") ? apiKey.split("_")[0] : "";
      const candidates = await prisma.apikey.findMany({
        where: { keyLookup: null, ...(prefix ? { prefix } : {}) },
        select,
      });
      for (const candidate of candidates) {
        const result = matchApiKeyHash(apiKey, candidate.key, candidate.metadata);
        if (result.matched) {
          if (result.matchedPrevious) warnApiKeySecretRotationNeeded();
          apiKeyRecord = candidate;
          prisma.apikey
            .update({ where: { id: candidate.id }, data: { keyLookup: lookup } })
            .catch(() => {});
          break;
        }
      }
    }

    // Legacy SHA-256 base64url format: only when explicitly enabled.
    if (!apiKeyRecord && isLegacyHashAllowed()) {
      const legacyRecord = await prisma.apikey.findUnique({
        where: { key: hashApiKeyLegacy(apiKey) },
        select,
      });
      if (legacyRecord) {
        apiKeyRecord = legacyRecord;
        prisma.apikey
          .update({ where: { id: legacyRecord.id }, data: { keyLookup: lookup } })
          .catch(() => {});
      }
    }

    if (!apiKeyRecord || !apiKeyRecord.enabled) {
      return false;
    }

    // Node agent keys are machine credentials, but a banned owner must not
    // keep a live agent session: fail closed on ban.
    if (apiKeyRecord.user?.banned) {
      return false;
    }

    if (apiKeyRecord.expiresAt && new Date(apiKeyRecord.expiresAt) < new Date()) {
      return false;
    }

    const metadata = parseApiKeyMetadata(apiKeyRecord.metadata as unknown);

    if (!metadata) {
      return false;
    }

    if (typeof metadata.nodeId !== "string" || metadata.nodeId !== nodeId) {
      return false;
    }

    // Cache successful verification, clamped so a cached entry never outlives
    // the key itself. Keys expiring within 5s are not cached at all.
    if (apiKeyRecord.expiresAt) {
      const msLeft = new Date(apiKeyRecord.expiresAt).getTime() - Date.now();
      if (msLeft <= 5000) return true;
      setCachedVerification(nodeId, presentedHash, msLeft);
    } else {
      setCachedVerification(nodeId, presentedHash);
    }

    // Fire-and-forget: track usage (requestCount + lastRequest). Cache hits
    // above never reach here, so steady-state polling performs no writes.
    prisma.apikey.update({
      where: { id: apiKeyRecord.id },
      data: {
        lastRequest: new Date(),
        requestCount: { increment: 1 },
      },
    }).catch(() => {
      // Best-effort — don't fail the request if tracking fails
    });

    return true;
  } catch {
    return false;
  }
}

/**
 * Invalidate cached agent API key verifications.
 * Call this when an API key is revoked, disabled, or rotated.
 * If `nodeId` is provided, only clears cache entries for that node.
 *
 * Broadcasts to sibling workers when clustered (see lib/cache-bus.ts).
 */
export function invalidateAgentApiKeyCache(nodeId?: string): void {
  clearLocalAgentApiKeyCache(nodeId);
  broadcastCacheInvalidate("agent-auth", nodeId ? { nodeId } : { flushAll: true });
}

function clearLocalAgentApiKeyCache(nodeId?: string): void {
  if (nodeId) {
    const prefix = `${nodeId}:`;
    for (const key of verifiedKeyCache.keys()) {
      if (key.startsWith(prefix)) {
        verifiedKeyCache.delete(key);
      }
    }
  } else {
    verifiedKeyCache.clear();
  }
}

// Multi-worker: apply invalidations received from sibling workers via IPC.
onCacheInvalidate("agent-auth", (payload) => {
  if (payload.flushAll || !payload.nodeId) {
    clearLocalAgentApiKeyCache();
  } else {
    clearLocalAgentApiKeyCache(payload.nodeId);
  }
});
