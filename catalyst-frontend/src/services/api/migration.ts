import apiClient from './client';
import type {
  MigrationJob,
  MigrationStepsResponse,
  PterodactylTestResult,
  CatalystNodeOption,
} from '../../types/migration';

export const migrationApi = {
  testConnection: async (url: string, key: string, clientApiKey?: string) => {
    const data = await apiClient.post<PterodactylTestResult>('/api/admin/migration/test', { url, key, clientApiKey });
    return data;
  },

  start: async (payload: {
    url: string;
    key: string;
    clientApiKey?: string;
    scope: 'full' | 'node' | 'server';
    nodeMappings: Record<string, string>;
    serverMappings: Record<string, string>;
  }) => {
    const data = await apiClient.post<{ jobId: string }>('/api/admin/migration/start', payload);
    return data;
  },

  getStatus: async (jobId: string) => {
    const data = await apiClient.get<MigrationJob>(`/api/admin/migration/${jobId}`);
    return data;
  },

  listJobs: async () => {
    const data = await apiClient.get<MigrationJob[]>('/api/admin/migration');
    return data;
  },

  getCatalystNodes: async () => {
    const data = await apiClient.get<CatalystNodeOption[]>('/api/admin/migration/catalyst-nodes');
    return data;
  },

  pause: async (jobId: string) => {
    return apiClient.post(`/api/admin/migration/${jobId}/pause`);
  },

  resume: async (jobId: string) => {
    return apiClient.post(`/api/admin/migration/${jobId}/resume`);
  },

  cancel: async (jobId: string) => {
    return apiClient.post(`/api/admin/migration/${jobId}/cancel`);
  },

  getSteps: async (
    jobId: string,
    params?: { phase?: string; status?: string; page?: number; limit?: number }
  ) => {
    const limit = Math.min(params?.limit ?? 100, 100);
    const page = params?.page ?? 1;
    const first = await apiClient.get<MigrationStepsResponse>(
      `/api/admin/migration/${jobId}/steps`,
      { params: { ...params, page, limit } }
    );
    // Without an explicit page, the migration view wants the full step list;
    // follow the standardized pagination until every page is loaded.
    if (params?.page !== undefined) return first;
    const steps = [...first.steps];
    const totalPages = Math.min(first.pagination?.totalPages ?? 1, 100);
    for (let next = page + 1; next <= totalPages; next++) {
      const chunk = await apiClient.get<MigrationStepsResponse>(
        `/api/admin/migration/${jobId}/steps`,
        { params: { ...params, page: next, limit } }
      );
      steps.push(...chunk.steps);
    }
    return {
      ...first,
      steps,
      pagination: { ...first.pagination, page: 1, limit: steps.length || limit, totalPages: 1 },
    };
  },

  retryStep: async (jobId: string, stepId: string) => {
    return apiClient.post(`/api/admin/migration/${jobId}/retry/${stepId}`);
  },
};
