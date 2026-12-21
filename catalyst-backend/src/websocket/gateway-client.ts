
import {resolveSessionUserFromHeaders} from "../lib/session-user.js";
import type {WsEvent} from "../shared-types.js";
import {ErrorCodes} from "../shared-types.js";
import {captureSystemError} from "../services/error-logger.js";
import {isSuspensionEnforced} from "../config.js";
import {resolvePrincipal} from "../lib/rbac/resolver.js";
import {canServer, evaluateServerAction, type ServerActionFailure} from "../lib/rbac/check.js";
import {GatewayAgent} from './gateway-agent.js';
import type {} from './gateway-api.js';
import {GatewayBase} from './gateway-base.js';


function sendServerActionError(
  socket: { readyState: number; send: (data: string) => void },
  serverId: string | undefined,
  failure: ServerActionFailure,
): void {
  if (socket.readyState !== 1) return;
  const code = failure === 'not_found'
    ? ErrorCodes.SERVER_NOT_FOUND
    : failure === 'suspended'
      ? ErrorCodes.SERVER_SUSPENDED
      : ErrorCodes.PERMISSION_DENIED;
  socket.send(JSON.stringify({ type: 'error', error: code, code, serverId }));
}

interface GatewayClientRefs {

  allowConsoleCommand(clientId: string): boolean;
  requestConsoleStream(serverId: string, serverUuid: string): Promise<void>;
  sendToAgent(nodeId: string, message: unknown): Promise<boolean> ;
}

export class GatewayClient extends GatewayAgent {
  async handleClientMessage(clientId: string, data: any) {
    try {
      // Enforce maximum message size limit to prevent memory exhaustion
      const MAX_MESSAGE_BYTES = 1024 * 1024; // 1MB max
      if (data && Buffer.byteLength(data) > MAX_MESSAGE_BYTES) {
        this.logger.warn({ clientId, size: Buffer.byteLength(data) }, "Client message exceeds 1MB limit");
        const client = this.clients.get(clientId);
        if (client?.socket?.readyState === 1) {
          client.socket.close();
        }
        return;
      }

      const message = JSON.parse(data.toString());
      const client = this.clients.get(clientId);

      if (!client) {
        this.logger.warn({ clientId }, "Received message for unknown client");
        return;
      }

      // Per-connection message rate limit (handshakes included, so pre-auth
      // floods cost the same as post-auth floods).
      const nowMs = Date.now();
      const limiter = this.clientMessageCounters.get(clientId);
      if (!limiter || nowMs >= limiter.resetAt) {
        this.clientMessageCounters.set(clientId, {
          count: 1,
          resetAt: nowMs + GatewayBase.CLIENT_MESSAGE_LIMIT.windowMs,
        });
      } else if (limiter.count >= GatewayBase.CLIENT_MESSAGE_LIMIT.max) {
        this.logger.debug({ clientId }, "Client message rate limit exceeded");
        return;
      } else {
        limiter.count += 1;
      }

      this.logger.debug({ clientId, type: message.type, authenticated: client.authenticated }, "Received client message");

      if (message.type === "client_handshake") {
        // If already authenticated via cookies, just acknowledge
        if (client.authenticated) {
          this.logger.info({ clientId, userId: client.userId }, "Client already authenticated via cookie");
          return;
        }
        
        this.logger.info({ clientId, hasToken: Boolean(message.token) }, "Received client_handshake");
        const token = typeof message.token === "string" ? message.token : "";
        if (!token) {
          this.logger.warn({ clientId }, "client_handshake missing token and no cookie auth");
          client.socket.close();
          this.forgetClient(clientId);
          this.updateConnectionMetrics();
          return;
        }
        const handshakeResolution = await resolveSessionUserFromHeaders(
          new Headers({ authorization: `Bearer ${token}` }),
        );
        if (!handshakeResolution.ok) {
          if (
            handshakeResolution.reason === 'ACCOUNT_BANNED' ||
            handshakeResolution.reason === 'ACCOUNT_LOCKED'
          ) {
            client.socket.send(JSON.stringify({
              type: 'error',
              error: handshakeResolution.reason === 'ACCOUNT_BANNED' ? 'Account is banned' : 'Account is locked',
              code: handshakeResolution.reason,
            }));
          }
          this.logger.warn({ clientId, reason: handshakeResolution.reason }, "client_handshake rejected");
          client.socket.close();
          this.forgetClient(clientId);
          this.updateConnectionMetrics();
          return;
        }
        const sessionUserId = handshakeResolution.user.userId;
        // Enforce the same per-user connection cap as the cookie path so the
        // token path cannot bypass MAX_CLIENT_CONNECTIONS_PER_USER.
        let userConnections = 0;
        for (const [, c] of this.clients) {
          if (c.authenticated && c.userId === sessionUserId) userConnections += 1;
        }
        if (userConnections >= this.MAX_CONNECTIONS_PER_USER) {
          this.logger.warn(
            { clientId, userId: sessionUserId, connections: userConnections },
            "Client connection rejected: per-user limit reached (token handshake)",
          );
          client.socket.close();
          this.forgetClient(clientId);
          this.updateConnectionMetrics();
          return;
        }
        client.userId = sessionUserId;
        client.authenticated = true;
        client.lastAuthAt = Date.now();
        this.logger.info({ clientId, userId: sessionUserId }, "Client authenticated successfully");
        return;
      }

      if (!client.authenticated) {
        return;
      }

      // ── Plugin WebSocket handler dispatch ─────────────────────────────
      if (typeof message.type === 'string' && message.type.startsWith('plugin:')) {
        const entry = this.pluginWsHandlers.get(message.type);
        if (entry) {
          try {
            await entry.handler(message.data ?? message, clientId, client.userId);
          } catch (err) {
            captureSystemError({
              level: 'error',
              component: 'WebSocketGateway',
              message: err instanceof Error ? err.message : `Plugin WS handler error for ${message.type}`,
              stack: err instanceof Error ? err.stack : undefined,
              metadata: { messageType: message.type },
            }).catch(() => {});
            this.logger.error(err, `Plugin WS handler error for ${message.type}`);
          }
          return;
        }
        // No matching handler — fall through to other message types
      }

      if (message.type === "subscribe") {
        if (!message.serverId) {
          return;
        }
        const server = await this.prisma.server.findUnique({
          where: { id: message.serverId },
        });
        if (!server) {
          sendServerActionError(client.socket, message.serverId, 'not_found');
          return;
        }
        // Target-aware principal decision: owner implicit set, explicit
        // shares, role/node-server grants and superuser compile into one
        // check. SECURITY: a bare node assignment makes the server visible
        // but grants no console output or server events — the exact-
        // permission gate below still denies it; only the node-manage
        // pairing (node.server_manage / legacy node.update) compiles to
        // node_servers grants that satisfy it.
        const principal = await resolvePrincipal({ client: this.prisma, userId: client.userId });
        const target = { id: server.id, nodeId: server.nodeId, ownerId: server.ownerId };
        // Subscribe is read-only, so suspended servers remain observable;
        // invisible targets are masked and visible targets still need one of
        // the two read capabilities.
        const subscribeFailure = evaluateServerAction(
          principal,
          server,
          ['console.read', 'server.read'],
          { mode: 'any', allowSuspended: true },
        );
        if (subscribeFailure !== null) {
          sendServerActionError(client.socket, server.id, subscribeFailure);
          return;
        }
        const canConsoleRead = canServer(principal, "console.read", target);
        client.subscriptions.add(server.id);
        this.indexClientSubscription(clientId, server.id);
        if (canConsoleRead) {
          client.consoleSubscriptions?.add(server.id);
          await (this as unknown as GatewayClientRefs).requestConsoleStream(server.id, server.uuid);
        }
        // Request immediate metrics to avoid 30-second wait
        if (server.nodeId) {
          await (this as unknown as GatewayClientRefs).sendToAgent(server.nodeId, {
            type: "request_immediate_stats",
            serverId: server.id,
          });
        }
        return;
      }

      if (message.type === "unsubscribe") {
        if (message.serverId) {
          client.subscriptions.delete(message.serverId);
          client.consoleSubscriptions?.delete(message.serverId);
          this.unindexClientSubscription(clientId, message.serverId);
        }
        return;
      }

        if (message.type === "server_control") {
          const event: WsEvent.ServerControl = message;
          const validActions = new Set(["start", "stop", "kill", "restart", "reboot"]);
          if (!event.serverId || !validActions.has(event.action)) {
            return;
          }

        const server = await this.prisma.server.findUnique({
          where: { id: event.serverId },
        });

        if (!server) {
          return client.socket.send(
            JSON.stringify({
              type: "error",
              error: ErrorCodes.SERVER_NOT_FOUND,
              code: ErrorCodes.SERVER_NOT_FOUND,
            })
          );
        }

        // Target-aware principal decision, mirroring the REST power routes:
        // owner implicit set, shares, role/node-server grants and superuser
        // compile into one check (admin.read stays observation-only; a bare
        // node assignment grants nothing — only the node-manage pairing
        // compiles to node_servers grants). Restart requires BOTH
        // server.start and server.stop; force-kill is its own capability
        // (server.kill — legacy server.stop grants keep satisfying it through
        // the adapter's additive expansion); reboot keeps the destructive
        // server.stop mapping.
        const principal = await resolvePrincipal({ client: this.prisma, userId: client.userId });
        const powerPermissions = event.action === 'restart'
          ? ['server.start', 'server.stop']
          : [event.action === 'start'
              ? 'server.start'
              : event.action === 'kill'
                ? 'server.kill'
                : 'server.stop'];
        const powerFailure = evaluateServerAction(principal, server, powerPermissions, {
          suspensionEnforced: isSuspensionEnforced(),
        });
        if (powerFailure !== null) {
          sendServerActionError(client.socket, server.id, powerFailure);
          return;
        }

        // Route to agent
        const agent = this.agents.get(server.nodeId);
        if (agent && agent.socket.readyState === 1) {
          // SECURITY: forward an explicit whitelist only. `...event` preserved
          // every client-supplied key, and the agent honors dockerImage/image/
          // startupCommand on server_control restarts — a sub-user with only
          // server.stop could restart another tenant's server into an
          // attacker-chosen image/startup command with the victim's data
          // mounted. Power control never carries template/image payloads:
          // panel-initiated config changes use the dedicated install_server /
          // rebuild_server messages built server-side (routes/servers/power.ts).
          const whitelisted: Record<string, unknown> = {
            type: "server_control",
            serverId: event.serverId,
            action: event.action,
          };
          const maybeRequestId = (event as unknown as Record<string, unknown>)
            .requestId;
          if (typeof maybeRequestId === "string") {
            whitelisted.requestId = maybeRequestId;
          }
          // Do not forward client template.stopCommand / sendSignalTo. The
          // agent writes stopCommand to the game process stdin, so a
          // server.stop holder could run arbitrary console commands without
          // console.write. Stop policy comes from the stored template on the
          // panel-initiated power routes, not from this socket frame.
          agent.socket.send(
            JSON.stringify({
              ...whitelisted,
              serverUuid: server.uuid,
              suspended: Boolean(server.suspendedAt),
            })
          );
        } else {
          return client.socket.send(
            JSON.stringify({
              type: "error",
              error: ErrorCodes.NODE_OFFLINE,
              code: ErrorCodes.NODE_OFFLINE,
              serverId: server.id,
            })
          );
        }
      } else if (message.type === "console_input") {
          const event: WsEvent.ConsoleInput = message;
          if (!event.serverId || typeof event.data !== "string") {
            return;
          }

        const server = await this.prisma.server.findUnique({
          where: { id: event.serverId },
        });

        if (!server) {
          if (client.socket.readyState === 1) {
            client.socket.send(
              JSON.stringify({
                type: "error",
                error: ErrorCodes.SERVER_NOT_FOUND,
                code: ErrorCodes.SERVER_NOT_FOUND,
                serverId: event.serverId,
              })
            );
          }
          return;
        }

        // Target-aware principal decision: console.write on this server via
        // the owner implicit set, an explicit share, a role/node-server
        // grant, or superuser. Node assignment alone must not grant console
        // write — only the node-manage pairing compiles to node_servers
        // grants that satisfy this check.
        const principal = await resolvePrincipal({ client: this.prisma, userId: client.userId });
        const consoleFailure = evaluateServerAction(principal, server, ['console.write'], {
          suspensionEnforced: isSuspensionEnforced(),
        });
        if (consoleFailure !== null) {
          sendServerActionError(client.socket, server.id, consoleFailure);
          return;
        }
        if (
          !(this as unknown as GatewayClientRefs).allowConsoleCommand(clientId) ||
          !this.allowServerCommand(server.id) ||
          event.data.length > 4096
        ) {
          if (client.socket.readyState === 1) {
            client.socket.send(
              JSON.stringify({
                type: "console_output",
                serverId: server.id,
                stream: "system",
                data: "[Catalyst] Console input rate limit exceeded.\n",
                timestamp: Date.now(),
              })
            );
          }
          return;
        }

        // Route to agent
        const agent = this.agents.get(server.nodeId);
        this.logger.info({ 
          serverId: server.id, 
          nodeId: server.nodeId, 
          hasAgent: !!agent, 
          agentState: agent?.socket?.readyState 
        }, "Routing console_input to agent");
        if (agent && agent.socket.readyState === 1) {
          // SECURITY: forward an explicit whitelist (serverId/data + DB-derived
          // serverUuid). `...event` forwarded every client-supplied key to the
          // privileged agent; harmless today (the agent reads only these three
          // fields) but the same pattern that made server_control dangerous.
          const data = (event as unknown as Record<string, unknown>).data;
          agent.socket.send(
            JSON.stringify({
              type: "console_input",
              serverId: event.serverId,
              serverUuid: server.uuid,
              ...(typeof data === "string" ? { data } : {}),
            })
          );
          this.logger.info({ nodeId: server.nodeId }, "Console input sent to agent");
        } else if (client.socket.readyState === 1) {
          this.logger.warn({ nodeId: server.nodeId, hasAgent: !!agent }, "Agent not available for console_input");
          client.socket.send(
            JSON.stringify({
              type: "error",
              error: ErrorCodes.NODE_OFFLINE,
              code: ErrorCodes.NODE_OFFLINE,
              serverId: server.id,
            })
          );
        }
      }
    } catch (err) {
      this.logger.error(err, `Error handling client message from ${clientId}`);
      captureSystemError({
        level: 'error',
        component: 'WebSocketGateway',
        message: err instanceof Error ? err.message : `Error handling client message from ${clientId}`,
        stack: err instanceof Error ? err.stack : undefined,
        metadata: { clientId },
      }).catch(() => {});
    }
  }

}
