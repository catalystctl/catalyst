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
import { captureSystemError } from '../services/error-logger.js';
import { describeError } from '../utils/describe-error.js';
import { ErrorCodes } from '../shared-types.js';
import { openSseStream, formatSse as formatSseMessage } from '../utils/sse.js';
import { apiError } from "../lib/http-error.js";
import { registerSseHeartbeat } from '../lib/sse-heartbeat.js';
import { evaluateServerAction } from '../lib/rbac/check.js';
import { resolveRequestPrincipal } from '../lib/rbac/request.js';
import { isSuspensionEnforced } from '../config.js';

interface ConsoleCommandBody {
  command: string;
}

export function consoleStreamRoutes(app: FastifyInstance, wsGateway: WebSocketGateway) {
  // ── SSE Stream ─────────────────────────────────────────────────────────────

  app.get<{ Params: { serverId: string } }>(
    '/:serverId/console/stream',
    {
      onRequest: [(app as any).authenticate],
      // SSE streams are long-lived; per-user rate limits are checked via auth.
      // Target-aware route: the in-handler canServer check on the request
      // principal (user AND API-key ceiling on this server) is the gate.
      config: { rateLimit: false, requiredPermission: null, keyScopeExemptReason: 'target-aware console.read via request principal' },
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

      const server = await prisma.server.findUnique({
        where: { id: serverId },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, 'Server not found');

      }

      // Console output is read-only and explicitly remains available while
      // suspended; invisible servers are masked before the permission check.
      const principal = await resolveRequestPrincipal(request);
      const failure = evaluateServerAction(principal, server, ['console.read'], { allowSuspended: true });
      if (failure === 'not_found') {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, 'Server not found');
      }
      if (failure === 'forbidden') {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Access denied');
      }
      if (failure === 'suspended') {
        return apiError(reply, 423, ErrorCodes.SERVER_SUSPENDED, 'Server is suspended');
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

      // Keep-alive heartbeat via the single process-wide SSE heartbeat timer.
      // Touch the subscriber so the backend sweep knows this connection is
      // still alive even when the agent is offline and no console data flows.
      const unregisterHeartbeat = registerSseHeartbeat({
        comment: (text) => sse.comment(text),
        push: (event, data) => sse.push(event, data),
        touch,
      });

      // Clean up when client disconnects (browser close, tab switch, network loss)
      request.raw.on('close', () => {
        unregisterHeartbeat();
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
      // Target-aware route: the in-handler canServer check on the request
      // principal (user AND API-key ceiling on this server) is the gate.
      config: { requiredPermission: null, keyScopeExemptReason: 'target-aware console.write via request principal' },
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
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, 'Server not found');

      }

      // Console write is a write channel: admin.read must not authorize
      // command input. Visibility, permission, then suspension are evaluated
      // together so an invisible or unauthorized server cannot probe 423.
      const principal = await resolveRequestPrincipal(request);
      const failure = evaluateServerAction(principal, server, ['console.write'], {
        suspensionEnforced: isSuspensionEnforced(),
      });
      if (failure === 'not_found') {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, 'Server not found');
      }
      if (failure === 'forbidden') {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, ErrorCodes.PERMISSION_DENIED);
      }
      if (failure === 'suspended') {
        return apiError(reply, 423, ErrorCodes.SERVER_SUSPENDED, 'Server is suspended');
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
        const status = err?.code === 403 || err?.code === 404 || err?.code === 423 ? err.code : 500;
        const code = status === 404
          ? ErrorCodes.SERVER_NOT_FOUND
          : status === 403
            ? ErrorCodes.PERMISSION_DENIED
            : status === 423
              ? ErrorCodes.SERVER_SUSPENDED
              : ErrorCodes.AGENT_COMMAND_FAILED;
        return apiError(reply, status, code, status === 500 ? describeError(err) || 'Failed to send command' : err.message);
      }
    },
  );
}
