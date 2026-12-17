import crypto from "crypto";
import type {FastifyRequest} from "fastify";

import {resolveSessionUserFromHeaders} from "../lib/session-user.js";
import {verifyAgentApiKey} from "../lib/agent-auth.js";
import {ErrorCodes} from "../shared-types.js";
import {hasPermission} from "../lib/permissions.js";
import {resolveServerPermissions} from "../lib/permissions-catalog.js";
import {captureSystemError} from "../services/error-logger.js";
import {getSecuritySettings, maxUploadBytesFromMb} from "../services/mailer.js";
import {getMetrics} from "../services/metrics-exporter.js";
import {type FanoutEvent} from "../lib/event-bus.js";
import {type ClientConnection, type ConnectedAgent, resolveConsoleOutputByteLimit} from './gateway-shared.js';
import {GatewayBase} from './gateway-base.js';
import type {} from './gateway-api.js';


interface GatewayConnectionRefs {

  clearDiscoveredContainers(nodeId: string): void;
  deliverToLocalAdminSubscribers(eventType: string, data: unknown): void ;
  deliverToLocalGlobalSubscribers(eventType: string, data: unknown): Promise<void> ;
  deliverToLocalSubscribers(serverId: string, message: unknown): Promise<void> ;
  failPendingRequestsForNode(nodeId: string, reason: string): number ;
  handleAgentMessage(nodeId: string, socket: any, data: any, isBinary?: boolean): Promise<void>;
  handleClientMessage(clientId: string, data: unknown): Promise<void>;
  maybeRefreshConsoleLimits(now?: number): void;
  pushToAdminSubscribers(eventType: string, data: unknown): void ;
  rejectBackupRelay(sourceNodeId: string, err: Error): void ;
  revertStuckBackupStatesForNode(nodeId: string): Promise<void> ;
}

export class GatewayConnection extends GatewayBase {
  /**
   * Update Prometheus metrics with current WebSocket connection counts.
   */
  updateConnectionMetrics(): void {
    const metrics = getMetrics();
    if (metrics) {
      const totalConnections = this.agents.size + this.clients.size;
      metrics.setActiveWebSocketConnections(totalConnections);
    }
  }

  /**
   * Deliver a command from a sibling instance if (and only if) the agent
   * socket is local. Returns true when delivered.
   */
  deliverAgentCommandLocally(nodeId: string, message: unknown): boolean {
    const agent = this.agents.get(nodeId);
    if (!agent || !agent.authenticated || agent.socket.readyState !== 1) return false;
    try {
      agent.socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Deliver a fan-out event received from another backend instance.
   * Local subscriber maps are the last hop; never republish to Redis here.
   */
  async deliverRemoteFanout(event: FanoutEvent & { origin: string }): Promise<void> {
    try {
      if (event.scope === 'server' && event.serverId) {
        await (this as unknown as GatewayConnectionRefs).deliverToLocalSubscribers(event.serverId, event.payload);
      } else if (event.scope === 'global') {
        await (this as unknown as GatewayConnectionRefs).deliverToLocalGlobalSubscribers(event.eventType, event.payload);
      } else if (event.scope === 'admin') {
        (this as unknown as GatewayConnectionRefs).deliverToLocalAdminSubscribers(event.eventType, event.payload);
      }
    } catch (err) {
      this.logger.debug({ err }, "Remote fan-out delivery failed");
    }
  }

  /**
   * Push a 'resync' event to every local SSE subscriber in all registries.
   * Used after a bus reconnect: events published while the subscriber socket
   * was down are lost, so clients must refetch their state. Bypasses the
   * eventTypes filters on purpose (a resync is transport-level, not domain
   * data) and never throws — dead streams are swept by the idle cleaner.
   */
  pushResyncToLocalSubscribers(reason: string): void {
    const payload = JSON.stringify({ type: 'resync', reason, timestamp: Date.now() });
    const safePush = (push: (event: string, data: any) => void): void => {
      try {
        push('resync', payload);
      } catch { /* dead stream — heartbeat/sweeper cleans it up */ }
    };
    for (const subs of this.sseSubscribers.values()) {
      for (const [, sub] of subs) safePush(sub.push);
    }
    for (const subs of this.sseEventSubscribers.values()) {
      for (const [, sub] of subs) safePush(sub.push);
    }
    for (const [, sub] of this.globalSseSubscribers) safePush(sub.push);
    for (const [, sub] of this.adminEventSubscribers) safePush(sub.push);
  }

  async refreshConsoleLimits() {
    const settings = await this.prisma.systemSetting.findUnique({ where: { id: "security" } });
    if (settings?.consoleRateLimitMax && settings.consoleRateLimitMax > 0) {
      this.consoleInputLimit = { max: settings.consoleRateLimitMax, windowMs: settings.consoleRateLimitWindowMs ?? 60_000 };
    }
    if (settings?.consoleRateLimitWindowMs && settings.consoleRateLimitWindowMs > 0) {
      this.consoleInputLimit = { ...this.consoleInputLimit, windowMs: settings.consoleRateLimitWindowMs };
    }
    if (settings?.consoleOutputLinesMax && settings.consoleOutputLinesMax > 0) {
      this.consoleOutputLimit = { ...this.consoleOutputLimit, max: settings.consoleOutputLinesMax };
    }
    if (settings?.agentMessageMax && settings.agentMessageMax > 0) {
      this.agentMessageLimit = { ...this.agentMessageLimit, max: settings.agentMessageMax };
    }
    if (settings?.agentMetricsMax && settings.agentMetricsMax > 0) {
      this.agentMetricsLimit = { ...this.agentMetricsLimit, max: settings.agentMetricsMax };
    }
    if (settings?.serverMetricsMax && settings.serverMetricsMax > 0) {
      this.serverMetricsLimit = { ...this.serverMetricsLimit, max: settings.serverMetricsMax };
    }
    this.agentConsoleBytesLimit.maxBytes = resolveConsoleOutputByteLimit(
      settings?.consoleOutputByteLimitBytes
    );
  }

  async authenticateAgentToken(nodeId: string, tokenValue: string) {
    if (!tokenValue) return null;
    const node = await this.prisma.node.findUnique({ where: { id: nodeId } });
    if (!node) return null;
    if (await verifyAgentApiKey(this.prisma, nodeId, tokenValue)) {
      return { node, authType: "api_key" as const };
    }
    return null;
  }

  async handleConnection(socket: any, request: FastifyRequest) {
    const query = (request.query as any) || {};
    const peerIp = (request as { ip?: string }).ip
      ?? (request.socket?.remoteAddress as string | undefined)
      ?? undefined;
    // ?token= is deprecated for agents: the agent handshake body carries the
    // token, and server-to-server calls use headers. A query token is still
    // honored once (back-compat) but never logged.
    const deprecatedQueryToken = typeof query.token === "string" ? query.token : null;
    if (deprecatedQueryToken) {
      this.logger.warn({ nodeId: typeof query.nodeId === "string" ? query.nodeId : null }, "Agent connected with deprecated ?token= query auth");
    }
    const token = deprecatedQueryToken;
    const nodeId =
      typeof query.nodeId === "string"
        ? query.nodeId
        : null;

    if (nodeId) {
      // Agent connection (token is expected in handshake if not provided here)
      await this.handleAgentConnection(socket, nodeId, token, peerIp);
    } else {
      // Client connection (token expected via Authorization header)
      await this.handleClientConnection(socket, request);
    }
  }

  async handleAgentConnection(socket: any, nodeId: string, token: string | null, peerIp?: string) {
    try {
      // Check agent connection limit
      if (this.agents.size >= this.MAX_AGENT_CONNECTIONS) {
        this.logger.warn({ nodeId }, `Agent connection rejected: limit reached (${this.MAX_AGENT_CONNECTIONS})`);
        socket.send(JSON.stringify({ type: 'error', error: 'Connection limit reached' }));
        socket.close();
        return;
      }
      
      const agent: ConnectedAgent = {
        nodeId,
        socket,
        authenticated: false,
        lastHeartbeat: Date.now(),
      };
      // Routing key for this socket in this.agents. Starts as the real nodeId
      // for token-authenticated connections; for the handshake path it starts
      // as a temporary pre-auth key and is re-bound after successful auth.
      const agentKey = () => agent.nodeId;
      const onMessage = (data: any, isBinary: boolean) => {
    void (this as unknown as GatewayConnectionRefs).handleAgentMessage(agentKey(), socket, data, isBinary).catch((err) => {
      this.logger.error({ err, nodeId }, "Unhandled error in agent message handler");
    });
  };
      // WS-level pong from the panel's ping loop is direct proof the agent
      // socket is still alive in the panel→agent direction.
      const onPong = () => {
        const current = this.agents.get(agentKey());
        if (current && current.socket === socket) {
          current.lastHeartbeat = Date.now();
        }
      };
      const onClose = () => {
        const current = this.agents.get(agentKey());
        if (!current || current.socket !== socket) {
          this.logger.debug({ nodeId }, "Ignoring close from stale agent socket");
          return;
        }
        this.agents.delete(agentKey());
        this.agentUpdateSent.delete(agentKey());
        this.pendingReconcile.delete(agentKey());
        // Update WebSocket connection count metric
        this.updateConnectionMetrics();
        // Fail-fast any commands still awaiting an ack from this agent instead
        // of letting them hang until their per-request timeout (15-60s).
        (this as unknown as GatewayConnectionRefs).failPendingRequestsForNode(nodeId, `Agent ${nodeId} disconnected`);
        (this as unknown as GatewayConnectionRefs).clearDiscoveredContainers(nodeId);
        // Release an active backup relay owned by this node so node-to-node
        // transfers fail fast instead of wedging until the 5-minute timeout.
        (this as unknown as GatewayConnectionRefs).rejectBackupRelay(nodeId, new Error(`Source or target agent ${nodeId} disconnected mid-relay`));
        // Clear any pending handshake deadline for this socket. While
        // pre-registered, the socket's map key IS agent.nodeId (the
        // __preauth: key); the map is keyed by that key, not by nodeId.
        const handshakeTimer = this.handshakeTimeouts.get(agent.nodeId);
        if (handshakeTimer) {
          clearTimeout(handshakeTimer);
          this.handshakeTimeouts.delete(agent.nodeId);
        }
        this.prisma.node.update({
          where: { id: nodeId },
          data: { isOnline: false },
        }).catch(err => {
          this.logger.error({ err, nodeId }, 'Failed to update node status on disconnect');
          captureSystemError({
            level: 'error',
            component: 'WebSocketGateway',
            message: `Failed to update node status on disconnect: ${nodeId}`,
            stack: err instanceof Error ? err.stack : undefined,
            metadata: { nodeId },
          }).catch(() => {});
        });

        // Revert stuck backup/restore states for servers on this node
        void (this as unknown as GatewayConnectionRefs).revertStuckBackupStatesForNode(nodeId);

        (this as unknown as GatewayConnectionRefs).pushToAdminSubscribers('node_updated', {
          type: 'node_updated',
          nodeId,
          isOnline: false,
          timestamp: Date.now(),
        });
        this.logger.info(`Agent disconnected: ${nodeId}`);
      };

      if (token) {
        // Check progressive lockout before attempting auth
        const lockout = this.checkAgentLockout(nodeId, peerIp);
        if (lockout.locked) {
          this.logger.warn(
            { nodeId, retryAfterSeconds: lockout.retryAfterSeconds },
            `Agent connection rejected: auth lockout active for ${lockout.retryAfterSeconds}s`,
          );
          socket.send(JSON.stringify({ type: 'error', error: 'auth_lockout', retryAfterSeconds: lockout.retryAfterSeconds }));
          socket.close();
          return;
        }

        const authResult = await this.authenticateAgentToken(nodeId, token);
        if (authResult) {
          this.clearAgentAuthFailures(nodeId, peerIp);
          const existing = this.agents.get(nodeId);
          if (existing && existing.socket !== socket) {
            this.logger.warn({ nodeId }, "Replacing existing agent connection");
            // Fail requests that were sent over the superseded socket.
            (this as unknown as GatewayConnectionRefs).failPendingRequestsForNode(nodeId, `Agent ${nodeId} connection replaced`);
            // Terminate: a replaced socket may be half-open, and close() would
            // wait forever for its close-frame handshake.
            this.terminateSocket(existing.socket);
          }
          this.agents.set(nodeId, agent);
          socket.on("message", onMessage);
          socket.on("pong", onPong);
          socket.on("close", onClose);
          this.logger.info(
            { nodeId, authType: authResult.authType },
            "Agent authenticated during connection",
          );
          agent.authenticated = true;
          await this.finalizeAgentConnection(authResult.node, agent);
        } else {
          const lockoutSeconds = this.recordAgentAuthFailure(nodeId, peerIp);
          this.logger.warn(
            { nodeId, failureCount: this.agentAuthFailures.get(peerIp ? `${nodeId}|${peerIp}` : nodeId)?.count, lockoutSeconds },
            `Agent authentication failed for node: ${nodeId} — locked out for ${lockoutSeconds}s`,
          );
          socket.send(JSON.stringify({ type: 'error', error: 'auth_failed', retryAfterSeconds: lockoutSeconds }));
          agent.socket.close();
        }
      } else {
        // No token in URL - agent will send handshake with token
        // SECURITY: do NOT replace or displace an existing connection here.
        // A socket that has not authenticated must never terminate a live
        // (authenticated) agent — an attacker knowing only the nodeId could
        // otherwise knock the real agent offline. The pre-auth socket is
        // registered under a temporary key so messages from it can be routed,
        // and it is bound to the real key only after a successful handshake.
        const preAuthKey = `__preauth:${nodeId}:${Date.now()}:${crypto.randomUUID()}`;
        const existing = this.agents.get(nodeId);
        if (existing && existing.socket === socket) {
          // Duplicate registration of the same socket — ignore.
          socket.close();
          return;
        }
        agent.nodeId = preAuthKey;
        agent.preAuthNodeId = nodeId;
        this.agents.set(preAuthKey, agent);
        socket.on("message", onMessage);
        socket.on("pong", onPong);
        socket.on("close", onClose);

        // Check progressive lockout for handshake path (pre-auth sockets
        // cannot displace anyone, but lockout still applies).
        const lockout = this.checkAgentLockout(nodeId, peerIp);
        if (lockout.locked) {
          this.logger.warn(
            { nodeId, retryAfterSeconds: lockout.retryAfterSeconds },
            `Agent connection rejected: auth lockout active for ${lockout.retryAfterSeconds}s (handshake path)`,
          );
          socket.send(JSON.stringify({ type: 'error', error: 'auth_lockout', retryAfterSeconds: lockout.retryAfterSeconds }));
          socket.close();
          return;
        }

        this.logger.info({ nodeId }, "Agent connected, awaiting handshake");

        // Disconnect agent if handshake not completed within 10 seconds
        const handshakeTimer = setTimeout(() => {
          const pending = this.agents.get(preAuthKey);
          if (pending && pending.socket === socket && !pending.authenticated) {
            // Never authenticated — nothing to negotiate, kill the socket now.
            this.terminateSocket(pending.socket);
            this.agents.delete(preAuthKey);
            this.agentUpdateSent.delete(preAuthKey);
            this.logger.warn({ nodeId }, "Agent handshake timeout");
          }
          this.handshakeTimeouts.delete(preAuthKey);
        }, 10000);
        this.handshakeTimeouts.set(preAuthKey, handshakeTimer);
      }
    } catch (err) {
      this.logger.error(err, "Error in agent connection");
      captureSystemError({
        level: 'error',
        component: 'WebSocketGateway',
        message: err instanceof Error ? err.message : 'Error in agent connection',
        stack: err instanceof Error ? err.stack : undefined,
        metadata: { nodeId },
      }).catch(() => {});
      socket.close();
    }
  }

  async finalizeAgentConnection(node: any, agent: ConnectedAgent) {
    // Note: agent.authenticated should be set to true BEFORE calling this function
    // to prevent race conditions with the handshake timeout
    // Reset the lastSeenAt-persist throttle so the FIRST heartbeat after a
    // (re)connect always persists immediately.
    this.nodeLastPersistedSeen.delete(node.id);
    this.recordAgentConnection(node.id);
    await this.prisma.node.update({
      where: { id: node.id },
      data: { isOnline: true, lastSeenAt: new Date() },
    });
    (this as unknown as GatewayConnectionRefs).pushToAdminSubscribers('node_updated', {
      type: 'node_updated',
      nodeId: node.id,
      isOnline: true,
      timestamp: Date.now(),
    });
    this.logger.info(`Agent connected: ${node.id} (${node.hostname})`);
    // Must complete before node_handshake_response is sent: the agent starts
    // its state reconciliation only after receiving the handshake response.
    await this.captureReconnectDesiredState(node.id);
    const security = await getSecuritySettings();
    // SEC-C-01: echo the agent's nonce with the keyed tag when it asked for
    // proof; legacy agents (no nonce) keep the previous response shape.
    const handshakeProof =
      agent.handshakeNonce && agent.handshakeAuthTag
        ? { nonce: agent.handshakeNonce, authTag: agent.handshakeAuthTag }
        : {};
    agent.socket.send(
      JSON.stringify({
        type: "node_handshake_response",
        success: true,
        ...handshakeProof,
        backendAddress: process.env.BACKEND_EXTERNAL_ADDRESS || "http://localhost:3000",
        maxUploadBytes: maxUploadBytesFromMb(security.fileTunnelMaxUploadMb),
      })
    );
    delete agent.handshakeNonce;
    delete agent.handshakeAuthTag;
    // Replay any commands queued while this agent was reconnecting.
    this.drainOutbox(node.id, agent).catch((err) => {
      this.logger.error({ err, nodeId: node.id }, "Failed to drain agent command outbox");
    });
    await this.resumeConsoleStreams(node.id);
  }

  async resumeConsoleStreams(nodeId: string) {
    try {
      const servers = await this.prisma.server.findMany({
        where: {
          nodeId,
          status: { in: ["running", "starting"] },
        },
        select: {
          id: true,
          uuid: true,
        },
      });

      if (!servers.length) {
        return;
      }

      const agent = this.agents.get(nodeId);
      if (!agent || agent.socket.readyState !== 1) {
        return;
      }

      for (const server of servers) {
        agent.socket.send(
          JSON.stringify({
            type: "resume_console",
            serverId: server.id,
            serverUuid: server.uuid,
          })
        );
      }
    } catch (err) {
      captureSystemError({
        level: 'error',
        component: 'WebSocketGateway',
        message: err instanceof Error ? err.message : 'Failed to resume console streams',
        stack: err instanceof Error ? err.stack : undefined,
        metadata: { nodeId },
      }).catch(() => {});
      this.logger.error(err, "Failed to resume console streams");
    }
  }

  async handleClientConnection(socket: any, request: FastifyRequest) {
    try {
      // Check overall client connection limit
      if (this.clients.size >= this.MAX_CLIENT_CONNECTIONS) {
        this.logger.warn('Client connection rejected: overall limit reached');
        socket.send(JSON.stringify({ type: 'error', error: 'Connection limit reached', code: ErrorCodes.RATE_LIMITED }));
        socket.close();
        return;
      }
      
      const clientId = `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const client: ClientConnection = {
        userId: "",
        socket,
        authenticated: false,
        subscriptions: new Set<string>(),
        consoleSubscriptions: new Set<string>(),
      };
      this.clients.set(clientId, client);
      // Update WebSocket connection count metric
      this.updateConnectionMetrics();
      this.logger.info(`Client connected (pending auth): ${clientId}`);

      // Try to authenticate immediately via cookies from upgrade request.
      // The shared resolver enforces the banned/locked account policy — a
      // valid session cookie alone is not enough (REST returns 403 there).
      try {
        const cookieHeader = request.headers.cookie || "";
        this.logger.debug({ clientId, hasCookie: !!cookieHeader, cookieLength: cookieHeader.length }, "Attempting cookie auth");
        const resolution = await resolveSessionUserFromHeaders(
          new Headers({ cookie: cookieHeader }),
        );
        if (resolution.ok) {
          const sessionUserId = resolution.user.userId;
          // Check per-user connection limit
          const userConnections = Array.from(this.clients.values()).filter(c => c.userId === sessionUserId).length;
          if (userConnections >= this.MAX_CONNECTIONS_PER_USER) {
            this.logger.warn({ userId: sessionUserId, current: userConnections }, 'User connection limit reached');
            socket.send(JSON.stringify({ type: 'error', error: 'Too many connections for this user', code: ErrorCodes.RATE_LIMITED }));
            this.forgetClient(clientId);
            this.updateConnectionMetrics();
            socket.close();
            return;
          }
          
          client.userId = sessionUserId;
          client.authenticated = true;
          client.lastAuthAt = Date.now();
          this.logger.info({ clientId, userId: sessionUserId }, "Client authenticated via cookie");
        } else if (
          resolution.reason === 'ACCOUNT_BANNED' ||
          resolution.reason === 'ACCOUNT_LOCKED'
        ) {
          this.logger.warn({ clientId, reason: resolution.reason }, "Client rejected: account banned/locked");
          socket.send(JSON.stringify({
            type: 'error',
            error: resolution.reason === 'ACCOUNT_BANNED' ? 'Account is banned' : 'Account is locked',
            code: resolution.reason,
          }));
          this.forgetClient(clientId);
          socket.close();
          return;
        } else {
          this.logger.debug({ clientId }, "Cookie auth returned no valid session");
        }
      } catch (cookieErr) {
        this.logger.debug({ clientId, err: cookieErr }, "Cookie auth failed, waiting for handshake");
      }

      socket.on("message", (data: any) => {
        this.logger.debug({ clientId, dataType: typeof data, dataLength: data?.length }, "Raw message received");
        void (this as unknown as GatewayConnectionRefs).handleClientMessage(clientId, data).catch((err) => {
          this.logger.error({ err, clientId }, "Unhandled error in client message handler");
        });
      });
      socket.on("close", () => {
        this.forgetClient(clientId);
        this.clientCommandCounters.delete(clientId);
        this.clientMessageCounters.delete(clientId);
        this.logger.info(`Client disconnected: ${clientId}`);
      });

      setTimeout(() => {
        const pending = this.clients.get(clientId);
        if (pending && !pending.authenticated) {
          pending.socket.close();
          this.forgetClient(clientId);
          this.updateConnectionMetrics();
          this.logger.warn({ clientId }, "Client handshake timeout");
        }
      }, 3000);  // Reduced from 5s to 3s
    } catch (err) {
      this.logger.error(err, "Error in client connection");
      captureSystemError({
        level: 'error',
        component: 'WebSocketGateway',
        message: err instanceof Error ? err.message : 'Error in client connection',
        stack: err instanceof Error ? err.stack : undefined,
      }).catch(() => {});
      socket.close();
    }
  }

  async userHasAdminRead(userId: string) {
    try {
      return await hasPermission(this.prisma, userId, "admin.read");
    } catch (err) {
      this.logger.warn({ err, userId }, "Failed to evaluate admin.read permission");
      return false;
    }
  }

  /** Full-admin (manage) permission: '*' or admin.write — mirrors
   *  decideServerAccess in lib/server-access.ts. admin.read alone must NOT
   *  authorize power actions or console writes. */
  async userHasAdminWrite(userId: string) {
    try {
      return await hasPermission(this.prisma, userId, "admin.write");
    } catch (err) {
      this.logger.warn({ err, userId }, "Failed to evaluate admin.write permission");
      return false;
    }
  }

  /**
   * Server-scoped role permissions: global role perms UNION RoleServerGrant
   * UNION RoleNodeGrant rows covering this server. Used by the subscribe,
   * server_control, and console authz paths so role-scoped grants apply
   * over the WebSocket exactly like over the REST routes.
   */
  async getUserServerRolePermissions(
    userId: string,
    serverId: string,
    nodeId: string,
  ): Promise<string[]> {
    try {
      return await resolveServerPermissions(userId, serverId, nodeId);
    } catch (err) {
      this.logger.warn({ err, userId, serverId }, "Failed to load server-scoped role permissions");
      return [];
    }
  }

  allowAgentMessage(nodeId: string, limit: { max: number; windowMs: number }) {
    const now = Date.now();
    const existing = this.agentMessageCounters.get(nodeId);
    if (!existing || now >= existing.resetAt) {
      this.agentMessageCounters.set(nodeId, { count: 1, resetAt: now + limit.windowMs });
      return true;
    }
    if (existing.count >= limit.max) {
      return false;
    }
    existing.count += 1;
    return true;
  }

  allowAgentMetrics(nodeId: string, count = 1) {
    const now = Date.now();
    const existing = this.agentMetricsCounters.get(nodeId);
    if (!existing || now >= existing.resetAt) {
      this.agentMetricsCounters.set(nodeId, { count, resetAt: now + this.agentMetricsLimit.windowMs });
      return true;
    }
    if (existing.count + count > this.agentMetricsLimit.max) {
      return false;
    }
    existing.count += count;
    return true;
  }

  allowServerMetrics(serverId: string, count = 1) {
    const now = Date.now();
    const existing = this.serverMetricsCounters.get(serverId);
    if (!existing || now >= existing.resetAt) {
      this.serverMetricsCounters.set(serverId, { count, resetAt: now + this.serverMetricsLimit.windowMs });
      return true;
    }
    if (existing.count + count > this.serverMetricsLimit.max) {
      return false;
    }
    existing.count += count;
    return true;
  }

  shouldWarnRateLimit(nodeId: string, windowMs: number) {
    const now = Date.now();
    const existing = this.agentLimitWarnings.get(nodeId);
    if (!existing || now >= existing.resetAt) {
      this.agentLimitWarnings.set(nodeId, { resetAt: now + windowMs });
      return true;
    }
    return false;
  }

  allowServerCommand(serverId: string) {
    const now = Date.now();
    const existing = this.serverCommandCounters.get(serverId);
    if (!existing || now >= existing.resetAt) {
      this.serverCommandCounters.set(serverId, { count: 1, resetAt: now + this.consoleInputLimit.windowMs });
      return true;
    }
    if (existing.count >= this.consoleInputLimit.max) {
      return false;
    }
    existing.count += 1;
    return true;
  }

  allowConsoleOutputBytes(serverId: string, bytes: number) {
    const now = Date.now();
    const windowMs = this.consoleOutputLimit.windowMs;
    const limit = this.agentConsoleBytesLimit.maxBytes;
    (this as unknown as GatewayConnectionRefs).maybeRefreshConsoleLimits(now);
    const existing = this.serverConsoleBytes.get(serverId);
    if (!existing || now >= existing.resetAt) {
      this.serverConsoleBytes.set(serverId, { count: bytes, resetAt: now + windowMs });
      return bytes <= limit;
    }
    existing.count += bytes;
    return existing.count <= limit;
  }

  parseAgentMessage(data: any): { ok: true; value: any } | { ok: false } {
    try {
      if (typeof data === "string") {
        return { ok: true, value: JSON.parse(data) };
      }
      if (Buffer.isBuffer(data)) {
        return { ok: true, value: JSON.parse(data.toString()) };
      }
      if (data?.toString) {
        return { ok: true, value: JSON.parse(data.toString()) };
      }
      return { ok: false };
    } catch {
      return { ok: false };
    }
  }

}
