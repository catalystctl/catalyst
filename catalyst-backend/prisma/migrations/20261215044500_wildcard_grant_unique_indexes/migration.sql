-- Enforce a single wildcard (nodeId IS NULL) grant/assignment per role/user.
-- PostgreSQL unique indexes treat NULLs as distinct, so @@unique([roleId, nodeId])
-- and @@unique([nodeId, userId]) never stopped duplicate wildcard rows. Partial
-- unique indexes close that gap without touching the supported composite
-- indexes. Duplicates are cleaned up first (keep the oldest/lowest id row).

DELETE FROM "RoleNodeGrant" a
USING "RoleNodeGrant" b
WHERE a."nodeId" IS NULL
  AND b."nodeId" IS NULL
  AND a."roleId" = b."roleId"
  AND a."id" > b."id";

DELETE FROM "NodeAssignment" a
USING "NodeAssignment" b
WHERE a."nodeId" IS NULL
  AND b."nodeId" IS NULL
  AND a."userId" IS NOT NULL
  AND a."userId" = b."userId"
  AND a."id" > b."id";

DELETE FROM "NodeAssignment" a
USING "NodeAssignment" b
WHERE a."nodeId" IS NULL
  AND b."nodeId" IS NULL
  AND a."roleId" IS NOT NULL
  AND a."roleId" = b."roleId"
  AND a."id" > b."id";

CREATE UNIQUE INDEX IF NOT EXISTS "RoleNodeGrant_roleId_wildcard_key"
  ON "RoleNodeGrant"("roleId") WHERE "nodeId" IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "NodeAssignment_userId_wildcard_key"
  ON "NodeAssignment"("userId") WHERE "nodeId" IS NULL AND "userId" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "NodeAssignment_roleId_wildcard_key"
  ON "NodeAssignment"("roleId") WHERE "nodeId" IS NULL AND "roleId" IS NOT NULL;
