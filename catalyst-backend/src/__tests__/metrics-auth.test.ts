/**
 * Regression tests for the /metrics scrape gate (audit finding O3).
 *
 * Before the fix GET /metrics was unauthenticated. It now requires
 * METRICS_TOKEN via an Authorization: Bearer or X-Metrics-Token header, fails
 * closed while no token is configured, and never accepts the token from the
 * query string.
 */
import { describe, it, expect, afterEach } from 'vitest';
import Fastify from 'fastify';
import {
	extractMetricsToken,
	initializeMetrics,
	isMetricsAuthorized,
	metricsTokenMatches,
	registerMetricsEndpoint,
} from '../services/metrics-exporter.js';

const previousToken = process.env.METRICS_TOKEN;

afterEach(() => {
	if (previousToken === undefined) delete process.env.METRICS_TOKEN;
	else process.env.METRICS_TOKEN = previousToken;
});

async function buildMetricsApp() {
	initializeMetrics();
	const app = Fastify({ logger: false });
	registerMetricsEndpoint(app);
	await app.ready();
	return app;
}

describe('metrics endpoint authorization', () => {
	it('fails closed (503) when METRICS_TOKEN is not configured', async () => {
		delete process.env.METRICS_TOKEN;
		const app = await buildMetricsApp();
		const res = await app.inject({ method: 'GET', url: '/metrics' });
		expect(res.statusCode).toBe(503);
		expect(res.body).toContain('METRICS_TOKEN');
		expect(res.body).not.toContain('http_request_duration_seconds');
		await app.close();
	});

	it('answers 401 without the token when METRICS_TOKEN is configured', async () => {
		process.env.METRICS_TOKEN = 'scrape-secret-token-value';
		const app = await buildMetricsApp();

		const missing = await app.inject({ method: 'GET', url: '/metrics' });
		expect(missing.statusCode).toBe(401);
		expect(missing.headers['www-authenticate']).toContain('Bearer');
		expect(missing.body).not.toContain('http_request_duration_seconds');

		const wrong = await app.inject({
			method: 'GET',
			url: '/metrics',
			headers: { authorization: 'Bearer not-the-token' },
		});
		expect(wrong.statusCode).toBe(401);
		expect(wrong.body).not.toContain('http_request_duration_seconds');

		// Query-string tokens are not accepted.
		const queryToken = await app.inject({
			method: 'GET',
			url: '/metrics?token=scrape-secret-token-value',
		});
		expect(queryToken.statusCode).toBe(401);

		await app.close();
	});

	it('serves metrics with a valid Bearer or X-Metrics-Token header', async () => {
		process.env.METRICS_TOKEN = 'scrape-secret-token-value';
		const app = await buildMetricsApp();

		const bearer = await app.inject({
			method: 'GET',
			url: '/metrics',
			headers: { authorization: 'Bearer scrape-secret-token-value' },
		});
		expect(bearer.statusCode).toBe(200);
		expect(bearer.headers['content-type']).toContain('text/plain');
		expect(bearer.body).toContain('http_request_duration_seconds');

		const header = await app.inject({
			method: 'GET',
			url: '/metrics',
			headers: { 'x-metrics-token': 'scrape-secret-token-value' },
		});
		expect(header.statusCode).toBe(200);
		expect(header.body).toContain('http_request_duration_seconds');

		await app.close();
	});

	it('extracts tokens from headers only', () => {
		expect(extractMetricsToken({ authorization: 'Bearer abc' })).toBe('abc');
		expect(extractMetricsToken({ 'x-metrics-token': ' def ' })).toBe('def');
		expect(extractMetricsToken({ authorization: 'Basic abc' })).toBeNull();
		expect(extractMetricsToken({})).toBeNull();
	});

	it('compares tokens in constant time without throwing on length mismatch', () => {
		expect(metricsTokenMatches('same-token', 'same-token')).toBe(true);
		expect(metricsTokenMatches('short', 'a-much-longer-token')).toBe(false);
	});
});
