import type pino from "pino";
import type {PrismaClient} from '../generated/prisma/client.js';

import {ServerState} from "../shared-types.js";
import {ServerStateMachine} from "../services/state-machine.js";
import {type RelayFlowState} from "./relay-flow-control.js";
import {acknowledgeAgentCommand, onFanoutResubscribed, subscribeAgentCommand, subscribeFanout, type FanoutEvent} from "../lib/event-bus.js";
import {config, isSuspensionEnforced} from "../config.js";
import {type AdminSseSubscriber, CappedMap, type ClientConnection, type ConnectedAgent, DESIRED_RUNNING_STATES, type DiscoveredContainer, type GlobalSseSubscriber, type NodeReconcileContext, OUTBOXABLE_TYPES, POWER_OUTBOX_COMMANDS, type PendingAgentRequest, resolveConsoleOutputByteLimit} from './gateway-shared.js';
import type {} from './gateway-api.js';


interface GatewayBaseRefs {

  deliverAgentCommandLocally(nodeId: string, message: unknown): boolean ;
  deliverRemoteFanout(event: FanoutEvent & { origin: string }): Promise<void> ;
  getAllowedUsersForServer(
    serverId: string,
    bypassCache?: boolean,
    requiredPermission?: string,
  ): Promise<Set<string> | null> ;
  pushResyncToLocalSubscribers(reason: string): void ;
  pushToAdminSubscribers(eventType: string, data: unknown): void ;
  refreshConsoleLimits(): Promise<void>;
  startHeartbeatCheck(): void;
  startMaintenanceSweep(): void;
  startPingLoop(): void;
}

export class GatewayBase {
  protected agents = new Map<string, ConnectedAgent>();
  protected clients = new Map<string, ClientConnection>();
  /** Reverse index: serverId → listeners awaiting a state transition. */
  protected serverStateListeners = new Map<string, Set<(state: string) => void>>();

  /** Subscribe to server state transitions routed through the gateway. */
  onServerStateUpdate(serverId: string, listener: (state: string) => void): () => void {
    let set = this.serverStateListeners.get(serverId);
    if (!set) {
      set = new Set();
      this.serverStateListeners.set(serverId, set);
    }
    set.add(listener);
    return () => {
      const current = this.serverStateListeners.get(serverId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.serverStateListeners.delete(serverId);
    };
  }

  notifyServerStateUpdate(serverId: string, state: string): void {
    const set = this.serverStateListeners.get(serverId);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener(state);
      } catch {
        /* listener errors must not break fan-out */
      }
    }
  }

  /** Reverse index: serverId → clientIds subscribed (WS) to that server. */
  protected serverClients = new Map<string, Set<string>>();

  indexClientSubscription(clientId: string, serverId: string): void {
    let set = this.serverClients.get(serverId);
    if (!set) {
      set = new Set<string>();
      this.serverClients.set(serverId, set);
    }
    set.add(clientId);
  }

  unindexClientSubscription(clientId: string, serverId: string): void {
    const set = this.serverClients.get(serverId);
    if (!set) return;
    set.delete(clientId);
    if (set.size === 0) this.serverClients.delete(serverId);
  }

  forgetClient(clientId: string): void {
    const client = this.clients.get(clientId);
    if (client) {
      for (const serverId of client.subscriptions) {
        this.unindexClientSubscription(clientId, serverId);
      }
    }
    this.clients.delete(clientId);
  }

  protected logger: pino.Logger;
  protected pendingAgentRequests = new Map<string, PendingAgentRequest>();
  // Pre-handshake agent sockets are registered under a temporary key so an
  // unauthenticated socket can never displace a live authenticated agent.
  // handshakeTimeouts backs the 10s handshake deadline per connection.
  protected handshakeTimeouts = new Map<string, ReturnType<typeof setTimeout>>();
  // nodeId → timestamp of the last heartbeat whose lastSeenAt hit the database.
  // Entries older than ~10 minutes are swept; reset on agent reconnect.
  protected readonly nodeLastPersistedSeen = new Map<string, number>();
  protected activeBackupRelay: {
    sourceNodeId: string;
    targetNodeId: string;
    /** Stream id shared with both agents; used for flow-control commands. */
    requestId?: string;
    flow: RelayFlowState;
    /** Drain watcher while the source is paused (no frames arrive then). */
    flowTimer?: ReturnType<typeof setInterval>;
    resolve: () => void;
    reject: (err: Error) => void;
  } | null = null;
  protected consoleOutputCounters = new Map<string, { count: number; resetAt: number; warned: boolean }>();
  protected clientCommandCounters = new Map<string, { count: number; resetAt: number }>();
  // Per-connection inbound client WS message limiter: every message costs DB
  // queries (subscribe runs several), so unbounded rates are a DB-amplification
  // DoS vector for any authenticated user.
  protected clientMessageCounters = new Map<string, { count: number; resetAt: number }>();
  static readonly CLIENT_MESSAGE_LIMIT = { max: 240, windowMs: 10_000 };
  protected agentMessageCounters = new Map<string, { count: number; resetAt: number }>();
  protected agentMetricsCounters = new Map<string, { count: number; resetAt: number }>();
  protected serverMetricsCounters = new Map<string, { count: number; resetAt: number }>();
  // Throttle for ServerStat history writes on the continuous batch path:
  // one row per server per minute is plenty for graphs (7-day retention).
  // Without this, ServerStat only gains rows on on-demand immediate stats
  // and the history graph looks frozen.
  protected serverStatLastWrite = new Map<string, number>();
  static readonly SERVER_STAT_MIN_INTERVAL_MS = 60_000;
  protected agentLimitWarnings = new Map<string, { resetAt: number }>();
  protected serverCommandCounters = new Map<string, { count: number; resetAt: number }>();

  // Cache server access lists to avoid DB query on every routeToClients call.
  // Short TTL + userId-attached SSE subscribers: every emit re-checks the
  // requester's grant, so revoke/transfer stops fan-out immediately.
  protected serverAccessCache = new CappedMap<string, { allowedUsers: Set<string>; expiresAt: number; grantVersion: number }>(5000);

  // Bounded TTL cache of the four server fields the resource_stats hot path
  // needs. Avoids a full-row server.findUnique per metrics sample per server.
  protected serverStatsMetaCache = new CappedMap<
    string,
    {
      id: string;
      nodeId: string;
      allocatedCpuCores: number | null;
      allocatedMemoryMb: number | null;
      allocatedDiskMb: number | null;
      expiresAt: number;
    }
  >(5000);
  static readonly SERVER_STATS_META_TTL_MS = 15_000;

  /** Drop cached stats metadata for a server (or all) after an update/delete. */
  invalidateServerStatsMeta(serverId?: string): void {
    if (serverId) this.serverStatsMetaCache.delete(serverId);
    else this.serverStatsMetaCache.clear();
  }

  async getServerStatsMeta(serverId: string) {
    const now = Date.now();
    const cached = this.serverStatsMetaCache.get(serverId);
    if (cached && cached.expiresAt > now) return cached;
    const row = await this.prisma.server.findUnique({
      where: { id: serverId },
      select: {
        id: true,
        nodeId: true,
        allocatedCpuCores: true,
        allocatedMemoryMb: true,
        allocatedDiskMb: true,
      },
    });
    if (!row) {
      this.serverStatsMetaCache.delete(serverId);
      return null;
    }
    const meta = { ...row, expiresAt: now + GatewayBase.SERVER_STATS_META_TTL_MS };
    this.serverStatsMetaCache.set(serverId, meta);
    return meta;
  }

  /** Drop a cached server access list after grant/revoke/transfer/user-delete. */
  invalidateServerAccess(serverId?: string): void {
    this.grantVersion += 1;
    if (!serverId) {
      this.serverAccessCache.clear();
      this.pruneServerSubscriptions();
      return;
    }
    this.serverAccessCache.delete(`${serverId}:server.read`);
    this.serverAccessCache.delete(`${serverId}:console.read`);
    this.pruneServerSubscriptions(serverId);
  }

  /**
   * Drop SSE/WS subscriptions whose holder lost access. Called on every
   * invalidate so revoke/transfer is immediate, not TTL-bound.
   */
  pruneServerSubscriptions(serverId?: string): void {
    try {
      // Console subscribers (console SSE + WS consoleSubscriptions) prune
      // against the console.read allowlist (rows must carry console.read);
      // every other registry uses the server.read visibility allowlist.
      const checkServer = async (sid: string, userIds: Set<string>, requiredPermission = "server.read") => {
        const allowedUsers = await (this as unknown as GatewayBaseRefs).getAllowedUsersForServer(sid, true, requiredPermission);
        if (!allowedUsers) {
          for (const userId of userIds) this.removeUserServerSubscriptions(userId, sid);
          return;
        }
        for (const userId of userIds) {
          if (!allowedUsers.has(userId)) this.removeUserServerSubscriptions(userId, sid);
        }
      };
      const sseUserIds = (subs: Map<string, { userId?: string }> | undefined): Set<string> => {
        const ids = new Set<string>();
        if (!subs) return ids;
        for (const [, sub] of subs) {
          if (sub.userId) ids.add(sub.userId);
        }
        return ids;
      };
      if (serverId) {
        const holders = new Set<string>();
        const indexed = this.serverClients.get(serverId);
        if (indexed) {
          for (const clientId of indexed) {
            const client = this.clients.get(clientId);
            if (client) holders.add(client.userId);
          }
        }
        for (const uid of sseUserIds(this.sseEventSubscribers.get(serverId))) holders.add(uid);
        const consoleHolders = sseUserIds(this.sseSubscribers.get(serverId));
        if (indexed) {
          for (const clientId of indexed) {
            const client = this.clients.get(clientId);
            if (client?.consoleSubscriptions?.has(serverId)) consoleHolders.add(client.userId);
          }
        }
        void checkServer(serverId, holders);
        void checkServer(serverId, consoleHolders, "console.read");
      } else {
        const byServer = new Map<string, Set<string>>();
        for (const [sid, clientIds] of this.serverClients) {
          for (const clientId of clientIds) {
            const client = this.clients.get(clientId);
            if (!client) continue;
            const set = byServer.get(sid) ?? new Set<string>();
            set.add(client.userId);
            byServer.set(sid, set);
          }
        }
        for (const [sid, subs] of this.sseEventSubscribers) {
          for (const uid of sseUserIds(subs)) {
            const set = byServer.get(sid) ?? new Set<string>();
            set.add(uid);
            byServer.set(sid, set);
          }
        }
        // Console registry (SSE + WS consoleSubscriptions) was missing from
        // the global flush: revoked console readers kept their streams when
        // no serverId was targeted.
        const consoleByServer = new Map<string, Set<string>>();
        for (const [sid, clientIds] of this.serverClients) {
          for (const clientId of clientIds) {
            const client = this.clients.get(clientId);
            if (!client?.consoleSubscriptions?.has(sid)) continue;
            const set = consoleByServer.get(sid) ?? new Set<string>();
            set.add(client.userId);
            consoleByServer.set(sid, set);
          }
        }
        for (const [sid, subs] of this.sseSubscribers) {
          for (const uid of sseUserIds(subs)) {
            const set = consoleByServer.get(sid) ?? new Set<string>();
            set.add(uid);
            consoleByServer.set(sid, set);
          }
        }
        for (const [sid, holders] of byServer) void checkServer(sid, holders);
        for (const [sid, holders] of consoleByServer) void checkServer(sid, holders, "console.read");
      }
    } catch { /* best-effort */ }
  }

  /** Remove every WS/SSE subscription a user holds on a server. */
  removeUserServerSubscriptions(userId: string, serverId: string): void {
    const indexed = this.serverClients.get(serverId);
    const indexedIds = indexed ? [...indexed] : [];
    for (const clientId of indexedIds) {
      const client = this.clients.get(clientId);
      if (client?.userId !== userId) continue;
      client.subscriptions.delete(serverId);
      client.consoleSubscriptions?.delete(serverId);
      this.unindexClientSubscription(clientId, serverId);
    }
    for (const map of [this.sseSubscribers, this.sseEventSubscribers]) {
      const subs = map.get(serverId);
      if (!subs) continue;
      for (const [id, sub] of [...subs]) {
        if ((sub as { userId?: string }).userId === userId) subs.delete(id);
      }
      if (subs.size === 0) map.delete(serverId);
    }
    for (const [, sub] of this.globalSseSubscribers) {
      if ((sub as { userId?: string }).userId === userId) sub.serverIds?.delete(serverId);
    }
  }
  protected latestResourceStats = new CappedMap<string, Record<string, unknown>>(5000);
  // Identical samples can arrive through a reconnect race or be replayed by
  // an agent. Avoid serializing/fanning out the same wire update repeatedly,
  // but never suppress a newer timestamp or a changed value.
  protected latestResourceStatsWire = new CappedMap<string, string>(5000);
  static readonly SERVER_ACCESS_TTL_MS = 30_000;
  /** Monotonic grant version: bumped on every invalidate so queued outbox
   * entries stamped with an older version are dropped at drain time. */
  protected grantVersion = 0;
  protected serverConsoleBytes = new Map<string, { count: number; resetAt: number }>();
  protected consoleResumeTimestamps = new Map<string, number>();
  protected lastConsoleLimitRefreshAt = 0;
  protected consoleOutputLimit = { max: 2000, windowMs: 1000 };
  protected readonly consoleLimitRefreshIntervalMs = 5000;
  protected consoleInputLimit = { max: 10, windowMs: 1000 };
  protected agentMessageLimit = { max: 10000, windowMs: 1000 };
  protected agentMetricsLimit = { max: 1000, windowMs: 1000 };
  protected serverMetricsLimit = { max: 1, windowMs: 1000 };
  protected readonly agentConsoleBytesLimit = { maxBytes: resolveConsoleOutputByteLimit() };
  protected readonly pendingAgentRequestLimit = 2000;
  protected readonly autoRestartingServers = new Set<string>();
  // Track the last agent update version requested per node to avoid spamming.
  // Maps nodeId → target version string that was already sent.
  protected readonly agentUpdateSent = new Map<string, string>();
  // After a failed update, wait before sending update_agent again.
  protected readonly agentUpdateRetryAfter = new Map<string, number>();
  static readonly AGENT_UPDATE_RETRY_MS = 15 * 60 * 1000;
  protected heartbeatInterval?: ReturnType<typeof setInterval>;
  // Panel→agent WS-level ping loop: proves the agent socket is alive in both
  // directions, not just that the agent is still sending.
  protected pingInterval?: ReturnType<typeof setInterval>;
  protected subscriberSweepInterval?: ReturnType<typeof setInterval>;
  protected adminReauthInterval?: ReturnType<typeof setInterval>;
  protected globalReauthInterval?: ReturnType<typeof setInterval>;

  // ── Agent outbox ───────────────────────────────────────────────────────────
  // Commands queued per node when sendToAgent() finds no connected agent
  // (brief reconnects, panel restarts mid-deploy). Drained on reconnection;
  // entries expire after OUTBOX_TTL_MS and the queue is capped per node.
  protected readonly outbox = new Map<string, Array<{ payload: string; queuedAt: number; userId?: string; serverId?: string; grantVersion: number }>>();
  static readonly OUTBOX_MAX_PER_NODE = 50;
  static readonly OUTBOX_TTL_MS = 30_000;

  // Backpressure guard: if an agent's TCP buffer accumulates more than this
  // many unsent bytes (slow consumer, half-open peer), shed non-critical
  // outbound traffic instead of growing memory without bound.
  static readonly AGENT_BACKPRESSURE_BYTES = (() => {
    const n = config.limits.agentBackpressureBytes;
    return n && Number.isFinite(n) && n > 0 ? n : 4 * 1024 * 1024;
  })();

  // Browser-facing watermark: a suspended/slow tab must not make Node buffer
  // unbounded userland bytes during a console flood. Drop non-critical pushes
  // above this; the SSE/WS connection self-heals on the next poll/reconnect.
  static readonly CLIENT_BACKPRESSURE_BYTES = 1024 * 1024;

  // ── Reliability counters (per node, since process start) ──────────────────
  protected readonly reliabilityConnections = new Map<string, number[]>();
  protected readonly reliabilityHeartbeatTimeouts = new Map<string, number>();
  protected readonly reliabilityRateLimitedDrops = new Map<string, number>();
  protected readonly reliabilityOutboxQueued = new Map<string, number>();
  protected readonly reliabilityOutboxDropped = new Map<string, number>();
  protected readonly reliabilityBackpressureDrops = new Map<string, number>();
  static readonly FLAP_WINDOW_MS = 60_000;
  static readonly FLAP_THRESHOLD = 5;

  bumpCounter(map: Map<string, number>, nodeId: string): void {
    map.set(nodeId, (map.get(nodeId) ?? 0) + 1);
  }

  // Last time we warned about state syncs for a given nodeId:serverUuid pair.
  protected readonly unknownServerSyncWarned = new Map<string, number>();
  static readonly UNKNOWN_SERVER_SYNC_WARN_TTL_MS = 10 * 60 * 1000;
  static readonly UNKNOWN_SERVER_SYNC_WARN_CAP = 500;

  /** Warn once per TTL about an unknown synced container; count every hit. */
  warnUnknownServerSyncOnce(nodeId: string, serverUuid: string): void {
    const key = `${nodeId}:${serverUuid}`;
    const now = Date.now();
    const last = this.unknownServerSyncWarned.get(key) ?? 0;
    if (now - last > GatewayBase.UNKNOWN_SERVER_SYNC_WARN_TTL_MS) {
      this.logger.warn(
        { nodeId, serverId: serverUuid },
        "State sync for unknown server ID (suppressing repeats for 10m)",
      );
      this.unknownServerSyncWarned.set(key, now);
      // Bound the map: on overflow drop the oldest half via re-insertion order.
      if (this.unknownServerSyncWarned.size > GatewayBase.UNKNOWN_SERVER_SYNC_WARN_CAP) {
        const entries = Array.from(this.unknownServerSyncWarned.entries());
        this.unknownServerSyncWarned.clear();
        for (const [k, v] of entries.slice(-GatewayBase.UNKNOWN_SERVER_SYNC_WARN_CAP / 2)) {
          this.unknownServerSyncWarned.set(k, v);
        }
      }
    }
  }

  /** Cumulative per-node reliability counters plus flap detection. */
  getReliabilityStats(): Record<string, Record<string, number>> {
    const toObj = <T>(m: Map<string, T>) => Object.fromEntries(m) as Record<string, any>;
    return {
      connections: toObj(this.reliabilityConnections),
      heartbeatTimeouts: toObj(this.reliabilityHeartbeatTimeouts),
      rateLimitedDroppedMessages: toObj(this.reliabilityRateLimitedDrops),
      outboxQueued: toObj(this.reliabilityOutboxQueued),
      outboxDropped: toObj(this.reliabilityOutboxDropped),
      backpressureDropped: toObj(this.reliabilityBackpressureDrops),
    };
  }

  /**
   * Track a successful agent connection for flap detection. Nodes reconnecting
   * more than FLAP_THRESHOLD times within FLAP_WINDOW_MS are reported to admin
   * subscribers so chronic instability surfaces instead of hiding behind logs.
   */
  recordAgentConnection(nodeId: string): void {
    const now = Date.now();
    const stamps = (this.reliabilityConnections.get(nodeId) ?? []).filter(
      (t) => now - t < GatewayBase.FLAP_WINDOW_MS,
    );
    stamps.push(now);
    this.reliabilityConnections.set(nodeId, stamps);
    if (stamps.length >= GatewayBase.FLAP_THRESHOLD) {
      this.logger.warn({ nodeId, reconnectsInWindow: stamps.length }, "Node connection flapping detected");
      (this as unknown as GatewayBaseRefs).pushToAdminSubscribers("node_flapping", {
        type: "node_flapping",
        nodeId,
        reconnectsInWindow: stamps.length,
        windowMs: GatewayBase.FLAP_WINDOW_MS,
        timestamp: new Date().toISOString(),
      });
    }
  }

  /** Force-tear down a socket. Unlike close(), terminate() does not wait for a
   * close-frame handshake from a peer that may be half-open or dead. */
  terminateSocket(socket: any): void {
    try {
      if (typeof socket?.terminate === "function") {
        socket.terminate();
      } else {
        socket?.close?.();
      }
    } catch {
      // Socket may already be destroyed — nothing to do.
    }
  }

  queueInOutbox(nodeId: string, message: any): boolean {
    if (!message || typeof message.type !== "string" || !OUTBOXABLE_TYPES.has(message.type)) {
      return false;
    }
    const now = Date.now();
    let queue = this.outbox.get(nodeId);
    if (!queue) {
      queue = [];
      this.outbox.set(nodeId, queue);
    }
    // Re-resolve the grant at drain: stamp the acting user + grant version so
    // a revoke/transfer between queue and drain drops the command instead of
    // replaying a stale authorization.
    const entryUserId = typeof message.userId === "string" ? message.userId : undefined;
    const entryServerId = typeof message.serverId === "string" ? message.serverId : undefined;
    // Expire stale entries before appending.
    while (queue.length > 0 && now - queue[0].queuedAt > GatewayBase.OUTBOX_TTL_MS) {
      queue.shift();
      this.bumpCounter(this.reliabilityOutboxDropped, nodeId);
    }
    if (queue.length >= GatewayBase.OUTBOX_MAX_PER_NODE) {
      this.bumpCounter(this.reliabilityOutboxDropped, nodeId);
      return false;
    }
    queue.push({ payload: JSON.stringify(message), queuedAt: now, userId: entryUserId, serverId: entryServerId, grantVersion: this.grantVersion });
    this.bumpCounter(this.reliabilityOutboxQueued, nodeId);
    return true;
  }

  async drainOutbox(nodeId: string, agent: ConnectedAgent): Promise<void> {
    const queue = this.outbox.get(nodeId);
    if (!queue || queue.length === 0) return;
    this.outbox.delete(nodeId);
    const now = Date.now();
    let sent = 0;
    let expired = 0;
    let stale = 0;
    let failureAt = -1;

    // Stale-command guard: a power command queued while the agent was offline
    // can contradict decisions made since (user stopped the server,
    // auto-restart already started it, server was suspended or deleted).
    // Re-validate every queued power command against current DB state before
    // replaying; non-power commands (stats/resume) are always safe to replay.
    const pendingPower = new Map<string, string[]>(); // serverId → queued types
    const pendingResize = new Map<string, number[]>(); // serverId → queued disk targets
    for (const entry of queue) {
      try {
        const payload = JSON.parse(entry.payload);
        if (
          POWER_OUTBOX_COMMANDS.has(payload?.type) &&
          typeof payload.serverId === "string"
        ) {
          const list = pendingPower.get(payload.serverId) ?? [];
          list.push(payload.type);
          pendingPower.set(payload.serverId, list);
        } else if (
          payload?.type === "resize_storage" &&
          typeof payload.serverId === "string" &&
          Number.isFinite(payload.allocatedDiskMb)
        ) {
          const targets = pendingResize.get(payload.serverId) ?? [];
          targets.push(Number(payload.allocatedDiskMb));
          pendingResize.set(payload.serverId, targets);
        }
      } catch {
        // handled per-entry below
      }
    }
    const staleServerIds = new Set<string>();
    const staleResizeServerIds = new Set<string>();
    if (pendingPower.size > 0 || pendingResize.size > 0) {
      try {
        const servers = await this.prisma.server.findMany({
          where: {
            id: {
              in: [...new Set([...pendingPower.keys(), ...pendingResize.keys()])],
            },
          },
          select: { id: true, status: true, suspendedAt: true, allocatedDiskMb: true },
        });
        const byId = new Map(servers.map((s: any) => [s.id, s]));
        for (const [serverId, commands] of pendingPower) {
          const server = byId.get(serverId);
          // Deleted or suspended server: never replay power commands.
          if (!server || (server.suspendedAt && isSuspensionEnforced())) {
            staleServerIds.add(serverId);
            continue;
          }
          for (const command of commands) {
            const state = server.status as ServerState;
            const contradictory =
              (command === "start_server" && !ServerStateMachine.canStart(state)) ||
              (command === "stop_server" && !ServerStateMachine.canStop(state)) ||
              (command === "kill_server" && !ServerStateMachine.canStop(state)) ||
              (command === "restart_server" && !ServerStateMachine.canRestart(state));
            if (contradictory) {
              staleServerIds.add(serverId);
              break;
            }
          }
        }
        // Queued resizes: a grow is always safe to replay, but a queued shrink
        // is stale if the server is no longer stopped (shrink-while-running is
        // rejected by the API and would be rejected by the agent too).
        for (const [serverId, targets] of pendingResize) {
          const server = byId.get(serverId);
          if (!server || (server.suspendedAt && isSuspensionEnforced())) {
            staleResizeServerIds.add(serverId);
            continue;
          }
          const state = server.status as ServerState;
          if (targets.some((target) => target < server.allocatedDiskMb && state !== ServerState.STOPPED)) {
            staleResizeServerIds.add(serverId);
          }
        }
      } catch (err) {
        // DB unavailable: replay rather than silently lose the commands
        // (matches the pre-guard behavior for this failure mode).
        this.logger.warn({ err, nodeId }, "Outbox stale-command re-validation failed; replaying queue");
      }
    }

    for (let i = 0; i < queue.length; i++) {
      const entry = queue[i];
      if (now - entry.queuedAt > GatewayBase.OUTBOX_TTL_MS) {
        expired += 1;
        try {
          this.logger.info({ nodeId, type: (() => { try { return JSON.parse(entry.payload)?.type; } catch { return undefined; } })(), ageMs: now - entry.queuedAt }, "Outbox entry expired without drain");
        } catch { /* ignore */ }
        continue;
      }
      // Grant-version staleness: a revoke/transfer bumped the version after
      // this entry was queued. Re-resolve the actor's grant; drop on change.
      if (entry.grantVersion !== this.grantVersion && entry.serverId && entry.userId) {
        try {
          const allowed = await (this as unknown as GatewayBaseRefs).getAllowedUsersForServer(entry.serverId, true);
          if (!allowed || !allowed.has(entry.userId)) {
            stale += 1;
            this.logger.info({ nodeId, serverId: entry.serverId, userId: entry.userId }, "Outbox entry dropped: grant changed since queue");
            continue;
          }
        } catch {
          stale += 1;
          continue;
        }
      }
      if (staleServerIds.size > 0 || staleResizeServerIds.size > 0) {
        try {
          const payload = JSON.parse(entry.payload);
          const serverId = typeof payload?.serverId === "string" ? payload.serverId : null;
          const isStalePower =
            serverId !== null &&
            POWER_OUTBOX_COMMANDS.has(payload?.type) &&
            staleServerIds.has(serverId);
          const isStaleResize =
            serverId !== null &&
            payload?.type === "resize_storage" &&
            staleResizeServerIds.has(serverId);
          if (isStalePower || isStaleResize) {
            stale += 1;
            continue;
          }
        } catch {
          stale += 1;
          continue;
        }
      }
      // Only send to an open socket. The ws library silently no-ops send()
      // on a closed socket, which would silently discard the command.
      if (agent.socket.readyState !== 1) {
        failureAt = i;
        break;
      }
      try {
        agent.socket.send(entry.payload);
        sent += 1;
      } catch {
        failureAt = i;
        break;
      }
    }
    if (failureAt >= 0) {
      // Re-queue everything that was not successfully sent (including the
      // failed entry itself) so a subsequent reconnect can retry it, instead
      // of silently dropping the rest of the queue.
      const remaining = queue
        .slice(failureAt)
        .filter((e) => now - e.queuedAt <= GatewayBase.OUTBOX_TTL_MS);
      if (remaining.length > 0) {
        const existing = this.outbox.get(nodeId) ?? [];
        this.outbox.set(nodeId, [...remaining, ...existing]);
        this.bumpCounter(this.reliabilityOutboxDropped, nodeId);
      }
    }
    if (expired > 0 || stale > 0) {
      this.bumpCounter(this.reliabilityOutboxDropped, nodeId);
    }
    if (sent > 0 || expired > 0 || stale > 0) {
      this.logger.info(
        { nodeId, drained: sent, expired, stale },
        "Drained agent command outbox after reconnect",
      );
    }
  }

  // SSE console stream subscribers — maps serverId → subscriberId → { push, lastActivity }
  protected readonly sseSubscribers = new Map<string, Map<string, { push: (event: string, data: any) => void; lastActivity: number; userId?: string; close?: () => void }>>();
  // SSE event subscribers — maps serverId → subscriberId → { eventTypes, push, lastActivity }
  // Used for non-console events (state updates, backups, alerts, etc.)
  protected readonly sseEventSubscribers = new Map<string, Map<string, { eventTypes: string[]; push: (event: string, data: any) => void; lastActivity: number; userId?: string; close?: () => void }>>();
  // Global SSE event subscribers — receive ALL events across all servers (for AppLayout)
  protected readonly globalSseSubscribers = new Map<string, GlobalSseSubscriber>();
  // Admin SSE event subscribers — receive entity-level admin events (users, nodes, templates, alerts)
  protected readonly adminEventSubscribers = new Map<string, AdminSseSubscriber>();

  /** Throttled fan-out push-failure warnings: at most ~1 warn/min per scope+event. */
  static readonly EMIT_WARN_THROTTLE_MS = 60_000;
  protected readonly emitWarnLastAt = new Map<string, number>();

  /**
   * Log a subscriber push failure without flooding the log on the hot path.
   * Fan-out loops are per-event-per-subscriber; a dead stream would otherwise
   * emit a warn line every tick. Keeps the counter tiny (scope+event keys).
   */
  warnEmitFailure(scope: string, eventType: string, err: unknown): void {
    const key = `${scope}:${eventType}`;
    const now = Date.now();
    const last = this.emitWarnLastAt.get(key);
    if (last !== undefined && now - last < GatewayBase.EMIT_WARN_THROTTLE_MS) return;
    this.emitWarnLastAt.set(key, now);
    this.logger.warn({ err, scope, eventType }, 'SSE fan-out push failed');
  }

  // Discovered containers on nodes (for auto-import of existing servers)
  protected discoveredContainers = new Map<string, DiscoveredContainer[]>();
  // nodeId → desired running set captured at agent (re)connect, consumed by
  // the first server_state_sync_complete. See NodeReconcileContext.
  protected readonly pendingReconcile = new Map<string, NodeReconcileContext>();

  /**
   * Capture which servers on a node should be running at the moment its agent
   * (re)connects. Runs during the connection handshake — before the agent can
   * emit its reconciliation frames — so the initial `server_state_sync` pass
   * cannot erase the desired state by reporting exited containers as stopped.
   *
   * Suspended servers are excluded when suspension is enforced. A failed query
   * leaves no context (the legacy reconciliation path still applies).
   */
  async captureReconnectDesiredState(nodeId: string): Promise<void> {
    this.pendingReconcile.delete(nodeId);
    try {
      const servers = await this.prisma.server.findMany({
        where: { nodeId, status: { in: [...DESIRED_RUNNING_STATES] } },
        select: { id: true, status: true, suspendedAt: true },
      });
      const desiredRunning = new Set<string>();
      const desiredStatus = new Map<string, string>();
      for (const server of servers) {
        if (isSuspensionEnforced() && server.suspendedAt) continue;
        desiredRunning.add(server.id);
        desiredStatus.set(server.id, server.status);
      }
      this.pendingReconcile.set(nodeId, { desiredRunning, desiredStatus, states: new Map() });
      if (desiredRunning.size > 0) {
        this.logger.debug(
          { nodeId, count: desiredRunning.size },
          "Captured desired running servers for reconnect reconciliation",
        );
      }
    } catch (err) {
      this.logger.error(
        { err, nodeId },
        "Failed to capture desired running servers for reconnect reconciliation",
      );
    }
  }
  // discovered_servers_updated admin-event throttle: at most 1 emit / 2s per
  // node; a trailing timer reports the latest count after a burst.
  protected readonly discoveredEmitLastAt = new Map<string, number>();
  protected readonly discoveredEmitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  static readonly DISCOVERED_EMIT_THROTTLE_MS = 2_000;

  /**
   * Replace a node's discovered-container list; notify admin subscribers when
   * the content actually changed (containerId/status signature compare).
   */
  setDiscoveredContainers(nodeId: string, next: DiscoveredContainer[]): void {
    const signature = (list?: DiscoveredContainer[]): string =>
      (list ?? []).map((c) => `${c.containerId}:${c.status}`).join('|');
    const changed = signature(this.discoveredContainers.get(nodeId)) !== signature(next);
    this.discoveredContainers.set(nodeId, next);
    if (changed) this.notifyDiscoveredServers(nodeId);
  }

  notifyDiscoveredServers(nodeId: string): void {
    const emit = (): void => {
      this.discoveredEmitTimers.delete(nodeId);
      this.discoveredEmitLastAt.set(nodeId, Date.now());
      (this as unknown as GatewayBaseRefs).pushToAdminSubscribers('discovered_servers_updated', {
        type: 'discovered_servers_updated',
        nodeId,
        count: this.discoveredContainers.get(nodeId)?.length ?? 0,
        timestamp: Date.now(),
      });
    };
    const last = this.discoveredEmitLastAt.get(nodeId) ?? 0;
    const now = Date.now();
    if (now - last >= GatewayBase.DISCOVERED_EMIT_THROTTLE_MS) {
      emit();
      return;
    }
    if (this.discoveredEmitTimers.has(nodeId)) return;
    const timer = setTimeout(emit, GatewayBase.DISCOVERED_EMIT_THROTTLE_MS - (now - last));
    timer.unref?.();
    this.discoveredEmitTimers.set(nodeId, timer);
  }

  // ── Agent auth lockout tracker (progressive backoff) ───────────────────────
  // Dual (IP+nodeId) buckets: attempts are keyed by node AND source IP so a
  // distributed probe cannot fill one global bucket and lock out the real
  // node. Redis shares buckets across instances; the local map is a fallback.
  // Tracks failed auth attempts per nodeId. Lockout durations increase with
  // each successive failure: 5s, 15s, 60s, 300s, 900s, 3600s (max 1 hour).
  protected agentAuthFailures = new Map<string, { count: number; lockedUntil: number }>();
  static readonly AGENT_LOCKOUT_BASE_SECONDS = [5, 15, 60, 300, 900, 3600];

  getAgentLockoutSeconds(failureCount: number): number {
    const tiers = GatewayBase.AGENT_LOCKOUT_BASE_SECONDS;
    return tiers[Math.min(failureCount - 1, tiers.length - 1)];
  }

  recordAgentAuthFailure(nodeId: string, ip?: string): number {
    // Dual bucket: nodeId + source IP. Same-IP probes share a bucket; probes
    // from other IPs never extend this bucket (no cross-IP lockout bleed).
    const key = ip ? `${nodeId}|${ip}` : nodeId;
    const entry = this.agentAuthFailures.get(key);
    const now = Date.now();
    if (!entry || now >= entry.lockedUntil) {
      // First failure or previous lockout expired — start fresh
      const lockoutSeconds = this.getAgentLockoutSeconds(1);
      this.agentAuthFailures.set(key, { count: 1, lockedUntil: now + lockoutSeconds * 1000 });
      return lockoutSeconds;
    }
    // Still within lockout window — increment and extend
    entry.count += 1;
    const lockoutSeconds = this.getAgentLockoutSeconds(entry.count);
    entry.lockedUntil = now + lockoutSeconds * 1000;
    return lockoutSeconds;
  }

  checkAgentLockout(nodeId: string, ip?: string): { locked: boolean; retryAfterSeconds: number } {
    // Same-IP only: a lockout recorded for one source IP never blocks the
    // real agent connecting from a different IP.
    const key = ip ? `${nodeId}|${ip}` : nodeId;
    const entry = this.agentAuthFailures.get(key);
    if (!entry) return { locked: false, retryAfterSeconds: 0 };
    const now = Date.now();
    if (now >= entry.lockedUntil) {
      // Lockout expired, clean up
      this.agentAuthFailures.delete(key);
      return { locked: false, retryAfterSeconds: 0 };
    }
    return { locked: true, retryAfterSeconds: Math.ceil((entry.lockedUntil - now) / 1000) };
  }

  clearAgentAuthFailures(nodeId: string, ip?: string): void {
    if (ip) {
      this.agentAuthFailures.delete(`${nodeId}|${ip}`);
      return;
    }
    this.agentAuthFailures.delete(nodeId);
    for (const key of [...this.agentAuthFailures.keys()]) {
      if (key.startsWith(`${nodeId}|`)) this.agentAuthFailures.delete(key);
    }
  }

  // ── Plugin WebSocket handler dispatch ─────────────────────────────────────
  // Maps prefixed message types (e.g. "plugin:ticketing-plugin:subscribe")
  // to the handler registered by the plugin and the plugin name.
  protected pluginWsHandlers = new Map<
    string,
    { handler: (data: any, clientId?: string, userId?: string) => Promise<void> | void; pluginName: string }
  >();

  // Connection limits (config-contract driven with safe defaults)
  protected readonly MAX_AGENT_CONNECTIONS = config.limits.maxAgentConnections;
  protected readonly MAX_CLIENT_CONNECTIONS = config.limits.maxClientConnections;
  protected readonly MAX_CONNECTIONS_PER_USER = config.limits.maxConnectionsPerUser;

  // SSE hard caps (per-worker: registries are process-local, each cluster
  // worker enforces its own cap)
  protected readonly MAX_SSE_CONSOLE_PER_SERVER = 50;
  protected readonly MAX_SSE_EVENTS_PER_SERVER = 100;

  protected userCommandCounters = new Map<string, { count: number; resetAt: number }>();

  constructor(protected prisma: PrismaClient, logger: pino.Logger) {
    this.logger = logger.child({ component: "WebSocketGateway" });
    (this as unknown as GatewayBaseRefs).startHeartbeatCheck();
    (this as unknown as GatewayBaseRefs).startPingLoop();
    (this as unknown as GatewayBaseRefs).startMaintenanceSweep();
    (this as unknown as GatewayBaseRefs).refreshConsoleLimits().catch((err) =>
      this.logger.warn({ err }, "Failed to load console rate limits")
    );
    // Cross-instance fan-out is best-effort: without Redis every instance
    // only reaches its own local subscribers (single-process behavior).
    subscribeFanout((event) => (this as unknown as GatewayBaseRefs).deliverRemoteFanout(event)).catch(() => {
      // Degraded mode — local delivery still works
    });
    // Fan-out events published while the bus subscriber was disconnected are
    // lost (pub/sub has no replay): tell every local SSE subscriber to resync.
    onFanoutResubscribed(() => (this as unknown as GatewayBaseRefs).pushResyncToLocalSubscribers('bus-reconnect'));
    // Receive agent commands published by sibling instances (multi-instance
    // deployments: the agent socket lives in exactly one process).
    subscribeAgentCommand((nodeId, relayId, message) => {
      if ((this as unknown as GatewayBaseRefs).deliverAgentCommandLocally(nodeId, message)) {
        acknowledgeAgentCommand(relayId);
      }
    }).catch(() => { /* degraded mode */ });
  }

}
