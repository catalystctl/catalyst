/**
 * Standalone API Key Service
 *
 * Implements API key creation, verification, and deletion directly against
 * the `apikey` Prisma model. This replaces the better-auth `apiKey` plugin
 * which is not available in v1.6.2.
 *
 * Permission model:
 *   - `allPermissions: true`  → key inherits all creator's permissions (snapshot at creation time)
 *   - `allPermissions: false` → key only has the specific permissions in the `permissions` array
 *   - An API key can NEVER have more permissions than its creator had at creation time
 */

import { prisma } from "../db.js";
import type { Prisma } from "../generated/prisma/client.js";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "crypto";
import { invalidateAgentApiKeyCache } from "../lib/agent-auth.js";
import {
  cacheTtlBoundedByExpiry,
  clampApiKeyCacheTtl,
  type KeyGrantJson,
} from "../lib/api-key-rbac.js";
import { SimpleCache, registerCacheStats } from "../lib/cache.js";
import { broadcastCacheInvalidate, onCacheInvalidate } from "../lib/cache-bus.js";
import { checkRateLimit } from "../lib/rate-limiter.js";
import { config, isFairMode } from "../config.js";

const DEFAULT_PREFIX = "catalyst";
const KEY_LENGTH = 32; // bytes of randomness

/**
 * Resolve the HMAC secret used to hash panel/agent API keys.
 *
 * A dedicated `API_KEY_SECRET` is required in production (hard error);
 * outside production it falls back to `BETTER_AUTH_SECRET` for one-liner /
 * local installs. Never falls back to a hardcoded constant.
 */
let warnedAboutApiKeySecretFallback = false;

export function resolveApiKeySecret(): string {
  const dedicated = config.auth.apiKeySecret?.trim();
  if (dedicated) {
    return dedicated;
  }

  if (config.server.nodeEnv === "production") {
    throw new Error(
      "API_KEY_SECRET environment variable is required in production " +
        "(set a dedicated secret: openssl rand -base64 32)",
    );
  }

  const authSecret = config.auth.betterAuthSecret?.trim();
  if (authSecret) {
    // Cache onto process.env so subsequent lookups (and other modules) see a
    // stable, non-empty API_KEY_SECRET for the rest of the process lifetime.
    process.env.API_KEY_SECRET = authSecret;
    if (!warnedAboutApiKeySecretFallback && config.server.nodeEnv !== "test") {
      warnedAboutApiKeySecretFallback = true;
      console.warn(
        "[api-key-service] API_KEY_SECRET is unset; falling back to BETTER_AUTH_SECRET. " +
          "Set a dedicated API_KEY_SECRET (openssl rand -base64 32) for key-rotation isolation.",
      );
    }
    return authSecret;
  }

  throw new Error(
    "API_KEY_SECRET environment variable is required and must be a non-empty secret " +
      "(or set BETTER_AUTH_SECRET as a fallback)",
  );
}

function requireApiKeySecret(): string {
  return resolveApiKeySecret();
}

/**
 * Hash an API key using HMAC-SHA256 with a per-key random salt.
 *
 * Each key gets a fresh 16-byte salt (stored alongside the record once the
 * `salt` column migration lands; until then the salt is derived from the key
 * prefix for lookup, plus a random per-key component persisted in the record
 * metadata). Verification HMACs with the stored salt.
 */
export function hashApiKey(key: string, salt?: string): string {
  const effectiveSalt = salt ?? key.slice(0, 16);
  const secret = requireApiKeySecret();
  return createHmac("sha256", secret).update(key + effectiveSalt).digest("hex");
}

export function newApiKeySalt(): string {
  return randomBytes(16).toString("hex");
}

/**
 * Non-secret deterministic lookup id stored alongside the hash so verification
 * is one indexed row lookup + one HMAC instead of an unindexed scan over every
 * key sharing the prefix. Derived from the presented secret (SHA-256), which
 * is one-way and cannot be used to forge a key.
 */
export function apiKeyLookupValue(fullKey: string): string {
  return createHash("sha256").update(`catalyst-apikey-lookup:${fullKey}`).digest("hex");
}

/**
 * Constant-time comparison of a presented key against one stored record,
 * covering per-key salt, deterministic legacy salt, legacy unsalted and the
 * secret-rotation grace hashes.
 */
export function matchApiKeyHash(
  fullKey: string,
  storedKey: string,
  rawMetadata: unknown,
): { matched: boolean; matchedPrevious: boolean } {
  const meta = parseApiKeyRecordMetadata(rawMetadata);
  const salted = meta?.salt ? hashApiKey(fullKey, meta.salt) : null;
  const deterministic = hashApiKey(fullKey);
  const legacyUnsalted = isLegacyHashAllowed() ? hashApiKeyLegacyUnsalted(fullKey) : null;
  const prevSalted = meta?.salt ? hashApiKeyPreviousSecret(fullKey, meta.salt) : null;
  const prevDeterministic = hashApiKeyPreviousSecret(fullKey);
  const matchedCurrent =
    (salted !== null && timingSafeCompare(storedKey, salted)) ||
    timingSafeCompare(storedKey, deterministic) ||
    (legacyUnsalted !== null && timingSafeCompare(storedKey, legacyUnsalted));
  const matchedPrevious =
    (prevSalted !== null && timingSafeCompare(storedKey, prevSalted)) ||
    (prevDeterministic !== null && timingSafeCompare(storedKey, prevDeterministic));
  return {
    matched: Boolean(matchedCurrent || matchedPrevious),
    matchedPrevious: Boolean(matchedPrevious && !matchedCurrent),
  };
}

/** Legacy unsalted sha256 path — only honored when explicitly enabled. */
export function hashApiKeyLegacyUnsalted(key: string): string {
  const secret = requireApiKeySecret();
  return createHmac("sha256", secret).update(key).digest("hex");
}

let warnedAboutApiKeySecretRotation = false;

/**
 * Rotation grace: keys minted before a dedicated API_KEY_SECRET existed
 * were HMAC'd under BETTER_AUTH_SECRET. When a reconfigure mints the
 * dedicated secret those stored hashes stop matching — retry verification
 * under the auth secret so existing keys keep working until re-issued.
 * Returns null when there is no distinct previous secret to try.
 */
export function hashApiKeyPreviousSecret(key: string, salt?: string): string | null {
  const current = config.auth.apiKeySecret?.trim();
  const authSecret = config.auth.betterAuthSecret?.trim();
  if (!current || !authSecret || authSecret === current) {
    return null;
  }
  const effectiveSalt = salt ?? key.slice(0, 16);
  return createHmac("sha256", authSecret).update(key + effectiveSalt).digest("hex");
}

export function warnApiKeySecretRotationNeeded(): void {
  if (!warnedAboutApiKeySecretRotation && config.server.nodeEnv !== "test") {
    warnedAboutApiKeySecretRotation = true;
    console.warn(
      "[api-key-service] An API key verified under the pre-rotation secret. " +
        "Re-issue API keys from the panel so they hash under the dedicated API_KEY_SECRET.",
    );
  }
}

export function isLegacyHashAllowed(): boolean {
  return config.auth.allowLegacyApiKeyHash;
}

export function parseApiKeyRecordMetadata(raw: unknown): { salt?: string } | null {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const salt = (raw as Record<string, unknown>).salt;
    return { salt: typeof salt === "string" ? salt : undefined };
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const salt = (parsed as Record<string, unknown>).salt;
        return { salt: typeof salt === "string" ? salt : undefined };
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function timingSafeCompare(a: string, b: string): boolean {
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}

export interface CreateApiKeyParams {
  userId: string;
  name?: string;
  prefix?: string;
  expiresIn?: number; // seconds
  allPermissions?: boolean;
  permissions?: string[];
  /**
   * Exact target-aware ceiling stored in apikey.grants (rulings C11/C12).
   * Null or empty keeps the legacy flat-permissions ceiling. Grant-level
   * expiry is rejected on writes; the key row's expiresAt is the only expiry.
   */
  grants?: KeyGrantJson[] | null;
  metadata?: Record<string, unknown>;
  rateLimitEnabled?: boolean;
  rateLimitMax?: number;
  rateLimitTimeWindow?: number;
}

export interface ApiKeyRecord {
  id: string;
  key: string; // Full key — only returned once at creation
  name: string | null;
  prefix: string | null;
  start: string | null;
  enabled: boolean;
  expiresAt: Date | null;
  allPermissions: boolean;
  permissions: string[];
  metadata: unknown;
  rateLimitEnabled: boolean;
  rateLimitMax: number;
  rateLimitTimeWindow: number;
  userId: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface VerifiedApiKey {
  valid: true;
  key: {
    id: string;
    name: string | null;
    allPermissions: boolean;
    permissions: string[];
    metadata: unknown;
    userId: string;
  };
  user: {
    id: string;
    email: string;
    name: string;
    username: string;
    emailVerified: boolean;
    role: string;
    banned: boolean;
    lockedUntil: Date | null;
  };
}

/**
 * Create a new API key. Returns the full key (only shown once) and the DB record.
 */
export async function createApiKey(params: CreateApiKeyParams): Promise<ApiKeyRecord> {
  const {
    userId,
    name,
    prefix = DEFAULT_PREFIX,
    expiresIn,
    allPermissions = false,
    permissions = [],
    grants = null,
    metadata,
    rateLimitEnabled = true,
    rateLimitMax = 100,
    rateLimitTimeWindow = 60000,
  } = params;

  if (!userId) {
    throw new Error("userId is required to create an API key");
  }

  // Generate random key + random per-key salt (randomBytes(16) hex).
  // The salt travels in the record metadata until the `salt` column migration
  // lands; verification reads it back and HMACs with it.
  const random = randomBytes(KEY_LENGTH).toString("base64url");
  const fullKey = `${prefix}_${random}`;
  const salt = newApiKeySalt();
  const hashedKey = hashApiKey(fullKey, salt);
  const mergedMetadata = { ...(metadata ?? {}), salt };

  // Calculate expiry
  const expiresAt = expiresIn ? new Date(Date.now() + expiresIn * 1000) : null;

  // Calculate rate limit refill
  const remaining = rateLimitEnabled ? rateLimitMax : null;
  const refillInterval = rateLimitEnabled ? rateLimitTimeWindow : null;
  const refillAmount = rateLimitEnabled ? rateLimitMax : null;

  const record = await prisma.apikey.create({
    data: {
      name: name || null,
      key: hashedKey,
      keyLookup: apiKeyLookupValue(fullKey),
      start: `${fullKey.slice(0, prefix.length + 3)  }...`,
      prefix,
      userId,
      enabled: true,
      expiresAt,
      allPermissions,
      permissions,
      // A non-empty grants array is the exact target-aware ceiling; the
      // resolver prefers it over the legacy flat permissions column.
      ...(grants && grants.length > 0
        ? { grants: grants as unknown as Prisma.InputJsonValue }
        : {}),
      metadata: mergedMetadata as any,
      rateLimitEnabled,
      rateLimitTimeWindow,
      rateLimitMax,
      remaining,
      refillInterval,
      refillAmount,
      lastRefillAt: new Date(),
    },
  });

  return {
    id: record.id,
    key: fullKey,
    name: record.name,
    prefix: record.prefix,
    start: record.start,
    enabled: record.enabled,
    expiresAt: record.expiresAt,
    allPermissions: record.allPermissions,
    permissions: record.permissions,
    metadata: record.metadata,
    rateLimitEnabled: record.rateLimitEnabled,
    rateLimitMax: record.rateLimitMax,
    rateLimitTimeWindow: record.rateLimitTimeWindow,
    userId: record.userId,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/**
 * Verify an API key. Returns the key record and associated user if valid.
 *
 * Salts are stored per record (metadata.salt until the `salt` column
 * migration lands), so verification scans the prefix bucket and compares
 * HMACs with each candidate's stored salt (constant-time). Pre-salt keys
 * (deterministic salt) verify during the rotation window; the legacy
 * unsalted sha256/base64url formats only verify when explicitly enabled.
 *
 * The identity resolution (prefix scan + user/role includes + HMAC compares)
 * is cached for a short TTL keyed by the hashed full key, flushed via the
 * 'apikey' cache-bus channel on revoke/update. The TTL clamps to 1s..30s and
 * never outlives the key-row expiry; only live (enabled, unexpired) records
 * are cached, so expired input is never cached as valid (C12). Rate-limit
 * accounting still runs against the DB with CAS guards, so cross-worker
 * budgets stay exact; the cached `remaining` is advisory only. Set
 * AUTH_APIKEY_CACHE_TTL_MS=0 to disable.
 */
const DEFAULT_APIKEY_CACHE_TTL_MS = 15_000;

function resolvedApikeyCacheTtl(): number {
  // C12: clamp to 1s..30s; a non-positive configured value disables the cache.
  return clampApiKeyCacheTtl(config.auth.apiKeyCacheTtlMs, DEFAULT_APIKEY_CACHE_TTL_MS);
}

type ApiKeyCandidate = {
  id: string;
  name: string | null;
  enabled: boolean;
  expiresAt: Date | null;
  rateLimitEnabled: boolean;
  rateLimitMax: number;
  rateLimitTimeWindow: number;
  refillInterval: number | null;
  refillAmount: number | null;
  lastRefillAt: Date | null;
  remaining: number | null;
  allPermissions: boolean;
  permissions: string[];
  metadata: unknown;
  userId: string;
  user: {
    id: string;
    email: string;
    name: string | null;
    username: string;
    emailVerified: boolean;
    role: string;
    banned: boolean | null;
    lockedUntil: Date | null;
    roles: Array<{ name: string; permissions: string[] }>;
  };
};

const verifiedKeyCache = new SimpleCache<string, ApiKeyCandidate>(DEFAULT_APIKEY_CACHE_TTL_MS, 2000);
registerCacheStats('apikey.verify', () => verifiedKeyCache.stats());

export function invalidateVerifiedApiKeyCache(): void {
  verifiedKeyCache.clear();
  broadcastCacheInvalidate('apikey', { flushAll: true });
}

onCacheInvalidate('apikey', () => verifiedKeyCache.clear());

/**
 * Batched usage statistics: accumulating requestCount/lastRequest in memory
 * and flushing periodically keeps the hot verification path free of Postgres
 * writes (the previous CAS UPDATE per request serialised on one row under
 * sustained API-key polling). A crash loses at most the last flush window of
 * usage counters, never auth correctness.
 */
const USAGE_FLUSH_INTERVAL_MS = 15_000;
const USAGE_FLUSH_THRESHOLD = 200;
const pendingUsage = new Map<string, { lastRequest: Date; count: number }>();
let usageTimer: ReturnType<typeof setTimeout> | null = null;
let pendingUsageTotal = 0;

function scheduleUsageFlush(): void {
  if (usageTimer) return;
  usageTimer = setTimeout(() => {
    usageTimer = null;
    void flushApiKeyUsage();
  }, USAGE_FLUSH_INTERVAL_MS);
  usageTimer.unref?.();
}

function recordApiKeyUsage(id: string): void {
  const now = new Date();
  const entry = pendingUsage.get(id);
  if (entry) {
    entry.count += 1;
    entry.lastRequest = now;
  } else {
    pendingUsage.set(id, { lastRequest: now, count: 1 });
  }
  pendingUsageTotal += 1;
  if (pendingUsageTotal >= USAGE_FLUSH_THRESHOLD) {
    void flushApiKeyUsage();
  } else {
    scheduleUsageFlush();
  }
}

/** Flush accumulated API-key usage counters to Postgres. */
export async function flushApiKeyUsage(): Promise<void> {
  if (usageTimer) {
    clearTimeout(usageTimer);
    usageTimer = null;
  }
  if (pendingUsage.size === 0) return;
  const snapshot = [...pendingUsage.entries()];
  pendingUsage.clear();
  pendingUsageTotal = 0;
  await Promise.all(
    snapshot.map(([id, entry]) =>
      prisma.apikey
        .update({
          where: { id },
          data: {
            lastRequest: entry.lastRequest,
            requestCount: { increment: entry.count },
          },
        })
        .catch(() => {}),
    ),
  );
}


export async function verifyApiKey(fullKey: string): Promise<VerifiedApiKey | null> {
  const cacheTtl = resolvedApikeyCacheTtl();
  const cacheKey = cacheTtl > 0 ? createHash("sha256").update(fullKey).digest("hex") : null;

  let apiKeyRecord: ApiKeyCandidate | null = null;

  if (cacheKey) {
    apiKeyRecord = verifiedKeyCache.get(cacheKey) ?? null;
  }

  if (!apiKeyRecord) {
    const lookup = apiKeyLookupValue(fullKey);
    const include = {
      user: {
        select: {
          id: true,
          email: true,
          name: true,
          username: true,
          emailVerified: true,
          role: true,
          banned: true,
          lockedUntil: true,
          roles: {
            select: { name: true, permissions: true },
          },
        },
      },
    } as const;
    // Deterministic single-row lookup for keys created with a lookup id.
    const byLookup = await prisma.apikey.findUnique({
      where: { keyLookup: lookup },
      include,
    });
    if (byLookup && matchApiKeyHash(fullKey, byLookup.key, byLookup.metadata).matched) {
      apiKeyRecord = byLookup as unknown as ApiKeyCandidate;
    } else if (!byLookup) {
      // Legacy rows created before keyLookup existed: bounded fallback scan,
      // then backfill the lookup id so the next verification is indexed.
      const prefix = fullKey.includes("_") ? fullKey.split("_")[0] : "";
      const candidates = await prisma.apikey.findMany({
        where: { prefix: prefix || undefined, keyLookup: null },
        include,
      });
      for (const candidate of candidates) {
        const result = matchApiKeyHash(fullKey, candidate.key, candidate.metadata);
        if (result.matched) {
          if (result.matchedPrevious) warnApiKeySecretRotationNeeded();
          apiKeyRecord = candidate as unknown as ApiKeyCandidate;
          prisma.apikey
            .update({ where: { id: candidate.id }, data: { keyLookup: lookup } })
            .catch(() => {});
          break;
        }
      }
    }

  }

  if (!apiKeyRecord || !apiKeyRecord.enabled) {
    return null;
  }

  const verifiedAt = new Date();
  if (apiKeyRecord.expiresAt && new Date(apiKeyRecord.expiresAt) < verifiedAt) {
    return null;
  }

  if (cacheKey) {
    // C12: the cached identity never outlives the key-row expiry.
    const ttl = cacheTtlBoundedByExpiry(
      cacheTtl,
      apiKeyRecord.expiresAt ? new Date(apiKeyRecord.expiresAt) : null,
      verifiedAt,
    );
    if (ttl > 0) {
      verifiedKeyCache.set(cacheKey, apiKeyRecord, ttl);
    }
  }

  // Rate limit check — fixed window in Redis (or process-local fallback),
  // bypassed in benchmark fair mode (single config policy). Accounting no
  // longer writes the apikey row on every request.
  if (!isFairMode() && apiKeyRecord.rateLimitEnabled) {
    const decision = await checkRateLimit(
      "apikey",
      apiKeyRecord.id,
      apiKeyRecord.rateLimitMax,
      apiKeyRecord.refillInterval ?? apiKeyRecord.rateLimitTimeWindow,
    );
    if (!decision.allowed) {
      return null;
    }
  }
  // Usage statistics are batched in memory and flushed periodically.
  recordApiKeyUsage(apiKeyRecord.id);

  const userRole = apiKeyRecord.user.roles?.[0]?.name || "user";

  return {
    valid: true,
    key: {
      id: apiKeyRecord.id,
      name: apiKeyRecord.name,
      allPermissions: apiKeyRecord.allPermissions,
      permissions: apiKeyRecord.permissions,
      metadata: apiKeyRecord.metadata,
      userId: apiKeyRecord.userId,
    },
    user: {
      id: apiKeyRecord.user.id,
      email: apiKeyRecord.user.email,
      name: apiKeyRecord.user.name || "",
      username: apiKeyRecord.user.username,
      emailVerified: !!apiKeyRecord.user.emailVerified,
      role: userRole,
      banned: Boolean(apiKeyRecord.user.banned),
      lockedUntil: apiKeyRecord.user.lockedUntil ?? null,
    },
  };
}

/**
 * Delete (revoke) an API key by ID. On enabled=false/delete the panel closes
 * live sockets and fails pending node requests immediately (no TTL lag):
 * agent keys drop the node socket, panel keys drop the user's WS sessions.
 */
export async function deleteApiKey(keyId: string, userId?: string): Promise<boolean> {
  const where: any = { id: keyId };
  if (userId) {
    where.userId = userId;
  }

  try {
    const doomed = await prisma.apikey.findUnique({
      where: { id: keyId },
      select: { id: true, metadata: true, userId: true },
    });
    await prisma.apikey.delete({ where });
    // Invalidate agent-auth cache so revoked keys are immediately rejected
    invalidateAgentApiKeyCache();
    // Flush cached verifications for the same reason (no TTL lag).
    invalidateVerifiedApiKeyCache();
    try {
      const { getWsGateway } = await import("../websocket/gateway.js");
      const gw = getWsGateway();
      const meta = parseApiKeyRecordMetadata(doomed?.metadata as unknown);
      const nodeId = (doomed?.metadata as unknown as Record<string, unknown> | null)?.["nodeId"];
      if (typeof nodeId === "string" && gw) {
        gw.closeAgentConnections?.(nodeId, "API key revoked");
        gw.failPendingRequestsForNodePublic?.(nodeId, "API key revoked");
      } else if (doomed?.userId && gw?.disconnectUser) {
        gw.disconnectUser(doomed.userId);
      }
      void meta;
    } catch { /* best-effort */ }
    return true;
  } catch {
    return false;
  }
}

export interface UpdateApiKeyParams {
  name?: string;
  enabled?: boolean;
  rateLimitMax?: number;
  rateLimitTimeWindow?: number;
}

/**
 * Update an API key by ID. Invalidates the agent-auth cache on success
 * so that changes (e.g. disabling a key) take effect immediately.
 */
export async function updateApiKey(
  keyId: string,
  params: UpdateApiKeyParams,
) {
  const updateData: any = { updatedAt: new Date() };
  if (params.name !== undefined) updateData.name = params.name;
  if (params.enabled !== undefined) updateData.enabled = params.enabled;
  if (params.rateLimitMax !== undefined) {
    updateData.rateLimitMax = params.rateLimitMax;
    updateData.refillAmount = params.rateLimitMax;
  }
  if (params.rateLimitTimeWindow !== undefined) {
    updateData.rateLimitTimeWindow = params.rateLimitTimeWindow;
    updateData.refillInterval = params.rateLimitTimeWindow;
  }

  try {
    const record = await prisma.apikey.update({
      where: { id: keyId },
      data: updateData,
      select: {
        id: true,
        name: true,
        prefix: true,
        start: true,
        enabled: true,
        expiresAt: true,
        lastRequest: true,
        requestCount: true,
        remaining: true,
        rateLimitMax: true,
        rateLimitTimeWindow: true,
        allPermissions: true,
        permissions: true,
        metadata: true,
        createdAt: true,
        updatedAt: true,
        userId: true,
        user: {
          select: { id: true, username: true, email: true },
        },
      },
    });

    // Invalidate agent-auth cache so changes take effect immediately
    invalidateAgentApiKeyCache();
    // Flush cached verifications so enable/disable/limit changes apply now.
    invalidateVerifiedApiKeyCache();
    // enabled=false revokes now: close live sockets + fail pending requests.
    if (params.enabled === false) {
      try {
        const { getWsGateway } = await import("../websocket/gateway.js");
        const gw = getWsGateway();
        const nodeId = (record?.metadata as unknown as Record<string, unknown> | null)?.["nodeId"];
        if (typeof nodeId === "string" && gw) {
          (gw as unknown as { closeAgentConnections?: (id: string, reason: string) => void }).closeAgentConnections?.(nodeId, "API key disabled");
          (gw as unknown as { failPendingRequestsForNodePublic?: (id: string, reason: string) => void }).failPendingRequestsForNodePublic?.(nodeId, "API key disabled");
        } else if (record?.userId && gw?.disconnectUser) {
          gw.disconnectUser(record.userId);
        }
      } catch { /* best-effort */ }
    }

    return record;
  } catch {
    return null;
  }
}


