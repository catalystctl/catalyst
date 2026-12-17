/*
  Warnings:

  - You are about to drop the column `releasedAt` on the `IpAllocation` table. All the data in the column will be lost.
  - The `reserved` column on the `IpPool` table would be dropped and recreated. This will lead to data loss if there is data in the column.
  - You are about to alter the column `netRx` on the `ServerStat` table. The data in that column could be lost. The data in that column will be cast from `DoublePrecision` to `BigInt`.
  - You are about to alter the column `netTx` on the `ServerStat` table. The data in that column could be lost. The data in that column will be cast from `DoublePrecision` to `BigInt`.
  - You are about to alter the column `blockRead` on the `ServerStat` table. The data in that column could be lost. The data in that column will be cast from `DoublePrecision` to `BigInt`.
  - You are about to alter the column `blockWrite` on the `ServerStat` table. The data in that column could be lost. The data in that column will be cast from `DoublePrecision` to `BigInt`.

  This file shipped in v1.96.1 with two defects on real customer data:
    * the Backup backfill wrote NULL into the NOT NULL boolean columns when the
      metadata JSON lacked a key (every backup created before 1.97 has no
      `encryptionRequested` / `startAfterBackup`), aborting the migration with
      23502 and blocking every later migration (Prisma P3018/P3009);
    * a non-finite ServerStat float (NaN/Infinity) made the BIGINT cast abort.
  Each statement is also idempotent now: Prisma applies migration DDL outside a
  transaction, so a migration that fails part-way leaves its earlier statements
  applied. After fixing the cause, `prisma migrate resolve --rolled-back <name>`
  followed by a redeploy re-runs this file from the top and completes it.
*/
-- DropIndex
DROP INDEX IF EXISTS "AuthLockout_email_idx";

-- DropIndex
DROP INDEX IF EXISTS "IpAllocation_poolId_ip_idx";

-- DropIndex
DROP INDEX IF EXISTS "IpAllocation_poolId_releasedAt_idx";

-- DropIndex
DROP INDEX IF EXISTS "IpAllocation_serverId_idx";

-- DropIndex
DROP INDEX IF EXISTS "Plugin_name_enabled_idx";

-- DropIndex
DROP INDEX IF EXISTS "PluginCollectionItem_pluginName_collectionName_docId_idx";

-- DropIndex
DROP INDEX IF EXISTS "PluginCollectionItem_pluginName_collectionName_idx";

-- DropIndex
DROP INDEX IF EXISTS "PluginStorage_pluginName_idx";

-- DropIndex
DROP INDEX IF EXISTS "ServerAccess_userId_idx";

-- DropIndex
DROP INDEX IF EXISTS "ServerMetrics_serverId_timestamp_idx";

-- DropIndex
DROP INDEX IF EXISTS "SftpPermanentToken_userId_idx";

-- AlterTable
ALTER TABLE "AlertRule" ADD COLUMN IF NOT EXISTS "nodeId" TEXT,
ADD COLUMN IF NOT EXISTS "serverId" TEXT;

-- AlterTable
ALTER TABLE "Backup" ADD COLUMN IF NOT EXISTS "agentPath" TEXT,
ADD COLUMN IF NOT EXISTS "encrypted" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN IF NOT EXISTS "encryptionRequested" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN IF NOT EXISTS "error" TEXT,
ADD COLUMN IF NOT EXISTS "secondaryPath" TEXT,
ADD COLUMN IF NOT EXISTS "startAfterBackup" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN IF NOT EXISTS "status" TEXT NOT NULL DEFAULT 'pending',
ADD COLUMN IF NOT EXISTS "storageKey" TEXT;

-- AlterTable
ALTER TABLE "DatabaseHost" ALTER COLUMN "database" SET DEFAULT 'mysql';

-- AlterTable
ALTER TABLE "IpAllocation" DROP COLUMN IF EXISTS "releasedAt";

-- AlterTable: IpPool.reserved JSONB -> TEXT[]. Guarded by the current column
-- type so a re-run after a partial failure is a no-op.
DO $do$
DECLARE
  reserved_type text;
  has_reserved_new boolean;
BEGIN
  SELECT data_type INTO reserved_type
  FROM information_schema.columns
  WHERE table_schema = current_schema()
    AND table_name = 'IpPool'
    AND column_name = 'reserved';

  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'IpPool'
      AND column_name = 'reserved_new'
  ) INTO has_reserved_new;

  IF reserved_type = 'jsonb' THEN
    ALTER TABLE "IpPool" ADD COLUMN IF NOT EXISTS "reserved_new" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
    UPDATE "IpPool"
    SET "reserved_new" = ARRAY(SELECT jsonb_array_elements_text("reserved"))
    WHERE jsonb_typeof("reserved") = 'array';
    ALTER TABLE "IpPool" DROP COLUMN "reserved";
    ALTER TABLE "IpPool" RENAME COLUMN "reserved_new" TO "reserved";
  ELSIF reserved_type IS NULL AND has_reserved_new THEN
    -- Interrupted between DROP COLUMN and RENAME COLUMN.
    ALTER TABLE "IpPool" RENAME COLUMN "reserved_new" TO "reserved";
  END IF;
END
$do$;

-- AlterTable
ALTER TABLE "NodeAssignment" ALTER COLUMN "assignedBy" DROP NOT NULL;

-- AlterTable
ALTER TABLE "PluginCollectionItem" ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "ScheduledTask" ADD COLUMN IF NOT EXISTS "lockedBy" TEXT,
ADD COLUMN IF NOT EXISTS "lockedUntil" TIMESTAMP(3);

-- AlterTable: ServerStat byte counters DOUBLE PRECISION -> BIGINT. A float
-- counter can hold NaN/Infinity (or exceed BIGINT); round finite values and
-- clamp out-of-range ones instead of aborting the whole migration.
DO $do$
DECLARE
  stat_type text;
BEGIN
  SELECT data_type INTO stat_type
  FROM information_schema.columns
  WHERE table_schema = current_schema()
    AND table_name = 'ServerStat'
    AND column_name = 'netRx';

  IF stat_type = 'double precision' THEN
    ALTER TABLE "ServerStat"
      ALTER COLUMN "netRx" SET DATA TYPE BIGINT USING CASE
        WHEN "netRx" IS NULL OR "netRx" IN ('NaN'::double precision, 'Infinity'::double precision, '-Infinity'::double precision) THEN NULL
        ELSE LEAST(GREATEST(ROUND("netRx"::numeric), -9223372036854775808::numeric), 9223372036854775807::numeric)::BIGINT
      END,
      ALTER COLUMN "netTx" SET DATA TYPE BIGINT USING CASE
        WHEN "netTx" IS NULL OR "netTx" IN ('NaN'::double precision, 'Infinity'::double precision, '-Infinity'::double precision) THEN NULL
        ELSE LEAST(GREATEST(ROUND("netTx"::numeric), -9223372036854775808::numeric), 9223372036854775807::numeric)::BIGINT
      END,
      ALTER COLUMN "blockRead" SET DATA TYPE BIGINT USING CASE
        WHEN "blockRead" IS NULL OR "blockRead" IN ('NaN'::double precision, 'Infinity'::double precision, '-Infinity'::double precision) THEN NULL
        ELSE LEAST(GREATEST(ROUND("blockRead"::numeric), -9223372036854775808::numeric), 9223372036854775807::numeric)::BIGINT
      END,
      ALTER COLUMN "blockWrite" SET DATA TYPE BIGINT USING CASE
        WHEN "blockWrite" IS NULL OR "blockWrite" IN ('NaN'::double precision, 'Infinity'::double precision, '-Infinity'::double precision) THEN NULL
        ELSE LEAST(GREATEST(ROUND("blockWrite"::numeric), -9223372036854775808::numeric), 9223372036854775807::numeric)::BIGINT
      END;
  END IF;
END
$do$;

-- AlterTable
ALTER TABLE "SystemSetting" ADD COLUMN IF NOT EXISTS "alertRetentionDays" INTEGER,
ADD COLUMN IF NOT EXISTS "lockoutRetentionDays" INTEGER,
ADD COLUMN IF NOT EXISTS "migrationRetentionDays" INTEGER,
ADD COLUMN IF NOT EXISTS "pluginAuditRetentionDays" INTEGER,
ADD COLUMN IF NOT EXISTS "serverLogRetentionDays" INTEGER,
ADD COLUMN IF NOT EXISTS "systemErrorRetentionDays" INTEGER,
ADD COLUMN IF NOT EXISTS "webhookSecret" TEXT;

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
-- Every expression is nullable: pre-1.97 backups lack these metadata keys, and
-- a missing key made `("metadata"->>'x' = 'true')` return NULL into a NOT NULL
-- column (23502), which aborted this migration for every upgraded install.
UPDATE "Backup" SET
  "status" = CASE
    WHEN "metadata"->>'backupStatus' IN ('pending', 'running', 'completed', 'failed')
      THEN "metadata"->>'backupStatus'
    WHEN "sizeMb" > 0 THEN 'completed'
    ELSE 'pending'
  END,
  "error" = LEFT("metadata"->>'backupError', 500),
  "encrypted" = COALESCE("metadata"->>'encrypted' = 'true', false),
  "encryptionRequested" = COALESCE("metadata"->>'encryptionRequested' = 'true', false),
  "startAfterBackup" = COALESCE("metadata"->>'startAfterBackup' = 'true', false),
  "storageKey" = "metadata"->>'storageKey',
  "agentPath" = "metadata"->>'agentPath',
  "secondaryPath" = "metadata"->>'secondaryPath';

-- Index of in-flight backups for the stuck watchdog (partial, not expressible
-- in Prisma schema; migrate diff ignores partial indexes).
CREATE INDEX IF NOT EXISTS "Backup_inflight_status_idx"
  ON "Backup"("status") WHERE "status" IN ('pending', 'running');

-- CreateTable
CREATE TABLE IF NOT EXISTS "BackupRestore" (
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
CREATE INDEX IF NOT EXISTS "BackupRestore_backupId_startedAt_idx" ON "BackupRestore"("backupId", "startedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "BackupRestore_serverId_startedAt_idx" ON "BackupRestore"("serverId", "startedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AlertRule_serverId_idx" ON "AlertRule"("serverId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AlertRule_nodeId_idx" ON "AlertRule"("nodeId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Backup_serverId_status_idx" ON "Backup"("serverId", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ScheduledTask_lockedUntil_idx" ON "ScheduledTask"("lockedUntil");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ServerAccessInvite_invitedByUserId_idx" ON "ServerAccessInvite"("invitedByUserId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ServerRole_roleId_idx" ON "ServerRole"("roleId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "session_expiresAt_idx" ON "session"("expiresAt");

-- AddForeignKey (guarded: Postgres has no ADD CONSTRAINT IF NOT EXISTS, and a
-- re-run after a partial failure must not fail on an existing constraint).
DO $do$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT name, stmt FROM (VALUES
      ($q$NodeAssignment_assignedBy_fkey$q$, $q$ALTER TABLE "NodeAssignment" ADD CONSTRAINT "NodeAssignment_assignedBy_fkey" FOREIGN KEY ("assignedBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE$q$),
      ($q$Server_ownerId_fkey$q$, $q$ALTER TABLE "Server" ADD CONSTRAINT "Server_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE$q$),
      ($q$Server_suspendedByUserId_fkey$q$, $q$ALTER TABLE "Server" ADD CONSTRAINT "Server_suspendedByUserId_fkey" FOREIGN KEY ("suspendedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE$q$),
      ($q$BackupRestore_backupId_fkey$q$, $q$ALTER TABLE "BackupRestore" ADD CONSTRAINT "BackupRestore_backupId_fkey" FOREIGN KEY ("backupId") REFERENCES "Backup"("id") ON DELETE CASCADE ON UPDATE CASCADE$q$),
      ($q$BackupRestore_serverId_fkey$q$, $q$ALTER TABLE "BackupRestore" ADD CONSTRAINT "BackupRestore_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server"("id") ON DELETE CASCADE ON UPDATE CASCADE$q$),
      ($q$BackupRestore_userId_fkey$q$, $q$ALTER TABLE "BackupRestore" ADD CONSTRAINT "BackupRestore_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE$q$),
      ($q$SystemError_userId_fkey$q$, $q$ALTER TABLE "SystemError" ADD CONSTRAINT "SystemError_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE$q$),
      ($q$SystemError_nodeId_fkey$q$, $q$ALTER TABLE "SystemError" ADD CONSTRAINT "SystemError_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "Node"("id") ON DELETE SET NULL ON UPDATE CASCADE$q$),
      ($q$Alert_resolvedBy_fkey$q$, $q$ALTER TABLE "Alert" ADD CONSTRAINT "Alert_resolvedBy_fkey" FOREIGN KEY ("resolvedBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE$q$),
      ($q$AlertRule_serverId_fkey$q$, $q$ALTER TABLE "AlertRule" ADD CONSTRAINT "AlertRule_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server"("id") ON DELETE CASCADE ON UPDATE CASCADE$q$),
      ($q$AlertRule_nodeId_fkey$q$, $q$ALTER TABLE "AlertRule" ADD CONSTRAINT "AlertRule_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "Node"("id") ON DELETE CASCADE ON UPDATE CASCADE$q$),
      ($q$Plugin_safetyAcceptedBy_fkey$q$, $q$ALTER TABLE "Plugin" ADD CONSTRAINT "Plugin_safetyAcceptedBy_fkey" FOREIGN KEY ("safetyAcceptedBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE$q$),
      ($q$MarketplaceSource_createdBy_fkey$q$, $q$ALTER TABLE "MarketplaceSource" ADD CONSTRAINT "MarketplaceSource_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE$q$)
    ) AS v(name, stmt)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = c.name AND connamespace = current_schema()::regnamespace
    ) THEN
      EXECUTE c.stmt;
    END IF;
  END LOOP;
END
$do$;


-- ── Enum-like String columns: normalise legacy values, then constrain ───────
-- Values are validated in application code today; CHECK constraints keep typos
-- and legacy migration data from persisting an unhandled state.

UPDATE "Server" SET "status" = 'stopped'
WHERE "status" NOT IN ('stopped','installing','starting','running','stopping','crashed','suspended','archived','error','restoring','creating_backup','transferring','cloning','unhealthy');

UPDATE "Server" SET "backupStorageMode" = 'local'
WHERE "backupStorageMode" NOT IN ('local','s3','sftp','stream');

UPDATE "Server" SET "networkMode" = 'bridge'
WHERE "networkMode" NOT IN ('bridge','macvlan','host','mc-lan-static','mc-lan-dynamic');

UPDATE "Server" SET "restartPolicy" = 'on-failure'
WHERE "restartPolicy" NOT IN ('always','on-failure','never');

UPDATE "Alert" SET "type" = 'custom'
WHERE "type" NOT IN ('resource_threshold','node_offline','server_crashed','custom');

UPDATE "Alert" SET "severity" = 'warning'
WHERE "severity" NOT IN ('info','warning','critical');

UPDATE "AlertRule" SET "type" = 'resource_threshold'
WHERE "type" NOT IN ('resource_threshold','node_offline','server_crashed');

UPDATE "AlertRule" SET "target" = 'global'
WHERE "target" NOT IN ('server','node','global');

UPDATE "AlertDelivery" SET "channel" = 'webhook'
WHERE "channel" NOT IN ('email','webhook');

UPDATE "AlertDelivery" SET "status" = 'pending'
WHERE "status" NOT IN ('pending','sent','failed');

UPDATE "ScheduledTask" SET "action" = 'command'
WHERE "action" NOT IN ('restart','stop','start','backup','command');

UPDATE "ScheduledTask" SET "lastStatus" = NULL
WHERE "lastStatus" IS NOT NULL
  AND "lastStatus" NOT IN ('running','success','failed','skipped');

UPDATE "Backup" SET "storageMode" = 'local'
WHERE "storageMode" NOT IN ('local','s3','sftp','stream');

UPDATE "Backup" SET "status" = 'pending'
WHERE "status" NOT IN ('pending','running','completed','failed');

UPDATE "SystemError" SET "level" = 'error'
WHERE "level" NOT IN ('error','warn','critical','info');

UPDATE "MigrationJob" SET "status" = 'failed'
WHERE "status" NOT IN ('pending','validating','running','paused','completed','failed','cancelled');

UPDATE "MigrationStep" SET "status" = 'failed'
WHERE "status" NOT IN ('pending','running','completed','failed','skipped');

UPDATE "InstalledMod" SET "type" = 'mod'
WHERE "type" NOT IN ('mod','plugin','datapack','modpack');

UPDATE "InstalledMod" SET "provider" = 'modrinth'
WHERE "provider" NOT IN ('modrinth','curseforge','spigot','spiget','paper','metamod','counterstrikesharp','sourcemod');

UPDATE "DatabaseHost" SET "engine" = 'mysql'
WHERE "engine" NOT IN ('mysql','mariadb','postgres','postgresql');

UPDATE "ThemeSettings" SET "defaultTheme" = 'dark'
WHERE "defaultTheme" NOT IN ('light','dark','system');

-- AddCheckConstraint (guarded for the same re-run reason as the foreign keys).
DO $do$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT name, stmt FROM (VALUES
      ($q$Server_status_check$q$, $q$ALTER TABLE "Server" ADD CONSTRAINT "Server_status_check" CHECK ("status" IN ('stopped','installing','starting','running','stopping','crashed','suspended','archived','error','restoring','creating_backup','transferring','cloning','unhealthy'))$q$),
      ($q$Server_backupStorageMode_check$q$, $q$ALTER TABLE "Server" ADD CONSTRAINT "Server_backupStorageMode_check" CHECK ("backupStorageMode" IN ('local','s3','sftp','stream'))$q$),
      ($q$Server_networkMode_check$q$, $q$ALTER TABLE "Server" ADD CONSTRAINT "Server_networkMode_check" CHECK ("networkMode" IN ('bridge','macvlan','host','mc-lan-static','mc-lan-dynamic'))$q$),
      ($q$Server_restartPolicy_check$q$, $q$ALTER TABLE "Server" ADD CONSTRAINT "Server_restartPolicy_check" CHECK ("restartPolicy" IN ('always','on-failure','never'))$q$),
      ($q$Alert_type_check$q$, $q$ALTER TABLE "Alert" ADD CONSTRAINT "Alert_type_check" CHECK ("type" IN ('resource_threshold','node_offline','server_crashed','custom'))$q$),
      ($q$Alert_severity_check$q$, $q$ALTER TABLE "Alert" ADD CONSTRAINT "Alert_severity_check" CHECK ("severity" IN ('info','warning','critical'))$q$),
      ($q$AlertRule_type_check$q$, $q$ALTER TABLE "AlertRule" ADD CONSTRAINT "AlertRule_type_check" CHECK ("type" IN ('resource_threshold','node_offline','server_crashed'))$q$),
      ($q$AlertRule_target_check$q$, $q$ALTER TABLE "AlertRule" ADD CONSTRAINT "AlertRule_target_check" CHECK ("target" IN ('server','node','global'))$q$),
      ($q$AlertDelivery_channel_check$q$, $q$ALTER TABLE "AlertDelivery" ADD CONSTRAINT "AlertDelivery_channel_check" CHECK ("channel" IN ('email','webhook'))$q$),
      ($q$AlertDelivery_status_check$q$, $q$ALTER TABLE "AlertDelivery" ADD CONSTRAINT "AlertDelivery_status_check" CHECK ("status" IN ('pending','sent','failed'))$q$),
      ($q$ScheduledTask_action_check$q$, $q$ALTER TABLE "ScheduledTask" ADD CONSTRAINT "ScheduledTask_action_check" CHECK ("action" IN ('restart','stop','start','backup','command'))$q$),
      ($q$ScheduledTask_lastStatus_check$q$, $q$ALTER TABLE "ScheduledTask" ADD CONSTRAINT "ScheduledTask_lastStatus_check" CHECK ("lastStatus" IS NULL OR "lastStatus" IN ('running','success','failed','skipped'))$q$),
      ($q$Backup_storageMode_check$q$, $q$ALTER TABLE "Backup" ADD CONSTRAINT "Backup_storageMode_check" CHECK ("storageMode" IN ('local','s3','sftp','stream'))$q$),
      ($q$Backup_status_check$q$, $q$ALTER TABLE "Backup" ADD CONSTRAINT "Backup_status_check" CHECK ("status" IN ('pending','running','completed','failed'))$q$),
      ($q$SystemError_level_check$q$, $q$ALTER TABLE "SystemError" ADD CONSTRAINT "SystemError_level_check" CHECK ("level" IN ('error','warn','critical','info'))$q$),
      ($q$MigrationJob_status_check$q$, $q$ALTER TABLE "MigrationJob" ADD CONSTRAINT "MigrationJob_status_check" CHECK ("status" IN ('pending','validating','running','paused','completed','failed','cancelled'))$q$),
      ($q$MigrationStep_status_check$q$, $q$ALTER TABLE "MigrationStep" ADD CONSTRAINT "MigrationStep_status_check" CHECK ("status" IN ('pending','running','completed','failed','skipped'))$q$),
      ($q$InstalledMod_type_check$q$, $q$ALTER TABLE "InstalledMod" ADD CONSTRAINT "InstalledMod_type_check" CHECK ("type" IN ('mod','plugin','datapack','modpack'))$q$),
      ($q$InstalledMod_provider_check$q$, $q$ALTER TABLE "InstalledMod" ADD CONSTRAINT "InstalledMod_provider_check" CHECK ("provider" IN ('modrinth','curseforge','spigot','spiget','paper','metamod','counterstrikesharp','sourcemod'))$q$),
      ($q$DatabaseHost_engine_check$q$, $q$ALTER TABLE "DatabaseHost" ADD CONSTRAINT "DatabaseHost_engine_check" CHECK ("engine" IN ('mysql','mariadb','postgres','postgresql'))$q$),
      ($q$ThemeSettings_defaultTheme_check$q$, $q$ALTER TABLE "ThemeSettings" ADD CONSTRAINT "ThemeSettings_defaultTheme_check" CHECK ("defaultTheme" IN ('light','dark','system'))$q$)
    ) AS v(name, stmt)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = c.name AND connamespace = current_schema()::regnamespace
    ) THEN
      EXECUTE c.stmt;
    END IF;
  END LOOP;
END
$do$;
