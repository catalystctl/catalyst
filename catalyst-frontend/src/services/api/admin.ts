import apiClient from './client';
import { DEFAULT_MAX_UPLOAD_MB } from './files';
import type { CreateIpPoolPayload, IpPool } from '../../types/ipam';
import type {
  AdminHealthResponse,
  AdminRolesResponse,
  AdminServerAction,
  AdminServerActionResponse,
  AdminServersResponse,
  AdminStats,
  AdminUsersResponse,
  AdminNodesResponse,
  AuditLogsResponse,
  DatabaseHost,
  ModManagerSettings,
  BackupSecondarySettings,
  SmtpSettings,
  SecuritySettings,
  McpSettings,
  LocalizationSettings,
  AuthLockoutsResponse,
  Role,
  RolePreset,
  SystemErrorsResponse,
  UpdateStatusResponse,
  UpdateSettingsResponse,
  UpdateStateResponse,
  UpdateLevel,
  DatabaseHostPingResult,
  DbStatusResult,
  EnvOverview,
  EnvRestartStatus,
  PanelRestartResult,
} from '../../types/admin';

type ApiResponse<T> = {
  success: boolean;
  data?: T;
  message?: string;
  error?: string;
};

export const adminApi = {
  stats: async () => {
    const data = await apiClient.get<AdminStats>('/api/admin/stats');
    return data;
  },
  health: async () => {
    const data = await apiClient.get<AdminHealthResponse>('/api/admin/health');
    return data;
  },
  listUsers: async (params?: { page?: number; limit?: number; search?: string }) => {
    const data = await apiClient.get<AdminUsersResponse>('/api/admin/users', { params });
    return data;
  },
  listRoles: async () => {
    const data = await apiClient.get<AdminRolesResponse>('/api/admin/roles');
    return data.roles;
  },
  createUser: async (payload: {
    email: string;
    username: string;
    password: string;
    roleIds?: string[];
    serverIds?: string[];
  }) => {
    const data = await apiClient.post<AdminUsersResponse['users'][number]>(
      '/api/admin/users',
      payload,
    );
    return data;
  },
  updateUser: async (
    userId: string,
    payload: {
      email?: string;
      username?: string;
      password?: string;
      roleIds?: string[];
      serverIds?: string[];
    },
  ) => {
    const data = await apiClient.put<AdminUsersResponse['users'][number]>(
      `/api/admin/users/${userId}`,
      payload,
    );
    return data;
  },
  getUserServers: async (userId: string) => {
    const data = await apiClient.get<{ serverIds: string[] }>(`/api/admin/users/${userId}/servers`);
    return data.serverIds;
  },
  deleteUser: async (userId: string) => {
    const data = await apiClient.post<{ success: boolean }>(`/api/admin/users/${userId}/delete`);
    return data;
  },
  listServers: async (params?: {
    page?: number;
    limit?: number;
    status?: string;
    search?: string;
    owner?: string;
  }) => {
    const data = await apiClient.get<AdminServersResponse>('/api/admin/servers', { params });
    return data;
  },
  bulkServerAction: async (payload: {
    serverIds: string[];
    action: AdminServerAction;
    reason?: string;
  }) => {
    const data = await apiClient.post<AdminServerActionResponse>('/api/admin/servers/actions', payload);
    return data;
  },
  listNodes: async (params?: { search?: string }) => {
    const data = await apiClient.get<AdminNodesResponse>('/api/admin/nodes', { params });
    return data;
  },
  suspendServer: async (serverId: string, reason?: string) => {
    const data = await apiClient.post<ApiResponse<void>>(`/api/servers/${serverId}/suspend`, {
      reason,
    });
    return data;
  },
  unsuspendServer: async (serverId: string) => {
    const data = await apiClient.post<ApiResponse<void>>(`/api/servers/${serverId}/unsuspend`);
    return data;
  },
  listAuditLogs: async (params?: {
    page?: number;
    limit?: number;
    userId?: string;
    action?: string;
    resource?: string;
    from?: string;
    to?: string;
    /** Server-side free-text search across action/resource/ids/actor/details. */
    q?: string;
  }) => {
    const data = await apiClient.get<AuditLogsResponse>('/api/admin/audit-logs', { params });
    return data;
  },
  listIpPools: async () => {
    const data = await apiClient.get<ApiResponse<IpPool[]>>('/api/admin/ip-pools');
    return Array.isArray(data.data) ? data.data : [];
  },
  createIpPool: async (payload: CreateIpPoolPayload) => {
    const data = await apiClient.post<ApiResponse<IpPool>>('/api/admin/ip-pools', payload);
    return data.data;
  },
  updateIpPool: async (poolId: string, payload: Partial<CreateIpPoolPayload>) => {
    const data = await apiClient.put<ApiResponse<IpPool>>(
      `/api/admin/ip-pools/${poolId}`,
      payload,
    );
    return data.data;
  },
  deleteIpPool: async (poolId: string) => {
    const data = await apiClient.delete<ApiResponse<void>>(`/api/admin/ip-pools/${poolId}`);
    return data;
  },
  listDatabaseHosts: async () => {
    const data = await apiClient.get<ApiResponse<DatabaseHost[]>>('/api/admin/database-hosts');
    return Array.isArray(data.data) ? data.data : [];
  },
  createDatabaseHost: async (payload: {
    name: string;
    host: string;
    port?: number;
    username: string;
    password: string;
    engine?: string;
    database?: string;
  }) => {
    const data = await apiClient.post<ApiResponse<DatabaseHost>>(
      '/api/admin/database-hosts',
      payload,
    );
    return data.data;
  },
  updateDatabaseHost: async (
    hostId: string,
    payload: {
      name?: string;
      host?: string;
      port?: number;
      username?: string;
      password?: string;
      engine?: string;
      database?: string;
    },
  ) => {
    const data = await apiClient.put<ApiResponse<DatabaseHost>>(
      `/api/admin/database-hosts/${hostId}`,
      payload,
    );
    return data.data;
  },
  deleteDatabaseHost: async (hostId: string) => {
    const data = await apiClient.delete<ApiResponse<void>>(`/api/admin/database-hosts/${hostId}`);
    return data;
  },
  pingDatabaseHost: async (hostId: string) => {
    const data = await apiClient.get<ApiResponse<DatabaseHostPingResult>>(`/api/admin/database-hosts/${hostId}/ping`);
    return data.data;
  },
  getDbStatus: async () => {
    const data = await apiClient.get<ApiResponse<DbStatusResult>>('/api/admin/db-status');
    return data.data;
  },
  getSmtpSettings: async () => {
    const data = await apiClient.get<ApiResponse<SmtpSettings>>('/api/admin/smtp');
    return data.data;
  },
  updateSmtpSettings: async (payload: SmtpSettings) => {
    const data = await apiClient.put<ApiResponse<void>>('/api/admin/smtp', payload);
    return data;
  },
  getSecuritySettings: async () => {
    const data = await apiClient.get<ApiResponse<SecuritySettings>>('/api/admin/security-settings');
    return data.data;
  },
  getFileTunnelUploadLimit: async (): Promise<number> => {
    const data = await apiClient.get<ApiResponse<{ maxUploadMb: number }>>(
      '/api/admin/settings/file-tunnel-upload-limit',
    );
    return data.data?.maxUploadMb ?? DEFAULT_MAX_UPLOAD_MB;
  },
  updateSecuritySettings: async (payload: SecuritySettings) => {
    const data = await apiClient.put<ApiResponse<void>>('/api/admin/security-settings', payload);
    return data;
  },
  getLocalizationSettings: async () => {
    const data = await apiClient.get<ApiResponse<LocalizationSettings>>('/api/admin/localization-settings');
    return data.data;
  },
  updateLocalizationSettings: async (payload: LocalizationSettings) => {
    const data = await apiClient.put<ApiResponse<LocalizationSettings>>('/api/admin/localization-settings', payload);
    return data;
  },
  getMcpSettings: async () => {
    const data = await apiClient.get<ApiResponse<McpSettings>>('/api/admin/mcp-settings');
    return data.data;
  },
  updateMcpSettings: async (payload: McpSettings) => {
    const data = await apiClient.put<ApiResponse<McpSettings>>('/api/admin/mcp-settings', payload);
    return data.data;
  },
  getModManagerSettings: async () => {
    const data = await apiClient.get<ApiResponse<ModManagerSettings>>('/api/admin/mod-manager');
    return data.data;
  },
  updateModManagerSettings: async (payload: ModManagerSettings) => {
    const data = await apiClient.put<ApiResponse<void>>('/api/admin/mod-manager', payload);
    return data;
  },
  getBackupSecondarySettings: async () => {
    const data = await apiClient.get<ApiResponse<BackupSecondarySettings>>('/api/admin/backup-secondary');
    return data.data;
  },
  updateBackupSecondarySettings: async (payload: BackupSecondarySettings) => {
    const data = await apiClient.put<ApiResponse<BackupSecondarySettings>>(
      '/api/admin/backup-secondary',
      payload,
    );
    return data;
  },
  listAuthLockouts: async (params?: { page?: number; limit?: number; search?: string }) => {
    const data = await apiClient.get<AuthLockoutsResponse>('/api/admin/auth-lockouts', {
      params,
    });
    return data;
  },
  clearAuthLockout: async (lockoutId: string) => {
    const data = await apiClient.delete<ApiResponse<void>>(`/api/admin/auth-lockouts/${lockoutId}`);
    return data;
  },
  exportAuditLogs: async (params?: {
    userId?: string;
    action?: string;
    resource?: string;
    from?: string;
    to?: string;
    format?: 'csv' | 'json';
  }) => {
    const data = await apiClient.get<string>('/api/admin/audit-logs/export', {
      params,
      responseType: 'text',
    });
    return data;
  },
  getThemeSettings: async () => {
    const data = await apiClient.get<ApiResponse<any>>('/api/admin/theme-settings');
    return data.data;
  },
  updateThemeSettings: async (payload: any) => {
    const data = await apiClient.patch<ApiResponse<any>>('/api/admin/theme-settings', payload);
    return data.data;
  },
  // OIDC provider configuration
  getOidcConfig: async () => {
    const data = await apiClient.get<ApiResponse<Record<string, { clientId: string; clientSecret: string; discoveryUrl: string; source: string }>>>('/api/admin/oidc-config');
    return data.data;
  },
  updateOidcConfig: async (payload: { whmcs?: { clientId?: string; clientSecret?: string; discoveryUrl?: string }; paymenter?: { clientId?: string; clientSecret?: string; discoveryUrl?: string } }) => {
    const data = await apiClient.patch<ApiResponse<{ message: string }>>('/api/admin/oidc-config', payload);
    return data;
  },
  // Environment variables
  getEnvSettings: async () => {
    const data = await apiClient.get<ApiResponse<EnvOverview>>('/api/admin/environment');
    return data.data;
  },
  updateEnvSettings: async (values: Record<string, string | null>) => {
    const data = await apiClient.put<ApiResponse<EnvOverview>>('/api/admin/environment', { values });
    return data.data;
  },
  resetEnvSetting: async (key: string) => {
    const data = await apiClient.delete<ApiResponse<EnvOverview>>(
      `/api/admin/environment/${encodeURIComponent(key)}`,
    );
    return data.data;
  },
  getEnvRestartStatus: async () => {
    const data = await apiClient.get<ApiResponse<EnvRestartStatus>>(
      '/api/admin/environment/restart-status',
    );
    return data.data;
  },
  restartPanel: async () => {
    const data = await apiClient.post<ApiResponse<PanelRestartResult>>(
      '/api/admin/environment/restart',
    );
    return data.data;
  },
  // Ban a user
  banUser: async (userId: string, reason?: string, expiresInSeconds?: number) => {
    const data = await apiClient.post<ApiResponse<void>>(
      `/api/admin/users/${userId}/ban`,
      { reason, ...(expiresInSeconds ? { expiresInSeconds } : {}) },
    );
    return data;
  },
  // Unban a user
  unbanUser: async (userId: string) => {
    const data = await apiClient.post<ApiResponse<void>>(
      `/api/admin/users/${userId}/unban`
    );
    return data;
  },
  // Wipe all passkeys for a user
  wipePasskeys: async (userId: string) => {
    const data = await apiClient.delete<ApiResponse<{ wiped: number }>>(
      `/api/admin/users/${userId}/passkeys`
    );
    return data;
  },
  // Wipe 2FA for a user
  wipeTwoFactor: async (userId: string) => {
    const data = await apiClient.delete<ApiResponse<void>>(
      `/api/admin/users/${userId}/two-factor`
    );
    return data;
  },
  // Enforce/unenforce 2FA for a user
  enforceTwoFactor: async (userId: string, enforce: boolean) => {
    const data = await apiClient.put<ApiResponse<{ twoFactorEnabled: boolean }>>(
      `/api/admin/users/${userId}/enforce-2fa`,
      { enforce }
    );
    return data;
  },
  // Unlink an SSO account from a user
  unlinkAccount: async (userId: string, accountId: string) => {
    const data = await apiClient.delete<ApiResponse<void>>(
      `/api/admin/users/${userId}/accounts/${accountId}`
    );
    return data;
  },
  // Manually verify a user's email address (no email sent)
  verifyUserEmail: async (userId: string) => {
    const data = await apiClient.put<ApiResponse<void>>(
      `/api/admin/users/${userId}/verify-email`
    );
    return data;
  },
  // Get user roles
  getUserRoles: async (userId: string) => {
    const data = await apiClient.get<ApiResponse<{ roles: Role[]; permissions: string[] }>>(
      `/api/roles/users/${userId}/roles`
    );
    return data.data;
  },
  // Assign role to user
  assignRole: async (roleId: string, userId: string) => {
    const data = await apiClient.post<ApiResponse<void>>(
      `/api/roles/${roleId}/users/${userId}`
    );
    return data;
  },
  // Remove role from user
  removeRole: async (roleId: string, userId: string) => {
    const data = await apiClient.delete<ApiResponse<void>>(
      `/api/roles/${roleId}/users/${userId}`
    );
    return data;
  },
  // Get role presets
  getRolePresets: async () => {
    const data = await apiClient.get<ApiResponse<RolePreset[]>>('/api/roles/presets');
    return Array.isArray(data.data) ? data.data : [];
  },
  listSystemErrors: async (params?: {
    page?: number;
    limit?: number;
    level?: string;
    component?: string;
    nodeId?: string;
    resolved?: boolean;
    from?: string;
    to?: string;
  }) => {
    const data = await apiClient.get<SystemErrorsResponse>('/api/admin/system-errors', { params });
    return data;
  },
  resolveSystemError: async (id: string) => {
    const data = await apiClient.post<{ success: boolean }>(`/api/admin/system-errors/${id}/resolve`);
    return data;
  },
  exportSystemErrors: async (params?: {
    level?: string;
    component?: string;
    nodeId?: string;
    resolved?: boolean;
    from?: string;
    to?: string;
    format?: 'json' | 'markdown';
  }) => {
    const data = await apiClient.get<string>('/api/admin/system-errors/export', {
      params,
      responseType: 'text',
    });
    return data;
  },
  exportDiagnostics: async (params?: {
    hours?: number;
    from?: string;
    to?: string;
    nodes?: string;
    servers?: string;
    redaction?: 'standard' | 'strict';
    sections?: string;
  }) => {
    const data = await apiClient.get<Blob>('/api/admin/diagnostics/export', {
      params,
      responseType: 'blob',
    });
    return data;
  },
  resolveAllSystemErrors: async (payload?: {
    level?: string;
    component?: string;
    nodeId?: string;
    resolved?: string | boolean;
    from?: string;
    to?: string;
  }) => {
    const data = await apiClient.post<{ success: boolean; resolvedCount: number }>(
      '/api/admin/system-errors/resolve-all',
      payload ?? {},
    );
    return data;
  },
  updateStatus: async () => {
    const data = await apiClient.get<UpdateStatusResponse>('/api/admin/update/status');
    return data;
  },
  updateSettings: async () => {
    const data = await apiClient.get<UpdateSettingsResponse>('/api/admin/update/settings');
    return data;
  },
  saveUpdateSettings: async (payload: {
    enabled?: boolean;
    autoTrigger?: boolean;
    intervalMs?: number;
  }) => {
    const data = await apiClient.put<UpdateSettingsResponse>(
      '/api/admin/update/settings',
      payload,
    );
    return data;
  },
  checkForUpdate: async () => {
    const data = await apiClient.post<UpdateStatusResponse>('/api/admin/update/check', {});
    return data;
  },
  /**
   * Approve or revoke automatic agent updates for a set of nodes.
   * Nodes left out keep updating manually from the panel.
   */
  setNodeAutoUpdate: async (nodeIds: string[], enabled: boolean) => {
    const data = await apiClient.patch<{
      success: boolean;
      data: { updated: number; enabled: boolean };
    }>('/api/nodes/auto-update', { nodeIds, enabled });
    return data;
  },
  updateState: async () => {
    const data = await apiClient.get<UpdateStateResponse>('/api/admin/update/state');
    return data;
  },
  triggerUpdate: async (level?: UpdateLevel) => {
    // The backend awaits the full image pull before responding, which takes
    // minutes — far past the client's default 15s timeout. Without a long
    // timeout the request aborts mid-pull and shows a spurious failure even
    // though the update keeps running (progress streams via updateState).
    // `level` restricts how far the update may go; omitted keeps host policy.
    const data = await apiClient.post<{
      success: boolean;
      message: string;
      /** False when the host answered up-to-date without recreating containers. */
      started?: boolean;
    }>(
      '/api/admin/update/trigger',
      level ? { level } : {},
      { timeoutMs: 10 * 60 * 1000 },
    );
    return data;
  },
};
