import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { qk } from '../lib/queryKeys';
import { adminApi } from '../services/api/admin';
import { useStreamAwareInterval } from './useStreamAwareInterval';

export function useAdminStats(enabled = true) {
  return useQuery({
    queryKey: qk.adminStats(),
    queryFn: adminApi.stats,
    enabled,
    staleTime: 60_000,
    // CRUD SSE invalidates; slow safety poll for online/offline counts.
    refetchInterval: 300_000,
    refetchIntervalInBackground: false,
  });
}

export function useAdminHealth(enabled = true) {
  return useQuery({
    queryKey: qk.adminHealth(),
    queryFn: adminApi.health,
    enabled,
    staleTime: 15_000,
    // Health is not fully event-driven; keep a moderate poll.
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });
}

export function useAdminUsers(params?: { page?: number; limit?: number; search?: string }) {
  return useQuery({
    queryKey: qk.adminUsers(params as Record<string, unknown> | undefined),
    queryFn: () => adminApi.listUsers(params),
    staleTime: 60_000,
    // P1-15: user_* admin SSE keeps lists fresh — but narrower admins never
    // get the admin stream, so keep a slow safety poll.
    refetchInterval: 300_000,
    refetchIntervalInBackground: false,
  });
}

export function useAdminRoles() {
  // P1-24: role CRUD arrives via the admin stream only — poll during outages.
  const outagePoll = useStreamAwareInterval(60_000, ['/api/admin/events']);
  return useQuery({
    queryKey: qk.adminRoles(),
    queryFn: adminApi.listRoles,
    staleTime: 5 * 60 * 1000,
    refetchInterval: outagePoll,
    refetchIntervalInBackground: false,
  });
}

export function useAdminServers(params?: {
  page?: number;
  limit?: number;
  status?: string;
  search?: string;
  owner?: string;
}) {
  return useQuery({
    queryKey: qk.adminServers(params as Record<string, unknown> | undefined),
    queryFn: () => adminApi.listServers(params),
    staleTime: 60_000,
    // P1-15: server_* admin + global SSE, plus a slow safety poll for
    // narrower admins who never receive the admin stream.
    refetchInterval: 300_000,
    refetchIntervalInBackground: false,
  });
}

export function useAdminNodes(params?: { search?: string }, enabled = true) {
  return useQuery({
    queryKey: qk.adminNodes(params as Record<string, unknown> | undefined),
    queryFn: () => adminApi.listNodes(params),
    enabled,
    staleTime: 60_000,
    // P1-15: node_* + node_updated (online/offline) admin SSE, plus a slow
    // safety poll for narrower admins who never receive the admin stream.
    refetchInterval: 300_000,
    refetchIntervalInBackground: false,
  });
}

export function useAuditLogs(params?: {
  page?: number;
  limit?: number;
  userId?: string;
  action?: string;
  resource?: string;
  from?: string;
  to?: string;
}) {
  return useQuery({
    queryKey: qk.adminAuditLogs(params as Record<string, unknown> | undefined),
    queryFn: () => adminApi.listAuditLogs(params),
    staleTime: 60_000,
    // P1-15: audit_log_created SSE, plus a slow safety poll for narrower
    // admins who never receive the admin stream.
    refetchInterval: 300_000,
    refetchIntervalInBackground: false,
  });
}

export function useDatabaseHosts() {
  return useQuery({
    queryKey: qk.adminDatabaseHosts(),
    queryFn: adminApi.listDatabaseHosts,
    staleTime: 5 * 60 * 1000,
    placeholderData: (prev) => prev,
  });
}

export function useDatabaseHostPing(hostId: string | null) {
  return useQuery({
    queryKey: qk.adminDatabaseHostPing(hostId!),
    queryFn: () => adminApi.pingDatabaseHost(hostId!),
    enabled: !!hostId,
    staleTime: 5 * 60 * 1000,
  });
}

export function useDbStatus() {
  return useQuery({
    queryKey: qk.adminDbStatus(),
    queryFn: adminApi.getDbStatus,
    staleTime: 5 * 60 * 1000,
    // No SSE for panel DB status and no refresh button on the card; 60s poll (A5).
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
    placeholderData: (prev) => prev,
  });
}

export function useSmtpSettings() {
  return useQuery({
    queryKey: qk.adminSmtp(),
    queryFn: adminApi.getSmtpSettings,
    staleTime: 10 * 60 * 1000,
    placeholderData: (prev) => prev,
  });
}

export function useSecuritySettings() {
  return useQuery({
    queryKey: qk.adminSecuritySettings(),
    queryFn: adminApi.getSecuritySettings,
    staleTime: 10 * 60 * 1000,
    placeholderData: (prev) => prev,
  });
}

export function useMcpSettings() {
  return useQuery({
    queryKey: qk.adminMcpSettings(),
    queryFn: adminApi.getMcpSettings,
    staleTime: 10 * 60 * 1000,
    placeholderData: (prev) => prev,
  });
}

export function useModManagerSettings() {
  return useQuery({
    queryKey: qk.adminModManager(),
    queryFn: adminApi.getModManagerSettings,
    staleTime: 10 * 60 * 1000,
    placeholderData: (prev) => prev,
  });
}

export function useBackupSecondarySettings() {
  return useQuery({
    queryKey: qk.adminBackupSecondary(),
    queryFn: adminApi.getBackupSecondarySettings,
    staleTime: 10 * 60 * 1000,
    placeholderData: (prev) => prev,
  });
}

export function useLocalizationSettings() {
  return useQuery({
    queryKey: qk.adminLocalizationSettings(),
    queryFn: adminApi.getLocalizationSettings,
    staleTime: 10 * 60 * 1000,
    placeholderData: (prev) => prev,
  });
}

export function useAuthLockouts(params?: { page?: number; limit?: number; search?: string }) {
  return useQuery({
    queryKey: qk.adminAuthLockouts(params as Record<string, unknown> | undefined),
    queryFn: () => adminApi.listAuthLockouts(params),
    staleTime: 60_000,
    // P1-15: auth_lockout_* SSE, plus a slow safety poll for narrower admins
    // who never receive the admin stream.
    refetchInterval: 300_000,
    refetchIntervalInBackground: false,
  });
}

export function useThemeSettings() {
  return useQuery({
    queryKey: qk.adminThemeSettings(),
    queryFn: adminApi.getThemeSettings,
    staleTime: 10 * 60 * 1000,
    placeholderData: (prev) => prev,
  });
}

export function useOidcConfig() {
  return useQuery({
    queryKey: qk.adminOidcConfig(),
    queryFn: adminApi.getOidcConfig,
    staleTime: 10 * 60 * 1000,
    placeholderData: (prev) => prev,
  });
}

export function useSystemErrors(params?: {
  page?: number;
  limit?: number;
  level?: string;
  component?: string;
  nodeId?: string;
  resolved?: boolean;
  from?: string;
  to?: string;
}) {
  return useQuery({
    queryKey: qk.adminSystemErrors(params as Record<string, unknown> | undefined),
    queryFn: () => adminApi.listSystemErrors(params),
    staleTime: 60_000,
    // P1-15: system_error SSE inserts into cache, plus a slow safety poll
    // for narrower admins who never receive the admin stream.
    refetchInterval: 300_000,
    refetchIntervalInBackground: false,
  });
}

export function useResolveSystemError() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => adminApi.resolveSystemError(id),
    onMutate: async (id: string) => {
      await queryClient.cancelQueries({ queryKey: qk.adminSystemErrors() });
      const previousData = queryClient.getQueriesData({ queryKey: qk.adminSystemErrors() });
      queryClient.setQueriesData(
        { queryKey: qk.adminSystemErrors() },
        (prev: any) => {
          if (!prev || typeof prev !== 'object') return prev;
          if ('errors' in prev && Array.isArray(prev.errors)) {
            return {
              ...prev,
              errors: (prev.errors as Array<{ id?: string; resolved?: boolean }>).map((e) =>
                e.id === id ? { ...e, resolved: true } : e,
              ),
            };
          }
          return prev;
        },
      );
      return { previousData };
    },
    onError: (_err, _id, context: any) => {
      if (context?.previousData) {
        for (const [queryKey, data] of context.previousData) {
          queryClient.setQueryData(queryKey, data);
        }
      }
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: qk.adminSystemErrors() });
    },
  });
}

export function useResolveAllSystemErrors() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (filters: {
      level?: string;
      component?: string;
      nodeId?: string;
      resolved?: string | boolean;
      from?: string;
      to?: string;
    }) => adminApi.resolveAllSystemErrors(filters),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: qk.adminSystemErrors() });
    },
  });
}

// ── Environment variables ────────────────────────────────────────────────

export function useEnvSettings() {
  return useQuery({
    queryKey: qk.adminEnv(),
    queryFn: adminApi.getEnvSettings,
    staleTime: 30_000,
    placeholderData: (prev) => prev,
  });
}

/**
 * Read by the global restart banner. Only runs for admins — the endpoint
 * requires `admin.read`, so `enabled` gates it for everyone else.
 */
export function useEnvRestartStatus(enabled: boolean) {
  return useQuery({
    queryKey: qk.adminEnvRestartStatus(),
    queryFn: adminApi.getEnvRestartStatus,
    enabled,
    staleTime: 15_000,
    // A panel reboot clears the flag server-side without an event.
    refetchInterval: enabled ? 300_000 : false,
    refetchIntervalInBackground: false,
  });
}

export function useUpdateEnvSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (values: Record<string, string | null>) => adminApi.updateEnvSettings(values),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: qk.adminEnv() });
      queryClient.invalidateQueries({ queryKey: qk.adminEnvRestartStatus() });
    },
  });
}

export function useResetEnvSetting() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (key: string) => adminApi.resetEnvSetting(key),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: qk.adminEnv() });
      queryClient.invalidateQueries({ queryKey: qk.adminEnvRestartStatus() });
    },
  });
}

export function useRestartPanel() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => adminApi.restartPanel(),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: qk.adminEnvRestartStatus() });
    },
  });
}
