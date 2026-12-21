import crypto from 'crypto';
import { prisma } from '../db.js';
import { validateVariableRule } from '../lib/server-lifecycle.js';
import {
  collectUsedHostPortsByIp,
  findAvailableHostPort,
  findPortConflict,
  WILDCARD_HOST,
} from '../lib/server-ports.js';
import {
  parsePortValue,
  parseStoredPortBindings,
  resolveTemplateImage,
} from '../lib/template-runtime.js';
import { normalizeHostIp, shouldUseIpam } from '../utils/ipam.js';
import { ErrorCodes } from '../shared-types.js';
import {
  isCpuSubset,
  normalizeCpuAffinity,
} from '../lib/cpu-affinity.js';
import {
  findDisallowedServerEnvironmentKeys,
  resolveStoredServerEnvironment,
  type ServerEnvironmentExecutionTrust,
} from '../lib/server-environment.js';
import {
  requestedCgroupMemoryMb,
  SERVER_CGROUP_MEMORY_SELECT,
  sumCgroupMemoryMb,
} from '../utils/java-memory.js';
import { type CloneMode, type CloneRequest, type CloneAuth, type CloneProbe, type CloneBlocker, type CloneWarning, type CloneChange, type ClonePlan, ClonePlanError, TRANSITIONAL_STATUSES, FULL_CLONE_ALLOWED_STATUSES } from './server-clone-types.js';
import { ESTIMATED_THROUGHPUT_BYTES_PER_SEC } from './server-clone-preflight.js';
import { findCloneCoverageIssues } from './server-clone-authz.js';

export function resolveCloneMode(raw: { mode?: CloneMode; copyFiles?: boolean }): CloneMode {
  if (raw.mode) return raw.mode;
  if (raw.copyFiles === true) return 'full';
  return 'configuration';
}

export async function loadCloneSource(serverId: string) {
  const server = await prisma.server.findUnique({
    where: { id: serverId },
    omit: { backupS3Config: false, backupSftpConfig: false },
    include: {
      template: true,
      node: true,
      location: true,
      _count: {
        select: { installedMods: true, scheduledTasks: true, access: true, databases: true },
      },
    },
  });
  if (!server) return null;
  // Counts requested above double as the clone-summary numbers.
  return server;
}

// ── Planning ────────────────────────────────────────────────────────────────

function uniquePorts(ports: number[]): number[] {
  return Array.from(new Set(ports)).sort((a, b) => a - b);
}

/**
 * Host networking gives the container the host's network namespace, so port
 * bindings are identity mappings — the only way to avoid a collision with an
 * existing server is to shift the whole port block. Returns the delta applied.
 */
function findHostPortDelta(
  usedPorts: Map<string, Set<number>>,
  hostIp: string | null,
  containerPorts: number[],
): number {
  const maxAttempts = 20000;
  for (let delta = 0; delta < maxAttempts; delta++) {
    const shifted = containerPorts.map((port) => port + delta);
    if (shifted.some((port) => port > 65535)) break;
    if (shifted.some((port) => port < 1)) break;
    const conflict = shifted.some((port) => findPortConflict(usedPorts, hostIp, [port]));
    if (!conflict) return delta;
  }
  throw new Error('No available host port range found on this node');
}

export async function buildClonePlan(args: {
  source: any;
  raw: CloneRequest;
  auth: CloneAuth;
  probe?: CloneProbe;
}): Promise<ClonePlan> {
  const { source, raw, auth } = args;
  const mode = raw.mode;
  const blockers: CloneBlocker[] = [];
  const warnings: CloneWarning[] = [];
  const changes: CloneChange[] = [];

  const targetNodeId = raw.targetNodeId;
  if (!targetNodeId) {
    throw new ClonePlanError(ErrorCodes.VALIDATION_ERROR, 'Target node is required');
  }

  // 1. Source status gates.
  const sourceStatus = String(source.status);
  if (TRANSITIONAL_STATUSES.has(sourceStatus)) {
    blockers.push({
      code: ErrorCodes.CLONE_SOURCE_TRANSITIONAL,
      message: `Source server is busy (${sourceStatus}); wait for the current operation to finish.`,
      field: 'source',
    });
  }
  if (mode === 'full' && !FULL_CLONE_ALLOWED_STATUSES.has(sourceStatus)) {
    blockers.push({
      code: ErrorCodes.CLONE_SOURCE_NOT_STOPPED,
      message: 'The source server must be stopped before it can be fully cloned.',
      field: 'source',
    });
  }
  if (source.suspendedAt && !auth.canManageSuspended) {
    blockers.push({
      code: ErrorCodes.CLONE_SOURCE_SUSPENDED,
      message: 'This server is suspended and cannot be cloned.',
      field: 'source',
    });
  }
  if (mode === 'full' && !auth.canReadFiles) {
    blockers.push({
      code: ErrorCodes.PERMISSION_DENIED,
      message: 'The file.read permission is required to copy server files.',
      field: 'source',
    });
  }

  // 2. Template checks.
  const template = source.template;
  if (!template) {
    blockers.push({
      code: ErrorCodes.CLONE_TEMPLATE_MISSING,
      message: 'The source server template no longer exists. Re-import it before cloning.',
      field: 'source',
    });
  }

  const templateVariables: Array<{ name?: string; default?: unknown; required?: boolean; rules?: string[] }> =
    Array.isArray(template?.variables) ? (template.variables as any[]) : [];
  const templateDefaults = templateVariables.reduce<Record<string, string>>((acc, variable) => {
    if (variable?.name && variable?.default !== undefined) {
      acc[variable.name] = String(variable.default);
    }
    return acc;
  }, {});
  const rawSourceEnvironment = (source.environment as Record<string, string>) || {};
  const executionTrust: ServerEnvironmentExecutionTrust = auth.canSetArbitraryEnvironment
    ? 'admin'
    : 'non-admin';
  // The source row may predate request-time authorization or have been edited
  // directly. Do not carry its undeclared keys into a non-admin clone: for a
  // configuration clone those keys would otherwise reach a root installer.
  const sourceEnvironment = resolveStoredServerEnvironment(
    rawSourceEnvironment,
    templateVariables,
    executionTrust,
  );
  const droppedSourceKeys = auth.canSetArbitraryEnvironment
    ? []
    : findDisallowedServerEnvironmentKeys(rawSourceEnvironment, templateVariables);

  if (!auth.canSetArbitraryEnvironment && raw.environment !== undefined) {
    const disallowed = findDisallowedServerEnvironmentKeys(raw.environment, templateVariables);
    if (disallowed.length > 0) {
      blockers.push({
        code: ErrorCodes.SERVER_VARIABLE_INVALID,
        message: `Environment variables are not declared by the template: ${disallowed.join(', ')}`,
        field: 'environment',
        params: { name: disallowed.join(', ') },
      });
    }
  }

  const resolvedEnvironment: Record<string, string> = {
    ...templateDefaults,
    ...sourceEnvironment,
    ...(raw.environment || {}),
  };
  delete resolvedEnvironment.CATALYST_NETWORK_IP;
  delete resolvedEnvironment.TEMPLATE_IMAGE;

  const declaredNames = new Set(templateVariables.map((v) => String(v.name)));
  const staleKeys = auth.canSetArbitraryEnvironment
    ? Object.keys(rawSourceEnvironment).filter(
        (key) => !declaredNames.has(key) && key !== 'CATALYST_NETWORK_IP' && key !== 'TEMPLATE_IMAGE',
      )
    : droppedSourceKeys;
  if (staleKeys.length > 0) {
    warnings.push({
      code: 'CLONE_SOURCE_ENV_STALE',
      message: auth.canSetArbitraryEnvironment
        ? `These variables are no longer declared by the template and will be carried over: ${staleKeys.join(', ')}`
        : `These undeclared stored variables were omitted from the clone: ${staleKeys.join(', ')}`,
      field: 'environment',
    });
  }
  if (rawSourceEnvironment.CATALYST_NETWORK_IP || rawSourceEnvironment.TEMPLATE_IMAGE) {
    warnings.push({
      code: 'CLONE_SOURCE_ENV_DROPPED',
      message: 'Runtime-injected variables (CATALYST_NETWORK_IP, TEMPLATE_IMAGE) are re-resolved for the clone.',
      field: 'environment',
    });
  }

  let resolvedImage = '';
  if (template) {
    resolvedImage = resolveTemplateImage(template, resolvedEnvironment) || '';
    if (!resolvedImage) {
      blockers.push({
        code: ErrorCodes.CLONE_TEMPLATE_IMAGE_UNRESOLVED,
        message: 'The template image could not be resolved for the clone.',
        field: 'source',
      });
    }
    const requiredVars = templateVariables.filter((v) => v.required && v.name);
    const missingVars = requiredVars.filter((v) => !resolvedEnvironment[v.name as string]);
    if (missingVars.length > 0) {
      blockers.push({
        code: ErrorCodes.CLONE_MISSING_TEMPLATE_VARIABLES,
        message: `Missing required template variables: ${missingVars.map((v) => v.name).join(', ')}`,
        field: 'environment',
      });
    }
    for (const variable of templateVariables) {
      const value = variable.name ? resolvedEnvironment[variable.name] : undefined;
      if (!value || !variable.rules) continue;
      const rules: string[] = variable.rules;
      for (const rule of rules) {
        if (rule.startsWith('between:')) {
          const err = validateVariableRule(value, rule, rules);
          if (err) {
            blockers.push({
              code: ErrorCodes.SERVER_VARIABLE_INVALID,
              params: { name: variable.name },
              message: `Variable ${variable.name} ${err}`,
              field: 'environment',
            });
          }
        } else if (rule.startsWith('in:')) {
          const allowedValues = rule.substring(3).split(',');
          if (!allowedValues.includes(value)) {
            blockers.push({
              code: ErrorCodes.SERVER_VARIABLE_INVALID,
              params: { name: variable.name },
              message: `Variable ${variable.name} must be one of: ${allowedValues.join(', ')}`,
              field: 'environment',
            });
          }
        } else if (rule.startsWith('regex:')) {
          let pattern = rule.substring(6);
          if (pattern.startsWith('/') && pattern.endsWith('/')) pattern = pattern.slice(1, -1);
          const dangerousPatterns = [/\(.*\)\{/, /\(\?[=:!]/, /\*.*\+|\+.*\*|\{.*,.*\}/];
          if (dangerousPatterns.some((p) => p.test(pattern))) {
            blockers.push({
              code: ErrorCodes.SERVER_VARIABLE_PATTERN_INVALID,
              params: { name: variable.name },
              message: `Invalid regex pattern for variable ${variable.name}`,
              field: 'environment',
            });
            continue;
          }
          try {
            const regex = new RegExp(pattern);
            const testValue = value.length > 4096 ? value.slice(0, 4096) : value;
            if (!regex.test(testValue)) {
              blockers.push({
                code: ErrorCodes.SERVER_VARIABLE_INVALID,
                params: { name: variable.name },
                message: `Variable ${variable.name} does not match the required pattern`,
                field: 'environment',
              });
            }
          } catch {
            blockers.push({
              code: ErrorCodes.SERVER_VARIABLE_PATTERN_INVALID,
              params: { name: variable.name },
              message: `Invalid regex pattern for variable ${variable.name}: ${pattern}`,
              field: 'environment',
            });
          }
        }
      }
    }
  }

  // 3. Target node access + load.
  if (!auth.canCreate) {
    blockers.push({
      code: ErrorCodes.PERMISSION_DENIED,
      message: 'You do not have permission to create a server on the selected node.',
      field: 'nodeId',
    });
  }
  if (source.nodeId !== targetNodeId && !auth.canAccessTargetNode) {
    blockers.push({
      code: ErrorCodes.CLONE_TARGET_NODE_INACCESSIBLE,
      message: 'You do not have access to the selected node.',
      field: 'nodeId',
    });
  }

  const node = await prisma.node.findUnique({
    where: { id: targetNodeId },
    include: {
      location: true,
      servers: {
        select: {
          id: true,
          allocatedCpuCores: true,
          primaryPort: true,
          primaryIp: true,
          portBindings: true,
          networkMode: true,
          ...SERVER_CGROUP_MEMORY_SELECT,
        },
      },
    },
  });
  if (!node) {
    throw new ClonePlanError(ErrorCodes.NODE_NOT_FOUND, 'Target node not found', 404);
  }

  const ipPools = await prisma.ipPool.findMany({
    where: { nodeId: targetNodeId },
    select: { networkName: true },
  });
  const poolNetworks = new Set(ipPools.map((pool) => pool.networkName));
  const supportedNetworkModes = ['bridge', 'host', 'macvlan', 'mc-lan-static', 'mc-lan-dynamic'].filter(
    (candidate) => (shouldUseIpam(candidate) ? poolNetworks.has(candidate) : true),
  );

  // 4. Resource resolution.
  const resolvedMemoryMb = raw.allocatedMemoryMb ?? source.allocatedMemoryMb;
  const resolvedCpuCores = raw.allocatedCpuCores ?? source.allocatedCpuCores;
  const resolvedDiskMb = raw.allocatedDiskMb ?? source.allocatedDiskMb;
  const resolvedSwapMb = raw.allocatedSwapMb ?? source.allocatedSwapMb ?? 0;
  const resolvedIoWeight = raw.ioWeight ?? source.ioWeight ?? 500;

  // CPU pinning travels with a clone only when the target node can honour it.
  // A mask is host CPU numbering, not a portable server property: "4-7" means
  // nothing on a node whose set is "0-3". A same-node clone always keeps it,
  // and an unknown target set (agent has not reported one) is not evidence
  // against it — the agent re-checks at container start either way.
  let resolvedCpuAffinity: string | null = null;
  let cpuAffinityDropped = false;
  const requestedCpuAffinity =
    raw.cpuAffinity === undefined ? (source.cpuAffinity ?? null) : raw.cpuAffinity;
  try {
    resolvedCpuAffinity = normalizeCpuAffinity(requestedCpuAffinity);
  } catch {
    // A pin stored before this format existed cannot be carried forward.
    resolvedCpuAffinity = null;
    cpuAffinityDropped = true;
  }
  if (
    resolvedCpuAffinity !== null &&
    targetNodeId !== source.nodeId &&
    !isCpuSubset(resolvedCpuAffinity, node.hostCpuSet)
  ) {
    resolvedCpuAffinity = null;
    cpuAffinityDropped = true;
  }
  const resolvedBackupAllocationMb = raw.backupAllocationMb ?? source.backupAllocationMb ?? 0;
  const resolvedDatabaseAllocation = raw.databaseAllocation ?? source.databaseAllocation ?? 0;
  const resolvedBackupStorageMode = raw.copyBackupCredentials
    ? source.backupStorageMode || 'local'
    : source.backupStorageMode && source.backupStorageMode !== 'local'
      ? 'local'
      : source.backupStorageMode || 'local';

  const hasBackupCredentials =
    (source.backupS3Config && Object.keys(source.backupS3Config as object).length > 0) ||
    (source.backupSftpConfig && Object.keys(source.backupSftpConfig as object).length > 0);
  if (cpuAffinityDropped) {
    // A warning rather than a blocker: the clone dialog has no affinity editor,
    // so a blocker would be a dead end. Acknowledging it in the review step is
    // the explicit "clone it unpinned" decision.
    warnings.push({
      // A plan warning code, not an API error: rendered from servers.json
      // (cloneServer.warnings.*), same as CLONE_BACKUP_CREDENTIALS_DROPPED.
      code: 'CLONE_CPU_AFFINITY_DROPPED',
      message:
        'This server is pinned to CPUs the target node does not have, so the clone will not be pinned.',
      field: 'cpuAffinity',
    });
  }

  if (hasBackupCredentials && !raw.copyBackupCredentials) {
    warnings.push({
      code: 'CLONE_BACKUP_CREDENTIALS_DROPPED',
      message: 'Backup storage credentials are not copied; the clone uses local backup storage.',
      field: 'backupStorageMode',
    });
  }

  // 5. Owner resolution.
  let effectiveOwnerId = auth.userId;
  if (raw.ownerId && raw.ownerId !== auth.userId) {
    if (!auth.canSetOwner) {
      throw new ClonePlanError(
        ErrorCodes.CLONE_OWNER_PERMISSION,
        'Insufficient permissions to create a server for another user',
        403,
      );
    }
    const targetUser = await prisma.user.findUnique({ where: { id: raw.ownerId } });
    if (!targetUser) {
      throw new ClonePlanError(ErrorCodes.CLONE_OWNER_NOT_FOUND, 'Specified owner does not exist', 400);
    }
    effectiveOwnerId = raw.ownerId;
  } else if (raw.ownerId) {
    effectiveOwnerId = raw.ownerId;
  }

  // 6. Capacity.
  const totalAllocatedMemory = sumCgroupMemoryMb(node.servers);
  const totalAllocatedCpu = node.servers.reduce((sum, s) => sum + (s.allocatedCpuCores || 0), 0);
  const requiredMemory = requestedCgroupMemoryMb(resolvedMemoryMb, {
    startup: source.startupCommand || template?.startup,
    image: template?.image,
    environment: raw.environment ?? sourceEnvironment,
  });
  const effectiveMaxMemory =
    node.memoryOverallocatePercent === -1
      ? Infinity
      : Math.floor(node.maxMemoryMb * (1 + node.memoryOverallocatePercent / 100));
  const effectiveMaxCpu =
    node.cpuOverallocatePercent === -1
      ? Infinity
      : node.maxCpuCores * (1 + node.cpuOverallocatePercent / 100);

  if (totalAllocatedMemory + requiredMemory > effectiveMaxMemory) {
    blockers.push({
      code: ErrorCodes.INSUFFICIENT_RESOURCES,
      message: `Insufficient memory on the target node. Available: ${
        effectiveMaxMemory === Infinity ? 'unlimited' : `${effectiveMaxMemory - totalAllocatedMemory}MB`
      }`,
      field: 'allocatedMemoryMb',
    });
  }
  if (totalAllocatedCpu + resolvedCpuCores > effectiveMaxCpu) {
    blockers.push({
      code: ErrorCodes.INSUFFICIENT_RESOURCES,
      message: `Insufficient CPU on the target node. Available: ${
        effectiveMaxCpu === Infinity ? 'unlimited' : `${effectiveMaxCpu - totalAllocatedCpu} cores`
      }`,
      field: 'allocatedCpuCores',
    });
  }

  // 7. Network mode + ports.
  const desiredNetworkMode = raw.networkMode || source.networkMode || 'mc-lan-static';
  if (desiredNetworkMode !== source.networkMode) {
    changes.push({
      field: 'networkMode',
      label: 'Network mode',
      from: source.networkMode,
      to: desiredNetworkMode,
      nodeSpecific: true,
    });
  }
  const modeSupported = shouldUseIpam(desiredNetworkMode)
    ? poolNetworks.has(desiredNetworkMode)
    : true;
  if (!modeSupported) {
    blockers.push({
      code: ErrorCodes.CLONE_NETWORK_MODE_UNSUPPORTED,
      message: `The target node has no IP pool for network mode "${desiredNetworkMode}".`,
      field: 'networkMode',
    });
  }
  const isHostNetwork = desiredNetworkMode === 'host';

  let resolvedHostIp: string | null = null;
  try {
    resolvedHostIp =
      typeof resolvedEnvironment?.CATALYST_NETWORK_IP === 'string'
        ? normalizeHostIp(resolvedEnvironment.CATALYST_NETWORK_IP)
        : null;
  } catch (error: any) {
    blockers.push({
      code: ErrorCodes.SERVER_NETWORK_IP_INVALID,
      message: error?.message || 'Invalid network IP',
      field: 'environment',
    });
  }

  let hostNetworkIp: string | null = null;
  if (isHostNetwork) {
    try {
      hostNetworkIp = resolvedHostIp ?? normalizeHostIp(node.publicAddress);
    } catch (error: any) {
      blockers.push({
        code: ErrorCodes.SERVER_NETWORK_IP_INVALID,
        message: error?.message || 'Invalid node public address',
        field: 'nodeId',
      });
    }
  }

  // Host-network servers bind ports directly on the node, so include them:
  // otherwise a clone would reuse a port an existing host-network server holds.
  const usedPorts = collectUsedHostPortsByIp(node.servers, undefined, { includeHost: true });
  const sourceBindings = parseStoredPortBindings(source.portBindings);
  const sourcePrimary = parsePortValue(source.primaryPort) ?? 25565;
  const sourceContainerPorts = uniquePorts([
    ...Object.keys(sourceBindings).map((key) => parsePortValue(key)).filter((p): p is number => p !== null),
    sourcePrimary,
  ]);

  const clonePortBindings: Record<number, number> = {};
  let clonePrimaryPort = sourcePrimary;

  if (isHostNetwork) {
    // Identity mapping; shift the whole port block to avoid collisions.
    const delta = findHostPortDelta(usedPorts, hostNetworkIp ?? resolvedHostIp, sourceContainerPorts);
    for (const containerPort of sourceContainerPorts) {
      const shifted = containerPort + delta;
      clonePortBindings[shifted] = shifted;
      if (containerPort === sourcePrimary) clonePrimaryPort = shifted;
    }
    if (delta > 0) {
      warnings.push({
        code: 'CLONE_HOST_PORTS_SHIFTED',
        message: `Host networking cannot remap ports, so the port block was shifted by ${delta} to stay free on this node.`,
        field: 'primaryPort',
      });
    }
  } else if (shouldUseIpam(desiredNetworkMode)) {
    for (const containerPort of sourceContainerPorts) {
      clonePortBindings[containerPort] = containerPort;
    }
  } else {
    const ipKey = resolvedHostIp || WILDCARD_HOST;
    for (const containerPort of sourceContainerPorts) {
      const hostPort = findAvailableHostPort(usedPorts, resolvedHostIp, containerPort);
      clonePortBindings[containerPort] = hostPort;
      let portsForIp = usedPorts.get(ipKey);
      if (!portsForIp) {
        portsForIp = new Set();
        usedPorts.set(ipKey, portsForIp);
      }
      portsForIp.add(hostPort);
      if (containerPort === sourcePrimary) clonePrimaryPort = hostPort;
    }
  }

  // 8. Allocation.
  let allocationIp: string | null = null;
  let allocationPort: number | null = null;
  let allocationMode: ClonePlan['allocations']['mode'] = shouldUseIpam(desiredNetworkMode)
    ? 'ipam'
    : isHostNetwork
      ? 'host-public'
      : 'allocation';
  const allocationRequired = false;

  const allocationRows = shouldUseIpam(desiredNetworkMode)
    ? []
    : await prisma.nodeAllocation.findMany({
        where: { nodeId: targetNodeId, serverId: null },
        select: { id: true, ip: true, port: true, alias: true },
        orderBy: [{ ip: 'asc' }, { port: 'asc' }],
        take: 200,
      });

  if (raw.allocationId) {
    if (shouldUseIpam(desiredNetworkMode)) {
      blockers.push({
        code: ErrorCodes.SERVER_NETWORK_MODE_INVALID,
        message: 'Allocation IDs are only valid for host/bridge networking.',
        field: 'allocationId',
      });
    } else {
      const allocation = await prisma.nodeAllocation.findUnique({ where: { id: raw.allocationId } });
      if (!allocation || allocation.nodeId !== targetNodeId) {
        throw new ClonePlanError(ErrorCodes.ALLOCATION_NOT_FOUND, 'Allocation not found', 404);
      }
      if (allocation.serverId) {
        throw new ClonePlanError(
          ErrorCodes.ALLOCATION_ALREADY_ASSIGNED,
          'Allocation is already assigned to a server',
          409,
        );
      }
      allocationIp = allocation.ip;
      allocationPort = allocation.port;
      clonePrimaryPort = allocation.port;
      hostNetworkIp = allocation.ip;
      allocationMode = 'allocation';
    }
  }

  const finalEnvironment: Record<string, string> = {
    ...resolvedEnvironment,
    ...(allocationIp ? { CATALYST_NETWORK_IP: allocationIp } : {}),
    ...(isHostNetwork && hostNetworkIp && !allocationIp ? { CATALYST_NETWORK_IP: hostNetworkIp } : {}),
  };

  // 9. Disk capacity (full clone only).
  const probe = args.probe;
  if (mode === 'full') {
    if (!probe || probe.sourceBytes === null || probe.targetFreeBytes === null) {
      warnings.push({
        code: 'CLONE_SOURCE_SIZE_UNKNOWN',
        message: 'Could not measure the source data size; the disk-space check was skipped.',
        field: 'source',
      });
    } else if (probe.targetFreeBytes < probe.sourceBytes * 1.1) {
      blockers.push({
        code: ErrorCodes.CLONE_INSUFFICIENT_DISK,
        message: 'The target node does not have enough free disk space for this clone.',
        field: 'nodeId',
      });
    } else if (probe.targetFreeBytes < probe.sourceBytes * 1.5) {
      warnings.push({
        code: 'CLONE_DISK_TIGHT',
        message: 'Free disk space on the target node is less than 1.5× the source size.',
        field: 'nodeId',
      });
    }
  }

  // 10. Omitted surfaces.
  if (source._count?.databases > 0 && !raw.includeDatabases) {
    warnings.push({
      code: 'CLONE_DATABASES_OMITTED',
      message: source._count.databases === 1
        ? 'The source has 1 database; the clone will not have one.'
        : `The source has ${source._count.databases} databases; the clone will not have them.`,
      field: 'includeDatabases',
    });
  }
  if (source._count?.scheduledTasks > 0 && !raw.includeScheduledTasks) {
    warnings.push({
      code: 'CLONE_SCHEDULES_OMITTED',
      message: 'Scheduled tasks are not copied by default.',
      field: 'includeScheduledTasks',
    });
  }

  const includeInstalledMods =
    raw.includeInstalledMods ?? mode === 'full';

  // Optional surfaces are separate capabilities. Never let a clone grant or
  // ownership of the source implicitly authorize copying these records.
  if (raw.includeAccess && !auth.canShare) {
    blockers.push({
      code: ErrorCodes.PERMISSION_DENIED,
      message: 'The server.share permission is required to copy server access.',
      field: 'includeAccess',
    });
  }
  if (raw.includeRoleGrants && !auth.canShare) {
    blockers.push({
      code: ErrorCodes.PERMISSION_DENIED,
      message: 'The server.share permission is required to copy server role links.',
      field: 'includeRoleGrants',
    });
  }
  if (raw.includeScheduledTasks && !auth.canSchedule) {
    blockers.push({
      code: ErrorCodes.PERMISSION_DENIED,
      message: 'The server.schedule permission is required to copy scheduled tasks.',
      field: 'includeScheduledTasks',
    });
  }
  if (raw.includeDatabases && !auth.canCopyDatabases) {
    blockers.push({
      code: ErrorCodes.PERMISSION_DENIED,
      message: 'The database.read and database.create permissions are required to copy databases.',
      field: 'includeDatabases',
    });
  }
  if (includeInstalledMods && !auth.canManageMods) {
    blockers.push({
      code: ErrorCodes.PERMISSION_DENIED,
      message: 'The mods.manage permission is required to copy installed mods.',
      field: 'includeInstalledMods',
    });
  }

  if (mode === 'configuration' && includeInstalledMods && source._count?.installedMods > 0) {
    warnings.push({
      code: 'CLONE_MODS_NOT_REINSTALLED',
      message: 'Installed-mod records are copied, but the template install must also place the files.',
      field: 'includeInstalledMods',
    });
  }

  // 11. Cross-node change set.
  const crossNode = source.nodeId !== targetNodeId;
  if (crossNode && !auth.canTransfer) {
    blockers.push({
      code: ErrorCodes.PERMISSION_DENIED,
      message: 'The server.migrate permission is required to clone onto a different node.',
      field: 'nodeId',
    });
  }
  const sourceDataDir = `${source.node?.serverDataDir || '/var/lib/catalyst/servers'}/${source.uuid}`;
  const targetDataDir = `${node.serverDataDir || '/var/lib/catalyst/servers'}/<new-uuid>`;

  if (crossNode) {
    changes.unshift(
      {
        field: 'node',
        label: 'Node',
        from: source.node?.name ?? source.nodeId,
        to: node.name,
        nodeSpecific: true,
      },
      {
        field: 'location',
        label: 'Location',
        from: source.location?.name ?? source.locationId,
        to: node.location?.name ?? node.locationId,
        nodeSpecific: true,
      },
      {
        field: 'dataDir',
        label: 'Data directory',
        from: sourceDataDir,
        to: targetDataDir,
        nodeSpecific: true,
      },
      {
        field: 'sftp',
        label: 'SFTP endpoint',
        from: `${source.node?.hostname ?? ''}:${source.node?.sftpPort ?? ''}`,
        to: `${node.hostname}:${node.sftpPort}`,
        nodeSpecific: true,
      },
    );
  }
  changes.push(
    {
      field: 'primaryIp',
      label: 'IP address',
      from: source.primaryIp,
      to: allocationIp ?? (shouldUseIpam(desiredNetworkMode) ? 'auto-assigned' : hostNetworkIp),
      nodeSpecific: true,
    },
    {
      field: 'primaryPort',
      label: 'Primary port',
      from: sourcePrimary,
      to: clonePrimaryPort,
      nodeSpecific: true,
    },
    {
      field: 'portBindings',
      label: 'Port mappings',
      from: JSON.stringify(sourceBindings),
      to: JSON.stringify(clonePortBindings),
      nodeSpecific: true,
    },
  );

  const estimatedDurationSec =
    mode === 'full' && probe?.sourceBytes
      ? Math.max(5, Math.round(probe.sourceBytes / ESTIMATED_THROUGHPUT_BYTES_PER_SEC))
      : null;

  const plan: ClonePlan = {
    mode,
    crossNode,
    source: {
      id: source.id,
      uuid: source.uuid,
      name: source.name,
      status: sourceStatus,
      nodeId: source.nodeId,
      nodeName: source.node?.name ?? source.nodeId,
      locationId: source.locationId,
      locationName: source.location?.name ?? source.locationId,
      templateId: source.templateId,
      templateName: template?.name ?? source.templateId,
      networkMode: source.networkMode,
      primaryIp: source.primaryIp,
      primaryPort: sourcePrimary,
      dataDir: sourceDataDir,
      dataSizeBytes: probe?.sourceBytes ?? null,
      installedMods: source._count?.installedMods ?? 0,
      scheduledTasks: source._count?.scheduledTasks ?? 0,
      subUsers: source._count?.access ?? 0,
      databases: source._count?.databases ?? 0,
      templateVariables: Array.from(declaredNames),
    },
    target: {
      nodeId: node.id,
      nodeName: node.name,
      locationId: node.locationId,
      locationName: node.location?.name ?? node.locationId,
      isOnline: Boolean(node.isOnline),
      agentVersion: node.agentVersion ?? null,
      serverDataDir: node.serverDataDir || '/var/lib/catalyst/servers',
      sftpPort: node.sftpPort,
      publicAddress: node.publicAddress,
      supportedNetworkModes,
      capacity: {
        memoryFreeMb:
          effectiveMaxMemory === Infinity ? 'unlimited' : effectiveMaxMemory - totalAllocatedMemory,
        cpuFreeCores: effectiveMaxCpu === Infinity ? 'unlimited' : effectiveMaxCpu - totalAllocatedCpu,
        diskFreeBytes: probe?.targetFreeBytes ?? null,
      },
    },
    resolved: {
      name: raw.name ?? `${source.name} Copy`,
      ownerId: effectiveOwnerId,
      nodeId: node.id,
      locationId: node.locationId,
      templateId: source.templateId,
      networkMode: desiredNetworkMode,
      primaryIp: allocationIp ?? (shouldUseIpam(desiredNetworkMode) ? null : hostNetworkIp),
      primaryPort: clonePrimaryPort,
      portBindings: clonePortBindings,
      allocatedMemoryMb: resolvedMemoryMb,
      allocatedCpuCores: resolvedCpuCores,
      allocatedDiskMb: resolvedDiskMb,
      allocatedSwapMb: resolvedSwapMb,
      ioWeight: resolvedIoWeight,
      cpuAffinity: resolvedCpuAffinity,
      backupAllocationMb: resolvedBackupAllocationMb,
      databaseAllocation: resolvedDatabaseAllocation,
      backupStorageMode: resolvedBackupStorageMode,
      environment: finalEnvironment,
      image: resolvedImage,
      includeInstalledMods,
    },
    allocations: {
      required: allocationRequired,
      mode: allocationMode,
      available: allocationRows.map((row) => ({
        id: row.id,
        ip: row.ip,
        port: row.port,
        alias: row.alias ?? null,
      })),
      selected: allocationIp && allocationPort
        ? { id: raw.allocationId as string, ip: allocationIp, port: allocationPort }
        : null,
    },
    requirements: {
      sourceStopped: mode === 'full',
      installWillRun: mode === 'configuration',
      estimatedDurationSec,
    },
    includeSurfaces: {
      access: raw.includeAccess,
      roleGrants: raw.includeRoleGrants,
      scheduledTasks: raw.includeScheduledTasks,
      databases: raw.includeDatabases,
    },
    changes,
    blockers,
    warnings,
  };

  if (auth.canShare && (raw.includeAccess || raw.includeRoleGrants)) {
    const coverageIssues = await findCloneCoverageIssues({
      source,
      targetOwnerId: effectiveOwnerId,
      includeAccess: raw.includeAccess,
      includeRoleGrants: raw.includeRoleGrants,
      auth,
    });
    for (const issue of coverageIssues) {
      plan.blockers.push({
        code: ErrorCodes.PERMISSION_DENIED,
        message: issue.reason === 'invalid'
          ? 'A copied access row contains invalid permissions.'
          : `You cannot copy access granting permissions you do not hold: ${issue.permissions.join(', ')}`,
        field: issue.surface === 'access' ? 'includeAccess' : 'includeRoleGrants',
        params: { permissions: issue.permissions.join(', ') },
      });
    }
  }

  // Target node offline blocks both modes: full clone needs the agent to copy
  // and a configuration clone needs it to install.
  if (!node.isOnline) {
    plan.blockers.push({
      code: ErrorCodes.CLONE_TARGET_NODE_OFFLINE,
      message: 'The target node is offline.',
      field: 'nodeId',
    });
  }

  return plan;
}

/** Stable fingerprint of everything that must not change between preflight and submit. */
export function cloneFingerprint(plan: ClonePlan): string {
  const stable = {
    source: plan.source.id,
    sourceStatus: plan.source.status,
    targetNodeId: plan.resolved.nodeId,
    mode: plan.mode,
    networkMode: plan.resolved.networkMode,
    allocationId: plan.allocations.selected?.id ?? null,
    ownerId: plan.resolved.ownerId,
    memory: plan.resolved.allocatedMemoryMb,
    cpu: plan.resolved.allocatedCpuCores,
    disk: plan.resolved.allocatedDiskMb,
    primaryPort: plan.resolved.primaryPort,
    portBindings: plan.resolved.portBindings,
    includeInstalledMods: plan.resolved.includeInstalledMods,
    includeSurfaces: plan.includeSurfaces,
  };
  return crypto.createHash('sha256').update(JSON.stringify(stable)).digest('hex').slice(0, 32);
}

/** Throw the first blocker as a `ClonePlanError` — used by the submit path. */
export function assertPlanHasNoBlockers(plan: ClonePlan): void {
  const blocker = plan.blockers[0];
  if (blocker) {
    throw new ClonePlanError(blocker.code, blocker.message, 400, {
      field: blocker.field,
      ...(blocker.params ?? {}),
    });
  }
}

// ── Persistence ─────────────────────────────────────────────────────────────

