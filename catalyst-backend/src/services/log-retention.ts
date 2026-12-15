import type { PrismaClient } from '@prisma/client';
import type pino from 'pino';
import { captureSystemError } from './error-logger.js';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const BATCH_SIZE = 1000;

/** Built-in retention windows (days) when no SystemSetting override exists. */
export const DEFAULT_RETENTION_DAYS = {
  serverLog: 7,
  systemError: 30,
  pluginAudit: 90,
  alert: 90,
  migration: 90,
  lockout: 30,
} as const;

export interface RetentionWindows {
  serverLog: number;
  systemError: number;
  pluginAudit: number;
  alert: number;
  migration: number;
  lockout: number;
}

function positiveDays(value: unknown, fallback: number): number {
  const n = typeof value === 'string' ? Number(value) : (value as number);
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** Read the configurable retention windows (SystemSetting id "security"). */
export async function loadRetentionWindows(
  prisma: PrismaClient,
): Promise<RetentionWindows> {
  let row: {
    serverLogRetentionDays?: number | null;
    systemErrorRetentionDays?: number | null;
    pluginAuditRetentionDays?: number | null;
    alertRetentionDays?: number | null;
    migrationRetentionDays?: number | null;
    lockoutRetentionDays?: number | null;
  } | null = null;
  try {
    row = await prisma.systemSetting.findUnique({
      where: { id: 'security' },
      select: {
        serverLogRetentionDays: true,
        systemErrorRetentionDays: true,
        pluginAuditRetentionDays: true,
        alertRetentionDays: true,
        migrationRetentionDays: true,
        lockoutRetentionDays: true,
      },
    });
  } catch {
    row = null;
  }
  return {
    serverLog: positiveDays(row?.serverLogRetentionDays, DEFAULT_RETENTION_DAYS.serverLog),
    systemError: positiveDays(row?.systemErrorRetentionDays, DEFAULT_RETENTION_DAYS.systemError),
    pluginAudit: positiveDays(row?.pluginAuditRetentionDays, DEFAULT_RETENTION_DAYS.pluginAudit),
    alert: positiveDays(row?.alertRetentionDays, DEFAULT_RETENTION_DAYS.alert),
    migration: positiveDays(row?.migrationRetentionDays, DEFAULT_RETENTION_DAYS.migration),
    lockout: positiveDays(row?.lockoutRetentionDays, DEFAULT_RETENTION_DAYS.lockout),
  };
}

type Log = Pick<pino.Logger, 'info' | 'warn' | 'debug' | 'error'>;

async function pruneBatched(
  log: Log,
  label: string,
  findBatch: () => Promise<Array<{ id: string }>>,
  deleteBatch: (ids: string[]) => Promise<{ count: number }>,
): Promise<number> {
  let totalDeleted = 0;
  while (true) {
    const batch = await findBatch();
    if (batch.length === 0) break;
    const result = await deleteBatch(batch.map((b) => b.id));
    totalDeleted += result.count;
    if (batch.length < BATCH_SIZE) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  if (totalDeleted > 0) log.info({ count: totalDeleted }, `Pruned old ${label}`);
  return totalDeleted;
}

/**
 * One pass of append-only table retention.
 *
 * Covers every table the audit flagged as unbounded: console logs, system
 * errors, plugin audit, alerts (with their deliveries), finished migration
 * jobs (steps cascade), and real-email auth lockout rows. Windows are
 * configurable via SystemSetting(id="security").*RetentionDays; invalid or
 * missing values fall back to the documented defaults.
 */
export async function runRetentionPass(
  prisma: PrismaClient,
  logger: pino.Logger,
  now: Date = new Date(),
): Promise<{ [K in keyof RetentionWindows]: number }> {
  const log = logger.child({ component: 'LogRetention' });
  const windows = await loadRetentionWindows(prisma);
  const cutoffFor = (days: number) => new Date(now.getTime() - days * ONE_DAY_MS);
  const results: { [K in keyof RetentionWindows]: number } = {
    serverLog: 0,
    systemError: 0,
    pluginAudit: 0,
    alert: 0,
    migration: 0,
    lockout: 0,
  };

  results.serverLog = await pruneBatched(
    log,
    'server logs',
    () =>
      prisma.serverLog.findMany({
        where: { timestamp: { lt: cutoffFor(windows.serverLog) } },
        orderBy: [{ timestamp: 'asc' }, { id: 'asc' }],
        take: BATCH_SIZE,
        select: { id: true },
      }),
    (ids) => prisma.serverLog.deleteMany({ where: { id: { in: ids } } }),
  );

  results.systemError = await pruneBatched(
    log,
    'system errors',
    () =>
      prisma.systemError.findMany({
        where: { createdAt: { lt: cutoffFor(windows.systemError) } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: BATCH_SIZE,
        select: { id: true },
      }),
    (ids) => prisma.systemError.deleteMany({ where: { id: { in: ids } } }),
  );

  results.pluginAudit = await pruneBatched(
    log,
    'plugin audit entries',
    () =>
      prisma.pluginActionAudit.findMany({
        where: { createdAt: { lt: cutoffFor(windows.pluginAudit) } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: BATCH_SIZE,
        select: { id: true },
      }),
    (ids) => prisma.pluginActionAudit.deleteMany({ where: { id: { in: ids } } }),
  );

  results.alert = await pruneBatched(
    log,
    'alerts',
    () =>
      prisma.alert.findMany({
        where: { createdAt: { lt: cutoffFor(windows.alert) } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: BATCH_SIZE,
        select: { id: true },
      }),
    (ids) => prisma.alert.deleteMany({ where: { id: { in: ids } } }),
  );

  results.migration = await pruneBatched(
    log,
    'migration jobs',
    () =>
      prisma.migrationJob.findMany({
        where: {
          createdAt: { lt: cutoffFor(windows.migration) },
          status: { in: ['completed', 'failed', 'cancelled'] },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: BATCH_SIZE,
        select: { id: true },
      }),
    (ids) => prisma.migrationJob.deleteMany({ where: { id: { in: ids } } }),
  );

  // Real-email lockout rows are created on every failed login attempt and only
  // removed on success/unlock; attackers targeting real-looking emails would
  // grow them forever. Keep rows that are still actively locked.
  results.lockout = await pruneBatched(
    log,
    'auth lockout rows',
    () =>
      prisma.authLockout.findMany({
        where: {
          lastFailedAt: { lt: cutoffFor(windows.lockout) },
          OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }],
        },
        orderBy: [{ lastFailedAt: 'asc' }, { id: 'asc' }],
        take: BATCH_SIZE,
        select: { id: true },
      }),
    (ids) => prisma.authLockout.deleteMany({ where: { id: { in: ids } } }),
  );

  return results;
}

export const startLogRetention = (prisma: PrismaClient, logger: pino.Logger) => {
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    runRetentionPass(prisma, logger)
      .catch((err) => {
        captureSystemError({
          level: 'error',
          component: 'LogRetention',
          message: 'Failed to prune append-only tables',
          stack: err instanceof Error ? err.stack : undefined,
        }).catch(() => {});
        logger.error({ err }, 'Failed to prune append-only tables');
      })
      .finally(() => {
        running = false;
      });
  };

  run();
  return setInterval(run, ONE_DAY_MS);
};
