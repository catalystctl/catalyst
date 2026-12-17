

import {config} from "../config.js";
import {ServerState} from "../shared-types.js";




export const INT4_MAX = 2_147_483_647;

export {
  sanitizeMetric,
  sanitizeIntMetric,
  parseSplitDiskIo,
  toStatBlockIo,
  sanitizeIntMetricOrNull,
  toByteCounterBig,
  toStatByteCounter,
  sanitizeBatchTimestamp,
  evaluateGlobalSseDelivery,
  type GlobalSseDeliveryDecision,
} from "./gateway-utils.js";

/**
 * Simple capped Map that evicts the oldest entries when max size is reached.
 * Used as a lightweight LRU when lru-cache is not available.
 */
export class CappedMap<K, V> extends Map<K, V> {
  constructor(private maxSize: number) {
    super();
  }

  set(key: K, value: V): this {
    if (this.size >= this.maxSize && !this.has(key)) {
      const first = this.keys().next().value;
      if (first !== undefined) {
        this.delete(first);
      }
    }
    return super.set(key, value);
  }
}

export const DEFAULT_CONSOLE_OUTPUT_BYTE_LIMIT = 2 * 1024 * 1024; // 2MB/s per server
export const MIN_CONSOLE_OUTPUT_BYTE_LIMIT = 256 * 1024;
export const MAX_CONSOLE_OUTPUT_BYTE_LIMIT = 10 * 1024 * 1024;

export const resolveConsoleOutputByteLimit = (value?: number | null) => {
  const raw =
    typeof value === "number" && Number.isFinite(value) && value > 0
      ? value
      : (config.limits.consoleOutputByteLimitBytes ?? NaN);
  if (!Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_CONSOLE_OUTPUT_BYTE_LIMIT;
  }
  return Math.min(MAX_CONSOLE_OUTPUT_BYTE_LIMIT, Math.max(MIN_CONSOLE_OUTPUT_BYTE_LIMIT, raw));
};

export interface ConnectedAgent {
  nodeId: string;
  socket: any;
  authenticated: boolean;
  lastHeartbeat: number;
  /** Set while the socket is registered under a temporary pre-auth key. */
  preAuthNodeId?: string;
  /** SEC-C-01: nonce echo + tag to send in node_handshake_response. */
  handshakeNonce?: string;
  handshakeAuthTag?: string;
}

/**
 * Server states which mean "the operator wants this server running".
 *
 * Captured when an agent (re)connects and used by the first reconciliation pass
 * to decide which servers to restart after a node outage / reboot. `STOPPING`
 * is deliberately absent: a server the operator was stopping must stay stopped.
 */
export const DESIRED_RUNNING_STATES = new Set<string>([
  ServerState.RUNNING,
  ServerState.STARTING,
  ServerState.UNHEALTHY,
]);

/** One state-sync frame recorded during the initial reconnect reconciliation. */
export interface ReconcileStateSyncEntry {
  state: string;
  exitCode?: number;
  timestamp?: number;
}

/**
 * Per-node state captured when the agent connects, consumed by the first
 * `server_state_sync_complete`. Lets the panel remember which servers were
 * running before the node went down even though the agent's first state sync
 * (sent before completion) reports their containers as stopped/crashed.
 */
export interface NodeReconcileContext {
  desiredRunning: Set<string>;
  /** DB status captured at connect; a change means the operator acted since. */
  desiredStatus: Map<string, string>;
  states: Map<string, ReconcileStateSyncEntry>;
}

/** One unregistered container discovered on a node (auto-import candidates). */
export interface DiscoveredContainer {
  containerId: string;
  image: string;
  status: string;
  labels: Record<string, string>;
  networkMode?: string;
  memoryLimitMb?: number;
  cpuCores?: number;
  /** CPU pin (cpuset) the container was created with, when it has one. */
  cpuCpus?: string;
  startupCommand?: string;
  envVarNames?: string[];
  discoveredAt: number;
}

// Message types considered control-plane critical: always delivered when a
// socket exists even under backpressure, and never worth queueing offline
// beyond the general outbox rules below.
export const CRITICAL_OUTBOUND_TYPES = new Set([
  "start_server",
  "stop_server",
  "kill_server",
  "restart_server",
  "delete_server",
  "install_server",
  "reinstall_server",
  "cancel_install_server",
  "rebuild_server",
  "update_agent",
  "resize_storage",
]);

// Message types safe to queue while an agent is mid-reconnect. Stale beyond
// the TTL they are dropped rather than replayed against a possibly-changed
// server state.
export const OUTBOXABLE_TYPES = new Set([
  "start_server",
  "stop_server",
  "kill_server",
  "restart_server",
  "request_immediate_stats",
  "resume_console",
  "update_agent",
  "resize_storage",
]);

// Supported agent WebSocket protocol major version. Minor bumps are
// backwards-compatible; a major mismatch rejects the handshake explicitly.
export const AGENT_PROTOCOL_MAJOR = 1;

// Outbox power commands eligible for stale-state re-validation at drain time.
export const POWER_OUTBOX_COMMANDS = new Set([
  "start_server",
  "stop_server",
  "kill_server",
  "restart_server",
]);

// Heartbeat lastSeenAt persistence throttle: agents heartbeat every 15s, but
// writing lastSeenAt on every beat is pure DB churn. Persist at most once per
// window per node (finalizeAgentConnection resets the marker on reconnect).
export const HEARTBEAT_PERSIST_THROTTLE_MS = 30_000;

export interface ClientConnection {
  userId: string;
  socket: any;
  authenticated: boolean;
  subscriptions: Set<string>;
  /** Servers this connection may receive live console output for.
   *  Granted at subscribe time (console.read / owner / admin.read / node-manage),
   *  so delivery cannot widen to plain server.read viewers. */
  consoleSubscriptions: Set<string>;
  lastAuthAt?: number;
}

export type PendingAgentRequest = {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
  kind: "json" | "binary";
  /** Owning node — lets us fail-fast every in-flight request on disconnect. */
  nodeId?: string;
  chunks?: Buffer[];
  onChunk?: (chunk: Buffer) => void;
};

export interface GlobalSseSubscriber {
  eventTypes: string[];
  push: (event: string, data: any) => void;
  /** Handshake access snapshot; undefined = full-admin (unfiltered). */
  serverIds?: Set<string>;
  lastActivity: number;
  userId?: string;
  /** Ends the hijacked socket when re-auth fails (provided by the route). */
  close?: () => void;
  /** Last unfiltered-feed re-auth result (admin.read via hasGrant), cached
   *  between sweeper runs; undefined = not yet checked. */
  adminOk?: boolean;
}

export interface AdminSseSubscriber {
  eventTypes: string[];
  push: (event: string, data: any) => void;
  lastActivity: number;
  /** Owner of the stream — re-checked against admin.read every 60s. */
  userId?: string;
  /** Ends the hijacked socket when re-auth fails (provided by the route). */
  close?: () => void;
  /** Last re-auth result, cached between sweeper runs for observability. */
  adminOk?: boolean;
}

