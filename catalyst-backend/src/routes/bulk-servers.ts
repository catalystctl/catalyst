/**
 * Bulk Server Operations Routes
 *
 * Provides bulk suspend, unsuspend, and delete endpoints for billing panel integrations.
 * All operations are performed with proper permission checks and audit logging.
 */

import { prisma } from '../db.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { serialize } from '../utils/serialize.js';
import { canServer, filterVisibleServers, mayHaveServerPermission } from '../lib/rbac/check.js';
import { resolveRequestPrincipal } from '../lib/rbac/request.js';
import { enrichAuditDetails, resolveActorDetails, buildServerAuditDetails, emitAuditLogSse, summarizeDetails } from '../middleware/audit.js';
import { apiError } from "../lib/http-error.js";
import { ErrorCodes } from "../shared-types.js";

interface BulkResult {
  success: string[];
  failed: Array<{ id: string; error: string }>;
}

const BULK_CONCURRENCY = 8;

export async function bulkServerRoutes(app: FastifyInstance) {
  const authenticate = (app as any).authenticate;

  /** Per-server authorization for bulk suspend/unsuspend, including the key. */
  const canSuspendServer = async (
    request: any,
    server: { id: string; ownerId: string; nodeId: string },
  ): Promise<boolean> => {
    const principal = await resolveRequestPrincipal(request);
    return canServer(principal, 'server.suspend', server);
  };

  /**
   * Bulk Suspend Servers
   *
   * POST /api/servers/bulk/suspend
   * Body: { serverIds: string[], reason?: string, stopServer?: boolean }
   */
  app.post(
    '/bulk/suspend',
    { schema: { summary: 'Suspend multiple servers', tags: ['Bulk servers'], body: { type: 'object', required: ['serverIds'], properties: { serverIds: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string' } }, reason: { type: 'string' }, stopServer: { type: 'boolean' } } }, response: { 200: { type: 'object', additionalProperties: true }, 400: { type: 'object', additionalProperties: true }, 403: { type: 'object', additionalProperties: true } } }, onRequest: [authenticate], config: { requiredPermission: 'server.suspend' } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user.userId;
      const { serverIds, reason, stopServer } = request.body as {
        serverIds?: string[];
        reason?: string;
        stopServer?: boolean;
      };

      if (!Array.isArray(serverIds) || serverIds.length === 0) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'serverIds must be a non-empty array');
      }

      if (serverIds.length > 100) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Maximum 100 servers per bulk operation');
      }

      const principal = await resolveRequestPrincipal(request);
      if (!mayHaveServerPermission(principal, 'server.suspend')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin access required for bulk operations');
      }

      const webhookService = (app as any).webhookService as import('../services/webhook-service.js').WebhookService | undefined;
      const scheduler = (app as any).taskScheduler;
      const gateway = (app as any).wsGateway;
      const shouldStop = stopServer !== false;

      const result: BulkResult = { success: [], failed: [] };

      // Fetch all servers in one query
      const servers = await prisma.server.findMany({
        where: { id: { in: serverIds } },
        select: { id: true, name: true, suspendedAt: true, status: true, nodeId: true, uuid: true, ownerId: true, node: { select: { isOnline: true } } },
      });

      const anyAuthorized = servers.length === 0
        ? mayHaveServerPermission(principal, 'server.suspend', false)
        : servers.some((server) => canServer(principal, 'server.suspend', server));
      if (!anyAuthorized) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin access required for bulk operations');
      }

      const serverMap = new Map(servers.map((s) => [s.id, s]));
      const actorDetails = await resolveActorDetails(userId);
      const auditLogs: Array<{ userId: string; action: string; resource: string; resourceId: string; details: any }> = [];

      for (let offset = 0; offset < serverIds.length; offset += BULK_CONCURRENCY) {
        const batch = serverIds.slice(offset, offset + BULK_CONCURRENCY);
        await Promise.all(batch.map(async (serverId) => {
        const server = serverMap.get(serverId);
        if (!server) {
          result.failed.push({ id: serverId, error: 'Server not found' });
          return;
        }

        if (!(await canSuspendServer(request, server))) {
          result.failed.push({ id: serverId, error: 'Forbidden' });
          return;
        }

        if (server.suspendedAt) {
          result.failed.push({ id: serverId, error: 'Already suspended' });
          return;
        }

        try {
          await prisma.server.update({
            where: { id: serverId },
            data: {
              status: 'suspended',
              suspendedAt: new Date(),
              suspendedByUserId: userId,
              suspensionReason: reason?.trim() || null,
            },
          });

          // Stop server if running and stopServer !== false
          if (shouldStop && (server.status === 'running' || server.status === 'starting')) {
            if (gateway && server.node?.isOnline) {
              await gateway.sendToAgent(server.nodeId, {
                type: 'stop_server',
                serverId: server.id,
                serverUuid: server.uuid,
              });
            }
          }

          // Read the affected tasks before updating them, so we only notify the
          // scheduler about tasks changed by this operation.
          const tasks = await prisma.scheduledTask.findMany({
            where: { serverId, enabled: true },
            select: { id: true },
          });
          const disabledBulkTasks = await prisma.scheduledTask.updateMany({
            where: { serverId, enabled: true },
            data: { enabled: false },
          });
          for (const task of tasks) {
            if (scheduler) scheduler.unscheduleTask(task.id);
          }
          if (disabledBulkTasks.count > 0) {
            // One aggregate event — FE invalidates the whole tasks(serverId) key.
            const bulkTaskEvent = {
              type: 'task_updated',
              serverId,
              timestamp: new Date().toISOString(),
            };
            if (gateway?.pushToGlobalSubscribers) {
              gateway.pushToGlobalSubscribers('task_updated', bulkTaskEvent);
            }
            if (gateway?.routeToClients) {
              void gateway.routeToClients(serverId, bulkTaskEvent).catch(() => {});
            }
          }

          auditLogs.push({
            userId,
            action: 'server.bulk_suspend',
            resource: 'server',
            resourceId: serverId,
            details: await enrichAuditDetails({
              userId,
              action: 'server.bulk_suspend',
              resource: 'server',
              resourceId: serverId,
              request,
              actorDetails,
              details: buildServerAuditDetails(server, {
                bulk: true,
                reason: reason?.trim() || undefined,
                stopServer: shouldStop,
                newStatus: 'suspended',
                previousStatus: server.status,
                serverName: server.name,
              }),
            }),
          });

          result.success.push(serverId);
        } catch (err: any) {
          result.failed.push({ id: serverId, error: err.message || 'Unknown error' });
        }
        }));
      }

      const order = new Map(serverIds.map((id, index) => [id, index]));
      result.success.sort((a, b) => (order.get(a) ?? Number.MAX_SAFE_INTEGER) - (order.get(b) ?? Number.MAX_SAFE_INTEGER));
      result.failed.sort((a, b) => (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.id) ?? Number.MAX_SAFE_INTEGER));

      if (auditLogs.length > 0) {
        await prisma.auditLog.createMany({ data: auditLogs });
        emitAuditLogSse(
          auditLogs.map((log) => ({
            action: log.action,
            userId: log.userId,
            resource: log.resource,
            resourceId: log.resourceId,
            detailsSummary: summarizeDetails(log.details),
          })),
        );
      }

      // Fire webhook
      if (webhookService && result.success.length > 0) {
        webhookService.serverBulkSuspended(result.success, reason, userId).catch(() => {});
      }

      // Broadcast server_suspended events for each successfully suspended server
      // on all three scopes: admin, global, and the server's own stream.
      const wsGatewayBulkSuspend = (app as any).wsGateway;
      for (const id of result.success) {
        const event = {
          type: 'server_suspended',
          serverId: id,
          nodeId: serverMap.get(id)?.nodeId,
          bulk: true,
          triggeredBy: userId,
          timestamp: new Date().toISOString(),
        };
        if (wsGatewayBulkSuspend?.pushToAdminSubscribers) {
          wsGatewayBulkSuspend.pushToAdminSubscribers('server_suspended', event);
        }
        if (wsGatewayBulkSuspend?.pushToGlobalSubscribers) {
          wsGatewayBulkSuspend.pushToGlobalSubscribers('server_suspended', event);
        }
        if (wsGatewayBulkSuspend?.routeToClients) {
          void wsGatewayBulkSuspend.routeToClients(id, event).catch(() => {});
        }
      }

      // Explicit JSON content type: this route reflects request-derived ids in
      // its body, and the header pins the response to JSON so no browser can
      // sniff it as HTML (CodeQL js/reflected-xss).
      reply.header('content-type', 'application/json; charset=utf-8');
      return reply.send(serialize({
        success: true,
        data: result,
        summary: {
          total: serverIds.length,
          succeeded: result.success.length,
          failed: result.failed.length,
        },
      }));
    }
  );

  /**
   * Bulk Unsuspend Servers
   *
   * POST /api/servers/bulk/unsuspend
   * Body: { serverIds: string[] }
   */
  app.post(
    '/bulk/unsuspend',
    { onRequest: [authenticate], config: { requiredPermission: 'server.suspend' } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user.userId;
      const { serverIds } = request.body as { serverIds?: string[] };

      if (!Array.isArray(serverIds) || serverIds.length === 0) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'serverIds must be a non-empty array');
      }

      if (serverIds.length > 100) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Maximum 100 servers per bulk operation');
      }

      const principal = await resolveRequestPrincipal(request);
      if (!mayHaveServerPermission(principal, 'server.suspend')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin access required for bulk operations');
      }

      const scheduler = (app as any).taskScheduler;
      const result: BulkResult = { success: [], failed: [] };

      const servers = await prisma.server.findMany({
        where: { id: { in: serverIds } },
        select: { id: true, name: true, suspendedAt: true, ownerId: true, nodeId: true },
      });
      const anyAuthorized = servers.length === 0
        ? mayHaveServerPermission(principal, 'server.suspend', false)
        : servers.some((server) => canServer(principal, 'server.suspend', server));
      if (!anyAuthorized) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin access required for bulk operations');
      }
      const serverMap = new Map(servers.map((s) => [s.id, s]));
      const actorDetails = await resolveActorDetails(userId);
      const auditLogs: Array<{ userId: string; action: string; resource: string; resourceId: string; details: any }> = [];

      for (let offset = 0; offset < serverIds.length; offset += BULK_CONCURRENCY) {
        const batch = serverIds.slice(offset, offset + BULK_CONCURRENCY);
        await Promise.all(batch.map(async (serverId) => {
        const server = serverMap.get(serverId);
        if (!server) {
          result.failed.push({ id: serverId, error: 'Server not found' });
          return;
        }

        if (!(await canSuspendServer(request, server))) {
          result.failed.push({ id: serverId, error: 'Forbidden' });
          return;
        }

        if (!server.suspendedAt) {
          result.failed.push({ id: serverId, error: 'Not suspended' });
          return;
        }

        try {
          await prisma.server.update({
            where: { id: serverId },
            data: {
              status: 'stopped',
              suspendedAt: null,
              suspendedByUserId: null,
              suspensionReason: null,
            },
          });

            // Read the affected tasks before updating them, avoiding a second
            // broad task read and ensuring only tasks changed here are queued.
            const tasks = await prisma.scheduledTask.findMany({
              where: { serverId, enabled: false },
              select: {
                id: true, serverId: true, name: true, description: true, action: true,
                payload: true, schedule: true, timeOffset: true, sequenceId: true,
                enabled: true, lastRunAt: true, nextRunAt: true, lastStatus: true,
                lastError: true, runCount: true, createdAt: true, updatedAt: true,
              },
            });
            const reEnabled = await prisma.scheduledTask.updateMany({
            where: { serverId, enabled: false },
            data: { enabled: true },
          });
          if (reEnabled.count > 0) {
            for (const task of tasks) {
              if (scheduler) scheduler.scheduleTask(task);
            }
            // One aggregate event — FE invalidates the whole tasks(serverId) key.
            const bulkGateway = (app as any).wsGateway;
            const bulkTaskEvent = {
              type: 'task_updated',
              serverId,
              timestamp: new Date().toISOString(),
            };
            if (bulkGateway?.pushToGlobalSubscribers) {
              bulkGateway.pushToGlobalSubscribers('task_updated', bulkTaskEvent);
            }
            if (bulkGateway?.routeToClients) {
              void bulkGateway.routeToClients(serverId, bulkTaskEvent).catch(() => {});
            }
          }

          auditLogs.push({
            userId,
            action: 'server.bulk_unsuspend',
            resource: 'server',
            resourceId: serverId,
            details: await enrichAuditDetails({
              userId,
              action: 'server.bulk_unsuspend',
              resource: 'server',
              resourceId: serverId,
              request,
              actorDetails,
              details: buildServerAuditDetails(server, {
                bulk: true,
                newStatus: 'stopped',
                serverName: server.name,
              }),
            }),
          });

          result.success.push(serverId);
        } catch (err: any) {
          result.failed.push({ id: serverId, error: err.message || 'Unknown error' });
        }
        }));
      }

      const order = new Map(serverIds.map((id, index) => [id, index]));
      result.success.sort((a, b) => (order.get(a) ?? Number.MAX_SAFE_INTEGER) - (order.get(b) ?? Number.MAX_SAFE_INTEGER));
      result.failed.sort((a, b) => (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.id) ?? Number.MAX_SAFE_INTEGER));

      if (auditLogs.length > 0) {
        await prisma.auditLog.createMany({ data: auditLogs });
        emitAuditLogSse(
          auditLogs.map((log) => ({
            action: log.action,
            userId: log.userId,
            resource: log.resource,
            resourceId: log.resourceId,
            detailsSummary: summarizeDetails(log.details),
          })),
        );
      }

      // Broadcast server_unsuspended events for each successfully unsuspended server
      // on all three scopes: admin, global, and the server's own stream.
      const wsGatewayBulkUnsuspend = (app as any).wsGateway;
      for (const id of result.success) {
        const event = {
          type: 'server_unsuspended',
          serverId: id,
          nodeId: serverMap.get(id)?.nodeId,
          bulk: true,
          triggeredBy: userId,
          timestamp: new Date().toISOString(),
        };
        if (wsGatewayBulkUnsuspend?.pushToAdminSubscribers) {
          wsGatewayBulkUnsuspend.pushToAdminSubscribers('server_unsuspended', event);
        }
        if (wsGatewayBulkUnsuspend?.pushToGlobalSubscribers) {
          wsGatewayBulkUnsuspend.pushToGlobalSubscribers('server_unsuspended', event);
        }
        if (wsGatewayBulkUnsuspend?.routeToClients) {
          void wsGatewayBulkUnsuspend.routeToClients(id, event).catch(() => {});
        }
      }

      // Explicit JSON content type: this route reflects request-derived ids in
      // its body, and the header pins the response to JSON so no browser can
      // sniff it as HTML (CodeQL js/reflected-xss).
      reply.header('content-type', 'application/json; charset=utf-8');
      return reply.send(serialize({
        success: true,
        data: result,
        summary: {
          total: serverIds.length,
          succeeded: result.success.length,
          failed: result.failed.length,
        },
      }));
    }
  );

  /**
   * Bulk Delete Servers
   *
   * DELETE /api/servers/bulk
   * Body: { serverIds: string[] }
   */
  app.delete(
    '/bulk',
    { onRequest: [authenticate], config: { requiredPermission: 'server.delete' } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user.userId;
      // DELETE bodies are optional in Fastify — guard before destructuring
      // (a bodiless request must 400, not 500).
      const { serverIds } = (request.body ?? {}) as { serverIds?: string[] };

      if (!Array.isArray(serverIds) || serverIds.length === 0) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'serverIds must be a non-empty array');
      }

      if (serverIds.length > 100) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Maximum 100 servers per bulk operation');
      }

      const principal = await resolveRequestPrincipal(request);
      if (!mayHaveServerPermission(principal, 'server.delete')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin access required for bulk operations');
      }

      const webhookService = (app as any).webhookService as import('../services/webhook-service.js').WebhookService | undefined;
      const gateway = (app as any).wsGateway;
      const result: BulkResult = { success: [], failed: [] };

      const deletableStates = new Set(['stopped', 'error', 'crashed', 'installing']);

      const servers = await prisma.server.findMany({
        where: { id: { in: serverIds } },
        select: { id: true, name: true, status: true, nodeId: true, uuid: true, suspendedAt: true, ownerId: true, node: { select: { isOnline: true } } },
      });
      const anyAuthorized = servers.length === 0
        ? mayHaveServerPermission(principal, 'server.delete', false)
        : servers.some((server) => canServer(principal, 'server.delete', server));
      if (!anyAuthorized) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Admin access required for bulk operations');
      }
      const serverMap = new Map(servers.map((s) => [s.id, s]));
      const actorDetails = await resolveActorDetails(userId);
      const auditLogs: Array<{ userId: string; action: string; resource: string; resourceId: string; details: any }> = [];

      for (let offset = 0; offset < serverIds.length; offset += BULK_CONCURRENCY) {
        const batch = serverIds.slice(offset, offset + BULK_CONCURRENCY);
        await Promise.all(batch.map(async (serverId) => {
        const server = serverMap.get(serverId);
        if (!server) {
          result.failed.push({ id: serverId, error: 'Server not found' });
          return;
        }

        if (!canServer(principal, 'server.delete', server)) {
          result.failed.push({ id: serverId, error: 'Forbidden' });
          return;
        }

        if (!deletableStates.has(server.status)) {
          result.failed.push({ id: serverId, error: `Server must be stopped (current: ${server.status})` });
          return;
        }

        try {
          const { releaseIpForServer: rip } = await import('../utils/ipam.js');
          const { dropDatabase } = await import('../services/mysql.js');

          // Drop provisioned MySQL DBs before cascade-deleting the Server row.
          const serverDatabases = await prisma.serverDatabase.findMany({
            where: { serverId },
            select: {
              id: true,
              name: true,
              username: true,
              host: { omit: { password: false } },
            },
          });
          for (const database of serverDatabases) {
            try {
              await dropDatabase(database.host, database.name, database.username);
            } catch (err: any) {
              app.log.warn(
                { serverId, databaseId: database.id, error: err?.message },
                'Failed to drop server database during bulk delete — continuing',
              );
            }
          }

          // Best-effort agent cleanup before cascade delete so offline status is known.
          let agentOffline = false;
          if (gateway && server.nodeId) {
            if (gateway.removeDiscoveredContainer) {
              gateway.removeDiscoveredContainer(server.nodeId, server.id);
            }
            const sent = await gateway.sendToAgent(server.nodeId, {
              type: 'delete_server',
              serverId: server.id,
              serverUuid: server.uuid,
            });
            if (!sent) {
              agentOffline = true;
              app.log.warn(
                { serverId: server.id, nodeId: server.nodeId },
                'Agent offline during bulk delete — container cleanup skipped',
              );
            }
          }

          // Per-server viewers get server_deleted while the row still exists —
          // routeToClients re-checks access against it, so a push after the
          // delete below would find no server and silently drop the event.
          const bulkDeletedEvent = {
            type: 'server_deleted',
            serverId,
            nodeId: server.nodeId,
            bulk: true,
            triggeredBy: userId,
            timestamp: new Date().toISOString(),
          };
          if (gateway?.routeToClients) {
            void gateway.routeToClients(serverId, bulkDeletedEvent).catch(() => {});
          }

          await prisma.$transaction(async (tx) => {
            await rip(tx, serverId);
            await tx.server.delete({ where: { id: serverId } });
          }, { maxWait: 10_000, timeout: 60_000 });

          auditLogs.push({
            userId,
            action: 'server.bulk_delete',
            resource: 'server',
            resourceId: serverId,
            details: await enrichAuditDetails({
              userId,
              action: 'server.bulk_delete',
              resource: 'server',
              resourceId: serverId,
              request,
              actorDetails,
              details: buildServerAuditDetails(server, {
                bulk: true,
                serverName: server.name,
                previousStatus: server.status,
                ...(agentOffline ? { agentCleanup: false, warning: 'agent offline' } : { agentCleanup: true }),
              }),
            }),
          });

          result.success.push(serverId);
        } catch (err: any) {
          result.failed.push({ id: serverId, error: err.message || 'Unknown error' });
        }
        }));
      }

      const order = new Map(serverIds.map((id, index) => [id, index]));
      result.success.sort((a, b) => (order.get(a) ?? Number.MAX_SAFE_INTEGER) - (order.get(b) ?? Number.MAX_SAFE_INTEGER));
      result.failed.sort((a, b) => (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.id) ?? Number.MAX_SAFE_INTEGER));

      if (auditLogs.length > 0) {
        await prisma.auditLog.createMany({ data: auditLogs });
        emitAuditLogSse(
          auditLogs.map((log) => ({
            action: log.action,
            userId: log.userId,
            resource: log.resource,
            resourceId: log.resourceId,
            detailsSummary: summarizeDetails(log.details),
          })),
        );
      }

      // Fire webhook
      if (webhookService && result.success.length > 0) {
        webhookService.serverBulkDeleted(result.success, userId).catch(() => {});
      }

      // Broadcast server_deleted events for each successfully deleted server.
      // The per-server leg was already emitted pre-delete inside the loop.
      const wsGatewayBulkDelete = (app as any).wsGateway;
      for (const id of result.success) {
        const event = {
          type: 'server_deleted',
          serverId: id,
          nodeId: serverMap.get(id)?.nodeId,
          bulk: true,
          triggeredBy: userId,
          timestamp: new Date().toISOString(),
        };
        if (wsGatewayBulkDelete?.pushToAdminSubscribers) {
          wsGatewayBulkDelete.pushToAdminSubscribers('server_deleted', event);
        }
        if (wsGatewayBulkDelete?.pushToGlobalSubscribers) {
          wsGatewayBulkDelete.pushToGlobalSubscribers('server_deleted', event);
        }
      }

      // Explicit JSON content type: this route reflects request-derived ids in
      // its body, and the header pins the response to JSON so no browser can
      // sniff it as HTML (CodeQL js/reflected-xss).
      reply.header('content-type', 'application/json; charset=utf-8');
      return reply.send(serialize({
        success: true,
        data: result,
        summary: {
          total: serverIds.length,
          succeeded: result.success.length,
          failed: result.failed.length,
        },
      }));
    }
  );

  /**
   * Bulk Get Server Status
   *
   * POST /api/servers/bulk/status
   * Body: { serverIds: string[] }
   */
  app.post(
    '/bulk/status',
    { onRequest: [authenticate], config: { requiredPermission: 'server.read' } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverIds } = request.body as { serverIds?: string[] };

      if (!Array.isArray(serverIds) || serverIds.length === 0) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'serverIds must be a non-empty array');
      }

      if (serverIds.length > 200) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Maximum 200 servers per status check');
      }

      const principal = await resolveRequestPrincipal(request);

      const servers = await prisma.server.findMany({
        where: { id: { in: serverIds } },
        select: {
          id: true,
          name: true,
          status: true,
          suspendedAt: true,
          suspensionReason: true,
          allocatedMemoryMb: true,
          allocatedCpuCores: true,
          primaryPort: true,
          primaryIp: true,
          nodeId: true,
          createdAt: true,
          ownerId: true,
        },
      });

      const serverMap = new Map(filterVisibleServers(principal, servers).map((server) => [server.id, server]));
      const data = serverIds.map((id) => {
        const server = serverMap.get(id);
        if (!server) {
          // Return minimal info for unauthorized servers
          return { id, status: 'not_found' };
        }
        // Return full data for authorized servers
        return server;
      });

      return reply.send(serialize({ success: true, data }));
    }
  );
}
