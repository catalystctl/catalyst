/**
 * Catalyst - Input Validation Library
 *
 * Zod schemas for validating user input across the application.
 * Provides consistent validation and error messages.
 */

import { z } from 'zod';
import type { ZodIssue } from 'zod';
import { describeError } from '../utils/describe-error.js';
import { isValidPermission } from './permissions-catalog.js';
import { MAX_CPU_AFFINITY_LENGTH } from './cpu-affinity.js';
import { ErrorCodes } from '../shared-types.js';
import { apiError } from './http-error.js';

/**
 * Password complexity requirements
 * - Minimum 12 characters
 * - At least one uppercase letter
 * - At least one lowercase letter
 * - At least one number
 * - At least one special character
 */
export const passwordSchema = z.string()
  .min(12, 'Password must be at least 12 characters')
  .max(128, 'Password must be at most 128 characters')
  .regex(/[A-Z]/, 'Must contain uppercase letter')
  .regex(/[a-z]/, 'Must contain lowercase letter')
  .regex(/[0-9]/, 'Must contain number')
  .regex(/[^A-Za-z0-9]/, 'Must contain special character');

/**
 * Basic password requirements (for backwards compatibility)
 * - Minimum 8 characters
 */
export const basicPasswordSchema = z.string()
  .min(8, 'Password must be at least 8 characters');

/**
 * Email validation
 */
export const emailSchema = z.string()
  .email('Invalid email address')
  .min(1, 'Email is required')
  .max(254, 'Email is too long')
  .transform(email => email.trim().toLowerCase());

/**
 * Username validation
 * - Alphanumeric, hyphens, underscores only
 * - 3-32 characters
 */
export const usernameSchema = z.string()
  .min(3, 'Username must be at least 3 characters')
  .max(32, 'Username must be at most 32 characters')
  .regex(/^[a-zA-Z0-9_-]+$/, 'Username can only contain letters, numbers, hyphens, and underscores');

/**
 * Server name validation
 * - 1-100 characters
 * - Alphanumeric, spaces, hyphens, underscores, dots, parentheses, ampersands, apostrophes
 */
export const serverNameSchema = z.string()
  .min(1, 'Server name is required')
  .max(100, 'Server name must be at most 100 characters')
  .regex(/^[a-zA-Z0-9\-_ .()&']+$/, 'Server name can only contain letters, numbers, spaces, hyphens, underscores, dots, parentheses, ampersands, and apostrophes');

/**
 * Server environment map.
 *
 * Empty is a legitimate value: an imported egg declares optional variables as
 * `"default_value": ""` (160 of the 167 upstream eggs have at least one), and a
 * user clearing an optional variable in the variables tab stores `""` too. The
 * panel round-trips the whole map — changing the image variant or saving the
 * env editor sends it back — so requiring `min(1)` per value made every such
 * server un-editable, surfacing only "Invalid request body".
 *
 * Non-string scalars are coerced rather than rejected: legacy Pterodactyl
 * migration rows stored numbers/booleans, and an environment map only ever
 * holds strings downstream. Objects and arrays stay rejected.
 */
export const serverEnvironmentSchema = z.record(
  z.string(),
  z
    .union([z.string(), z.number(), z.boolean(), z.null()])
    .transform((value) => (value === null ? '' : String(value)))
    // Bounds run after the coercion so a long value still reports the
    // translatable VALIDATION_TOO_LONG code (a refine() would become
    // VALIDATION_CUSTOM, which the client cannot translate).
    .pipe(z.string().max(4096)),
);

/**
 * Network modes a server may run under. Shared by create/clone/update so a new
 * mode only has to be added here. Declared before its first use because the
 * schemas evaluate it at module load.
 */
export const SERVER_NETWORK_MODES = ['bridge', 'macvlan', 'host', 'mc-lan-static', 'mc-lan-dynamic'] as const;
/** @deprecated name kept for existing importers — use SERVER_NETWORK_MODES. */
export const CLONE_NETWORK_MODES = SERVER_NETWORK_MODES;

/**
 * Database quota a server may be granted. Shared by create/clone/update: the
 * update route accepted 1024 while create and clone accepted 1048576, so the
 * same value could be rejected by one endpoint and stored by another.
 */
const databaseAllocationSchema = z.number().int().min(0).max(1024).optional();

/**
 * Storage resize body. The route used to read `allocatedDiskMb` off an untyped
 * body with only a `> 0` check, so a string reached the agent as the quota.
 */
export const storageResizeSchema = z.object({
  allocatedDiskMb: z.number().int().min(1024).max(1048576),
});

/**
 * CPU pinning mask (cpuset grammar, e.g. "0-3,6"). MAX length only: the
 * grammar and the bounds are owned by `lib/cpu-affinity.ts`, which the routes
 * run so a bad mask comes back as CPU_AFFINITY_INVALID naming the value —
 * "Invalid request body" would not tell an operator which mask was refused.
 * "" and null both mean "no pinning"; a form round-trips "".
 */
export const cpuAffinitySchema = z.string().max(MAX_CPU_AFFINITY_LENGTH).nullable().optional();

/**
 * Server creation validation
 */
export const serverCreateSchema = z.object({
  name: serverNameSchema,
  description: z.string().max(500).optional(),
  templateId: z.string().min(1, 'Template ID is required'),
  nodeId: z.string().min(1, 'Node ID is required'),
  locationId: z.string().min(1, 'Location ID is required'),
  ownerId: z.string().min(1).optional(),
  environment: serverEnvironmentSchema.optional().default({}),
  portBindings: z.record(z.string(), z.number().int().min(1).max(65535)).optional().default({}),
  primaryPort: z.number().int().min(1).max(65535),
  primaryIp: z.string().max(45).nullable().optional(),
  allocationId: z.string().min(1).optional(),
  allocatedMemoryMb: z.number().int().min(512).max(131072),
  allocatedCpuCores: z.number().int().min(1).max(128),
  allocatedDiskMb: z.number().int().min(1024).max(1048576),
  cpuAffinity: cpuAffinitySchema,
  backupAllocationMb: z.number().int().min(0).max(1048576).optional(),
  databaseAllocation: databaseAllocationSchema,
  networkMode: z.enum(SERVER_NETWORK_MODES).default('mc-lan-static'),
});


/**
 * Clone modes:
 * - `full`          configuration + the entire server data directory
 * - `configuration` configuration only; a fresh template install runs
 */
export const cloneModeSchema = z.enum(['full', 'configuration']);

/** Portable configuration surfaces a clone may include. */
const cloneIncludeFields = {
  includeAccess: z.boolean().default(true),
  includeRoleGrants: z.boolean().default(true),
  includeScheduledTasks: z.boolean().default(false),
  includeDatabases: z.boolean().default(false),
  /** Undefined → true for a full clone, false for a configuration clone. */
  includeInstalledMods: z.boolean().optional(),
};

/** Resource/policy overrides shared by preflight and submit. */
const cloneOverrideFields = {
  name: serverNameSchema.optional(),
  description: z.string().max(500).optional(),
  allocatedMemoryMb: z.number().int().min(512).max(131072).optional(),
  allocatedCpuCores: z.number().int().min(1).max(128).optional(),
  allocatedDiskMb: z.number().int().min(1024).max(1048576).optional(),
  allocatedSwapMb: z.number().int().min(0).max(131072).optional(),
  ioWeight: z.number().int().min(10).max(1000).optional(),
  cpuAffinity: cpuAffinitySchema,
  backupAllocationMb: z.number().int().min(0).max(1048576).optional(),
  databaseAllocation: databaseAllocationSchema,
  environment: serverEnvironmentSchema.optional(),
  ownerId: z.string().min(1).optional(),
  allocationId: z.string().min(1).optional(),
  networkMode: z.enum(SERVER_NETWORK_MODES).optional(),
  backupStorageMode: z.enum(['local', 's3', 'stream']).optional(),
  /** Admin-only: carry S3/SFTP backup credentials to the clone. */
  copyBackupCredentials: z.boolean().default(false),
  ...cloneIncludeFields,
};

/**
 * Preflight: resolve + validate a clone without writing anything. Returns the
 * node-specific change set the user must review and confirm.
 */
export const serverClonePreflightSchema = z.object({
  mode: cloneModeSchema,
  targetNodeId: z.string().min(1, 'Target node ID is required'),
  ...cloneOverrideFields,
});

/**
 * Server clone submit validation.
 *
 * `mode` is optional for backwards compatibility: a request that only sends the
 * legacy `copyFiles` boolean is mapped to `full`/`configuration`. Cross-node
 * clones must present the `preflightId` (and echoed `fingerprint`) issued by
 * `POST /:serverId/clone/preflight`.
 */
export const serverCloneSchema = z.object({
  mode: cloneModeSchema.optional(),
  nodeId: z.string().min(1, 'Node ID is required').optional(),
  /**
   * Alias for `nodeId` using the preflight's field name. Clients that reuse the
   * exact preflight payload for the submit call (the clone dialog does) send
   * `targetNodeId`; without this the key was stripped and the route silently
   * fell back to the source node, failing the fingerprint check with
   * CLONE_PREFLIGHT_STALE on every cross-node clone.
   */
  targetNodeId: z.string().min(1).optional(),
  /** Deprecated alias for `mode: 'full' | 'configuration'`. */
  copyFiles: z.boolean().optional(),
  preflightId: z.string().min(1).optional(),
  fingerprint: z.string().min(8).optional(),
  acknowledgedWarnings: z.array(z.string().min(1)).default([]),
  ...cloneOverrideFields,
});

/**
 * Server update validation
 */
export const serverUpdateSchema = z.object({
  name: serverNameSchema.optional(),
  description: z.string().max(500).optional(),
  environment: serverEnvironmentSchema.optional(),
  // Startup-command edits arrive from ServerDetailsPage as a string or null.
  startupCommand: z.string().max(4096).nullable().optional(),
  portBindings: z.record(z.string(), z.number().int().min(1).max(65535)).optional(),
  allocatedMemoryMb: z.number().int().min(512).max(131072).optional(),
  allocatedCpuCores: z.number().int().min(1).max(128).optional(),
  allocatedDiskMb: z.number().int().min(1024).max(1048576).optional(),
  cpuAffinity: cpuAffinitySchema,
  backupAllocationMb: z.number().int().min(0).max(1048576).optional(),
  databaseAllocation: databaseAllocationSchema,
  primaryPort: z.number().int().min(1).max(65535).optional(),
  primaryIp: z.string().max(45).nullable().optional(),
  allocationId: z.string().max(64).optional(),
  networkMode: z.enum(SERVER_NETWORK_MODES).optional(),
});

/**
 * File operation validation
 */
export const filePathSchema = z.string()
  .min(1, 'Path is required')
  .max(4096, 'Path is too long')
  .refine(path => !path.includes('..'), 'Path cannot contain ".."')
  .refine(path => !path.includes('\0'), 'Path cannot contain null bytes');

/**
 * File content validation
 */
export const fileContentSchema = z.string()
  .max(10 * 1024 * 1024, 'File content too large (max 10MB)');

/**
 * Backup name validation
 */
export const backupNameSchema = z.string()
  .min(1, 'Backup name is required')
  .max(255, 'Backup name must be at most 255 characters')
  .regex(/^[a-zA-Z0-9-_. ]+$/, 'Backup name can only contain letters, numbers, spaces, hyphens, underscores, and dots');

/**
 * API key name validation
 */
export const apiKeyNameSchema = z.string()
  .min(1, 'API key name is required')
  .max(100, 'API key name must be at most 100 characters');

/**
 * Permission validation
 */
/**
 * Permission strings:
 * - "*" — global wildcard
 * - "resource.action" — unscoped (e.g. server.read)
 * - "resource.action:resourceId" — scoped (e.g. node.delete:node_abc)
 * Validated against the catalog (isValidPermission); legacy split values
 * (e.g. apikey.manage) stay accepted during the alias window.
 */
export const permissionSchema = z.string()
  .refine(
    (value) => isValidPermission(value),
    { message: 'Permission must be "*", a known permission, or "permission:resourceId"' },
  );

/**
 * Role validation
 */
export const roleCreateSchema = z.object({
  name: z.string()
    .min(1, 'Role name is required')
    .max(100, 'Role name must be at most 100 characters')
    .regex(/^[a-zA-Z0-9-_]+$/, 'Role name can only contain letters, numbers, hyphens, and underscores'),
  description: z.string().max(500).optional(),
  permissions: z.array(permissionSchema).min(1, 'At least one permission is required'),
});

/**
 * User registration validation
 */
export const userRegistrationSchema = z.object({
  email: emailSchema,
  username: usernameSchema,
  password: passwordSchema, // Using complex password requirements
});

/**
 * User login validation
 */
export const userLoginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, 'Password is required'),
  rememberMe: z.boolean().optional().default(false),
});

/**
 * Password change validation
 */
export const passwordChangeSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: passwordSchema,
  revokeOtherSessions: z.boolean().optional().default(false),
});

/**
 * Validation middleware factory
 * Creates a middleware that validates request body against a schema
 */
export const validateRequestBody = <T extends z.ZodSchema>(
  schema: T
) => {
  return async (request: any, reply: any) => {
    try {
      request.body = schema.parse(request.body);
    } catch (error) {
      // Always carry the stable code and the field-level details. Without them
      // the panel could only show the bare "Invalid request body" in every
      // locale, which made a real schema/client mismatch undiagnosable (see
      // the empty-environment-value regression this file's environment schema
      // documents).
      if (error instanceof z.ZodError) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid request body', {
          details: formatZodIssues(error.issues),
        });
      }
      return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid request body', {
        details: describeError(error),
      });
    }
  };
};

/**
 * Validation middleware for query parameters
 */
export const validateRequestQuery = <T extends z.ZodSchema>(
  schema: T
) => {
  return async (request: any, reply: any) => {
    try {
      request.query = schema.parse(request.query);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid request query', {
          details: formatZodIssues(error.issues),
        });
      }
      return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid request query', {
        details: describeError(error),
      });
    }
  };
};

/**
 * Validation middleware for route parameters
 */
export const validateRequestParams = <T extends z.ZodSchema>(
  schema: T
) => {
  return async (request: any, reply: any) => {
    try {
      request.params = schema.parse(request.params);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid request parameters', {
          details: formatZodIssues(error.issues),
        });
      }
      return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid request parameters', {
        details: describeError(error),
      });
    }
  };
};

export interface ValidationIssueDetail {
  field: string;
  message: string;
  /** Stable rule code the client can translate (VALIDATION_TOO_SMALL, …). */
  code: string;
  /** Values for the localized message (min/max/format). */
  params?: Record<string, unknown>;
}

/**
 * Format Zod v4 issues into a serializable array for API responses, with a
 * stable code per issue so the frontend can translate validation errors.
 */
/**
 * Explicit map from every Zod issue code to the stable translation key the
 * frontend loads from the `validation` namespace. Adding a Zod issue code is
 * a compile error until it is mapped and translated in all four locales (see
 * the validation-catalog test).
 */
export const ZOD_ISSUE_TO_VALIDATION_CODE: Record<ZodIssue['code'], string> = {
  invalid_type: 'VALIDATION_INVALID_TYPE',
  too_big: 'VALIDATION_TOO_BIG',
  too_small: 'VALIDATION_TOO_SMALL',
  invalid_format: 'VALIDATION_INVALID_FORMAT',
  not_multiple_of: 'VALIDATION_NOT_MULTIPLE_OF',
  unrecognized_keys: 'VALIDATION_UNRECOGNIZED_KEYS',
  invalid_union: 'VALIDATION_INVALID_UNION',
  invalid_key: 'VALIDATION_INVALID_KEY',
  invalid_element: 'VALIDATION_INVALID_ELEMENT',
  invalid_value: 'VALIDATION_INVALID_VALUE',
  custom: 'VALIDATION_CUSTOM',
};

export function formatZodIssues(issues: ZodIssue[]): ValidationIssueDetail[] {
  return issues.map(issue => {
    const raw = issue as unknown as {
      minimum?: unknown;
      maximum?: unknown;
      validation?: unknown;
      format?: unknown;
      origin?: unknown;
      divisor?: unknown;
      keys?: unknown;
    };
    const params: Record<string, unknown> = {};
    if (typeof raw.minimum === 'number') params.min = raw.minimum;
    if (typeof raw.maximum === 'number') params.max = raw.maximum;
    if (typeof raw.validation === 'string') params.format = raw.validation;
    if (typeof raw.format === 'string') params.format = raw.format;
    if (typeof raw.divisor === 'number') params.divisor = raw.divisor;
    if (Array.isArray(raw.keys)) params.keys = raw.keys.join(', ');
    // String length and numeric bounds share the zod code `too_small`/`too_big`
    // but read differently ("8 characters" vs "512"), so they get their own
    // catalog entries.
    const isLength = raw.origin === 'string';
    const code =
      issue.code === 'too_small' && isLength
        ? 'VALIDATION_TOO_SHORT'
        : issue.code === 'too_big' && isLength
          ? 'VALIDATION_TOO_LONG'
          : (ZOD_ISSUE_TO_VALIDATION_CODE[issue.code] ?? 'VALIDATION_CUSTOM');
    return {
      field: issue.path.join('.'),
      message: issue.message,
      code,
      ...(Object.keys(params).length > 0 ? { params } : {}),
    };
  });
}

/**
 * Sanitize user input to prevent XSS
 * Removes HTML tags and special characters
 */
export const sanitizeInput = (input: string): string => {
  // Strip all angle brackets in a single pass — no intermediate string can contain <script
  return input.replace(/[<>]/g, '').trim();
};

/**
 * Sanitize object values recursively
 */
export const sanitizeObject = <T extends Record<string, any>>(obj: T): T => {
  const sanitized: any = {};
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === 'string') {
      sanitized[key] = sanitizeInput(value);
    } else if (typeof value === 'object' && value !== null) {
      sanitized[key] = sanitizeObject(value);
    } else {
      sanitized[key] = value;
    }
  }
  return sanitized;
};
