import { Prisma } from '../generated/prisma/client.js';

/** Whitelisted pruning targets: table name → timestamp column. */
export type RetentionTable =
	| "ServerStat"
	| "ServerLog"
	| "AuditLog"
	| "SystemError"
	| "ServerMetrics"
	| "NodeMetrics";

const TABLE_COLUMNS: Record<RetentionTable, string> = {
	ServerStat: "createdAt",
	ServerLog: "timestamp",
	AuditLog: "timestamp",
	SystemError: "createdAt",
	ServerMetrics: "timestamp",
	NodeMetrics: "timestamp",
};

/**
 * Delete rows older than `cutoff` in bounded batches with one SQL round trip
 * per batch (ctid subquery, no select-ids-then-deleteMany). Holds no long
 * locks and yields between batches.
 */
export async function pruneTableBatches(
	prisma: { $executeRaw: (query: Prisma.Sql) => Promise<number> },
	table: RetentionTable,
	cutoff: Date,
	batchSize: number,
	yieldMs = 50,
): Promise<number> {
	const column = Prisma.raw(`"${TABLE_COLUMNS[table]}"`);
	const tableSql = Prisma.raw(`"${table}"`);
	let totalDeleted = 0;
	for (;;) {
		const deleted = await prisma.$executeRaw(Prisma.sql`
			DELETE FROM ${tableSql}
			WHERE ctid IN (
				SELECT ctid FROM ${tableSql}
				WHERE ${column} < ${cutoff}
				ORDER BY ${column} ASC, "id" ASC
				LIMIT ${batchSize}
			)
		`);
		totalDeleted += deleted;
		if (deleted < batchSize) break;
		if (yieldMs > 0) await new Promise((r) => setTimeout(r, yieldMs));
	}
	return totalDeleted;
}
