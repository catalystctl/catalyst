/**
 * Regression tests for OpenTelemetry tracing (audit finding O5).
 *
 * Before the fix there was no OTel SDK/instrumentation, request-id ignored
 * inbound x-request-id/traceparent, and logs carried no trace/span ids.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { Writable } from 'stream';
import { context, trace, TraceFlags } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
	attachTraceparent,
	currentTraceparent,
	isTracingActive,
	isTracingEnabled,
	parseTraceparent,
	shutdownTracing,
	startTracing,
	traceLogFields,
	traceparentLogFields,
} from '../lib/tracing.js';
import { createLogger } from '../lib/logging.js';
import {
	generateRequestId,
	requestIdMiddleware,
	sanitizeIncomingRequestId,
} from '../middleware/request-id.js';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN_ID = '00f067aa0ba902b7';
const TRACEPARENT = `00-${TRACE_ID}-${SPAN_ID}-01`;

class CaptureStream extends Writable {
	chunks: string[] = [];
	override _write(chunk: unknown, _encoding: string, callback: (error?: Error | null) => void) {
		this.chunks.push(String(chunk));
		callback();
	}
	text(): string {
		return this.chunks.join('');
	}
}

function withSpanContext<T>(fn: () => T): T {
	const span = trace.wrapSpanContext({
		traceId: TRACE_ID,
		spanId: SPAN_ID,
		traceFlags: TraceFlags.SAMPLED,
		isRemote: false,
	});
	return context.with(trace.setSpan(context.active(), span), fn);
}

beforeAll(() => {
	// The API's default context manager is a no-op until an SDK (or the test)
	// installs one; the unit tests below exercise helpers without starting it.
	context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
});

afterAll(async () => {
	await shutdownTracing();
	context.disable();
});

describe('isTracingEnabled', () => {
	it('is off by default', () => {
		expect(isTracingEnabled({})).toBe(false);
		expect(isTracingEnabled({ OTEL_ENABLED: 'false' })).toBe(false);
		expect(isTracingEnabled({ OTEL_TRACES_EXPORTER: 'none' })).toBe(false);
	});

	it('turns on with OTEL_ENABLED or an OTLP endpoint/exporter', () => {
		expect(isTracingEnabled({ OTEL_ENABLED: 'true' })).toBe(true);
		expect(isTracingEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318' })).toBe(true);
		expect(
			isTracingEnabled({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://collector:4318/v1/traces' }),
		).toBe(true);
		expect(isTracingEnabled({ OTEL_TRACES_EXPORTER: 'console' })).toBe(true);
	});

	it('OTEL_SDK_DISABLED=true always wins, OTEL_ENABLED=false overrides endpoints', () => {
		expect(
			isTracingEnabled({ OTEL_ENABLED: 'true', OTEL_SDK_DISABLED: 'true' }),
		).toBe(false);
		expect(
			isTracingEnabled({
				OTEL_ENABLED: 'false',
				OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
			}),
		).toBe(false);
	});
});

describe('traceparent handling', () => {
	it('parses a valid W3C traceparent', () => {
		expect(parseTraceparent(TRACEPARENT)).toEqual({
			traceId: TRACE_ID,
			parentSpanId: SPAN_ID,
			traceFlags: '01',
		});
	});

	it('rejects malformed/all-zero/version-ff traceparents', () => {
		expect(parseTraceparent(undefined)).toBeNull();
		expect(parseTraceparent('garbage')).toBeNull();
		expect(parseTraceparent(`00-${'0'.repeat(32)}-${SPAN_ID}-01`)).toBeNull();
		expect(parseTraceparent(`00-${TRACE_ID}-${'0'.repeat(16)}-01`)).toBeNull();
		expect(parseTraceparent(`ff-${TRACE_ID}-${SPAN_ID}-01`)).toBeNull();
		expect(parseTraceparent(`${TRACEPARENT}-extra`)).toBeNull();
	});

	it('derives log fields from an inbound traceparent without the SDK', () => {
		expect(traceparentLogFields(TRACEPARENT)).toEqual({
			trace_id: TRACE_ID,
			span_id: SPAN_ID,
			trace_flags: '01',
		});
		expect(traceparentLogFields('invalid')).toEqual({});
	});

	it('reads the active span context for logs and outgoing traceparent', () => {
		expect(traceLogFields()).toEqual({});
		expect(currentTraceparent()).toBeUndefined();

		const fields = withSpanContext(() => traceLogFields());
		expect(fields).toEqual({ trace_id: TRACE_ID, span_id: SPAN_ID, trace_flags: '01' });
		expect(withSpanContext(() => currentTraceparent())).toBe(TRACEPARENT);
	});

	it('attaches traceparent to agent commands only while a span is active', () => {
		const command = { type: 'start_server', serverId: 'srv-1' };
		expect(attachTraceparent(command)).toBe(command);

		const withTrace = withSpanContext(() => attachTraceparent(command));
		expect(withTrace).toEqual({ ...command, traceparent: TRACEPARENT });
		// Never overwrites an explicit traceparent already on the message.
		const explicit = { ...command, traceparent: `00-${TRACE_ID}-${SPAN_ID}-00` };
		expect(withSpanContext(() => attachTraceparent(explicit)).traceparent).toBe(explicit.traceparent);
	});
});

describe('request-id middleware', () => {
	function fakeRequest(headers: Record<string, string | string[]>) {
		const bindings: Array<Record<string, unknown>> = [];
		const log: any = {
			child(fields: Record<string, unknown>) {
				bindings.push(fields);
				return log;
			},
		};
		return {
			request: { headers, id: '', log } as any,
			bindings,
		};
	}

	it('honors a safe inbound x-request-id and falls back to a UUID otherwise', async () => {
		expect(sanitizeIncomingRequestId('req-abc_123.4')).toBe('req-abc_123.4');
		expect(sanitizeIncomingRequestId('has spaces')).toBeNull();
		expect(sanitizeIncomingRequestId('x'.repeat(200))).toBeNull();
		expect(sanitizeIncomingRequestId(undefined)).toBeNull();

		const honored = fakeRequest({ 'x-request-id': 'client-req-42' });
		await requestIdMiddleware(honored.request, {} as any);
		expect(honored.request.id).toBe('client-req-42');
		expect(honored.bindings[0]).toMatchObject({ requestId: 'client-req-42' });

		const rejected = fakeRequest({ 'x-request-id': 'bad id with spaces' });
		await requestIdMiddleware(rejected.request, {} as any);
		expect(rejected.request.id).not.toBe('bad id with spaces');
		expect(rejected.request.id).toMatch(/^[0-9a-f-]{36}$/);

		// Fastify's genReqId uses the same helper, so access-log reqId matches.
		expect(generateRequestId({ 'x-request-id': 'client-req-42' })).toBe('client-req-42');
		expect(generateRequestId({ 'x-request-id': 'bad id' })).toMatch(/^[0-9a-f-]{36}$/);
	});

	it('adds trace ids from an inbound traceparent even when the SDK is not started', async () => {
		const { request, bindings } = fakeRequest({ traceparent: TRACEPARENT });
		await requestIdMiddleware(request, {} as any);
		expect(bindings[0]).toMatchObject({
			requestId: request.id,
			trace_id: TRACE_ID,
			span_id: SPAN_ID,
			trace_flags: '01',
		});
	});
});

describe('logger trace mixin and SDK startup', () => {
	it('adds trace_id and span_id to pino log lines inside an active span', async () => {
		const stream = new CaptureStream();
		const logger = createLogger({ destination: stream });
		withSpanContext(() => logger.info({ action: 'inside-span' }, 'traced log'));
		const output = stream.text();
		expect(output).toContain(`"trace_id":"${TRACE_ID}"`);
		expect(output).toContain(`"span_id":"${SPAN_ID}"`);
	});

	it('starts an SDK with a no-op exporter when enabled without a collector and logs real trace ids', async () => {
		expect(isTracingActive()).toBe(false);
		const started = await startTracing({
			OTEL_ENABLED: 'true',
			OTEL_TRACES_EXPORTER: 'none',
			OTEL_SERVICE_NAME: 'catalyst-backend-test',
		});
		expect(started).toBe(true);
		expect(isTracingActive()).toBe(true);

		const stream = new CaptureStream();
		const logger = createLogger({ destination: stream });
		const tracer = trace.getTracer('tracing-test');
		let loggedTraceId = '';
		tracer.startActiveSpan('test-span', (span) => {
			const ctx = span.spanContext();
			loggedTraceId = ctx.traceId;
			logger.info({ action: 'sdk-span' }, 'sdk traced log');
			span.end();
		});
		const output = stream.text();
		expect(loggedTraceId).toMatch(/^[0-9a-f]{32}$/);
		expect(output).toContain(`"trace_id":"${loggedTraceId}"`);
		expect(output).toContain('"action":"sdk-span"');

		await shutdownTracing();
		expect(isTracingActive()).toBe(false);
	});
});
