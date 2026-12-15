#!/usr/bin/env node
/**
 * Ensure the shadow database Prisma needs for `migrate diff --from-migrations`
 * exists. Mirrors the sibling-name derivation in prisma.config.ts so callers
 * only have to provide DATABASE_URL.
 */
import { Client } from 'pg';

const baseUrl = process.env.DATABASE_URL;
if (!baseUrl) {
  console.error('ensure-shadow-db: DATABASE_URL is required');
  process.exit(1);
}

const url = new URL(baseUrl);
const shadow = process.env.SHADOW_DATABASE_URL ?? (() => {
  const next = new URL(baseUrl);
  const db = next.pathname.replace(/^\//, '');
  next.pathname = `/${db}_shadow`;
  return next.toString();
})();
const shadowName = new URL(shadow).pathname.slice(1).replace(/[^A-Za-z0-9_]/g, '_');

const client = new Client({ connectionString: baseUrl });
await client.connect();
try {
  const existing = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [shadowName]);
  if (existing.rowCount === 0) {
    await client.query(`CREATE DATABASE "${shadowName}"`);
    console.log(`ensure-shadow-db: created ${shadowName}`);
  } else {
    console.log(`ensure-shadow-db: ${shadowName} already exists`);
  }
} finally {
  await client.end();
}
