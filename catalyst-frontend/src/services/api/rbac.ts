import apiClient from './client';
import type { Role } from '../../types/admin';
import type {
  AccessGrant,
  AccessGrantScope,
  AccessLevelCatalog,
  AccessLevelDefinition,
  EffectiveAccessRow,
  EffectiveAccessSourceInput,
} from '../../components/admin/rbac/types';
import { cloneAccessGrant, normalizeGrantsForWrite } from '../../components/admin/rbac/grants';

type ApiResponse<T> = {
  success: boolean;
  data?: T;
  message?: string;
  error?: string;
};

export interface RbacRolePayload {
  name: string;
  description?: string | null;
  administratorLevel: boolean;
  grants: AccessGrant[];
}

export interface RbacRoleRecord extends Omit<Role, 'description' | 'grants' | 'permissions'> {
  description?: string | null;
  permissions?: string[];
  administratorLevel?: boolean;
  personalForUserId?: string | null;
  migratedFrom?: string[];
  grants?: AccessGrant[];
  users?: Array<{ id: string; email: string; username: string }>;
}

export interface RbacCatalog extends AccessLevelCatalog {
  panelPermissions: string[];
  nodePermissions: string[];
  serverPermissions: string[];
}

export interface EffectivePermissionRow extends EffectiveAccessRow {
  permission: string;
  sources?: EffectiveAccessSourceInput[];
}

export interface EffectiveAccessResponse {
  userId: string;
  superuser: boolean;
  panel: EffectivePermissionRow[];
  nodes: Array<{
    nodeId: string;
    nodeName: string;
    permissions: EffectivePermissionRow[];
  }>;
  servers: Array<{
    serverId: string;
    serverName: string;
    nodeId: string;
    permissions: EffectivePermissionRow[];
  }>;
  directAccess: AccessGrant[];
  migratedFrom: string[];
  inventoryLimited: boolean;
}

export interface DirectAccessResponse {
  grants: AccessGrant[];
  migratedFrom: string[];
}

export interface RbacMigrationStatus {
  active: boolean;
  version: number;
  baselineChecksum: string | null;
  currentChecksum: string;
  canRollback: boolean;
  notes: number;
  quarantines: number;
}

/** The subset of the dry-run plan the activation card shows. */
export interface RbacMigrationPlanSummary {
  checksum: string;
  stats: {
    users: number;
    roles: number;
    grantWrites: number;
    personalRolesCreated: number;
    shareQuarantines: number;
    apiKeyGrants: number;
    notes: number;
    differences: number;
    unexplainedDifferences: number;
  };
}

export interface RbacMigrationActor {
  id: string;
  email: string;
  username: string;
}

export interface RbacMigrationNote {
  id: string;
  kind: string;
  userId: string | null;
  roleId: string | null;
  detail: unknown;
  createdAt: string;
  user?: RbacMigrationActor | null;
  role?: { id: string; name: string } | null;
  dismissed: boolean;
}

export interface RbacQuarantinedShare {
  id: string;
  originalShareId: string;
  userId: string;
  serverId: string;
  permissions: string[];
  grantedById: string | null;
  systemOwnerGrant: boolean;
  reason: string;
  detail?: unknown;
  originalCreatedAt?: string | null;
  originalUpdatedAt?: string | null;
  createdAt: string;
  user?: RbacMigrationActor | null;
  server?: { id: string; name: string } | null;
}

export interface RbacMigrationReview {
  notes: RbacMigrationNote[];
  quarantines: RbacQuarantinedShare[];
}

const SCOPES = new Set<AccessGrantScope>(['panel', 'node', 'node_servers', 'server']);

function unwrap<T>(response: ApiResponse<T> | T): T | undefined {
  if (response && typeof response === 'object' && 'success' in response) {
    return response.data;
  }
  return response;
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    : [];
}

function grantFromRecord(value: unknown): AccessGrant | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (typeof record.scope !== 'string' || !SCOPES.has(record.scope as AccessGrantScope))
    return null;
  const scope = record.scope as AccessGrantScope;
  return {
    scope,
    nodeId:
      scope === 'node' || scope === 'node_servers'
        ? typeof record.nodeId === 'string'
          ? record.nodeId
          : null
        : null,
    serverId: scope === 'server' && typeof record.serverId === 'string' ? record.serverId : null,
    permissions: strings(record.permissions),
    expiresAt: typeof record.expiresAt === 'string' ? record.expiresAt : null,
  };
}

function grantsFromRecord(value: unknown): AccessGrant[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((entry) => {
    const grant = grantFromRecord(entry);
    return grant ? [grant] : [];
  });
}

function roleFromRecord(record: RbacRoleRecord): Role {
  const grants = grantsFromRecord(record.grants);
  const derivedPermissions = grants?.flatMap((grant) => grant.permissions) ?? [];
  return {
    ...record,
    description: record.description ?? undefined,
    permissions: record.permissions ?? [...new Set(derivedPermissions)],
    grants,
    administratorLevel: record.administratorLevel ?? false,
    personalForUserId: record.personalForUserId ?? null,
    migratedFrom: Array.isArray(record.migratedFrom) ? strings(record.migratedFrom) : [],
    users: Array.isArray(record.users) ? record.users : undefined,
    userCount: record.userCount ?? record.users?.length ?? 0,
    createdAt: record.createdAt ?? '',
    updatedAt: record.updatedAt ?? '',
  };
}

function levelFromRecord(value: unknown): AccessLevelDefinition | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'string') return null;
  return {
    id: record.id,
    label: typeof record.label === 'string' ? record.label : undefined,
    permissions: strings(record.permissions),
  };
}

function levelsFromRecord(value: unknown): AccessLevelDefinition[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((entry) => {
    const level = levelFromRecord(entry);
    return level ? [level] : [];
  });
}

function catalogFromRecord(value: unknown): RbacCatalog | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const panelGroups = Array.isArray(record.panelGroups)
    ? record.panelGroups.flatMap((entry) => {
        if (!entry || typeof entry !== 'object') return [];
        const group = entry as Record<string, unknown>;
        if (typeof group.id !== 'string') return [];
        const levels = levelsFromRecord(group.levels) ?? [];
        return [
          {
            id: group.id,
            label: typeof group.label === 'string' ? group.label : undefined,
            levels,
          },
        ];
      })
    : undefined;
  const panelToggles = Array.isArray(record.panelToggles)
    ? record.panelToggles.flatMap((entry) => {
        if (!entry || typeof entry !== 'object') return [];
        const toggle = entry as Record<string, unknown>;
        if (typeof toggle.id !== 'string' || typeof toggle.permission !== 'string') return [];
        return [
          {
            id: toggle.id,
            permission: toggle.permission,
            label: typeof toggle.label === 'string' ? toggle.label : undefined,
          },
        ];
      })
    : undefined;
  return {
    panelPermissions: strings(record.panelPermissions),
    nodePermissions: strings(record.nodePermissions),
    serverPermissions: strings(record.serverPermissions),
    panelGroups,
    panelToggles,
    nodeLevels: levelsFromRecord(record.nodeLevels),
    serverLevels: levelsFromRecord(record.serverLevels),
  };
}

function directFromRecord(value: unknown): DirectAccessResponse {
  if (!value || typeof value !== 'object') return { grants: [], migratedFrom: [] };
  const record = value as Record<string, unknown>;
  return {
    grants: grantsFromRecord(record.grants) ?? [],
    migratedFrom: strings(record.migratedFrom),
  };
}

function effectiveFromRecord(value: unknown): EffectiveAccessResponse | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const permissionRow = (entry: unknown): EffectivePermissionRow | null => {
    if (!entry || typeof entry !== 'object') return null;
    const row = entry as Record<string, unknown>;
    if (typeof row.permission !== 'string') return null;
    return {
      id: typeof row.id === 'string' ? row.id : undefined,
      permission: row.permission,
      allowed: row.allowed === true,
      sources: Array.isArray(row.sources) ? (row.sources as EffectiveAccessSourceInput[]) : [],
    };
  };
  const permissionRows = (value: unknown) =>
    Array.isArray(value)
      ? value.flatMap((entry) => {
          const row = permissionRow(entry);
          return row ? [row] : [];
        })
      : [];
  const nodes = Array.isArray(record.nodes)
    ? record.nodes.flatMap((entry) => {
        if (!entry || typeof entry !== 'object') return [];
        const node = entry as Record<string, unknown>;
        if (typeof node.nodeId !== 'string') return [];
        return [
          {
            nodeId: node.nodeId,
            nodeName: typeof node.nodeName === 'string' ? node.nodeName : node.nodeId,
            permissions: permissionRows(node.permissions),
          },
        ];
      })
    : [];
  const servers = Array.isArray(record.servers)
    ? record.servers.flatMap((entry) => {
        if (!entry || typeof entry !== 'object') return [];
        const server = entry as Record<string, unknown>;
        if (typeof server.serverId !== 'string') return [];
        return [
          {
            serverId: server.serverId,
            serverName: typeof server.serverName === 'string' ? server.serverName : server.serverId,
            nodeId: typeof server.nodeId === 'string' ? server.nodeId : '',
            permissions: permissionRows(server.permissions),
          },
        ];
      })
    : [];
  return {
    userId: typeof record.userId === 'string' ? record.userId : '',
    superuser: record.superuser === true,
    panel: permissionRows(record.panel),
    nodes,
    servers,
    directAccess: grantsFromRecord(record.directAccess) ?? [],
    migratedFrom: strings(record.migratedFrom),
    inventoryLimited: record.inventoryLimited === true,
  };
}

function idPath(id: string): string {
  return encodeURIComponent(id);
}

export const rbacApi = {
  listRoles: async (): Promise<Role[]> => {
    const response = await apiClient.get<ApiResponse<RbacRoleRecord[]>>('/api/rbac/roles');
    const records = unwrap(response);
    return Array.isArray(records)
      ? records.filter((record) => !record.personalForUserId).map(roleFromRecord)
      : [];
  },

  getRole: async (roleId: string): Promise<Role | undefined> => {
    const response = await apiClient.get<ApiResponse<RbacRoleRecord>>(
      `/api/rbac/roles/${idPath(roleId)}`,
    );
    const record = unwrap(response);
    return record && !record.personalForUserId ? roleFromRecord(record) : undefined;
  },

  createRole: async (payload: RbacRolePayload): Promise<Role | undefined> => {
    const response = await apiClient.post<ApiResponse<RbacRoleRecord>>('/api/rbac/roles', {
      ...payload,
      grants: normalizeGrantsForWrite(payload.grants),
    });
    const record = unwrap(response);
    return record ? roleFromRecord(record) : undefined;
  },

  updateRole: async (roleId: string, payload: RbacRolePayload): Promise<Role | undefined> => {
    const response = await apiClient.put<ApiResponse<RbacRoleRecord>>(
      `/api/rbac/roles/${idPath(roleId)}`,
      { ...payload, grants: normalizeGrantsForWrite(payload.grants) },
    );
    const record = unwrap(response);
    return record ? roleFromRecord(record) : undefined;
  },

  assignRole: async (roleId: string, userId: string): Promise<void> => {
    await apiClient.post<ApiResponse<void>>(
      `/api/rbac/users/${idPath(userId)}/roles/${idPath(roleId)}`,
      {},
    );
  },

  unassignRole: async (roleId: string, userId: string): Promise<void> => {
    await apiClient.delete<ApiResponse<void>>(
      `/api/rbac/users/${idPath(userId)}/roles/${idPath(roleId)}`,
    );
  },

  getCatalog: async (): Promise<RbacCatalog | undefined> => {
    const response = await apiClient.get<ApiResponse<RbacCatalog>>('/api/rbac/catalog');
    return catalogFromRecord(unwrap(response));
  },

  getDirectAccess: async (userId: string): Promise<DirectAccessResponse> => {
    const response = await apiClient.get<ApiResponse<DirectAccessResponse>>(
      `/api/rbac/users/${idPath(userId)}/direct-access`,
    );
    return directFromRecord(unwrap(response));
  },

  updateDirectAccess: async (userId: string, grants: AccessGrant[]): Promise<void> => {
    await apiClient.put<ApiResponse<void>>(`/api/rbac/users/${idPath(userId)}/direct-access`, {
      grants: normalizeGrantsForWrite(grants),
    });
  },

  getEffectiveAccess: async (userId?: string): Promise<EffectiveAccessResponse | undefined> => {
    const path = userId
      ? `/api/rbac/users/${idPath(userId)}/effective-access`
      : '/api/rbac/effective-access';
    const response = await apiClient.get<ApiResponse<EffectiveAccessResponse>>(path);
    return effectiveFromRecord(unwrap(response));
  },

  getMigrationStatus: async (): Promise<RbacMigrationStatus | undefined> => {
    const response = await apiClient.get<ApiResponse<RbacMigrationStatus>>('/api/rbac/migration/status');
    return unwrap(response);
  },

  getMigrationPlan: async (): Promise<RbacMigrationPlanSummary | undefined> => {
    const response = await apiClient.get<ApiResponse<RbacMigrationPlanSummary>>('/api/rbac/migration/plan');
    return unwrap(response);
  },

  applyMigration: async (checksum: string): Promise<void> => {
    await apiClient.post<ApiResponse<unknown>>('/api/rbac/migration/apply', { checksum });
  },

  getMigrationReview: async (): Promise<RbacMigrationReview> => {
    const response = await apiClient.get<ApiResponse<RbacMigrationReview>>('/api/rbac/migration/review');
    const data = unwrap(response);
    return {
      notes: Array.isArray(data?.notes) ? data.notes : [],
      quarantines: Array.isArray(data?.quarantines) ? data.quarantines : [],
    };
  },

  dismissMigrationNote: async (noteId: string, dismissed: boolean): Promise<void> => {
    await apiClient.post<ApiResponse<void>>(
      `/api/rbac/migration/notes/${idPath(noteId)}/dismiss`,
      { dismissed },
    );
  },

  restoreQuarantinedShare: async (quarantineId: string, checksum: string): Promise<void> => {
    await apiClient.post<ApiResponse<void>>(
      `/api/rbac/migration/quarantines/${idPath(quarantineId)}/restore`,
      { checksum },
    );
  },

  discardQuarantinedShare: async (quarantineId: string, checksum: string): Promise<void> => {
    await apiClient.post<ApiResponse<void>>(
      `/api/rbac/migration/quarantines/${idPath(quarantineId)}/discard`,
      { checksum },
    );
  },
};

// Kept exported for consumers that need to clone editor state without
// retaining API row metadata (id, roleId, createdAt, …).
export { cloneAccessGrant };
