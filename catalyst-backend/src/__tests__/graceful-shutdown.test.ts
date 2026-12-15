/**
 * Regression tests for ordered graceful shutdown (audit finding P1).
 *
 * Before the fix `app.close()` ran first, teardown steps were fire-and-forget
 * and unordered, and there was no timeout or forced-exit path.
 */
import { describe, it, expect, vi } from 'vitest';
import { createShutdownRunner } from '../lib/shutdown.js';
import { closeLiveStreams, liveStreamCount, trackLiveStream } from '../lib/live-streams.js';

function captureLogger() {
	const entries: Array<{ level: 'info' | 'error'; args: unknown[] }> = [];
	return {
		entries,
		logger: {
			info: (...args: unknown[]) => entries.push({ level: 'info', args }),
			error: (...args: unknown[]) => entries.push({ level: 'error', args }),
		},
	};
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('createShutdownRunner', () => {
	it('runs steps strictly in order and exits 0 on completion', async () => {
		const order: string[] = [];
		const { logger, entries } = captureLogger();
		const exit = vi.fn();
		const run = createShutdownRunner({
			timeoutMs: 1000,
			logger,
			exit,
			steps: [
				{ name: 'connections', run: () => { order.push('connections'); } },
				{ name: 'schedulers', run: async () => { order.push('schedulers'); } },
				{ name: 'http-server', run: async () => { order.push('http-server'); } },
				{ name: 'database', run: () => { order.push('database'); } },
			],
		});

		const result = await run('SIGTERM');
		expect(order).toEqual(['connections', 'schedulers', 'http-server', 'database']);
		expect(result.ok).toBe(true);
		expect(result.timedOut).toBe(false);
		expect(result.completed).toEqual(['connections', 'schedulers', 'http-server', 'database']);
		expect(exit).toHaveBeenCalledTimes(1);
		expect(exit).toHaveBeenCalledWith(0);

		const messages = entries.map((entry) => JSON.stringify(entry.args));
		expect(messages.some((message) => message.includes('Received shutdown signal'))).toBe(true);
		expect(messages.some((message) => message.includes('Graceful shutdown complete'))).toBe(true);
		// Step start/complete lines appear in order.
		const stepLogs = entries
			.filter((entry) => typeof entry.args[1] === 'string' && entry.args[1].startsWith('Shutdown step'))
			.map((entry) => entry.args[1] as string);
		expect(stepLogs[0]).toBe('Shutdown step started: connections');
		expect(stepLogs[1]).toBe('Shutdown step complete: connections');
		expect(stepLogs[stepLogs.length - 1]).toBe('Shutdown step complete: database');
	});

	it('enforces the overall timeout, skips remaining steps, force-closes and exits 1', async () => {
		const order: string[] = [];
		const { logger, entries } = captureLogger();
		const exit = vi.fn();
		const onTimeout = vi.fn();
		const run = createShutdownRunner({
			timeoutMs: 40,
			logger,
			exit,
			onTimeout,
			steps: [
				{ name: 'fast', run: () => { order.push('fast'); } },
				{ name: 'hang', run: () => { order.push('hang'); return new Promise<void>(() => {}); } },
				{ name: 'never', run: () => { order.push('never'); } },
			],
		});

		const result = await run('SIGTERM');
		expect(order).toEqual(['fast', 'hang']);
		expect(result.ok).toBe(false);
		expect(result.timedOut).toBe(true);
		expect(result.timedOutStep).toBe('hang');
		expect(onTimeout).toHaveBeenCalledTimes(1);
		expect(exit).toHaveBeenCalledTimes(1);
		expect(exit).toHaveBeenCalledWith(1);
		const serialized = JSON.stringify(entries);
		expect(serialized).toContain('Shutdown step timed out: hang');
		expect(serialized).toContain('Graceful shutdown timed out');
	});

	it('bounds an individual step even when the overall timeout is longer', async () => {
		const { logger } = captureLogger();
		const exit = vi.fn();
		let reachedAfter = false;
		const run = createShutdownRunner({
			timeoutMs: 5000,
			logger,
			exit,
			steps: [
				{ name: 'plugins', timeoutMs: 20, run: () => new Promise<void>(() => {}) },
				{ name: 'after', run: () => { reachedAfter = true; } },
			],
		});
		const result = await run('SIGTERM');
		expect(result.timedOut).toBe(true);
		expect(result.timedOutStep).toBe('plugins');
		expect(reachedAfter).toBe(false);
		expect(exit).toHaveBeenCalledWith(1);
	});

	it('logs a failing step and continues with the remaining steps', async () => {
		const order: string[] = [];
		const { logger, entries } = captureLogger();
		const exit = vi.fn();
		const run = createShutdownRunner({
			timeoutMs: 1000,
			logger,
			exit,
			steps: [
				{ name: 'broken', run: () => { throw new Error('boom'); } },
				{ name: 'after', run: () => { order.push('after'); } },
			],
		});
		const result = await run('SIGTERM');
		expect(order).toEqual(['after']);
		expect(result.failed).toEqual(['broken']);
		expect(result.completed).toEqual(['after']);
		expect(exit).toHaveBeenCalledWith(0);
		expect(JSON.stringify(entries)).toContain('Shutdown step failed: broken');
	});

	it('is idempotent: repeated signals run teardown once and exit once', async () => {
		let runs = 0;
		const { logger } = captureLogger();
		const exit = vi.fn();
		const run = createShutdownRunner({
			timeoutMs: 1000,
			logger,
			exit,
			steps: [
				{
					name: 'slow',
					run: async () => {
						runs++;
						await flush();
					},
				},
			],
		});
		const [a, b] = await Promise.all([run('SIGTERM'), run('SIGINT')]);
		expect(a).toBe(b);
		expect(runs).toBe(1);
		expect(exit).toHaveBeenCalledTimes(1);
	});
});

describe('live stream registry', () => {
	it('tracks SSE streams and destroys all of them on shutdown', () => {
		const destroyed: string[] = [];
		const releaseA = trackLiveStream({ destroy: () => destroyed.push('a') });
		trackLiveStream({ destroy: () => destroyed.push('b') });
		expect(liveStreamCount()).toBe(2);
		// Releasing an already-closed stream removes it from the set.
		releaseA();
		expect(liveStreamCount()).toBe(1);

		const closed = closeLiveStreams();
		expect(closed).toBe(1);
		expect(destroyed).toEqual(['b']);
		expect(liveStreamCount()).toBe(0);
		expect(closeLiveStreams()).toBe(0);
	});

	it('openSseStream registers its socket with the live-stream registry', async () => {
		const fs = await import('fs');
		const path = await import('path');
		const source = fs.readFileSync(path.resolve(process.cwd(), 'src/utils/sse.ts'), 'utf8');
		expect(source).toContain('trackLiveStream');
	});
});
