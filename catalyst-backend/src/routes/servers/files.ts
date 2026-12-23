import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { createWriteStream } from "fs";
import { unlink } from "fs/promises";
import { Transform } from "stream";
import { pipeline } from "stream/promises";
import { prisma } from "../../db.js";
import { createAuditLog } from '../../middleware/audit.js';
import { Actor, captureSystemError, enforceFileWriteContentLimit, ensureServerAccess, fileRateLimitMax, fileRateLimitWindowMs, isArchiveName, path, rejectOversizedFileWrite, validateAndNormalizePath } from './_helpers.js';
import { describeError } from '../../utils/describe-error.js';
import { getSecuritySettings, MAX_UPLOAD_MB_CEILING, maxUploadBytesFromMb } from "../../services/mailer.js";
import { apiError } from "../../lib/http-error.js";
import { ErrorCodes } from "../../shared-types.js";

export async function serverFilesRoutes(app: FastifyInstance) {
  const uploadBodyLimit = MAX_UPLOAD_MB_CEILING * 1024 * 1024;

  /**
   * The panel's configured file-size gate. Shared by the streaming upload
   * route and the JSON file-content routes (write/create) so a file that can
   * be uploaded can also be saved through the editor. Resolved per request so
   * a settings change takes effect without a restart.
   */
  const resolveFileContentLimit = async (): Promise<{ maxBytes: number; maxMb: number }> => {
    const settings = await getSecuritySettings();
    const maxMb = settings.fileTunnelMaxUploadMb;
    return { maxBytes: maxUploadBytesFromMb(maxMb), maxMb };
  };
  const fileTunnel = (app as any).fileTunnel as import("../../services/file-tunnel.js").FileTunnelService;
  const tunnelFileOp = async (
    nodeId: string,
    operation: string,
    serverUuid: string,
    filePath: string,
    data?: Record<string, unknown>,
    uploadData?: Buffer,
  ) => {
    return fileTunnel.queueRequest(nodeId, operation, serverUuid, filePath, data, uploadData, { streamResponse: true });
  };

  /**
   * Fail fast when the node is offline so the client gets 503 instead of waiting
   * the full file-tunnel timeout (60s) and surfacing a gateway 504.
   * Uses DB isOnline (agent heartbeat) and live poller presence as a secondary signal.
   */
  const ensureNodeOnlineForFiles = async (
    nodeId: string,
    reply: FastifyReply,
  ): Promise<boolean> => {
    const node = await prisma.node.findUnique({
      where: { id: nodeId },
      select: { isOnline: true, name: true },
    });
    if (!node) {
      apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
      return false;
    }
    if (!node.isOnline && !fileTunnel.isNodeConnected(nodeId)) {
      reply.status(503).send({
        error: "Node is offline",
        code: ErrorCodes.NODE_OFFLINE,
        nodeName: node.name,
      });
      return false;
    }
    return true;
  };


  /** Map tunnel errors to HTTP responses shared by all file routes. */
  const replyTunnelError = (reply: FastifyReply, error: any) => {
    if (error?.message?.includes("timed out")) {
      return reply.status(504).send({
        error: "Agent file operation timed out",
        code: ErrorCodes.AGENT_TIMEOUT,
      });
    }
    if (error?.message?.includes("Too many pending") || error?.message?.includes("queue full")) {
      return reply.status(503).send({ error: error.message, code: ErrorCodes.FILE_TUNNEL_BUSY });
    }
    return apiError(reply, 400, ErrorCodes.FILE_INVALID_PATH, error?.message || "Invalid path");
  };

  /**
   * Align file routes with ensureServerAccess:
   * owner, explicit serverAccess perm, admin.write/*, or (node assignment + node.update).
   * Bare hasNodeAccess alone is not enough.
   */
  const requireFileAccess = async (
    serverId: string,
    userId: string,
    permission: string,
    reply: FastifyReply,
    actor: Actor,
  ) => ensureServerAccess(serverId, userId, permission, reply, actor);

  const notifyFileChange = (serverId: string, status: string, action: string, path?: string, from?: string, to?: string) => {
    const wsGateway = app.wsGateway;
    if (!wsGateway?.routeToClients) return;
    wsGateway.routeToClients(serverId, {
      type: 'server_files_changed',
      serverId,
      action,
      ...(path ? { path } : {}),
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      timestamp: Date.now(),
    }).catch(() => {});
    wsGateway.routeToClients(serverId, {
      type: 'server_state_update',
      serverId,
      state: status,
      timestamp: Date.now(),
    }).catch(() => {});
  };

  app.get(
    "/:serverId/files",
    { schema: { summary: "Manage server files", description: "Manage server files.", tags: ["Files"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs } },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;
      const { path: requestedPath } = request.query as { path?: string };

      const server = await requireFileAccess(serverId, userId, "file.read", reply, request.user);
      if (!server) {
        return reply;
      }

      if (!(await ensureNodeOnlineForFiles(server.nodeId, reply))) {
        return reply;
      }

      const normalizedPath = validateAndNormalizePath(requestedPath, server.uuid, userId);

      try {
        const result = await tunnelFileOp(server.nodeId, "list", server.uuid, normalizedPath);
        if (!result.success) {
          const errMsg = result.error || "Failed to list files";
          const status = errMsg.includes("not found") || errMsg.includes("missing") ? 404 : 400;
          return apiError(reply, status, ErrorCodes.FILE_OPERATION_FAILED, errMsg);
        }

        return reply.send({
          success: true,
          data: {
            path: normalizedPath,
            files: result.data,
          },
        });
      } catch (error: any) {
        return replyTunnelError(reply, error);
      }
    }
  );

  // Get valid game version tags for a provider (used for autocomplete)
  app.get(
    "/:serverId/files/download",
    { schema: { summary: "Download a file", description: "Download a file.", tags: ["Files"], produces: ["application/octet-stream"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "string", contentMediaType: "application/octet-stream" }, 400: { type: "object", additionalProperties: true }, 403: { type: "object", additionalProperties: true }, 404: { type: "object", additionalProperties: true }, 503: { type: "object", additionalProperties: true }, 504: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs } },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;
      const { path: requestedPath } = request.query as { path?: string };

      if (!requestedPath) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Missing path parameter");
      }

      const server = await requireFileAccess(serverId, userId, "file.read", reply, request.user);
      if (!server) {
        return reply;
      }

      if (!(await ensureNodeOnlineForFiles(server.nodeId, reply))) {
        return reply;
      }

      const normalizedPath = validateAndNormalizePath(requestedPath, server.uuid, userId);

      try {
        const result = await tunnelFileOp(server.nodeId, "download", server.uuid, normalizedPath);
        if (!result.success) {
          const errMsg = result.error || "File not found";
          const status = errMsg.includes("not found") || errMsg.includes("missing") ? 404 : 400;
          return apiError(reply, status, ErrorCodes.FILE_OPERATION_FAILED, errMsg);
        }

        if (result.body) {
          return reply.type(result.contentType || "application/octet-stream").send(result.body);
        } else if (result.stream) {
          return reply.type(result.contentType || "application/octet-stream").send(result.stream);
        } else {
          return apiError(reply, 500, ErrorCodes.FILE_OPERATION_FAILED, "No file data received from agent");
        }
      } catch (error: any) {
        return replyTunnelError(reply, error);
      }
    }
  );

  // Upload server file
  app.post(
    "/:serverId/files/upload",
    { schema: { summary: "Upload files", description: "Upload files.", tags: ["Files"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      bodyLimit: uploadBodyLimit,
      config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs } },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;

      const server = await requireFileAccess(serverId, userId, "file.write", reply, request.user);
      if (!server) {
        return reply;
      }

      if (!(await ensureNodeOnlineForFiles(server.nodeId, reply))) {
        return reply;
      }

      const upload = await request.file();
      if (!upload) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Missing file upload");
      }

      const rawPath = (upload.fields as any)?.path?.value;
      const basePath =
        typeof rawPath === "string" ? rawPath : rawPath ? String(rawPath) : "/";
      const safeFilename = path.posix.basename(upload.filename || "upload");
      let filePath: string;
      try {
        const normalizedPath = validateAndNormalizePath(basePath, server.uuid, userId);
        // Re-validate joined path under server jail
        filePath = validateAndNormalizePath(
          path.posix.join(normalizedPath, safeFilename),
          server.uuid,
          userId,
        );
      } catch (pathErr: any) {
        return apiError(reply, 400, ErrorCodes.FILE_INVALID_PATH, pathErr?.message || "Invalid path");
      }

      let maxUploadMb: number | undefined;
      try {
        const settings = await getSecuritySettings();
        maxUploadMb = settings.fileTunnelMaxUploadMb;
        const maxBytes = maxUploadBytesFromMb(settings.fileTunnelMaxUploadMb);
        const stagedPath = fileTunnel.createStagingPath();
        let size = 0;
        try {
          await pipeline(
            upload.file,
            new Transform({
              transform(chunk, _enc, cb) {
                size += chunk.length;
                if (size > maxBytes) {
                  cb(new Error(`Upload size ${size} exceeds limit ${maxBytes}`));
                  return;
                }
                cb(null, chunk);
              },
            }),
            createWriteStream(stagedPath),
          );
        } catch (stageErr) {
          await unlink(stagedPath).catch(() => {});
          throw stageErr;
        }

        const result = await fileTunnel.queueRequest(
          server.nodeId, "upload", server.uuid, filePath,
          { filename: safeFilename },
          undefined,
          { stagedFile: { filePath: stagedPath, size } },
        );
        if (!result.success) {
          return apiError(reply, 400, ErrorCodes.FILE_OPERATION_FAILED, result.error || "Failed to upload file");
        }
        notifyFileChange(server.id, server.status, 'upload', filePath);
        return reply.send({ success: true });
      } catch (error: any) {
        if (error?.message?.includes("timed out") || error?.message?.includes("Too many pending") || error?.message?.includes("queue full")) {
          return replyTunnelError(reply, error);
        }
        if (error?.message?.includes("exceeds limit")) {
          return apiError(reply, 413, ErrorCodes.FILE_TOO_LARGE, error.message, {
            params: maxUploadMb === undefined ? undefined : { maxMb: maxUploadMb },
          });
        }
        return apiError(reply, 400, ErrorCodes.FILE_OPERATION_FAILED, error?.message || "Failed to upload file");
      }
    }
  );

  // Create file or directory
  app.post(
    "/:serverId/files/create",
    { schema: { summary: "Create a file", description: "Create a file.", tags: ["Files"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      // Same file-content policy as files/write (see the note there).
      bodyLimit: uploadBodyLimit,
      preParsing: async (request: FastifyRequest, reply: FastifyReply) => {
        const { maxBytes, maxMb } = await resolveFileContentLimit();
        if (rejectOversizedFileWrite(request, reply, maxBytes, maxMb)) {
          return reply;
        }
        return undefined;
      },
      config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs } },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;
      const { path: requestedPath, isDirectory, content } = request.body as {
        path: string;
        isDirectory: boolean;
        content?: string;
      };

      if (!requestedPath) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Missing path");
      }

      // Backstop for chunked uploads that sent no Content-Length.
      const { maxBytes, maxMb } = await resolveFileContentLimit();
      if (enforceFileWriteContentLimit(content, reply, maxBytes, maxMb)) {
        return reply;
      }

      const server = await requireFileAccess(serverId, userId, "file.write", reply, request.user);
      if (!server) {
        return reply;
      }

      if (!(await ensureNodeOnlineForFiles(server.nodeId, reply))) {
        return reply;
      }

      const normalizedPath = validateAndNormalizePath(requestedPath, server.uuid, userId);
      if (normalizedPath === "/") {
        return apiError(reply, 400, ErrorCodes.FILE_INVALID_PATH, "Invalid path");
      }

      try {
        const result = await tunnelFileOp(server.nodeId, "create", server.uuid, normalizedPath, {
          isDirectory,
          content: content ?? "",
        });
        if (!result.success) {
          return apiError(reply, 400, ErrorCodes.FILE_OPERATION_FAILED, result.error || "Failed to create item");
        }
        notifyFileChange(server.id, server.status, 'create', normalizedPath);
        return reply.send({ success: true });
      } catch (error: any) {
        // Prefer shared tunnel mapping; keep route-specific fallback message.
        if (error?.message?.includes("timed out") || error?.message?.includes("Too many pending") || error?.message?.includes("queue full")) {
          return replyTunnelError(reply, error);
        }
        return apiError(reply, 400, ErrorCodes.FILE_OPERATION_FAILED, error?.message || "Failed to create item");
      }
    }
  );

  // Compress files
  app.post(
    "/:serverId/files/compress",
    { schema: { summary: "Compress files", description: "Compress files.", tags: ["Files"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs } },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;
      const { paths, archiveName } = request.body as { paths: string[]; archiveName: string };

      if (!paths?.length || !archiveName) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Missing paths or archive name");
      }

      if (!isArchiveName(archiveName)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Unsupported archive type");
      }

      const server = await requireFileAccess(serverId, userId, "file.write", reply, request.user);
      if (!server) {
        return reply;
      }

      if (!(await ensureNodeOnlineForFiles(server.nodeId, reply))) {
        return reply;
      }

      try {
        const normalizedArchive = validateAndNormalizePath(archiveName, server.uuid, userId);
        const normalizedPaths = paths.map((p) => validateAndNormalizePath(p, server.uuid, userId));

        const result = await tunnelFileOp(server.nodeId, "compress", server.uuid, normalizedArchive, {
          paths: normalizedPaths,
        });
        if (!result.success) {
          return apiError(reply, 500, ErrorCodes.FILE_OPERATION_FAILED, result.error || "Failed to compress files");
        }
        notifyFileChange(server.id, server.status, 'compress', normalizedArchive);
        return reply.send({ success: true, data: { archivePath: normalizedArchive } });
      } catch (error: any) {
        if (error?.message?.includes("timed out") || error?.message?.includes("Too many pending") || error?.message?.includes("queue full")) {
          return replyTunnelError(reply, error);
        }
        if (error?.message?.includes("Path traversal") || error?.message?.includes("Invalid path")) {
          return apiError(reply, 400, ErrorCodes.SERVER_NETWORK_IP_INVALID, error.message);
        }
        return apiError(reply, 500, ErrorCodes.FILE_OPERATION_FAILED, error?.message || "Failed to compress files");
      }
    }
  );

  // Decompress archive
  app.post(
    "/:serverId/files/decompress",
    { schema: { summary: "Decompress files", description: "Decompress files.", tags: ["Files"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs } },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;
      const { archivePath, targetPath } = request.body as {
        archivePath: string;
        targetPath: string;
      };

      if (!archivePath || !targetPath) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Missing archive or target path");
      }

      const server = await requireFileAccess(serverId, userId, "file.write", reply, request.user);
      if (!server) {
        return reply;
      }

      if (!(await ensureNodeOnlineForFiles(server.nodeId, reply))) {
        return reply;
      }

      try {
        const normalizedArchive = validateAndNormalizePath(archivePath, server.uuid, userId);
        const normalizedTarget = validateAndNormalizePath(targetPath, server.uuid, userId);

        const result = await tunnelFileOp(server.nodeId, "decompress", server.uuid, normalizedArchive, {
          targetPath: normalizedTarget,
        });
        if (!result.success) {
          return apiError(reply, 500, ErrorCodes.FILE_OPERATION_FAILED, result.error || "Failed to decompress archive");
        }
        notifyFileChange(server.id, server.status, 'decompress', normalizedArchive);
        return reply.send({ success: true });
      } catch (error: any) {
        if (error?.message?.includes("timed out") || error?.message?.includes("Too many pending") || error?.message?.includes("queue full")) {
          return replyTunnelError(reply, error);
        }
        if (error?.message?.includes("Path traversal") || error?.message?.includes("Invalid path")) {
          return apiError(reply, 400, ErrorCodes.SERVER_NETWORK_IP_INVALID, error.message);
        }
        return apiError(reply, 500, ErrorCodes.FILE_OPERATION_FAILED, error?.message || "Failed to decompress archive");
      }
    }
  );

  // List archive contents (without extracting)
  app.post(
    "/:serverId/files/archive-contents",
    { schema: { summary: "List archive contents", description: "List archive contents.", tags: ["Files"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs } },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;
      const { archivePath } = request.body as { archivePath: string };

      if (!archivePath) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Missing archive path");
      }

      const server = await requireFileAccess(serverId, userId, "file.read", reply, request.user);
      if (!server) {
        return reply;
      }

      if (!(await ensureNodeOnlineForFiles(server.nodeId, reply))) {
        return reply;
      }

      try {
        const normalizedArchive = validateAndNormalizePath(archivePath, server.uuid, userId);

        const result = await tunnelFileOp(server.nodeId, "archive-contents", server.uuid, normalizedArchive);
        if (!result.success) {
          const errMsg = result.error || "Failed to read archive contents";
          const status = errMsg.includes("not found") ? 404 : 500;
          return apiError(reply, status, ErrorCodes.FILE_OPERATION_FAILED, errMsg);
        }

        return reply.send({ success: true, data: result.data });
      } catch (error: any) {
        captureSystemError({
          level: 'warn',
          component: 'ServerRoutes',
          message: `Failed to read archive contents: ${describeError(error)}`,
          stack: error?.stack,
          metadata: { archivePath },
        }).catch(() => {});
        request.log.error({ err: error, archivePath }, "Failed to read archive contents");
        if (error?.message?.includes("timed out") || error?.message?.includes("Too many pending") || error?.message?.includes("queue full")) {
          return replyTunnelError(reply, error);
        }
        return apiError(reply, 500, ErrorCodes.FILE_OPERATION_FAILED, error?.message || "Failed to read archive contents");
      }
    }
  );

  // Get server logs
  app.get(
    "/:serverId/logs",
    { schema: { summary: "View agent logs", description: "View agent logs.", tags: ["Files"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;
      const { lines, stream, sinceTs } = request.query as { lines?: string; stream?: string; sinceTs?: string };

      const server = await requireFileAccess(serverId, userId, "console.read", reply, request.user);
      if (!server) {
        return reply;
      }

      // Get logs from database (no agent/file-tunnel involved)
      const MAX_LOG_LINES = 5000;
      let requestedLines = 100;
      if (lines !== undefined && lines !== "") {
        const trimmedLines = String(lines).trim();
        if (!/^-?\d+$/.test(trimmedLines)) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Invalid lines — expected an integer");
        }
        const parsedLines = Number(trimmedLines);
        if (!Number.isFinite(parsedLines)) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Invalid lines — expected an integer");
        }
        requestedLines = Math.min(Math.max(parsedLines, 1), MAX_LOG_LINES);
      }
      const streamFilter = stream || undefined;

      // Optional cursor (P1-18): epoch ms or ISO string. When present, return
      // rows with timestamp >= sinceTs ordered ASC instead of the latest tail.
      let sinceDate: Date | undefined;
      if (sinceTs !== undefined) {
        const trimmed = sinceTs.trim();
        const parsedMs = /^\d+$/.test(trimmed) ? Number(trimmed) : Date.parse(trimmed);
        if (!trimmed || !Number.isFinite(parsedMs)) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Invalid sinceTs — expected epoch milliseconds or an ISO timestamp");
        }
        sinceDate = new Date(parsedMs);
      }

      // Both the tail and the cursor path are bounded to 1..MAX_LOG_LINES.
      const take = requestedLines;

      const logs = await prisma.serverLog.findMany({
        where: {
          serverId,
          ...(sinceDate ? { timestamp: { gte: sinceDate } } : {}),
          ...(streamFilter && { stream: streamFilter }),
        },
        // Timestamp alone is not unique: batch inserts share the same
        // millisecond, so ordering by timestamp only returns an arbitrary
        // subset for `take` and the console can show older rows instead of
        // the true latest. Tie-break on id so "latest N" is deterministic.
        orderBy: sinceDate
          ? [{ timestamp: "asc" }, { id: "asc" }]
          : [{ timestamp: "desc" }, { id: "desc" }],
        take,
      });

      // Tail path fetches DESC — reverse to get chronological order. The
      // cursor path is already ASC.
      const orderedLogs = sinceDate ? logs : logs.reverse();

      return reply.send({
        success: true,
        data: {
          logs: orderedLogs.map(log => ({
            id: log.id,
            stream: log.stream,
            data: log.data,
            timestamp: log.timestamp,
          })),
          count: orderedLogs.length,
          requestedLines: take,
        },
      });
    }
  );

  // Write/update file content
  app.post(
    "/:serverId/files/write",
    { schema: { summary: "Write a file", description: "Write a file.", tags: ["Files"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      // The file body travels as JSON, so the route-level limit must be the
      // panel's max-upload gate rather than Fastify's 10MB envelope default,
      // otherwise a file the panel allows to be uploaded could not be saved.
      bodyLimit: uploadBodyLimit,
      preParsing: async (request: FastifyRequest, reply: FastifyReply) => {
        const { maxBytes, maxMb } = await resolveFileContentLimit();
        if (rejectOversizedFileWrite(request, reply, maxBytes, maxMb)) {
          return reply;
        }
        return undefined;
      },
      config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs } },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;
      const { path: filePath, content } = request.body as { path: string; content: string };

      if (!filePath || content === undefined) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Missing path or content");
      }

      // Backstop for chunked uploads that sent no Content-Length.
      const { maxBytes, maxMb } = await resolveFileContentLimit();
      if (enforceFileWriteContentLimit(content, reply, maxBytes, maxMb)) {
        return reply;
      }

      const server = await requireFileAccess(serverId, userId, "file.write", reply, request.user);
      if (!server) {
        return reply;
      }

      if (!(await ensureNodeOnlineForFiles(server.nodeId, reply))) {
        return reply;
      }

      let normalizedPath: string;
      try {
        normalizedPath = validateAndNormalizePath(filePath, server.uuid, userId);
      } catch (pathErr: any) {
        return apiError(reply, 400, ErrorCodes.FILE_INVALID_PATH, pathErr?.message || "Invalid path");
      }
      if (normalizedPath === "/") {
        return apiError(reply, 400, ErrorCodes.FILE_INVALID_PATH, "Invalid path");
      }

      try {
        const result = await tunnelFileOp(server.nodeId, "write", server.uuid, normalizedPath, {
          content,
        });
        if (!result.success) {
          return apiError(reply, 400, ErrorCodes.FILE_OPERATION_FAILED, result.error || "Failed to write file");
        }
        notifyFileChange(server.id, server.status, 'write', normalizedPath);
      } catch (error: any) {
        // Prefer shared tunnel mapping; keep route-specific fallback message.
        if (error?.message?.includes("timed out") || error?.message?.includes("Too many pending") || error?.message?.includes("queue full")) {
          return replyTunnelError(reply, error);
        }
        return apiError(reply, 400, ErrorCodes.FILE_OPERATION_FAILED, error?.message || "Failed to write file");
      }

      // Log action
      await createAuditLog(userId, {
        action: "file.write",
        resource: "server",
        resourceId: serverId,
        request,
        details: { path: normalizedPath },
      });

      return reply.send({ success: true, message: "File saved" });
    }
  );

  // Update file permissions
  app.post(
    "/:serverId/files/permissions",
    { schema: { summary: "View server permissions", description: "View server permissions.", tags: ["Files"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs } },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;
      const { path: requestedPath, mode } = request.body as { path: string; mode: string | number };

      if (!requestedPath || mode === undefined || mode === null) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Missing path or mode");
      }

      const server = await requireFileAccess(serverId, userId, "file.write", reply, request.user);
      if (!server) {
        return reply;
      }

      if (!(await ensureNodeOnlineForFiles(server.nodeId, reply))) {
        return reply;
      }

      const normalizedPath = validateAndNormalizePath(requestedPath, server.uuid, userId);
      if (normalizedPath === "/") {
        return apiError(reply, 400, ErrorCodes.FILE_INVALID_PATH, "Invalid path");
      }

      let parsedMode: number;
      if (typeof mode === "number") {
        parsedMode = mode;
      } else {
        const trimmed = String(mode ?? "").trim();
        parsedMode = /^[0-7]{3,4}$/.test(trimmed) ? parseInt(trimmed, 8) : Number(trimmed);
      }

      if (!Number.isFinite(parsedMode) || parsedMode < 0 || parsedMode > 0o777) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Invalid mode");
      }

      try {
        const result = await tunnelFileOp(server.nodeId, "permissions", server.uuid, normalizedPath, {
          mode: parsedMode,
        });
        if (!result.success) {
          return apiError(reply, 400, ErrorCodes.FILE_OPERATION_FAILED, result.error || "Failed to update permissions");
        }
        notifyFileChange(server.id, server.status, 'permissions', normalizedPath);
      } catch (error: any) {
        // Prefer shared tunnel mapping; keep route-specific fallback message.
        if (error?.message?.includes("timed out") || error?.message?.includes("Too many pending") || error?.message?.includes("queue full")) {
          return replyTunnelError(reply, error);
        }
        return apiError(reply, 400, ErrorCodes.FILE_OPERATION_FAILED, error?.message || "Failed to update permissions");
      }

      await createAuditLog(userId, {
        action: "file.chmod",
        resource: "server",
        resourceId: serverId,
        request,
        details: { path: normalizedPath, mode: parsedMode },
      });

      return reply.send({ success: true, message: "Permissions updated" });
    }
  );

  // Delete file or directory
  app.delete(
    "/:serverId/files/delete",
    { schema: { summary: "Delete files", description: "Delete files.", tags: ["Files"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;
      const { path: requestedPath } = request.query as { path: string };

      if (!requestedPath) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Missing path parameter");
      }

      const server = await requireFileAccess(serverId, userId, "file.write", reply, request.user);
      if (!server) {
        return reply;
      }

      if (!(await ensureNodeOnlineForFiles(server.nodeId, reply))) {
        return reply;
      }

      const normalizedPath = validateAndNormalizePath(requestedPath, server.uuid, userId);
      if (normalizedPath === "/") {
        return apiError(reply, 400, ErrorCodes.FILE_INVALID_PATH, "Invalid path");
      }

      try {
        const result = await tunnelFileOp(server.nodeId, "delete", server.uuid, normalizedPath);
        if (!result.success) {
          return apiError(reply, 400, ErrorCodes.FILE_OPERATION_FAILED, result.error || "Failed to delete selection");
        }
        notifyFileChange(server.id, server.status, 'delete', normalizedPath);
      } catch (error: any) {
        // Prefer shared tunnel mapping; keep route-specific fallback message.
        if (error?.message?.includes("timed out") || error?.message?.includes("Too many pending") || error?.message?.includes("queue full")) {
          return replyTunnelError(reply, error);
        }
        return apiError(reply, 400, ErrorCodes.FILE_OPERATION_FAILED, error?.message || "Failed to delete selection");
      }

      // Log action
      await createAuditLog(userId, {
        action: "file.delete",
        resource: "server",
        resourceId: serverId,
        request,
        details: { path: normalizedPath },
      });

      return reply.send({ success: true, message: "File deleted" });
    }
  );

  // Rename / move file or directory
  app.post(
    "/:serverId/files/rename",
    { schema: { summary: "Rename a file", description: "Rename a file.", tags: ["Files"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs } },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;
      const { from: fromPath, to: toPath } = (request.body ?? {}) as { from?: string; to?: string };

      if (!fromPath || !toPath) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Missing from or to path");
      }

      const server = await requireFileAccess(serverId, userId, "file.write", reply, request.user);
      if (!server) {
        return reply;
      }

      if (!(await ensureNodeOnlineForFiles(server.nodeId, reply))) {
        return reply;
      }

      let normalizedFrom: string;
      let normalizedTo: string;
      try {
        normalizedFrom = validateAndNormalizePath(fromPath, server.uuid, userId);
        normalizedTo = validateAndNormalizePath(toPath, server.uuid, userId);
      } catch (pathErr: any) {
        return apiError(reply, 400, ErrorCodes.FILE_INVALID_PATH, pathErr?.message || "Invalid path");
      }
      if (normalizedFrom === "/" || normalizedTo === "/") {
        return apiError(reply, 400, ErrorCodes.FILE_INVALID_PATH, "Invalid path");
      }

      try {
        const result = await tunnelFileOp(server.nodeId, "rename", server.uuid, normalizedFrom, {
          to: normalizedTo,
        });
        if (!result.success) {
          return apiError(reply, 400, ErrorCodes.FILE_OPERATION_FAILED, result.error || "Failed to rename");
        }
        notifyFileChange(server.id, server.status, 'rename', undefined, normalizedFrom, normalizedTo);
      } catch (error: any) {
        // Prefer shared tunnel mapping; keep route-specific fallback message.
        if (error?.message?.includes("timed out") || error?.message?.includes("Too many pending") || error?.message?.includes("queue full")) {
          return replyTunnelError(reply, error);
        }
        return apiError(reply, 400, ErrorCodes.FILE_OPERATION_FAILED, error?.message || "Failed to rename");
      }

      await createAuditLog(userId, {
        action: "file.rename",
        resource: "server",
        resourceId: serverId,
        request,
        details: { from: normalizedFrom, to: normalizedTo },
      });

      return reply.send({ success: true, message: "Renamed successfully" });
    }
  );

  // Copy file or directory
  app.post(
    "/:serverId/files/copy",
    { schema: { summary: "Copy a file or directory", description: "Copy a file or directory. Never overwrites an existing destination.", tags: ["Files"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, body: { type: "object", required: ["from", "to"], properties: { from: { type: "string", minLength: 1 }, to: { type: "string", minLength: 1 } } }, response: { 200: { type: "object", additionalProperties: true } } },
      onRequest: [app.authenticate],
      config: { rateLimit: { max: fileRateLimitMax, timeWindow: fileRateLimitWindowMs } },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;
      const { from: fromPath, to: toPath } = (request.body ?? {}) as { from?: string; to?: string };

      if (!fromPath || !toPath) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Missing from or to path");
      }

      const server = await requireFileAccess(serverId, userId, "file.write", reply, request.user);
      if (!server) {
        return reply;
      }

      if (!(await ensureNodeOnlineForFiles(server.nodeId, reply))) {
        return reply;
      }

      let normalizedFrom: string;
      let normalizedTo: string;
      try {
        normalizedFrom = validateAndNormalizePath(fromPath, server.uuid, userId);
        normalizedTo = validateAndNormalizePath(toPath, server.uuid, userId);
      } catch (pathErr) {
        const message = pathErr instanceof Error ? pathErr.message : "Invalid path";
        return apiError(reply, 400, ErrorCodes.FILE_INVALID_PATH, message);
      }
      if (normalizedFrom === "/" || normalizedTo === "/") {
        return apiError(reply, 400, ErrorCodes.FILE_INVALID_PATH, "Invalid path");
      }
      if (normalizedTo === normalizedFrom || normalizedTo.startsWith(`${normalizedFrom}/`)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Cannot copy a file or directory into itself");
      }

      try {
        const result = await tunnelFileOp(server.nodeId, "copy", server.uuid, normalizedFrom, {
          to: normalizedTo,
        });
        if (!result.success) {
          return apiError(reply, 400, ErrorCodes.FILE_OPERATION_FAILED, result.error || "Failed to copy");
        }
        notifyFileChange(server.id, server.status, 'copy', undefined, normalizedFrom, normalizedTo);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Prefer shared tunnel mapping; keep route-specific fallback message.
        if (message.includes("timed out") || message.includes("Too many pending") || message.includes("queue full")) {
          return replyTunnelError(reply, error);
        }
        return apiError(reply, 400, ErrorCodes.FILE_OPERATION_FAILED, message || "Failed to copy");
      }

      await createAuditLog(userId, {
        action: "file.copy",
        resource: "server",
        resourceId: serverId,
        request,
        details: { from: normalizedFrom, to: normalizedTo },
      });

      return reply.send({ success: true, message: "Copied successfully" });
    }
  );

  // Delete server (must be stopped)
}
