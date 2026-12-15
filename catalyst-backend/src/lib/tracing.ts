/**
 * OpenTelemetry tracing (audit finding O5).
 *
 * Off by default. Enabled explicitly with `OTEL_ENABLED=true`, or implicitly
 * when an OTLP endpoint / `OTEL_TRACES_EXPORTER` is configured (standard OTEL
 * env semantics; `OTEL_SDK_DISABLED=true` always wins). The SDK is started
 * from the process entrypoint before the server modules are imported so the
 * auto-instrumentations can patch Fastify, pg, undici/fetch and http.
 *
 * W3C trace context is propagated:
 *   - inbound `traceparent` is honored by the HTTP instrumentation and by the
 *     request-id middleware (trace ids land in pino logs even when the SDK is
 *     off but a `traceparent` header arrives);
 *   - outbound agent WebSocket commands carry `traceparent` (attachTraceparent);
 *   - pino logs carry trace_id/span_id via the logger mixin (traceLogFields).
 */
import crypto from "node:crypto";
import { isSpanContextValid, trace, TraceFlags } from "@opentelemetry/api";
import type { NodeSDKConfiguration } from "@opentelemetry/sdk-node";

export interface TracingEnv {
	[key: string]: string | undefined;
}

export interface ParsedTraceparent {
	traceId: string;
	parentSpanId: string;
	traceFlags: string;
}

/** True when tracing should be initialized for this environment. */
export function isTracingEnabled(env: TracingEnv = process.env): boolean {
	if ((env.OTEL_SDK_DISABLED ?? "").trim().toLowerCase() === "true") return false;
	const explicit = (env.OTEL_ENABLED ?? "").trim().toLowerCase();
	if (explicit === "false") return false;
	if (explicit === "true") return true;
	const exporter = (env.OTEL_TRACES_EXPORTER ?? "").trim().toLowerCase();
	if (exporter && exporter !== "none") return true;
	if (env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() || env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim()) {
		return true;
	}
	return false;
}

let sdkRef: { shutdown: () => Promise<void> } | null = null;
let starting: Promise<boolean> | null = null;

/**
 * Start the OpenTelemetry NodeSDK. Must run before the instrumented modules
 * (Fastify, pg, http/fetch) are imported. Never throws: a tracing failure must
 * not prevent the panel from starting.
 */
export async function startTracing(env: TracingEnv = process.env): Promise<boolean> {
	if (!isTracingEnabled(env)) return false;
	if (sdkRef) return true;
	if (starting) return starting;
	starting = (async () => {
		try {
			const [sdkNode, autoInstr, fastifyInstr, sdkTrace] = await Promise.all([
				import("@opentelemetry/sdk-node"),
				import("@opentelemetry/auto-instrumentations-node"),
				import("@opentelemetry/instrumentation-fastify"),
				import("@opentelemetry/sdk-trace"),
			]);
			const instrumentations = [
				...autoInstr.getNodeAutoInstrumentations({
					"@opentelemetry/instrumentation-fs": { enabled: false },
					// Pino trace fields are injected by our own logger mixin.
					"@opentelemetry/instrumentation-pino": { enabled: false },
				}),
				new fastifyInstr.FastifyInstrumentation(),
			];
			const exporterEnv = (env.OTEL_TRACES_EXPORTER ?? "").trim().toLowerCase();
			const hasEndpoint = Boolean(
				env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() || env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim(),
			);
			const configuration: Partial<NodeSDKConfiguration> = {
				serviceName: env.OTEL_SERVICE_NAME?.trim() || "catalyst-backend",
				instrumentations,
				// Traces only: the SDK would otherwise default to OTLP log/metric
				// exporters pointing at a non-existent local collector (and block
				// shutdown on their flush timeout).
				metricReaders: [],
				logRecordProcessors: [],
			};
			if (exporterEnv === "none" || (!exporterEnv && !hasEndpoint)) {
				// No exporter configured: keep the TracerProvider (spans exist and
				// trace ids reach logs/propagation) without the SDK's default OTLP
				// exporter retrying against a collector that is not there.
				configuration.spanProcessors = [new sdkTrace.NoopSpanProcessor()];
			}
			const sdk = new sdkNode.NodeSDK(configuration);
			sdk.start();
			sdkRef = sdk;
			return true;
		} catch (error) {
			console.warn(
				"[tracing] Failed to initialize OpenTelemetry:",
				error instanceof Error ? error.message : error,
			);
			return false;
		} finally {
			starting = null;
		}
	})();
	return starting;
}

/** Flush and shut down the SDK (bounded by the caller's shutdown timeout). */
export async function shutdownTracing(): Promise<void> {
	const sdk = sdkRef;
	sdkRef = null;
	if (!sdk) return;
	await sdk.shutdown().catch(() => {});
}

export function isTracingActive(): boolean {
	return sdkRef !== null;
}

/** Parse a W3C traceparent header. Returns null for malformed/all-zero ids. */
export function parseTraceparent(header: string | null | undefined): ParsedTraceparent | null {
	if (typeof header !== "string") return null;
	const value = header.trim();
	const match = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-(.+))?$/i.exec(value);
	if (!match) return null;
	const version = match[1].toLowerCase();
	if (version === "ff") return null;
	// v00 is exactly four fields; future versions may append fields.
	if (version === "00" && match[5] !== undefined) return null;
	const traceId = match[2].toLowerCase();
	const parentSpanId = match[3].toLowerCase();
	const traceFlags = match[4].toLowerCase();
	if (/^0+$/.test(traceId) || /^0+$/.test(parentSpanId)) return null;
	return { traceId, parentSpanId, traceFlags };
}

/** Trace fields for pino from the active OpenTelemetry span, if any. */
export function traceLogFields(): Record<string, string> {
	const span = trace.getActiveSpan();
	const spanContext = span?.spanContext();
	if (!spanContext || !isSpanContextValid(spanContext)) return {};
	const sampled = (spanContext.traceFlags & TraceFlags.SAMPLED) === TraceFlags.SAMPLED;
	return {
		trace_id: spanContext.traceId,
		span_id: spanContext.spanId,
		trace_flags: sampled ? "01" : "00",
	};
}

/** Trace fields for log correlation from an incoming traceparent header. */
export function traceparentLogFields(
	header: string | string[] | null | undefined,
): Record<string, string> {
	const value = Array.isArray(header) ? header[0] : header;
	const parsed = parseTraceparent(value);
	if (!parsed) return {};
	return {
		trace_id: parsed.traceId,
		// The remote parent span is what the caller knows; without a local SDK
		// span this is the closest correlation id available.
		span_id: parsed.parentSpanId,
		trace_flags: parsed.traceFlags,
	};
}

/** W3C traceparent for the active span, or undefined when none is active. */
export function currentTraceparent(): string | undefined {
	const span = trace.getActiveSpan();
	const spanContext = span?.spanContext();
	if (!spanContext || !isSpanContextValid(spanContext)) return undefined;
	const sampled = (spanContext.traceFlags & TraceFlags.SAMPLED) === TraceFlags.SAMPLED;
	return `00-${spanContext.traceId}-${spanContext.spanId}-${sampled ? "01" : "00"}`;
}

/** Copy a command message with the active traceparent attached. */
export function attachTraceparent<T extends Record<string, unknown>>(message: T): T {
	if (!message || typeof message !== "object" || "traceparent" in message) return message;
	const traceparent = currentTraceparent();
	if (!traceparent) return message;
	return { ...message, traceparent };
}

/** Random 16-hex-character span id for non-SDK request correlation. */
export function generateSpanId(): string {
	return crypto.randomBytes(8).toString("hex");
}
