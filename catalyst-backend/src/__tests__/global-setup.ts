/**
 * Vitest global setup: build a fresh template database from the committed
 * migrations before any worker starts, and drop the template plus every
 * per-worker copy afterwards. Each test worker clones the template into its
 * own database (see test-setup.ts), so suites never share rows and a crashed
 * run cannot poison the next one.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';

const backendRoot = path.resolve(__dirname, '../..');
const prismaBin = path.resolve(backendRoot, '../node_modules/.bin/prisma');

function requireBaseUrl(): URL {
  const raw = process.env.DATABASE_URL;
  if (!raw) {
    throw new Error(
      'Tests need DATABASE_URL (for example postgresql://catalyst:catalyst_dev@localhost:5432/catalyst_wt_tests)',
    );
  }
  const url = new URL(raw);
  // If a previous shell/test left a worker-suffixed URL, strip it.
  const name = url.pathname.slice(1);
  const match = /^(.*)_w\d+$/.exec(name);
  if (match) url.pathname = `/${match[1]}`;
  return url;
}

function urlWithDatabase(url: URL, dbName: string): string {
  const next = new URL(url.toString());
  next.pathname = `/${dbName}`;
  return next.toString();
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export async function setup(): Promise<void> {
  const baseUrl = requireBaseUrl();
  const baseDb = baseUrl.pathname.slice(1);
  const templateDb = `${baseDb}_template`;

  const admin = new Client({ connectionString: baseUrl.toString() });
  await admin.connect();
  try {
    // Recover from a crashed previous run: drop stale template + worker DBs.
    const stale = await admin.query<{ datname: string }>(
      'SELECT datname FROM pg_database WHERE datname = $1 OR datname LIKE $2 OR datname LIKE $3',
      [templateDb, `${baseDb}_w%`, `${baseDb}_%_migtest_%`],
    );
    for (const row of stale.rows) {
      await admin.query(`DROP DATABASE IF EXISTS ${quoteIdent(row.datname)} WITH (FORCE)`);
    }
    await admin.query(`CREATE DATABASE ${quoteIdent(templateDb)}`);
  } finally {
    await admin.end();
  }

  const templateUrl = urlWithDatabase(baseUrl, templateDb);
  const bin = existsSync(prismaBin) ? prismaBin : 'pnpm';
  const args = existsSync(prismaBin)
    ? ['migrate', 'deploy', '--config', 'prisma/prisma.config.ts']
    : ['exec', 'prisma', 'migrate', 'deploy', '--config', 'prisma/prisma.config.ts'];
  execFileSync(bin, args, {
    cwd: backendRoot,
    env: { ...process.env, DATABASE_URL: templateUrl },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export async function teardown(): Promise<void> {
  const baseUrl = requireBaseUrl();
  const baseDb = baseUrl.pathname.slice(1);
  const admin = new Client({ connectionString: baseUrl.toString() });
  await admin.connect();
  try {
    const stale = await admin.query<{ datname: string }>(
      'SELECT datname FROM pg_database WHERE datname = $1 OR datname LIKE $2 OR datname LIKE $3',
      [`${baseDb}_template`, `${baseDb}_w%`, `${baseDb}_%_migtest_%`],
    );
    for (const row of stale.rows) {
      await admin.query(`DROP DATABASE IF EXISTS ${quoteIdent(row.datname)} WITH (FORCE)`);
    }
  } finally {
    await admin.end();
  }
}
