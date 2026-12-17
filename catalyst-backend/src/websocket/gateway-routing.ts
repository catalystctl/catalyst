import {type Prisma} from '../generated/prisma/client.js';

import {ServerState, ErrorCodes} from "../shared-types.js";
import {hasPermission} from "../lib/permissions.js";
import {resolveAllowedUsersForServerBatch} from "../lib/server-access-batch.js";

import { buildServerStartMessage } from "../services/start-message.js";
import {parseStoredPortBindings} from "../lib/template-runtime.js";
import {captureSystemError} from "../services/error-logger.js";
import {backupRowFailed, markBackupFailedMetadata, mergeBackupMetadata} from "../lib/backup-progress.js";
import {publishFanout} from "../lib/event-bus.js";
import {isSuspensionEnforced} from "../config.js";
import {evaluateGlobalSseDelivery} from "./gateway-utils.js";
import {type AdminSseSubscriber, type GlobalSseSubscriber} from './gateway-shared.js';
import {GatewayClient} from './gateway-client.js';
import type {} from './gateway-api.js';
import {GatewayBase} from './gateway-base.js';


interface GatewayRoutingRefs {

  clearDiscoveredContainers(nodeId: string): void;
  failPendingRequestsForNode(nodeId: string, reason: string): number ;
  rejectBackupRelay(sourceNodeId: string, err: Error): void ;
  sendToAgent(nodeId: string, message: unknown): Promise<boolean> ;
}

export class GatewayRouting extends GatewayClient {
  /**
   * Route a message to all subscribed clients (WebSocket + SSE).
   * Used for server-scoped events (state changes, backups, alerts).
   */
  async routeToClients(serverId: string, message: any): Promise<void> {
    if (message?.type === "server_state_update" && typeof message.state === "string") {
      this.notifyServerStateUpdate(serverId, message.state);
    }
    // The allowlist comes from the 30s access cache; grant/revoke/transfer
    // mutations invalidate it explicitly (invalidateServerAccess via the
    // server-access cache-bus channel), so state-change events no longer
    // bypass the cache and recompute over every connected user.
    const allowedUsers = await this.getAllowedUsersForServer(serverId);
    if (!allowedUsers) return;

    // Enforce the allowlist on every SSE emit: handshake-scoped global subs
    // and per-server SSE subs are filtered here too, so a revoke between
    // subscribe and emit still drops the event.


    // Console data is relayed verbatim: the terminal renderer (xterm.js /
    // React text nodes) treats it as text, never HTML.
    const messageToSend = message;

    // Serialize once — the same payload goes to every WS client and SSE
    // subscriber below. Per-client JSON.stringify in this loop was the
    // hottest avoidable allocation on the realtime path.
    const wire = JSON.stringify(messageToSend);
    if (messageToSend?.type === 'resource_stats') {
      if (this.latestResourceStatsWire.get(serverId) === wire) return;
      this.latestResourceStatsWire.set(serverId, wire);
    }

    const indexedClientIds = this.serverClients.get(serverId);
    if (indexedClientIds) {
      for (const clientId of indexedClientIds) {
        const client = this.clients.get(clientId);
        if (!client || !client.subscriptions.has(serverId)) continue;
        if (allowedUsers.has(client.userId)) {
          if (client.socket.readyState === 1) {
            // Skip clients whose socket is congested — mirrors the agent
            // backpressure guard and bounds per-connection buffering.
            if (Number(client.socket.bufferedAmount ?? 0) > GatewayBase.CLIENT_BACKPRESSURE_BYTES) {
              continue;
            }
            client.socket.send(wire);
          }
        }
      }
    }

    const eventType = messageToSend.type;
    const sseEventSubs = this.sseEventSubscribers.get(serverId);
    if (sseEventSubs) {
      for (const [, sub] of sseEventSubs) {
        if (sub.eventTypes.includes(eventType)) {
          // Per-emit allowlist: drop SSE subscribers whose grant vanished
          // after the handshake (revoke/transfer) instead of relying on the
          // prune sweep alone.
          const subUser = (sub as { userId?: string }).userId;
          if (subUser && !allowedUsers.has(subUser)) continue;
          sub.lastActivity = Date.now();
          try { sub.push(eventType, wire); } catch (err) { this.warnEmitFailure('per-server-sse', eventType, err); }
        }
      }
    }

    // Also push to global SSE subscribers. Scope is evaluated per emit:
    // a payload serverId outside the subscriber's handshake snapshot still
    // delivers when the live access check below (bypass-cache on mutation
    // fan-out) allows the subscriber — closes the "grant newer than snapshot"
    // gap (G3) for server_created / new shares. User-scoped payloads only
    // reach their own subscriber.
    const payloadUserId = typeof messageToSend?.userId === 'string' ? (messageToSend.userId as string) : undefined;
    for (const [, sub] of this.globalSseSubscribers) {
      if (!sub.eventTypes.includes(eventType)) continue;
      const decision = evaluateGlobalSseDelivery({ serverId, userId: payloadUserId }, sub);
      if (decision === 'drop') continue;
      const globalUser = sub.userId;
      // Also covers 'recheck-live': allowedUsers was just resolved above.
      if (globalUser && !allowedUsers.has(globalUser)) continue;
      sub.lastActivity = Date.now();
      try { sub.push(eventType, wire); } catch (err) { this.warnEmitFailure('global-sse', eventType, err); }
    }

    publishFanout({ scope: 'server', serverId, eventType, payload: messageToSend, wire });
  }

  async deliverToLocalSubscribers(serverId: string, message: unknown): Promise<void> {
    const msg = message as { type?: string };
    const eventType = typeof msg?.type === 'string' ? msg.type : 'message';
    await this.deliverServerFanoutLocally(serverId, eventType, message);
  }

  async deliverToLocalGlobalSubscribers(eventType: string, data: unknown): Promise<void> {
    try {
      const eventData = JSON.stringify(data);
      const payload = (data ?? {}) as { serverId?: unknown; userId?: unknown };
      for (const [, sub] of this.globalSseSubscribers) {
        if (!sub.eventTypes.includes(eventType)) continue;
        const decision = evaluateGlobalSseDelivery(payload, sub);
        if (decision === 'drop') continue;
        if (decision === 'recheck-live') {
          // Snapshot predates the grant — deliver only after a live check
          // (30s access cache, DB fallback on miss).
          if (!sub.userId || typeof payload.serverId !== 'string') continue;
          if (!(await this.serverAllowsUser(payload.serverId, sub.userId))) continue;
        }
        sub.lastActivity = Date.now();
        try {
          sub.push(eventType, eventData);
        } catch (err) {
          this.warnEmitFailure('global-sse-remote', eventType, err);
        }
      }
    } catch (err) {
      this.logger.warn({ err, eventType }, 'Remote global fan-out delivery failed');
    }
  }

  deliverToLocalAdminSubscribers(eventType: string, data: unknown): void {
    const eventData = JSON.stringify(data);
    for (const [, sub] of this.adminEventSubscribers) {
      if (sub.eventTypes.includes(eventType)) {
        sub.lastActivity = Date.now();
        try {
          sub.push(eventType, eventData);
        } catch (err) {
          this.warnEmitFailure('admin-sse-remote', eventType, err);
        }
      }
    }
  }

  /** Unified remote delivery for server-scoped events (access-checked). */
  async deliverServerFanoutLocally(serverId: string, eventType: string, payload: unknown): Promise<void> {
    const allowedUsers = await this.getAllowedUsersForServer(serverId);
    if (!allowedUsers) return;
    // Console output is console.read territory (mirrors routeConsoleToSubscribers).
    // The second allowlist is only resolved for console-scoped fan-out events
    // so the hot path keeps a single access fetch for everything else.
    const isConsoleEvent = eventType === 'console_output';
    let consoleAllowedUsers: Set<string> | null = null;
    if (isConsoleEvent) {
      consoleAllowedUsers = await this.getAllowedUsersForServer(serverId, false, "console.read");
      if (!consoleAllowedUsers) return;
    }
    const data = JSON.stringify(payload);
    const indexedClientIds = this.serverClients.get(serverId);
    if (indexedClientIds) {
      for (const clientId of indexedClientIds) {
        const client = this.clients.get(clientId);
        if (!client || !client.subscriptions.has(serverId)) continue;
        if (!allowedUsers.has(client.userId)) continue;
        if (isConsoleEvent) {
          // Mirror local console delivery: only clients holding a console
          // subscription (granted at subscribe time via console.read) receive
          // console_output; the console.read allowlist is the revocation backstop.
          if (!client.consoleSubscriptions?.has(serverId)) continue;
          if (!consoleAllowedUsers?.has(client.userId)) continue;
        }
        if (client.socket.readyState === 1) {
          try { client.socket.send(data); } catch { /* ignore */ }
        }
      }
    }
    const sseEventSubs = this.sseEventSubscribers.get(serverId);
    if (sseEventSubs) {
      for (const [, sub] of sseEventSubs) {
        if (!sub.eventTypes.includes(eventType)) continue;
        // Per-subscriber allowlist (same as local routeToClients): a grant
        // revoked after the handshake drops the subscriber here too.
        const subUser = sub.userId;
        if (subUser && !allowedUsers.has(subUser)) continue;
        sub.lastActivity = Date.now();
        try { sub.push(eventType, data); } catch (err) { this.warnEmitFailure('per-server-sse-remote', eventType, err); }
      }
    }
    const remotePayload = (payload ?? {}) as { userId?: unknown };
    const remotePayloadUserId = typeof remotePayload.userId === 'string' ? remotePayload.userId : undefined;
    for (const [, sub] of this.globalSseSubscribers) {
      if (!sub.eventTypes.includes(eventType)) continue;
      const decision = evaluateGlobalSseDelivery({ serverId, userId: remotePayloadUserId }, sub);
      if (decision === 'drop') continue;
      // Snapshot miss → re-check against the access list resolved above.
      if (decision === 'recheck-live' && !(sub.userId && allowedUsers.has(sub.userId))) continue;
      sub.lastActivity = Date.now();
      try { sub.push(eventType, data); } catch (err) { this.warnEmitFailure('global-sse-remote', eventType, err); }
    }
    // Console SSE streams receive console_output only: eula_required/error
    // reach them through the server-scoped registries above (locally they
    // never arrive on the console stream either — pushing them here was a
    // remote-only asymmetry).
    if (isConsoleEvent && consoleAllowedUsers) {
      const sseSubs = this.sseSubscribers.get(serverId);
      if (sseSubs) {
        for (const [, sub] of sseSubs) {
          const consoleUser = sub.userId;
          if (consoleUser && !consoleAllowedUsers.has(consoleUser)) continue;
          sub.lastActivity = Date.now();
          try { sub.push(eventType, data); } catch (err) { this.warnEmitFailure('console-sse-remote', eventType, err); }
        }
      }
    }
  }

  /**
   * Push an event to all global SSE subscribers listening for that event type.
   * Used for cross-server lifecycle events and user-scoped events (payload
   * `userId` — delivered only to that user's own subscriber, full-admin
   * unfiltered streams aside).
   *
   * Snapshot-miss subscribers (payload serverId outside the handshake access
   * snapshot) are re-checked live so events for servers granted/created after
   * the connect still deliver (gap G3): read-tier admins (admin.read via
   * hasGrant: admin.read/admin.write/*) deliver through the explicit
   * admin_read branch — including events whose server row is already gone
   * (server_deleted), where serverAllowsUser() cannot resolve — and everyone
   * else through the per-server access allowlist.
   *
   * @param eventType - The event type (e.g. 'alert', 'server_created')
   * @param data - Event payload
   */
  async pushToGlobalSubscribers(eventType: string, data: unknown): Promise<void> {
    try {
      const eventData = JSON.stringify(data);
      // When payload carries a serverId, honor per-subscriber server scope so
      // non-admin global streams cannot observe other tenants' lifecycle events.
      const payload = (data ?? {}) as { serverId?: unknown; userId?: unknown };
      const deliver = (sub: GlobalSseSubscriber) => {
        sub.lastActivity = Date.now();
        try {
          sub.push(eventType, eventData);
        } catch (err) {
          // subscriber connection closed — will be cleaned up
          this.warnEmitFailure('global-sse', eventType, err);
        }
      };
      const recheck: GlobalSseSubscriber[] = [];
      for (const [, sub] of this.globalSseSubscribers) {
        if (!sub.eventTypes.includes(eventType)) continue;
        const decision = evaluateGlobalSseDelivery(payload, sub);
        if (decision === 'deliver') {
          // Cheap per-emit revocation gate for unfiltered feeds: the 60s
          // sweeper caches its result; skip delivery once the subscriber has
          // been marked revoked (scoped subscribers are allowlisted per emit).
          if (sub.serverIds === undefined && sub.adminOk === false) continue;
          deliver(sub);
        } else if (decision === 'recheck-live') recheck.push(sub);
      }
      if (recheck.length > 0 && typeof payload.serverId === 'string') {
        const adminReadCache = new Map<string, boolean>();
        for (const sub of recheck) {
          if (!sub.userId) continue;
          // Explicit admin_read branch: read-tier admins receive every
          // server's lifecycle events by contract, not by snapshot accident.
          let isAdminRead = adminReadCache.get(sub.userId);
          if (isAdminRead === undefined) {
            isAdminRead = await this.userHasAdminRead(sub.userId);
            adminReadCache.set(sub.userId, isAdminRead);
          }
          if (isAdminRead || (await this.serverAllowsUser(payload.serverId, sub.userId))) deliver(sub);
        }
      }
      publishFanout({ scope: 'global', eventType, payload: data, wire: eventData });
    } catch (err) {
      this.logger.warn({ err, eventType }, 'pushToGlobalSubscribers failed');
    }
  }


  /**
   * Push an event to all admin SSE subscribers listening for that event type.
   * Used for entity-level events (users, nodes, templates, alerts) in admin context.
   */
  pushToAdminSubscribers(eventType: string, data: unknown): void {
    const eventData = JSON.stringify(data);
    for (const [, sub] of this.adminEventSubscribers) {
      if (sub.eventTypes.includes(eventType)) {
        sub.lastActivity = Date.now();
        try {
          sub.push(eventType, eventData);
        } catch (err) {
          // subscriber connection closed — will be cleaned up
          this.warnEmitFailure('admin-sse', eventType, err);
        }
      }
    }
    publishFanout({ scope: 'admin', eventType, payload: data, wire: eventData });
  }

  /**
   * Register an SSE subscriber for admin entity events.
   * Returns an unsubscribe function.
   *
   * @param opts.userId - Stream owner; the periodic re-auth sweeper re-checks
   *   admin.read for it and closes the stream on revocation.
   * @param opts.close - Ends the hijacked socket when re-auth fails.
   */
  addAdminEventSubscriber(
    eventTypes: string[],
    push: (event: string, data: any) => void,
    opts?: { userId?: string; close?: () => void },
  ): { unsubscribe: () => void; touch: () => void } {
    const subscriberId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    this.adminEventSubscribers.set(subscriberId, {
      eventTypes,
      push,
      lastActivity: Date.now(),
      userId: opts?.userId,
      close: opts?.close,
    });
    this.logger.debug({ subscriberId, eventTypes }, 'Admin SSE subscriber added');
    const unsubscribe = () => {
      this.adminEventSubscribers.delete(subscriberId);
      this.logger.debug({ subscriberId }, 'Admin SSE subscriber removed');
    };
    // Heartbeat keepalive for the idle sweeper (see addSseEventSubscriber).
    const touch = () => {
      const sub = this.adminEventSubscribers.get(subscriberId);
      if (sub) sub.lastActivity = Date.now();
    };
    return { unsubscribe, touch };
  }

  /**
   * Active admin entity-events SSE subscribers (route cap: 150, checked
   * before the stream is hijacked so a full stream still returns JSON 503).
   */
  getAdminSseSubscriberCount(): number {
    return this.adminEventSubscribers.size;
  }

  /**
   * Resolve the server's allowed-user set through the 30s access cache.
   * Returns null when the server no longer exists. The console path used to
   * run an uncached findUnique per console line — at the configured console
   * rate cap that is a per-line DB flood across every instance.
   * Pass bypassCache=true on handshake/auth paths so grant changes apply
   * immediately instead of waiting out the TTL.
   */
  async getAllowedUsersForServer(
    serverId: string,
    bypassCache = false,
    requiredPermission = "server.read",
  ): Promise<Set<string> | null> {
    const cacheKey = `${serverId}:${requiredPermission}`;
    const now = Date.now();
    const cached = this.serverAccessCache.get(cacheKey);
    if (!bypassCache && cached && cached.expiresAt > now) return cached.allowedUsers;
    const server = await this.prisma.server.findUnique({
      where: { id: serverId },
      include: {
        access: { select: { userId: true, permissions: true } },
        node: { select: { id: true, nodeAssignments: { select: { userId: true, roleId: true } } } },
      },
    });
    if (!server) return null;
    // Same decision as subscribe: owner + explicit access + admins +
    // node-managers (node.server_manage) + role grants. Cached allowlist
    // must not be narrower than the subscribe check or valid viewers lose
    // fan-out.
    // console.read narrows the baseline to rows that actually carry it: the
    // console subscribe checks require console.read in the row (or a role
    // grant), so seeding every row here would keep revoked console readers
    // streaming (REALTIME_AUDIT P1.4).
    const baselineAccess =
      requiredPermission === "console.read"
        ? server.access.filter((a) => (a.permissions ?? []).includes("console.read"))
        : server.access;
    let allowedUsers: Set<string>;
    try {
      const candidateIds = new Set<string>([
        server.ownerId,
        ...baselineAccess.map((a) => a.userId),
      ]);
      for (const assignment of (server.node as unknown as { nodeAssignments?: Array<{ userId?: string | null }> })?.nodeAssignments ?? []) {
        if (assignment.userId) candidateIds.add(assignment.userId);
      }
      for (const clientId of this.serverClients.get(serverId) ?? []) {
        const client = this.clients.get(clientId);
        if (client?.userId) candidateIds.add(client.userId);
      }
      // SSE subscribers are delivery targets too. Only WS clients were
      // candidates before, so SSE-only admins and role-grant holders never
      // resolved into the allowlist — their streams opened but silently
      // received nothing at the per-emit gate.
      for (const subs of [this.sseSubscribers.get(serverId), this.sseEventSubscribers.get(serverId)]) {
        if (!subs) continue;
        for (const [, sub] of subs) {
          const uid = (sub as { userId?: string }).userId;
          if (uid) candidateIds.add(uid);
        }
      }
      for (const [, sub] of this.globalSseSubscribers) {
        if (!sub.userId) continue;
        if (sub.serverIds === undefined || sub.serverIds.has(serverId)) candidateIds.add(sub.userId);
      }
      // One batched resolution (4 queries) instead of per-candidate serial
      // resolveServerPermissions + hasNodeAccess queries.
      allowedUsers = await resolveAllowedUsersForServerBatch(
        this.prisma,
        server,
        requiredPermission,
        candidateIds,
      );
    } catch {
      // owner+access baseline still enforced
      allowedUsers = new Set([server.ownerId, ...baselineAccess.map((a) => a.userId)]);
    }
    this.serverAccessCache.set(cacheKey, { allowedUsers, expiresAt: now + GatewayBase.SERVER_ACCESS_TTL_MS, grantVersion: this.grantVersion });
    return allowedUsers;
  }

  /**
   * Live server-access check for a single user (server.read).
   * Reads the 30s serverAccessCache and falls back to a full DB resolution
   * on miss/expiry — the same source routeToClients uses per emit. Used when
   * a global-stream subscriber's handshake snapshot predates a grant
   * (server_created / mid-session share): deliver only if access is real.
   */
  async serverAllowsUser(serverId: string, userId: string): Promise<boolean> {
    const allowedUsers = await this.getAllowedUsersForServer(serverId);
    return allowedUsers !== null && allowedUsers.has(userId);
  }

  async routeConsoleToSubscribers(serverId: string, message: any) {
    // Console output is console.read territory. stats and lifecycle fan-out
    // use routeToClients (server.read); this path must not piggyback on it.
    const allowedUsers = await this.getAllowedUsersForServer(serverId, false, "console.read");
    if (!allowedUsers) {
      return;
    }

    // Relay console data verbatim — xterm.js / React render it as text, so
    // stripping < > only corrupted output (mangled redirects, eaten arrows).
    // Authorization happens above; message size limits at ingestion.
    // One serialization for all clients — per-client stringify was O(N)
    // allocations per console line on the hottest path.
    const wire = JSON.stringify(message);

    const indexedClientIds = this.serverClients.get(serverId);
    if (indexedClientIds) {
      for (const clientId of indexedClientIds) {
        const client = this.clients.get(clientId);
        if (!client || !client.subscriptions.has(serverId)) {
          continue;
        }
        // Console output is console.read territory. The subscribe handler
        // recorded consoleSubscriptions for holders; server.read-only viewers
        // must not receive it. allowedUsers stays as a revocation backstop.
        if (!client.consoleSubscriptions?.has(serverId)) {
          continue;
        }
        if (allowedUsers.has(client.userId)) {
          try {
            if (
              client.socket.readyState === 1 &&
              Number(client.socket.bufferedAmount ?? 0) <= GatewayBase.CLIENT_BACKPRESSURE_BYTES
            ) {
              client.socket.send(wire);
            }
          } catch {
            // Stale socket — ignore
          }
        }
      }
    }

    const msgType = message.type;

    // Console SSE subscribers only need console_output, eula_required, error, and connected.
    // Skip high-frequency non-console events (resource_stats, server_state_update, etc.)
    // to avoid flooding the SSE connection with irrelevant data.
    if (
      msgType !== 'console_output' &&
      msgType !== 'eula_required' &&
      msgType !== 'error' &&
      msgType !== 'connected'
    ) {
      return;
    }

    const event = msgType;
    const payload = {
      serverId: message.serverId,
      stream: message.stream ?? 'stdout',
      data: (message as any).data ?? '',
      timestamp: message.timestamp ?? new Date().toISOString(),
      type: message.type,
      logId: message.logId ?? message.id ?? undefined,
      eulaText: message.eulaText,
      eulaServerUuid: message.serverUuid,
      error: message.error,
      code: message.code,
    };
    const eventData = JSON.stringify(payload);

    // Also push to SSE subscribers (HTTP/2 streaming)
    const sseSubs = this.sseSubscribers.get(serverId);
    if (sseSubs) {
      for (const [, sub] of sseSubs) {
        const consoleUser = (sub as { userId?: string }).userId;
        if (consoleUser && !allowedUsers.has(consoleUser)) continue;
        sub.lastActivity = Date.now();
        try {
          sub.push(event, eventData);
        } catch {
          // Stale subscriber — ignore
        }
      }
    }
    // Always fan out so viewers on other instances receive console output
    // even when this instance has no local SSE subscribers.
    publishFanout({ scope: 'server', serverId, eventType: event, payload, wire: eventData });
  }

  // ── SSE Subscriber Management ────────────────────────────────────────────────

  /**
   * Register an SSE subscriber for a server's console output.
   * Returns an unsubscribe function to call when the SSE connection closes.
   */
  addSseSubscriber(
    serverId: string,
    push: (event: string, data: string) => void,
    userId?: string,
    close?: () => void,
  ): { unsubscribe: () => void; touch: () => void } {
    if (!this.sseSubscribers.has(serverId)) {
      this.sseSubscribers.set(serverId, new Map());
    }
    const sseSubs = this.sseSubscribers.get(serverId);
    if (sseSubs && sseSubs.size >= this.MAX_SSE_CONSOLE_PER_SERVER) {
      throw new Error(`SSE console subscriber cap reached for server ${serverId}`);
    }
    const subscriberId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    if (sseSubs) {
      sseSubs.set(subscriberId, { push, lastActivity: Date.now(), userId, close });
    }
    this.logger.debug({ serverId, subscriberId }, 'SSE subscriber added');

    const unsubscribe = () => {
      const subs = this.sseSubscribers.get(serverId);
      if (subs) {
        subs.delete(subscriberId);
        if (subs.size === 0) {
          this.sseSubscribers.delete(serverId);
        }
        this.logger.debug({ serverId, subscriberId }, 'SSE subscriber removed');
      }
    };

    const touch = () => {
      const subs = this.sseSubscribers.get(serverId);
      if (subs) {
        const sub = subs.get(subscriberId);
        if (sub) {
          sub.lastActivity = Date.now();
        }
      }
    };

    return { unsubscribe, touch };
  }

  /**
   * Check how many SSE subscribers are active for a server.
   */
  getSseSubscriberCount(serverId: string): number {
    return this.sseSubscribers.get(serverId)?.size ?? 0;
  }

  /**
   * Register an SSE subscriber for specific event types on a server.
   * Returns an unsubscribe function.
   *
   * @param serverId - The server to subscribe to
   * @param eventTypes - Array of event types to receive (e.g. ['server_state_update', 'backup_complete'])
   * @param push - Function called with (eventType, eventData) when matching messages arrive
   */
  addSseEventSubscriber(
    serverId: string,
    eventTypes: string[],
    push: (event: string, data: any) => void,
    userId?: string,
    close?: () => void,
  ): { unsubscribe: () => void; touch: () => void } {
    if (!this.sseEventSubscribers.has(serverId)) {
      this.sseEventSubscribers.set(serverId, new Map());
    }
    const sseEventSubs = this.sseEventSubscribers.get(serverId);
    if (sseEventSubs && sseEventSubs.size >= this.MAX_SSE_EVENTS_PER_SERVER) {
      throw new Error(`SSE event subscriber cap reached for server ${serverId}`);
    }
    const subscriberId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    if (sseEventSubs) {
      sseEventSubs.set(subscriberId, { eventTypes, push, lastActivity: Date.now(), userId, close });
    }
    this.logger.debug({ serverId, subscriberId, eventTypes }, 'SSE event subscriber added');

    const unsubscribe = () => {
      const subs = this.sseEventSubscribers.get(serverId);
      if (subs) {
        subs.delete(subscriberId);
        if (subs.size === 0) {
          this.sseEventSubscribers.delete(serverId);
        }
        this.logger.debug({ serverId, subscriberId }, 'SSE event subscriber removed');
      }
    };

    // Heartbeat keepalive: without touching lastActivity, the idle sweeper
    // removes live-but-quiet subscribers after 300s while the browser still
    // shows a connected stream.
    const touch = () => {
      const subs = this.sseEventSubscribers.get(serverId);
      const sub = subs?.get(subscriberId);
      if (sub) sub.lastActivity = Date.now();
    };

    return { unsubscribe, touch };
  }

  /**
   * Get count of SSE event subscribers for a server.
   */
  getSseEventSubscriberCount(serverId: string): number {
    return this.sseEventSubscribers.get(serverId)?.size ?? 0;
  }

  /**
   * Register a global SSE subscriber that receives events for specific servers.
   * Used by SSE endpoints (events stream, metrics stream) to avoid per-WS subscriptions.
   *
   * @param eventTypes - Array of event types to receive (e.g. ['server_state_update', 'resource_stats'])
   * @param push - Function called with (eventType, eventData) when matching messages arrive
   * @param serverIds - Optional list of server IDs to filter events to (if non-empty, events from other servers are ignored)
   */
  getLatestResourceStats(serverId: string): Record<string, unknown> | undefined {
    return this.latestResourceStats.get(serverId);
  }

  /**
   * Replace a stopped/offline server cached live stats with zeros and push
   * them to SSE/WS subscribers. The agent stops sending resource_stats when
   * the container is not running, so without this the last running sample
   * (e.g. 4.8 GB) stays cached forever and fresh page loads render stale
   * memory as if the offline server were still using it. Disk usage is
   * preserved because files remain on disk while stopped.
   */
  async broadcastZeroedResourceStats(serverId: string): Promise<void> {
    const prev = this.latestResourceStats.get(serverId) as Record<string, unknown> | undefined;
    const diskUsageMb = typeof prev?.diskUsageMb === 'number' ? (prev.diskUsageMb as number) : 0;
    const diskTotalMb = typeof prev?.diskTotalMb === 'number' ? (prev.diskTotalMb as number) : 0;
    const payload = {
      type: 'resource_stats',
      serverId,
      cpuPercent: 0,
      memoryUsageMb: 0,
      networkRxBytes: '0',
      networkTxBytes: '0',
      diskIoMb: 0,
      diskUsageMb,
      diskTotalMb,
      timestamp: Date.now(),
    };
    this.latestResourceStats.set(serverId, payload);
    await this.routeToClients(serverId, payload);
  }

  addGlobalSseSubscriber(
    eventTypes: string[],
    push: (event: string, data: any) => void,
    serverIds?: string[],
    userId?: string,
    close?: () => void,
  ): { unsubscribe: () => void; touch: () => void } {
    const subscriberId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    this.globalSseSubscribers.set(subscriberId, {
      eventTypes,
      push,
      // undefined = no filter (full admin). Explicit empty array = no servers allowed.
      serverIds: serverIds === undefined ? undefined : new Set(serverIds),
      lastActivity: Date.now(),
      userId,
      // Ends the hijacked socket when the unfiltered-feed re-auth sweeper
      // fails (mirrors addAdminEventSubscriber).
      close,
    });
    this.logger.debug({ subscriberId, eventTypes, serverIds }, 'Global SSE subscriber added');


    const unsubscribe = () => {
      this.globalSseSubscribers.delete(subscriberId);
      this.logger.debug({ subscriberId }, 'Global SSE subscriber removed');
    };

    // Heartbeat keepalive for the idle sweeper (see addSseEventSubscriber).
    const touch = () => {
      const sub = this.globalSseSubscribers.get(subscriberId);
      if (sub) sub.lastActivity = Date.now();
    };

    return { unsubscribe, touch };
  }

  /**
   * Active global SSE subscribers (all-servers events + metrics streams).
   * Route cap: 200, enforced before the stream is hijacked (JSON 503 path).
   */
  getGlobalSseSubscriberCount(): number {
    return this.globalSseSubscribers.size;
  }

  allowConsoleCommand(clientId: string) {
    const now = Date.now();
    const windowMs = this.consoleInputLimit.windowMs;
    const limit = this.consoleInputLimit.max;
    this.maybeRefreshConsoleLimits(now);
    const existing = this.clientCommandCounters.get(clientId);
    if (!existing || now >= existing.resetAt) {
      this.clientCommandCounters.set(clientId, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (existing.count >= limit) {
      return false;
    }
    existing.count += 1;
    return true;
  }

  maybeRefreshConsoleLimits(now = Date.now()) {
    if (now - this.lastConsoleLimitRefreshAt < this.consoleLimitRefreshIntervalMs) {
      return;
    }
    this.lastConsoleLimitRefreshAt = now;
    this.refreshConsoleLimits().catch((err) =>
      this.logger.warn({ err }, "Failed to refresh console rate limits")
    );
  }

  allowConsoleOutput(serverId: string) {
    const now = Date.now();
    const windowMs = this.consoleOutputLimit.windowMs;
    const limit = this.consoleOutputLimit.max;
    const existing = this.consoleOutputCounters.get(serverId);
    if (!existing || now >= existing.resetAt) {
      this.consoleOutputCounters.set(serverId, { count: 1, resetAt: now + windowMs, warned: false });
      return true;
    }
    existing.count += 1;
    return existing.count <= limit;
  }

  async maybeWarnConsoleThrottle(serverId: string) {
    const now = Date.now();
    const entry = this.consoleOutputCounters.get(serverId);
    if (!entry || entry.warned || now >= entry.resetAt) {
      return;
    }
    entry.warned = true;
    await this.routeConsoleToSubscribers(serverId, {
      type: "console_output",
      serverId,
      stream: "system",
      data: "[Catalyst] Console output throttled.\n",
      timestamp: now,
    });
  }

  async requestConsoleStream(serverId: string, serverUuid: string) {
    const server = await this.prisma.server.findUnique({
      where: { id: serverId },
    });
    if (!server) {
      return;
    }
    const resumeKey = `${server.nodeId}:${serverId}`;
    const now = Date.now();
    const last = this.consoleResumeTimestamps.get(resumeKey) ?? 0;
    if (now - last < 1000) {
      return;
    }
    this.consoleResumeTimestamps.set(resumeKey, now);
    const agent = this.agents.get(server.nodeId);
    if (agent && agent.socket.readyState === 1) {
      agent.socket.send(
        JSON.stringify({
          type: "resume_console",
          serverId,
          serverUuid,
        })
      );
    }
  }

  startHeartbeatCheck() {
    this.heartbeatInterval = setInterval(() => {
      const now = Date.now();
      const timeout = 60000; // 60 seconds - agent sends every 15s

      for (const [nodeId, agent] of this.agents) {
        if (now - agent.lastHeartbeat > timeout) {
          this.logger.warn(`Agent heartbeat timeout: ${nodeId}`);
          this.bumpCounter(this.reliabilityHeartbeatTimeouts, nodeId);
          // terminate(), not close(): a half-open socket will never complete a
          // close-frame handshake, leaving the connection lingering for minutes.
          this.terminateSocket(agent.socket);
          this.agents.delete(nodeId);
        this.agentUpdateSent.delete(nodeId);
          this.pendingReconcile.delete(nodeId);
          // Full disconnect cleanup — the socket's own onClose handler will
          // early-return (its map entry is already gone), so the reap must do
          // everything the close path would have done.
          (this as unknown as GatewayRoutingRefs).failPendingRequestsForNode(nodeId, `Agent ${nodeId} heartbeat timeout`);
          (this as unknown as GatewayRoutingRefs).clearDiscoveredContainers(nodeId);
          (this as unknown as GatewayRoutingRefs).rejectBackupRelay(nodeId, new Error(`Source or target agent ${nodeId} disconnected mid-relay`));
          this.prisma.node.update({
            where: { id: nodeId },
            data: { isOnline: false },
          }).catch(err => {
            this.logger.error({ err, nodeId }, 'Failed to update node status on heartbeat timeout');
            captureSystemError({
              level: 'error',
              component: 'WebSocketGateway',
              message: `Failed to update node status on heartbeat timeout: ${nodeId}`,
              stack: err instanceof Error ? err.stack : undefined,
              metadata: { nodeId },
            }).catch(() => {});
          });
          this.pushToAdminSubscribers('node_updated', {
            type: 'node_updated',
            nodeId,
            isOnline: false,
            timestamp: Date.now(),
          });
          // Revert stuck backup/restore states (mirrors the onClose path) so
          // servers don't linger in CREATING_BACKUP/RESTORING until the
          // 15-minute watchdog fires.
          void this.revertStuckBackupStatesForNode(nodeId);
        }
      }
    }, 10000); // Check every 10 seconds
  }

  /**
   * Revert servers on a node that are stuck in CREATING_BACKUP/RESTORING to
   * STOPPED. Shared by the disconnect-close path and the heartbeat reaper.
   */
  async revertStuckBackupStatesForNode(nodeId: string): Promise<void> {
    let stuckServers: Array<{ id: string; status: string }>;
    try {
      stuckServers = await this.prisma.server.findMany({
        where: {
          nodeId,
          status: { in: [ServerState.CREATING_BACKUP, ServerState.RESTORING] },
        },
        select: { id: true, status: true },
      });
    } catch (err) {
      this.logger.error({ err, nodeId }, "Failed to revert stuck states on node disconnect");
      return;
    }
    if (stuckServers.length === 0) return;
    try {
      const serverIds = stuckServers.map((s) => s.id);
      const statusById = new Map(stuckServers.map((s) => [s.id, s.status] as const));
      // One updateMany for every stuck server, one backup lookup for all of
      // them, one createMany for logs; per-row work runs with bounded
      // concurrency instead of a serial N+1.
      await this.prisma.server.updateMany({
        where: {
          id: { in: serverIds },
          status: { in: [ServerState.CREATING_BACKUP, ServerState.RESTORING] },
        },
        data: { status: ServerState.STOPPED },
      });

      const backupServerIds = stuckServers
        .filter((s) => s.status === ServerState.CREATING_BACKUP)
        .map((s) => s.id);
      const pendingBackups = backupServerIds.length
        ? await this.prisma.backup
            .findMany({
              where: {
                serverId: { in: backupServerIds },
                sizeMb: 0,
                status: { in: ["pending", "running"] },
              },
              select: { id: true, serverId: true, metadata: true, status: true },
            })
            .catch(() => [])
        : [];
      const liveBackups = pendingBackups.filter((b) => !backupRowFailed(b));
      const reason = "Node disconnected while the backup was queued or running";

      // Bounded concurrency for the per-backup metadata updates.
      const CONCURRENCY = 10;
      for (let i = 0; i < liveBackups.length; i += CONCURRENCY) {
        await Promise.all(
          liveBackups.slice(i, i + CONCURRENCY).map((backup) =>
            this.prisma.backup
              .update({
                where: { id: backup.id },
                data: {
                  status: "failed",
                  error: reason,
                  metadata: markBackupFailedMetadata(backup.metadata, reason),
                },
              })
              .catch(() => {}),
          ),
        );
      }

      await this.prisma.serverLog.createMany({
        data: stuckServers.map((server) => ({
          serverId: server.id,
          stream: "system",
          data: `[Node Disconnect] Node ${nodeId} went offline while server was in ${server.status}. Transitioned to STOPPED.`,
        })),
      });

      await Promise.all(
        stuckServers.map(async (server) => {
          for (const backup of liveBackups.filter((b) => b.serverId === server.id)) {
            await this.routeToClients(server.id, {
              type: "backup_updated",
              serverId: server.id,
              backupId: backup.id,
              timestamp: Date.now(),
            }).catch(() => {});
          }
          await this.routeToClients(server.id, {
            type: "server_state_update",
            serverId: server.id,
            state: ServerState.STOPPED,
            reason: `Node ${nodeId} disconnected during ${statusById.get(server.id) ?? server.status}`,
            timestamp: Date.now(),
          }).catch(() => {});
          await this.broadcastZeroedResourceStats(server.id).catch(() => {});
          this.logger.info(
            { serverId: server.id, nodeId, fromStatus: statusById.get(server.id) ?? server.status },
            "Reverted stuck state to STOPPED on node disconnect"
          );
        }),
      );
    } catch (err) {
      this.logger.error({ err, nodeId }, "Failed to revert stuck states on node disconnect");
    }
  }

  /**
   * Refuse to publish a backup whose finished archive contradicts the
   * encryption it was created with (GHSA-hg89-9qpg-jx76).
   *
   * The row asked for an encrypted archive and the agent reported a plaintext
   * one — an archive that already passed the panel's verification must never
   * reach S3/SFTP: a storage reader without the Catalyst key would get the
   * server's files in the clear and every restore would fail. The agent-local
   * archive is kept so no data is lost; the operator sees a failed remote
   * upload with the reason.
   */
  async refusePlaintextRemoteUpload(
    serverId: string,
    backupId: string,
    mode: string,
    metadata: unknown,
  ): Promise<Prisma.InputJsonObject> {
    const reason =
      `Refusing the ${mode.toUpperCase()} upload: encryption was requested for this backup ` +
      `but the agent finished without encrypting the archive`;
    this.logger.error(
      { serverId, backupId, mode },
      "Refusing to publish a plaintext backup archive",
    );
    captureSystemError({
      level: 'error',
      component: 'WebSocketGateway',
      message: reason,
      metadata: { serverId, backupId, mode },
    }).catch(() => {});

    const next = mergeBackupMetadata(metadata, {
      remoteUploadStatus: "failed",
      remoteUploadError: reason,
    });
    await this.prisma.backup
      .update({ where: { id: backupId }, data: { metadata: next } })
      .catch((err) => {
        this.logger.warn({ err, backupId }, "Failed to record the refused remote upload");
      });
    await this.prisma.serverLog
      .create({
        data: { serverId, stream: "system", data: `[Backup] ${reason}.` },
      })
      .catch(() => {});
    await this.routeToClients(serverId, {
      type: "backup_updated",
      serverId,
      backupId,
      timestamp: Date.now(),
    }).catch(() => {});
    return next;
  }

  /**
   * Find the pending backup an agent failure belongs to.
   *
   * Newer agents name the server/backup in the error; the v1.93.7 agent only
   * reports `agent:create_backup` with no server, so fall back to the node's
   * oldest live pending backup — the agent archives one backup at a time in
   * dispatch order, so that is the one it was working on.
   */
  async resolveBackupFailureTarget(
    nodeId: string,
    hints: { serverId?: string; backupId?: string },
  ): Promise<{ serverId: string; backupId: string } | null> {
    if (hints.backupId) {
      const row = await this.prisma.backup.findFirst({
        where: {
          id: hints.backupId,
          sizeMb: 0,
          status: { in: ["pending", "running"] },
          server: { nodeId },
        },
        select: { id: true, serverId: true },
      });
      if (row) return { serverId: row.serverId, backupId: row.id };
    }
    if (hints.serverId) {
      const row = await this.prisma.backup.findFirst({
        where: {
          serverId: hints.serverId,
          sizeMb: 0,
          status: { in: ["pending", "running"] },
          server: { nodeId },
        },
        orderBy: { createdAt: "desc" },
        select: { id: true },
      });
      if (row) return { serverId: hints.serverId, backupId: row.id };
    }
    const row = await this.prisma.backup.findFirst({
      where: {
        sizeMb: 0,
        status: { in: ["pending", "running"] },
        server: { nodeId, status: ServerState.CREATING_BACKUP },
      },
      orderBy: { createdAt: "asc" },
      select: { id: true, serverId: true, metadata: true, status: true },
    });
    if (!row || backupRowFailed(row)) return null;
    return { serverId: row.serverId, backupId: row.id };
  }

  /**
   * Mark the restore-history row for an in-flight restore as finished.
   * Called from the agent's backup_restore_complete / backup_restore_failed.
   */
  async completeBackupRestore(
    serverId: string,
    backupId: string,
    restoreId: string | undefined,
    status: "completed" | "failed",
    error?: string,
  ): Promise<void> {
    const row = restoreId
      ? await this.prisma.backupRestore.findFirst({
          where: { id: restoreId, serverId, backupId },
          select: { id: true },
        })
      : await this.prisma.backupRestore.findFirst({
          where: { serverId, backupId, status: "pending" },
          orderBy: { startedAt: "desc" },
          select: { id: true },
        });
    if (!row) return;
    await this.prisma.backupRestore.update({
      where: { id: row.id },
      data: {
        status,
        completedAt: new Date(),
        ...(error ? { error: error.slice(0, 500) } : {}),
      },
    });
  }

  /**
   * Mark a pending backup failed with the agent's reason and return the server
   * to STOPPED. Without this a failed archive left the panel showing
   * "Creating backup" until the stuck-state watchdog fired (#446).
   */
  async failPendingBackup(
    target: { serverId: string; backupId: string },
    error: string,
    source: string,
  ): Promise<void> {
    const reason = (error || "Backup failed").slice(0, 500);
    const backup = await this.prisma.backup
      .findFirst({
        where: { id: target.backupId, serverId: target.serverId, sizeMb: 0 },
      })
      .catch(() => null);

    if (backup) {
      await this.prisma.backup
        .update({
          where: { id: backup.id },
          data: {
            status: "failed",
            error: reason,
            metadata: markBackupFailedMetadata(backup.metadata, reason),
          },
        })
        .catch((err) => {
          this.logger.warn({ err, backupId: backup.id }, "Failed to mark backup as failed");
        });
    }

    const reverted = await this.prisma.server.updateMany({
      where: { id: target.serverId, status: ServerState.CREATING_BACKUP },
      data: { status: ServerState.STOPPED },
    }).catch(() => ({ count: 0 }));

    await this.prisma.serverLog
      .create({
        data: {
          serverId: target.serverId,
          stream: "system",
          data: `[Backup] Backup failed (${source}): ${reason}`,
        },
      })
      .catch(() => {});

    if (reverted.count > 0) {
      await this.routeToClients(target.serverId, {
        type: "server_state_update",
        serverId: target.serverId,
        state: ServerState.STOPPED,
        reason: `Backup failed: ${reason.slice(0, 200)}`,
        timestamp: Date.now(),
      }).catch(() => {});
    }
    await this.routeToClients(target.serverId, {
      type: "backup_failed",
      serverId: target.serverId,
      backupId: backup?.id ?? target.backupId,
      error: reason,
      timestamp: Date.now(),
    }).catch(() => {});
    if (backup) {
      await this.routeToClients(target.serverId, {
        type: "backup_updated",
        serverId: target.serverId,
        backupId: backup.id,
        timestamp: Date.now(),
      }).catch(() => {});
    }
    this.logger.info(
      { serverId: target.serverId, backupId: backup?.id ?? target.backupId, source, reason },
      "Marked pending backup as failed",
    );
  }

  /**
   * Start a server again after a scheduled "backup & start" task. Re-reads the
   * row so it acts on the post-backup status, and reuses the scheduled `start`
   * action's payload shape.
   */
  async startServerAfterBackup(serverId: string): Promise<void> {
    const server = await this.prisma.server.findUnique({
      where: { id: serverId },
      include: { node: true, template: true },
    });
    if (!server) return;
    if (isSuspensionEnforced() && server.suspendedAt) {
      this.logger.warn({ serverId }, "Skipping start-after-backup: server is suspended");
      return;
    }
    if (server.status !== ServerState.STOPPED) {
      // Someone already acted on it (manual start, deletion, transfer…).
      this.logger.info(
        { serverId, status: server.status },
        "Skipping start-after-backup: server is not stopped",
      );
      return;
    }

    const { message: startMessage, hostNetworkIpError } = buildServerStartMessage({
      type: "start_server",
      server,
      portBindings: parseStoredPortBindings(server.portBindings),
    });
    if (hostNetworkIpError) {
      this.logger.warn(
        { serverId, nodeId: server.nodeId, error: hostNetworkIpError },
        "Starting after backup without CATALYST_NETWORK_IP: invalid host network IP",
      );
    }

    const sent = await (this as unknown as GatewayRoutingRefs).sendToAgent(server.nodeId, startMessage);
    if (sent) {
      this.logger.info({ serverId }, "Started server after scheduled backup");
    } else {
      this.logger.warn(
        { serverId },
        "Start-after-backup command could not be delivered to the agent",
      );
    }
  }
  /**
   * Panel-initiated WS ping loop. Heartbeats prove the agent→panel direction;
   * this proves panel→agent and updates liveness on pong so a silently
   * dead socket is reaped by the heartbeat check within one interval.
   */
  startPingLoop() {
    const PING_INTERVAL_MS = 30_000;
    this.pingInterval = setInterval(() => {
      for (const [, agent] of this.agents) {
        if (!agent.authenticated || agent.socket.readyState !== 1) continue;
        try {
          agent.socket.ping();
        } catch {
          // A failed ping means a broken pipe; the heartbeat timeout will
          // reap it — don't race it here.
        }
      }
    }, PING_INTERVAL_MS);
  }

  sweepCounters() {
    const now = Date.now();
    for (const [key, val] of this.consoleOutputCounters) {
      if (now >= val.resetAt) this.consoleOutputCounters.delete(key);
    }
    for (const [key, val] of this.clientCommandCounters) {
      if (now >= val.resetAt) this.clientCommandCounters.delete(key);
    }
    for (const [key, val] of this.agentMessageCounters) {
      if (now >= val.resetAt) this.agentMessageCounters.delete(key);
    }
    for (const [key, val] of this.agentMetricsCounters) {
      if (now >= val.resetAt) this.agentMetricsCounters.delete(key);
    }
    for (const [key, val] of this.serverMetricsCounters) {
      if (now >= val.resetAt) this.serverMetricsCounters.delete(key);
    }
    for (const [key, val] of this.consoleResumeTimestamps) {
      // Resume timestamps are single-use; expire after 60 seconds
      if (now - val > 60_000) this.consoleResumeTimestamps.delete(key);
    }
    for (const [nodeId, ts] of this.nodeLastPersistedSeen) {
      // Bound the heartbeat-throttle map: entries idle longer than 10 minutes
      // belong to nodes that are long gone.
      if (now - ts > 600_000) this.nodeLastPersistedSeen.delete(nodeId);
    }
    for (const [nodeId, queue] of this.outbox) {
      const fresh = queue.filter((e) => now - e.queuedAt <= GatewayBase.OUTBOX_TTL_MS);
      if (fresh.length === 0) {
        this.outbox.delete(nodeId);
      } else if (fresh.length !== queue.length) {
        this.outbox.set(nodeId, fresh);
      }
    }
    // Sweep the remaining counter maps: without these, an authenticated agent
    // (or console traffic) inflating entries for arbitrary server/node ids
    // grows the heap without bound (serverConsoleBytes was attacker-inflatable).
    for (const [key, val] of this.serverConsoleBytes) {
      if (now >= val.resetAt) this.serverConsoleBytes.delete(key);
    }
    for (const [key, val] of this.agentLimitWarnings) {
      if (now >= val.resetAt) this.agentLimitWarnings.delete(key);
    }
    for (const [key, val] of this.serverCommandCounters) {
      if (now >= val.resetAt) this.serverCommandCounters.delete(key);
    }
    for (const [key, val] of this.clientMessageCounters) {
      if (now >= val.resetAt) this.clientMessageCounters.delete(key);
    }
    for (const [key, val] of this.userCommandCounters) {
      if (now >= val.resetAt) this.userCommandCounters.delete(key);
    }
  }

  startMaintenanceSweep() {
    this.subscriberSweepInterval = setInterval(() => {
      this.sweepSseSubscribers();
      this.sweepSseEventSubscribers();
      this.sweepGlobalSubscribers();
      this.sweepAdminSubscribers();
      this.sweepCounters();
    }, 60000);
    // Admin streams authenticate once at subscribe time; re-check admin.read
    // periodically so a revoked admin does not keep receiving the feed.
    this.adminReauthInterval = setInterval(() => {
      void this.reauthAdminSubscribers();
    }, 60_000);
    // Same contract for unfiltered global (all-servers) streams: the feed is
    // the read tier (admin.read via hasGrant admits admin.read/admin.write/*).
    this.globalReauthInterval = setInterval(() => {
      void this.reauthGlobalSubscribers();
    }, 60_000);
  }

  sweepSseSubscribers() {
    const now = Date.now();
    // Console SSE connections are long-lived by design (agents may be offline for
    // extended periods while browsers stay connected). Use a 5-minute sweep to
    // avoid deleting active subscribers during agent reconnections.
    const SWEEP_MS = 300_000;
    for (const [serverId, subs] of this.sseSubscribers) {
      for (const [subId, sub] of subs) {
        if (now - sub.lastActivity > SWEEP_MS) {
          subs.delete(subId);
        }
      }
      if (subs.size === 0) {
        this.sseSubscribers.delete(serverId);
      }
    }
  }

  sweepSseEventSubscribers() {
    const now = Date.now();
    for (const [serverId, subs] of this.sseEventSubscribers) {
      for (const [subId, sub] of subs) {
        if (now - sub.lastActivity > 300_000) {
          subs.delete(subId);
        }
      }
      if (subs.size === 0) {
        this.sseEventSubscribers.delete(serverId);
      }
    }
  }

  sweepGlobalSubscribers() {
    const now = Date.now();
    for (const [subId, sub] of this.globalSseSubscribers) {
      if (now - sub.lastActivity > 300_000) {
        this.globalSseSubscribers.delete(subId);
      }
    }
  }

  /**
   * False when the account is banned or temporarily locked (session auth
   * parity: a valid session must not outlive a ban/lock). DB errors keep the
   * caller's previous verdict so a transient blip does not kick live streams.
   */
  async isAccountActive(userId: string, fallback: boolean): Promise<boolean> {
    try {
      const account = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { banned: true, lockedUntil: true },
      });
      if (!account) return false;
      if (account.banned) return false;
      if (account.lockedUntil && account.lockedUntil > new Date()) return false;
      return true;
    } catch {
      return fallback;
    }
  }

  sweepAdminSubscribers() {
    const now = Date.now();
    for (const [subId, sub] of this.adminEventSubscribers) {
      if (now - sub.lastActivity > 300_000) {
        this.adminEventSubscribers.delete(subId);
      }
    }
  }

  /**
   * Periodic admin-stream re-auth (P1-6): SSE has no per-request auth gate,
   * so admin.read is re-checked while the stream lives. On failure: push an
   * error event, close the hijacked socket, unsubscribe. Checks are batched
   * (Promise.allSettled) and deduplicated per userId within a run; the result
   * is cached on the subscriber between runs.
   */
  async reauthAdminSubscribers(): Promise<void> {
    if (this.adminEventSubscribers.size === 0) return;
    const checks = new Map<string, Promise<boolean>>();
    const targets: Array<[string, AdminSseSubscriber]> = [];
    for (const [subId, sub] of this.adminEventSubscribers) {
      if (sub.userId) targets.push([subId, sub]);
    }
    await Promise.allSettled(
      targets.map(async ([subId, sub]) => {
        const userId = sub.userId as string;
        let check = checks.get(userId);
        if (!check) {
          // A DB failure must not kick admins off their streams — treat an
          // errored check as "unknown, keep previous result" (defaults true).
          check = hasPermission(this.prisma, userId, "admin.read").catch(() => sub.adminOk !== false);
          checks.set(userId, check);
        }
        const ok = (await check) && (await this.isAccountActive(userId, sub.adminOk !== false));
        sub.adminOk = ok;
        if (ok) return;
        this.logger.info({ userId, subId }, "Admin SSE subscriber lost admin.read or was banned/locked — closing stream");
        try {
          sub.push('error', JSON.stringify({
            type: 'error',
            error: 'admin_permission_revoked',
            code: ErrorCodes.PERMISSION_DENIED,
            timestamp: Date.now(),
          }));
        } catch { /* stream already dead */ }
        try {
          sub.close?.();
        } catch { /* socket already gone */ }
        this.adminEventSubscribers.delete(subId);
      }),
    );
  }

  /**
   * Periodic global-stream re-auth (REALTIME_AUDIT P1.5): unfiltered
   * (all-servers) subscribers authenticate once at subscribe time; the feed
   * is the read tier (admin.read via hasGrant admits admin.read, admin.write
   * and `*`), re-checked every 60s. On loss of the qualifying grant: push an
   * error event, close the hijacked socket, unsubscribe — mirrors
   * reauthAdminSubscribers. Scoped subscribers are not re-authed here: their
   * snapshots are pruned per grant change and every emit re-checks the
   * allowlist.
   */
  async reauthGlobalSubscribers(): Promise<void> {
    const targets: Array<[string, GlobalSseSubscriber]> = [];
    for (const [subId, sub] of this.globalSseSubscribers) {
      if (sub.serverIds === undefined && sub.userId) targets.push([subId, sub]);
    }
    if (targets.length === 0) return;
    const checks = new Map<string, Promise<boolean>>();
    await Promise.allSettled(
      targets.map(async ([subId, sub]) => {
        const userId = sub.userId as string;
        let check = checks.get(userId);
        if (!check) {
          // A DB failure must not kick admins off their streams — treat an
          // errored check as "unknown, keep previous result" (defaults true).
          check = hasPermission(this.prisma, userId, "admin.read").catch(() => sub.adminOk !== false);
          checks.set(userId, check);
        }
        const ok = (await check) && (await this.isAccountActive(userId, sub.adminOk !== false));
        sub.adminOk = ok;
        if (ok) return;
        this.logger.info({ userId, subId }, "Global SSE subscriber lost admin.read or was banned/locked — closing stream");
        try {
          sub.push('error', JSON.stringify({
            type: 'error',
            error: 'admin_permission_revoked',
            code: ErrorCodes.PERMISSION_DENIED,
            timestamp: Date.now(),
          }));
        } catch { /* stream already dead */ }
        try {
          sub.close?.();
        } catch { /* socket already gone */ }
        this.globalSseSubscribers.delete(subId);
      }),
    );
  }

}
