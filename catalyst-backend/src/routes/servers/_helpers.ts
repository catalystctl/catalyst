import { prisma } from '../../db.js';
import type { FastifyReply } from "fastify";
import { describeError } from '../../utils/describe-error.js';
import { decryptBackupConfig, redactBackupConfig } from "../../services/backup-credentials.js";
// SECURITY NOTE: decryptBackupConfig MUST always be followed by redactBackupConfig
// when used in API response paths. Never expose decrypted credentials to clients.
import path from "path";
import { fileURLToPath } from "url";
import { captureSystemError } from "../../services/error-logger.js";
import { normalizeHostIp } from "../../utils/ipam.js";
import { hasGrant } from "../../lib/permissions.js";

import { getSecuritySettings } from "../../services/mailer.js";
import { apiError } from "../../lib/http-error.js";
import { ErrorCodes } from "../../shared-types.js";
import { config } from "../../config.js";
import { resolveEffectiveBackupLocation } from "../../lib/backup-local-dir.js";
import { resolvePrincipal } from "../../lib/rbac/resolver.js";
import {
  canServer,
  effectiveServerPermissions,
  effectiveServerPermissionsUser,
  evaluateServerAction,
  type ServerActionOptions,
  type ServerActionTarget,
} from "../../lib/rbac/check.js";
import { flatPrincipalPermission } from "../../lib/rbac/principal.js";
import { requestRbacPrincipal, resolveActorPrincipal } from "../../lib/rbac/request.js";
import type { Principal } from "../../lib/rbac/types.js";


export const INVITE_EXPIRY_DAYS = 7;

export * from './_helpers-providers.js';

// Legacy owner permission presets remain re-exported for compatibility.
export {
  DEFAULT_PERMISSION_PRESETS,
  OWNER_SERVER_PERMISSIONS,
} from "../../lib/server-lifecycle.js";



// Runtime derivation helpers live in lib/template-runtime.ts so the non-HTTP
// start paths (cron tasks, crash restart, start-after-backup, node-reconnect
// replay) can share one implementation instead of re-deriving a subset.
import {
  parsePortValue,
  parseStoredPortBindings,
  } from "../../lib/template-runtime.js";

// Re-exported for the routes that import them from this module by name.
export {
  MAX_PORT,
  parsePortValue,
  parseStoredPortBindings,
  patchTemplateForRuntime,
  resolveTemplateImage,
  syncPortEnvironmentVariables,
} from "../../lib/template-runtime.js";

export const normalizePortBindings = (value: unknown, primaryPort: number) => {
  // The map keeps request-supplied port numbers out of dynamic property writes.
  const bindings = new Map<number, number>();
  const usedHostPorts = new Set<number>();

  if (value && typeof value === "object") {
    for (const [containerKey, hostValue] of Object.entries(value as Record<string, unknown>)) {
      const containerPort = parsePortValue(containerKey);
      const hostPort = parsePortValue(hostValue);
      if (!containerPort || !hostPort) {
        throw new Error("Invalid port binding value");
      }
      if (usedHostPorts.has(hostPort)) {
        throw new Error(`Host port ${hostPort} appears multiple times in port bindings`);
      }
      usedHostPorts.add(hostPort);
      bindings.set(containerPort, hostPort);
    }
  }

  if (!bindings.get(primaryPort)) {
    bindings.set(primaryPort, primaryPort);
  }

  return Object.fromEntries(bindings) as Record<number, number>;
};

/**
 * Agent rejection text for a server whose node denies networkMode "host"
 * (containerd.allow_host_network). The power route maps this to
 * ErrorCodes.HOST_NETWORK_DISABLED so the panel can offer the one-click
 * enable instead of a dead-end error.
 */
export const isHostNetworkDisabledAgentError = (message: string): boolean =>
  /networkMode "host" is disabled on this node/i.test(message);

/**
 * Agent rejection text for a CPU pin the node cannot honour. The agent reads
 * the live effective cpuset of the container's parent cgroup, so it is the
 * authoritative check: a mask the panel accepted (because the node had not
 * reported its CPU set) can still be refused at container creation. The
 * prefixes come from `catalyst-agent/src/runtime_manager/helpers.rs`.
 */
export const isCpuAffinityUnavailableAgentError = (message: string): boolean =>
  /cpu_affinity_unavailable:/i.test(message);

/** Agent rejection text for a malformed mask (only reachable from a non-panel client). */
export const isInvalidCpuAffinityAgentError = (message: string): boolean =>
  /invalid_cpu_affinity:/i.test(message);

// Port allocation helpers live in lib/server-ports.ts so the clone service can
// use them without importing this HTTP module.
export {
  WILDCARD_HOST,
  collectUsedHostPortsByIp,
  findAvailableHostPort,
  findPortConflict,
} from "../../lib/server-ports.js";

// Response-shaping helper: resolves the host-side primary port for the
// connection payload. Kept in the route layer because only HTTP responses use it.
export const resolvePrimaryHostPort = (server: any) => {
  const primaryPort = parsePortValue(server?.primaryPort ?? undefined);
  if (!primaryPort) return null;
  const bindings = parseStoredPortBindings(server?.portBindings);
  return bindings[primaryPort] ?? primaryPort;
};

/**
 * Syncs port-related environment variables with the primaryPort.
 * This ensures that the server listens on the same port that is used for port forwarding.
 * Common port variable names: SERVER_PORT, PORT, GAME_PORT, QUERY_PORT (for secondary ports)
 */

// Re-export from utils so existing route imports keep working.
export {
  injectPterodactylCompatibilityVars,
  type PteroEnvServer,
} from "../../utils/pterodactyl-env.js";

export const resolveHostNetworkIp = (server: any, fallbackNode?: { publicAddress?: string }) => {
  if (server?.networkMode !== "host") {
    return null;
  }
  if (typeof server?.environment?.CATALYST_NETWORK_IP === "string") {
    try {
      return normalizeHostIp(server.environment.CATALYST_NETWORK_IP);
    } catch {
      return null;
    }
  }
  const candidate = fallbackNode?.publicAddress ?? server?.node?.publicAddress ?? null;
  if (!candidate) return null;
  try {
    return normalizeHostIp(candidate);
  } catch {
    return null;
  }
};

export const buildConnectionInfo = (
  server: any,
  fallbackNode?: { publicAddress?: string }
) => {
  const assignedIp = server.primaryIp ?? null;
  const nodeIp = fallbackNode?.publicAddress ?? server.node?.publicAddress ?? null;
  const hostNetworkIp = resolveHostNetworkIp(server, fallbackNode);
  const host = assignedIp || hostNetworkIp || nodeIp || null;

  return {
    assignedIp,
    nodeIp,
    hostNetworkIp,
    host,
    port: resolvePrimaryHostPort(server),
  };
};


export const withConnectionInfo = (
  server: any,
  fallbackNode?: {
    publicAddress?: string;
    serverDataDir?: string | null;
    backupLocalDir?: string | null;
  },
) => {
  // The node relation is preferred (GET/list include it); callers that only
  // pass the node separately (create/clone) still resolve the effective
  // backup location from it.
  const node = server?.node ?? fallbackNode ?? {};
  const effectiveBackup = resolveEffectiveBackupLocation(
    { uuid: server?.uuid ?? "", backupLocalDir: server?.backupLocalDir ?? null },
    {
      backupLocalDir: node?.backupLocalDir ?? null,
      serverDataDir: node?.serverDataDir ?? null,
    },
  );
  return {
    ...server,
    backupS3Config: redactBackupConfig(decryptBackupConfig(server.backupS3Config)),
    backupSftpConfig: redactBackupConfig(decryptBackupConfig(server.backupSftpConfig)),
    backupLocalDir: server?.backupLocalDir ?? null,
    effectiveBackupLocation: { path: effectiveBackup.path, source: effectiveBackup.source },
    connection: buildConnectionInfo(server, fallbackNode),
  };
};

export const __filename = fileURLToPath(import.meta.url);
export const __dirname = path.dirname(path.dirname(__filename));
// Using shared prisma instance from db.ts
export let fileRateLimitMax = 60;
export let fileRateLimitWindowMs: string | number = "1 minute";
export let maxBufferBytes = 50 * 1024 * 1024;
try {
  const settings = await getSecuritySettings();
  fileRateLimitMax = settings.fileRateLimitMax;
  fileRateLimitWindowMs = settings.fileRateLimitWindowMs;
  maxBufferBytes = (settings.maxBufferMb ?? 50) * 1024 * 1024;
} catch (error: any) {
  captureSystemError({
    level: 'warn',
    component: 'ServerRoutes',
    message: `Failed to load security settings for file rate limits: ${describeError(error)}`,
    stack: error?.stack,
  }).catch(() => {});
  console.warn("Failed to load security settings for file rate limits");
}

export const isMaxBufferError = (error: any): boolean =>
  error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ||
  (error?.message && String(error.message).includes("maxBuffer length exceeded"));

/**
 * Reject a JSON file-content request early when it is larger than the panel's
 * configured max-upload gate.
 *
 * Why this exists: `POST /servers/:id/files/write` (and the sibling
 * create/permissions routes) carry the file body as JSON, so they inherit
 * Fastify's global 10MB `bodyLimit` (server.ts). That global cap is a
 * request-envelope guard, not the panel's file-size policy — the panel exposes
 * `fileTunnelMaxUploadMb` (default 500MB) for that, and every streaming route
 * (files/upload, the file tunnel) already honours it. Without this an 11MB
 * `server.properties` was rejected with a bare `FST_ERR_CTP_BODY_TOO_LARGE`
 * ("Request body is too large") even though an 11MB upload via the file
 * manager succeeded.
 *
 * This runs in `preParsing`, so an oversized upload is refused from the
 * Content-Length header before the body is buffered. Chunked requests carry no
 * length; `enforceFileWriteContentLimit` in the handler is the authoritative
 * backstop for those.
 *
 * Returns true when the request was rejected (the caller must return).
 */
export const rejectOversizedFileWrite = (
  request: { headers: Record<string, unknown> },
  reply: FastifyReply,
  maxBytes: number,
  maxMb: number,
): boolean => {
  const declared = Number(request.headers["content-length"] ?? NaN);
  if (!Number.isFinite(declared) || declared <= maxBytes) {
    return false;
  }
  apiError(reply, 413, ErrorCodes.FILE_TOO_LARGE, `Upload exceeds maximum size of ${maxMb}MB`, {
    params: { maxMb },
  });
  // Pause (do not destroy) the socket so the client is not reset mid-upload.
  // Nothing is buffered: the body is never read.
  const raw = (request as unknown as { raw?: { pause: () => void } }).raw;
  if (raw && typeof raw.pause === 'function') raw.pause();
  return true;
};

/**
 * Authoritative size gate for the parsed file content. Catches chunked uploads
 * that declared no Content-Length. Returns true when the request was rejected.
 */
export const enforceFileWriteContentLimit = (
  content: unknown,
  reply: FastifyReply,
  maxBytes: number,
  maxMb: number,
): boolean => {
  if (typeof content !== "string") {
    return false;
  }
  if (Buffer.byteLength(content, "utf8") <= maxBytes) {
    return false;
  }
  apiError(reply, 413, ErrorCodes.FILE_TOO_LARGE, `Upload exceeds maximum size of ${maxMb}MB`, {
    params: { maxMb },
  });
  return true;
};

export const maxBufferErrorResponse = () => {
  const currentMb = Math.round(maxBufferBytes / (1024 * 1024));
  return {
    error: "Output buffer limit exceeded",
    code: "MAX_BUFFER_EXCEEDED",
    currentMaxBufferMb: currentMb,
    recommendedMaxBufferMb: Math.max(currentMb * 2, 100),
  };
};




/** Manage shares only with server.share on this server; owners always have it. */
export const canManageSubusers = async (
  userId: string,
  server: { id: string; ownerId: string; nodeId: string },
  actor: Actor,
): Promise<boolean> => {
  const principal = await resolveActorPrincipal(actor, userId);
  return canServer(principal, 'server.share', server);
};

/**
 * Authenticated principal for key-scope ceilings (request.user shape: the
 * authenticate middleware sets permissions to the KEY's scope on the
 * API-key path, the owner's role set on the session path).
 */
export interface Actor {
  permissions?: string[];
  apiKeyId?: string;
  rbacPrincipal?: Principal;
  /** Present only on the SYSTEM_ACTOR sentinel. */
  system?: true;
}

/**
 * Sentinel for system/cron callers with no user context: no apiKeyId, so
 * key-scope enforcement is inert by construction. Never substitute this for
 * a request-scoped caller — thread request.user instead.
 */
export const SYSTEM_ACTOR: Actor = { system: true };

/**
 * @deprecated Legacy standalone key-scope gate. Retained only for consumers
 * outside the server-route cutover (routes/sftp.ts, routes/console-stream.ts,
 * authz-fixes.test.ts). The target-aware canServer/canPanel/canNode checks
 * already intersect the API-key ceiling via the principal, so server routes
 * must not call this separately.
 */
export const enforceKeyScope = (
  actor: Actor | undefined,
  permission: string,
): boolean => {
  if (!actor?.apiKeyId) return true;
  if (actor.rbacPrincipal) return flatPrincipalPermission(actor.rbacPrincipal, permission);
  return hasGrant(actor.permissions ?? [], permission);
};

export const ensureServerAccess = async (
  serverId: string,
  userId: string,
  permission: string,
  reply: FastifyReply,
  actor: Actor,
  options?: { allowSuspended?: boolean },
) => loadServerForAction(serverId, userId, [permission], reply, actor, options);

/**
 * Like {@link ensureServerAccess}, but the caller must hold EVERY permission in
 * the list (owner and full-admin roles pass unconditionally).
 *
 * Used where one request can touch several independently gated field families
 * (PUT /servers/:id after the server.startup / server.resources / server.network
 * split), so an operation cannot ride a permission it does not hold. The
 * node-manage branch is deliberately absent: it reaches the route through its
 * own checks and per-family grants are re-asserted by the caller.
 */
export const ensureServerAccessAll = async (
  serverId: string,
  userId: string,
  permissions: string[],
  reply: FastifyReply,
  actor: Actor,
) => loadServerForAction(
  serverId,
  userId,
  permissions.length > 0 ? permissions : ["server.update"],
  reply,
  actor,
);

export const isSuspensionEnforced = () => config.suspension.enforced;

export const isSuspensionDeleteBlocked = () =>
  process.env.SUSPENSION_DELETE_POLICY === "block";

export const ensureNotSuspended = (server: any, reply: FastifyReply, message?: string) => {
  if (!isSuspensionEnforced()) {
    return true;
  }
  if (!server?.suspendedAt) {
    return true;
  }
  reply.status(423).send({
    error: message || "Server is suspended",
    code: ErrorCodes.SERVER_SUSPENDED,
    suspendedAt: server.suspendedAt,
    suspensionReason: server.suspensionReason ?? null,
  });
  return false;
};

export interface LoadServerActionOptions extends ServerActionOptions {
  deniedMessage?: string;
  suspendedMessage?: string;
  includeNode?: boolean;
}

/** Authorize an already-loaded server using the canonical action ordering. */
export async function ensureServerAction(
  server: ServerActionTarget | null,
  userId: string,
  permissions: readonly string[],
  reply: FastifyReply,
  actor: Actor,
  options: LoadServerActionOptions = {},
): Promise<boolean> {
  if (server === null) {
    apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
    return false;
  }
  const principal = await resolveActorPrincipal(actor, userId);
  const failure = evaluateServerAction(principal, server, permissions, {
    ...options,
    suspensionEnforced: options.suspensionEnforced ?? isSuspensionEnforced(),
  });
  if (failure === 'not_found') {
    apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
    return false;
  }
  if (failure === 'forbidden') {
    apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, options.deniedMessage ?? "Forbidden");
    return false;
  }
  if (failure === 'suspended') {
    ensureNotSuspended(server, reply, options.suspendedMessage);
    return false;
  }
  return true;
}

/**
 * Load and authorize one server for an action. The returned row includes the
 * template for existing server-route callers; includeNode opts into the node
 * relation for power/lifecycle handlers.
 */
export async function loadServerForAction(
  serverId: string,
  userId: string,
  permissions: readonly string[],
  reply: FastifyReply,
  actor: Actor,
  options: LoadServerActionOptions = {},
) {
  const server = await prisma.server.findUnique({
    where: { id: serverId },
    include: { template: true, ...(options.includeNode ? { node: true } : {}) },
  });
  if (!(await ensureServerAction(server, userId, permissions, reply, actor, options))) return null;
  return server;
}

/**
 * @deprecated Legacy flat any-of gate over request.user.permissions. Retained
 * only for consumers outside the server-route cutover (authz-fixes.test.ts).
 * New code must resolve the request principal and use the target-aware
 * canServer/canPanel/canNode checks from lib/rbac/check.js.
 */
export const checkAnyPerm = (request: any, permissions: string[]): boolean => {
  const principal = requestRbacPrincipal(request);
  if (principal) return permissions.some((permission) => flatPrincipalPermission(principal, permission));
  const perms: string[] = request.user?.permissions ?? [];
  return permissions.some((permission) => hasGrant(perms, permission));
};

/** Check one user/key principal against one concrete server target. */
export const canAccessServer = async (
  userId: string,
  server: { id?: string; ownerId: string; nodeId: string },
  actor: Actor,
  requiredPermission = "server.read",
): Promise<boolean> => {
  if (!server.id) return false;
  const principal = await resolveActorPrincipal(actor, userId);
  return canServer(principal, requiredPermission, {
    id: server.id,
    nodeId: server.nodeId,
    ownerId: server.ownerId,
  });
};

/**
 * Canonical server-scoped permission set — lives in lib/permissions-catalog
 * (single source for grants validation, effective-permissions mapping, and
 * the frontend checklist via GET /api/permissions/server). Re-exported here
 * for existing import sites.
 */
export { ALL_SERVER_PERMISSIONS } from '../../lib/permissions-catalog.js';

/** Effective server permissions from the same compiled set used for enforcement. */
export const getEffectiveServerPermissions = async (
  userId: string,
  server: { id?: string; ownerId: string; nodeId: string },
  serverAccessOrActor?: Array<{ userId: string; permissions: string[] }> | Actor,
  preComputedOwner?: boolean,
  preComputedExplicitAccess?: boolean,
  preComputedNodeAccess?: boolean,
): Promise<string[]> => {
  // Legacy row/boolean hints remain in the signature for existing callers;
  // live compiled access is authoritative and cannot be widened by a stale hint.
  const actor = Array.isArray(serverAccessOrActor) ? undefined : serverAccessOrActor;
  void preComputedOwner;
  void preComputedExplicitAccess;
  void preComputedNodeAccess;
  if (!server.id) return [];
  const target = {
    id: server.id,
    nodeId: server.nodeId,
    ownerId: server.ownerId,
  };
  if (actor !== undefined) {
    const principal = await resolveActorPrincipal(actor, userId);
    return [...effectiveServerPermissions(principal, target)];
  }
  const principal = await resolvePrincipal({ userId });
  return [...effectiveServerPermissionsUser(principal.user, target)];
};

export const isArchiveName = (value: string) => {
  const lowered = value.toLowerCase();
  return (
    lowered.endsWith(".tar.gz") ||
    lowered.endsWith(".tgz") ||
    lowered.endsWith(".zip")
  );
};

export const ensureDatabasePermission = async (
  serverId: string,
  userId: string,
  reply: FastifyReply,
  permission: string,
  message: string,
  actor: Actor,
) => {
  const server = await loadServerForAction(serverId, userId, [permission], reply, actor, {
    deniedMessage: message,
  });
  return server !== null;
};

// Database identifier helpers live in lib/server-lifecycle.ts so the clone
// service can provision credentials without importing this HTTP module.
export {
  generateSafeIdentifier,
  isValidDatabaseIdentifier,
} from "../../lib/server-lifecycle.js";

// Request-input normalization for the database routes; kept in the route layer
// because it exists to sanitize a user-supplied name before validation.
export const toDatabaseIdentifier = (value: string) => {
  // Limit input length to prevent ReDoS attacks
  const sanitized = value.slice(0, 100);
  return sanitized
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_")
    .replace(/_{2,}/g, "_")
    .replace(/^_+|_+$/g, "");
};



// Re-exports for sub-route modules. This module imports only what it uses
// itself; everything sub-route modules need is re-exported straight from the
// defining module, so nothing is imported twice under two names.
export { prisma } from '../../db.js';
export type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
export type { PrismaClient } from '../../generated/prisma/client.js';
export { decryptBackupConfig, encryptBackupConfig, redactBackupConfig } from "../../services/backup-credentials.js";
export { revokeSftpTokensForUser } from "../../services/sftp-token-manager.js";
export { ServerStateMachine } from "../../services/state-machine.js";
export { ServerState } from "../../shared-types.js";
export { createWriteStream } from "fs";
export { promises as fs } from "fs";
export { default as path } from "path";
export { fileURLToPath } from "url";
export type { Readable } from "stream";
export { pipeline } from "stream/promises";
export { captureSystemError } from "../../services/error-logger.js";
export { auth } from "../../auth.js";
export { serialize } from '../../utils/serialize.js';
export { randomBytes } from "crypto";
export {
  allocateIpForServer,
  releaseIpForServer,
  normalizeHostIp,
  shouldUseIpam,
} from "../../utils/ipam.js";
// @deprecated Legacy node-access lookup retained for routes/sftp.ts (outside
// the server-route cutover). Server routes must use hasAnyNodeGrant/canNode
// from lib/rbac/check.js against the resolved request principal instead.
export { hasNodeAccess, getUserAccessibleNodes } from "../../lib/permissions.js";
export { serverCloneSchema, serverClonePreflightSchema, cloneModeSchema, serverCreateSchema, serverUpdateSchema, validateRequestBody } from "../../lib/validation.js";
export {
  DatabaseProvisioningError,
  dropDatabase,
  provisionDatabase,
  rotateDatabasePassword,
} from "../../services/mysql.js";
export {
  getModManagerSettings,
  getSecuritySettings,
  renderInviteEmail,
  sendEmail,
} from "../../services/mailer.js";
export { resolveModrinthGameVersion } from "../../services/modrinth-version-resolver.js";


// Template-variable rule evaluation lives in lib/server-lifecycle.ts so the
// clone service can validate the resolved environment without importing this
// HTTP module.
export { validateVariableRule } from "../../lib/server-lifecycle.js";

export { validateAndNormalizePath, validateAndNormalizePaths, normalizeRequestPath, validateServerId } from "../../lib/path-validation.js";
