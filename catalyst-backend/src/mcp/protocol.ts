/**
 * Minimal MCP Streamable-HTTP dispatcher (stateless, JSON responses).
 *
 * Serves both protocol eras from one endpoint:
 *   - legacy (2024-10-07 … 2025-11-25): `initialize` handshake, then
 *     stateless `tools/list` / `tools/call` / `ping`.
 *   - modern (2026-07-28): `server/discover`, per-request `_meta` envelope
 *     (`io.modelcontextprotocol/protocolVersion`) with `resultType` and
 *     `_meta['io.modelcontextprotocol/serverInfo']` on every result.
 *
 * The spec allows a Streamable HTTP server to answer POSTs with a single
 * `application/json` response instead of an SSE stream, which is what this
 * does: no session ids, no resumability, no cross-request state. Every MCP
 * request is self-contained (Bearer key on each HTTP call), so any backend
 * replica can serve any request.
 *
 * Tool calls execute through `callUpstream` (the route wires it to
 * `app.inject` with the caller's own key), so REST auth/authz/audit apply.
 * This module adds the MCP-specific guards: a per-key tool-call budget that
 * bounds agentic loops, and an explicit-confirmation gate for destructive
 * tools. Both are in-band (CallToolResult with isError + structured error) so
 * MCP clients surface them as assistant-visible text instead of transport
 * failures.
 */

import { getMcpTool, planUpstreamRequest, MCP_TOOLS, type McpUpstreamRequest } from "./tools.js";
import { getCurrentVersion } from "../lib/panel-version.js";

export interface McpUpstreamResult {
  status: number;
  payload: unknown;
}

export interface McpContext {
  /** Per-key tool budget per minute (from MCP settings). */
  toolRateLimitMax: number;
  /** Key fingerprint for bucketing (sha256 hex slice, never the key). */
  keyHash: string;
  callUpstream: (req: McpUpstreamRequest, toolName: string) => Promise<McpUpstreamResult>;
  /** `MCP-Protocol-Version` header from the HTTP request, when present. */
  protocolVersion?: string;
}

interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

const SERVER_NAME = "catalyst-panel";
const MODERN_PROTOCOL_VERSION = "2026-07-28";
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const LEGACY_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SUPPORTED_PROTOCOL_VERSIONS = new Set([MODERN_PROTOCOL_VERSION, ...LEGACY_PROTOCOL_VERSIONS]);
const SUPPORTED_VERSIONS_LIST = [MODERN_PROTOCOL_VERSION, ...LEGACY_PROTOCOL_VERSIONS];

const PROTOCOL_VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";
const SERVER_INFO_META_KEY = "io.modelcontextprotocol/serverInfo";

/** Cap tool-result text: model context is the scarcest resource here. */
const MAX_RESULT_CHARS = 65_536;

// ── Per-key tool-call budget ────────────────────────────────────────────────
// Process-local sliding window (same degraded-mode semantics as the rest of
// the rate-limit stack: each replica enforces its own bucket). The global
// Fastify rate limiter still bounds raw HTTP POSTs; this bounds *tool calls*,
// which is what an agentic loop actually spends.

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();

function toolBudgetExceeded(keyHash: string, max: number): { exceeded: boolean; retryInSec: number } {
  const now = Date.now();
  const bucket = buckets.get(keyHash);
  if (!bucket || now >= bucket.resetAt) {
    buckets.set(keyHash, { count: 1, resetAt: now + 60_000 });
    return { exceeded: false, retryInSec: 0 };
  }
  bucket.count += 1;
  if (bucket.count > max) {
    return { exceeded: true, retryInSec: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
  }
  return { exceeded: false, retryInSec: 0 };
}

/** Test helper. */
export function clearMcpToolRateLimits(): void {
  buckets.clear();
}

// ── Result helpers ──────────────────────────────────────────────────────────

function toJsonText(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (text.length > MAX_RESULT_CHARS) {
    return `${text.slice(0, MAX_RESULT_CHARS)}…[truncated ${text.length - MAX_RESULT_CHARS} chars]`;
  }
  return text;
}

interface StructuredError {
  error: {
    status: number;
    code: string;
    message: string;
    details?: unknown;
  };
}

function errorResult(
  text: string,
  error: { status?: number; code: string; message?: string; details?: unknown },
): Record<string, unknown> {
  const structured: StructuredError = {
    error: {
      status: error.status ?? 0,
      code: error.code,
      message: error.message ?? text,
      ...(error.details !== undefined ? { details: error.details } : {}),
    },
  };
  return {
    content: [{ type: "text", text }],
    isError: true,
    structuredContent: structured,
  };
}

function successResult(payload: unknown): Record<string, unknown> {
  return {
    content: [{ type: "text", text: toJsonText(payload) }],
    structuredContent: payload,
  };
}

/** Unwrap the panel's `{ success: true, data }` envelope (same contract as the stdio client). */
function unwrapPayload(payload: unknown): unknown {
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>;
    if (record.success === true && "data" in record) return record.data ?? null;
  }
  return payload;
}

interface UpstreamErrorParts {
  message: string;
  code?: string;
  details?: unknown;
}

function upstreamErrorParts(method: string, path: string, status: number, payload: unknown): UpstreamErrorParts {
  let detail = "";
  let code: string | undefined;
  let details: unknown;
  if (payload !== null && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    const message = record.error ?? record.message;
    if (typeof message === "string" && message) detail = message;
    if (typeof record.code === "string" && record.code) {
      code = record.code;
      detail = detail ? `${detail} (${code})` : code;
    }
    if (record.details !== undefined) details = record.details;
  } else if (typeof payload === "string" && payload) {
    detail = payload.slice(0, 500);
  }
  return {
    message: `Upstream ${method} ${path} failed with HTTP ${status}${detail ? `: ${detail}` : ""}`,
    code,
    details,
  };
}

// ── Dispatcher ──────────────────────────────────────────────────────────────

function invalidRequest(id: unknown, message = "Invalid Request"): Record<string, unknown> {
  return { jsonrpc: "2.0", id: id ?? null, error: { code: -32600, message } satisfies RpcError };
}

function serverVersion(): string {
  try {
    return getCurrentVersion() ?? "unknown";
  } catch {
    return "unknown";
  }
}

function serverInfo(): { name: string; version: string } {
  return { name: SERVER_NAME, version: serverVersion() };
}

/** Add per-result 2026-07-28 metadata (`resultType` + server identity). */
function modernize(result: Record<string, unknown>): Record<string, unknown> {
  return {
    ...result,
    resultType: "complete",
    _meta: {
      ...(result._meta && typeof result._meta === "object" ? (result._meta as Record<string, unknown>) : {}),
      [SERVER_INFO_META_KEY]: serverInfo(),
    },
  };
}

function unsupportedProtocolVersion(id: unknown, requested: string): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: -32022,
      message: "Unsupported protocol version",
      data: { supported: SUPPORTED_VERSIONS_LIST, requested },
    } satisfies RpcError,
  };
}

async function handleCall(
  toolName: unknown,
  toolArgs: unknown,
  ctx: McpContext,
): Promise<Record<string, unknown>> {
  if (typeof toolName !== "string" || !toolName) {
    return errorResult("Missing required parameter: name.", {
      status: 400,
      code: "INVALID_ARGUMENTS",
      message: "Missing required parameter: name.",
    });
  }
  const tool = getMcpTool(toolName);
  if (!tool) {
    return errorResult(`Unknown tool: ${toolName}. Call tools/list to enumerate available tools.`, {
      status: 404,
      code: "TOOL_NOT_FOUND",
      message: `Unknown tool: ${toolName}`,
    });
  }
  const args =
    toolArgs === undefined || toolArgs === null
      ? {}
      : typeof toolArgs === "object" && !Array.isArray(toolArgs)
        ? (toolArgs as Record<string, any>)
        : null;
  if (args === null) {
    return errorResult("Invalid params: arguments must be an object.", {
      status: 400,
      code: "INVALID_ARGUMENTS",
      message: "Invalid params: arguments must be an object.",
    });
  }

  if (tool.destructive && args.confirm !== true) {
    const message =
      `Destructive action "${toolName}" requires explicit confirmation. ` +
      `Retry the call with {"confirm": true} alongside the other arguments. ` +
      `Only confirm after the user has approved this exact action.`;
    return errorResult(message, {
      status: 400,
      code: "CONFIRMATION_REQUIRED",
      message,
    });
  }

  const budget = toolBudgetExceeded(ctx.keyHash, ctx.toolRateLimitMax);
  if (budget.exceeded) {
    const message =
      `MCP tool budget exceeded (${ctx.toolRateLimitMax} calls/min for this key). ` +
      `Retry in ~${budget.retryInSec}s, or batch fewer calls per turn.`;
    return errorResult(message, { status: 429, code: "RATE_LIMITED", message });
  }

  let plan: McpUpstreamRequest;
  try {
    plan = planUpstreamRequest(tool, args);
  } catch (error) {
    const message = `Failed to build upstream request for "${toolName}": ${(error as Error).message}`;
    return errorResult(message, { status: 400, code: "INVALID_ARGUMENTS", message });
  }

  try {
    const upstream = await ctx.callUpstream(plan, toolName);
    if (upstream.status >= 200 && upstream.status < 300) {
      return successResult(unwrapPayload(upstream.payload));
    }
    const parts = upstreamErrorParts(plan.method, plan.path, upstream.status, upstream.payload);
    return errorResult(parts.message, {
      status: upstream.status,
      code: parts.code ?? "UPSTREAM_ERROR",
      message: parts.message,
      details: parts.details,
    });
  } catch (error) {
    const message = `Upstream ${plan.method} ${plan.path} errored: ${(error as Error).message}`.slice(0, 2000);
    return errorResult(message, { status: 0, code: "UPSTREAM_UNREACHABLE", message });
  }
}

/**
 * Handle one decoded JSON-RPC message. Returns the response envelope, or
 * null for notifications (caller should answer HTTP 202 with no body).
 */
export async function handleMcpMessage(
  msg: unknown,
  ctx: McpContext,
): Promise<Record<string, unknown> | null> {
  if (Array.isArray(msg)) {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Batch requests are not supported; send one request per POST." } satisfies RpcError };
  }
  if (msg === null || typeof msg !== "object") return invalidRequest(null);
  const record = msg as Record<string, unknown>;
  if (record.jsonrpc !== "2.0" || typeof record.method !== "string") return invalidRequest(record.id);

  const hasId = record.id !== undefined;
  const id = hasId ? (record.id as string | number | null) : null;
  const method = record.method;
  const params = (record.params ?? {}) as Record<string, unknown>;

  // Notifications (no id) never produce a response body.
  if (!hasId) return null;

  const meta =
    params._meta !== null && typeof params._meta === "object"
      ? (params._meta as Record<string, unknown>)
      : undefined;
  const envelopeVersion =
    typeof meta?.[PROTOCOL_VERSION_META_KEY] === "string"
      ? (meta[PROTOCOL_VERSION_META_KEY] as string)
      : undefined;
  const headerVersion = ctx.protocolVersion;

  // Modern-era detection / version validation. `initialize` is always legacy;
  // `server/discover` is a 2026-07-28 RPC; other requests declare their era via
  // the per-request `_meta` envelope (or the HTTP protocol-version header).
  let modern = false;
  if (method === "server/discover") {
    modern = true;
  } else if (method === "initialize") {
    modern = false;
  } else if (envelopeVersion !== undefined) {
    if (!SUPPORTED_PROTOCOL_VERSIONS.has(envelopeVersion)) {
      return unsupportedProtocolVersion(id, envelopeVersion);
    }
    modern = envelopeVersion === MODERN_PROTOCOL_VERSION;
  } else if (headerVersion !== undefined) {
    if (!SUPPORTED_PROTOCOL_VERSIONS.has(headerVersion)) {
      return unsupportedProtocolVersion(id, headerVersion);
    }
    modern = headerVersion === MODERN_PROTOCOL_VERSION;
  }
  if (modern && envelopeVersion !== undefined && !SUPPORTED_PROTOCOL_VERSIONS.has(envelopeVersion)) {
    return unsupportedProtocolVersion(id, envelopeVersion);
  }
  const withEra = (result: Record<string, unknown>) => (modern ? modernize(result) : result);

  switch (method) {
    case "server/discover": {
      return {
        jsonrpc: "2.0",
        id,
        result: modernize({
          supportedVersions: SUPPORTED_VERSIONS_LIST,
          capabilities: { tools: { listChanged: false } },
        }),
      };
    }
    case "initialize": {
      const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion = LEGACY_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: serverInfo(),
        },
      };
    }
    case "ping":
      return { jsonrpc: "2.0", id, result: withEra({}) };
    case "tools/list": {
      return {
        jsonrpc: "2.0",
        id,
        result: withEra({
          tools: MCP_TOOLS.map((t) => ({
            name: t.name,
            title: t.title,
            description: t.description,
            inputSchema: t.inputSchema,
            outputSchema: t.outputSchema,
            annotations: t.annotations,
          })),
        }),
      };
    }
    case "tools/call": {
      const result = await handleCall(params.name, params.arguments, ctx);
      return { jsonrpc: "2.0", id, result: withEra(result) };
    }
    default:
      // notifications/* with an id is a client bug; answer Method not found.
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` } satisfies RpcError,
      };
  }
}
