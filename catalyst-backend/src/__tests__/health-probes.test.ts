/**
 * Regression tests for the liveness/readiness split (audit finding O4).
 *
 * Before the fix a single /health ran only `SELECT 1` and returned 503 when
 * the DB was down, there was no /livez, and a failed/pending migration still
 * reported healthy.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Fastify from 'fastify';
import {
	createProbeHandlers,
	evaluateReadiness,
	listCommittedMigrations,
	type MigrationRow,
	type ReadinessReport,
} from '../lib/health.js';
import { isShuttingDown, markShuttingDown, resetShuttingDownForTests } from '../lib/lifecycle-state.js';

const tempDirs: string[] = [];

function makeMigrations(names: string[]): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalyst-migrations-'));
	for (const name of names) {
		const migrationDir = path.join(dir, name);
		fs.mkdirSync(migrationDir, { recursive: true });
		fs.writeFileSync(path.join(migrationDir, 'migration.sql'), 'SELECT 1;');
	}
	tempDirs.push(dir);
	return dir;
}

function clientReturning(rows: MigrationRow[] | Error) {
	return {
		$queryRaw: async () => {
			if (rows instanceof Error) throw rows;
			return rows;
		},
	} as never;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe('evaluateReadiness', () => {
	it('is ready when the database answers and every committed migration is applied', async () => {
		const dir = makeMigrations(['20260101000000_a', '20260102000000_b']);
		const rows: MigrationRow[] = [
			{ migration_name: '20260101000000_a', finished_at: new Date(), rolled_back_at: null },
			{ migration_name: '20260102000000_b', finished_at: new Date(), rolled_back_at: null },
		];
		const report = await evaluateReadiness(clientReturning(rows), dir);
		expect(report.ready).toBe(true);
		expect(report.checks).toEqual({ database: 'ok', migrations: 'ok' });
	});

	it('is not ready when a migration row is unfinished (failed migration)', async () => {
		const dir = makeMigrations(['20260101000000_a']);
		const rows: MigrationRow[] = [
			{ migration_name: '20260101000000_a', finished_at: null, rolled_back_at: null },
		];
		const report = await evaluateReadiness(clientReturning(rows), dir);
		expect(report.ready).toBe(false);
		expect(report.checks).toEqual({ database: 'ok', migrations: 'failed' });
		expect(report.failedMigrations).toEqual(['20260101000000_a']);
	});

	it('is not ready when a committed migration has no applied row (pending migration)', async () => {
		const dir = makeMigrations(['20260101000000_a', '20260102000000_b']);
		const rows: MigrationRow[] = [
			{ migration_name: '20260101000000_a', finished_at: new Date(), rolled_back_at: null },
		];
		const report = await evaluateReadiness(clientReturning(rows), dir);
		expect(report.ready).toBe(false);
		expect(report.checks).toEqual({ database: 'ok', migrations: 'pending' });
		expect(report.pendingMigrations).toEqual(['20260102000000_b']);
	});

	it('reports a database error when the query fails for a non-migration reason', async () => {
		const dir = makeMigrations(['20260101000000_a']);
		const report = await evaluateReadiness(
			clientReturning(new Error('connect ECONNREFUSED 127.0.0.1:5432')),
			dir,
		);
		expect(report.ready).toBe(false);
		expect(report.checks).toEqual({ database: 'error', migrations: 'error' });
	});

	it('reports missing migrations table as not ready while the database is reachable', async () => {
		const dir = makeMigrations(['20260101000000_a']);
		const missing = Object.assign(new Error('relation "_prisma_migrations" does not exist'), {
			code: '42P01',
		});
		const report = await evaluateReadiness(clientReturning(missing), dir);
		expect(report.ready).toBe(false);
		expect(report.checks).toEqual({ database: 'ok', migrations: 'pending' });
	});
});

describe('listCommittedMigrations', () => {
	it('returns sorted directories that contain migration.sql', () => {
		const dir = makeMigrations(['20260102000000_b', '20260101000000_a']);
		fs.mkdirSync(path.join(dir, 'not_a_migration'));
		expect(listCommittedMigrations(dir)).toEqual(['20260101000000_a', '20260102000000_b']);
	});

	it('returns an empty list when the directory is absent', () => {
		expect(listCommittedMigrations('/nonexistent/catalyst/migrations')).toEqual([]);
	});
});

describe('createProbeHandlers', () => {
	function buildApp(deps: Parameters<typeof createProbeHandlers>[0]) {
		const handlers = createProbeHandlers(deps);
		const app = Fastify({ logger: false });
		app.get('/livez', handlers.liveness);
		app.get('/readyz', handlers.readiness);
		app.get('/health', handlers.readiness);
		return app;
	}

	it('/livez answers 200 without touching the database, and 503 while shutting down', async () => {
		resetShuttingDownForTests();
		let readinessCalls = 0;
		const app = buildApp({
			checkReadiness: async () => {
				readinessCalls++;
				return { ready: true, checks: { database: 'ok', migrations: 'ok' } };
			},
			redisStatus: () => 'disabled',
			version: () => '9.9.9',
			isShuttingDown,
		});
		const ok = await app.inject({ method: 'GET', url: '/livez' });
		expect(ok.statusCode).toBe(200);
		expect(ok.json()).toEqual({ status: 'ok' });
		expect(readinessCalls).toBe(0);

		markShuttingDown();
		try {
			const draining = await app.inject({ method: 'GET', url: '/livez' });
			expect(draining.statusCode).toBe(503);
			expect(draining.json()).toEqual({ status: 'shutting_down' });
		} finally {
			resetShuttingDownForTests();
			await app.close();
		}
	});

	it('/readyz reports ok with checks and keeps Redis optional', async () => {
		const app = buildApp({
			checkReadiness: async () => ({ ready: true, checks: { database: 'ok', migrations: 'ok' } }),
			redisStatus: () => 'degraded',
			version: () => '1.2.3',
			isShuttingDown: () => false,
		});
		const res = await app.inject({ method: 'GET', url: '/readyz' });
		expect(res.statusCode).toBe(200);
		expect(res.json()).toEqual({
			status: 'ok',
			redis: 'degraded',
			checks: { database: 'ok', migrations: 'ok' },
			version: '1.2.3',
		});
		await app.close();
	});

	it('/readyz answers 503 when migrations are failed or pending', async () => {
		const app = buildApp({
			checkReadiness: async () => ({
				ready: false,
				checks: { database: 'ok', migrations: 'failed' },
				failedMigrations: ['20260101000000_a'],
			}),
			redisStatus: () => 'ready',
			version: () => '1.2.3',
			isShuttingDown: () => false,
		});
		const res = await app.inject({ method: 'GET', url: '/readyz' });
		expect(res.statusCode).toBe(503);
		expect(res.json()).toEqual({
			status: 'unhealthy',
			checks: { database: 'ok', migrations: 'failed' },
		});
		await app.close();
	});

	it('caches healthy results, never caches failures, and reports database errors', async () => {
		let calls = 0;
		let now = 1_000;
		const errors: ReadinessReport[] = [];
		let report: ReadinessReport = {
			ready: false,
			checks: { database: 'error', migrations: 'error' },
			error: 'db down',
		};
		const app = buildApp({
			checkReadiness: async () => {
				calls++;
				return report;
			},
			redisStatus: () => 'disabled',
			version: () => '1.2.3',
			isShuttingDown: () => false,
			cacheTtlMs: 2_000,
			now: () => now,
			onDatabaseError: (r) => errors.push(r),
		});

		const first = await app.inject({ method: 'GET', url: '/readyz' });
		expect(first.statusCode).toBe(503);
		expect(errors).toHaveLength(1);

		// Failure was not cached: next probe checks again.
		report = { ready: true, checks: { database: 'ok', migrations: 'ok' } };
		const second = await app.inject({ method: 'GET', url: '/readyz' });
		expect(second.statusCode).toBe(200);
		expect(calls).toBe(2);

		// Healthy result is cached inside the TTL.
		now += 1_000;
		const third = await app.inject({ method: 'GET', url: '/readyz' });
		expect(third.statusCode).toBe(200);
		expect(calls).toBe(2);

		// Cache expires.
		now += 1_500;
		await app.inject({ method: 'GET', url: '/readyz' });
		expect(calls).toBe(3);
		await app.close();
	});
});
