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
import { hasGrant, hasNodeAccess } from "../../lib/permissions.js";
import { READ_PERMISSIONS, expandPermissionAliases } from "../../lib/permission-vocabulary.js";
import { decideServerAccess } from "../../lib/server-access.js";

import { getSecuritySettings } from "../../services/mailer.js";
import { apiError } from "../../lib/http-error.js";
import { ErrorCodes } from "../../shared-types.js";
import { config } from "../../config.js";


export const INVITE_EXPIRY_DAYS = 7;

export * from './_helpers-providers.js';

// Owner permission presets live in lib/server-lifecycle.ts so the clone
// service can grant them without importing this HTTP module.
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


export const withConnectionInfo = (server: any, fallbackNode?: { publicAddress?: string }) => ({
    ...server,
    backupS3Config: redactBackupConfig(decryptBackupConfig(server.backupS3Config)),
    backupSftpConfig: redactBackupConfig(decryptBackupConfig(server.backupSftpConfig)),
    connection: buildConnectionInfo(server, fallbackNode),
  });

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




// Re-export pure access decision helper for unit tests / callers.
export { decideServerAccess } from "../../lib/server-access.js";
export type { ServerAccessDecision } from "../../lib/server-access.js";

/**
 * Whether the user may manage subusers/invites on this server: the owner,
 * or a manage path (admin.write/*, node access + node.server_manage).
 *
 * Deliberately NOT granted by plain ServerAccess rows or scoped role grants
 * (RoleServerGrant/RoleNodeGrant): inviting and removing users is an
 * ownership-level action, not a server permission a subuser can hold.
 */
export const canManageSubusers = async (
  userId: string,
  server: { id: string; ownerId: string; nodeId: string },
  actor: Actor,
): Promise<boolean> => {
  // Key-scope ceiling (interim): subuser management is an ownership-level
  // capability with no catalog permission yet — a key must hold a full
  // admin bit to exercise it. Owner-via-key cannot mint an unrepresentable
  // capability; allPermissions and admin keys still work.
  if (!enforceKeyScope(actor, "admin.write")) return false;
  if (server.ownerId === userId) return true;
  const { resolveServerPermissions } = await import("../../lib/permissions-catalog.js");
  const { decideServerAccess } = await import("../../lib/server-access.js");
  const rolePerms = await resolveServerPermissions(userId, server.id, server.nodeId);
  const decision = decideServerAccess({
    isOwner: false,
    // ServerAccess rows are excluded by design — see doc comment.
    hasExplicitServerAccess: false,
    rolePermissions: rolePerms,
    hasNodeAccess: await hasNodeAccess(prisma, userId, server.nodeId),
  });
  return decision.allowed && (decision.reason === "admin" || decision.reason === "node_manage");
};

/**
 * Authenticated principal for key-scope ceilings (request.user shape: the
 * authenticate middleware sets permissions to the KEY's scope on the
 * API-key path, the owner's role set on the session path).
 */
export interface Actor {
  permissions?: string[];
  apiKeyId?: string;
  /** Present only on the SYSTEM_ACTOR sentinel. */
  system?: true;
}

/**
 * Sentinel for system/cron callers with no user context: no apiKeyId, so
 * key-scope enforcement is inert by construction. Never substitute this for
 * a request-scoped caller — thread request.user instead.
 */
export const SYSTEM_ACTOR: Actor = { system: true };

export const enforceKeyScope = (
  actor: Actor | undefined,
  permission: string,
): boolean => {
  if (!actor?.apiKeyId) return true;
  return hasGrant(actor.permissions ?? [], permission);
};

export const ensureServerAccess = async (
  serverId: string,
  userId: string,
  permission: string,
  reply: FastifyReply,
  // Mandatory actor: the key-scope ceiling below must never be silently
  // skipped. System/cron callers pass SYSTEM_ACTOR.
  actor: Actor,
  options?: { allowSuspended?: boolean },
) => {
  const server = await prisma.server.findUnique({
    where: { id: serverId },
    include: { template: true },
  });
  if (!server) {
    apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
    return null;
  }
  if (!options?.allowSuspended && !ensureNotSuspended(server, reply)) {
    return null;
  }

  // Explicit per-server permission grant (only needed for non-owners).
  // hasGrant — not a raw `permissions: { has }` DB filter — so legacy split
  // values on unmigrated rows keep satisfying the new requirements.
  let hasExplicitServerAccess = false;
  if (server.ownerId !== userId) {
    const access = await prisma.serverAccess.findFirst({
      where: { serverId, userId },
      select: { permissions: true },
    });
    hasExplicitServerAccess = access ? hasGrant(access.permissions, permission) : false;
  }

  // Server-scoped resolution: global role perms + RoleServerGrant +
  // RoleNodeGrant rows covering this server.
  const { resolveServerPermissions } = await import("../../lib/permissions-catalog.js");
  const rolePerms =
    server.ownerId === userId
      ? []
      : await resolveServerPermissions(userId, serverId, server.nodeId);
  const hasNodeAccessToServer =
    server.ownerId === userId
      ? false
      : await hasNodeAccess(prisma, userId, server.nodeId);

  const decision = decideServerAccess({
    isOwner: server.ownerId === userId,
    hasExplicitServerAccess,
    rolePermissions: rolePerms,
    hasNodeAccess: hasNodeAccessToServer,
    // A global role granting exactly this server permission counts the same
    // as a per-server grant (mirrored by getEffectiveServerPermissions).
    requiredPermission: permission,
  });

  if (!decision.allowed) {
    apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
    return null;
  }
  if (!enforceKeyScope(actor, permission)) {
    apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
    return null;
  }
  return server;
};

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
) => {
  const server = await prisma.server.findUnique({
    where: { id: serverId },
    include: { template: true },
  });
  if (!server) {
    apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
    return null;
  }
  if (!ensureNotSuspended(server, reply)) {
    return null;
  }

  const required = permissions.length > 0 ? permissions : ["server.update"];
  const isOwner = server.ownerId === userId;

  if (!isOwner) {
    const { resolveServerPermissions } = await import("../../lib/permissions-catalog.js");
    const rolePerms = await resolveServerPermissions(userId, serverId, server.nodeId);
    const isFullAdmin =
      rolePerms.includes("*") || rolePerms.includes("admin.write");
    if (!isFullAdmin) {
      const access = await prisma.serverAccess.findFirst({
        where: { serverId, userId },
        select: { permissions: true },
      });
      const rowPerms = (access?.permissions as string[] | undefined) ?? [];
      const missing = required.filter(
        (permission) =>
          !hasGrant(rowPerms, permission) && !hasGrant(rolePerms, permission),
      );
      if (missing.length > 0) {
        apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
        return null;
      }
    }
  }

  for (const permission of required) {
    if (!enforceKeyScope(actor, permission)) {
      apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
      return null;
    }
  }
  return server;
};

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

// Check permissions from request.user.permissions (populated by auth middleware)
export const checkPerm = (request: any, permission: string): boolean => {
  const perms: string[] = request.user?.permissions ?? [];
  return hasGrant(perms, permission);
};

export const checkAnyPerm = (request: any, permissions: string[]): boolean => {
  const perms: string[] = request.user?.permissions ?? [];
  return permissions.some((p) => hasGrant(perms, p));
};

export const checkIsAdmin = (request: any, required: "admin.read" | "admin.write" = "admin.read"): boolean => {
  const perms: string[] = request.user?.permissions ?? [];
  return perms.includes('*') || perms.includes('admin.write') || (required === 'admin.read' && perms.includes('admin.read'));
};

export const ensureSuspendPermission = (
  request: any,
  reply: FastifyReply,
  message?: string
) => {
  if (checkAnyPerm(request, ['*', 'admin.write', 'server.suspend'])) {
    return true;
  }
  apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, message || "Admin access required");
  return false;
};

/**
 * Check if user can access a server for `requiredPermission`.
 * Delegates to the canonical resolveServerAccess/decideServerAccess contract
 * (single source of truth) after enforcing the API-key scope ceiling.
 */
export const canAccessServer = async (
  userId: string,
  server: { id?: string; ownerId: string; nodeId: string },
  // Mandatory actor (request.user or SYSTEM_ACTOR): the key ceiling below
  // must never be silently skipped by an unthreaded call site.
  actor: Actor,
  requiredPermission = "server.read",
): Promise<boolean> => {
  // Key-scope ceiling: an API key must itself cover at least one
  // server-scoped permission (or an admin bit) — the owner's grants never
  // widen a key. Mirrors the route-config hook: a key holding no
  // server-scoped value cannot see or act on servers at all.
  if (
    actor.apiKeyId &&
    !(ALL_SERVER_PERMISSION_KEYS as readonly string[]).some((p) =>
      hasGrant(actor.permissions ?? [], p),
    )
  ) {
    return false;
  }
  if (server.ownerId === userId) return true;
  const { resolveServerAccess } = await import("../../lib/server-access-guard.js");
  const decision = await resolveServerAccess(userId, server, requiredPermission);
  return decision.allowed;
};

/**
 * Canonical server-scoped permission set — lives in lib/permissions-catalog
 * (single source for grants validation, effective-permissions mapping, and
 * the frontend checklist via GET /api/permissions/server). Re-exported here
 * for existing import sites.
 */
export { ALL_SERVER_PERMISSIONS } from '../../lib/permissions-catalog.js';
import { ALL_SERVER_PERMISSIONS as ALL_SERVER_PERMISSION_KEYS } from '../../lib/permissions-catalog.js';

/**
 * Effective server-scoped permissions.
 * Same AuthZ contract as decideServerAccess:
 * - owner / admin.write|`*` / (node access + node.update) → ALL_SERVER_PERMISSIONS
 * - explicit ServerAccess → that row's permissions, UNION role-granted
 *   server permissions (global roles may grant granular server perms —
 *   they apply across all servers, mirroring decideServerAccess's
 *   requiredPermission branch)
 * - RoleServerGrant / RoleNodeGrant rows (role wizard scoped access) are
 *   part of the scoped resolution when server.id is provided
 * - bare node assignment → [] (NOT a grant)
 *
 * preComputedNodeAccess only means "user is assigned to the node"; it does NOT
 * imply full server powers. Callers must not treat it as a bypass.
 */
export const getEffectiveServerPermissions = async (
  userId: string,
  server: { id?: string; ownerId: string; nodeId: string },
  serverAccess?: Array<{ userId: string; permissions: string[] }>,
  preComputedOwner?: boolean,
  preComputedExplicitAccess?: boolean,
  preComputedNodeAccess?: boolean,
): Promise<string[]> => {
  if (preComputedOwner ?? server.ownerId === userId) {
    return [...ALL_SERVER_PERMISSION_KEYS];
  }

  // Server-scoped resolution: global role perms + RoleServerGrant +
  // RoleNodeGrant covering this server (when server.id is known).
  const { resolveServerPermissions } = await import("../../lib/permissions-catalog.js");
  const rolePermissions = server.id
    ? await resolveServerPermissions(userId, server.id, server.nodeId)
    : await (
        await import("../../lib/permissions-catalog.js")
      ).resolveUserPermissions(userId);

  const hasExplicitServerAccess =
    preComputedExplicitAccess ??
    Boolean(serverAccess?.some((a) => a.userId === userId));

  const hasNodeAccessToServer =
    preComputedNodeAccess ?? (await hasNodeAccess(prisma, userId, server.nodeId));

  // Full-admin / node-manage win full permission sets even if a narrower
  // ServerAccess row also exists (manage paths are superset grants). The
  // node-manage path is node.server_manage (legacy node.update alias).
  if (
    rolePermissions.includes("*") ||
    rolePermissions.includes("admin.write") ||
    (hasNodeAccessToServer &&
      (rolePermissions.includes("node.server_manage") ||
        rolePermissions.includes("node.update")))
  ) {
    return [...ALL_SERVER_PERMISSION_KEYS];
  }

  // Global roles may grant granular server permissions (e.g. a "game manager"
  // role holding server.start / file.write); scoped role grants are already
  // merged into rolePermissions by resolveServerPermissions. Legacy split
  // values expand to their alias targets so unmigrated rows keep rendering
  // the new capabilities (mirrors what hasGrant enforces).
  const roleGranted = rolePermissions
    .filter((p) => (ALL_SERVER_PERMISSION_KEYS as readonly string[]).includes(p))
    .flatMap((p) => expandPermissionAliases(p))
    .filter((p) => (ALL_SERVER_PERMISSION_KEYS as readonly string[]).includes(p));

  // admin.read is read-everything: add the server-scoped READ subset (the
  // canonical READ_PERMISSIONS set, intersected with server-scoped values).
  // Union, never replace — an explicit ServerAccess row may still grant writes.
  const adminReadSubset = rolePermissions.includes("admin.read")
    ? (ALL_SERVER_PERMISSION_KEYS as readonly string[]).filter((p) =>
        READ_PERMISSIONS.has(p),
      )
    : [];

  if (hasExplicitServerAccess) {
    const access = serverAccess?.find((a) => a.userId === userId);
    // Row permissions expand the same way — enforcement (hasGrant) and the
    // effective-set mapping must agree.
    const rowPerms = (access?.permissions ?? []).flatMap((p) =>
      expandPermissionAliases(p),
    );
    return [
      ...new Set([...roleGranted, ...adminReadSubset, ...rowPerms]),
    ];
  }

  return [...new Set([...roleGranted, ...adminReadSubset])];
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
  // Mandatory actor: the key-scope ceiling inside must never be silently
  // skipped. System/cron callers pass SYSTEM_ACTOR.
  actor: Actor,
) => {
  const server = await prisma.server.findUnique({
    where: { id: serverId },
    select: { ownerId: true, nodeId: true, suspendedAt: true, suspensionReason: true },
  });

  if (!server) {
    apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
    return false;
  }

  if (config.suspension.enforced && server.suspendedAt) {
    reply.status(423).send({
      error: "Server is suspended",
      code: ErrorCodes.SERVER_SUSPENDED,
      suspendedAt: server.suspendedAt,
      suspensionReason: server.suspensionReason ?? null,
    });
    return false;
  }

  if (server.ownerId === userId) {
    if (!enforceKeyScope(actor, permission)) {
      apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, message);
      return false;
    }
    return true;
  }

  // Row check via hasGrant (alias-aware) — the DB `has:` filter would miss
  // legacy split values on unmigrated rows.
  const access = await prisma.serverAccess.findFirst({
    where: { serverId, userId },
    select: { permissions: true },
  });

  if (access && hasGrant(access.permissions, permission)) {
    if (!enforceKeyScope(actor, permission)) {
      apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, message);
      return false;
    }
    return true;
  }

  // Server-scoped role resolution: global roles + RoleServerGrant +
  // RoleNodeGrant rows covering this server.
  const { resolveServerPermissions } = await import("../../lib/permissions-catalog.js");
  const rolePermissions = await resolveServerPermissions(userId, serverId, server.nodeId);
  // decideServerAccess parity: hasGrant covers '*' / admin.write / exact /
  // legacy aliases / admin.read+read. The node manage path is node
  // assignment + node.server_manage (legacy node.update keeps working).
  const canManageViaNode =
    (await hasNodeAccess(prisma, userId, server.nodeId)) &&
    (rolePermissions.includes("node.server_manage") ||
      rolePermissions.includes("node.update"));
  if (hasGrant(rolePermissions, permission) || canManageViaNode) {
    if (!enforceKeyScope(actor, permission)) {
      apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, message);
      return false;
    }
    return true;
  }
  apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, message);
  return false;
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
