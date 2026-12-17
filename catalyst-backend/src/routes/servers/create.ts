import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { prisma } from "../../db.js";
import { randomUUID } from "crypto";
import { allocateIpForServer, checkIsAdmin, checkPerm, collectUsedHostPortsByIp, findPortConflict, hasNodeAccess, normalizeHostIp, normalizePortBindings, OWNER_SERVER_PERMISSIONS, parsePortValue, resolveTemplateImage, serverCreateSchema, shouldUseIpam, validateRequestBody, validateVariableRule, withConnectionInfo } from './_helpers.js';
import { minimumDiskMbFromHints } from "../../utils/egg-import.js";
import { requestedCgroupMemoryMb, SERVER_CGROUP_MEMORY_SELECT, sumCgroupMemoryMb } from "../../utils/java-memory.js";
import { lockNodeAllocation } from "../../lib/db-lock.js";
import { decideServerAccess } from "../../lib/server-access.js";
import { apiError } from "../../lib/http-error.js";
import { validateCpuAffinityWrite } from "../../lib/cpu-affinity.js";
import { cpuAffinityWriteError } from "../../lib/cpu-affinity-http.js";
import { ErrorCodes } from "../../shared-types.js";
import { findDisallowedServerEnvironmentKeys } from "../../lib/server-environment.js";
import { clearServerListCache, routeLifecycleToClients } from './core-shared.js';

export async function createRoutes(app: FastifyInstance) {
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
            omit: { backupS3Config: false, backupSftpConfig: false },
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

          // Manual ports (no allocation picked): still reserve any free
          // NodeAllocation rows for those host ports, or the allocation list
          // keeps offering them to other servers. Ports without a row are bare.
          if (!shouldUseIpam(desiredNetworkMode)) {
            const manualHostPorts = Object.values(resolvedPortBindings);
            if (manualHostPorts.length > 0) {
              await tx.nodeAllocation.updateMany({
                where: {
                  nodeId,
                  serverId: null,
                  port: { in: manualHostPorts },
                  ...(resolvedHostIp ? { ip: { in: [resolvedHostIp, '0.0.0.0'] } } : {}),
                },
                data: { serverId: created.id },
              });
            }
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
}
