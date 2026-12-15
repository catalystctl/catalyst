import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MCP_CATALOG, planRequest } from '../catalog.js';
import { sampleArgs } from './helpers.js';
import { PACKAGE_VERSION } from '../version.js';

const ROOT = path.resolve(import.meta.dirname, '../../../..');
const BACKEND_TOOLS = path.join(ROOT, 'catalyst-backend/src/mcp/tools.ts');
const BACKEND_CATALOG = path.join(ROOT, 'catalyst-backend/src/mcp/catalog.generated.ts');

describe('shared catalog parity with the panel endpoint', () => {
  it('matches the generated backend catalog byte-for-byte (data)', async () => {
    const generated = await import(BACKEND_CATALOG);
    const expected = JSON.parse(JSON.stringify(MCP_CATALOG));
    expect(generated.MCP_TOOL_CATALOG).toEqual(expected);
  });

  it('matches the panel MCP_TOOLS metadata and request plans', async () => {
    interface PanelTool {
      name: string;
      method: string;
      title: string;
      annotations: unknown;
      inputSchema: unknown;
      outputSchema: unknown;
      destructive?: boolean;
      queryKeys?: string[];
      description: string;
    }
    interface PanelPlan {
      method: string;
      path: string;
      query: Record<string, string>;
      body: unknown;
    }
    const backend = await import(BACKEND_TOOLS);
    const panelTools = backend.MCP_TOOLS as PanelTool[];
    const planPanel = backend.planUpstreamRequest as (tool: PanelTool, args: Record<string, unknown>) => PanelPlan;
    expect(panelTools).toHaveLength(MCP_CATALOG.length);
    const byName = new Map(panelTools.map((tool) => [tool.name, tool]));

    for (const tool of MCP_CATALOG) {
      const panelTool = byName.get(tool.name);
      expect(panelTool, `missing backend tool ${tool.name}`).toBeDefined();
      const current = panelTool!;
      expect(current.method, tool.name).toBe(tool.method);
      expect(current.title, tool.name).toBe(tool.title);
      expect(current.annotations, tool.name).toEqual(tool.annotations);
      expect(current.inputSchema, tool.name).toEqual(tool.inputSchema);
      expect(current.outputSchema, tool.name).toEqual(tool.outputSchema);
      expect(!!current.destructive, tool.name).toBe(tool.destructive);
      expect(current.queryKeys ?? [], tool.name).toEqual(tool.queryKeys ?? []);
      expect(current.description, tool.name).toContain(tool.description.slice(0, 40));

      const args = sampleArgs(tool.inputSchema);
      const stdioPlan = planRequest(tool, args);
      const panelPlan = planPanel(current, args);
      expect(panelPlan.method, tool.name).toBe(stdioPlan.method);
      const expectedPath = stdioPlan.panelScoped ? stdioPlan.path : `/api${stdioPlan.path}`;
      expect(panelPlan.path, tool.name).toBe(expectedPath);
      expect(panelPlan.query, tool.name).toEqual(stdioPlan.query);
      const normalize = (value: unknown) =>
        value === undefined ? undefined : JSON.parse(JSON.stringify(value));
      expect(normalize(panelPlan.body), tool.name).toEqual(normalize(stdioPlan.body));
    }
  });

  it('lists every catalog tool in the README (and no extras)', () => {
    const readme = readFileSync(path.join(ROOT, 'packages/mcp-server/README.md'), 'utf-8');
    const listed = new Set<string>();
    for (const line of readme.split('\n')) {
      const match = line.match(/^[A-Z][A-Za-z ]+: ((?:`[a-z0-9_]+`(?:, )?)+)\.?$/);
      if (!match) continue;
      for (const name of match[1].matchAll(/`([a-z0-9_]+)`/g)) listed.add(name[1]);
    }
    const catalogNames = new Set(MCP_CATALOG.map((tool) => tool.name));
    const missing = [...catalogNames].filter((name) => !listed.has(name));
    const extra = [...listed].filter((name) => !catalogNames.has(name));
    expect(missing).toEqual([]);
    expect(extra).toEqual([]);
    expect(readme).toContain('## Tools (174)');
  });
});

describe('package identity and entrypoints', () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'packages/mcp-server/package.json'), 'utf-8'));

  it('reports the package.json version (no hardcoded 0.1.0)', () => {
    expect(PACKAGE_VERSION).toBe(pkg.version);
  });

  it('splits the side-effecting CLI entry from the importable library', () => {
    expect(pkg.bin['catalyst-mcp']).toBe('dist/cli.js');
    expect(pkg.main).toBe('dist/index.js');
    expect(pkg.private).toBe(true);
    expect(pkg.license).toBeTruthy();
    expect(pkg.files).toEqual(['dist']);
    expect(Object.keys(pkg.exports['.'])).toEqual(['types', 'import', 'default']);
  });
});
