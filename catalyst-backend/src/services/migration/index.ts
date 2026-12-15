/**
 * Migration Service — Orchestrates Pterodactyl → Catalyst migration
 */

import type { PrismaClient } from '../../generated/prisma/client.js';
import { PterodactylClient, PterodactylClientError} from "./pterodactyl-client.js";
import { EntityMapper} from "./entity-mapper.js";
import { MigrationStateManager } from "./migration-state.js";
import type { MigrationPhase } from "./types.js";
import { MIGRATION_PHASES } from "./types.js";
import { MigrationProvisioningPhases } from "./phases-provisioning.js";
export { filterPterodactylServersByScope } from "./phases-core.js";
import { captureSystemError } from "../../services/error-logger.js";
import { assertMigrationTargetUrl, resolveMigrationTlsConfig } from "../../lib/migration-url.js";

/** Never expose sourceKey / clientApiKey in admin API responses. */
export function redactMigrationJobSecrets<
  T extends { sourceKey?: string | null; config?: unknown },
>(job: T): T {
  const config =
    job.config && typeof job.config === "object"
      ? {
          ...(job.config as Record<string, unknown>),
          clientApiKey: (job.config as any).clientApiKey
            ? "********"
            : (job.config as any).clientApiKey ?? null,
        }
      : job.config;
  return {
    ...job,
    sourceKey: job.sourceKey ? "********" : job.sourceKey,
    config,
  };
}



export class MigrationService extends MigrationProvisioningPhases {
  private activeJobs = new Map<string, { cancelled: boolean }>();

  constructor(
    prisma: PrismaClient,
    logger: any,
    app?: any,
  ) {
    super(prisma, logger, app);
  }

  setApp(app: any) {
    this.app = app;
  }

  // ========================================================================
  // PUBLIC API
  // ========================================================================

  /**
   * Test connection to a Pterodactyl panel
   */
  async testConnection(url: string, key: string, clientApiKey?: string): Promise<{
    success: boolean;
    version?: string;
    stats?: {
      locations: number;
      nodes: number;
      nests: number;
      users: number;
      servers: number;
    };
    nodesList?: import("./pterodactyl-client.js").MigrationPreviewNode[];
    serversList?: import("./pterodactyl-client.js").MigrationPreviewServer[];
    error?: string;
  }> {
    // Certificate verification is on by default; self-signed panels require
    // an explicit SHA-256 pin (MIGRATION_TLS_PINNED_FINGERPRINT).
    const targetUrl = (await assertMigrationTargetUrl(url)).toString();
    const tls = resolveMigrationTlsConfig();
    const client = new PterodactylClient(
      targetUrl,
      key,
      this.logger,
      clientApiKey,
      tls.rejectUnauthorized,
      tls.pinnedCertificateSha256 ?? undefined,
    );

    try {
      const connResult = await client.testConnection();
      if (!connResult.success) {
        return connResult;
      }

      // Get preview with lists
      const preview = await client.getPreview();
      return {
        success: true,
        version: connResult.version,
        stats: {
          locations: preview.locations,
          nodes: preview.nodes,
          nests: preview.nests,
          users: preview.users,
          servers: preview.servers,
        },
        nodesList: preview.nodesList,
        serversList: preview.serversList,
      };
    } finally {
      client.close();
    }
  }

  /**
   * Start a new migration
   */
  async startMigration(jobId: string): Promise<void> {
    const state = new MigrationStateManager(this.prisma);
    const job = await state.getJob(jobId);
    if (!job) throw new Error(`Migration job ${jobId} not found`);
    if (job.status === "running") throw new Error("Migration already running");

    const config = job.config as any;
    const activeFlag = { cancelled: false };
    this.activeJobs.set(jobId, activeFlag);

    try {
      // Atomic claim — a second instance attempting the same start loses
      // this claim and aborts instead of running the phases concurrently.
      const claimed = await state.startJob(jobId);
      if (!claimed) {
        throw new Error("Migration already running");
      }
      this.logger.info({ jobId, url: job.sourceUrl }, "Starting migration");

      // Create client — decrypt source keys if they were encrypted at rest.
      const { decryptSecretValue } = await import("../backup-credentials.js");
      const sourceKey = (decryptSecretValue(job.sourceKey) as string) || job.sourceKey;
      const clientApiKeyRaw = config.clientApiKey
        ? (decryptSecretValue(config.clientApiKey) as string) || config.clientApiKey
        : undefined;
      const targetUrl = (await assertMigrationTargetUrl(job.sourceUrl)).toString();
      const tls = resolveMigrationTlsConfig();
      const client = new PterodactylClient(
        targetUrl,
        sourceKey,
        this.logger,
        clientApiKeyRaw,
        tls.rejectUnauthorized,
        tls.pinnedCertificateSha256 ?? undefined,
      );

      try {
        await this.runMigration(jobId, client, config, state, activeFlag, job.bypassToken);
      } finally {
        client.close();
      }
    } catch (err: any) {
      captureSystemError({ level: 'error', component: 'MigrationService', message: `Migration failed: ${err.message}`, stack: err?.stack, metadata: { jobId } }).catch(() => {});
      this.logger.error({ jobId, error: err.message }, "Migration failed");
      await state.updateJobStatus(jobId, "failed", err.message);
      this.emit("error", { jobId, phase: "validate" as MigrationPhase, error: err.message });
    } finally {
      this.activeJobs.delete(jobId);
    }
  }

  async pauseMigration(jobId: string): Promise<void> {
    const active = this.activeJobs.get(jobId);
    if (active) active.cancelled = true;
    const state = new MigrationStateManager(this.prisma);
    await state.updateJobStatus(jobId, "paused");
  }

  async resumeMigration(jobId: string): Promise<void> {
    const state = new MigrationStateManager(this.prisma);
    const job = await state.getJob(jobId);
    if (!job) throw new Error(`Migration job ${jobId} not found`);
    if (job.status !== "paused" && job.status !== "failed") {
      throw new Error(`Cannot resume job in status: ${job.status}`);
    }

    const config = job.config as any;
    const activeFlag = { cancelled: false };
    this.activeJobs.set(jobId, activeFlag);

    try {
      await state.updateJobStatus(jobId, "running");
      // Migration often targets panels with self-signed certs — explicitly opt out of strict validation
      const { decryptSecretValue } = await import("../backup-credentials.js");
      const sourceKey = (decryptSecretValue(job.sourceKey) as string) || job.sourceKey;
      const clientApiKeyRaw = config.clientApiKey
        ? (decryptSecretValue(config.clientApiKey) as string) || config.clientApiKey
        : undefined;
      const targetUrl = (await assertMigrationTargetUrl(job.sourceUrl)).toString();
      const tls = resolveMigrationTlsConfig();
      const client = new PterodactylClient(
        targetUrl,
        sourceKey,
        this.logger,
        clientApiKeyRaw,
        tls.rejectUnauthorized,
        tls.pinnedCertificateSha256 ?? undefined,
      );
      try {
        await this.runMigration(jobId, client, config, state, activeFlag, job.bypassToken);
      } finally {
        client.close();
      }
    } catch (err: any) {
      captureSystemError({ level: 'error', component: 'MigrationService', message: `Migration resume failed: ${err.message}`, stack: err?.stack, metadata: { jobId } }).catch(() => {});
      this.logger.error({ jobId, error: err.message }, "Migration resume failed");
      await state.updateJobStatus(jobId, "failed", err.message);
    } finally {
      this.activeJobs.delete(jobId);
    }
  }

  async cancelMigration(jobId: string): Promise<void> {
    const active = this.activeJobs.get(jobId);
    if (active) active.cancelled = true;
    const state = new MigrationStateManager(this.prisma);
    await state.updateJobStatus(jobId, "cancelled");
  }

  async getMigrationStatus(jobId: string) {
    const state = new MigrationStateManager(this.prisma);
    const job = await state.getJob(jobId);
    return job ? this.redactMigrationJob(job) : null;
  }

  async listMigrations(options: { page?: number; limit?: number } = {}) {
    const state = new MigrationStateManager(this.prisma);
    const jobs = await state.listJobs(options);
    return jobs.map((job) => this.redactMigrationJob(job));
  }

  /** Never expose sourceKey / clientApiKey in admin API responses. */
  private redactMigrationJob<T extends { sourceKey?: string | null; config?: unknown }>(job: T): T {
    return redactMigrationJobSecrets(job);
  }

  async retryStep(jobId: string, stepId: string): Promise<void> {
    const state = new MigrationStateManager(this.prisma);
    const job = await state.getJob(jobId);
    if (!job) throw new Error(`Migration job ${jobId} not found`);
    if (job.status !== "paused" && job.status !== "failed") {
      throw new Error("Job must be paused or failed to retry steps");
    }

    await state.resetStepForRetry(stepId);

    // Auto-resume the job
    await this.resumeMigration(jobId);
  }

  // ========================================================================
  // MIGRATION ORCHESTRATOR
  // ========================================================================

  private async runMigration(
    jobId: string,
    client: PterodactylClient,
    config: any,
    state: MigrationStateManager,
    activeFlag: { cancelled: boolean },
    bypassToken?: string | null
  ) {
    const mapper = new EntityMapper(this.prisma);

    // Pre-populate node map from explicit config mappings
    // nodeMappings: { pteroNodeId (string) -> catalystNodeId (string) }
    // serverMappings: { pteroServerId (string) -> catalystNodeId (string) }
    const nodeMappings = config.nodeMappings as Record<string, string> | undefined;
    const serverMappings = config.serverMappings as Record<string, string> | undefined;
    const scope = config.scope || 'full';

    if (nodeMappings) {
      for (const [pteroId, catalystId] of Object.entries(nodeMappings)) {
        mapper.nodeMap.set(Number(pteroId), catalystId);
      }
    }
    if (serverMappings) {
      // For per-server scope, we build a per-server node lookup.
      // Store in a separate map on the mapper instance.
      mapper.serverNodeMap = new Map(
        Object.entries(serverMappings).map(([pteroId, catalystId]) => [Number(pteroId), catalystId])
      );
    }

    // Build set of allowed Ptero server IDs based on scope
    const allowedPteroServerIds = new Set<number>();
    const allowedPteroNodeIds = new Set<number>();
    if (scope === 'full' && nodeMappings) {
      // Full scope: include all servers from mapped nodes
      for (const pteroNodeId of Object.keys(nodeMappings)) {
        allowedPteroNodeIds.add(Number(pteroNodeId));
      }
    } else if (scope === 'node' && nodeMappings) {
      for (const pteroNodeId of Object.keys(nodeMappings)) {
        allowedPteroNodeIds.add(Number(pteroNodeId));
      }
    } else if (scope === 'server' && serverMappings) {
      for (const pteroServerId of Object.keys(serverMappings)) {
        allowedPteroServerIds.add(Number(pteroServerId));
      }
    }
    config._allowedPteroServerIds = allowedPteroServerIds;
    config._allowedPteroNodeIds = allowedPteroNodeIds;

    // Determine which phases to run
    const phasesToRun: MigrationPhase[] = config.phases?.length
      ? (config.phases as MigrationPhase[])
      : [...MIGRATION_PHASES];

    // Check if resuming — find last completed phase
    const lastPhase = await state.getLastCompletedPhase(jobId) as MigrationPhase | null;
    let resumeFrom = 0;
    if (lastPhase) {
      const idx = phasesToRun.indexOf(lastPhase);
      this.logger.info({ jobId, lastPhase, idx, resumeFrom: idx + 1 }, "Resuming migration from phase");
      if (idx >= 0) resumeFrom = idx + 1;
    }
    this.logger.info({ jobId, resumeFrom, phasesToRun }, "Migration phases");

    let totalSteps = 0;
    let completedSteps = 0;
    let failedSteps = 0;

    for (let i = resumeFrom; i < phasesToRun.length; i++) {
      if (activeFlag.cancelled) {
        this.logger.info({ jobId, phase: phasesToRun[i] }, "Migration cancelled");
        return;
      }

      const phase = phasesToRun[i];
      this.logger.info({ jobId, phase }, `Starting phase: ${phase}`);
      this.emit("phaseStart", { jobId, phase });
      this.emit("log", { jobId, level: "info", message: `Starting phase: ${phase}`, phase });

      await state.updateJobProgress(jobId, phase, {
        total: totalSteps,
        completed: completedSteps,
        failed: failedSteps,
        skipped: 0,
      });

      try {
        const result = await this.runPhase(
          phase,
          jobId,
          client,
          mapper,
          state,
          config,
          activeFlag,
          bypassToken
        );

        totalSteps += result.total;
        completedSteps += result.completed;
        failedSteps += result.failed;

        this.logger.info({ jobId, phase, result }, `Phase ${phase} complete`);
        this.emit("phaseComplete", { jobId, phase });
        this.emit("log", {
          jobId,
          level: "info",
          message: `Phase ${phase} complete: ${result.completed}/${result.total} succeeded, ${result.failed} failed`,
          phase,
        });
      } catch (err: any) {
        captureSystemError({ level: 'error', component: 'MigrationService', message: `Phase ${phase} failed: ${err.message}`, stack: err?.stack, metadata: { jobId, phase } }).catch(() => {});
        this.logger.error({ jobId, phase, error: err.message }, `Phase ${phase} failed`);
        this.emit("error", { jobId, phase, error: err.message });

        if (err instanceof PterodactylClientError && err.code === "AUTH_FAILED") {
          // Fatal error — don't continue
          throw err;
        }
        // Non-fatal — continue to next phase
        failedSteps++;
      }

      await state.updateJobProgress(jobId, phase, {
        total: totalSteps,
        completed: completedSteps,
        failed: failedSteps,
        skipped: 0,
      });
    }

    // Mark as completed
    await state.updateJobStatus(jobId, "completed");
    this.emit("complete", { jobId });
    this.emit("log", {
      jobId,
      level: "info",
      message: `Migration complete: ${completedSteps}/${totalSteps} steps succeeded`,
    });
  }

  private async runPhase(
    phase: MigrationPhase,
    jobId: string,
    client: PterodactylClient,
    mapper: EntityMapper,
    state: MigrationStateManager,
    config: any,
    activeFlag: { cancelled: boolean },
    bypassToken?: string | null
  ): Promise<{ total: number; completed: number; failed: number }> {
    switch (phase) {
      case "validate":
        return this.phaseValidate(jobId, client, state);
      case "locations":
        return this.phaseLocations(jobId, client, mapper, state, activeFlag);
      case "templates":
        return this.phaseTemplates(jobId, client, mapper, state, activeFlag);
      case "users":
        return this.phaseUsers(jobId, client, mapper, state, activeFlag);
      case "servers":
        return this.phaseServers(jobId, client, mapper, state, config, activeFlag);
      case "subusers":
        return this.phaseSubusers(jobId, client, mapper, state, config, activeFlag);
      case "databases":
        return this.phaseDatabases(jobId, client, mapper, state, config, activeFlag);
      case "schedules":
        return this.phaseSchedules(jobId, client, mapper, state, config, activeFlag);
      case "backups":
        return this.phaseBackups(jobId, client, mapper, state, config, activeFlag);
      case "files":
        return this.phaseFiles(jobId, client, mapper, state, config, activeFlag, bypassToken);
      default:
        this.logger.warn({ phase }, "Unknown migration phase");
        return { total: 0, completed: 0, failed: 0 };
    }
  }

}
