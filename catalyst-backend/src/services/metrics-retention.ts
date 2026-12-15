import type { PrismaClient } from '../generated/prisma/client.js';
import type pino from 'pino';
import { captureSystemError } from './error-logger.js';
import { pruneTableBatches, type RetentionTable } from '../lib/retention.js';

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const BATCH_SIZE = 5000;
const METRICS_RETENTION_DAYS = Number(process.env.METRICS_RETENTION_DAYS || '30');

export const startMetricsRetention = (prisma: PrismaClient, logger: pino.Logger) => {
  const log = logger.child({ component: 'MetricsRetention' });
  let running = false;

  const prune = async () => {
    if (running) return;
    running = true;
    try {
      const cutoff = new Date(Date.now() - METRICS_RETENTION_DAYS * 24 * 60 * 60 * 1000);

      for (const [model, table] of [
        ['serverMetrics', 'ServerMetrics'],
        ['nodeMetrics', 'NodeMetrics'],
      ] as const) {
        const totalDeleted = await pruneTableBatches(prisma, table as RetentionTable, cutoff, BATCH_SIZE);

        if (totalDeleted > 0) {
          log.info({ model, count: totalDeleted }, 'Pruned metrics');
        }
      }
    } catch (err) {
      captureSystemError({ level: 'error', component: 'MetricsRetention', message: 'Failed to prune metrics', stack: err instanceof Error ? err.stack : undefined }).catch(() => {});
      log.error({ err }, 'Failed to prune metrics');
    } finally {
      running = false;
    }
  };

  // Run once on startup, then every 6 hours
  prune().catch((err) => {
    captureSystemError({ level: 'error', component: 'MetricsRetention', message: 'Failed initial metrics retention', stack: err instanceof Error ? err.stack : undefined }).catch(() => {});
    log.error({ err }, 'Failed initial metrics retention');
  });
  return setInterval(prune, SIX_HOURS_MS);
};
