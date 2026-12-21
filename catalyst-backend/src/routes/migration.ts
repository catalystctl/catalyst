/**
 * Migration API Routes — Admin endpoints for Pterodactyl → Catalyst migration
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { randomUUID } from "crypto";
import { prisma } from "../db.js";
import { buildPaginationMeta } from "../lib/pagination.js";
import { MigrationService } from "../services/migration/index.js";

import { serialize } from "../utils/serialize.js";
import { apiError } from "../lib/http-error.js";
import { hasGrant } from "../lib/permissions.js";
import { flatPrincipalPermission } from "../lib/rbac/principal.js";
import { requestRbacPrincipal } from "../lib/rbac/request.js";
import { ErrorCodes } from "../shared-types.js";
import { captureSystemError } from "../services/error-logger.js";
import { describeError } from "../utils/describe-error.js";
import { SERVER_CGROUP_MEMORY_SELECT, sumCgroupMemoryMb } from "../utils/java-memory.js";
import { assertMigrationTargetUrl, MigrationTargetError } from "../lib/migration-url.js";

// Singleton migration service
let migrationService: MigrationService | null = null;

function getMigrationService(logger: any, app?: any): MigrationService {
  // Always pass the latest app reference so file tunnel is accessible
  if (migrationService && app) {
    migrationService.setApp(app);
  }
  if (!migrationService) {
    migrationService = new MigrationService(prisma, logger, app);
  }
  return migrationService;
}

export async function migrationRoutes(app: FastifyInstance) {
  const logger = app.log;
  const authenticate = (app as any).authenticate;

  // Helper to check admin permission (runs after authenticate preHandler).
  // The attached request Principal is authoritative when present (exact
  // canonical match, intersected with the API-key ceiling); the flat-array
  // hasGrant path is the legacy/test fallback ('*' / admin.write pass
  // everything, admin.read passes read-class requirements). Reads use
  // 'settings.read' (design spec §13.12); writes use the migration.manage
  // delegation grant.
  const requireAdmin = (
    request: FastifyRequest,
    reply: FastifyReply,
    permission: 'settings.read' | 'migration.manage' = 'migration.manage',
  ) => {
    const principal = requestRbacPrincipal(request);
    const allowed = principal !== null
      ? flatPrincipalPermission(principal, permission)
      : hasGrant(request.user?.permissions ?? [], permission);
    if (!allowed) {
      apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Admin permission required");
      return false;
    }
    return true;
  };

  // Auth wrapper: authenticate + admin check
  const withAuth = { preHandler: authenticate };

  /**
   * GET /api/admin/migration/catalyst-nodes
   * List Catalyst nodes available as migration targets (online only)
   */
  app.get("/api/admin/migration/catalyst-nodes", { ...withAuth }, async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(requireAdmin(request, reply, 'settings.read'))) return reply;

    try {
      const nodes = await prisma.node.findMany({
        select: {
          id: true,
          name: true,
          hostname: true,
          publicAddress: true,
          isOnline: true,
          lastSeenAt: true,
          maxMemoryMb: true,
          location: { select: { name: true } },
          servers: { select: { id: true } },
        },
        orderBy: { name: "asc" },
      });

      const servers = await prisma.server.findMany({
        where: { nodeId: { in: nodes.map((node) => node.id) } },
        select: { nodeId: true, ...SERVER_CGROUP_MEMORY_SELECT },
      });
      const serversByNode = new Map<string, typeof servers>();
      for (const server of servers) {
        const nodeServers = serversByNode.get(server.nodeId) ?? [];
        nodeServers.push(server);
        serversByNode.set(server.nodeId, nodeServers);
      }

      const nodesWithUsage = nodes.map((node) => {
        const nodeServers = serversByNode.get(node.id) ?? [];
        return {
          id: node.id,
          name: node.name,
          hostname: node.hostname,
          isOnline: node.isOnline,
          lastSeenAt: node.lastSeenAt?.toISOString() ?? null,
          maxMemoryMb: node.maxMemoryMb,
          usedMemoryMb: sumCgroupMemoryMb(nodeServers),
          serverCount: node.servers.length,
          locationName: node.location?.name,
        };
      });

      return reply.send(serialize(nodesWithUsage));
    } catch (err: any) {
      return apiError(reply, 500, ErrorCodes.INTERNAL_ERROR, "Internal Server Error");
    }
  });

  /**
   * POST /api/admin/migration/test
   * Test Pterodactyl connection
   */
  app.post("/api/admin/migration/test", { ...withAuth }, async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(requireAdmin(request, reply))) return reply;

    const body = request.body as any;
    const { url, key, clientApiKey } = body;

    if (!url || !key) {
      return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Panel URL and API key are required");

    }

    let validatedUrl: string;
    try {
      validatedUrl = (await assertMigrationTargetUrl(url)).toString();
    } catch (err: any) {
      if (err instanceof MigrationTargetError) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, err.message);
      }
      throw err;
    }

    try {
      const service = getMigrationService(logger);
      const result = await service.testConnection(validatedUrl, key, clientApiKey);
      return reply.send(serialize(result));
    } catch (err: any) {
      captureSystemError({
        level: 'error',
        component: 'MigrationRoutes',
        message: err?.message || 'Migration test failed',
        stack: err?.stack,
        metadata: { context: 'migration_test' },
      }).catch(() => {});
      logger.error({ err }, "Migration test failed");
      return apiError(reply, 500, ErrorCodes.INTERNAL_ERROR, "Internal Server Error");
    }
  });

  /**
   * POST /api/admin/migration/start
   * Start a new migration
   *
   * Body: { url, key, clientApiKey, scope, nodeMappings, serverMappings }
   *   - key: Application API key (ptla_*)
   *   - clientApiKey: Client API key (ptlc_*) — required for backup/file migration
   *   - scope: "full" | "node" | "server"
   *   - nodeMappings: { [pteroNodeId]: catalystNodeId }
   *     Required for "full" and "node" scopes. Maps Ptero nodes to existing Catalyst nodes.
   *   - serverMappings: { [pteroServerId]: catalystNodeId }
   *     Required for "server" scope. Maps individual Ptero servers to Catalyst nodes.
   */
  app.post("/api/admin/migration/start", { ...withAuth }, async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(requireAdmin(request, reply))) return reply;

    const body = request.body as any;
    const { url, key, clientApiKey, scope, nodeMappings, serverMappings } = body;

    if (!url || !key) {
      return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Panel URL and API key are required");

    }

    let validatedUrl: string;
    try {
      validatedUrl = (await assertMigrationTargetUrl(url)).toString();
    } catch (err: any) {
      if (err instanceof MigrationTargetError) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, err.message);
      }
      throw err;
    }

    const migrationScope = scope || "full";
    if (!["full", "node", "server"].includes(migrationScope)) {
      return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "scope must be full, node, or server");

    }

    const mappings = nodeMappings || {};
    const srvMappings = serverMappings || {};

    // Validate mappings based on scope
    if (migrationScope === "full" || migrationScope === "node") {
      if (Object.keys(mappings).length === 0) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "nodeMappings is required — map each Pterodactyl node to a Catalyst node");

      }
    }
    if (migrationScope === "server") {
      if (Object.keys(srvMappings).length === 0) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "serverMappings is required — map each Pterodactyl server to a Catalyst node");

      }
    }

    // Validate all target Catalyst nodes exist and are online
    const allTargetNodeIds = new Set<string>();
    for (const catalystId of Object.values(mappings)) allTargetNodeIds.add(String(catalystId));
    for (const catalystId of Object.values(srvMappings)) allTargetNodeIds.add(String(catalystId));

    const targetNodes = await prisma.node.findMany({
      where: { id: { in: [...allTargetNodeIds] } },
      select: { id: true, name: true, isOnline: true },
    });

    const offlineTargets = targetNodes.filter((n) => !n.isOnline);
    if (offlineTargets.length > 0) {
      return reply.status(400).send({
        error: "Target Catalyst nodes must be online before migration",
        code: ErrorCodes.MIGRATION_TARGET_NODES_OFFLINE,
        offlineNodes: offlineTargets.map((n) => ({ id: n.id, name: n.name })),
      });

    }

    const missingIds = [...allTargetNodeIds].filter((id) => !targetNodes.some((n) => n.id === id));
    if (missingIds.length > 0) {
      return apiError(reply, 400, ErrorCodes.MIGRATION_TARGET_NODES_NOT_FOUND, "One or more target Catalyst nodes do not exist");

    }

    try {
      // Check if there's already a running migration
      const activeJob = await prisma.migrationJob.findFirst({
        where: { status: { in: ["pending", "running", "validating"] } },
      });
      if (activeJob) {
        return reply.status(409).send({
          error: "A migration is already in progress",
          code: ErrorCodes.MIGRATION_IN_PROGRESS,
          jobId: activeJob.id,
        });

      }

      // Re-check under the assumption that a concurrent creator may have
      // just inserted: if another active job appeared, fail closed with 409.
      const recheck = await prisma.migrationJob.findFirst({
        where: { status: { in: ["pending", "running", "validating"] } },
      });
      if (recheck) {
        return reply.status(409).send({
          error: "A migration is already in progress",
          code: ErrorCodes.MIGRATION_IN_PROGRESS,
          jobId: recheck.id,
        });

      }

      // Create migration job with a bypass token for file-tunnel size limits
      const bypassToken = randomUUID();
      // Source API keys are encrypted at rest; without the encryption key
      // the job could not be stored, so fail fast with 400 instead of 500.
      const { encryptSecretValue, isCredentialEncryptionConfigured } = await import("../services/backup-credentials.js");
      if (!isCredentialEncryptionConfigured()) {
        return apiError(reply, 400, ErrorCodes.CREDENTIAL_ENCRYPTION_KEY_MISSING, "Migration credentials cannot be stored: BACKUP_CREDENTIALS_ENCRYPTION_KEY is not configured");

      }
      // Encrypt source API key at rest; always redact in list/status API
      // responses (see MigrationService redaction).
      const storedSourceKey = (encryptSecretValue(key) as string) || key;
      const storedClientKey = clientApiKey
        ? ((encryptSecretValue(clientApiKey) as string) || clientApiKey)
        : null;
      const job = await prisma.migrationJob.create({
        data: {
          sourceUrl: validatedUrl,
          sourceKey: storedSourceKey,
          bypassToken,
          config: {
            scope: migrationScope,
            nodeMappings: mappings,
            serverMappings: srvMappings,
            clientApiKey: storedClientKey,
            phases: [],
            dryRun: false,
          },
          status: "pending",
          progress: {
            total: 0,
            completed: 0,
            failed: 0,
            skipped: 0,
          },
        },
      });

      // Post-hoc race guard: two concurrent creators can both pass the
      // pre-checks. If more than one active job exists, the newer one loses.
      const rivals = await prisma.migrationJob.findMany({
        where: { status: { in: ["pending", "running", "validating"] } },
        orderBy: { createdAt: "asc" },
        select: { id: true },
      });
      if (rivals.length > 1 && rivals[0].id !== job.id) {
        await prisma.migrationJob.delete({ where: { id: job.id } }).catch(() => {});
        return reply.status(409).send({
          error: "A migration is already in progress",
          code: ErrorCodes.MIGRATION_IN_PROGRESS,
          jobId: rivals[0].id,
        });

      }

      // Notify admin SSE subscribers immediately so Migration UI updates without poll.
      try {
        const { getWsGateway } = await import("../websocket/gateway.js");
        const gateway = getWsGateway();
        gateway?.pushToAdminSubscribers?.("migration_job_updated", {
          type: "migration_job_updated",
          jobId: job.id,
          status: job.status,
          currentPhase: job.currentPhase,
          progress: job.progress,
          timestamp: new Date().toISOString(),
        });
      } catch {
        /* non-fatal */
      }

      // Start migration asynchronously
      const service = getMigrationService(logger, app);
      service.startMigration(job.id).catch(async (err) => {
        logger.error({ jobId: job.id, err }, "Migration failed to start");
        captureSystemError({
          level: 'error',
          component: 'MigrationService',
          message: `Migration failed to start: ${job.id}`,
          stack: err instanceof Error ? err.stack : undefined,
          metadata: { jobId: job.id },
        }).catch(() => {});
        // Mark the job as failed so it doesn't block future migrations
        try {
          await prisma.migrationJob.update({
            where: { id: job.id },
            data: { status: "failed", error: err.message || "Failed to start migration" },
          });
          const { getWsGateway } = await import("../websocket/gateway.js");
          getWsGateway()?.pushToAdminSubscribers?.("migration_job_updated", {
            type: "migration_job_updated",
            jobId: job.id,
            status: "failed",
            error: err.message || "Failed to start migration",
            timestamp: new Date().toISOString(),
          });
        } catch (updateErr) {
          logger.error({ jobId: job.id, err: updateErr }, "Failed to update job status after start error");
          captureSystemError({
            level: 'error',
            component: 'MigrationService',
            message: 'Failed to update job status after start error',
            stack: updateErr instanceof Error ? updateErr.stack : undefined,
            metadata: { jobId: job.id },
          }).catch(() => {});
        }
      });

      return reply.send({ jobId: job.id });
    } catch (err: any) {
      logger.error({ err }, "Failed to start migration");
      captureSystemError({
        level: 'error',
        component: 'MigrationService',
        message: describeError(err) || 'Failed to start migration',
        stack: err.stack,
        metadata: { route: '/api/admin/migration' },
      }).catch(() => {});
      return apiError(reply, 500, ErrorCodes.INTERNAL_ERROR, err.message || "Failed to start migration");
    }
  });

  /**
   * GET /api/admin/migration
   * List all migration jobs
   */
  app.get("/api/admin/migration", { ...withAuth }, async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(requireAdmin(request, reply, 'settings.read'))) return reply;

    try {
      const { page, limit } = (request.query ?? {}) as { page?: string | number; limit?: string | number };
      const service = getMigrationService(logger);
      const jobs = await service.listMigrations({ page: Number(page) || 1, limit: Number(limit) || 50 });
      return reply.send(serialize(jobs));
    } catch (err: any) {
      return apiError(reply, 500, ErrorCodes.INTERNAL_ERROR, "Internal Server Error");
    }
  });

  /**
   * GET /api/admin/migration/:jobId
   * Get migration job status
   */
  app.get("/api/admin/migration/:jobId", { ...withAuth }, async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(requireAdmin(request, reply, 'settings.read'))) return reply;

    const { jobId } = request.params as any;

    try {
      const service = getMigrationService(logger);
      const job = await service.getMigrationStatus(jobId);
      if (!job) {
        return apiError(reply, 404, ErrorCodes.MIGRATION_NOT_FOUND, "Migration job not found");

      }
      return reply.send(serialize(job));
    } catch (err: any) {
      return apiError(reply, 500, ErrorCodes.INTERNAL_ERROR, "Internal Server Error");
    }
  });

  /**
   * POST /api/admin/migration/:jobId/pause
   */
  app.post("/api/admin/migration/:jobId/pause", { ...withAuth }, async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(requireAdmin(request, reply))) return reply;

    const { jobId } = request.params as any;

    try {
      const service = getMigrationService(logger);
      await service.pauseMigration(jobId);
      return reply.send({ success: true });
    } catch (err: any) {
      return apiError(reply, 500, ErrorCodes.INTERNAL_ERROR, "Internal Server Error");
    }
  });

  /**
   * POST /api/admin/migration/:jobId/resume
   */
  app.post("/api/admin/migration/:jobId/resume", { ...withAuth }, async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(requireAdmin(request, reply))) return reply;

    const { jobId } = request.params as any;

    try {
      const service = getMigrationService(logger);
      await service.resumeMigration(jobId);
      return reply.send({ success: true });
    } catch (err: any) {
      return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, err.message);
    }
  });

  /**
   * POST /api/admin/migration/:jobId/cancel
   */
  app.post("/api/admin/migration/:jobId/cancel", { ...withAuth }, async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(requireAdmin(request, reply))) return reply;

    const { jobId } = request.params as any;

    try {
      const service = getMigrationService(logger);
      await service.cancelMigration(jobId);
      return reply.send({ success: true });
    } catch (err: any) {
      return apiError(reply, 500, ErrorCodes.INTERNAL_ERROR, "Internal Server Error");
    }
  });

  /**
   * GET /api/admin/migration/:jobId/steps
   * Get steps for a migration job
   */
  app.get("/api/admin/migration/:jobId/steps", {
    ...withAuth,
    schema: {
      summary: "List migration steps",
      description: "List steps for a migration job with page/limit pagination.",
      tags: ["Migration"],
      querystring: {
        type: "object",
        properties: {
          phase: { type: "string" },
          status: { type: "string" },
          page: { type: "integer", minimum: 1, maximum: 100000, default: 1 },
          limit: { type: "integer", minimum: 1, maximum: 100, default: 50 },
        },
      },
      response: { 200: { type: "object", additionalProperties: true } },
    },
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(requireAdmin(request, reply, 'settings.read'))) return reply;

    const { jobId } = request.params as any;
    const query = request.query as { phase?: string; status?: string; page?: number; limit?: number };

    try {
      const where: any = { jobId };
      if (query.phase) where.phase = query.phase;
      if (query.status) where.status = query.status;

      // The querystring schema coerces and validates page/limit (400 on bad
      // input), so Prisma can never receive NaN skip/take values.
      const pageNum = Math.max(1, Math.floor(Number(query.page ?? 1)) || 1);
      const limitNum = Math.min(100, Math.max(1, Math.floor(Number(query.limit ?? 50)) || 50));

      const [steps, total] = await Promise.all([
        prisma.migrationStep.findMany({
          where,
          orderBy: [{ phase: "asc" }, { startedAt: "asc" }],
          skip: (pageNum - 1) * limitNum,
          take: limitNum,
        }),
        prisma.migrationStep.count({ where }),
      ]);

      return reply.send(serialize({
        steps,
        pagination: buildPaginationMeta(pageNum, limitNum, total),
      }));
    } catch (err: any) {
      request.log.error({ err }, "Failed to list migration steps");
      return apiError(reply, 500, ErrorCodes.INTERNAL_ERROR, "Internal Server Error");
    }
  });

  /**
   * POST /api/admin/migration/:jobId/retry/:stepId
   * Retry a failed step
   */
  app.post("/api/admin/migration/:jobId/retry/:stepId", { ...withAuth }, async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(requireAdmin(request, reply))) return reply;

    const { jobId, stepId } = request.params as any;

    try {
      const step = await prisma.migrationStep.findUnique({
        where: { id: stepId },
      });

      if (!step || step.jobId !== jobId) {
        return apiError(reply, 404, ErrorCodes.MIGRATION_STEP_NOT_FOUND, "Step not found");

      }

      if (step.status !== "failed") {
        return apiError(reply, 400, ErrorCodes.MIGRATION_STEP_NOT_RETRYABLE, "Only failed steps can be retried");

      }

      const service = getMigrationService(logger);
      await service.retryStep(jobId, stepId);
      return reply.send({ success: true });
    } catch (err: any) {
      return apiError(reply, 500, ErrorCodes.INTERNAL_ERROR, "Internal Server Error");
    }
  });
}
