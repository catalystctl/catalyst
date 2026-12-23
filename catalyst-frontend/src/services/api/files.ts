import type { FileEntry, FileListing } from '../../types/file';
import { joinPath, normalizePath } from '../../utils/filePaths';
import { reportSystemError } from './systemErrors';

const isDemoMode = import.meta.env.VITE_DEMO_MODE === 'true';

// Fictional listing so the file browser renders with no backend.
const demoFiles = (requestedPath: string): FileListing => ({
  path: normalizePath(requestedPath),
  files: [
    { name: 'server.jar', path: joinPath(requestedPath, 'server.jar'), size: 48234512, isDirectory: false, modified: new Date().toISOString() },
    { name: 'server.properties', path: joinPath(requestedPath, 'server.properties'), size: 1212, isDirectory: false, modified: new Date().toISOString() },
    { name: 'eula.txt', path: joinPath(requestedPath, 'eula.txt'), size: 184, isDirectory: false, modified: new Date().toISOString() },
    { name: 'world', path: joinPath(requestedPath, 'world'), size: 0, isDirectory: true, modified: new Date().toISOString() },
    { name: 'logs', path: joinPath(requestedPath, 'logs'), size: 0, isDirectory: true, modified: new Date().toISOString() },
  ],
});

/** Fallback max upload size (MB) when the backend setting can't be fetched. */
export const DEFAULT_MAX_UPLOAD_MB = 500;

type ApiResponse<T> = {
  success: boolean;
  data?: T;
  message?: string;
  error?: string;
};

type FileListingPayload =
  | Array<{
      name: string;
      size?: number;
      isDirectory?: boolean;
      type?: string;
      modified?: string;
      mode?: number | string;
    }>
  | {
      path?: string;
      files?: Array<{
        name: string;
        size?: number;
        isDirectory?: boolean;
        type?: string;
        modified?: string;
        mode?: number | string;
      }>;
      message?: string;
    };

// ── Normalization helpers ──

const normalizeModified = (value: unknown) => {
  if (!value) return undefined;
  const parsed = new Date(typeof value === 'number' ? value : String(value));
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
};

const normalizeMode = (value: unknown) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^[0-7]{3,4}$/.test(trimmed)) {
      const parsed = parseInt(trimmed, 8);
      return Number.isFinite(parsed) ? parsed : undefined;
    }
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : undefined;
};

const normalizeEntry = (
  entry: {
    name: string;
    size?: number;
    isDirectory?: boolean;
    type?: string;
    modified?: string;
    mode?: number | string;
  },
  basePath: string,
): FileEntry => {
  const name = entry.name ?? 'unknown';
  const numericSize = Number(entry.size);
  const size = Number.isFinite(numericSize) ? numericSize : 0;
  const typeValue = entry.type ?? '';
  const isDirectory = Boolean(
    entry.isDirectory ?? ['directory', 'dir', 'folder'].includes(typeValue),
  );
  return {
    name,
    path: joinPath(basePath, name),
    size,
    isDirectory,
    mode: normalizeMode(entry.mode),
    modified: normalizeModified(entry.modified),
  };
};

const normalizeListing = (payload: FileListingPayload | undefined, requestedPath: string): FileListing => {
  const normalizedPath = normalizePath(requestedPath);
  if (!payload) {
    return { path: normalizedPath, files: [] };
  }

  if (Array.isArray(payload)) {
    return {
      path: normalizedPath,
      files: payload.map((entry) => normalizeEntry(entry, normalizedPath)),
    };
  }

  const basePath = normalizePath(payload.path ?? normalizedPath);
  const files = payload.files ? payload.files.map((entry) => normalizeEntry(entry, basePath)) : [];
  return {
    path: basePath,
    files,
    message: payload.message,
  };
};

// ── Error handling ──

/**
 * Extracts the error message from a non-2xx fetch response.
 * Tries to parse the response body as JSON and use the `error` field.
 * Falls back to status text or a generic message.
 */
async function extractErrorMessage(response: Response): Promise<string> {
  try {
    const body = await response.json();
    if (body?.error) return body.error;
    if (body?.message) return body.message;
  } catch {
    // Response body is not JSON — fall through
  }
  return response.statusText || `Request failed (${response.status})`;
}

/**
 * Throws an error with the backend's error message for non-2xx responses.
 * The thrown error has a `.status` property for status-code-specific handling.
 */
async function assertOk(response: Response): Promise<void> {
  if (response.ok) return;
  const message = await extractErrorMessage(response);
  const error = new Error(message);
  (error as any).status = response.status;
  reportSystemError({
    level: 'error',
    component: 'ApiFiles',
    message: error.message,
    stack: error.stack,
    metadata: { action: 'assertOk', status: response.status },
  });
  throw error;
}

// ── Fetch helpers ──

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  // Static demo: serve the file browser from fixtures, accept mutations
  // without persisting (the banner discloses the demo is read-only).
  if (isDemoMode) {
    const path = url.split('?')[0];
    if ((init?.method ?? 'GET').toUpperCase() === 'GET' && /\/files$/.test(path)) {
      const queryPath = new URL(url, 'http://demo.invalid').searchParams.get('path') ?? '/';
      return { success: true, data: demoFiles(queryPath) } as unknown as T;
    }
    if (/\/files\/archive-contents$/.test(path)) return { success: true, data: [] } as unknown as T;
    if (/\/files\/compress$/.test(path)) return { success: true, data: {} } as unknown as T;
    return { success: true } as unknown as T;
  }
  const res = await fetch(url, { ...init, credentials: 'include' });
  await assertOk(res);
  return res.json() as Promise<T>;
}

// ── API ──

export const filesApi = {
  list: async (serverId: string, path = '/') => {
    const normalizedPath = normalizePath(path);
    const data = await fetchJson<ApiResponse<FileListingPayload>>(
      `/api/servers/${serverId}/files?path=${encodeURIComponent(normalizedPath)}`,
      { method: 'GET', headers: { 'Content-Type': 'application/json' } },
    );
    return normalizeListing(data.data, normalizedPath);
  },

  download: async (
    serverId: string,
    path: string,
    onProgress?: (loaded: number, total?: number) => void,
    signal?: AbortSignal,
  ) => {
    // Static demo has no files to download — return a small placeholder blob.
    if (isDemoMode) {
      return new Blob([`# Demo placeholder for ${path}\nFile downloads are disabled in the demo.\n`], { type: 'text/plain' });
    }
    const normalizedPath = normalizePath(path);
    let res: Response;
    try {
      res = await fetch(
        `/api/servers/${serverId}/files/download?path=${encodeURIComponent(normalizedPath)}`,
        { method: 'GET', credentials: 'include', signal },
      );
    } catch (error: unknown) {
      if (signal?.aborted || (error as { name?: string } | null | undefined)?.name === 'AbortError') {
        throw new Error('Download aborted', { cause: error });
      }
      throw error;
    }
    await assertOk(res);
    if (!onProgress || !res.body) {
      return res.blob();
    }
    const contentLength = Number(res.headers.get('Content-Length'));
    const total = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : undefined;
    const contentType = res.headers.get('Content-Type') ?? undefined;
    const reader = res.body.getReader();
    const chunks: BlobPart[] = [];
    let loaded = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          loaded += value.length;
          onProgress(loaded, total);
        }
      }
    } catch (error: unknown) {
      if (signal?.aborted || (error as { name?: string } | null | undefined)?.name === 'AbortError') {
        throw new Error('Download aborted', { cause: error });
      }
      throw error;
    } finally {
      reader.releaseLock();
    }
    return new Blob(chunks, contentType ? { type: contentType } : undefined);
  },

  readText: async (serverId: string, path: string) => {
    const blob = await filesApi.download(serverId, path);
    return blob.text();
  },

  /**
   * Per-file upload lifecycle for a batch. `upload` starts every file in
   * parallel and resolves when the whole batch settles, so a caller that only
   * waits for the promise cannot tell when an individual file finished
   * (issue #414: the "x of y" counter stayed at 1 while the byte bar moved).
   */
  upload: async (
    serverId: string,
    path: string,
    files: File[],
    onProgress?: (fileIndex: number, progress: number, loaded?: number, total?: number) => void,
    signal?: AbortSignal,
    hooks?: {
      /** Fired as soon as one file's request succeeds — before the batch resolves. */
      onFileDone?: (fileIndex: number) => void;
      /** Fired when one file's request fails; the batch promise still rejects. */
      onFileError?: (fileIndex: number, message: string) => void;
    },
  ) => {
    // Demo is read-only — accept uploads without persisting them.
    if (isDemoMode) {
      files.forEach((_, index) => {
        onProgress?.(index, 100, 1, 1);
        hooks?.onFileDone?.(index);
      });
      return;
    }
    const normalizedPath = normalizePath(path);
    await Promise.all(
      files.map((file, index) =>
        new Promise<void>((resolve, reject) => {
          const formData = new FormData();
          formData.append('path', normalizedPath);
          formData.append('file', file);

          const xhr = new XMLHttpRequest();
          xhr.timeout = 8 * 60 * 60 * 1000; // 8 hours — matches the upload transfer budget

          const fail = (message: string) => {
            // Tell the caller which file failed before the batch rejects, so
            // files that already finished are not swept into the error state.
            hooks?.onFileError?.(index, message);
            reject(new Error(message));
          };

          xhr.upload.addEventListener('progress', (e) => {
            if (e.lengthComputable && onProgress) {
              onProgress(index, Math.round((e.loaded / e.total) * 100), e.loaded, e.total);
            }
          });

          xhr.addEventListener('load', () => {
            if (xhr.status >= 200 && xhr.status < 300) {
              hooks?.onFileDone?.(index);
              resolve();
            } else {
              let message = `Upload failed: ${xhr.status}`;
              if (xhr.responseText) {
                try {
                  const parsed = JSON.parse(xhr.responseText);
                  message = parsed.error || parsed.message || message;
                } catch {
                  message = xhr.responseText;
                }
              }
              reportSystemError({
                level: 'error',
                component: 'ApiFiles',
                message,
                stack: new Error(message).stack,
                metadata: { action: 'upload', status: xhr.status },
              });
              fail(message);
            }
          });

          xhr.addEventListener('error', () => {
            const message = 'Upload failed — connection lost or server unreachable';
            reportSystemError({
              level: 'error',
              component: 'ApiFiles',
              message,
              stack: new Error(message).stack,
              metadata: { action: 'upload' },
            });
            fail(message);
          });

          xhr.addEventListener('timeout', () => {
            const message = 'Upload timed out (server did not respond in 8 hours)';
            reportSystemError({
              level: 'error',
              component: 'ApiFiles',
              message,
              stack: new Error(message).stack,
              metadata: { action: 'upload' },
            });
            fail(message);
          });

          // An aborted XHR must reject, not hang forever. The caller owns the
          // canceled state for the whole session, so no per-file hook here.
          xhr.addEventListener('abort', () => {
            reject(new Error('Upload aborted'));
          });

          // Allow the caller to cancel an in-flight upload via AbortSignal.
          if (signal) {
            if (signal.aborted) {
              reject(new Error('Upload aborted'));
              return;
            }
            signal.addEventListener('abort', () => xhr.abort(), { once: true });
          }

          xhr.open('POST', `/api/servers/${serverId}/files/upload`);
          xhr.withCredentials = true;
          xhr.send(formData);
        }),
      ),
    );
  },

  create: async (
    serverId: string,
    payload: { path: string; isDirectory: boolean; content?: string },
  ) => {
    const normalizedPath = normalizePath(payload.path);
    return fetchJson<ApiResponse<void>>(
      `/api/servers/${serverId}/files/create`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, path: normalizedPath }),
      },
    );
  },

  write: async (serverId: string, path: string, content: string) => {
    const normalizedPath = normalizePath(path);
    return fetchJson<ApiResponse<void>>(
      `/api/servers/${serverId}/files/write`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: normalizedPath, content }),
      },
    );
  },

  updatePermissions: async (serverId: string, path: string, mode: number) => {
    const normalizedPath = normalizePath(path);
    return fetchJson<ApiResponse<void>>(
      `/api/servers/${serverId}/files/permissions`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: normalizedPath, mode }),
      },
    );
  },

  remove: async (serverId: string, path: string) => {
    const normalizedPath = normalizePath(path);
    return fetchJson<ApiResponse<void>>(
      `/api/servers/${serverId}/files/delete?path=${encodeURIComponent(normalizedPath)}`,
      { method: 'DELETE' },
    );
  },

  compress: async (
    serverId: string,
    payload: { paths: string[]; archiveName: string },
  ) => {
    const normalizedPaths = payload.paths.map((p) => normalizePath(p));
    const data = await fetchJson<ApiResponse<{ archivePath?: string }>>(
      `/api/servers/${serverId}/files/compress`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, paths: normalizedPaths }),
      },
    );
    return data.data;
  },

  decompress: async (
    serverId: string,
    payload: { archivePath: string; targetPath: string },
  ) => {
    const normalizedArchive = normalizePath(payload.archivePath);
    const normalizedTarget = normalizePath(payload.targetPath);
    return fetchJson<ApiResponse<void>>(
      `/api/servers/${serverId}/files/decompress`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archivePath: normalizedArchive, targetPath: normalizedTarget }),
      },
    );
  },

  rename: async (serverId: string, from: string, to: string) => {
    const normalizedFrom = normalizePath(from);
    const normalizedTo = normalizePath(to);
    return fetchJson<ApiResponse<void>>(
      `/api/servers/${serverId}/files/rename`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: normalizedFrom, to: normalizedTo }),
      },
    );
  },

  copy: async (serverId: string, from: string, to: string) => {
    const normalizedFrom = normalizePath(from);
    const normalizedTo = normalizePath(to);
    return fetchJson<ApiResponse<void>>(
      `/api/servers/${serverId}/files/copy`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: normalizedFrom, to: normalizedTo }),
      },
    );
  },

  listArchiveContents: async (serverId: string, archivePath: string) => {
    const data = await fetchJson<ApiResponse<Array<{ name: string; size: number; isDirectory: boolean; modified?: string }>>>(
      `/api/servers/${serverId}/files/archive-contents`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archivePath: normalizePath(archivePath) }),
      },
    );
    return data.data ?? [];
  },
};
