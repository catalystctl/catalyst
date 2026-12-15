/**
 * Host side of the isolated backend-plugin runtime (#448).
 *
 * Spawns a worker thread that loads the plugin's backend entry with an empty
 * environment (no DATABASE_URL, no auth secrets) and a bounded heap, then
 * serves the plugin's API calls back through `dispatch`, which is bound to the
 * panel's permission-checked plugin context. Callbacks the plugin registers
 * (routes, tasks, events, …) stay in the worker and are invoked from here by
 * id.
 *
 * Nothing in this class decides permissions: every proxied call lands on the
 * same host methods (and therefore the same gates) as the in-process runtime.
 */
import { Worker } from 'worker_threads';
import type { PluginManifest } from '../types.js';

interface PendingRequest {
	resolve: (value: any) => void;
	reject: (error: Error) => void;
	timeout: ReturnType<typeof setTimeout>;
}

export interface PluginWorkerHostOptions {
	/** Execute one context method on the real, permission-checked host context. */
	dispatch: (method: string, args: unknown[]) => Promise<unknown>;
	onCrash?: (err: Error) => void;
	/** Heap cap for the worker (default 256 MB). */
	memoryLimitMb?: number;
}

interface WorkerCall {
	type: 'call';
	method: string;
	args: unknown[];
	requestId: string;
}

interface WorkerResult {
	type: 'result';
	requestId: string;
	data?: unknown;
	error?: string;
}

interface WorkerLog {
	type: 'log';
	level: string;
	args: unknown[];
}

export class PluginWorkerHost {
	private worker: Worker | null = null;
	private pendingRequests = new Map<string, PendingRequest>();
	private initialized = false;
	private shutdownRequested = false;

	constructor(
		private manifest: PluginManifest,
		private workerPath: string,
		private entryPath: string,
		private options: PluginWorkerHostOptions,
	) {}

	/** Start the worker; resolves once the plugin's onLoad finished. */
	async start(timeoutMs = 30_000): Promise<void> {
		const worker = new Worker(this.workerPath, {
			workerData: { manifest: this.manifest, entryPath: this.entryPath },
			// Runtime hygiene only: an empty JS `process.env` inside the worker.
			// A worker_threads thread shares the panel's OS process and UID, so
			// /proc/self/environ still exposes the panel's secrets (#448 follow-up).
			env: {},
			resourceLimits: {
				maxOldGenerationSizeMb: this.options.memoryLimitMb ?? 256,
			},
		});
		this.worker = worker;

		// One listener for the whole lifetime: onLoad runs before the worker
		// reports `initialized`, and it may already call back into the host
		// (registerRoute, getConfig, …), so those calls must be served while
		// initialization is still pending.
		let settleInit: { resolve: () => void; reject: (error: Error) => void } | null = null;
		const initialized = new Promise<void>((resolve, reject) => {
			settleInit = { resolve, reject };
		});
		const timer = setTimeout(() => {
			settleInit?.reject(
				new Error(`Plugin "${this.manifest.name}" worker did not initialize within ${timeoutMs}ms`),
			);
		}, timeoutMs);
		timer.unref?.();

		worker.on('message', (msg: any) => {
			if (msg?.type === 'initialized') {
				clearTimeout(timer);
				this.initialized = true;
				settleInit?.resolve();
				settleInit = null;
				return;
			}
			if (msg?.type === 'error') {
				clearTimeout(timer);
				settleInit?.reject(
					new Error(`Plugin "${this.manifest.name}" failed to load: ${msg.error}`),
				);
				settleInit = null;
				return;
			}
			void this.handleMessage(msg);
		});
		worker.on('error', (cause) => {
			const err = cause instanceof Error ? cause : new Error(String(cause));
			settleInit?.reject(err);
			settleInit = null;
			this.failAll(err);
			this.options.onCrash?.(err);
		});
		worker.on('exit', (code) => {
			this.initialized = false;
			if (code !== 0 && !this.shutdownRequested) {
				this.options.onCrash?.(
					new Error(`Plugin worker "${this.manifest.name}" exited with code ${code}`),
				);
			}
			this.failAll(new Error(`Plugin worker "${this.manifest.name}" stopped`));
		});

		try {
			await initialized;
		} catch (error) {
			// A failed onLoad leaves the thread parked; do not leak it.
			this.shutdownRequested = true;
			this.worker = null;
			await worker.terminate().catch(() => {});
			throw error;
		}
	}

	private failAll(error: Error): void {
		for (const pending of this.pendingRequests.values()) {
			clearTimeout(pending.timeout);
			pending.reject(error);
		}
		this.pendingRequests.clear();
	}

	private async handleMessage(msg: WorkerCall | WorkerResult | WorkerLog): Promise<void> {
		if (msg?.type === 'call') {
			try {
				const result = await this.options.dispatch(msg.method, Array.isArray(msg.args) ? msg.args : []);
				this.worker?.postMessage({ type: 'result', requestId: msg.requestId, data: result });
			} catch (error: any) {
				this.worker?.postMessage({
					type: 'result',
					requestId: msg.requestId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return;
		}
		if (msg?.type === 'result') {
			const pending = this.pendingRequests.get(msg.requestId);
			if (!pending) return;
			clearTimeout(pending.timeout);
			this.pendingRequests.delete(msg.requestId);
			if (msg.error) pending.reject(new Error(msg.error));
			else pending.resolve(msg.data);
			return;
		}
		if (msg?.type === 'log') {
			const level = ['error', 'warn', 'info', 'debug'].includes(msg.level) ? msg.level : 'info';
			const args = Array.isArray(msg.args) ? msg.args : [];
			// Route plugin logs through the host logger (already scoped to the
			// plugin) instead of this process's stdout.
			void this.options
				.dispatch(`logger.${level}`, args)
				.catch(() => {});
		}
	}

	/** Invoke a callback the plugin registered inside the worker. */
	async invoke(handlerId: string, args: unknown[] = [], timeoutMs = 30_000): Promise<any> {
		const worker = this.worker;
		if (!worker || !this.initialized) {
			throw new Error(`Plugin worker "${this.manifest.name}" is not running`);
		}
		const requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		return new Promise((resolve, reject) => {
			const timeout = setTimeout(() => {
				this.pendingRequests.delete(requestId);
				reject(new Error(`Plugin "${this.manifest.name}" handler timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			timeout.unref?.();
			this.pendingRequests.set(requestId, { resolve, reject, timeout });
			worker.postMessage({ type: 'invoke', handlerId, args, requestId });
		});
	}

	/** Run a lifecycle hook inside the worker (onEnable/onDisable/onUnload). */
	async invokeLifecycle(hook: 'onEnable' | 'onDisable' | 'onUnload', timeoutMs = 30_000): Promise<void> {
		if (!this.worker || !this.initialized) return;
		try {
			await this.invoke(`lifecycle:${hook}`, [], timeoutMs);
		} catch (error: any) {
			// A plugin without that hook has no handler registered.
			if (String(error?.message ?? '').includes('is not registered')) return;
			throw error;
		}
	}

	/** Legacy accessor kept for the loader's lifecycle calls. */
	async callMethod(method: string, _args: any[] = [], timeoutMs = 30_000): Promise<void> {
		if (method === 'onEnable' || method === 'onDisable' || method === 'onUnload') {
			return this.invokeLifecycle(method, timeoutMs);
		}
		throw new Error(`Unsupported isolated plugin method: ${method}`);
	}

	async terminate(): Promise<void> {
		this.shutdownRequested = true;
		this.failAll(new Error('Plugin worker is shutting down'));
		if (this.worker) {
			const worker = this.worker;
			this.worker = null;
			this.initialized = false;
			await worker.terminate().catch(() => {});
		}
	}
}
