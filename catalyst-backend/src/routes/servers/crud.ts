import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { prisma } from "../../db.js";
import { Prisma } from "../../generated/prisma/client.js";
import { createAuditLog } from '../../middleware/audit.js';
import { allocateIpForServer, captureSystemError, collectUsedHostPortsByIp, DatabaseProvisioningError, dropDatabase, ensureServerAccessAll, ensureServerAction, findPortConflict, isSuspensionDeleteBlocked, normalizeHostIp, normalizePortBindings, parsePortValue, parseStoredPortBindings, releaseIpForServer, resolveTemplateImage, serialize, serverUpdateSchema, shouldUseIpam, validateRequestBody, withConnectionInfo } from './_helpers.js';
import { describeError } from "../../utils/describe-error.js";
import { requestedCgroupMemoryMb, SERVER_CGROUP_MEMORY_SELECT, sumCgroupMemoryMb } from "../../utils/java-memory.js";
import { buildPaginationMeta } from "../../lib/pagination.js";
import { lockNodeAllocation } from "../../lib/db-lock.js";
import { apiError } from "../../lib/http-error.js";
import { validateCpuAffinityWrite } from "../../lib/cpu-affinity.js";
import { cpuAffinityWriteError } from "../../lib/cpu-affinity-http.js";
import { ErrorCodes } from "../../shared-types.js";
import { storageResizeSchema } from "../../lib/validation.js";
import { findDisallowedServerEnvironmentKeys } from "../../lib/server-environment.js";
import { resolvePrincipal } from "../../lib/rbac/resolver.js";
import { resolveRequestPrincipal } from "../../lib/rbac/request.js";
import { flatPrincipalPermission } from "../../lib/rbac/principal.js";
import { effectiveServerPermissions, filterVisibleServers } from "../../lib/rbac/check.js";
import { clearServerListCache, routeLifecycleToClients, serverListSelect } from './core-shared.js';
import { backupRootField } from "../../lib/backup-local-dir.js";

type LatestServerMetric = {
  serverId: string;
  cpuPercent: number;
  memoryUsageMb: number | null;
  diskUsageMb: number;
};

async function findLatestServerMetrics(serverIds: string[]): Promise<Map<string, LatestServerMetric>> {
  if (serverIds.length === 0) return new Map();
  // The (serverId, timestamp) index supports one latest row per server without
  // sorting the rest of the metric history.
  const metrics = await prisma.$queryRaw<LatestServerMetric[]>`
    SELECT DISTINCT ON ("serverId")
      "serverId", "cpuPercent", "memoryUsageMb", "diskUsageMb"
    FROM "ServerMetrics"
    WHERE "serverId" IN (${Prisma.join(serverIds)})
    ORDER BY "serverId", "timestamp" DESC
  `;
  return new Map(metrics.map((metric) => [metric.serverId, metric]));
}

export async function crudRoutes(app: FastifyInstance) {

  // List user's servers — optimized for max throughput (benchmark hot-path)
  // Supports ?page &limit &withMetrics=1 (default page 1 / limit 50, max 100)
  app.get(
    "/",
    { schema: { summary: "List accessible servers", description: "List accessible servers with page/limit pagination.", tags: ["Core"], querystring: { type: "object", properties: { page: { type: "integer", minimum: 1, maximum: 100000, default: 1 }, limit: { type: "integer", minimum: 1, default: 50, description: "Page size; values above 100 are clamped to 100 (pre-1.96.1 clients send 500)." }, withMetrics: { type: "string" }, metrics: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } }, onRequest: [app.authenticate], config: { requiredPermission: null, keyScopeExemptReason: "target-aware server visibility" } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user.userId;
      const query = request.query as { page?: number; limit?: number; withMetrics?: string; metrics?: string };
      const page = Math.max(1, Math.floor(Number(query.page ?? 1)) || 1);
      const limit = Math.min(100, Math.max(1, Math.floor(Number(query.limit ?? 50)) || 50));
      const offset = (page - 1) * limit;
      const withMetrics = query.withMetrics === "1" || query.metrics === "1" || query.withMetrics === "true";
      const principal = request.user.rbacPrincipal ?? await resolvePrincipal({
        userId,
        apiKeyId: request.user.apiKeyId ?? null,
      });
      const servers = await prisma.server.findMany({
        orderBy: { updatedAt: "desc" },
        select: serverListSelect,
      });
      const visible = filterVisibleServers(principal, servers);
      const pageServers = visible.slice(offset, offset + limit);
      const metricsByServer = withMetrics
        ? await findLatestServerMetrics(pageServers.map((server) => server.id))
        : new Map<string, LatestServerMetric>();
      return reply.send(serialize({
        success: true,
        data: pageServers.map((server) => {
          const metric = metricsByServer.get(server.id);
          return {
            ...withConnectionInfo(server),
            cpuPercent: metric?.cpuPercent ?? null,
            memoryUsageMb: metric?.memoryUsageMb ?? null,
            diskUsageMb: metric?.diskUsageMb ?? null,
            diskTotalMb: server.allocatedDiskMb > 0 ? server.allocatedDiskMb : null,
            effectivePermissions: [...effectiveServerPermissions(principal, server)],
          };
        }),
        pagination: buildPaginationMeta(page, limit, visible.length),
      }));
    }
  );

  // Get server details
  app.get(
    "/:serverId",
    { schema: { summary: "Get server details", description: "Get server details.", tags: ["Core"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { requiredPermission: null, keyScopeExemptReason: "target-aware server detail" } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        omit: { backupS3Config: false, backupSftpConfig: false },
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

      const principal = request.user.rbacPrincipal ?? await resolvePrincipal({
        userId,
        apiKeyId: request.user.apiKeyId ?? null,
      });
      if (!(await ensureServerAction(server, userId, ['server.read'], reply, request.user, { allowSuspended: true }))) {
        return reply;
      }
      const effectivePermissions = [...effectiveServerPermissions(principal, server)];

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
    { onRequest: [app.authenticate], preHandler: [validateRequestBody(serverUpdateSchema)], config: { requiredPermission: null, keyScopeExemptReason: "target-aware per-field-family server update via ensureServerAccessAll" }, schema: { summary: "Update a server", description: "Update server configuration.", tags: ["Core"], params: { type: "object", required: ["serverId"], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;
      const principal = await resolveRequestPrincipal(request);
      const isAdmin = flatPrincipalPermission(principal, "admin.write");

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        omit: { backupS3Config: false, backupSftpConfig: false },
        include: { node: true, template: true },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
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

      if (!(await ensureServerAction(server, userId, ['server.storage'], reply, request.user))) {
        return reply;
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

      if (!(await ensureServerAction(server, userId, ['server.delete'], reply, request.user, {
        allowSuspended: !isSuspensionDeleteBlocked(),
      }))) {
        return reply;
      }

      const deletableStates = ["stopped", "error", "crashed", "installing"];
      if (!deletableStates.includes(server.status)) {
        return apiError(reply, 409, ErrorCodes.SERVER_NOT_STOPPED, `Server must be stopped before deletion (current state: ${server.status})`, { params: { status: server.status } });
      }

      // Drop provisioned MySQL databases BEFORE cascade-deleting the Server row,
      // otherwise host-side DB/user rows are orphaned permanently.
      const serverDatabases = await prisma.serverDatabase.findMany({
        where: { serverId },
        include: { host: { omit: { password: false } } },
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
          // Archives under a custom backup root live outside the server data
          // dir, so delete_server does not remove them and the Backup rows
          // cascade away below. Delete them first; default-root archives keep
          // the previous behaviour.
          const customRootBackups = await prisma.backup.findMany({
            where: { serverId, localRoot: { not: null } },
            select: { agentPath: true, path: true, localRoot: true },
          });
          for (const backup of customRootBackups) {
            const backupPath = backup.agentPath || backup.path;
            if (!backupPath) continue;
            await gateway.sendToAgent(server.nodeId, {
              type: "delete_backup",
              serverId: server.id,
              serverUuid: server.uuid,
              backupPath,
              ...backupRootField(backup.localRoot),
            });
          }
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
