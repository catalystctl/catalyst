import crypto from "crypto";
import {Prisma} from '../generated/prisma/client.js';

import {computeAgentHandshakeTag} from "../lib/agent-auth.js";
import {ServerState} from "../shared-types.js";
import {ServerStateMachine} from "../services/state-machine.js";
import { buildServerStartMessage } from "../services/start-message.js";
import {normalizeCpuAffinity} from "../lib/cpu-affinity.js";
import {broadcastCacheInvalidate} from "../lib/cache-bus.js";
import {parseStoredPortBindings} from "../lib/template-runtime.js";
import {captureSystemError} from "../services/error-logger.js";

import {isSuspensionEnforced} from "../config.js";
import {sanitizeMetric, sanitizeIntMetric, parseSplitDiskIo, toStatBlockIo, sanitizeIntMetricOrNull, toByteCounterBig, toStatByteCounter, sanitizeBatchTimestamp} from "./gateway-utils.js";
import {AGENT_PROTOCOL_MAJOR, HEARTBEAT_PERSIST_THROTTLE_MS, INT4_MAX, type NodeReconcileContext} from './gateway-shared.js';
import {GatewayConnection} from './gateway-connection.js';
import type {} from './gateway-api.js';
import {GatewayBase} from './gateway-base.js';


interface GatewayAgentRefs {

  allowConsoleOutput(serverId: string): boolean;
  applyRelayFlowControl(sourceNodeId: string, targetAgent: unknown): void ;
  broadcastZeroedResourceStats(serverId: string): Promise<void> ;
  checkAgentUpdate(nodeId: string, agentVersion: unknown): Promise<void> ;
  completeBackupRestore(
    serverId: string,
    backupId: string,
    restoreId: string | undefined,
    status: "completed" | "failed",
    error?: string,
  ): Promise<void> ;
  failPendingBackup(
    target: { serverId: string; backupId: string },
    error: string,
    source: string,
  ): Promise<void> ;
  failPendingRequestsForNode(nodeId: string, reason: string): number ;
  maybeWarnConsoleThrottle(serverId: string): Promise<void>;
  pushToAdminSubscribers(eventType: string, data: unknown): void ;
  refusePlaintextRemoteUpload(
    serverId: string,
    backupId: string,
    mode: string,
    metadata: unknown,
  ): Promise<Prisma.InputJsonObject> ;
  resolveBackupFailureTarget(
    nodeId: string,
    hints: { serverId?: string; backupId?: string },
  ): Promise<{ serverId: string; backupId: string } | null> ;
  resolveBackupRelay(sourceNodeId: string): void ;
  routeConsoleToSubscribers(serverId: string, message: unknown): Promise<void>;
  routeToClients(serverId: string, message: unknown): Promise<void> ;
  sendToAgent(nodeId: string, message: unknown): Promise<boolean> ;
  startServerAfterBackup(serverId: string): Promise<void> ;
}


interface GatewayMessageHandlersRefs {
  handleBackupFailedMessage(nodeId: string, message: unknown): Promise<void>;
  handleBackupCompleteMessage(nodeId: string, message: unknown): Promise<void>;
  handleBackupRestoreCompleteMessage(nodeId: string, message: unknown): Promise<void>;
  handleBackupRestoreFailedMessage(nodeId: string, message: unknown): Promise<void>;
  handleServerStateSyncCompleteMessage(nodeId: string, message: unknown, context?: NodeReconcileContext): Promise<void>;
  handleServerFilesChangedMessage(nodeId: string, message: unknown): Promise<void>;
  handleAgentErrorReportMessage(nodeId: string, message: unknown): Promise<void>;
}

export class GatewayAgent extends GatewayConnection {
  async handleAgentMessage(nodeId: string, socket: any, data: any, isBinary?: boolean) {
    try {
      // Binary frames: forward to active relay if one exists
      if (isBinary && this.activeBackupRelay) {
        // SECURITY: only the authenticated agent socket that STARTED the
        // relay may inject frames. Without this check any connected socket —
        // including a pre-handshake one — could corrupt the restore stream.
        if (
          nodeId !== this.activeBackupRelay.sourceNodeId ||
          socket.__catalystRelaySocket !== true
        ) {
          this.logger.warn(
            { nodeId, sourceNodeId: this.activeBackupRelay.sourceNodeId },
            "Dropping binary frame from non-source socket",
          );
          return;
        }
        const targetAgent = this.agents.get(this.activeBackupRelay.targetNodeId);
        if (!targetAgent || targetAgent.socket.readyState !== 1) {
          // Relay target vanished mid-transfer — error the stream instead of
          // silently dropping frames.
          const { reject } = this.activeBackupRelay;
          this.activeBackupRelay = null;
          reject(new Error("Relay target disconnected mid-stream"));
          return;
        }
        // Flow control instead of a fixed watermark: a bulk copy legitimately
        // outruns a slow target, so throttle the source rather than killing the
        // transfer. Only a target that stops draining entirely aborts.
        targetAgent.socket.send(data);
        (this as unknown as GatewayAgentRefs).applyRelayFlowControl(nodeId, targetAgent);
        return;
      }

      // Parse BEFORE the rate-limit gate: heartbeats must never be dropped by
      // the limiter, or a busy node (stats flush + backup stream burst) gets
      // falsely marked offline.
      const parsed = this.parseAgentMessage(data);
      if (!parsed.ok || !parsed.value || typeof parsed.value !== "object") {
        this.logger.warn({ nodeId }, "Invalid agent message payload");
        return;
      }
      const message = parsed.value;
      if (typeof message.type !== "string") {
        this.logger.warn({ nodeId }, "Agent message missing type");
        return;
      }
      if (
        message.type !== "heartbeat" &&
        !this.allowAgentMessage(nodeId, this.agentMessageLimit)
      ) {
        this.bumpCounter(this.reliabilityRateLimitedDrops, nodeId);
        if (this.shouldWarnRateLimit(nodeId, this.agentMessageLimit.windowMs)) {
          this.logger.warn({ nodeId }, "Agent message rate limit exceeded");
        }
        return;
      }
      const agent = this.agents.get(nodeId);
      if (!agent) return;
      if (agent.socket !== socket) {
        this.logger.debug({ nodeId }, "Ignoring message from stale agent socket");
        return;
      }
      if (!agent.authenticated && message.type !== "node_handshake") {
        this.logger.warn({ nodeId }, "Rejected agent message before handshake");
        return;
      }
      // Liveness: refresh immediately after auth gating so any accepted frame
      // counts — including heartbeats during traffic bursts (rate-limiter
      // exemption above keeps them flowing).
      agent.lastHeartbeat = Date.now();
      if (message.type === "node_handshake") {
        if (agent.authenticated) {
          this.logger.debug({ nodeId }, "Ignoring redundant node_handshake for authenticated agent");
          return;
        }
        // Protocol negotiation: agents speaking an incompatible protocol
        // major get an explicit error instead of undefined post-upgrade
        // behavior. Missing field → legacy agent, treated as v1.
        const reportedVersion =
          typeof message.protocolVersion === "string" ? message.protocolVersion : "";
        const parsedMajor = Number.parseInt(reportedVersion.split(".")[0] ?? "", 10);
        const effectiveMajor = Number.isFinite(parsedMajor) ? parsedMajor : 1;
        if (effectiveMajor !== AGENT_PROTOCOL_MAJOR) {
          const supportedVersion = `${AGENT_PROTOCOL_MAJOR}.0`;
          this.logger.warn(
            { nodeId, reportedVersion: reportedVersion || null, supportedVersion },
            "Agent protocol version mismatch — rejecting handshake",
          );
          try {
            agent.socket.send(
              JSON.stringify({
                type: "error",
                error: "protocol_mismatch",
                receivedProtocolVersion: reportedVersion || null,
                supportedProtocolVersion: supportedVersion,
              }),
            );
          } catch { /* socket may already be closing */ }
          this.terminateSocket(agent.socket);
          this.agents.delete(agent.nodeId);
          return;
        }
        this.logger.info({ nodeId, hasToken: Boolean(message.token) }, "Received node_handshake from agent");
        // Pre-auth sockets are registered under a temporary __preauth: key;
        // authentication and lockout must always target the REAL node id the
        // socket claims (agent.preAuthNodeId), never the temporary key.
        const realNodeId =
          typeof agent.preAuthNodeId === "string" ? agent.preAuthNodeId : nodeId;
        const tokenValue = typeof message.token === "string" ? message.token : "";
        const authResult = await this.authenticateAgentToken(realNodeId, tokenValue);
        this.logger.debug(
          { nodeId: realNodeId, tokenProvided: Boolean(tokenValue), authType: authResult?.authType },
          "Agent auth check",
        );
        if (!authResult) {
          const lockoutSeconds = this.recordAgentAuthFailure(realNodeId);
          this.logger.warn(
            { nodeId: realNodeId, token: Boolean(tokenValue), lockoutSeconds },
            `Agent authentication failed for node: ${realNodeId} — locked out for ${lockoutSeconds}s`,
          );
          try {
            agent.socket.send(JSON.stringify({ type: 'error', error: 'auth_failed', retryAfterSeconds: lockoutSeconds }));
          } catch { /* socket may already be closing */ }
          agent.socket.close();
          this.agents.delete(agent.nodeId);
          this.agentUpdateSent.delete(agent.nodeId);
          return;
        }
        this.clearAgentAuthFailures(realNodeId);
        // Bind the pre-auth entry to its REAL node id (agent.preAuthNodeId —
        // the nodeId parameter here is the routing key, which is the
        // temporary __preauth: key for handshake-path sockets).
        const bindNodeId = realNodeId;
        const preAuthKey = agent.nodeId;
        if (typeof preAuthKey === "string" && preAuthKey.startsWith("__preauth:")) {
          this.agents.delete(preAuthKey);
          const handshakeTimer = this.handshakeTimeouts.get(preAuthKey);
          if (handshakeTimer) {
            clearTimeout(handshakeTimer);
            this.handshakeTimeouts.delete(preAuthKey);
          }
        }
        const existing = this.agents.get(nodeId);
        if (existing && existing.socket !== socket) {
          this.logger.warn({ nodeId }, "Replacing existing agent connection");
          // Fail requests that were sent over the superseded socket.
          (this as unknown as GatewayAgentRefs).failPendingRequestsForNode(nodeId, `Agent ${nodeId} connection replaced`);
          // Terminate: a replaced socket may be half-open, and close() would
          // wait forever for its close-frame handshake.
          this.terminateSocket(existing.socket);
        }
        // SEC-C-01: agents that sent a nonce require the panel to prove the
        // api_key by echoing it with a keyed tag, or they drop every frame
        // after the handshake (file tunnel, commands, agent updates).
        if (typeof message.nonce === "string" && message.nonce.length > 0) {
          agent.handshakeNonce = message.nonce;
          agent.handshakeAuthTag = computeAgentHandshakeTag(
            tokenValue.trim(),
            message.nonce,
            bindNodeId,
          );
        }
        agent.nodeId = bindNodeId;
        delete agent.preAuthNodeId;
        this.agents.set(bindNodeId, agent);
        // Set authenticated flag IMMEDIATELY to prevent timeout from disconnecting during async operations
        agent.authenticated = true;
        await this.finalizeAgentConnection(authResult.node, agent);

        // Check if agent needs update immediately on handshake,
        // rather than waiting for the first health_report.
        // Also persist the version to the database.
        if (message.agentVersion && typeof message.agentVersion === 'string') {
          await this.prisma.node.update({
            where: { id: bindNodeId },
            data: { agentVersion: String(message.agentVersion) },
          }).catch(() => {});
          (this as unknown as GatewayAgentRefs).checkAgentUpdate(bindNodeId, message.agentVersion).catch(() => {});
        }
        return;
      }
      if (message.type === "backup_download_response") {
        const pending = message.requestId
          ? this.pendingAgentRequests.get(message.requestId)
          : undefined;
        if (pending) {
          clearTimeout(pending.timeout);
          if (message.success === false) {
            pending.reject(new Error("Backup download failed"));
          } else {
            pending.resolve(message);
          }
          this.pendingAgentRequests.delete(message.requestId);
        } else {
          this.logger.warn({ requestId: message.requestId }, "No pending download request");
        }
        return;
      }

      if (message.type === "backup_upload_response") {
        const pending = message.requestId
          ? this.pendingAgentRequests.get(message.requestId)
          : undefined;
        if (pending) {
          clearTimeout(pending.timeout);
          if (message.success === false) {
            pending.reject(new Error("Backup upload failed"));
          } else {
            pending.resolve(message);
          }
          this.pendingAgentRequests.delete(message.requestId);
        } else {
          this.logger.warn({ requestId: message.requestId }, "No pending upload request");
        }
        return;
      }

      if (message.type === "backup_upload_chunk_response") {
        return;
      }

      if (message.type === "backup_stream_complete") {
        (this as unknown as GatewayAgentRefs).resolveBackupRelay(nodeId);
        return;
      }

      // Network lifecycle events from agents (create/update/delete).
      // Always resolve a matching pending requestId (admin waits for ack), and
      // surface the result to admin subscribers for observability.
      if (
        message.type === "network_created" ||
        message.type === "network_updated" ||
        message.type === "network_deleted"
      ) {
        if (message.requestId) {
          const pending = this.pendingAgentRequests.get(message.requestId);
          if (pending && pending.kind === "json") {
            clearTimeout(pending.timeout);
            this.pendingAgentRequests.delete(message.requestId);
            pending.resolve(message);
          }
        }
        if (message.success === false) {
          this.logger.warn(
            {
              nodeId,
              type: message.type,
              networkName: message.networkName,
              error: message.error,
            },
            "Agent network operation failed",
          );
        } else {
          this.logger.info(
            {
              nodeId,
              type: message.type,
              networkName: message.networkName,
            },
            "Agent network operation succeeded",
          );
        }
        (this as unknown as GatewayAgentRefs).pushToAdminSubscribers(message.type, {
          ...message,
          nodeId,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      // Clone file-copy completion (same-node clone via requestFromAgent).
      if (message.type === "clone_files_complete") {
        if (message.requestId) {
          const pending = this.pendingAgentRequests.get(message.requestId);
          if (pending && pending.kind === "json") {
            clearTimeout(pending.timeout);
            this.pendingAgentRequests.delete(message.requestId);
            pending.resolve(message);
            return;
          }
        }
        this.logger.info(
          { nodeId, serverId: message.serverId, success: message.success },
          "clone_files_complete without matching pending request",
        );
        return;
      }

      // Generic pending request resolver — any message with a requestId that
      // matches a pending request will resolve it.
      if (message.requestId) {
        const pending = this.pendingAgentRequests.get(message.requestId);
        // Defense in depth: a response is only accepted from the node the
        // request was sent to (requestIds are unguessable UUIDs, but a
        // compromised node must not be able to resolve another node's
        // in-flight request by replaying an observed id).
        if (pending && pending.kind === "json" && (!pending.nodeId || pending.nodeId === nodeId)) {
          clearTimeout(pending.timeout);
          this.pendingAgentRequests.delete(message.requestId);
          pending.resolve(message);
          return;
        }
      }

      if (message.type === "backup_download_chunk") {
        const pending = message.requestId
          ? this.pendingAgentRequests.get(message.requestId)
          : undefined;
        if (!pending || pending.kind !== "binary") {
          this.logger.warn({ requestId: message.requestId }, "No pending chunk request");
          return;
        }
        if (message.error) {
          clearTimeout(pending.timeout);
          captureSystemError({
            level: 'error',
            component: 'WebSocketGateway',
            message: `Agent download chunk error: ${message.error}`,
            metadata: { requestId: message.requestId, error: message.error },
          }).catch(() => {});
          this.logger.error(
            { requestId: message.requestId, error: message.error },
            "Agent download chunk error",
          );
          pending.reject(new Error("Backup download failed"));
          this.pendingAgentRequests.delete(message.requestId);
          return;
        }
        if (message.data) {
          const buffer = Buffer.from(message.data, "base64");
          if (pending.onChunk) {
            try {
              pending.onChunk(buffer);
            } catch (error) {
              captureSystemError({
                level: 'error',
                component: 'WebSocketGateway',
                message: error instanceof Error ? error.message : 'Failed to handle backup download chunk',
                stack: error instanceof Error ? error.stack : undefined,
                metadata: { requestId: message.requestId },
              }).catch(() => {});
              this.logger.error(
                { requestId: message.requestId, err: error },
                "Failed to handle backup download chunk",
              );
            }
          }
          if (!pending.onChunk) pending.chunks?.push(buffer);
        }
        if (message.done) {
          clearTimeout(pending.timeout);
          if (pending.chunks) {
            const payload = Buffer.concat(pending.chunks);
            pending.resolve(payload);
          } else {
            pending.resolve(undefined);
          }
          this.pendingAgentRequests.delete(message.requestId);
        }
        return;
      }

      if (message.type === "heartbeat") {
        if (agent) {
          agent.lastHeartbeat = Date.now();
          // Agents beat every 15s; writing lastSeenAt on every beat is avoidable
          // write load. Throttle to one DB write per window per node — the
          // in-memory liveness timestamp above still updates on every beat.
          const lastPersistedAt = this.nodeLastPersistedSeen.get(nodeId) ?? 0;
          if (Date.now() - lastPersistedAt >= HEARTBEAT_PERSIST_THROTTLE_MS) {
            this.nodeLastPersistedSeen.set(nodeId, Date.now());
            try {
              await this.prisma.node.update({
                where: { id: nodeId },
                data: { lastSeenAt: new Date() },
              });
            } catch (err) {
              captureSystemError({
                level: 'error',
                component: 'WebSocketGateway',
                message: err instanceof Error ? err.message : 'WebSocket handler error: heartbeat node update failed',
                stack: err instanceof Error ? err.stack : undefined,
                metadata: { nodeId },
              }).catch(() => {});
              this.logger.error({ err, nodeId }, 'WebSocket handler error: heartbeat node update failed');
            }
          }
        }
      } else if (message.type === "health_report") {
        if (!this.allowAgentMetrics(nodeId)) {
          if (this.shouldWarnRateLimit(nodeId, this.agentMetricsLimit.windowMs)) {
            this.logger.warn({ nodeId }, "Agent metrics rate limit exceeded");
          }
          return;
        }
        const node = await this.prisma.node.findUnique({
          where: { id: nodeId },
        });
        if (!node) {
          return;
        }
        // All fields sanitized field-by-field: a single bad value degrades to
        // its fallback instead of rejecting the whole report. Host CPU is
        // 0-100 (sysinfo aggregate); per-container CPU (>100 on multicore)
        // is clamped later with the server's allocated cores in mind.
        const cpuPercent = sanitizeMetric(message.cpuPercent, 0, 100);
        // NodeMetrics Mb columns are Int (int4): clamp at the column ceiling
        // so one poisoned sample cannot void the write. Missing values fall
        // back to 0 (unknown), never to the node cap (which would read as 100%).
        const memoryUsageMb = sanitizeIntMetric(
          message.memoryUsageMb,
          0,
          INT4_MAX,
          0,
        );
        const memoryTotalMb = sanitizeIntMetric(
          message.memoryTotalMb,
          0,
          INT4_MAX,
          Math.round(node.maxMemoryMb ?? 0),
        );
        const diskUsageMb = sanitizeIntMetric(message.diskUsageMb, 0, INT4_MAX);
        const diskTotalMb = sanitizeIntMetric(message.diskTotalMb, 0, INT4_MAX);
        const containerCount = Math.round(sanitizeMetric(message.containerCount, 0, 1_000_000));
        const uptimeSeconds = Math.round(sanitizeMetric(message.uptimeSeconds, 0, INT4_MAX));
        const networkRxBytes = toByteCounterBig(message.networkRxBytes);
        const networkTxBytes = toByteCounterBig(message.networkTxBytes);
        // Reported CPU set for CPU pinning: canonicalise, and drop anything
        // that is not a cpuset list rather than storing junk from a buggy or
        // compromised agent. It only feeds panel-side validation and pickers;
        // the agent re-checks the mask against the live cgroup at start.
        const reportedCpuSet =
          typeof message.hostCpuSet === "string" && message.hostCpuSet.trim() !== ""
            ? normalizeCpuAffinity(message.hostCpuSet)
            : null;
        const hostCpuSetChanged =
          reportedCpuSet !== null && reportedCpuSet !== node.hostCpuSet;
        try {
          await this.prisma.node.update({
            where: { id: nodeId },
            data: {
              isOnline: true,
              lastSeenAt: new Date(),
              ...(message.agentVersion ? { agentVersion: String(message.agentVersion) } : {}),
              ...(reportedCpuSet !== null ? { hostCpuSet: reportedCpuSet } : {}),
            },
          });
          await this.prisma.nodeMetrics.create({
            data: {
              nodeId,
              cpuPercent,
              memoryUsageMb: Math.round(memoryUsageMb),
              memoryTotalMb: Math.round(memoryTotalMb),
              diskUsageMb: Math.round(diskUsageMb),
              diskTotalMb: Math.round(diskTotalMb),
              networkRxBytes,
              networkTxBytes,
              containerCount: Math.max(0, Math.round(containerCount)),
              uptimeSeconds,
            },
          });
        } catch (err) {
          captureSystemError({
            level: 'error',
            component: 'WebSocketGateway',
            message: err instanceof Error ? err.message : 'WebSocket handler error: failed to persist health report',
            stack: err instanceof Error ? err.stack : undefined,
            metadata: { nodeId },
          }).catch(() => {});
          this.logger.error({ err, nodeId }, 'WebSocket handler error: failed to persist health report');
        }

        // The node list is cached pre-serialized (5s TTL, per process); a
        // freshly reported CPU set is exactly what the affinity picker reads.
        if (hostCpuSetChanged) {
          broadcastCacheInvalidate('node-list', { flushAll: true });
        }

        // Fan out to admin SSE so node dashboards stop hard-polling.
        // Throttled lightly via allowAgentMetrics already; still avoid flooding UI.
        (this as unknown as GatewayAgentRefs).pushToAdminSubscribers('node_metrics_updated', {
          type: 'node_metrics_updated',
          nodeId,
          isOnline: true,
          agentVersion: message.agentVersion ? String(message.agentVersion) : undefined,
          cpuPercent,
          memoryUsageMb: Math.round(memoryUsageMb),
          memoryTotalMb: Math.round(memoryTotalMb),
          diskUsageMb: Math.round(diskUsageMb),
          diskTotalMb: Math.round(diskTotalMb),
          networkRxBytes: Number(networkRxBytes),
          networkTxBytes: Number(networkTxBytes),
          containerCount: Math.max(0, Math.round(containerCount)),
          uptimeSeconds,
          timestamp: new Date().toISOString(),
        });

        // --- Agent auto-update check ---
        // Compare the agent's version against the panel version.
        // If the agent is behind, send an update_agent command with the target version.
        // Track which version was last requested to avoid sending duplicate commands.
        (this as unknown as GatewayAgentRefs).checkAgentUpdate(nodeId, message.agentVersion).catch(() => {});
      } else if (message.type === "agent_update_started") {
        this.logger.info(
          { nodeId, targetVersion: message.targetVersion },
          'Agent confirmed update is being applied',
        );
        // Fan out to admin SSE so Agent Control Panel updates without polling.
        (this as unknown as GatewayAgentRefs).pushToAdminSubscribers('agent_update_started', {
          type: 'agent_update_started',
          nodeId,
          targetVersion: message.targetVersion ?? null,
          progress: typeof message.progress === 'number' ? message.progress : 0,
          timestamp: new Date().toISOString(),
        });
      } else if (message.type === "agent_update_failed") {
        this.logger.warn(
          { nodeId, error: message.error },
          'Agent reported update failure — backing off before retry',
        );
        (this as unknown as GatewayAgentRefs).pushToAdminSubscribers('agent_update_failed', {
          type: 'agent_update_failed',
          nodeId,
          error: message.error ?? 'Update failed',
          timestamp: new Date().toISOString(),
        });
        this.agentUpdateRetryAfter.set(
          nodeId,
          Date.now() + GatewayBase.AGENT_UPDATE_RETRY_MS,
        );
        this.agentUpdateSent.delete(nodeId);
      } else if (message.type === "agent_update_progress") {
        (this as unknown as GatewayAgentRefs).pushToAdminSubscribers('agent_update_progress', {
          type: 'agent_update_progress',
          nodeId,
          status: message.status ?? 'updating',
          progress: typeof message.progress === 'number' ? message.progress : 0,
          currentVersion: message.currentVersion ?? null,
          targetVersion: message.targetVersion ?? null,
          error: message.error ?? null,
          timestamp: new Date().toISOString(),
        });
      } else if (message.type === "resource_stats") {
        if (!this.allowAgentMetrics(nodeId)) {
          if (this.shouldWarnRateLimit(nodeId, this.agentMetricsLimit.windowMs)) {
            this.logger.warn({ nodeId }, "Agent metrics rate limit exceeded");
          }
          return;
        }
        const serverUuid = message.serverUuid;
        if (!serverUuid) {
          this.logger.warn("resource_stats missing serverUuid");
          return;
        }
        // Note: serverUuid here is actually the serverId (container name from agent)
        // Agent uses server.id as container name, so lookup by id not uuid
        const server = await this.getServerStatsMeta(serverUuid);
        if (!server) {
          this.logger.warn({ serverId: serverUuid }, "resource_stats for unknown server");
          return;
        }
        if (server.nodeId !== nodeId) {
          this.logger.warn({ nodeId, serverId: server.id }, "resource_stats for wrong node");
          return;
        }

        // Container CPU is normalized against the cores the server is
        // allocated: a 4-core server legitimately reports up to 400%. The
        // old hard clamp at 100 silently corrupted multi-core usage.
        const cpuCeiling = 100 * Math.max(1, (server as any).allocatedCpuCores ?? 1);
        const cpuPercent = sanitizeMetric(message.cpuPercent, 0, cpuCeiling);
        // int4 columns (ServerMetrics): clamp at the column ceiling. Values
        // beyond int4 max would make the write (or a whole batch INSERT) fail.
        // Memory: a missing reading is stored as NULL so the history shows a
        // gap instead of a drop to 0 MiB (#443); the rest of the sample is kept.
        const memoryUsageMb = sanitizeIntMetricOrNull(message.memoryUsageMb, 0, INT4_MAX);
        const diskUsageMb = sanitizeIntMetric(message.diskUsageMb, 0, INT4_MAX);
        const diskIoMb = sanitizeIntMetric(message.diskIoMb, 0, INT4_MAX);
        const diskTotalMb = sanitizeIntMetric(message.diskTotalMb, 0, INT4_MAX);
        const networkRxBytes = toByteCounterBig(message.networkRxBytes);
        const networkTxBytes = toByteCounterBig(message.networkTxBytes);
        // Split IO halves (newer agents). Absent on older agents → keep the
        // legacy total rather than guessing.
        const splitIo = parseSplitDiskIo(message.diskReadMb, message.diskWriteMb);
        const hasSplitIo = splitIo !== null;
        const diskReadMb = splitIo?.diskReadMb ?? null;
        const diskWriteMb = splitIo?.diskWriteMb ?? null;

        if (!this.allowServerMetrics(server.id)) {
          return;
        }

        // Honor the agent's sample timestamp (same semantics as the batch
        // ingest path): the panel may be delayed in processing, and the
        // ServerMetrics unique constraint is (serverId, timestamp). Fall back
        // to now for legacy agents that omit it. Reject out-of-range and
        // future-skewed (>5min) samples so one bad clock cannot pin "latest".
        const sampleTs = sanitizeBatchTimestamp(message.timestamp) ?? new Date();
        if (sampleTs.getTime() > Date.now() + 5 * 60 * 1000) {
          this.logger.warn(
            { nodeId, serverId: server.id, timestamp: message.timestamp },
            "Dropping resource_stats with future timestamp",
          );
          return;
        }

        // Persist metrics to DB — fire-and-forget to avoid blocking SSE broadcast
        const metricsData = {
          serverId: server.id,
          cpuPercent,
          memoryUsageMb,
          networkRxBytes,
          networkTxBytes,
          diskIoMb,
          diskUsageMb,
          timestamp: sampleTs,
        };
        this.prisma.serverMetrics.create({ data: metricsData }).catch((err) => {
          this.logger.warn({ err, serverId: server.id }, 'Failed to persist serverMetrics');
        });

        // Persist to historical ServerStat table (fire-and-forget)
        // Memory/disk columns are BIGINT bytes so 8GB+ allocations persist exactly.
        // Do NOT clamp to int4 max (2,147,483,647): that capped history at 2GiB.
        const toStatBytesBig = (mb: number) => BigInt(Math.round(mb * 1024 * 1024));
        // A sample without a memory reading stores NULL (gap), not 0 (#443).
        const toOptionalStatBytes = (mb: number | null) => (mb === null ? null : toStatBytesBig(mb));
        this.prisma.serverStat.create({
          data: {
            serverId: server.id,
            cpuPercent: metricsData.cpuPercent,
            memoryUsed: toOptionalStatBytes(metricsData.memoryUsageMb),
            memoryLimit: toStatBytesBig(server.allocatedMemoryMb ?? 0),
            diskUsed: metricsData.diskUsageMb ? toStatBytesBig(metricsData.diskUsageMb) : null,
            netRx: networkRxBytes !== 0n ? networkRxBytes : null,
            netTx: networkTxBytes !== 0n ? networkTxBytes : null,
            ...toStatBlockIo(splitIo, metricsData.diskIoMb),
          },
        }).catch((err) => {
          this.logger.warn({ err, serverId: server.id }, 'Failed to persist ServerStat');
        });

        const payload = {
          type: "resource_stats",
          serverId: server.id,
          cpuPercent,
          memoryUsageMb,
          networkRxBytes: networkRxBytes.toString(),
          networkTxBytes: networkTxBytes.toString(),
          diskIoMb,
          diskUsageMb,
          diskTotalMb,
          ...(hasSplitIo
            ? { diskReadMb: diskReadMb as number, diskWriteMb: diskWriteMb as number }
            : {}),
          timestamp: sampleTs.getTime(),
        };
        this.latestResourceStats.set(server.id, payload);
        await (this as unknown as GatewayAgentRefs).routeToClients(server.id, payload);
      } else if (message.type === "resource_stats_batch") {
        // Validate before indexing or charging the per-node metrics limiter.
        if (!Array.isArray(message.metrics)) {
          this.logger.warn('resource_stats_batch.metrics is not an array');
          return;
        }
        if (!this.allowAgentMetrics(nodeId, message.metrics.length)) {
          if (this.shouldWarnRateLimit(nodeId, this.agentMetricsLimit.windowMs)) {
            this.logger.warn({ nodeId }, "Agent metrics rate limit exceeded");
          }
          return;
        }
        if (message.metrics.length > 500) {
          this.logger.warn({ count: message.metrics.length }, "resource_stats_batch too large");
          return;
        }

        const items: any[] = [];
        // Samples stamped more than 5 minutes into the future are dropped:
        // clock-skewed future rows sit at the top of "latest metrics" queries
        // and escape retention pruning until their horizon passes. Past
        // timestamps remain accepted by design (offline backfill).
        const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
        for (const m of message.metrics) {
          if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
          if (!m.serverUuid || !m.timestamp) continue;
          if (!Number.isFinite(Number(m.timestamp))) continue;
          // Reject values outside the JS Date range (e.g. 1e20 or -1e20):
          // they become Invalid Dates and would abort the whole batch INSERT.
          const ts = sanitizeBatchTimestamp(m.timestamp);
          if (!ts) continue;
          if (Number(m.timestamp) > Date.now() + MAX_FUTURE_SKEW_MS) {
            this.logger.warn(
              { nodeId, serverId: m.serverUuid, timestamp: m.timestamp },
              "Dropping resource_stats_batch item with future timestamp",
            );
            continue;
          }
          items.push({
            serverId: m.serverUuid,
            // CPU ceiling depends on each server's allocated cores (known
            // after the server lookup below), so keep the raw value here and
            // clamp in the filtered pass.
            cpuPercentRaw: sanitizeMetric(m.cpuPercent, 0, Number.MAX_SAFE_INTEGER),
            // int4 columns: clamp at the column ceiling so one poisoned
            // sample cannot void the entire batch INSERT. A missing memory
            // reading stays NULL (gap) rather than 0 (#443).
            memoryUsageMb: sanitizeIntMetricOrNull(m.memoryUsageMb, 0, INT4_MAX),
            networkRxBytes: toByteCounterBig(m.networkRxBytes),
            networkTxBytes: toByteCounterBig(m.networkTxBytes),
            diskIoMb: sanitizeIntMetric(m.diskIoMb, 0, INT4_MAX),
            diskUsageMb: sanitizeIntMetric(m.diskUsageMb, 0, INT4_MAX),
            // ServerMetrics has no split columns; kept for the history row below.
            splitIo: parseSplitDiskIo(m.diskReadMb, m.diskWriteMb),
            timestamp: ts,
          });
        }

        if (items.length === 0) return;

        const serverIds = Array.from(new Set(items.map((i) => i.serverId)));
        const servers = await this.prisma.server.findMany({
          where: { id: { in: serverIds }, nodeId },
          select: { id: true, allocatedCpuCores: true, allocatedMemoryMb: true, allocatedDiskMb: true },
        });
        const coresByServer = new Map<string, number>();
        for (const s of servers) coresByServer.set(s.id, Math.max(1, s.allocatedCpuCores ?? 1));
        const memMbByServer = new Map<string, number>();
        for (const s of servers) memMbByServer.set(s.id, s.allocatedMemoryMb ?? 0);
        const diskMbByServer = new Map<string, number>();
        for (const s of servers) diskMbByServer.set(s.id, s.allocatedDiskMb ?? 0);
        const allowed = new Set(coresByServer.keys());
        const filtered = items.filter((item) => {
          // Historical batches retain every stored sample. The live per-server
          // throttle belongs on fan-out below, not on backfill persistence.
          return allowed.has(item.serverId);
        });
        if (!filtered.length) {
          return;
        }

        // Use an upsert-style INSERT ... ON CONFLICT statement to dedupe and keep peaks
        // We use GREATEST(...) for memory / network to preserve spikes when backfilling
        // (PostgreSQL's GREATEST ignores NULLs, so a backfilled sample without a
        // memory reading keeps the stored peak instead of erasing it, #443).
        const tuples: Prisma.Sql[] = [];
        for (const it of filtered) {
          const cpu = Math.min(it.cpuPercentRaw, 100 * (coresByServer.get(it.serverId) ?? 1));
          const mem = it.memoryUsageMb;
          const rx = it.networkRxBytes;
          const tx = it.networkTxBytes;
          const dio = it.diskIoMb;
          const dusg = it.diskUsageMb;
          const ts = new Date(it.timestamp);
          tuples.push(
            Prisma.sql`(${crypto.randomUUID()}, ${it.serverId}, ${cpu}, ${mem}, ${rx}, ${tx}, ${dio}, ${dusg}, ${ts})`
          );
        }

        if (tuples.length === 0) return;

        const sql = Prisma.sql`
          INSERT INTO "ServerMetrics" ("id","serverId","cpuPercent","memoryUsageMb","networkRxBytes","networkTxBytes","diskIoMb","diskUsageMb","timestamp")
          VALUES ${Prisma.join(tuples)}
          ON CONFLICT ("serverId","timestamp") DO UPDATE SET
            "cpuPercent" = EXCLUDED."cpuPercent",
            "memoryUsageMb" = GREATEST("ServerMetrics"."memoryUsageMb", EXCLUDED."memoryUsageMb"),
            "networkRxBytes" = GREATEST("ServerMetrics"."networkRxBytes", EXCLUDED."networkRxBytes"),
            "networkTxBytes" = GREATEST("ServerMetrics"."networkTxBytes", EXCLUDED."networkTxBytes"),
            "diskIoMb" = GREATEST("ServerMetrics"."diskIoMb", EXCLUDED."diskIoMb"),
            "diskUsageMb" = GREATEST("ServerMetrics"."diskUsageMb", EXCLUDED."diskUsageMb")
        `;

        try {
          await this.prisma.$executeRaw(sql);
        } catch (err) {
          captureSystemError({
            level: 'error',
            component: 'WebSocketGateway',
            message: err instanceof Error ? err.message : 'Failed to upsert batched metrics, falling back to per-item safe upsert',
            stack: err instanceof Error ? err.stack : undefined,
            metadata: {},
          }).catch(() => {});
          this.logger.error({ err }, 'Failed to upsert batched metrics, falling back to per-item safe upsert');

          // Fallback: upsert every item individually (safe but slower). The
          // incoming batch already has a hard 500-sample limit, so retaining
          // only the first few here would silently lose the rest on a DB error.
          for (const it of filtered) {
            try {
              const existing = await this.prisma.serverMetrics.findUnique({
                where: {
                  serverId_timestamp: {
                    serverId: it.serverId,
                    timestamp: new Date(it.timestamp),
                  },
                },
              });

              const cpu = Math.min(it.cpuPercentRaw, 100 * (coresByServer.get(it.serverId) ?? 1));
              const mem = it.memoryUsageMb;
              const rx = it.networkRxBytes;
              const tx = it.networkTxBytes;
              const dio = it.diskIoMb;
              const dusg = it.diskUsageMb;
              const ts = new Date(it.timestamp);

              if (existing) {
                await this.prisma.serverMetrics.update({
                  where: { id: existing.id },
                  data: {
                    cpuPercent: cpu, // replace cpu with latest sample
                    // A sample without a memory reading keeps the stored peak (#443).
                    memoryUsageMb:
                      existing.memoryUsageMb === null || mem === null
                        ? (existing.memoryUsageMb ?? mem)
                        : Math.max(existing.memoryUsageMb, mem),
                    networkRxBytes: (BigInt(existing.networkRxBytes.toString()) < rx) ? rx : BigInt(existing.networkRxBytes.toString()),
                    networkTxBytes: (BigInt(existing.networkTxBytes.toString()) < tx) ? tx : BigInt(existing.networkTxBytes.toString()),
                    diskIoMb: Math.max(existing.diskIoMb ?? 0, dio),
                    diskUsageMb: Math.max(existing.diskUsageMb, dusg),
                  },
                });
              } else {
                await this.prisma.serverMetrics.create({
                  data: {
                    serverId: it.serverId,
                    cpuPercent: cpu,
                    memoryUsageMb: mem,
                    networkRxBytes: rx,
                    networkTxBytes: tx,
                    diskIoMb: dio,
                    diskUsageMb: dusg,
                    timestamp: ts,
                  },
                });
              }
            } catch (e2) {
              captureSystemError({
                level: 'error',
                component: 'WebSocketGateway',
                message: e2 instanceof Error ? e2.message : 'Failed to upsert individual metric',
                stack: e2 instanceof Error ? e2.stack : undefined,
                metadata: { item: it },
              }).catch(() => {});
              this.logger.error({ err: e2, item: it }, 'Failed to upsert individual metric');
            }
          }
        }

        // Broadcast latest metrics for affected servers
        const filteredIds = Array.from(new Set(filtered.map((i) => i.serverId)));
        // Newest sample of this batch per server, for the split disk IO the
        // ServerMetrics row does not carry.
        const newestByServer = new Map<string, (typeof filtered)[number]>();
        for (const it of filtered) {
          const current = newestByServer.get(it.serverId);
          if (!current || it.timestamp > current.timestamp) newestByServer.set(it.serverId, it);
        }
        for (const sid of filteredIds) {
          // One live fan-out per window; no history rows are discarded.
          if (!this.allowServerMetrics(sid)) continue;
          const latest = await this.prisma.serverMetrics.findFirst({ where: { serverId: sid }, orderBy: { timestamp: 'desc' } });
          if (latest) {
            const payload = {
              type: 'resource_stats',
              serverId: sid,
              cpuPercent: latest.cpuPercent,
              memoryUsageMb: latest.memoryUsageMb,
              networkRxBytes: latest.networkRxBytes.toString(),
              networkTxBytes: latest.networkTxBytes.toString(),
              diskIoMb: latest.diskIoMb ?? 0,
              diskUsageMb: latest.diskUsageMb,
              diskTotalMb: diskMbByServer.get(sid) ?? 0,
              timestamp: latest.timestamp.getTime(),
            };
            this.latestResourceStats.set(sid, payload);
            await (this as unknown as GatewayAgentRefs).routeToClients(sid, payload);
            // Throttled history row so the stats graph grows continuously.
            // Memory/disk columns are BIGINT bytes so 8GB+ allocations
            // persist exactly — do NOT clamp to int4 max (2,147,483,647).
            const lastStatWrite = this.serverStatLastWrite.get(sid) ?? 0;
            if (Date.now() - lastStatWrite >= GatewayBase.SERVER_STAT_MIN_INTERVAL_MS) {
              this.serverStatLastWrite.set(sid, Date.now());
              const toStatBytesBig = (mb: number) => BigInt(Math.round(mb * 1024 * 1024));
              const allocMb = memMbByServer.get(sid) ?? 0;
              this.prisma.serverStat.create({
                data: {
                  serverId: sid,
                  cpuPercent: latest.cpuPercent,
                  memoryUsed: latest.memoryUsageMb === null ? null : toStatBytesBig(latest.memoryUsageMb),
                  memoryLimit: toStatBytesBig(allocMb),
                  diskUsed: latest.diskUsageMb ? toStatBytesBig(latest.diskUsageMb) : null,
                  netRx: toStatByteCounter(latest.networkRxBytes),
                  netTx: toStatByteCounter(latest.networkTxBytes),
                  ...toStatBlockIo(newestByServer.get(sid)?.splitIo ?? null, latest.diskIoMb ?? 0),
                },
              }).catch((err) => {
                this.logger.warn({ err, serverId: sid }, 'Failed to persist ServerStat from batch');
              });
            }
          }
        }
      } else if (message.type === "console_output") {
        // Node ownership check: an agent may only report console output for
        // servers that actually live on its node. Without this, a compromised
        // node can forge log lines into any server's console and database.
        const consoleServer = message.serverId
          ? await this.prisma.server.findUnique({
              where: { id: message.serverId },
              select: { nodeId: true },
            })
          : null;
        if (!consoleServer || consoleServer.nodeId !== nodeId) {
          this.logger.warn(
            { nodeId, serverId: message.serverId },
            "console_output for server not on this node — dropping",
          );
          return;
        }
        if (typeof message.data === "string") {
          if (!this.allowConsoleOutputBytes(message.serverId, Buffer.byteLength(message.data))) {
            this.logger.warn({ nodeId, serverId: message.serverId }, "console_output exceeded byte limit");
            return;
          }
        }
        // Per-message size limit to prevent DB bloat from a single huge log dump (1MB)
        const MAX_CONSOLE_MESSAGE_BYTES = 1048576;
        if (message.serverId && message.data && Buffer.byteLength(message.data) > MAX_CONSOLE_MESSAGE_BYTES) {
          this.logger.warn(
            { nodeId, serverId: message.serverId, size: Buffer.byteLength(message.data) },
            "console_output single message exceeds 1MB limit, truncating for DB storage",
          );
          message.data = (message.data as string).slice(0, MAX_CONSOLE_MESSAGE_BYTES);
        }
        if (message.serverId && message.data) {
          // Persist console output verbatim. The frontend renders it as terminal
          // text (xterm.js / React text nodes), which cannot execute HTML, and
          // stripping < > here corrupted real output (e.g. `2>&1` became `2&1`,
          // shell redirects vanished from the startup echo customers debug from).
          const logData = message.data as string;
          // Persisted row id is forwarded as logId so the frontend can
          // match live SSE lines against later history fetches by stable
          // identity instead of content (identical log lines repeat).
          try {
            const created = await this.prisma.serverLog.create({
              data: {
                serverId: message.serverId,
                stream: message.stream || "stdout",
                data: logData,
              },
            });
            const createdId = (created as { id?: unknown } | undefined)?.id;
            if (createdId) message.logId = String(createdId);
          } catch (err) {
            captureSystemError({
              level: 'error',
              component: 'WebSocketGateway',
              message: err instanceof Error ? err.message : 'WebSocket handler error: failed to persist console log',
              stack: err instanceof Error ? err.stack : undefined,
              metadata: { serverId: message.serverId },
            }).catch(() => {});
            this.logger.error({ err, serverId: message.serverId }, 'WebSocket handler error: failed to persist console log');
          }
        }
        if (!(this as unknown as GatewayAgentRefs).allowConsoleOutput(message.serverId)) {
          await (this as unknown as GatewayAgentRefs).maybeWarnConsoleThrottle(message.serverId);
          return;
        }
        // Relay console output to subscribers verbatim — see the persistence
        // note above: the terminal renderer treats it as text, not HTML.
        await (this as unknown as GatewayAgentRefs).routeConsoleToSubscribers(message.serverId, message);
      } else if (message.type === "eula_required") {
        // Forward EULA requirement to subscribed browser clients so the
        // frontend can display an acceptance modal.
        if (!message.serverId) {
          this.logger.warn({ nodeId }, "eula_required missing serverId");
          return;
        }
        // Node ownership check (same rationale as console_output): the EULA
        // text is attacker-controlled content shown to the server owner, so a
        // cross-node spoof would be a phishing primitive.
        const eulaServer = await this.prisma.server.findUnique({
          where: { id: message.serverId },
          select: { nodeId: true },
        });
        if (!eulaServer || eulaServer.nodeId !== nodeId) {
          this.logger.warn(
            { nodeId, serverId: message.serverId },
            "eula_required for server not on this node — dropping",
          );
          return;
        }
        await (this as unknown as GatewayAgentRefs).routeToClients(message.serverId, {
          type: "eula_required",
          serverId: message.serverId,
          serverUuid: message.serverUuid,
          eulaText: message.eulaText,
          timestamp: Date.now(),
        });
      } else if (message.type === "server_state_update") {
        if (!message.serverId || typeof message.state !== "string") {
          return;
        }
        if (isSuspensionEnforced()) {
          const current = await this.prisma.server.findUnique({
            where: { id: message.serverId },
            select: { suspendedAt: true },
          });
          if (current?.suspendedAt) {
            return;
          }
        }
        const server = await this.prisma.server.findUnique({
          where: { id: message.serverId },
          include: { node: true, template: true },
        });

        if (!server) {
          return;
        }
        if (server.nodeId !== nodeId) {
          this.logger.warn({ nodeId, serverId: server.id }, "server_state_update from wrong node");
          return;
        }
        if (server.status === message.state) {
          // Idempotent update from agent; no state change required.
          return;
        }
        const transition = ServerStateMachine.validateTransition(
          server.status as ServerState,
          message.state as ServerState
        );
        if (!transition.allowed) {
          this.logger.warn({ serverId: server.id, from: server.status, to: message.state }, "Invalid state transition");
          return;
        }

        const nextData: Record<string, any> = {
          status: message.state,
          ...(message.portBindings && typeof message.portBindings === "object"
            ? { portBindings: message.portBindings }
            : {}),
          ...(typeof message.exitCode === "number" ? { lastExitCode: message.exitCode } : {}),
        };

        // A server that reaches RUNNING after a genuine start has proven
        // stability: clear the crash counter so the auto-restart budget is
        // per-run, not lifetime. Without this, maxCrashCount crashes spread
        // over weeks silently and permanently disable auto-restart.
        if (message.state === ServerState.RUNNING && (server.crashCount ?? 0) > 0) {
          nextData.crashCount = 0;
        }

        const shouldRecordCrash = message.state === ServerState.CRASHED;
        let shouldAutoRestart = false;
        if (shouldRecordCrash) {
          const nextCrashCount = (server.crashCount ?? 0) + 1;
          nextData.crashCount = nextCrashCount;
          nextData.lastCrashAt = new Date();
          const maxCrashCount = server.maxCrashCount ?? 0;
          if (
            server.restartPolicy !== "never" &&
            nextCrashCount <= maxCrashCount
          ) {
            if (server.restartPolicy === "always") {
              shouldAutoRestart = true;
            } else if (server.restartPolicy === "on-failure") {
              const exitCode = typeof message.exitCode === "number" ? message.exitCode : null;
              if (exitCode !== null && exitCode !== 0) {
                shouldAutoRestart = true;
              }
            }
          }

        }

        try {
          await this.prisma.server.update({
            where: { id: message.serverId },
            data: nextData,
          });
          if (message.reason) {
            await this.prisma.serverLog.create({
              data: {
                serverId: message.serverId,
                stream: "system",
                data: `Status changed to ${message.state}: ${message.reason}`,
              },
            });
          }
          if (shouldRecordCrash && typeof message.exitCode === "number") {
            await this.prisma.serverLog.create({
              data: {
                serverId: message.serverId,
                stream: "system",
                data: `Exit code: ${message.exitCode}`,
              },
            });
          }
        } catch (err) {
          captureSystemError({
            level: 'error',
            component: 'WebSocketGateway',
            message: err instanceof Error ? err.message : 'WebSocket handler error: failed to persist state update',
            stack: err instanceof Error ? err.stack : undefined,
            metadata: { serverId: message.serverId },
          }).catch(() => {});
          this.logger.error({ err, serverId: message.serverId }, 'WebSocket handler error: failed to persist state update');
        }

        if (shouldAutoRestart && server.node?.isOnline) {
          this.autoRestartingServers.add(server.id);
          await this.prisma.server.update({
            where: { id: server.id },
            data: { status: ServerState.STARTING },
          });
          // Gateway-internal state write — fan out so viewers see the restart.
          await (this as unknown as GatewayAgentRefs).routeToClients(server.id, {
            type: "server_state_update",
            serverId: server.id,
            state: ServerState.STARTING,
            timestamp: Date.now(),
          });
          const portBindings = parseStoredPortBindings(
            message.portBindings && typeof message.portBindings === "object"
              ? message.portBindings
              : server.portBindings,
          );
          const { message: restartMessage, hostNetworkIpError } = buildServerStartMessage({
            type: "start_server",
            server,
            portBindings,
            autoRestart: {
              enabled: true,
              delay: 10,
              maxRestarts: server.maxCrashCount ?? 5,
              windowSecs: 60,
            },
          });
          if (hostNetworkIpError) {
            this.logger.warn(
              { serverId: server.id, nodeId: server.nodeId, error: hostNetworkIpError },
              "Crash restart continues without CATALYST_NETWORK_IP: invalid host network IP"
            );
          }
          const restartSent = await (this as unknown as GatewayAgentRefs).sendToAgent(server.nodeId, restartMessage);
          if (!restartSent) {
            this.autoRestartingServers.delete(server.id);
            await this.prisma.server.update({
              where: { id: server.id },
              data: { status: ServerState.CRASHED },
            });
            // Failure revert of the STARTING write above — fan out the state
            // that is actually in the DB now.
            await (this as unknown as GatewayAgentRefs).routeToClients(server.id, {
              type: "server_state_update",
              serverId: server.id,
              state: ServerState.CRASHED,
              timestamp: Date.now(),
            });
            this.logger.warn({ serverId: server.id }, "Auto-restart failed to send to agent");
          }
        }

        if (message.state === ServerState.RUNNING && this.autoRestartingServers.has(server.id)) {
          this.autoRestartingServers.delete(server.id);
        }

        // Route to clients
        await (this as unknown as GatewayAgentRefs).routeToClients(message.serverId, message);
        // Container is gone: drop the last running sample so offline servers
        // read 0 CPU/memory instead of stale usage.
        if (message.state !== ServerState.RUNNING) {
          await (this as unknown as GatewayAgentRefs).broadcastZeroedResourceStats(message.serverId).catch(() => {});
        }
      } else if (message.type === "server_state_sync") {
        // State reconciliation from agent - updates status to match actual container state
        // Container name is the server ID (CUID), not the UUID field
        //
        // Reconnect reconciliation: record this server's reported state and,
        // for servers that were running when the node dropped, defer any
        // non-running status write until server_state_sync_complete decides
        // whether to restore it. This runs synchronously (before any await) so
        // the later complete frame is guaranteed to see every sync frame that
        // preceded it on the socket, regardless of async interleaving.
        const reconcileCtx = this.pendingReconcile.get(nodeId);
        const syncServerId = typeof message.serverUuid === "string" ? message.serverUuid : "";
        if (reconcileCtx && syncServerId && reconcileCtx.desiredRunning.has(syncServerId)) {
          reconcileCtx.states.set(syncServerId, {
            state: typeof message.state === "string" ? message.state : "",
            exitCode: typeof message.exitCode === "number" ? message.exitCode : undefined,
            timestamp: typeof message.timestamp === "number" ? message.timestamp : undefined,
          });
          if (message.state !== ServerState.RUNNING) {
            this.logger.info(
              { nodeId, serverId: syncServerId, state: message.state },
              "Deferring state sync for reconnecting server until reconciliation completes",
            );
            return;
          }
        }
        this.logger.info(
          { serverId: message.serverUuid, state: message.state, containerId: message.containerId },
          "Received state sync message"
        );

        const server = await this.prisma.server.findUnique({
          where: { id: message.serverUuid },  // Container name is server.id (CUID), not server.uuid
        });

        if (!server) {
          // One stale container re-syncs every 30s; warning each time floods
          // logs for days after a server deletion. Warn once per server per
          // window, then count silently (visible via reliability stats).
          this.warnUnknownServerSyncOnce(nodeId, message.serverUuid);
          // Only track running unknown containers for auto-import. Stopped/crashed
          // containers are usually deleted servers or ones that don't exist anymore.
          if (message.state !== 'running') {
            return;
          }
          // Track as unregistered container for auto-import
          const existing = this.discoveredContainers.get(nodeId) ?? [];
          if (!existing.some(c => c.containerId === message.serverUuid)) {
            existing.push({
              containerId: message.serverUuid,
              image: "",
              status: message.state === "running" ? "Up" : "Exited",
              labels: {},
              discoveredAt: Date.now(),
            });
            this.setDiscoveredContainers(nodeId, existing);
          }
          return;
        }
        if (server.nodeId !== nodeId) {
          this.logger.warn({ nodeId, serverId: server.id }, "server_state_sync from wrong node");
          return;
        }

        // Check if server is suspended - don't update suspended servers
        if (isSuspensionEnforced() && server.suspendedAt) {
          return;
        }

        // Only update if state is different to avoid unnecessary writes
        if (server.status !== message.state) {
          // Transitional operations (INSTALLING/TRANSFERRING/CLONING and the
          // backup/restore windows) are owned by explicit lifecycle code: the
          // 30s sync must never pull a server out of them — an INSTALLING
          // server has no container yet, so a periodic sync would mark it
          // "stopped" and unlock start/stop mid-install. Only the operation's
          // own completion/error handlers may move these states.
          if (ServerStateMachine.isTransitioning(server.status as ServerState)) {
            this.logger.warn(
              { serverId: server.id, from: server.status, to: message.state },
              "State sync ignored: server is in a guarded transitional state",
            );
            return;
          }
          const transition = ServerStateMachine.validateTransition(
            server.status as ServerState,
            message.state as ServerState
          );
          if (!transition.allowed) {
            // State sync from agent represents actual container state - force update for reconciliation
            this.logger.info(
              { serverId: server.id, from: server.status, to: message.state },
              "State sync forced reconciliation (overriding state machine)"
            );
          }
          this.logger.info(
            { serverId: server.id, oldStatus: server.status, newStatus: message.state },
            "State reconciliation: updating server status"
          );

          const updateData: Record<string, any> = {
            status: message.state,
          };

          if (typeof message.exitCode === "number") {
            updateData.lastExitCode = message.exitCode;
          }

          await this.prisma.server.update({
            where: { id: server.id },
            data: updateData,
          });

          // Log the reconciliation event
          await this.prisma.serverLog.create({
            data: {
              serverId: server.id,
              stream: "system",
              data: `[State Sync] Status reconciled to ${message.state}`,
            },
          });

          // Notify clients of the state change
          await (this as unknown as GatewayAgentRefs).routeToClients(server.id, {
            type: "server_state_update",
            serverId: server.id,
            state: message.state,
            timestamp: message.timestamp || Date.now(),
          });
          if (message.state !== ServerState.RUNNING) {
            await (this as unknown as GatewayAgentRefs).broadcastZeroedResourceStats(server.id).catch(() => {});
          }
        }
      } else if (message.type === "server_state_sync_complete") {
        // Claim the reconnect context synchronously: every state-sync frame
        // sent before this one was recorded synchronously above, and any frame
        // arriving after this point belongs to a later periodic pass.
        const reconcileCtx = this.pendingReconcile.get(nodeId);
        if (reconcileCtx) this.pendingReconcile.delete(nodeId);
        await (this as unknown as GatewayMessageHandlersRefs).handleServerStateSyncCompleteMessage(nodeId, message, reconcileCtx);
      } else if (message.type === "backup_failed") {
        await (this as unknown as GatewayMessageHandlersRefs).handleBackupFailedMessage(nodeId, message);
      } else if (message.type === "backup_complete") {
        await (this as unknown as GatewayMessageHandlersRefs).handleBackupCompleteMessage(nodeId, message);
      } else if (message.type === "backup_restore_complete") {
        await (this as unknown as GatewayMessageHandlersRefs).handleBackupRestoreCompleteMessage(nodeId, message);
      } else if (message.type === "backup_restore_failed") {
        await (this as unknown as GatewayMessageHandlersRefs).handleBackupRestoreFailedMessage(nodeId, message);
      } else if (message.type === "backup_delete_complete") {
        await (this as unknown as GatewayAgentRefs).routeToClients(message.serverId, message);
      } else if (message.type === "storage_resize_complete") {
        await (this as unknown as GatewayAgentRefs).routeToClients(message.serverId, message);
      } else if (message.type === "server_files_changed") {
        await (this as unknown as GatewayMessageHandlersRefs).handleServerFilesChangedMessage(nodeId, message);
      } else if (message.type === "agent_error_report") {
        await (this as unknown as GatewayMessageHandlersRefs).handleAgentErrorReportMessage(nodeId, message);
      } else if (message.type === "discovered_servers") {
        if (!message.nodeId || message.nodeId !== nodeId) {
          this.logger.warn({ nodeId, messageNodeId: message.nodeId }, "discovered_servers node mismatch");
          return;
        }
        const containers = Array.isArray(message.containers) ? message.containers : [];

        this.setDiscoveredContainers(nodeId, containers.map((c: any) => ({
          containerId: String(c.containerId || ""),
          image: String(c.image || ""),
          status: String(c.status || ""),
          labels: typeof c.labels === "object" && c.labels !== null ? c.labels : {},
          networkMode: typeof c.networkMode === "string" ? c.networkMode : undefined,
          memoryLimitMb: typeof c.memoryLimitMb === "number" ? c.memoryLimitMb : undefined,
          cpuCores: typeof c.cpuCores === "number" ? c.cpuCores : undefined,
          cpuCpus: typeof c.cpuCpus === "string" ? c.cpuCpus : undefined,
          startupCommand: typeof c.startupCommand === "string" ? c.startupCommand : undefined,
          envVarNames: Array.isArray(c.envVarNames) ? c.envVarNames : undefined,
          discoveredAt: Date.now(),
        })));

        this.logger.info(
          { nodeId, count: containers.length },
          `Discovered ${containers.length} containers on node`
        );
      }
    } catch (err) {
      this.logger.error(err, `Error handling agent message from ${nodeId}`);
      captureSystemError({
        level: 'error',
        component: 'WebSocketGateway',
        message: err instanceof Error ? err.message : `Error handling agent message from ${nodeId}`,
        stack: err instanceof Error ? err.stack : undefined,
        metadata: { nodeId },
      }).catch(() => {});
    }
  }

}
