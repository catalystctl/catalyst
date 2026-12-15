/**
 * Regression tests for cluster primary signal forwarding (audit finding P1).
 *
 * Before the fix the cluster primary had no SIGTERM/SIGINT handler, never
 * forwarded SIGTERM to workers, re-forked workers while exiting, and imported
 * the whole server graph into the primary process.
 */
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
	createClusterPrimaryShutdown,
	type ClusterSignal,
	type ClusterWorkerHandle,
} from '../lib/cluster-shutdown.js';

function makeCluster(timeoutMs = 50) {
	const workers: Array<ClusterWorkerHandle & { kills: Array<ClusterSignal | undefined> }> = [
		{
			pid: 101,
			kills: [],
			kill(signal) {
				this.kills.push(signal);
			},
		},
		{
			pid: 102,
			kills: [],
			kill(signal) {
				this.kills.push(signal);
			},
		},
	];
	const exitListeners: Array<(worker: { pid?: number }) => void> = [];
	const exit = vi.fn();
	const logs: string[] = [];
	const errors: string[] = [];
	const shutdown = createClusterPrimaryShutdown({
		getWorkers: () => workers,
		onWorkerExit: (listener) => exitListeners.push(listener),
		exit,
		timeoutMs,
		log: (message) => logs.push(message),
		errorLog: (message) => errors.push(message),
	});
	const exitWorker = (pid: number) => {
		for (const listener of exitListeners) listener({ pid });
	};
	return { workers, shutdown, exit, exitWorker, logs, errors };
}

describe('createClusterPrimaryShutdown', () => {
	it('forwards SIGTERM to every worker and exits 0 once all have exited', async () => {
		const { workers, shutdown, exit, exitWorker, logs } = makeCluster();

		shutdown('SIGTERM');
		expect(workers[0].kills).toEqual(['SIGTERM']);
		expect(workers[1].kills).toEqual(['SIGTERM']);
		expect(exit).not.toHaveBeenCalled();
		expect(logs.join('\n')).toContain('forwarding SIGTERM to 2 worker(s)');

		exitWorker(101);
		expect(exit).not.toHaveBeenCalled();
		exitWorker(102);
		expect(exit).toHaveBeenCalledTimes(1);
		expect(exit).toHaveBeenCalledWith(0);
		expect(logs.join('\n')).toContain('all workers exited');
	});

	it('SIGKILLs workers that do not exit within the timeout and exits 1', async () => {
		const { workers, shutdown, exit, exitWorker, errors } = makeCluster(20);

		shutdown('SIGTERM');
		exitWorker(101);
		await new Promise((resolve) => setTimeout(resolve, 60));

		expect(workers[0].kills).toEqual(['SIGTERM']);
		expect(workers[1].kills).toEqual(['SIGTERM', 'SIGKILL']);
		expect(exit).toHaveBeenCalledTimes(1);
		expect(exit).toHaveBeenCalledWith(1);
		expect(errors.join('\n')).toContain('did not exit within 20ms');
	});

	it('is idempotent: a second signal does not signal workers or exit twice', () => {
		const { workers, shutdown, exit, exitWorker } = makeCluster(500);
		shutdown('SIGTERM');
		shutdown('SIGINT');
		expect(workers[0].kills).toEqual(['SIGTERM']);
		exitWorker(101);
		exitWorker(102);
		expect(exit).toHaveBeenCalledTimes(1);
	});

	it('exits immediately when there are no workers', () => {
		const exit = vi.fn();
		const shutdown = createClusterPrimaryShutdown({
			getWorkers: () => [],
			onWorkerExit: () => {},
			exit,
		});
		shutdown('SIGTERM');
		expect(exit).toHaveBeenCalledWith(0);
	});
});

describe('cluster primary wiring', () => {
	const backendRoot = path.resolve(process.cwd(), 'src');

	it('index.ts boots the lightweight primary path instead of importing server.ts', () => {
		const source = fs.readFileSync(path.join(backendRoot, 'index.ts'), 'utf8');
		expect(source).toContain('cluster.isPrimary');
		expect(source).toContain('bootstrapClusterPrimary');
		// startTracing and server.js are imported only on the non-primary path.
		const elseBranch = source.slice(source.indexOf('} else {'));
		expect(elseBranch).toContain('startTracing');
		expect(elseBranch).toContain('./server.js');
	});

	it('cluster.ts handles SIGTERM/SIGINT and never re-forks workers while shutting down', () => {
		const source = fs.readFileSync(path.join(backendRoot, 'cluster.ts'), 'utf8');
		expect(source).toContain("process.on('SIGTERM'");
		expect(source).toContain("process.on('SIGINT'");
		expect(source).toContain('createClusterPrimaryShutdown');
		expect(source).toMatch(/cluster\.on\('exit'[\s\S]*if \(shuttingDown\) return;[\s\S]*forkWorker\(\);/);
		expect(source).toContain('requestPrimaryShutdown');
	});

	it('server.ts skips single-process shutdown handlers in the cluster primary', () => {
		const source = fs.readFileSync(path.join(backendRoot, 'server.ts'), 'utf8');
		expect(source).toContain('runningAsClusterPrimary');
		expect(source).toContain('markShuttingDown');
		expect(source).toContain('closeLiveStreams');
		expect(source.indexOf('name: "connections"')).toBeLessThan(
			source.indexOf('name: "http-server"'),
		);
		expect(source.indexOf('name: "http-server"')).toBeLessThan(
			source.indexOf('name: "database"'),
		);
	});
});
