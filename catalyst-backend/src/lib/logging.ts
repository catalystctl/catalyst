/**
 * Shared pino logger construction (audit finding O2).
 *
 * Logs are a leak surface: request lines carry `?token=` credentials on agent
 * routes, error metadata can hold API keys/DB URLs, and headers carry bearer
 * tokens and cookies. Every pino instance in the backend is built here so the
 * redaction policy is consistent:
 *   - `redact` paths censor well-known secret fields at serialization time;
 *   - `formatters.log` deep-redacts merge objects (sensitive keys and embedded
 *     bearer/query/key-value secrets), preserving Error stacks with scrubbed
 *     text instead of dropping them;
 *   - the `req` serializer strips the query string so an access log line never
 *     records `?token=...`.
 */
import pino from "pino";
import type { DestinationStream, Logger, LoggerOptions } from "pino";
import { isSensitiveKey, redactLogText, redactUrlForLog } from "./secret-redaction.js";
import { traceLogFields } from "./tracing.js";

export const LOG_CENSOR = "[REDACTED]";

/** Pino redact paths — defense in depth alongside `formatters.log`. */
export const LOG_REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  'req.headers["set-cookie"]',
  'res.headers["set-cookie"]',
  "headers.authorization",
  "headers.cookie",
  "headers['set-cookie']",
  "*.password",
  "*.passwd",
  "*.pwd",
  "*.token",
  "*.secret",
  "*.apiKey",
  "*.api_key",
  "*.authorization",
  "*.cookie",
  "metadata.*",
  "opts.metadata",
  "opts.metadata.*",
];

/**
 * Fastify request serializer: same fields Fastify logs by default, minus the
 * query string (which may carry `?token=` credentials).
 */
export function serializeLogRequest(req: {
  method?: string;
  url?: string;
  host?: string;
  ip?: string;
  headers?: Record<string, unknown>;
  socket?: { remotePort?: number };
}): Record<string, unknown> {
  const rawUrl = typeof req?.url === "string" ? req.url : undefined;
  return {
    method: req?.method,
    url: rawUrl === undefined ? undefined : redactUrlForLog(rawUrl),
    version: req?.headers?.["accept-version"],
    host: req?.host,
    remoteAddress: req?.ip,
    remotePort: req?.socket?.remotePort,
  };
}

function redactErrorForLog(error: Error): Record<string, unknown> {
  const out: Record<string, unknown> = {
    type: error.name || "Error",
    message: redactLogText(error.message ?? ""),
  };
  if (error.stack) out.stack = redactLogText(error.stack);
  for (const [key, value] of Object.entries(error as unknown as Record<string, unknown>)) {
    if (isSensitiveKey(key)) {
      out[key] = LOG_CENSOR;
    } else {
      out[key] = redactLogValue(value, 2, new WeakSet());
    }
  }
  return out;
}

function redactLogValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactLogText(value);
  if (typeof value !== "object") return value;
  if (value instanceof Error) return redactErrorForLog(value);
  if (value instanceof Date || value instanceof RegExp || Buffer.isBuffer(value)) return value;
  if (value instanceof URL) return redactLogText(value.toString());
  if (depth > 6) return LOG_CENSOR;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((entry) => redactLogValue(entry, depth + 1, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveKey(key)) {
      out[key] = LOG_CENSOR;
      continue;
    }
    out[key] = redactLogValue(entry, depth + 1, seen);
  }
  return out;
}

/** Deep-redact a pino merge object before serialization. */
export function redactLogObject(object: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(object)) {
    // Fastify request/reply objects carry their fields on prototype getters;
    // pino's own serializers (req strips the query string) must see them
    // untouched instead of our deep clone dropping everything.
    if (key === "req" || key === "res") {
      out[key] = value;
      continue;
    }
    if (isSensitiveKey(key)) {
      out[key] = LOG_CENSOR;
      continue;
    }
    out[key] = redactLogValue(value, 1, new WeakSet());
  }
  return out;
}

export interface CreateLoggerOptions {
  base?: Record<string, unknown>;
  destination?: DestinationStream;
  pretty?: boolean;
  level?: string;
  mixin?: () => Record<string, unknown>;
}

/** Build the shared pino options (exported for tests and child loggers). */
export function buildLoggerOptions(options: CreateLoggerOptions = {}): LoggerOptions {
  const level = options.level ?? process.env.LOG_LEVEL ?? "info";
  const usePretty =
    options.pretty ?? (process.env.NODE_ENV !== "production" && !options.destination);
  const opts: LoggerOptions = {
    level,
    redact: { paths: LOG_REDACT_PATHS, censor: LOG_CENSOR },
    serializers: {
      // Keep Fastify's error serializer while replacing the request one.
      err: pino.stdSerializers.err,
      req: serializeLogRequest as never,
    },
    formatters: {
      log: (object) => redactLogObject(object),
    },
  };
  if (options.base) opts.base = options.base;
  // Every log line inside an active OpenTelemetry span carries trace_id/span_id.
  opts.mixin = options.mixin ?? (traceLogFields as never);
  if (usePretty) {
    opts.transport = {
      target: "pino-pretty",
      options: { colorize: true },
    };
  }
  return opts;
}

export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const opts = buildLoggerOptions(options);
  return options.destination ? pino(opts, options.destination) : pino(opts);
}
