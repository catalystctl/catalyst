/**
 * Liveness and readiness probes (audit finding O4).
 *
 * - liveness: process is up and not shutting down (no I/O).
 * - readiness: database reachable AND every committed Prisma migration is
 *   applied with no unfinished/failed migration row. Redis is optional and
 *   reported, never a readiness failure (the panel runs in degraded mode
 *   without it).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyReply, FastifyRequest } from "fastify";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** `prisma/migrations` relative to this module (src/lib or dist/lib). */
export const DEFAULT_MIGRATIONS_DIR = path.resolve(HERE, "../../prisma/migrations");

export interface MigrationRow {
	migration_name: string;
	finished_at: string | Date | null;
	rolled_back_at: string | Date | null;
}

export interface ReadinessChecks {
	database: "ok" | "error";
	migrations: "ok" | "failed" | "pending" | "error";
}

export interface ReadinessReport {
	ready: boolean;
	checks: ReadinessChecks;
	pendingMigrations?: string[];
	failedMigrations?: string[];
	error?: string;
}

export interface ReadinessClient {
	$queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>;
}

/** Migration directory names committed in the image (must contain migration.sql). */
export function listCommittedMigrations(dir: string = DEFAULT_MIGRATIONS_DIR): string[] {
	try {
		return fs
			.readdirSync(dir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && fs.existsSync(path.join(dir, entry.name, "migration.sql")))
			.map((entry) => entry.name)
			.sort();
	} catch {
		// No migrations directory in this layout: do not fail readiness on it.
		return [];
	}
}

function isMissingMigrationsTable(error: unknown): boolean {
	const code = (error as { code?: string } | null)?.code;
	if (code === "42P01") return true;
	const message = error instanceof Error ? error.message : String(error ?? "");
	return /_prisma_migrations.*(does not exist|not found)|relation .*_prisma_migrations.*does not exist/i.test(
		message,
	);
}

export async function evaluateReadiness(
	client: ReadinessClient,
	migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
): Promise<ReadinessReport> {
	let rows: MigrationRow[];
	try {
		rows = await client.$queryRaw<MigrationRow[]>`
			SELECT migration_name, finished_at, rolled_back_at FROM "_prisma_migrations"
		`;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error ?? "");
		if (isMissingMigrationsTable(error)) {
			// Database is reachable but no migration has ever been applied.
			return {
				ready: false,
				checks: { database: "ok", migrations: "pending" },
				error: "_prisma_migrations table missing",
			};
		}
		return {
			ready: false,
			checks: { database: "error", migrations: "error" },
			error: message.slice(0, 200),
		};
	}

	const list = Array.isArray(rows) ? rows : [];
	const failedMigrations = list
		.filter((row) => row.finished_at === null || row.finished_at === undefined)
		.filter((row) => row.rolled_back_at === null || row.rolled_back_at === undefined)
		.map((row) => row.migration_name);
	const applied = new Set(
		list
			.filter((row) => row.finished_at !== null && row.finished_at !== undefined)
			.filter((row) => row.rolled_back_at === null || row.rolled_back_at === undefined)
			.map((row) => row.migration_name),
	);
	const committed = listCommittedMigrations(migrationsDir);
	const pendingMigrations = committed.filter((name) => !applied.has(name));

	if (failedMigrations.length > 0) {
		return {
			ready: false,
			checks: { database: "ok", migrations: "failed" },
			failedMigrations,
			pendingMigrations,
		};
	}
	if (pendingMigrations.length > 0) {
		return {
			ready: false,
			checks: { database: "ok", migrations: "pending" },
			pendingMigrations,
		};
	}
	return { ready: true, checks: { database: "ok", migrations: "ok" } };
}

export interface ProbeHandlersDeps {
	checkReadiness: () => Promise<ReadinessReport>;
	redisStatus: () => string;
	version: () => string;
	isShuttingDown: () => boolean;
	/** Cache a healthy readiness result for this many ms (0 disables). */
	cacheTtlMs?: number;
	onDatabaseError?: (report: ReadinessReport) => void;
	now?: () => number;
}

export interface ProbeHandlers {
	liveness: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
	readiness: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
}

/** Build the /livez and /readyz handlers; shared by the server and tests. */
export function createProbeHandlers(deps: ProbeHandlersDeps): ProbeHandlers {
	const cacheTtlMs = Math.max(0, deps.cacheTtlMs ?? 0);
	const now = deps.now ?? Date.now;
	let healthyUntil = 0;

	return {
		liveness: async (_request, reply) => {
			if (deps.isShuttingDown()) {
				return reply.status(503).send({ status: "shutting_down" });
			}
			return { status: "ok" };
		},
		readiness: async (_request, reply) => {
			const redis = deps.redisStatus();
			if (cacheTtlMs > 0 && now() < healthyUntil) {
				return {
					status: "ok",
					redis,
					version: deps.version(),
					checks: { database: "ok", migrations: "ok" },
				};
			}
			const report = await deps.checkReadiness();
			if (!report.ready) {
				if (report.checks.database === "error") deps.onDatabaseError?.(report);
				return reply.status(503).send({
					status: "unhealthy",
					checks: report.checks,
				});
			}
			// Failures are never cached, so an outage is reported on the next probe.
			healthyUntil = now() + cacheTtlMs;
			return {
				status: "ok",
				redis,
				version: deps.version(),
				checks: report.checks,
			};
		},
	};
}
