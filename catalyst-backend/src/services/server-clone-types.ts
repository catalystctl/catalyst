import { ServerState } from '../shared-types.js';


export type CloneMode = 'full' | 'configuration';

export interface CloneRequest {
  mode: CloneMode;
  name?: string;
  description?: string;
  targetNodeId: string;
  allocationId?: string;
  networkMode?: string;
  ownerId?: string;
  allocatedMemoryMb?: number;
  allocatedCpuCores?: number;
  allocatedDiskMb?: number;
  allocatedSwapMb?: number;
  ioWeight?: number;
  /**
   * Canonical CPU pin mask. Omitted keeps the source's pin; an explicit null
   * unpins the clone.
   */
  cpuAffinity?: string | null;
  backupAllocationMb?: number;
  databaseAllocation?: number;
  environment?: Record<string, string>;
  backupStorageMode?: string;
  copyBackupCredentials?: boolean;
  includeAccess: boolean;
  includeRoleGrants: boolean;
  includeScheduledTasks: boolean;
  includeDatabases: boolean;
  includeInstalledMods?: boolean;
}

export interface CloneAuth {
  userId: string;
  /** panel server.create OR node.create_servers on the target node. */
  canCreate: boolean;
  /** user.create (or admin.write) — required to set a different owner. */
  canSetOwner: boolean;
  /** server.migrate on the source — required for a cross-node target. */
  canTransfer: boolean;
  /** admin.write — may clone a suspended source / copy backup credentials. */
  canManageSuspended: boolean;
  /** admin.write — may override undeclared process-environment keys. */
  canSetArbitraryEnvironment: boolean;
  /** Caller can create on the target node; no separate node grant is implied. */
  canAccessTargetNode: boolean;
  /** Source file.read — required for a full file copy and retry. */
  canReadFiles: boolean;
  /** Source server.share — required to copy shares or server-role links. */
  canShare: boolean;
  /** Source server.schedule — required to copy scheduled tasks. */
  canSchedule: boolean;
  /** Source database.read + database.create — required to copy databases. */
  canCopyDatabases: boolean;
  /** Source mods.manage — required to copy installed-mod records. */
  canManageMods: boolean;
  /** Effective source permissions (user ∧ key), used to cover copied grants. */
  sourcePermissions: readonly string[];
}

export interface CloneProbe {
  sourceBytes: number | null;
  targetFreeBytes: number | null;
}

export interface CloneBlocker {
  code: string;
  message: string;
  field?: string;
  /** Values for `{{placeholders}}` in the translated error message. */
  params?: Record<string, unknown>;
}

export interface CloneWarning {
  code: string;
  message: string;
  field?: string;
}

export interface CloneChange {
  field: string;
  label: string;
  from: string | number | null;
  to: string | number | null;
  nodeSpecific: boolean;
}

export interface ClonePlan {
  mode: CloneMode;
  crossNode: boolean;
  source: {
    id: string;
    uuid: string;
    name: string;
    status: string;
    nodeId: string;
    nodeName: string;
    locationId: string;
    locationName: string;
    templateId: string;
    templateName: string;
    networkMode: string;
    primaryIp: string | null;
    primaryPort: number;
    dataDir: string;
    dataSizeBytes: number | null;
    installedMods: number;
    scheduledTasks: number;
    subUsers: number;
    databases: number;
    /** Template variable names, used for stale-env detection. */
    templateVariables: string[];
  };
  target: {
    nodeId: string;
    nodeName: string;
    locationId: string;
    locationName: string;
    isOnline: boolean;
    agentVersion: string | null;
    serverDataDir: string;
    sftpPort: number;
    publicAddress: string;
    supportedNetworkModes: string[];
    capacity: {
      memoryFreeMb: number | 'unlimited';
      cpuFreeCores: number | 'unlimited';
      diskFreeBytes: number | null;
    };
  };
  resolved: {
    name: string;
    ownerId: string;
    nodeId: string;
    locationId: string;
    templateId: string;
    networkMode: string;
    primaryIp: string | null;
    primaryPort: number;
    portBindings: Record<number, number>;
    allocatedMemoryMb: number;
    allocatedCpuCores: number;
    allocatedDiskMb: number;
    allocatedSwapMb: number;
    ioWeight: number;
    /** Canonical CPU pin, or null when the clone runs unpinned. */
    cpuAffinity: string | null;
    backupAllocationMb: number;
    databaseAllocation: number;
    backupStorageMode: string;
    environment: Record<string, string>;
    image: string;
    /** True when installed mods are copied to the clone. */
    includeInstalledMods: boolean;
  };
  allocations: {
    required: boolean;
    mode: 'ipam' | 'allocation' | 'host-public' | 'none';
    available: Array<{ id: string; ip: string; port: number; alias: string | null }>;
    selected: { id: string; ip: string; port: number } | null;
  };
  /** Portable panel surfaces included in this clone. */
  includeSurfaces: {
    access: boolean;
    roleGrants: boolean;
    scheduledTasks: boolean;
    databases: boolean;
  };
  requirements: {
    sourceStopped: boolean;
    installWillRun: boolean;
    estimatedDurationSec: number | null;
  };
  changes: CloneChange[];
  blockers: CloneBlocker[];
  warnings: CloneWarning[];
}

/** A resolution failure the route translates into an `apiError`. */
export class ClonePlanError extends Error {
  readonly code: string;
  readonly status: number;
  readonly params?: Record<string, unknown>;
  constructor(code: string, message: string, status = 400, params?: Record<string, unknown>) {
    super(message);
    this.name = 'ClonePlanError';
    this.code = code;
    this.status = status;
    this.params = params;
  }
}

export const TRANSITIONAL_STATUSES = new Set<string>([
  ServerState.INSTALLING,
  ServerState.CLONING,
  ServerState.TRANSFERRING,
  ServerState.RESTORING,
  ServerState.CREATING_BACKUP,
]);

export const FULL_CLONE_ALLOWED_STATUSES = new Set<string>([ServerState.STOPPED, ServerState.CRASHED, ServerState.ERROR]);

