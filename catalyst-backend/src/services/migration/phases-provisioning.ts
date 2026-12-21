import { type PterodactylClient, backupMigrationSkipReason } from "./pterodactyl-client.js";
import { type EntityMapper } from "./entity-mapper.js";
import { type MigrationStateManager } from "./migration-state.js";
import crypto from "node:crypto";
import { captureSystemError } from "../../services/error-logger.js";
import { validatePathSegment } from "../../lib/path-validation.js";
import { encryptAtRest } from "../../lib/secrets-at-rest.js";

import { MigrationCorePhases } from "./phases-core.js";

export class MigrationProvisioningPhases extends MigrationCorePhases {
  // ========================================================================
  // PHASE: DATABASES
  // ========================================================================

  protected async phaseDatabases(
    jobId: string,
    client: PterodactylClient,
    mapper: EntityMapper,
    state: MigrationStateManager,
    config: any,
    activeFlag: { cancelled: boolean }
  ) {
    const allowedIds = config._allowedPteroServerIds as Set<number> | undefined;
    let completed = 0;
    let failed = 0;
    let totalExpected = 0;

    // First, import database hosts (optional — may not exist on all panels)
    let dbHosts: any[] = [];
    try {
      dbHosts = await client.getDatabaseHosts();
    } catch (err: any) {
      if (err.code === 'NOT_FOUND' || err.statusCode === 404) {
        this.logger.info("Database hosts endpoint not available, skipping");
      } else {
        throw err;
      }
    }
    totalExpected += dbHosts.length;

    for (const hostRes of dbHosts) {
      if (activeFlag.cancelled) break;

      const ptero = hostRes.attributes;
      const step = await state.createStep(jobId, "databases", "import_database_host", String(ptero.id));
      const start = Date.now();

      try {
        await state.updateStepStatus(step.id, "running");

        const mapped = mapper.mapDatabaseHost(ptero);

        const existingHost = await this.prisma.databaseHost.findFirst({
          where: {
            host: mapped.data.host,
            port: mapped.data.port,
          },
        });

        let targetId: string;
        if (existingHost) {
          targetId = existingHost.id;
        } else {
          const created = await this.prisma.databaseHost.create({
            data: {
              ...mapped.data,
              password:
                mapped.data.password
                  ? (encryptAtRest(mapped.data.password) as string)
                  : mapped.data.password,
            },
          });
          targetId = created.id;
        }

        mapper.dbHostMap.set(ptero.id, targetId);
        await state.updateStepStatus(step.id, "completed", {
          targetId,
          durationMs: Date.now() - start,
        });
        completed++;
      } catch (err: any) {
        await state.updateStepStatus(step.id, "failed", {
          error: err.message,
          durationMs: Date.now() - start,
        });
        failed++;
      }
    }

    // Then, import per-server databases
    for (const [pteroServerId, catalystServerId] of mapper.serverMap) {
      if (activeFlag.cancelled) break;

      // Skip servers not in scope
      if (allowedIds && allowedIds.size > 0 && !allowedIds.has(pteroServerId)) continue;
      if (activeFlag.cancelled) break;

      try {
        let serverDbs: any[] = [];
        try {
          serverDbs = await client.getServerDatabases(pteroServerId);
        } catch (err: any) {
          if (err.code === 'NOT_FOUND' || err.statusCode === 404) continue;
          throw err;
        }
        totalExpected += serverDbs.length;

        for (const dbRes of serverDbs) {
          if (activeFlag.cancelled) break;

          const ptero = dbRes.attributes;
          const step = await state.createStep(jobId, "databases", "import_database", String(ptero.id));
          const start = Date.now();

          try {
            await state.updateStepStatus(step.id, "running");

            // Resolve host
            const hostId = ptero.relationships?.host?.attributes?.id || ptero.host;
            const catalystHostId = mapper.dbHostMap.get(hostId) || await this.prisma.databaseHost.findFirst().then(h => h?.id);
            if (!catalystHostId) {
              throw new Error("No database host available");
            }

            const mapped = mapper.mapDatabase(ptero, catalystServerId, catalystHostId);
            const created = await this.prisma.serverDatabase.create({
              data: mapped.data,
            });

            await state.updateStepStatus(step.id, "completed", {
              targetId: created.id,
              durationMs: Date.now() - start,
            });
            completed++;
          } catch (err: any) {
            await state.updateStepStatus(step.id, "failed", {
              error: err.message,
              durationMs: Date.now() - start,
            });
            failed++;
          }
        }
      } catch (err: any) {
        this.logger.warn(
          { serverId: pteroServerId, error: err.message },
          "Failed to fetch databases for server"
        );
      }
    }

    this.logger.info({ jobId, completed, failed, totalExpected }, "phaseDatabases: done");
    this.emit("progress", { jobId, phase: "databases", current: completed, total: totalExpected, message: `Databases: ${completed}/${totalExpected}` });
    return { total: totalExpected, completed, failed };
  }

  // ========================================================================
  // PHASE: SCHEDULES
  // ========================================================================

  protected async phaseSubusers(
    jobId: string,
    client: PterodactylClient,
    mapper: EntityMapper,
    state: MigrationStateManager,
    config: any,
    activeFlag: { cancelled: boolean }
  ) {
    const allowedIds = config._allowedPteroServerIds as Set<number> | undefined;
    let completed = 0;
    let failed = 0;
    let totalExpected = 0;

    for (const [pteroServerId, catalystServerId] of mapper.serverMap) {
      if (activeFlag.cancelled) break;

      // Skip servers not in scope
      if (allowedIds && allowedIds.size > 0 && !allowedIds.has(pteroServerId)) continue;

      // Resolve Pterodactyl server UUID for client API
      const pteroUuid = mapper.pteroServerUuidMap?.get(pteroServerId);
      if (!pteroUuid) {
        this.logger.warn(
          { pteroServerId },
          "phaseSubusers: no UUID for server, skipping subusers"
        );
        continue;
      }

      let subusers: any[];
      try {
        subusers = await client.getServerSubusers(pteroUuid);
      } catch (err: any) {
        this.logger.warn(
          { pteroServerId, error: err.message },
          "phaseSubusers: failed to fetch subusers, skipping server"
        );
        continue;
      }

      totalExpected += subusers.length;

      for (const subuserRes of subusers) {
        if (activeFlag.cancelled) break;

        const ptero = subuserRes.attributes;
        const step = await state.createStep(
          jobId,
          "subusers",
          "import_subuser",
          String(ptero.id)
        );
        const start = Date.now();

        try {
          await state.updateStepStatus(step.id, "running");

          // Resolve the Catalyst user — must have been migrated in phaseUsers
          const catalystUserId = mapper.userMap.get(ptero.user_id);
          if (!catalystUserId) {
            // User not migrated (was filtered out or failed) — skip silently
            await state.updateStepStatus(step.id, "completed", {
              targetId: catalystUserId,
              durationMs: Date.now() - start,
              metadata: { skipped: true, reason: "User not migrated" },
            });
            completed++;
            continue;
          }

          // Don't create access for the server owner (they already have full access)
          const server = await this.prisma.server.findUnique({
            where: { id: catalystServerId },
            select: { ownerId: true },
          });
          if (server?.ownerId === catalystUserId) {
            await state.updateStepStatus(step.id, "completed", {
              targetId: catalystUserId,
              durationMs: Date.now() - start,
              metadata: { skipped: true, reason: "User is server owner" },
            });
            completed++;
            continue;
          }

          const mapped = mapper.mapSubuser(ptero, catalystServerId, catalystUserId);

          // Upsert: update permissions if access already exists
          await this.prisma.serverAccess.upsert({
            where: {
              userId_serverId: {
                userId: catalystUserId,
                serverId: catalystServerId,
              },
            },
            create: { ...mapped.data, systemOwnerGrant: false },
            update: { permissions: mapped.data.permissions, systemOwnerGrant: false },
          });

          await state.updateStepStatus(step.id, "completed", {
            targetId: catalystUserId,
            durationMs: Date.now() - start,
          });
          completed++;
        } catch (err: any) {
          await state.updateStepStatus(step.id, "failed", {
            error: err.message,
            durationMs: Date.now() - start,
          });
          failed++;
        }
      }
    }

    this.logger.info({ jobId, completed, failed, totalExpected }, "phaseSubusers: done");
    this.emit("progress", { jobId, phase: "subusers", current: completed, total: totalExpected, message: `Subusers: ${completed}/${totalExpected}` });
    return { total: totalExpected, completed, failed };
  }

  protected async phaseSchedules(
    jobId: string,
    client: PterodactylClient,
    mapper: EntityMapper,
    state: MigrationStateManager,
    config: any,
    activeFlag: { cancelled: boolean }
  ) {
    this.logger.info({ jobId }, "phaseSchedules: start");
    const allowedIds = config._allowedPteroServerIds as Set<number> | undefined;
    let completed = 0;
    let failed = 0;
    let totalExpected = 0;

    for (const [pteroServerId, catalystServerId] of mapper.serverMap) {
      if (activeFlag.cancelled) break;

      // Skip servers not in scope
      if (allowedIds && allowedIds.size > 0 && !allowedIds.has(pteroServerId)) continue;
      if (activeFlag.cancelled) break;

      // Schedules require client API with server UUID
      const pteroUuid = mapper.pteroServerUuidMap.get(pteroServerId);
      if (!pteroUuid) {
        this.logger.warn({ pteroServerId }, "No Pterodactyl UUID found for server, skipping schedules");
        continue;
      }

      try {
        let schedules: any[] = [];
        try {
          schedules = await client.getServerSchedules(pteroUuid);
        } catch (err: any) {
          if (err.code === 'NOT_FOUND' || err.statusCode === 404) continue;
          throw err;
        }
        totalExpected += schedules.length;

        for (const schedRes of schedules) {
          if (activeFlag.cancelled) break;

          const ptero = schedRes.attributes;
          const step = await state.createStep(jobId, "schedules", "import_schedule", String(ptero.id));
          const start = Date.now();

          try {
            await state.updateStepStatus(step.id, "running");

            const mapped = mapper.mapSchedule(ptero, catalystServerId);
            const created = await this.prisma.scheduledTask.create({
              data: mapped.data,
            });

            await state.updateStepStatus(step.id, "completed", {
              targetId: created.id,
              durationMs: Date.now() - start,
            });
            completed++;
          } catch (err: any) {
            await state.updateStepStatus(step.id, "failed", {
              error: err.message,
              durationMs: Date.now() - start,
            });
            failed++;
          }
        }
      } catch {
        // Schedules might not be accessible
      }
    }

    this.emit("progress", { jobId, phase: "schedules", current: completed, total: totalExpected, message: `Schedules: ${completed}/${totalExpected}` });
    return { total: totalExpected, completed, failed };
  }

  // ========================================================================
  // PHASE: BACKUPS
  // ========================================================================

  protected async phaseBackups(
    jobId: string,
    client: PterodactylClient,
    mapper: EntityMapper,
    state: MigrationStateManager,
    config: any,
    activeFlag: { cancelled: boolean }
  ) {
    this.logger.info({ jobId }, "phaseBackups: start");
    const allowedIds = config._allowedPteroServerIds as Set<number> | undefined;
    let completed = 0;
    let failed = 0;
    let totalExpected = 0;

    for (const [pteroServerId, catalystServerId] of mapper.serverMap) {
      if (activeFlag.cancelled) break;

      // Skip servers not in scope
      if (allowedIds && allowedIds.size > 0 && !allowedIds.has(pteroServerId)) continue;
      if (activeFlag.cancelled) break;

      // Backups require client API with server UUID
      const pteroUuid = mapper.pteroServerUuidMap.get(pteroServerId);
      if (!pteroUuid) {
        this.logger.warn({ pteroServerId }, "No Pterodactyl UUID found for server, skipping backups");
        continue;
      }
      if (!client.hasClientApi()) {
        this.logger.info({ pteroServerId }, "No client API key, skipping backup metadata import");
        continue;
      }

      try {
        let backups: any[] = [];
        try {
          backups = await client.getServerBackups(pteroUuid);
        } catch (err: any) {
          if (err.code === 'NOT_FOUND' || err.statusCode === 404) continue;
          throw err;
        }
        totalExpected += backups.length;

        // Only import the most recent successful backup per server
        const completedBackups = backups
          .filter((b) => b.attributes.is_successful || b.attributes.completed_at)
          .sort((a, b) => {
            const dateA = new Date(a.attributes.completed_at || a.attributes.created_at || 0).getTime();
            const dateB = new Date(b.attributes.completed_at || b.attributes.created_at || 0).getTime();
            return dateB - dateA;
          });

        if (completedBackups.length === 0) continue;

        // Import only the latest backup
        const latest = completedBackups[0];
        const ptero = latest.attributes;
        const step = await state.createStep(jobId, "backups", "import_backup", String(ptero.id || ptero.uuid));
        const start = Date.now();

        try {
          await state.updateStepStatus(step.id, "running");

          const mapped = mapper.mapBackup(ptero, catalystServerId);
          const created = await this.prisma.backup.create({
            data: mapped.data,
          });

          await state.updateStepStatus(step.id, "completed", {
            targetId: created.id,
            durationMs: Date.now() - start,
          });
          completed++;
        } catch (err: any) {
          await state.updateStepStatus(step.id, "failed", {
            error: err.message,
            durationMs: Date.now() - start,
          });
          failed++;
        }
      } catch {
        // Backups might not be accessible
      }
    }

    this.emit("progress", { jobId, phase: "backups", current: completed, total: totalExpected, message: `Backups: ${completed}/${totalExpected}` });
    return { total: totalExpected, completed, failed };
  }

  // ========================================================================
  // PHASE: FILES (Download backups and extract)
  // ========================================================================

  protected async phaseFiles(
    jobId: string,
    client: PterodactylClient,
    mapper: EntityMapper,
    state: MigrationStateManager,
    config: any,
    activeFlag: { cancelled: boolean },
    bypassToken?: string | null
  ) {
    this.logger.info({ jobId }, "phaseFiles: start");
    let completed = 0;
    let failed = 0;
    let totalExpected = 0;

    const allowedIds = config._allowedPteroServerIds as Set<number> | undefined;
    const fileTunnel = (this.app as any)?.fileTunnel as import("../file-tunnel.js").FileTunnelService | undefined;

    if (!fileTunnel) {
      this.logger.warn("File tunnel not available, skipping file migration");
      return { total: 0, completed: 0, failed: 0 };
    }

    // Build list of servers to migrate files for, with their target node
    const serversToMigrate: {
      pteroServerId: number;
      catalystServerId: string;
      catalystUuid: string;
      catalystNodeId: string;
    }[] = [];

    for (const [pteroServerId, catalystServerId] of mapper.serverMap) {
      if (activeFlag.cancelled) break;
      if (allowedIds && allowedIds.size > 0 && !allowedIds.has(pteroServerId)) continue;

      const catalystServer = await this.prisma.server.findUnique({
        where: { id: catalystServerId },
        select: { uuid: true, nodeId: true },
      });
      if (!catalystServer || !catalystServer.nodeId) {
        this.logger.warn(
          { pteroServerId, catalystServerId },
          "Server has no node assigned, skipping file migration"
        );
        continue;
      }

      serversToMigrate.push({
        pteroServerId,
        catalystServerId,
        catalystUuid: catalystServer.uuid,
        catalystNodeId: catalystServer.nodeId,
      });
    }

    totalExpected = serversToMigrate.length;

    for (const server of serversToMigrate) {
      if (activeFlag.cancelled) break;

      const step = await state.createStep(
        jobId,
        "files",
        "migrate_server_files",
        String(server.pteroServerId)
      );
      const start = Date.now();

      try {
        await state.updateStepStatus(step.id, "running");

        const pteroUuid = mapper.pteroServerUuidMap.get(server.pteroServerId);
        if (!pteroUuid) {
          throw new Error("No Pterodactyl UUID found for server");
        }

        // 1. Check existing backups (requires client API)
        if (!client.hasClientApi()) {
          this.logger.info({ serverId: server.pteroServerId }, "No client API key, skipping file migration");
          await state.updateStepStatus(step.id, "skipped", {
            durationMs: Date.now() - start,
            metadata: { reason: "No client API key provided. Provide a ptlc_* key to enable file migration." },
          });
          completed++;
          continue;
        }

        let backups: any[];
        try {
          backups = await client.getServerBackups(pteroUuid);
          this.logger.info({ serverId: server.pteroServerId, count: backups.length }, "Found backups");
        } catch (err: any) {
          const skipReason = backupMigrationSkipReason(err);
          if (!skipReason) throw err;
          this.logger.info({ serverId: server.pteroServerId, reason: skipReason, error: err.message }, "Skipping backup listing");
          await state.updateStepStatus(step.id, "skipped", {
            durationMs: Date.now() - start,
            metadata: { reason: skipReason, statusCode: err.statusCode, code: err.code },
          });
          completed++;
          continue;
        }

        // 2. Find a completed backup with checksum (needed for file transfer)
        let completedBackups = backups
          .filter((b) => (b.attributes.is_successful || b.attributes.completed_at) && b.attributes.checksum);

        // 3. If no usable backup, try to create one
        if (completedBackups.length === 0) {
          // Check if the server has backup slots available
          let backupSlots = 0;
          let currentBackups = backups.length;
          try {
            const pteroServer = await client.getServer(server.pteroServerId);
            backupSlots = pteroServer.feature_limits?.backups ?? 0;
            currentBackups = pteroServer.backups ?? backups.length;
          } catch {
            // If we can't fetch server details, assume we can try
          }

          if (backupSlots === 0) {
            this.logger.info(
              { serverId: server.pteroServerId },
              "Server has 0 backup slots, automatically setting to 1"
            );
            try {
              await client.updateServerFeatureLimits(server.pteroServerId, { backups: 1 });
              backupSlots = 1;
            } catch (err: any) {
              await state.updateStepStatus(step.id, "skipped", {
                durationMs: Date.now() - start,
                metadata: { reason: `Could not set backup limit: ${err.message}. Set at least 1 backup slot manually.` },
              });
              completed++;
              continue;
            }
          }

          if (currentBackups >= backupSlots) {
            this.logger.info(
              { serverId: server.pteroServerId, current: currentBackups, max: backupSlots },
              "All backup slots used, increasing limit by 1"
            );
            try {
              await client.updateServerFeatureLimits(server.pteroServerId, { backups: backupSlots + 1 });
            } catch (err: any) {
              await state.updateStepStatus(step.id, "skipped", {
                durationMs: Date.now() - start,
                metadata: { reason: `Could not increase backup limit: ${err.message}.` },
              });
              completed++;
              continue;
            }
          }

          // Create a backup via client API
          this.logger.info(
            { serverId: server.pteroServerId },
            "Creating backup on Pterodactyl server for file migration"
          );
          try {
            const newBackup = await client.createBackup(pteroUuid);
            const backupUuid = newBackup.attributes.uuid;

            this.logger.info(
              { serverId: server.pteroServerId, backupUuid },
              "Waiting for backup to complete..."
            );
            const completedBackup = await client.pollBackupCompleted(pteroUuid, backupUuid);

            completedBackups = [{ attributes: completedBackup }];
            this.logger.info(
              { serverId: server.pteroServerId, backupUuid, bytes: completedBackup.bytes },
              "Backup created and completed"
            );
          } catch (err: any) {
            captureSystemError({ level: 'error', component: 'MigrationService', message: `Failed to create backup: ${err.message}`, stack: err?.stack, metadata: { jobId, serverId: server.pteroServerId } }).catch(() => {});
            this.logger.error(
              { serverId: server.pteroServerId, error: err.message },
              "Failed to create backup"
            );
            await state.updateStepStatus(step.id, "failed", {
              error: `Failed to create backup: ${err.message}`,
              durationMs: Date.now() - start,
            });
            failed++;
            continue;
          }
        }

        // 4. Use the latest completed backup
        const backup = completedBackups.sort((a, b) => {
          const dateA = new Date(a.attributes.completed_at || a.attributes.created_at || 0).getTime();
          const dateB = new Date(b.attributes.completed_at || b.attributes.created_at || 0).getTime();
          return dateB - dateA;
        })[0].attributes;
        // `backup.uuid` comes from the *source* panel's API, so it must be
        // treated as untrusted: it is embedded in an agent path
        // (`/${archiveName}`) and a crafted value (e.g. `../../opt/x`) would be
        // a path traversal on the target node.
        const archiveName = `migration_backup_${validatePathSegment(
          String(backup.uuid ?? ""),
          "backup uuid"
        )}.tar.gz`;

        this.logger.info(
          { serverId: server.pteroServerId, backupUuid: backup.uuid },
          "Downloading server backup"
        );

        // 5. Download the backup (two-step: signed URL → Wings daemon)
        const stream = await client.downloadBackup(pteroUuid, backup.uuid);
        const chunks: Buffer[] = [];
        const hash = crypto.createHash("sha1");

        await new Promise<void>((resolve, reject) => {
          const readable = stream as any;
          readable.on("data", (chunk: Buffer) => {
            chunks.push(chunk);
            hash.update(chunk);
          });
          readable.on("end", resolve);
          readable.on("error", reject);
        });

        const backupBuffer = Buffer.concat(chunks);
        const computedChecksum = hash.digest("hex");

        // Validate checksum (Pterodactyl v1.x returns "sha1:<hash>")
        const expectedHash = backup.checksum?.startsWith("sha1:")
          ? backup.checksum.slice(5)
          : backup.checksum;
        if (expectedHash && computedChecksum !== expectedHash) {
          throw new Error(
            `SHA1 checksum mismatch: expected ${expectedHash}, got ${computedChecksum}`
          );
        }

        this.logger.info(
          { serverUuid: server.catalystUuid, sizeBytes: backupBuffer.length, nodeId: server.catalystNodeId },
          "Uploading backup to node via file tunnel"
        );

        // 2. Upload the tar.gz to the agent via file tunnel (bypass size limit for migration)
        await fileTunnel.queueRequest(
          server.catalystNodeId,
          "upload",
          server.catalystUuid,
          `/${archiveName}`,
          {},
          backupBuffer,
          { bypassToken: bypassToken || undefined }
        );

        // 3. Decompress the archive on the agent
        this.logger.info(
          { serverUuid: server.catalystUuid, archiveName },
          "Extracting backup on node"
        );

        const decompressResult = await fileTunnel.queueRequest(
          server.catalystNodeId,
          "decompress",
          server.catalystUuid,
          `/${archiveName}`,
          { targetPath: "/" }
        );

        if (!decompressResult.success) {
          throw new Error(`Decompress failed: ${decompressResult.error || "unknown error"}`);
        }

        // 4. Clean up the archive file
        await fileTunnel.queueRequest(
          server.catalystNodeId,
          "delete",
          server.catalystUuid,
          `/${archiveName}`,
          {}
        ).catch(() => {
          // Non-fatal — archive cleanup failure is OK
        });

        await state.updateStepStatus(step.id, "completed", {
          durationMs: Date.now() - start,
          metadata: {
            backupUuid: backup.uuid,
            checksum: computedChecksum,
            checksumValid: !backup.checksum || computedChecksum === backup.checksum,
            sizeBytes: backupBuffer.length,
          },
        });
        completed++;
      } catch (err: any) {
        await state.updateStepStatus(step.id, "failed", {
          error: err.message,
          durationMs: Date.now() - start,
        });
        failed++;
        captureSystemError({ level: 'error', component: 'MigrationService', message: `Failed to migrate server files: ${err.message}`, stack: err?.stack, metadata: { jobId, serverId: server.pteroServerId } }).catch(() => {});
        this.logger.error(
          { serverId: server.pteroServerId, error: err.message },
          "Failed to migrate server files"
        );
      }
    }

    this.emit("progress", { jobId, phase: "files", current: completed, total: totalExpected, message: `Files: ${completed}/${totalExpected}` });
    return { total: totalExpected, completed, failed };
  }
}
