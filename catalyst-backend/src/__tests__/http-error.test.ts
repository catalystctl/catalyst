import { describe, it, expect } from "vitest";
import Fastify from "fastify";
import { mapHttpError, registerProblemDetailsHook, apiError } from "../lib/http-error.js";
import { CatalystError, ErrorCodes } from "../shared-types.js";

describe("mapHttpError", () => {
	it("maps Prisma P2002 unique-constraint errors to 409 CONFLICT", () => {
		const err = {
			name: "PrismaClientKnownRequestError",
			code: "P2002",
			message: "Unique constraint failed on the fields: (`email`)",
		};
		expect(mapHttpError(err)).toEqual({
			status: 409,
			message: "Resource already exists",
			code: "CONFLICT",
			prismaCode: "P2002",
		});
	});

	it("maps Prisma P2025 record-not-found to 404", () => {
		const err = {
			name: "PrismaClientKnownRequestError",
			code: "P2025",
			message: "Record to update not found.",
		};
		expect(mapHttpError(err)).toMatchObject({
			status: 404,
			message: "Resource not found",
			code: "NOT_FOUND",
			prismaCode: "P2025",
		});
	});

	it("maps Prisma P2003 foreign-key errors to 400", () => {
		const err = {
			name: "PrismaClientKnownRequestError",
			code: "P2003",
			message: "Foreign key constraint failed",
		};
		expect(mapHttpError(err)).toMatchObject({
			status: 400,
			code: "FOREIGN_KEY",
			prismaCode: "P2003",
		});
	});

	it("preserves CatalystError code and status", () => {
		const err = new CatalystError(ErrorCodes.PERMISSION_DENIED, "Nope", 403);
		expect(mapHttpError(err)).toEqual({
			status: 403,
			message: "Nope",
			code: ErrorCodes.PERMISSION_DENIED,
		});
	});

	it("hides 5xx internals behind Internal Server Error", () => {
		expect(mapHttpError(new Error("prisma pool exploded"))).toEqual({
			status: 500,
			message: "Internal Server Error",
			code: "INTERNAL_ERROR",
		});
	});

	it("maps Fastify validation errors to 400 VALIDATION_ERROR", () => {
		const err = Object.assign(new Error("body/name must be string"), {
			code: "FST_ERR_VALIDATION",
			statusCode: 400,
		});
		expect(mapHttpError(err)).toMatchObject({
			status: 400,
			code: "VALIDATION_ERROR",
			message: "body/name must be string",
		});
	});

	it("maps 429 to RATE_LIMITED", () => {
		const err = Object.assign(new Error("Too many requests, please try again later."), {
			statusCode: 429,
		});
		expect(mapHttpError(err)).toMatchObject({
			status: 429,
			code: "RATE_LIMITED",
		});
	});

	it("sanitizes long or multiline 4xx messages", () => {
		const err = Object.assign(new Error("x".repeat(250)), { statusCode: 400 });
		expect(mapHttpError(err)).toMatchObject({
			status: 400,
			message: "Bad Request",
			code: "BAD_REQUEST",
		});
	});
});

describe('problem-details normalization hook', () => {
  it('wraps hand-written legacy JSON errors as RFC 9457 while keeping code and extensions', async () => {
    const app = Fastify({ logger: false });
    registerProblemDetailsHook(app);
    app.get('/api/legacy-error', async (_request, reply) =>
      reply.code(423).send({
        error: 'Server is suspended',
        code: 'SERVER_SUSPENDED',
        suspendedAt: '2026-01-01T00:00:00.000Z',
        suspensionReason: 'billing',
      }),
    );
    app.get('/api/auth/custom-route', async (_request, reply) =>
      reply.code(401).send({ error: 'Custom auth error' }),
    );
    app.route({
      method: ['GET', 'POST'],
      url: '/api/auth/*',
      handler: async (_request, reply) => reply.code(401).send({ error: 'Better Auth shape', code: 'INVALID_EMAIL' }),
    });
    await app.ready();

    const res = await app.inject({ method: 'GET', url: '/api/legacy-error' });
    expect(res.statusCode).toBe(423);
    expect(String(res.headers['content-type'])).toContain('application/problem+json');
    expect(JSON.parse(res.body)).toMatchObject({
      type: 'https://catalyst.dev/problems/SERVER_SUSPENDED',
      title: 'Server is suspended',
      status: 423,
      detail: 'Server is suspended',
      code: 'SERVER_SUSPENDED',
      error: 'Server is suspended',
      suspendedAt: '2026-01-01T00:00:00.000Z',
      suspensionReason: 'billing',
    });

    const customAuth = await app.inject({ method: 'GET', url: '/api/auth/custom-route' });
    expect(customAuth.statusCode).toBe(401);
    expect(JSON.parse(customAuth.body)).toMatchObject({
      type: 'https://catalyst.dev/problems/UNAUTHORIZED',
      code: 'UNAUTHORIZED',
      error: 'Custom auth error',
    });

    // Better Auth's own catch-all keeps its native response shape.
    const betterAuth = await app.inject({ method: 'POST', url: '/api/auth/sign-in/email' });
    expect(betterAuth.statusCode).toBe(401);
    expect(JSON.parse(betterAuth.body)).toEqual({ error: 'Better Auth shape', code: 'INVALID_EMAIL' });
    await app.close();
  });

  it('derives a stable code when a legacy error carries none', async () => {
    const app = Fastify({ logger: false });
    registerProblemDetailsHook(app);
    app.get('/api/legacy-404', async (_request, reply) => reply.code(404).send({ error: 'Not found' }));
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/legacy-404' });
    expect(JSON.parse(res.body)).toMatchObject({
      type: 'https://catalyst.dev/problems/NOT_FOUND',
      code: 'NOT_FOUND',
      status: 404,
      error: 'Not found',
    });
    await app.close();
  });
});

describe('5xx message sanitization', () => {
  it('hides driver and stack details in 500 problem bodies', async () => {
    const app = Fastify({ logger: false });
    app.get('/api/internal', async (_request, reply) =>
      apiError(reply, 500, ErrorCodes.INTERNAL_ERROR, 'connect ECONNREFUSED 10.0.0.5:5432 at Pool.query (/app/dist/db.js:12:3)'),
    );
    app.get('/api/curated', async (_request, reply) =>
      apiError(reply, 500, ErrorCodes.GATEWAY_NOT_AVAILABLE, 'WebSocket gateway not available'),
    );
    await app.ready();

    const internal = await app.inject({ method: 'GET', url: '/api/internal' });
    expect(JSON.parse(internal.body)).toMatchObject({
      code: 'INTERNAL_ERROR',
      error: 'Internal Server Error',
      detail: 'Internal Server Error',
    });
    expect(internal.body).not.toContain('ECONNREFUSED');

    const curated = await app.inject({ method: 'GET', url: '/api/curated' });
    expect(JSON.parse(curated.body).error).toBe('WebSocket gateway not available');
    await app.close();
  });
});
