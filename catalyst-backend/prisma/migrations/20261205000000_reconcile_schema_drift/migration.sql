-- Reconcile committed migrations with schema.prisma.
-- EnvSetting.updatedAt is written by Prisma's @updatedAt and the datamodel
-- carries no database default; the performance indexes created by
-- 20261009102524_add_performance_indexes are now declared on the models so
-- future migration diffs stay empty.
ALTER TABLE "EnvSetting" ALTER COLUMN "updatedAt" DROP DEFAULT;
