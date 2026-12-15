import { Registry, Counter, Histogram, Gauge } from "@prometheus-io/client";
import type { FastifyInstance } from "fastify";
import crypto from "crypto";
import { pool } from "../db.js";

export class MetricsExporter {
	readonly registry: Registry;
	private readonly httpRequestDuration: Histogram<string>;
	private readonly httpRequestTotal: Counter<string>;
	private readonly wsConnectionsActive: Gauge<string>;
	private readonly dbConnectionPoolSize: Gauge<string>;

	constructor() {
		this.registry = new Registry();

		this.httpRequestDuration = new Histogram({
			name: "http_request_duration_seconds",
			help: "HTTP request duration in seconds",
			labelNames: ["method", "route", "status_code"],
			buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
			registers: [this.registry],
		});

		this.httpRequestTotal = new Counter({
			name: "http_requests_total",
			help: "Total HTTP requests",
			labelNames: ["method", "route", "status_code"],
			registers: [this.registry],
		});

		this.wsConnectionsActive = new Gauge({
			name: "websocket_connections_active",
			help: "Number of active WebSocket connections",
			registers: [this.registry],
		});

		this.dbConnectionPoolSize = new Gauge({
			name: "db_connection_pool_size",
			help: "Database connection pool size by state",
			labelNames: ["state"],
			registers: [this.registry],
		});
	}

	recordHttpRequest(method: string, route: string, statusCode: number, durationSeconds: number): void {
		const labels = {
			method,
			route: this.normalizeRoute(route),
			status_code: String(statusCode),
		};
		this.httpRequestDuration.observe(labels, durationSeconds);
		this.httpRequestTotal.inc(labels);
	}

	setActiveWebSocketConnections(count: number): void {
		this.wsConnectionsActive.set(count);
	}

	setDbConnectionPoolSize(idle: number, active: number): void {
		this.dbConnectionPoolSize.set({ state: "idle" }, idle);
		this.dbConnectionPoolSize.set({ state: "active" }, active);
	}

	// Also normalized here so unmatched routes (404s) do not mint labels for
	// every CUID / nanoid / numeric id segment.
	private normalizeRoute(url: string): string {
		// Strip query params and normalize IDs to reduce cardinality
		const path = url.split("?")[0];
		return path
			.replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "/:id")
			.replace(/\/\d+/g, "/:id")
			.replace(/\/[a-z0-9]{20,}(?=\/|$)/gi, "/:id");
	}

	async getMetrics(): Promise<string> {
		return this.registry.metrics();
	}
}

let metricsExporter: MetricsExporter | undefined;

export function initializeMetrics(): MetricsExporter {
	if (!metricsExporter) {
		metricsExporter = new MetricsExporter();
	}
	return metricsExporter;
}

export function getMetrics(): MetricsExporter | undefined {
	return metricsExporter;
}

/** Constant-time token comparison (hash both so length never leaks). */
export function metricsTokenMatches(provided: string, expected: string): boolean {
	const a = crypto.createHash("sha256").update(provided, "utf8").digest();
	const b = crypto.createHash("sha256").update(expected, "utf8").digest();
	return crypto.timingSafeEqual(a, b);
}

/** Read the scrape token from `X-Metrics-Token` or `Authorization: Bearer`. */
export function extractMetricsToken(
	headers: Record<string, string | string[] | undefined>,
): string | null {
	const direct = headers["x-metrics-token"];
	const directValue = Array.isArray(direct) ? direct[0] : direct;
	if (typeof directValue === "string" && directValue.trim()) return directValue.trim();
	const authorization = headers["authorization"];
	const authValue = Array.isArray(authorization) ? authorization[0] : authorization;
	if (typeof authValue === "string") {
		const match = /^Bearer\s+(.+)$/i.exec(authValue.trim());
		if (match) return match[1].trim();
	}
	return null;
}

export interface MetricsAuthResult {
	ok: boolean;
	status?: 401 | 503;
	reason?: string;
}

/**
 * Gate /metrics behind METRICS_TOKEN (audit O3). Fail closed: when no token is
 * configured the endpoint is disabled, and the token is only accepted from a
 * header (never a query string, which ends up in proxy/access logs).
 */
export function isMetricsAuthorized(
	headers: Record<string, string | string[] | undefined>,
	expectedToken: string | undefined = process.env.METRICS_TOKEN,
): MetricsAuthResult {
	const expected = (expectedToken ?? "").trim();
	if (!expected) {
		return {
			ok: false,
			status: 503,
			reason: "Metrics endpoint disabled: set METRICS_TOKEN to enable scraping",
		};
	}
	const provided = extractMetricsToken(headers);
	if (!provided || !metricsTokenMatches(provided, expected)) {
		return { ok: false, status: 401, reason: "Unauthorized" };
	}
	return { ok: true };
}

export function registerMetricsEndpoint(app: FastifyInstance): void {
	app.get("/metrics", { logLevel: "warn" }, async (request, reply) => {
		const auth = isMetricsAuthorized(request.headers);
		if (!auth.ok) {
			if (auth.status === 401) {
				reply.header("WWW-Authenticate", 'Bearer realm="metrics"');
			}
			return reply.status(auth.status ?? 401).send({ error: auth.reason });
		}
		const exporter = getMetrics();
		if (!exporter) {
			return reply.status(503).send({ error: "Metrics not initialized" });
		}
		try {
			const idle = Math.max(0, pool.idleCount ?? 0);
			const active = Math.max(0, (pool.totalCount ?? 0) - idle);
			exporter.setDbConnectionPoolSize(idle, active);
		} catch {
			/* pool stats are best-effort */
		}
		const metrics = await exporter.getMetrics();
		return reply.type("text/plain; version=0.0.4; charset=utf-8").send(metrics);
	});
}
