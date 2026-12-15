/**
 * Pure, side-effect-free helpers extracted from gateway.ts (metric
 * sanitization and the global SSE delivery predicate). Re-exported from
 * gateway.ts for existing importers.
 */


export function sanitizeMetric(value: unknown, min: number, max: number, fallback = 0): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

/** Round-and-clamp helper for integer MiB fields. */
export function sanitizeIntMetric(value: unknown, min: number, max: number, fallback = 0): number {
  return Math.round(sanitizeMetric(value, min, max, fallback));
}

/**
 * Split disk IO halves from a newer agent. Absent or non-numeric on older
 * agents, which only report the combined `diskIoMb`; returns null then so the
 * caller keeps the total instead of guessing a split.
 */
export function parseSplitDiskIo(
  readRaw: unknown,
  writeRaw: unknown,
): { diskReadMb: number; diskWriteMb: number } | null {
  if (readRaw === undefined || writeRaw === undefined) return null;
  if (!Number.isFinite(Number(readRaw)) || !Number.isFinite(Number(writeRaw))) return null;
  return { diskReadMb: sanitizeIntMetric(readRaw, 0, INT4_MAX), diskWriteMb: sanitizeIntMetric(writeRaw, 0, INT4_MAX) };
}

/**
 * History-row disk IO columns (ServerStat.blockRead/blockWrite, bytes). With a
 * split, each half is stored on its own, zero included; with only a legacy
 * total the total goes to blockRead and blockWrite stays null.
 */
export function toStatBlockIo(
  split: { diskReadMb: number; diskWriteMb: number } | null,
  totalMb: number,
): { blockRead: bigint | null; blockWrite: bigint | null } {
  if (split) {
    return {
      blockRead: BigInt(Math.round(split.diskReadMb * 1024 * 1024)),
      blockWrite: BigInt(Math.round(split.diskWriteMb * 1024 * 1024)),
    };
  }
  return { blockRead: totalMb ? BigInt(Math.round(totalMb * 1024 * 1024)) : null, blockWrite: null };
}

/**
 * Like sanitizeIntMetric, but an absent or unreadable reading stays `null`
 * instead of becoming 0 (#443): the agent omits `memoryUsageMb` when it
 * cannot read the memory counter, and 0 is a legitimate measurement. An
 * out-of-range or malformed value is still clamped to a number.
 */
export function sanitizeIntMetricOrNull(value: unknown, min: number, max: number): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(Math.min(Math.max(n, min), max));
}


/** Non-zero byte counter as BigInt for the historical ServerStat columns. */
export function toStatByteCounter(value: unknown): bigint | null {
  if (value === null || value === undefined) return null;
  try {
    const raw = typeof value === "bigint" ? value : BigInt(String(value).split(".")[0] || "0");
    return raw === 0n ? null : raw;
  } catch {
    return null;
  }
}

/**
 * Byte counters arrive as u64 from the agent; numbers beyond 2^53 lose
 * precision in JS but remain positive. Non-numeric/NaN input becomes 0n —
 * BigInt(NaN) throws, which used to abort health-report processing entirely.
 */
export function toByteCounterBig(value: unknown): bigint {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0n;
  // Clamp to the int8 column range: 1e20 is finite but overflows bigint
  // columns (networkRxBytes/networkTxBytes) and would void the whole write.
  const bytes = BigInt(Math.floor(n));
  return bytes > INT8_MAX ? INT8_MAX : bytes;
}



// Postgres int4/int8 ceilings: metric columns are Int/BigInt, so values beyond
// these make the whole write (or an entire batch INSERT) fail.
const INT4_MAX = 2_147_483_647;
const INT8_MAX = 9_223_372_036_854_775_807n;

/**
 * Validate an agent-supplied epoch-milliseconds timestamp. Returns null for
 * non-finite input and for values outside the JS Date range (±8.64e15 ms) —
 * e.g. 1e20 produces an Invalid Date which would poison a whole batch INSERT.
 */
export function sanitizeBatchTimestamp(value: unknown): Date | null {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const ms = Math.floor(n);
  if (Math.abs(ms) > 8.64e15) return null;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Scope decision for one global-stream subscriber (see evaluateGlobalSseDelivery). */
export type GlobalSseDeliveryDecision = 'deliver' | 'drop' | 'recheck-live';

/** One global-stream (all-servers / metrics) SSE subscriber. */

/** One admin entity-events SSE subscriber (unfiltered — admin.read gated). */

/**
 * Pure scope predicate for global-stream fan-out. Unit-tested; no I/O.
 *
 * Subscriber scope is `serverIds === undefined` (full-admin, unfiltered →
 * receives everything) vs an explicit snapshot set (everyone else).
 *
 * Rules:
 * 1. Unfiltered subscribers ('serverIds' undefined) always deliver.
 * 2. Payload `serverId` inside the handshake snapshot → check user scope,
 *    then 'deliver'. The snapshot can predate a grant, so a payload serverId
 *    outside the snapshot returns 'recheck-live' (caller must re-check access
 *    against the live/cache access list — gap G3) unless the subscriber has
 *    no userId to check, in which case it is 'drop'.
 * 3. User scope: when the payload carries a string `userId` and the
 *    subscriber is scoped with a known userId, only the matching user's own
 *    subscriber delivers (keeps user-scoped events off other tenants'
 *    streams). Payloads without `userId` are unaffected.
 */
export function evaluateGlobalSseDelivery(
  payload: { serverId?: unknown; userId?: unknown },
  sub: { serverIds?: Set<string> | undefined; userId?: string | undefined },
): GlobalSseDeliveryDecision {
  // Unfiltered (full-admin) subscribers receive everything.
  if (sub.serverIds === undefined) return 'deliver';

  const payloadServerId = typeof payload.serverId === 'string' ? payload.serverId : undefined;
  const payloadUserId = typeof payload.userId === 'string' ? payload.userId : undefined;

  // User scope: a user-scoped payload only reaches that user's own subscriber.
  if (payloadUserId !== undefined && typeof sub.userId === 'string' && payloadUserId !== sub.userId) {
    return 'drop';
  }

  if (payloadServerId === undefined) return 'deliver';
  if (sub.serverIds.has(payloadServerId)) return 'deliver';

  // Snapshot miss: the grant may be newer than the handshake snapshot —
  // deliver only after a live access re-check (needs a subscriber userId).
  if (typeof sub.userId === 'string') return 'recheck-live';
  return 'drop';
}

