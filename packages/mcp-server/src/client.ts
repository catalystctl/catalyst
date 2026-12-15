import type { CatalystConfig } from "./config.js";

export interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  timeoutMs?: number;
  /** "api" (default) targets `${panelBase}/api`; "panel" targets `${panelBase}`. */
  base?: "api" | "panel";
}

/** Error carrying the panel's HTTP status and stable error code. */
export class CatalystApiError extends Error {
  status: number;
  code?: string;
  /** Field-level validation details from the API, when provided. */
  details?: unknown;

  constructor(status: number, message: string, code?: string, details?: unknown) {
    super(message);
    this.name = "CatalystApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const INVALID_PATH_CODE = "INVALID_PATH";
export const TIMEOUT_CODE = "TIMEOUT";
export const NETWORK_ERROR_CODE = "NETWORK_ERROR";

const MAX_TEXT_CHARS = 8000;
const MAX_BINARY_BYTES = 256 * 1024;

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validatePath(path: string): string {
  if (!path.startsWith("/")) throw new CatalystApiError(0, "Request path must start with /", INVALID_PATH_CODE);
  if (/[?#]/.test(path)) {
    throw new CatalystApiError(
      0,
      "Request path must not contain a query string or fragment — pass query parameters separately",
      INVALID_PATH_CODE,
    );
  }
  for (const segment of path.split("/")) {
    if (segment === "." || segment === "..") {
      throw new CatalystApiError(0, "Request path contains a traversal segment", INVALID_PATH_CODE);
    }
    if (hasControlChars(segment)) {
      throw new CatalystApiError(0, "Request path contains control characters", INVALID_PATH_CODE);
    }
  }
  return path;
}

function buildUrl(config: CatalystConfig, path: string, base: "api" | "panel", query?: RequestOptions["query"]): string {
  const validated = validatePath(path);
  const prefix = base === "panel" ? config.panelBase : config.apiBase;
  const normalized = base === "api" && validated.startsWith("/api/") ? validated.slice(4) : validated;
  const url = new URL(`${prefix}${normalized}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "") continue;
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

/** Payload shape returned for non-JSON text and binary responses. */
export interface TextPayload {
  text: string;
  mimeType: string;
  truncated: boolean;
  totalChars?: number;
}

export interface BinaryPayload {
  base64: string;
  mimeType: string;
  byteLength: number;
  truncated: boolean;
}

function isJsonMime(mime: string): boolean {
  return mime === "application/json" || mime.endsWith("+json");
}

function isTextMime(mime: string): boolean {
  return (
    mime === "" ||
    mime.startsWith("text/") ||
    mime === "application/xml" ||
    mime === "application/javascript" ||
    mime === "application/x-ndjson"
  );
}

async function parsePayload(res: Response): Promise<unknown> {
  const contentType = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();

  if (contentType && !isJsonMime(contentType) && !isTextMime(contentType)) {
    const buffer = new Uint8Array(await res.arrayBuffer());
    const truncated = buffer.byteLength > MAX_BINARY_BYTES;
    const slice = truncated ? buffer.subarray(0, MAX_BINARY_BYTES) : buffer;
    return {
      base64: Buffer.from(slice).toString("base64"),
      mimeType: contentType,
      byteLength: buffer.byteLength,
      truncated,
    } satisfies BinaryPayload;
  }

  const text = await res.text();
  if (!text) return null;
  if (isJsonMime(contentType) || contentType === "") {
    try {
      return JSON.parse(text);
    } catch {
      // fall through to text handling
    }
  }
  if (text.length > MAX_TEXT_CHARS) {
    return {
      text: text.slice(0, MAX_TEXT_CHARS),
      mimeType: contentType || "text/plain",
      truncated: true,
      totalChars: text.length,
    } satisfies TextPayload;
  }
  return text;
}

/**
 * Unwrap the panel's success envelope. Only an explicit `success === true`
 * envelope is unwrapped — a payload with a coincidental `data` field keeps
 * its full shape.
 */
export function unwrap(payload: unknown): unknown {
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>;
    if (record.success === true && "data" in record) {
      return record.data ?? null;
    }
  }
  return payload;
}

export class CatalystClient {
  private config: CatalystConfig;

  constructor(config: CatalystConfig) {
    this.config = config;
  }

  /** Raw request returning status and parsed payload (no error on non-2xx). */
  private async requestRaw<T = unknown>(
    options: RequestOptions,
  ): Promise<{ status: number; ok: boolean; payload: T }> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      options.timeoutMs ?? 30_000,
    );
    try {
      const hasBody = options.body !== undefined;
      const url = buildUrl(this.config, options.path, options.base ?? "api", options.query);
      const res = await fetch(url, {
        method: options.method ?? "GET",
        headers: {
          Accept: "application/json",
          ...(hasBody ? { "Content-Type": "application/json" } : {}),
          Authorization: `Bearer ${this.config.apiKey}`,
        },
        body: hasBody ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });
      const payload = (await parsePayload(res)) as T;
      return { status: res.status, ok: res.ok, payload };
    } catch (error) {
      if (error instanceof CatalystApiError) throw error;
      if (error instanceof Error && error.name === "AbortError") {
        throw new CatalystApiError(
          0,
          `Request to ${options.path} timed out after ${options.timeoutMs ?? 30_000}ms`,
          TIMEOUT_CODE,
        );
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new CatalystApiError(0, `Request to ${options.path} failed: ${message}`, NETWORK_ERROR_CODE);
    } finally {
      clearTimeout(timeout);
    }
  }

  async request<T = unknown>(options: RequestOptions): Promise<T> {
    const { status, ok, payload } = await this.requestRaw<T>(options);
    if (!ok) {
      const record =
        payload !== null && typeof payload === "object"
          ? (payload as Record<string, unknown>)
          : null;
      const message =
        (typeof record?.error === "string" ? record.error : undefined) ??
        (typeof record?.message === "string" ? record.message : undefined) ??
        `Request failed with HTTP ${status}`;
      const code = typeof record?.code === "string" ? record.code : undefined;
      const details = record?.details;
      // Validation failures arrive as { error, details: [...] }; without the
      // details the model only sees "Invalid request body" and cannot retry.
      const fullMessage =
        details === undefined || details === null
          ? message
          : `${message}: ${typeof details === "string" ? details : JSON.stringify(details)}`;
      throw new CatalystApiError(status, fullMessage, code, details);
    }
    return unwrap(payload) as T;
  }

  get<T = unknown>(path: string, query?: RequestOptions["query"]): Promise<T> {
    return this.request<T>({ method: "GET", path, query });
  }

  post<T = unknown>(path: string, body?: unknown, query?: RequestOptions["query"]): Promise<T> {
    return this.request<T>({ method: "POST", path, body: body ?? {}, query });
  }

  put<T = unknown>(path: string, body?: unknown): Promise<T> {
    return this.request<T>({ method: "PUT", path, body: body ?? {} });
  }

  patch<T = unknown>(path: string, body?: unknown): Promise<T> {
    return this.request<T>({ method: "PATCH", path, body: body ?? {} });
  }

  delete<T = unknown>(path: string, body?: unknown): Promise<T> {
    return this.request<T>({ method: "DELETE", path, body });
  }

  /**
   * Unauthenticated panel health probe with the standard request timeout.
   * Returns `{ ok, status, body }` instead of treating 404/502 bodies as a
   * successful result.
   */
  async health(): Promise<{ ok: boolean; status: number; body: unknown }> {
    const { ok, status, payload } = await this.requestRaw<unknown>({
      method: "GET",
      path: "/health",
      base: "panel",
    });
    return { ok, status, body: payload };
  }
}

export function toJsonText(value: unknown): string {
  return JSON.stringify(value, null, 2);
}
