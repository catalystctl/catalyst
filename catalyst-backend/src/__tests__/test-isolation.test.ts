/**
 * Regression: every Vitest worker must run against its own database, cloned
 * from a template that was migrated from the committed migrations. Before
 * per-worker databases, all suites shared the developer's dev database
 * (current_database() equaled the configured database and fixed-name fixtures
 * collided between runs).
 */
import 'dotenv/config';
import { describe, expect, it } from 'vitest';
import { prisma } from '../db.js';

describe('test database isolation', () => {
  it('runs in a per-worker database cloned from the migrated template', async () => {
    const rows = await prisma.$queryRawUnsafe<Array<{ db: string }>>(
      'SELECT current_database() AS db',
    );
    const currentDb = rows[0]?.db ?? '';
    const envDb = decodeURIComponent(new URL(process.env.DATABASE_URL!).pathname.slice(1));
    expect(currentDb).toBe(envDb);
    expect(currentDb).toMatch(/_w\d+$/);

    const applied = await prisma.$queryRawUnsafe<Array<{ count: number }>>(
      'SELECT count(*)::int AS count FROM _prisma_migrations WHERE finished_at IS NOT NULL',
    );
    expect(applied[0]?.count ?? 0).toBeGreaterThan(20);
  });
});
