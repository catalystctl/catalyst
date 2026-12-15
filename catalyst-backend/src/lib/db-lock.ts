import type { PrismaClient } from '../generated/prisma/client.js';

/**
 * Postgres advisory lock for correctness-critical singletons (alert
 * evaluation, backup/restore coordination, allocation races).
 *
 * A session advisory lock belongs to the database connection, so it survives
 * a Redis outage and a crashed worker releases it as soon as its connection
 * drops. The lock is always released in a `finally` on the same connection
 * the transaction holds open.
 */
export interface AdvisoryLockOptions {
  /** Interactive transaction timeout (ms). Defaults to 120s. */
  timeoutMs?: number;
  /** Max wait to open the transaction (ms). Defaults to 10s. */
  maxWaitMs?: number;
}

/**
 * Acquire a transaction-scoped advisory lock for an arbitrary coordination key.
 * Blocks until acquired and releases automatically at transaction end.
 */
export async function lockAdvisoryTx(
  tx: { $queryRaw: PrismaClient["$queryRaw"] },
  key: string,
): Promise<void> {
  // `pg_advisory_xact_lock` returns void, which Prisma's raw-query
  // deserializer rejects; IS NULL yields a boolean from the same call.
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${key})) IS NULL AS locked`;
}

/** Serialize server placement (capacity, host ports, allocations) per node. */
export async function lockNodeAllocation(
  tx: { $queryRaw: PrismaClient["$queryRaw"] },
  nodeId: string,
): Promise<void> {
  await lockAdvisoryTx(tx, `node-alloc:${nodeId}`);
}

export async function tryWithPostgresAdvisoryLock<T>(
  prisma: PrismaClient,
  key: string,
  fn: () => Promise<T>,
  options: AdvisoryLockOptions = {},
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  let acquired = false;
  let value!: T;
  await prisma.$transaction(
    async (tx) => {
      const rows = await tx.$queryRaw<Array<{ locked: boolean }>>`
        SELECT pg_try_advisory_xact_lock(hashtext(${key})) AS locked
      `;
      if (!rows[0]?.locked) return;
      acquired = true;
      value = await fn();
    },
    {
      maxWait: options.maxWaitMs ?? 10_000,
      timeout: options.timeoutMs ?? 120_000,
    },
  );
  return acquired
    ? { acquired: true, value }
    : { acquired: false };
}

/**
 * Run `fn` only while holding the Postgres transaction advisory lock for
 * `key`. Returns `undefined` when another worker currently holds it; the lock
 * releases automatically when the transaction ends (or the connection dies).
 */
export async function withPostgresAdvisoryLock<T>(
  prisma: PrismaClient,
  key: string,
  fn: () => Promise<T>,
  options: AdvisoryLockOptions = {},
): Promise<T | undefined> {
  const result = await tryWithPostgresAdvisoryLock(prisma, key, fn, options);
  return result.acquired ? result.value : undefined;
}
