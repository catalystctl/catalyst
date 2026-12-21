import { prisma } from '../../db.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { ErrorCodes } from '../../shared-types.js';
import { apiError } from '../../lib/http-error.js';
import { summarizePool } from '../../utils/ipam.js';
import { createAuditLog } from '../../middleware/audit.js';
import { SECRET_MASK, decryptAtRest, encryptAtRest } from '../../lib/secrets-at-rest.js';
import { captureSystemError } from '../../services/error-logger.js';
import { serialize } from '../../utils/serialize.js';
import type { AdminDeps } from './shared.js';

export async function settingsInfraRoutes(app: FastifyInstance, deps: AdminDeps) {
  const { authenticate, checkPerm } = deps;

  // IPAM: list pools
  app.get(
    '/ip-pools',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {

      if (!(checkPerm(request, 'settings.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings read permission required');
      }

      const pools = await prisma.ipPool.findMany({
        include: {
          node: true,
          allocations: {
            include: {
              server: {
                select: {
                  id: true,
                  name: true,
                  status: true,
                },
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      });

      const data = pools.map((pool) => {
        const summary = summarizePool(pool);
        const usedCount = pool.allocations.length;
        const availableCount = Math.max(
          0,
          summary.total - summary.reservedCount - usedCount
        );
        return {
          id: pool.id,
          nodeId: pool.nodeId,
          nodeName: pool.node.name,
          networkName: pool.networkName,
          cidr: pool.cidr,
          gateway: pool.gateway,
          startIp: pool.startIp,
          endIp: pool.endIp,
          reserved: pool.reserved,
          rangeStart: summary.rangeStart,
          rangeEnd: summary.rangeEnd,
          total: summary.total,
          reservedCount: summary.reservedCount,
          usedCount,
          availableCount,
          createdAt: pool.createdAt,
          updatedAt: pool.updatedAt,
          allocations: pool.allocations.map((alloc) => ({
            id: alloc.id,
            ip: alloc.ip,
            serverId: alloc.serverId,
            serverName: alloc.server?.name,
            serverStatus: alloc.server?.status,
            createdAt: alloc.createdAt,
          })),
        };
      });

      return reply.send({ success: true, data });
    }
  );

  // Node interface listing (admin)

  // IPAM: create pool
  app.post(
    '/ip-pools',
    { preHandler: authenticate, schema: { summary: 'Create an IP pool', description: 'Create an IPAM pool on a node.', tags: ['Admin'], response: { 201: { type: 'object', additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;

      if (!(checkPerm(request, 'settings.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings write permission required');
      }

      const {
        nodeId,
        networkName,
        cidr,
        gateway,
        startIp,
        endIp,
        reserved,
      } = request.body as {
        nodeId: string;
        networkName: string;
        cidr: string;
        gateway?: string;
        startIp?: string;
        endIp?: string;
        reserved?: string[];
      };

      if (!nodeId || !networkName || !cidr) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'nodeId, networkName, and cidr are required');
      }

      const node = await prisma.node.findUnique({ where: { id: nodeId } });
      if (!node) {
        return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, 'Node not found');
      }

      try {
        summarizePool({
          cidr,
          startIp: startIp || null,
          endIp: endIp || null,
          gateway: gateway || null,
          reserved: reserved || [],
        });
      } catch (error: any) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, error.message);
      }

      const pool = await prisma.ipPool.create({
        data: {
          nodeId,
          networkName,
          cidr,
          gateway: gateway || null,
          startIp: startIp || null,
          endIp: endIp || null,
          reserved: reserved || [],
        },
      });

      // Wait for agent ack so panel knows CNI create succeeded/failed.
      const wsGateway = app.wsGateway;
      if (wsGateway?.requestFromAgent) {
        try {
          const agentResult = await wsGateway.requestFromAgent(nodeId, {
            type: 'create_network',
            networkName,
            cidr,
            gateway: gateway || undefined,
            rangeStart: startIp || undefined,
            rangeEnd: endIp || undefined,
          }, 30000);
          if (agentResult && agentResult.success === false) {
            captureSystemError({
              level: 'warn',
              component: 'AdminRoutes',
              message: `Agent failed to create network: ${agentResult.error || 'unknown'}`,
              metadata: { nodeId, networkName, error: agentResult.error },
            }).catch(() => {});
            console.error('Agent failed to create network', { nodeId, networkName, error: agentResult.error });
          }
        } catch (err: any) {
          captureSystemError({
            level: 'warn',
            component: 'AdminRoutes',
            message: `Failed to create network on agent: ${err?.message || err}`,
            stack: err?.stack,
            metadata: { nodeId, error: err?.message },
          }).catch(() => {});
          console.error('Failed to create network on agent', { nodeId, error: err?.message });
        }
      }

      reply.status(201).send({ success: true, data: pool });

      // Broadcast ip_pool_created event
      const wsGatewayIpPoolCreated = (app as any).wsGateway;
      if (wsGatewayIpPoolCreated?.pushToAdminSubscribers) {
        wsGatewayIpPoolCreated.pushToAdminSubscribers('ip_pool_created', {
          type: 'ip_pool_created',
          poolId: pool.id,
          nodeId,
          createdBy: user.userId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );

  // IPAM: update pool
  app.put(
    '/ip-pools/:poolId',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;

      if (!(checkPerm(request, 'settings.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings write permission required');
      }

      const { poolId } = request.params as { poolId: string };

      const pool = await prisma.ipPool.findUnique({
        where: { id: poolId },
      });

      if (!pool) {
        return apiError(reply, 404, ErrorCodes.ADMIN_IP_POOL_NOT_FOUND, 'IP pool not found');
      }

      const {
        cidr,
        gateway,
        startIp,
        endIp,
        reserved,
      } = request.body as {
        cidr?: string;
        gateway?: string | null;
        startIp?: string | null;
        endIp?: string | null;
        reserved?: string[];
      };

      try {
        summarizePool({
          cidr: cidr ?? pool.cidr,
          startIp: startIp ?? pool.startIp,
          endIp: endIp ?? pool.endIp,
          gateway: gateway ?? pool.gateway,
          reserved: reserved ?? pool.reserved,
        });
      } catch (error: any) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, error.message);
      }

      const updated = await prisma.ipPool.update({
        where: { id: poolId },
        data: {
          cidr: cidr ?? pool.cidr,
          gateway: gateway ?? pool.gateway,
          startIp: startIp ?? pool.startIp,
          endIp: endIp ?? pool.endIp,
          reserved: reserved ?? pool.reserved,
        },
      });

      // Wait for agent ack so panel knows CNI update succeeded/failed.
      const wsGateway = app.wsGateway;
      if (wsGateway?.requestFromAgent) {
        try {
          const agentResult = await wsGateway.requestFromAgent(pool.nodeId, {
            type: 'update_network',
            oldName: pool.networkName,
            networkName: updated.networkName,
            cidr: updated.cidr,
            gateway: updated.gateway || undefined,
            rangeStart: updated.startIp || undefined,
            rangeEnd: updated.endIp || undefined,
          }, 30000);
          if (agentResult && agentResult.success === false) {
            captureSystemError({
              level: 'warn',
              component: 'AdminRoutes',
              message: `Agent failed to update network: ${agentResult.error || 'unknown'}`,
              metadata: { nodeId: pool.nodeId, error: agentResult.error },
            }).catch(() => {});
            console.error(`Agent failed to update network on ${pool.nodeId}:`, agentResult.error);
          }
        } catch (err: any) {
          captureSystemError({
            level: 'warn',
            component: 'AdminRoutes',
            message: `Failed to update network on agent ${pool.nodeId}: ${err?.message || err}`,
            stack: err?.stack,
            metadata: { nodeId: pool.nodeId, error: err?.message },
          }).catch(() => {});
          console.error(`Failed to update network on agent ${pool.nodeId}:`, err);
        }
      }

      reply.send(serialize({ success: true, data: updated }));

      // Broadcast ip_pool_updated event
      const wsGatewayIpPoolUpdated = (app as any).wsGateway;
      if (wsGatewayIpPoolUpdated?.pushToAdminSubscribers) {
        wsGatewayIpPoolUpdated.pushToAdminSubscribers('ip_pool_updated', {
          type: 'ip_pool_updated',
          poolId,
          updatedBy: user.userId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );

  // IPAM: delete pool
  app.delete(
    '/ip-pools/:poolId',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;

      if (!(checkPerm(request, 'settings.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings write permission required');
      }

      const { poolId } = request.params as { poolId: string };

      const activeAllocations = await prisma.ipAllocation.count({
        where: { poolId },
      });

      if (activeAllocations > 0) {
        return apiError(reply, 409, ErrorCodes.ADMIN_IP_POOL_IN_USE, 'Pool has active allocations');
      }

      // Get pool info before deletion for agent notification
      const pool = await prisma.ipPool.findUnique({
        where: { id: poolId },
      });

      await prisma.ipPool.delete({ where: { id: poolId } });

      // Wait for agent ack so panel knows CNI delete succeeded/failed.
      if (pool) {
        const wsGateway = app.wsGateway;
        if (wsGateway?.requestFromAgent) {
          try {
            const agentResult = await wsGateway.requestFromAgent(pool.nodeId, {
              type: 'delete_network',
              networkName: pool.networkName,
            }, 30000);
            if (agentResult && agentResult.success === false) {
              captureSystemError({
                level: 'warn',
                component: 'AdminRoutes',
                message: `Agent failed to delete network: ${agentResult.error || 'unknown'}`,
                metadata: { nodeId: pool.nodeId, error: agentResult.error },
              }).catch(() => {});
              console.error(`Agent failed to delete network on ${pool.nodeId}:`, agentResult.error);
            }
          } catch (err: any) {
            captureSystemError({
              level: 'warn',
              component: 'AdminRoutes',
              message: `Failed to delete network on agent ${pool.nodeId}: ${err?.message || err}`,
              stack: err?.stack,
              metadata: { nodeId: pool.nodeId, error: err?.message },
            }).catch(() => {});
            console.error(`Failed to delete network on agent ${pool.nodeId}:`, err);
          }
        }
      }

      reply.send({ success: true });

      // Broadcast ip_pool_deleted event
      const wsGatewayIpPoolDeleted = (app as any).wsGateway;
      if (wsGatewayIpPoolDeleted?.pushToAdminSubscribers) {
        wsGatewayIpPoolDeleted.pushToAdminSubscribers('ip_pool_deleted', {
          type: 'ip_pool_deleted',
          poolId,
          deletedBy: user.userId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );

  // Database hosts: list
  app.get(
    '/database-hosts',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {

      if (!(checkPerm(request, 'settings.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings read permission required');
      }

      const hosts = await prisma.databaseHost.findMany({
        orderBy: { createdAt: 'desc' },
        omit: { password: true },
        include: { _count: { select: { databases: true } } },
      });

      return reply.send(serialize({ success: true, data: hosts }));
    }
  );

  // Database hosts: create
  app.post(
    '/database-hosts',
    { preHandler: authenticate, schema: { summary: 'Create a database host', description: 'Register a database host.', tags: ['Admin'], response: { 201: { type: 'object', additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;

      if (!(checkPerm(request, 'settings.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings write permission required');
      }

      const { name, host, port, username, password, engine, database } = request.body as {
        name: string;
        host: string;
        port?: number;
        username: string;
        password: string;
        engine?: string;
        database?: string;
      };

      if (!name || !host || !username || !password) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'name, host, username, and password are required');
      }

      if (name.trim().length < 3) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'name must be at least 3 characters', {
          params: { min: 3 },
        });
      }

      if (port !== undefined && (port <= 0 || port > 65535)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'port must be between 1 and 65535', {
          params: { min: 1, max: 65535 },
        });
      }

      const validEngines = ['mysql', 'postgresql', 'postgres'];
      const resolvedEngine = engine?.toLowerCase();
      if (resolvedEngine && !validEngines.includes(resolvedEngine)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, `engine must be one of: ${validEngines.join(', ')}`, {
          params: { engines: validEngines.join(', ') },
        });
      }

      const trimmedHost = host.trim();
      if (!/^[a-z0-9.-]+$/i.test(trimmedHost)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'host must be a valid hostname or IP');
      }

      try {
        const created = await prisma.databaseHost.create({
          data: {
            name: name.trim(),
            host: trimmedHost,
            port: port ?? (resolvedEngine === 'postgresql' || resolvedEngine === 'postgres' ? 5432 : 3306),
            username: username.trim(),
            password: encryptAtRest(password) as string,
            engine: resolvedEngine === 'postgres' ? 'postgresql' : (resolvedEngine || 'mysql'),
            database: database?.trim() || (resolvedEngine === 'postgresql' || resolvedEngine === 'postgres' ? 'postgres' : undefined),
          },
          omit: { password: true },
        });

        await createAuditLog(user.userId, {
        request,
          action: 'database.host.create',
          resource: 'database_host',
          resourceId: created.id,
          details: { name: created.name, host: created.host, port: created.port, engine: created.engine, username: created.username },
        });

        // Broadcast database_host_created event
        const dbHostCreatedEvent = {
          type: 'database_host_created',
          hostId: created.id,
          hostName: created.name,
          createdBy: user.userId,
          timestamp: new Date().toISOString(),
        };
        const wsGatewayDbHostCreated = (app as any).wsGateway;
        if (wsGatewayDbHostCreated?.pushToAdminSubscribers) {
          wsGatewayDbHostCreated.pushToAdminSubscribers('database_host_created', dbHostCreatedEvent);
        }

        return reply.status(201).send({ success: true, data: created });
      } catch (error: any) {
        return apiError(reply, 409, ErrorCodes.ADMIN_DATABASE_HOST_NAME_TAKEN, 'Database host name already exists');
      }
    }
  );

  // Database hosts: update
  app.put(
    '/database-hosts/:hostId',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;

      if (!(checkPerm(request, 'settings.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings write permission required');
      }

      const { hostId } = request.params as { hostId: string };
      const { name, host, port, username, password, engine, database } = request.body as {
        name?: string;
        host?: string;
        port?: number;
        username?: string;
        password?: string;
        engine?: string;
        database?: string;
      };

      const existing = await prisma.databaseHost.findUnique({
        where: { id: hostId },
        omit: { password: false },
      });

      if (!existing) {
        return apiError(reply, 404, ErrorCodes.ADMIN_DATABASE_HOST_NOT_FOUND, 'Database host not found');
      }

      if (name !== undefined && name.trim().length < 3) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'name must be at least 3 characters', {
          params: { min: 3 },
        });
      }

      if (port !== undefined && (port <= 0 || port > 65535)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'port must be between 1 and 65535', {
          params: { min: 1, max: 65535 },
        });
      }

      const validEngines = ['mysql', 'postgresql', 'postgres'];
      const resolvedEngine = engine?.toLowerCase();
      if (resolvedEngine && !validEngines.includes(resolvedEngine)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, `engine must be one of: ${validEngines.join(', ')}`, {
          params: { engines: validEngines.join(', ') },
        });
      }

      if (host !== undefined) {
        const trimmedHost = host.trim();
        if (!/^[a-z0-9.-]+$/i.test(trimmedHost)) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'host must be a valid hostname or IP');
        }
      }

      try {
        // Password preservation: the list endpoints never return the plaintext
        // password, so a masked or empty value must keep the stored password.
        // Secrets are stored encrypted at rest; re-encrypt when unchanged.
        const existingPlainPassword =
          password === undefined || password === '' || password === SECRET_MASK
            ? (decryptAtRest(existing.password) as string | null)
            : password;
        const passwordToStore = encryptAtRest(existingPlainPassword ?? '') as string;
        const updated = await prisma.databaseHost.update({
          where: { id: hostId },
          data: {
            name: name !== undefined ? name.trim() : existing.name,
            host: host !== undefined ? host.trim() : existing.host,
            port: port ?? existing.port,
            username: username !== undefined ? username.trim() : existing.username,
            password: passwordToStore,
            engine: resolvedEngine === 'postgres' ? 'postgresql' : (resolvedEngine || existing.engine),
            database: database !== undefined ? database.trim() : existing.database,
          },
          omit: { password: true },
        });

        await createAuditLog(user.userId, {
        request,
          action: 'database.host.update',
          resource: 'database_host',
          resourceId: updated.id,
          details: { name: updated.name, host: updated.host, port: updated.port, engine: updated.engine, username: updated.username },
        });

        // Broadcast database_host_updated event
        const dbHostUpdatedEvent = {
          type: 'database_host_updated',
          hostId: updated.id,
          updatedBy: user.userId,
          timestamp: new Date().toISOString(),
        };
        const wsGatewayDbHostUpdated = (app as any).wsGateway;
        if (wsGatewayDbHostUpdated?.pushToAdminSubscribers) {
          wsGatewayDbHostUpdated.pushToAdminSubscribers('database_host_updated', dbHostUpdatedEvent);
        }

        return reply.send(serialize({ success: true, data: updated }));
      } catch (error: any) {
        return apiError(reply, 409, ErrorCodes.ADMIN_DATABASE_HOST_NAME_TAKEN, 'Database host name already exists');
      }
    }
  );

  // Database hosts: delete
  app.delete(
    '/database-hosts/:hostId',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;

      if (!(checkPerm(request, 'settings.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings write permission required');
      }

      const { hostId } = request.params as { hostId: string };

      const databasesCount = await prisma.serverDatabase.count({
        where: { hostId },
      });

      if (databasesCount > 0) {
        return apiError(reply, 409, ErrorCodes.ADMIN_DATABASE_HOST_IN_USE, 'Database host has active databases');
      }

      const deleted = await prisma.databaseHost.delete({ where: { id: hostId } });

      await createAuditLog(user.userId, {
        request,
        action: 'database.host.delete',
        resource: 'database_host',
        resourceId: hostId,
        details: { name: deleted.name },
      });

      reply.send({ success: true });

      // Broadcast database_host_deleted event
      const dbHostDeletedEvent = {
        type: 'database_host_deleted',
        hostId,
        deletedBy: user.userId,
        timestamp: new Date().toISOString(),
      };
      const wsGatewayDbHostDeleted = (app as any).wsGateway;
      if (wsGatewayDbHostDeleted?.pushToAdminSubscribers) {
        wsGatewayDbHostDeleted.pushToAdminSubscribers('database_host_deleted', dbHostDeletedEvent);
      }

      return reply;
    }
  );

  // Database host: test connection (ping)
  app.get(
    '/database-hosts/:hostId/ping',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      // The probe opens an authenticated connection with the stored password
      // and reports server version and schema layout — read-only, so settings.read.
      if (!(checkPerm(request, 'settings.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings read permission required');
      }

      const { hostId } = request.params as { hostId: string };
      const host = await prisma.databaseHost.findUnique({
        where: { id: hostId },
        omit: { password: false },
      });
      if (!host) {
        return apiError(reply, 404, ErrorCodes.ADMIN_DATABASE_HOST_NOT_FOUND, 'Database host not found');
      }

      const engine = host.engine || 'mysql';
      const start = Date.now();

      try {
        if (engine === 'postgresql' || engine === 'postgres') {
          // PostgreSQL connection test
          const { Client } = await import('pg');
          const client = new Client({
            host: host.host,
            port: host.port,
            user: host.username,
            password: host.password,
            database: host.database || 'postgres',
            connectionTimeoutMillis: 5000,
          });

          await client.connect();

          const versionResult = await client.query('SELECT version() AS version');
          const dbResult = await client.query(
            "SELECT COUNT(*)::int AS count FROM pg_database WHERE datistemplate = false AND datname NOT IN ('postgres')"
          );
          const tableResult = await client.query(
            "SELECT COUNT(*)::int AS count FROM information_schema.tables WHERE table_schema NOT IN ('information_schema', 'pg_catalog')"
          );

          await client.end();
          const latency = Date.now() - start;

          return reply.send(serialize({
            success: true,
            data: {
              connected: true,
              latency,
              version: versionResult.rows?.[0]?.version || null,
              databaseCount: dbResult.rows?.[0]?.count ?? 0,
              tableCount: tableResult.rows?.[0]?.count ?? 0,
              engine: 'postgresql',
            },
          }));
        } else {
          // MySQL connection test
          const mysql = await import('mysql2/promise');
          const connection = await mysql.createConnection({
            host: host.host,
            port: host.port,
            user: host.username,
            password: host.password,
            connectTimeout: 5000,
          });

          const [versionRows] = await connection.query('SELECT VERSION() AS version') as any;
          const [dbRows] = await connection.query(
            "SELECT COUNT(*) AS count FROM information_schema.schemata WHERE schema_name NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')"
          ) as any;
          const [tableRows] = await connection.query(
            "SELECT COUNT(*) AS count FROM information_schema.tables WHERE table_schema NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')"
          ) as any;

          await connection.end();
          const latency = Date.now() - start;

          return reply.send(serialize({
            success: true,
            data: {
              connected: true,
              latency,
              version: versionRows?.[0]?.version || null,
              databaseCount: Number(dbRows?.[0]?.count ?? 0),
              tableCount: Number(tableRows?.[0]?.count ?? 0),
              engine: 'mysql',
            },
          }));
        }
      } catch (err: any) {
        const latency = Date.now() - start;
        return reply.send(serialize({
          success: true,
          data: {
            connected: false,
            latency,
            error: err.message || 'Connection failed',
            version: null,
            databaseCount: 0,
            tableCount: 0,
            engine,
          },
        }));
      }
    },
  );

  // Catalyst internal database status
  app.get(
    '/db-status',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(checkPerm(request, 'settings.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings read permission required');
      }

      const start = Date.now();
      try {
        const dbHealthy = await prisma.$queryRaw`SELECT 1`.then(() => true).catch(() => false);
        const latency = Date.now() - start;

        // Count tables in the Catalyst database
        const tableCount = await prisma.$queryRaw`SELECT COUNT(*)::int AS count FROM information_schema.tables WHERE table_schema = 'public'` as any;

        // Get database size
        const dbSize = await prisma.$queryRaw`SELECT pg_database_size(current_database())::bigint AS size` as any;

        // Get active connections count
        const connections = await prisma.$queryRaw`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database()` as any;

        // Count rows per major table
        const [users, servers, nodes, sessions] = await Promise.all([
          prisma.user.count(),
          prisma.server.count(),
          prisma.node.count(),
          prisma.session.count(),
        ]);

        return reply.send(serialize({
          success: true,
          data: {
            connected: dbHealthy,
            latency,
            engine: 'postgresql',
            tableCount: tableCount?.[0]?.count ?? 0,
            sizeBytes: Number(dbSize?.[0]?.size ?? 0),
            activeConnections: Number(connections?.[0]?.count ?? 0),
            rowCounts: { users, servers, nodes, sessions },
          },
        }));
      } catch (err: any) {
        return reply.send(serialize({
          success: true,
          data: {
            connected: false,
            latency: Date.now() - start,
            engine: 'postgresql',
            error: err.message || 'Connection failed',
            tableCount: 0,
            sizeBytes: 0,
            activeConnections: 0,
            rowCounts: { users: 0, servers: 0, nodes: 0, sessions: 0 },
          },
        }));
      }
    },
  );
}
