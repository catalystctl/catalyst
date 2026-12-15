/**
 * Ordered graceful shutdown with a bounded total timeout (audit finding P1).
 *
 * Each step runs in order; a failing step is logged and teardown continues so
 * one broken subsystem cannot block the others. If the total timeout elapses,
 * the current step is abandoned, the caller's `onTimeout` force-close hook
 * runs, and the process exits non-zero.
 */
export interface ShutdownLogFields {
	[key: string]: unknown;
}

export interface ShutdownLogger {
	info: (obj: ShutdownLogFields | string, msg?: string) => void;
	error: (obj: ShutdownLogFields | string, msg?: string) => void;
}

export interface ShutdownStep {
	name: string;
	run: () => void | Promise<void>;
	/** Optional per-step bound (capped by the remaining total timeout). */
	timeoutMs?: number;
}

export interface ShutdownRunnerOptions {
	steps: ShutdownStep[];
	timeoutMs: number;
	logger: ShutdownLogger;
	/** Defaults to process.exit. */
	exit?: (code: number) => void;
	/** Forced cleanup invoked before exiting after a timeout. */
	onTimeout?: () => void;
}

export interface ShutdownResult {
	ok: boolean;
	timedOut: boolean;
	durationMs: number;
	completed: string[];
	failed: string[];
	timedOutStep?: string;
}

export function createShutdownRunner(
	options: ShutdownRunnerOptions,
): (signal: string) => Promise<ShutdownResult> {
	let started = false;
	let inFlight: Promise<ShutdownResult> | null = null;
	const exit = options.exit ?? ((code: number) => process.exit(code));

	const run = async (signal: string): Promise<ShutdownResult> => {
		const startedAt = Date.now();
		const deadline = startedAt + Math.max(1, options.timeoutMs);
		const completed: string[] = [];
		const failed: string[] = [];
		let timedOut = false;
		let timedOutStep: string | undefined;

		options.logger.info(
			{
				signal,
				timeoutMs: options.timeoutMs,
				steps: options.steps.map((step) => step.name),
			},
			"Received shutdown signal — starting graceful teardown",
		);

		for (const step of options.steps) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				timedOut = true;
				timedOutStep = step.name;
				break;
			}
			const stepStart = Date.now();
			const stepTimeout = step.timeoutMs
				? Math.min(remaining, Math.max(1, step.timeoutMs))
				: remaining;
			options.logger.info({ signal, step: step.name }, `Shutdown step started: ${step.name}`);
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				const stepPromise = Promise.resolve().then(step.run);
				const timeoutPromise = new Promise<"timeout">((resolve) => {
					timer = setTimeout(() => resolve("timeout"), stepTimeout);
					(timer as { unref?: () => void }).unref?.();
				});
				const outcome = await Promise.race([
					stepPromise.then(() => "done" as const),
					timeoutPromise,
				]);
				if (outcome === "timeout") {
					timedOut = true;
					timedOutStep = step.name;
					options.logger.error(
						{
							signal,
							step: step.name,
							durationMs: Date.now() - stepStart,
							timeoutMs: stepTimeout,
						},
						`Shutdown step timed out: ${step.name}`,
					);
				} else {
					completed.push(step.name);
					options.logger.info(
						{ signal, step: step.name, durationMs: Date.now() - stepStart },
						`Shutdown step complete: ${step.name}`,
					);
				}
			} catch (error) {
				failed.push(step.name);
				options.logger.error(
					{
						signal,
						step: step.name,
						err: error instanceof Error ? error.message : String(error),
						durationMs: Date.now() - stepStart,
					},
					`Shutdown step failed: ${step.name}`,
				);
			} finally {
				if (timer) clearTimeout(timer);
			}
			if (timedOut) break;
		}

		if (timedOut) {
			try {
				options.onTimeout?.();
			} catch {
				/* best effort */
			}
		}
		const durationMs = Date.now() - startedAt;
		const result: ShutdownResult = {
			ok: !timedOut,
			timedOut,
			durationMs,
			completed,
			failed,
			...(timedOutStep ? { timedOutStep } : {}),
		};
		if (timedOut) {
			options.logger.error(
				{ signal, durationMs, completed, failed, timedOutStep },
				"Graceful shutdown timed out — forcing exit",
			);
		} else {
			options.logger.info(
				{ signal, durationMs, completed, failed },
				"Graceful shutdown complete",
			);
		}
		exit(timedOut ? 1 : 0);
		return result;
	};

	return (signal: string): Promise<ShutdownResult> => {
		if (started && inFlight) return inFlight;
		started = true;
		inFlight = run(signal).catch((error) => {
			options.logger.error(
				{ signal, err: error instanceof Error ? error.message : String(error) },
				"Graceful shutdown crashed — forcing exit",
			);
			try {
				options.onTimeout?.();
			} catch {
				/* best effort */
			}
			exit(1);
			return { ok: false, timedOut: true, durationMs: 0, completed: [], failed: [] };
		});
		return inFlight;
	};
}
