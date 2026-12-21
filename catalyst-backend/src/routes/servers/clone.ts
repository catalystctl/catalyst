import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { prisma } from "../../db.js";
import { createAuditLog } from '../../middleware/audit.js';
import { canAccessServer, captureSystemError, serverCloneSchema, ServerState, validateRequestBody, withConnectionInfo } from './_helpers.js';
import { canCreateServerOn, canPanel, canServer, effectiveServerPermissions, mayHaveServerPermission } from "../../lib/rbac/check.js";
import { flatPrincipalPermission } from "../../lib/rbac/principal.js";
import { resolveRequestPrincipal } from "../../lib/rbac/request.js";
import { emitServerOperationProgress } from "../../lib/server-operation-progress.js";
import { apiError } from "../../lib/http-error.js";
import { ErrorCodes } from "../../shared-types.js";
import {
  assertPlanHasNoBlockers,
  buildClonePlan,
  cloneFingerprint,
  copyCloneData,
  loadCloneSource,
  persistClone,
  resolveCloneMode,
  startCloneInstall,
  storeClonePreflight,
  storeCloneProvenance,
  takeClonePreflight,
  getCloneProvenance,
  ClonePlanError,
  type CloneAuth,
  type CloneProbe,
  type CloneRequest,
} from "../../services/server-clone.js";
import { serverClonePreflightSchema } from "../../lib/validation.js";
import {
  claimIdempotency,
  completeIdempotency,
  fingerprintRequest,
  getIdempotency,
  releaseIdempotency,
} from "../../lib/idempotency.js";
import { clearServerListCache, routeLifecycleToClients } from './core-shared.js';

export async function cloneRoutes(app: FastifyInstance) {
/**
 * Authorization context for clone plan resolution. Mirrors the gates the
 * create/transfer routes apply so preflight and submit agree.
 */
async function buildCloneAuth(
  request: FastifyRequest,
  source: { id: string; ownerId: string; nodeId: string },
  targetNodeId: string,
): Promise<CloneAuth> {
  const userId = request.user.userId;
  const principal = await resolveRequestPrincipal(request);
  const sourceTarget = { id: source.id, nodeId: source.nodeId, ownerId: source.ownerId };
  // Admin-tier capabilities (suspended-source clone, backup-credential copy,
  // undeclared environment keys) keep the legacy admin.write equivalence,
  // evaluated on the compiled principal so the API-key ceiling applies.
  const isAdmin = flatPrincipalPermission(principal, 'admin.write');
  const canCreate = canCreateServerOn(principal, targetNodeId);
  return {
    userId,
    // Cloning creates a server on the target node: panel server.create OR
    // node.create_servers on that node.
    canCreate,
    // Assigning a different owner is a panel user.create capability.
    canSetOwner: canPanel(principal, 'user.create'),
    // Cross-node cloning follows the canonical migrate permission. The
    // legacy adapter expands server.transfer to server.migrate for old roles.
    canTransfer: canServer(principal, 'server.migrate', sourceTarget),
    canManageSuspended: isAdmin,
    canSetArbitraryEnvironment: isAdmin,
    // Target reachability is deliberately the same creation rule, not a
    // separate node-management grant.
    canAccessTargetNode: canCreate,
    canReadFiles: canServer(principal, 'file.read', sourceTarget),
    canShare: canServer(principal, 'server.share', sourceTarget),
    canSchedule: canServer(principal, 'server.schedule', sourceTarget),
    canCopyDatabases:
      canServer(principal, 'database.read', sourceTarget) &&
      canServer(principal, 'database.create', sourceTarget),
    canManageMods: canServer(principal, 'mods.manage', sourceTarget),
    // This is the user ∧ key effective set on the concrete source. It is used
    // to ensure copied shares and role links cannot grant new privileges.
    sourcePermissions: [...effectiveServerPermissions(principal, sourceTarget)],
  };
}

// Clone reads the source configuration and retry overwrites the target's
// files. Keep those checks separate from the global clone gate so a narrow
// share cannot ride a clone grant held for another server. canAccessServer
// resolves the request principal and intersects the API-key ceiling inside
// canServer, so no separate key-scope gate is needed here.
async function canReadCloneSource(
  request: FastifyRequest,
  source: { id: string; ownerId: string; nodeId: string },
): Promise<boolean> {
  return canAccessServer(
    request.user.userId,
    { id: source.id, ownerId: source.ownerId, nodeId: source.nodeId },
    request.user,
    'server.read',
  );
}

async function canReadCloneFiles(
  request: FastifyRequest,
  source: { id: string; ownerId: string; nodeId: string },
): Promise<boolean> {
  return canAccessServer(
    request.user.userId,
    { id: source.id, ownerId: source.ownerId, nodeId: source.nodeId },
    request.user,
    'file.read',
  );
}

async function canWriteCloneTarget(
  request: FastifyRequest,
  target: { id: string; ownerId: string; nodeId: string },
): Promise<boolean> {
  return canAccessServer(
    request.user.userId,
    { id: target.id, ownerId: target.ownerId, nodeId: target.nodeId },
    request.user,
    'file.write',
  );
}

/**
 * Conservative pre-load gate. The concrete source check after loading remains
 * authoritative; this gate only avoids reading a source for callers who could
 * not clone anything. Targeted grants must pass here too, and ownership is
 * potential access for a session user but never a scoped-key bypass.
 */
async function cloneGlobalGates(request: FastifyRequest): Promise<{
  canClone: boolean;
  isAdmin: boolean;
}> {
  const principal = await resolveRequestPrincipal(request);
  const explicitOrTargeted = mayHaveServerPermission(principal, 'server.clone', false);
  const keyAwarePotential = mayHaveServerPermission(principal, 'server.clone', true);
  let canClone = explicitOrTargeted;
  if (!canClone && principal.key !== null) {
    // For a scoped key, keyAwarePotential includes the user's ownership
    // potential and requires the key to cover clone on some target.
    canClone = keyAwarePotential;
  } else if (!canClone && keyAwarePotential) {
    // ownerImplicit is intentionally potential for every active user, so a
    // session needs an actual owned row to pass this pre-load gate. The
    // target-aware check below still decides the requested source.
    canClone = (await prisma.server.findFirst({
      where: { ownerId: request.user.userId },
      select: { id: true },
    })) !== null;
  }
  return {
    canClone,
    isAdmin: flatPrincipalPermission(principal, 'admin.write'),
  };
}

function numberOrNull(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Ask the target agent for the source data size and the node's free space.
 * Best-effort: a missing agent or timeout yields nulls and the plan downgrades
 * the disk check to a warning.
 */
async function probeCloneSizes(
  gateway: any,
  source: { id: string; uuid: string; nodeId: string },
  targetNodeId: string,
): Promise<CloneProbe> {
  const empty: CloneProbe = { sourceBytes: null, targetFreeBytes: null };
  if (!gateway || typeof gateway.requestFromAgent !== 'function') return empty;

  const targetNode = await prisma.node.findUnique({
    where: { id: targetNodeId },
    select: { serverDataDir: true },
  });

  const ask = async (nodeId: string, message: Record<string, unknown>): Promise<any | null> => {
    try {
      const result = await gateway.requestFromAgent(
        nodeId,
        { type: 'clone_preflight', requestId: crypto.randomUUID(), serverId: source.id, ...message },
        12000,
      );
      return result?.success ? result : null;
    } catch {
      /* probe is advisory */
      return null;
    }
  };

  // The source data directory only exists on the source node, and the free
  // space that matters is on the target node — for a cross-node clone these are
  // two different machines, so each measurement has to be asked of its own node.
  const [sourceProbe, targetProbe] = await Promise.all([
    ask(source.nodeId, { sourceServerUuid: source.uuid }),
    ask(targetNodeId, {
      sourceServerUuid: source.uuid,
      targetServerDataDir: targetNode?.serverDataDir || '/var/lib/catalyst/servers',
    }),
  ]);

  return {
    sourceBytes: numberOrNull(sourceProbe?.sourceBytes),
    targetFreeBytes: numberOrNull(targetProbe?.targetFreeBytes),
  };
}

/** Translate a `ClonePlanError` (or a generic failure) into an API response. */
function replyCloneError(reply: FastifyReply, error: any) {
  if (error instanceof ClonePlanError) {
    return apiError(reply, error.status, error.code as any, error.message, { params: error.params });
  }
  throw error;
}

/**
 * Full-clone data copy. Shared by the clone submit route and the retry route so
 * a failed copy can be re-run without recreating the server. Fire-and-forget:
 * the caller has already replied.
 */
async function runCloneFileCopy(args: {
  app: FastifyInstance;
  request: FastifyRequest;
  userId: string;
  cloneServerId: string;
  cloneUuid: string;
  source: { id: string; uuid: string; nodeId: string; name: string };
  targetNode: { id: string; name: string; serverDataDir: string | null };
  gateway: any;
}): Promise<void> {
  const { app, request, userId, cloneServerId, cloneUuid, source, targetNode, gateway } = args;
  const startedAt = Date.now();

  try {
    const result = await copyCloneData({
      source: { id: source.id, uuid: source.uuid, nodeId: source.nodeId },
      cloneUuid,
      targetNodeId: targetNode.id,
      targetServerDataDir: targetNode.serverDataDir || '/var/lib/catalyst/servers',
      gateway,
      onStage: (stage, progress) => {
        emitServerOperationProgress((app as any).wsGateway, {
          serverId: cloneServerId,
          operation: 'clone',
          stage,
          progress,
          state: ServerState.CLONING,
        });
      },
    });

    await prisma.server.update({
      where: { id: cloneServerId },
      data: { status: ServerState.STOPPED },
    });
    await prisma.serverLog.create({
      data: {
        serverId: cloneServerId,
        stream: 'system',
        data: `File copy complete${result.bytes ? ` (${result.bytes} bytes)` : ''}. The server is ready to start.`,
      },
    });

    const doneGateway = (app as any).wsGateway;
    // routeToClients also feeds the global stream, so per-server viewers get it.
    routeLifecycleToClients(doneGateway, cloneServerId, {
      type: 'server_state_update',
      serverId: cloneServerId,
      state: ServerState.STOPPED,
    });
    emitServerOperationProgress(doneGateway, {
      serverId: cloneServerId,
      operation: 'clone',
      stage: 'Clone complete',
      progress: 100,
      state: ServerState.STOPPED,
    });

    await createAuditLog(userId, {
      action: 'server.clone.completed',
      resource: 'server',
      resourceId: cloneServerId,
      request,
      details: { mode: 'full', bytes: result.bytes, durationMs: Date.now() - startedAt },
    });
  } catch (err: any) {
    // Keep the row so the user can inspect, retry or delete it. The row may
    // already be gone (deleted while the copy ran), and this runs fire-and-
    // forget: an unhandled rejection here would take the backend down.
    try {
      await prisma.server.update({
        where: { id: cloneServerId },
        data: { status: ServerState.STOPPED },
      });
      await prisma.serverLog.create({
        data: {
          serverId: cloneServerId,
          stream: 'system',
          data: `File copy failed: ${err.message}. The server was created but files were not copied. Retry or delete it.`,
        },
      });
    } catch {
      // Clone row deleted during the copy — nothing left to mark.
    }

    const failGateway = (app as any).wsGateway;
    routeLifecycleToClients(failGateway, cloneServerId, {
      type: 'server_state_update',
      serverId: cloneServerId,
      state: ServerState.STOPPED,
    });
    if (failGateway?.routeToClients) {
      void failGateway
        .routeToClients(cloneServerId, {
          type: 'clone_failed',
          serverId: cloneServerId,
          code: ErrorCodes.CLONE_FILE_COPY_FAILED,
          message: err.message,
        })
        .catch(() => {});
    }
    captureSystemError({
      level: 'error',
      component: 'CloneFiles',
      message: `File copy failed for clone ${cloneServerId}: ${err.message}`,
    }).catch(() => {});
  }
}



  // ─────────────────────────────────────────────────────────────────────────
  // Server cloning
  //
  // Two phases: `clone/preflight` resolves everything and returns the
  // node-specific change set; `clone` writes it. A cross-node clone must
  // present the preflight id, so the reviewer's confirmation is enforced
  // server-side instead of being trusted from the client.
  // ─────────────────────────────────────────────────────────────────────────

  app.post(
    "/:serverId/clone/preflight",
    { schema: { summary: "Check clone prerequisites", description: "Check clone prerequisites.", tags: ["Core"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], preHandler: [validateRequestBody(serverClonePreflightSchema)] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const body = request.body as any;
      const userId = request.user.userId;

      const gates = await cloneGlobalGates(request);
      if (!gates.canClone) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions to create a server');
      }
      if (body.copyBackupCredentials && !gates.isAdmin) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Only administrators may copy backup credentials');
      }

      const source = await loadCloneSource(serverId);
      if (!source) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, 'Source server not found');
      }
      if (!(await canAccessServer(userId, { id: source.id, ownerId: source.ownerId, nodeId: source.nodeId }, request.user, "server.clone")) || !(await canReadCloneSource(request, source))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Cannot access source server');
      }

      const auth = await buildCloneAuth(request, source, body.targetNodeId);
      const raw: CloneRequest = {
        mode: body.mode,
        name: body.name,
        description: body.description,
        targetNodeId: body.targetNodeId,
        allocationId: body.allocationId,
        networkMode: body.networkMode,
        ownerId: body.ownerId,
        allocatedMemoryMb: body.allocatedMemoryMb,
        allocatedCpuCores: body.allocatedCpuCores,
        allocatedDiskMb: body.allocatedDiskMb,
        allocatedSwapMb: body.allocatedSwapMb,
        ioWeight: body.ioWeight,
        backupAllocationMb: body.backupAllocationMb,
        databaseAllocation: body.databaseAllocation,
        environment: body.environment,
        backupStorageMode: body.backupStorageMode,
        copyBackupCredentials: body.copyBackupCredentials,
        includeAccess: body.includeAccess,
        includeRoleGrants: body.includeRoleGrants,
        includeScheduledTasks: body.includeScheduledTasks,
        includeDatabases: body.includeDatabases,
        includeInstalledMods: body.includeInstalledMods,
      };

      try {
        // Only a full clone copies files, so only a full clone needs the disk
        // measurement. Skipping it for configuration clones keeps preflight
        // instant and independent of a slow or older agent.
        const probe =
          body.mode === 'full'
            ? await probeCloneSizes((app as any).wsGateway, source, body.targetNodeId)
            : { sourceBytes: null, targetFreeBytes: null };
        const plan = await buildClonePlan({ source, raw, auth, probe });
        const stored = await storeClonePreflight(plan, userId);
        return reply.send({ success: true, data: stored });
      } catch (error: any) {
        return replyCloneError(reply, error);
      }
    }
  );

  app.post(
    "/:serverId/clone",
    { schema: { summary: "Clone a server", description: "Clone a server.", tags: ["Core"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 201: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], preHandler: [validateRequestBody(serverCloneSchema)] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const body = request.body as any;
      const userId = request.user.userId;
      const mode = resolveCloneMode(body);

      // Idempotency: a retried submit with the same Idempotency-Key must not
      // create a second server. The claim is taken before any write and
      // released again if the request fails before it produces a result.
      const idempotencyKey = request.headers['idempotency-key'];
      const idempotencyScope = `server.clone:${userId}:${serverId}`;
      let idempotencyHash: string | null = null;
      if (typeof idempotencyKey === 'string' && idempotencyKey.length > 0) {
        idempotencyHash = fingerprintRequest([userId, serverId, idempotencyKey]);
        const existing = await getIdempotency(idempotencyScope, idempotencyHash);
        if (existing && existing !== 'claimed') {
          try {
            return reply.status(201).send(JSON.parse(existing));
          } catch {
            /* fall through and re-create */
          }
        }
        const claimed = await claimIdempotency(idempotencyScope, idempotencyHash);
        if (!claimed) {
          const settled = await getIdempotency(idempotencyScope, idempotencyHash);
          if (settled && settled !== 'claimed') {
            try {
              return reply.status(201).send(JSON.parse(settled));
            } catch {
              /* fall through */
            }
          }
          return apiError(reply, 409, ErrorCodes.CLONE_PREFLIGHT_REQUIRED, 'A clone with this idempotency key is already in progress');
        }
      }

      const releaseCloneClaim = async () => {
        if (idempotencyHash) await releaseIdempotency(idempotencyScope, idempotencyHash);
      };

      // Cloning creates a new server. The conservative pre-load gate accepts
      // targeted grants and actual ownership; the source access check below
      // authorizes the concrete server and intersects the API-key ceiling.
      const gates = await cloneGlobalGates(request);
      if (!gates.canClone) {
        await releaseCloneClaim();
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions to create a server');
      }
      if (body.copyBackupCredentials && !gates.isAdmin) {
        await releaseCloneClaim();
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Only administrators may copy backup credentials');
      }

      const source = await loadCloneSource(serverId);
      if (!source) {
        await releaseCloneClaim();
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, 'Source server not found');
      }
      if (!(await canAccessServer(userId, { id: source.id, ownerId: source.ownerId, nodeId: source.nodeId }, request.user, "server.clone")) || !(await canReadCloneSource(request, source))) {
        await releaseCloneClaim();
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Cannot access source server');
      }

      // `targetNodeId` is the preflight field name; accept it as an alias so a
      // client that reuses the reviewed payload submits to the node it reviewed.
      const targetNodeId = body.nodeId ?? body.targetNodeId ?? source.nodeId;
      const auth = await buildCloneAuth(request, source, targetNodeId);
      const raw: CloneRequest = {
        mode,
        name: body.name,
        description: body.description,
        targetNodeId,
        allocationId: body.allocationId,
        networkMode: body.networkMode,
        ownerId: body.ownerId,
        allocatedMemoryMb: body.allocatedMemoryMb,
        allocatedCpuCores: body.allocatedCpuCores,
        allocatedDiskMb: body.allocatedDiskMb,
        allocatedSwapMb: body.allocatedSwapMb,
        ioWeight: body.ioWeight,
        backupAllocationMb: body.backupAllocationMb,
        databaseAllocation: body.databaseAllocation,
        environment: body.environment,
        backupStorageMode: body.backupStorageMode,
        copyBackupCredentials: body.copyBackupCredentials,
        includeAccess: body.includeAccess,
        includeRoleGrants: body.includeRoleGrants,
        includeScheduledTasks: body.includeScheduledTasks,
        includeDatabases: body.includeDatabases,
        includeInstalledMods: body.includeInstalledMods,
      };

      const crossNode = targetNodeId !== source.nodeId;
      const acknowledgedWarnings: string[] = body.acknowledgedWarnings ?? [];

      if (crossNode && !body.preflightId) {
        await releaseCloneClaim();
        return apiError(
          reply,
          409,
          ErrorCodes.CLONE_PREFLIGHT_REQUIRED,
          'Run the clone preflight and review the node-specific changes before cloning to another node',
        );
      }

      let plan;
      try {
        plan = await buildClonePlan({ source, raw, auth });
      } catch (error: any) {
        await releaseCloneClaim();
        return replyCloneError(reply, error);
      }

      // The confirmation is bound to the reviewed plan: a stale allocation, a
      // changed source status or different options invalidate it.
      if (body.preflightId) {
        const stored = await takeClonePreflight(body.preflightId, userId);
        if (!stored) {
          await releaseCloneClaim();
          return apiError(
            reply,
            409,
            ErrorCodes.CLONE_PREFLIGHT_EXPIRED,
            'This clone review expired. Run the preflight again.',
          );
        }
        const current = cloneFingerprint(plan);
        if (current !== stored.fingerprint || (body.fingerprint && body.fingerprint !== current)) {
          await releaseCloneClaim();
          return apiError(
            reply,
            409,
            ErrorCodes.CLONE_PREFLIGHT_STALE,
            'The clone options changed since the review. Run the preflight again.',
          );
        }
        const unacknowledged = stored.plan.warnings
          .map((warning) => warning.code)
          .filter((code) => !acknowledgedWarnings.includes(code));
        if (unacknowledged.length > 0) {
          await releaseCloneClaim();
          return apiError(
            reply,
            400,
            ErrorCodes.CLONE_WARNINGS_UNACKNOWLEDGED,
            `Acknowledge these warnings before cloning: ${unacknowledged.join(', ')}`,
            { params: { warnings: unacknowledged.join(', ') } },
          );
        }
      }

      try {
        assertPlanHasNoBlockers(plan);
      } catch (error: any) {
        await releaseCloneClaim();
        return replyCloneError(reply, error);
      }

      let persisted;
      try {
        persisted = await persistClone(plan, auth);
      } catch (error: any) {
        await releaseCloneClaim();
        return replyCloneError(reply, error);
      }

      const { server, node } = persisted;
      const cloneServerId = server.id;
      const cloneServerUuid = (server as any).uuid;

      // Remember where this clone came from so a failed full-clone file copy can
      // be retried without recreating the server.
      await storeCloneProvenance(cloneServerId, {
        sourceId: source.id,
        targetNodeId: node.id,
        mode: plan.mode,
      });

      await createAuditLog(userId, {
        action: 'server.clone',
        resource: 'server',
        resourceId: cloneServerId,
        request,
        details: {
          mode: plan.mode,
          crossNode: plan.crossNode,
          sourceServerId: source.id,
          sourceServerName: source.name,
          sourceNodeId: source.nodeId,
          targetNodeId: node.id,
          ownerId: plan.resolved.ownerId,
          allocationId: plan.allocations.selected?.id ?? null,
          networkMode: plan.resolved.networkMode,
          includedSurfaces: plan.includeSurfaces,
        },
      });

      // A cloned server changes list results for everyone — evict everywhere.
      clearServerListCache();

      const gateway = (app as any).wsGateway;

      if (plan.mode === 'full') {
        await prisma.server.update({
          where: { id: cloneServerId },
          data: { status: ServerState.CLONING },
        });

        routeLifecycleToClients(gateway, cloneServerId, {
          type: 'server_state_update',
          serverId: cloneServerId,
          state: ServerState.CLONING,
        });
        emitServerOperationProgress(gateway, {
          serverId: cloneServerId,
          operation: 'clone',
          stage: 'Clone started — copying files',
          progress: 10,
          state: ServerState.CLONING,
        });

        await prisma.serverLog.create({
          data: {
            serverId: cloneServerId,
            stream: 'system',
            data: plan.crossNode
              ? `File copy from "${source.name}" started (${source.node?.name ?? source.nodeId} → ${node.name})...`
              : `File copy from "${source.name}" started...`,
          },
        });

        const fullResponseBody = {
          success: true,
          data: withConnectionInfo({ ...server, status: ServerState.CLONING }, node),
        };
        reply.status(201).send(fullResponseBody);
        if (idempotencyHash) {
          await completeIdempotency(idempotencyScope, idempotencyHash, JSON.stringify(fullResponseBody));
        }

        void runCloneFileCopy({
          app,
          request,
          userId,
          cloneServerId,
          cloneUuid: cloneServerUuid,
          source: { id: source.id, uuid: source.uuid, nodeId: source.nodeId, name: source.name },
          targetNode: { id: node.id, name: node.name, serverDataDir: node.serverDataDir ?? null },
          gateway,
        });
      } else {
        // Configuration clone: the panel config is written, now run the same
        // template install a fresh server would get.
        await prisma.server.update({
          where: { id: cloneServerId },
          data: { status: ServerState.INSTALLING },
        });
        await prisma.serverLog.create({
          data: {
            serverId: cloneServerId,
            stream: 'system',
            data: 'Configuration clone created. Starting template installation...',
          },
        });
        emitServerOperationProgress(gateway, {
          serverId: cloneServerId,
          operation: 'install',
          stage: 'Installation started',
          progress: 5,
          state: ServerState.INSTALLING,
        });

        let installQueued = false;
        try {
          await startCloneInstall(cloneServerId, gateway, {
            // This is a system-owned code path acting for the requester, not a
            // trusted system install. Preserve the source actor's trust level.
            trust: auth.canSetArbitraryEnvironment ? 'admin' : 'non-admin',
          });
          installQueued = true;
        } catch (err: any) {
          await prisma.server.update({
            where: { id: cloneServerId },
            data: { status: ServerState.ERROR },
          });
          await prisma.serverLog.create({
            data: {
              serverId: cloneServerId,
              stream: 'system',
              data: `Installation could not be started: ${err.message}. Press Install to retry.`,
            },
          });
          captureSystemError({
            level: 'error',
            component: 'CloneInstall',
            message: `Clone install failed for ${cloneServerId}: ${err.message}`,
          }).catch(() => {});
        }

        const configResponseBody = {
          success: true,
          data: withConnectionInfo(
            { ...server, status: installQueued ? ServerState.INSTALLING : ServerState.ERROR },
            node,
          ),
        };
        reply.status(201).send(configResponseBody);
        if (idempotencyHash) {
          await completeIdempotency(idempotencyScope, idempotencyHash, JSON.stringify(configResponseBody));
        }
      }

      // Fire webhooks for the new server (created fires for both modes so
      // existing integrations keep working; cloned carries the clone context).
      const webhookService: any = (app as any).webhookService;
      if (webhookService) {
        webhookService
          .serverCreated({ id: cloneServerId, name: server.name, ownerId: plan.resolved.ownerId }, userId)
          .catch(() => {});
        if (typeof webhookService.serverCloned === 'function') {
          webhookService
            .serverCloned(
              { id: cloneServerId, name: server.name, ownerId: plan.resolved.ownerId },
              { id: source.id, name: source.name, nodeId: source.nodeId },
              node.id,
              plan.mode,
              userId,
            )
            .catch(() => {});
        }
      }

      // Broadcast server_created (same as POST /).
      const createdGateway = (app as any).wsGateway;
      const createdEvent = {
        type: 'server_created',
        serverId: cloneServerId,
        serverName: server.name,
        ownerId: plan.resolved.ownerId,
        nodeId: node.id,
        createdBy: userId,
        timestamp: new Date().toISOString(),
      };
      if (createdGateway?.pushToAdminSubscribers) {
        createdGateway.pushToAdminSubscribers('server_created', createdEvent);
      }
      if (createdGateway?.pushToGlobalSubscribers) {
        createdGateway.pushToGlobalSubscribers('server_created', createdEvent);
      }
      routeLifecycleToClients(createdGateway, cloneServerId, createdEvent);
      return reply;
    }
  );

  // Re-run the data copy for a full clone whose file copy failed. The clone
  // server itself is the target; the source comes from recorded provenance.
  app.post(
    "/:serverId/clone/:cloneId/retry",
    { schema: { summary: "Retry a clone", description: "Retry a clone.", tags: ["Core"], params: { type: "object", required: ['serverId', 'cloneId'], properties: { serverId: { type: "string" }, cloneId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId, cloneId } = request.params as { serverId: string; cloneId: string };
      const userId = request.user.userId;

      const gates = await cloneGlobalGates(request);
      if (!gates.canClone) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions to create a server');
      }

      const source = await loadCloneSource(serverId);
      if (!source) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, 'Source server not found');
      }
      if (!(await canAccessServer(userId, { id: source.id, ownerId: source.ownerId, nodeId: source.nodeId }, request.user, "server.clone")) ||
        !(await canReadCloneSource(request, source)) ||
        !(await canReadCloneFiles(request, source))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Cannot access source server');
      }

      const provenance = await getCloneProvenance(cloneId);
      if (!provenance || provenance.sourceId !== source.id) {
        return apiError(
          reply,
          404,
          ErrorCodes.SERVER_NOT_FOUND,
          'No retryable clone of this server was found',
        );
      }

      const clone = await prisma.server.findUnique({ where: { id: cloneId } });
      if (!clone) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, 'Clone server not found');
      }
      // Retry overwrites the target's files. Require both clone capability and
      // write access on this specific target; a row's existence is not enough.
      if (
        !(await canAccessServer(
          userId,
          { id: clone.id, ownerId: clone.ownerId, nodeId: clone.nodeId },
          request.user,
          'server.clone',
        )) ||
        !(await canWriteCloneTarget(request, clone))
      ) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Cannot access clone server');
      }

      if (String(source.status) !== 'stopped' && String(source.status) !== 'crashed') {
        return apiError(
          reply,
          409,
          ErrorCodes.CLONE_SOURCE_NOT_STOPPED,
          'The source server must be stopped before its files can be copied.',
        );
      }
      if (clone.status === ServerState.CLONING) {
        return apiError(
          reply,
          409,
          ErrorCodes.SERVER_STATE_TRANSITION_INVALID,
          'This clone is already copying files.',
          { params: { status: clone.status } },
        );
      }
      if (clone.status !== ServerState.STOPPED) {
        return apiError(
          reply,
          409,
          ErrorCodes.SERVER_NOT_STOPPED,
          'The clone must be stopped before the file copy can be retried.',
          { params: { status: clone.status } },
        );
      }

      const targetNode = await prisma.node.findUnique({ where: { id: clone.nodeId } });
      if (!targetNode) {
        return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, 'Target node not found');
      }
      if (!targetNode.isOnline) {
        return apiError(reply, 503, ErrorCodes.CLONE_TARGET_NODE_OFFLINE, 'The target node is offline.');
      }

      const gateway = (app as any).wsGateway;
      if (!gateway) {
        return apiError(reply, 500, ErrorCodes.GATEWAY_NOT_AVAILABLE, 'WebSocket gateway not available');
      }

      await prisma.server.update({
        where: { id: cloneId },
        data: { status: ServerState.CLONING },
      });
      await prisma.serverLog.create({
        data: {
          serverId: cloneId,
          stream: 'system',
          data: `Retrying the file copy from "${source.name}"...`,
        },
      });

      routeLifecycleToClients(gateway, cloneId, {
        type: 'server_state_update',
        serverId: cloneId,
        state: ServerState.CLONING,
      });
      emitServerOperationProgress(gateway, {
        serverId: cloneId,
        operation: 'clone',
        stage: 'Clone retry started — copying files',
        progress: 10,
        state: ServerState.CLONING,
      });

      reply.status(202).send({
        success: true,
        accepted: true,
        async: true,
        message: 'Clone file copy retry accepted; completion is asynchronous',
      });

      void runCloneFileCopy({
        app,
        request,
        userId,
        cloneServerId: cloneId,
        cloneUuid: clone.uuid,
        source: { id: source.id, uuid: source.uuid, nodeId: source.nodeId, name: source.name },
        targetNode: { id: targetNode.id, name: targetNode.name, serverDataDir: targetNode.serverDataDir ?? null },
        gateway,
      });

      return reply;
    }
  );
}
