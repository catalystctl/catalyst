import 'dotenv/config';
import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from 'pg';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';

/**
 * Regression for audit finding 3: the panel can back up game servers but had
 * no backup/restore story for its own PostgreSQL database. Exercises the real
 * scripts against the test database: dump, checksum sidecar, retention prune,
 * and a full restore into a scratch database.
 */
const backendRoot = path.resolve(import.meta.dirname, '..', '..');
const backupScript = path.join(backendRoot, 'scripts', 'panel-db-backup.sh');
const restoreScript = path.join(backendRoot, 'scripts', 'panel-db-restore.sh');
const baseUrl = process.env.DATABASE_URL!;

function urlWithDatabase(url: string, dbName: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

const maintenanceUrl = urlWithDatabase(baseUrl, 'postgres');
const probeMarker = `panel-backup-probe-${nanoid(8)}`;
const scratchDb = `catalyst_wt_restore_${nanoid(8).toLowerCase()}`;
let backupDir = '';
let scratchCreated = false;

afterAll(async () => {
  await prisma.$executeRawUnsafe('DROP TABLE IF EXISTS "PanelBackupProbe"').catch(() => {});
  if (scratchCreated) {
    const admin = new Client({ connectionString: maintenanceUrl });
    await admin.connect().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS "${scratchDb}" WITH (FORCE)`).catch(() => {});
    await admin.end().catch(() => {});
  }
  if (backupDir) rmSync(backupDir, { recursive: true, force: true });
});

describe('panel PostgreSQL backup/restore scripts', () => {
  it('dumps the panel database, writes a checksum, prunes old dumps, and restores into a scratch DB', async () => {
    backupDir = mkdtempSync(path.join(tmpdir(), 'catalyst-panel-backup-'));
    // Marker table that must survive the dump/restore round trip.
    await prisma.$executeRawUnsafe(
      'CREATE TABLE IF NOT EXISTS "PanelBackupProbe" ("id" TEXT PRIMARY KEY, "marker" TEXT NOT NULL)',
    );
    await prisma.$executeRawUnsafe(
      'INSERT INTO "PanelBackupProbe" ("id", "marker") VALUES ($1, $2) ON CONFLICT ("id") DO UPDATE SET "marker" = EXCLUDED."marker"',
      probeMarker,
      'roundtrip',
    );

    // An old dump beyond the 1-day retention window must be pruned.
    const oldDump = path.join(backupDir, 'catalyst-panel-20200101T000000Z.dump');
    writeFileSync(oldDump, 'old');
    const oldTime = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
    utimesSync(oldDump, oldTime, oldTime);

    const backupRes = spawnSync('bash', [backupScript], {
      cwd: backendRoot,
      env: {
        ...process.env,
        DATABASE_URL: baseUrl,
        PANEL_DB_BACKUP_DIR: backupDir,
        PANEL_DB_BACKUP_RETENTION_DAYS: '1',
      },
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(backupRes.status, backupRes.stderr).toBe(0);
    const dumpPath = backupRes.stdout.trim().split('\n').pop()!;
    expect(existsSync(dumpPath)).toBe(true);
    expect(dumpPath.startsWith(backupDir)).toBe(true);

    // SHA-256 sidecar matches the archive.
    const sidecar = readFileSync(`${dumpPath}.sha256`, 'utf8').trim().split(/\s+/)[0];
    const actual = createHash('sha256').update(readFileSync(dumpPath)).digest('hex');
    expect(sidecar).toBe(actual);

    // Retention pruned the old archive.
    expect(existsSync(oldDump)).toBe(false);
    expect(readdirSync(backupDir).some((f) => f.endsWith('.dump'))).toBe(true);

    // Restore into a fresh scratch database and find the marker row.
    const admin = new Client({ connectionString: maintenanceUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${scratchDb}"`);
    scratchCreated = true;
    await admin.end();

    const restoreRes = spawnSync(
      'bash',
      [restoreScript, '--file', dumpPath, '--target-url', urlWithDatabase(baseUrl, scratchDb)],
      { cwd: backendRoot, env: process.env, encoding: 'utf8', timeout: 120_000 },
    );
    expect(restoreRes.status, `${restoreRes.stdout}\n${restoreRes.stderr}`).toBe(0);

    const restored = new Client({ connectionString: urlWithDatabase(baseUrl, scratchDb) });
    await restored.connect();
    try {
      const row = await restored.query(
        'SELECT "marker" FROM "PanelBackupProbe" WHERE "id" = $1',
        [probeMarker],
      );
      expect(row.rows[0]?.marker).toBe('roundtrip');
    } finally {
      await restored.end();
    }

    // Restore refuses a tampered archive via the checksum sidecar.
    writeFileSync(dumpPath, 'tampered');
    const badRestore = spawnSync(
      'bash',
      [restoreScript, '--file', dumpPath, '--target-url', urlWithDatabase(baseUrl, scratchDb)],
      { cwd: backendRoot, env: process.env, encoding: 'utf8', timeout: 60_000 },
    );
    expect(badRestore.status).not.toBe(0);
  }, 180_000);
});
