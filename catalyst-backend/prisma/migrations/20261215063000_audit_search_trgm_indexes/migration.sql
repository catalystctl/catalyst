-- Free-text audit search runs ILIKE '%term%' over the JSON details cast to
-- text and the action column; without trigram GIN indexes those are full
-- table scans. Prisma cannot express operator-class/expression indexes in
-- schema.prisma; migrate diff ignores them.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX IF NOT EXISTS "AuditLog_details_trgm_idx"
  ON "AuditLog" USING GIN (("details"::text) gin_trgm_ops);
