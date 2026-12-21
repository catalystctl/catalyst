import { prisma } from '../../db.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { ErrorCodes } from '../../shared-types.js';
import { apiError } from '../../lib/http-error.js';
import { describeError } from '../../utils/describe-error.js';
import { captureSystemError } from '../../services/error-logger.js';
import {
  collectDiagnostics,
  DIAGNOSTICS_SECTIONS,
  type DiagnosticsNodeTarget,
  type DiagnosticsSection,
  type DiagnosticsServerTarget,
} from '../../services/diagnostics/collect.js';
import { createDiagnosticsArchive } from '../../services/diagnostics/archive.js';
import { parsePagination } from './shared.js';
import type { AdminDeps } from './shared.js';

export async function registerAdminLogsRoutes(app: FastifyInstance, deps: AdminDeps) {
  const { authenticate, checkPerm } = deps;

  // Get audit logs (requires settings.read)
  app.get(
    '/audit-logs',
    {
      preHandler: authenticate,
      schema: {
        summary: 'List audit logs',
        description:
          'Paginated audit log with optional user/action/resource/date filters and a free-text `q` searched across action, resource, ids, actor and stored details.',
        tags: ['Admin'],
        querystring: {
          type: 'object',
          properties: {
            page: { type: 'integer', minimum: 1, maximum: 100000, default: 1 },
            limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
            userId: { type: 'string' },
            action: { type: 'string' },
            resource: { type: 'string' },
            from: { type: 'string' },
            to: { type: 'string' },
            q: { type: 'string' },
          },
        },
        response: { 200: { type: 'object', additionalProperties: true } },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {

      if (!(checkPerm(request, 'settings.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings read permission required');
      }

      const {
        page = 1,
        limit = 50,
        userId,
        action,
        resource,
        from,
        to,
        q,
      } = request.query as {
        page?: number;
        limit?: number;
        userId?: string;
        action?: string;
        resource?: string;
        from?: string;
        to?: string;
        q?: string;
      };

      const pagination = parsePagination(page, limit, 50);
      const { skip } = pagination;

      const where: Prisma.AuditLogWhereInput = {};
      if (userId) where.userId = userId;
      // Prefix match uses the (action, timestamp) B-tree; substring matching
      // would force a full scan. Free-text q search keeps its trigram index.
      if (action) where.action = { startsWith: action };
      if (resource) where.resource = resource;
      // Free-text search runs as one parameterized SQL predicate (including
      // the JSON details text) instead of a full-table id pre-query plus a
      // 5000-parameter IN list. The list itself is still capped to one page.
      const search = typeof q === 'string' ? q.trim() : '';
      let searchWhereSql: Prisma.Sql | null = null;
      if (search) {
        const pattern = `%${search}%`;
        const conditions: Prisma.Sql[] = [];
        if (userId) conditions.push(Prisma.sql`"userId" = ${userId}`);
        if (action) conditions.push(Prisma.sql`"action" LIKE ${`%${action}%`}`);
        if (resource) conditions.push(Prisma.sql`"resource" = ${resource}`);
        if (from || to) {
          const parsedFrom = from ? new Date(from) : undefined;
          const parsedTo = to ? new Date(to) : undefined;
          if (parsedFrom && Number.isNaN(parsedFrom.getTime())) {
            return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid from timestamp');
          }
          if (parsedTo && Number.isNaN(parsedTo.getTime())) {
            return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid to timestamp');
          }
          if (parsedFrom) conditions.push(Prisma.sql`"timestamp" >= ${parsedFrom}`);
          if (parsedTo) conditions.push(Prisma.sql`"timestamp" <= ${parsedTo}`);
        }
        conditions.push(Prisma.sql`(
          "action" ILIKE ${pattern}
          OR "resource" ILIKE ${pattern}
          OR "resourceId" ILIKE ${pattern}
          OR "userId" ILIKE ${pattern}
          OR "details"::text ILIKE ${pattern}
          OR EXISTS (
            SELECT 1 FROM "User" u
            WHERE u.id = "AuditLog"."userId"
              AND (u.username ILIKE ${pattern} OR u.email ILIKE ${pattern})
          )
        )`);
        searchWhereSql = Prisma.join(conditions, ' AND ');
      }
      if (!searchWhereSql && (from || to)) {
        const parsedFrom = from ? new Date(from) : undefined;
        const parsedTo = to ? new Date(to) : undefined;
        if (parsedFrom && Number.isNaN(parsedFrom.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid from timestamp');
        }
        if (parsedTo && Number.isNaN(parsedTo.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid to timestamp');
        }
        where.timestamp = {
          ...(parsedFrom ? { gte: parsedFrom } : {}),
          ...(parsedTo ? { lte: parsedTo } : {}),
        };
      }

      let logs: any[];
      let total: number;
      if (searchWhereSql) {
        const [idRows, countRows] = await Promise.all([
          prisma.$queryRaw<Array<{ id: string }>>`
            SELECT "id" FROM "AuditLog"
            WHERE ${searchWhereSql}
            ORDER BY "timestamp" DESC
            LIMIT ${pagination.limit} OFFSET ${skip}
          `,
          prisma.$queryRaw<Array<{ count: bigint }>>`
            SELECT COUNT(*)::bigint AS count FROM "AuditLog" WHERE ${searchWhereSql}
          `,
        ]);
        total = Number(countRows[0]?.count ?? 0);
        const ids = idRows.map((row) => row.id);
        const rows = ids.length
          ? await prisma.auditLog.findMany({
              where: { id: { in: ids } },
              include: {
                user: { select: { id: true, username: true, email: true } },
              },
            })
          : [];
        const byId = new Map(rows.map((row) => [row.id, row] as const));
        logs = ids.map((id) => byId.get(id)).filter(Boolean) as typeof rows;
      } else {
        [logs, total] = await Promise.all([
          prisma.auditLog.findMany({
            where,
            skip,
            take: pagination.limit,
            include: {
              user: {
                select: {
                  id: true,
                  username: true,
                  email: true,
                },
              },
            },
            orderBy: {
              timestamp: 'desc',
            },
          }),
          prisma.auditLog.count({ where }),
        ]);
      }

      // Expose details under both `details` and `metadata` so FE/clients never miss payload.
      return reply.send({
        logs: logs.map((log) => ({
          ...log,
          details: log.details ?? null,
          metadata: log.details ?? null,
          // Convenience top-level IP when present in details
          ipAddress:
            (log.details && typeof log.details === 'object' && !Array.isArray(log.details)
              ? ((log.details as any).ip || (log.details as any)?._request?.ip)
              : null) ?? null,
        })),
        pagination: {
           page: pagination.page,
           limit: pagination.limit,
          total,
           totalPages: Math.ceil(total / pagination.limit),
        },
      });
    }
  );

  // Export audit logs (read-only download — settings.read,
  // consistent with /system-errors/export)
  app.get(
    '/audit-logs/export',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {

      if (!(checkPerm(request, 'settings.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings read permission required');
      }

      const {
        userId,
        action,
        resource,
        from,
        to,
        format = 'csv',
      } = request.query as {
        userId?: string;
        action?: string;
        resource?: string;
        from?: string;
        to?: string;
        format?: string;
      };

      const where: Prisma.AuditLogWhereInput = {};
      if (userId) where.userId = userId;
      // Prefix match uses the (action, timestamp) B-tree; substring matching
      // would force a full scan. Free-text q search keeps its trigram index.
      if (action) where.action = { startsWith: action };
      if (resource) where.resource = resource;
      if (from || to) {
        const parsedFrom = from ? new Date(from) : undefined;
        const parsedTo = to ? new Date(to) : undefined;
        if (parsedFrom && Number.isNaN(parsedFrom.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid from timestamp');
        }
        if (parsedTo && Number.isNaN(parsedTo.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid to timestamp');
        }
        where.timestamp = {
          ...(parsedFrom ? { gte: parsedFrom } : {}),
          ...(parsedTo ? { lte: parsedTo } : {}),
        };
      }

      const logs = await prisma.auditLog.findMany({
        where,
        include: {
          user: {
            select: {
              id: true,
              username: true,
              email: true,
            },
          },
        },
        orderBy: { timestamp: 'desc' },
        take: 2000,
      });

      if (format !== 'csv' && format !== 'json') {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid export format');
      }

      if (format === 'json') {
        return reply.type('application/json').send({ logs });

      }

      const rows = ['id,timestamp,action,resource,resourceId,userId,username,email,details'];
      for (const log of logs) {
        const details = log.details ? JSON.stringify(log.details).replace(/"/g, '""') : '';
        rows.push(
          [
            log.id,
            log.timestamp.toISOString(),
            log.action,
            log.resource,
            log.resourceId ?? '',
            log.userId ?? '',
            log.user?.username ?? '',
            log.user?.email ?? '',
            `"${details}"`,
          ].join(','),
        );
      }
      return reply.type('text/csv').send(rows.join('\n'));
    }
  );

  // Get system errors (requires settings.read)
  app.get(
    '/system-errors',
    { preHandler: authenticate, schema: { summary: 'List system errors', description: 'List captured system errors with page/limit pagination.', tags: ['Admin'], querystring: { type: 'object', properties: { page: { type: 'integer', minimum: 1, maximum: 100000, default: 1 }, limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 }, level: { type: 'string' }, component: { type: 'string' }, nodeId: { type: 'string' }, resolved: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' } } }, response: { 200: { type: 'object', additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {

      if (!(checkPerm(request, 'settings.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings read permission required');
      }

      const {
        page = 1,
        limit = 50,
        level,
        component,
        nodeId,
        resolved,
        from,
        to,
      } = request.query as {
        page?: number;
        limit?: number;
        level?: string;
        component?: string;
        nodeId?: string;
        resolved?: string;
        from?: string;
        to?: string;
      };

      const pagination = parsePagination(page, limit, 50);
      const { skip } = pagination;

      const where: Prisma.SystemErrorWhereInput = {};
      if (level) where.level = level;
      if (component) where.component = { contains: component };
      if (nodeId) where.nodeId = { contains: nodeId };
      if (resolved !== undefined) where.resolved = resolved === 'true';
      if (from || to) {
        const parsedFrom = from ? new Date(from) : undefined;
        const parsedTo = to ? new Date(to) : undefined;
        if (parsedFrom && Number.isNaN(parsedFrom.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid from timestamp');
        }
        if (parsedTo && Number.isNaN(parsedTo.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid to timestamp');
        }
        where.createdAt = {
          ...(parsedFrom ? { gte: parsedFrom } : {}),
          ...(parsedTo ? { lte: parsedTo } : {}),
        };
      }

      const [errors, total] = await Promise.all([
        prisma.systemError.findMany({
          where,
          skip,
            take: pagination.limit,
          orderBy: {
            createdAt: 'desc',
          },
        }),
        prisma.systemError.count({ where }),
      ]);

      return reply.send({
        errors,
        pagination: {
          page: pagination.page,
          limit: pagination.limit,
          total,
          totalPages: Math.ceil(total / pagination.limit),
        },
      });
    }
  );

  // Export system errors (requires settings.read)
  app.get(
    '/system-errors/export',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(checkPerm(request, 'settings.read'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings read permission required');
      }

      const {
        level,
        component,
        nodeId,
        resolved,
        from,
        to,
        format = 'json',
      } = request.query as {
        level?: string;
        component?: string;
        nodeId?: string;
        resolved?: string;
        from?: string;
        to?: string;
        format?: string;
      };

      if (format !== 'json' && format !== 'markdown') {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid export format');
      }

      const where: Prisma.SystemErrorWhereInput = {};
      if (level) where.level = level;
      if (component) where.component = { contains: component };
      if (nodeId) where.nodeId = { contains: nodeId };
      if (resolved !== undefined) where.resolved = resolved === 'true';
      if (from || to) {
        const parsedFrom = from ? new Date(from) : undefined;
        const parsedTo = to ? new Date(to) : undefined;
        if (parsedFrom && Number.isNaN(parsedFrom.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid from timestamp');
        }
        if (parsedTo && Number.isNaN(parsedTo.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid to timestamp');
        }
        where.createdAt = {
          ...(parsedFrom ? { gte: parsedFrom } : {}),
          ...(parsedTo ? { lte: parsedTo } : {}),
        };
      }

      const errors = await prisma.systemError.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: 5000,
      });

      if (format === 'json') {
        return reply.send({
          exportedAt: new Date().toISOString(),
          count: errors.length,
          filters: { level, component, nodeId, resolved, from, to },
          errors,
        });

      }

      const fence = (value: string) => value.replace(/```/g, "'''");
      const lines: string[] = [];
      lines.push(`# System Errors Export`);
      lines.push(``);
      lines.push(`Exported: ${new Date().toISOString()}`);
      lines.push(`Count: ${errors.length}`);
      lines.push(``);
      for (const error of errors) {
        lines.push(`## [${error.level}] ${error.component}`);
        lines.push(`- ID: ${error.id}`);
        lines.push(`- Status: ${error.resolved ? 'Resolved' : 'Unresolved'}`);
        lines.push(`- Timestamp: ${error.createdAt.toISOString()}`);
        if (error.requestId) lines.push(`- Request ID: ${error.requestId}`);
        if (error.userId) lines.push(`- User ID: ${error.userId}`);
        if (error.nodeId) lines.push(`- Node ID: ${error.nodeId}`);
        lines.push(``);
        lines.push(`Message:`);
        lines.push('```');
        lines.push(fence(error.message));
        lines.push('```');
        if (error.stack) {
          lines.push(``);
          lines.push(`Stack:`);
          lines.push('```');
          lines.push(fence(error.stack));
          lines.push('```');
        }
        if (error.metadata && typeof error.metadata === 'object' && Object.keys(error.metadata as object).length > 0) {
          lines.push(``);
          lines.push(`Metadata:`);
          lines.push('```json');
          lines.push(fence(JSON.stringify(error.metadata, null, 2)));
          lines.push('```');
        }
        lines.push(``);
        lines.push(`---`);
        lines.push(``);
      }
      return reply.type('text/markdown').send(lines.join('\n'));
    }
  );

  // Download a full troubleshooting bundle as a redacted ZIP (requires
  // diagnostics.download — the delegated support toggle, design spec §3.1).
  // Contains panel container logs, system errors, node agent logs and per-server
  // console output for a time window. Admin-only: it crosses tenant boundaries by
  // design. Every section is best-effort — an unreachable node or a missing
  // container runtime becomes a manifest warning instead of failing the export.
  app.get(
    '/diagnostics/export',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(checkPerm(request, 'diagnostics.download'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Diagnostics download permission required');
      }

      const query = request.query as Record<string, string | undefined>;

      const now = new Date();
      let from: Date;
      let to: Date;
      if (query.from) {
        from = new Date(query.from);
        if (Number.isNaN(from.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid from timestamp');
        }
        to = query.to ? new Date(query.to) : now;
        if (Number.isNaN(to.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid to timestamp');
        }
      } else {
        const parsedHours = Number.parseInt(query.hours ?? '', 10);
        const hours = Number.isFinite(parsedHours) ? Math.min(Math.max(parsedHours, 1), 720) : 24;
        to = now;
        from = new Date(now.getTime() - hours * 3_600_000);
      }
      if (from.getTime() >= to.getTime()) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'from must be earlier than to');
      }

      if (query.redaction !== undefined && query.redaction !== 'standard' && query.redaction !== 'strict') {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid redaction mode');
      }
      const redaction = query.redaction === 'strict' ? 'strict' : 'standard';

      let sections: Set<DiagnosticsSection>;
      if (!query.sections || query.sections.trim() === '') {
        sections = new Set(DIAGNOSTICS_SECTIONS);
      } else {
        const requested = query.sections.split(',').map((value) => value.trim()).filter(Boolean);
        const invalid = requested.filter(
          (value) => !(DIAGNOSTICS_SECTIONS as readonly string[]).includes(value),
        );
        if (invalid.length > 0) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, `Invalid sections: ${invalid.join(', ')}`);
        }
        sections = new Set(requested as DiagnosticsSection[]);
      }

      // Selection helpers: `all` (default) or `none`, else an explicit id list.
      const resolveSelection = <T extends { id: string }>(
        all: T[],
        param: string | undefined,
      ): { items: T[] } | { invalid: string[] } => {
        const value = param?.trim();
        if (!value || value === 'all') return { items: all };
        if (value === 'none') return { items: [] };
        const ids = value.split(',').map((id) => id.trim()).filter(Boolean);
        const invalid = ids.filter((id) => !all.some((item) => item.id === id));
        if (invalid.length > 0) return { invalid };
        return { items: all.filter((item) => ids.includes(item.id)) };
      };

      let nodeTargets: DiagnosticsNodeTarget[] = [];
      if (sections.has('nodes')) {
        const nodes = await prisma.node.findMany({
          select: { id: true, name: true, isOnline: true },
          orderBy: { name: 'asc' },
        });
        const selection = resolveSelection(nodes, query.nodes);
        if ('invalid' in selection) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, `Unknown node ids: ${selection.invalid.join(', ')}`);
        }
        nodeTargets = selection.items.map((node) => ({
          id: node.id,
          name: node.name,
          online: node.isOnline,
        }));
      }

      let serverTargets: DiagnosticsServerTarget[] = [];
      if (sections.has('servers')) {
        const servers = await prisma.server.findMany({
          select: { id: true, name: true, uuid: true, nodeId: true },
          orderBy: { name: 'asc' },
        });
        const selection = resolveSelection(servers, query.servers);
        if ('invalid' in selection) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, `Unknown server ids: ${selection.invalid.join(', ')}`);
        }
        // Reading `.env` goes through the node agent; knowing liveness up front
        // avoids a 60s tunnel timeout per server on an offline node.
        const onlineByNode = new Map<string, boolean>();
        if (sections.has('env')) {
          const nodes = await prisma.node.findMany({ select: { id: true, isOnline: true } });
          for (const node of nodes) onlineByNode.set(node.id, node.isOnline);
        }
        serverTargets = selection.items.map((server) => ({
          id: server.id,
          name: server.name,
          uuid: server.uuid,
          nodeId: server.nodeId,
          includeEnv: true,
          nodeOnline: onlineByNode.get(server.nodeId),
        }));
      }

      let entries;
      try {
        const result = await collectDiagnostics(
          {
            prisma,
            wsGateway: (app as any).wsGateway,
            fileTunnel: (app as any).fileTunnel,
            logger: request.log,
          },
          {
            from,
            to,
            redaction,
            sections,
            nodes: nodeTargets,
            servers: serverTargets,
            actor: { userId: request.user.userId, username: request.user.username },
          },
        );
        entries = result.entries;
        for (const warning of result.manifest.warnings) {
          request.log.warn({ warning }, 'Diagnostics bundle warning');
        }
      } catch (error) {
        captureSystemError({
          level: 'error',
          component: 'AdminRoutes',
          message: `Failed to build diagnostics bundle: ${describeError(error)}`,
          stack: error instanceof Error ? error.stack : undefined,
          userId: request.user.userId,
        }).catch(() => {});
        request.log.error({ err: error }, 'Failed to build diagnostics bundle');
        return apiError(reply, 500, ErrorCodes.INTERNAL_ERROR, 'Failed to build diagnostics bundle');
      }

      const archive = createDiagnosticsArchive(entries);
      archive.on('error', (error: Error) => {
        request.log.error({ err: error }, 'Diagnostics archive stream failed');
        reply.raw.destroy(error);
      });

      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      reply.header('Content-Type', 'application/zip');
      reply.header('Content-Disposition', `attachment; filename="catalyst-diagnostics-${stamp}.zip"`);
      return reply.send(archive);
    }
  );

  // Resolve a system error (requires settings.write)
  app.post(
    '/system-errors/:id/resolve',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {

      if (!(checkPerm(request, 'settings.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings write permission required');
      }

      const { id } = request.params as { id: string };

      const error = await prisma.systemError.findUnique({ where: { id } });
      if (!error) {
        return apiError(reply, 404, ErrorCodes.ADMIN_SYSTEM_ERROR_NOT_FOUND, 'System error not found');
      }

      const updated = await prisma.systemError.update({
        where: { id },
        data: { resolved: true },
      });

      const wsGatewaySysErr = (app as any).wsGateway;
      if (wsGatewaySysErr?.pushToAdminSubscribers) {
        wsGatewaySysErr.pushToAdminSubscribers('system_error_resolved', {
          type: 'system_error_resolved',
          errorId: id,
          timestamp: new Date().toISOString(),
        });
      }

      return reply.send({ success: true, error: updated });
    }
  );

  // Resolve all matching system errors (requires settings.write)
  app.post(
    '/system-errors/resolve-all',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!(checkPerm(request, 'settings.write'))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Settings write permission required');
      }

      const { level, component, nodeId, resolved, from, to } = (request.body ?? {}) as {
        level?: string;
        component?: string;
        nodeId?: string;
        resolved?: string | boolean;
        from?: string;
        to?: string;
      };

      const where: Prisma.SystemErrorWhereInput = {};
      if (level) where.level = level;
      if (component) where.component = { contains: component };
      if (nodeId) where.nodeId = { contains: nodeId };
      if (resolved !== undefined && resolved !== '' && resolved !== null) {
        where.resolved = resolved === true || resolved === 'true';
      } else {
        where.resolved = false;
      }
      if (from || to) {
        const parsedFrom = from ? new Date(from) : undefined;
        const parsedTo = to ? new Date(to) : undefined;
        if (parsedFrom && Number.isNaN(parsedFrom.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid from timestamp');
        }
        if (parsedTo && Number.isNaN(parsedTo.getTime())) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid to timestamp');
        }
        where.createdAt = {
          ...(parsedFrom ? { gte: parsedFrom } : {}),
          ...(parsedTo ? { lte: parsedTo } : {}),
        };
      }

      // Count + a bounded sample of affected ids: never load or broadcast the
      // whole matching id set to every admin SSE subscriber.
      const { sampleIds, resolvedCount } = await prisma.$transaction(async (tx) => {
        const sample = await tx.systemError.findMany({
          where,
          select: { id: true },
          take: 100,
          orderBy: { createdAt: 'desc' },
        });
        const result = await tx.systemError.updateMany({
          where,
          data: { resolved: true },
        });
        return { sampleIds: sample.map((entry) => entry.id), resolvedCount: result.count };
      });

      const wsGatewayResolveAll = (app as any).wsGateway;
      if (wsGatewayResolveAll?.pushToAdminSubscribers) {
        wsGatewayResolveAll.pushToAdminSubscribers('system_error_resolved', {
          type: 'system_error_resolved',
          errorIds: sampleIds,
          errorIdsSample: true,
          resolvedCount,
          timestamp: new Date().toISOString(),
        });
      }

      return reply.send({ success: true, resolvedCount });
    }
  );

}
