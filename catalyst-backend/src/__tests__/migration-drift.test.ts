/**
 * Regression checks for the database migration pipeline.
 *
 * Production containers only ever run `prisma migrate deploy`, so a schema
 * change that ships without a migration (or a migration that drifted from
 * schema.prisma) breaks customers while `db push`-based CI stays green.
 * These tests apply the committed migrations to a brand-new database and
 * fail when the migrations and the datamodel disagree.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const backendRoot = path.resolve(__dirname, '../..');
const prismaBin = path.resolve(backendRoot, '../node_modules/.bin/prisma');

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

describe('prisma migrations', () => {
  const baseUrl = process.env.DATABASE_URL;
  const suffix = randomBytes(4).toString('hex');
  const migratedUrl = baseUrl ? databaseUrlFor(baseUrl, `catalyst_migtest_${suffix}`) : '';
  const shadowUrl = baseUrl ? `${migratedUrl}_shadow` : '';
  let admin: Client | null = null;
  let tempDir = '';

  beforeAll(async () => {
    if (!baseUrl) throw new Error('DATABASE_URL must be set for migration tests');
    admin = await adminClient(baseUrl);
    await createDatabase(admin, migratedUrl);
    await createDatabase(admin, shadowUrl);
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'catalyst-migration-test-'));
  });

  afterAll(async () => {
    if (admin) {
      await dropDatabase(admin, shadowUrl).catch(() => {});
      await dropDatabase(admin, migratedUrl).catch(() => {});
      await admin.end().catch(() => {});
    }
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it(
    'applies every committed migration to a fresh database',
    () => {
      const deploy = runPrisma(
        ['migrate', 'deploy', '--config', 'prisma/prisma.config.ts'],
        { DATABASE_URL: migratedUrl, SHADOW_DATABASE_URL: shadowUrl },
      );
      expect(deploy.status, deploy.output).toBe(0);
      expect(readFileSync(path.join(backendRoot, 'prisma/schema.prisma'), 'utf8')).toContain('model Server');
    },
    120_000,
  );

  it(
    'committed migrations match schema.prisma (no drift)',
    () => {
      const diff = runPrisma(
        [
          'migrate',
          'diff',
          '--config',
          'prisma/prisma.config.ts',
          '--from-migrations',
          'prisma/migrations',
          '--to-schema',
          'prisma/schema.prisma',
          '--exit-code',
        ],
        { DATABASE_URL: migratedUrl, SHADOW_DATABASE_URL: shadowUrl },
      );
      expect(diff.status, diff.output).toBe(0);
    },
    120_000,
  );

  it(
    'fails when schema.prisma changes without a migration',
    () => {
      const schemaPath = path.join(backendRoot, 'prisma/schema.prisma');
      const drifted = readFileSync(schemaPath, 'utf8').replace(
        /^model SystemSetting \{$/m,
        'model SystemSetting {\n  driftProbe String?',
      );
      expect(drifted).toContain('driftProbe');
      const driftedPath = path.join(tempDir, 'schema.prisma');
      writeFileSync(driftedPath, drifted);

      const diff = runPrisma(
        [
          'migrate',
          'diff',
          '--config',
          'prisma/prisma.config.ts',
          '--from-migrations',
          'prisma/migrations',
          '--to-schema',
          driftedPath,
          '--exit-code',
        ],
        { DATABASE_URL: migratedUrl, SHADOW_DATABASE_URL: shadowUrl },
      );
      // Prisma exits 2 when the diff is non-empty.
      expect(diff.status, diff.output).toBe(2);
    },
    120_000,
  );
});
