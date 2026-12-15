-- allocatedDiskMb is the single disk default; drop the legacy
-- features.recommendedDiskMb duplicate from existing templates.
UPDATE "ServerTemplate"
SET "features" = "features" - 'recommendedDiskMb'
WHERE "features" ? 'recommendedDiskMb';
