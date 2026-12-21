import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { prisma } from "../../db.js";
import { createAuditLog, buildServerAuditDetails } from "../../middleware/audit.js";
import { ServerState, ServerStateMachine, ensureServerAccess } from './_helpers.js';
import { emitServerOperationProgress } from "../../lib/server-operation-progress.js";
import { buildInstallCommand, InstallPayloadError } from "../../services/server-install.js";
import { emitServerStatusEvent } from "../../plugins/host-events.js";
import { apiError } from "../../lib/http-error.js";
import { ErrorCodes } from "../../shared-types.js";
import { pushServerState, ensurePowerAccess } from './power-shared.js';
import { flatPrincipalPermission } from "../../lib/rbac/principal.js";
import { resolveRequestPrincipal } from "../../lib/rbac/request.js";
import type { ServerEnvironmentExecutionTrust } from "../../lib/server-environment.js";

/** Publish INSTALLING with an optimistic-concurrency claim before dispatch.
 * Both the initial claim and rollback include the updatedAt token: a status-only
 * CAS is vulnerable to ABA after a fast install/cancel/reinstall lifecycle. */
export class InstallClaimConflictError extends Error {
  constructor() {
    super("Server changed before the installation command could be claimed");
    this.name = "InstallClaimConflictError";
  }
}

type InstallationStatusStore = {
  updateMany(args: {
    where: {
      id: string;
      nodeId: string;
      status: ServerState;
      updatedAt: Date;
    };
    data: { status: ServerState; updatedAt?: Date };
  }): Promise<{ count: number }>;
  findUnique(args: {
    where: { id: string };
    select: { nodeId: true; status: true; updatedAt: true };
  }): Promise<{ nodeId: string; status: string; updatedAt: Date } | null>;
};

export async function dispatchInstallCommand(
  serverId: string,
  previousStatus: ServerState,
  gateway: { sendToAgent(nodeId: string, command: Record<string, unknown>): Promise<boolean> },
  nodeId: string,
  command: Record<string, unknown>,
  expectedUpdatedAt: Date,
  store: InstallationStatusStore = prisma.server,
): Promise<boolean> {
  // Prisma normally supplies @updatedAt automatically. Supplying a strictly
  // increasing token as part of this guarded write also covers same-millisecond
  // transitions and makes an old rollback distinguishable from a newer claim.
  const claimUpdatedAt = new Date(Math.max(Date.now(), expectedUpdatedAt.getTime() + 1));
  const claim = await store.updateMany({
    where: {
      id: serverId,
      nodeId,
      status: previousStatus,
      updatedAt: expectedUpdatedAt,
    },
    data: { status: ServerState.INSTALLING, updatedAt: claimUpdatedAt },
  });
  if (claim.count !== 1) throw new InstallClaimConflictError();

  // Do not infer a token from a second clock or proceed on an ambiguous read.
  // If the row already moved, fail closed and leave that newer state untouched.
  const claimed = await store.findUnique({
    where: { id: serverId },
    select: { nodeId: true, status: true, updatedAt: true },
  });
  if (
    !claimed ||
    claimed.nodeId !== nodeId ||
    claimed.status !== ServerState.INSTALLING ||
    !(claimed.updatedAt instanceof Date) ||
    claimed.updatedAt.getTime() !== claimUpdatedAt.getTime()
  ) {
    throw new InstallClaimConflictError();
  }

  const restorePreviousStatus = async () => {
    await store.updateMany({
      where: {
        id: serverId,
        nodeId,
        status: ServerState.INSTALLING,
        updatedAt: claimed.updatedAt,
      },
      data: { status: previousStatus },
    });
  };
  try {
    if (await gateway.sendToAgent(nodeId, command)) return true;
  } catch (error) {
    await restorePreviousStatus();
    throw error;
  }
  await restorePreviousStatus();
  return false;
}


export async function installRoutes(app: FastifyInstance) {
  /**
   * Installer environment trust, resolved from the compiled request principal
   * (user access intersected with the API-key ceiling). Only the legacy
   * admin.write-equivalent tier may carry undeclared stored environment keys
   * into a privileged installer; everyone else is filtered to template-
   * declared keys.
   */
  const installTrust = async (request: FastifyRequest): Promise<ServerEnvironmentExecutionTrust> => {
    const principal = await resolveRequestPrincipal(request);
    return flatPrincipalPermission(principal, 'admin.write') ? 'admin' : 'non-admin';
  };

  app.post(
    "/:serverId/install",
    { schema: { summary: "Install a server", description: "Install the selected server image and files.", tags: ["Power"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        include: {
          template: true,
          node: true,
        },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      // Check permissions
      if (!(await ensurePowerAccess(request, reply, server, ["server.install"]))) {
        return reply;
      }

      // Validate state transition
      const currentState = server.status as ServerState;
      if (!ServerStateMachine.canTransition(currentState, ServerState.INSTALLING)) {
        return apiError(reply, 409, ErrorCodes.SERVER_STATE_TRANSITION_INVALID, `Cannot install server in ${server.status} state`, { params: { status: server.status } });
      }

      // Check if node is online
      if (!server.node.isOnline) {
        return apiError(reply, 503, ErrorCodes.NODE_OFFLINE, "Node is offline");
      }

      // Send install command to agent via WebSocket
      const gateway = (app as any).wsGateway;
      if (!gateway) {
        return apiError(reply, 500, ErrorCodes.GATEWAY_NOT_AVAILABLE, "WebSocket gateway not available");
      }

      // Environment + command assembly lives in services/server-install so the
      // install, reinstall and configuration-clone paths cannot drift.
      let payload: ReturnType<typeof buildInstallCommand>;
      try {
        payload = buildInstallCommand(server, "install_server", {
          trust: await installTrust(request),
        });
      } catch (error: any) {
        if (error instanceof InstallPayloadError) {
          return apiError(reply, 400, ErrorCodes.SERVER_NETWORK_IP_INVALID, error.message);
        }
        throw error;
      }

      // Install is long-running — fire-and-forget with delivery check.
      // Final status arrives via server_state_update from the agent.
      let success: boolean;
      try {
        success = await dispatchInstallCommand(
          serverId,
          currentState,
          gateway,
          server.nodeId,
          payload.command,
          server.updatedAt,
        );
      } catch (error) {
        if (error instanceof InstallClaimConflictError) {
          return apiError(reply, 409, ErrorCodes.SERVER_STATE_TRANSITION_INVALID, "Server changed before installation could start; retry the request");
        }
        throw error;
      }

      if (!success) {
        return apiError(reply, 503, ErrorCodes.AGENT_COMMAND_FAILED, "Failed to send command to agent");
      }

      await prisma.serverLog.create({
        data: {
          serverId: serverId,
          stream: "system",
          data: "Installation started.",
        },
      });

      emitServerOperationProgress((app as any).wsGateway, {
        serverId,
        operation: "install",
        stage: "Installation started",
        progress: 5,
        state: "installing",
      });

      // 202: accepted for async processing; completion via server_state_update
      return reply.status(202).send({
        success: true,
        accepted: true,
        async: true,
        message: "Install command accepted; completion is asynchronous",
      });
    }
  );

  // Reinstall server (stops server, wipes data, runs install script)
  app.post(
    "/:serverId/reinstall",
    { schema: { summary: "Reinstall a server", description: "Reinstall a server.", tags: ["Power"], body: { type: "object", properties: { pullLatestImage: { type: "boolean" } }, additionalProperties: false }, params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        include: {
          template: true,
          node: true,
        },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      // Check permissions
      if (!(await ensurePowerAccess(request, reply, server, ["server.reinstall"]))) {
        return reply;
      }

      // Validate state transition
      const currentState = server.status as ServerState;
      if (!ServerStateMachine.canTransition(currentState, ServerState.INSTALLING)) {
        return apiError(reply, 409, ErrorCodes.SERVER_STATE_TRANSITION_INVALID, `Cannot reinstall server in ${server.status} state`, { params: { status: server.status } });
      }

      // Check if node is online
      if (!server.node.isOnline) {
        return apiError(reply, 503, ErrorCodes.NODE_OFFLINE, "Node is offline");
      }

      // Send reinstall command to agent via WebSocket
      const gateway = (app as any).wsGateway;
      if (!gateway) {
        return apiError(reply, 500, ErrorCodes.GATEWAY_NOT_AVAILABLE, "WebSocket gateway not available");
      }

      // Environment + command assembly lives in services/server-install so the
      // install, reinstall and configuration-clone paths cannot drift.
      let payload: ReturnType<typeof buildInstallCommand>;
      try {
        payload = buildInstallCommand(server, "reinstall_server", {
          trust: await installTrust(request),
          pullLatestImage: (request.body as { pullLatestImage?: boolean } | undefined)?.pullLatestImage === true,
        });
      } catch (error: any) {
        if (error instanceof InstallPayloadError) {
          return apiError(reply, 400, ErrorCodes.SERVER_NETWORK_IP_INVALID, error.message);
        }
        throw error;
      }

      // Reinstall is long-running — fire-and-forget with delivery check.
      // Final status arrives via server_state_update from the agent.
      let success: boolean;
      try {
        success = await dispatchInstallCommand(
          serverId,
          currentState,
          gateway,
          server.nodeId,
          payload.command,
          server.updatedAt,
        );
      } catch (error) {
        if (error instanceof InstallClaimConflictError) {
          return apiError(reply, 409, ErrorCodes.SERVER_STATE_TRANSITION_INVALID, "Server changed before reinstallation could start; retry the request");
        }
        throw error;
      }

      if (!success) {
        return apiError(reply, 503, ErrorCodes.AGENT_COMMAND_FAILED, "Failed to send command to agent");
      }

      await prisma.serverLog.create({
        data: {
          serverId: serverId,
          stream: "system",
          data: "Reinstallation started (data wipe + install).",
        },
      });

      emitServerOperationProgress((app as any).wsGateway, {
        serverId,
        operation: "reinstall",
        stage: "Reinstallation started",
        progress: 5,
        state: "installing",
      });

      return reply.status(202).send({
        success: true,
        accepted: true,
        async: true,
        message: "Reinstall command accepted; completion is asynchronous",
      });
    }
  );

  // Cancel a stuck install (kills the installer container and resets status so
  // the server can be reinstalled). Only valid from `installing`.
  app.post(
    "/:serverId/cancel-install",
    { schema: { summary: "Cancel installation", description: "Cancel installation.", tags: ["Power"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        include: {
          node: true,
        },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      // Install and reinstall both land in `installing`; either permission can cancel.
      if (!(await ensurePowerAccess(request, reply, server, ["server.install", "server.reinstall"]))) {
        return reply;
      }

      if (server.status !== ServerState.INSTALLING) {
        return apiError(reply, 409, ErrorCodes.SERVER_NOT_INSTALLING, `Server is not installing (current state: ${server.status})`, { params: { status: server.status } });
      }

      const gateway = (app as any).wsGateway;
      if (!gateway) {
        return apiError(reply, 500, ErrorCodes.GATEWAY_NOT_AVAILABLE, "WebSocket gateway not available");
      }

      // Best-effort kill on the agent. The DB reset below still runs when the
      // node is offline so a stuck installer never wedges the panel forever.
      let agentNotified = false;
      if (server.node.isOnline) {
        try {
          agentNotified = await gateway.sendToAgent(server.nodeId, {
            type: "cancel_install_server",
            serverId: server.id,
            serverUuid: server.uuid,
          });
        } catch {
          agentNotified = false;
        }
      }

      if (!ServerStateMachine.canTransition(server.status as ServerState, ServerState.STOPPED)) {
        return apiError(reply, 409, ErrorCodes.SERVER_STATE_TRANSITION_INVALID, `Cannot cancel install in ${server.status} state`, { params: { status: server.status } });
      }

      await prisma.server.update({
        where: { id: serverId },
        data: { status: "stopped" },
      });

      await prisma.serverLog.create({
        data: {
          serverId,
          stream: "system",
          data: agentNotified
            ? "Installation cancelled by user; installer kill sent to agent."
            : "Installation cancelled by user; agent offline so only panel state was reset.",
        },
      });

      emitServerStatusEvent(app, serverId, "stopped", { action: "cancel-install" });
      emitServerOperationProgress((app as any).wsGateway, {
        serverId,
        operation: "install",
        stage: "Installation cancelled",
        progress: 100,
        state: "stopped",
      });

      await createAuditLog(userId, {
        action: "server.cancel-install",
        resource: "server",
        resourceId: serverId,
        request,
        details: buildServerAuditDetails(server, {
          agentNotified,
          newStatus: "stopped",
          previousStatus: server.status,
        }),
      });

      return reply.send({
        success: true,
        message: agentNotified
          ? "Install cancelled; installer kill sent to agent"
          : "Install cancelled in panel; agent offline so node cleanup was not confirmed",
        agentNotified,
        ...(agentNotified ? {} : { warning: "Agent offline — verify no installer container remains on the node." }),
      });
    }
  );

  // Respond to EULA prompt (accept or decline)
  app.post(
    "/eula",
    { schema: { summary: "Manage the EULA", description: "Manage the EULA.", tags: ["Power"], response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId, accepted } = request.body as {
        serverId: string;
        accepted: boolean;
      };
      const userId = request.user.userId;

      if (!serverId || typeof accepted !== "boolean") {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "serverId (string) and accepted (boolean) are required");
      }

      // Require ownership, ServerAccess with start (install flow), or admin.write/*
      // EULA is part of install/start lifecycle — treat as server.start capability.
      const server = await ensureServerAccess(serverId, userId, "server.start", reply, request.user);
      if (!server) {
        return reply;
      }

      // ensureServerAccess already checked suspension, but re-load node for sendToAgent
      const serverWithNode = await prisma.server.findUnique({
        where: { id: serverId },
        include: { node: true },
      });
      if (!serverWithNode) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      const gateway = (app as any).wsGateway;
      if (!gateway) {
        return apiError(reply, 500, ErrorCodes.GATEWAY_NOT_AVAILABLE, "WebSocket gateway not available");
      }

      const success = await gateway.sendToAgent(serverWithNode.nodeId, {
        type: accepted ? "accept_eula" : "decline_eula",
        serverId: serverWithNode.id,
        serverUuid: serverWithNode.uuid,
      });

      if (!success) {
        return apiError(reply, 503, ErrorCodes.AGENT_COMMAND_FAILED, "Failed to send command to agent");
      }

      // Update server status
      await prisma.server.update({
        where: { id: serverId },
        data: { status: accepted ? "stopped" : "error" },
      });
      pushServerState(app, serverId, accepted ? "stopped" : "error");

      await prisma.serverLog.create({
        data: {
          serverId: serverId,
          stream: "system",
          data: accepted ? "EULA accepted." : "EULA declined.",
        },
      });

      return reply.send({ success: true });
    }
  );

  // Rebuild server (stops server, re-runs the template install script, preserves data)
  app.post(
    "/:serverId/rebuild",
    { schema: { summary: "Rebuild a server", description: "Rebuild a server.", tags: ["Power"], body: { type: "object", properties: { pullLatestImage: { type: "boolean" } }, additionalProperties: false }, params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        include: {
          template: true,
          node: true,
        },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      // Check permissions
      if (!(await ensurePowerAccess(request, reply, server, ["server.rebuild"]))) {
        return reply;
      }

      // Rebuild can work from STOPPED, RUNNING, ERROR, CRASHED states
      const currentState = server.status as ServerState;
      const allowedStates: ServerState[] = [
        ServerState.STOPPED,
        ServerState.RUNNING,
        ServerState.ERROR,
        ServerState.CRASHED,
      ];
      if (!allowedStates.includes(currentState)) {
        return apiError(reply, 409, ErrorCodes.SERVER_STATE_TRANSITION_INVALID, `Cannot rebuild server in ${server.status} state`, { params: { status: server.status } });
      }

      // Check if node is online
      if (!server.node.isOnline) {
        return apiError(reply, 503, ErrorCodes.NODE_OFFLINE, "Node is offline");
      }

      // Send rebuild command to agent via WebSocket
      const gateway = (app as any).wsGateway;
      if (!gateway) {
        return apiError(reply, 500, ErrorCodes.GATEWAY_NOT_AVAILABLE, "WebSocket gateway not available");
      }

      // Rebuild used to duplicate the installer environment assembly and could
      // therefore forward stored keys rejected by the install/reinstall paths.
      let payload: ReturnType<typeof buildInstallCommand>;
      try {
        payload = buildInstallCommand(server, "rebuild_server", {
          trust: await installTrust(request),
          pullLatestImage: (request.body as { pullLatestImage?: boolean } | undefined)?.pullLatestImage === true,
        });
      } catch (error: any) {
        if (error instanceof InstallPayloadError) {
          return apiError(reply, 400, ErrorCodes.SERVER_NETWORK_IP_INVALID, error.message);
        }
        throw error;
      }

      const success = await gateway.sendToAgent(server.nodeId, payload.command);

      if (!success) {
        return apiError(reply, 503, ErrorCodes.AGENT_COMMAND_FAILED, "Failed to send command to agent");
      }

      // Rebuild is agent-driven: the agent stops the server and re-runs the
      // install script, then reports the terminal state itself. Do NOT pin the
      // panel to `installing` here — an agent that still runs the older
      // "remove container + start" rebuild reports starting/running, which the
      // state machine rejects from `installing`, wedging the server.
      await prisma.serverLog.create({
        data: {
          serverId: serverId,
          stream: "system",
          data: "Rebuild started (install script re-run; user files preserved).",
        },
      });

      emitServerOperationProgress((app as any).wsGateway, {
        serverId,
        operation: "rebuild",
        stage: "Rebuild started",
        progress: 5,
      });

      // 202: accepted for async processing; completion via server_state_update
      return reply.status(202).send({
        success: true,
        accepted: true,
        async: true,
        message: "Rebuild command accepted; completion is asynchronous",
      });
    }
  );
}
