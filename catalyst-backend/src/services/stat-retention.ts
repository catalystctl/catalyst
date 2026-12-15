import type { PrismaClient } from '../generated/prisma/client.js';
import type pino from 'pino';
import { captureSystemError } from './error-logger.js';
import { pruneTableBatches } from '../lib/retention.js';

const MAX_RETENTION = 7 * 24 * 60 * 60 * 1000; // 7 days
const BATCH_SIZE = 1000;

export const startStatRetention = (prisma: PrismaClient, logger: pino.Logger) => {
  const log = logger.child({ component: 'StatRetention' });
  let running = false;

  const retain = async () => {
    if (running) return;
    running = true;
    try {
      const cutoff = new Date(Date.now() - MAX_RETENTION);
      const totalDeleted = await pruneTableBatches(prisma, 'ServerStat', cutoff, BATCH_SIZE);

      if (totalDeleted > 0) {
        log.info({ count: totalDeleted }, 'Pruned old server stats');
      }
    } catch (err) {
      captureSystemError({ level: 'error', component: 'StatRetention', message: 'Failed to prune server stats', stack: err instanceof Error ? err.stack : undefined }).catch(() => {});
      log.error({ err }, 'Failed to prune server stats');
    } finally {
      running = false;
    }
  };

  // Run once on startup, then every hour
  retain().catch((err) => {
    captureSystemError({ level: 'error', component: 'StatRetention', message: 'Failed initial stat retention', stack: err instanceof Error ? err.stack : undefined }).catch(() => {});
    log.error({ err }, 'Failed initial stat retention');
  });
  return setInterval(retain, 60 * 60 * 1000);
};
