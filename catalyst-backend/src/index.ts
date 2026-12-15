/**
 * Process entrypoint — applies stored environment overrides, then boots the
 * server.
 *
 * Environment values managed in Admin > Environment live in the database, but
 * the application modules read `process.env` while they are being imported.
 * This file loads `.env`, applies the overrides, and only then imports the
 * server (`./server.ts`), so a value saved in the panel is in effect on boot.
 *
 * This is the historical entrypoint (`dist/index.js`), so every way of starting
 * the backend — the Docker image, `pnpm start`, a custom compose `command:`, or
 * a script — goes through the override step. `src/start.ts` is a thin alias for
 * backwards compatibility.
 */
import "dotenv/config";

import cluster from "node:cluster";
import { initializeEnvOverrides } from "./services/env-settings.js";

await initializeEnvOverrides();

// In cluster mode the primary only supervises workers: avoid importing the
// server module (and constructing Fastify/Prisma/Redis connections) there.
if (Number(process.env.WORKERS || 0) > 0 && cluster.isPrimary) {
	const { bootstrapClusterPrimary } = await import("./cluster.js");
	bootstrapClusterPrimary();
} else {
	// OpenTelemetry is off by default; start it before the server (and its
	// instrumented Fastify/pg/http modules) is imported.
	const { startTracing } = await import("./lib/tracing.js");
	await startTracing();
	await import("./server.js");
}
