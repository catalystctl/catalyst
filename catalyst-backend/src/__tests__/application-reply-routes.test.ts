import { describe, it, expect, vi, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyCompress from "@fastify/compress";
import fastifyRateLimit from "@fastify/rate-limit";
import { gunzipSync } from "node:zlib";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const getModManagerSettings = vi.fn();

vi.mock("../services/mailer.js", () => ({
	getModManagerSettings: (...args: unknown[]) => getModManagerSettings(...args),
}));

vi.mock("../auth.js", () => ({
	auth: {
		api: {
			getSession: vi.fn(async () => null),
		},
	},
}));

import { providerKeyRoutes } from "../routes/provider-keys.js";
import { pluginRoutes } from "../routes/plugins.js";
import { nestRoutes } from "../routes/nests.js";
import { createAuthenticate } from "../middleware/authenticate.js";

function decode(res: { headers: Record<string, unknown>; rawPayload: Buffer }): string {
	expect(res.headers["content-encoding"]).toBe("gzip");
	return gunzipSync(res.rawPayload).toString("utf8");
}

async function buildApp(permissions: string[] = ["*"]): Promise<FastifyInstance> {
	const app = Fastify({ logger: false });
	await app.register(fastifyCompress, {
		global: true,
		encodings: ["gzip"],
		threshold: 1,
		syncThreshold: 0,
	} as never);
	// Mirror the real server (server.ts) so routes that run an authorization
	// preHandler are rate-limited here too. `global: false` keeps every existing
	// assertion unchanged: only routes that opt in via `config.rateLimit` count.
	await app.register(fastifyRateLimit, {
		global: false,
		max: 1000,
		timeWindow: "1 minute",
	});
	app.decorate("authenticate", async (request) => {
		(request as { user?: unknown }).user = {
			userId: "user-1",
			permissions,
		};
	});
	return app;
}

describe("application routes without the reply.send guard", () => {
	let app: FastifyInstance | undefined;
	let tempDir: string | undefined;

	afterEach(async () => {
		await app?.close();
		app = undefined;
		if (tempDir) {
			rmSync(tempDir, { recursive: true, force: true });
			tempDir = undefined;
		}
	});

	it("preserves compressed JSON from a route that used to call reply.send without returning", async () => {
		getModManagerSettings.mockResolvedValue({
			modrinthApiKey: "configured",
			curseforgeApiKey: null,
		});
		app = await buildApp();
		await app.register(providerKeyRoutes, { prefix: "/api/providers" });

		const res = await app.inject({
			method: "GET",
			url: "/api/providers/status",
			headers: { "accept-encoding": "gzip" },
		});

		expect(res.statusCode).toBe(200);
		expect(JSON.parse(decode(res))).toEqual({
			success: true,
			data: { modrinth: true, curseforge: false },
		});
	});

	it("preserves a compressed authentication-hook error", async () => {
		app = await buildApp();
		app.addHook(
			"preHandler",
			createAuthenticate({
				logger: { warn: vi.fn(), error: vi.fn() },
			}),
		);
		app.get("/protected", async () => ({ ok: true }));

		const res = await app.inject({
			method: "GET",
			url: "/protected",
			headers: { "accept-encoding": "gzip" },
		});

		expect(res.statusCode).toBe(401);
		expect(JSON.parse(decode(res))).toEqual({ error: "Unauthorized" });
	});

	it("preserves a compressed error emitted by a delegated route helper", async () => {
		app = await buildApp([]);
		await app.register(nestRoutes, { prefix: "/api/nests" });

		const res = await app.inject({
			method: "GET",
			url: "/api/nests",
			headers: { "accept-encoding": "gzip" },
		});

		expect(res.statusCode).toBe(403);
		expect(JSON.parse(decode(res))).toMatchObject({
			error: "Insufficient permissions",
			code: "PERMISSION_DENIED",
		});
	});

	it("preserves a compressed error from a helper that sends directly", async () => {
		tempDir = mkdtempSync(path.join(tmpdir(), "catalyst-386-"));
		const pluginLoader = {
			getPluginsDir: () => tempDir,
			getRegistry: () => ({ get: vi.fn(), getAll: () => [] }),
			discoverSingle: vi.fn(),
		};
		app = await buildApp([]);
		await app.register((instance) =>
			pluginRoutes(instance, pluginLoader as never, {} as never),
		);

		const res = await app.inject({
			method: "GET",
			url: "/api/plugins/marketplace",
			headers: { "accept-encoding": "gzip" },
		});

		expect(res.statusCode).toBe(403);
		expect(JSON.parse(decode(res))).toMatchObject({
			success: false,
			error: "Admin access required",
			code: "PERMISSION_DENIED",
		});
	});

	it("preserves a returned file stream", async () => {
		tempDir = mkdtempSync(path.join(tmpdir(), "catalyst-386-"));
		const frontendDir = path.join(tempDir, "test-plugin", "frontend");
		mkdirSync(frontendDir, { recursive: true });
		const contents = "console.log('catalyst');\n".repeat(200);
		writeFileSync(path.join(frontendDir, "app.mjs"), contents);

		const pluginLoader = {
			getPluginsDir: () => tempDir,
			getRegistry: () => ({
				get: () => ({ status: "enabled", manifest: { frontend: true } }),
				getAll: () => [],
			}),
			discoverSingle: vi.fn(),
		};

		app = await buildApp();
		await app.register((instance) =>
			pluginRoutes(instance, pluginLoader as never, {} as never),
		);

		const res = await app.inject({
			method: "GET",
			url: "/plugins-assets/test-plugin/app.mjs",
			headers: { "accept-encoding": "gzip" },
		});

		expect(res.statusCode).toBe(200);
		expect(decode(res)).toBe(contents);
	});
});