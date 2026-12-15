/**
 * Panel-hosted MCP tool registry (Streamable HTTP at /api/mcp).
 *
 * The tool catalog is defined once in `packages/mcp-server/src/catalog.ts` and
 * generated into `./catalog.generated.ts` (see
 * `pnpm --filter @catalyst/mcp-server run catalog:export`); the stdio server
 * and this endpoint therefore expose identical tools, input schemas, titles,
 * annotations and REST plans. Execution goes back through this Fastify
 * instance (`app.inject`) with the caller's own API key, so every existing
 * permission check, scoped grant, and audit log applies unchanged — the MCP
 * layer adds no new authorization paths.
 *
 * Destructive tools require an explicit `confirm: true` argument. The flag is
 * stripped before forwarding so strict REST schemas never see it; without it
 * the call fails with a self-describing error telling the model to retry.
 */

import { MCP_TOOL_CATALOG } from './catalog.generated.js';

export type McpHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type JsonSchema = Record<string, unknown>;

export type McpBodySpec = 'rest' | 'variables' | 'egg' | 'plugin-enable' | string[];

export interface McpToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

/** Shape of one entry in `catalog.generated.ts`. */
export interface GeneratedMcpTool {
  name: string;
  title: string;
  category: string;
  description: string;
  method: McpHttpMethod;
  path: string;
  panelScoped?: boolean;
  queryKeys?: string[];
  body?: McpBodySpec;
  destructive: boolean;
  readOnly: boolean;
  idempotent: boolean;
  openWorld: boolean;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  annotations: McpToolAnnotations;
}

export interface McpToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  annotations: McpToolAnnotations;
  method: McpHttpMethod;
  /** Full path incl. /api prefix (or /health). Args fill :params. */
  path: (args: Record<string, any>) => string;
  /** Arg keys forwarded as URL query params. */
  queryKeys?: string[];
  /**
   * Body builder. "rest" forwards every arg except path/query/confirm keys;
   * an array picks listed keys; "variables"/"egg"/"plugin-enable" build the
   * special shapes those routes expect.
   */
  body?: McpBodySpec;
  /** Arg keys consumed by path() — excluded from a "rest" body. */
  pathKeys?: string[];
  /** Requires confirm:true. Stripped before forwarding. */
  destructive?: boolean;
}

const CONFIRM_SUFFIX =
  ' Destructive: pass {"confirm": true} alongside the other arguments to execute.';

function pathKeysFor(template: string): string[] {
  return [...template.matchAll(/:([A-Za-z0-9_]+)/g)].map((match) => match[1]);
}

/** Encode a path segment the same way the stdio server does. */
function hasUnsafeSegmentChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return /[/\\?#]/.test(text);
}

function encodePathSegment(value: unknown, field: string): string {
  if (value === undefined || value === null || value === '') {
    throw new Error(`Missing required path parameter "${field}"`);
  }
  const text = String(value);
  if (text === '.' || text === '..' || hasUnsafeSegmentChars(text)) {
    throw new Error(
      `Invalid value for "${field}": must not contain "/", "\\", "?", "#" or control characters`,
    );
  }
  return encodeURIComponent(text);
}

function resolvePath(template: string, args: Record<string, unknown>): string {
  return template.replace(/:([A-Za-z0-9_]+)/g, (_match, field: string) =>
    encodePathSegment(args[field], field),
  );
}

export const MCP_TOOLS: McpToolDef[] = (MCP_TOOL_CATALOG as GeneratedMcpTool[]).map((tool) => {
  const pathKeys = pathKeysFor(tool.path);
  const fullTemplate = tool.panelScoped ? tool.path : `/api${tool.path}`;
  return {
    name: tool.name,
    title: tool.title,
    description: tool.destructive ? `${tool.description}${CONFIRM_SUFFIX}` : tool.description,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    annotations: tool.annotations,
    method: tool.method,
    path: (args: Record<string, any>) => resolvePath(fullTemplate, args),
    ...(tool.queryKeys ? { queryKeys: tool.queryKeys } : {}),
    ...(tool.body !== undefined ? { body: tool.body } : {}),
    ...(pathKeys.length > 0 ? { pathKeys } : {}),
    ...(tool.destructive ? { destructive: true } : {}),
  };
});

const toolsByName = new Map<string, McpToolDef>(MCP_TOOLS.map((t) => [t.name, t]));

export function getMcpTool(name: string): McpToolDef | undefined {
  return toolsByName.get(name);
}

/** Request plan resolved from tool arguments. */
export interface McpUpstreamRequest {
  method: McpHttpMethod;
  path: string;
  query: Record<string, string>;
  body: unknown;
}

function toQueryValue(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return null;
}

/**
 * Resolve a tool call into an upstream REST request. The `confirm` flag is
 * consumed here and never forwarded.
 */
export function planUpstreamRequest(
  tool: McpToolDef,
  args: Record<string, any>,
): McpUpstreamRequest {
  const query: Record<string, string> = {};
  for (const key of tool.queryKeys ?? []) {
    const value = toQueryValue(args[key]);
    if (value !== null) query[key] = value;
  }

  let body: unknown;
  if (tool.body === undefined) {
    body = undefined;
  } else if (tool.body === 'rest') {
    const skip = new Set([...(tool.pathKeys ?? []), ...(tool.queryKeys ?? []), 'confirm']);
    // Object.fromEntries keeps hostile keys as own properties instead of
    // letting them reach a prototype setter. Explicit nulls are preserved so
    // nullable fields (e.g. startupCommand reset) keep reaching the API.
    body = Object.fromEntries(
      Object.entries(args).filter(([key, value]) => !skip.has(key) && value !== undefined),
    );
  } else if (tool.body === 'variables') {
    body = args.variables && typeof args.variables === 'object' ? args.variables : {};
  } else if (tool.body === 'egg') {
    const egg = typeof args.egg === 'object' && args.egg !== null ? args.egg : {};
    body = { ...egg, ...(args.nestId !== undefined ? { nestId: args.nestId } : {}) };
  } else if (tool.body === 'plugin-enable') {
    body = {
      enabled: args.enabled,
      safety: args.disclaimerVersion ? { disclaimerVersion: args.disclaimerVersion } : undefined,
    };
  } else {
    const picked: Record<string, unknown> = {};
    for (const key of tool.body) {
      // Drop explicit nulls: array-built bodies feed non-nullable zod fields,
      // where a null 400s instead of meaning "omit".
      if (args[key] !== undefined && args[key] !== null) picked[key] = args[key];
    }
    body = picked;
  }
  return { method: tool.method, path: tool.path(args), query, body };
}
