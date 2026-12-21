import { prisma } from '../../db.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { ErrorCodes, ServerState } from '../../shared-types.js';
import { apiError } from '../../lib/http-error.js';
import { ServerStateMachine } from '../../services/state-machine.js';
import { buildServerStartMessage } from '../../services/start-message.js';
import { releaseIpForServer } from '../../utils/ipam.js';
import { describeError } from '../../utils/describe-error.js';
import { createAuditLog, buildServerAuditDetails } from '../../middleware/audit.js';
import { canNode, canServer, filterVisibleServers, mayHaveServerPermission, visibleNodeIds } from '../../lib/rbac/check.js';
import { flatPrincipalPermission } from '../../lib/rbac/principal.js';
import { requestRbacPrincipal, resolveRequestPrincipal } from '../../lib/rbac/request.js';
import { captureSystemError } from '../../services/error-logger.js';
import { parsePagination, mapWithConcurrency } from './shared.js';
import type { AdminDeps } from './shared.js';

export async function registerAdminServersRoutes(app: FastifyInstance, deps: AdminDeps) {
  const { authenticate, isSuspensionEnforced, isSuspensionDeleteBlocked, checkPerm } = deps;

  // Get all nodes with details (requires node.read)
  app.get(
    '/nodes',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {

      if (requestRbacPrincipal(request) === null && !(checkPerm(request, 'node.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Node read permission required');
      }

      const { search } = request.query as {
        search?: string;
      };

      const searchQuery = typeof search === 'string' ? search.trim() : '';
      const where = searchQuery
        ? {
            OR: [
              { name: { contains: searchQuery, mode: 'insensitive' as const } },
              { hostname: { contains: searchQuery, mode: 'insensitive' as const } },
            ],
          }
        : undefined;

      const attachedPrincipal = requestRbacPrincipal(request);
      if (attachedPrincipal !== null) {
        const isGlobalAdmin = flatPrincipalPermission(attachedPrincipal, 'admin.read');
        const candidateNodes = await prisma.node.findMany({
          where,
          omit: { secret: true },
          include: {
            location: true,
            servers: {
              select: { id: true, name: true, status: true, nodeId: true, ownerId: true },
            },
          },
        });
        const candidateServers = candidateNodes.flatMap((node) => node.servers);
        const visibleServers = isGlobalAdmin
          ? candidateServers
          : filterVisibleServers(attachedPrincipal, candidateServers);
        const visibleNodeIdSet = isGlobalAdmin
          ? new Set(candidateNodes.map((node) => node.id))
          : visibleNodeIds(attachedPrincipal, candidateNodes, candidateServers);
        const readableNodes = candidateNodes.filter((node) =>
          visibleNodeIdSet.has(node.id) &&
          (isGlobalAdmin || canNode(attachedPrincipal, 'node.read', node.id)),
        );
        if (readableNodes.length === 0) {
          return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Node read permission required');
        }
        const nodes = readableNodes.map((node) => {
          const nodeServers = visibleServers.filter((server) => server.nodeId === node.id);
          return {
            ...node,
            servers: nodeServers.slice(0, 50).map(({ nodeId: _nodeId, ownerId: _ownerId, ...server }) => server),
            _count: { servers: nodeServers.length },
          };
        });
        return reply.send({ nodes });
      }

      const nodes = await prisma.node.findMany({
        where,
        omit: { secret: true },
        include: {
          location: true,
          servers: {
            take: 50,
            select: {
              id: true,
              name: true,
              status: true,
            },
          },
          _count: {
            select: {
              servers: true,
            },
          },
        },
      });

      return reply.send({ nodes });
    }
  );

  // Get all servers across nodes (requires server.read)
  app.get(
    '/servers',
    { preHandler: authenticate, schema: { summary: 'List admin servers', description: 'List servers across nodes with page/limit pagination.', tags: ['Admin'], querystring: { type: 'object', properties: { page: { type: 'integer', minimum: 1, maximum: 100000, default: 1 }, limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 }, status: { type: 'string' }, search: { type: 'string' }, owner: { type: 'string' } } }, response: { 200: { type: 'object', additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {

      if (requestRbacPrincipal(request) === null && !(checkPerm(request, 'server.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Server read permission required');
      }

      const { page = 1, limit = 20, status, search, owner } = request.query as {
        page?: number;
        limit?: number;
        status?: string;
        search?: string;
        owner?: string;
      };

      const pagination = parsePagination(page, limit, 20);
      const { skip } = pagination;

      const searchQuery = typeof search === 'string' ? search.trim() : '';
      const ownerQuery = typeof owner === 'string' ? owner.trim() : '';
      const ownerMatches = ownerQuery
        ? await prisma.user.findMany({
            where: {
              OR: [
                { username: { contains: ownerQuery, mode: 'insensitive' } },
                { email: { contains: ownerQuery, mode: 'insensitive' } },
              ],
            },
            select: { id: true },
            take: 50,
          })
        : [];
      const ownerFilterIds = ownerMatches.map((entry) => entry.id);
      if (ownerQuery && ownerFilterIds.length === 0) {
        return reply.send({
          servers: [],
          pagination: {
            page: pagination.page,
            limit: pagination.limit,
            total: 0,
            totalPages: 0,
          },
        });
      }
      const where = {
        ...(status ? { status } : {}),
        ...(searchQuery
          ? {
              OR: [
                { name: { contains: searchQuery, mode: 'insensitive' as const } },
                { id: { contains: searchQuery, mode: 'insensitive' as const } },
                { node: { name: { contains: searchQuery, mode: 'insensitive' as const } } },
              ],
            }
          : {}),
        ...(ownerFilterIds.length ? { ownerId: { in: ownerFilterIds } } : {}),
      };

      const attachedPrincipal = requestRbacPrincipal(request);
      if (attachedPrincipal !== null) {
        const isGlobalAdmin = flatPrincipalPermission(attachedPrincipal, 'admin.read');
        const candidates = await prisma.server.findMany({
          where,
          include: {
            node: { select: { id: true, name: true, hostname: true } },
            template: { select: { id: true, name: true } },
          },
        });
        const readable = isGlobalAdmin
          ? candidates
          : candidates.filter((server) => canServer(attachedPrincipal, 'server.read', server));
        if (readable.length === 0) {
          return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Server read permission required');
        }
        const pageServers = readable.slice(skip, skip + pagination.limit);
        const ownerIds = Array.from(new Set(pageServers.map((server) => server.ownerId).filter(Boolean)));
        const owners = ownerIds.length
          ? await prisma.user.findMany({
              where: { id: { in: ownerIds } },
              select: { id: true, username: true, email: true },
            })
          : [];
        const ownerMap = new Map(owners.map((owner) => [owner.id, owner]));
        return reply.send({
          servers: pageServers.map((server) => ({
            ...server,
            owner: ownerMap.get(server.ownerId) ?? null,
          })),
          pagination: {
            page: pagination.page,
            limit: pagination.limit,
            total: readable.length,
            totalPages: Math.ceil(readable.length / pagination.limit),
          },
        });
      }

        const [servers, total] = await Promise.all([
          prisma.server.findMany({
            where,
            skip,
             take: pagination.limit,
            include: {
              node: {
                select: {
                  id: true,
                  name: true,
                  hostname: true,
                },
              },
              template: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          }),
          prisma.server.count({ where }),
        ]);

        const ownerIds = Array.from(new Set(servers.map((server) => server.ownerId).filter(Boolean)));
        const owners = ownerIds.length
          ? await prisma.user.findMany({
              where: { id: { in: ownerIds } },
              select: { id: true, username: true, email: true },
            })
          : [];
        const ownerMap = new Map(owners.map((owner) => [owner.id, owner]));
        const serversWithOwners = servers.map((server) => ({
          ...server,
          owner: ownerMap.get(server.ownerId) ?? null,
        }));

      return reply.send({
        servers: serversWithOwners,
        pagination: {
             page: pagination.page,
             limit: pagination.limit,
          total,
          totalPages: Math.ceil(total / pagination.limit),
        },
      });
    }
  );

  // Bulk server actions (requires appropriate server permissions)
  app.post(
    '/servers/actions',
    { preHandler: authenticate, config: { requiredPermission: null, keyScopeExemptReason: 'target-aware bulk action permissions via canServer on every requested server' } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;

      const { serverIds, action, reason } = request.body as {
        serverIds?: string[];
        action?: 'start' | 'stop' | 'kill' | 'restart' | 'suspend' | 'unsuspend' | 'delete';
        reason?: string;
      };

      if (!serverIds || serverIds.length === 0) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'serverIds is required');
      }

      // Map actions to required permissions. Restart needs both power
      // capabilities and kill is independent in the canonical vocabulary.
      const actionPermissions: Record<string, string> = {
        start: 'server.start',
        stop: 'server.stop',
        kill: 'server.kill',
        suspend: 'server.suspend',
        unsuspend: 'server.suspend',
        delete: 'server.delete',
      };

      if (!Array.isArray(serverIds) || serverIds.length === 0) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'serverIds are required');
      }

      const uniqueServerIds = Array.from(new Set(serverIds.filter((id) => typeof id === 'string')));
      if (uniqueServerIds.length === 0) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'serverIds are required');
      }

      const allowedActions = new Set(['start', 'stop', 'kill', 'restart', 'suspend', 'unsuspend', 'delete']);
      if (!action || !allowedActions.has(action)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid action');
      }

      const requiredPerms = action === 'restart'
        ? ['server.start', 'server.stop']
        : [actionPermissions[action]];
      const principal = await resolveRequestPrincipal(request);

      const servers = await prisma.server.findMany({
        where: { id: { in: uniqueServerIds } },
        select: {
          id: true, uuid: true, name: true, templateId: true, nodeId: true, ownerId: true,
          status: true, suspendedAt: true, environment: true, networkMode: true,
          suspensionReason: true,
          primaryIp: true, allocatedMemoryMb: true, allocatedCpuCores: true,
          allocatedDiskMb: true, primaryPort: true, portBindings: true,
          node: { select: { id: true, name: true, hostname: true, publicAddress: true, isOnline: true } },
          template: { select: { id: true, name: true, image: true, images: true, defaultImage: true, variables: true } },
        },
      });

      const accessResults = await mapWithConcurrency(servers, async (server) => ({
        server,
        allowed: requiredPerms.every((permission) => canServer(principal, permission, server)),
      }));
      const denied = accessResults.find((entry) => !entry.allowed);
      if (denied) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, `Cannot perform ${action} on server ${denied.server.id}: access denied`, {
          params: { action, serverId: denied.server.id, permission: requiredPerms.join(',') },
        });
      }

      const serverMap = new Map(servers.map((server) => [server.id, server]));
      const missing = uniqueServerIds.filter((id) => !serverMap.has(id));
      if (missing.length) {
        // With no loaded target, only an explicit grant can prove the action
        // class. Ownership is evaluated above once a concrete target exists.
        if (servers.length === 0 && !requiredPerms.every((permission) =>
          mayHaveServerPermission(principal, permission, false)
        )) {
          return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, `Server ${action} permission required`, {
            params: { action, permission: requiredPerms.join(',') },
          });
        }
        return apiError(reply, 404, ErrorCodes.NOT_FOUND, 'One or more servers were not found', {
          details: { missing },
        });
      }

      const gateway = app.wsGateway;
      const results = await mapWithConcurrency(servers, async (server) => {
          try {
            if (action === 'start') {
              if (!ServerStateMachine.canStart(server.status as ServerState)) {
                return { serverId: server.id, status: 'skipped', error: 'Invalid server state' };
              }
              if (!server.node?.isOnline) {
                return { serverId: server.id, status: 'skipped', error: 'Node is offline' };
              }
              if (!gateway) {
                return { serverId: server.id, status: 'failed', error: 'WebSocket gateway not available' };
              }
              const { message: startMessage, hostNetworkIpError } = buildServerStartMessage({
                type: 'start_server',
                server,
              });
              if (hostNetworkIpError) {
                return { serverId: server.id, status: 'failed', error: hostNetworkIpError };
              }
              const success = await gateway.sendToAgent(server.nodeId, startMessage);
              if (!success) {
                return { serverId: server.id, status: 'failed', error: 'Failed to send command to agent' };
              }
              await prisma.server.update({
                where: { id: server.id },
                data: { status: 'starting' },
              });
              if (gateway?.routeToClients) {
                void gateway.routeToClients(server.id, {
                  type: 'server_state_update',
                  serverId: server.id,
                  state: 'starting',
                  timestamp: Date.now(),
                }).catch(() => {});
              }
              await createAuditLog(user.userId, {
                action: 'server.start',
                resource: 'server',
                resourceId: server.id,
                request,
                details: buildServerAuditDetails(server, {
                  bulk: true,
                  bulkAction: action,
                  newStatus: 'starting',
                  nodeOnline: server.node?.isOnline,
                }),
              });
              return { serverId: server.id, status: 'success' };
            }

            if (action === 'stop') {
              if (!ServerStateMachine.canStop(server.status as ServerState)) {
                return { serverId: server.id, status: 'skipped', error: 'Invalid server state' };
              }
              if (!server.node?.isOnline) {
                return { serverId: server.id, status: 'skipped', error: 'Node is offline' };
              }
              if (!gateway) {
                return { serverId: server.id, status: 'failed', error: 'WebSocket gateway not available' };
              }
              const success = await gateway.sendToAgent(server.nodeId, {
                type: 'stop_server',
                serverId: server.id,
                serverUuid: server.uuid,
                template: server.template,
              });
              if (!success) {
                return { serverId: server.id, status: 'failed', error: 'Failed to send command to agent' };
              }
              await prisma.server.update({
                where: { id: server.id },
                data: { status: 'stopping' },
              });
              if (gateway?.routeToClients) {
                void gateway.routeToClients(server.id, {
                  type: 'server_state_update',
                  serverId: server.id,
                  state: 'stopping',
                  timestamp: Date.now(),
                }).catch(() => {});
              }
              await createAuditLog(user.userId, {
                action: 'server.stop',
                resource: 'server',
                resourceId: server.id,
                request,
                details: buildServerAuditDetails(server, {
                  bulk: true,
                  bulkAction: action,
                  force: false,
                  newStatus: 'stopping',
                }),
              });
              return { serverId: server.id, status: 'success' };
            }

            if (action === 'kill') {
              const canKill =
                ServerStateMachine.canStop(server.status as ServerState) ||
                server.status === ServerState.STOPPING;
              if (!canKill) {
                return { serverId: server.id, status: 'skipped', error: 'Invalid server state' };
              }
              if (!server.node?.isOnline) {
                return { serverId: server.id, status: 'skipped', error: 'Node is offline' };
              }
              if (!gateway) {
                return { serverId: server.id, status: 'failed', error: 'WebSocket gateway not available' };
              }
              const success = await gateway.sendToAgent(server.nodeId, {
                type: 'kill_server',
                serverId: server.id,
                serverUuid: server.uuid,
                template: server.template,
              });
              if (!success) {
                return { serverId: server.id, status: 'failed', error: 'Failed to send command to agent' };
              }
              await prisma.server.update({
                where: { id: server.id },
                data: { status: 'stopping' },
              });
              if (gateway?.routeToClients) {
                void gateway.routeToClients(server.id, {
                  type: 'server_state_update',
                  serverId: server.id,
                  state: 'stopping',
                  timestamp: Date.now(),
                }).catch(() => {});
              }
              await createAuditLog(user.userId, {
                action: 'server.kill',
                resource: 'server',
                resourceId: server.id,
                request,
                details: buildServerAuditDetails(server, {
                  bulk: true,
                  bulkAction: action,
                  force: true,
                  newStatus: 'stopping',
                }),
              });
              return { serverId: server.id, status: 'success' };
            }

            if (action === 'restart') {
              if (!ServerStateMachine.canRestart(server.status as ServerState)) {
                return { serverId: server.id, status: 'skipped', error: 'Invalid server state' };
              }
              if (!server.node?.isOnline) {
                return { serverId: server.id, status: 'skipped', error: 'Node is offline' };
              }
              if (!gateway) {
                return { serverId: server.id, status: 'failed', error: 'WebSocket gateway not available' };
              }
              if (server.status === ServerState.RUNNING) {
                await gateway.sendToAgent(server.nodeId, {
                  type: 'stop_server',
                  serverId: server.id,
                  serverUuid: server.uuid,
                  template: server.template,
                });
                await prisma.server.update({
                  where: { id: server.id },
                  data: { status: 'stopping' },
                });
                if (gateway?.routeToClients) {
                  void gateway.routeToClients(server.id, {
                    type: 'server_state_update',
                    serverId: server.id,
                    state: 'stopping',
                    timestamp: Date.now(),
                  }).catch(() => {});
                }
              }
              const { message: restartMessage, hostNetworkIpError } = buildServerStartMessage({
                type: 'restart_server',
                server,
              });
              if (hostNetworkIpError) {
                return { serverId: server.id, status: 'failed', error: hostNetworkIpError };
              }
              const success = await gateway.sendToAgent(server.nodeId, restartMessage);
              if (!success) {
                return { serverId: server.id, status: 'failed', error: 'Failed to send command to agent' };
              }
              await createAuditLog(user.userId, {
                action: 'server.restart',
                resource: 'server',
                resourceId: server.id,
                request,
                details: buildServerAuditDetails(server, {
                  bulk: true,
                  bulkAction: action,
                  wasRunning: server.status === ServerState.RUNNING,
                  newStatus: 'starting',
                }),
              });
              return { serverId: server.id, status: 'success' };
            }

            if (action === 'suspend') {
              if (server.suspendedAt) {
                return { serverId: server.id, status: 'skipped', error: 'Server already suspended' };
              }
              if ((server.status === 'running' || server.status === 'starting') && gateway) {
                if (!server.node?.isOnline) {
                  return { serverId: server.id, status: 'skipped', error: 'Node is offline' };
                }
                await gateway.sendToAgent(server.nodeId, {
                  type: 'stop_server',
                  serverId: server.id,
                  serverUuid: server.uuid,
                });
              }
              await prisma.server.update({
                where: { id: server.id },
                data: {
                  status: 'suspended',
                  suspendedAt: new Date(),
                  suspendedByUserId: user.userId,
                  suspensionReason: reason?.trim() || null,
                },
              });
              await createAuditLog(user.userId, {
                action: 'server.suspend',
                resource: 'server',
                resourceId: server.id,
                request,
                details: buildServerAuditDetails(server, {
                  bulk: true,
                  bulkAction: action,
                  reason: reason?.trim() || undefined,
                  newStatus: 'suspended',
                  previousStatus: server.status,
                }),
              });
              await prisma.serverLog.create({
                data: {
                  serverId: server.id,
                  stream: 'system',
                  data: `Server suspended${reason?.trim() ? `: ${reason.trim()}` : ''}`,
                },
              });

              // Broadcast server_suspended event for bulk action
              const wsGatewayBulkSuspend = (app as any).wsGateway;
              if (wsGatewayBulkSuspend?.pushToAdminSubscribers) {
                wsGatewayBulkSuspend.pushToAdminSubscribers('server_suspended', {
                  type: 'server_suspended',
                  serverId: server.id,
                  serverName: server.name,
                  nodeId: server.nodeId,
                  suspendedBy: user.userId,
                  timestamp: new Date().toISOString(),
                });
              }
              if (wsGatewayBulkSuspend?.pushToGlobalSubscribers) {
                wsGatewayBulkSuspend.pushToGlobalSubscribers('server_suspended', {
                  type: 'server_suspended',
                  serverId: server.id,
                  serverName: server.name,
                  nodeId: server.nodeId,
                  suspendedBy: user.userId,
                  timestamp: new Date().toISOString(),
                });
              }
              if (wsGatewayBulkSuspend?.routeToClients) {
                void wsGatewayBulkSuspend
                  .routeToClients(server.id, {
                    type: 'server_suspended',
                    serverId: server.id,
                    serverName: server.name,
                    nodeId: server.nodeId,
                    suspendedBy: user.userId,
                    timestamp: new Date().toISOString(),
                  })
                  .catch(() => {});
              }

              return { serverId: server.id, status: 'success' };
            }

            if (action === 'unsuspend') {
              if (!server.suspendedAt) {
                return { serverId: server.id, status: 'skipped', error: 'Server is not suspended' };
              }
              await prisma.server.update({
                where: { id: server.id },
                data: {
                  status: 'stopped',
                  suspendedAt: null,
                  suspendedByUserId: null,
                  suspensionReason: null,
                },
              });
              await createAuditLog(user.userId, {
                action: 'server.unsuspend',
                resource: 'server',
                resourceId: server.id,
                request,
                details: buildServerAuditDetails(server, {
                  bulk: true,
                  bulkAction: action,
                  previousSuspensionReason: server.suspensionReason ?? undefined,
                  newStatus: 'stopped',
                }),
              });
              await prisma.serverLog.create({
                data: {
                  serverId: server.id,
                  stream: 'system',
                  data: 'Server unsuspended',
                },
              });

              // Broadcast server_unsuspended event for bulk action
              const wsGatewayBulkUnsuspend = (app as any).wsGateway;
              if (wsGatewayBulkUnsuspend?.pushToAdminSubscribers) {
                wsGatewayBulkUnsuspend.pushToAdminSubscribers('server_unsuspended', {
                  type: 'server_unsuspended',
                  serverId: server.id,
                  serverName: server.name,
                  nodeId: server.nodeId,
                  unsuspendedBy: user.userId,
                  timestamp: new Date().toISOString(),
                });
              }
              if (wsGatewayBulkUnsuspend?.pushToGlobalSubscribers) {
                wsGatewayBulkUnsuspend.pushToGlobalSubscribers('server_unsuspended', {
                  type: 'server_unsuspended',
                  serverId: server.id,
                  serverName: server.name,
                  nodeId: server.nodeId,
                  unsuspendedBy: user.userId,
                  timestamp: new Date().toISOString(),
                });
              }
              if (wsGatewayBulkUnsuspend?.routeToClients) {
                void wsGatewayBulkUnsuspend
                  .routeToClients(server.id, {
                    type: 'server_unsuspended',
                    serverId: server.id,
                    serverName: server.name,
                    nodeId: server.nodeId,
                    unsuspendedBy: user.userId,
                    timestamp: new Date().toISOString(),
                  })
                  .catch(() => {});
              }

              return { serverId: server.id, status: 'success' };
            }

            if (action === 'delete') {
              if (isSuspensionEnforced() && server.suspendedAt && isSuspensionDeleteBlocked()) {
                return { serverId: server.id, status: 'skipped', error: 'Server is suspended' };
              }
              if (server.status !== 'stopped') {
                return { serverId: server.id, status: 'skipped', error: 'Server must be stopped' };
              }

              // Drop provisioned MySQL databases BEFORE cascade-deleting the Server row,
              // otherwise host-side DB/user rows are orphaned permanently.
              const { dropDatabase } = await import('../../services/mysql.js');
              const serverDatabases = await prisma.serverDatabase.findMany({
                where: { serverId: server.id },
                include: { host: { omit: { password: false } } },
              });
              const dbDropFailures: Array<{ id: string; name: string; error: string }> = [];
              for (const database of serverDatabases) {
                try {
                  await dropDatabase(database.host, database.name, database.username);
                } catch (error) {
                  const msg = describeError(error);
                  dbDropFailures.push({ id: database.id, name: database.name, error: msg });
                  app.log?.warn?.({
                    serverId: server.id,
                    databaseId: database.id,
                    error: msg,
                  }, 'Failed to drop server database during admin bulk delete — continuing');
                  captureSystemError({
                    level: 'warn',
                    component: 'AdminRoutes',
                    message: `dropDatabase failed during admin bulk delete: ${msg}`,
                    metadata: {
                      serverId: server.id,
                      databaseId: database.id,
                      databaseName: database.name,
                    },
                  }).catch(() => {});
                }
              }

              // Best-effort agent cleanup before cascade delete.
              const wsGatewayDel = (app as any).wsGateway;
              let agentOffline = false;
              if (wsGatewayDel && server.nodeId) {
                if (wsGatewayDel.removeDiscoveredContainer) {
                  wsGatewayDel.removeDiscoveredContainer(server.nodeId, server.id);
                }
                if (typeof wsGatewayDel.sendToAgent === 'function') {
                  const sent = await wsGatewayDel.sendToAgent(server.nodeId, {
                    type: 'delete_server',
                    serverId: server.id,
                    serverUuid: server.uuid,
                  });
                  if (!sent) {
                    agentOffline = true;
                    app.log?.warn?.({
                      serverId: server.id,
                      nodeId: server.nodeId,
                    }, 'Agent offline during admin bulk delete — container cleanup skipped');
                  }
                }
              }

              // Per-server viewers get server_deleted while the row still
              // exists — routeToClients re-checks access against it, so a push
              // after the delete below would be dropped.
              const wsGatewayBeforeDelete = (app as any).wsGateway;
              if (wsGatewayBeforeDelete?.routeToClients) {
                void wsGatewayBeforeDelete
                  .routeToClients(server.id, {
                    type: 'server_deleted',
                    serverId: server.id,
                    serverName: server.name,
                    nodeId: server.nodeId,
                    deletedBy: user.userId,
                    timestamp: new Date().toISOString(),
                  })
                  .catch(() => {});
              }

              await prisma.$transaction(async (tx) => {
                await releaseIpForServer(tx, server.id);
                await tx.server.delete({ where: { id: server.id } });
              }, { maxWait: 10_000, timeout: 60_000 });

              await createAuditLog(user.userId, {
                action: 'server.delete',
                resource: 'server',
                resourceId: server.id,
                request,
                details: buildServerAuditDetails(server, {
                  bulk: true,
                  bulkAction: action,
                  serverName: server.name,
                  ...(agentOffline ? { agentCleanup: false, warning: 'agent offline' } : { agentCleanup: true }),
                  ...(dbDropFailures.length > 0
                    ? { databaseWarnings: dbDropFailures }
                    : {}),
                }),
              });

              const wsGateway = (app as any).wsGateway;
              if (wsGateway?.pushToAdminSubscribers) {
                wsGateway.pushToAdminSubscribers('server_deleted', { type: 'server_deleted', serverId: server.id, serverName: server.name, nodeId: server.nodeId, deletedBy: user.userId, timestamp: new Date().toISOString() });
              }
              if (wsGateway?.pushToGlobalSubscribers) {
                wsGateway.pushToGlobalSubscribers('server_deleted', { type: 'server_deleted', serverId: server.id, serverName: server.name, nodeId: server.nodeId, deletedBy: user.userId, timestamp: new Date().toISOString() });
              }
              return {
                serverId: server.id,
                status: 'success',
                ...(agentOffline ? { agentCleanup: false } : {}),
                ...(dbDropFailures.length > 0
                  ? {
                      databaseWarnings: dbDropFailures,
                      warning: `${dbDropFailures.length} database(s) could not be dropped on the host and may need manual cleanup.`,
                    }
                  : {}),
              };
            }

            return { serverId: server.id, status: 'skipped', error: 'Unsupported action' };
          } catch (error) {
            return {
              serverId: server.id,
              status: 'failed',
              error: describeError(error) || 'Action failed',
            };
          }
        });

      const summary = results.reduce(
        (acc, entry) => {
          acc[entry.status] = (acc[entry.status] || 0) + 1;
          return acc;
        },
        {} as Record<string, number>,
      );

      return reply.send({ success: true, results, summary });
    },
  );

}
