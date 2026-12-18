/**
 * SFTP Token Manager
 *
 * Manages dedicated, single-purpose SFTP tokens per user+server pair.
 * Tokens are prefixed with `sftp_` and stored in an in-memory cache.
 * Both the API endpoint and the SFTP server validate against this cache.
 *
 * Tokens are automatically revoked when a user is removed from a server.
 */

import crypto from "crypto";
import { prisma } from "../db.js";
import { broadcastCacheInvalidate, onCacheInvalidate } from "../lib/cache-bus.js";
import { decryptSftpToken, encryptSftpToken } from "../lib/sftp-token-vault.js";
import { getWsGateway } from "../websocket/gateway.js";

function broadcastSftpRevoke(): void {
  try {
    broadcastCacheInvalidate("sftp", { flushAll: true });
  } catch { /* degraded */ }
}

/**
 * Server-scoped live invalidation for SFTP token changes — same emission
 * sftp.ts uses (routeToClients with a sftp_tokens_changed payload). Extracted
 * here so every revocation path (ban hook, brute-force lockout, role/invite
 * removal, admin user edits, session revalidation) notifies open SFTP tabs,
 * not just the panel-side sftp.ts routes.
 */
function pushSftpTokensChangedForServers(serverIds: Iterable<string>): void {
  try {
    const wsGateway = getWsGateway();
    if (typeof wsGateway?.routeToClients !== "function") return;
    for (const serverId of serverIds) {
      void Promise.resolve(
        wsGateway.routeToClients(serverId, {
          type: "sftp_tokens_changed",
          serverId,
          timestamp: Date.now(),
        }),
      ).catch(() => {});
    }
  } catch {
    /* WS push is best-effort */
  }
}

onCacheInvalidate("sftp", () => {
  // Remote revoke: drop all local tokens so revalidation hits the database.
  // Tokens are short-lived and re-minted on demand; coarse clear is safe.
  for (const entry of sftpTokenCache.values()) {
    try { unindexToken(entry.token); } catch { /* ignore */ }
  }
  sftpTokenCache.clear();
});

const sftpTokenCache = new Map<string, SftpTokenEntry>();

/** Indexed lookup by token hash for O(1) validation */
const tokenIndex = new Map<string, string>(); // tokenHash -> `${userId}:${serverId}`


/** Add token to index (internal helper) */
function indexToken(token: string, userId: string, serverId: string) {
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  tokenIndex.set(tokenHash, `${userId}:${serverId}`);
}

/** Remove token from index (internal helper) */
function unindexToken(token: string) {
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  tokenIndex.delete(tokenHash);
}

interface SftpTokenEntry {
  token: string;
  userId: string;
  serverId: string;
  createdAt: number;
  expiresAt: number;
  ttlMs: number;
  /** Mint-time / last-check ban snapshot: true = banned, null = not yet checked. */
  banned?: boolean | null;
  /** Mint-time / last-check lock snapshot: future timestamp = locked, null = not yet checked. */
  lockedUntil?: string | Date | null;
}

/** Default TTL if none specified: 15 minutes (short-lived by default). */
const DEFAULT_TTL_MS = 15 * 60 * 1000;

/**
 * Permanent tokens share the agent's required `sftp_` prefix but carry a
 * distinct marker so logs and validation can tell them apart without a DB
 * lookup for every short-lived token.
 */
export const PERMANENT_SFTP_TOKEN_PREFIX = "sftp_perm_";

/** How often a permanent token's lastUsedAt is written (connections are cheap; writes are not). */
const LAST_USED_WRITE_INTERVAL_MS = 5 * 60 * 1000;

/** id -> last lastUsedAt write, in this process. */
const lastPermanentUsageWrite = new Map<string, number>();

/** Minimum TTL: 1 minute */
const MIN_TTL_MS = 60 * 1000;

/** Maximum TTL: 24 hours (long-lived tokens widen the revocation window). */
const MAX_TTL_MS = 24 * 60 * 60 * 1000;

/** Allowed TTL options presented to the user (label, milliseconds) */
export const SFTP_TTL_OPTIONS = [
  { label: "5 minutes", value: 5 * 60 * 1000 },
  { label: "15 minutes", value: 15 * 60 * 1000 },
  { label: "30 minutes", value: 30 * 60 * 1000 },
  { label: "1 hour", value: 60 * 60 * 1000 },
  { label: "6 hours", value: 6 * 60 * 60 * 1000 },
  { label: "24 hours", value: 24 * 60 * 60 * 1000 },
] as const;

/**
 * Resolve a TTL value, clamping to allowed range.
 */
export function resolveSftpTtl(ttlMs?: number | null): number {
  if (ttlMs === null || ttlMs === undefined) return DEFAULT_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) return DEFAULT_TTL_MS;
  return Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, ttlMs));
}

/** SHA-256 hash used to look a permanent token up without storing it. */
function hashPermanentToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export interface PermanentSftpTokenInfo {
  token: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface PermanentSftpTokenRow {
  id: string;
  userId: string;
  serverId: string;
  tokenHash: string;
  tokenCiphertext: string;
  createdAt: Date;
  lastUsedAt: Date | null;
}

/**
 * Create (or rotate) the single permanent SFTP token for a user+server pair.
 * The raw value is returned once; the stored ciphertext lets the owner read it
 * back later. Callers must check the admin setting before calling.
 */
export async function generatePermanentSftpToken(
  userId: string,
  serverId: string,
): Promise<PermanentSftpTokenInfo> {
  const token = `${PERMANENT_SFTP_TOKEN_PREFIX}${crypto.randomBytes(32).toString("hex")}`;
  const tokenHash = hashPermanentToken(token);
  const tokenCiphertext = encryptSftpToken(token);
  const row = await prisma.sftpPermanentToken.upsert({
    where: { userId_serverId: { userId, serverId } },
    create: { userId, serverId, tokenHash, tokenCiphertext },
    update: {
      tokenHash,
      tokenCiphertext,
      createdAt: new Date(),
      lastUsedAt: null,
    },
  });
  lastPermanentUsageWrite.delete(row.id);
  return {
    token,
    createdAt: row.createdAt.getTime(),
    lastUsedAt: null,
  };
}

/** Read a user's permanent token for a server, decrypting the display copy. */
export async function getPermanentSftpToken(
  userId: string,
  serverId: string,
): Promise<PermanentSftpTokenInfo | null> {
  const row = await prisma.sftpPermanentToken.findUnique({
    where: { userId_serverId: { userId, serverId } },
    omit: { tokenCiphertext: false },
  });
  if (!row) return null;
  return {
    token: decryptSftpToken(row.tokenCiphertext),
    createdAt: row.createdAt.getTime(),
    lastUsedAt: row.lastUsedAt?.getTime() ?? null,
  };
}

/** Metadata for every permanent token on a server (raw values stay owner-only). */
export async function listPermanentSftpTokensForServer(
  serverId: string,
): Promise<PermanentSftpTokenRow[]> {
  return prisma.sftpPermanentToken.findMany({
    where: { serverId },
    omit: { tokenCiphertext: false },
    orderBy: { createdAt: "asc" },
  });
}

/**
 * Validate a permanent token on connect. Checks the admin toggle first so
 * turning the feature off makes existing permanent credentials inert until it
 * is turned back on; the rows are kept so the setting is reversible.
 */
export async function validatePermanentSftpToken(
  token: string,
  serverId: string,
): Promise<{ userId: string; serverId: string } | null> {
  if (!token.startsWith(PERMANENT_SFTP_TOKEN_PREFIX)) return null;
  try {
    const { getSecuritySettings } = await import("./mailer.js");
    const settings = await getSecuritySettings();
    if (!settings.sftpPermanentTokensEnabled) return null;

    const row = await prisma.sftpPermanentToken.findUnique({
      where: { tokenHash: hashPermanentToken(token) },
      select: { id: true, userId: true, serverId: true },
    });
    if (!row || row.serverId !== serverId) return null;

    const account = await prisma.user.findUnique({
      where: { id: row.userId },
      select: { banned: true, lockedUntil: true },
    });
    if (!account || account.banned) return null;
    if (account.lockedUntil && new Date(account.lockedUntil).getTime() > Date.now()) {
      return null;
    }

    const now = Date.now();
    if (now - (lastPermanentUsageWrite.get(row.id) ?? 0) > LAST_USED_WRITE_INTERVAL_MS) {
      lastPermanentUsageWrite.set(row.id, now);
      void prisma.sftpPermanentToken
        .update({ where: { id: row.id }, data: { lastUsedAt: new Date(now) } })
        .catch(() => {});
    }

    return { userId: row.userId, serverId: row.serverId };
  } catch {
    // Fail closed: a DB/vault outage must not turn into an open SFTP door.
    return null;
  }
}

/**
 * Validate either a short-lived cache token or a persisted permanent token.
 * The fast path stays synchronous; only `sftp_perm_` values touch the DB.
 */
export async function validateSftpTokenAsync(
  token: string,
  serverId: string,
): Promise<{ userId: string; serverId: string } | null> {
  const ephemeral = validateSftpToken(token, serverId);
  if (ephemeral) return ephemeral;
  return validatePermanentSftpToken(token, serverId);
}

/**
 * Generate or return an existing valid SFTP token for a user+server pair.
 * If a valid token already exists, it is returned (with its remaining TTL).
 * If expired or missing, a new token is generated with the specified TTL.
 */
export function generateSftpToken(
  userId: string,
  serverId: string,
  ttlMs?: number,
  options?: { forceRenewal?: boolean },
): { token: string; expiresAt: number; ttlMs: number } {
  const resolvedTtl = resolveSftpTtl(ttlMs);
  const key = `${userId}:${serverId}`;

  // Check for an existing unexpired token (unless forceRenewal is set)
  const existing = sftpTokenCache.get(key);
  if (existing && existing.expiresAt > Date.now() && !options?.forceRenewal) {
    return {
      token: existing.token,
      expiresAt: existing.expiresAt,
      ttlMs: existing.ttlMs,
    };
  }

  // Remove old token from index if exists
  if (existing) {
    unindexToken(existing.token);
  }

  // Generate a new dedicated SFTP token
  const token = `sftp_${crypto.randomBytes(32).toString("hex")}`;
  const now = Date.now();

  // Snapshot the user's ban/lock state so validateSftpToken can reject
  // banned/locked holders even before the first live DB recheck lands.
  const mint: SftpTokenEntry = {
    token,
    userId,
    serverId,
    createdAt: now,
    expiresAt: now + resolvedTtl,
    ttlMs: resolvedTtl,
    banned: null,
    lockedUntil: null,
  };

  sftpTokenCache.set(key, mint);
  indexToken(token, userId, serverId);

  // Refresh the ban/lock snapshot from the DB (fire-and-forget; validation
  // stays synchronous). Also refreshes snapshots of any other live tokens
  // held by this user.
  void refreshUserStatusSnapshots(userId).catch(() => {});

  return {
    token,
    expiresAt: mint.expiresAt,
    ttlMs: resolvedTtl,
  };
}

/** How often a token's ban/lock snapshot is re-verified against the DB. */
const USER_STATUS_RECHECK_INTERVAL_MS = 30 * 1000;

/** Heartbeat revalidation window: live SFTP sessions must re-check faster. */
export const SFTP_HEARTBEAT_REVALIDATE_MS = 60 * 1000;

/** userId -> last DB recheck timestamp (throttles live status refreshes). */
const lastUserStatusCheck = new Map<string, number>();

/**
 * Refresh banned/lockedUntil snapshots for all live tokens of a user.
 * Revokes tokens whose user is banned or currently locked.
 */
async function refreshUserStatusSnapshots(userId: string): Promise<void> {
  const account = await prisma.user.findUnique({
    where: { id: userId },
    select: { banned: true, lockedUntil: true },
  });
  if (!account) return;
  const now = Date.now();
  for (const entry of sftpTokenCache.values()) {
    if (entry.userId !== userId) continue;
    entry.banned = account.banned;
    entry.lockedUntil = account.lockedUntil;
    if (account.banned || (account.lockedUntil && new Date(account.lockedUntil).getTime() > now)) {
      unindexToken(entry.token);
      sftpTokenCache.delete(`${entry.userId}:${entry.serverId}`);
    }
  }
}

/**
 * Heartbeat revalidation for live SFTP sessions: returns false when the
 * holder was banned/locked, the server is gone/suspended, or the effective
 * permission set (explicit ServerAccess + role grants + node-manage path) no
 * longer includes any file capability. Agents call this on session heartbeat
 * (directly or via validate-token); a false return must kill the session.
 */
export async function revalidateSftpSession(
  userId: string,
  serverId: string,
): Promise<boolean> {
  try {
    const account = await prisma.user.findUnique({
      where: { id: userId },
      select: { banned: true, lockedUntil: true },
    });
    if (!account) return false;
    if (account.banned) {
      await revokeSftpTokensForUser(userId, serverId);
      return false;
    }
    if (account.lockedUntil && new Date(account.lockedUntil).getTime() > Date.now()) {
      await revokeSftpTokensForUser(userId, serverId);
      return false;
    }
    const server = await prisma.server.findUnique({
      where: { id: serverId },
      select: { id: true, ownerId: true, nodeId: true, suspendedAt: true },
    });
    if (!server) {
      await revokeSftpTokensForUser(userId, serverId);
      return false;
    }
    if (process.env.SUSPENSION_ENFORCED !== "false" && server.suspendedAt) {
      return false;
    }
    if (server.ownerId === userId) return true;

    const { hasGrant, hasNodeAccess } = await import("../lib/permissions.js");
    const { resolveServerPermissions } = await import("../lib/permissions-catalog.js");
    const { decideServerAccess } = await import("../lib/server-access.js");
    const [access, rolePerms, nodeAccess] = await Promise.all([
      prisma.serverAccess.findFirst({
        where: { serverId, userId },
        select: { permissions: true },
      }),
      resolveServerPermissions(userId, serverId, server.nodeId),
      hasNodeAccess(prisma, userId, server.nodeId),
    ]);
    const explicitHasFile = access
      ? hasGrant(access.permissions, "file.read") || hasGrant(access.permissions, "file.write")
      : false;
    const decisionFor = (permission: string) =>
      decideServerAccess({
        isOwner: false,
        hasExplicitServerAccess: explicitHasFile,
        rolePermissions: rolePerms,
        hasNodeAccess: nodeAccess,
        requiredPermission: permission,
      }).allowed;
    const hasFileAccess = decisionFor("file.read") || decisionFor("file.write");
    if (!hasFileAccess) {
      await revokeSftpTokensForUser(userId, serverId);
      return false;
    }
    return true;
  } catch {
    // Fail closed: a DB outage must not extend a live SFTP session.
    return false;
  }
}

/** Kill every live SFTP session for a node (revoke/suspend path). */
export async function revokeSftpTokensForNodeServers(serverIds: string[]): Promise<number> {
  let count = 0;
  for (const serverId of serverIds) count += await revokeAllSftpTokensForServer(serverId);
  return count;
}

/**
 * Force-rotate an SFTP token for a user+server pair, invalidating any existing one.
 */
export function rotateSftpToken(
  userId: string,
  serverId: string,
  ttlMs?: number,
): { token: string; expiresAt: number; ttlMs: number } {
  return generateSftpToken(userId, serverId, ttlMs, { forceRenewal: true });
}

/**
 * Validate an SFTP token (password) and return the associated session info.
 * Called by the SFTP server on each connection attempt.
 */
export function validateSftpToken(
  token: string,
  serverId: string,
): { userId: string; serverId: string } | null {
  // O(1) lookup using token hash index
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const key = tokenIndex.get(tokenHash);
  if (!key) {
    return null;
  }

  const entry = sftpTokenCache.get(key);
  if (!entry) {
    // Index stale, clean it up
    unindexToken(token);
    return null;
  }

  // Verify serverId matches and token not expired
  if (entry.serverId === serverId && entry.expiresAt > Date.now()) {
    // Reject banned / locked users. Snapshots are set at mint time and
    // refreshed by the throttled DB recheck below.
    if (entry.banned) {
      return null;
    }
    if (entry.lockedUntil && new Date(entry.lockedUntil).getTime() > Date.now()) {
      return null;
    }

    // Throttled live recheck: tokens minted before a ban/lock (or minted when
    // the snapshot was still unknown) get revoked shortly after the fact.
    // Kept fire-and-forget so validation stays synchronous (the agent-facing
    // endpoint in index.ts does not await this function).
    const snapshotKnown = entry.banned !== null || entry.lockedUntil !== null;
    const lastCheck = snapshotKnown ? lastUserStatusCheck.get(entry.userId) ?? 0 : 0;
    const now = Date.now();
    if (now - lastCheck > USER_STATUS_RECHECK_INTERVAL_MS) {
      lastUserStatusCheck.set(entry.userId, now);
      void refreshUserStatusSnapshots(entry.userId).catch(() => {});
    }

    return { userId: entry.userId, serverId: entry.serverId };
  }

  return null;
}

/**
 * Get the current token info for a user+server pair (if any).
 * Returns null if no valid token exists.
 */
export function getSftpTokenInfo(
  userId: string,
  serverId: string,
): { token: string; expiresAt: number; ttlMs: number } | null {
  const entry = sftpTokenCache.get(`${userId}:${serverId}`);
  if (entry && entry.expiresAt > Date.now()) {
    return {
      token: entry.token,
      expiresAt: entry.expiresAt,
      ttlMs: entry.ttlMs,
    };
  }
  return null;
}

/**
 * Invalidate (delete) the SFTP token for a user+server pair.
 */
export function invalidateSftpToken(userId: string, serverId: string): void {
  const entry = sftpTokenCache.get(`${userId}:${serverId}`);
  if (entry) {
    unindexToken(entry.token);
  }
  sftpTokenCache.delete(`${userId}:${serverId}`);
  broadcastSftpRevoke();
}

/**
 * List all active (non-expired) SFTP tokens for a specific server.
 * Returns entries with token info — does NOT expose the raw token value
 * to anyone except the token owner.
 */
export function listSftpTokensForServer(
  serverId: string,
  requestUserId: string,
): Array<{
  userId: string;
  expiresAt: number;
  ttlMs: number;
  createdAt: number;
  token: string | null; // only visible to the token owner
  isSelf: boolean;
}> {
  const now = Date.now();
  const results: Array<{
    userId: string;
    expiresAt: number;
    ttlMs: number;
    createdAt: number;
    token: string | null;
    isSelf: boolean;
  }> = [];

  for (const entry of sftpTokenCache.values()) {
    if (entry.serverId === serverId && entry.expiresAt > now) {
      results.push({
        userId: entry.userId,
        expiresAt: entry.expiresAt,
        ttlMs: entry.ttlMs,
        createdAt: entry.createdAt,
        token: entry.userId === requestUserId ? entry.token : null,
        isSelf: entry.userId === requestUserId,
      });
    }
  }

  return results;
}

/**
 * Revoke (invalidate) a specific user's SFTP token for a server.
 * The server owner can revoke any user's token.
 * A user can only revoke their own token.
 */
export function revokeSftpToken(
  userId: string,
  serverId: string,
  requestUserId: string,
  isOwner: boolean,
): boolean {
  if (userId !== requestUserId && !isOwner) {
    return false; // not authorized
  }
  const key = `${userId}:${serverId}`;
  const existed = sftpTokenCache.has(key);
  const entry = sftpTokenCache.get(key);
  if (entry) {
    unindexToken(entry.token);
  }
  sftpTokenCache.delete(key);
  if (existed) broadcastSftpRevoke();
  return existed;
}

/**
 * Revoke a user's permanent token for one server.
 * Returns true when a row existed.
 */
export async function revokePermanentSftpToken(
  userId: string,
  serverId: string,
): Promise<boolean> {
  const result = await prisma.sftpPermanentToken.deleteMany({
    where: { userId, serverId },
  });
  if (result.count > 0) broadcastSftpRevoke();
  return result.count > 0;
}

/** Revoke every permanent token for a server. Returns the row count. */
export async function revokeAllPermanentSftpTokensForServer(
  serverId: string,
): Promise<number> {
  const result = await prisma.sftpPermanentToken.deleteMany({ where: { serverId } });
  if (result.count > 0) broadcastSftpRevoke();
  return result.count;
}

/**
 * Revoke ALL SFTP tokens for a specific server.
 * Used when a server is deleted or when the owner wants to kill all sessions.
 */
export async function revokeAllSftpTokensForServer(serverId: string): Promise<number> {
  let count = 0;
  for (const [key, entry] of sftpTokenCache) {
    if (entry.serverId === serverId) {
      unindexToken(entry.token);
      sftpTokenCache.delete(key);
      count++;
    }
  }
  count += await revokeAllPermanentSftpTokensForServer(serverId);
  if (count > 0) broadcastSftpRevoke();
  return count;
}

/**
 * Revoke all SFTP tokens for a specific user across ALL servers.
 * Used when a user is removed from a server or when their account is disabled.
 * If serverId is provided, only revokes tokens for that server.
 */
export async function revokeSftpTokensForUser(
  userId: string,
  serverId?: string,
): Promise<number> {
  let count = 0;
  const affectedServerIds = new Set<string>();
  for (const [key, entry] of sftpTokenCache) {
    if (entry.userId === userId) {
      if (serverId && entry.serverId !== serverId) continue;
      unindexToken(entry.token);
      sftpTokenCache.delete(key);
      affectedServerIds.add(entry.serverId);
      count++;
    }
  }
  // Read which servers hold permanent rows BEFORE deleting them, so every
  // affected server's viewers get the sftp_tokens_changed invalidation.
  let permanentServerIds: string[] = [];
  if (!serverId) {
    const rows = await prisma.sftpPermanentToken.findMany({
      where: { userId },
      select: { serverId: true },
    });
    permanentServerIds = rows.map((r) => r.serverId);
  }
  const permanent = await prisma.sftpPermanentToken.deleteMany({
    where: serverId ? { userId, serverId } : { userId },
  });
  if (permanent.count > 0) {
    if (serverId) {
      affectedServerIds.add(serverId);
    } else {
      for (const sid of permanentServerIds) affectedServerIds.add(sid);
    }
  }
  count += permanent.count;
  if (count > 0) {
    broadcastSftpRevoke();
    pushSftpTokensChangedForServers(affectedServerIds);
  }
  return count;
}

/** Clean up expired entries. Call periodically. */
export function pruneExpiredSftpTokens(): number {
  const now = Date.now();
  let pruned = 0;
  for (const [key, entry] of sftpTokenCache) {
    if (entry.expiresAt <= now) {
      unindexToken(entry.token);
      sftpTokenCache.delete(key);
      pruned++;
    }
  }
  // Keep the status-recheck throttle map bounded (only users with live tokens).
  const liveUserIds = new Set([...sftpTokenCache.values()].map((e) => e.userId));
  for (const userId of lastUserStatusCheck.keys()) {
    if (!liveUserIds.has(userId)) lastUserStatusCheck.delete(userId);
  }
  return pruned;
}

// Prune expired tokens every 5 minutes
setInterval(() => {
  pruneExpiredSftpTokens();
}, 5 * 60 * 1000);
