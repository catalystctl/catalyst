import { fromNodeHeaders } from "better-auth/node";

/**
 * Trusted client-IP header attached to Better Auth requests by Catalyst's own
 * proxy / route handlers. Better Auth's rate limiter keys on this header
 * instead of the client-supplied `X-Forwarded-For` / `X-Real-IP`, which any
 * caller can rotate to get a fresh bucket when the panel is not behind a
 * trusted proxy.
 */
export const AUTH_CLIENT_IP_HEADER = "x-catalyst-client-ip";

type NodeRequestLike = {
  headers?: Record<string, string | string[] | undefined>;
  ip?: string;
};

function withoutInternalHeader(
  headers: Record<string, string | string[] | undefined> | undefined,
): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === AUTH_CLIENT_IP_HEADER) continue;
    out[key] = value;
  }
  return out;
}

/** Build Better Auth headers from a Fastify request, attaching the resolved IP. */
export function authHeadersFromRequest(request: NodeRequestLike): Headers {
  const headers = fromNodeHeaders(withoutInternalHeader(request.headers));
  const ip = typeof request.ip === "string" ? request.ip.trim() : "";
  if (ip) headers.set(AUTH_CLIENT_IP_HEADER, ip);
  return headers;
}

/** Copy Fastify request headers for the auth.handler Request, dropping spoofed internal headers. */
export function copyAuthProxyHeaders(
  target: Headers,
  request: NodeRequestLike,
): void {
  for (const [key, value] of Object.entries(withoutInternalHeader(request.headers))) {
    if (typeof value === "string") {
      target.append(key, value);
    } else if (Array.isArray(value)) {
      value.forEach((item) => target.append(key, item));
    }
  }
  const ip = typeof request.ip === "string" ? request.ip.trim() : "";
  if (ip) target.set(AUTH_CLIENT_IP_HEADER, ip);
}

/** Read a header value whether the hook context carries a Headers or a record. */
export function readAuthHookHeader(
  headers: unknown,
  name: string,
): string | undefined {
  if (!headers || typeof headers !== "object") return undefined;
  if (typeof (headers as Headers).get === "function") {
    const value = (headers as Headers).get(name);
    return value === null ? undefined : value;
  }
  const record = headers as Record<string, unknown>;
  const direct = record[name] ?? record[name.toLowerCase()];
  if (Array.isArray(direct)) return typeof direct[0] === "string" ? direct[0] : undefined;
  return typeof direct === "string" ? direct : undefined;
}
