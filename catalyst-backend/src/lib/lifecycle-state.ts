/**
 * Process lifecycle state shared by probes and the signal handlers.
 *
 * `/livez` answers 503 while a graceful shutdown is draining so orchestration
 * stops routing new traffic to this instance.
 */
let shuttingDown = false;

export function markShuttingDown(): void {
	shuttingDown = true;
}

export function isShuttingDown(): boolean {
	return shuttingDown;
}

/** Test helper: reset the process-wide flag between cases. */
export function resetShuttingDownForTests(): void {
	shuttingDown = false;
}
