/**
 * Typed API client for browser-side plugins.
 * Zero Node.js dependencies — uses native fetch, works in any modern browser.
 */

import type { PluginApiResponse } from './types.js';

const API_BASE = (typeof import.meta !== 'undefined' && (import.meta as any).env?.VITE_API_URL) || '';

export interface PluginApiOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** Request timeout in milliseconds. Default 30 000; 0 disables the timeout. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/** Encode a URL path segment so `?`, `#`, `/`, `..` cannot rewrite the URL. */
function encodeSegment(segment: string): string {
  // encodeURIComponent leaves `.` alone, so a bare `..`/`.` segment would still
  // be normalized by URL parsing — reject those outright.
  if (segment === '.' || segment === '..') {
    throw new Error(`Invalid path segment "${segment}"`);
  }
  return encodeURIComponent(segment);
}

/** Normalize an error payload field (string, object or absent) into a message. */
function errorMessage(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value.trim()) return value;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.message === 'string' && record.message.trim()) return record.message;
    try {
      return JSON.stringify(value);
    } catch {
      return fallback;
    }
  }
  return fallback;
}

async function pluginFetch<T>(
  pluginName: string,
  path: string,
  options?: PluginApiOptions,
): Promise<PluginApiResponse<T>> {
  const { method = 'GET', body, headers: extraHeaders, timeoutMs = DEFAULT_TIMEOUT_MS } = options ?? {};
  const controller = timeoutMs > 0 && typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    const encodedPath = path
      .replace(/^\/+/, '')
      .split('/')
      .map((segment) => (segment ? encodeSegment(segment) : segment))
      .join('/');
    const url = `${API_BASE}/api/plugins/${encodeSegment(pluginName)}/${encodedPath}`;
    const res = await fetch(url, {
      method,
      credentials: 'include',
      headers: {
        ...(body !== undefined && !(body instanceof FormData)
          ? { 'Content-Type': 'application/json' }
          : {}),
        ...extraHeaders,
      },
      body:
        body !== undefined
          ? body instanceof FormData
            ? body
            : JSON.stringify(body)
          : undefined,
      ...(controller ? { signal: controller.signal } : {}),
    });

    if (!res.ok) {
      let errorMsg = `HTTP ${res.status}`;
      try {
        const text = await res.text();
        if (text) {
          try {
            const errBody = JSON.parse(text) as Record<string, unknown>;
            errorMsg = errorMessage(errBody.error ?? errBody.message, errorMsg);
          } catch {
            errorMsg = text;
          }
        }
      } catch { /* use default */ }
      return { success: false, error: errorMsg };
    }

    // 204 No Content and other empty 2xx responses are success, not JSON errors.
    if (res.status === 204) {
      return { success: true, data: undefined as T };
    }
    const text = await res.text();
    if (!text) {
      return { success: true, data: undefined as T };
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      // A successful plain-text/HTML/other body: hand it back as data rather
      // than reporting a parse failure.
      return { success: true, data: text as unknown as T };
    }
    if (data && typeof data === 'object' && 'success' in (data as Record<string, unknown>)) {
      return data as PluginApiResponse<T>;
    }
    return { success: true, data: data as T };
  } catch (err: unknown) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    const message = isAbort
      ? `Request timed out after ${timeoutMs}ms`
      : err instanceof Error
        ? err.message
        : 'Network error';
    return { success: false, error: message };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface PluginApiClientOptions {
  /** Request timeout in milliseconds. Default 30 000; 0 disables the timeout. */
  timeoutMs?: number;
}

/**
 * Create a typed API client scoped to a specific plugin.
 *
 * @example
 * const api = createPluginApi('egg-explorer');
 * const eggs = await api.get<EggListResponse>('');
 * const created = await api.post('sync', {});
 */
export function createPluginApi<T = any>(pluginName: string, options?: PluginApiClientOptions) {
  const timeoutMs = options?.timeoutMs;
  return {
    get<R = T>(path: string): Promise<PluginApiResponse<R>> {
      return pluginFetch<R>(pluginName, path, { timeoutMs });
    },
    post<R = T>(path: string, body?: unknown): Promise<PluginApiResponse<R>> {
      return pluginFetch<R>(pluginName, path, { method: 'POST', body, timeoutMs });
    },
    put<R = T>(path: string, body?: unknown): Promise<PluginApiResponse<R>> {
      return pluginFetch<R>(pluginName, path, { method: 'PUT', body, timeoutMs });
    },
    del<R = T>(path: string): Promise<PluginApiResponse<R>> {
      return pluginFetch<R>(pluginName, path, { method: 'DELETE', timeoutMs });
    },
    // Alias matching the panel's internal client (@/plugins/plugin-definition),
    // which exposes this method as `delete`. Either name works.
    delete<R = T>(path: string): Promise<PluginApiResponse<R>> {
      return pluginFetch<R>(pluginName, path, { method: 'DELETE', timeoutMs });
    },
    patch<R = T>(path: string, body?: unknown): Promise<PluginApiResponse<R>> {
      return pluginFetch<R>(pluginName, path, { method: 'PATCH', body, timeoutMs });
    },
  };
}
