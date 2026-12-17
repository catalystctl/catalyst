/**
 * Regression for the v1.96.1 upgrade outage: migration
 * 20261215050000_data_layer_constraints_and_lifecycle aborted with
 * "null value in column encryptionRequested violates not-null constraint" on
 * any database that already held backup rows, because the metadata JSON of a
 * pre-1.97 backup has no encryptionRequested / startAfterBackup keys and
 * `(metadata->>'x' = 'true')` is NULL for a missing key. Prisma does not wrap
 * migration DDL in a transaction, so the failure left the schema half-migrated
 * and P3009 blocked every later migration.
 *
 * These tests upgrade a database from the pre-migration schema with the data
 * shapes that broke production (old Backup metadata, JSONB IpPool.reserved,
 * non-finite ServerStat floats), then re-run the migration over the
 * already-migrated schema to prove a recover-after-partial-failure redeploy
 * completes instead of failing on an existing column/index/constraint.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const backendRoot = path.resolve(__dirname, '../..');
const migrationsDir = path.join(backendRoot, 'prisma/migrations');
const prismaBin = path.resolve(backendRoot, '../node_modules/.bin/prisma');
const DATA_LAYER_MIGRATION = '20261215050000_data_layer_constraints_and_lifecycle';

function runPrisma(args: string[], env: NodeJS.ProcessEnv): { status: number; output: string } {
  const bin = existsSync(prismaBin) ? prismaBin : 'pnpm';
  const finalArgs = existsSync(prismaBin) ? args : ['exec', 'prisma', ...args];
  try {
    const output = execFileSync(bin, finalArgs, {
      cwd: backendRoot,
      env: { ...process.env, ...env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, output };
  } catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string };
    return { status: failed.status ?? 1, output: `${failed.stdout ?? ''}${failed.stderr ?? ''}` };
  }
}

function databaseUrlFor(baseUrl: string, dbName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

async function adminClient(baseUrl: string): Promise<Client> {
  const client = new Client({ connectionString: baseUrl });
  await client.connect();
  return client;
}

async function createDatabase(client: Client, url: string): Promise<void> {
  const dbName = new URL(url).pathname.slice(1);
  await client.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  await client.query(`CREATE DATABASE "${dbName}"`);
}

async function dropDatabase(client: Client, url: string): Promise<void> {
  const dbName = new URL(url).pathname.slice(1);
  await client.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
}

/** Minimal User/Location/Node/ServerTemplate/Server rows for FK-bearing fixtures. */
async function seedParents(client: Client): Promise<void> {
  await client.query(`
    INSERT INTO "User" (id, email, name, username, "updatedAt")
    VALUES ('u1', 'owner@t.com', 'owner', 'owner', now())
  `);
  await client.query(`INSERT INTO "Location" (id, name) VALUES ('loc1', 'legacy-loc')`);
  await client.query(`
    INSERT INTO "Node" (id, name, "locationId", hostname, "publicAddress", secret, "maxMemoryMb", "maxCpuCores", "updatedAt")
    VALUES ('node1', 'legacy-node', 'loc1', 'node.example.com', '10.0.0.9', 's3cret', 8192, 8, now())
  `);
  await client.query(`
    INSERT INTO "ServerTemplate" (id, name, author, version, image, startup, "stopCommand", variables, "allocatedMemoryMb", "allocatedCpuCores", "updatedAt")
    VALUES ('tpl1', 'legacy-tpl', 'T', '1.0.0', 'alpine:latest', 'echo hi', 'stop', '[]', 512, 1, now())
  `);
  await client.query(`
    INSERT INTO "Server" (id, uuid, name, "templateId", "nodeId", "locationId", "ownerId", "allocatedMemoryMb", "allocatedCpuCores", "primaryPort", "updatedAt")
    VALUES ('srv1', 'legacy-srv-uuid', 'legacy-srv', 'tpl1', 'node1', 'loc1', 'u1', 512, 1, 25565, now())
  `);
}

/**
 * Stage a migrations directory that stops just before the data-layer
 * migration, plus a prisma.config.ts pointing at it. Kept inside the backend
 * directory so `prisma/config` resolves through the workspace node_modules.
 */
function stagePreMigrationConfig(): { root: string; configPath: string } {
  const root = mkdtempSync(path.join(backendRoot, '.tmp-migration-legacy-'));
  const staged = path.join(root, 'migrations');
  mkdirSync(staged, { recursive: true });
  for (const entry of readdirSync(migrationsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name >= DATA_LAYER_MIGRATION) continue;
    cpSync(path.join(migrationsDir, entry.name), path.join(staged, entry.name), { recursive: true });
  }
  const configPath = path.join(root, 'prisma.config.ts');
  writeFileSync(
    configPath,
    [
      "import path from 'path';",
      "import { defineConfig } from 'prisma/config';",
      'export default defineConfig({',
      `  schema: path.join(__dirname, ${JSON.stringify(path.relative(root, path.join(backendRoot, 'prisma/schema.prisma'))) }),`,
      `  migrations: { path: path.join(__dirname, 'migrations') },`,
      '  datasource: { url: process.env.DATABASE_URL! },',
      '});',
      '',
    ].join('\n'),
  );
  return { root, configPath };
}

describe('legacy data upgrade through the data-layer migration', () => {
  const baseUrl = process.env.DATABASE_URL;
  const suffix = randomBytes(4).toString('hex');
  const legacyUrl = baseUrl ? databaseUrlFor(baseUrl, `catalyst_miglegacy_${suffix}`) : '';
  const freshUrl = baseUrl ? databaseUrlFor(baseUrl, `catalyst_migfresh_${suffix}`) : '';
  const shadowUrl = baseUrl ? `${freshUrl}_shadow` : '';
  let admin: Client | null = null;
  let staged: { root: string; configPath: string } | null = null;

  beforeAll(async () => {
    if (!baseUrl) throw new Error('DATABASE_URL must be set for migration tests');
    admin = await adminClient(baseUrl);
    await createDatabase(admin, legacyUrl);
    await createDatabase(admin, freshUrl);
    await createDatabase(admin, shadowUrl);
    staged = stagePreMigrationConfig();
  });

  afterAll(async () => {
    if (admin) {
      await dropDatabase(admin, shadowUrl).catch(() => {});
      await dropDatabase(admin, legacyUrl).catch(() => {});
      await dropDatabase(admin, freshUrl).catch(() => {});
      await admin.end().catch(() => {});
    }
    if (staged) rmSync(staged.root, { recursive: true, force: true });
  });

  it(
    'upgrades legacy Backup / IpPool / ServerStat rows without aborting',
    async () => {
      const configPath = staged!.configPath;
      const before = runPrisma(['migrate', 'deploy', '--config', configPath], { DATABASE_URL: legacyUrl });
      expect(before.status, before.output).toBe(0);

      const client = new Client({ connectionString: legacyUrl });
      await client.connect();
      try {
        await seedParents(client);
        // Legacy rows: a completed local backup created before 1.97 (metadata
        // has no encryptionRequested / startAfterBackup keys), a pterodactyl
        // metadata-only row, and a failed backup with a recorded error.
        await client.query(`
          INSERT INTO "Backup" (id, "serverId", name, path, "storageMode", "sizeMb", compressed, metadata, "createdAt")
          VALUES
            ('b_local', 'srv1', 'test', '/var/lib/catalyst/backups/x/test.tar', 'local', 290.0, false,
             '{"agentPath": "/var/lib/catalyst/backups/x/test.tar", "encrypted": false, "storageKey": null}', now()),
            ('b_ptero', 'srv1', 'ptero', 'pterodactyl://uuid', 'local', 0, true, '{}', now()),
            ('b_failed', 'srv1', 'broken', '/var/lib/catalyst/backups/x/broken.tar.gz', 'local', 0, true,
             '{"backupStatus": "failed", "backupError": "timeout"}', now())
        `);
        await client.query(`
          INSERT INTO "IpPool" (id, "nodeId", "networkName", cidr, reserved, "createdAt", "updatedAt")
          VALUES
            ('pool_a', 'node1', 'lan', '10.0.0.0/24', '["10.0.0.1","10.0.0.2"]'::jsonb, now(), now()),
            ('pool_b', 'node1', 'lan2', '10.0.1.0/24', '[]'::jsonb, now(), now())
        `);
        await client.query(`
          INSERT INTO "ServerStat" (id, "serverId", "cpuPercent", "memoryUsed", "memoryLimit", "diskUsed", "netRx", "netTx", "blockRead", "blockWrite", "createdAt")
          VALUES
            ('stat_1', 'srv1', 1.5, 100, 512, 10, 1234.5, 'NaN'::double precision, 'Infinity'::double precision, '-Infinity'::double precision, now())
        `);
      } finally {
        await client.end();
      }

      const deploy = runPrisma(
        ['migrate', 'deploy', '--config', 'prisma/prisma.config.ts'],
        { DATABASE_URL: legacyUrl },
      );
      expect(deploy.status, deploy.output).toBe(0);

      const verify = new Client({ connectionString: legacyUrl });
      await verify.connect();
      try {
        const backups = await verify.query<{
          id: string;
          status: string;
          error: string | null;
          encrypted: boolean;
          encryptionRequested: boolean;
          startAfterBackup: boolean;
          storageKey: string | null;
          agentPath: string | null;
        }>('SELECT id, status, error, encrypted, "encryptionRequested", "startAfterBackup", "storageKey", "agentPath" FROM "Backup" ORDER BY id');
        const byId = new Map(backups.rows.map((row) => [row.id, row]));
        expect(byId.get('b_local')).toMatchObject({
          status: 'completed',
          error: null,
          encrypted: false,
          encryptionRequested: false,
          startAfterBackup: false,
          agentPath: '/var/lib/catalyst/backups/x/test.tar',
        });
        expect(byId.get('b_ptero')).toMatchObject({ status: 'pending', error: null, encrypted: false });
        expect(byId.get('b_failed')).toMatchObject({ status: 'failed', error: 'timeout' });

        const pools = await verify.query<{ id: string; reserved: string[] }>(
          'SELECT id, reserved FROM "IpPool" ORDER BY id',
        );
        expect(pools.rows.find((row) => row.id === 'pool_a')?.reserved).toEqual(['10.0.0.1', '10.0.0.2']);
        expect(pools.rows.find((row) => row.id === 'pool_b')?.reserved).toEqual([]);

        const stats = await verify.query<{ netRx: string; netTx: string | null; blockRead: string | null; blockWrite: string | null }>(
          'SELECT "netRx", "netTx", "blockRead", "blockWrite" FROM "ServerStat" WHERE id = \'stat_1\'',
        );
        expect(stats.rows[0]).toEqual({ netRx: '1235', netTx: null, blockRead: null, blockWrite: null });

        // Every committed migration is recorded as applied.
        const committed = readdirSync(migrationsDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory()).length;
        const applied = await verify.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL',
        );
        expect(applied.rows[0]?.count).toBe(committed);

        // The schema still matches schema.prisma after the legacy-data upgrade.
        const diff = runPrisma(
          ['migrate', 'diff', '--from-migrations', 'prisma/migrations', '--to-schema', 'prisma/schema.prisma', '--config', 'prisma/prisma.config.ts', '--exit-code'],
          { DATABASE_URL: freshUrl, SHADOW_DATABASE_URL: shadowUrl },
        );
        expect(diff.status, diff.output).toBe(0);
      } finally {
        await verify.end();
      }
    },
    180_000,
  );

  it(
    're-runs the data-layer migration over a half-migrated schema without failing',
    async () => {
      // A fresh database with all migrations applied represents the schema
      // left behind when the original migration aborted part-way and was then
      // marked rolled back; dropping its ledger row makes deploy re-run it.
      const deploy = runPrisma(
        ['migrate', 'deploy', '--config', 'prisma/prisma.config.ts'],
        { DATABASE_URL: freshUrl },
      );
      expect(deploy.status, deploy.output).toBe(0);

      const client = new Client({ connectionString: freshUrl });
      await client.connect();
      try {
        await seedParents(client);
        await client.query(
          'DELETE FROM "_prisma_migrations" WHERE migration_name = $1',
          [DATA_LAYER_MIGRATION],
        );
        await client.query(`
          INSERT INTO "Backup" (id, "serverId", name, path, "storageMode", "sizeMb", compressed, metadata, "createdAt")
          VALUES ('rerun_b', 'srv1', 'legacy', '/tmp/legacy.tar.gz', 'local', 12.5, true,
                  '{"agentPath": "/tmp/legacy.tar.gz", "encrypted": false, "storageKey": null}', now())
        `);
      } finally {
        await client.end();
      }

      const rerun = runPrisma(
        ['migrate', 'deploy', '--config', 'prisma/prisma.config.ts'],
        { DATABASE_URL: freshUrl },
      );
      expect(rerun.status, rerun.output).toBe(0);
      expect(rerun.output).toContain(DATA_LAYER_MIGRATION);

      const verify = new Client({ connectionString: freshUrl });
      await verify.connect();
      try {
        const row = await verify.query<{ status: string; encrypted: boolean; encryptionRequested: boolean; agentPath: string }>(
          'SELECT status, encrypted, "encryptionRequested", "agentPath" FROM "Backup" WHERE id = \'rerun_b\'',
        );
        expect(row.rows[0]).toEqual({
          status: 'completed',
          encrypted: false,
          encryptionRequested: false,
          agentPath: '/tmp/legacy.tar.gz',
        });
        const checks = await verify.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM pg_constraint WHERE contype = 'c' AND connamespace = 'public'::regnamespace AND conname LIKE '%_check'",
        );
        expect(checks.rows[0]?.count ?? 0).toBeGreaterThanOrEqual(21);
      } finally {
        await verify.end();
      }
    },
    180_000,
  );
});
