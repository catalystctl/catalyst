import { describe, it, expect } from "vitest";
import { MetricsExporter } from "../services/metrics-exporter.js";
import { resolveMetricsRoute } from "../lib/metrics-route.js";

describe("F1 Prometheus route label cardinality", () => {
	it("uses the matched Fastify route pattern instead of the raw URL", () => {
		const route = resolveMetricsRoute({
			routeOptions: { url: "/api/servers/:serverId" },
			url: "/api/servers/clyzzzzzzzzzzzzzzzzzzzzz?x=1",
		});
		expect(route).toBe("/api/servers/:serverId");
	});

	it("falls back to the raw URL only when no route matched (404)", () => {
		expect(resolveMetricsRoute({ url: "/api/unknown/path" })).toBe("/api/unknown/path");
	});

	it("normalises CUIDs in the fallback path so unmatched routes stay bounded", async () => {
		const exporter = new MetricsExporter();
		exporter.recordHttpRequest("GET", "/api/servers/clyzzzzzzzzzzzzzzzzzzzzz", 404, 0.01);
		exporter.recordHttpRequest("GET", "/api/servers/clyaaaaaaaaaaaaaaaaaaaaa", 404, 0.01);
		const output = await exporter.getMetrics();
		expect(output).toContain('route="/api/servers/:id"');
		expect(output).not.toContain("clyzzzz");
		expect(output).not.toContain("clyaaaa");
	});
});
