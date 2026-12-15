/**
 * One process-wide SSE heartbeat timer for every long-lived SSE stream
 * (console, server events, metrics, admin events) instead of one setInterval
 * per subscriber. 25s keeps connections alive below typical proxy timeouts and
 * emits a named `ping` event for the FE half-open watchdog.
 */
const HEARTBEAT_INTERVAL_MS = 25_000;

export interface SseHeartbeatEntry {
	comment: (text: string) => void;
	push: (event: string, data: unknown) => void;
	touch: () => void;
}

const entries = new Map<symbol, SseHeartbeatEntry>();
let timer: ReturnType<typeof setInterval> | null = null;

function ensureTimer(): void {
	if (timer) return;
	timer = setInterval(() => {
		for (const [id, entry] of [...entries]) {
			try {
				entry.comment('heartbeat');
				entry.push('ping', { t: Date.now() });
				entry.touch();
			} catch {
				// Socket is dead — drop it; the route's close handler cleans up
				// the gateway subscription.
				entries.delete(id);
			}
		}
		if (entries.size === 0) stopTimer();
	}, HEARTBEAT_INTERVAL_MS);
	timer.unref?.();
}

function stopTimer(): void {
	if (!timer) return;
	clearInterval(timer);
	timer = null;
}

export function registerSseHeartbeat(entry: SseHeartbeatEntry): () => void {
	const id = Symbol('sse-heartbeat');
	entries.set(id, entry);
	ensureTimer();
	return () => {
		entries.delete(id);
		if (entries.size === 0) stopTimer();
	};
}

/** Test/observability helper. */
export function getSseHeartbeatState(): { subscribers: number; active: boolean } {
	return { subscribers: entries.size, active: timer !== null };
}
