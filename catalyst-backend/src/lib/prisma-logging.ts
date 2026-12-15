import type { Logger } from "pino";

/** Prisma log definitions routed as events instead of raw stdout/stderr. */
export const PRISMA_LOG_OPTIONS = [
	{ emit: "event" as const, level: "warn" as const },
	{ emit: "event" as const, level: "error" as const },
];

/**
 * Forward Prisma warn/error log events through the shared pino logger so they
 * honor LOG_LEVEL, request context and formatting instead of bypassing it.
 */
export function attachPrismaLogging(
	client: { $on: (event: "warn" | "error", callback: (event: any) => void) => unknown },
	logger: Logger,
): void {
	client.$on("warn", (event) => {
		logger.warn(
			{ prisma: { target: event?.target, message: event?.message } },
			event?.message || "prisma warning",
		);
	});
	client.$on("error", (event) => {
		logger.error(
			{ prisma: { target: event?.target, message: event?.message } },
			event?.message || "prisma error",
		);
	});
}
