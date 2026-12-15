import apiClient from './client';
import type { Template } from '../../types/template';

type ApiResponse<T> = {
  success: boolean;
  data?: T;
  message?: string;
  error?: string;
};

/** Which side maintains an imported template (issue #451). */
export type TemplateImportSource = 'catalyst' | 'pterodactyl';

export type TemplateImportEntry = {
  name: string;
  source: TemplateImportSource;
  path: string;
};

/**
 * Result of a repository import. `importedEntries`/`skippedEntries`/`failedEggs`
 * carry the per-entry source; the plain counts and `importedTemplates` stay for
 * older callers.
 */
export type BatchImportResult = {
  total: number;
  imported: number;
  skipped: number;
  failed: number;
  importedTemplates: string[];
  skippedTemplates: string[];
  importedEntries: TemplateImportEntry[];
  skippedEntries: TemplateImportEntry[];
  failedEggs: Array<{
    egg: string;
    source: TemplateImportSource;
    path: string;
    errors: Array<{ code?: string; message?: string; field?: string; severity?: string }>;
  }>;
};

export const templatesApi = {
  /** Follow the backend's page/limit (max 100) pagination until all templates load. */
  list: async () => {
    const pageSize = 100;
    const maxPages = 100;
    const out: Template[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const data = await apiClient.get<
        ApiResponse<Template[]> & {
          pagination?: { page: number; limit: number; total: number; totalPages: number };
        }
      >('/api/templates', { params: { page, limit: pageSize } });
      const rows = Array.isArray(data.data) ? data.data : [];
      out.push(...rows);
      if (rows.length < pageSize) break;
      if (data.pagination && page >= data.pagination.totalPages) break;
    }
    return out;
  },
  get: async (templateId: string) => {
    const data = await apiClient.get<ApiResponse<Template>>(`/api/templates/${templateId}`);
    return data.data;
  },
  create: async (payload: {
    name: string;
    description?: string;
    author: string;
    version: string;
    image: string;
    images?: Template['images'];
    defaultImage?: string;
    installImage?: string;
    startup: string;
    stopCommand: string;
    sendSignalTo: string;
    variables: Template['variables'];
    installScript?: string;
    /** Operator guide (Markdown); null clears it (issue #450). */
    overview?: string | null;
    supportedPorts: number[];
    allocatedMemoryMb: number;
    allocatedCpuCores: number;
    allocatedDiskMb?: number;
    features?: Template['features'];
    nestId?: string | null;
  }) => {
    const data = await apiClient.post<ApiResponse<Template>>('/api/templates', payload);
    return data.data;
  },
  update: async (
    templateId: string,
    payload: Partial<{
      name: string;
      description?: string;
      author: string;
      version: string;
      image: string;
      images?: Template['images'];
      defaultImage?: string;
      installImage?: string;
      startup: string;
      stopCommand: string;
      sendSignalTo: string;
      variables: Template['variables'];
      installScript?: string;
      /** Operator guide (Markdown); null clears it (issue #450). */
      overview?: string | null;
      supportedPorts: number[];
      allocatedMemoryMb: number;
      allocatedCpuCores: number;
      allocatedDiskMb?: number;
      features?: Template['features'];
      nestId?: string | null;
    }>,
  ) => {
    const data = await apiClient.put<ApiResponse<Template>>(
      `/api/templates/${templateId}`,
      payload,
    );
    return data.data;
  },
  remove: async (templateId: string) => {
    const data = await apiClient.delete<ApiResponse<void>>(`/api/templates/${templateId}`);
    return data;
  },
  importPterodactylBatch: async (options?: { nestId?: string; repoUrl?: string }) => {
    const data = await apiClient.post<ApiResponse<BatchImportResult>>(
      '/api/templates/import-pterodactyl-batch',
      options || {},
    );
    return data.data;
  },
  /**
   * Import the Catalyst-maintained default set (#451): one recommended
   * template per game, from the templates repository where Catalyst maintains
   * it and from the designated Pterodactyl egg otherwise.
   */
  importDefaults: async (options?: { nestId?: string }) => {
    const data = await apiClient.post<ApiResponse<BatchImportResult>>(
      '/api/templates/import-defaults',
      options || {},
    );
    return data.data;
  },
};
