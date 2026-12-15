/**
 * Regression tests for log redaction (audit finding O2).
 *
 * Before the fix no pino instance had a redact config, the error-logger
 * failure path logged the raw options object, and Fastify's default request
 * serializer wrote the full URL including `?token=` credentials.
 */
import 'dotenv/config';
import { describe, it, expect, vi } from 'vitest';
import { Writable } from 'stream';
import fs from 'fs';
import path from 'path';
import Fastify from 'fastify';
import { createLogger, serializeLogRequest, LOG_CENSOR } from '../lib/logging';

vi.mock('../db.js', () => ({
	prisma: {
		systemError: {
			create: vi.fn().mockRejectedValue(new Error('database unavailable')),
		},
	},
}));

class CaptureStream extends Writable {
	chunks: string[] = [];
	override _write(chunk: unknown, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
		this.chunks.push(String(chunk));
		callback();
	}
	text(): string {
		return this.chunks.join('');
	}
}

describe('pino redaction', () => {
	it('scrubs secrets from metadata, headers, nested fields and error messages', () => {
		const stream = new CaptureStream();
		const logger = createLogger({ destination: stream });

		const err = new Error('request failed for token=SECRET_QUERY_VALUE');
		logger.error(
			{
				err,
				metadata: {
					token: 'SECRET_METADATA_TOKEN',
					apiKey: 'SECRET_METADATA_API_KEY',
					nested: { authorization: 'Bearer SECRET_NESTED_BEARER' },
					note: 'visible note',
				},
				headers: { authorization: 'Bearer SECRET_HEADER_BEARER', cookie: 'session=SECRET_COOKIE' },
				user: { password: 'SECRET_PASSWORD', name: 'alice' },
			},
			'redaction test',
		);

		const output = stream.text();
		expect(output).toContain('"msg":"redaction test"');
		expect(output).toContain(LOG_CENSOR);
		for (const secret of [
			'SECRET_QUERY_VALUE',
			'SECRET_METADATA_TOKEN',
			'SECRET_METADATA_API_KEY',
			'SECRET_NESTED_BEARER',
			'SECRET_HEADER_BEARER',
			'SECRET_COOKIE',
			'SECRET_PASSWORD',
		]) {
			expect(output, `leaked ${secret}`).not.toContain(secret);
		}
		// Error details survive redaction (stack is kept, message is scrubbed).
		expect(output).toContain('Error');
		expect(output).toContain('request failed for');
	});

	it('strips the query string from Fastify access-log request lines', async () => {
		const stream = new CaptureStream();
		const app = Fastify({
			loggerInstance: createLogger({ destination: stream }) as never,
			disableRequestLogging: false,
		});
		app.get('/ping', async () => ({ ok: true }));

		await app.inject({
			method: 'GET',
			url: '/ping?token=SECRET_ACCESS_TOKEN&apiKey=SECRET_QUERY_KEY',
		});
		await app.close();

		const output = stream.text();
		expect(output).toContain('/ping');
		expect(output).not.toContain('SECRET_ACCESS_TOKEN');
		expect(output).not.toContain('SECRET_QUERY_KEY');
		expect(output).not.toContain('?token=');
	});

	it('serializeLogRequest strips only the query string', () => {
		expect(serializeLogRequest({ method: 'GET', url: '/api/agent/ws?token=abc' }).url).toBe(
			'/api/agent/ws',
		);
		expect(serializeLogRequest({ method: 'POST', url: '/api/servers' }).url).toBe('/api/servers');
	});
});

describe('error-logger failure path', () => {
	it('never logs the raw (unredacted) opts when persistence fails', async () => {
		const { captureSystemError } = await import('../services/error-logger');
		const stream = new CaptureStream();
		const captureLogger = createLogger({ destination: stream });

		await captureSystemError(
			{
				component: 'TestComponent',
				message: 'upstream failed with token=SECRET_MESSAGE_TOKEN',
				metadata: {
					password: 'SECRET_OPTS_PASSWORD',
					apiKey: 'SECRET_OPTS_API_KEY',
					note: 'plain metadata',
				},
				requestId: 'req-1',
			},
			{ logger: captureLogger },
		);

		const output = stream.text();
		expect(output).toContain('Failed to capture system error');
		expect(output).toContain('TestComponent');
		expect(output).not.toContain('SECRET_OPTS_PASSWORD');
		expect(output).not.toContain('SECRET_OPTS_API_KEY');
		expect(output).not.toContain('SECRET_MESSAGE_TOKEN');
	});
});

describe('nginx access log', () => {
	it('uses a log_format with $uri (no query string) instead of the default combined format', () => {
		for (const rel of [
			['..', 'catalyst-frontend', 'nginx.conf'],
			['..', 'catalyst-docker', 'nginx', 'default.conf.template'],
		]) {
			const nginx = fs.readFileSync(path.resolve(process.cwd(), ...rel), 'utf8');
			const format = nginx.match(/log_format\s+catalyst_combined\s+([\s\S]*?);/)?.[1] ?? '';
			expect(format, rel.join('/')).toContain('$uri');
			expect(format, rel.join('/')).not.toContain('$request_uri');
			expect(format, rel.join('/')).not.toContain('$request"');
			expect(nginx, rel.join('/')).toMatch(
				/access_log\s+\/var\/log\/nginx\/access\.log\s+catalyst_combined;/,
			);
		}
	});
});
