import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { captureSystemError } from '../services/error-logger.js';

/**
 * Zod response validation for routes that already publish a stable contract.
 *
 * Validates in Fastify's `preSerialization` hook so a response that drifts from
 * its schema fails loudly (500) instead of silently feeding clients a shape
 * they cannot parse. The parsed result is discarded: serialization still uses
 * the original payload (BigInt-safe `serialize()` output and extra fields are
 * untouched).
 */
export class ResponseValidationError extends Error {
  readonly statusCode = 500;
  readonly code = 'RESPONSE_VALIDATION_FAILED';
  readonly issues: string[];

  constructor(readonly schemaName: string, issues: string[]) {
    super(`Response failed ${schemaName} validation: ${issues.join('; ')}`);
    this.name = 'ResponseValidationError';
    this.issues = issues;
  }
}

export type ResponseViolationReporter = (error: ResponseValidationError) => void;

export function validateResponse<T>(
  schema: z.ZodType<T>,
  payload: unknown,
  schemaName: string,
  report: ResponseViolationReporter = defaultReporter,
): T {
  const parsed = schema.safeParse(payload);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map(
    (issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`,
  );
  const error = new ResponseValidationError(schemaName, issues);
  report(error);
  throw error;
}

function defaultReporter(error: ResponseValidationError): void {
  void captureSystemError({
    level: 'error',
    component: 'ResponseValidation',
    message: error.message,
    metadata: { schema: error.schemaName, issues: error.issues },
  }).catch(() => {});
}

export function validatedResponse<T>(
  schema: z.ZodType<T>,
  schemaName: string,
  report?: ResponseViolationReporter,
) {
  return async (
    _request: FastifyRequest,
    _reply: FastifyReply,
    payload: unknown,
  ): Promise<unknown> => {
    // Error responses have their own problem-details contract; only 2xx
    // payloads are described by the route's success schema.
    if (_reply.statusCode < 200 || _reply.statusCode >= 300) return payload;
    if (payload === null || typeof payload !== 'object' || Buffer.isBuffer(payload)) {
      return payload;
    }
    validateResponse(schema, payload, schemaName, report);
    return payload;
  };
}

/** `{ success: true, ... }` with no required data field. */
export const successOnlySchema = z
  .object({ success: z.literal(true) })
  .passthrough();

/** `{ success: true, data: { ... } }`. */
export const successDataObjectSchema = z
  .object({
    success: z.literal(true),
    data: z.record(z.string(), z.unknown()),
  })
  .passthrough();

/** `{ success: true, data: unknown[] }`. */
export const successDataArraySchema = z
  .object({
    success: z.literal(true),
    data: z.array(z.unknown()),
  })
  .passthrough();

/** `{ success: true, data: string[] }`. */
export const successDataStringArraySchema = z
  .object({
    success: z.literal(true),
    data: z.array(z.string()),
  })
  .passthrough();

/** `{ success: true, message: string }`. */
export const successMessageSchema = z
  .object({
    success: z.literal(true),
    message: z.string(),
  })
  .passthrough();

/** API-key detail/create/update response. */
export const apiKeyEnvelopeSchema = z
  .object({
    success: z.literal(true),
    data: z
      .object({
        id: z.string(),
        name: z.string().nullable().optional(),
      })
      .passthrough(),
  })
  .passthrough();

/** API-key list response. */
export const apiKeyListEnvelopeSchema = z
  .object({
    success: z.literal(true),
    data: z.array(
      z
        .object({
          id: z.string(),
          name: z.string().nullable().optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

/** Admin system health payload. */
export const adminHealthResponseSchema = z
  .object({
    status: z.enum(['healthy', 'degraded']),
    database: z.enum(['connected', 'disconnected']),
    nodes: z.object({
      total: z.number(),
      online: z.number(),
      offline: z.number(),
      stale: z.number(),
    }),
    timestamp: z.string(),
  })
  .passthrough();
