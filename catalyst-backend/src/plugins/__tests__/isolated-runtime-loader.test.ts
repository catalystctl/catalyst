import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PluginLoader } from '../loader.js';
import { DISCLAIMER_VERSION } from '../safety.js';

const dirs: string[] = [];

function manifest(overrides: Record<string, unknown> = {}) {
  return {
    name: 'test-plugin',
    version: '1.0.0',
    displayName: 'Test plugin',
    description: 'Test plugin',
    author: 'Tests',
    catalystVersion: '>=1.0.0',
    permissions: [],
    ...overrides,
  };
}

function dependencies() {
  return {
    plugin: {
      findUnique: async () => null,
      upsert: async () => ({}),
      update: async () => ({}),
    },
    panelIdentity: {
      findUnique: async () => ({ installId: 'inst_test' }),
      create: async () => ({}),
    },
    systemError: {
      create: async () => ({}),
    },
  } as any;
}

// Enabled + consented row so the load path activates under the consent gate
// (code runs only when enabled AND consent is satisfied).
function consentedDeps() {
  return {
    ...dependencies(),
    plugin: {
      findUnique: async () => ({
        config: {},
        enabled: true,
        grantedPermissions: null,
        version: '1.0.0',
        safetyAcceptedAt: new Date(),
        safetyDisclaimerVersion: DISCLAIMER_VERSION,
        safetyAcceptedPluginVersion: '1.0.0',
        safetyAcceptedPermissions: [],
      }),
      upsert: async () => ({}),
      update: async () => ({}),
    },
  } as any;
}

function loader(pluginsDir: string, prisma = dependencies()) {
  return new PluginLoader(
    pluginsDir,
    prisma,
    pino({ level: 'silent' }),
    {} as any,
    { authenticate: vi.fn() } as any,
    { hotReload: false },
  );
}

afterEach(async () => {
  delete process.env.BETTER_AUTH_SECRET;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('PluginLoader runtime isolation (#448)', () => {
  it('runs an isolated plugin in a worker without the panel environment', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'catalyst-isolated-loader-'));
    dirs.push(root);
    const pluginDir = path.join(root, 'test-plugin');
    await mkdir(pluginDir);
    // The loader stages the plugin into a private copy before importing it, so
    // the fixture cannot address `dump` by absolute path — and interpolating
    // that path into the generated source is code construction from data
    // (CodeQL js/bad-code-sanitization). It reads the destination from a
    // sibling file instead, which staging copies along with the entry.
    const dump = path.join(root, 'env.json');
    process.env.BETTER_AUTH_SECRET = 'panel-secret-should-not-leak';
    await writeFile(path.join(pluginDir, 'target.txt'), dump);
    await writeFile(path.join(pluginDir, 'plugin.json'), JSON.stringify(manifest({
      runtime: 'isolated',
      backend: { entry: 'backend.mjs' },
    })));
    await writeFile(
      path.join(pluginDir, 'backend.mjs'),
      `import { readFile, writeFile } from 'node:fs/promises';
       export default {
         onLoad: async (ctx) => {
           const target = await readFile(new URL('./target.txt', import.meta.url), 'utf8');
           await writeFile(target, JSON.stringify({
             secret: process.env.BETTER_AUTH_SECRET ?? null,
             databaseUrl: process.env.DATABASE_URL ?? null,
             manifestName: ctx.manifest.name,
           }));
         },
       };`,
    );

    const instance = loader(root, consentedDeps());
    await instance.loadPlugin(pluginDir);

    const row = (instance as any).registry.get('test-plugin');
    expect(row.status).toBe('loaded');
    expect(row.workerHost).toBeTruthy();
    // The plugin ran (in another thread) and could not see panel secrets.
    const env = JSON.parse(await readFile(dump, 'utf8'));
    expect(env.secret).toBeNull();
    expect(env.databaseUrl).toBeNull();
    expect(env.manifestName).toBe('test-plugin');

    await row.workerHost.terminate();
  });

  it('keeps legacy backend plugins in the panel process', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'catalyst-legacy-loader-'));
    dirs.push(root);
    const pluginDir = path.join(root, 'test-plugin');
    await mkdir(pluginDir);
    const marker = path.join(root, 'loaded');
    // Same staging caveat as the isolated fixture above: the destination travels
    // through a data file, never through the generated source.
    await writeFile(path.join(pluginDir, 'target.txt'), marker);
    await writeFile(path.join(pluginDir, 'plugin.json'), JSON.stringify(manifest({
      runtime: 'legacy',
      backend: { entry: 'backend.mjs' },
    })));
    await writeFile(path.join(pluginDir, 'backend.mjs'), `import { readFile, writeFile } from 'node:fs/promises';
export default { onLoad: async () => {
  const target = await readFile(new URL('./target.txt', import.meta.url), 'utf8');
  await writeFile(target, 'loaded');
} };`);

    const instance = loader(root, consentedDeps());
    await instance.loadPlugin(pluginDir);

    expect(existsSync(marker)).toBe(true);
    const row = (instance as any).registry.get('test-plugin');
    expect(row.status).toBe('loaded');
    // Legacy plugins still run in-process, with no worker.
    expect(row.workerHost).toBeUndefined();
  });

  it('loads an isolated frontend-only manifest without spawning a worker', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'catalyst-isolated-frontend-'));
    dirs.push(root);
    const pluginDir = path.join(root, 'test-plugin');
    await mkdir(pluginDir);
    await writeFile(path.join(pluginDir, 'plugin.json'), JSON.stringify(manifest({
      runtime: 'isolated',
      frontend: { entry: 'index.js' },
    })));

    const instance = loader(root, consentedDeps());
    await instance.loadPlugin(pluginDir);

    const row = (instance as any).registry.get('test-plugin');
    expect(row.status).toBe('loaded');
    expect(row.workerHost).toBeUndefined();
  });
});
