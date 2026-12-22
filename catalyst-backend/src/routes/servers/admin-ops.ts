import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { prisma } from "../../db.js";
import { createAuditLog, buildServerAuditDetails } from "../../middleware/audit.js";
import { allocateIpForServer, decryptBackupConfig, encryptBackupConfig, ensureServerAccess, ensureServerAction, redactBackupConfig, releaseIpForServer, revokeSftpTokensForUser, ServerState, shouldUseIpam } from './_helpers.js';
import { canCreateServerOn, canServer, nodeAllows, serverAllows } from '../../lib/rbac/check.js';
import { flatPrincipalPermission, hasLegacyWriteAdminSet } from '../../lib/rbac/principal.js';
import { resolveRequestPrincipal } from '../../lib/rbac/request.js';
import { emitServerOperationProgress } from "../../lib/server-operation-progress.js";
import { captureSystemError } from "../../services/error-logger.js";
import { streamServerData } from "../../services/server-file-stream.js";
import { publishCacheInvalidate } from "../../lib/event-bus.js";
import { requestedCgroupMemoryMb, SERVER_CGROUP_MEMORY_SELECT, sumCgroupMemoryMb } from "../../utils/java-memory.js";
import { apiError } from "../../lib/http-error.js";
import { isCpuSubset } from "../../lib/cpu-affinity.js";
import { parseSshHostKeyFingerprint } from "../../lib/ssh-host-key.js";
import { ErrorCodes } from "../../shared-types.js";
import { DEFAULT_SERVER_DATA_DIR, normalizeBackupLocalDirInput, validateBackupLocalDir } from "../../lib/backup-local-dir.js";

export async function serverAdminopsRoutes(app: FastifyInstance) {
  /**
   * Broadcast server_updated on admin + global SSE and on the server's own
   * stream. Per-server viewers previously never heard these lifecycle
   * changes — they were pushed only to the admin/global scopes.
   */
  const emitServerUpdated = (gateway: any, serverId: string, updatedBy: string, change: string) => {
    try {
      const event = {
        type: 'server_updated',
        serverId,
        updatedBy,
        change,
        timestamp: new Date().toISOString(),
      };
      if (gateway?.pushToAdminSubscribers) gateway.pushToAdminSubscribers('server_updated', event);
      if (gateway?.pushToGlobalSubscribers) gateway.pushToGlobalSubscribers('server_updated', event);
      if (gateway?.routeToClients) void gateway.routeToClients(serverId, event).catch(() => {});
    } catch { /* WS push is best-effort */ }
  };

  /**
   * Archive/restore gate, evaluated target-aware on the concrete server.
   * server.archive is server-scoped and excluded from the owner implicit set,
   * so owners need an explicit grant; legacy server.suspend grants reach it
   * through the adapter's additive expansion, and admin.read never satisfies
   * it (server.archive is not a read permission). The compiled principal
   * intersects the API-key ceiling.
   */
  const ensureArchivePermission = async (
    request: FastifyRequest,
    reply: FastifyReply,
    server: { id: string; nodeId: string; ownerId: string },
  ) => ensureServerAction(server, request.user.userId, ['server.archive'], reply, request.user, {
    allowSuspended: true,
    deniedMessage: 'Admin access required',
  });

  app.patch(
    "/:id/restart-policy",
    { schema: { summary: "Manage restart policy", description: "Manage restart policy.", tags: ["Admin Ops"], params: { type: "object", required: ['id'], properties: { id: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = request.params as { id: string };
      const { restartPolicy, maxCrashCount } = request.body as {
        restartPolicy?: string;
        maxCrashCount?: number;
      };

      // Validate restart policy
      const validPolicies = ["always", "on-failure", "never"];
      if (restartPolicy && !validPolicies.includes(restartPolicy)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, `Invalid restart policy. Must be one of: ${validPolicies.join(", ")}`, { params: { options: validPolicies.join(", ") } });
      }

      // Validate max crash count
      if (maxCrashCount !== undefined && (maxCrashCount < 0 || maxCrashCount > 100)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "maxCrashCount must be between 0 and 100");
      }

      const server = await prisma.server.findUnique({
        where: { id },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      const canUpdate = await ensureServerAccess(
        id,
        request.user.userId,
        "server.update",
        reply,
        request.user,
      );
      if (!canUpdate) return reply;

      // Update server
      const updated = await prisma.server.update({
        where: { id },
        data: {
          restartPolicy: restartPolicy || server.restartPolicy,
          maxCrashCount: maxCrashCount ?? server.maxCrashCount,
        },
      });

      const wsGateway = app.wsGateway;
      emitServerUpdated(wsGateway, id, request.user.userId, 'restart_policy_updated');

      return reply.send({
        success: true,
        restartPolicy: updated.restartPolicy,
        maxCrashCount: updated.maxCrashCount,
      });
    }
  );

  // Reset crash count
  app.post(
    "/:id/reset-crash-count",
    { schema: { summary: "Reset the crash count", description: "Reset the crash count.", tags: ["Admin Ops"], params: { type: "object", required: ['id'], properties: { id: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = request.params as { id: string };

      const server = await prisma.server.findUnique({
        where: { id },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      const canUpdate = await ensureServerAccess(
        id,
        request.user.userId,
        "server.update",
        reply,
        request.user,
      );
      if (!canUpdate) return reply;

      await prisma.server.update({
        where: { id },
        data: {
          crashCount: 0,
          lastCrashAt: null,
        },
      });

      const wsGateway = app.wsGateway;
      emitServerUpdated(wsGateway, id, request.user.userId, 'crash_count_reset');

      return reply.send({ success: true, message: "Crash count reset" });
    }
  );

  // Update backup settings
  app.patch(
    "/:id/backup-settings",
    { schema: { summary: "Manage backup settings", description: "Manage backup settings.", tags: ["Admin Ops"], params: { type: "object", required: ['id'], properties: { id: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { requiredPermission: "backup.create" } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = request.params as { id: string };
      const {
        storageMode,
        retentionCount,
        retentionDays,
        backupAllocationMb,
        backupLocalDir,
        s3Config,
        sftpConfig,
      } = request.body as {
        storageMode?: string;
        retentionCount?: number;
        retentionDays?: number;
        backupAllocationMb?: number;
        backupLocalDir?: string | null;
        s3Config?: {
          bucket?: string | null;
          region?: string | null;
          endpoint?: string | null;
          accessKeyId?: string | null;
          secretAccessKey?: string | null;
          pathStyle?: boolean | null;
        } | null;
        sftpConfig?: {
          host?: string | null;
          port?: number | null;
          username?: string | null;
          password?: string | null;
          privateKey?: string | null;
          privateKeyPassphrase?: string | null;
          basePath?: string | null;
          hostKeyFingerprint?: string | null;
        } | null;
      };

      const validModes = ["local", "s3", "sftp", "stream"];
      if (storageMode && !validModes.includes(storageMode)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, `Invalid storage mode. Must be one of: ${validModes.join(", ")}`, { params: { options: validModes.join(", ") } });
      }

      if (
        retentionCount !== undefined &&
        (!Number.isFinite(retentionCount) || retentionCount < 0 || retentionCount > 1000)
      ) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "retentionCount must be between 0 and 1000");
      }

      if (
        retentionDays !== undefined &&
        (!Number.isFinite(retentionDays) || retentionDays < 0 || retentionDays > 3650)
      ) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "retentionDays must be between 0 and 3650");
      }

      if (
        backupAllocationMb !== undefined &&
        (!Number.isFinite(backupAllocationMb) || backupAllocationMb < 0 || backupAllocationMb > 1048576)
      ) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "backupAllocationMb must be between 0 and 1048576");
      }

      const server = await prisma.server.findUnique({
        where: { id },
        omit: { backupS3Config: false, backupSftpConfig: false },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      // SECURITY: backup settings include storage destination and S3/SFTP
      // credentials — a subuser holding only server.start could previously
      // redirect every future backup to an attacker-controlled endpoint
      // (full server exfiltration). Backup-management permission is required;
      // credential changes additionally demand the admin/node-manage path.
      const canUpdate = await ensureServerAccess(
        id,
        request.user.userId,
        "backup.create",
        reply,
        request.user,
      );
      if (!canUpdate) return reply;

      // SECURITY: the backup space allocation is a server resource, gated by
      // server.resources in PUT /servers/:id. Without the same check here a
      // subuser holding only backup.create could raise their own quota to the
      // 1 TB ceiling and fill the node's disk (issue #318).
      if (
        backupAllocationMb !== undefined &&
        backupAllocationMb !== server.backupAllocationMb
      ) {
        const canChangeAllocation = await ensureServerAccess(
          id,
          request.user.userId,
          "server.resources",
          reply,
          request.user,
        );
        if (!canChangeAllocation) return reply;
      }

      // The per-server backup directory override is validated against the
      // node's serverDataDir. Absent leaves the stored value untouched;
      // null/"" clears it; a string is normalized and validated.
      const normalizedBackupLocalDir = normalizeBackupLocalDirInput(backupLocalDir);
      const backupLocalDirProvided = normalizedBackupLocalDir !== undefined;
      let resolvedBackupLocalDir: string | null = server.backupLocalDir ?? null;
      if (typeof normalizedBackupLocalDir === "string") {
        const node = await prisma.node.findUnique({
          where: { id: server.nodeId },
          select: { serverDataDir: true },
        });
        const validated = validateBackupLocalDir(
          normalizedBackupLocalDir,
          node?.serverDataDir || DEFAULT_SERVER_DATA_DIR,
        );
        if (!validated.ok) {
          return apiError(reply, 400, ErrorCodes.BACKUP_LOCAL_DIR_INVALID, "Invalid backup directory", {
            params: { reason: validated.reason },
            details: [{ field: "backupLocalDir", code: "BACKUP_LOCAL_DIR_INVALID" }],
          });
        }
        resolvedBackupLocalDir = validated.value;
      } else if (normalizedBackupLocalDir === null) {
        resolvedBackupLocalDir = null;
      }

      // The panel shows masked secrets ("********") and sends them back on the
      // next save. Treat the mask as "keep the stored value": storing it would
      // replace the real S3/SFTP credentials, and sending it unchanged must not
      // count as a credential change (that 403'd retention-only saves).
      const SECRET_FIELDS = [
        "secretAccessKey",
        "password",
        "privateKey",
        "privateKeyPassphrase",
      ] as const;
      const REDACTION_MASK = "********";
      const withoutMaskedSecrets = (
        config: Record<string, any> | null | undefined,
      ): Record<string, any> | null | undefined => {
        if (!config) return config;
        const out: Record<string, any> = { ...config };
        for (const field of SECRET_FIELDS) {
          if (out[field] === REDACTION_MASK) delete out[field];
        }
        return out;
      };
      const existingS3Config =
        decryptBackupConfig(server.backupS3Config as any) ?? null;
      const existingSftpConfig =
        decryptBackupConfig(server.backupSftpConfig as any) ?? null;

      // A host-key pin is mandatory for SFTP backups: ssh2 auto-accepts any
      // host key when hostVerifier is not configured. Reject malformed pins
      // and configs that would be unusable instead of silently falling back
      // to trust-on-first-use.
      if (
        sftpConfig &&
        sftpConfig.hostKeyFingerprint !== undefined &&
        sftpConfig.hostKeyFingerprint !== null &&
        sftpConfig.hostKeyFingerprint !== ""
      ) {
        const parsed = parseSshHostKeyFingerprint(sftpConfig.hostKeyFingerprint);
        if (!parsed) {
          return apiError(
            reply,
            400,
            ErrorCodes.VALIDATION_ERROR,
            "SFTP host key fingerprint must use the SHA256:<base64> format",
          );
        }
        // Keep the operator's representation; resolveSftpConfig canonicalizes
        // internally before comparing.
      }
      const effectiveStorageMode = storageMode ?? server.backupStorageMode;
      if (sftpConfig && effectiveStorageMode === "sftp") {
        const candidate: Record<string, any> = {
          ...(existingSftpConfig ?? {}),
          ...(withoutMaskedSecrets(sftpConfig) ?? {}),
        };
        if (!parseSshHostKeyFingerprint(candidate.hostKeyFingerprint)) {
          return apiError(
            reply,
            400,
            ErrorCodes.VALIDATION_ERROR,
            "SFTP host key fingerprint is required (SHA256:<base64>)",
          );
        }
      }
      const hasNewSecret = (config: Record<string, any> | null | undefined) =>
        !!config &&
        SECRET_FIELDS.some(
          (field) =>
            typeof config[field] === "string" &&
            config[field].length > 0 &&
            config[field] !== REDACTION_MASK,
        );
      const differsFromExisting = (
        config: Record<string, any> | null | undefined,
        existing: Record<string, any> | null,
      ) => {
        if (!config) return false;
        const stripped = withoutMaskedSecrets(config) ?? {};
        return Object.entries(stripped).some(([key, value]) => {
          if ((SECRET_FIELDS as readonly string[]).includes(key)) return false;
          return String(value ?? "") !== String(existing?.[key] ?? "");
        });
      };

      const credentialChange =
        (storageMode !== undefined && storageMode !== server.backupStorageMode) ||
        differsFromExisting(s3Config, existingS3Config) ||
        differsFromExisting(sftpConfig, existingSftpConfig) ||
        hasNewSecret(s3Config) ||
        hasNewSecret(sftpConfig) ||
        // Redirecting where local backups are written is a storage destination
        // change, so it rides the same admin/node-manage privilege gate.
        (backupLocalDirProvided && resolvedBackupLocalDir !== (server.backupLocalDir ?? null));
      if (credentialChange) {
        const credServer = await prisma.server.findUnique({
          where: { id },
          select: { ownerId: true, nodeId: true },
        });
        if (!credServer) {
          return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
        }
        const principal = await resolveRequestPrincipal(request);
        const target = { id, nodeId: credServer.nodeId, ownerId: credServer.ownerId };
        const userNodeManage = nodeAllows(principal.user, "node.update", credServer.nodeId) &&
          serverAllows(principal.user, "backup.create", target);
        const userAllowed = principal.user.userId === credServer.ownerId ||
          hasLegacyWriteAdminSet(principal.user) || userNodeManage;
        let keyAllowed = true;
        if (principal.key !== null && !principal.key.allPermissions) {
          const keyBackup = serverAllows(principal.key.compiled, "backup.create", target);
          const keyNodeManage = nodeAllows(principal.key.compiled, "node.update", credServer.nodeId);
          keyAllowed = keyBackup && (!userNodeManage || keyNodeManage);
        }
        if (!userAllowed || !keyAllowed) {
          return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Storage/credential changes require admin or node-manage access");
        }
      }

      // Merge over the stored values so a masked (unchanged) secret survives
      // the round-trip instead of being replaced by the mask itself.
      const mergedS3Config = s3Config
        ? { ...(existingS3Config ?? {}), ...(withoutMaskedSecrets(s3Config) ?? {}) }
        : undefined;
      const mergedSftpConfig = sftpConfig
        ? { ...(existingSftpConfig ?? {}), ...(withoutMaskedSecrets(sftpConfig) ?? {}) }
        : undefined;
      const encryptedS3Config = mergedS3Config
        ? encryptBackupConfig(mergedS3Config)
        : undefined;
      const encryptedSftpConfig = mergedSftpConfig
        ? encryptBackupConfig(mergedSftpConfig)
        : undefined;
      const updated = await prisma.server.update({
        where: { id },
        omit: { backupS3Config: false, backupSftpConfig: false },
        data: {
          backupStorageMode: storageMode || server.backupStorageMode,
          backupRetentionCount:
            retentionCount !== undefined ? retentionCount : server.backupRetentionCount,
          backupRetentionDays:
            retentionDays !== undefined ? retentionDays : server.backupRetentionDays,
          backupAllocationMb:
            backupAllocationMb !== undefined ? backupAllocationMb : server.backupAllocationMb,
          backupS3Config: (encryptedS3Config ?? server.backupS3Config) as any,
          backupSftpConfig: (encryptedSftpConfig ?? server.backupSftpConfig) as any,
          backupLocalDir: resolvedBackupLocalDir,
        },
      });

      const wsGateway = app.wsGateway;
      emitServerUpdated(wsGateway, id, request.user.userId, 'backup_settings_updated');

      return reply.send({
        success: true,
        backupStorageMode: updated.backupStorageMode,
        backupRetentionCount: updated.backupRetentionCount,
        backupRetentionDays: updated.backupRetentionDays,
        backupS3Config: redactBackupConfig(decryptBackupConfig(updated.backupS3Config as any)),
        backupSftpConfig: redactBackupConfig(decryptBackupConfig(updated.backupSftpConfig as any)),
        backupLocalDir: updated.backupLocalDir ?? null,
      });
    }
  );

  // Transfer server to another node
  app.post(
    "/:id/transfer",
    { schema: { summary: "Transfer a server to another node", description: "Transfer a server to another node.", tags: ["Admin Ops"], params: { type: "object", required: ['id'], properties: { id: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = request.params as { id: string };
      const { targetNodeId } = request.body as {
        targetNodeId: string;
      };

      if (!targetNodeId) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "targetNodeId is required");
      }

      // Get server with current node
      const server = await prisma.server.findUnique({
        where: { id },
        include: { node: true, template: true },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      if (!(await ensureServerAction(server, request.user.userId, ['server.migrate'], reply, request.user, {
        deniedMessage: 'You do not have permission to transfer this server',
      }))) {
        return reply;
      }

      // Check if already on target node
      if (server.nodeId === targetNodeId) {
        return apiError(reply, 400, ErrorCodes.SERVER_ALREADY_ON_NODE, "Server is already on the target node");
      }

      // Get target node
      const targetNode = await prisma.node.findUnique({
        where: { id: targetNodeId },
      });

      if (!targetNode) {
        return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Target node not found");
      }

      // Migration creates the server on the target node. Source server.migrate
      // alone is insufficient; panel server.create OR node.create_servers on
      // this target is required, intersected with the API-key ceiling.
      const principal = await resolveRequestPrincipal(request);
      if (!canCreateServerOn(principal, targetNodeId)) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Server creation access required on the target node');
      }

      // Check if target node is online
      if (!targetNode.isOnline) {
        return apiError(reply, 400, ErrorCodes.NODE_OFFLINE, "Target node is offline");
      }

      // CPU pinning is host CPU numbering, not a portable server property, so a
      // pin cannot follow the server to another node. Refuse with an actionable
      // error instead of silently dropping the operator's pin: this route has no
      // warnings channel, and the fix is one edit (clear the pin, transfer, then
      // re-pin on the new node).
      if (server.cpuAffinity && !isCpuSubset(server.cpuAffinity, targetNode.hostCpuSet)) {
        return apiError(
          reply,
          400,
          ErrorCodes.CPU_AFFINITY_UNAVAILABLE,
          `This server is pinned to CPUs ${server.cpuAffinity}, which the target node does not have (available: ${targetNode.hostCpuSet ?? "unknown"}). Clear the CPU pinning before transferring.`,
          {
            params: {
              requested: server.cpuAffinity,
              available: targetNode.hostCpuSet ?? "unknown",
            },
          },
        );
      }

      const serversOnTarget = await prisma.server.findMany({
        where: { nodeId: targetNodeId },
        select: {
          allocatedCpuCores: true,
          ...SERVER_CGROUP_MEMORY_SELECT,
        },
      });

      const usedMemory = sumCgroupMemoryMb(serversOnTarget);
      const usedCpu = serversOnTarget.reduce(
        (sum, s) => sum + s.allocatedCpuCores,
        0
      );
      const requiredMemory = requestedCgroupMemoryMb(server.allocatedMemoryMb, {
        startup: server.startupCommand || server.template?.startup,
        image: server.template?.image,
        environment: server.environment,
        templateFeatures: server.template?.features as any,
      });

      const effectiveMaxMemory = targetNode.memoryOverallocatePercent === -1 ? Infinity : Math.floor(targetNode.maxMemoryMb * (1 + targetNode.memoryOverallocatePercent / 100));
      const effectiveMaxCpu = targetNode.cpuOverallocatePercent === -1 ? Infinity : targetNode.maxCpuCores * (1 + targetNode.cpuOverallocatePercent / 100);

      if (
        usedMemory + requiredMemory > effectiveMaxMemory ||
        usedCpu + server.allocatedCpuCores > effectiveMaxCpu
      ) {
        return reply.status(400).send({
          error: "Target node does not have enough resources",
          code: ErrorCodes.INSUFFICIENT_RESOURCES,
          available: {
            memory: effectiveMaxMemory === Infinity ? "unlimited" : effectiveMaxMemory - usedMemory,
            cpu: effectiveMaxCpu === Infinity ? "unlimited" : effectiveMaxCpu - usedCpu,
          },
          required: {
            memory: requiredMemory,
            cpu: server.allocatedCpuCores,
          },
        });
      }

      // Server must be stopped to transfer. Claim TRANSFERRING atomically so
      // concurrent transfers (or transfer vs power/delete) cannot both proceed.
      if (server.status !== "stopped") {
        return reply.status(400).send({
          error: "Server must be stopped before transfer",
          code: ErrorCodes.SERVER_NOT_STOPPED,
          params: { status: server.status },
        });
      }
      const claimed = await prisma.server.updateMany({
        where: { id, status: "stopped" },
        data: { status: ServerState.TRANSFERRING },
      });
      if (claimed.count === 0) {
        const fresh = await prisma.server.findUnique({ where: { id }, select: { status: true } });
        return reply.status(409).send({
          error: "Server state changed before transfer could start",
          code: ErrorCodes.SERVER_TRANSFER_STATE_CHANGED,
          currentStatus: fresh?.status ?? "unknown",
        });
      }

      // Create a log entry
      await prisma.serverLog.create({
        data: {
          serverId: id,
          stream: "system",
          data: `Transfer initiated from node ${server.node.name} to ${targetNode.name}`,
        },
      });


      emitServerOperationProgress((app as any).wsGateway, {
        serverId: id,
        operation: "transfer",
        stage: "Transfer started",
        progress: 5,
        state: ServerState.TRANSFERRING,
      });

      // Get WebSocket gateway
      const wsGateway = (app as any).wsGateway;

      try {
        // Step 1: Create backup on source node
        await prisma.serverLog.create({
          data: {
            serverId: id,
            stream: "system",
            data: `Creating backup on source node...`,
          },
        });


        emitServerOperationProgress((app as any).wsGateway, {
          serverId: id,
          operation: "transfer",
          stage: "Creating backup on source",
          progress: 20,
          state: ServerState.TRANSFERRING,
        });

        const backupName = `transfer-${Date.now()}`;

        await prisma.backup.create({
          data: {
            serverId: server.id,
            name: backupName,
            path: `stream://${server.uuid}/${backupName}`,
            storageMode: "stream",
            sizeMb: 0,
            status: "completed",
          },
        });

        // Steps 2-4: stream the data directory to the target node through the
        // shared service (identical path to a cross-node full clone).
        await prisma.serverLog.create({
          data: {
            serverId: id,
            stream: "system",
            data: `Restoring on target node ${targetNode.name}...`,
          },
        });

        await streamServerData({
          gateway: wsGateway,
          sourceNodeId: server.nodeId,
          targetNodeId,
          sourceUuid: server.uuid,
          targetUuid: server.uuid,
          serverId: id,
          targetServerDataDir: targetNode.serverDataDir || "/var/lib/catalyst/servers",
          onStage: (stage, progress) => {
            emitServerOperationProgress((app as any).wsGateway, {
              serverId: id,
              operation: "transfer",
              stage,
              progress,
              state: ServerState.TRANSFERRING,
            });
          },
        });

        emitServerOperationProgress((app as any).wsGateway, {
          serverId: id,
          operation: "transfer",
          stage: "Finalizing transfer",
          progress: 90,
          state: ServerState.TRANSFERRING,
        });

        await prisma.serverLog.create({
          data: {
            serverId: id,
            stream: "system",
            data: `Transfer complete`,
          },
        });

        // Step 5: Update server's nodeId and reassign IP if using IPAM
        await prisma.$transaction(async (tx) => {
          let nextEnvironment = server.environment as Record<string, string>;
          let nextPrimaryIp: string | null = server.primaryIp;

          if (shouldUseIpam(server.networkMode)) {
            await releaseIpForServer(tx, id);
            const allocatedIp = await allocateIpForServer(tx, {
              nodeId: targetNodeId,
              networkName: server.networkMode,
              serverId: id,
            });

            if (!allocatedIp) {
              throw new Error("No IP pool configured for target node network");
            }

            nextPrimaryIp = allocatedIp;
            nextEnvironment = {
              ...(server.environment as Record<string, string>),
              CATALYST_NETWORK_IP: allocatedIp,
            };
          }

          await tx.server.update({
            where: { id },
            data: {
              nodeId: targetNodeId,
              primaryIp: nextPrimaryIp,
              environment: nextEnvironment,
              status: "stopped",
              containerId: null, // Will be regenerated on new node
              containerName: null,
            },
          });
        }, { maxWait: 10_000, timeout: 60_000 });

        await prisma.serverLog.create({
          data: {
            serverId: id,
            stream: "system",
            data: `Transfer complete! Server is now on ${targetNode.name}`,
          },
        });

        emitServerOperationProgress((app as any).wsGateway, {
          serverId: id,
          operation: "transfer",
          stage: "Transfer finished",
          progress: 100,
          state: "stopped",
        });

        reply.send({
          success: true,
          message: "Server transferred successfully",
          server: {
            id: server.id,
            name: server.name,
            previousNode: server.node.name,
            currentNode: targetNode.name,
          },
        });

        // Broadcast server_updated event (node transfer) — admin was the only
        // scope before; owners need it on the global + per-server streams.
        const wsGatewayTransfer = (app as any).wsGateway;
        emitServerUpdated(wsGatewayTransfer, id, request.user.userId, 'node_transferred');
        return reply;
      } catch (error: any) {
        // Rollback on error
        await prisma.server.update({
          where: { id },
          data: { status: "stopped" },
        });

        await prisma.serverLog.create({
          data: {
            serverId: id,
            stream: "system",
            data: `Transfer failed: ${error.message}`,
          },
        });

        return reply.status(500).send({
          error: "Transfer failed",
          code: ErrorCodes.SERVER_TRANSFER_FAILED,
          message: error.message,
        });
      }
    }
  );

  // Search users eligible as transfer-ownership targets (owner or admin.write)
  app.get(
    "/:serverId/transfer-candidates",
    { schema: { summary: "List transfer candidates", description: "List transfer candidates.", tags: ["Admin Ops"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { rateLimit: { max: 20, timeWindow: "1 minute" }, requiredPermission: null, keyScopeExemptReason: "owner-or-read-admin gate with 404 masquerade on the request principal" } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const { search, limit } = request.query as { search?: string; limit?: string | number };

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        select: { id: true, ownerId: true, nodeId: true },
      });
      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Not found");
      }

      // Read endpoint: owner or read-capable admin, evaluated on the compiled
      // principal (admin.read plus admin.write/* via the legacy read-admin
      // set, intersected with the API-key ceiling). Non-admins get the 404
      // masquerade to avoid server enumeration.
      const principal = await resolveRequestPrincipal(request);
      const isAdmin = flatPrincipalPermission(principal, "admin.read");
      const isOwner = principal.user.ownerImplicit && principal.user.userId === server.ownerId;
      // Owner identity and the admin tier are both necessary role checks, but
      // neither may bypass the API-key ceiling on this concrete server.
      if ((!isOwner && !isAdmin) || !canServer(principal, 'server.read', server)) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Not found");
      }

      const searchQuery = typeof search === "string" ? search.trim() : "";
      if (searchQuery.length < 3) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Invalid request");
      }
      const take = Math.min(Math.max(Number(limit) || 10, 1), 10);

      const users = await prisma.user.findMany({
        where: {
          id: { not: server.ownerId },
          banned: false,
          OR: [
            { username: { contains: searchQuery, mode: "insensitive" as const } },
            { name: { contains: searchQuery, mode: "insensitive" as const } },
          ],
        },
        select: {
          id: true,
          username: true,
          name: true,
          ...(isAdmin ? { email: true } : {}),
        },
        orderBy: { username: "asc" },
        take,
      });

      return reply.send({ success: true, data: users });
    }
  );

  // Transfer ownership
  app.post(
    "/:serverId/transfer-ownership",
    { schema: { summary: "Transfer server ownership", description: "Transfer server ownership.", tags: ["Admin Ops"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;
      const { newOwnerId } = request.body as { newOwnerId?: string };

      if (!newOwnerId) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "newOwnerId is required");
      }

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        select: { id: true, name: true, ownerId: true, nodeId: true },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      if (!(await ensureServerAction(server, userId, ['server.transfer'], reply, request.user, {
        allowSuspended: true,
        deniedMessage: 'Only the server owner, a server.transfer holder, or an admin can transfer ownership',
      }))) {
        return reply;
      }

      if (newOwnerId === server.ownerId) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Cannot transfer ownership to the current owner");
      }

      // Validate target user exists
      const targetUser = await prisma.user.findUnique({ where: { id: newOwnerId } });
      if (!targetUser) {
        return apiError(reply, 404, ErrorCodes.USER_NOT_FOUND, "Target user not found");
      }

      // Transfer ownership. The conditional update prevents two concurrent
      // transfers from both committing and leaving the losing recipient with
      // an owner row.
      const updated = await prisma.$transaction(async (tx) => {
        const claimed = await tx.server.updateMany({
          where: { id: serverId, ownerId: server.ownerId },
          data: { ownerId: newOwnerId },
        });
        if (claimed.count !== 1) return null;
        // Ownership is being transferred, so the previous owner's row must not
        // survive as a full-access share. A deliberate new share can be added
        // afterward through the normal share editor.
        await tx.serverAccess.deleteMany({
          where: { serverId, userId: server.ownerId },
        });
        return tx.server.findUnique({ where: { id: serverId } });
      }, { maxWait: 10_000, timeout: 60_000 });

      if (!updated) {
        return apiError(reply, 409, ErrorCodes.CONFLICT, "Server ownership changed; retry the transfer");
      }

      // End any live file sessions belonging to the previous owner as well as
      // removing the database grant above. The transfer is already committed;
      // a revocation outage must not turn it into a misleading 500. Heartbeat
      // revalidation still fails closed if this best-effort cleanup fails.
      try {
        await revokeSftpTokensForUser(server.ownerId, serverId);
      } catch (error) {
        await captureSystemError({
          level: 'error',
          component: 'ServerOwnershipTransfer',
          message: 'Failed to revoke previous owner SFTP tokens after transfer',
          stack: error instanceof Error ? error.stack : undefined,
          metadata: { serverId, previousOwnerId: server.ownerId, newOwnerId },
        }).catch(() => {});
      }

      await createAuditLog(userId, {
        action: "server.transfer_ownership",
        resource: "server",
        resourceId: serverId,
        request,
        details: buildServerAuditDetails(server, {
          previousOwnerId: server.ownerId,
          newOwnerId,
          newOwnerUsername: targetUser.username ?? undefined,
          newOwnerEmail: targetUser.email ?? undefined,
          serverName: server.name,
        }),
      });

      await prisma.serverLog.create({
        data: {
          serverId,
          stream: "system",
          data: `Ownership transferred to ${targetUser.username || targetUser.email}`,
        },
      });

      // Broadcast server_updated event (ownership transfer)
      const wsGatewayOwnership = (app as any).wsGateway;
      // SECURITY: the previous owner must stop receiving console/stream
      // fan-out immediately, not when the 30s access cache expires.
      wsGatewayOwnership?.invalidateServerAccess?.(serverId);
      try {
        publishCacheInvalidate('server-access', { serverId });
      } catch { /* degraded */ }
      emitServerUpdated(wsGatewayOwnership, serverId, userId, 'ownership_transferred');

      return reply.send({ success: true, data: updated });
    }
  );

  // Archive server
  app.post(
    "/:serverId/archive",
    { schema: { summary: "Archive a server", description: "Archive a server.", tags: ["Admin Ops"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        include: { node: true },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      if (!(await ensureArchivePermission(request, reply, server))) {
        return reply;
      }

      if (server.status === "archived") {
        return apiError(reply, 409, ErrorCodes.SERVER_ALREADY_ARCHIVED, "Server is already archived");
      }

      // Only allow archiving from stopped state (stop if running first)
      if (server.status === "running" || server.status === "starting") {
        const gateway = (app as any).wsGateway;
        if (gateway && server.node?.isOnline) {
          await gateway.sendToAgent(server.nodeId, {
            type: "stop_server",
            serverId: server.id,
            serverUuid: server.uuid,
          });
        }
      }

      const updated = await prisma.server.update({
        where: { id: serverId },
        data: { status: "archived" },
      });

      await createAuditLog(userId, {
        action: "server.archive",
        resource: "server",
        resourceId: serverId,
        request,
        details: buildServerAuditDetails(server, {
          previousStatus: server.status,
          newStatus: "archived",
          stoppedBeforeArchive: server.status === "running" || server.status === "starting",
        }),
      });

      await prisma.serverLog.create({
        data: {
          serverId,
          stream: "system",
          data: "Server archived",
        },
      });

      // Broadcast server_updated event (archived)
      const wsGatewayArchive = (app as any).wsGateway;
      emitServerUpdated(wsGatewayArchive, serverId, userId, 'archived');

      return reply.send({ success: true, data: updated });
    }
  );

  // Restore server from archive
  app.post(
    "/:serverId/restore",
    { schema: { summary: "Restore a server", description: "Restore a server.", tags: ["Admin Ops"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;

      const server = await prisma.server.findUnique({
        where: { id: serverId },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      if (!(await ensureArchivePermission(request, reply, server))) {
        return reply;
      }

      if (server.status !== "archived") {
        return apiError(reply, 409, ErrorCodes.SERVER_NOT_ARCHIVED, "Server is not archived");
      }

      const updated = await prisma.server.update({
        where: { id: serverId },
        data: { status: "stopped" },
      });

      await createAuditLog(userId, {
        action: "server.restore",
        resource: "server",
        resourceId: serverId,
        request,
        details: buildServerAuditDetails(server, {
          previousStatus: server.status,
          newStatus: "stopped",
          restoredFrom: "archived",
        }),
      });

      await prisma.serverLog.create({
        data: {
          serverId,
          stream: "system",
          data: "Server restored from archive",
        },
      });

      // Broadcast server_updated event (restored from archive)
      const wsGatewayRestore = (app as any).wsGateway;
      emitServerUpdated(wsGatewayRestore, serverId, userId, 'restored');

      return reply.send({ success: true, data: updated });
    }
  );

  // ============================================================================
  // PER-SERVER ACTIVITY LOG
  // ============================================================================

}
