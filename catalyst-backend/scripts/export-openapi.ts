#!/usr/bin/env npx tsx
/**
 * OpenAPI Exporter — authoritative API contract generator.
 *
 * Scans `src/routes/` for Fastify route registrations and emits an
 * OpenAPI 3.1 document. No database, Redis, or running server required:
 * everything comes from static analysis of the route sources.
 *
 * What is captured per route:
 * - HTTP method + full path (`:param` segments become `{param}`).
 * - Summary/description and Fastify schema metadata declared on the registration.
 * - Auth requirement from `preHandler` middleware (`authenticate`,
 *   `require*` permission guards, agent key verification).
 * - Referenced `ErrorCodes.*` values found in the route handler block.
 * - Examples for the published request/response contracts (`EXAMPLES`,
 *   `RESPONSE_EXAMPLES`) and a placeholder uuid for `{...Id}` path parameters.
 * - `x-catalyst.bodyUndocumented` on write operations that declare no body.
 * - Tags derived deterministically from the URL's API section
 *   (see `tagFor()` — grouping rule, keep it stable).
 *
 * Schemas are copied only when a route declares a literal Fastify `schema`
 * object. Handler-local Zod parsing is deliberately not guessed: inventing
 * field lists from filenames or destructuring would fabricate the contract.
 *
 * Run:   pnpm --filter catalyst-backend run openapi:export
 * Check: pnpm --filter catalyst-backend run openapi:check  (fails when the
 *        committed document no longer matches the route source)
 * Out:   ../api/openapi.json  (repo-relative override: --out <path>)
 */

import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ErrorCodes } from '../src/lib/error-codes/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const routesDir = resolve(__dirname, '../src/routes');
const sourceDir = resolve(__dirname, '../src');

const args = process.argv.slice(2);
const outFlag = args.indexOf('--out');
const outPath = outFlag >= 0 && args[outFlag + 1]
  ? resolve(args[outFlag + 1])
  : resolve(__dirname, '../../api/openapi.json');
/** `--check` compares the committed document against a fresh export instead of
 *  writing. Source line numbers are ignored: they move whenever a route file is
 *  edited above a registration and would make the gate noise, not signal. */
const checkOnly = args.includes('--check');

const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'] as const;

/**
 * Route prefixes from src/index.ts `app.register(..., { prefix })`.
 * Files using absolute `/api/...` paths ignore this map.
 */
const PREFIXES: Record<string, string> = {
  'auth.ts': '/api/auth',
  'setup.ts': '/api/setup',
  'settings.ts': '/api/settings',
  'nodes.ts': '/api/nodes',
  'servers.ts': '/api/servers',
  'console-stream.ts': '/api/servers',
  'sse-events.ts': '/api/servers',
  'metrics-stream.ts': '/api/servers',
  'templates.ts': '/api/templates',
  'nests.ts': '/api/nests',
  'locations.ts': '/api/locations',
  'metrics.ts': '/api',
  'backups.ts': '/api/servers',
  'admin.ts': '/api/admin',
  'update.ts': '/api/admin/update',
  'admin-events.ts': '/api/admin/events',
  'roles.ts': '/api/roles',
  'rbac.ts': '/api/rbac',
  'tasks.ts': '/api/servers',
  'bulk-servers.ts': '/api/servers',
  'alerts.ts': '/api',
  'dashboard.ts': '/api/dashboard',
  'provider-keys.ts': '/api/providers',
};

interface Operation {
  file: string;
  line: number;
  summary: string;
  description: string;
  requiresAuth: boolean;
  permissions: string[];
  schema?: Record<string, unknown>;
  statusCodes: string[];
  errorCodes: string[];
  mediaTypes: string[];
  hasSuccessEnvelope: boolean;
}

type OpenApiSchema = Record<string, unknown>;

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

/**
 * Contracts for schemas which are deliberately kept local to route modules.
 * Keep these in lock-step with the Zod declarations in the referenced source
 * files; this registry is the static-export boundary and is not runtime input
 * validation.  Do not add fields which are not accepted by those schemas.
 */
const CONTRACTS: Record<string, OpenApiSchema> = {
  ServerCreate: {
    type: 'object', required: ['name', 'templateId', 'nodeId', 'locationId', 'primaryPort', 'allocatedMemoryMb', 'allocatedCpuCores', 'allocatedDiskMb'],
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 100 }, description: { type: 'string', maxLength: 500 },
      templateId: { type: 'string', minLength: 1 }, nodeId: { type: 'string', minLength: 1 }, locationId: { type: 'string', minLength: 1 }, ownerId: { type: 'string', minLength: 1 },
      environment: { type: 'object', additionalProperties: { type: 'string', minLength: 1, maxLength: 4096 }, default: {} },
      portBindings: { type: 'object', additionalProperties: { type: 'integer', minimum: 1, maximum: 65535 }, default: {} },
      primaryPort: { type: 'integer', minimum: 1, maximum: 65535 }, primaryIp: { type: ['string', 'null'], maxLength: 45 }, allocationId: { type: 'string', minLength: 1 },
      allocatedMemoryMb: { type: 'integer', minimum: 512, maximum: 131072 }, allocatedCpuCores: { type: 'integer', minimum: 1, maximum: 128 }, allocatedDiskMb: { type: 'integer', minimum: 1024, maximum: 1048576 },
      cpuAffinity: { type: ['string', 'null'], maxLength: 512, description: 'CPU pin mask in cpuset form, e.g. "0-3,6"; null unpinned' },
      backupAllocationMb: { type: 'integer', minimum: 0, maximum: 1048576 }, databaseAllocation: { type: 'integer', minimum: 0, maximum: 1048576 },
      networkMode: { type: 'string', enum: ['bridge', 'macvlan', 'host', 'mc-lan-static', 'mc-lan-dynamic'], default: 'mc-lan-static' },
    },
  },
  ServerUpdate: {
    type: 'object', properties: {
      name: { type: 'string', minLength: 1, maxLength: 100 }, description: { type: 'string', maxLength: 500 }, environment: { type: 'object', additionalProperties: { type: 'string' } },
      startupCommand: { type: ['string', 'null'], maxLength: 4096 }, portBindings: { type: 'object', additionalProperties: { type: 'integer', minimum: 1, maximum: 65535 } },
      allocatedMemoryMb: { type: 'integer', minimum: 512, maximum: 131072 }, allocatedCpuCores: { type: 'integer', minimum: 1, maximum: 128 }, allocatedDiskMb: { type: 'integer', minimum: 1024, maximum: 1048576 },
      cpuAffinity: { type: ['string', 'null'], maxLength: 512, description: 'CPU pin mask in cpuset form, e.g. "0-3,6"; null unpinned' },
      backupAllocationMb: { type: 'integer', minimum: 0, maximum: 1048576 }, databaseAllocation: { type: 'integer', minimum: 0, maximum: 1024 }, primaryPort: { type: 'integer', minimum: 1, maximum: 65535 }, primaryIp: { type: ['string', 'null'], maxLength: 45 }, allocationId: { type: 'string', maxLength: 64 }, networkMode: { type: 'string', enum: ['bridge', 'macvlan', 'host'] },
    },
  },
  ServerClone: {
    type: 'object', properties: {
      mode: { type: 'string', enum: ['full', 'configuration'] }, nodeId: { type: 'string', minLength: 1 }, targetNodeId: { type: 'string', minLength: 1 }, copyFiles: { type: 'boolean' }, preflightId: { type: 'string', minLength: 1 }, fingerprint: { type: 'string', minLength: 8 }, acknowledgedWarnings: { type: 'array', items: { type: 'string', minLength: 1 }, default: [] },
      name: { type: 'string', minLength: 1, maxLength: 100 }, description: { type: 'string', maxLength: 500 }, allocatedMemoryMb: { type: 'integer', minimum: 512, maximum: 131072 }, allocatedCpuCores: { type: 'integer', minimum: 1, maximum: 128 }, allocatedDiskMb: { type: 'integer', minimum: 1024, maximum: 1048576 }, allocatedSwapMb: { type: 'integer', minimum: 0, maximum: 131072 }, ioWeight: { type: 'integer', minimum: 10, maximum: 1000 }, cpuAffinity: { type: ['string', 'null'], maxLength: 512 }, backupAllocationMb: { type: 'integer', minimum: 0, maximum: 1048576 }, databaseAllocation: { type: 'integer', minimum: 0, maximum: 1048576 }, environment: { type: 'object', additionalProperties: { type: 'string', minLength: 1, maxLength: 4096 } }, ownerId: { type: 'string', minLength: 1 }, allocationId: { type: 'string', minLength: 1 }, networkMode: { type: 'string', enum: ['bridge', 'macvlan', 'host', 'mc-lan-static', 'mc-lan-dynamic'] }, backupStorageMode: { type: 'string', enum: ['local', 's3', 'stream'] }, copyBackupCredentials: { type: 'boolean', default: false }, includeAccess: { type: 'boolean', default: true }, includeRoleGrants: { type: 'boolean', default: true }, includeScheduledTasks: { type: 'boolean', default: false }, includeDatabases: { type: 'boolean', default: false }, includeInstalledMods: { type: 'boolean' },
    },
  },
  Allocation: { type: 'object', properties: { allocationId: { type: 'string', minLength: 1 }, containerPort: { type: 'integer', minimum: 1, maximum: 65535 }, hostPort: { type: 'integer', minimum: 1, maximum: 65535 } }, anyOf: [{ required: ['allocationId'] }, { required: ['containerPort', 'hostPort'] }] },
  ApiKeyCreate: { type: 'object', required: ['name'], properties: { name: { type: 'string', minLength: 1, maxLength: 100 }, expiresIn: { type: 'number', minimum: 3600, maximum: 31536000 }, allPermissions: { type: 'boolean', default: false }, permissions: { type: 'array', items: { type: 'string' }, default: [] }, metadata: { type: 'object', additionalProperties: true }, rateLimitMax: { type: 'number', minimum: 1, maximum: 10000, default: 100 }, rateLimitTimeWindow: { type: 'number', minimum: 1000, maximum: 3600000, default: 60000 } } },
  ApiKeyUpdate: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 100 }, enabled: { type: 'boolean' }, rateLimitMax: { type: 'integer', minimum: 1, maximum: 10000 }, rateLimitTimeWindow: { type: 'integer', minimum: 1000, maximum: 3600000 } } },
  PluginEnable: { type: 'object', required: ['enabled'], properties: { enabled: { type: 'boolean' }, safety: { type: 'object', properties: { disclaimerVersion: { type: 'string' } }, required: ['disclaimerVersion'] } } },
  PluginConfig: { type: 'object', required: ['config'], properties: { config: { type: 'object', additionalProperties: true } } },
  PluginPermissions: { type: 'object', required: ['granted'], properties: { granted: { type: 'array', items: { type: 'string' } } } },
  MarketplaceSourceAdd: { type: 'object', required: ['url'], properties: { url: { type: 'string', minLength: 1, maxLength: 2048 }, label: { type: 'string', maxLength: 100 } } },
  MarketplaceSourceUpdate: { type: 'object', required: ['enabled'], properties: { enabled: { type: 'boolean' } } },
  PluginInstall: { type: 'object', required: ['url'], properties: { url: { type: 'string', format: 'uri' }, sha256: { type: 'string', pattern: '^[0-9a-fA-F]{64}$' } } },
  PluginUninstall: { type: 'object', properties: { purgeData: { type: 'boolean' } } },
  RbacGrant: {
    type: 'object', required: ['scope', 'permissions'],
    properties: {
      scope: { type: 'string', enum: ['panel', 'node', 'node_servers', 'server'] },
      nodeId: { type: ['string', 'null'], minLength: 1 },
      serverId: { type: ['string', 'null'], minLength: 1 },
      permissions: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'string', minLength: 1 } },
      expiresAt: { type: ['string', 'null'], format: 'date-time' },
    },
  },
  RbacRoleCreate: {
    type: 'object', required: ['name'],
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 100 },
      description: { type: ['string', 'null'], maxLength: 500 },
      administratorLevel: { type: 'boolean' },
      grants: { type: 'array', maxItems: 1000, items: ref('RbacGrant') },
    },
  },
  RbacRoleUpdate: {
    type: 'object',
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 100 },
      description: { type: ['string', 'null'], maxLength: 500 },
      administratorLevel: { type: 'boolean' },
      grants: { type: 'array', maxItems: 1000, items: ref('RbacGrant') },
    },
  },
  RbacDirectAccessWrite: {
    type: 'object', required: ['grants'],
    properties: { grants: { type: 'array', maxItems: 1000, items: ref('RbacGrant') } },
  },
  RbacMigrationChecksum: {
    type: 'object', required: ['checksum'],
    properties: { checksum: { type: 'string', pattern: '^[0-9a-f]{64}$' } },
  },
  RbacMigrationDismissal: {
    type: 'object',
    properties: { dismissed: { type: 'boolean', default: true } },
  },
  RbacEmptyBody: {
    type: 'object', properties: {}, additionalProperties: true,
    description: 'No fields are read; an empty object may be sent.',
  },
  Setup: { type: 'object', required: ['email', 'username', 'password'], properties: { email: { type: 'string', format: 'email' }, username: { type: 'string', minLength: 2, maxLength: 32 }, password: { type: 'string', minLength: 8 }, setupToken: { type: 'string', description: 'Required only for the empty-database first-run branch. The users-but-no-admin recovery path uses the existing account password instead.' }, panelName: { type: 'string', minLength: 1, maxLength: 50, default: 'Catalyst' }, primaryColor: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$', default: '#c48d5a' }, secondaryColor: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$', default: '#5ac4c2' }, accentColor: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$', default: '#5a5cc4' }, defaultTheme: { type: 'string', enum: ['light', 'dark'], default: 'dark' }, logoUrl: { type: 'string' }, metadata: { type: 'object', additionalProperties: true, default: {} }, environment: { type: 'object', additionalProperties: { type: 'string' } } } },
};

// Response contracts for handlers whose route metadata intentionally keeps the
// response open.  These describe the stable envelope and leave ORM/agent data
// open rather than guessing at fields that can vary by installation.
const RESPONSE_CONTRACTS: Record<string, OpenApiSchema> = {
  Pagination: {
    type: 'object',
    required: ['page', 'limit', 'total', 'totalPages'],
    properties: {
      page: { type: 'integer' }, limit: { type: 'integer' },
      total: { type: 'integer' }, totalPages: { type: 'integer' },
    },
    additionalProperties: false,
  },
  SuccessEnvelope: { type: 'object', required: ['success'], properties: { success: { type: 'boolean', const: true }, data: { description: 'Handler-specific payload; its shape may vary by agent/plugin operation.' } }, additionalProperties: true },
  RbacPermissionRow: {
    type: 'object', required: ['permission', 'allowed', 'sources'],
    properties: {
      permission: { type: 'string' },
      allowed: { type: 'boolean' },
      sources: { type: 'array', items: { type: 'object', additionalProperties: true } },
    },
    additionalProperties: true,
  },
  RbacEffectiveAccess: {
    type: 'object', required: ['success', 'data'],
    properties: {
      success: { type: 'boolean', const: true },
      data: {
        type: 'object',
        required: ['userId', 'superuser', 'panel', 'nodes', 'servers', 'directAccess', 'migratedFrom', 'inventoryLimited'],
        properties: {
          userId: { type: 'string' }, superuser: { type: 'boolean' },
          panel: { type: 'array', items: ref('RbacPermissionRow') },
          nodes: { type: 'array', items: { type: 'object', required: ['nodeId', 'nodeName', 'permissions'], properties: { nodeId: { type: 'string' }, nodeName: { type: 'string' }, permissions: { type: 'array', items: ref('RbacPermissionRow') } }, additionalProperties: true } },
          servers: { type: 'array', items: { type: 'object', required: ['serverId', 'serverName', 'nodeId', 'permissions'], properties: { serverId: { type: 'string' }, serverName: { type: 'string' }, nodeId: { type: 'string' }, permissions: { type: 'array', items: ref('RbacPermissionRow') } }, additionalProperties: true } },
          directAccess: { type: 'array', items: ref('RbacGrant') },
          migratedFrom: { type: 'array', items: { type: 'string' } },
          inventoryLimited: { type: 'boolean' },
        },
        additionalProperties: true,
      },
    },
    additionalProperties: true,
  },
  SuccessArrayEnvelope: { type: 'object', required: ['success', 'data'], properties: { success: { type: 'boolean', const: true }, data: { type: 'array', items: { type: 'object', additionalProperties: true } } }, additionalProperties: true },
  MessageSuccess: { type: 'object', required: ['success', 'message'], properties: { success: { type: 'boolean', const: true }, message: { type: 'string' } }, additionalProperties: true },
  AuthSuccess: { type: 'object', required: ['success', 'data'], properties: { success: { type: 'boolean', const: true }, data: { type: 'object', required: ['userId', 'email', 'username', 'permissions', 'token'], properties: { userId: { type: 'string' }, email: { type: 'string', format: 'email' }, username: { type: 'string' }, name: { type: ['string', 'null'] }, firstName: { type: ['string', 'null'] }, lastName: { type: ['string', 'null'] }, image: { type: ['string', 'null'] }, role: { type: 'string' }, permissions: { type: 'array', items: { type: 'string' } }, token: { type: ['string', 'null'] } }, additionalProperties: false } }, additionalProperties: false },
  AuthTwoFactor: { type: 'object', required: ['success', 'data'], properties: { success: { type: 'boolean', const: false }, data: { type: 'object', required: ['twoFactorRequired', 'token'], properties: { twoFactorRequired: { type: 'boolean', const: true }, token: { type: ['string', 'null'] } }, additionalProperties: false } }, additionalProperties: false },
  ApiKeyEnvelope: { type: 'object', required: ['success', 'data'], properties: { success: { type: 'boolean', const: true }, data: { type: 'object', additionalProperties: true } }, additionalProperties: false },
  ApiKeyArrayEnvelope: { type: 'object', required: ['success', 'data'], properties: { success: { type: 'boolean', const: true }, data: { type: 'array', items: { type: 'object', additionalProperties: true } } }, additionalProperties: false },
  TaskEnvelope: { type: 'object', required: ['task'], properties: { success: { type: 'boolean', const: true }, task: { type: 'object', additionalProperties: true } }, additionalProperties: false },
  TaskList: { type: 'object', required: ['tasks', 'pagination'], properties: { tasks: { type: 'array', items: { type: 'object', additionalProperties: true } }, pagination: { $ref: '#/components/schemas/Pagination' } }, additionalProperties: false },
  AlertList: { type: 'object', required: ['alerts', 'pagination'], properties: { alerts: { type: 'array', items: { type: 'object', additionalProperties: true } }, pagination: { $ref: '#/components/schemas/Pagination' } }, additionalProperties: false },
  AlertDeliveries: { type: 'object', required: ['deliveries', 'pagination'], properties: { deliveries: { type: 'array', items: { type: 'object', additionalProperties: true } }, pagination: { $ref: '#/components/schemas/Pagination' } }, additionalProperties: false },
  AlertEnvelope: { type: 'object', required: ['alert'], properties: { alert: { type: 'object', additionalProperties: true } }, additionalProperties: false },
  BackupList: { type: 'object', required: ['backups', 'pagination'], properties: { backups: { type: 'array', items: { type: 'object', additionalProperties: true } }, pagination: { $ref: '#/components/schemas/Pagination' } }, additionalProperties: false },
  BackupCreate: { type: 'object', required: ['success'], properties: { success: { type: 'boolean', const: true }, message: { type: 'string' }, backupName: { type: 'string' }, backupId: { type: 'string' } }, additionalProperties: true },
  BackupItem: { type: 'object', properties: { id: { type: 'string' }, serverId: { type: 'string' }, name: { type: 'string' }, path: { type: 'string' }, sizeMb: { type: 'number' }, checksum: { type: ['string', 'null'] }, compressed: { type: 'boolean' }, pinned: { type: 'boolean' }, createdAt: { type: 'string' }, metadata: { type: 'object', additionalProperties: true } }, additionalProperties: true },
  SecondaryDriveStatus: { type: 'object', required: ['enabled', 'supported'], properties: { enabled: { type: 'boolean' }, supported: { type: 'boolean' }, label: { type: ['string', 'null'] } }, additionalProperties: false },
  PaginatedEnvelope: { type: 'object', required: ['success', 'data', 'pagination'], properties: { success: { type: 'boolean', const: true }, data: { type: 'array', items: { type: 'object', additionalProperties: true } }, pagination: { $ref: '#/components/schemas/Pagination' } }, additionalProperties: false },
  AdminUserList: { type: 'object', required: ['users', 'pagination'], properties: { users: { type: 'array', items: { type: 'object', additionalProperties: true } }, pagination: { $ref: '#/components/schemas/Pagination' } }, additionalProperties: false },
  AdminServerList: { type: 'object', required: ['servers', 'pagination'], properties: { servers: { type: 'array', items: { type: 'object', additionalProperties: true } }, pagination: { $ref: '#/components/schemas/Pagination' } }, additionalProperties: false },
  AuditLogList: { type: 'object', required: ['logs', 'pagination'], properties: { logs: { type: 'array', items: { type: 'object', additionalProperties: true } }, pagination: { $ref: '#/components/schemas/Pagination' } }, additionalProperties: false },
  SystemErrorList: { type: 'object', required: ['errors', 'pagination'], properties: { errors: { type: 'array', items: { type: 'object', additionalProperties: true } }, pagination: { $ref: '#/components/schemas/Pagination' } }, additionalProperties: false },
  LockoutList: { type: 'object', required: ['lockouts', 'pagination'], properties: { lockouts: { type: 'array', items: { type: 'object', additionalProperties: true } }, pagination: { $ref: '#/components/schemas/Pagination' } }, additionalProperties: false },
  MigrationSteps: { type: 'object', required: ['steps', 'pagination'], properties: { steps: { type: 'array', items: { type: 'object', additionalProperties: true } }, pagination: { $ref: '#/components/schemas/Pagination' } }, additionalProperties: false },
  NodeDetail: { type: 'object', required: ['success', 'data'], properties: { success: { type: 'boolean', const: true }, data: { type: 'object', additionalProperties: true }, pagination: { $ref: '#/components/schemas/Pagination' } }, additionalProperties: false },
  MetricsEnvelope: { type: 'object', properties: { success: { type: 'boolean', const: true }, data: { type: ['object', 'array'], additionalProperties: true } }, additionalProperties: true },
  Settings: { type: 'object', properties: { locale: { type: 'string' }, defaultLocale: { type: 'string' }, theme: { type: 'object', additionalProperties: true } }, additionalProperties: true },
  Health: { type: 'object', required: ['status', 'redis', 'version'], properties: { status: { type: 'string', const: 'ok' }, redis: { type: 'string' }, version: { type: 'string', description: 'Running panel version; the update dialog verifies the restarted backend against the requested release.' }, checks: { type: 'object', properties: { database: { type: 'string' }, migrations: { type: 'string' } }, additionalProperties: false } }, additionalProperties: false },
  HealthUnhealthy: { type: 'object', required: ['status'], properties: { status: { type: 'string', const: 'unhealthy' }, checks: { type: 'object', properties: { database: { type: 'string' }, migrations: { type: 'string' } }, additionalProperties: false } }, additionalProperties: false },
  LivezOk: { type: 'object', required: ['status'], properties: { status: { type: 'string', const: 'ok' } }, additionalProperties: false },
  LivezShuttingDown: { type: 'object', required: ['status'], properties: { status: { type: 'string', const: 'shutting_down' } }, additionalProperties: false },
  Readiness: { type: 'object', required: ['status', 'redis', 'checks'], properties: { status: { type: 'string', const: 'ok' }, redis: { type: 'string' }, checks: { type: 'object', required: ['database', 'migrations'], properties: { database: { type: 'string', const: 'ok' }, migrations: { type: 'string', const: 'ok' } }, additionalProperties: false } }, additionalProperties: false },
  ReadinessUnhealthy: { type: 'object', required: ['status', 'checks'], properties: { status: { type: 'string', const: 'unhealthy' }, checks: { type: 'object', required: ['database', 'migrations'], properties: { database: { type: 'string', enum: ['ok', 'error'] }, migrations: { type: 'string', enum: ['ok', 'failed', 'pending', 'error'] } }, additionalProperties: false } }, additionalProperties: false },
};

/** Placeholder id shown for `{...Id}` path parameters. Catalyst ids are uuids. */
const ID_EXAMPLE = '7f3c1a90-2b64-4d8e-9c15-8a0b6e4f2d31';

/**
 * Request examples for the published request contracts, keyed by schema name.
 * They use only declared fields, and `openapi-contract.test.ts` validates every
 * example against its schema: an example may illustrate the contract, never
 * widen it.
 */
const EXAMPLES: Record<string, Record<string, unknown>> = {
  ServerCreate: {
    name: 'survival', description: 'Public survival world',
    templateId: ID_EXAMPLE, nodeId: ID_EXAMPLE, locationId: ID_EXAMPLE,
    primaryPort: 25565, allocatedMemoryMb: 4096, allocatedCpuCores: 2, allocatedDiskMb: 20480,
    environment: { SERVER_JARFILE: 'server.jar' }, networkMode: 'mc-lan-static',
  },
  ServerUpdate: {
    name: 'survival', allocatedMemoryMb: 8192, allocatedCpuCores: 4, primaryPort: 25565,
    environment: { MAX_PLAYERS: '20' }, networkMode: 'bridge',
  },
  ServerClone: {
    mode: 'full', targetNodeId: ID_EXAMPLE, name: 'survival-copy',
    copyFiles: true, includeAccess: true, includeRoleGrants: true,
  },
  Allocation: { containerPort: 25566, hostPort: 25566 },
  ApiKeyCreate: { name: 'ci-deploy', permissions: ['server.read'], rateLimitMax: 100, rateLimitTimeWindow: 60000 },
  ApiKeyUpdate: { name: 'ci-deploy', enabled: true, rateLimitMax: 200 },
  PluginEnable: { enabled: true, safety: { disclaimerVersion: '1' } },
  PluginConfig: { config: { theme: 'dark' } },
  PluginPermissions: { granted: ['server.read'] },
  MarketplaceSourceAdd: { url: 'https://plugins.example.com/index.json', label: 'Internal' },
  MarketplaceSourceUpdate: { enabled: false },
  PluginInstall: { url: 'https://plugins.example.com/acme-1.0.0.zip', sha256: '5f2b9c4d7e1a3860b5c2d9e4f7a1b3c6d8e0f2a4b6c8d0e2f4a6b8c0d2e4f6a8' },
  PluginUninstall: { purgeData: false },
  Setup: { email: 'admin@example.com', username: 'admin', password: 'change-me-now', setupToken: 'one-time-setup-token', panelName: 'Catalyst', defaultTheme: 'dark' },
};

/** Response examples, keyed by response-contract schema name. */
const RESPONSE_EXAMPLES: Record<string, unknown> = {
  MessageSuccess: { success: true, message: 'Done.' },
  Health: { status: 'ok', redis: 'ok', version: '1.92.0' },
  HealthUnhealthy: { status: 'unhealthy', checks: { database: 'ok', migrations: 'failed' } },
  LivezOk: { status: 'ok' },
  LivezShuttingDown: { status: 'shutting_down' },
  Readiness: { status: 'ok', redis: 'ok', checks: { database: 'ok', migrations: 'ok' } },
  ReadinessUnhealthy: { status: 'unhealthy', checks: { database: 'ok', migrations: 'pending' } },
  PaginatedEnvelope: { success: true, data: [], pagination: { page: 1, limit: 25, total: 0, totalPages: 0 } },
};

const RESPONSE_RULES: { method: string; path: RegExp; schema: string; whenMissing?: boolean }[] = [
  { method: 'POST', path: /^\/api\/auth\/(?:register|login)$/, schema: 'AuthSuccess' },
  { method: 'GET', path: /^\/api\/rbac\/effective-access$/, schema: 'RbacEffectiveAccess', whenMissing: true },
  { method: 'GET', path: /^\/api\/rbac\/users\/\{userId\}\/effective-access$/, schema: 'RbacEffectiveAccess', whenMissing: true },
  { method: 'GET', path: /^\/api\/admin\/api-keys\/(?:permissions-catalog|my-permissions)$/, schema: 'SuccessEnvelope' },
  { method: 'GET', path: /^\/api\/admin\/api-keys$/, schema: 'ApiKeyArrayEnvelope' },
  { method: 'POST', path: /^\/api\/admin\/api-keys$/, schema: 'ApiKeyEnvelope' },
  { method: 'GET', path: /^\/api\/admin\/api-keys\/\{apiKeyId\}$/, schema: 'ApiKeyEnvelope' },
  { method: 'PATCH', path: /^\/api\/admin\/api-keys\/\{apiKeyId\}$/, schema: 'ApiKeyEnvelope' },
  { method: 'DELETE', path: /^\/api\/admin\/api-keys\/\{apiKeyId\}$/, schema: 'MessageSuccess' },
  { method: 'GET', path: /^\/api\/servers\/\{serverId\}\/tasks$/, schema: 'TaskList' },
  { method: 'POST', path: /^\/api\/servers\/\{serverId\}\/tasks$/, schema: 'TaskEnvelope' },
  { method: 'GET', path: /^\/api\/servers\/\{serverId\}\/tasks\/\{taskId\}$/, schema: 'TaskEnvelope' },
  { method: 'PUT', path: /^\/api\/servers\/\{serverId\}\/tasks\/\{taskId\}$/, schema: 'TaskEnvelope' },
  { method: 'DELETE', path: /^\/api\/servers\/\{serverId\}\/tasks\/\{taskId\}$/, schema: 'MessageSuccess' },
  { method: 'POST', path: /^\/api\/servers\/\{serverId\}\/tasks\/\{taskId\}\/execute$/, schema: 'MessageSuccess' },
  { method: 'GET', path: /^\/api\/servers\/\{serverId\}\/backups$/, schema: 'BackupList' },
  { method: 'POST', path: /^\/api\/servers\/\{serverId\}\/backups$/, schema: 'BackupCreate' },
  { method: 'GET', path: /^\/api\/servers\/\{serverId\}\/backups\/secondary-drive$/, schema: 'SecondaryDriveStatus' },
  { method: 'GET', path: /^\/api\/servers\/\{serverId\}\/backups\/\{backupId\}$/, schema: 'BackupItem' },
  { method: 'PATCH', path: /^\/api\/servers\/\{serverId\}\/backups\/\{backupId\}\/pin$/, schema: 'BackupItem' },
  { method: 'POST', path: /^\/api\/servers\/\{serverId\}\/backups\/\{backupId\}\/restore$/, schema: 'MessageSuccess' },
  { method: 'DELETE', path: /^\/api\/servers\/\{serverId\}\/backups\/\{backupId\}$/, schema: 'MessageSuccess' },
  { method: 'GET', path: /^\/api\/alerts$/, schema: 'AlertList' },
  { method: 'GET', path: /^\/api\/alerts\/\{alertId\}$/, schema: 'AlertEnvelope' },
  { method: 'GET', path: /^\/api\/alerts\/\{alertId\}\/deliveries$/, schema: 'AlertDeliveries' },
  { method: 'GET', path: /^\/api\/nodes$/, schema: 'SuccessArrayEnvelope' },
  { method: 'GET', path: /^\/api\/nodes\/\{nodeId\}$/, schema: 'NodeDetail' },
  { method: 'GET', path: /^\/api\/servers$/, schema: 'PaginatedEnvelope' },
  { method: 'POST', path: /^\/api\/servers$/, schema: 'SuccessEnvelope' },
  { method: 'GET', path: /^\/api\/servers\/\{serverId\}$/, schema: 'SuccessEnvelope' },
  { method: 'PUT', path: /^\/api\/servers\/\{serverId\}$/, schema: 'SuccessEnvelope' },
  { method: 'GET', path: /^\/api\/templates$/, schema: 'PaginatedEnvelope' },
  { method: 'GET', path: /^\/api\/settings\/?$/, schema: 'Settings' },
  { method: 'GET', path: /^\/api\/admin\/users$/, schema: 'AdminUserList' },
  { method: 'GET', path: /^\/api\/admin\/servers$/, schema: 'AdminServerList' },
  { method: 'GET', path: /^\/api\/admin\/audit-logs$/, schema: 'AuditLogList' },
  { method: 'GET', path: /^\/api\/admin\/system-errors$/, schema: 'SystemErrorList' },
  { method: 'GET', path: /^\/api\/admin\/auth-lockouts$/, schema: 'LockoutList' },
  { method: 'GET', path: /^\/api\/admin\/migration\/\{jobId\}\/steps$/, schema: 'MigrationSteps' },
  { method: 'GET', path: /^\/api\/plugins(?:\/|$)/, schema: 'SuccessEnvelope' },
  { method: 'GET', path: /\/metrics$/, schema: 'MetricsEnvelope' },
  { method: 'GET', path: /^\/api\/nodes\//, schema: 'SuccessEnvelope' },
  { method: 'POST', path: /^\/api\/nodes(?:\/|$)/, schema: 'SuccessEnvelope' },
  { method: 'PUT', path: /^\/api\/nodes\//, schema: 'SuccessEnvelope' },
  { method: 'PATCH', path: /^\/api\/nodes\//, schema: 'SuccessEnvelope' },
  { method: 'DELETE', path: /^\/api\/nodes\//, schema: 'SuccessEnvelope' },
];

function responseContract(method: string, path: string): string | undefined {
  return RESPONSE_RULES.find((rule) => rule.method === method && rule.path.test(path))?.schema;
}

function enrichResponse(response: Record<string, unknown> | undefined, method: string, path: string): Record<string, unknown> | undefined {
  if (!response && path === '/health') return { '200': ref('Health'), '503': ref('HealthUnhealthy') };
  if (!response && (path === '/livez' || path === '/api/livez')) return { '200': ref('LivezOk'), '503': ref('LivezShuttingDown') };
  if (!response && (path === '/readyz' || path === '/api/readyz')) return { '200': ref('Readiness'), '503': ref('ReadinessUnhealthy') };
  if (!response) {
    const rule = RESPONSE_RULES.find((entry) => entry.whenMissing && entry.method === method && entry.path.test(path));
    return rule ? { '200': ref(rule.schema) } : response;
  }
  const contract = responseContract(method, path);
  if (!contract) return response;
  const result = { ...response };
  for (const status of ['200', '201']) {
    const value = result[status];
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const candidate = value as Record<string, unknown>;
      if (candidate.type === 'object' && (!candidate.properties || candidate.additionalProperties === true)) {
        result[status] = ref(contract);
      }
    }
  }
  return result;
}

const CONTRACT_RULES: { method: string; path: RegExp; schema: string; bodyRequired?: boolean }[] = [
  { method: 'POST', path: /\/api\/servers$/, schema: 'ServerCreate' },
  { method: 'PUT', path: /\/api\/servers\/\{serverId\}$/, schema: 'ServerUpdate' },
  { method: 'POST', path: /\/api\/servers\/\{serverId\}\/clone$/, schema: 'ServerClone' },
  { method: 'POST', path: /\/api\/servers\/\{serverId\}\/allocations$/, schema: 'Allocation' },
  { method: 'POST', path: /\/api\/admin\/api-keys$/, schema: 'ApiKeyCreate' },
  { method: 'PATCH', path: /\/api\/admin\/api-keys\/\{apiKeyId\}$/, schema: 'ApiKeyUpdate' },
  { method: 'POST', path: /\/plugins\/[^/]+\/enable$/, schema: 'PluginEnable' },
  { method: 'PUT', path: /\/plugins\/[^/]+\/config$/, schema: 'PluginConfig' },
  { method: 'PUT', path: /\/plugins\/[^/]+\/permissions$/, schema: 'PluginPermissions' },
  { method: 'POST', path: /\/api\/plugins\/marketplace\/sources$/, schema: 'MarketplaceSourceAdd' },
  { method: 'PATCH', path: /\/api\/plugins\/marketplace\/sources\/\{sourceId\}$/, schema: 'MarketplaceSourceUpdate' },
  { method: 'POST', path: /\/api\/plugins\/install$/, schema: 'PluginInstall' },
  { method: 'POST', path: /\/api\/plugins\/\{name\}\/uninstall$/, schema: 'PluginUninstall' },
  { method: 'POST', path: /\/api\/setup\/complete$/, schema: 'Setup' },
  { method: 'POST', path: /^\/api\/rbac\/roles$/, schema: 'RbacRoleCreate' },
  { method: 'PUT', path: /^\/api\/rbac\/roles\/\{roleId\}$/, schema: 'RbacRoleUpdate' },
  { method: 'PUT', path: /^\/api\/rbac\/users\/\{userId\}\/direct-access$/, schema: 'RbacDirectAccessWrite' },
  { method: 'POST', path: /^\/api\/rbac\/users\/\{userId\}\/roles\/\{roleId\}$/, schema: 'RbacEmptyBody', bodyRequired: false },
  { method: 'POST', path: /^\/api\/rbac\/migration\/(?:apply|rollback)$/, schema: 'RbacMigrationChecksum' },
  { method: 'POST', path: /^\/api\/rbac\/migration\/notes\/\{noteId\}\/dismiss$/, schema: 'RbacMigrationDismissal' },
  { method: 'POST', path: /^\/api\/rbac\/migration\/quarantines\/\{quarantineId\}\/(?:restore|discard)$/, schema: 'RbacMigrationChecksum' },
];

function contractRuleFor(method: string, path: string) {
  return CONTRACT_RULES.find((rule) => rule.method === method && rule.path.test(path));
}

function contractFor(method: string, path: string): string | undefined {
  return contractRuleFor(method, path)?.schema;
}

function errorStatus(code: string): string {
  if (/_NOT_FOUND$/.test(code) || code === 'NOT_FOUND') return '404';
  if (/PERMISSION|FORBIDDEN|ACCESS_DENIED/.test(code)) return '403';
  if (/UNAUTHENTICATED|UNAUTHORIZED|INVALID_TOKEN/.test(code)) return '401';
  if (/CONFLICT|ALREADY_EXISTS|DUPLICATE/.test(code)) return '409';
  if (/RATE_LIMIT/.test(code)) return '429';
  return '400';
}

function humanizeErrorCode(code: string): string {
  return code.toLowerCase().split('_').map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(' ');
}

/**
 * Build the stable error catalog independently of route discovery. This keeps
 * codes which are currently only emitted by shared services (or future routes)
 * in the published contract too.
 */
function errorCatalog(files: string[]): { codes: string[]; statusByCode: Record<string, string>; descriptions: Record<string, string> } {
  const codes = new Set<string>(Object.values(ErrorCodes));
  const statusByCode: Record<string, string> = {};
  const descriptions: Record<string, string> = {};
  for (const code of codes) descriptions[code] = humanizeErrorCode(code);

  for (const file of files) {
    const full = file === 'server.ts' ? resolve(sourceDir, file) : resolve(routesDir, file);
    const source = readFileSync(full, 'utf-8');
    // apiError is the canonical structured error emitter.
    for (const match of source.matchAll(/apiError\(\s*reply\s*,\s*(\d{3})[\s\S]{0,180}?ErrorCodes\.([A-Z0-9_]+)/g)) {
      const [, status, code] = match;
      codes.add(code);
      statusByCode[code] ??= status;
    }
    // Also retain literal error codes used by a few legacy response paths.
    for (const match of source.matchAll(/reply\.status\(\s*(\d{3})[\s\S]{0,240}?code\s*:\s*['"]([A-Z0-9_]+)['"]/g)) {
      const [, status, code] = match;
      codes.add(code);
      statusByCode[code] ??= status;
      descriptions[code] ??= humanizeErrorCode(code);
    }
  }
  for (const code of codes) statusByCode[code] ??= errorStatus(code);
  return { codes: [...codes].sort(), statusByCode, descriptions };
}

type Literal = Record<string, unknown> | unknown[] | string | number | boolean | null;

/** Parse the deliberately small literal subset used by inline Fastify schemas. */
function parseLiteral(source: string, start = 0): { value: Literal; end: number } | undefined {
  let i = start;
  const ws = () => { while (/\s/.test(source[i] ?? '')) i++; };
  const string = (): string | undefined => {
    const quote = source[i++]; let out = '';
    while (i < source.length) {
      const c = source[i++];
      if (c === quote) return out;
      if (c === '\\' && i < source.length) out += source[i++]; else out += c;
    }
    return undefined;
  };
  const value = (): Literal | undefined => {
    ws();
    if (source[i] === '"' || source[i] === "'") return string();
    if (source[i] === '{') {
      i++; const object: Record<string, unknown> = {};
      while (i < source.length) {
        ws(); if (source[i] === '}') { i++; return object; }
        const quoted = source[i] === '"' || source[i] === "'";
        const key = quoted ? string() : source.slice(i).match(/^(?:[A-Za-z_$][\w$-]*|\d+)/)?.[0];
        if (!key) return undefined;
        if (!quoted) i += key.length;
        ws(); if (source[i++] !== ':') return undefined;
        const parsed = value(); if (parsed === undefined) return undefined; object[key] = parsed;
        ws(); if (source[i] === ',') { i++; continue; }
        if (source[i] === '}') { i++; return object; }
        return undefined;
      }
      return undefined;
    }
    if (source[i] === '[') {
      i++; const array: unknown[] = [];
      while (i < source.length) { ws(); if (source[i] === ']') { i++; return array; }
        const parsed = value(); if (parsed === undefined) return undefined; array.push(parsed); ws();
        if (source[i] === ',') { i++; continue; } if (source[i] === ']') { i++; return array; } return undefined;
      }
    }
    const token = source.slice(i).match(/^(true|false|null|-?\d+(?:\.\d+)?)/)?.[0];
    if (!token) return undefined; i += token.length;
    return token === 'true' ? true : token === 'false' ? false : token === 'null' ? null : Number(token);
  };
  const parsed = value(); return parsed === undefined ? undefined : { value: parsed, end: i };
}

function literalAfter(source: string, marker: RegExp): Literal | undefined {
  const match = marker.exec(source); if (!match) return undefined;
  const open = source.indexOf('{', match.index + match[0].length); if (open < 0) return undefined;
  return parseLiteral(source, open)?.value;
}

function schemaFromOptions(options: string): Record<string, unknown> | undefined {
  const schema = literalAfter(options, /\bschema\s*:/);
  return schema && typeof schema === 'object' && !Array.isArray(schema) ? schema as Record<string, unknown> : undefined;
}

function responseObjects(response: Record<string, unknown> | undefined, mediaTypes: string[]): Record<string, unknown> | undefined {
  if (!response) return undefined;
  const media = mediaTypes.length > 0 ? mediaTypes : ['application/json'];
  return Object.fromEntries(Object.entries(response).map(([status, value]) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return [status, { description: `HTTP ${status} response.`, content: Object.fromEntries(media.map((type) => [type, { schema: value }])) }];
    }
    const candidate = value as Record<string, unknown>;
    if ('description' in candidate || 'content' in candidate || 'headers' in candidate) return [status, candidate];
    if ('$ref' in candidate) return [status, { description: `HTTP ${status} response.`, content: { 'application/json': { schema: candidate } } }];
    const declaredType = typeof candidate.contentMediaType === 'string' ? candidate.contentMediaType : undefined;
    if (declaredType) {
      const schema = { ...candidate };
      delete schema.contentMediaType;
      return [status, { description: `HTTP ${status} response.`, content: { [declaredType]: { schema } } }];
    }
    return [status, { description: `HTTP ${status} response.`, content: Object.fromEntries(media.map((type) => [type, { schema: candidate }])) }];
  }));
}

/** Attach a response example where the response resolves to an example-carrying contract. */
function withResponseExamples(responses: Record<string, unknown>): Record<string, unknown> {
  const attach = (entry: unknown): unknown => {
    if (!entry || typeof entry !== 'object') return entry;
    const response = entry as { content?: Record<string, { schema?: { $ref?: string } }> };
    const media = response.content?.['application/json'];
    const name = media?.schema?.$ref?.replace('#/components/schemas/', '');
    const example = name ? RESPONSE_EXAMPLES[name] : undefined;
    if (!example || !media) return entry;
    return { ...response, content: { ...response.content, 'application/json': { ...media, example } } };
  };
  return Object.fromEntries(Object.entries(responses).map(([status, entry]) => [status, attach(entry)]));
}

/** Canonical tag names and descriptions; near-duplicate declared tags are folded in. */
const CANONICAL_TAG_MAP: Record<string, string> = {
  'API keys': 'API Keys',
  'API Keys': 'API Keys',
  'Update': 'Updates',
  'Updates': 'Updates',
  'Admin Ops': 'Admin',
  'Admin events': 'Events',
  'Events': 'Events',
  'Core': 'Servers',
  'File tunnel': 'File Tunnel',
  'Provider keys': 'Provider Keys',
  'Bulk servers': 'Bulk Servers',
};

const TAG_DESCRIPTIONS: Record<string, string> = {
  'Admin': 'Administrative endpoints for users, settings, audit logs and maintenance.',
  'Agent': 'Node agent bootstrap, downloads and agent-authenticated internal endpoints.',
  'Alerts': 'Alert rules, alerts and delivery history.',
  'API Keys': 'API key management and permission catalogs.',
  'Auth': 'Authentication, sessions and account profile.',
  'Backups': 'Server backup creation, listing, download, restore and retention pins.',
  'Bulk Servers': 'Bulk server operations across a fleet.',
  'Console': 'Server console streaming and command execution.',
  'Cs2': 'Counter-Strike 2 specific server administration endpoints.',
  'Dashboard': 'Fleet dashboard summaries and statistics.',
  'Databases': 'Per-server database instances.',
  'Diagnostics': 'Troubleshooting bundle export.',
  'Events': 'Server-sent event streams for live server and admin state.',
  'File Tunnel': 'Agent file-tunnel request and response endpoints.',
  'Files': 'Server file browsing, editing, upload and download.',
  'Invites': 'Server invitation links and registration.',
  'Locations': 'Deployment locations.',
  'Metrics': 'Server metrics and metric streams.',
  'Migration': 'Pterodactyl to Catalyst migration jobs and steps.',
  'Misc': 'Endpoints that do not belong to a more specific group.',
  'Mod Plugins': 'Mod and plugin manager integrations.',
  'Nests': 'Server nests for template grouping.',
  'Network': 'Allocation and network management.',
  'Nodes': 'Node registration, configuration, allocations and agent control.',
  'Permissions': 'Permission catalog lookups.',
  'Plugins': 'Plugin registry, configuration, install and marketplace endpoints.',
  'Power': 'Server power state transitions.',
  'Provider Keys': 'Rented-server provider key management.',
  'Roles': 'Role and permission-grant management.',
  'Servers': 'Server lifecycle, configuration, variables and access control.',
  'Settings': 'Panel and theme settings.',
  'Setup': 'First-run setup flow.',
  'SFTP': 'SFTP access tokens and validation.',
  'Stats': 'Server activity statistics and audit trails.',
  'Tasks': 'Scheduled server tasks.',
  'Templates': 'Server templates and egg imports.',
  'Theme': 'Public theme settings.',
  'Updates': 'Panel self-update checks and progress.',
  'Variables': 'Server startup variables.',
};

function canonicalTag(tag: string): string {
  return CANONICAL_TAG_MAP[tag] ?? tag;
}

/** Deterministic grouping: first meaningful URL section decides the tag. */
function tagFor(path: string): string {
  const seg = path.replace(/^\/api\//, '').split('/')[0] ?? 'misc';
  const map: Record<string, string> = {
    auth: 'Auth',
    servers: 'Servers',
    nodes: 'Nodes',
    templates: 'Templates',
    nests: 'Nests',
    roles: 'Roles',
    admin: 'Admin',
    dashboard: 'Dashboard',
    plugins: 'Plugins',
    setup: 'Setup',
    settings: 'Settings',
    providers: 'Providers',
    internal: 'Internal',
    'alert-rules': 'Alerts',
    update: 'Updates',
    locations: 'Locations',
    alerts: 'Alerts',
    metrics: 'Metrics',
  };
  if (seg === 'admin' && /^\/api\/admin\/api-keys/.test(path)) return 'API Keys';
  if (seg === 'admin' && /^\/api\/admin\/migration/.test(path)) return 'Migration';
  if (seg === 'admin' && /^\/api\/admin\/events/.test(path)) return 'Admin Events';
  return map[seg] ?? 'Misc';
}

function cleanComment(line: string): string {
  return line.replace(/^\s*\/\/\s?/, '').replace(/^─+\s?/, '').replace(/\s*[─—]{2,}\s*/g, ' ').trim();
}

function parseFile(file: string): { method: string; path: string; op: Operation }[] {
  const full = file === 'server.ts' ? resolve(sourceDir, file) : resolve(routesDir, file);
  const content = readFileSync(full, 'utf-8');
  const lines = content.split('\n');
  const found: { method: string; path: string; op: Operation }[] = [];

  // Locate route registrations. Style varies: same-line `app.get("/x", ...)`
  // or multi-line `app.get(\n  "/x",`. The path string must appear within
  // the 3 lines following the `app.METHOD(` opener.
  const starts: { idx: number; method: string; rawPath: string }[] = [];
  lines.forEach((line, idx) => {
    for (const method of METHODS) {
      // Fastify registrations may carry a TypeScript generic between the
      // method name and the opening parenthesis (app.get<{ Params: ... }>(...).
      if (!new RegExp(`app\\.${method}(?:\\s*<[^>]*>)?\\s*\\(`).test(line)) continue;
      for (let j = idx; j <= Math.min(idx + 3, lines.length - 1); j++) {
        const m = lines[j].match(/["'`](\/[^"'`]*|:[^"'`]*)["'`]/);
        // Accept absolute paths and root-relative paths; skip option keys.
        if (m && (m[1].startsWith('/') || m[1].startsWith(':'))) {
          starts.push({ idx, method: method.toUpperCase(), rawPath: m[1] });
          break;
        }
        if (/[{,]\s*[a-zA-Z]+:/.test(lines[j]) && j > idx) break;
      }
      break;
    }
  });

  const prefix = file.startsWith('admin/')
    ? '/api/admin'
    : file.startsWith('nodes/')
      ? '/api/nodes'
      : PREFIXES[basename(file)] ?? (file.startsWith('servers/') ? '/api/servers' : '');

  starts.forEach((s, n) => {
    const end = n + 1 < starts.length ? starts[n + 1].idx : lines.length;
    // Absolute paths are used as-is; relative ones join the file's prefix.
    const path = s.rawPath.startsWith('/api/') || s.rawPath.startsWith('/api ')
      ? s.rawPath
      : `${prefix}${s.rawPath === '/' ? '' : s.rawPath}`;
    if (!path.startsWith('/api/') && !(file === 'server.ts' && (path === '/health' || path === '/livez' || path === '/readyz'))) return;

    // Description: contiguous // comment lines directly above the registration.
    const descLines: string[] = [];
    for (let j = s.idx - 1; j >= Math.max(0, s.idx - 6); j--) {
      const t = lines[j].trim();
      if (t.startsWith('//')) descLines.unshift(cleanComment(lines[j]));
      else if (t === '' || t.startsWith('*') || t.startsWith('/*') || t.startsWith('*/')) continue;
      else break;
    }
    const summary = (descLines[0] ?? `${s.method} ${path}`).slice(0, 120);
    const description = descLines.join('\n');

    // Options block: registration line through the handler start. The schema
    // can be longer than 20 lines once querystring properties are declared, so
    // locate the callback line instead of using a fixed window.
    let handlerStart = Math.min(s.idx + 20, end);
    for (let j = s.idx + 1; j < Math.min(s.idx + 120, end); j++) {
      if (/^\s*(?:async\s*)?\(/.test(lines[j]) || /^\s*async\s+function\b/.test(lines[j])) {
        handlerStart = j;
        break;
      }
    }
    const head = lines.slice(s.idx, handlerStart).join('\n');
    const requiresAuth = /authenticate|verifyAgentApiKey|requireAuth|apiKeyAuth|withAuth|requireAdmin|require[A-Z][A-Za-z]*\(|onRequest/.test(head);
    const permissions = [...head.matchAll(/require([A-Z][A-Za-z]*)/g)].map((m) => m[1]);

    // Route metadata is intentionally limited to literals. Imported/dynamic schemas
    // cannot be evaluated safely by this script.
    const schema = schemaFromOptions(head);

    // Handler block: observed status codes + referenced error codes.
    const block = lines.slice(s.idx, end).join('\n');
    const statusCodes = [...new Set([
      ...block.matchAll(/reply\.status\(\s*['"]?(\d{3})/g),
      ...block.matchAll(/reply\.code\(\s*['"]?(\d{3})/g),
      ...block.matchAll(/apiError\(\s*reply\s*,\s*(\d{3})/g),
    ].map((m) => m[1]))].sort();
    // Codes are attributed to the operation whose handler block references them.
    // A file-wide union would have every operation in a module claim every code
    // the module can emit, which is not the contract of any single endpoint.
    // `validateRequestBody` answers 400 VALIDATION_ERROR before the handler runs,
    // so it counts even when the handler never names the code.
    const hasSchemaValidation = Boolean(
      schema && typeof schema === 'object' && (
        (schema.querystring && typeof schema.querystring === 'object') ||
        (schema.body && typeof schema.body === 'object' && Object.keys(schema.body as object).length > 0)
      ),
    );
    const errorCodes = [...new Set([
      ...[...block.matchAll(/ErrorCodes\.([A-Z0-9_]+)/g)].map((m) => m[1]),
      ...(/\bvalidateRequestBody\s*\(/.test(head) || hasSchemaValidation ? ['VALIDATION_ERROR'] : []),
      // Routes with an id path parameter look the resource up and answer 404
      // when it is missing (often inside a shared access helper).
      ...(/[:{](?:[A-Za-z0-9_]*Id|id)(?:[/}]|$)/.test(path) ? ['NOT_FOUND'] : []),
    ])];

    found.push({
      method: s.method,
      path,
      op: { file: `src/${file === 'server.ts' ? file : `routes/${file}`}`, line: s.idx + 1, summary: schema?.summary && typeof schema.summary === 'string' ? schema.summary : summary, description: schema?.description && typeof schema.description === 'string' ? schema.description : description, requiresAuth, permissions, schema, statusCodes, errorCodes, mediaTypes: Array.isArray(schema?.produces) ? schema.produces.filter((v): v is string => typeof v === 'string') : [], hasSuccessEnvelope: /\bsuccess\s*:\s*true\b/.test(block) },
    });
  });
  return found;
}

function openapiPath(raw: string): string {
  let path = raw.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
  // Standardize ambiguous `{id}` parameter names by resource so generated
  // clients get meaningful parameter names. The URL shape is unchanged.
  path = path.replace(/^\/api\/admin\/api-keys\/\{id\}/, '/api/admin/api-keys/{apiKeyId}');
  path = path.replace(/^\/api\/admin\/system-errors\/\{id\}/, '/api/admin/system-errors/{errorId}');
  path = path.replace(/^\/api\/plugins\/marketplace\/sources\/\{id\}/, '/api/plugins/marketplace/sources/{sourceId}');
  path = path.replace(/^\/api\/servers\/\{id\}/, '/api/servers/{serverId}');
  return path;
}

function operationId(method: string, path: string): string {
  const suffix = path.replace(/^\//, '').replace(/\{([^}]+)\}/g, 'by_$1').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return `${method.toLowerCase()}_${suffix || 'root'}`;
}

/**
 * Source line numbers move whenever a route file is edited above a
 * registration, so `--check` ignores them. Everything else — paths, methods,
 * schemas, examples, error codes — must match the committed document.
 */
function withoutLineNumbers(value: unknown): string {
  return JSON.stringify(value, (key, val) => (key === 'source' && typeof val === 'string' ? val.replace(/:\d+$/, '') : val));
}

function checkCommitted(serialized: string, count: number, fileCount: number): void {
  let committed: { paths?: Record<string, Record<string, unknown>> };
  try {
    committed = JSON.parse(readFileSync(outPath, 'utf-8')) as { paths?: Record<string, Record<string, unknown>> };
  } catch {
    console.error(`export-openapi --check: ${outPath} is missing or unreadable. Run "pnpm --filter catalyst-backend run openapi:export".`);
    process.exitCode = 1;
    return;
  }
  const rebuilt = JSON.parse(serialized) as { paths: Record<string, Record<string, unknown>> };
  if (withoutLineNumbers(committed) === withoutLineNumbers(rebuilt)) {
    console.log(`export-openapi: ${outPath} matches route source (${count} operations from ${fileCount} files).`);
    return;
  }
  const drifted: string[] = [];
  for (const [path, item] of Object.entries(rebuilt.paths)) {
    for (const [method, operation] of Object.entries(item)) {
      if (withoutLineNumbers(committed.paths?.[path]?.[method]) !== withoutLineNumbers(operation)) drifted.push(`${method.toUpperCase()} ${path}`);
    }
  }
  for (const path of Object.keys(committed.paths ?? {})) if (!(path in rebuilt.paths)) drifted.push(`REMOVED ${path}`);
  console.error(`export-openapi --check: ${outPath} is out of date (${drifted.length} operation(s) differ).`);
  console.error('  Run "pnpm --filter catalyst-backend run openapi:export" and commit the result.');
  for (const line of drifted.slice(0, 25)) console.error(`  - ${line}`);
  if (drifted.length > 25) console.error(`  … ${drifted.length - 25} more`);
  process.exitCode = 1;
}

function main(): void {
  // Route registrations also live one level down (servers/ subfolder).
  const files: string[] = [];
  for (const entry of readdirSync(routesDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.ts')) files.push(entry.name);
    if (entry.isDirectory()) {
      for (const sub of readdirSync(resolve(routesDir, entry.name))) {
        if (sub.endsWith('.ts')) files.push(`${entry.name}/${sub}`);
      }
    }
  }
  files.push('server.ts');
  files.sort();
  const catalog = errorCatalog(files);

  const rootPackage = JSON.parse(readFileSync(resolve(__dirname, '../../package.json'), 'utf-8')) as { version?: string };
  const productVersion = rootPackage.version ?? '0.0.0';

  // Error statuses get one shared Problem schema; each status keeps the subset
  // of stable error codes the handlers can emit for it.
  const allErrorStatuses = new Set<string>(Object.values(catalog.statusByCode));
  for (const status of ['400', '401', '403', '404', '409', '429', '500']) allErrorStatuses.add(status);

  const paths: Record<string, Record<string, unknown>> = {};
  let count = 0;
  for (const file of files) {
    if (basename(file).includes('.test.')) continue;
    for (const { method, path, op } of parseFile(file)) {
      const key = openapiPath(path);
      const params = [...key.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => ({
        name: m[1],
        in: 'path',
        required: true,
        schema: { type: 'string' },
        ...(/(?:^id$|Id$)/.test(m[1]) ? { example: ID_EXAMPLE } : {}),
      }));
      const declared = op.schema ?? {};
      const declaredParams = declared.params && typeof declared.params === 'object' ? declared.params as Record<string, unknown> : undefined;
      const declaredQuery = declared.querystring && typeof declared.querystring === 'object' ? declared.querystring as Record<string, unknown> : undefined;
      const schemaParams = declaredParams?.properties && typeof declaredParams.properties === 'object'
        ? Object.entries(declaredParams.properties as Record<string, unknown>).map(([name, schema]) => ({ name, in: 'path', required: Array.isArray(declaredParams.required) && declaredParams.required.includes(name), schema }))
        : [];
      const queryParams = declaredQuery?.properties && typeof declaredQuery.properties === 'object'
        ? Object.entries(declaredQuery.properties as Record<string, unknown>).map(([name, schema]) => ({ name, in: 'query', required: Array.isArray(declaredQuery.required) && declaredQuery.required.includes(name), schema }))
        : [];
      const declaredHeaders = declared.headers && typeof declared.headers === 'object' ? declared.headers as Record<string, unknown> : undefined;
      const headerParams = declaredHeaders?.properties && typeof declaredHeaders.properties === 'object'
        ? Object.entries(declaredHeaders.properties as Record<string, unknown>).map(([name, schema]) => ({ name, in: 'header', required: Array.isArray(declaredHeaders.required) && declaredHeaders.required.includes(name), schema }))
        : [];
      const parameters = [...params, ...schemaParams.filter((p) => !params.some((existing) => existing.name === p.name)), ...queryParams, ...headerParams];
      const contractRule = contractRuleFor(method, key);
      const contract = contractRule?.schema;
      let declaredResponses = declared.response && typeof declared.response === 'object' ? declared.response as Record<string, unknown> : undefined;
      if (declaredResponses && op.hasSuccessEnvelope) {
        // A handler that statically returns `{ success: true, ... }` satisfies
        // the shared success envelope; upgrade bare `{type: object}` response
        // declarations so the contract names the envelope instead of staying
        // opaque.
        const upgraded = { ...declaredResponses };
        for (const status of ['200', '201']) {
          const candidate = upgraded[status] as Record<string, unknown> | undefined;
          if (candidate && typeof candidate === 'object' && candidate.type === 'object' && !candidate.properties && candidate.additionalProperties === true) {
            upgraded[status] = ref('SuccessEnvelope');
          }
        }
        declaredResponses = upgraded;
      }
      const wrappedResponses = responseObjects(enrichResponse(declaredResponses, method, key), op.mediaTypes) ?? {};
      const declaredErrorStatuses = Object.keys(wrappedResponses).filter((status) => /^[45]\d\d$/.test(status));
      const successResponses = Object.fromEntries(Object.entries(wrappedResponses).filter(([status]) => !/^[45]\d\d$/.test(status)));

      // Every operation publishes at least one 2xx response with a schema.
      let success = successResponses;
      if (!Object.keys(success).some((status) => /^2\d\d$/.test(status)) && !('default' in success)) {
        success = {
          ...success,
          '200': {
            description: 'Successful response.',
            content: { 'application/json': { schema: op.hasSuccessEnvelope ? ref('SuccessEnvelope') : { type: 'object', additionalProperties: true } } },
          },
        };
      }

      const errorStatusSet = new Set<string>([
        ...op.errorCodes.map((code) => catalog.statusByCode[code] ?? errorStatus(code)),
        ...(op.requiresAuth ? ['401'] : []),
        ...(op.requiresAuth || op.permissions.length > 0 ? ['403'] : []),
        ...declaredErrorStatuses,
      ]);
      for (const status of errorStatusSet) if (/^[45]\d\d$/.test(status)) allErrorStatuses.add(status);
      const errorResponses = Object.fromEntries(
        [...errorStatusSet]
          .filter((status) => /^[45]\d\d$/.test(status))
          .sort()
          .map((status) => [status, { $ref: `#/components/responses/Error${status}` }]),
      );
      const generatedResponses = withResponseExamples({ ...success, ...errorResponses });

      const declaredBody = declared.body && Object.keys(declared.body as object).length > 0 ? declared.body : undefined;
      const requestSchema = contract ? ref(contract) : declaredBody ?? { type: 'object', additionalProperties: true };
      const declaredSecurity = Array.isArray(declared.security) ? declared.security : undefined;
      const headerNames = headerParams.map((p) => p.name.toLowerCase());
      const security = declaredSecurity ?? (
        op.requiresAuth
          ? [{ bearerAuth: [], cookieAuth: [] }]
          : headerNames.includes('authorization')
            ? [{ bearerAuth: [] }, { nodeLegacyKey: [] }, { nodeApiKey: [] }]
            : headerNames.some((name) => name === 'x-node-api-key' || name === 'x-node-id')
              ? [{ nodeApiKey: [] }, { nodeLegacyKey: [] }]
              : headerNames.some((name) => name.startsWith('x-catalyst-node'))
                ? [{ nodeApiKey: [] }]
                : []
      );
      const rawTags = Array.isArray(declared.tags) ? declared.tags.filter((tag): tag is string => typeof tag === 'string') : [tagFor(path)];
      const tags = [...new Set(rawTags.map(canonicalTag))];
      const operation: Record<string, unknown> = {
        operationId: operationId(method, key),
        summary: op.summary,
        ...(op.description && op.description !== op.summary ? { description: op.description } : {}),
        tags,
        ...(parameters.length > 0 ? { parameters } : {}),
        ...((contract || declaredBody) ? { requestBody: { required: contractRule?.bodyRequired ?? true, content: { 'application/json': { schema: requestSchema, ...(contract && EXAMPLES[contract] ? { example: EXAMPLES[contract] } : {}) } } } } : {}),
        responses: generatedResponses,
        security,
        'x-catalyst': {
          source: `${op.file}:${op.line}`,
          ...(op.permissions.length > 0 ? { permissionGuards: op.permissions } : {}),
          ...(op.errorCodes.length > 0 ? { errorCodes: op.errorCodes } : {}),
          // A write endpoint that declares no body contract is a gap, not an
          // endpoint that takes nothing. Flag it so readers and the ratchet in
          // openapi-contract.test.ts can see it.
          ...(['POST', 'PUT', 'PATCH'].includes(method) && !contract && !declaredBody ? { bodyUndocumented: true } : {}),
        },
      };
      paths[key] ??= {};
      // First registration wins on method+path duplicates (route shadowing).
      if (paths[key][method.toLowerCase()] === undefined) {
        paths[key][method.toLowerCase()] = operation;
        count++;
      }
    }
  }

  const authWildcard = (method: string): Record<string, unknown> => ({
    operationId: operationId(method, '/api/auth/{path}'),
    summary: 'Proxy Better Auth endpoints',
    description: 'Catch-all Better Auth endpoint handled by the installed Better Auth configuration. Error bodies follow Better Auth response shapes.',
    tags: ['Auth'],
    parameters: [{ name: 'path', in: 'path', required: true, schema: { type: 'string' } }],
    responses: { default: { description: 'Response generated by Better Auth.', content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } } },
    security: [],
    // Better Auth owns this body; the panel does not declare its shape.
    'x-catalyst': { source: 'src/server.ts:799', wildcard: true, ...(['post', 'put', 'patch'].includes(method) ? { bodyUndocumented: true } : {}) },
  });
  paths['/api/auth/{path}'] ??= {};
  for (const method of ['get', 'post', 'put', 'patch', 'delete', 'options']) {
    paths['/api/auth/{path}'][method] = authWildcard(method);
    count++;
  }

  // Plugins contribute routes at runtime, so the contract can only describe the
  // dispatcher src/plugins/loader.ts mounts for every `/api/plugins/{name}/*`
  // path. The matched handler, its auth mode and its response belong to the
  // plugin; an unmatched path answers 404.
  const pluginWildcard = (method: string): Record<string, unknown> => ({
    operationId: operationId(method, '/api/plugins/{pluginName}/{path}'),
    summary: 'Dispatch a route registered by a plugin',
    description: 'Catch-all dispatcher for plugin-contributed routes (see registerPluginRouteDispatcher). The plugin owns the handler, auth mode and response shape.',
    tags: ['Plugins'],
    parameters: [
      { name: 'pluginName', in: 'path', required: true, schema: { type: 'string' } },
      { name: 'path', in: 'path', required: true, schema: { type: 'string' } },
    ],
    responses: {
      '404': { $ref: '#/components/responses/Error404' },
      default: { description: 'Response produced by the plugin handler.', content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } },
    },
    // Plugin routes declare their own auth mode; credentials are optional at
    // the dispatcher level.
    security: [{}, { bearerAuth: [] }, { cookieAuth: [] }],
    'x-catalyst': { source: 'src/plugins/route-table.ts:149', wildcard: true, pluginDispatched: true, ...(['post', 'put', 'patch'].includes(method) ? { bodyUndocumented: true } : {}) },
  });
  paths['/api/plugins/{pluginName}/{path}'] ??= {};
  for (const method of ['get', 'post', 'put', 'patch', 'delete', 'options']) {
    paths['/api/plugins/{pluginName}/{path}'][method] = pluginWildcard(method);
    count++;
  }

  // Versioned canonical surface: /api/v1/*. The original /api/* paths stay
  // working and are published as deprecated aliases of their v1 counterpart.
  const versionedPaths: Record<string, Record<string, unknown>> = {};
  for (const [path, operations] of Object.entries(paths)) {
    if (!path.startsWith('/api/')) continue;
    const versioned = `/api/v1${path.slice('/api'.length)}`;
    const cloned: Record<string, unknown> = {};
    for (const [method, rawOp] of Object.entries(operations)) {
      const op = JSON.parse(JSON.stringify(rawOp)) as Record<string, any>;
      op.operationId = `v1_${op.operationId}`;
      op['x-catalyst'] = { ...(op['x-catalyst'] ?? {}), canonical: true };
      cloned[method] = op;
      const alias = rawOp as Record<string, any>;
      alias.deprecated = true;
      alias.description = `Deprecated alias of ${versioned}.${alias.description ? ` ${alias.description}` : ''}`;
      alias['x-catalyst'] = { ...(alias['x-catalyst'] ?? {}), aliasOf: versioned };
    }
    versionedPaths[versioned] = cloned;
  }
  const allPaths: Record<string, Record<string, unknown>> = { ...paths, ...versionedPaths };

  // Flag 2xx responses whose schema is still a bare object so the contract
  // test can ratchet them down instead of letting new opaque responses slip in.
  for (const operations of Object.values(allPaths)) {
    for (const rawOp of Object.values(operations)) {
      const op = rawOp as Record<string, any>;
      const responses = (op.responses ?? {}) as Record<string, any>;
      let opaque = false;
      for (const [status, entry] of Object.entries(responses)) {
        if (!/^2\d\d$/.test(status) || !entry?.content) continue;
        for (const media of Object.values<any>(entry.content)) {
          const schema = media?.schema;
          if (schema && schema.type === 'object' && schema.additionalProperties === true && !schema.properties) opaque = true;
        }
      }
      if (opaque) op['x-catalyst'] = { ...(op['x-catalyst'] ?? {}), responseOpaque: true };
    }
  }

  const errorStatuses = [...allErrorStatuses].sort();
  const errorSchemas = Object.fromEntries(errorStatuses.map((status) => {
    const codes = catalog.codes.filter((code) => catalog.statusByCode[code] === status);
    return [`Error${status}`, {
      allOf: [{ $ref: '#/components/schemas/Problem' }],
      properties: {
        status: { type: 'integer', const: Number(status) },
        ...(codes.length > 0 ? { code: { type: 'string', enum: codes } } : {}),
      },
      description: codes.length > 0
        ? `${status} problem details: ${codes.join(', ')}`
        : `${status} problem details.`,
    }];
  }));

  const usedTags = [...new Set(Object.values(allPaths).flatMap((ops) => Object.values(ops).flatMap((o) => (o as { tags?: string[] }).tags ?? [])))].sort();

  const doc = {
    openapi: '3.1.0',
    info: {
      title: 'Catalyst API',
      description:
        'Authoritative endpoint contract generated statically from catalyst-backend/src/routes/. ' +
        'Path, method, auth, path parameters, declared request/response schemas, examples and the ' +
        'stable error codes each handler references are read from the route source. Write operations ' +
        'that declare no request-body schema are marked x-catalyst.bodyUndocumented rather than ' +
        'presented as taking no body. Errors are RFC 9457 problem details served as ' +
        'application/problem+json with the stable `code` extension preserved. Canonical paths live ' +
        'under /api/v1; unversioned /api paths remain supported as deprecated aliases (they answer ' +
        'with Deprecation/Sunset policy requiring a deprecation window of at least 12 months before ' +
        'removal). Generated by scripts/export-openapi.ts — do not edit by hand.',
      version: productVersion,
      'x-catalyst-api-version': 'v1',
    },
    servers: [{
      url: '{origin}',
      description: 'Panel origin. Replace with your deployment URL (the contract paths include /api/v1).',
      variables: {
        origin: { default: 'http://localhost:3000', description: 'Scheme, host and port of the Catalyst backend.' },
      },
    }],
    security: [],
    tags: usedTags.map((name) => ({ name, description: TAG_DESCRIPTIONS[name] ?? 'Catalyst API endpoints.' })),
    paths: Object.fromEntries(Object.entries(allPaths).sort(([a], [b]) => a.localeCompare(b))),
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', description: 'Admin/user API key or bearer token.' },
        cookieAuth: { type: 'apiKey', in: 'cookie', name: 'session', description: 'Panel session cookie.' },
        nodeApiKey: { type: 'apiKey', in: 'header', name: 'x-catalyst-node-token', description: 'Node agent API key (preferred header). The legacy x-node-api-key header is accepted as nodeLegacyKey.' },
        nodeLegacyKey: { type: 'apiKey', in: 'header', name: 'x-node-api-key', description: 'Legacy node agent API key header.' },
      },
      responses: Object.fromEntries([
        ...errorStatuses.map((status) => [`Error${status}`, {
          description: `${status} problem details response.`,
          content: { 'application/problem+json': { schema: { $ref: `#/components/schemas/Error${status}` } } },
        }]),
      ]),
      schemas: {
        ...CONTRACTS,
        ...RESPONSE_CONTRACTS,
        ErrorCode: { type: 'string', enum: catalog.codes, description: 'Stable machine-readable API error code.' },
        Problem: {
          type: 'object',
          required: ['type', 'title', 'status', 'detail', 'code', 'error'],
          properties: {
            type: { type: 'string', format: 'uri', description: 'Stable problem-type URI: https://catalyst.dev/problems/<CODE>.' },
            title: { type: 'string' },
            status: { type: 'integer', minimum: 400, maximum: 599 },
            detail: { type: 'string' },
            instance: { type: 'string' },
            code: { $ref: '#/components/schemas/ErrorCode' },
            error: { type: 'string', description: 'Legacy alias of detail kept for existing clients.' },
            params: { type: 'object', additionalProperties: true },
            details: {},
            requestId: { type: 'string' },
          },
          additionalProperties: true,
          description: 'RFC 9457 problem details with Catalyst error code extensions.',
        },
        ...errorSchemas,
      },
    },
  };

  const serialized = `${JSON.stringify(doc, null, 2)}\n`;
  if (checkOnly) {
    checkCommitted(serialized, count, files.length);
    return;
  }
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, serialized);
  console.log(`export-openapi: ${count} operations from ${files.length} files → ${outPath}`);
}

main();
