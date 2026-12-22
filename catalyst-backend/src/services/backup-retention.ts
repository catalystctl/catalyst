/**
 * Backup Retention Service
 *
 * Automatically enforces per-server backup retention policies:
 *   - backupRetentionCount: keep at most N backups (0 = unlimited)
 *   - backupRetentionDays: delete backups older than N days (0 = unlimited)
 *
 * Runs as a periodic job (every 6 hours) to clean up stale backups.
 */

import type { PrismaClient } from '../generated/prisma/client.js';
import type pino from "pino";
import { getWsGateway, type WebSocketGateway } from "../websocket/gateway.js";
import { ServerState } from "../shared-types.js";
import { deleteBackupFromStorage } from "./backup-storage.js";
import { captureSystemError } from "./error-logger.js";
import {
  backupExpiryDeadline,
  backupRowFailed,
  markBackupFailedMetadata,
} from "../lib/backup-progress.js";

const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const STUCK_BACKUP_STATE_INTERVAL_MS = parseInt(process.env.STUCK_BACKUP_STATE_INTERVAL_MS ?? "", 10) || 120_000;
const STUCK_BACKUP_STATE_TIMEOUT_MS = parseInt(process.env.STUCK_BACKUP_STATE_TIMEOUT_MS ?? "", 10) || 900_000;
/**
 * How long one backup archive may run (or stay queued) before the panel gives
 * up on it. Longer than the server-state window because a large archive can
 * legitimately take over 15 minutes; a late finish is still recorded.
 */
const STUCK_BACKUP_JOB_TIMEOUT_MS =
  parseInt(process.env.STUCK_BACKUP_JOB_TIMEOUT_MS ?? "", 10) || STUCK_BACKUP_STATE_TIMEOUT_MS * 4;
/** TRANSFERRING/CLONING watchdog window (default 60 min). */
const STUCK_TRANSFER_STATE_TIMEOUT_MS = parseInt(process.env.STUCK_TRANSFER_STATE_TIMEOUT_MS ?? "", 10) || 3_600_000;

export function startBackupRetention(
  prisma: PrismaClient,
  logger: pino.Logger,
  gateway?: WebSocketGateway,
  intervalMs = DEFAULT_INTERVAL_MS,
): ReturnType<typeof setInterval> {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await enforceRetention(prisma, logger, gateway);
    } catch (err: any) {
      captureSystemError({ level: 'error', component: 'BackupRetention', message: 'Backup retention job failed', stack: err?.stack }).catch(() => {});
      logger.error({ err }, "Backup retention job failed");
    } finally {
      running = false;
    }
  };

  // Run once on start, then on interval
  setTimeout(run, 30_000).unref();
  return setInterval(run, intervalMs);
}

/**
 * Decide which backups the retention policy prunes.
 *
 * `backups` must be ordered newest-first. Pinned backups are exempt from both
 * the count and the age rule and do not consume a "keep last N" slot, so the
 * count applies to unpinned backups only.
 */
export function selectBackupsToPrune<
  T extends { pinned?: boolean | null; createdAt: Date },
>(
  backups: readonly T[],
  policy: { count: number; days: number },
  now: Date = new Date(),
): T[] {
  const toDelete: T[] = [];
  const maxAgeMs = policy.days > 0 ? policy.days * 24 * 60 * 60 * 1000 : 0;
  let unpinnedSeen = 0;

  for (const backup of backups) {
    if (backup.pinned) continue;
    const exceedsCount = policy.count > 0 && unpinnedSeen >= policy.count;
    const tooOld =
      maxAgeMs > 0 && now.getTime() - backup.createdAt.getTime() > maxAgeMs;
    unpinnedSeen++;
    if (exceedsCount || tooOld) {
      toDelete.push(backup);
    }
  }

  return toDelete;
}

export async function enforceRetention(prisma: PrismaClient, logger: pino.Logger, gateway?: WebSocketGateway) {
  const servers = await prisma.server.findMany({
    where: {
      AND: [
        {
          OR: [
            { backupRetentionCount: { gt: 0 } },
            { backupRetentionDays: { gt: 0 } },
          ],
        },
        {
          // Skip servers with in-progress backup/restore work — their
          // in-progress backup has no size yet and restore targets must not
          // be garbage-collected mid-restore.
          status: { notIn: [ServerState.CREATING_BACKUP, ServerState.RESTORING] },
        },
      ],
    },
    select: {
      id: true,
      uuid: true,
      nodeId: true,
      backupRetentionCount: true,
      backupRetentionDays: true,
      node: { select: { isOnline: true } },
      backupS3Config: true,
      backupSftpConfig: true,
    },
  });

  if (servers.length === 0) {
    return;
  }

  let totalDeleted = 0;

  for (const server of servers) {
    const backups = await prisma.backup.findMany({
      where: { serverId: server.id, status: { notIn: ["pending", "running"] } },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      select: {
        id: true,
        name: true,
        path: true,
        storageMode: true,
        localRoot: true,
        pinned: true,
        metadata: true,
        createdAt: true,
      },
    });

    if (backups.length === 0) continue;

    const toDelete = selectBackupsToPrune(backups, {
      count: server.backupRetentionCount,
      days: server.backupRetentionDays,
    });

    if (toDelete.length === 0) continue;

    logger.info(
      {
        serverId: server.id,
        serverUuid: server.uuid,
        deleting: toDelete.length,
        reasons: toDelete.map((b) => ({ id: b.id, name: b.name, createdAt: b.createdAt })),
      },
      "Applying backup retention policy",
    );

    for (const backup of toDelete) {
      try {
        if (gateway) {
          await deleteBackupFromStorage(gateway, backup, {
            id: server.id,
            uuid: server.uuid,
            nodeId: server.nodeId,
            node: server.node,
            backupS3Config: (server as any).backupS3Config,
            backupSftpConfig: (server as any).backupSftpConfig,
          });
        } else {
          // Gateway unavailable — cannot reliably clean up agent-local copies.
          // Defer this backup to the next retention cycle.
          logger.warn(
            { backupId: backup.id, serverId: server.id },
            "Gateway not available — deferring backup retention cleanup",
          );
          continue;
        }

        // Only delete DB record if storage cleanup succeeded.
        // Use deleteMany to avoid P2025 (RecordNotFound) when gateway inline
        // retention already deleted this backup between our findMany and here.
        const deleted = await prisma.backup.deleteMany({ where: { id: backup.id } });
        if (deleted.count > 0) {
          totalDeleted++;
          // Per-server push so open backup lists refresh (F16).
          const ws = gateway;
          if (typeof ws?.routeToClients === "function") {
            void ws
              .routeToClients(server.id, {
                type: "backup_deleted",
                serverId: server.id,
                backupId: backup.id,
                timestamp: new Date().toISOString(),
              })
              .catch(() => {});
          }
        }
      } catch (err: any) {
        // Storage cleanup failed — keep DB record so we can retry next cycle
        logger.warn(
          { backupId: backup.id, serverId: server.id, err: err.message },
          "Failed to delete backup storage during retention — deferring",
        );
      }
    }
  }

  if (totalDeleted > 0) {
    logger.info({ totalDeleted, serversProcessed: servers.length }, "Backup retention cleanup complete");
  }
}

export function startStuckBackupStateWatchdog(
  prisma: PrismaClient,
  logger: pino.Logger,
  gateway?: WebSocketGateway,
  intervalMs = STUCK_BACKUP_STATE_INTERVAL_MS,
): ReturnType<typeof setInterval> {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await cleanupStuckBackupStates(prisma, logger, gateway);
    } catch (err: any) {
      captureSystemError({ level: 'error', component: 'StuckBackupStateWatchdog', message: 'Stuck backup state cleanup failed', stack: err?.stack }).catch(() => {});
      logger.error({ err }, "Stuck backup state cleanup failed");
    } finally {
      running = false;
    }
  };

  // Run once shortly after start, then on interval
  setTimeout(run, 10_000).unref();
  return setInterval(run, intervalMs);
}

export async function cleanupStuckBackupStates(
  prisma: PrismaClient,
  logger: pino.Logger,
  gateway?: WebSocketGateway,
  now: Date = new Date(),
) {
  const timeoutMs = STUCK_BACKUP_STATE_TIMEOUT_MS;
  const cutoff = new Date(now.getTime() - timeoutMs);
  // TRANSFERRING/CLONING get a much longer window: transfers legitimately run
  // for tens of minutes on large servers, and a backend crash mid-transfer
  // otherwise wedges the server permanently (no start/stop/delete/restore).
  const transferCutoff = new Date(now.getTime() - STUCK_TRANSFER_STATE_TIMEOUT_MS);

  const stuckServers = await prisma.server.findMany({
    where: {
      OR: [
        { status: ServerState.CREATING_BACKUP, updatedAt: { lt: cutoff } },
        { status: ServerState.RESTORING, updatedAt: { lt: cutoff } },
        { status: ServerState.TRANSFERRING, updatedAt: { lt: transferCutoff } },
        { status: ServerState.CLONING, updatedAt: { lt: transferCutoff } },
      ],
    },
    select: {
      id: true,
      uuid: true,
      status: true,
      updatedAt: true,
      nodeId: true,
      node: { select: { isOnline: true } },
    },
  });

  if (stuckServers.length === 0) return;

  logger.info({ count: stuckServers.length, cutoff }, "Found stuck backup/restore states");

  // Servers in plain transfer/restore states transition to ERROR in bulk:
  // one updateMany + one createMany + concurrent fan-out, no serial N+1.
  const terminalServers = stuckServers.filter(
    (s) => s.status !== ServerState.CREATING_BACKUP,
  );
  if (terminalServers.length > 0) {
    try {
      const ids = terminalServers.map((s) => s.id);
      await prisma.server.updateMany({
        where: {
          id: { in: ids },
          status: { in: [ServerState.RESTORING, ServerState.TRANSFERRING, ServerState.CLONING] },
        },
        data: { status: ServerState.ERROR },
      });
      await prisma.serverLog.createMany({
        data: terminalServers.map((server) => ({
          serverId: server.id,
          stream: "system",
          data: `[State Watchdog] Server was stuck in ${server.status} state for >${Math.round(timeoutMs / 60000)} minutes. Transitioned to ERROR.`,
        })),
      });
      if (gateway?.routeToClients) {
        await Promise.all(
          terminalServers.map((server) =>
            gateway
              .routeToClients(server.id, {
                type: "server_state_update",
                serverId: server.id,
                state: ServerState.ERROR,
                reason: `Stuck in ${server.status} state for >${Math.round(timeoutMs / 60000)} minutes`,
                timestamp: Date.now(),
              })
              .catch(() => {}),
          ),
        );
      }
    } catch (err: any) {
      logger.warn({ err: err.message }, "Failed to clean up stuck server states");
    }
  }

  // CREATING_BACKUP needs per-server lease/queue evaluation, but run it with
  // bounded concurrency instead of serially across the whole fleet.
  const creatingServers = stuckServers.filter(
    (s) => s.status === ServerState.CREATING_BACKUP,
  );
  const CONCURRENCY = 5;
  for (let i = 0; i < creatingServers.length; i += CONCURRENCY) {
    await Promise.all(
      creatingServers.slice(i, i + CONCURRENCY).map(async (server) => {
        try {
          // #447: the age of the server row alone does not mean the backup is
          // gone. The agent archives one backup at a time per node, so a queued
          // or slow archive is still expected to finish; only give up once its
          // lease is spent or the agent is offline.
          if (await deferLiveBackup(prisma, logger, server, STUCK_BACKUP_JOB_TIMEOUT_MS, now)) {
            return;
          }
          await expireStuckBackup(prisma, logger, gateway, server, STUCK_BACKUP_JOB_TIMEOUT_MS, now);
        } catch (err: any) {
          logger.warn({ serverId: server.id, err: err.message }, "Failed to clean up stuck backup state");
        }
      }),
    );
  }
}

interface StuckBackupServer {
  id: string;
  status: string;
  nodeId: string;
  node?: { isOnline: boolean | null } | null;
}

/**
 * True while a pending backup of this server may still be queued or running.
 *
 * Pending backups are ordered by creation time, which is also the order the
 * agent picks them up in (its archive gate is FIFO). A backup behind N others
 * gets N+1 watchdog windows; the one at the head gets one. Refreshing the
 * server row keeps it in CREATING_BACKUP so the next sweep re-evaluates.
 */
async function deferLiveBackup(
  prisma: PrismaClient,
  logger: pino.Logger,
  server: StuckBackupServer,
  timeoutMs: number,
  now: Date,
): Promise<boolean> {
  const pending = await prisma.backup.findMany({
    where: {
      serverId: server.id,
      sizeMb: 0,
      status: { in: ["pending", "running"] },
    },
    select: { id: true, createdAt: true, metadata: true, status: true },
    orderBy: { createdAt: "asc" },
  });
  const live = pending.filter((backup) => !backupRowFailed(backup));
  if (live.length === 0) return false;

  // The agent is offline: nothing can finish, let the caller expire it.
  if (server.node?.isOnline !== true) return false;

  const nodePending = await prisma.backup.findMany({
    where: {
      sizeMb: 0,
      status: { in: ["pending", "running"] },
      server: { nodeId: server.nodeId },
    },
    select: { id: true, metadata: true, status: true },
    orderBy: { createdAt: "asc" },
  });
  const queue = nodePending.filter((backup) => !backupRowFailed(backup));
  const head = live[0];
  const position = Math.max(0, queue.findIndex((backup) => backup.id === head.id));
  const deadline = backupExpiryDeadline(head.createdAt, position, timeoutMs);

  if (now.getTime() >= deadline) return false;

  await prisma.server
    .update({ where: { id: server.id }, data: { updatedAt: now } })
    .catch(() => {});
  logger.debug(
    { serverId: server.id, backupId: head.id, queuePosition: position, deadline },
    "Backup is still queued or running — deferring stuck-state expiry",
  );
  return true;
}

/**
 * Give up on a backup the agent never reported on: mark the pending row failed
 * with the reason (instead of deleting it) and return the server to STOPPED so
 * the user can retry. A late completion still updates the row (#447).
 */
async function expireStuckBackup(
  prisma: PrismaClient,
  logger: pino.Logger,
  gateway: WebSocketGateway | undefined,
  server: StuckBackupServer,
  timeoutMs: number,
  now: Date,
): Promise<void> {
  const reason = `Backup did not report completion within ${Math.round(timeoutMs / 60000)} minutes`;
  const pending = await prisma.backup.findMany({
    where: {
      serverId: server.id,
      sizeMb: 0,
      status: { in: ["pending", "running"] },
    },
    select: { id: true, metadata: true, status: true },
  });
  for (const backup of pending) {
    if (backupRowFailed(backup)) continue;
    await prisma.backup
      .update({
        where: { id: backup.id },
        data: {
          status: "failed",
          error: reason,
          metadata: markBackupFailedMetadata(backup.metadata, reason, now),
        },
      })
      .catch((err) => {
        logger.warn({ backupId: backup.id, err: err?.message }, "Failed to mark stale backup as failed");
      });
    const ws = gateway ?? getWsGateway();
    if (typeof ws?.routeToClients === "function") {
      void ws
        .routeToClients(server.id, {
          type: "backup_updated",
          serverId: server.id,
          backupId: backup.id,
          timestamp: new Date().toISOString(),
        })
        .catch(() => {});
    }
  }

  const reverted = await prisma.server.updateMany({
    where: { id: server.id, status: ServerState.CREATING_BACKUP },
    data: { status: ServerState.STOPPED },
  });
  if (reverted.count === 0) return;

  await prisma.serverLog.create({
    data: {
      serverId: server.id,
      stream: "system",
      data: `[State Watchdog] ${reason}. Transitioned to STOPPED.`,
    },
  });

  const ws = gateway ?? getWsGateway();
  if (typeof ws?.routeToClients === "function") {
    void ws
      .routeToClients(server.id, {
        type: "server_state_update",
        serverId: server.id,
        state: ServerState.STOPPED,
        reason,
        timestamp: Date.now(),
      })
      .catch(() => {});
  }
  logger.info(
    { serverId: server.id, pending: pending.length },
    "Expired stuck backup state and returned server to STOPPED",
  );
}
