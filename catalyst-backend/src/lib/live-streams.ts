/**
 * Registry of open long-lived streaming responses (SSE).
 *
 * A reverse proxy (and Node's HTTP server) hold these connections open
 * indefinitely, so `app.close()` cannot finish until they are closed. Every
 * SSE stream opened through `openSseStream` registers itself here and is
 * destroyed first during graceful shutdown.
 */
export interface TrackedLiveStream {
	destroy: () => void;
}

const streams = new Set<TrackedLiveStream>();

/** Register a live stream; returns an idempotent unregister function. */
export function trackLiveStream(stream: TrackedLiveStream): () => void {
	streams.add(stream);
	return () => {
		streams.delete(stream);
	};
}

/** Close every tracked live stream; returns how many were destroyed. */
export function closeLiveStreams(): number {
	const count = streams.size;
	for (const stream of [...streams]) {
		streams.delete(stream);
		try {
			stream.destroy();
		} catch {
			/* socket already gone */
		}
	}
	return count;
}

export function liveStreamCount(): number {
	return streams.size;
}
