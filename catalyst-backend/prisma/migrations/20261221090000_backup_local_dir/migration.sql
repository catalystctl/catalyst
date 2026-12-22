-- Configurable local backup directory.
--
-- Node.backupLocalDir is the admin-configured absolute directory on the game
-- node where local backups are written; Server.backupLocalDir is an optional
-- per-server override, and Backup.localRoot records the effective root used
-- when the backup was created. All nullable with no default, so existing
-- installs keep the current behaviour (default location under
-- serverDataDir/backups) untouched.
ALTER TABLE "Node" ADD COLUMN IF NOT EXISTS "backupLocalDir" TEXT;
ALTER TABLE "Server" ADD COLUMN IF NOT EXISTS "backupLocalDir" TEXT;
ALTER TABLE "Backup" ADD COLUMN IF NOT EXISTS "localRoot" TEXT;
