import { Prisma } from '../generated/prisma/client.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { CatalystError } from "../shared-types.js";
import { ErrorCodes, type ErrorCode } from "./error-codes/index.js";

export type MappedHttpError = {
	status: number;
	message: string;
	code: string;
	prismaCode?: string;
};

export interface ApiErrorExtras {
	/** Values for the localized message (thresholds, names, …). */
	params?: Record<string, unknown>;
	/** Field-level validation details. */
	details?: unknown;
	/** Correlation id echoed from the request. */
	requestId?: string;
	/** Additional extension members for this specific error. */
	extra?: Record<string, unknown>;
}

/** Content type defined by RFC 9457 for problem-details responses. */
export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

/** Stable, dereferenceable problem-type URI for a Catalyst error code. */
export function problemType(code: string): string {
	return `https://catalyst.dev/problems/${code}`;
}

export interface ProblemDocument {
	type: string;
	title: string;
	status: number;
	detail: string;
	instance?: string;
	code: string;
	/** Legacy alias kept for clients written before problem details. */
	error: string;
	params?: Record<string, unknown>;
	details?: unknown;
	requestId?: string;
	[key: string]: unknown;
}

/**
 * Build an RFC 9457 problem-details body. `code` (and the legacy `error`
 * alias) stay at the top level so existing panel clients keep working.
 */
export function buildProblem(args: {
	status: number;
	code: string;
	message: string;
	params?: Record<string, unknown>;
	details?: unknown;
	requestId?: string;
	instance?: string;
	extra?: Record<string, unknown>;
}): ProblemDocument {
	return {
		type: problemType(args.code),
		title: args.message,
		status: args.status,
		detail: args.message,
		...(args.instance ? { instance: args.instance } : {}),
		code: args.code,
		error: args.message,
		...(args.params ? { params: args.params } : {}),
		...(args.details ? { details: args.details } : {}),
		...(args.requestId ? { requestId: args.requestId } : {}),
		...(args.extra ?? {}),
	};
}

/**
 * Send an RFC 9457 problem-details response with a stable, translatable code.
 *
 * `message` stays English and is the fallback for clients that do not know the
 * code (or that speak a language the code has no translation for).
 */
function sanitizeServerMessage(message: string): string {
	if (!message) return "Internal Server Error";
	if (message.length > 200 || /[\r\n]/.test(message)) return "Internal Server Error";
	// Never leak driver/runtime/stack details in a 5xx body.
	if (/prisma|PrismaClient|ECONNREFUSED|ECONNRESET|ENOENT|ETIMEDOUT|EAI_AGAIN|node:internal|\bat\s+\S+\s*\(|\.js:\d+|\bstack\b/i.test(message)) {
		return "Internal Server Error";
	}
	return message;
}

export function sendProblem(
	reply: FastifyReply,
	status: number,
	code: string,
	message: string,
	extras?: ApiErrorExtras,
): FastifyReply {
	const safeMessage = status >= 500 ? sanitizeServerMessage(message) : message;
	const instance =
		(reply as FastifyReply & { request?: { url?: string } }).request?.url;
	const body = buildProblem({
		status,
		code,
		message: safeMessage,
		params: extras?.params,
		details: extras?.details,
		requestId: extras?.requestId,
		instance,
		extra: extras?.extra,
	});
	const typed =
		typeof (reply as { type?: unknown }).type === "function"
			? reply.type(PROBLEM_CONTENT_TYPE)
			: reply;
	return typed.status(status).send(body);
}

/** Shared 404 handler so unknown paths use the same problem envelope. */
export function notFoundHandler(_request: unknown, reply: FastifyReply): FastifyReply {
	return apiError(reply, 404, ErrorCodes.NOT_FOUND, "Not Found");
}

/** Send an error response with a catalog `ErrorCode`. */
export function apiError(
	reply: FastifyReply,
	status: number,
	code: ErrorCode,
	message: string,
	extras?: ApiErrorExtras,
): FastifyReply {
	return sendProblem(reply, status, code, message, extras);
}

const PRISMA_CODE_MAP: Record<
	string,
	{ status: number; message: string; code: string }
> = {
	P2000: { status: 400, message: "Invalid value", code: "VALIDATION_ERROR" },
	P2001: { status: 404, message: "Resource not found", code: "NOT_FOUND" },
	P2002: { status: 409, message: "Resource already exists", code: "CONFLICT" },
	P2003: { status: 400, message: "Related resource not found", code: "FOREIGN_KEY" },
	P2004: { status: 400, message: "Constraint failed", code: "CONSTRAINT_FAILED" },
	P2011: { status: 400, message: "Required value missing", code: "VALIDATION_ERROR" },
	P2014: { status: 400, message: "Invalid relation", code: "INVALID_RELATION" },
	P2025: { status: 404, message: "Resource not found", code: "NOT_FOUND" },
};

function isPrismaKnownRequestError(
	error: unknown,
): error is Prisma.PrismaClientKnownRequestError {
	if (error instanceof Prisma.PrismaClientKnownRequestError) {
		return true;
	}
	// Duck-type in case instanceof fails across hoisted Prisma copies.
	const err = error as { name?: string; code?: string } | null;
	return (
		!!err &&
		err.name === "PrismaClientKnownRequestError" &&
		typeof err.code === "string" &&
		err.code.startsWith("P")
	);
}

function sanitizeClientMessage(raw: string, fallback: string): string {
	if (!raw || raw.includes("\n") || raw.length > 200) {
		return fallback;
	}
	const looksInternal =
		raw.includes("prisma") ||
		raw.includes("Unique constraint") ||
		raw.includes("Foreign key") ||
		raw.includes("PrismaClient");
	return looksInternal ? fallback : raw;
}

/**
 * Map an unknown thrown value to a safe HTTP status, public message, and code.
 * Prisma KnownRequestError codes (P2002, P2025, …) become client-facing 4xx.
 */
export function mapHttpError(error: unknown): MappedHttpError {
	if (error instanceof CatalystError) {
		return {
			status: error.statusCode >= 400 ? error.statusCode : 500,
			message: error.message || "Internal Server Error",
			code: error.code || "INTERNAL_ERROR",
		};
	}

	if (isPrismaKnownRequestError(error)) {
		const mapped = PRISMA_CODE_MAP[error.code];
		if (mapped) {
			return { ...mapped, prismaCode: error.code };
		}
		return {
			status: 400,
			message: "Bad Request",
			code: "DATABASE_ERROR",
			prismaCode: error.code,
		};
	}

	const err = error as {
		statusCode?: number;
		code?: string;
		message?: string;
	} | null;
	const status =
		typeof err?.statusCode === "number" && err.statusCode >= 400
			? err.statusCode
			: 500;
	const rawCode = typeof err?.code === "string" ? err.code : undefined;
	const rawMessage = (error instanceof Error ? error.message : err?.message) || "";

	if (rawCode === "FST_ERR_VALIDATION") {
		return {
			status: 400,
			message: sanitizeClientMessage(rawMessage, "Invalid request"),
			code: "VALIDATION_ERROR",
		};
	}

	if (status === 429) {
		return {
			status: 429,
			message: sanitizeClientMessage(rawMessage, "Too many requests"),
			code: "RATE_LIMITED",
		};
	}

	if (status >= 500) {
		return {
			status,
			message: "Internal Server Error",
			code: rawCode && !rawCode.startsWith("P") ? rawCode : "INTERNAL_ERROR",
		};
	}

	if (
		rawMessage.includes("Unique constraint") ||
		rawCode === "P2002"
	) {
		return { status: 409, message: "Resource already exists", code: "CONFLICT" };
	}
	if (rawMessage.includes("Foreign key") || rawCode === "P2003") {
		return {
			status: 400,
			message: "Related resource not found",
			code: "FOREIGN_KEY",
		};
	}

	return {
		status,
		message: sanitizeClientMessage(
			rawMessage,
			status === 404 ? "Not Found" : "Bad Request",
		),
		code: rawCode && !rawCode.startsWith("P") ? rawCode : "BAD_REQUEST",
	};
}

const LEGACY_STATUS_CODES: Record<number, string> = {
	400: "VALIDATION_ERROR",
	401: "UNAUTHORIZED",
	403: "PERMISSION_DENIED",
	404: "NOT_FOUND",
	409: "CONFLICT",
	413: "VALIDATION_ERROR",
	423: "SERVER_SUSPENDED",
	429: "RATE_LIMITED",
	500: "INTERNAL_ERROR",
	502: "AGENT_COMMAND_FAILED",
	503: "AGENT_COMMAND_FAILED",
	504: "AGENT_COMMAND_FAILED",
};

const LEGACY_STATUS_MESSAGES: Record<number, string> = {
	400: "Bad Request",
	401: "Unauthorized",
	403: "Forbidden",
	404: "Not Found",
	409: "Conflict",
	413: "Payload Too Large",
	423: "Locked",
	429: "Too Many Requests",
	500: "Internal Server Error",
};

/**
 * Convert a legacy JSON error body `{ error, code, ...extensions }` into an
 * RFC 9457 problem document, keeping `code`, `params`, `details` and any
 * endpoint-specific extension members. Used by the onSend hook so hand-written
 * error sends cannot drift from the published contract.
 */
export function normalizeErrorBody(
	body: Record<string, unknown>,
	status: number,
	request?: { id?: unknown; url?: string },
): ProblemDocument | undefined {
	if (typeof body.type === "string") return undefined;
	const { error, code, message, params, details, requestId, ...extra } = body;
	const resolvedCode =
		typeof code === "string" && code
			? code
			: (LEGACY_STATUS_CODES[status] ?? "INTERNAL_ERROR");
	const resolvedMessage =
		typeof error === "string" && error
			? error
			: typeof message === "string" && message
				? message
				: (LEGACY_STATUS_MESSAGES[status] ?? "Error");
	const resolvedRequestId =
		typeof requestId === "string" && requestId
			? requestId
			: typeof request?.id === "string" && request.id
				? request.id
				: undefined;
	return buildProblem({
		status,
		code: resolvedCode,
		message: resolvedMessage,
		params: params && typeof params === "object" ? (params as Record<string, unknown>) : undefined,
		details,
		requestId: resolvedRequestId,
		instance: request?.url,
		extra,
	});
}

/**
 * onSend hook: any non-auth JSON 4xx/5xx body that is not already a problem
 * document is wrapped in the problem envelope (content-type becomes
 * application/problem+json). `/api/auth/*` is left alone because Better Auth
 * clients own that wire format.
 */
export function problemDetailsOnSend(
	request: FastifyRequest,
	reply: FastifyReply,
	payload: unknown,
): unknown {
	const status = reply.statusCode;
	if (status < 400 || typeof payload !== "string") return payload;
	const contentType = String(reply.getHeader("content-type") ?? "");
	if (!contentType.includes("application/json")) return payload;
	// Only Better Auth's own catch-all keeps its native error shape; the
	// panel's custom /api/auth/* routes use the problem envelope too.
	const routeUrl = (request as FastifyRequest & { routeOptions?: { url?: string } }).routeOptions?.url;
	if (routeUrl === "/api/auth/*") return payload;
	try {
		const parsed = JSON.parse(payload) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return payload;
		const problem = normalizeErrorBody(parsed as Record<string, unknown>, status, {
			id: request.id,
			url: request.url,
		});
		if (!problem) return payload;
		if (typeof (reply as { type?: unknown }).type === "function") reply.type(PROBLEM_CONTENT_TYPE);
		return JSON.stringify(problem);
	} catch {
		return payload;
	}
}

/** Register the legacy-error normalization hook on an app instance. */
export function registerProblemDetailsHook(app: FastifyInstance): void {
	app.addHook("onSend", async (request, reply, payload) =>
		problemDetailsOnSend(request, reply, payload),
	);
}
