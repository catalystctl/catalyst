import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { describeError } from "../../utils/describe-error.js";
import { ensureServerAction } from "./_helpers.js";

/** Default timeouts for power command acks from the agent. */
export const POWER_ACK_TIMEOUT = {
  /** stop waits for graceful shutdown + container remove */
  stop: 60_000,
  /** kill is force path — usually faster */
  kill: 30_000,
  /** start/restart only wait for accept-ack; lifecycle finishes via server_state_update */
  start: 15_000,
  restart: 15_000,
} as const;

export type PowerSendResult =
  | { mode: "acked"; result: any; requestId?: string }
  | { mode: "sent"; requestId?: string }
  | { mode: "timeout"; requestId?: string; error: Error }
  | { mode: "failed"; error: Error };

/**
 * Push an optimistic status write to the per-server + global SSE streams so
 * viewers see the transition immediately instead of waiting for the agent's
 * own state report (which may never arrive on a slow/offline node).
 * Fire-and-forget, matching the gateway's other emissions.
 */
export function pushServerState(app: FastifyInstance, serverId: string, state: string): void {
  const gateway = (app as any).wsGateway;
  if (typeof gateway?.routeToClients !== "function") return;
  void gateway
    .routeToClients(serverId, {
      type: "server_state_update",
      serverId,
      state,
      timestamp: Date.now(),
    })
    .catch(() => {});
}

/**
 * Power/lifecycle gate using the canonical target-aware principal check.
 * Owner, share, role, and node-server grants all compile into the same server
 * decision. API keys act within their own scope: the key owner's identity,
 * grants, and node assignments never widen a key.
 */
export async function ensurePowerAccess(
  request: FastifyRequest,
  reply: FastifyReply,
  server: { id: string; nodeId: string; ownerId: string },
  permissions: string[],
  requireAll = false,
): Promise<boolean> {
  return ensureServerAction(server, request.user.userId, permissions, reply, request.user, {
    mode: requireAll ? 'all' : 'any',
  });
}

/**
 * Send a power command to the agent.
 *
 * Prefers requestFromAgent (agent echoes power_command_ack with the same
 * requestId). Falls back to sendToAgent when requestFromAgent is unavailable.
 *
 * Notes:
 * - stop/kill acks after the operation finishes on the agent.
 * - start/restart acks immediately on accept; final state arrives via
 *   server_state_update (already handled by the gateway).
 * - On timeout the command was still delivered — callers should treat that as
 *   async-in-progress rather than a hard failure.
 */
export async function sendPowerCommand(
  gateway: any,
  nodeId: string,
  message: Record<string, unknown>,
  timeoutMs: number,
): Promise<PowerSendResult> {
  if (!gateway) {
    return { mode: "failed", error: new Error("WebSocket gateway not available") };
  }

  if (typeof gateway.requestFromAgent === "function") {
    try {
      const result = await gateway.requestFromAgent(nodeId, message, timeoutMs);
      const requestId =
        (result && typeof result.requestId === "string" && result.requestId) ||
        (typeof message.requestId === "string" ? message.requestId : undefined);
      if (result && result.success === false) {
        return {
          mode: "failed",
          error: new Error(
            typeof result.error === "string" && result.error
              ? result.error
              : "Agent rejected power command",
          ),
        };
      }
      return { mode: "acked", result, requestId };
    } catch (err: any) {
      const error = err instanceof Error ? err : new Error(describeError(err));
      const msg = error.message || "";
      if (msg.includes("timed out") || msg.includes("timeout")) {
        return { mode: "timeout", error };
      }
      return { mode: "failed", error };
    }
  }

  if (typeof gateway.sendToAgent === "function") {
    const success = await gateway.sendToAgent(nodeId, message);
    if (!success) {
      return { mode: "failed", error: new Error("Failed to send command to agent") };
    }
    return { mode: "sent" };
  }

  return { mode: "failed", error: new Error("WebSocket gateway not available") };
}

export function powerFailureStatus(result: PowerSendResult): number {
  if (result.mode === "failed") {
    const msg = result.error.message || "";
    if (msg.includes("not connected") || msg.includes("Failed to send")) {
      return 503;
    }
    return 502;
  }
  return 502;
}

