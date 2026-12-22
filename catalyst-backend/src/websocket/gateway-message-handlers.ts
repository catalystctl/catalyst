import { ServerState } from "../shared-types.js";
import { buildServerStartMessage } from "../services/start-message.js";
import type { StartMessageServerRow } from "../services/start-message.js";
import { parseStoredPortBindings } from "../lib/template-runtime.js";
import { captureSystemError } from "../services/error-logger.js";
import { backupEncryptionContradicted, markBackupCompletedMetadata, mergeBackupMetadata } from "../lib/backup-progress.js";
import { backupRootField } from "../lib/backup-local-dir.js";
import { isSuspensionEnforced } from "../config.js";
import { GatewayApi } from './gateway-api.js';
import { DESIRED_RUNNING_STATES, type NodeReconcileContext, type ReconcileStateSyncEntry } from './gateway-shared.js';
import { ServerStateMachine } from '../services/state-machine.js';
import type { WebSocketGateway } from './gateway.js';

type AgentMessage = any;

export class GatewayMessageHandlers extends GatewayApi {
  async handleBackupFailedMessage(nodeId: string, message: AgentMessage): Promise<void> {
    // The agent reports a backup it could not create (tar failure, missing
    // data dir, encryption error...). Mark the pending row failed with the
    // reason and release the server instead of waiting for the watchdog.
    const failedServer = await this.prisma.server.findUnique({
      where: { id: message.serverId },
      select: { id: true, nodeId: true },
    });
    if (!failedServer || failedServer.nodeId !== nodeId) {
      this.logger.warn(
        { nodeId, serverId: message.serverId },
        "backup_failed for server not on this node — dropping",
      );
      return;
    }
    const failure = typeof message.error === "string" && message.error
      ? message.error
      : "Backup creation failed";
    const target = await this.resolveBackupFailureTarget(nodeId, {
      serverId: failedServer.id,
      ...(typeof message.backupId === "string" ? { backupId: message.backupId } : {}),
    });
    if (!target) {
      this.logger.warn(
        { nodeId, serverId: failedServer.id, backupId: message.backupId },
        "backup_failed without a pending backup row — nothing to mark",
      );
      return;
    }
    await this.failPendingBackup(target, failure, "agent");
  }

  async handleBackupCompleteMessage(nodeId: string, message: AgentMessage): Promise<void> {
    const server = await this.prisma.server.findUnique({
      where: { id: message.serverId },
      omit: { backupS3Config: false, backupSftpConfig: false },
      include: { node: true },
    });

    if (!server) {
      return;
    }
    if (server.nodeId !== nodeId) {
      this.logger.warn({ nodeId, serverId: server.id }, "backup_complete from wrong node");
      return;
    }

    // Transition server back to STOPPED after backup completes
    if (server.status === ServerState.CREATING_BACKUP) {
      await this.prisma.server.update({
        where: { id: message.serverId },
        data: { status: ServerState.STOPPED },
      });
      // Gateway-internal state write: fan it out like the agent's own
      // server_state_update so viewers leave the "creating backup" state.
      await this.routeToClients(message.serverId, {
        type: "server_state_update",
        serverId: message.serverId,
        state: ServerState.STOPPED,
        timestamp: Date.now(),
      });
    }

    // Backup lookup must be scoped to this server: a node must not be
    // able to rewrite the size/checksum/metadata of another server's
    // backup by supplying its backupId.
    const backupRecord = message.backupId
      ? await this.prisma.backup.findFirst({
          where: { id: message.backupId, serverId: message.serverId },
        })
      : await this.prisma.backup.findFirst({
          where: {
            serverId: message.serverId,
            name: message.backupName,
          },
          orderBy: { createdAt: "desc" },
        });

    if (!backupRecord) {
      // The row was pruned while the archive was still queued or running
      // (older panels expired pending rows from the age of the server
      // state). Nothing left to attach the result to.
      this.logger.warn(
        { serverId: message.serverId, backupId: message.backupId, backupName: message.backupName },
        "backup_complete without a matching backup record — result dropped",
      );
      return;
    }

    // A backup the stuck-state watchdog already gave up on can still
    // finish: record the result and put the server back to STOPPED (#447).
    if (backupRecord.sizeMb === 0 && server.status === ServerState.ERROR) {
      const reverted = await this.prisma.server.updateMany({
        where: { id: server.id, status: ServerState.ERROR },
        data: { status: ServerState.STOPPED },
      }).catch(() => ({ count: 0 }));
      if (reverted.count > 0) {
        await this.prisma.serverLog.create({
          data: {
            serverId: server.id,
            stream: "system",
            data: "[Backup] Backup finished after the server was marked as errored; transitioned back to STOPPED.",
          },
        }).catch(() => {});
        await this.routeToClients(server.id, {
          type: "server_state_update",
          serverId: server.id,
          state: ServerState.STOPPED,
          timestamp: Date.now(),
        }).catch(() => {});
      }
    }

    const mode = backupRecord.storageMode || "local";
    const agentPath =
      backupRecord.agentPath ??
      (backupRecord.metadata as any)?.agentPath ??
      message.backupPath ??
      backupRecord.path;

    const nextSizeMb = Number(message.sizeMb);
    const resolvedSizeMb = Number.isFinite(nextSizeMb) ? nextSizeMb : backupRecord.sizeMb;
    const resolvedChecksum =
      typeof message.checksum === "string" && message.checksum.length <= 256
        ? message.checksum
        : backupRecord.checksum;

    const resolvedEncrypted =
      typeof message.encrypted === "boolean"
        ? message.encrypted
        : (backupRecord.metadata as any)?.encrypted ?? false;

    const completedMetadata = {
      // A late success clears any failure marker recorded earlier.
      ...markBackupCompletedMetadata(backupRecord.metadata),
      encrypted: resolvedEncrypted,
    };

    const updated = await this.prisma.backup.update({
      where: { id: backupRecord.id },
      data: {
        sizeMb: resolvedSizeMb,
        checksum: resolvedChecksum,
        status: "completed",
        error: null,
        encrypted: resolvedEncrypted === true,
        agentPath,
        metadata: completedMetadata,
      },
    });
    this.logger.info(
      { backupId: backupRecord.id, sizeMb: updated.sizeMb },
      "Backup updated from agent",
    );

    // Every later metadata write (remote upload status, secondary copy)
    // must merge onto the row as the completion above left it. Spreading
    // `backupRecord.metadata` — the snapshot read before this update —
    // restored the create-time `encrypted` flag, so a plaintext archive
    // was recorded (and published) as encrypted (GHSA-hg89-9qpg-jx76).
    let currentMetadata: any = (updated.metadata as any) ?? completedMetadata;

    await this.routeToClients(message.serverId, {
      ...message,
      sizeMb: updated.sizeMb,
      checksum: updated.checksum,
    });

    // Scheduled "backup & start": the task recorded the intent on the
    // backup row, so bring the server back up now that the archive is
    // confirmed. The intent is durable, so a panel restart between
    // dispatch and completion still resumes it.
    if (
      backupRecord.startAfterBackup === true ||
      (backupRecord.metadata as any)?.startAfterBackup === true
    ) {
      await this.startServerAfterBackup(server.id).catch((error) => {
        this.logger.error(
          { err: error, serverId: server.id, backupId: backupRecord.id },
          "Failed to start server after scheduled backup",
        );
      });
    }

    // Defence in depth (GHSA-hg89-9qpg-jx76): when the row says encryption
    // was requested but the completion reports a plaintext archive, the
    // archive must not leave the agent. A storage reader without the
    // Catalyst key would read the server files and every restore would
    // fail, so refuse the upload and record why.
    const remoteUploadRefused = (mode === "s3" || mode === "sftp") &&
      backupEncryptionContradicted(currentMetadata, resolvedEncrypted === true);

    if (remoteUploadRefused) {
      currentMetadata = await this.refusePlaintextRemoteUpload(
        message.serverId,
        backupRecord.id,
        mode,
        currentMetadata,
      );
    } else if (mode === "s3") {
      try {
        const { streamAgentBackupToS3 } = await import("../services/backup-storage.js");
        const storageKey = backupRecord.storageKey ?? currentMetadata?.storageKey;
        if (storageKey) {
          await streamAgentBackupToS3(
            this as unknown as WebSocketGateway,
            server.nodeId,
            server.id,
            server.uuid,
            agentPath,
            storageKey,
            server as any,
            backupRecord.localRoot,
          );
          currentMetadata = mergeBackupMetadata(currentMetadata, {
            remoteUploadStatus: "completed",
          });
          await this.prisma.backup.update({
            where: { id: backupRecord.id },
            data: { metadata: currentMetadata },
          });
          // remoteUploadStatus changed — tell viewers to refresh backup metadata.
          await this.routeToClients(message.serverId, {
            type: "backup_updated",
            serverId: message.serverId,
            backupId: backupRecord.id,
            timestamp: Date.now(),
          });
        }
      } catch (error) {
        captureSystemError({
          level: 'error',
          component: 'WebSocketGateway',
          message: error instanceof Error ? error.message : 'Failed to upload backup to S3',
          stack: error instanceof Error ? error.stack : undefined,
          metadata: { backupId: backupRecord.id },
        }).catch(() => {});
        this.logger.error({ err: error, backupId: backupRecord.id }, "Failed to upload backup to S3");
        currentMetadata = mergeBackupMetadata(currentMetadata, {
          remoteUploadStatus: "failed",
          remoteUploadError: error instanceof Error ? error.message : "S3 upload failed",
        });
        await this.prisma.backup.update({
          where: { id: backupRecord.id },
          data: { metadata: currentMetadata },
        });
        await this.routeToClients(message.serverId, {
          type: "backup_updated",
          serverId: message.serverId,
          backupId: backupRecord.id,
          timestamp: Date.now(),
        });
        // Clean up agent-local copy so the failed upload doesn't leak disk
        this.sendToAgent(server.nodeId, {
          type: "delete_backup",
          serverId: server.id,
          serverUuid: server.uuid,
          backupPath: agentPath,
          ...backupRootField(backupRecord.localRoot),
        }).catch(() => {});
      }
    } else if (mode === "sftp") {
      try {
        const { streamAgentBackupToSftp } = await import("../services/backup-storage.js");
        const storageKey = backupRecord.storageKey ?? currentMetadata?.storageKey;
        if (storageKey) {
          await streamAgentBackupToSftp(
            this as unknown as WebSocketGateway,
            server.nodeId,
            server.id,
            server.uuid,
            agentPath,
            storageKey,
            server as any,
            backupRecord.localRoot,
          );
          currentMetadata = mergeBackupMetadata(currentMetadata, {
            remoteUploadStatus: "completed",
          });
          await this.prisma.backup.update({
            where: { id: backupRecord.id },
            data: { metadata: currentMetadata },
          });
          // remoteUploadStatus changed — tell viewers to refresh backup metadata.
          await this.routeToClients(message.serverId, {
            type: "backup_updated",
            serverId: message.serverId,
            backupId: backupRecord.id,
            timestamp: Date.now(),
          });
        }
      } catch (error) {
        captureSystemError({
          level: 'error',
          component: 'WebSocketGateway',
          message: error instanceof Error ? error.message : 'Failed to upload backup to SFTP',
          stack: error instanceof Error ? error.stack : undefined,
          metadata: { backupId: backupRecord.id },
        }).catch(() => {});
        this.logger.error({ err: error, backupId: backupRecord.id }, "Failed to upload backup to SFTP");
        currentMetadata = mergeBackupMetadata(currentMetadata, {
          remoteUploadStatus: "failed",
          remoteUploadError: error instanceof Error ? error.message : "SFTP upload failed",
        });
        await this.prisma.backup.update({
          where: { id: backupRecord.id },
          data: { metadata: currentMetadata },
        });
        await this.routeToClients(message.serverId, {
          type: "backup_updated",
          serverId: message.serverId,
          backupId: backupRecord.id,
          timestamp: Date.now(),
        });
        // Clean up agent-local copy so the failed upload doesn't leak disk
        this.sendToAgent(server.nodeId, {
          type: "delete_backup",
          serverId: server.id,
          serverUuid: server.uuid,
          backupPath: agentPath,
          ...backupRootField(backupRecord.localRoot),
        }).catch(() => {});
      }
    } else if (mode === "stream") {
      try {
        const { streamAgentBackupToLocal } = await import("../services/backup-storage.js");
        await streamAgentBackupToLocal(
          this as unknown as WebSocketGateway,
          server.nodeId,
          server.id,
          server.uuid,
          agentPath,
          backupRecord.path,
          backupRecord.localRoot,
        );
      } catch (error) {
        captureSystemError({
          level: 'error',
          component: 'WebSocketGateway',
          message: error instanceof Error ? error.message : 'Failed to fetch stream backup',
          stack: error instanceof Error ? error.stack : undefined,
          metadata: { backupId: backupRecord.id },
        }).catch(() => {});
        this.logger.error({ err: error, backupId: backupRecord.id }, "Failed to fetch stream backup");
      }
    }

    // Secondary ("another drive") copy: the backup row records the opt-in,
    // and the destination path was validated against the admin-configured
    // root at creation time. Re-validate now and copy the archive so the
    // extra copy never exists as a half-written file.
    if (mode === "local" || mode === "stream") {
      const secondaryPath =
        backupRecord.secondaryPath ?? currentMetadata?.secondaryPath;
      if (typeof secondaryPath === "string" && secondaryPath) {
        const secondaryMetadata = (status: string, failure?: string) => {
          // Merged onto the completion's metadata, not the pre-completion
          // snapshot: the snapshot still carries the create-time
          // `encrypted` flag (GHSA-hg89-9qpg-jx76).
          const next: Record<string, any> = {
            ...mergeBackupMetadata(currentMetadata, { secondaryStatus: status }),
          };
          if (failure) next.secondaryError = failure.slice(0, 500);
          else delete next.secondaryError;
          return next;
        };
        try {
          const { materializeSecondaryCopy, copyLocalArchiveToSecondary } =
            await import("../services/backup-secondary.js");
          if (mode === "local") {
            const { streamAgentBackupToLocal } = await import("../services/backup-storage.js");
            await materializeSecondaryCopy({
              secondaryPath,
              fetchTo: (destination) =>
                streamAgentBackupToLocal(
                  this as unknown as WebSocketGateway,
                  server.nodeId,
                  server.id,
                  server.uuid,
                  agentPath,
                  destination,
                  backupRecord.localRoot,
                ),
            });
          } else {
            await copyLocalArchiveToSecondary(backupRecord.path, secondaryPath);
          }
          await this.prisma.backup.update({
            where: { id: backupRecord.id },
            data: { metadata: secondaryMetadata("completed") },
          });
        } catch (error) {
          const message =
            error instanceof Error ? error.message : "Secondary drive copy failed";
          captureSystemError({
            level: 'error',
            component: 'WebSocketGateway',
            message,
            stack: error instanceof Error ? error.stack : undefined,
            metadata: { backupId: backupRecord.id },
          }).catch(() => {});
          this.logger.error(
            { err: error, backupId: backupRecord.id },
            "Failed to copy backup to the secondary drive",
          );
          // Keep the agent copy: the secondary drive is an extra copy, not
          // the primary location, so a failed copy must not lose the backup.
          await this.prisma.backup
            .update({
              where: { id: backupRecord.id },
              data: { metadata: secondaryMetadata("failed", message) },
            })
            .catch(() => {});
        }
        await this.routeToClients(message.serverId, {
          type: "backup_updated",
          serverId: message.serverId,
          backupId: backupRecord.id,
          timestamp: Date.now(),
        }).catch(() => {});
      }
    }

    const retentionCount = server.backupRetentionCount ?? 0;
    const retentionDays = server.backupRetentionDays ?? 0;
    if (retentionCount > 0 || retentionDays > 0) {
      const cutoff =
        retentionDays > 0
          ? new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000)
          : null;
      const backups = await this.prisma.backup.findMany({
        where: { serverId: message.serverId },
        orderBy: { createdAt: "desc" },
      });
      // Pinned backups are never pruned and do not consume a count slot.
      const unpinned = backups.filter((backup) => !backup.pinned);
      const byCount = retentionCount > 0 ? unpinned.slice(retentionCount) : [];
      const byAge = cutoff ? unpinned.filter((backup) => backup.createdAt < cutoff) : [];
      const toDelete = new Map(
        [...byCount, ...byAge].map((backup) => [backup.id, backup]),
      );
      if (toDelete.size) {
        for (const backup of toDelete.values()) {
          try {
            const { deleteBackupFromStorage } = await import("../services/backup-storage.js");
            await deleteBackupFromStorage(this as unknown as WebSocketGateway, backup, {
              id: server.id,
              uuid: server.uuid,
              nodeId: server.nodeId,
              node: { isOnline: server.node?.isOnline ?? false },
              backupS3Config: (server as any).backupS3Config,
              backupSftpConfig: (server as any).backupSftpConfig,
            });
            // Use deleteMany to avoid P2025 (RecordNotFound) when periodic
            // retention already deleted this backup between our findMany and here.
            const deleted = await this.prisma.backup.deleteMany({ where: { id: backup.id } });
            if (deleted.count > 0) {
              // Gateway-internal delete — fan out so backup lists update.
              // ISO timestamp matches the backup_deleted emission in
              // services/backup-retention.ts (same event type).
              await this.routeToClients(message.serverId, {
                type: "backup_deleted",
                serverId: message.serverId,
                backupId: backup.id,
                timestamp: new Date().toISOString(),
              });
            }
          } catch (error) {
            this.logger.warn({ err: error, backupId: backup.id }, "Failed to enforce retention");
          }
        }
      }
    }

  }

  async handleBackupRestoreCompleteMessage(nodeId: string, message: AgentMessage): Promise<void> {
    // Node ownership check: a node must not be able to finalize (or
    // corrupt) another node's restore by spoofing the serverId.
    const restoreServer = await this.prisma.server.findUnique({
      where: { id: message.serverId },
      select: { nodeId: true },
    });
    if (!restoreServer || restoreServer.nodeId !== nodeId) {
      this.logger.warn(
        { nodeId, serverId: message.serverId },
        "backup_restore_complete for server not on this node — dropping",
      );
      return;
    }
    // Transition server back to STOPPED after restore completes
    const restoredFromRestoring = await this.prisma.server.updateMany({
      where: { id: message.serverId, status: ServerState.RESTORING },
      data: { status: ServerState.STOPPED },
    });
    if (restoredFromRestoring.count > 0) {
      // Gateway-internal state write — fan out so viewers leave "restoring".
      await this.routeToClients(message.serverId, {
        type: "server_state_update",
        serverId: message.serverId,
        state: ServerState.STOPPED,
        timestamp: Date.now(),
      });
    }

    // Update backup record with restore timestamp only after agent confirms success
    if (message.backupId) {
      await this.prisma.backup.update({
        where: { id: message.backupId },
        data: { restoredAt: new Date() },
      }).catch(() => {}); // Best effort — don't fail the SSE event
      await this.completeBackupRestore(
        message.serverId,
        message.backupId,
        typeof message.backupRestoreId === "string" ? message.backupRestoreId : undefined,
        "completed",
      ).catch(() => {});
    }

    await this.routeToClients(message.serverId, message);
  }

  async handleBackupRestoreFailedMessage(nodeId: string, message: AgentMessage): Promise<void> {
    // The agent refused the restore (escaping link, no space, unreadable
    // archive, ...). It never swapped the live tree, so take the server
    // back to STOPPED now instead of leaving it in RESTORING until the
    // stuck-state watchdog fires 15 minutes later.
    const failedServer = await this.prisma.server.findUnique({
      where: { id: message.serverId },
      select: { nodeId: true },
    });
    if (!failedServer || failedServer.nodeId !== nodeId) {
      this.logger.warn(
        { nodeId, serverId: message.serverId },
        "backup_restore_failed for server not on this node — dropping",
      );
      return;
    }
    const revertedFromRestoring = await this.prisma.server.updateMany({
      where: { id: message.serverId, status: ServerState.RESTORING },
      data: { status: ServerState.STOPPED },
    });
    if (revertedFromRestoring.count > 0) {
      await this.routeToClients(message.serverId, {
        type: "server_state_update",
        serverId: message.serverId,
        state: ServerState.STOPPED,
        timestamp: Date.now(),
      });
    }
    if (typeof message.backupId === "string") {
      await this.completeBackupRestore(
        message.serverId,
        message.backupId,
        typeof message.backupRestoreId === "string" ? message.backupRestoreId : undefined,
        "failed",
        typeof message.error === "string" && message.error ? message.error : "Backup restore failed",
      ).catch(() => {});
    }
    // Rebuild the payload instead of forwarding the agent frame: only
    // these fields are consumed by the SSE allowlist and the frontend.
    await this.routeToClients(message.serverId, {
      type: "backup_restore_failed",
      serverId: message.serverId,
      ...(typeof message.backupId === "string" ? { backupId: message.backupId } : {}),
      error:
        typeof message.error === "string" && message.error
          ? message.error
          : "Backup restore failed",
      timestamp: Date.now(),
    });
  }

  async handleServerStateSyncCompleteMessage(
    nodeId: string,
    message: AgentMessage,
    reconcileCtx?: NodeReconcileContext,
  ): Promise<void> {
    // Reconciliation completed - check for servers that should exist but weren't found
    if (!message.nodeId || message.nodeId !== nodeId) {
      this.logger.warn({ nodeId, messageNodeId: message.nodeId }, "server_state_sync_complete node mismatch");
      return;
    }
    const foundContainers = new Set<string>(
      Array.isArray(message.foundContainers) ? message.foundContainers : [],
    );
    // Newer agents classify containers by affirmative liveness; absent fields
    // (older agents) fall back to the deferred sync states recorded for the
    // reconnect snapshot plus the legacy missing-container check.
    const runningContainers = Array.isArray(message.runningContainers)
      ? new Set<string>(message.runningContainers)
      : null;
    const stoppedContainers = Array.isArray(message.stoppedContainers)
      ? new Set<string>(message.stoppedContainers)
      : null;

    this.logger.debug(
      { nodeId, foundCount: foundContainers.size, reconnect: Boolean(reconcileCtx) },
      "Received state sync completion"
    );

    // Find all servers that should be on this node
    const serversOnNode = await this.prisma.server.findMany({
      where: { 
        nodeId,
        // Only check servers that aren't already in terminal states
        status: {
          notIn: [
            ServerState.STOPPED,
            ServerState.ERROR,
            ServerState.CREATING_BACKUP,
            ServerState.RESTORING,
            ServerState.INSTALLING,
            ServerState.TRANSFERRING,
            ServerState.CLONING,
          ],
        }
      },
      select: {
        id: true, nodeId: true, status: true, suspendedAt: true,
        uuid: true, name: true,
        template: true, node: true, allocatedMemoryMb: true, allocatedCpuCores: true,
        allocatedDiskMb: true, allocatedSwapMb: true, ioWeight: true, cpuAffinity: true,
        primaryPort: true,
        primaryIp: true, portBindings: true, networkMode: true, environment: true,
        startupCommand: true, restartPolicy: true, maxCrashCount: true,
      }
    });

    for (const server of serversOnNode) {
      // Skip suspended servers
      if (isSuspensionEnforced() && server.suspendedAt) {
        continue;
      }

      const inSnapshot = reconcileCtx?.desiredRunning.has(server.id) ?? false;
      const syncEntry = reconcileCtx?.states.get(server.id);
      // Container name is server.id (CUID), not server.uuid
      const containerMissing = !foundContainers.has(server.id);
      const containerRunning =
        (runningContainers?.has(server.id) ?? false) ||
        syncEntry?.state === ServerState.RUNNING;
      const containerStopped =
        (stoppedContainers?.has(server.id) ?? false) ||
        syncEntry?.state === ServerState.STOPPED ||
        syncEntry?.state === ServerState.CRASHED;
      const desiredNow = DESIRED_RUNNING_STATES.has(server.status);
      const statusUnchangedSinceCapture =
        reconcileCtx?.desiredStatus.get(server.id) === server.status;

      // A server that was running when its node went down must come back even
      // when containerd still lists its container (in Exited state) after a
      // power outage — missing OR affirmatively stopped both count. Unknown
      // liveness (container exists, neither running nor stopped reported) is
      // left untouched to avoid double-starting a live container. A status
      // change since capture (operator stop/start, buffered crash report)
      // disqualifies the snapshot restore so we never override a newer action.
      if (
        inSnapshot &&
        desiredNow &&
        statusUnchangedSinceCapture &&
        !containerRunning &&
        (containerMissing || containerStopped)
      ) {
        await this.restoreServerAfterReconnect(
          server as unknown as StartMessageServerRow & { nodeId: string; status: string },
          containerMissing ? "missing" : "stopped",
        );
        continue;
      }

      // Apply the state sync deferred while the initial reconciliation was in
      // flight (e.g. the agent reported the server running, which the guarded
      // transitional check would otherwise skip for STARTING).
      if (syncEntry && (syncEntry.state === ServerState.RUNNING || !containerRunning)) {
        await this.applyReconcileStateSync(server, syncEntry);
      }

      if (!containerMissing) {
        continue;
      }

      if (containerRunning) {
        // Inconsistent report (missing but flagged running): trust the
        // affirmative running signal instead of marking it stopped.
        continue;
      }

      // A missing container for a previously running server with no reconnect
      // snapshot (periodic reconcile) indicates external removal — replay its
      // persisted start configuration; an intentional stop stays STOPPED.
      if (server.status === ServerState.RUNNING) {
        await this.restoreServerAfterReconnect(
          server as unknown as StartMessageServerRow & { nodeId: string; status: string },
          "missing",
        );
        continue;
      }

      // Server should exist but container wasn't found - mark as stopped
      this.logger.info(
        { serverId: server.id, uuid: server.uuid, previousStatus: server.status },
        "Marking missing server as stopped during reconciliation"
      );

      await this.prisma.server.update({
        where: { id: server.id },
        data: { status: ServerState.STOPPED }
      });

      await this.prisma.serverLog.create({
        data: {
          serverId: server.id,
          stream: "system",
          data: `[State Sync] Container not found during reconciliation, marked as stopped`
        }
      });

      // Notify clients
      await this.routeToClients(server.id, {
        type: "server_state_update",
        serverId: server.id,
        state: ServerState.STOPPED,
        timestamp: Date.now(),
      });
      await this.broadcastZeroedResourceStats(server.id).catch(() => {});
    }

    // Prune discovered containers cache to only include containers
    // that the agent actually found during reconciliation. This removes
    // stale entries from deleted servers or outdated event-driven syncs.
    const discovered = this.discoveredContainers.get(nodeId) ?? [];
    const stillPresent = discovered.filter((c) => foundContainers.has(c.containerId));
    this.setDiscoveredContainers(nodeId, stillPresent);
    if (stillPresent.length !== discovered.length) {
      this.logger.debug({ nodeId, pruned: discovered.length - stillPresent.length }, 'Pruned stale discovered containers');
    }
  }

  /**
   * Replay the persisted start configuration for a server that was running
   * before its node went offline. `reason` distinguishes a container that is
   * completely absent from one that containerd still lists in Exited state
   * (the normal state after a host power loss).
   */
  private async restoreServerAfterReconnect(
    server: StartMessageServerRow & { nodeId: string; status: string },
    reason: "missing" | "stopped",
  ): Promise<void> {
    const { message: replayMessage, hostNetworkIpError } = buildServerStartMessage({
      type: "start_server",
      server,
      portBindings: parseStoredPortBindings(server.portBindings),
      autoRestart: {
        enabled: server.restartPolicy !== "never",
        delay: 10,
        maxRestarts: server.maxCrashCount ?? 5,
        windowSecs: 60,
      },
    });
    if (hostNetworkIpError) {
      this.logger.warn(
        { serverId: server.id, nodeId: server.nodeId, error: hostNetworkIpError },
        "Replaying start without CATALYST_NETWORK_IP: invalid host network IP"
      );
    }
    const sent = await this.sendToAgent(server.nodeId, replayMessage);
    if (sent) {
      this.logger.info(
        { serverId: server.id, reason },
        "Restoring server after node reconnect",
      );
      await this.prisma.serverLog.create({
        data: {
          serverId: server.id,
          stream: "system",
          data:
            reason === "missing"
              ? "[State Sync] Container missing after node reconnect; start command sent to restore running state"
              : "[State Sync] Container was not running after node reconnect; start command sent to restore running state",
        },
      });
    } else {
      this.logger.warn(
        { serverId: server.id, reason },
        "Could not restore server after node reconnect",
      );
    }
  }

  /**
   * Apply a state-sync frame that was deferred during the initial reconnect
   * reconciliation. Mirrors the normal server_state_sync write path, with one
   * addition: STARTING → RUNNING is accepted because a server that recovered
   * to running during the handshake must not stay stuck in STARTING (STARTING
   * is guarded as transitional for periodic syncs).
   */
  private async applyReconcileStateSync(
    server: { id: string; status: string },
    entry: ReconcileStateSyncEntry,
  ): Promise<void> {
    if (!entry.state || server.status === entry.state) return;
    const from = server.status as ServerState;
    const to = entry.state as ServerState;
    if (
      ServerStateMachine.isTransitioning(from) &&
      !(from === ServerState.STARTING && to === ServerState.RUNNING)
    ) {
      this.logger.warn(
        { serverId: server.id, from: server.status, to: entry.state },
        "Deferred state sync ignored: server is in a guarded transitional state",
      );
      return;
    }
    const transition = ServerStateMachine.validateTransition(from, to);
    if (!transition.allowed) {
      this.logger.info(
        { serverId: server.id, from: server.status, to: entry.state },
        "Deferred state sync forced reconciliation (overriding state machine)",
      );
    }
    this.logger.info(
      { serverId: server.id, oldStatus: server.status, newStatus: entry.state },
      "State reconciliation: applying deferred state sync",
    );
    const updateData: { status: string; lastExitCode?: number } = { status: entry.state };
    if (typeof entry.exitCode === "number") {
      updateData.lastExitCode = entry.exitCode;
    }
    await this.prisma.server.update({
      where: { id: server.id },
      data: updateData,
    });
    await this.prisma.serverLog.create({
      data: {
        serverId: server.id,
        stream: "system",
        data: `[State Sync] Status reconciled to ${entry.state}`,
      },
    });
    await this.routeToClients(server.id, {
      type: "server_state_update",
      serverId: server.id,
      state: entry.state,
      timestamp: entry.timestamp ?? Date.now(),
    });
    if (entry.state !== ServerState.RUNNING) {
      await this.broadcastZeroedResourceStats(server.id).catch(() => {});
    }
  }

  async handleServerFilesChangedMessage(nodeId: string, message: AgentMessage): Promise<void> {
    // SFTP mutations happen entirely on the node, so the agent reports
    // them here. Re-emit the same event the panel's file routes produce
    // (routes/servers/files.ts notifyFileChange) so every file manager —
    // web included — invalidates its listing.
    if (typeof message.serverId !== "string" || !message.serverId) {
      this.logger.warn({ nodeId }, "server_files_changed without serverId — dropping");
      return;
    }
    // Path data is server-scoped: only accept a server on the reporting
    // node, so a compromised node cannot leak or spoof another node's paths.
    const changedServer = await this.prisma.server.findUnique({
      where: { id: message.serverId },
      select: { nodeId: true },
    });
    if (!changedServer || changedServer.nodeId !== nodeId) {
      this.logger.warn(
        { nodeId, serverId: message.serverId },
        "server_files_changed for server not on this node — dropping",
      );
      return;
    }
    // Rebuild the payload explicitly instead of forwarding the agent
    // message: the agent controls its own frames, and only these fields
    // are consumed by the SSE allowlist and the frontend handler.
    await this.routeToClients(message.serverId, {
      type: "server_files_changed",
      serverId: message.serverId,
      ...(typeof message.action === "string" ? { action: message.action } : {}),
      ...(typeof message.path === "string" ? { path: message.path } : {}),
      ...(typeof message.from === "string" ? { from: message.from } : {}),
      ...(typeof message.to === "string" ? { to: message.to } : {}),
      timestamp: Date.now(),
    });
  }

  async handleAgentErrorReportMessage(nodeId: string, message: AgentMessage): Promise<void> {
    // Agent (node) is reporting an error — store it as a system error with nodeId
    const level = (typeof message.level === "string" && ["error", "warn", "critical"].includes(message.level))
      ? message.level as "error" | "warn" | "critical"
      : "error";
    const component = typeof message.component === "string" ? message.component : `agent:${nodeId}`;
    const errorMessage = typeof message.message === "string" ? message.message : "Unknown agent error";
    const stack = typeof message.stack === "string" ? message.stack : undefined;
    const rawMetadata = typeof message.metadata === "object" && message.metadata !== null
      ? message.metadata
      : undefined;
    // Redact + cap agent-supplied metadata before persistence (agents may
    // echo tokens, URLs, or headers into error context).
    const { redactSecrets, capMetadata } = await import("../lib/secret-redaction.js");
    const metadata = rawMetadata ? capMetadata(redactSecrets(rawMetadata)) as Record<string, unknown> | undefined : undefined;
    const requestId = typeof message.requestId === "string" ? message.requestId : undefined;

    captureSystemError({
      level,
      component,
      message: errorMessage,
      stack,
      metadata,
      requestId,
      nodeId,
    }).catch(() => {});

    this.logger.info(
      { nodeId, level, component, message: errorMessage.slice(0, 200) },
      "Agent error reported"
    );

    // A failed archive must not leave the panel showing "Creating backup"
    // (#446): mark the pending backup failed with the agent's reason and
    // release the server. The v1.93.7 agent reports `agent:create_backup`
    // without naming the server, so fall back to the node's oldest live
    // pending backup (the agent archives one at a time, in dispatch order).
    const isCreateBackupError =
      /(^|:)create_backup($|:)/.test(component) ||
      (typeof message.backupId === "string" &&
        typeof message.backupName === "string" &&
        component.includes("backup"));
    if (isCreateBackupError) {
      const target = await this.resolveBackupFailureTarget(nodeId, {
        ...(typeof metadata?.serverId === "string" ? { serverId: metadata.serverId } : {}),
        ...(typeof message.backupId === "string" ? { backupId: message.backupId } : {}),
      });
      if (target) {
        await this.failPendingBackup(target, errorMessage, "agent");
        return;
      }
    }

    // Revert stuck backup/restore states on agent error. The server must
    // belong to the reporting node — otherwise any node could flip another
    // node's server into ERROR.
    const errorServerId = metadata?.serverId;
    if (errorServerId && typeof errorServerId === "string") {
      const isBackupError =
        component.includes("backup") ||
        (typeof message.backupId === "string" && message.backupId) ||
        (typeof message.backupPath === "string" && message.backupPath);
      const installError = component.match(
        /^agent:(install|reinstall|rebuild)_server(?::([^:]+))?$/,
      );
      const isInstallError =
        installError !== null &&
        (installError[2] === undefined || installError[2] === errorServerId);
      if (isBackupError || isInstallError) {
        const server = await this.prisma.server.findFirst({
          where: { id: errorServerId, nodeId },
          select: { id: true, status: true },
        });
        const eligibleStatus = isInstallError
          ? server?.status === ServerState.INSTALLING
          : server && (server.status === ServerState.CREATING_BACKUP || server.status === ServerState.RESTORING);
        if (server && eligibleStatus) {
          const transitioned = await this.prisma.server.updateMany({
            where: { id: errorServerId, nodeId, status: server.status },
            data: { status: ServerState.ERROR },
          });
          // The earlier read is only for an accurate log/reason. A late
          // cancel, host transfer, or terminal state must win instead.
          if (transitioned.count === 1) {
            await this.prisma.serverLog.create({
              data: {
                serverId: server.id,
                stream: "system",
                data: `[Agent Error] ${isInstallError ? "Installation" : "Backup/restore"} failed: ${errorMessage}. Transitioned from ${server.status} to ERROR.`,
              },
            });
            await this.routeToClients(server.id, {
              type: "server_state_update",
              serverId: server.id,
              state: ServerState.ERROR,
              reason: `Agent error during ${server.status}: ${errorMessage.slice(0, 200)}`,
              timestamp: Date.now(),
            });
            this.logger.info(
              { serverId: server.id, fromStatus: server.status },
              "Reverted stuck state to ERROR after agent error"
            );
          }
        }
      }
    }
  }

}
