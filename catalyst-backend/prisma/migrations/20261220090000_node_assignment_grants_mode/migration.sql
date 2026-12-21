-- Grants-mode node assignments: after the RBAC switch the legacy node
-- assignment endpoints write NodeAssignment rows that record the exact
-- step-8 pairing they grant. The resolver reads only rows with
-- grantsMode = true; pre-switch rows keep the default false and stay
-- ignored in grants mode (the migration already converted them).
-- Additive and re-runnable; no existing data is rewritten.

ALTER TABLE "NodeAssignment"
ADD COLUMN IF NOT EXISTS "grantsMode" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN IF NOT EXISTS "nodePermissions" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
ADD COLUMN IF NOT EXISTS "serverPermissions" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
