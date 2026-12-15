#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { CatalystClient } from './client.js';
import { configSummary, resolveConfig } from './config.js';
import { createCatalystMcpServer } from './server.js';
import { PACKAGE_VERSION } from './version.js';

export async function main(): Promise<void> {
  const config = resolveConfig();
  const client = new CatalystClient(config);
  serveStdio(() => createCatalystMcpServer(client), {
    onerror: (error) => {
      console.error(`[catalyst-mcp] error: ${error.message}`);
    },
  });
  console.error(`[catalyst-mcp] v${PACKAGE_VERSION} connected (${configSummary(config)})`);
}

main().catch((error) => {
  console.error(
    `[catalyst-mcp] failed to start: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});
