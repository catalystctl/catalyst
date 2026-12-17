import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import { prisma } from "../../db.js";
import { hasGrant } from "../../lib/permissions.js";
import { canAccessServer, checkIsAdmin, collectUsedHostPortsByIp, enforceKeyScope, ensureNotSuspended, findPortConflict, parsePortValue, parseStoredPortBindings, shouldUseIpam, validateRequestBody } from './_helpers.js';
import { apiError } from "../../lib/http-error.js";
import { lockNodeAllocation } from "../../lib/db-lock.js";
import { ErrorCodes } from "../../shared-types.js";

/** Statuses that allow allocation changes. Stopped servers can always change allocations;
 *  running servers support hot-add / hot-remove (the agent will sync firewall rules). */
const ALLOCATION_ALLOWED_STATUSES = new Set(["stopped", "running", "crashed", "error"]);

const allocationSchema = z
  .object({
    /** Preferred: claim a free NodeAllocation on the server's node. */
    allocationId: z.string().min(1).optional(),
    containerPort: z.number().int().min(1).max(65535).optional(),
    /** Legacy free-form host port (bridge/IPAM or when no NodeAllocation pool is used). */
    hostPort: z.number().int().min(1).max(65535).optional(),
  })
  .superRefine((value, ctx) => {
    if (
      !value.allocationId &&
      (value.containerPort === undefined || value.hostPort === undefined)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide allocationId, or both containerPort and hostPort",
      });
    }
  });

export async function serverNetworkRoutes(app: FastifyInstance) {
  app.get(
    "/:serverId/allocations",
    { schema: { summary: "Manage allocations", description: "Manage allocations.", tags: ["Network"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        include: {
          node: true,
          access: true,
        },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      if (!ensureNotSuspended(server, reply)) {
        return reply;
      }

      // decideServerAccess contract (owner | ServerAccess | node+node.update | admin.write/*)
      if (!(await canAccessServer(userId, {
        id: serverId,
        ownerId: server.ownerId,
        nodeId: server.nodeId,
      }, request.user, "server.read"))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
      }

      const bindings = parseStoredPortBindings(server.portBindings);

      const nodeAllocations = await prisma.nodeAllocation.findMany({
        where: { serverId },
        select: { id: true, ip: true, port: true, alias: true },
      });
      const nodeAllocByHostPort = new Map(
        nodeAllocations.map((alloc) => [alloc.port, alloc] as const),
      );

      const allocations = Object.entries(bindings)
        .map(([containerPort, hostPort]) => {
          const nodeAlloc = nodeAllocByHostPort.get(hostPort);
          return {
            containerPort: Number(containerPort),
            hostPort,
            isPrimary: Number(containerPort) === server.primaryPort,
            allocationId: nodeAlloc?.id ?? null,
            ip: nodeAlloc?.ip ?? server.primaryIp ?? null,
            alias: nodeAlloc?.alias ?? null,
          };
        })
        .sort((a, b) => a.containerPort - b.containerPort);

      if (!allocations.length && server.primaryPort) {
        const nodeAlloc = nodeAllocByHostPort.get(server.primaryPort);
        allocations.push({
          containerPort: server.primaryPort,
          hostPort: server.primaryPort,
          isPrimary: true,
          allocationId: nodeAlloc?.id ?? null,
          ip: nodeAlloc?.ip ?? server.primaryIp ?? null,
          alias: nodeAlloc?.alias ?? null,
        });
      }

      return reply.send({ success: true, data: allocations });
    }
  );

  // Add allocation (hot-add supported for running servers)
  app.post(
    "/:serverId/allocations",
    // No onRequest RBAC gate here: the write-path contract (owner | ServerAccess
    // server.network | role server.network | node access + node.server_manage |
    // admin.write/*) is enforced in-handler below, same as DELETE and /primary.
    // API keys additionally act within their own scope.
    { onRequest: [app.authenticate], preHandler: [validateRequestBody(allocationSchema)], schema: { summary: "Add a server allocation", description: "Add a network allocation to a server.", tags: ["Network"], params: { type: "object", required: ["serverId"], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const body = request.body as z.infer<typeof allocationSchema>;
      const userId = request.user.userId;

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        include: { access: true, node: true },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      if (!ensureNotSuspended(server, reply)) {
        return reply;
      }

      // API keys act within their own scope; server.network is the allocation
      // capability (legacy server.update stays valid via hasGrant aliases).
      if (!enforceKeyScope(request.user, "server.network")) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
      }

      // Write path: owner | ServerAccess(server.network) | role server.network |
      // node manager (node.server_manage, legacy node.update) | admin.write/*.
      // Bare node assignment / admin.read alone is NOT enough.
      const hasWriteAccess = server.access.some(
        (access) => access.userId === userId &&
          (access.permissions.some((p) => hasGrant([p], 'server.network')))
      );
      if (server.ownerId !== userId && !hasWriteAccess && !checkIsAdmin(request, "admin.write")) {
        const { resolveServerPermissions } = await import("../../lib/permissions-catalog.js");
        const { hasNodeAccess } = await import("../../lib/permissions.js");
        const rolePerms = await resolveServerPermissions(userId, serverId, server.nodeId);
        const nodeManage =
          (await hasNodeAccess(prisma, userId, server.nodeId)) &&
          (rolePerms.includes("node.server_manage") || rolePerms.includes("node.update"));
        if (!hasGrant(rolePerms, "server.network") && !nodeManage) {
          return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
        }
      }

      // Allow allocation changes on stopped, running, crashed, and error servers (hot-add)
      if (!ALLOCATION_ALLOWED_STATUSES.has(server.status)) {
        return apiError(reply, 409, ErrorCodes.SERVER_STATE_TRANSITION_INVALID, `Server must be in one of these statuses to update allocations: ${[...ALLOCATION_ALLOWED_STATUSES].join(', ')}`, { params: { statuses: [...ALLOCATION_ALLOWED_STATUSES].join(', ') } });
      }

      let claimedAllocationId: string | null = null;
      let claimedAllocationIp: string | null = null;
      let claimedAllocationAlias: string | null = null;
      let parsedContainerPort: number | null = null;
      let parsedHostPort: number | null = null;

      if (body.allocationId) {
        const allocation = await prisma.nodeAllocation.findUnique({
          where: { id: body.allocationId },
        });
        if (!allocation || allocation.nodeId !== server.nodeId) {
          return apiError(reply, 404, ErrorCodes.ALLOCATION_NOT_FOUND, "Allocation not found");
        }
        if (allocation.serverId && allocation.serverId !== serverId) {
          return apiError(reply, 409, ErrorCodes.ALLOCATION_ALREADY_ASSIGNED, "Allocation is already assigned to another server");
        }
        claimedAllocationId = allocation.id;
        claimedAllocationIp = allocation.ip;
        claimedAllocationAlias = allocation.alias ?? null;
        parsedHostPort = allocation.port;
        // Default container port to the host allocation port unless explicitly overridden.
        parsedContainerPort = parsePortValue(body.containerPort) ?? allocation.port;
      } else {
        parsedContainerPort = parsePortValue(body.containerPort);
        parsedHostPort = parsePortValue(body.hostPort);
      }

      if (!parsedContainerPort || !parsedHostPort) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Invalid port value");
      }
      const containerPort = parsedContainerPort;
      const hostPort = parsedHostPort;

      const bindings = parseStoredPortBindings(server.portBindings);
      if (bindings[parsedContainerPort]) {
        return apiError(reply, 409, ErrorCodes.PORT_ALREADY_IN_USE, "Allocation already exists for container port", {
          params: { port: parsedContainerPort },
        });
      }

      const usedHostPorts = new Set(Object.values(bindings));
      if (!bindings[server.primaryPort]) {
        const primaryHostPort = parsePortValue(server.primaryPort ?? undefined);
        if (primaryHostPort) {
          usedHostPorts.add(primaryHostPort);
        }
      }
      const isPrimaryBinding =
        parsedContainerPort === server.primaryPort && parsedHostPort === server.primaryPort;
      if (!isPrimaryBinding && usedHostPorts.has(parsedHostPort)) {
        return apiError(reply, 409, ErrorCodes.PORT_ALREADY_IN_USE, "Host port already assigned to allocation", {
          params: { port: parsedHostPort },
        });
      }

      // When claiming a NodeAllocation, host-port ownership is already tracked there.
      // Typed host ports (bridge or host mode, non-IPAM) still need a conflict
      // check against sibling servers: host mode shares the node's port space.
      if (
        !claimedAllocationId &&
        !shouldUseIpam(server.networkMode ?? undefined)
      ) {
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
        const hostIp = server.primaryIp ?? null;
        const conflictPort = findPortConflict(usedPorts, hostIp, [parsedHostPort]);
        if (conflictPort) {
          return apiError(reply, 400, ErrorCodes.PORT_ALREADY_IN_USE, `Port ${parsedHostPort} is already in use on this node`, { params: { port: parsedHostPort } });
        }
      }

      // Wrap port-binding read-modify-write in a transaction to prevent lost updates
      let updated;
      try {
        updated = await prisma.$transaction(async (tx) => {
          await lockNodeAllocation(tx, server.nodeId);
          const fresh = await tx.server.findUnique({
            where: { id: serverId },
            select: { portBindings: true, primaryPort: true },
          });
          if (!fresh) throw new Error("Server not found");
          const txBindings = parseStoredPortBindings(fresh.portBindings);
          // Re-check inside transaction — concurrent request may have added this port
          if (txBindings[containerPort]) {
            throw new Error("Allocation already exists for container port");
          }
          if (Object.values(txBindings).includes(hostPort)) {
            const isSamePrimary =
              parsedContainerPort === fresh.primaryPort &&
              parsedHostPort === fresh.primaryPort;
            if (!isSamePrimary) {
              throw new Error("Host port already assigned to allocation");
            }
          }

          if (claimedAllocationId) {
            const claim = await tx.nodeAllocation.updateMany({
              where: {
                id: claimedAllocationId,
                nodeId: server.nodeId,
                OR: [{ serverId: null }, { serverId }],
              },
              data: { serverId },
            });
            if (claim.count === 0) {
              throw new Error("Allocation is already assigned to another server");
            }
          } else if (!shouldUseIpam(server.networkMode ?? undefined)) {
            // Typed host port: reserve a matching NodeAllocation row if one
            // exists, so the allocation list stops offering it elsewhere.
            const ipFilter = server.primaryIp ? { ip: { in: [server.primaryIp, "0.0.0.0"] } } : {};
            const taken = await tx.nodeAllocation.findFirst({
              where: { nodeId: server.nodeId, port: hostPort, serverId: { notIn: [serverId] }, NOT: { serverId: null }, ...ipFilter },
              select: { id: true },
            });
            if (taken) {
              throw new Error("Allocation is already assigned to another server");
            }
            await tx.nodeAllocation.updateMany({
              where: { nodeId: server.nodeId, port: hostPort, serverId: null, ...ipFilter },
              data: { serverId },
            });
          }

          txBindings[containerPort] = hostPort;
          return tx.server.update({
            where: { id: serverId },
            data: { portBindings: txBindings },
          });
        }, { maxWait: 10_000, timeout: 60_000 });
      } catch (err) {
        const msg = (err as Error)?.message || "";
        if (
          msg === "Allocation already exists for container port" ||
          msg === "Host port already assigned to allocation" ||
          msg === "Allocation is already assigned to another server"
        ) {
          return apiError(reply, 409, ErrorCodes.ALLOCATION_CONFLICT, msg);
        }
        throw err;
      }

      const wsGateway = app.wsGateway;

      // If server is running, notify the agent to open the firewall port
      if (server.status === "running" && wsGateway?.sendToAgent) {
        const containerIp = claimedAllocationIp ?? server.primaryIp ?? "";
        wsGateway.sendToAgent(server.nodeId, {
          type: "allocation_added",
          serverId,
          serverUuid: server.uuid,
          containerPort: parsedContainerPort,
          hostPort: parsedHostPort,
          containerIp,
          networkMode: server.networkMode ?? "bridge",
          protocol: "tcp",
        }).catch(() => {
          // Best-effort — agent may be temporarily disconnected; reconciliation will catch up.
        });
      }

      // 3-scope broadcast: admin + global + per-server stream.
      const allocationAddedEvent = {
        type: 'server_updated',
        serverId,
        nodeId: server.nodeId,
        updatedBy: userId,
        change: 'allocation_added',
        timestamp: new Date().toISOString(),
      };
      if (wsGateway?.pushToAdminSubscribers) {
        wsGateway.pushToAdminSubscribers('server_updated', allocationAddedEvent);
      }
      if (wsGateway?.pushToGlobalSubscribers) {
        void wsGateway.pushToGlobalSubscribers('server_updated', allocationAddedEvent);
      }
      if (wsGateway?.routeToClients) {
        void wsGateway.routeToClients(serverId, allocationAddedEvent).catch(() => {});
      }

      return reply.send({
        success: true,
        data: {
          containerPort: parsedContainerPort,
          hostPort: parsedHostPort,
          isPrimary: parsedContainerPort === updated.primaryPort,
          allocationId: claimedAllocationId,
          ip: claimedAllocationIp ?? server.primaryIp ?? null,
          alias: claimedAllocationAlias,
        },
      });
    }
  );

  // Remove allocation (hot-remove supported for running servers)
  app.delete(
    "/:serverId/allocations/:containerPort",
    { schema: { summary: "Manage allocations", description: "Manage allocations.", tags: ["Network"], params: { type: "object", required: ['serverId', 'containerPort'], properties: { serverId: { type: "string" }, containerPort: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId, containerPort } = request.params as {
        serverId: string;
        containerPort: string;
      };
      const userId = request.user.userId;

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        include: { access: true, node: true },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      if (!ensureNotSuspended(server, reply)) {
        return reply;
      }

      // API keys act within their own scope; server.network is the allocation
      // capability (legacy server.update stays valid via hasGrant aliases).
      if (!enforceKeyScope(request.user, "server.network")) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
      }

      const hasWriteAccess = server.access.some(
        (access) => access.userId === userId &&
          (access.permissions.some((p) => hasGrant([p], 'server.network')))
      );
      if (server.ownerId !== userId && !hasWriteAccess && !checkIsAdmin(request, "admin.write")) {
        const { resolveServerPermissions } = await import("../../lib/permissions-catalog.js");
        const { hasNodeAccess } = await import("../../lib/permissions.js");
        const rolePerms = await resolveServerPermissions(userId, serverId, server.nodeId);
        const nodeManage =
          (await hasNodeAccess(prisma, userId, server.nodeId)) &&
          (rolePerms.includes("node.server_manage") || rolePerms.includes("node.update"));
        if (!hasGrant(rolePerms, "server.network") && !nodeManage) {
          return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
        }
      }

      // Allow allocation removal on stopped, running, crashed, and error servers (hot-remove)
      if (!ALLOCATION_ALLOWED_STATUSES.has(server.status)) {
        return apiError(reply, 409, ErrorCodes.SERVER_STATE_TRANSITION_INVALID, `Server must be in one of these statuses to update allocations: ${[...ALLOCATION_ALLOWED_STATUSES].join(', ')}`, { params: { statuses: [...ALLOCATION_ALLOWED_STATUSES].join(', ') } });
      }

      const parsedContainerPort = parsePortValue(containerPort);
      if (!parsedContainerPort) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Invalid port value");
      }

      // Primary allocation cannot be removed regardless of server status (AC-4)
      if (parsedContainerPort === server.primaryPort) {
        return apiError(reply, 400, ErrorCodes.ALLOCATION_PRIMARY_IMMUTABLE, "Cannot remove primary allocation");
      }

      // Port bindings are a JSON map: read-modify-write must happen inside the
      // transaction under the node allocation lock, otherwise a concurrent
      // add/remove overwrites the other's allocation (lost update).
      let removedHostPort = 0;
      let bindings: Record<number, number> = {};
      try {
        await prisma.$transaction(async (tx) => {
          await lockNodeAllocation(tx, server.nodeId);
          const fresh = await tx.server.findUnique({
            where: { id: serverId },
            select: { portBindings: true, primaryPort: true },
          });
          if (!fresh) throw new Error("Server not found");
          const freshBindings = parseStoredPortBindings(fresh.portBindings);
          if (!freshBindings[parsedContainerPort]) {
            throw Object.assign(new Error("Allocation not found"), {
              catalystCode: "ALLOCATION_NOT_FOUND",
            });
          }
          const port = freshBindings[parsedContainerPort];
          delete freshBindings[parsedContainerPort];
          bindings = freshBindings;
          removedHostPort = port;

          await tx.server.update({
            where: { id: serverId },
            data: { portBindings: freshBindings },
          });

          // Release matching NodeAllocation(s) so the port returns to the free pool.
          // Prefer exact host-port match; fall back to any still-linked row for this host port.
          await tx.nodeAllocation.updateMany({
            where: {
              serverId,
              port,
            },
            data: { serverId: null },
          });
        }, { maxWait: 10_000, timeout: 60_000 });
      } catch (err: any) {
        if (err?.catalystCode === "ALLOCATION_NOT_FOUND") {
          return apiError(reply, 404, ErrorCodes.ALLOCATION_NOT_FOUND, "Allocation not found");
        }
        throw err;
      }

      const wsGateway = app.wsGateway;

      // If server is running, notify the agent to close the firewall port
      if (server.status === "running" && wsGateway?.sendToAgent) {
        const containerIp = server.primaryIp ?? "";
        // Send the remaining port bindings so the agent can re-add surviving rules
        // after removing all rules for this server (remove_server_ports is server-scoped)
        wsGateway.sendToAgent(server.nodeId, {
          type: "allocation_removed",
          serverId,
          serverUuid: server.uuid,
          containerPort: parsedContainerPort,
          hostPort: removedHostPort,
          containerIp,
          networkMode: server.networkMode ?? "bridge",
          protocol: "tcp",
          remainingPortBindings: bindings, // the updated bindings after deletion
        }).catch(() => {
          // Best-effort — agent may be temporarily disconnected; reconciliation will catch up.
        });
      }

      // 3-scope broadcast: admin + global + per-server stream.
      const allocationRemovedEvent = {
        type: 'server_updated',
        serverId,
        nodeId: server.nodeId,
        updatedBy: userId,
        change: 'allocation_removed',
        timestamp: new Date().toISOString(),
      };
      if (wsGateway?.pushToAdminSubscribers) {
        wsGateway.pushToAdminSubscribers('server_updated', allocationRemovedEvent);
      }
      if (wsGateway?.pushToGlobalSubscribers) {
        void wsGateway.pushToGlobalSubscribers('server_updated', allocationRemovedEvent);
      }
      if (wsGateway?.routeToClients) {
        void wsGateway.routeToClients(serverId, allocationRemovedEvent).catch(() => {});
      }

      return reply.send({ success: true });
    }
  );

  // Set primary allocation (allowed when running — no firewall change needed, just metadata swap)
  app.post(
    "/:serverId/allocations/primary",
    { schema: { summary: "Set the primary allocation", description: "Set the primary allocation.", tags: ["Network"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const { containerPort } = request.body as { containerPort: number };
      const userId = request.user.userId;

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        include: { access: true },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      if (!ensureNotSuspended(server, reply)) {
        return reply;
      }

      // API keys act within their own scope; server.network is the allocation
      // capability (legacy server.update stays valid via hasGrant aliases).
      if (!enforceKeyScope(request.user, "server.network")) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
      }

      const hasWriteAccess = server.access.some(
        (access) => access.userId === userId &&
          (access.permissions.some((p) => hasGrant([p], 'server.network')))
      );
      if (server.ownerId !== userId && !hasWriteAccess && !checkIsAdmin(request, "admin.write")) {
        const { resolveServerPermissions } = await import("../../lib/permissions-catalog.js");
        const { hasNodeAccess } = await import("../../lib/permissions.js");
        const rolePerms = await resolveServerPermissions(userId, serverId, server.nodeId);
        const nodeManage =
          (await hasNodeAccess(prisma, userId, server.nodeId)) &&
          (rolePerms.includes("node.server_manage") || rolePerms.includes("node.update"));
        if (!hasGrant(rolePerms, "server.network") && !nodeManage) {
          return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
        }
      }

      // Primary allocation change is allowed on stopped, running, crashed, and error servers
      if (!ALLOCATION_ALLOWED_STATUSES.has(server.status)) {
        return apiError(reply, 409, ErrorCodes.SERVER_STATE_TRANSITION_INVALID, `Server must be in one of these statuses to update allocations: ${[...ALLOCATION_ALLOWED_STATUSES].join(', ')}`, { params: { statuses: [...ALLOCATION_ALLOWED_STATUSES].join(', ') } });
      }

      const parsedContainerPort = parsePortValue(containerPort);
      if (!parsedContainerPort) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Invalid port value");
      }

      const bindings = parseStoredPortBindings(server.portBindings);
      if (!bindings[parsedContainerPort]) {
        return apiError(reply, 404, ErrorCodes.ALLOCATION_NOT_FOUND, "Allocation not found");
      }

      // Re-check inside a transaction: a concurrent delete of this binding
      // must not leave primaryPort pointing at a removed port.
      const updated = await prisma.$transaction(async (tx) => {
        await lockNodeAllocation(tx, server.nodeId);
        const fresh = await tx.server.findUnique({ where: { id: serverId }, select: { portBindings: true } });
        if (!fresh || !parseStoredPortBindings(fresh.portBindings)[parsedContainerPort]) return null;
        return tx.server.update({ where: { id: serverId }, data: { primaryPort: parsedContainerPort } });
      });
      if (!updated) {
        return apiError(reply, 404, ErrorCodes.ALLOCATION_NOT_FOUND, "Allocation not found");
      }

      const wsGateway = app.wsGateway;
      // 3-scope broadcast: admin + global + per-server stream.
      const primaryChangedEvent = {
        type: 'server_updated',
        serverId,
        nodeId: server.nodeId,
        updatedBy: userId,
        change: 'primary_allocation_changed',
        timestamp: new Date().toISOString(),
      };
      if (wsGateway?.pushToAdminSubscribers) {
        wsGateway.pushToAdminSubscribers('server_updated', primaryChangedEvent);
      }
      if (wsGateway?.pushToGlobalSubscribers) {
        void wsGateway.pushToGlobalSubscribers('server_updated', primaryChangedEvent);
      }
      if (wsGateway?.routeToClients) {
        void wsGateway.routeToClients(serverId, primaryChangedEvent).catch(() => {});
      }

      return reply.send({
        success: true,
        data: {
          primaryPort: updated.primaryPort,
        },
      });
    }
  );

}
