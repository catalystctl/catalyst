import { prisma } from '../db.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { createReadStream } from "fs";
import * as fs from "fs/promises";
import { describeError } from '../utils/describe-error.js';
import { PassThrough } from "stream";
import { once } from "events";
import * as path from "path";
import { config } from '../config.js';
import {
  openStorageStream,
  deleteBackupFromStorage,
  uploadStreamToAgent,
} from "../services/backup-storage";
import { serialize } from '../utils/serialize';
import { captureSystemError } from '../services/error-logger';
import { hasGrant, hasNodeAccess } from '../lib/permissions';
import { Actor, enforceKeyScope } from './servers/_helpers.js';
import { ServerState } from '../shared-types';
import { createServerBackup } from '../services/create-backup';
import {
  getBackupSecondarySettings,
  resolveSecondaryBackupFile,
} from '../services/backup-secondary';
import { apiError } from "../lib/http-error";
import { ErrorCodes } from "../shared-types";

export async function backupRoutes(app: FastifyInstance) {
  // Using shared prisma instance from db.ts
  const BACKUP_DIR = process.env.BACKUP_DIR || "/var/lib/catalyst/backups";
  const STREAM_DIR = process.env.BACKUP_STREAM_DIR || "/tmp/catalyst-backup-stream";
  const TRANSFER_DIR = process.env.BACKUP_TRANSFER_DIR || "/tmp/catalyst-backup-transfer";

  const buildServerDir = (serverUuid: string) => {
    const serverDir = config.serverData.dir;
    return `${serverDir}/${serverUuid}`;
  };

  const isAllowedLocalBackupPath = (target: string) => {
    const candidates = [BACKUP_DIR, STREAM_DIR, TRANSFER_DIR].map((dir) =>
      path.resolve(dir)
    );
    const resolved = path.resolve(target);
    return candidates.some((base) => {
      const basePrefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`;
      return resolved === base || resolved.startsWith(basePrefix);
    });
  };

  const ensureBackupAccess = async (
    serverId: string,
    userId: string,
    reply: FastifyReply,
    permission: string,
    // Mandatory actor: the key-scope ceiling below must never be silently
    // skipped. System/cron callers pass SYSTEM_ACTOR.
    actor: Actor,
  ) => {
    const server = await prisma.server.findUnique({
      where: { id: serverId },
      select: { id: true, ownerId: true, suspendedAt: true, suspensionReason: true, nodeId: true },
    });
    if (!server) {
      apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      return null;
    }
    if (config.suspension.enforced && server.suspendedAt) {
      reply.status(423).send({
        error: "Server is suspended",
        code: ErrorCodes.SERVER_SUSPENDED,
        suspendedAt: server.suspendedAt,
        suspensionReason: server.suspensionReason ?? null,
      });
      return null;
    }
    if (server.ownerId === userId) {
      if (!enforceKeyScope(actor, permission)) {
        apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
        return null;
      }
      return server;
    }
    const access = await prisma.serverAccess.findFirst({
      where: {
        serverId,
        userId,
        permissions: { has: permission },
      },
    });
    // Server-scoped role resolution: global roles + RoleServerGrant +
    // RoleNodeGrant rows covering this server (mirrors decideServerAccess's
    // requiredPermission branch). hasGrant applies the admin.read / admin.write
    // implications so read-everything admins can read backups.
    const { resolveServerPermissions } = await import("../lib/permissions-catalog.js");
    const { hasGrant } = await import("../lib/permissions.js");
    const rolePerms = await resolveServerPermissions(userId, serverId, server.nodeId);
    const roleAllowed = hasGrant(rolePerms, permission);
    // SECURITY: bare node assignment must NOT grant backup operations
    // (read/download = full cross-tenant data exfiltration, restore/delete =
    // destruction). Mirror decideServerAccess: the node path only counts when
    // paired with the node.update management permission.
    const hasNodeAccessToServer =
      rolePerms.includes("node.update") &&
      (await hasNodeAccess(prisma, userId, server.nodeId));
    if (!access && !hasNodeAccessToServer && !roleAllowed) {
      apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
      return null;
    }
    // API-key scope ceiling: whatever user-level path allowed the request
    // (ServerAccess row, node manage, role grant), the key itself must still
    // hold the permission — same contract as ensureServerAccess.
    if (!enforceKeyScope(actor, permission)) {
      apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
      return null;
    }
    return server;
  };

  /**
   * Explicit `backup.pin` grant.
   *
   * Ownership does NOT imply it: the whole point of the permission is that a
   * panel admin decides who may exempt a backup from the retention limit.
   * `admin.write` / `*` still satisfy it through hasGrant, and an API key must
   * itself carry the permission (enforceKeyScope).
   */
  const hasBackupPinGrant = async (
    serverId: string,
    userId: string,
    nodeId: string,
    actor: Actor,
  ): Promise<boolean> => {
    if (!enforceKeyScope(actor, "backup.pin")) return false;
    const explicit = await prisma.serverAccess.findFirst({
      where: { serverId, userId, permissions: { has: "backup.pin" } },
      select: { id: true },
    });
    if (explicit) return true;
    const { resolveServerPermissions } = await import("../lib/permissions-catalog.js");
    const rolePerms = await resolveServerPermissions(userId, serverId, nodeId);
    return hasGrant(rolePerms, "backup.pin");
  };

  // Whether an admin enabled the secondary ("another drive") destination.
  // Non-admins only learn the toggle, whether their storage mode can use it,
  // and a directory label — never the configured path.
  app.get(
    "/:serverId/backups/secondary-drive",
    { onRequest: [app.authenticate], config: { rateLimit: { max: 30, timeWindow: "1 minute" } }, schema: { summary: "Get the secondary backup drive availability", description: "Whether a finished backup can also be copied to the admin-configured secondary drive.", tags: ["Backups"], params: { type: "object", required: ["serverId"], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const accessServer = await ensureBackupAccess(serverId, request.user.userId, reply, "backup.read", request.user);
      if (!accessServer) return reply;

      const target = await prisma.server.findUnique({
        where: { id: serverId },
        select: { backupStorageMode: true },
      });
      const settings = await getBackupSecondarySettings();
      const configured = Boolean(settings.path);
      const mode = target?.backupStorageMode ?? "local";
      return reply.send(serialize({
        // Enabled is the admin toggle; a configured path must also exist.
        enabled: settings.enabled && configured,
        // Only modes whose archive lives on the agent/panel host can be copied.
        supported: mode === "local" || mode === "stream",
        label: configured && settings.path ? path.posix.basename(settings.path.replace(/\\/g, "/")) : null,
      }));
    }
  );

  // Create a backup
  app.post(
    "/:serverId/backups",
    { onRequest: [app.authenticate], config: { rateLimit: { max: 30, timeWindow: "1 minute" } }, schema: { summary: "Create a server backup", description: "Start creating a backup for a server.", tags: ["Backups"], params: { type: "object", required: ["serverId"], properties: { serverId: { type: "string" } } }, body: { type: "object", properties: { name: { type: "string" }, compressed: { type: "boolean" }, pinned: { type: "boolean" }, secondaryDrive: { type: "boolean" } } }, response: { 200: { type: "object", additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const { name, compressed, pinned, secondaryDrive } = request.body as { name?: string; compressed?: boolean; pinned?: boolean; secondaryDrive?: boolean };
      const userId = request.user.userId;
      const accessServer = await ensureBackupAccess(serverId, userId, reply, "backup.create", request.user);
      if (!accessServer) return reply;

      // Pinning bypasses the retention limit, so it needs its own explicit
      // grant on top of backup.create.
      if (pinned && !(await hasBackupPinGrant(serverId, userId, accessServer.nodeId, request.user))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
      }

      // Get server
      const server = await prisma.server.findUnique({
        where: { id: serverId },
        include: { node: true, template: true },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      const gateway = app.wsGateway;
      if (!gateway) {
        return apiError(reply, 500, ErrorCodes.GATEWAY_NOT_AVAILABLE, "Gateway not available");
      }

      const result = await createServerBackup({
        prisma,
        logger: request.log,
        server,
        name,
        compressed,
        pinned: pinned === true,
        secondaryDrive: secondaryDrive === true,
        sendToAgent: (nodeId, message) => gateway.sendToAgent(nodeId, message),
        onStarted: async ({ serverId: sid, backupId, backupName }) => {
          if (gateway.routeToClients) {
            await gateway.routeToClients(sid, {
              type: 'backup_started',
              serverId: sid,
              backupId,
              backupName,
              timestamp: Date.now(),
            }).catch(() => {});
          }
        },
      });

      if (!result.ok) {
        if (result.statusCode === 423) {
          return reply.status(423).send({
            error: result.error,
            code: ErrorCodes.SERVER_SUSPENDED,
            suspendedAt: server.suspendedAt,
            suspensionReason: server.suspensionReason ?? null,
          });
        }
        return apiError(reply, result.statusCode, result.code ?? ErrorCodes.BACKUP_CREATE_FAILED, result.error);
      }

      return reply.send(serialize({
        success: true,
        message: "Backup creation started",
        backupName: result.backupName,
        backupId: result.backupId,
      }));
    }
  );

  // List backups for a server
  app.get(
    "/:serverId/backups",
    { onRequest: [app.authenticate], config: { rateLimit: { max: 30, timeWindow: "1 minute" } }, schema: { summary: "List server backups", description: "List backups for a server.", tags: ["Backups"], params: { type: "object", required: ["serverId"], properties: { serverId: { type: "string" } } }, querystring: { type: "object", properties: { limit: { type: "string" }, page: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const { limit = "50", page = "1" } = request.query as {
        limit?: string;
        page?: string;
      };
      const userId = request.user.userId;
      const accessServer = await ensureBackupAccess(serverId, userId, reply, "backup.read", request.user);
      if (!accessServer) return reply;

      const parsedLimit = parseInt(limit);
      const parsedPage = parseInt(page);
      const limitNum = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 100) : 50;
      const pageNum = Number.isFinite(parsedPage) ? Math.max(parsedPage, 1) : 1;
      const skip = (pageNum - 1) * limitNum;

      if (config.suspension.enforced) {
        const server = await prisma.server.findUnique({
          where: { id: serverId },
          select: { suspendedAt: true, suspensionReason: true },
        });
        if (server?.suspendedAt) {
          return reply.status(423).send({
            error: "Server is suspended",
            code: ErrorCodes.SERVER_SUSPENDED,
            suspendedAt: server.suspendedAt,
            suspensionReason: server.suspensionReason ?? null,
          });
        }
      }

      const [backups, total] = await Promise.all([
        prisma.backup.findMany({
          where: { serverId },
          orderBy: { createdAt: "desc" },
          take: limitNum,
          skip,
        }),
        prisma.backup.count({ where: { serverId } }),
      ]);

      // Listing is a pure read: never fs.stat or UPDATE per row (a slow or
      // missing backing FS stalled the whole list and wrote a SystemError per
      // backup every page load). Stored sizes come from the agent completion
      // path; the explicit refresh-size route updates a stale row on demand.
      const normalizedBackups = backups;

      return reply.send(serialize({
        backups: normalizedBackups,
        total,
        page: pageNum,
        pageSize: limitNum,
        totalPages: Math.ceil(total / limitNum),
      }));
    }
  );

  // Refresh a single backup's size from the local filesystem (explicit,
  // writable action instead of doing stat+UPDATE inside the list GET).
  app.post(
    "/:serverId/backups/:backupId/refresh-size",
    { onRequest: [app.authenticate], config: { rateLimit: { max: 30, timeWindow: "1 minute" } }, schema: { summary: "Refresh a backup's stored size", description: "Re-stat a local backup file and update its stored size.", tags: ["Backups"], params: { type: "object", required: ["serverId", "backupId"], properties: { serverId: { type: "string" }, backupId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId, backupId } = request.params as { serverId: string; backupId: string };
      const userId = request.user.userId;
      const accessServer = await ensureBackupAccess(serverId, userId, reply, "backup.read", request.user);
      if (!accessServer) return reply;

      const backup = await prisma.backup.findFirst({ where: { id: backupId, serverId } });
      if (!backup) {
        return apiError(reply, 404, ErrorCodes.BACKUP_NOT_FOUND, "Backup not found");
      }
      if (backup.storageMode === "local" || !isAllowedLocalBackupPath(backup.path)) {
        return reply.send(serialize({ success: true, backup }));
      }
      try {
        const stats = await fs.stat(backup.path);
        if (!stats.isFile() || stats.size <= 0) {
          return reply.send(serialize({ success: true, backup }));
        }
        const updated = await prisma.backup.update({
          where: { id: backup.id },
          data: { sizeMb: stats.size / (1024 * 1024) },
        });
        return reply.send(serialize({ success: true, backup: updated }));
      } catch (err: any) {
        // Missing/stat-unreadable files are expected; do not write a
        // SystemError for every lazy refresh.
        request.log?.warn(
          { backupId: backup.id, path: backup.path, err: describeError(err) },
          "Failed to read backup size",
        );
        return reply.send(serialize({ success: true, backup }));
      }
    }
  );

  // Get a specific backup
  app.get(
    "/:serverId/backups/:backupId",
    { onRequest: [app.authenticate], config: { rateLimit: { max: 30, timeWindow: "1 minute" } }, schema: { summary: "Get a server backup", description: "Get a specific backup.", tags: ["Backups"], params: { type: "object", required: ["serverId", "backupId"], properties: { serverId: { type: "string" }, backupId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId, backupId } = request.params as {
        serverId: string;
        backupId: string;
      };
      const userId = request.user.userId;
      const accessServer = await ensureBackupAccess(serverId, userId, reply, "backup.read", request.user);
      if (!accessServer) return reply;

      const backup = await prisma.backup.findFirst({
        where: {
          id: backupId,
          serverId,
        },
      });

      if (!backup) {
        return apiError(reply, 404, ErrorCodes.BACKUP_NOT_FOUND, "Backup not found");
      }

      if (config.suspension.enforced) {
        const server = await prisma.server.findUnique({
          where: { id: serverId },
          select: { suspendedAt: true, suspensionReason: true },
        });
        if (server?.suspendedAt) {
          return reply.status(423).send({
            error: "Server is suspended",
            code: ErrorCodes.SERVER_SUSPENDED,
            suspendedAt: server.suspendedAt,
            suspensionReason: server.suspensionReason ?? null,
          });
        }
      }

      return reply.send(backup);
    }
  );

  // Restore from backup
  app.post(
    "/:serverId/backups/:backupId/restore",
    { onRequest: [app.authenticate], config: { rateLimit: { max: 30, timeWindow: "1 minute" } }, schema: { summary: "Restore a server backup", description: "Start restoring a server from a backup.", tags: ["Backups"], params: { type: "object", required: ["serverId", "backupId"], properties: { serverId: { type: "string" }, backupId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId, backupId } = request.params as {
        serverId: string;
        backupId: string;
      };
      const userId = request.user.userId;
      const accessServer = await ensureBackupAccess(serverId, userId, reply, "backup.restore", request.user);
      if (!accessServer) return reply;

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        include: { node: true },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      if (config.suspension.enforced && server.suspendedAt) {
        return reply.status(423).send({
          error: "Server is suspended",
          code: ErrorCodes.SERVER_SUSPENDED,
          suspendedAt: server.suspendedAt,
          suspensionReason: server.suspensionReason ?? null,
        });
      }

      const backup = await prisma.backup.findFirst({
        where: {
          id: backupId,
          serverId,
        },
      });

      if (!backup) {
        return apiError(reply, 404, ErrorCodes.BACKUP_NOT_FOUND, "Backup not found");
      }

      // Atomically transition server to RESTORING to prevent concurrent
      // start operations during the restore (TOCTOU fix). Only allowed from STOPPED.
      const lockResult = await prisma.server.updateMany({
        where: { id: serverId, status: ServerState.STOPPED },
        data: { status: ServerState.RESTORING },
      });
      if (lockResult.count === 0) {
        const current = await prisma.server.findUnique({
          where: { id: serverId },
          select: { status: true },
        });
        if (current?.status === ServerState.RESTORING) {
          return apiError(reply, 409, ErrorCodes.RESTORE_ALREADY_IN_PROGRESS, "A restore is already in progress");
        }
        return apiError(reply, 409, ErrorCodes.SERVER_NOT_STOPPED, `Server must be stopped before restoring (current: ${current?.status ?? "unknown"})`, { params: { status: current?.status ?? "unknown" } });
      }

      // Per-server state push for restore transitions (P1-29).
      const emitRestoreState = (state: string) => {
        const gw = app.wsGateway;
        if (gw?.routeToClients) {
          void gw
            .routeToClients(serverId, {
              type: 'server_state_update',
              serverId,
              state,
              timestamp: new Date().toISOString(),
            })
            .catch(() => {});
        }
      };
      const revertToStopped = async () => {
        await prisma.server.update({ where: { id: serverId }, data: { status: ServerState.STOPPED } });
        emitRestoreState(ServerState.STOPPED);
      };
      emitRestoreState(ServerState.RESTORING);

      // Check if node is online
      if (!server.node.isOnline) {
        // Revert status since we can't proceed
        await revertToStopped();
        return apiError(reply, 503, ErrorCodes.NODE_OFFLINE, "Node is offline");
      }

      const serverDir = buildServerDir(server.uuid);

      const gateway = app.wsGateway;
      if (!gateway) {
        await revertToStopped();
        return apiError(reply, 500, ErrorCodes.GATEWAY_NOT_AVAILABLE, "Gateway not available");
      }
       let restorePath = backup.path;
       if (backup.storageMode === "s3" || backup.storageMode === "sftp") {
         const { storageKey, agentPath } = backup.metadata as { storageKey?: string; agentPath?: string };
         if (!storageKey) {
           await revertToStopped();
           return apiError(reply, 500, ErrorCodes.BACKUP_STORAGE_KEY_MISSING, `Missing ${backup.storageMode?.toUpperCase() || "remote"} storage key`, { params: { mode: backup.storageMode?.toUpperCase() || "remote" } });
         }
         try {
           const { stream } = await openStorageStream(backup, server);
           const fallbackExt = backup.compressed === false ? "tar" : "tar.gz";
           const targetPath = agentPath || `backups/${server.uuid}/${backup.name}.${fallbackExt}`;
           await uploadStreamToAgent(gateway, server.nodeId, server.id, server.uuid, targetPath, stream);
           restorePath = targetPath;
         } catch (dlError: any) {
           await revertToStopped();
           return apiError(reply, 500, ErrorCodes.BACKUP_DOWNLOAD_FAILED, dlError?.message || "Failed to stream backup to agent");
         }
       }

      // Resolve encryption key for encrypted backups
      const isEncrypted = (backup.metadata as any)?.encrypted === true;
      let encryptionKey: string | undefined;
      if (isEncrypted) {
        const rawKey = config.backup.encryptionKey;
        if (!rawKey) {
          await revertToStopped();
          return apiError(reply, 400, ErrorCodes.BACKUP_ENCRYPTION_KEY_MISSING, "Backup is encrypted but no encryption key is configured");
        }
        encryptionKey = rawKey;
      }

      // Send restore request to agent
      const success = await gateway.sendToAgent(server.nodeId, {
        type: "restore_backup",
        serverId: server.id,
        serverUuid: server.uuid,
        backupPath: restorePath,
        backupId: backup.id,
        serverDir,
        ...(encryptionKey ? { encryptionKey } : {}),
      });

      if (!success) {
        await revertToStopped();
        return apiError(reply, 503, ErrorCodes.AGENT_COMMAND_FAILED, "Failed to send restore request to agent");
      }

      // Note: restoredAt is updated in the gateway's backup_restore_complete handler,
      // not here, so it only gets set after the agent actually finishes restoring.

      reply.send(serialize({
        success: true,
        message: "Backup restoration started",
      }));

      const wsGatewayRestore = app.wsGateway;
      if (wsGatewayRestore?.routeToClients) {
        wsGatewayRestore.routeToClients(server.id, {
          type: 'backup_restore_started',
          serverId: server.id,
          backupId,
          timestamp: Date.now(),
        }).catch(() => {});
      }

      return reply;
    }
  );

  // Delete a backup
  app.delete(
    "/:serverId/backups/:backupId",
    { onRequest: [app.authenticate], config: { rateLimit: { max: 30, timeWindow: "1 minute" } }, schema: { summary: "Delete a server backup", description: "Delete a backup.", tags: ["Backups"], params: { type: "object", required: ["serverId", "backupId"], properties: { serverId: { type: "string" }, backupId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId, backupId } = request.params as {
        serverId: string;
        backupId: string;
      };
      const userId = request.user.userId;
      const accessServer = await ensureBackupAccess(serverId, userId, reply, "backup.delete", request.user);
      if (!accessServer) return reply;

      const backup = await prisma.backup.findFirst({
        where: {
          id: backupId,
          serverId,
        },
      });

      if (!backup) {
        return apiError(reply, 404, ErrorCodes.BACKUP_NOT_FOUND, "Backup not found");
      }

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        include: { node: true },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      if (config.suspension.enforced && server.suspendedAt) {
        return reply.status(423).send({
          error: "Server is suspended",
          code: ErrorCodes.SERVER_SUSPENDED,
          suspendedAt: server.suspendedAt,
          suspensionReason: server.suspensionReason ?? null,
        });
      }

      const gateway = app.wsGateway;
      if (!gateway) {
        return apiError(reply, 500, ErrorCodes.GATEWAY_NOT_AVAILABLE, "Gateway not available");
      }
       await deleteBackupFromStorage(gateway, backup, {
         id: server.id,
         uuid: server.uuid,
         nodeId: server.nodeId,
         node: server.node,
         backupS3Config: (server as any).backupS3Config,
         backupSftpConfig: (server as any).backupSftpConfig,
       });

      // Delete backup record
      await prisma.backup.delete({ where: { id: backupId } });

      reply.send({ success: true, message: "Backup deleted" });

      const wsGatewayDelete = app.wsGateway;
      if (wsGatewayDelete?.routeToClients) {
        wsGatewayDelete.routeToClients(server.id, {
          type: 'backup_delete_started',
          serverId: server.id,
          backupId,
          timestamp: Date.now(),
        }).catch(() => {});
      }

      return reply;
    }
  );

  // Pin or unpin a backup (exempt it from the retention limit)
  app.patch(
    "/:serverId/backups/:backupId/pin",
    { onRequest: [app.authenticate], config: { rateLimit: { max: 30, timeWindow: "1 minute" } }, schema: { summary: "Pin or unpin a server backup", description: "Toggle whether the retention job ignores a backup.", tags: ["Backups"], params: { type: "object", required: ["serverId", "backupId"], properties: { serverId: { type: "string" }, backupId: { type: "string" } } }, body: { type: "object", required: ["pinned"], properties: { pinned: { type: "boolean" } } }, response: { 200: { type: "object", additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId, backupId } = request.params as {
        serverId: string;
        backupId: string;
      };
      const { pinned } = request.body as { pinned?: boolean };
      const userId = request.user.userId;
      const accessServer = await ensureBackupAccess(serverId, userId, reply, "backup.read", request.user);
      if (!accessServer) return reply;

      if (typeof pinned !== "boolean") {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "pinned must be a boolean");
      }

      // Pinning bypasses the retention limit — explicit grant required.
      if (!(await hasBackupPinGrant(serverId, userId, accessServer.nodeId, request.user))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
      }

      const backup = await prisma.backup.findFirst({
        where: { id: backupId, serverId },
        select: { id: true },
      });
      if (!backup) {
        return apiError(reply, 404, ErrorCodes.BACKUP_NOT_FOUND, "Backup not found");
      }

      const updated = await prisma.backup.update({
        where: { id: backupId },
        data: { pinned },
      });

      return reply.send(serialize(updated));
    }
  );

  // Download a backup
  app.get(
    "/:serverId/backups/:backupId/download",
    { onRequest: [app.authenticate], config: { rateLimit: { max: 30, timeWindow: "1 minute" } }, schema: { summary: "Download a server backup", tags: ["Backups"], produces: ["application/gzip", "application/x-tar"], params: { type: "object", required: ["serverId", "backupId"], properties: { serverId: { type: "string" }, backupId: { type: "string" } } }, response: { 200: { type: "string", contentMediaType: "application/gzip" }, 401: { type: "object", additionalProperties: true }, 403: { type: "object", additionalProperties: true }, 404: { type: "object", additionalProperties: true }, 423: { type: "object", additionalProperties: true }, 500: { type: "object", additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId, backupId } = request.params as {
        serverId: string;
        backupId: string;
      };
      const userId = request.user.userId;
      // backup.read must not stream the archive. ensureBackupAccess already
      // wrote the 403 when this fails; do not fall through to another check.
      const downloadServer = await ensureBackupAccess(serverId, userId, reply, "backup.download", request.user);
      if (!downloadServer) return reply;

      const backup = await prisma.backup.findFirst({
        where: {
          id: backupId,
          serverId,
        },
      });

      if (!backup) {
        return apiError(reply, 404, ErrorCodes.BACKUP_NOT_FOUND, "Backup not found");
      }

      // Backups created with compression off are stored as plain `.tar`.
      const isCompressed = backup.compressed !== false;
      const archiveFilename = `${backup.name}.${isCompressed ? "tar.gz" : "tar"}`;
      const archiveContentType = isCompressed ? "application/gzip" : "application/x-tar";

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        include: { node: true },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      if (config.suspension.enforced && server.suspendedAt) {
        return reply.status(423).send({
          error: "Server is suspended",
          code: ErrorCodes.SERVER_SUSPENDED,
          suspendedAt: server.suspendedAt,
          suspensionReason: server.suspensionReason ?? null,
        });
      }

      if (backup.storageMode === "s3" || backup.storageMode === "sftp") {
        try {
          const { stream, contentLength } = await openStorageStream(backup, server);
          if (contentLength) {
            reply.header("Content-Length", contentLength.toString());
          }
          reply.header("Content-Type", archiveContentType);
          reply.header(
            "Content-Disposition",
            `attachment; filename="${archiveFilename}"`,
          );
          return reply.send(stream);
        } catch (error: any) {
          return apiError(reply, 500, ErrorCodes.BACKUP_DOWNLOAD_FAILED, error?.message || "Failed to download backup");
        }
      }

      // For local mode backups, the file lives on the agent — skip the
      // local filesystem check and stream directly from the agent.
      if (backup.storageMode !== "local") {
        // stream mode: check if the file exists on the backend filesystem
        try {
          if (!isAllowedLocalBackupPath(backup.path)) {
            throw new Error("Invalid backup path");
          }
          await fs.access(backup.path);
          const stats = await fs.stat(backup.path);
          const stream = createReadStream(backup.path);

          reply.header("Content-Type", archiveContentType);
          reply.header("Content-Length", stats.size.toString());
          reply.header(
            "Content-Disposition",
            `attachment; filename="${archiveFilename}"`
          );

          return reply.send(stream);
        } catch {
          // fall through to agent streaming below
        }
      }

      // Stream from agent (used for local mode and when backend file is missing)
      // Local-mode archive on the panel-host secondary drive is a valid source
      // whenever the agent cannot serve it (node offline, or the agent copy is
      // gone). Containment is re-verified inside resolveSecondaryBackupFile.
      if (!server || !server.node.isOnline) {
        const secondary = await resolveSecondaryBackupFile(
          (backup.metadata as { secondaryPath?: unknown })?.secondaryPath,
        );
        if (secondary) {
          reply.header("Content-Type", archiveContentType);
          reply.header("Content-Length", secondary.size.toString());
          reply.header(
            "Content-Disposition",
            `attachment; filename="${archiveFilename}"`,
          );
          return reply.send(createReadStream(secondary.path));
        }
        return apiError(reply, 404, ErrorCodes.BACKUP_FILE_NOT_FOUND, "Backup file not found on disk");
      }

      const gateway = app.wsGateway;
      if (!gateway) {
        return apiError(reply, 500, ErrorCodes.GATEWAY_NOT_AVAILABLE, "Gateway not available");
      }
      const stream = new PassThrough();
      let bytesWritten = 0;
      let finalized = false;
      const finalize = (error?: Error) => {
        if (finalized) return;
        finalized = true;
        if (error) {
          request.log.error({ err: error, serverId, backupId }, "Backup download failed");
          captureSystemError({
            level: 'error',
            component: 'BackupService',
            message: `Backup download failed: ${backupId}`,
            stack: error.stack,
            metadata: { serverId, backupId },
          }).catch(() => {});
        }
        stream.destroy(error);
      };
       request.raw.on("close", () => {
         if (!reply.raw.writableEnded) finalize(new Error("Backup download client disconnected"));
       });

      reply.header("Content-Type", archiveContentType);
      reply.header(
        "Content-Disposition",
        `attachment; filename="${archiveFilename}"`
      );
      reply.send(stream);

      try {
        const agentPath =
          (backup.metadata as { agentPath?: string })?.agentPath || backup.path;
        const response = await gateway.requestFromAgent(server.nodeId, {
          type: "download_backup_start",
          serverId: server.id,
          serverUuid: server.uuid,
          backupPath: agentPath,
        });
        const requestId = response?.requestId as string | undefined;
        if (!requestId) {
          throw new Error("Missing download requestId");
        }
        await gateway.streamBinaryFromAgent(
          server.nodeId,
          {
            type: "download_backup",
            serverId: server.id,
            serverUuid: server.uuid,
            backupPath: agentPath,
            requestId,
          },
           async (chunk: Buffer) => {
             if (stream.destroyed || stream.writableEnded) {
               throw new Error("Backup download consumer disconnected");
             }
             bytesWritten += chunk.length;
             if (!stream.write(chunk)) {
               if (stream.destroyed || stream.writableEnded) {
                 throw new Error("Backup download consumer disconnected");
               }
               await once(stream, "drain");
             }
           },
        );
        if (bytesWritten === 0) {
          stream.end();
          return reply;
        }
        stream.end();
        return reply;
      } catch (error: any) {
        finalize(error);
        if (bytesWritten === 0 && !reply.raw.headersSent) {
          return apiError(reply, 500, ErrorCodes.BACKUP_DOWNLOAD_FAILED, error?.message || "Failed to download backup");
        }
        return reply;
      }
    }
  );
}
