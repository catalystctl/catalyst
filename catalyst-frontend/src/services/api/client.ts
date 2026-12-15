import type { ZodType } from 'zod';
import { useAuthStore } from '../../stores/authStore';
import { queryClient } from '../../lib/queryClient';
import { reportSystemError } from './systemErrors';
import { isDemoMode } from '../../demo/isDemo';
import { handleDemoRequest } from '../../demo/mockHandler';
import { demoAccountExport } from '../../demo/fixtures';

/** Module-level guard set by authStore.login() to suppress the 401 interceptor
 *  while a login request is in flight.  Without this, a stale server-side
 *  sign-out (from a previous logout) can destroy the brand-new session cookie,
 *  causing /api/auth/me or page-level API calls to 401 and the interceptor
 *  to wipe isAuthenticated — bouncing the user back to /login.
 *  Uses reference counting so overlapping login/refresh calls don't race.
 */
class AuthGuard {
  private count = 0;
  get active() { return this.count > 0; }
  enter() { this.count++; }
  exit() { this.count = Math.max(0, this.count - 1); }
}
export const loginGuard = new AuthGuard();

const normalizeBaseUrl = (value?: string) => {
  if (!value) return '';
  if (value === '/api') return '';
  return value.replace(/\/api\/?$/, '');
};

const BASE_URL = normalizeBaseUrl(import.meta.env.VITE_API_URL) || '';

const DEFAULT_TIMEOUT_MS = 15000;
const BLOB_TIMEOUT_MS = 5 * 60 * 1000;

export class ApiError extends Error {
  status?: number;
  method?: string;
  path?: string;
  retryAfterMs?: number;
  response?: {
    status?: number;
    data?: {
      code?: string;
      type?: string;
      title?: string;
      detail?: string;
      status?: number;
      message?: string;
      error?: string;
      /** Values for the localized message (thresholds, names, …). */
      params?: Record<string, unknown>;
      /** Field-level validation failures, each with a stable rule code. */
      details?: Array<{ field?: string; message?: string; code?: string; params?: Record<string, unknown> }>;
    };
    headers?: Record<string, string>;
  };

  constructor(args: {
    message: string;
    status?: number;
    method?: string;
    path?: string;
    retryAfterMs?: number;
    response?: ApiError['response'];
  }) {
    super(args.message);
    // Restore the prototype chain broken by extending built-ins when the
    // TS target is ES5 (needed for `instanceof ApiError` / `instanceof Error`).
    Object.setPrototypeOf(this, ApiError.prototype);
    this.name = 'ApiError';
    this.status = args.status;
    this.method = args.method;
    this.path = args.path;
    this.retryAfterMs = args.retryAfterMs;
    this.response = args.response;
  }
}

function parseRetryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const t = value.trim();
  if (!t) return undefined;
  if (/^\d+(\.\d+)?$/.test(t)) {
    const s = Number(t);
    if (Number.isFinite(s) && s >= 0) return Math.min(s * 1000, 5 * 60 * 1000);
  }
  const d = Date.parse(t);
  if (!Number.isNaN(d)) {
    const diff = d - Date.now();
    if (diff > 0) return Math.min(diff, 5 * 60 * 1000);
    return 0;
  }
  return undefined;
}

class ApiClient {
  private baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl;
  }

  private async request<T>(
    method: string,
    path: string,
    options?: {
      params?: Record<string, string | number | boolean | undefined | null>;
      body?: unknown;
      headers?: Record<string, string>;
      credentials?: RequestCredentials;
      signal?: AbortSignal;
      responseType?: 'json' | 'blob' | 'text';
      timeoutMs?: number;
      cache?: RequestCache;
      onDownloadProgress?: (event: { loaded: number; total?: number }) => void;
      /**
       * F30: optional runtime schema for the JSON body. A mismatched payload
       * rejects with an ApiError naming the field instead of crashing a
       * component on undefined data.
       */
      schema?: ZodType<T>;
    },
  ): Promise<T> {
    const {
      params,
      body,
      headers = {},
      credentials = 'include',
      signal,
      responseType = 'json',
      timeoutMs,
      cache,
      schema,
    } = options ?? {};
    const effectiveTimeoutMs = timeoutMs ?? (responseType === 'blob' ? BLOB_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);

    // Static demo deployment (Cloudflare Pages): serve canned fixtures with
    // no backend. Unmocked paths resolve to a generic success so new pages
    // fail open instead of hanging the demo on a missing route.
    if (isDemoMode) {
      const demo = handleDemoRequest(method, path);
      if (responseType === 'blob') {
        // GDPR export downloads a fictional but complete payload in the demo.
        const payload = path.includes('/auth/profile/export')
          ? demoAccountExport()
          : demo.handled ? demo.data : { success: true };
        return new Blob([JSON.stringify(payload, null, 2)], {
          type: 'application/json',
        }) as unknown as Promise<T>;
      }
      if (responseType === 'text') {
        const payload = demo.handled ? demo.data : { success: true };
        return (typeof payload === 'string' ? payload : JSON.stringify(payload)) as unknown as Promise<T>;
      }
      await new Promise((resolve) => setTimeout(resolve, 120));
      if (demo.handled) return demo.data as T;
      return { success: true, data: [] } as unknown as Promise<T>;
    }

    // Build URL with query params
    let url = `${this.baseUrl}${path}`;
    if (params) {
      const searchParams = new URLSearchParams();
      Object.entries(params).forEach(([key, value]) => {
        if (value !== undefined && value !== null) {
          searchParams.set(key, String(value));
        }
      });
      const queryString = searchParams.toString();
      if (queryString) {
        url += `?${queryString}`;
      }
    }

    // Add Authorization header for API keys
    const token = useAuthStore.getState().token;
    const authHeaders: Record<string, string> = {};
    if (token && token.startsWith('catalyst_')) {
      authHeaders['Authorization'] = `Bearer ${token}`;
    }

    // Add CSRF token header
    const csrfToken = document.cookie
      .split('; ')
      .find(row => row.startsWith('csrf-token='))
      ?.split('=')[1];
    if (csrfToken) {
      // Strip CRLF to prevent theoretical HTTP header injection
      authHeaders['X-CSRF-Token'] = decodeURIComponent(csrfToken).replace(/[\r\n]/g, '');
    }

    // Only set Content-Type when there's a body to send.
    // Fastify 5 rejects POST/PUT/PATCH with Content-Type: application/json
    // but no body (FST_ERR_CTP_EMPTY_JSON_BODY → 400).
    const hasBody = body !== undefined && method !== 'GET' && method !== 'HEAD';
    const finalHeaders: Record<string, string> = {
      ...authHeaders,
      ...headers,
    };
    // If Content-Type was explicitly set to empty string, remove it entirely.
    // This allows FormData to set the correct multipart/form-data boundary.
    // The opt-out must also skip the JSON default below: '' is falsy, so a
    // plain `!finalHeaders['Content-Type']` check would replace it with
    // application/json and break every FormData upload (the server then sees
    // multipart bytes labeled as JSON and rejects the body).
    if (finalHeaders['Content-Type'] === '') {
      delete finalHeaders['Content-Type'];
    } else if (hasBody && !finalHeaders['Content-Type']) {
      finalHeaders['Content-Type'] = 'application/json';
    }

    let response: Response;
    const timeoutController = new AbortController();
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    if (effectiveTimeoutMs > 0) {
      timeoutId = setTimeout(() => {
        timeoutController.abort(
          new DOMException(`Request timed out after ${effectiveTimeoutMs}ms: ${method} ${path}`, 'TimeoutError'),
        );
      }, effectiveTimeoutMs);
    }
    if (signal) {
      if (signal.aborted) {
        timeoutController.abort(signal.reason);
      } else {
        signal.addEventListener('abort', () => timeoutController.abort(signal.reason), { once: true });
      }
    }
    try {
      response = await fetch(url, {
        method,
        headers: finalHeaders,
        credentials,
        cache,
        body: hasBody
          ? (body instanceof FormData ? body : typeof body === 'string' ? body : JSON.stringify(body))
          : undefined,
        signal: timeoutController.signal,
      });
    } catch (networkError: any) {
      if (timeoutId) clearTimeout(timeoutId);
      reportSystemError({
        level: 'error',
        component: 'ApiClient',
        message: networkError?.message || 'Network error',
        metadata: { path, method },
      });
      throw networkError;
    }
    if (timeoutId) clearTimeout(timeoutId);

    // Handle errors — read body once, then throw with full error info
    if (!response.ok) {
      let errorData: {
        code?: string;
        type?: string;
        title?: string;
        detail?: string;
        status?: number;
        message?: string;
        error?: string;
        params?: Record<string, unknown>;
        details?: Array<{ field?: string; message?: string; code?: string; params?: Record<string, unknown> }>;
      };
      try {
        errorData = await response.json();
      } catch {
        // not JSON — use status text
        errorData = { message: response.statusText || `HTTP ${response.status}` };
      }

      // Global 401 handling — clears auth state, privileged cache, and redirects.
      // Public endpoints answer 401 as their ordinary "not signed in" reply:
      // the session probe expects it on a fresh load, and the setup/theme probes
      // are public. Never touch auth state for them — `/api/auth/me`'s answer is
      // owned by the store's `refresh()`, which keeps a live session on a
      // transient failure and signs out on a real 401. Clearing here let any
      // background probe wipe a session behind the store's back.
      const isPublicEndpoint =
        path.startsWith('/api/auth/me') ||
        path.startsWith('/api/setup/status') ||
        path.startsWith('/api/theme-settings/public');
      if (!isPublicEndpoint && response.status === 401 && !loginGuard.active) {
        const code =
          errorData.code ??
          (typeof errorData.type === 'string' && errorData.type.includes('/problems/')
            ? errorData.type.slice(errorData.type.lastIndexOf('/problems/') + '/problems/'.length)
            : undefined);
        if (code !== 'TWO_FACTOR_REQUIRED' && code !== 'PASSKEY_REQUIRED') {
          useAuthStore.setState({
            user: null,
            token: null,
            isAuthenticated: false,
            isReady: true,
            sessionCheckFailed: false,
            error: null,
            rememberMe: false,
          });
          // Drop any privileged React Query cache so stale admin/server data
          // cannot flash after the session dies.
          queryClient.clear();
          if (typeof window !== 'undefined') {
            const currentPath = window.location.pathname + window.location.search;
            const isPublicRoute =
              currentPath.startsWith('/login') ||
              currentPath.startsWith('/two-factor') ||
              currentPath.startsWith('/setup') ||
              currentPath.startsWith('/register') ||
              currentPath.startsWith('/forgot-password') ||
              currentPath.startsWith('/reset-password') ||
              currentPath.startsWith('/invites');
            // Avoid redirect loops on public pages and during first-run setup.
            if (!isPublicRoute) {
              const returnTo = encodeURIComponent(currentPath);
              window.location.assign(`/login?from=${returnTo}`);
            }
          }
        }
      }

      if (response.status >= 500) {
        reportSystemError({
          level: 'error',
          component: 'ApiClient',
          message:
            errorData.detail || errorData.title || errorData.error || errorData.message || `HTTP ${response.status}`,
          metadata: { path, status: response.status, method },
        });
      }

      const retryAfterMs = parseRetryAfterMs(response.headers.get('Retry-After'));
      const hdr: Record<string, string> = {};
      const raw = response.headers.get('Retry-After');
      if (raw) hdr['retry-after'] = raw;
      const error = new ApiError({
        message:
          errorData.detail || errorData.title || errorData.error || errorData.message || `HTTP ${response.status}`,
        status: response.status,
        method,
        path,
        retryAfterMs,
        response: {
          status: response.status,
          data: errorData,
          headers: Object.keys(hdr).length ? hdr : undefined,
        },
      });
      throw error;
    }

    switch (responseType) {
      case 'blob': {
        if (options?.onDownloadProgress && response.body) {
          const total = Number(response.headers.get('Content-Length')) || undefined;
          const reader = response.body.getReader();
          const chunks: BlobPart[] = [];
          let loaded = 0;
          // ponytail: stream the body so onDownloadProgress can report incremental progress
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              chunks.push(value);
              loaded += value.length;
              options.onDownloadProgress({ loaded, total });
            }
          }
          return Promise.resolve(new Blob(chunks)) as Promise<T>;
        }
        return response.blob() as Promise<T>;
      }
      case 'text':
        return response.text() as Promise<T>;
      default: {
        const payload: unknown = await response.json();
        if (schema) {
          const parsed = schema.safeParse(payload);
          if (!parsed.success) {
            const issue = parsed.error.issues[0];
            const where = issue?.path?.length ? issue.path.join('.') : 'response';
            const error = new ApiError({
              message: `Unexpected response shape for ${method} ${path} at ${where}: ${issue?.message ?? 'invalid'}`,
              status: response.status,
              method,
              path,
            });
            reportSystemError({
              level: 'error',
              component: 'ApiClient',
              message: error.message,
              metadata: { path, method, issues: parsed.error.issues.slice(0, 5) },
            });
            throw error;
          }
          return parsed.data as T;
        }
        return payload as T;
      }
    }
  }

  get<T>(path: string, options?: { params?: Record<string, string | number | boolean | undefined | null>; headers?: Record<string, string>; credentials?: RequestCredentials; signal?: AbortSignal; responseType?: 'json' | 'blob' | 'text'; timeoutMs?: number; cache?: RequestCache; onDownloadProgress?: (event: { loaded: number; total?: number }) => void; schema?: ZodType<T> }): Promise<T> {
    return this.request<T>('GET', path, options);
  }

  post<T>(path: string, body?: unknown, options?: { params?: Record<string, string | number | boolean | undefined | null>; headers?: Record<string, string>; credentials?: RequestCredentials; signal?: AbortSignal; timeoutMs?: number; schema?: ZodType<T> }): Promise<T> {
    return this.request<T>('POST', path, { ...options, body });
  }

  put<T>(path: string, body?: unknown, options?: { headers?: Record<string, string>; credentials?: RequestCredentials; signal?: AbortSignal; timeoutMs?: number; schema?: ZodType<T> }): Promise<T> {
    return this.request<T>('PUT', path, { ...options, body });
  }

  patch<T>(path: string, body?: unknown, options?: { headers?: Record<string, string>; credentials?: RequestCredentials; signal?: AbortSignal; timeoutMs?: number; schema?: ZodType<T> }): Promise<T> {
    return this.request<T>('PATCH', path, { ...options, body });
  }

  delete<T>(path: string, options?: { params?: Record<string, string | number | boolean | undefined | null>; headers?: Record<string, string>; credentials?: RequestCredentials; signal?: AbortSignal; timeoutMs?: number; schema?: ZodType<T> }): Promise<T> {
    return this.request<T>('DELETE', path, options);
  }
}

export const apiClient = new ApiClient(BASE_URL);
export default apiClient;
