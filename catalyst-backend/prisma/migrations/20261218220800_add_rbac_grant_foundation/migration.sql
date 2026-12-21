-- Additive RBAC grant foundation, generated from the HEAD schema to the new
-- schema with prisma migrate diff. The development database had pre-existing
-- drift, so migrate dev --create-only was intentionally not allowed to reset it.
-- Every statement is re-runnable after a partial apply. No existing table is
-- constrained or rewritten; rollback is redeploying the previous image.

DO $do$
BEGIN
  IF current_setting('server_version_num')::int < 150000 THEN
    RAISE EXCEPTION 'RBAC RoleGrant requires PostgreSQL 15 or newer for NULLS NOT DISTINCT';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'GrantScope' AND n.nspname = current_schema()
  ) THEN
    CREATE TYPE "GrantScope" AS ENUM ('panel', 'node', 'node_servers', 'server');
  END IF;
END
$do$;

ALTER TABLE "apikey" ADD COLUMN IF NOT EXISTS "grants" JSONB;

ALTER TABLE "Role"
ADD COLUMN IF NOT EXISTS "administratorLevel" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN IF NOT EXISTS "migratedFrom" TEXT[],
ADD COLUMN IF NOT EXISTS "personalForUserId" TEXT;

ALTER TABLE "ServerAccess"
ADD COLUMN IF NOT EXISTS "grantedById" TEXT,
ADD COLUMN IF NOT EXISTS "systemOwnerGrant" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "SystemSetting"
ADD COLUMN IF NOT EXISTS "rbacGrantsChecksum" TEXT,
ADD COLUMN IF NOT EXISTS "rbacGrantsVersion" INTEGER;

CREATE TABLE IF NOT EXISTS "RoleGrant" (
    "id" TEXT NOT NULL,
    "roleId" TEXT NOT NULL,
    "scope" "GrantScope" NOT NULL,
    "nodeId" TEXT,
    "serverId" TEXT,
    "permissions" TEXT[],
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "RoleGrant_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "RbacMigrationNote" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "userId" TEXT,
    "roleId" TEXT,
    "detail" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RbacMigrationNote_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "RbacMigrationNoteDismissal" (
    "noteId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RbacMigrationNoteDismissal_pkey" PRIMARY KEY ("noteId","userId")
);

CREATE TABLE IF NOT EXISTS "RbacQuarantinedShare" (
    "id" TEXT NOT NULL,
    "originalShareId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "permissions" TEXT[],
    "grantedById" TEXT,
    "systemOwnerGrant" BOOLEAN NOT NULL DEFAULT false,
    "reason" TEXT NOT NULL,
    "detail" JSONB,
    "originalCreatedAt" TIMESTAMP(3),
    "originalUpdatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RbacQuarantinedShare_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "RoleGrant_nodeId_idx" ON "RoleGrant"("nodeId");
CREATE INDEX IF NOT EXISTS "RoleGrant_serverId_idx" ON "RoleGrant"("serverId");
CREATE INDEX IF NOT EXISTS "RoleGrant_roleId_idx" ON "RoleGrant"("roleId");
CREATE INDEX IF NOT EXISTS "RoleGrant_scope_idx" ON "RoleGrant"("scope");

-- Keep the Prisma-declared index name for drift detection. NULLS NOT DISTINCT
-- is invisible to Prisma introspection and must be preserved by future edits.
CREATE UNIQUE INDEX IF NOT EXISTS "RoleGrant_roleId_scope_nodeId_serverId_key"
ON "RoleGrant"("roleId", "scope", "nodeId", "serverId") NULLS NOT DISTINCT;

CREATE INDEX IF NOT EXISTS "RbacMigrationNote_userId_idx" ON "RbacMigrationNote"("userId");
CREATE INDEX IF NOT EXISTS "RbacMigrationNote_roleId_idx" ON "RbacMigrationNote"("roleId");
CREATE INDEX IF NOT EXISTS "RbacMigrationNote_createdAt_idx" ON "RbacMigrationNote"("createdAt");
CREATE INDEX IF NOT EXISTS "RbacMigrationNoteDismissal_userId_idx" ON "RbacMigrationNoteDismissal"("userId");
CREATE UNIQUE INDEX IF NOT EXISTS "RbacQuarantinedShare_originalShareId_key" ON "RbacQuarantinedShare"("originalShareId");
CREATE INDEX IF NOT EXISTS "RbacQuarantinedShare_userId_idx" ON "RbacQuarantinedShare"("userId");
CREATE INDEX IF NOT EXISTS "RbacQuarantinedShare_serverId_idx" ON "RbacQuarantinedShare"("serverId");
CREATE INDEX IF NOT EXISTS "RbacQuarantinedShare_createdAt_idx" ON "RbacQuarantinedShare"("createdAt");
CREATE UNIQUE INDEX IF NOT EXISTS "Role_personalForUserId_key" ON "Role"("personalForUserId");
CREATE INDEX IF NOT EXISTS "ServerAccess_grantedById_idx" ON "ServerAccess"("grantedById");

DO $do$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Role_personalForUserId_fkey' AND conrelid = '"Role"'::regclass) THEN
    ALTER TABLE "Role" ADD CONSTRAINT "Role_personalForUserId_fkey" FOREIGN KEY ("personalForUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'RoleGrant_roleId_fkey' AND conrelid = '"RoleGrant"'::regclass) THEN
    ALTER TABLE "RoleGrant" ADD CONSTRAINT "RoleGrant_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "Role"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'RoleGrant_nodeId_fkey' AND conrelid = '"RoleGrant"'::regclass) THEN
    ALTER TABLE "RoleGrant" ADD CONSTRAINT "RoleGrant_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "Node"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'RoleGrant_serverId_fkey' AND conrelid = '"RoleGrant"'::regclass) THEN
    ALTER TABLE "RoleGrant" ADD CONSTRAINT "RoleGrant_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ServerAccess_grantedById_fkey' AND conrelid = '"ServerAccess"'::regclass) THEN
    ALTER TABLE "ServerAccess" ADD CONSTRAINT "ServerAccess_grantedById_fkey" FOREIGN KEY ("grantedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'RbacMigrationNote_userId_fkey' AND conrelid = '"RbacMigrationNote"'::regclass) THEN
    ALTER TABLE "RbacMigrationNote" ADD CONSTRAINT "RbacMigrationNote_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'RbacMigrationNote_roleId_fkey' AND conrelid = '"RbacMigrationNote"'::regclass) THEN
    ALTER TABLE "RbacMigrationNote" ADD CONSTRAINT "RbacMigrationNote_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "Role"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'RbacMigrationNoteDismissal_noteId_fkey' AND conrelid = '"RbacMigrationNoteDismissal"'::regclass) THEN
    ALTER TABLE "RbacMigrationNoteDismissal" ADD CONSTRAINT "RbacMigrationNoteDismissal_noteId_fkey" FOREIGN KEY ("noteId") REFERENCES "RbacMigrationNote"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'RbacMigrationNoteDismissal_userId_fkey' AND conrelid = '"RbacMigrationNoteDismissal"'::regclass) THEN
    ALTER TABLE "RbacMigrationNoteDismissal" ADD CONSTRAINT "RbacMigrationNoteDismissal_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'RbacQuarantinedShare_userId_fkey' AND conrelid = '"RbacQuarantinedShare"'::regclass) THEN
    ALTER TABLE "RbacQuarantinedShare" ADD CONSTRAINT "RbacQuarantinedShare_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'RbacQuarantinedShare_serverId_fkey' AND conrelid = '"RbacQuarantinedShare"'::regclass) THEN
    ALTER TABLE "RbacQuarantinedShare" ADD CONSTRAINT "RbacQuarantinedShare_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'RoleGrant_scope_target_check' AND conrelid = '"RoleGrant"'::regclass) THEN
    ALTER TABLE "RoleGrant" ADD CONSTRAINT "RoleGrant_scope_target_check" CHECK (
      (scope = 'panel' AND "nodeId" IS NULL AND "serverId" IS NULL)
      OR (scope = 'server' AND "nodeId" IS NULL AND "serverId" IS NOT NULL)
      OR (scope IN ('node', 'node_servers') AND "serverId" IS NULL)
    );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'RoleGrant_permissions_check' AND conrelid = '"RoleGrant"'::regclass) THEN
    ALTER TABLE "RoleGrant" ADD CONSTRAINT "RoleGrant_permissions_check"
    CHECK ("permissions" IS NOT NULL AND cardinality("permissions") > 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'RoleGrant_protected_expiry_check' AND conrelid = '"RoleGrant"'::regclass) THEN
    ALTER TABLE "RoleGrant" ADD CONSTRAINT "RoleGrant_protected_expiry_check" CHECK (
      "expiresAt" IS NULL
      OR NOT ("permissions" && ARRAY['*', 'role.update', 'user.set_roles', 'settings.write']::text[])
    );
  END IF;
END
$do$;
