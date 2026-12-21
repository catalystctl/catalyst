import { prisma } from '../db.js';
import { describeError } from '../utils/describe-error.js';
import { generateSafeIdentifier, isValidDatabaseIdentifier } from '../lib/server-lifecycle.js';
import { allocateIpForServer, shouldUseIpam } from '../utils/ipam.js';
import {
  DatabaseProvisioningError,
  dropDatabase,
  provisionDatabase,
} from './mysql.js';
import { randomUUID } from 'crypto';
import { ErrorCodes, ServerState } from '../shared-types.js';
import { type ServerEnvironmentExecutionTrust } from '../lib/server-environment.js';
import { buildInstallCommand } from './server-install.js';
import { streamServerData } from './server-file-stream.js';
import { type CloneAuth, type ClonePlan, ClonePlanError } from './server-clone-types.js';
import { findCloneCoverageIssues } from './server-clone-authz.js';

export interface PersistedClone {
  server: any;
  node: any;
  provisionedDatabases: Array<{ hostId: string; name: string; username: string }>;
}

function permissionDenied(message: string): ClonePlanError {
  return new ClonePlanError(ErrorCodes.PERMISSION_DENIED, message, 403);
}

/** Revalidate every authorization decision immediately before writing. */
function assertCloneAuthorized(plan: ClonePlan, auth: CloneAuth): void {
  if (!auth.canCreate || (plan.crossNode && !auth.canAccessTargetNode)) {
    throw permissionDenied('You do not have permission to create a server on the selected node.');
  }
  if (plan.crossNode && !auth.canTransfer) {
    throw permissionDenied('The server.migrate permission is required to clone onto a different node.');
  }
  if (plan.mode === 'full' && !auth.canReadFiles) {
    throw permissionDenied('The file.read permission is required to copy server files.');
  }
  if (plan.resolved.ownerId !== auth.userId && !auth.canSetOwner) {
    throw permissionDenied('You do not have permission to assign a different server owner.');
  }
  if ((plan.includeSurfaces.access || plan.includeSurfaces.roleGrants) && !auth.canShare) {
    throw permissionDenied('The server.share permission is required to copy server access.');
  }
  if (plan.includeSurfaces.scheduledTasks && !auth.canSchedule) {
    throw permissionDenied('The server.schedule permission is required to copy scheduled tasks.');
  }
  if (plan.includeSurfaces.databases && !auth.canCopyDatabases) {
    throw permissionDenied('The database.read and database.create permissions are required to copy databases.');
  }
  if (plan.resolved.includeInstalledMods && !auth.canManageMods) {
    throw permissionDenied('The mods.manage permission is required to copy installed mods.');
  }
}

export async function persistClone(plan: ClonePlan, auth: CloneAuth): Promise<PersistedClone> {
  assertCloneAuthorized(plan, auth);
  const source = await prisma.server.findUnique({
    where: { id: plan.source.id },
    include: { template: true, node: true },
  });
  if (!source) {
    throw new ClonePlanError(ErrorCodes.SERVER_NOT_FOUND, 'Source server not found', 404);
  }
  if (!source.template) {
    throw new ClonePlanError(ErrorCodes.CLONE_TEMPLATE_MISSING, 'Source server template not found');
  }

  if (auth.canShare && (plan.includeSurfaces.access || plan.includeSurfaces.roleGrants)) {
    const coverageIssues = await findCloneCoverageIssues({
      source,
      targetOwnerId: plan.resolved.ownerId,
      includeAccess: plan.includeSurfaces.access,
      includeRoleGrants: plan.includeSurfaces.roleGrants,
      auth,
    });
    if (coverageIssues.length > 0) {
      const issue = coverageIssues[0];
      throw permissionDenied(issue.reason === 'invalid'
        ? 'A copied access row contains invalid permissions.'
        : `You cannot copy access granting permissions you do not hold: ${issue.permissions.join(', ')}`);
    }
  }

  const targetNode = await prisma.node.findUnique({ where: { id: plan.resolved.nodeId } });
  if (!targetNode) {
    throw new ClonePlanError(ErrorCodes.NODE_NOT_FOUND, 'Target node not found', 404);
  }

  const newNodeId = plan.resolved.nodeId;
  const allocationId = plan.allocations.selected?.id;

  let server: any;
  try {
    server = await prisma.$transaction(async (tx) => {
      const created = await tx.server.create({
        omit: { backupS3Config: false, backupSftpConfig: false },
        data: {
          uuid: randomUUID(),
          name: plan.resolved.name,
          description: source.description,
          templateId: source.templateId,
          nodeId: newNodeId,
          locationId: targetNode.locationId,
          ownerId: plan.resolved.ownerId,
          allocatedMemoryMb: plan.resolved.allocatedMemoryMb,
          allocatedCpuCores: plan.resolved.allocatedCpuCores,
          allocatedDiskMb: plan.resolved.allocatedDiskMb,
          allocatedSwapMb: plan.resolved.allocatedSwapMb,
          ioWeight: plan.resolved.ioWeight,
          cpuAffinity: plan.resolved.cpuAffinity,
          backupAllocationMb: plan.resolved.backupAllocationMb,
          databaseAllocation: plan.resolved.databaseAllocation,
          backupStorageMode: plan.resolved.backupStorageMode,
          backupRetentionCount: source.backupRetentionCount,
          backupRetentionDays: source.backupRetentionDays,
          restartPolicy: source.restartPolicy,
          maxCrashCount: source.maxCrashCount,
          primaryPort: plan.resolved.primaryPort,
          portBindings: plan.resolved.portBindings,
          networkMode: plan.resolved.networkMode,
          environment: {
            ...plan.resolved.environment,
            TEMPLATE_IMAGE: plan.resolved.image,
          },
          // A clone is never copied in a runtime state.
          status: ServerState.STOPPED,
        },
      });

      if (allocationId) {
        const allocationIp = plan.allocations.selected?.ip ?? null;
        const allocationPort = plan.allocations.selected?.port ?? plan.resolved.primaryPort;
        await tx.server.update({
          where: { id: created.id },
          data: {
            primaryIp: allocationIp,
            primaryPort: allocationPort,
            environment: {
              ...plan.resolved.environment,
              TEMPLATE_IMAGE: plan.resolved.image,
              CATALYST_NETWORK_IP: allocationIp,
            },
          },
        });
        const claim = await tx.nodeAllocation.updateMany({
          where: { id: allocationId, nodeId: newNodeId, serverId: null },
          data: { serverId: created.id },
        });
        if (claim.count === 0) throw new Error('ALLOCATION_TAKEN');

        const secondaryHostPorts = Object.values(plan.resolved.portBindings).filter(
          (port) => port !== allocationPort,
        );
        if (secondaryHostPorts.length > 0) {
          const secondary = await tx.nodeAllocation.updateMany({
            where: {
              nodeId: newNodeId,
              serverId: null,
              port: { in: secondaryHostPorts },
              ...(allocationIp ? { ip: allocationIp } : {}),
            },
            data: { serverId: created.id },
          });
          if (secondary.count === 0) throw new Error('ALLOCATION_TAKEN');
        }
      } else if (shouldUseIpam(plan.resolved.networkMode)) {
        const allocatedIp = await allocateIpForServer(tx as any, {
          nodeId: newNodeId,
          networkName: plan.resolved.networkMode,
          serverId: created.id,
          requestedIp: null,
        });
        if (!allocatedIp) throw new Error('NO_IP_POOL');
        await tx.server.update({
          where: { id: created.id },
          data: {
            primaryIp: allocatedIp,
            environment: {
              ...plan.resolved.environment,
              TEMPLATE_IMAGE: plan.resolved.image,
              CATALYST_NETWORK_IP: allocatedIp,
            },
          },
        });
      }

      return tx.server.findUniqueOrThrow({ where: { id: created.id } });
    }, { maxWait: 10_000, timeout: 60_000 });
  } catch (error) {
    const message = describeError(error);
    if (message === 'ALLOCATION_TAKEN') {
      throw new ClonePlanError(
        ErrorCodes.ALLOCATION_ALREADY_ASSIGNED,
        'Allocation is no longer available',
        409,
      );
    }
    if (message === 'NO_IP_POOL') {
      throw new ClonePlanError(
        ErrorCodes.CLONE_NETWORK_MODE_UNSUPPORTED,
        'No IP pool configured for this network on the target node',
      );
    }
    throw new ClonePlanError(ErrorCodes.SERVER_CLONE_FAILED, message || 'Clone failed', 400);
  }

  // Optional configuration surfaces. Ownership itself grants the owner access.
  if (plan.mode === 'full' || plan.resolved.includeInstalledMods) {
    const includeInstalledMods = plan.resolved.includeInstalledMods;
    if (includeInstalledMods) {
      const mods = await prisma.installedMod.findMany({ where: { serverId: source.id } });
      if (mods.length > 0) {
        await prisma.installedMod.createMany({
          data: mods.map((mod) => ({
            serverId: server.id,
            filename: mod.filename,
            type: mod.type,
            provider: mod.provider,
            game: mod.game,
            projectId: mod.projectId,
            versionId: mod.versionId,
            projectName: mod.projectName,
            latestVersionId: mod.latestVersionId,
            latestVersionName: mod.latestVersionName,
            hasUpdate: mod.hasUpdate,
          })),
          skipDuplicates: true,
        });
      }
    }
  }

  if (plan.includeSurfaces.access) {
    const access = await prisma.serverAccess.findMany({
      where: {
        serverId: source.id,
        systemOwnerGrant: false,
        userId: { notIn: [source.ownerId, plan.resolved.ownerId] },
      },
    });
    if (access.length > 0) {
      await prisma.serverAccess.createMany({
        data: access.map((row) => ({
          userId: row.userId,
          serverId: server.id,
          permissions: row.permissions,
          grantedById: auth.userId,
          systemOwnerGrant: false,
        })),
        skipDuplicates: true,
      });
    }
  }

  if (plan.includeSurfaces.roleGrants) {
    const roles = await prisma.serverRole.findMany({ where: { serverId: source.id } });
    if (roles.length > 0) {
      await prisma.serverRole.createMany({
        data: roles.map((role) => ({ serverId: server.id, roleId: role.roleId })),
        skipDuplicates: true,
      });
    }
  }

  if (plan.includeSurfaces.scheduledTasks) {
    const tasks = await prisma.scheduledTask.findMany({ where: { serverId: source.id } });
    if (tasks.length > 0) {
      await prisma.scheduledTask.createMany({
        data: tasks.map((task) => ({
          serverId: server.id,
          name: task.name,
          description: task.description,
          action: task.action,
          payload: task.payload ?? undefined,
          schedule: task.schedule,
          timeOffset: task.timeOffset,
          sequenceId: task.sequenceId,
          enabled: task.enabled,
          // A clone's schedule starts clean.
          runCount: 0,
        })),
      });
    }
  }

  const provisionedDatabases: PersistedClone['provisionedDatabases'] = [];
  if (plan.includeSurfaces.databases) {
    const sourceDatabases = await prisma.serverDatabase.findMany({ where: { serverId: source.id } });
    try {
      const { encryptSecretValue, isCredentialEncryptionConfigured } = await import(
        './backup-credentials.js'
      );
      if (sourceDatabases.length > 0 && !isCredentialEncryptionConfigured()) {
        throw new ClonePlanError(
          ErrorCodes.CREDENTIAL_ENCRYPTION_KEY_MISSING,
          'Database passwords cannot be stored: BACKUP_CREDENTIALS_ENCRYPTION_KEY is not configured',
        );
      }
      const shortServer = server.id.replace(/[^a-z0-9]/gi, '').slice(0, 6).toLowerCase() || 'srv';
      for (const sourceDb of sourceDatabases) {
        const host = await prisma.databaseHost.findUnique({ where: { id: sourceDb.hostId }, omit: { password: false } });
        if (!host) continue;
        const databaseName = generateSafeIdentifier('srv_', 12);
        const databaseUsername = generateSafeIdentifier(`srv_${shortServer}_`, 8);
        const databasePassword = generateSafeIdentifier('p', 24);
        if (!isValidDatabaseIdentifier(databaseName) || !isValidDatabaseIdentifier(databaseUsername)) {
          throw new ClonePlanError(
            ErrorCodes.CLONE_DATABASE_PROVISION_FAILED,
            'Unable to generate a valid database identifier for the clone',
          );
        }
        await provisionDatabase(host, databaseName, databaseUsername, databasePassword);
        provisionedDatabases.push({ hostId: host.id, name: databaseName, username: databaseUsername });
        await prisma.serverDatabase.create({
          data: {
            serverId: server.id,
            hostId: host.id,
            name: databaseName,
            username: databaseUsername,
            password: (encryptSecretValue(databasePassword) ?? databasePassword) as string,
          },
        });
      }
    } catch (error) {
      const message = describeError(error);
      // Roll back: drop what we provisioned and remove the half-created clone.
      for (const db of provisionedDatabases) {
        try {
          const host = await prisma.databaseHost.findUnique({ where: { id: db.hostId }, omit: { password: false } });
          if (host) await dropDatabase(host, db.name, db.username);
        } catch {
          /* best effort */
        }
      }
      await prisma.server.delete({ where: { id: server.id } }).catch(() => {});
      if (error instanceof ClonePlanError) throw error;
      if (error instanceof DatabaseProvisioningError || message === 'DatabaseProvisioningError' || (error as { name?: string } | null)?.name === 'DatabaseProvisioningError') {
        throw new ClonePlanError(
          ErrorCodes.CLONE_DATABASE_PROVISION_FAILED,
          `Database provisioning failed: ${message}`,
        );
      }
      throw new ClonePlanError(
        ErrorCodes.CLONE_DATABASE_PROVISION_FAILED,
        message || 'Database provisioning failed',
      );
    }
  }

  return { server, node: targetNode, provisionedDatabases };
}

// ── File copy + install ─────────────────────────────────────────────────────

export async function copyCloneData(args: {
  source: { id: string; uuid: string; nodeId: string };
  cloneUuid: string;
  targetNodeId: string;
  targetServerDataDir: string;
  gateway: any;
  onStage?: (stage: string, progress: number) => void;
}): Promise<{ bytes: number | null; sameNode: boolean }> {
  return streamServerData({
    gateway: args.gateway,
    sourceNodeId: args.source.nodeId,
    targetNodeId: args.targetNodeId,
    sourceUuid: args.source.uuid,
    targetUuid: args.cloneUuid,
    serverId: args.source.id,
    targetServerDataDir: args.targetServerDataDir,
    onStage: args.onStage,
  });
}

/**
 * Kick off the template install for a configuration clone. Mirrors the
 * `POST /:serverId/install` route but sends directly (the caller already holds
 * the server row and has set `status = installing`).
 */
export async function startCloneInstall(
  serverId: string,
  gateway: any,
  context: { trust: ServerEnvironmentExecutionTrust },
): Promise<void> {
  const server = await prisma.server.findUnique({
    where: { id: serverId },
    include: { template: true, node: true },
  });
  if (!server) {
    throw new ClonePlanError(ErrorCodes.SERVER_NOT_FOUND, 'Server not found', 404);
  }
  if (!server.template) {
    throw new ClonePlanError(ErrorCodes.CLONE_TEMPLATE_MISSING, 'Template not found');
  }
  if (!gateway) {
    throw new ClonePlanError(ErrorCodes.GATEWAY_NOT_AVAILABLE, 'WebSocket gateway not available', 500);
  }
  const payload = buildInstallCommand(server as any, 'install_server', context);
  const ok = await gateway.sendToAgent(server.nodeId, payload.command);
  if (!ok) {
    throw new ClonePlanError(ErrorCodes.AGENT_COMMAND_FAILED, 'Failed to send install command to agent', 503);
  }
}
