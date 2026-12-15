-- Database-level guard against duplicate active alerts (two workers evaluating
-- the same rule concurrently, e.g. multi-worker with Redis unavailable).
-- Older duplicate unresolved rows are resolved first so the unique index can
-- be created safely on existing customer data. COALESCE turns NULL keys
-- (node-scoped alerts have serverId NULL) into empty strings so the index
-- treats them as equal instead of distinct.
UPDATE "Alert" a
SET "resolved" = true,
    "resolvedAt" = COALESCE(a."resolvedAt", CURRENT_TIMESTAMP)
WHERE a."resolved" = false
  AND EXISTS (
    SELECT 1 FROM "Alert" b
    WHERE b."resolved" = false
      AND b."id" <> a."id"
      AND COALESCE(b."ruleId", '') = COALESCE(a."ruleId", '')
      AND COALESCE(b."serverId", '') = COALESCE(a."serverId", '')
      AND COALESCE(b."nodeId", '') = COALESCE(a."nodeId", '')
      AND b."type" = a."type"
      AND b."title" = a."title"
      AND (b."createdAt" > a."createdAt"
        OR (b."createdAt" = a."createdAt" AND b."id" > a."id"))
  );

CREATE UNIQUE INDEX IF NOT EXISTS "Alert_active_dedupe_idx"
  ON "Alert" (
    COALESCE("ruleId", ''),
    COALESCE("serverId", ''),
    COALESCE("nodeId", ''),
    "type",
    "title"
  )
  WHERE "resolved" = false;
