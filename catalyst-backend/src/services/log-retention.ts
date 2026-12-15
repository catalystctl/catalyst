import type { PrismaClient } from '@prisma/client';
import type pino from 'pino';
import { captureSystemError } from './error-logger';
import { pruneTableBatches } from '../lib/retention';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const BATCH_SIZE = 1000;
const LOG_RETENTION_DAYS = 7;
const SYSTEM_ERROR_RETENTION_DAYS = 30;

export const startLogRetention = (prisma: PrismaClient, logger: pino.Logger) => {
  const log = logger.child({ component: 'LogRetention' });
  let serverLogsRunning = false;
  let systemErrorsRunning = false;

  const pruneServerLogs = async () => {
    if (serverLogsRunning) return;
    serverLogsRunning = true;
    try {
    const cutoff = new Date(Date.now() - LOG_RETENTION_DAYS * ONE_DAY_MS);
    const totalDeleted = await pruneTableBatches(prisma, 'ServerLog', cutoff, BATCH_SIZE);

    if (totalDeleted > 0) {
      log.info({ count: totalDeleted }, 'Pruned old server logs');
    }
    } finally {
      serverLogsRunning = false;
    }
  };

  const pruneSystemErrors = async () => {
    if (systemErrorsRunning) return;
    systemErrorsRunning = true;
    try {
    const cutoff = new Date(Date.now() - SYSTEM_ERROR_RETENTION_DAYS * ONE_DAY_MS);
    const totalDeleted = await pruneTableBatches(prisma, 'SystemError', cutoff, BATCH_SIZE);

    if (totalDeleted > 0) {
      log.info({ count: totalDeleted }, 'Pruned old system errors');
    }
    } finally {
      systemErrorsRunning = false;
    }
  };

  const run = () => {
    pruneServerLogs().catch((err) => {
      captureSystemError({ level: 'error', component: 'LogRetention', message: 'Failed to prune server logs', stack: err instanceof Error ? err.stack : undefined }).catch(() => {});
      log.error({ err }, 'Failed to prune server logs');
    });
    pruneSystemErrors().catch((err) => {
      captureSystemError({ level: 'error', component: 'LogRetention', message: 'Failed to prune system errors', stack: err instanceof Error ? err.stack : undefined }).catch(() => {});
      log.error({ err }, 'Failed to prune system errors');
    });
  };

  run();
  return setInterval(run, ONE_DAY_MS);
};
