// Library entry — safe to import (no side effects; the stdio entry lives in ./cli.ts).
export {
  CatalystApiError,
  CatalystClient,
  NETWORK_ERROR_CODE,
  INVALID_PATH_CODE,
  TIMEOUT_CODE,
  toJsonText,
  unwrap,
  type BinaryPayload,
  type RequestOptions,
  type TextPayload,
} from './client.js';
export { configSummary, isAllowedPanelUrl, resolveConfig, type CatalystConfig } from './config.js';
export {
  InvalidToolArgumentError,
  MCP_CATALOG,
  OUTPUT_SCHEMA,
  annotationsFor,
  buildToolBody,
  buildToolPath,
  encodePathSegment,
  getCatalogTool,
  pathKeysFor,
  planRequest,
  type JsonSchema,
  type McpBodySpec,
  type McpCatalogTool,
  type McpCatalogToolData,
  type McpHttpMethod,
  type McpToolAnnotations,
  type PlannedRequest,
} from './catalog.js';
export { errorResult, executeCatalogTool, registerCatalogTools, successResult } from './register.js';
export { createCatalystMcpServer, PACKAGE_VERSION } from './server.js';
export { jsonSchemaToZod } from './schema.js';
