import type { FastifyRequest, FastifyReply } from "fastify";
import { randomUUID } from "crypto";
import { traceLogFields, traceparentLogFields } from "../lib/tracing.js";

const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function firstHeader(value: string | string[] | undefined): string | undefined {
	return Array.isArray(value) ? value[0] : value;
}

/**
 * Accept an inbound `x-request-id` only when it is a safe correlation token;
 * otherwise fall back to a generated UUID (never echo arbitrary header bytes
 * into every log line).
 */
export function sanitizeIncomingRequestId(value: string | undefined): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return REQUEST_ID_RE.test(trimmed) ? trimmed : null;
}

/** Request id for a new request: safe inbound `x-request-id` or a fresh UUID. */
export function generateRequestId(
	headers: Record<string, string | string[] | undefined>,
): string {
	return (
		sanitizeIncomingRequestId(firstHeader(headers["x-request-id"])) ?? randomUUID()
	);
}

/**
 * Request ID middleware — honors an inbound `x-request-id` and W3C
 * `traceparent`, then adds the request id (and trace ids when available) to
 * the logger child context so every log line for the request correlates.
 */
export async function requestIdMiddleware(
	request: FastifyRequest,
	_reply: FastifyReply,
): Promise<void> {
	const requestId =
		typeof request.id === "string" && REQUEST_ID_RE.test(request.id)
			? request.id
			: generateRequestId(
					request.headers as Record<string, string | string[] | undefined>,
				);

	// Fastify already assigns request.id (genReqId in server.ts honors the same
	// x-request-id header); keep it / set it consistently.
	request.id = requestId;

	const fields: Record<string, string> = { requestId };
	const activeTrace = traceLogFields();
	if (activeTrace.trace_id) {
		Object.assign(fields, activeTrace);
	} else {
		// SDK disabled (or before its span exists): still correlate on an
		// inbound traceparent trace id.
		Object.assign(
			fields,
			traceparentLogFields(
				request.headers["traceparent"] as string | string[] | undefined,
			),
		);
	}

	// Add request ID (and trace context) to the logger child context so all
	// logs from this request automatically include it.
	request.log = request.log.child(fields);
}
