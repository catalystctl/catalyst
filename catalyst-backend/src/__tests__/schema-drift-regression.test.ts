import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

/**
 * Regression for audit finding 4: committed migrations must produce exactly
 * the schema declared in schema.prisma. Before the fix, three indexes created
 * by 20261009102524_add_performance_indexes and the EnvSetting.updatedAt
 * column default existed in migrations/DB but not in schema.prisma, so the
 * next `prisma migrate dev` proposed dropping them.
 *
 * The check diffs the committed migrations against schema.prisma (the exact
 * command CI runs as `pnpm run db:drift-check`). Exit code 0 = no drift,
 * 2 = drift found. Prisma replays migrations into the shadow database derived
 * from DATABASE_URL (or SHADOW_DATABASE_URL when set).
 */
function resolvePrismaCli(): string {
  const require = createRequire(import.meta.url);
  const pkgPath = require.resolve('prisma/package.json');
  const pkg = require(pkgPath) as { bin?: { prisma?: string } | string };
  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.prisma;
  if (!bin) throw new Error('Could not resolve prisma CLI entry point');
  return path.resolve(path.dirname(pkgPath), bin);
}

describe('schema / migration contract', () => {
  it('schema.prisma matches the database produced by committed migrations', () => {
    const prismaCli = resolvePrismaCli();
    const result = spawnSync(
      process.execPath,
      [
        prismaCli,
        'migrate',
        'diff',
        '--from-migrations',
        'prisma/migrations',
        '--to-schema',
        'prisma/schema.prisma',
        '--config',
        'prisma/prisma.config.ts',
        '--exit-code',
      ],
      {
        cwd: path.resolve(import.meta.dirname, '..', '..'),
        env: process.env,
        encoding: 'utf8',
        timeout: 60_000,
      },
    );

    expect(
      result.status,
      `prisma migrate diff reported drift between the migrated database and schema.prisma:\n${result.stdout}\n${result.stderr}`,
    ).toBe(0);
  }, 60_000);
});
