-- Backfill the persistent setup-completed flag for existing installs so the
-- unauthenticated setup wizard cannot be re-armed when the flag row predates
-- the current schema or is missing.
INSERT INTO "SystemSetting" ("id", "createdAt", "updatedAt")
SELECT 'setup', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE EXISTS (SELECT 1 FROM "User" LIMIT 1)
ON CONFLICT ("id") DO NOTHING;
