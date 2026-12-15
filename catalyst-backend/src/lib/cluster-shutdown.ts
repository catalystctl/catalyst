/**
 * Cluster primary shutdown coordination (audit finding P1).
 *
 * With WORKERS>0 the primary process is PID 1 of the backend container. On
 * SIGTERM/SIGINT it must forward SIGTERM to every worker, wait (bounded) for
 * them to finish their own graceful teardown, and only then exit. Workers that
 * do not exit within the timeout are SIGKILLed so the container stop still
 * completes inside the orchestrator's grace period.
 */
export type ClusterSignal = "SIGTERM" | "SIGINT" | "SIGKILL";

export interface ClusterWorkerHandle {
	pid?: number;
	kill: (signal: ClusterSignal) => void;
}

export interface ClusterPrimaryShutdownDeps {
	getWorkers: () => ClusterWorkerHandle[];
	/** Subscribe to worker exits; the listener fires with the exited worker pid. */
	onWorkerExit: (listener: (worker: { pid?: number }) => void) => void;
	exit: (code: number) => void;
	/** How long to wait for workers after forwarding SIGTERM. */
	timeoutMs?: number;
	log?: (message: string) => void;
	errorLog?: (message: string) => void;
}

export function createClusterPrimaryShutdown(
	deps: ClusterPrimaryShutdownDeps,
): (reason: string) => void {
	let started = false;
	const timeoutMs = deps.timeoutMs ?? 17_000;
	const log = deps.log ?? ((message: string) => console.warn(message));
	const errorLog = deps.errorLog ?? ((message: string) => console.error(message));

	return (reason: string): void => {
		if (started) return;
		started = true;

		const workers = deps.getWorkers();
		const remainingPids = new Set<number | undefined>(workers.map((worker) => worker.pid));
		let finished = false;
		// Assigned once below, but finish() (defined first) captures it.
		// eslint-disable-next-line prefer-const
		let timer: ReturnType<typeof setTimeout> | undefined;

		const finish = (code: number): void => {
			if (finished) return;
			finished = true;
			if (timer) clearTimeout(timer);
			deps.exit(code);
		};

		if (workers.length === 0) {
			log(`[cluster] ${reason}: no workers to stop; exiting primary.`);
			finish(0);
			return;
		}

		deps.onWorkerExit((worker) => {
			if (finished) return;
			remainingPids.delete(worker.pid);
			if (remainingPids.size <= 0) {
				log(`[cluster] ${reason}: all workers exited; exiting primary.`);
				finish(0);
			}
		});

		timer = setTimeout(() => {
			if (finished) return;
			errorLog(
				`[cluster] ${reason}: workers did not exit within ${timeoutMs}ms — sending SIGKILL to ${remainingPids.size} worker(s).`,
			);
			for (const worker of workers) {
				if (!remainingPids.has(worker.pid)) continue;
				try {
					worker.kill("SIGKILL");
				} catch {
					/* already gone */
				}
			}
			finish(1);
		}, timeoutMs);
		(timer as { unref?: () => void }).unref?.();

		log(
			`[cluster] ${reason}: forwarding SIGTERM to ${workers.length} worker(s), waiting up to ${timeoutMs}ms.`,
		);
		for (const worker of workers) {
			try {
				worker.kill("SIGTERM");
			} catch {
				/* already gone */
			}
		}
	};
}
