import { PrismaClient } from './generated/prisma/client.js';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { logger } from './lib/logger.js';
import { attachPrismaLogging, PRISMA_LOG_OPTIONS } from './lib/prisma-logging.js';

// Prisma v7: Use adapter for PostgreSQL. The pool is created explicitly so the
// metrics exporter can report real connection-pool gauges.
export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  // Default 15: several worker processes share one Postgres instance —
  // (workers × pool size) must stay under Postgres max_connections=100.
  max: Number(process.env.DB_POOL_MAX || 15),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 30000,
  application_name: 'catalyst-api',
  // 30s statement_timeout, applied server-side on every new connection via the
  // pg PoolConfig `options` field (pg 8.x ClientConfig also has a dedicated
  // statement_timeout field that feeds the same startup-packet parameter).
  options: '-c statement_timeout=30000',
});

const adapter = new PrismaPg(pool);

// Global field omission for at-rest secrets that no query should ever need by
// default. Queries that genuinely read one of these opt back in with
// `omit: { field: false }` (or an explicit `select`).
// Better Auth's models (account.password, session.token, twoFactor.secret,
// jwks.privateKey, apikey.key) are intentionally NOT omitted: its Prisma
// adapter loads whole rows and would lose the credential material.
export const SENSITIVE_FIELD_OMIT = {
  systemSetting: {
    smtpPassword: true,
    curseforgeApiKey: true,
    modrinthApiKey: true,
    webhookSecret: true,
  },
  databaseHost: { password: true },
  serverDatabase: { password: true },
  server: { backupS3Config: true, backupSftpConfig: true },
  sftpPermanentToken: { tokenHash: true, tokenCiphertext: true },
  deploymentToken: { token: true, secret: true },
  node: { secret: true },
  serverAccessInvite: { token: true },
  migrationJob: { sourceKey: true, bypassToken: true },
};

// The client below is typed as the generated default `PrismaClient` so every
// existing service/route signature stays assignable; the runtime `omit` still
// strips the secret columns from every non-selected result. Queries that need
// one of them opt back in with `omit: { field: false }`.
export const prisma = new PrismaClient({
  adapter,
  log: PRISMA_LOG_OPTIONS,
  omit: SENSITIVE_FIELD_OMIT,
}) as unknown as PrismaClient;
attachPrismaLogging(prisma as unknown as Parameters<typeof attachPrismaLogging>[0], logger);
