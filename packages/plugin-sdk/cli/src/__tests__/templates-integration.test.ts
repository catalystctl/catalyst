import { afterAll, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import fsSync from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { extractZip } from './zip-helper.js';
import { createPlugin, packPlugin, TEMPLATES } from '../index.js';

// The real loader imports the panel's error logger, which instantiates Prisma.
// Loading a plugin never touches error capture on the happy path, so stub it
// out to keep this integration test database-free.
vi.mock('../../../../../catalyst-backend/src/services/error-logger.js', () => ({
  captureSystemError: vi.fn(async () => ({})),
}));
vi.mock('../../../../../catalyst-backend/src/services/error-logger', () => ({
  captureSystemError: vi.fn(async () => ({})),
}));

const { PluginLoader } = await import('../../../../../catalyst-backend/src/plugins/loader.js');
const pino = (await import('pino')).default;

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../../..');
const TSC_BIN = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsc');
const dirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function consentedDeps() {
  return {
    plugin: {
      // Grandfathered row (enabled, no acceptance snapshot yet) so
      // loadPlugin activates the plugin without hitting the consent gate.
      findUnique: async () => ({
        config: {},
        enabled: true,
        grantedPermissions: null,
        version: '1.0.0',
        safetyAcceptedAt: null,
        safetyDisclaimerVersion: null,
        safetyAcceptedPluginVersion: null,
        safetyAcceptedPermissions: null,
      }),
      upsert: async () => ({}),
      update: async () => ({}),
    },
    panelIdentity: {
      findUnique: async () => ({ installId: 'inst_test' }),
      create: async () => ({}),
    },
    systemError: { create: async () => ({}) },
  } as any;
}

afterAll(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe.each(TEMPLATES)('template %s', (template) => {
  it('scaffolds, builds, packs and loads through the real PluginLoader', async () => {
    const workspace = await tempDir(`catalyst-${template}-`);
    const name = `it-${template}`;
    const pluginDir = await createPlugin(name, { template }, workspace);

    if (fsSync.existsSync(path.join(pluginDir, 'tsconfig.json'))) {
      // The scaffold's own devDependency is not installed here; compile with
      // the monorepo's tsc to prove the tsconfig/entry layout is valid.
      execFileSync(TSC_BIN, ['-p', 'tsconfig.json'], { cwd: pluginDir, stdio: 'pipe' });
      expect(fsSync.existsSync(path.join(pluginDir, 'backend', 'index.js'))).toBe(true);
    }

    const outDir = await tempDir('catalyst-pack-');
    const packed = await packPlugin({ out: outDir }, pluginDir);
    expect(packed.entries).toContain('plugin.json');
    expect(packed.entries).toContain('backend/index.js');
    if (template === 'fullstack') {
      expect(packed.entries).toContain('frontend/index.ts');
    }

    // Install the .catpkg the way the panel installer does: extract flat.
    const pluginsDir = await tempDir('catalyst-plugins-');
    const installedDir = path.join(pluginsDir, name);
    await fs.mkdir(installedDir, { recursive: true });
    await extractZip(packed.outFile, installedDir);

    const loader = new PluginLoader(
      pluginsDir,
      consentedDeps(),
      pino({ level: 'silent' }),
      {} as any,
      { authenticate: vi.fn() } as any,
      { hotReload: false },
    );
    await loader.loadPlugin(installedDir);

    const loaded = (loader as any).registry.get(name);
    expect(loaded?.status).toBe('loaded');
    expect(loaded?.backend).toBeTruthy();
    const urls = loaded?.routes.map((route: any) => route.url);
    if (template === 'minimal') {
      expect(urls).toEqual([]);
    } else {
      // The host prefixes registered routes with /api/plugins/<name>.
      expect(urls).toContain(`/api/plugins/${name}${template === 'fullstack' ? '/stats' : '/hello'}`);
    }
  });
});
