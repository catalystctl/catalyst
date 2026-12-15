/*
  Warnings:

  - You are about to drop the column `releasedAt` on the `IpAllocation` table. All the data in the column will be lost.
  - The `reserved` column on the `IpPool` table would be dropped and recreated. This will lead to data loss if there is data in the column.
  - You are about to alter the column `netRx` on the `ServerStat` table. The data in that column could be lost. The data in that column will be cast from `DoublePrecision` to `BigInt`.
  - You are about to alter the column `netTx` on the `ServerStat` table. The data in that column could be lost. The data in that column will be cast from `DoublePrecision` to `BigInt`.
  - You are about to alter the column `blockRead` on the `ServerStat` table. The data in that column could be lost. The data in that column will be cast from `DoublePrecision` to `BigInt`.
  - You are about to alter the column `blockWrite` on the `ServerStat` table. The data in that column could be lost. The data in that column will be cast from `DoublePrecision` to `BigInt`.

*/
-- DropIndex
DROP INDEX "AuthLockout_email_idx";

-- DropIndex
DROP INDEX "IpAllocation_poolId_ip_idx";

-- DropIndex
DROP INDEX "IpAllocation_poolId_releasedAt_idx";

-- DropIndex
DROP INDEX "IpAllocation_serverId_idx";

-- DropIndex
DROP INDEX "Plugin_name_enabled_idx";

-- DropIndex
DROP INDEX "PluginCollectionItem_pluginName_collectionName_docId_idx";

-- DropIndex
DROP INDEX "PluginCollectionItem_pluginName_collectionName_idx";

-- DropIndex
DROP INDEX "PluginStorage_pluginName_idx";

-- DropIndex
DROP INDEX "ServerAccess_userId_idx";

-- DropIndex
DROP INDEX "ServerMetrics_serverId_timestamp_idx";

-- DropIndex
DROP INDEX "SftpPermanentToken_userId_idx";

-- AlterTable
ALTER TABLE "AlertRule" ADD COLUMN     "nodeId" TEXT,
ADD COLUMN     "serverId" TEXT;

-- AlterTable
ALTER TABLE "Backup" ADD COLUMN     "agentPath" TEXT,
ADD COLUMN     "encrypted" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "encryptionRequested" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "error" TEXT,
ADD COLUMN     "secondaryPath" TEXT,
ADD COLUMN     "startAfterBackup" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "status" TEXT NOT NULL DEFAULT 'pending',
ADD COLUMN     "storageKey" TEXT;

-- AlterTable
ALTER TABLE "DatabaseHost" ALTER COLUMN "database" SET DEFAULT 'mysql';

-- AlterTable
ALTER TABLE "IpAllocation" DROP COLUMN "releasedAt";

-- AlterTable
ALTER TABLE "IpPool" ADD COLUMN "reserved_new" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
UPDATE "IpPool"
SET "reserved_new" = ARRAY(SELECT jsonb_array_elements_text("reserved"))
WHERE jsonb_typeof("reserved") = 'array';
ALTER TABLE "IpPool" DROP COLUMN "reserved";
ALTER TABLE "IpPool" RENAME COLUMN "reserved_new" TO "reserved";

-- AlterTable
ALTER TABLE "NodeAssignment" ALTER COLUMN "assignedBy" DROP NOT NULL;

-- AlterTable
ALTER TABLE "PluginCollectionItem" ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "ScheduledTask" ADD COLUMN     "lockedBy" TEXT,
ADD COLUMN     "lockedUntil" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "ServerStat"
  ALTER COLUMN "netRx" SET DATA TYPE BIGINT USING ROUND("netRx")::BIGINT,
  ALTER COLUMN "netTx" SET DATA TYPE BIGINT USING ROUND("netTx")::BIGINT,
  ALTER COLUMN "blockRead" SET DATA TYPE BIGINT USING ROUND("blockRead")::BIGINT,
  ALTER COLUMN "blockWrite" SET DATA TYPE BIGINT USING ROUND("blockWrite")::BIGINT;

-- AlterTable
ALTER TABLE "SystemSetting" ADD COLUMN     "alertRetentionDays" INTEGER,
ADD COLUMN     "lockoutRetentionDays" INTEGER,
ADD COLUMN     "migrationRetentionDays" INTEGER,
ADD COLUMN     "pluginAuditRetentionDays" INTEGER,
ADD COLUMN     "serverLogRetentionDays" INTEGER,
ADD COLUMN     "systemErrorRetentionDays" INTEGER,
ADD COLUMN     "webhookSecret" TEXT;

-- ── Existing-data cleanup before the new foreign keys are enforced ─────────

-- Servers whose owner no longer exists cannot be managed by any user (owner
-- checks are how access is resolved). Remove them; their dependent rows
-- cascade as on an explicit server delete.
DELETE FROM "Server"
WHERE NOT EXISTS (SELECT 1 FROM "User" WHERE "User"."id" = "Server"."ownerId");

UPDATE "Server" SET "suspendedByUserId" = NULL
WHERE "suspendedByUserId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "User" WHERE "User"."id" = "Server"."suspendedByUserId");

UPDATE "NodeAssignment" SET "assignedBy" = NULL
WHERE "assignedBy" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "User" WHERE "User"."id" = "NodeAssignment"."assignedBy");

UPDATE "Alert" SET "resolvedBy" = NULL
WHERE "resolvedBy" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "User" WHERE "User"."id" = "Alert"."resolvedBy");

UPDATE "SystemError" SET "userId" = NULL
WHERE "userId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "User" WHERE "User"."id" = "SystemError"."userId");

UPDATE "SystemError" SET "nodeId" = NULL
WHERE "nodeId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "Node" WHERE "Node"."id" = "SystemError"."nodeId");

UPDATE "Plugin" SET "safetyAcceptedBy" = NULL
WHERE "safetyAcceptedBy" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "User" WHERE "User"."id" = "Plugin"."safetyAcceptedBy");

UPDATE "MarketplaceSource" SET "createdBy" = NULL
WHERE "createdBy" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "User" WHERE "User"."id" = "MarketplaceSource"."createdBy");

-- AlertRule target/targetId -> typed relations (only when the target still exists).
UPDATE "AlertRule" SET "serverId" = "targetId"
WHERE "target" = 'server' AND "targetId" IS NOT NULL
  AND EXISTS (SELECT 1 FROM "Server" WHERE "Server"."id" = "AlertRule"."targetId");

UPDATE "AlertRule" SET "nodeId" = "targetId"
WHERE "target" = 'node' AND "targetId" IS NOT NULL
  AND EXISTS (SELECT 1 FROM "Node" WHERE "Node"."id" = "AlertRule"."targetId");

-- Backup lifecycle columns from the metadata JSON blob / sizeMb sentinel.
UPDATE "Backup" SET
  "status" = CASE
    WHEN "metadata"->>'backupStatus' IN ('pending', 'running', 'completed', 'failed')
      THEN "metadata"->>'backupStatus'
    WHEN "sizeMb" > 0 THEN 'completed'
    ELSE 'pending'
  END,
  "error" = LEFT("metadata"->>'backupError', 500),
  "encrypted" = ("metadata"->>'encrypted' = 'true'),
  "encryptionRequested" = ("metadata"->>'encryptionRequested' = 'true'),
  "startAfterBackup" = ("metadata"->>'startAfterBackup' = 'true'),
  "storageKey" = "metadata"->>'storageKey',
  "agentPath" = "metadata"->>'agentPath',
  "secondaryPath" = "metadata"->>'secondaryPath';

-- Index of in-flight backups for the stuck watchdog (partial, not expressible
-- in Prisma schema; migrate diff ignores partial indexes).
CREATE INDEX IF NOT EXISTS "Backup_inflight_status_idx"
  ON "Backup"("status") WHERE "status" IN ('pending', 'running');

-- CreateTable
CREATE TABLE "BackupRestore" (
    "id" TEXT NOT NULL,
    "backupId" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "userId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "error" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "BackupRestore_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BackupRestore_backupId_startedAt_idx" ON "BackupRestore"("backupId", "startedAt");

-- CreateIndex
CREATE INDEX "BackupRestore_serverId_startedAt_idx" ON "BackupRestore"("serverId", "startedAt");

-- CreateIndex
CREATE INDEX "AlertRule_serverId_idx" ON "AlertRule"("serverId");

-- CreateIndex
CREATE INDEX "AlertRule_nodeId_idx" ON "AlertRule"("nodeId");

-- CreateIndex
CREATE INDEX "Backup_serverId_status_idx" ON "Backup"("serverId", "status");

-- CreateIndex
CREATE INDEX "ScheduledTask_lockedUntil_idx" ON "ScheduledTask"("lockedUntil");

-- CreateIndex
CREATE INDEX "ServerAccessInvite_invitedByUserId_idx" ON "ServerAccessInvite"("invitedByUserId");

-- CreateIndex
CREATE INDEX "ServerRole_roleId_idx" ON "ServerRole"("roleId");

-- CreateIndex
CREATE INDEX "session_expiresAt_idx" ON "session"("expiresAt");

-- AddForeignKey
ALTER TABLE "NodeAssignment" ADD CONSTRAINT "NodeAssignment_assignedBy_fkey" FOREIGN KEY ("assignedBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Server" ADD CONSTRAINT "Server_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Server" ADD CONSTRAINT "Server_suspendedByUserId_fkey" FOREIGN KEY ("suspendedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BackupRestore" ADD CONSTRAINT "BackupRestore_backupId_fkey" FOREIGN KEY ("backupId") REFERENCES "Backup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BackupRestore" ADD CONSTRAINT "BackupRestore_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BackupRestore" ADD CONSTRAINT "BackupRestore_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SystemError" ADD CONSTRAINT "SystemError_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SystemError" ADD CONSTRAINT "SystemError_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "Node"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Alert" ADD CONSTRAINT "Alert_resolvedBy_fkey" FOREIGN KEY ("resolvedBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AlertRule" ADD CONSTRAINT "AlertRule_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AlertRule" ADD CONSTRAINT "AlertRule_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "Node"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Plugin" ADD CONSTRAINT "Plugin_safetyAcceptedBy_fkey" FOREIGN KEY ("safetyAcceptedBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MarketplaceSource" ADD CONSTRAINT "MarketplaceSource_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- ── Enum-like String columns: normalise legacy values, then constrain ───────
-- Values are validated in application code today; CHECK constraints keep typos
-- and legacy migration data from persisting an unhandled state.

UPDATE "Server" SET "status" = 'stopped'
WHERE "status" NOT IN ('stopped','installing','starting','running','stopping','crashed','suspended','archived','error','restoring','creating_backup','transferring','cloning','unhealthy');
ALTER TABLE "Server" ADD CONSTRAINT "Server_status_check" CHECK ("status" IN ('stopped','installing','starting','running','stopping','crashed','suspended','archived','error','restoring','creating_backup','transferring','cloning','unhealthy'));

UPDATE "Server" SET "backupStorageMode" = 'local'
WHERE "backupStorageMode" NOT IN ('local','s3','sftp','stream');
ALTER TABLE "Server" ADD CONSTRAINT "Server_backupStorageMode_check" CHECK ("backupStorageMode" IN ('local','s3','sftp','stream'));

UPDATE "Server" SET "networkMode" = 'bridge'
WHERE "networkMode" NOT IN ('bridge','macvlan','host','mc-lan-static','mc-lan-dynamic');
ALTER TABLE "Server" ADD CONSTRAINT "Server_networkMode_check" CHECK ("networkMode" IN ('bridge','macvlan','host','mc-lan-static','mc-lan-dynamic'));

UPDATE "Server" SET "restartPolicy" = 'on-failure'
WHERE "restartPolicy" NOT IN ('always','on-failure','never');
ALTER TABLE "Server" ADD CONSTRAINT "Server_restartPolicy_check" CHECK ("restartPolicy" IN ('always','on-failure','never'));

UPDATE "Alert" SET "type" = 'custom'
WHERE "type" NOT IN ('resource_threshold','node_offline','server_crashed','custom');
ALTER TABLE "Alert" ADD CONSTRAINT "Alert_type_check" CHECK ("type" IN ('resource_threshold','node_offline','server_crashed','custom'));

UPDATE "Alert" SET "severity" = 'warning'
WHERE "severity" NOT IN ('info','warning','critical');
ALTER TABLE "Alert" ADD CONSTRAINT "Alert_severity_check" CHECK ("severity" IN ('info','warning','critical'));

UPDATE "AlertRule" SET "type" = 'resource_threshold'
WHERE "type" NOT IN ('resource_threshold','node_offline','server_crashed');
ALTER TABLE "AlertRule" ADD CONSTRAINT "AlertRule_type_check" CHECK ("type" IN ('resource_threshold','node_offline','server_crashed'));

UPDATE "AlertRule" SET "target" = 'global'
WHERE "target" NOT IN ('server','node','global');
ALTER TABLE "AlertRule" ADD CONSTRAINT "AlertRule_target_check" CHECK ("target" IN ('server','node','global'));

UPDATE "AlertDelivery" SET "channel" = 'webhook'
WHERE "channel" NOT IN ('email','webhook');
ALTER TABLE "AlertDelivery" ADD CONSTRAINT "AlertDelivery_channel_check" CHECK ("channel" IN ('email','webhook'));

UPDATE "AlertDelivery" SET "status" = 'pending'
WHERE "status" NOT IN ('pending','sent','failed');
ALTER TABLE "AlertDelivery" ADD CONSTRAINT "AlertDelivery_status_check" CHECK ("status" IN ('pending','sent','failed'));

UPDATE "ScheduledTask" SET "action" = 'command'
WHERE "action" NOT IN ('restart','stop','start','backup','command');
ALTER TABLE "ScheduledTask" ADD CONSTRAINT "ScheduledTask_action_check" CHECK ("action" IN ('restart','stop','start','backup','command'));

UPDATE "ScheduledTask" SET "lastStatus" = NULL
WHERE "lastStatus" IS NOT NULL
  AND "lastStatus" NOT IN ('running','success','failed','skipped');
ALTER TABLE "ScheduledTask" ADD CONSTRAINT "ScheduledTask_lastStatus_check" CHECK ("lastStatus" IS NULL OR "lastStatus" IN ('running','success','failed','skipped'));

UPDATE "Backup" SET "storageMode" = 'local'
WHERE "storageMode" NOT IN ('local','s3','sftp','stream');
ALTER TABLE "Backup" ADD CONSTRAINT "Backup_storageMode_check" CHECK ("storageMode" IN ('local','s3','sftp','stream'));

UPDATE "Backup" SET "status" = 'pending'
WHERE "status" NOT IN ('pending','running','completed','failed');
ALTER TABLE "Backup" ADD CONSTRAINT "Backup_status_check" CHECK ("status" IN ('pending','running','completed','failed'));

UPDATE "SystemError" SET "level" = 'error'
WHERE "level" NOT IN ('error','warn','critical','info');
ALTER TABLE "SystemError" ADD CONSTRAINT "SystemError_level_check" CHECK ("level" IN ('error','warn','critical','info'));

UPDATE "MigrationJob" SET "status" = 'failed'
WHERE "status" NOT IN ('pending','validating','running','paused','completed','failed','cancelled');
ALTER TABLE "MigrationJob" ADD CONSTRAINT "MigrationJob_status_check" CHECK ("status" IN ('pending','validating','running','paused','completed','failed','cancelled'));

UPDATE "MigrationStep" SET "status" = 'failed'
WHERE "status" NOT IN ('pending','running','completed','failed','skipped');
ALTER TABLE "MigrationStep" ADD CONSTRAINT "MigrationStep_status_check" CHECK ("status" IN ('pending','running','completed','failed','skipped'));

UPDATE "InstalledMod" SET "type" = 'mod'
WHERE "type" NOT IN ('mod','plugin','datapack','modpack');
ALTER TABLE "InstalledMod" ADD CONSTRAINT "InstalledMod_type_check" CHECK ("type" IN ('mod','plugin','datapack','modpack'));

UPDATE "InstalledMod" SET "provider" = 'modrinth'
WHERE "provider" NOT IN ('modrinth','curseforge','spigot','spiget','paper','metamod','counterstrikesharp','sourcemod');
ALTER TABLE "InstalledMod" ADD CONSTRAINT "InstalledMod_provider_check" CHECK ("provider" IN ('modrinth','curseforge','spigot','spiget','paper','metamod','counterstrikesharp','sourcemod'));

UPDATE "DatabaseHost" SET "engine" = 'mysql'
WHERE "engine" NOT IN ('mysql','mariadb','postgres','postgresql');
ALTER TABLE "DatabaseHost" ADD CONSTRAINT "DatabaseHost_engine_check" CHECK ("engine" IN ('mysql','mariadb','postgres','postgresql'));

UPDATE "ThemeSettings" SET "defaultTheme" = 'dark'
WHERE "defaultTheme" NOT IN ('light','dark','system');
ALTER TABLE "ThemeSettings" ADD CONSTRAINT "ThemeSettings_defaultTheme_check" CHECK ("defaultTheme" IN ('light','dark','system'));
