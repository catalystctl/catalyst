import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { MCP_CATALOG } from '../src/catalog.ts';

// Emit the catalog into the backend so /api/mcp serves the exact same tools as
// the stdio server. Run after editing the catalog:
//   pnpm --filter @catalyst/mcp-server run catalog:export
const target = path.resolve(
  import.meta.dirname,
  '../../../catalyst-backend/src/mcp/catalog.generated.ts',
);

const contents = `/**
 * GENERATED FILE — do not edit by hand.
 * Source: packages/mcp-server/src/catalog.ts (+ catalog-data.ts).
 * Regenerate: pnpm --filter @catalyst/mcp-server run catalog:export
 *
 * The parity test in packages/mcp-server/src/__tests__/catalog-parity.test.ts
 * fails when this file drifts from the canonical catalog.
 */
export const MCP_TOOL_CATALOG = ${JSON.stringify(MCP_CATALOG, null, 1)};
`;

writeFileSync(target, contents);
console.log(`wrote ${target} (${MCP_CATALOG.length} tools, ${contents.length} bytes)`);
