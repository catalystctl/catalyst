/**
 * Per-worker database isolation. Runs in every Vitest worker before any test
 * module (and therefore before Prisma reads DATABASE_URL). Each pool slot
 * gets a clone of the migrated template database created by global-setup.ts,
 * so fixed-name fixtures and singleton rows cannot leak between workers.
 */
import { Client } from 'pg';

const rawUrl = process.env.DATABASE_URL;
if (!rawUrl) {
  throw new Error(
    'Tests need DATABASE_URL (for example postgresql://catalyst:catalyst_dev@localhost:5432/catalyst_wt_tests)',
  );
}

const url = new URL(rawUrl);
const requestedDb = url.pathname.slice(1);

// Vitest can keep or reset the worker env between files; stay idempotent.
if (!/^.*_w\d+$/.test(requestedDb)) {
  const poolId = (process.env.VITEST_POOL_ID || process.env.VITEST_WORKER_ID || '1').replace(/\D/g, '') || '1';
  const workerDb = `${requestedDb}_w${poolId}`;
  const templateDb = `${requestedDb}_template`;
  const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

  const admin = new Client({ connectionString: rawUrl });
  await admin.connect();
  try {
    const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [workerDb]);
    if (exists.rowCount === 0) {
      await admin.query(`CREATE DATABASE ${quote(workerDb)} TEMPLATE ${quote(templateDb)}`);
    }
    // `prisma migrate diff --from-migrations` (schema-drift regression) needs an
    // empty scratch database; create one per worker so parallel files never
    // share it (prisma.config.ts derives `<database>_shadow` when none is set).
    const shadowDb = `${workerDb}_shadow`;
    const shadowExists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [shadowDb]);
    if (shadowExists.rowCount === 0) {
      await admin.query(`CREATE DATABASE ${quote(shadowDb)}`);
    }
  } finally {
    await admin.end();
  }

  url.pathname = `/${workerDb}`;
  process.env.DATABASE_URL = url.toString();
}
