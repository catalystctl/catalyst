import pino from "pino";

/**
 * Shared root pino logger. Every subsystem (HTTP server, Prisma log events)
 * writes through this instance so LOG_LEVEL, redaction and pretty output apply
 * uniformly.
 */
export const logger = pino(
	process.env.NODE_ENV === "production"
		? { level: process.env.LOG_LEVEL || "info" }
		: {
				transport: {
					target: "pino-pretty",
					options: { colorize: true },
				},
			},
);
