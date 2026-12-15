
import {resolveSessionUserFromHeaders} from "../lib/session-user.js";
import type {WsEvent} from "../shared-types.js";
import {ErrorCodes} from "../shared-types.js";
import {hasNodeAccess} from "../lib/permissions.js";
import {captureSystemError} from "../services/error-logger.js";
import {isSuspensionEnforced} from "../config.js";
import {GatewayAgent} from './gateway-agent.js';
import type {} from './gateway-api.js';
import {GatewayBase} from './gateway-base.js';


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
          return;
        }
        const isAdmin = await this.userHasAdminRead(client.userId);
        const access = await this.prisma.serverAccess.findUnique({
          where: { userId_serverId: { userId: client.userId, serverId: server.id } },
        });
        // Server-scoped role permissions: global roles + RoleServerGrant +
        // RoleNodeGrant rows covering this server (mirrors the REST checks).
        const rolePerms = await this.getUserServerRolePermissions(
          client.userId,
          server.id,
          server.nodeId,
        );
        // SECURITY: a bare node assignment must not grant console output or
        // server event visibility for every server on the node — require the
        // node.server_manage pairing (legacy node.update split value still
        // satisfies raw-includes checks) — same contract as server_control
        // authorization and routes/backups.ts.
        const nodeAccess =
          (await hasNodeAccess(this.prisma, client.userId, server.nodeId)) &&
          (rolePerms.includes("node.server_manage") || rolePerms.includes("node.update"));
        const roleCanServerRead =
          rolePerms.includes("server.read") ||
          rolePerms.includes("admin.write") ||
          rolePerms.includes("*");
        const roleCanConsoleRead = rolePerms.includes("console.read");
        if (
          !access &&
          server.ownerId !== client.userId &&
          !isAdmin &&
          !nodeAccess &&
          !roleCanServerRead &&
          !roleCanConsoleRead
        ) {
          if (client.socket.readyState === 1) {
            client.socket.send(
              JSON.stringify({
                type: "error",
                error: ErrorCodes.PERMISSION_DENIED,
                code: ErrorCodes.PERMISSION_DENIED,
                serverId: server.id,
              })
            );
          }
          return;
        }
        const isOwner = server.ownerId === client.userId;
        const canConsoleRead =
          isOwner || isAdmin || nodeAccess || roleCanConsoleRead || access?.permissions?.includes("console.read");
        const canServerRead =
          isOwner || isAdmin || nodeAccess || roleCanServerRead || access?.permissions?.includes("server.read");
        if (!canConsoleRead && !canServerRead) {
          if (client.socket.readyState === 1) {
            client.socket.send(
              JSON.stringify({
                type: "error",
                error: ErrorCodes.PERMISSION_DENIED,
                code: ErrorCodes.PERMISSION_DENIED,
                serverId: server.id,
              })
            );
          }
          return;
        }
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

        // Verify permission
        const access = await this.prisma.serverAccess.findUnique({
          where: {
            userId_serverId: { userId: client.userId, serverId: event.serverId },
          },
        });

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

        // Check if client is owner or has access. Power actions follow the
        // decideServerAccess contract: admin requires admin.write (admin.read
        // is observation-only), a global role granting the action's specific
        // server permission also counts, and node assignment alone grants
        // nothing unless paired with node.server_manage (legacy node.update
        // split value still satisfies raw-includes checks).
        const isOwner = server.ownerId === client.userId;
        const isAdmin = await this.userHasAdminWrite(client.userId);
        const rolePerms = await this.getUserServerRolePermissions(
          client.userId,
          server.id,
          server.nodeId,
        );
        const nodeAccess =
          (await hasNodeAccess(this.prisma, client.userId, server.nodeId)) &&
          (rolePerms.includes("node.server_manage") || rolePerms.includes("node.update"));
        const requiredPermission =
          event.action === "start"
            ? "server.start"
            : event.action === "stop"
              ? "server.stop"
              // kill and reboot are destructive actions requiring server.stop permission
              : event.action === "kill" || event.action === "reboot"
                ? "server.stop"
                : event.action === "restart"
                  ? "server.restart"
                  : "server.start";
        const roleAllows =
          requiredPermission === "server.restart"
            ? rolePerms.includes("server.start") && rolePerms.includes("server.stop")
            : rolePerms.includes(requiredPermission);
        if (!isOwner && !access && !isAdmin && !nodeAccess && !roleAllows) {
          return client.socket.send(
            JSON.stringify({
              type: "error",
              error: ErrorCodes.PERMISSION_DENIED,
              code: ErrorCodes.PERMISSION_DENIED,
              serverId: server.id,
            })
          );
        }

        if (isSuspensionEnforced() && server.suspendedAt) {
          return client.socket.send(
            JSON.stringify({
                type: "error",
                error: "SERVER_SUSPENDED",
                code: ErrorCodes.SERVER_SUSPENDED,
                serverId: server.id,
              })
            );
        }
        const accessAllows =
          requiredPermission === "server.restart"
            ? access?.permissions?.includes("server.start") &&
              access?.permissions?.includes("server.stop")
            : access?.permissions?.includes(requiredPermission);
        if (!isOwner && !isAdmin && !nodeAccess && !roleAllows && !accessAllows) {
          return client.socket.send(
            JSON.stringify({
              type: "error",
              error: ErrorCodes.PERMISSION_DENIED,
              code: ErrorCodes.PERMISSION_DENIED,
              serverId: server.id,
            })
          );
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

        const isAdmin = await this.userHasAdminWrite(client.userId);
        const access = await this.prisma.serverAccess.findUnique({
          where: { userId_serverId: { userId: client.userId, serverId: server.id } },
        });
        // Node assignment alone must not grant console write (the
        // decideServerAccess contract) — it requires node.server_manage
        // (legacy node.update split value still satisfies raw-includes checks).
        const rolePerms = await this.getUserServerRolePermissions(client.userId, server.id, server.nodeId);
        const consoleNodeAccess =
          (await hasNodeAccess(this.prisma, client.userId, server.nodeId)) &&
          (rolePerms.includes("node.server_manage") || rolePerms.includes("node.update"));
        const roleConsoleWrite = rolePerms.includes("console.write");
        if (!access && server.ownerId !== client.userId && !isAdmin && !consoleNodeAccess && !roleConsoleWrite) {
          if (client.socket.readyState === 1) {
            client.socket.send(
              JSON.stringify({
                type: "error",
                error: ErrorCodes.PERMISSION_DENIED,
                code: ErrorCodes.PERMISSION_DENIED,
                serverId: server.id,
              })
            );
          }
          return;
        }
        if (
          !access?.permissions?.includes("console.write") &&
          server.ownerId !== client.userId &&
          !isAdmin &&
          !consoleNodeAccess &&
          !roleConsoleWrite
        ) {
          if (client.socket.readyState === 1) {
            client.socket.send(
              JSON.stringify({
                type: "error",
                error: ErrorCodes.PERMISSION_DENIED,
                code: ErrorCodes.PERMISSION_DENIED,
                serverId: server.id,
              })
            );
          }
          return;
        }
        if (isSuspensionEnforced() && server.suspendedAt) {
          if (client.socket.readyState === 1) {
            client.socket.send(
              JSON.stringify({
                type: "error",
                error: "SERVER_SUSPENDED",
                code: ErrorCodes.SERVER_SUSPENDED,
                serverId: server.id,
              })
            );
          }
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
