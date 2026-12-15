import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { prisma } from "../../db.js";
import { createAuditLog, buildServerAuditDetails } from "../../middleware/audit.js";
import { ServerState, ServerStateMachine, ensureNotSuspended, ensureServerAccess, isCpuAffinityUnavailableAgentError, isHostNetworkDisabledAgentError, isInvalidCpuAffinityAgentError, parseStoredPortBindings, patchTemplateForRuntime } from './_helpers.js';
import { buildServerStartMessage } from "../../services/start-message.js";
import { emitServerStatusEvent } from "../../plugins/host-events.js";
import { apiError } from "../../lib/http-error.js";
import { ErrorCodes } from "../../shared-types.js";
import { POWER_ACK_TIMEOUT, sendPowerCommand, pushServerState, ensurePowerAccess, powerFailureStatus } from './power-shared.js';

export async function powerControlRoutes(app: FastifyInstance) {

  // Start server (sends start command to agent)
  app.post(
    "/:serverId/start",
    { schema: { summary: "Start a server", description: "Start a server.", tags: ["Power"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;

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

      if (!ensureNotSuspended(server, reply)) {
        return reply;
      }

      // Check permissions
      if (!(await ensurePowerAccess(request, reply, server, ["server.start"]))) {
        return reply;
      }

      // Validate state transition
      const currentState = server.status as ServerState;
      if (!ServerStateMachine.canStart(currentState)) {
        return apiError(reply, 409, ErrorCodes.SERVER_STATE_TRANSITION_INVALID, `Cannot start server in ${server.status} state. Server must be stopped or crashed.`, { params: { status: server.status } });
      }

      // Check if node is online
      if (!server.node.isOnline) {
        return apiError(reply, 503, ErrorCodes.NODE_OFFLINE, "Node is offline");
      }

      // Send start command to agent via WebSocket
      const gateway = (app as any).wsGateway;
      if (!gateway) {
        return apiError(reply, 500, ErrorCodes.GATEWAY_NOT_AVAILABLE, "WebSocket gateway not available");
      }

      const { message: startMessage, hostNetworkIpError } = buildServerStartMessage({
        type: "start_server",
        server,
        portBindings: parseStoredPortBindings(server.portBindings),
        autoRestart: {
          enabled: server.restartPolicy !== "never",
          delay: 10,
          maxRestarts: server.maxCrashCount ?? 5,
          windowSecs: 60,
        },
      });
      if (hostNetworkIpError) {
        return apiError(reply, 400, ErrorCodes.SERVER_NETWORK_IP_INVALID, hostNetworkIpError);
      }

      const powerResult = await sendPowerCommand(
        gateway,
        server.nodeId,
        startMessage,
        POWER_ACK_TIMEOUT.start,
      );

      if (powerResult.mode === "failed") {
        const agentMessage = powerResult.error.message || "";
        // Nodes deny networkMode "host" unless the operator opted in
        // (containerd.allow_host_network). Surface it as a coded error so the
        // panel can offer the one-click enable instead of a raw agent string.
        if (isHostNetworkDisabledAgentError(agentMessage)) {
          return apiError(
            reply,
            409,
            ErrorCodes.HOST_NETWORK_DISABLED,
            `Host networking is disabled on node ${server.node.name ?? server.nodeId}. Enable it on the node and try again.`,
            { params: { nodeId: server.nodeId, nodeName: server.node.name } },
          );
        }
        // The agent owns the live CPU set, so a pin the panel accepted (node
        // had not reported its set) can still be refused when the container is
        // created. Keep the coded error so the panel can say which CPUs and
        // offer to clear the pin, instead of a raw agent string.
        if (isCpuAffinityUnavailableAgentError(agentMessage)) {
          return apiError(
            reply,
            409,
            ErrorCodes.CPU_AFFINITY_UNAVAILABLE,
            `CPU pinning ${server.cpuAffinity ?? ""} is not available on node ${server.node.name ?? server.nodeId}: ${agentMessage}`,
            {
              params: {
                requested: server.cpuAffinity ?? "",
                // The agent names the live set; fall back to what the panel
                // last heard when the message shape changes.
                available:
                  /available:\s*([0-9,\-\s]+)/i.exec(agentMessage)?.[1]?.trim() ||
                  server.node.hostCpuSet ||
                  "unknown",
              },
            },
          );
        }
        if (isInvalidCpuAffinityAgentError(agentMessage)) {
          return apiError(
            reply,
            400,
            ErrorCodes.CPU_AFFINITY_INVALID,
            `The node rejected the stored CPU list: ${agentMessage}`,
            { params: { value: server.cpuAffinity ?? "" } },
          );
        }
        return apiError(reply, powerFailureStatus(powerResult), ErrorCodes.AGENT_COMMAND_FAILED,
          agentMessage || "Failed to send command to agent");
      }

      // Update server status optimistically; final state via server_state_update
      await prisma.server.update({
        where: { id: serverId },
        data: { status: "starting" },
      });
      emitServerStatusEvent(app, serverId, "starting", { action: "start" });
      pushServerState(app, serverId, "starting");

      await createAuditLog(userId, {
        action: "server.start",
        resource: "server",
        resourceId: serverId,
        request,
        details: buildServerAuditDetails(server, {
          powerResult: powerResult.mode,
          requestId: "requestId" in powerResult ? powerResult.requestId : undefined,
          allocatedMemoryMb: server.allocatedMemoryMb,
          allocatedCpuCores: server.allocatedCpuCores,
          allocatedDiskMb: server.allocatedDiskMb,
          networkMode: server.networkMode,
          primaryPort: server.primaryPort,
          newStatus: "starting",
        }),
      });

      if (powerResult.mode === "acked") {
        return reply.send({
          success: true,
          accepted: true,
          acked: true,
          requestId: powerResult.requestId,
          message: "Start command accepted by agent; completion is asynchronous",
        });
      }

      // timeout or legacy send: command was delivered (or we can't tell for legacy),
      // completion remains async via server_state_update.
      return reply.status(202).send({
        success: true,
        accepted: true,
        async: true,
        timedOutWaitingForAck: powerResult.mode === "timeout",
        requestId: "requestId" in powerResult ? powerResult.requestId : undefined,
        message:
          powerResult.mode === "timeout"
            ? "Start command sent; agent ack timed out — completion is asynchronous"
            : "Start command sent to agent; completion is asynchronous",
      });
    }
  );

  // Stop server (sends stop command to agent)
  app.post(
    "/:serverId/stop",
    { schema: { summary: "Stop a server", description: "Stop a server.", tags: ["Power"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        include: {
          node: true,
          template: true,
        },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      if (!ensureNotSuspended(server, reply)) {
        return reply;
      }

      // Check permissions
      if (!(await ensurePowerAccess(request, reply, server, ["server.stop"]))) {
        return reply;
      }

      // Validate state transition
      const currentState = server.status as ServerState;
      if (!ServerStateMachine.canStop(currentState)) {
        return apiError(reply, 409, ErrorCodes.SERVER_STATE_TRANSITION_INVALID, `Cannot stop server in ${server.status} state. Server must be running or starting.`, { params: { status: server.status } });
      }

      // If the server is crashed, the process is already dead — just set it to stopped directly
      if (currentState === ServerState.CRASHED) {
        await prisma.server.update({
          where: { id: serverId },
          data: { status: "stopped" },
        });
        pushServerState(app, serverId, "stopped");
        await createAuditLog(userId, {
          action: "server.stop",
          resource: "server",
          resourceId: serverId,
          request,
          details: buildServerAuditDetails(server, {
            method: "mark_stopped",
            reason: "already_crashed",
            newStatus: "stopped",
          }),
        });
        return reply.send({ success: true, message: "Server marked as stopped" });
      }

      // Check if node is online
      if (!server.node.isOnline) {
        return apiError(reply, 503, ErrorCodes.NODE_OFFLINE, "Node is offline");
      }

      // Send stop command to agent via WebSocket
      const gateway = (app as any).wsGateway;
      if (!gateway) {
        return apiError(reply, 500, ErrorCodes.GATEWAY_NOT_AVAILABLE, "WebSocket gateway not available");
      }

      // Update server status BEFORE sending to agent to avoid race condition
      // where agent reports "stopped" before DB reflects "stopping"
      await prisma.server.update({
        where: { id: serverId },
        data: { status: "stopping" },
      });
      emitServerStatusEvent(app, serverId, "stopping", { action: "stop" });
      pushServerState(app, serverId, "stopping");

      const powerResult = await sendPowerCommand(
        gateway,
        server.nodeId,
        {
          type: "stop_server",
          serverId: server.id,
          serverUuid: server.uuid,
          template: patchTemplateForRuntime(server.template),
        },
        POWER_ACK_TIMEOUT.stop,
      );

      if (powerResult.mode === "failed") {
        // Revert status since agent didn't accept/complete the command
        await prisma.server.update({
          where: { id: serverId },
          data: { status: server.status },
        });
        pushServerState(app, serverId, server.status);
        return apiError(reply, powerFailureStatus(powerResult), ErrorCodes.AGENT_COMMAND_FAILED,
          powerResult.error.message || "Failed to send command to agent");
      }

      await createAuditLog(userId, {
        action: "server.stop",
        resource: "server",
        resourceId: serverId,
        request,
        details: buildServerAuditDetails(server, {
          powerResult: powerResult.mode,
          requestId: "requestId" in powerResult ? powerResult.requestId : undefined,
          force: false,
          newStatus: "stopping",
        }),
      });

      if (powerResult.mode === "acked") {
        return reply.send({
          success: true,
          acked: true,
          requestId: powerResult.requestId,
          message: "Stop command completed by agent",
        });
      }

      // Timeout: command was delivered; final state via server_state_update
      return reply.status(202).send({
        success: true,
        accepted: true,
        async: true,
        timedOutWaitingForAck: powerResult.mode === "timeout",
        requestId: "requestId" in powerResult ? powerResult.requestId : undefined,
        message:
          powerResult.mode === "timeout"
            ? "Stop command sent; agent ack timed out — completion is asynchronous"
            : "Stop command sent to agent; completion is asynchronous",
      });
    }
  );

  // Kill server (force stop command to agent)
  app.post(
    "/:serverId/kill",
    { schema: { summary: "Force-stop a server", description: "Force-stop a server.", tags: ["Power"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        include: {
          node: true,
          template: true,
        },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      if (!ensureNotSuspended(server, reply)) {
        return reply;
      }

      // Force-kill is its own capability (server.kill); legacy server.stop
      // grants stay valid via the hasGrant alias window.
      if (!(await ensurePowerAccess(request, reply, server, ["server.kill"]))) {
        return reply;
      }

      const currentState = server.status as ServerState;
      const canKill =
        ServerStateMachine.canStop(currentState) || currentState === ServerState.STOPPING;
      if (!canKill) {
        return apiError(reply, 409, ErrorCodes.SERVER_STATE_TRANSITION_INVALID, `Cannot kill server in ${server.status} state. Server must be running, starting, or stopping.`, { params: { status: server.status } });
      }

      // If the server is crashed, the process is already dead — just set it to stopped directly
      if (currentState === ServerState.CRASHED) {
        await prisma.server.update({
          where: { id: serverId },
          data: { status: "stopped" },
        });
        pushServerState(app, serverId, "stopped");
        await createAuditLog(userId, {
          action: "server.kill",
          resource: "server",
          resourceId: serverId,
          request,
          details: buildServerAuditDetails(server, {
            method: "mark_stopped",
            reason: "already_crashed",
            force: true,
            newStatus: "stopped",
          }),
        });
        return reply.send({ success: true, message: "Server marked as stopped" });
      }

      if (!server.node.isOnline) {
        return apiError(reply, 503, ErrorCodes.NODE_OFFLINE, "Node is offline");
      }

      const gateway = (app as any).wsGateway;
      if (!gateway) {
        return apiError(reply, 500, ErrorCodes.GATEWAY_NOT_AVAILABLE, "WebSocket gateway not available");
      }

      await prisma.server.update({
        where: { id: serverId },
        data: { status: "stopping" },
      });
      emitServerStatusEvent(app, serverId, "stopping", { action: "kill" });
      pushServerState(app, serverId, "stopping");

      const powerResult = await sendPowerCommand(
        gateway,
        server.nodeId,
        {
          type: "kill_server",
          serverId: server.id,
          serverUuid: server.uuid,
          template: patchTemplateForRuntime(server.template),
        },
        POWER_ACK_TIMEOUT.kill,
      );

      if (powerResult.mode === "failed") {
        await prisma.server.update({
          where: { id: serverId },
          data: { status: server.status },
        });
        pushServerState(app, serverId, server.status);
        return apiError(reply, powerFailureStatus(powerResult), ErrorCodes.AGENT_COMMAND_FAILED,
          powerResult.error.message || "Failed to send command to agent");
      }

      await createAuditLog(userId, {
        action: "server.kill",
        resource: "server",
        resourceId: serverId,
        request,
        details: buildServerAuditDetails(server, {
          powerResult: powerResult.mode,
          requestId: "requestId" in powerResult ? powerResult.requestId : undefined,
          force: true,
          newStatus: "stopping",
        }),
      });

      if (powerResult.mode === "acked") {
        return reply.send({
          success: true,
          acked: true,
          requestId: powerResult.requestId,
          message: "Kill command completed by agent",
        });
      }

      return reply.status(202).send({
        success: true,
        accepted: true,
        async: true,
        timedOutWaitingForAck: powerResult.mode === "timeout",
        requestId: "requestId" in powerResult ? powerResult.requestId : undefined,
        message:
          powerResult.mode === "timeout"
            ? "Kill command sent; agent ack timed out — completion is asynchronous"
            : "Kill command sent to agent; completion is asynchronous",
      });
    }
  );

  // Restart server (stop then start)
  app.post(
    "/:serverId/restart",
    { schema: { summary: "Restart the agent", description: "Restart the agent.", tags: ["Power"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;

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

      if (!ensureNotSuspended(server, reply)) {
        return reply;
      }

      // Check permissions - restart requires BOTH server.start AND server.stop
      if (!(await ensurePowerAccess(request, reply, server, ["server.start", "server.stop"], true))) {
        return reply;
      }

      // Validate state
      const currentState = server.status as ServerState;
      if (!ServerStateMachine.canRestart(currentState)) {
        return apiError(reply, 409, ErrorCodes.SERVER_STATE_TRANSITION_INVALID, `Cannot restart server in ${server.status} state`, { params: { status: server.status } });
      }

      // Check if node is online
      if (!server.node.isOnline) {
        return apiError(reply, 503, ErrorCodes.NODE_OFFLINE, "Node is offline");
      }

      const gateway = (app as any).wsGateway;
      if (!gateway) {
        return apiError(reply, 500, ErrorCodes.GATEWAY_NOT_AVAILABLE, "WebSocket gateway not available");
      }

      // If running, stop first (best-effort; restart path still proceeds)
      if (currentState === ServerState.RUNNING) {
        await prisma.server.update({
          where: { id: serverId },
          data: { status: "stopping" },
        });
        pushServerState(app, serverId, "stopping");
        // Dedicated stop is not waited here — restart_server on the agent
        // performs stop+wait+start. The restart request below carries the ack.
      }

      // Start after a delay (agent will handle the actual timing)
      const { message: restartMessage, hostNetworkIpError } = buildServerStartMessage({
        type: "restart_server",
        server,
        portBindings: parseStoredPortBindings(server.portBindings),
      });
      if (hostNetworkIpError) {
        return apiError(reply, 400, ErrorCodes.SERVER_NETWORK_IP_INVALID, hostNetworkIpError);
      }

      const powerResult = await sendPowerCommand(
        gateway,
        server.nodeId,
        restartMessage,
        POWER_ACK_TIMEOUT.restart,
      );

      if (powerResult.mode === "failed") {
        const agentMessage = powerResult.error.message || "";
        if (isCpuAffinityUnavailableAgentError(agentMessage)) {
          return apiError(
            reply,
            409,
            ErrorCodes.CPU_AFFINITY_UNAVAILABLE,
            `CPU pinning ${server.cpuAffinity ?? ""} is not available on node ${server.node.name ?? server.nodeId}: ${agentMessage}`,
            {
              params: {
                requested: server.cpuAffinity ?? "",
                // The agent names the live set; fall back to what the panel
                // last heard when the message shape changes.
                available:
                  /available:\s*([0-9,\-\s]+)/i.exec(agentMessage)?.[1]?.trim() ||
                  server.node.hostCpuSet ||
                  "unknown",
              },
            },
          );
        }
        if (isInvalidCpuAffinityAgentError(agentMessage)) {
          return apiError(
            reply,
            400,
            ErrorCodes.CPU_AFFINITY_INVALID,
            `The node rejected the stored CPU list: ${agentMessage}`,
            { params: { value: server.cpuAffinity ?? "" } },
          );
        }
        return apiError(reply, powerFailureStatus(powerResult), ErrorCodes.AGENT_COMMAND_FAILED,
          agentMessage || "Failed to send command to agent");
      }

      // Optimistic transitional state; final via server_state_update
      await prisma.server.update({
        where: { id: serverId },
        data: { status: "starting" },
      });
      emitServerStatusEvent(app, serverId, "starting", { action: "restart" });
      pushServerState(app, serverId, "starting");

      await createAuditLog(userId, {
        action: "server.restart",
        resource: "server",
        resourceId: serverId,
        request,
        details: buildServerAuditDetails(server, {
          powerResult: powerResult.mode,
          requestId: "requestId" in powerResult ? powerResult.requestId : undefined,
          wasRunning: currentState === ServerState.RUNNING,
          newStatus: "starting",
          allocatedMemoryMb: server.allocatedMemoryMb,
          allocatedCpuCores: server.allocatedCpuCores,
          primaryPort: server.primaryPort,
        }),
      });

      if (powerResult.mode === "acked") {
        return reply.send({
          success: true,
          accepted: true,
          acked: true,
          requestId: powerResult.requestId,
          message: "Restart command accepted by agent; completion is asynchronous",
        });
      }

      return reply.status(202).send({
        success: true,
        accepted: true,
        async: true,
        timedOutWaitingForAck: powerResult.mode === "timeout",
        requestId: "requestId" in powerResult ? powerResult.requestId : undefined,
        message:
          powerResult.mode === "timeout"
            ? "Restart command sent; agent ack timed out — completion is asynchronous"
            : "Restart command sent to agent; completion is asynchronous",
      });
    }
  );

  // List port allocations
  app.post(
    "/:serverId/suspend",
    { schema: { summary: "Suspend a server", description: "Suspend a server.", tags: ["Power"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;
      const { reason, stopServer } = request.body as { reason?: string; stopServer?: boolean };

      if (!(await ensureServerAccess(serverId, userId, 'server.suspend', reply, request.user))) {
        return reply;
      }

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        include: { node: true },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      if (server.suspendedAt) {
        return apiError(reply, 409, ErrorCodes.SERVER_ALREADY_SUSPENDED, "Server is already suspended");
      }

      // Reject suspend from transitional states — the in-flight operation
      // owns the status and completing it must not race with the suspension.
      const TRANSITIONAL_STATUSES = new Set<string>([
        ServerState.STARTING,
        ServerState.STOPPING,
        ServerState.INSTALLING,
        ServerState.CREATING_BACKUP,
        ServerState.RESTORING,
        ServerState.TRANSFERRING,
        ServerState.CLONING,
      ]);
      if (TRANSITIONAL_STATUSES.has(server.status)) {
        return apiError(reply, 409, ErrorCodes.SERVER_STATE_TRANSITION_INVALID, `Cannot suspend a server while it is ${server.status}`, { params: { status: server.status } });
      }

      // Determine whether to stop the server.
      // Default is true (always stop). Set stopServer=false to suspend without stopping.
      const shouldStop = stopServer !== false;

      // Update DB BEFORE sending stop command to avoid race condition
      const updated = await prisma.server.update({
        where: { id: serverId },
        data: {
          status: "suspended",
          suspendedAt: new Date(),
          suspendedByUserId: userId,
          suspensionReason: reason?.trim() || null,
        },
      });

      if (shouldStop && (server.status === "running" || server.status === "starting")) {
        const gateway = (app as any).wsGateway;
        if (!gateway) {
          return apiError(reply, 500, ErrorCodes.GATEWAY_NOT_AVAILABLE, "WebSocket gateway not available");
        }
        if (!server.node?.isOnline) {
          return apiError(reply, 503, ErrorCodes.NODE_OFFLINE, "Node is offline");
        }
        const stopQueued = await gateway.sendToAgent(server.nodeId, {
          type: "stop_server",
          serverId: server.id,
          serverUuid: server.uuid,
        });
        if (stopQueued === false) {
          // sendToAgent returned false: the stop was dropped (offline agent with
          // a full outbox, or backpressure shedding) — not queued for replay.
          // The outbox is gateway-internal, so we can only surface a warning.
          app.log.warn(
            { serverId: server.id, nodeId: server.nodeId },
            "Suspend requested a stop but the command could not be delivered to the agent (offline or backpressure) — the server may still be running on the node",
          );
        }
      }

      // Disable all scheduled tasks for this server to prevent failed executions
      const scheduler = (app as any).taskScheduler;
      const disabledTasks = await prisma.scheduledTask.updateMany({
        where: { serverId, enabled: true },
        data: { enabled: false },
      });
      if (disabledTasks.count > 0) {
        // Unschedule them in the in-memory scheduler
        const tasks = await prisma.scheduledTask.findMany({
          where: { serverId, enabled: false },
          select: { id: true },
        });
        for (const task of tasks) {
          if (scheduler) scheduler.unscheduleTask(task.id);
        }
        // One aggregate event — FE invalidates the whole tasks(serverId) key.
        const wsGatewayTaskToggle = (app as any).wsGateway;
        const taskToggleEvent = {
          type: 'task_updated',
          serverId,
          timestamp: new Date().toISOString(),
        };
        if (wsGatewayTaskToggle?.pushToGlobalSubscribers) {
          wsGatewayTaskToggle.pushToGlobalSubscribers('task_updated', taskToggleEvent);
        }
        if (wsGatewayTaskToggle?.routeToClients) {
          void wsGatewayTaskToggle.routeToClients(serverId, taskToggleEvent).catch(() => {});
        }
      }

      await createAuditLog(userId, {
        action: "server.suspend",
        resource: "server",
        resourceId: serverId,
        request,
        details: buildServerAuditDetails(server, {
          reason: updated.suspensionReason ?? undefined,
          stopServer: shouldStop,
          tasksDisabled: disabledTasks.count,
          newStatus: "suspended",
          previousStatus: server.status,
        }),
      });

      await prisma.serverLog.create({
        data: {
          serverId,
          stream: "system",
          data: `Server suspended${updated.suspensionReason ? `: ${updated.suspensionReason}` : ""}${disabledTasks.count > 0 ? ` (${disabledTasks.count} scheduled task(s) disabled)` : ""}`,
        },
      });

      // Fire webhook for server suspension
      const webhookService: any = (app as any).webhookService;
      if (webhookService) {
        webhookService.serverSuspended(serverId, server.name, updated.suspensionReason, userId).catch(() => {});
      }

      const wsGatewayServerSuspended = (app as any).wsGateway;
      if (wsGatewayServerSuspended?.pushToAdminSubscribers) {
        wsGatewayServerSuspended.pushToAdminSubscribers('server_suspended', {
          type: 'server_suspended',
          serverId,
          serverName: server.name,
          nodeId: server.nodeId,
          suspendedBy: userId,
          timestamp: new Date().toISOString(),
        });
      }
      if (wsGatewayServerSuspended?.pushToGlobalSubscribers) {
        wsGatewayServerSuspended.pushToGlobalSubscribers('server_suspended', {
          type: 'server_suspended',
          serverId,
          serverName: server.name,
          nodeId: server.nodeId,
          suspendedBy: userId,
          timestamp: new Date().toISOString(),
        });
      }
      if (wsGatewayServerSuspended?.routeToClients) {
        void wsGatewayServerSuspended
          .routeToClients(serverId, {
            type: 'server_suspended',
            serverId,
            serverName: server.name,
            nodeId: server.nodeId,
            suspendedBy: userId,
            timestamp: new Date().toISOString(),
          })
          .catch(() => {});
      }

      return reply.send({ success: true, data: updated });
    }
  );

  // Unsuspend server
  app.post(
    "/:serverId/unsuspend",
    { schema: { summary: "Unsuspend a server", description: "Unsuspend a server.", tags: ["Power"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;

      if (!(await ensureServerAccess(serverId, userId, 'server.suspend', reply, request.user, { allowSuspended: true }))) {
        return reply;
      }

      const server = await prisma.server.findUnique({
        where: { id: serverId },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      if (!server.suspendedAt) {
        return apiError(reply, 409, ErrorCodes.SERVER_NOT_SUSPENDED, "Server is not suspended");
      }

      const updated = await prisma.server.update({
        where: { id: serverId },
        data: {
          status: "stopped",
          suspendedAt: null,
          suspendedByUserId: null,
          suspensionReason: null,
        },
      });

      // Re-enable all scheduled tasks that were disabled during suspension
      const scheduler = (app as any).taskScheduler;
      const reEnabledTasks = await prisma.scheduledTask.updateMany({
        where: { serverId, enabled: false },
        data: { enabled: true },
      });
      if (reEnabledTasks.count > 0) {
        const tasks = await prisma.scheduledTask.findMany({
          where: { serverId, enabled: true },
        });
        for (const task of tasks) {
          if (scheduler) scheduler.scheduleTask(task);
        }
        // One aggregate event — FE invalidates the whole tasks(serverId) key.
        const wsGatewayTaskToggle = (app as any).wsGateway;
        const taskToggleEvent = {
          type: 'task_updated',
          serverId,
          timestamp: new Date().toISOString(),
        };
        if (wsGatewayTaskToggle?.pushToGlobalSubscribers) {
          wsGatewayTaskToggle.pushToGlobalSubscribers('task_updated', taskToggleEvent);
        }
        if (wsGatewayTaskToggle?.routeToClients) {
          void wsGatewayTaskToggle.routeToClients(serverId, taskToggleEvent).catch(() => {});
        }
      }

      await createAuditLog(userId, {
        action: "server.unsuspend",
        resource: "server",
        resourceId: serverId,
        request,
        details: buildServerAuditDetails(server, {
          tasksReEnabled: reEnabledTasks.count,
          previousSuspensionReason: server.suspensionReason ?? undefined,
          newStatus: "stopped",
        }),
      });

      await prisma.serverLog.create({
        data: {
          serverId,
          stream: "system",
          data: `Server unsuspended${reEnabledTasks.count > 0 ? ` (${reEnabledTasks.count} scheduled task(s) re-enabled)` : ""}`,
        },
      });

      // Fire webhook for server unsuspension
      const webhookService: any = (app as any).webhookService;
      if (webhookService) {
        webhookService.serverUnsuspended(serverId, server.name, userId).catch(() => {});
      }

      const wsGatewayServerUnsuspended = (app as any).wsGateway;
      if (wsGatewayServerUnsuspended?.pushToAdminSubscribers) {
        wsGatewayServerUnsuspended.pushToAdminSubscribers('server_unsuspended', {
          type: 'server_unsuspended',
          serverId,
          serverName: server.name,
          nodeId: server.nodeId,
          unsuspendedBy: userId,
          timestamp: new Date().toISOString(),
        });
      }
      if (wsGatewayServerUnsuspended?.pushToGlobalSubscribers) {
        wsGatewayServerUnsuspended.pushToGlobalSubscribers('server_unsuspended', {
          type: 'server_unsuspended',
          serverId,
          serverName: server.name,
          nodeId: server.nodeId,
          unsuspendedBy: userId,
          timestamp: new Date().toISOString(),
        });
      }
      if (wsGatewayServerUnsuspended?.routeToClients) {
        void wsGatewayServerUnsuspended
          .routeToClients(serverId, {
            type: 'server_unsuspended',
            serverId,
            serverName: server.name,
            nodeId: server.nodeId,
            unsuspendedBy: userId,
            timestamp: new Date().toISOString(),
          })
          .catch(() => {});
      }

      return reply.send({ success: true, data: updated });
    }
  );

}
