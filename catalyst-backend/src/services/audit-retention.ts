import type { PrismaClient } from '../generated/prisma/client.js';
import type pino from 'pino';
import { getSecuritySettings } from './mailer.js';
import { captureSystemError } from './error-logger.js';
import { pruneTableBatches } from '../lib/retention.js';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const BATCH_SIZE = 1000;

export const startAuditRetention = (prisma: PrismaClient, logger: pino.Logger) => {
  const log = logger.child({ component: 'AuditRetention' });
  let running = false;

  const prune = async () => {
    if (running) return;
    running = true;
    try {
    const settings = await getSecuritySettings();
    const rawDays = settings.auditRetentionDays as number | null | undefined;
    const days = (rawDays === null || rawDays === undefined || !Number.isFinite(rawDays) || rawDays <= 0) ? 90 : rawDays;
    if (days !== rawDays) {
      log.warn({ auditRetentionDays: rawDays, defaultedTo: days }, 'Invalid audit retention setting; using safe default');
    }
    const cutoff = new Date(Date.now() - days * ONE_DAY_MS);
    const totalDeleted = await pruneTableBatches(prisma, 'AuditLog', cutoff, BATCH_SIZE);

    if (totalDeleted > 0) {
      log.info({ count: totalDeleted }, 'Pruned audit logs');
    }
    } finally {
      running = false;
    }
  };

  const run = () => {
    prune().catch((err) => {
      captureSystemError({ level: 'error', component: 'AuditRetention', message: 'Failed to prune audit logs', stack: err instanceof Error ? err.stack : undefined }).catch(() => {});
      log.error({ err }, 'Failed to prune audit logs');
    });
  };

  run();
  return setInterval(run, ONE_DAY_MS);
};
