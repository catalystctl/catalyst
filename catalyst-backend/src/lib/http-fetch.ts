export const DEFAULT_EXTERNAL_FETCH_TIMEOUT_MS = 10_000;

export type FetchWithTimeoutInit = NonNullable<Parameters<typeof fetch>[1]> & {
	timeoutMs?: number;
};

/**
 * Wrap global fetch with an AbortSignal timeout so a stalled external
 * provider (Modrinth/CurseForge/GitHub/etc.) cannot hang a request handler
 * forever. A caller-provided signal is combined with the timeout signal.
 */
export function fetchWithTimeout(
	input: string | URL | Request,
	init: FetchWithTimeoutInit = {},
): Promise<Response> {
	const { timeoutMs = DEFAULT_EXTERNAL_FETCH_TIMEOUT_MS, signal: callerSignal, ...rest } = init;
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const signal = callerSignal
		? AbortSignal.any([callerSignal, timeoutSignal])
		: timeoutSignal;
	return fetch(input, { ...rest, signal });
}
