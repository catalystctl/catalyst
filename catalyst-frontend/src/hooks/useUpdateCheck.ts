import { useQuery } from '@tanstack/react-query';
import { qk } from '../lib/queryKeys';
import apiClient from '../services/api/client';
import type { UpdateTargets } from '../types/admin';

export interface UpdateCheckResponse {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  availableUpdates?: UpdateTargets;
  isDocker: boolean;
  canTriggerUpdate?: boolean;
  updateMode?: string;
}

// `enabled` mirrors the backend admin.read gate (hasGrant: admin.read,
// admin.write, '*') — callers without it would only produce 403 noise.
export function useUpdateCheck(enabled = true) {
  return useQuery<UpdateCheckResponse>({
    queryKey: qk.updateCheck(),
    queryFn: async () => {
      const data = await apiClient.get<UpdateCheckResponse>('/api/update/check');
      return data;
    },
    enabled,
    staleTime: 5 * 60 * 1000,
  });
}
