/**
 * SSE (Server-Sent Events) console streaming endpoint.
 *
 * Architecture:
 *   - GET  /api/servers/:serverId/console/stream  → SSE stream (real-time output)
 *   - POST /api/servers/:serverId/console/command  → Send command (HTTP)
 *
 * Why SSE over WebSocket?
 *   - HTTP/2 native, works through all proxies and load balancers out of the box
 *   - Automatic browser reconnection with EventSource API
 *   - Simpler connection lifecycle — no WebSocket handshake complexity
 *   - Works over HTTP/3 natively
 *   - Easy to debug with curl: curl -N http://localhost:3000/api/servers/xxx/console/stream
 */
import type { FastifyInstance } from 'fastify';
import type { WebSocketGateway } from '../websocket/gateway.js';
import { prisma } from '../db.js';
import { hasNodeAccess } from '../lib/permissions.js';
import { captureSystemError } from '../services/error-logger.js';
import { describeError } from '../utils/describe-error.js';
import { ErrorCodes } from '../shared-types.js';
import { checkIsAdmin, enforceKeyScope } from './servers/_helpers.js';
import { openSseStream, formatSse as formatSseMessage } from '../utils/sse.js';
import { apiError } from "../lib/http-error.js";

interface ConsoleCommandBody {
  command: string;
}

export function consoleStreamRoutes(app: FastifyInstance, wsGateway: WebSocketGateway) {
  // ── SSE Stream ─────────────────────────────────────────────────────────────

  app.get<{ Params: { serverId: string } }>(
    '/:serverId/console/stream',
    {
      onRequest: [(app as any).authenticate],
      config: { rateLimit: false }, // SSE streams are long-lived; per-user rate limits are checked via auth
      schema: {
        summary: 'Stream server console output',
        tags: ['Console'],
        produces: ['text/event-stream'],
        params: { type: 'object', required: ['serverId'], properties: { serverId: { type: 'string' } } },
        response: { 200: { type: 'string' }, 401: { type: 'object', additionalProperties: true }, 403: { type: 'object', additionalProperties: true }, 404: { type: 'object', additionalProperties: true }, 503: { type: 'object', additionalProperties: true } },
      },
    },
    async (request, reply) => {
      const { serverId } = request.params;
      const userId = request.user?.userId;

      if (!userId) {
        return apiError(reply, 401, ErrorCodes.AUTH_REQUIRED, 'Unauthorized');

      }

      // Check server access with proper permission checks
      const server = await prisma.server.findUnique({
        where: { id: serverId },
        include: {
          access: { select: { userId: true, permissions: true } },
        },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, 'Server not found');

      }

      const access = server.access.find((a) => a.userId === userId);
      const hasConsoleRead = access?.permissions?.includes('console.read');
      const isOwner = server.ownerId === userId;
      const isAdmin = checkIsAdmin(request, 'admin.read');
      // Server-scoped resolution: global roles + RoleServerGrant +
      // RoleNodeGrant rows covering this server (mirrors
      // getEffectiveServerPermissions / decideServerAccess).
      const { resolveServerPermissions } = await import('../lib/permissions-catalog.js');
      const rolePerms = await resolveServerPermissions(userId, serverId, server.nodeId);
      const hasRoleConsoleRead = rolePerms.includes('console.read');
      // SECURITY: bare node assignment must not grant console read/write for
      // every server on the node — require the node.server_manage pairing
      // (legacy node.update split value still satisfies raw-includes
      // checks; decideServerAccess node-manage contract).
      const hasNodeAccessResult =
        (await hasNodeAccess(prisma, userId, server.nodeId)) &&
        (rolePerms.includes('node.server_manage') || rolePerms.includes('node.update'));

      if (!isOwner && !hasConsoleRead && !isAdmin && !hasNodeAccessResult && !hasRoleConsoleRead) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Access denied');

      }

      // API-key scope ceiling: the key itself must hold console.read even
      // when its owner has console access (sessions carry no apiKeyId).
      if (!enforceKeyScope(request.user, 'console.read')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Access denied');

      }

      // Cap check before hijacking so we can still send a JSON 503.
      // Per-worker cap (registry is process-local).
      const MAX_SSE_CONSOLE_PER_SERVER = 50;
      if (wsGateway.getSseSubscriberCount(serverId) >= MAX_SSE_CONSOLE_PER_SERVER) {
        return apiError(reply, 503, ErrorCodes.CONSOLE_VIEWER_LIMIT_REACHED, 'Too many console viewers. Please try again later.');

      }

      const sse = openSseStream(request, reply);
      sse.comment('connected');
      sse.push('connected', { serverId, timestamp: new Date().toISOString() });

      // Register SSE subscriber — pushes events to this HTTP connection
      let unsubscribe: () => void;
      let touch: () => void;
      try {
        ({ unsubscribe, touch } = wsGateway.addSseSubscriber(serverId, (event, data) => {
          // data may already be a JSON string from the gateway
          sse.write(formatSseMessage(event, data));
        }, userId, () => {
          try {
            request.raw.destroy();
          } catch { /* socket already gone */ }
        }));
      } catch {
        // Cap TOCTOU: the registry filled between the pre-check and here.
        // Notify and destroy the socket so the browser doesn't sit on a
        // silent open stream.
        try {
          sse.push('error', {
            type: 'error',
            error: ErrorCodes.CONSOLE_VIEWER_LIMIT_REACHED,
            code: ErrorCodes.CONSOLE_VIEWER_LIMIT_REACHED,
            timestamp: Date.now(),
          });
        } catch { /* socket already gone */ }
        request.raw.destroy();
        return;
      }

      // Keep-alive heartbeat every 25s (below most proxy 30s timeouts)
      const heartbeat = setInterval(() => {
        try {
          sse.comment('heartbeat');
          // Named-event heartbeat: the FE half-open watchdog (P2.5) waits on a
          // dispatched event, which an SSE comment can never produce.
          sse.push('ping', { t: Date.now() });
          // Touch the subscriber so the backend sweep knows this connection is
          // still alive even when the agent is offline and no console data is
          // flowing. Without this, subscribers are deleted after 5 min of agent
          // downtime, creating a zombie SSE connection that receives heartbeats
          // but no actual console output.
          touch();
        } catch {
          // Connection already dead
          clearInterval(heartbeat);
        }
      }, 25_000);

      // Clean up when client disconnects (browser close, tab switch, network loss)
      request.raw.on('close', () => {
        clearInterval(heartbeat);
        unsubscribe();
      });

      // Don't close the Fastify reply — let it stream until the client disconnects.
      // Returning here would close the response prematurely.
    },
  );

  // ── Command Input ──────────────────────────────────────────────────────────

  app.post<{ Params: { serverId: string }; Body: ConsoleCommandBody }>(
    '/:serverId/console/command',
    {
      onRequest: [(app as any).authenticate],
      schema: {
        summary: 'Send a console command',
        tags: ['Console'],
        params: { type: 'object', required: ['serverId'], properties: { serverId: { type: 'string' } } },
        body: { type: 'object', required: ['command'], properties: { command: { type: 'string', minLength: 1, maxLength: 4096 } } },
        response: { 202: { type: 'object', additionalProperties: true }, 400: { type: 'object', additionalProperties: true }, 403: { type: 'object', additionalProperties: true }, 404: { type: 'object', additionalProperties: true }, 500: { type: 'object', additionalProperties: true } },
      },
    },
    async (request, reply) => {
      const { serverId } = request.params;
      const { command } = request.body ?? {};
      const userId = request.user?.userId;

      if (!command || typeof command !== 'string' || !command.trim()) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Command is required');

      }

      const trimmed = command.trim();
      if (trimmed.length > 4096) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Command exceeds maximum length (4096 characters)');

      }

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        include: {
          access: { select: { userId: true, permissions: true } },
        },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, 'Server not found');

      }

      // Console write is a write channel: admin requires admin.write
      // (matches the gateway re-check in sendConsoleCommand). admin.read
      // must never authorize command injection.
      const isAdmin = checkIsAdmin(request, 'admin.write');
      const access = server.access.find((a) => a.userId === userId);
      // Server-scoped resolution: global roles + RoleServerGrant +
      // RoleNodeGrant rows covering this server.
      const { resolveServerPermissions } = await import('../lib/permissions-catalog.js');
      const rolePerms = await resolveServerPermissions(userId, serverId, server.nodeId);
      // SECURITY: bare node assignment must not grant console read/write for
      // every server on the node — require the node.server_manage pairing
      // (legacy node.update split value still satisfies raw-includes
      // checks; decideServerAccess node-manage contract).
      const hasNodeAccessResult =
        (await hasNodeAccess(prisma, userId, server.nodeId)) &&
        (rolePerms.includes('node.server_manage') || rolePerms.includes('node.update'));
      const hasRoleConsoleWrite = rolePerms.includes('console.write');
      const hasWritePermission =
        access?.permissions?.includes('console.write') ||
        server.ownerId === userId ||
        isAdmin ||
        hasNodeAccessResult ||
        hasRoleConsoleWrite;

      if (!hasWritePermission) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, ErrorCodes.PERMISSION_DENIED);

      }

      // API-key scope ceiling for the write channel: the key itself must
      // hold console.write even when its owner does.
      if (!enforceKeyScope(request.user, 'console.write')) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, ErrorCodes.PERMISSION_DENIED);

      }

      if (server.suspendedAt) {
        return apiError(reply, 403, ErrorCodes.SERVER_SUSPENDED, 'Server is suspended');

      }

      // Forward the command to the agent via the WebSocket gateway
      // The gateway handles rate limiting, authentication, and routing to the agent
      const payload = trimmed.endsWith('\n') ? trimmed : `${trimmed}\n`;

      try {
        // request.user carries the API-key scope when key-authenticated; the
        // gateway re-checks it alongside its own user-level permission gate.
        await wsGateway.sendConsoleCommand(serverId, userId, payload, request.user);
        return reply.status(202).send({ success: true, timestamp: new Date().toISOString() });
      } catch (err: any) {
        app.log.error({ err, serverId, userId }, 'Failed to send console command via SSE route');
        captureSystemError({
          level: 'error',
          component: 'ConsoleStream',
          message: describeError(err) || 'Failed to send console command via SSE route',
          stack: err.stack,
          metadata: { serverId, userId },
        }).catch(() => {});
        return apiError(reply, 500, ErrorCodes.AGENT_COMMAND_FAILED, describeError(err) || 'Failed to send command');
      }
    },
  );
}
