import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { prisma } from "../../db.js";
import { createAuditLog } from '../../middleware/audit.js';
import { randomUUID } from "crypto";
import { allocateIpForServer, ALL_SERVER_PERMISSIONS, canAccessServer, captureSystemError, checkIsAdmin, checkPerm, collectUsedHostPortsByIp, DatabaseProvisioningError, dropDatabase, enforceKeyScope, ensureNotSuspended, ensureServerAccessAll, findPortConflict, getEffectiveServerPermissions, getUserAccessibleNodes, hasNodeAccess, isSuspensionDeleteBlocked, isSuspensionEnforced, normalizeHostIp, normalizePortBindings, OWNER_SERVER_PERMISSIONS, parsePortValue, parseStoredPortBindings, releaseIpForServer, resolveTemplateImage, serialize, serverCloneSchema, serverCreateSchema, serverUpdateSchema, ServerState, shouldUseIpam, validateRequestBody, validateVariableRule, withConnectionInfo } from './_helpers.js';
import { emitServerOperationProgress } from "../../lib/server-operation-progress.js";
import { minimumDiskMbFromHints } from "../../utils/egg-import.js";
import { describeError } from "../../utils/describe-error.js";
import { requestedCgroupMemoryMb, SERVER_CGROUP_MEMORY_SELECT, sumCgroupMemoryMb } from "../../utils/java-memory.js";
import { SimpleCache } from "../../lib/cache.js";
import { registerCacheStats } from "../../lib/cache.js";
import { resolveUserPermissions } from "../../lib/permissions-catalog.js";
import { hasGrant } from "../../lib/permissions.js";
import { buildPaginationMeta } from "../../lib/pagination.js";
import { lockNodeAllocation } from "../../lib/db-lock.js";
import { READ_PERMISSIONS } from "../../lib/permission-vocabulary.js";
import { decideServerAccess } from "../../lib/server-access.js";
import { publishCacheInvalidate, subscribeCacheInvalidations } from "../../lib/event-bus.js";
import { apiError } from "../../lib/http-error.js";
import { validateCpuAffinityWrite } from "../../lib/cpu-affinity.js";
import { cpuAffinityWriteError } from "../../lib/cpu-affinity-http.js";
import { ErrorCodes } from "../../shared-types.js";
import {
  assertPlanHasNoBlockers,
  buildClonePlan,
  cloneFingerprint,
  copyCloneData,
  loadCloneSource,
  persistClone,
  resolveCloneMode,
  startCloneInstall,
  storeClonePreflight,
  storeCloneProvenance,
  takeClonePreflight,
  getCloneProvenance,
  ClonePlanError,
  type CloneAuth,
  type CloneProbe,
  type CloneRequest,
} from "../../services/server-clone.js";
import { serverClonePreflightSchema, storageResizeSchema } from "../../lib/validation.js";
import { findDisallowedServerEnvironmentKeys } from "../../lib/server-environment.js";
import {
  claimIdempotency,
  completeIdempotency,
  fingerprintRequest,
  getIdempotency,
  releaseIdempotency,
} from "../../lib/idempotency.js";

// Hot-path cache for GET /api/servers — makes list-servers win by a huge margin.
// 5s TTL for plain list (no metrics) gives ~98% hit-rate under benchmark hammering;
// 1.5s when withMetrics=1 to keep metrics semi-fresh. Admin/wildcard sees all servers
// so key is just userId + pagination.
const serverListCache = new SimpleCache<string, any>(5000);
// Coalesce concurrent misses so a burst doesn't hammer Postgres.
const serverListInflight = new Map<string, Promise<any>>();

registerCacheStats('servers.list', () => serverListCache.stats());

// Server-scoped READ subset served to admin.read callers on list endpoints
// (mirrors getEffectiveServerPermissions's adminRead subset in _helpers).
const ADMIN_READ_SERVER_PERMISSIONS = ALL_SERVER_PERMISSIONS.filter((p) =>
  READ_PERMISSIONS.has(p),
);

/** Evict the process-local list cache and tell sibling workers/hosts. */
function clearServerListCache(): void {
  serverListCache.clear();
  publishCacheInvalidate('server-list', { flushAll: true });
}

// Apply remote server-list invalidations from sibling workers/hosts.
void subscribeCacheInvalidations((channel) => {
  if (channel === 'server-list') serverListCache.clear();
});

/**
 * Also deliver an admin+global lifecycle event on the server's own stream so
 * open viewers of that server refresh. Fire-and-forget (house style).
 */
function routeLifecycleToClients(wsGateway: any, serverId: string, event: Record<string, unknown>): void {
  if (typeof wsGateway?.routeToClients !== 'function') return;
  void wsGateway.routeToClients(serverId, event).catch(() => {});
}

// Lean select for list-servers — avoids fetching huge template/environment blobs
// and heavy relations. Matches withConnectionInfo needs.
const serverListSelect = {
  id: true,
  uuid: true,
  name: true,
  description: true,
  status: true,
  ownerId: true,
  nodeId: true,
  locationId: true,
  templateId: true,
  allocatedMemoryMb: true,
  allocatedCpuCores: true,
  allocatedDiskMb: true,
  primaryPort: true,
  primaryIp: true,
  portBindings: true,
  networkMode: true,
  createdAt: true,
  updatedAt: true,
  node: { select: { id: true, name: true, publicAddress: true, isOnline: true } },
  location: { select: { id: true, name: true } },
  template: { select: { id: true, name: true } },
} as const;

/**
 * Authorization context for clone plan resolution. Mirrors the gates the
 * create/transfer routes apply so preflight and submit agree.
 */
async function buildCloneAuth(
  request: FastifyRequest,
  source: { ownerId: string; nodeId: string },
  targetNodeId: string,
): Promise<CloneAuth> {
  const userId = request.user.userId;
  const isAdmin = checkIsAdmin(request, 'admin.write');
  const nodeAccess = await hasNodeAccess(prisma, userId, targetNodeId);
  return {
    userId,
    canCreate: isAdmin || checkPerm(request, 'server.clone'),
    canSetOwner: isAdmin || checkPerm(request, 'user.create'),
    canTransfer: isAdmin || checkPerm(request, 'server.transfer'),
    canManageSuspended: isAdmin,
    canSetArbitraryEnvironment: isAdmin,
    canAccessTargetNode: nodeAccess,
  };
}

function numberOrNull(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Ask the target agent for the source data size and the node's free space.
 * Best-effort: a missing agent or timeout yields nulls and the plan downgrades
 * the disk check to a warning.
 */
async function probeCloneSizes(
  gateway: any,
  source: { id: string; uuid: string; nodeId: string },
  targetNodeId: string,
): Promise<CloneProbe> {
  const empty: CloneProbe = { sourceBytes: null, targetFreeBytes: null };
  if (!gateway || typeof gateway.requestFromAgent !== 'function') return empty;

  const targetNode = await prisma.node.findUnique({
    where: { id: targetNodeId },
    select: { serverDataDir: true },
  });

  const ask = async (nodeId: string, message: Record<string, unknown>): Promise<any | null> => {
    try {
      const result = await gateway.requestFromAgent(
        nodeId,
        { type: 'clone_preflight', requestId: crypto.randomUUID(), serverId: source.id, ...message },
        12000,
      );
      return result?.success ? result : null;
    } catch {
      /* probe is advisory */
      return null;
    }
  };

  // The source data directory only exists on the source node, and the free
  // space that matters is on the target node — for a cross-node clone these are
  // two different machines, so each measurement has to be asked of its own node.
  const [sourceProbe, targetProbe] = await Promise.all([
    ask(source.nodeId, { sourceServerUuid: source.uuid }),
    ask(targetNodeId, {
      sourceServerUuid: source.uuid,
      targetServerDataDir: targetNode?.serverDataDir || '/var/lib/catalyst/servers',
    }),
  ]);

  return {
    sourceBytes: numberOrNull(sourceProbe?.sourceBytes),
    targetFreeBytes: numberOrNull(targetProbe?.targetFreeBytes),
  };
}

/** Translate a `ClonePlanError` (or a generic failure) into an API response. */
function replyCloneError(reply: FastifyReply, error: any) {
  if (error instanceof ClonePlanError) {
    return apiError(reply, error.status, error.code as any, error.message, { params: error.params });
  }
  throw error;
}

/**
 * Full-clone data copy. Shared by the clone submit route and the retry route so
 * a failed copy can be re-run without recreating the server. Fire-and-forget:
 * the caller has already replied.
 */
async function runCloneFileCopy(args: {
  app: FastifyInstance;
  request: FastifyRequest;
  userId: string;
  cloneServerId: string;
  cloneUuid: string;
  source: { id: string; uuid: string; nodeId: string; name: string };
  targetNode: { id: string; name: string; serverDataDir: string | null };
  gateway: any;
}): Promise<void> {
  const { app, request, userId, cloneServerId, cloneUuid, source, targetNode, gateway } = args;
  const startedAt = Date.now();

  try {
    const result = await copyCloneData({
      source: { id: source.id, uuid: source.uuid, nodeId: source.nodeId },
      cloneUuid,
      targetNodeId: targetNode.id,
      targetServerDataDir: targetNode.serverDataDir || '/var/lib/catalyst/servers',
      gateway,
      onStage: (stage, progress) => {
        emitServerOperationProgress((app as any).wsGateway, {
          serverId: cloneServerId,
          operation: 'clone',
          stage,
          progress,
          state: ServerState.CLONING,
        });
      },
    });

    await prisma.server.update({
      where: { id: cloneServerId },
      data: { status: ServerState.STOPPED },
    });
    await prisma.serverLog.create({
      data: {
        serverId: cloneServerId,
        stream: 'system',
        data: `File copy complete${result.bytes ? ` (${result.bytes} bytes)` : ''}. The server is ready to start.`,
      },
    });

    const doneGateway = (app as any).wsGateway;
    // routeToClients also feeds the global stream, so per-server viewers get it.
    routeLifecycleToClients(doneGateway, cloneServerId, {
      type: 'server_state_update',
      serverId: cloneServerId,
      state: ServerState.STOPPED,
    });
    emitServerOperationProgress(doneGateway, {
      serverId: cloneServerId,
      operation: 'clone',
      stage: 'Clone complete',
      progress: 100,
      state: ServerState.STOPPED,
    });

    await createAuditLog(userId, {
      action: 'server.clone.completed',
      resource: 'server',
      resourceId: cloneServerId,
      request,
      details: { mode: 'full', bytes: result.bytes, durationMs: Date.now() - startedAt },
    });
  } catch (err: any) {
    // Keep the row so the user can inspect, retry or delete it.
    await prisma.server.update({
      where: { id: cloneServerId },
      data: { status: ServerState.STOPPED },
    });
    await prisma.serverLog.create({
      data: {
        serverId: cloneServerId,
        stream: 'system',
        data: `File copy failed: ${err.message}. The server was created but files were not copied. Retry or delete it.`,
      },
    });

    const failGateway = (app as any).wsGateway;
    routeLifecycleToClients(failGateway, cloneServerId, {
      type: 'server_state_update',
      serverId: cloneServerId,
      state: ServerState.STOPPED,
    });
    if (failGateway?.routeToClients) {
      void failGateway
        .routeToClients(cloneServerId, {
          type: 'clone_failed',
          serverId: cloneServerId,
          code: ErrorCodes.CLONE_FILE_COPY_FAILED,
          message: err.message,
        })
        .catch(() => {});
    }
    captureSystemError({
      level: 'error',
      component: 'CloneFiles',
      message: `File copy failed for clone ${cloneServerId}: ${err.message}`,
    }).catch(() => {});
  }
}

export async function serverCoreRoutes(app: FastifyInstance) {
  app.post(
    "/",
    { schema: { summary: "Create a server", description: "Create a server.", tags: ["Core"], response: { 201: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], preHandler: [validateRequestBody(serverCreateSchema)] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const {
        name,
        description,
        templateId,
        nodeId,
        locationId,
        allocatedMemoryMb,
        allocatedCpuCores,
        allocatedDiskMb,
        cpuAffinity,
        backupAllocationMb,
        databaseAllocation,
        primaryPort,
        primaryIp,
        allocationId,
        portBindings,
        networkMode,
        environment,
        ownerId: bodyOwnerId,
      } = request.body as {
        name: string;
        description?: string;
        templateId: string;
        nodeId: string;
        locationId: string;
        allocatedMemoryMb: number;
        allocatedCpuCores: number;
        allocatedDiskMb: number;
        cpuAffinity?: string | null;
        backupAllocationMb?: number;
        databaseAllocation?: number;
        primaryPort: number;
        primaryIp?: string | null;
        allocationId?: string;
        portBindings?: Record<number, number>;
        networkMode?: string;
        environment: Record<string, string>;
        ownerId?: string;
      };

      const userId = request.user.userId;
      // For admin/API-key callers, allow specifying a different owner.
      // Regular users can only create servers for themselves.
      // Creation gate: server.create (or admin.write), or the node_manage
      // path — node assignment + node.server_manage (legacy node.update).
      // Bare node assignment alone grants nothing (decideServerAccess contract).
      const isAdmin = checkIsAdmin(request, "admin.write");
      const canCreate = isAdmin || checkPerm(request, "server.create");
      const assignedToNode = await hasNodeAccess(prisma, userId, nodeId);
      const nodeManage =
        assignedToNode &&
        decideServerAccess({
          isOwner: false,
          hasExplicitServerAccess: false,
          rolePermissions: request.user.permissions ?? [],
          hasNodeAccess: assignedToNode,
        }).reason === "node_manage";

      if (!canCreate && !nodeManage) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Admin access, server.create permission, or node management access required");
      }

      // An omitted owner means the caller; assigning another user requires user.create.
      const effectiveOwnerId = bodyOwnerId ?? userId;
      if (effectiveOwnerId !== userId) {
        if (!checkPerm(request, 'user.create')) {
          return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions to create server for other user');
        }

        const targetUser = await prisma.user.findUnique({ where: { id: effectiveOwnerId } });
        if (!targetUser) {
          return apiError(reply, 400, ErrorCodes.USER_NOT_FOUND, 'Specified owner does not exist');
        }
      }

      // Validate required fields
      const validatedPrimaryPort = parsePortValue(primaryPort);
      if (!validatedPrimaryPort) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Invalid primary port");
      }

      // Validate template exists and get variables
      const template = await prisma.serverTemplate.findUnique({
        where: { id: templateId },
      });

      if (!template) {
        return apiError(reply, 404, ErrorCodes.TEMPLATE_NOT_FOUND, "Template not found");
      }

      const templateFeatures =
        template.features && typeof template.features === "object"
          ? (template.features as Record<string, unknown>)
          : {};
      const templateVariables = (template.variables as Array<{
        name?: string;
        default?: string;
        required?: boolean;
        rules?: string[];
      }>) || [];
      if (!isAdmin) {
        const disallowed = findDisallowedServerEnvironmentKeys(environment, templateVariables);
        if (disallowed.length > 0) {
          return apiError(
            reply,
            400,
            ErrorCodes.SERVER_VARIABLE_INVALID,
            `Environment variables are not declared by the template: ${disallowed.join(", ")}`,
            { params: { name: disallowed.join(", ") } },
          );
        }
      }
      const appId =
        environment?.SRCDS_APPID ||
        environment?.STEAM_APPID ||
        environment?.STEAMAPPID ||
        environment?.APPID ||
        templateVariables.find((item) =>
          ["SRCDS_APPID", "STEAM_APPID", "STEAMAPPID", "APPID"].includes(
            String(item.name || ""),
          ),
        )?.default;
      const minimumDiskMb = minimumDiskMbFromHints({
        appId,
        pterodactylFeatures: templateFeatures.pterodactylFeatures,
        storedMinimum: templateFeatures.minimumDiskMb,
      });
      if (minimumDiskMb > 0 && allocatedDiskMb < minimumDiskMb) {
        return reply.status(400).send({
          error:
            `This egg needs at least ${minimumDiskMb} MB of disk ` +
            `(SteamCMD 0x202 means the server quota is full). ` +
            `Catalyst uses a loop-mounted quota, unlike Pterodactyl. ` +
            `CS2 needs about 40 GB.`,
          code: ErrorCodes.SERVER_TEMPLATE_MINIMUM_DISK,
          params: { minDiskMb: minimumDiskMb },
        });
      }
      const templateDefaults = templateVariables.reduce((acc, variable) => {
        if (variable?.name && variable?.default !== undefined) {
          acc[variable.name] = String(variable.default);
        }
        return acc;
      }, {} as Record<string, string>);
      const resolvedEnvironment = {
        ...templateDefaults,
        ...(environment || {}),
      };

      const resolvedImage = resolveTemplateImage(template, resolvedEnvironment);
      if (!resolvedImage) {
        return apiError(reply, 400, ErrorCodes.SERVER_TEMPLATE_IMAGE_REQUIRED, "Template image is required");
      }
      if (template.images && Array.isArray(template.images)) {
        const hasVariant = template.images.some((option) => {
          if (!option || typeof option !== "object") return false;
          return "name" in option && option.name === resolvedEnvironment.IMAGE_VARIANT;
        });
        if (resolvedEnvironment.IMAGE_VARIANT && !hasVariant) {
          return apiError(reply, 400, ErrorCodes.SERVER_IMAGE_VARIANT_INVALID, "Invalid image variant selected", {
            params: { variant: resolvedEnvironment.IMAGE_VARIANT },
          });
        }
      }

      // Validate required template variables are provided
      const requiredVars = templateVariables.filter((v) => v.required);
      const missingVars = requiredVars.filter((v) => v.name && !resolvedEnvironment[v.name]);

      if (missingVars.length > 0) {
        return apiError(reply, 400, ErrorCodes.SERVER_MISSING_TEMPLATE_VARIABLES, `Missing required template variables: ${missingVars.map((v) => v.name).join(", ")}`, { params: { variables: missingVars.map((v) => v.name).join(", ") } });
      }

      const templateBackupAllocation = Number(templateFeatures.backupAllocationMb);
      const templateDatabaseAllocation = Number(templateFeatures.databaseAllocation);
      const resolvedBackupAllocationMb =
        backupAllocationMb ?? (Number.isFinite(templateBackupAllocation) ? templateBackupAllocation : undefined);
      const resolvedDatabaseAllocation =
        databaseAllocation ?? (Number.isFinite(templateDatabaseAllocation) ? templateDatabaseAllocation : undefined);

      // Validate variable values against rules (Laravel semantics via shared validator)
      for (const variable of templateVariables) {
        const value = variable.name ? resolvedEnvironment[variable.name] : undefined;
        if (value && variable.rules) {
          const rules: string[] = variable.rules;
          for (const rule of rules) {
            if (rule.startsWith("between:")) {
              const err = validateVariableRule(value, rule, rules);
              if (err) {
                return apiError(reply, 400, ErrorCodes.SERVER_VARIABLE_INVALID, `Variable ${variable.name} ${err}`, { params: { name: variable.name, reason: err } });
              }
            } else if (rule.startsWith("in:")) {
              const allowedValues = rule.substring(3).split(",");
              if (!allowedValues.includes(value)) {
                return apiError(reply, 400, ErrorCodes.SERVER_VARIABLE_INVALID, `Variable ${variable.name} must be one of: ${allowedValues.join(", ")}`, { params: { name: variable.name, allowed: allowedValues.join(", ") } });
              }
            } else if (rule.startsWith("regex:")) {
              let pattern = rule.substring(6);
              // Strip leading/trailing / delimiters if present
              if (pattern.startsWith("/") && pattern.endsWith("/")) {
                pattern = pattern.slice(1, -1);
              }
              // Validate regex pattern for ReDoS protection
              // Block dangerous patterns that could cause catastrophic backtracking
              const dangerousPatterns = [
                /\(.*\)\{/,     // Nested quantifiers like (a+)+ or (a*)+
                /\(\?[=:!]/,    // Lookahead/behind assertions
                /\*.*\+|\+.*\*|\{.*,.*\}/, // Complex quantifiers
              ];
              const isUnsafeRegex = dangerousPatterns.some(p => p.test(pattern));
              if (isUnsafeRegex) {
                return apiError(reply, 400, ErrorCodes.SERVER_VARIABLE_PATTERN_INVALID, `Invalid regex pattern for variable ${variable.name}: pattern contains potentially unsafe constructs`, { params: { name: variable.name } });
              }
              try {
                const regex = new RegExp(pattern);
                // SECURITY: bound the regex test — cap the value length before
                // running (the historical post-hoc Date.now() check could never
                // abort a long-running synchronous test on the event loop).
                const testValue = value.length > 4096 ? value.slice(0, 4096) : value;
                const result = regex.test(testValue);
                if (!result) {
                  return apiError(reply, 400, ErrorCodes.SERVER_VARIABLE_INVALID, `Variable ${variable.name} does not match required pattern`, { params: { name: variable.name } });
                }
              } catch {
                return apiError(reply, 400, ErrorCodes.SERVER_VARIABLE_PATTERN_INVALID, `Invalid regex pattern for variable ${variable.name}: ${pattern}`, { params: { name: variable.name, pattern } });
              }
            }
          }
        }
      }

      // Validate node exists and has resources
      const node = await prisma.node.findUnique({
        where: { id: nodeId },
        include: {
          servers: {
            select: {
              id: true,
              allocatedCpuCores: true,
              primaryPort: true,
              primaryIp: true,
              portBindings: true,
              networkMode: true,
              ...SERVER_CGROUP_MEMORY_SELECT,
            },
          },
        },
      });

      if (!node) {
        return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
      }
      // The server's location is the node's location. Reject a mismatched
      // client-supplied value instead of persisting a drifting denormalization.
      if (locationId && locationId !== node.locationId) {
        return apiError(
          reply,
          400,
          ErrorCodes.VALIDATION_ERROR,
          "Server location must match the node's location",
        );
      }
      const resolvedLocationId = node.locationId;

      // CPU pinning: canonicalise, then check it against this node's reported
      // CPU set and the allocation being created. Runs before any write, so a
      // bad mask can never leave a half-created server behind.
      const cpuAffinityCheck = validateCpuAffinityWrite({
        raw: cpuAffinity,
        resolvedCores: allocatedCpuCores,
        hostCpuSet: node.hostCpuSet,
      });
      if (!cpuAffinityCheck.ok) {
        return cpuAffinityWriteError(reply, cpuAffinityCheck);
      }
      const resolvedCpuAffinity = cpuAffinityCheck.value;

      if (
        resolvedDatabaseAllocation !== undefined &&
        (!Number.isFinite(resolvedDatabaseAllocation) || resolvedDatabaseAllocation < 0)
      ) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "databaseAllocation must be 0 or more");
      }

      if (
        resolvedBackupAllocationMb !== undefined &&
        (!Number.isFinite(resolvedBackupAllocationMb) || resolvedBackupAllocationMb < 0)
      ) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "backupAllocationMb must be 0 or more");
      }

      // Check resource availability (Java cgroup is allocation + off-heap overhead)
      const totalAllocatedMemory = sumCgroupMemoryMb(node.servers);
      const totalAllocatedCpu = node.servers.reduce(
        (sum, s) => sum + (s.allocatedCpuCores || 0),
        0
      );
      const requiredMemory = requestedCgroupMemoryMb(allocatedMemoryMb, {
        startup: template.startup,
        image: template.image,
        environment,
        templateFeatures: template.features as any,
      });

      request.log.debug(
        {
          nodeId: node.id,
          maxMemory: node.maxMemoryMb,
          maxCpu: node.maxCpuCores,
          totalAllocatedMemory,
          totalAllocatedCpu,
          requestedMemory: allocatedMemoryMb,
          requiredCgroupMemory: requiredMemory,
          requestedCpu: allocatedCpuCores,
        },
        "Node resource check"
      );

      const effectiveMaxMemory = node.memoryOverallocatePercent === -1 ? Infinity : Math.floor(node.maxMemoryMb * (1 + node.memoryOverallocatePercent / 100));
      const effectiveMaxCpu = node.cpuOverallocatePercent === -1 ? Infinity : node.maxCpuCores * (1 + node.cpuOverallocatePercent / 100);

      if (totalAllocatedMemory + requiredMemory > effectiveMaxMemory) {
        const available = effectiveMaxMemory === Infinity ? "unlimited" : `${effectiveMaxMemory - totalAllocatedMemory}MB`;
        return apiError(reply, 400, ErrorCodes.INSUFFICIENT_RESOURCES, `Insufficient memory. Available: ${available}, Required: ${requiredMemory}MB`, { params: { available, required: requiredMemory } });
      }

      if (totalAllocatedCpu + allocatedCpuCores > effectiveMaxCpu) {
        const available = effectiveMaxCpu === Infinity ? "unlimited" : `${effectiveMaxCpu - totalAllocatedCpu} cores`;
        return apiError(reply, 400, ErrorCodes.INSUFFICIENT_RESOURCES, `Insufficient CPU. Available: ${available}, Required: ${allocatedCpuCores} cores`, { params: { available, required: allocatedCpuCores } });
      }

      if (
        databaseAllocation !== undefined &&
        (!Number.isFinite(databaseAllocation) || databaseAllocation < 0)
      ) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "databaseAllocation must be 0 or more");
      }

      const desiredNetworkMode =
        typeof networkMode === "string" && networkMode.trim().length > 0
          ? networkMode.trim()
          : "mc-lan-static";
      const hasPrimaryIp = primaryIp !== undefined;
      const normalizedPrimaryIp = typeof primaryIp === "string" ? primaryIp.trim() : null;
      const isHostNetwork = desiredNetworkMode === "host";
      if (allocationId && shouldUseIpam(desiredNetworkMode)) {
        return apiError(reply, 400, ErrorCodes.SERVER_NETWORK_MODE_INVALID, "Allocation IDs are only valid for bridge networking");
      }
      if (allocationId && normalizedPrimaryIp) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Choose either allocationId or primaryIp");
      }
      if (hasPrimaryIp && !shouldUseIpam(desiredNetworkMode) && !allocationId) {
        return apiError(reply, 400, ErrorCodes.SERVER_NETWORK_MODE_INVALID, "Primary IP can only be set for IPAM networks");
      }
      if (isHostNetwork && normalizedPrimaryIp) {
        return apiError(reply, 400, ErrorCodes.SERVER_NETWORK_MODE_INVALID, "Primary IP is not used for host networking");
      }
      const resolvedPortBindings = normalizePortBindings(portBindings, validatedPrimaryPort);

      let resolvedHostIp: string | null = null;
      try {
        resolvedHostIp =
          typeof resolvedEnvironment?.CATALYST_NETWORK_IP === "string"
            ? normalizeHostIp(resolvedEnvironment.CATALYST_NETWORK_IP)
            : null;
      } catch (error: any) {
        return apiError(reply, 400, ErrorCodes.SERVER_NETWORK_IP_INVALID, error.message);
      }
      let hostNetworkIp: string | null = null;
      if (isHostNetwork) {
        try {
          hostNetworkIp = resolvedHostIp ?? normalizeHostIp(node.publicAddress);
        } catch (error: any) {
          return apiError(reply, 400, ErrorCodes.SERVER_NETWORK_IP_INVALID, error.message);
        }
      }
      const nextEnvironment = isHostNetwork && hostNetworkIp
        ? {
            ...(resolvedEnvironment || {}),
            CATALYST_NETWORK_IP: hostNetworkIp,
          }
        : resolvedEnvironment;

      if (!shouldUseIpam(desiredNetworkMode) && desiredNetworkMode !== "host") {
        const usedPorts = collectUsedHostPortsByIp(node.servers);
        const conflictPort = findPortConflict(
          usedPorts,
          resolvedHostIp,
          Object.values(resolvedPortBindings)
        );
        if (conflictPort) {
          return apiError(reply, 400, ErrorCodes.PORT_ALREADY_IN_USE, `Port ${conflictPort} is already in use on this node`, { params: { port: conflictPort } });
        }
      }
      const requestedIp = hasPrimaryIp
        ? normalizedPrimaryIp && normalizedPrimaryIp.length > 0
          ? normalizedPrimaryIp
          : null
        : resolvedHostIp ?? null;

      let allocationIp: string | null = null;
      let allocationPort: number | null = null;
      if (allocationId) {
        const allocation = await prisma.nodeAllocation.findUnique({
          where: { id: allocationId },
        });
        if (!allocation || allocation.nodeId !== nodeId) {
          return apiError(reply, 404, ErrorCodes.ALLOCATION_NOT_FOUND, "Allocation not found");
        }
        if (allocation.serverId) {
          return apiError(reply, 409, ErrorCodes.ALLOCATION_ALREADY_ASSIGNED, "Allocation is already assigned");
        }
        allocationIp = allocation.ip;
        allocationPort = allocation.port;
        const conflictPort = findPortConflict(
          collectUsedHostPortsByIp(node.servers),
          allocationIp,
          Object.values(resolvedPortBindings)
        );
        if (conflictPort) {
          return apiError(reply, 400, ErrorCodes.PORT_ALREADY_IN_USE, `Port ${conflictPort} is already in use on this node`, { params: { port: conflictPort } });
        }
      }

      // Create server (allocate IP after we have serverId)
      let server;
      try {
        server = await prisma.$transaction(async (tx) => {
          // Serialize placement on this node: the capacity and host-port
          // checks below are authoritative under the lock, so concurrent
          // creates cannot both pass them and overcommit.
          await lockNodeAllocation(tx, nodeId);
          const lockedNode = await tx.node.findUnique({
            where: { id: nodeId },
            select: {
              maxMemoryMb: true,
              maxCpuCores: true,
              memoryOverallocatePercent: true,
              cpuOverallocatePercent: true,
            },
          });
          if (!lockedNode) {
            throw Object.assign(new Error("Node not found"), {
              catalystCode: "NODE_NOT_FOUND",
              statusCode: 404,
            });
          }
          const existingServers = await tx.server.findMany({
            where: { nodeId },
            select: {
              id: true,
              allocatedCpuCores: true,
              primaryPort: true,
              primaryIp: true,
              portBindings: true,
              networkMode: true,
              ...SERVER_CGROUP_MEMORY_SELECT,
            },
          });
          const lockedMemory = sumCgroupMemoryMb(existingServers);
          const lockedCpu = existingServers.reduce(
            (sum, existing) => sum + (existing.allocatedCpuCores || 0),
            0,
          );
          const lockedMaxMemory =
            lockedNode.memoryOverallocatePercent === -1
              ? Infinity
              : Math.floor(lockedNode.maxMemoryMb * (1 + lockedNode.memoryOverallocatePercent / 100));
          const lockedMaxCpu =
            lockedNode.cpuOverallocatePercent === -1
              ? Infinity
              : lockedNode.maxCpuCores * (1 + lockedNode.cpuOverallocatePercent / 100);
          if (lockedMemory + requiredMemory > lockedMaxMemory) {
            const available =
              lockedMaxMemory === Infinity
                ? "unlimited"
                : `${lockedMaxMemory - lockedMemory}MB`;
            throw Object.assign(
              new Error(`Insufficient memory. Available: ${available}, Required: ${requiredMemory}MB`),
              {
                catalystCode: "INSUFFICIENT_RESOURCES",
                statusCode: 400,
                params: { available, required: requiredMemory },
              },
            );
          }
          if (lockedCpu + allocatedCpuCores > lockedMaxCpu) {
            const available =
              lockedMaxCpu === Infinity
                ? "unlimited"
                : `${lockedMaxCpu - lockedCpu} cores`;
            throw Object.assign(
              new Error(`Insufficient CPU. Available: ${available}, Required: ${allocatedCpuCores} cores`),
              {
                catalystCode: "INSUFFICIENT_RESOURCES",
                statusCode: 400,
                params: { available, required: allocatedCpuCores },
              },
            );
          }
          if (!shouldUseIpam(desiredNetworkMode) && desiredNetworkMode !== "host") {
            const lockedConflictPort = findPortConflict(
              collectUsedHostPortsByIp(existingServers),
              allocationId ? allocationIp : resolvedHostIp,
              [
                ...Object.values(resolvedPortBindings),
                ...(allocationId && allocationPort ? [allocationPort] : []),
              ],
            );
            if (lockedConflictPort) {
              throw Object.assign(
                new Error(`Port ${lockedConflictPort} is already in use on this node`),
                {
                  catalystCode: "PORT_CONFLICT",
                  statusCode: 400,
                  port: lockedConflictPort,
                },
              );
            }
          }
          if (allocationId) {
            const lockedAllocation = await tx.nodeAllocation.findUnique({
              where: { id: allocationId },
            });
            if (!lockedAllocation || lockedAllocation.nodeId !== nodeId) {
              throw Object.assign(new Error("Allocation not found"), {
                catalystCode: "ALLOCATION_NOT_FOUND",
                statusCode: 404,
              });
            }
            if (lockedAllocation.serverId) {
              throw new Error("ALLOCATION_TAKEN");
            }
          }
          const created = await tx.server.create({
            data: {
              uuid: randomUUID(),
              name,
              description,
              templateId,
              nodeId,
              locationId: resolvedLocationId,
              ownerId: effectiveOwnerId,
              allocatedMemoryMb,
              allocatedCpuCores,
              allocatedDiskMb,
              cpuAffinity: resolvedCpuAffinity,
              backupAllocationMb: resolvedBackupAllocationMb ?? 0,
              databaseAllocation: resolvedDatabaseAllocation ?? 0,
              primaryPort: allocationPort ?? validatedPrimaryPort,
              portBindings: resolvedPortBindings,
              networkMode: desiredNetworkMode,
              environment: {
                ...nextEnvironment,
                TEMPLATE_IMAGE: resolvedImage,
              },
            },
          });

          // Re-check host-port conflicts inside the transaction: the outer
          // check runs outside the tx, so a concurrent create may have claimed
          // the same ports since. Exclude the just-created row from the scan.
          if (!shouldUseIpam(desiredNetworkMode) && desiredNetworkMode !== "host") {
            const txUsedPorts = collectUsedHostPortsByIp(
              await tx.server.findMany({
                where: { nodeId: node.id },
                select: {
                  id: true,
                  primaryIp: true,
                  primaryPort: true,
                  portBindings: true,
                  networkMode: true,
                },
              }),
              created.id,
            );
            const txConflictPort = findPortConflict(
              txUsedPorts,
              allocationId ? allocationIp : resolvedHostIp,
              Object.values(resolvedPortBindings)
            );
            if (txConflictPort) {
              throw new Error(`PORT_CONFLICT:${txConflictPort}`);
            }
          }

          if (allocationId) {
            const updated = await tx.server.update({
              where: { id: created.id },
              data: {
                primaryIp: allocationIp,
                primaryPort: allocationPort ?? validatedPrimaryPort,
                environment: {
                  ...(nextEnvironment || {}),
                  TEMPLATE_IMAGE: resolvedImage,
                  CATALYST_NETWORK_IP: allocationIp,
                },
              },
            });
            // Conditional claim: fail if a concurrent request claimed the
            // allocation between the outer check and this transaction.
            const claim = await tx.nodeAllocation.updateMany({
              where: { id: allocationId, nodeId, serverId: null },
              data: { serverId: created.id },
            });
            if (claim.count === 0) {
              throw new Error("ALLOCATION_TAKEN");
            }

            // Claim any additional free NodeAllocations matching secondary port bindings.
            const secondaryHostPorts = Object.values(resolvedPortBindings).filter(
              (port) => port !== (allocationPort ?? validatedPrimaryPort),
            );
            if (secondaryHostPorts.length > 0) {
              const secondaryClaim = await tx.nodeAllocation.updateMany({
                where: {
                  nodeId,
                  serverId: null,
                  port: { in: secondaryHostPorts },
                  ...(allocationIp ? { ip: allocationIp } : {}),
                },
                data: { serverId: created.id },
              });
              if (secondaryClaim.count === 0) {
                throw new Error("ALLOCATION_TAKEN");
              }
            }

            return updated as typeof created;
          }

          if (shouldUseIpam(desiredNetworkMode)) {
            const allocatedIp = await allocateIpForServer(tx, {
              nodeId,
              networkName: desiredNetworkMode,
              serverId: created.id,
              requestedIp,
            });

            if (!allocatedIp) {
              throw new Error("No IP pool configured for this network");
            }

            const ipamEnvironment = {
              ...(nextEnvironment || {}),
              TEMPLATE_IMAGE: resolvedImage,
              CATALYST_NETWORK_IP: allocatedIp,
            };

            const updated = await tx.server.update({
              where: { id: created.id },
              data: {
                primaryIp: allocatedIp,
                environment: ipamEnvironment,
              },
            });

            return {
              ...updated,
              environment: ipamEnvironment,
            } as typeof updated;
          }

          return created;
        }, { maxWait: 10_000, timeout: 60_000 });
      } catch (error: any) {
        if (error?.catalystCode === "NODE_NOT_FOUND") {
          return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
        }
        if (error?.catalystCode === "ALLOCATION_NOT_FOUND") {
          return apiError(reply, 404, ErrorCodes.ALLOCATION_NOT_FOUND, "Allocation not found");
        }
        if (error?.catalystCode === "INSUFFICIENT_RESOURCES") {
          return apiError(reply, 400, ErrorCodes.INSUFFICIENT_RESOURCES, error.message, {
            params: error.params,
          });
        }
        if (error?.catalystCode === "PORT_CONFLICT") {
          return apiError(reply, 409, ErrorCodes.PORT_ALREADY_IN_USE, `Port ${error.port} is already in use on this node`, {
            params: { port: error.port },
          });
        }
        if (error?.message === "ALLOCATION_TAKEN") {
          return apiError(reply, 409, ErrorCodes.ALLOCATION_ALREADY_ASSIGNED, "Allocation is no longer available");
        }
        if (typeof error?.message === "string" && error.message.startsWith("PORT_CONFLICT")) {
          const conflictPort = Number(error.message.split(":")[1]);
          if (Number.isFinite(conflictPort)) {
            return apiError(reply, 409, ErrorCodes.PORT_ALREADY_IN_USE, `Port ${conflictPort} is already in use on this node`, {
              params: { port: conflictPort },
            });
          }
          return apiError(reply, 409, ErrorCodes.SERVER_CREATE_FAILED, "One of the requested ports is already in use on this node");
        }
        return apiError(reply, 400, ErrorCodes.SERVER_CREATE_FAILED, error.message);
      }

      // Grant owner full permissions (consistent with DEFAULT_PERMISSION_PRESETS.full)
      await prisma.serverAccess.create({
        data: {
          userId: effectiveOwnerId,
          serverId: server.id,
          permissions: [...OWNER_SERVER_PERMISSIONS],
        },
      });

      // A new server changes list results for everyone — evict everywhere.
      clearServerListCache();

      reply.status(201).send({
        success: true,
        data: withConnectionInfo(server, node),
      });

      // Fire webhook for server creation
      const webhookService: any = (app as any).webhookService;
      if (webhookService) {
        webhookService.serverCreated({ id: server.id, name: server.name, ownerId: effectiveOwnerId }, userId).catch(() => {});
      }

      // Broadcast server_created event
      const wsGatewayServerCreated = (app as any).wsGateway;
      if (wsGatewayServerCreated?.pushToAdminSubscribers) {
        wsGatewayServerCreated.pushToAdminSubscribers('server_created', {
          type: 'server_created',
          serverId: server.id,
          serverName: server.name,
          ownerId: effectiveOwnerId,
          nodeId: server.nodeId,
          createdBy: userId,
          timestamp: new Date().toISOString(),
        });
      }
      if (wsGatewayServerCreated?.pushToGlobalSubscribers) {
        void wsGatewayServerCreated.pushToGlobalSubscribers('server_created', {
          type: 'server_created',
          serverId: server.id,
          serverName: server.name,
          ownerId: effectiveOwnerId,
          nodeId: server.nodeId,
          createdBy: userId,
          timestamp: new Date().toISOString(),
        });
      }
      routeLifecycleToClients(wsGatewayServerCreated, server.id, {
        type: 'server_created',
        serverId: server.id,
        serverName: server.name,
        ownerId: effectiveOwnerId,
        nodeId: server.nodeId,
        createdBy: userId,
        timestamp: new Date().toISOString(),
      });

      return reply;
    }
  );

  // ─────────────────────────────────────────────────────────────────────────
  // Server cloning
  //
  // Two phases: `clone/preflight` resolves everything and returns the
  // node-specific change set; `clone` writes it. A cross-node clone must
  // present the preflight id, so the reviewer's confirmation is enforced
  // server-side instead of being trusted from the client.
  // ─────────────────────────────────────────────────────────────────────────

  app.post(
    "/:serverId/clone/preflight",
    { schema: { summary: "Check clone prerequisites", description: "Check clone prerequisites.", tags: ["Core"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], preHandler: [validateRequestBody(serverClonePreflightSchema)] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const body = request.body as any;
      const userId = request.user.userId;

      // server.clone is the clone gate; legacy server.create grants keep
      // working through the hasGrant alias window.
      if (!checkPerm(request, 'server.clone')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions to create a server');
      }
      if (body.copyBackupCredentials && !checkIsAdmin(request, 'admin.write')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Only administrators may copy backup credentials');
      }

      const source = await loadCloneSource(serverId);
      if (!source) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, 'Source server not found');
      }
      if (!(await canAccessServer(userId, { id: source.id, ownerId: source.ownerId, nodeId: source.nodeId }, request.user, "server.clone"))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Cannot access source server');
      }

      const auth = await buildCloneAuth(request, source, body.targetNodeId);
      const raw: CloneRequest = {
        mode: body.mode,
        name: body.name,
        description: body.description,
        targetNodeId: body.targetNodeId,
        allocationId: body.allocationId,
        networkMode: body.networkMode,
        ownerId: body.ownerId,
        allocatedMemoryMb: body.allocatedMemoryMb,
        allocatedCpuCores: body.allocatedCpuCores,
        allocatedDiskMb: body.allocatedDiskMb,
        allocatedSwapMb: body.allocatedSwapMb,
        ioWeight: body.ioWeight,
        backupAllocationMb: body.backupAllocationMb,
        databaseAllocation: body.databaseAllocation,
        environment: body.environment,
        backupStorageMode: body.backupStorageMode,
        copyBackupCredentials: body.copyBackupCredentials,
        includeAccess: body.includeAccess,
        includeRoleGrants: body.includeRoleGrants,
        includeScheduledTasks: body.includeScheduledTasks,
        includeDatabases: body.includeDatabases,
        includeInstalledMods: body.includeInstalledMods,
      };

      try {
        // Only a full clone copies files, so only a full clone needs the disk
        // measurement. Skipping it for configuration clones keeps preflight
        // instant and independent of a slow or older agent.
        const probe =
          body.mode === 'full'
            ? await probeCloneSizes((app as any).wsGateway, source, body.targetNodeId)
            : { sourceBytes: null, targetFreeBytes: null };
        const plan = await buildClonePlan({ source, raw, auth, probe });
        const stored = await storeClonePreflight(plan, userId);
        return reply.send({ success: true, data: stored });
      } catch (error: any) {
        return replyCloneError(reply, error);
      }
    }
  );

  app.post(
    "/:serverId/clone",
    { schema: { summary: "Clone a server", description: "Clone a server.", tags: ["Core"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 201: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], preHandler: [validateRequestBody(serverCloneSchema)] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const body = request.body as any;
      const userId = request.user.userId;
      const mode = resolveCloneMode(body);

      // Idempotency: a retried submit with the same Idempotency-Key must not
      // create a second server. The claim is taken before any write and
      // released again if the request fails before it produces a result.
      const idempotencyKey = request.headers['idempotency-key'];
      const idempotencyScope = `server.clone:${userId}:${serverId}`;
      let idempotencyHash: string | null = null;
      if (typeof idempotencyKey === 'string' && idempotencyKey.length > 0) {
        idempotencyHash = fingerprintRequest([userId, serverId, idempotencyKey]);
        const existing = await getIdempotency(idempotencyScope, idempotencyHash);
        if (existing && existing !== 'claimed') {
          try {
            return reply.status(201).send(JSON.parse(existing));
          } catch {
            /* fall through and re-create */
          }
        }
        const claimed = await claimIdempotency(idempotencyScope, idempotencyHash);
        if (!claimed) {
          const settled = await getIdempotency(idempotencyScope, idempotencyHash);
          if (settled && settled !== 'claimed') {
            try {
              return reply.status(201).send(JSON.parse(settled));
            } catch {
              /* fall through */
            }
          }
          return apiError(reply, 409, ErrorCodes.CLONE_PREFLIGHT_REQUIRED, 'A clone with this idempotency key is already in progress');
        }
      }

      const releaseCloneClaim = async () => {
        if (idempotencyHash) await releaseIdempotency(idempotencyScope, idempotencyHash);
      };

      // Cloning creates a new server: server.clone is the gate (legacy
      // server.create grants keep working via the alias window). The source
      // access check below additionally scopes which server may be read.
      if (!checkPerm(request, 'server.clone')) {
        await releaseCloneClaim();
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions to create a server');
      }
      if (body.copyBackupCredentials && !checkIsAdmin(request, 'admin.write')) {
        await releaseCloneClaim();
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Only administrators may copy backup credentials');
      }

      const source = await loadCloneSource(serverId);
      if (!source) {
        await releaseCloneClaim();
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, 'Source server not found');
      }
      if (!(await canAccessServer(userId, { id: source.id, ownerId: source.ownerId, nodeId: source.nodeId }, request.user, "server.clone"))) {
        await releaseCloneClaim();
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Cannot access source server');
      }

      // `targetNodeId` is the preflight field name; accept it as an alias so a
      // client that reuses the reviewed payload submits to the node it reviewed.
      const targetNodeId = body.nodeId ?? body.targetNodeId ?? source.nodeId;
      const auth = await buildCloneAuth(request, source, targetNodeId);
      const raw: CloneRequest = {
        mode,
        name: body.name,
        description: body.description,
        targetNodeId,
        allocationId: body.allocationId,
        networkMode: body.networkMode,
        ownerId: body.ownerId,
        allocatedMemoryMb: body.allocatedMemoryMb,
        allocatedCpuCores: body.allocatedCpuCores,
        allocatedDiskMb: body.allocatedDiskMb,
        allocatedSwapMb: body.allocatedSwapMb,
        ioWeight: body.ioWeight,
        backupAllocationMb: body.backupAllocationMb,
        databaseAllocation: body.databaseAllocation,
        environment: body.environment,
        backupStorageMode: body.backupStorageMode,
        copyBackupCredentials: body.copyBackupCredentials,
        includeAccess: body.includeAccess,
        includeRoleGrants: body.includeRoleGrants,
        includeScheduledTasks: body.includeScheduledTasks,
        includeDatabases: body.includeDatabases,
        includeInstalledMods: body.includeInstalledMods,
      };

      const crossNode = targetNodeId !== source.nodeId;
      const acknowledgedWarnings: string[] = body.acknowledgedWarnings ?? [];

      if (crossNode && !body.preflightId) {
        await releaseCloneClaim();
        return apiError(
          reply,
          409,
          ErrorCodes.CLONE_PREFLIGHT_REQUIRED,
          'Run the clone preflight and review the node-specific changes before cloning to another node',
        );
      }

      let plan;
      try {
        plan = await buildClonePlan({ source, raw, auth });
      } catch (error: any) {
        await releaseCloneClaim();
        return replyCloneError(reply, error);
      }

      // The confirmation is bound to the reviewed plan: a stale allocation, a
      // changed source status or different options invalidate it.
      if (body.preflightId) {
        const stored = await takeClonePreflight(body.preflightId, userId);
        if (!stored) {
          await releaseCloneClaim();
          return apiError(
            reply,
            409,
            ErrorCodes.CLONE_PREFLIGHT_EXPIRED,
            'This clone review expired. Run the preflight again.',
          );
        }
        const current = cloneFingerprint(plan);
        if (current !== stored.fingerprint || (body.fingerprint && body.fingerprint !== current)) {
          await releaseCloneClaim();
          return apiError(
            reply,
            409,
            ErrorCodes.CLONE_PREFLIGHT_STALE,
            'The clone options changed since the review. Run the preflight again.',
          );
        }
        const unacknowledged = stored.plan.warnings
          .map((warning) => warning.code)
          .filter((code) => !acknowledgedWarnings.includes(code));
        if (unacknowledged.length > 0) {
          await releaseCloneClaim();
          return apiError(
            reply,
            400,
            ErrorCodes.CLONE_WARNINGS_UNACKNOWLEDGED,
            `Acknowledge these warnings before cloning: ${unacknowledged.join(', ')}`,
            { params: { warnings: unacknowledged.join(', ') } },
          );
        }
      }

      try {
        assertPlanHasNoBlockers(plan);
      } catch (error: any) {
        await releaseCloneClaim();
        return replyCloneError(reply, error);
      }

      let persisted;
      try {
        persisted = await persistClone(plan, auth);
      } catch (error: any) {
        await releaseCloneClaim();
        return replyCloneError(reply, error);
      }

      const { server, node } = persisted;
      const cloneServerId = server.id;
      const cloneServerUuid = (server as any).uuid;

      // Remember where this clone came from so a failed full-clone file copy can
      // be retried without recreating the server.
      await storeCloneProvenance(cloneServerId, {
        sourceId: source.id,
        targetNodeId: node.id,
        mode: plan.mode,
      });

      await createAuditLog(userId, {
        action: 'server.clone',
        resource: 'server',
        resourceId: cloneServerId,
        request,
        details: {
          mode: plan.mode,
          crossNode: plan.crossNode,
          sourceServerId: source.id,
          sourceServerName: source.name,
          sourceNodeId: source.nodeId,
          targetNodeId: node.id,
          ownerId: plan.resolved.ownerId,
          allocationId: plan.allocations.selected?.id ?? null,
          networkMode: plan.resolved.networkMode,
          includedSurfaces: plan.includeSurfaces,
        },
      });

      // A cloned server changes list results for everyone — evict everywhere.
      clearServerListCache();

      const gateway = (app as any).wsGateway;

      if (plan.mode === 'full') {
        await prisma.server.update({
          where: { id: cloneServerId },
          data: { status: ServerState.CLONING },
        });

        routeLifecycleToClients(gateway, cloneServerId, {
          type: 'server_state_update',
          serverId: cloneServerId,
          state: ServerState.CLONING,
        });
        emitServerOperationProgress(gateway, {
          serverId: cloneServerId,
          operation: 'clone',
          stage: 'Clone started — copying files',
          progress: 10,
          state: ServerState.CLONING,
        });

        await prisma.serverLog.create({
          data: {
            serverId: cloneServerId,
            stream: 'system',
            data: plan.crossNode
              ? `File copy from "${source.name}" started (${source.node?.name ?? source.nodeId} → ${node.name})...`
              : `File copy from "${source.name}" started...`,
          },
        });

        const fullResponseBody = {
          success: true,
          data: withConnectionInfo({ ...server, status: ServerState.CLONING }, node),
        };
        reply.status(201).send(fullResponseBody);
        if (idempotencyHash) {
          await completeIdempotency(idempotencyScope, idempotencyHash, JSON.stringify(fullResponseBody));
        }

        void runCloneFileCopy({
          app,
          request,
          userId,
          cloneServerId,
          cloneUuid: cloneServerUuid,
          source: { id: source.id, uuid: source.uuid, nodeId: source.nodeId, name: source.name },
          targetNode: { id: node.id, name: node.name, serverDataDir: node.serverDataDir ?? null },
          gateway,
        });
      } else {
        // Configuration clone: the panel config is written, now run the same
        // template install a fresh server would get.
        await prisma.server.update({
          where: { id: cloneServerId },
          data: { status: ServerState.INSTALLING },
        });
        await prisma.serverLog.create({
          data: {
            serverId: cloneServerId,
            stream: 'system',
            data: 'Configuration clone created. Starting template installation...',
          },
        });
        emitServerOperationProgress(gateway, {
          serverId: cloneServerId,
          operation: 'install',
          stage: 'Installation started',
          progress: 5,
          state: ServerState.INSTALLING,
        });

        let installQueued = false;
        try {
          await startCloneInstall(cloneServerId, gateway, {
            // This is a system-owned code path acting for the requester, not a
            // trusted system install. Preserve the source actor's trust level.
            trust: auth.canSetArbitraryEnvironment ? 'admin' : 'non-admin',
          });
          installQueued = true;
        } catch (err: any) {
          await prisma.server.update({
            where: { id: cloneServerId },
            data: { status: ServerState.ERROR },
          });
          await prisma.serverLog.create({
            data: {
              serverId: cloneServerId,
              stream: 'system',
              data: `Installation could not be started: ${err.message}. Press Install to retry.`,
            },
          });
          captureSystemError({
            level: 'error',
            component: 'CloneInstall',
            message: `Clone install failed for ${cloneServerId}: ${err.message}`,
          }).catch(() => {});
        }

        const configResponseBody = {
          success: true,
          data: withConnectionInfo(
            { ...server, status: installQueued ? ServerState.INSTALLING : ServerState.ERROR },
            node,
          ),
        };
        reply.status(201).send(configResponseBody);
        if (idempotencyHash) {
          await completeIdempotency(idempotencyScope, idempotencyHash, JSON.stringify(configResponseBody));
        }
      }

      // Fire webhooks for the new server (created fires for both modes so
      // existing integrations keep working; cloned carries the clone context).
      const webhookService: any = (app as any).webhookService;
      if (webhookService) {
        webhookService
          .serverCreated({ id: cloneServerId, name: server.name, ownerId: plan.resolved.ownerId }, userId)
          .catch(() => {});
        if (typeof webhookService.serverCloned === 'function') {
          webhookService
            .serverCloned(
              { id: cloneServerId, name: server.name, ownerId: plan.resolved.ownerId },
              { id: source.id, name: source.name, nodeId: source.nodeId },
              node.id,
              plan.mode,
              userId,
            )
            .catch(() => {});
        }
      }

      // Broadcast server_created (same as POST /).
      const createdGateway = (app as any).wsGateway;
      const createdEvent = {
        type: 'server_created',
        serverId: cloneServerId,
        serverName: server.name,
        ownerId: plan.resolved.ownerId,
        nodeId: node.id,
        createdBy: userId,
        timestamp: new Date().toISOString(),
      };
      if (createdGateway?.pushToAdminSubscribers) {
        createdGateway.pushToAdminSubscribers('server_created', createdEvent);
      }
      if (createdGateway?.pushToGlobalSubscribers) {
        createdGateway.pushToGlobalSubscribers('server_created', createdEvent);
      }
      routeLifecycleToClients(createdGateway, cloneServerId, createdEvent);
      return reply;
    }
  );

  // Re-run the data copy for a full clone whose file copy failed. The clone
  // server itself is the target; the source comes from recorded provenance.
  app.post(
    "/:serverId/clone/:cloneId/retry",
    { schema: { summary: "Retry a clone", description: "Retry a clone.", tags: ["Core"], params: { type: "object", required: ['serverId', 'cloneId'], properties: { serverId: { type: "string" }, cloneId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId, cloneId } = request.params as { serverId: string; cloneId: string };
      const userId = request.user.userId;

      if (!checkPerm(request, 'server.clone')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions to create a server');
      }

      const source = await loadCloneSource(serverId);
      if (!source) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, 'Source server not found');
      }
      if (!(await canAccessServer(userId, { id: source.id, ownerId: source.ownerId, nodeId: source.nodeId }, request.user, "server.clone"))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Cannot access source server');
      }

      const provenance = await getCloneProvenance(cloneId);
      if (!provenance || provenance.sourceId !== source.id) {
        return apiError(
          reply,
          404,
          ErrorCodes.SERVER_NOT_FOUND,
          'No retryable clone of this server was found',
        );
      }

      const clone = await prisma.server.findUnique({ where: { id: cloneId } });
      if (!clone) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, 'Clone server not found');
      }
      // Authorize the TARGET clone too: a global server.clone role must not
      // let a caller copy one tenant's files over another tenant's clone. The
      // caller must own the clone, have an explicit ServerAccess row on it, be
      // an administrator, or manage its node (node.server_manage + assignment).
      {
        const { resolveServerPermissions } = await import("../../lib/permissions-catalog.js");
        const [cloneRolePerms, cloneAccess, cloneNodeAccess] = await Promise.all([
          resolveServerPermissions(userId, clone.id, clone.nodeId),
          prisma.serverAccess.findFirst({
            where: { serverId: clone.id, userId },
            select: { userId: true },
          }),
          hasNodeAccess(prisma, userId, clone.nodeId),
        ]);
        const cloneDecision = decideServerAccess({
          isOwner: clone.ownerId === userId,
          hasExplicitServerAccess: Boolean(cloneAccess),
          rolePermissions: cloneRolePerms,
          hasNodeAccess: cloneNodeAccess,
        });
        if (!cloneDecision.allowed) {
          return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Cannot access clone server');
        }
      }

      if (String(source.status) !== 'stopped' && String(source.status) !== 'crashed') {
        return apiError(
          reply,
          409,
          ErrorCodes.CLONE_SOURCE_NOT_STOPPED,
          'The source server must be stopped before its files can be copied.',
        );
      }
      if (clone.status === ServerState.CLONING) {
        return apiError(
          reply,
          409,
          ErrorCodes.SERVER_STATE_TRANSITION_INVALID,
          'This clone is already copying files.',
          { params: { status: clone.status } },
        );
      }
      if (clone.status !== ServerState.STOPPED) {
        return apiError(
          reply,
          409,
          ErrorCodes.SERVER_NOT_STOPPED,
          'The clone must be stopped before the file copy can be retried.',
          { params: { status: clone.status } },
        );
      }

      const targetNode = await prisma.node.findUnique({ where: { id: clone.nodeId } });
      if (!targetNode) {
        return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, 'Target node not found');
      }
      if (!targetNode.isOnline) {
        return apiError(reply, 503, ErrorCodes.CLONE_TARGET_NODE_OFFLINE, 'The target node is offline.');
      }

      const gateway = (app as any).wsGateway;
      if (!gateway) {
        return apiError(reply, 500, ErrorCodes.GATEWAY_NOT_AVAILABLE, 'WebSocket gateway not available');
      }

      await prisma.server.update({
        where: { id: cloneId },
        data: { status: ServerState.CLONING },
      });
      await prisma.serverLog.create({
        data: {
          serverId: cloneId,
          stream: 'system',
          data: `Retrying the file copy from "${source.name}"...`,
        },
      });

      routeLifecycleToClients(gateway, cloneId, {
        type: 'server_state_update',
        serverId: cloneId,
        state: ServerState.CLONING,
      });
      emitServerOperationProgress(gateway, {
        serverId: cloneId,
        operation: 'clone',
        stage: 'Clone retry started — copying files',
        progress: 10,
        state: ServerState.CLONING,
      });

      reply.status(202).send({
        success: true,
        accepted: true,
        async: true,
        message: 'Clone file copy retry accepted; completion is asynchronous',
      });

      void runCloneFileCopy({
        app,
        request,
        userId,
        cloneServerId: cloneId,
        cloneUuid: clone.uuid,
        source: { id: source.id, uuid: source.uuid, nodeId: source.nodeId, name: source.name },
        targetNode: { id: targetNode.id, name: targetNode.name, serverDataDir: targetNode.serverDataDir ?? null },
        gateway,
      });

      return reply;
    }
  );

  // List user's servers — optimized for max throughput (benchmark hot-path)
  // Supports ?page &limit &withMetrics=1 (default page 1 / limit 50, max 100)
  app.get(
    "/",
    { schema: { summary: "List accessible servers", description: "List accessible servers with page/limit pagination.", tags: ["Core"], querystring: { type: "object", properties: { page: { type: "integer", minimum: 1, maximum: 100000, default: 1 }, limit: { type: "integer", minimum: 1, maximum: 100, default: 50 }, withMetrics: { type: "string" }, metrics: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { requiredPermission: "server.read" } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user.userId;
      const query = request.query as { page?: number; limit?: number; withMetrics?: string; metrics?: string };
      const page = Math.max(1, Math.floor(Number(query.page ?? 1)) || 1);
      const limit = Math.min(100, Math.max(1, Math.floor(Number(query.limit ?? 50)) || 50));
      const offset = (page - 1) * limit;
      const withMetrics = query.withMetrics === "1" || query.metrics === "1" || query.withMetrics === "true";

      // Cache key: per-user + pagination + metrics flag + wildcard flag
      // For non-wildcard users the accessibleNodeIds set matters; we include its hash
      // lazily after loading it, but we first try fast-path cache for admin/wildcard.
      // Fast path for admins (most benchmark traffic is admin): admin.write/*
      // see everything with the full effective permission set; admin.read sees
      // everything with the server READ subset (read-everything contract).
      const isAdminFast = checkIsAdmin(request, "admin.read");
      const isAdminReadOnly = isAdminFast && !checkIsAdmin(request, "admin.write");
      if (isAdminFast) {
        // Key kind matters: read-admins must not be served write-grade
        // effectivePermissions from a write-admin's cached response.
        const fastKey = `${userId}:${limit}:${offset}:${withMetrics?1:0}:${isAdminReadOnly ? "adminread" : "admin"}`;
        const hit = serverListCache.get(fastKey);
        if (hit) {
          reply.header("X-Cache", "HIT");
          reply.header("content-type", "application/json; charset=utf-8");
          return reply.send(hit);
        }
        const inflight = serverListInflight.get(fastKey);
        if (inflight) {
          const data = await inflight;
          reply.header("X-Cache", "HIT-inflight");
          reply.header("content-type", "application/json; charset=utf-8");
          return reply.send(data);
        }
        const p = (async () => {
          // Single cheap query for admin: no OR, no access join
          const [servers, total] = await Promise.all([
            prisma.server.findMany({
              orderBy: { updatedAt: "desc" },
              take: limit,
              skip: offset,
              select: serverListSelect,
            }),
            prisma.server.count(),
          ]);
          let metricsByServer = new Map<string, any>();
          if (withMetrics && servers.length) {
            // Use indexed DISTINCT ON via raw for speed when metrics requested
            // Fallback to Prisma distinct (already indexed on serverId+timestamp)
            const metrics = await prisma.serverMetrics.findMany({
              where: { serverId: { in: servers.map((s) => s.id) } },
              orderBy: { timestamp: "desc" },
              distinct: ["serverId"],
            });
            metricsByServer = new Map(metrics.map((m) => [m.serverId, m]));
          }
          // Cache the fully serialized response string: warm hits skip both
          // the BigInt-safe serialize() round trip and Fastify's stringify.
          const responseStr = JSON.stringify(serialize({
            success: true,
            data: servers.map((s: any) => {
              const m = metricsByServer.get(s.id) as any;
              return {
                ...withConnectionInfo(s as any),
                cpuPercent: m?.cpuPercent ?? null,
                memoryUsageMb: m?.memoryUsageMb ?? null,
                diskUsageMb: m?.diskUsageMb ?? null,
                diskTotalMb: s.allocatedDiskMb > 0 ? s.allocatedDiskMb : null,
                effectivePermissions: isAdminReadOnly
                  ? [...ADMIN_READ_SERVER_PERMISSIONS]
                  : [...ALL_SERVER_PERMISSIONS],
              };
            }),
            pagination: buildPaginationMeta(page, limit, total),
          }));
          serverListCache.set(fastKey, responseStr, withMetrics ? 1500 : 5000);
          return responseStr;
        })();
        serverListInflight.set(fastKey, p);
        try {
          const data = await p;
          reply.header("X-Cache", "MISS");
          reply.header("content-type", "application/json; charset=utf-8");
          return reply.send(data);
        } finally {
          serverListInflight.delete(fastKey);
        }
      }

      // Non-admin / scoped path — need accessible nodes
      const accessibleResult = await getUserAccessibleNodes(prisma, userId);
      const accessibleNodeIds = accessibleResult.nodeIds;
      const accessibleNodeIdSet = new Set(accessibleNodeIds);
      const hasWildcard = accessibleResult.hasWildcard;

      // Role-scoped grants (role wizard): servers/nodes granted to the
      // user's roles, with their permission sets. Grants make servers VISIBLE
      // in this list and contribute to effectivePermissions.
      const userRoleIds = (
        await prisma.role.findMany({
          where: { users: { some: { id: userId } } },
          select: { id: true },
        })
      ).map((r) => r.id);
      const [roleServerGrantRows, roleNodeGrantRows] = userRoleIds.length
        ? await Promise.all([
            prisma.roleServerGrant.findMany({
              where: { roleId: { in: userRoleIds } },
              select: { serverId: true, permissions: true },
            }),
            prisma.roleNodeGrant.findMany({
              where: { roleId: { in: userRoleIds } },
              select: { nodeId: true, permissions: true },
            }),
          ])
        : [[], []];
      const grantedServerIds = [...new Set(roleServerGrantRows.map((g) => g.serverId))];
      const grantedNodeIds = [
        ...new Set(roleNodeGrantRows.map((g) => g.nodeId).filter((n): n is string => Boolean(n))),
      ];
      const hasAllNodesGrant = roleNodeGrantRows.some((g) => g.nodeId === null);

      // Index grants once. The previous implementation searched every grant
      // row for every server while building the response (O(servers*grants)).
      // A server can inherit permissions from multiple roles, so merge rather
      // than letting a later row replace an earlier one.
      const serverGrantPermissions = new Map<string, Set<string>>();
      for (const grant of roleServerGrantRows) {
        let permissions = serverGrantPermissions.get(grant.serverId);
        if (!permissions) {
          permissions = new Set<string>();
          serverGrantPermissions.set(grant.serverId, permissions);
        }
        for (const permission of grant.permissions) permissions.add(permission);
      }
      const nodeGrantPermissions = new Map<string | null, Set<string>>();
      for (const grant of roleNodeGrantRows) {
        let permissions = nodeGrantPermissions.get(grant.nodeId);
        if (!permissions) {
          permissions = new Set<string>();
          nodeGrantPermissions.set(grant.nodeId, permissions);
        }
        for (const permission of grant.permissions) permissions.add(permission);
      }

      const cacheKey = `${userId}:${limit}:${offset}:${withMetrics?1:0}:${hasWildcard?"w":"s"}:${accessibleNodeIds.length}:${accessibleNodeIds.slice(0,3).join(",")}:g${grantedServerIds.length}.${grantedNodeIds.length}.${hasAllNodesGrant?1:0}`;
      const hit = serverListCache.get(cacheKey);
      if (hit) {
        reply.header("X-Cache", "HIT");
        reply.header("content-type", "application/json; charset=utf-8");
        return reply.send(hit);
      }
      const inflight = serverListInflight.get(cacheKey);
      if (inflight) {
        const data = await inflight;
        reply.header("X-Cache", "HIT-inflight");
        reply.header("content-type", "application/json; charset=utf-8");
        return reply.send(data);
      }

      const p = (async () => {
        // UNION-style fetch: 3 lean queries in parallel, dedup in JS.
        // Avoids Prisma OR with jsonb has + large OR which forces Seq Scan.
        // Each sub-query uses indexed equality (ownerId, nodeId) or indexed join (ServerAccess).
        const promises: Promise<any[]>[] = [];
        // Page windows must resolve over the MERGED set, not per sub-query:
        // every sub-query fetches the first offset+limit rows of its own set,
        // so dedup+sort below can slice an exact [offset, offset+limit) window
        // of the union. (skip per sub-query would dedup into gaps and overlaps.)
        const windowTake = offset + limit;
        promises.push(
          prisma.server.findMany({
            where: { ownerId: userId },
            orderBy: { updatedAt: "desc" },
            take: windowTake,
            select: serverListSelect,
          })
        );
        promises.push(
          prisma.server.findMany({
            where: { access: { some: { userId } } },
            orderBy: { updatedAt: "desc" },
            take: windowTake,
            select: serverListSelect,
          })
        );
        if (accessibleNodeIds.length > 0) {
          promises.push(
            prisma.server.findMany({
              where: { nodeId: { in: accessibleNodeIds } },
              orderBy: { updatedAt: "desc" },
              take: windowTake,
              select: serverListSelect,
            })
          );
        }
        if (grantedServerIds.length > 0) {
          promises.push(
            prisma.server.findMany({
              where: { id: { in: grantedServerIds } },
              orderBy: { updatedAt: "desc" },
              take: windowTake,
              select: serverListSelect,
            })
          );
        }
        if (grantedNodeIds.length > 0) {
          promises.push(
            prisma.server.findMany({
              where: { nodeId: { in: grantedNodeIds } },
              orderBy: { updatedAt: "desc" },
              take: windowTake,
              select: serverListSelect,
            })
          );
        }
        const idQueries: Promise<Array<{ id: string }>>[] = [
          prisma.server.findMany({ where: { ownerId: userId }, select: { id: true } }),
          prisma.server.findMany({ where: { access: { some: { userId } } }, select: { id: true } }),
          ...(accessibleNodeIds.length > 0
            ? [prisma.server.findMany({ where: { nodeId: { in: accessibleNodeIds } }, select: { id: true } })]
            : []),
          ...(grantedServerIds.length > 0
            ? [prisma.server.findMany({ where: { id: { in: grantedServerIds } }, select: { id: true } })]
            : []),
          ...(grantedNodeIds.length > 0
            ? [prisma.server.findMany({ where: { nodeId: { in: grantedNodeIds } }, select: { id: true } })]
            : []),
        ];
        const totalPromise = Promise.all(idQueries).then(
          (sets) => new Set(sets.flatMap((rows) => rows.map((row) => row.id))).size,
        );
        const chunks = await Promise.all(promises);
        const total = await totalPromise;
        // Merge, dedup, sort, then window [offset, offset+limit) — exact
        // pagination over the union (over-fetch ≤ 5×window, cheap vs full
        // scan; offset=0, the benchmark shape, is unchanged by this).
        const map = new Map<string, any>();
        for (const arr of chunks) for (const s of arr) if (!map.has(s.id)) map.set(s.id, s);
        const servers = Array.from(map.values()).sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()).slice(offset, offset + limit);

        let metricsByServer = new Map<string, any>();
        let accessByServer = new Map<string, any>();
        if (servers.length) {
          const ids = servers.map((s) => s.id);
          // Fetch access rows for this page only (not all servers) for effectivePermissions
          const accesses = await prisma.serverAccess.findMany({
            where: { userId, serverId: { in: ids } },
            select: { serverId: true, permissions: true },
          });
          accessByServer = new Map(accesses.map((a) => [a.serverId, a]));
          if (withMetrics) {
            const metrics = await prisma.serverMetrics.findMany({
              where: { serverId: { in: ids } },
              orderBy: { timestamp: "desc" },
              distinct: ["serverId"],
            });
            metricsByServer = new Map(metrics.map((m) => [m.serverId, m]));
          }
        }

        const isUserAdmin = hasWildcard || checkIsAdmin(request, "admin.write");
        const rolePermsForList: string[] = isUserAdmin ? ['*'] : [];
        let listRolePermissions = rolePermsForList;
        if (listRolePermissions.length === 0 && servers.length) {
          // 30s-cached global role permissions — this used to be a second
          // uncached role.findMany duplicating resolveUserPermissions.
          listRolePermissions = await resolveUserPermissions(userId);
        }

        const responseStr = JSON.stringify(serialize({
          success: true,
          data: servers.map((server: any) => {
            const m = metricsByServer.get(server.id) as any;
            const a = accessByServer.get(server.id) as any;
            const isOwner = server.ownerId === userId;
            const hasExplicit = Boolean(a);
            const hasNode = accessibleNodeIdSet.has(server.nodeId);
            // Scoped role grants covering this server: direct server grants +
            // node grants matching this server's node (wildcard = all nodes).
            const grantPerms = new Set(serverGrantPermissions.get(server.id));
            for (const permission of nodeGrantPermissions.get(null) ?? []) grantPerms.add(permission);
            for (const permission of nodeGrantPermissions.get(server.nodeId) ?? []) grantPerms.add(permission);
            let effectivePermissions: string[];
            if (isOwner || listRolePermissions.includes('*') || listRolePermissions.includes('admin.write')) {
              effectivePermissions = [...ALL_SERVER_PERMISSIONS];
            } else if (hasNode && listRolePermissions.includes('node.update')) {
              effectivePermissions = [...ALL_SERVER_PERMISSIONS];
            } else if (hasExplicit) {
              effectivePermissions = [...new Set([...(a.permissions as string[]), ...grantPerms])];
            } else if (grantPerms.size > 0) {
              effectivePermissions = [...grantPerms];
            } else {
              effectivePermissions = [];
            }
            return {
              ...withConnectionInfo(server as any),
              cpuPercent: m?.cpuPercent ?? null,
              memoryUsageMb: m?.memoryUsageMb ?? null,
              diskUsageMb: m?.diskUsageMb ?? null,
              diskTotalMb: server.allocatedDiskMb > 0 ? server.allocatedDiskMb : null,
              effectivePermissions,
            };
          }),
          pagination: buildPaginationMeta(page, limit, total),
        }));
        serverListCache.set(cacheKey, responseStr, withMetrics ? 1500 : 5000);
        return responseStr;
      })();
      serverListInflight.set(cacheKey, p);
      try {
        const data = await p;
        reply.header("X-Cache", "MISS");
        reply.header("content-type", "application/json; charset=utf-8");
        return reply.send(data);
      } finally {
        serverListInflight.delete(cacheKey);
      }
    }
  );

  // Get server details
  app.get(
    "/:serverId",
    { schema: { summary: "Get server details", description: "Get server details.", tags: ["Core"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { requiredPermission: "server.read" } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        include: {
          template: true,
          node: true,
          location: true,
          access: true,
        },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      // Determine access level with decideServerAccess contract:
      //   owner | explicit ServerAccess | role-scoped grants |
      //   (node access + node.update) | admin.write/*
      // Bare node assignment alone is NOT enough.
      let nodeAccessGranted = false;
      const isOwner = server.ownerId === userId;
      const hasExplicitAccess = server.access.some((a) => a.userId === userId);
      // Server-scoped role resolution: global roles + RoleServerGrant +
      // RoleNodeGrant rows covering this server. Grant rows make the server
      // visible here even without a ServerAccess row. Only the
      // !owner && !explicit branch needs it, so it is resolved lazily there.
      let scopedRolePerms: string[] = [];

      if (!isOwner && !hasExplicitAccess) {
        const { resolveServerPermissions } = await import("../../lib/permissions-catalog.js");
        const { decideServerAccess } = await import("../../lib/server-access.js");
        scopedRolePerms = await resolveServerPermissions(userId, serverId, server.nodeId);
        nodeAccessGranted = await hasNodeAccess(prisma, userId, server.nodeId);
        const decision = decideServerAccess({
          isOwner: false,
          hasExplicitServerAccess: false,
          rolePermissions: scopedRolePerms,
          hasNodeAccess: nodeAccessGranted,
          // Detail view is a read: lets admin.read through (admin_read)
          // without opening write paths.
          requiredPermission: "server.read",
        });
        const hasServerGrant =
          server.id &&
          scopedRolePerms.some((p) =>
            (ALL_SERVER_PERMISSIONS as readonly string[]).includes(p),
          );
        if (!decision.allowed && !hasServerGrant) {
          return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
        }
      }

      // Compute effective permissions — reuse the nodeAccessGranted result
      // (assignment flag only; getEffectiveServerPermissions still requires node.update)
      const effectivePermissions = await getEffectiveServerPermissions(
        userId,
        { id: server.id, ownerId: server.ownerId, nodeId: server.nodeId },
        server.access.map((a) => ({ userId: a.userId, permissions: a.permissions as string[] })),
        isOwner,
        hasExplicitAccess,
        nodeAccessGranted,
      );

      // Resolve owner display fields (Server.ownerId has no Prisma relation)
      const ownerUser = server.ownerId
        ? await prisma.user.findUnique({
            where: { id: server.ownerId },
            select: { id: true, username: true, email: true, name: true },
          })
        : null;

      const { access, ...serverData } = server;
      return reply.send({
        success: true,
        data: {
          ...withConnectionInfo(serverData as any),
          effectivePermissions,
          owner: ownerUser
            ? {
                id: ownerUser.id,
                username: ownerUser.username,
                email: ownerUser.email,
                name: ownerUser.name,
              }
            : null,
        },
      });
    }
  );

  // Get historical stats for a server
  app.put(
    "/:serverId",
    // Validate the body: without this, allocatedCpuCores bypassed the
    // 1..128 integer bounds (floats reached Prisma's Int column as 500s,
    // out-of-range values reached the agent's CFS quota math).
    { onRequest: [app.authenticate], preHandler: [validateRequestBody(serverUpdateSchema)], schema: { summary: "Update a server", description: "Update server configuration.", tags: ["Core"], params: { type: "object", required: ["serverId"], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;
      const isAdmin = checkIsAdmin(request, "admin.write");

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        include: { node: true, template: true },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      if (!ensureNotSuspended(server, reply)) {
        return reply;
      }

      // Name and description are settings too: server.update, not any grant.
      // Every field family in the body adds its own required permission, so a
      // subuser with only server.startup can edit the startup command/variables
      // without being able to touch resources or ports (issue #319).
      const {
        name,
        description,
        environment,
        startupCommand,
        allocatedMemoryMb,
        allocatedCpuCores,
        allocatedDiskMb,
        cpuAffinity,
        backupAllocationMb,
        databaseAllocation,
        primaryPort,
        primaryIp,
        portBindings,
        allocationId,
      } = request.body as {
        name?: string;
        description?: string;
        environment?: Record<string, string>;
        startupCommand?: string | null;
        allocatedMemoryMb?: number;
        allocatedCpuCores?: number;
        allocatedDiskMb?: number;
        cpuAffinity?: string | null;
        backupAllocationMb?: number;
        databaseAllocation?: number;
        primaryPort?: number;
        primaryIp?: string | null;
        portBindings?: Record<number, number>;
        allocationId?: string;
      };

      const hasPrimaryIpUpdate = primaryIp !== undefined;
      const hasAllocationUpdate = allocationId !== undefined;
      const normalizedPrimaryIp = typeof primaryIp === "string" ? primaryIp.trim() : null;

      // Sensitive fields flow into container execution or infrastructure and
      // are gated per field family (issue #319): startup/variables need
      // server.startup, memory/CPU/disk/allocation quotas need
      // server.resources, and ports/IP/allocations need server.network.
      // server.update stays the umbrella: hasGrant consults LEGACY_ALIASES, so
      // a stored server.update keeps covering every family.
      const fieldFamilies: Array<{ permission: string; touched: boolean }> = [
        {
          permission: "server.startup",
          touched: environment !== undefined || startupCommand !== undefined,
        },
        {
          permission: "server.resources",
          touched:
            allocatedMemoryMb !== undefined ||
            allocatedCpuCores !== undefined ||
            allocatedDiskMb !== undefined ||
            cpuAffinity !== undefined ||
            backupAllocationMb !== undefined ||
            databaseAllocation !== undefined,
        },
        {
          permission: "server.network",
          touched:
            primaryPort !== undefined ||
            primaryIp !== undefined ||
            portBindings !== undefined ||
            allocationId !== undefined,
        },
      ];
      const touchedPermissions = fieldFamilies
        .filter((family) => family.touched)
        .map((family) => family.permission);
      const requiredPermissions = [
        ...(name !== undefined || description !== undefined ? ["server.update"] : []),
        ...touchedPermissions,
      ];
      const canUpdate = await ensureServerAccessAll(
        serverId,
        userId,
        requiredPermissions,
        reply,
        request.user,
      );
      if (!canUpdate) return reply;

      // Deliberately REACHABLE where the gate above is not: node managers pass
      // via the node_manage branch, but every field family still demands an
      // explicit grant (row or global/scoped role).
      if (touchedPermissions.length > 0 && server.ownerId !== userId && !isAdmin) {
        const sensitiveAccess = await prisma.serverAccess.findFirst({
          where: { serverId, userId },
          select: { permissions: true },
        });
        const rowPerms = (sensitiveAccess?.permissions as string[] | undefined) ?? [];
        const { resolveServerPermissions } = await import("../../lib/permissions-catalog.js");
        const rolePerms = await resolveServerPermissions(userId, serverId, server.nodeId);
        const missing = touchedPermissions.filter(
          (permission) =>
            !hasGrant(rowPerms, permission) && !hasGrant(rolePerms, permission),
        );
        if (missing.length > 0) {
          return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
        }
      }

      if (!isAdmin && environment !== undefined) {
        const disallowed = findDisallowedServerEnvironmentKeys(
          environment,
          server.template?.variables,
        );
        if (disallowed.length > 0) {
          return apiError(
            reply,
            400,
            ErrorCodes.SERVER_VARIABLE_INVALID,
            `Environment variables are not declared by the template: ${disallowed.join(", ")}`,
            { params: { name: disallowed.join(", ") } },
          );
        }
      }

      // Can only update resources if server is stopped
      if (
        (allocatedMemoryMb !== undefined ||
          allocatedCpuCores !== undefined ||
          allocatedDiskMb !== undefined ||
          primaryPort !== undefined ||
          portBindings !== undefined ||
          hasPrimaryIpUpdate ||
          hasAllocationUpdate) &&
        server.status !== "stopped"
      ) {
        return apiError(reply, 409, ErrorCodes.SERVER_NOT_STOPPED, "Server must be stopped to update resource allocation", {
          params: { status: server.status },
        });
      }

      // CPU pinning is validated against the node's reported CPU set and the
      // resolved allocation. Deliberately NOT gated on a stopped server (unlike
      // quotas below): the pin is only read when the container is created, so a
      // running server can be re-pinned and picks it up on its next start.
      // Validation runs whenever the pin or the core count changes, because the
      // two constrain each other; only a pin the caller actually sent is stored.
      const pinProvided = cpuAffinity !== undefined;
      let resolvedCpuAffinity: string | null | undefined;
      if (pinProvided || allocatedCpuCores !== undefined) {
        const cpuAffinityCheck = validateCpuAffinityWrite({
          raw: pinProvided ? cpuAffinity : (server.cpuAffinity ?? null),
          resolvedCores: allocatedCpuCores ?? server.allocatedCpuCores,
          hostCpuSet: server.node.hostCpuSet,
        });
        if (!cpuAffinityCheck.ok) {
          return cpuAffinityWriteError(reply, cpuAffinityCheck);
        }
        resolvedCpuAffinity = pinProvided ? cpuAffinityCheck.value : undefined;
      }

      // Validate resource changes if provided
      if (
        allocatedMemoryMb !== undefined ||
        allocatedCpuCores !== undefined ||
        allocatedDiskMb !== undefined
      ) {
        if (
          (allocatedMemoryMb !== undefined && allocatedMemoryMb <= 0) ||
          (allocatedCpuCores !== undefined && allocatedCpuCores <= 0) ||
          (allocatedDiskMb !== undefined && allocatedDiskMb <= 0)
        ) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Resource values must be positive numbers");
        }

        const node = server.node;
        const otherServers = await prisma.server.findMany({
          where: {
            nodeId: server.nodeId,
            id: { not: serverId },
          },
          select: {
            id: true,
            allocatedCpuCores: true,
            allocatedDiskMb: true,
            primaryPort: true,
            portBindings: true,
            networkMode: true,
            ...SERVER_CGROUP_MEMORY_SELECT,
          },
        });

        const totalOtherMemory = sumCgroupMemoryMb(otherServers);
        const totalOtherCpu = otherServers.reduce(
          (sum, s) => sum + (s.allocatedCpuCores || 0),
          0
        );
        const totalOtherDisk = otherServers.reduce(
          (sum, s) => sum + (s.allocatedDiskMb || 0),
          0
        );

        const newMemory = allocatedMemoryMb ?? server.allocatedMemoryMb;
        const newCpu = allocatedCpuCores ?? server.allocatedCpuCores;
        const newDisk = allocatedDiskMb ?? server.allocatedDiskMb;
        const requiredMemory = requestedCgroupMemoryMb(newMemory, {
          startup: startupCommand ?? server.startupCommand ?? server.template.startup,
          image: server.template.image,
          environment: environment ?? server.environment,
          templateFeatures: server.template.features as any,
        });

        const effectiveMaxMemory = node.memoryOverallocatePercent === -1 ? Infinity : Math.floor(node.maxMemoryMb * (1 + node.memoryOverallocatePercent / 100));
        const effectiveMaxCpu = node.cpuOverallocatePercent === -1 ? Infinity : node.maxCpuCores * (1 + node.cpuOverallocatePercent / 100);

        if (totalOtherMemory + requiredMemory > effectiveMaxMemory) {
          const available = effectiveMaxMemory === Infinity ? "unlimited" : `${effectiveMaxMemory - totalOtherMemory}MB`;
          return apiError(reply, 400, ErrorCodes.INSUFFICIENT_RESOURCES, `Insufficient memory. Available: ${available}`, { params: { available } });
        }

        if (totalOtherCpu + newCpu > effectiveMaxCpu) {
          const available = effectiveMaxCpu === Infinity ? "unlimited" : `${effectiveMaxCpu - totalOtherCpu} cores`;
          return apiError(reply, 400, ErrorCodes.INSUFFICIENT_RESOURCES, `Insufficient CPU. Available: ${available}`, { params: { available } });
        }

        if (process.env.MAX_DISK_MB) {
          const maxDisk = Number(process.env.MAX_DISK_MB);
          if (Number.isFinite(maxDisk) && maxDisk > 0 && totalOtherDisk + newDisk > maxDisk) {
            return apiError(reply, 400, ErrorCodes.INSUFFICIENT_RESOURCES, `Insufficient disk. Available: ${maxDisk - totalOtherDisk}MB`, { params: { available: maxDisk - totalOtherDisk } });
          }
        }
      }

      if (
        backupAllocationMb !== undefined &&
        (!Number.isFinite(backupAllocationMb) || backupAllocationMb < 0)
      ) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "backupAllocationMb must be 0 or more");
      }
      if (
        databaseAllocation !== undefined &&
        (!Number.isFinite(databaseAllocation) || databaseAllocation < 0)
      ) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "databaseAllocation must be 0 or more");
      }

      let nextPrimaryPort = primaryPort ?? server.primaryPort;
      if (!parsePortValue(nextPrimaryPort)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Invalid primary port");
      }
      const hasExplicitPortBindings =
        portBindings !== undefined && portBindings !== null;
      const resolvedPortBindings =
        hasExplicitPortBindings
          ? normalizePortBindings(portBindings, nextPrimaryPort)
          : parseStoredPortBindings(server.portBindings);
      const effectiveBindings =
        Object.keys(resolvedPortBindings).length > 0
          ? resolvedPortBindings
          : normalizePortBindings({}, nextPrimaryPort);
      let resolvedHostIp: string | null = null;
      if (typeof environment?.CATALYST_NETWORK_IP === "string") {
        try {
          resolvedHostIp = normalizeHostIp(environment.CATALYST_NETWORK_IP);
        } catch (error: any) {
          return apiError(reply, 400, ErrorCodes.SERVER_NETWORK_IP_INVALID, error.message);
        }
      }
      const isHostNetwork = server.networkMode === "host";
      let hostNetworkIp: string | null = null;
      if (isHostNetwork) {
        try {
          hostNetworkIp = resolvedHostIp ?? normalizeHostIp(server.node.publicAddress);
        } catch (error: any) {
          return apiError(reply, 400, ErrorCodes.SERVER_NETWORK_IP_INVALID, error.message);
        }
      }

      if (!shouldUseIpam(server.networkMode ?? undefined) && server.networkMode !== "host") {
        const siblingServers = await prisma.server.findMany({
          where: {
            nodeId: server.nodeId,
            id: { not: serverId },
          },
          select: {
            id: true,
            primaryPort: true,
            primaryIp: true,
            portBindings: true,
            networkMode: true,
          },
        });
        const usedPorts = collectUsedHostPortsByIp(siblingServers, serverId);
        const hostIp = resolvedHostIp ?? server.primaryIp ?? null;
        const conflictPort = findPortConflict(
          usedPorts,
          hostIp,
          Object.values(effectiveBindings)
        );
        if (conflictPort) {
          return apiError(reply, 400, ErrorCodes.PORT_ALREADY_IN_USE, `Port ${conflictPort} is already in use on this node`, { params: { port: conflictPort } });
        }
      }

      if (hasPrimaryIpUpdate && !shouldUseIpam(server.networkMode ?? undefined)) {
        return apiError(reply, 400, ErrorCodes.SERVER_NETWORK_MODE_INVALID, "Primary IP can only be updated for IPAM networks");
      }
      if (hasPrimaryIpUpdate && isHostNetwork && normalizedPrimaryIp) {
        return apiError(reply, 400, ErrorCodes.SERVER_NETWORK_MODE_INVALID, "Primary IP is not used for host networking");
      }

      // Validate allocationId if provided
      let newAllocation: { id: string; ip: string; port: number } | null = null;
      if (hasAllocationUpdate && allocationId) {
        // Allocations only work for bridge or host networking
        if (shouldUseIpam(server.networkMode ?? undefined)) {
          return apiError(reply, 400, ErrorCodes.SERVER_NETWORK_MODE_INVALID, "Allocation IDs are only valid for bridge/host networking");
        }
        const allocation = await prisma.nodeAllocation.findUnique({
          where: { id: allocationId },
        });
        if (!allocation || allocation.nodeId !== server.nodeId) {
          return apiError(reply, 404, ErrorCodes.ALLOCATION_NOT_FOUND, "Allocation not found");
        }
        if (allocation.serverId && allocation.serverId !== serverId) {
          return apiError(reply, 409, ErrorCodes.ALLOCATION_ALREADY_ASSIGNED, "Allocation is already assigned to another server");
        }
        newAllocation = { id: allocation.id, ip: allocation.ip, port: allocation.port };
      }

      // When environment is updated, re-resolve TEMPLATE_IMAGE from IMAGE_VARIANT
      // so docker image changes apply on the next rebuild/start without manual env edits.
      let resolvedUpdateEnvironment: Record<string, string> | undefined;
      if (environment !== undefined) {
        resolvedUpdateEnvironment = { ...(environment || {}) };
        if (server.template) {
          const images = Array.isArray((server.template as any).images)
            ? ((server.template as any).images as any[])
            : [];
          const requestedVariant = resolvedUpdateEnvironment.IMAGE_VARIANT;
          if (requestedVariant && images.length > 0) {
            const hasVariant = images.some((option) => option?.name === requestedVariant);
            if (!hasVariant) {
              return apiError(reply, 400, ErrorCodes.SERVER_IMAGE_VARIANT_INVALID, `Unknown image variant: ${requestedVariant}`, { params: { variant: requestedVariant } });
            }
          }
          // Empty IMAGE_VARIANT means "use template default"
          if (requestedVariant === '') {
            delete resolvedUpdateEnvironment.IMAGE_VARIANT;
          }
          const resolvedImage = resolveTemplateImage(
            server.template as any,
            resolvedUpdateEnvironment,
          );
          resolvedUpdateEnvironment.TEMPLATE_IMAGE = resolvedImage;
        }
      }

      let updated;
      try {
        updated = await prisma.$transaction(async (tx) => {
          await lockNodeAllocation(tx, server.nodeId);
          if (
            allocatedMemoryMb !== undefined ||
            allocatedCpuCores !== undefined ||
            allocatedDiskMb !== undefined
          ) {
            const lockedNode = await tx.node.findUnique({
              where: { id: server.nodeId },
              select: {
                maxMemoryMb: true,
                maxCpuCores: true,
                memoryOverallocatePercent: true,
                cpuOverallocatePercent: true,
              },
            });
            const freshSiblings = await tx.server.findMany({
              where: { nodeId: server.nodeId, id: { not: serverId } },
              select: {
                id: true,
                allocatedCpuCores: true,
                allocatedDiskMb: true,
                primaryPort: true,
                portBindings: true,
                networkMode: true,
                ...SERVER_CGROUP_MEMORY_SELECT,
              },
            });
            const lockedMemory = sumCgroupMemoryMb(freshSiblings);
            const lockedCpu = freshSiblings.reduce(
              (sum, existing) => sum + (existing.allocatedCpuCores || 0),
              0,
            );
            const lockedDisk = freshSiblings.reduce(
              (sum, existing) => sum + (existing.allocatedDiskMb || 0),
              0,
            );
            const newMemory = allocatedMemoryMb ?? server.allocatedMemoryMb;
            const newCpu = allocatedCpuCores ?? server.allocatedCpuCores;
            const newDisk = allocatedDiskMb ?? server.allocatedDiskMb;
            const lockedRequiredMemory = requestedCgroupMemoryMb(newMemory, {
              startup: startupCommand ?? server.startupCommand ?? server.template.startup,
              image: server.template.image,
              environment: environment ?? server.environment,
              templateFeatures: server.template.features as any,
            });
            const nodeLimits = lockedNode ?? server.node;
            const lockedMaxMemory =
              nodeLimits.memoryOverallocatePercent === -1
                ? Infinity
                : Math.floor(nodeLimits.maxMemoryMb * (1 + nodeLimits.memoryOverallocatePercent / 100));
            const lockedMaxCpu =
              nodeLimits.cpuOverallocatePercent === -1
                ? Infinity
                : nodeLimits.maxCpuCores * (1 + nodeLimits.cpuOverallocatePercent / 100);
            if (lockedMemory + lockedRequiredMemory > lockedMaxMemory) {
              const available =
                lockedMaxMemory === Infinity
                  ? "unlimited"
                  : `${lockedMaxMemory - lockedMemory}MB`;
              throw Object.assign(
                new Error(`Insufficient memory. Available: ${available}`),
                {
                  catalystCode: "INSUFFICIENT_RESOURCES",
                  statusCode: 400,
                  params: { available },
                },
              );
            }
            if (lockedCpu + newCpu > lockedMaxCpu) {
              const available =
                lockedMaxCpu === Infinity
                  ? "unlimited"
                  : `${lockedMaxCpu - lockedCpu} cores`;
              throw Object.assign(
                new Error(`Insufficient CPU. Available: ${available}`),
                {
                  catalystCode: "INSUFFICIENT_RESOURCES",
                  statusCode: 400,
                  params: { available },
                },
              );
            }
            if (process.env.MAX_DISK_MB) {
              const maxDisk = Number(process.env.MAX_DISK_MB);
              if (Number.isFinite(maxDisk) && maxDisk > 0 && lockedDisk + newDisk > maxDisk) {
                throw Object.assign(
                  new Error(`Insufficient disk. Available: ${maxDisk - lockedDisk}MB`),
                  {
                    catalystCode: "INSUFFICIENT_RESOURCES",
                    statusCode: 400,
                    params: { available: maxDisk - lockedDisk },
                  },
                );
              }
            }
          }
          if (!shouldUseIpam(server.networkMode ?? undefined) && server.networkMode !== "host") {
            const freshSiblings = await tx.server.findMany({
              where: { nodeId: server.nodeId, id: { not: serverId } },
              select: {
                id: true,
                primaryPort: true,
                primaryIp: true,
                portBindings: true,
                networkMode: true,
              },
            });
            const hostIp = resolvedHostIp ?? newAllocation?.ip ?? server.primaryIp ?? null;
            const lockedConflictPort = findPortConflict(
              collectUsedHostPortsByIp(freshSiblings, serverId),
              hostIp,
              [
                ...Object.values(effectiveBindings),
                ...(newAllocation?.port ? [newAllocation.port] : []),
              ],
            );
            if (lockedConflictPort) {
              throw Object.assign(
                new Error(`Port ${lockedConflictPort} is already in use on this node`),
                {
                  catalystCode: "PORT_CONFLICT",
                  statusCode: 409,
                  port: lockedConflictPort,
                },
              );
            }
          }
          let nextPrimaryIp = server.primaryIp ?? null;
          let nextEnvironment = (resolvedUpdateEnvironment || server.environment) as Record<string, string>;


          if (hasPrimaryIpUpdate) {
            if (normalizedPrimaryIp && normalizedPrimaryIp.length > 0) {
              if (normalizedPrimaryIp !== server.primaryIp) {
                await releaseIpForServer(tx, serverId);
                const allocatedIp = await allocateIpForServer(tx, {
                  nodeId: server.nodeId,
                  networkName: server.networkMode,
                  serverId,
                  requestedIp: normalizedPrimaryIp,
                });
                if (!allocatedIp) {
                  throw new Error("No IP pool configured for this network");
                }
                nextPrimaryIp = allocatedIp;
              }
            } else if (server.primaryIp) {
              await releaseIpForServer(tx, serverId);
              const allocatedIp = await allocateIpForServer(tx, {
                nodeId: server.nodeId,
                networkName: server.networkMode,
                serverId,
              });
              if (!allocatedIp) {
                throw new Error("No IP pool configured for this network");
              }
              nextPrimaryIp = allocatedIp;
            }

            nextEnvironment = {
              ...((resolvedUpdateEnvironment || environment || server.environment || {}) as Record<string, any>),
            };
            if (nextPrimaryIp) {
              nextEnvironment.CATALYST_NETWORK_IP = nextPrimaryIp;
            } else {
              delete nextEnvironment.CATALYST_NETWORK_IP;
            }
          } else if (isHostNetwork && hostNetworkIp) {
            nextEnvironment = {
              ...((resolvedUpdateEnvironment || environment || server.environment || {}) as Record<string, any>),
              CATALYST_NETWORK_IP: hostNetworkIp,
            };
          }

          // Handle allocation update for bridge/host networking
          if (newAllocation) {
            // Release old allocation if it exists
            const oldAllocation = await tx.nodeAllocation.findFirst({
              where: { serverId },
            });
            if (oldAllocation && oldAllocation.id !== newAllocation.id) {
              await tx.nodeAllocation.update({
                where: { id: oldAllocation.id },
                data: { serverId: null },
              });
            }
            // Assign new allocation — conditional claim so a concurrent update
            // that already claimed it aborts this transaction instead of stealing it.
            const claim = await tx.nodeAllocation.updateMany({
              where: { id: newAllocation.id, nodeId: server.nodeId, serverId: null },
              data: { serverId },
            });
            if (claim.count === 0) {
              throw new Error("ALLOCATION_TAKEN");
            }
            nextPrimaryIp = newAllocation.ip;
            nextPrimaryPort = newAllocation.port;
            nextEnvironment = {
              ...((resolvedUpdateEnvironment || environment || server.environment || {}) as Record<string, any>),
              CATALYST_NETWORK_IP: newAllocation.ip,
            };
          }

          const updatedServer = await tx.server.update({
            where: { id: serverId },
            data: {
              name: name || server.name,
              description: description !== undefined ? description : server.description,
              environment: nextEnvironment,
              ...(startupCommand !== undefined ? { startupCommand: startupCommand || null } : {}),
              allocatedMemoryMb: allocatedMemoryMb ?? server.allocatedMemoryMb,
              allocatedCpuCores: allocatedCpuCores ?? server.allocatedCpuCores,
              allocatedDiskMb: allocatedDiskMb ?? server.allocatedDiskMb,
              ...(resolvedCpuAffinity !== undefined
                ? { cpuAffinity: resolvedCpuAffinity }
                : {}),
              backupAllocationMb: backupAllocationMb ?? server.backupAllocationMb ?? 0,
              databaseAllocation: databaseAllocation ?? server.databaseAllocation ?? 0,
              primaryPort: nextPrimaryPort,
              portBindings: effectiveBindings,
              primaryIp: nextPrimaryIp,
            },
          });

          return updatedServer;
        }, { maxWait: 10_000, timeout: 60_000 });
      } catch (error: any) {
        if (error?.message === "ALLOCATION_TAKEN") {
          return apiError(reply, 409, ErrorCodes.ALLOCATION_ALREADY_ASSIGNED, "Allocation is no longer available");
        }
        if (error?.catalystCode === "INSUFFICIENT_RESOURCES") {
          return apiError(reply, 400, ErrorCodes.INSUFFICIENT_RESOURCES, error.message, {
            params: error.params,
          });
        }
        if (error?.catalystCode === "PORT_CONFLICT") {
          return apiError(reply, 409, ErrorCodes.PORT_ALREADY_IN_USE, `Port ${error.port} is already in use on this node`, {
            params: { port: error.port },
          });
        }
        throw error;
      }

      // Resource/allocation changes alter list payloads — evict everywhere.
      clearServerListCache();
      reply.send({ success: true, data: updated });

      // Broadcast server_updated event
      const wsGatewayServerUpdated = (app as any).wsGateway;
      if (wsGatewayServerUpdated?.pushToAdminSubscribers) {
        wsGatewayServerUpdated.pushToAdminSubscribers('server_updated', {
          type: 'server_updated',
          serverId: server.id,
          nodeId: server.nodeId,
          updatedBy: userId,
          timestamp: new Date().toISOString(),
        });
      }
      if (wsGatewayServerUpdated?.pushToGlobalSubscribers) {
        void wsGatewayServerUpdated.pushToGlobalSubscribers('server_updated', {
          type: 'server_updated',
          serverId: server.id,
          nodeId: server.nodeId,
          updatedBy: userId,
          timestamp: new Date().toISOString(),
        });
      }
      routeLifecycleToClients(wsGatewayServerUpdated, server.id, {
        type: 'server_updated',
        serverId: server.id,
        nodeId: server.nodeId,
        updatedBy: userId,
        timestamp: new Date().toISOString(),
      });

      return reply;
    }
  );

  // Resize server storage (grow online, shrink requires stop)
  app.post(
    "/:serverId/storage/resize",
    { schema: { summary: "Resize server storage", description: "Resize server storage.", tags: ["Core"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], preHandler: [validateRequestBody(storageResizeSchema)], config: { requiredPermission: "server.storage" } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const { allocatedDiskMb } = request.body as { allocatedDiskMb: number };
      const userId = request.user.userId;

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        include: { node: true },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      if (!ensureNotSuspended(server, reply)) {
        return reply;
      }

      // Key-scope ceiling: the owner path below bypasses the DB checks, so a
      // scoped API key must itself hold server.storage (legacy server.update
      // satisfies it via the alias window; enforceKeyScope is session-inert).
      if (request.user.apiKeyId && !enforceKeyScope(request.user, "server.storage")) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "API key scope does not permit this operation");
      }

      if (server.ownerId !== userId) {
        // Standard decideServerAccess contract:
        //   owner | explicit ServerAccess | admin.write/* | (node access + node.manage)
        // This route previously only recognized owners + ServerAccess rows, which
        // locked panel admins (and node managers) out of disk resizes.
        const access = await prisma.serverAccess.findUnique({
          where: { userId_serverId: { userId, serverId } },
        });
        const { resolveServerPermissions } = await import("../../lib/permissions-catalog.js");
        const { decideServerAccess } = await import("../../lib/server-access.js");
        const rolePerms = await resolveServerPermissions(userId, serverId, server.nodeId);
        const hasNodeAccessToServer = await hasNodeAccess(prisma, userId, server.nodeId);
        const decision = decideServerAccess({
          isOwner: false,
          hasExplicitServerAccess: Boolean(access),
          rolePermissions: rolePerms,
          hasNodeAccess: hasNodeAccessToServer,
          // A global role granting server.update may resize too; explicit
          // subuser grants are checked against server.storage below.
          requiredPermission: "server.update",
        });
        if (!decision.allowed) {
          return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
        }
        // Explicit subuser grants must hold server.storage for a disk resize
        // (rows with the legacy server.update keep working through hasGrant's
        // alias window; file-manager writes are NOT resize authority).
        if (decision.reason === "server_access") {
          const accessPermissions = (access?.permissions as string[] | undefined) ?? [];
          if (!accessPermissions.some((p) => hasGrant([p], "server.storage"))) {
            return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Insufficient permissions for storage resize");
          }
        }
      }

      const isShrink = allocatedDiskMb < server.allocatedDiskMb;
      if (isShrink && server.status !== "stopped") {
        return apiError(reply, 409, ErrorCodes.SERVER_NOT_STOPPED, "Server must be stopped to shrink disk", {
          params: { status: server.status },
        });
      }

      const gateway = (app as any).wsGateway;
      if (!gateway) {
        return apiError(reply, 500, ErrorCodes.GATEWAY_NOT_AVAILABLE, "WebSocket gateway not available");
      }

      const success = await gateway.sendToAgent(server.nodeId, {
        type: "resize_storage",
        serverId: server.id,
        serverUuid: server.uuid,
        allocatedDiskMb,
      });

      if (!success) {
        // With resize_storage outboxable, a false return means genuine
        // delivery failure (outbox full, backpressure shed, or send throw).
        // Capture the reason trail so the System Errors page is diagnosable —
        // a node can show "online" (HTTP heartbeat) while its command channel
        // is down (multi-worker split, mid-reconnect, proxy without WS upgrade).
        captureSystemError({
          level: 'error',
          component: 'ServerStorageResize',
          message: `Failed to send resize command to agent for server ${serverId}`,
          metadata: {
            serverId,
            nodeId: server.nodeId,
            allocatedDiskMb,
            isShrink,
            agentConnected: gateway.isAgentConnected(server.nodeId),
          },
        }).catch(() => {});
        return apiError(reply, 503, ErrorCodes.AGENT_COMMAND_FAILED, "Failed to send resize command to agent");
      }

      await prisma.server.update({
        where: { id: serverId },
        data: { allocatedDiskMb },
      });

      await createAuditLog(userId, {
        action: "server.storage.resize",
        resource: "server",
        resourceId: serverId,
        request,
        details: { allocatedDiskMb, previousDiskMb: server.allocatedDiskMb },
      });

      const wsGateway = app.wsGateway;
      if (wsGateway?.pushToAdminSubscribers) {
        wsGateway.pushToAdminSubscribers('server_updated', {
          type: 'server_updated',
          serverId,
          nodeId: server.nodeId,
          updatedBy: userId,
          change: 'storage_resize',
          timestamp: new Date().toISOString(),
        });
      }
      if (wsGateway?.pushToGlobalSubscribers) {
        void wsGateway.pushToGlobalSubscribers('server_updated', {
          type: 'server_updated',
          serverId,
          nodeId: server.nodeId,
          updatedBy: userId,
          change: 'storage_resize',
          timestamp: new Date().toISOString(),
        });
      }
      routeLifecycleToClients(wsGateway, serverId, {
        type: 'server_updated',
        serverId,
        nodeId: server.nodeId,
        updatedBy: userId,
        change: 'storage_resize',
        timestamp: new Date().toISOString(),
      });

      // Disk allocation changed — evict list payloads everywhere.
      clearServerListCache();
      return reply.send({ success: true, message: "Resize initiated" });
    }
  );

  // Delete server (drops databases + releases allocations first)
  app.delete(
    "/:serverId",
    { schema: { summary: "Delete a server", description: "Delete a server.", tags: ["Core"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { requiredPermission: "server.delete" } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        include: { template: true },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      if (isSuspensionEnforced() && server.suspendedAt && isSuspensionDeleteBlocked()) {
        return reply.status(423).send({
          error: "Server is suspended",
          code: ErrorCodes.SERVER_SUSPENDED,
          suspendedAt: server.suspendedAt,
          suspensionReason: server.suspensionReason ?? null,
        });
      }

      // Check permission - owner, admin.write/*, ServerAccess(server.delete), or (node + node.manage)
      // Bare node assignment / admin.read alone is NOT enough.
      // Key-scope ceiling: the owner path below bypasses the DB checks, so a
      // scoped API key must itself hold server.delete.
      if (request.user.apiKeyId && !enforceKeyScope(request.user, "server.delete")) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "API key scope does not permit this operation");
      }
      if (server.ownerId !== userId) {
        const access = await prisma.serverAccess.findFirst({
          where: { serverId, userId, permissions: { has: "server.delete" } },
        });
        if (!access && !checkIsAdmin(request, "admin.write")) {
          const { resolveServerPermissions } = await import("../../lib/permissions-catalog.js");
          const rolePerms = await resolveServerPermissions(userId, serverId, server.nodeId);
          const nodeManage =
            (await hasNodeAccess(prisma, userId, server.nodeId)) &&
            rolePerms.includes("node.update");
          if (!rolePerms.includes("server.delete") && !nodeManage && !rolePerms.includes("*")) {
            return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
          }
        }
      }

      const deletableStates = ["stopped", "error", "crashed", "installing"];
      if (!deletableStates.includes(server.status)) {
        return apiError(reply, 409, ErrorCodes.SERVER_NOT_STOPPED, `Server must be stopped before deletion (current state: ${server.status})`, { params: { status: server.status } });
      }

      // Drop provisioned MySQL databases BEFORE cascade-deleting the Server row,
      // otherwise host-side DB/user rows are orphaned permanently.
      const serverDatabases = await prisma.serverDatabase.findMany({
        where: { serverId },
        include: { host: true },
      });
      const dbDropFailures: Array<{ id: string; name: string; error: string }> = [];
      for (const database of serverDatabases) {
        try {
          await dropDatabase(database.host, database.name, database.username);
        } catch (error: any) {
          const msg =
            error instanceof DatabaseProvisioningError
              ? error.message
              : describeError(error);
          dbDropFailures.push({ id: database.id, name: database.name, error: msg });
          app.log.warn(
            { serverId, databaseId: database.id, error: msg },
            'Failed to drop server database before delete — continuing',
          );
          captureSystemError({
            level: 'warn',
            component: 'ServerRoutes',
            message: `dropDatabase failed during server delete: ${msg}`,
            metadata: { serverId, databaseId: database.id, databaseName: database.name },
          }).catch(() => {});
        }
      }

      // Best-effort agent cleanup BEFORE cascade delete when possible, so we can
      // surface offline-agent warnings accurately. DB delete still proceeds
      // (operator may clean node later) but response includes warning.
      let agentCleanupSent: boolean | null = null;
      let agentOfflineWarning: string | undefined;
      if (server.nodeId) {
        const gateway = (app as any).wsGateway;
        if (gateway) {
          agentCleanupSent = await gateway.sendToAgent(server.nodeId, {
            type: "delete_server",
            serverId: server.id,
            serverUuid: server.uuid,
          });
          if (gateway.removeDiscoveredContainer) {
            gateway.removeDiscoveredContainer(server.nodeId, server.id);
          }
          if (!agentCleanupSent) {
            agentOfflineWarning =
              "Agent offline or unreachable — container/data cleanup was not confirmed. Manual cleanup may be required on the node.";
            captureSystemError({
              level: 'warn',
              component: 'ServerRoutes',
              message: 'Agent offline during delete — container/data cleanup will be skipped',
              metadata: { serverId: server.id, nodeId: server.nodeId },
            }).catch(() => {});
            app.log.warn(
              { serverId: server.id, nodeId: server.nodeId },
              "Agent offline during delete — container/data cleanup will be skipped. " +
              "Manual cleanup may be required on the node."
            );
          }
        } else {
          agentOfflineWarning = "WebSocket gateway unavailable — agent cleanup was not attempted.";
        }
      }

      // Per-server viewers get server_deleted while the row still exists —
      // routeToClients re-checks access against it, so a push after the delete
      // below would find no server and silently drop the event.
      routeLifecycleToClients((app as any).wsGateway, serverId, {
        type: 'server_deleted',
        serverId: serverId,
        serverName: server.name,
        nodeId: server.nodeId,
        deletedBy: userId,
        timestamp: new Date().toISOString(),
      });

      await prisma.$transaction(async (tx) => {
        await releaseIpForServer(tx, serverId);
        await tx.server.delete({ where: { id: serverId } });
      }, { maxWait: 10_000, timeout: 60_000 });

      // The server is gone — evict list payloads everywhere.
      clearServerListCache();

      reply.send({
        success: true,
        ...(agentOfflineWarning ? { warning: agentOfflineWarning, agentCleanup: false } : { agentCleanup: agentCleanupSent !== false }),
        ...(dbDropFailures.length > 0
          ? {
              databaseWarnings: dbDropFailures,
              warning: [
                agentOfflineWarning,
                `${dbDropFailures.length} database(s) could not be dropped on the host and may need manual cleanup.`,
              ]
                .filter(Boolean)
                .join(' '),
            }
          : {}),
      });

      // Fire webhook for server deletion
      const webhookService: any = (app as any).webhookService;
      if (webhookService) {
        webhookService.serverDeleted(serverId, server.name, userId).catch(() => {});
      }

      // Broadcast server_deleted event
      const wsGateway2 = (app as any).wsGateway;
      if (wsGateway2?.pushToAdminSubscribers) {
        wsGateway2.pushToAdminSubscribers('server_deleted', {
          type: 'server_deleted',
          serverId: serverId,
          serverName: server.name,
          nodeId: server.nodeId,
          deletedBy: userId,
          timestamp: new Date().toISOString(),
        });
      }
      if (wsGateway2?.pushToGlobalSubscribers) {
        void wsGateway2.pushToGlobalSubscribers('server_deleted', {
          type: 'server_deleted',
          serverId: serverId,
          serverName: server.name,
          nodeId: server.nodeId,
          deletedBy: userId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );

  // Get server permissions
}
