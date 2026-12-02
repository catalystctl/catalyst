/**
 * Regression coverage for issue #386 (and the original #317 symptom).
 *
 * Fastify's async handler adapter calls `reply.send(undefined)` when a handler
 * resolves to `undefined`. For compressed/streamed payloads that redundant send
 * used to replace the body with an empty 200 response. The panel no longer
 * installs a per-request `reply.send` override; every route must instead return
 * the payload, return `reply.send(...)`, or return `reply` after sending.
 *
 * These tests run without the old guard and exercise the return styles used by
 * the application, including delegated helpers and intentional empty replies.
 */
import { describe, it, expect } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyCompress from "@fastify/compress";
import { gunzipSync } from "node:zlib";
import { Readable } from "node:stream";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const BODY_CHARS = 8000;

function payload() {
	return { data: "x".repeat(BODY_CHARS) };
}

function decode(res: { headers: Record<string, unknown>; rawPayload: Buffer }): string {
	expect(res.headers["content-encoding"]).toBe("gzip");
	return gunzipSync(res.rawPayload).toString("utf8");
}

async function buildApp(): Promise<FastifyInstance> {
	const app = Fastify({ logger: false });
	// threshold=1 compresses everything; syncThreshold=0 forces the streaming
	// path that reproduced #317 (the synchronous path always worked).
	await app.register(fastifyCompress, {
		global: true,
		encodings: ["gzip"],
		threshold: 1,
		syncThreshold: 0,
	} as never);

	app.get("/return-payload", async () => payload());
	app.get("/return-send", async (_request, reply) => reply.send(payload()));
	app.get("/send-return-reply", async (_request, reply) => {
		reply.send(payload());
		return reply;
	});
	app.get("/delegated-return", async (_request, reply) => {
		const send = async () => reply.send(payload());
		return send();
	});
	app.get("/delegated-sentinel", async (_request, reply) => {
		const send = async () => {
			reply.send(payload());
			return null;
		};
		const result = await send();
		if (result === null) return reply;
		return result;
	});
	app.get("/stream", async (_request, reply) => {
		reply.type("text/plain");
		return reply.send(Readable.from(["x".repeat(BODY_CHARS)]));
	});
	app.get("/error", async () => {
		throw new Error("boom");
	});
	app.get("/empty", async (_request, reply) => reply.code(204).send());
	app.setErrorHandler(async (error, _request, reply) => {
		const message = error instanceof Error ? error.message : String(error);
		return reply.status(500).send({ error: message, ...payload() });
	});

	await app.ready();
	return app;
}

describe("per-request reply.send override removal", () => {
	it("does not ship the old guard", () => {
		const server = readFileSync(
			fileURLToPath(new URL("../server.ts", import.meta.url)),
			"utf8",
		);
		expect(server).not.toContain("guardDuplicateUndefinedSend");
		expect(server).not.toMatch(/reply\.send\s*=/);
		expect(
			existsSync(
				fileURLToPath(new URL("../lib/reply-send-guard.ts", import.meta.url)),
			),
		).toBe(false);
	});
});

describe("guard-free async handler reply contract", () => {
	it.each([
		"/return-payload",
		"/return-send",
		"/send-return-reply",
		"/delegated-return",
		"/delegated-sentinel",
	])("preserves compressed JSON for %s", async (url) => {
		const app = await buildApp();
		try {
			const res = await app.inject({
				method: "GET",
				url,
				headers: { "accept-encoding": "gzip" },
			});
			expect(res.statusCode).toBe(200);
			expect(JSON.parse(decode(res)).data).toHaveLength(BODY_CHARS);
		} finally {
			await app.close();
		}
	});

	it("preserves a returned stream", async () => {
		const app = await buildApp();
		try {
			const res = await app.inject({
				method: "GET",
				url: "/stream",
				headers: { "accept-encoding": "gzip" },
			});
			expect(res.statusCode).toBe(200);
			expect(decode(res)).toHaveLength(BODY_CHARS);
		} finally {
			await app.close();
		}
	});

	it("preserves a compressed error response", async () => {
		const app = await buildApp();
		try {
			const res = await app.inject({
				method: "GET",
				url: "/error",
				headers: { "accept-encoding": "gzip" },
			});
			expect(res.statusCode).toBe(500);
			const body = JSON.parse(decode(res));
			expect(body.error).toBe("boom");
			expect(body.data).toHaveLength(BODY_CHARS);
		} finally {
			await app.close();
		}
	});

	it("keeps an intentional 204 empty", async () => {
		const app = await buildApp();
		try {
			const res = await app.inject({
				method: "GET",
				url: "/empty",
				headers: { "accept-encoding": "gzip" },
			});
			expect(res.statusCode).toBe(204);
			expect(res.rawPayload.length).toBe(0);
		} finally {
			await app.close();
		}
	});
});