import crypto from "crypto";
import {ErrorCodes} from "../shared-types.js";
import {hasGrant, hasNodeAccess} from "../lib/permissions.js";
import {ALL_SERVER_PERMISSIONS} from "../lib/permissions-catalog.js";
import {captureSystemError} from "../services/error-logger.js";
import {isNodeAutoUpdateEnabled} from "../services/node-update-policy.js";
import {DEFAULT_RELAY_FLOW_CONFIG, evaluateRelayFlow, initialRelayFlowState} from "./relay-flow-control.js";
import {publishAgentCommand, type AgentCommandRelayResult} from "../lib/event-bus.js";
import {isSuspensionEnforced} from "../config.js";
import {attachTraceparent} from "../lib/tracing.js";
import {CRITICAL_OUTBOUND_TYPES} from './gateway-shared.js';
import {GatewayRouting} from './gateway-routing.js';
import {GatewayBase} from './gateway-base.js';
type WebSocketGateway = GatewayApi;


export class GatewayApi extends GatewayRouting {
  // Send message to agent (for API endpoints)
  /** True when an authenticated agent socket is currently open for this node. */
  isAgentConnected(nodeId: string): boolean {
    const agent = this.agents.get(nodeId);
    return Boolean(agent && agent.authenticated && agent.socket.readyState === 1);
  }

  async sendToAgent(nodeId: string, message: any): Promise<boolean> {
    // Propagate the active W3C trace context to the node agent (no-op when no
    // span is active, so tracing stays off by default).
    message = attachTraceparent(message);
    const agent = this.agents.get(nodeId);
    if (!agent || !agent.authenticated || agent.socket.readyState !== 1) {
      // Multi-instance: hand the command to the sibling that owns the agent
      // socket. Only a positive ack means someone actually received it.
      const relayResult: AgentCommandRelayResult = await publishAgentCommand(nodeId, message);
      if (relayResult === 'delivered') {
        this.logger.debug(
          { nodeId, type: typeof message?.type === "string" ? message.type : undefined },
          "Agent on sibling instance — command relayed via Redis",
        );
        return true;
      }
      // Agent mid-reconnect: queue control-plane commands (bounded, with TTL)
      // so they are replayed on reconnect instead of vanishing. Without the
      // relay this outbox is process-local and only drains on THIS instance.
      if (this.queueInOutbox(nodeId, message)) {
        this.logger.debug(
          { nodeId, type: typeof message?.type === "string" ? message.type : undefined },
          "Agent offline — command queued in outbox",
        );
        return true;
      }
      this.logger.warn(
        { nodeId, type: typeof message?.type === "string" ? message.type : undefined },
        "Cannot send to agent: not connected",
      );
      return false;
    }

    // Backpressure guard: a slow/half-open consumer can accumulate unbounded
    // kernel-buffered bytes. Shed non-critical traffic above the watermark;
    // control-plane messages always attempt delivery.
    const bufferedAmount = Number(agent.socket.bufferedAmount ?? 0);
    if (
      bufferedAmount > GatewayBase.AGENT_BACKPRESSURE_BYTES &&
      !CRITICAL_OUTBOUND_TYPES.has(message?.type)
    ) {
      this.bumpCounter(this.reliabilityBackpressureDrops, nodeId);
      this.logger.warn(
        { nodeId, bufferedAmount, type: message?.type },
        "Agent backpressure threshold exceeded — dropping low-priority message",
      );
      return false;
    }

    try {
      agent.socket.send(JSON.stringify(message));
      return true;
    } catch (err) {
      captureSystemError({
        level: 'error',
        component: 'WebSocketGateway',
        message: err instanceof Error ? err.message : `Error sending message to agent ${nodeId}`,
        stack: err instanceof Error ? err.stack : undefined,
        metadata: { nodeId },
      }).catch(() => {});
      this.logger.error(err, `Error sending message to agent ${nodeId}`);
      return false;
    }
  }

  /** Push a JSON message to every authenticated agent. */
  broadcastToAgents(message: Record<string, unknown>): number {
    let sent = 0;
    const payload = JSON.stringify(message);
    for (const [nodeId, agent] of this.agents) {
      if (!agent.authenticated || agent.socket.readyState !== 1) {
        continue;
      }
      try {
        agent.socket.send(payload);
        sent++;
      } catch (err) {
        this.logger.warn({ err, nodeId }, "Failed to broadcast to agent");
      }
    }
    return sent;
  }

  /** Send a raw binary payload to an agent (used for efficient backup streaming). */
  sendBinaryToAgent(nodeId: string, data: Buffer): boolean {
    const agent = this.agents.get(nodeId);
    if (!agent || !agent.authenticated || agent.socket.readyState !== 1) {
      return false;
    }
    // Backpressure guard for bulk transfers: exceeding the watermark fails
    // the send (and thus the transfer) rather than buffering without bound.
    if (Number(agent.socket.bufferedAmount ?? 0) > GatewayBase.AGENT_BACKPRESSURE_BYTES) {
      this.bumpCounter(this.reliabilityBackpressureDrops, nodeId);
      return false;
    }
    try {
      agent.socket.send(data);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Set up a transparent binary relay between two agents for backup streaming.
   * Binary frames from sourceNodeId are forwarded directly to targetNodeId.
   * Returns a promise that resolves when the source sends backup_stream_complete.
   */
  /**
   * Adaptive backpressure for the active bulk relay (see relay-flow-control.ts).
   *
   * The source agent is asked to pause/resume around an adaptive watermark. An
   * older agent that does not understand the command ignores it, and the stall
   * detector remains the backstop so panel memory cannot grow unbounded.
   */
  applyRelayFlowControl(sourceNodeId: string, targetAgent: any): void {
    const relay = this.activeBackupRelay;
    if (!relay) return;

    const bufferedAmount = Number(targetAgent?.socket?.bufferedAmount ?? 0);
    const decision = evaluateRelayFlow(
      relay.flow,
      bufferedAmount,
      DEFAULT_RELAY_FLOW_CONFIG,
      Date.now(),
    );
    relay.flow = decision.state;

    if (decision.action === 'abort') {
      this.clearRelayFlowTimer(relay);
      this.activeBackupRelay = null;
      this.bumpCounter(this.reliabilityBackpressureDrops, sourceNodeId);
      relay.reject(new Error(`Relay target stalled: ${decision.reason ?? 'no progress'}`));
      return;
    }

    if (decision.action === 'pause') {
      this.sendRelayFlowCommand(sourceNodeId, relay, true, bufferedAmount, decision.reason);
      // While paused no further binary frames arrive, so the drain has to be
      // observed on a timer — otherwise the resume would never be evaluated and
      // the transfer would sit paused until the relay timeout.
      if (!relay.flowTimer) {
        relay.flowTimer = setInterval(() => {
          const current = this.activeBackupRelay;
          if (!current || current !== relay) {
            this.clearRelayFlowTimer(relay);
            return;
          }
          this.applyRelayFlowControl(sourceNodeId, this.agents.get(relay.targetNodeId));
        }, 250);
        relay.flowTimer.unref?.();
      }
      return;
    }

    if (decision.action === 'resume') {
      this.clearRelayFlowTimer(relay);
      this.sendRelayFlowCommand(sourceNodeId, relay, false, bufferedAmount, decision.reason);
    }
  }

  clearRelayFlowTimer(relay: { flowTimer?: ReturnType<typeof setInterval> }): void {
    if (relay.flowTimer) {
      clearInterval(relay.flowTimer);
      relay.flowTimer = undefined;
    }
  }

  /**
   * Tell the source agent to pause or resume the stream. Best effort: an agent
   * that predates the command ignores it, and fire-and-forget keeps the binary
   * path off the control plane.
   */
  sendRelayFlowCommand(
    sourceNodeId: string,
    relay: { targetNodeId: string; requestId?: string },
    paused: boolean,
    bufferedAmount: number,
    reason?: string,
  ): void {
    this.logger.debug(
      {
        sourceNodeId,
        targetNodeId: relay.targetNodeId,
        bufferedAmount,
        action: paused ? 'pause' : 'resume',
        reason,
      },
      'Relay flow control',
    );
    void this.sendToAgent(sourceNodeId, {
      type: 'backup_stream_flow',
      requestId: relay.requestId,
      paused,
    }).catch(() => {});
  }

  async relayBackupStream(
    sourceNodeId: string,
    targetNodeId: string,
    requestId?: string,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const sourceAgent = this.agents.get(sourceNodeId);
      const targetAgent = this.agents.get(targetNodeId);

      if (!sourceAgent || sourceAgent.socket.readyState !== 1) {
        return reject(new Error(`Source agent ${sourceNodeId} not connected`));
      }
      if (!sourceAgent.authenticated) {
        return reject(new Error(`Source agent ${sourceNodeId} is not authenticated`));
      }
      if (!targetAgent || targetAgent.socket.readyState !== 1) {
        return reject(new Error(`Target agent ${targetNodeId} not connected`));
      }

      if (this.activeBackupRelay) {
        return reject(new Error("A backup relay is already active"));
      }

      const cleanup = () => {
        delete sourceAgent.socket.__catalystRelaySocket;
      };

      const timeout = setTimeout(() => {
        if (this.activeBackupRelay) this.clearRelayFlowTimer(this.activeBackupRelay);
        this.activeBackupRelay = null;
        cleanup();
        reject(new Error("Backup stream relay timed out (5 min)"));
      }, 5 * 60 * 1000);

      this.activeBackupRelay = {
        sourceNodeId,
        targetNodeId,
        requestId,
        flow: initialRelayFlowState(DEFAULT_RELAY_FLOW_CONFIG, Date.now()),
        resolve,
        reject,
      };

      // Tag the socket allowed to inject binary frames for this relay. The
      // binary branch of handleAgentMessage drops frames from any other socket.
      sourceAgent.socket.__catalystRelaySocket = true;

      // The handleAgentMessage method will forward binary frames while this relay is active.
      // The source agent sends a text frame "backup_stream_complete" when done,
      // which is handled by the normal message path below.

      // Store timeout reference for cleanup
      (this.activeBackupRelay as any)._timeout = timeout;
    });
  }

  /**
   * Close every live agent socket for a node (revoke/suspend/delete path).
   * Fails pending requests too so callers never hang on a dead node.
   */
  closeAgentConnections(nodeId: string, _reason = "node revoked"): number {
    let closed = 0;
    for (const [key, agent] of [...this.agents]) {
      const realId = agent.preAuthNodeId ?? agent.nodeId;
      if (realId !== nodeId && key !== nodeId) continue;
      try {
        this.terminateSocket(agent.socket);
      } catch { /* ignore */ }
      this.failPendingRequestsForNode(nodeId, `Agent ${nodeId} connection closed`);
      this.agents.delete(key);
      closed += 1;
    }
    return closed;
  }

  /** Public wrapper so routes/services can fail-fast node requests. */
  failPendingRequestsForNodePublic(nodeId: string, reason: string): number {
    return this.failPendingRequestsForNode(nodeId, reason);
  }

  /** Resolve an active backup relay (called when backup_stream_complete is received). */
  resolveBackupRelay(sourceNodeId: string): void {
    if (this.activeBackupRelay && this.activeBackupRelay.sourceNodeId === sourceNodeId) {
      const sourceAgent = this.agents.get(sourceNodeId);
      if (sourceAgent) delete sourceAgent.socket.__catalystRelaySocket;
      clearTimeout((this.activeBackupRelay as any)._timeout);
      this.clearRelayFlowTimer(this.activeBackupRelay);
      const { resolve } = this.activeBackupRelay;
      this.activeBackupRelay = null;
      resolve();
    }
  }

  /** Reject and clean up an active backup relay. Matches the relay whose
   *  source OR target is the given node, so either endpoint disconnecting
   *  fails the transfer fast instead of wedging the single relay slot. */
  rejectBackupRelay(sourceNodeId: string, err: Error): void {
    if (
      this.activeBackupRelay &&
      (this.activeBackupRelay.sourceNodeId === sourceNodeId ||
        this.activeBackupRelay.targetNodeId === sourceNodeId)
    ) {
      const sourceAgent = this.agents.get(this.activeBackupRelay.sourceNodeId);
      if (sourceAgent) delete sourceAgent.socket.__catalystRelaySocket;
      clearTimeout((this.activeBackupRelay as any)._timeout);
      this.clearRelayFlowTimer(this.activeBackupRelay);
      const { reject } = this.activeBackupRelay;
      this.activeBackupRelay = null;
      reject(err);
    }
  }

  /**
   * Fail-fast every pending agent request that was sent to a node which just
   * disconnected or had its connection replaced. Requests belonging to other
   * nodes are untouched. Returns the number of rejected entries.
   */
  failPendingRequestsForNode(nodeId: string, reason: string): number {
    let failed = 0;
    for (const [requestId, pending] of this.pendingAgentRequests) {
      if (pending.nodeId !== nodeId) continue;
      clearTimeout(pending.timeout);
      this.pendingAgentRequests.delete(requestId);
      pending.reject(new Error(reason));
      failed += 1;
    }
    return failed;
  }

  async requestFromAgent(nodeId: string, message: any, timeoutMs = 15000): Promise<any> {
    const agent = this.agents.get(nodeId);
    if (!agent || !agent.authenticated || agent.socket.readyState !== 1) {
      throw new Error(`Agent ${nodeId} not connected`);
    }

    if (this.pendingAgentRequests.size >= this.pendingAgentRequestLimit) {
      return Promise.reject(new Error('Pending agent request limit exceeded'));
    }
    const requestId = message.requestId || crypto.randomUUID();
    const payload = { ...message, requestId };

    const response = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingAgentRequests.delete(requestId);
        reject(new Error("Agent request timed out"));
      }, timeoutMs);
      this.pendingAgentRequests.set(requestId, { resolve, reject, timeout, kind: "json", nodeId });
    });

    agent.socket.send(JSON.stringify(payload));
    return response;
  }

  async requestBinaryFromAgent(nodeId: string, message: any, timeoutMs = 60000): Promise<Buffer> {
    const agent = this.agents.get(nodeId);
    if (!agent || !agent.authenticated || agent.socket.readyState !== 1) {
      throw new Error(`Agent ${nodeId} not connected`);
    }

    if (this.pendingAgentRequests.size >= this.pendingAgentRequestLimit) {
      return Promise.reject(new Error('Pending agent request limit exceeded'));
    }
    const requestId = message.requestId || crypto.randomUUID();
    const payload = { ...message, requestId };

    const response = new Promise<Buffer>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingAgentRequests.delete(requestId);
        reject(new Error("Agent request timed out"));
      }, timeoutMs);
      this.pendingAgentRequests.set(requestId, {
        resolve,
        reject,
        timeout,
        kind: "binary",
        nodeId,
        chunks: [],
      });
    });

    agent.socket.send(JSON.stringify(payload));
    return response;
  }

  async streamBinaryFromAgent(
    nodeId: string,
    message: any,
    onChunk: (chunk: Buffer) => void,
    timeoutMs = 60000,
  ): Promise<void> {
    const agent = this.agents.get(nodeId);
    if (!agent || !agent.authenticated || agent.socket.readyState !== 1) {
      throw new Error(`Agent ${nodeId} not connected`);
    }

    if (this.pendingAgentRequests.size >= this.pendingAgentRequestLimit) {
      return Promise.reject(new Error('Pending agent request limit exceeded'));
    }
    const requestId = message.requestId || crypto.randomUUID();
    const payload = { ...message, requestId };

    const response = new Promise<void>((resolve, reject) => {
      let timeout: ReturnType<typeof setTimeout>;
      // Sliding inactivity timeout: every received chunk resets the clock, so
      // long-running transfers stay alive while data flows. Only a genuine
      // stall (no chunks for timeoutMs) aborts the stream. A fixed 60s
      // wall-clock previously killed every backup larger than ~60s of
      // streaming — including the agent's only copy on the S3-upload path.
      const resetTimeout = () => {
        if (timeout) clearTimeout(timeout);
        timeout = setTimeout(() => {
          this.pendingAgentRequests.delete(requestId);
          reject(new Error("Agent request timed out"));
        }, timeoutMs);
      };
      resetTimeout();
      this.pendingAgentRequests.set(requestId, {
        resolve,
        reject,
        get timeout() {
          return timeout;
        },
        kind: "binary",
        nodeId,
        onChunk: (chunk: Buffer) => {
          resetTimeout();
          onChunk(chunk);
        },
      });
    });

    agent.socket.send(JSON.stringify(payload));
    await response;
  }

  /**
   * Disconnect all active WebSocket client connections for a specific user.
   * Used when a user is deleted or banned to immediately revoke their real-time access.
   * Returns the number of connections closed.
   */
  disconnectUser(userId: string): number {
    let closed = 0;
    for (const [clientId, client] of this.clients) {
      if (client.userId === userId) {
        try {
          if (client.socket.readyState === 1) {
            client.socket.close(4001, "User account terminated");
          }
        } catch {
          // Socket may already be closing
        }
        this.forgetClient(clientId);
        closed++;
      }
    }
    const revocationEvent = JSON.stringify({
      type: 'error',
      error: 'Account is banned or locked',
      code: ErrorCodes.ACCOUNT_BANNED,
      timestamp: Date.now(),
    });
    // Long-lived SSE streams authenticated once must also end when the account
    // is banned/locked/deleted (per-server console/event streams plus the
    // global and admin streams).
    const closeMatchingSse = (
      map: Map<string, { push: (event: string, data: any) => void; userId?: string; close?: () => void }>,
      subId: string,
      sub: { push: (event: string, data: any) => void; userId?: string; close?: () => void },
    ) => {
      if (sub.userId !== userId) return;
      try {
        sub.push('error', revocationEvent);
      } catch { /* stream already dead */ }
      try {
        sub.close?.();
      } catch { /* socket already gone */ }
      map.delete(subId);
      closed++;
    };
    for (const [serverId, subs] of this.sseSubscribers) {
      for (const [subId, sub] of subs) closeMatchingSse(subs, subId, sub);
      if (subs.size === 0) this.sseSubscribers.delete(serverId);
    }
    for (const [serverId, subs] of this.sseEventSubscribers) {
      for (const [subId, sub] of subs) closeMatchingSse(subs, subId, sub);
      if (subs.size === 0) this.sseEventSubscribers.delete(serverId);
    }
    for (const [subId, sub] of Array.from(this.globalSseSubscribers)) {
      closeMatchingSse(this.globalSseSubscribers as any, subId, sub);
    }
    for (const [subId, sub] of Array.from(this.adminEventSubscribers)) {
      closeMatchingSse(this.adminEventSubscribers as any, subId, sub);
    }
    if (closed > 0) {
      this.logger.info({ userId, closed }, "Disconnected user WebSocket/SSE sessions");
    }
    return closed;
  }

  /**
   * Send a console command from an HTTP request (via SSE console route).
   * This is the HTTP-path equivalent of the WebSocket console_input handler.
   * Validates permissions and rate limits, then forwards to the agent.
   */
  async sendConsoleCommand(
    serverId: string,
    userId: string,
    command: string,
    actor?: { permissions?: string[]; apiKeyId?: string },
  ): Promise<void> {
    const server = await this.prisma.server.findUnique({
      where: { id: serverId },
    });

    if (!server) {
      throw new Error('Server not found');
    }

    // Permission check — same contract as the WS console_input path:
    // admin requires admin.write; node assignment alone is not enough.
    // API-key scope ceiling: a key must itself hold console.write even when
    // its owner does (sessions carry no apiKeyId and pass through).
    if (actor?.apiKeyId && !hasGrant(actor.permissions ?? [], 'console.write')) {
      throw Object.assign(new Error('Permission denied'), { code: 403 });
    }
    const access = await this.prisma.serverAccess.findUnique({
      where: { userId_serverId: { userId, serverId } },
    });
    const isAdmin = await this.userHasAdminWrite(userId);
    // Server-scoped role permissions: global roles + RoleServerGrant +
    // RoleNodeGrant rows covering this server.
    const rolePerms = await this.getUserServerRolePermissions(userId, serverId, server.nodeId);
    const hasScopedGrant = rolePerms.some((p) =>
      (ALL_SERVER_PERMISSIONS as readonly string[]).includes(p),
    );
    const consoleNodeAccess =
      (await hasNodeAccess(this.prisma, userId, server.nodeId)) &&
      (rolePerms.includes("node.server_manage") || rolePerms.includes("node.update"));

    if (
      !access &&
      server.ownerId !== userId &&
      !isAdmin &&
      !consoleNodeAccess &&
      !hasScopedGrant
    ) {
      throw Object.assign(new Error('Permission denied'), { code: 403 });
    }
    if (
      !access?.permissions?.includes('console.write') &&
      server.ownerId !== userId &&
      !isAdmin &&
      !consoleNodeAccess &&
      !rolePerms.includes('console.write')
    ) {
      throw Object.assign(new Error('Permission denied'), { code: 403 });
    }

    // Suspension check
    if (isSuspensionEnforced() && server.suspendedAt) {
      throw new Error('Server is suspended');
    }

    // Rate limit — check client-side rate limit (we don't have clientId in HTTP context,
    // so we use userId as the key for per-user rate limiting)
    const userCommandCount = this.userCommandCounters.get(userId);
    const now = Date.now();
    if (!userCommandCount || now >= userCommandCount.resetAt) {
      this.userCommandCounters.set(userId, { count: 1, resetAt: now + this.consoleInputLimit.windowMs });
    } else {
      if (userCommandCount.count >= this.consoleInputLimit.max) {
        throw new Error('Rate limit exceeded — too many commands. Please wait before sending more.');
      }
      userCommandCount.count += 1;
    }

    // Also apply server-side rate limit
    if (!this.allowServerCommand(serverId)) {
      throw new Error('Server rate limit exceeded — please wait.');
    }

    // Get the agent for this server's node
    const agent = this.agents.get(server.nodeId);
    const consoleInputMessage = {
      type: 'console_input',
      serverId,
      serverUuid: server.uuid,
      data: command,
    };
    if (!agent) {
      // Multi-instance: the agent socket lives in a sibling process. Use the
      // same acknowledged relay as sendToAgent — permission, suspension and
      // rate-limit checks above already passed before reaching this point.
      const relayResult = await publishAgentCommand(server.nodeId, consoleInputMessage);
      if (relayResult === 'delivered') {
        this.logger.debug(
          { serverId, userId, nodeId: server.nodeId },
          'Console command relayed to sibling instance',
        );
        return;
      }
      if (relayResult === 'timeout') {
        throw new Error('Failed to communicate with node agent');
      }
      // 'no-subscribers': no sibling owns the socket — same as no local agent.
      throw new Error('Node agent is not connected');
    }

    // Forward to agent
    const agentMessage = JSON.stringify(consoleInputMessage);

    try {
      agent.socket.send(agentMessage);
    } catch (err) {
      this.logger.error({ err, serverId, userId }, 'Failed to forward console command to agent');
      captureSystemError({
        level: 'error',
        component: 'WebSocketGateway',
        message: 'Failed to forward console command to agent',
        stack: err instanceof Error ? err.stack : undefined,
        metadata: { serverId, userId },
      }).catch(() => {});
      throw new Error('Failed to communicate with node agent');
    }

    this.logger.debug({ serverId, userId, commandLength: command.length }, 'Console command forwarded via HTTP/SSE route');
  }


  // ── Plugin WebSocket Handler Management ──────────────────────────────────

  /**
   * Register a plugin WebSocket message handler.
   * @param type  Prefixed type string, e.g. "plugin:ticketing-plugin:subscribe"
   * @param handler  Async handler receiving (data, clientId, userId)
   * @param pluginName  Name of the registering plugin (for cleanup on unload)
   */
  registerPluginWsHandler(
    type: string,
    handler: (data: any, clientId?: string, userId?: string) => Promise<void> | void,
    pluginName: string,
  ): void {
    this.pluginWsHandlers.set(type, { handler, pluginName });
    this.logger.debug({ type, pluginName }, 'Plugin WS handler registered');
  }

  /**
   * Unregister all WebSocket handlers for a plugin (called on disable/unload).
   */
  unregisterPluginWsHandlers(pluginName: string): void {
    for (const [type, entry] of this.pluginWsHandlers) {
      if (entry.pluginName === pluginName) {
        this.pluginWsHandlers.delete(type);
      }
    }
    this.logger.debug({ pluginName }, 'Plugin WS handlers unregistered');
  }

  /**
   * Broadcast a message to all authenticated WebSocket clients.
   * Used by plugins to push real-time events.
   */
  broadcastToAuthenticated(message: any): void {
    const data = typeof message === 'string' ? message : JSON.stringify(message);
 for (const [, client] of this.clients) {
      if (client.authenticated && client.socket.readyState === 1) {
        try {
          client.socket.send(data);
        } catch {
          // ignore send errors on stale connections
        }
      }
    }
  }

  /**
   * Send a message to a single authenticated browser client by id.
   * Returns whether the message was delivered (client present,
   * authenticated, socket open, send succeeded). Used by the plugin WS
   * facade so plugins never touch the raw `clients` map.
   */
  sendToClient(clientId: string, message: unknown): boolean {
    const client = this.clients.get(clientId);
    if (!client || !client.authenticated || client.socket?.readyState !== 1) return false;
    try {
      // Always JSON-encode, matching the previous plugin send path exactly
      // (broadcastToAuthenticated passes strings through verbatim; plugins
      // expecting JSON must not get a different wire format per target).
      client.socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  // ── Discovered container accessors (for auto-import) ───────────────────

  getDiscoveredContainers(nodeId: string) {
    return this.discoveredContainers.get(nodeId) ?? [];
  }

  clearDiscoveredContainers(nodeId: string) {
    const had = (this.discoveredContainers.get(nodeId)?.length ?? 0) > 0;
    this.discoveredContainers.delete(nodeId);
    // Node went offline / list reset — keep admin viewers in sync.
    if (had) this.notifyDiscoveredServers(nodeId);
  }

  removeDiscoveredContainer(nodeId: string, containerId: string): boolean {
    const discovered = this.discoveredContainers.get(nodeId) ?? [];
    const filtered = discovered.filter((c) => c.containerId !== containerId);
    if (filtered.length !== discovered.length) {
      this.setDiscoveredContainers(nodeId, filtered);
      return true;
    }
    return false;
  }

  /**
   * Destroy the gateway: close all connections and clean up resources.
   */
  destroy(): void {
    this.logger.info('Destroying WebSocket gateway');
    if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
    if (this.pingInterval) clearInterval(this.pingInterval);
    if (this.subscriberSweepInterval) clearInterval(this.subscriberSweepInterval);
    if (this.adminReauthInterval) clearInterval(this.adminReauthInterval);
    if (this.globalReauthInterval) clearInterval(this.globalReauthInterval);
    for (const timer of this.discoveredEmitTimers.values()) clearTimeout(timer);
    this.discoveredEmitTimers.clear();
    for (const [nodeId, agent] of this.agents) {
      try {
        agent.socket.close();
      } catch {
        // ignore
      }
      this.agents.delete(nodeId);
        this.agentUpdateSent.delete(nodeId);
    }
    for (const clientId of this.handshakeTimeouts.keys()) {
      const timer = this.handshakeTimeouts.get(clientId);
      if (timer) clearTimeout(timer);
    }
    this.handshakeTimeouts.clear();
    for (const [clientId, client] of this.clients) {
      try {
        client.socket.close();
      } catch {
        // ignore
      }
      this.forgetClient(clientId);
    }
    // Reject (not just clear) pending requests so callers fail fast and no
    // per-request timeout timers outlive the gateway, and clear the relay so
    // app.close() cannot stall on a wedged relay promise.
    for (const [requestId, pending] of this.pendingAgentRequests) {
      clearTimeout(pending.timeout);
      pending.reject(new Error("Gateway shutting down"));
      this.pendingAgentRequests.delete(requestId);
    }
    if (this.activeBackupRelay) {
      clearTimeout((this.activeBackupRelay as any)._timeout);
      const { reject } = this.activeBackupRelay;
      this.activeBackupRelay = null;
      reject(new Error("Gateway shutting down"));
    }
    this.outbox.clear();
    this.sseSubscribers.clear();
    this.sseEventSubscribers.clear();
    this.globalSseSubscribers.clear();
    this.adminEventSubscribers.clear();
    this.pluginWsHandlers.clear();
    this.discoveredContainers.clear();
    this.logger.info('WebSocket gateway destroyed');
  }

  /**
   * Check if an agent needs to be updated to match the panel version.
   * Sends update_agent command with targetVersion if the agent is behind.
   * Tracks the last-sent version per node to avoid spamming on every health_report.
   *
   * Automatic updates are opt-in per node: a node the admin has not approved is
   * left alone and shows up as "update available" in the panel instead. A bad
   * release therefore cannot roll out across every node unattended.
   */
  async checkAgentUpdate(nodeId: string, agentVersion: unknown): Promise<void> {
    if (!agentVersion || typeof agentVersion !== 'string') return;

    if (!(await isNodeAutoUpdateEnabled(nodeId))) return;

    const panelVersion = (await import('../services/auto-updater.js')).getCurrentVersion();
    if (!panelVersion || panelVersion === 'unknown') return;

    const agentParts = agentVersion.replace(/^v/, '').split('.').map(Number);
    const panelParts = panelVersion.replace(/^v/, '').split('.').map(Number);
    const maxLen = Math.max(agentParts.length, panelParts.length);

    let agentBehind = false;
    for (let i = 0; i < maxLen; i++) {
      const cur = agentParts[i] || 0;
      const lat = panelParts[i] || 0;
      if (lat > cur) { agentBehind = true; break; }
      if (lat < cur) { break; }
    }

    if (!agentBehind) {
      this.agentUpdateSent.delete(nodeId);
      this.agentUpdateRetryAfter.delete(nodeId);
      return;
    }

    const retryAfter = this.agentUpdateRetryAfter.get(nodeId);
    if (retryAfter && Date.now() < retryAfter) {
      return;
    }

    // Only send update if we haven't already requested this exact target version.
    const lastSent = this.agentUpdateSent.get(nodeId);
    if (lastSent === panelVersion) return;

    this.logger.info(
      { nodeId, agentVersion, panelVersion },
      'Agent version behind panel — sending update_agent command',
    );

    const sent = await this.sendToAgent(nodeId, {
      type: 'update_agent',
      targetVersion: panelVersion,
    });

    if (sent) {
      this.agentUpdateSent.set(nodeId, panelVersion);
    }
  }
}
