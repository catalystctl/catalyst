/**
 * Single source of truth for the Catalyst MCP tool catalog.
 *
 * Every tool is described once here: metadata (title, description,
 * annotations, destructive flag), its JSON Schema input, and the REST request
 * plan (method, path template with `:param` placeholders, query keys, body).
 * The stdio server converts `inputSchema` to Zod and registers it with
 * `@modelcontextprotocol/server`; the panel's `/api/mcp` endpoint consumes a
 * generated copy (`catalyst-backend/src/mcp/catalog.generated.ts`) so both
 * surfaces expose identical tools, schemas, annotations and requests.
 */

import { MCP_TOOL_DATA } from './catalog-data.js';

export type JsonSchema = Record<string, unknown>;
export type McpHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** How the REST body is built from tool arguments. */
export type McpBodySpec = 'rest' | 'variables' | 'egg' | 'plugin-enable' | string[];

export interface McpToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

/** One catalog entry as stored in `catalog-data.ts` (before derived fields). */
export interface McpCatalogToolData {
  name: string;
  title: string;
  category: string;
  description: string;
  method: McpHttpMethod;
  /** Path relative to the API base (`/servers/:serverId`), or `/health` when panelScoped. */
  path: string;
  panelScoped?: boolean;
  queryKeys?: string[];
  body?: McpBodySpec;
  destructive: boolean;
  readOnly: boolean;
  idempotent: boolean;
  openWorld: boolean;
  inputSchema: JsonSchema;
}

export interface McpCatalogTool extends McpCatalogToolData {
  outputSchema: JsonSchema;
  annotations: McpToolAnnotations;
}

/** Every tool returns a JSON value (object, array or scalar). */
export const OUTPUT_SCHEMA: JsonSchema = {
  type: ['object', 'array', 'string', 'number', 'boolean', 'null'],
  description: 'JSON value returned by the Catalyst API',
};

export function annotationsFor(tool: McpCatalogToolData): McpToolAnnotations {
  return {
    title: tool.title,
    readOnlyHint: tool.readOnly,
    destructiveHint: tool.destructive,
    idempotentHint: tool.idempotent,
    openWorldHint: tool.openWorld,
  };
}

export const MCP_CATALOG: McpCatalogTool[] = (MCP_TOOL_DATA as McpCatalogToolData[]).map((tool) => ({
  ...tool,
  outputSchema: OUTPUT_SCHEMA,
  annotations: annotationsFor(tool),
}));

const byName = new Map<string, McpCatalogTool>(MCP_CATALOG.map((tool) => [tool.name, tool]));

export function getCatalogTool(name: string): McpCatalogTool | undefined {
  return byName.get(name);
}

/** Arguments that feed path placeholders (`:name`) for a tool. */
export function pathKeysFor(tool: McpCatalogTool): string[] {
  return [...tool.path.matchAll(/:([A-Za-z0-9_]+)/g)].map((match) => match[1]);
}

/** Error raised when an argument cannot be safely placed in the REST path. */
export class InvalidToolArgumentError extends Error {
  readonly code = 'INVALID_TOOL_ARGUMENT';
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.name = 'InvalidToolArgumentError';
    this.field = field;
  }
}

/** Characters that cannot appear in a URL path segment (incl. controls). */
function hasUnsafeSegmentChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return /[/\\?#]/.test(text);
}

/**
 * Encode one URL path segment. `encodeURIComponent` leaves `.` alone, so bare
 * `.`/`..` segments and characters that could rewrite the URL are rejected
 * rather than normalised into a different endpoint.
 */
export function encodePathSegment(value: unknown, field: string): string {
  if (value === undefined || value === null || value === '') {
    throw new InvalidToolArgumentError(field, `Missing required path parameter "${field}"`);
  }
  const text = String(value);
  if (text === '.' || text === '..' || hasUnsafeSegmentChars(text)) {
    throw new InvalidToolArgumentError(
      field,
      `Invalid value for "${field}": must not contain "/", "\\", "?", "#" or control characters`,
    );
  }
  return encodeURIComponent(text);
}

/** Resolve a tool's path template against its arguments. */
export function buildToolPath(tool: McpCatalogTool, args: Record<string, unknown>): string {
  return tool.path.replace(/:([A-Za-z0-9_]+)/g, (_match, field: string) =>
    encodePathSegment(args[field], field),
  );
}

export interface PlannedRequest {
  method: McpHttpMethod;
  path: string;
  query: Record<string, string>;
  body: unknown;
  panelScoped: boolean;
}

function toQueryValue(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return null;
}

export function buildToolBody(tool: McpCatalogTool, args: Record<string, unknown>): unknown {
  const spec = tool.body;
  if (spec === undefined) return undefined;
  if (spec === 'rest') {
    const skip = new Set([...pathKeysFor(tool), ...(tool.queryKeys ?? []), 'confirm']);
    return Object.fromEntries(
      Object.entries(args).filter(([key, value]) => !skip.has(key) && value !== undefined),
    );
  }
  if (spec === 'variables') {
    const variables = args.variables;
    return variables && typeof variables === 'object' ? variables : {};
  }
  if (spec === 'egg') {
    const egg =
      typeof args.egg === 'object' && args.egg !== null ? (args.egg as Record<string, unknown>) : {};
    return { ...egg, ...(args.nestId !== undefined ? { nestId: args.nestId } : {}) };
  }
  if (spec === 'plugin-enable') {
    return {
      enabled: args.enabled,
      safety: args.disclaimerVersion ? { disclaimerVersion: args.disclaimerVersion } : undefined,
    };
  }
  // Array of body keys: drop null/undefined (array bodies feed non-nullable
  // zod fields where null 400s instead of meaning "omit").
  const picked: Record<string, unknown> = {};
  for (const key of spec) {
    if (args[key] !== undefined && args[key] !== null) picked[key] = args[key];
  }
  return picked;
}

/**
 * Resolve a tool call into its REST request. The panel's `confirm` flag is
 * consumed by the caller and never forwarded.
 */
export function planRequest(tool: McpCatalogTool, args: Record<string, unknown>): PlannedRequest {
  const query: Record<string, string> = {};
  for (const key of tool.queryKeys ?? []) {
    const value = toQueryValue(args[key]);
    if (value !== null) query[key] = value;
  }
  return {
    method: tool.method,
    path: buildToolPath(tool, args),
    query,
    body: buildToolBody(tool, args),
    panelScoped: tool.panelScoped === true,
  };
}
