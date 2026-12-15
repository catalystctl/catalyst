-- Deterministic non-secret lookup id for API key verification: one indexed
-- row lookup instead of scanning every key sharing the prefix. NULL on legacy
-- rows (lazily backfilled on successful verification).
ALTER TABLE "apikey" ADD COLUMN "keyLookup" TEXT;

CREATE UNIQUE INDEX "apikey_keyLookup_key" ON "apikey"("keyLookup");
