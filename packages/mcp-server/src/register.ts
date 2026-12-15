import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import {
  InvalidToolArgumentError,
  MCP_CATALOG,
  planRequest,
  type McpCatalogTool,
} from './catalog.js';
import { CatalystApiError, INVALID_PATH_CODE, toJsonText, type CatalystClient } from './client.js';
import { jsonSchemaToZod } from './schema.js';

export interface ToolErrorStructured {
  error: {
    status: number;
    code: string;
    message: string;
    details?: unknown;
  };
}

export interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent: unknown;
  isError?: true;
}

export function successResult(value: unknown): ToolResult {
  return {
    content: [{ type: 'text', text: toJsonText(value) }],
    structuredContent: value,
  };
}

/**
 * Convert any tool failure into an `isError` result that keeps the stable
 * error code, HTTP status and structured field details the model needs to
 * decide between retrying, fixing arguments, or asking for permission.
 */
export function errorResult(error: unknown): ToolResult {
  let status = 0;
  let code = 'INTERNAL_ERROR';
  let message: string;
  let details: unknown;

  if (error instanceof CatalystApiError) {
    status = error.status;
    code = error.code ?? 'API_ERROR';
    message = error.message;
    details = error.details;
  } else if (error instanceof InvalidToolArgumentError) {
    status = 400;
    code = error.code;
    message = error.message;
  } else if (error instanceof Error) {
    message = error.message;
  } else {
    message = String(error);
  }

  const structured: ToolErrorStructured = {
    error: {
      status,
      code,
      message: message!,
      ...(details !== undefined ? { details } : {}),
    },
  };

  return {
    isError: true,
    content: [{ type: 'text', text: `${status} ${code}: ${message!}` }],
    structuredContent: structured,
  };
}

/** Execute one catalog tool against the panel REST API. */
export async function executeCatalogTool(
  tool: McpCatalogTool,
  client: CatalystClient,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  if (tool.name === 'panel_health') {
    try {
      const health = await client.health();
      if (!health.ok) {
        return errorResult(
          new CatalystApiError(
            health.status,
            `Panel health check failed with HTTP ${health.status}`,
            'HEALTH_CHECK_FAILED',
            health.body,
          ),
        );
      }
      return successResult(health);
    } catch (error) {
      return errorResult(error);
    }
  }

  try {
    const plan = planRequest(tool, args);
    const result = await client.request({
      method: plan.method,
      path: plan.path,
      query: plan.query,
      ...(plan.panelScoped ? { base: 'panel' as const } : {}),
      ...(plan.body !== undefined ? { body: plan.body } : {}),
    });
    return successResult(result);
  } catch (error) {
    // Path validation failures in the client originate from an argument.
    if (error instanceof CatalystApiError && error.code === INVALID_PATH_CODE) {
      return errorResult(new InvalidToolArgumentError('path', error.message));
    }
    return errorResult(error);
  }
}

/** Register the whole catalog on an MCP server with titles/annotations/schemas. */
export function registerCatalogTools(
  server: McpServer,
  client: CatalystClient,
  tools: McpCatalogTool[] = MCP_CATALOG,
): void {
  for (const tool of tools) {
    const inputSchema = jsonSchemaToZod(tool.inputSchema);
    const config = {
      title: tool.title,
      description: tool.description,
      inputSchema,
      outputSchema: z.json(),
      annotations: tool.annotations,
    } as unknown as Parameters<McpServer['registerTool']>[1];
    const handler = (async (args: Record<string, unknown>) =>
      executeCatalogTool(tool, client, args ?? {})) as unknown as Parameters<McpServer['registerTool']>[2];
    server.registerTool(tool.name, config, handler);
  }
}
