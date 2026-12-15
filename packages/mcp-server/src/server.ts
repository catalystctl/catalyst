import { McpServer } from '@modelcontextprotocol/server';
import type { CatalystClient } from './client.js';
import { registerCatalogTools } from './register.js';
import { PACKAGE_VERSION } from './version.js';

export { PACKAGE_VERSION } from './version.js';

/** Build an MCP server exposing the full Catalyst tool catalog. */
export function createCatalystMcpServer(client: CatalystClient): McpServer {
  const server = new McpServer(
    { name: 'catalyst', version: PACKAGE_VERSION },
    { capabilities: { tools: { listChanged: false } } },
  );
  registerCatalogTools(server, client);
  return server;
}
