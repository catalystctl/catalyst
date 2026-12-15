import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs/promises';
import fsSync from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { extractZip } from './zip-helper.js';
import {
  buildPlugin,
  classifyTestFailure,
  createPlugin,
  packPlugin,
  parseArgs,
  testPlugin,
} from '../index.js';

const dirs: string[] = [];

async function tempDir(prefix = 'catalyst-cli-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('parseArgs', () => {
  it('parses commands, names and value flags', () => {
    expect(parseArgs(['node', 'cli', 'create', 'my-plugin', '-t', 'fullstack', '-p', '/tmp'])).toEqual({
      command: 'create',
      name: 'my-plugin',
      options: { template: 'fullstack', path: '/tmp' },
    });
    expect(parseArgs(['node', 'cli', 'pack', '--out', 'dist'])).toEqual({
      command: 'pack',
      name: '',
      options: { out: 'dist' },
    });
    expect(parseArgs(['node', 'cli', '--help'])).toMatchObject({ options: { help: true } });
  });

  it('rejects unknown flags, stray arguments and missing option values', () => {
    expect(() => parseArgs(['node', 'cli', 'create', 'x', '--typescript'])).toThrow(/Unknown option/);
    expect(() => parseArgs(['node', 'cli', 'create', 'x', '--bogus'])).toThrow(/Unknown option/);
    expect(() => parseArgs(['node', 'cli', 'create', 'x', '--template'])).toThrow(/requires a value/);
    expect(() => parseArgs(['node', 'cli', 'create', 'x', 'stray'])).toThrow(/Unexpected argument/);
  });
});

describe('createPlugin', () => {
  it('scaffolds each template without a runtime SDK dependency', async () => {
    const root = await tempDir();
    for (const template of ['backend-only', 'fullstack', 'minimal']) {
      const target = await createPlugin(`demo-${template}`, { template }, root);
      const manifest = JSON.parse(await fs.readFile(path.join(target, 'plugin.json'), 'utf-8'));
      expect(manifest.name).toBe(`demo-${template}`);
      expect(manifest.catalystVersion).toBe('>=1.95.0');
      expect(manifest.backend.entry).toBe('backend/index.js');

      const pkg = JSON.parse(await fs.readFile(path.join(target, 'package.json'), 'utf-8'));
      expect(pkg.dependencies?.['@catalyst/plugin-sdk']).toBeUndefined();
      expect(JSON.stringify(pkg)).not.toContain('workspace:*');

      const backendSourcePath =
        template === 'minimal' ? path.join(target, 'backend/index.js') : path.join(target, 'src/index.ts');
      const source = await fs.readFile(backendSourcePath, 'utf-8');
      expect(source).not.toMatch(/from\s+['"]@catalyst\/plugin-sdk['"]/);
    }
  });

  it('rejects path-traversal templates and invalid names', async () => {
    const root = await tempDir();
    await expect(createPlugin('escape', { template: '../..' }, root)).rejects.toThrow(/Template "\.\.\/\.\." not found/);
    await expect(createPlugin('Bad_Name', {}, root)).rejects.toThrow(/lowercase alphanumeric/);
    const entries = await fs.readdir(root);
    expect(entries).toEqual([]);
  });
});

describe('packPlugin', () => {
  it('fails when the manifest entry is not in the package', async () => {
    const root = await tempDir();
    const pluginDir = await createPlugin('pack-demo', { template: 'backend-only' }, root);
    await expect(packPlugin({}, pluginDir)).rejects.toThrow(/not in the package/);
  });

  it('rejects invalid manifests and entries outside backend/', async () => {
    const root = await tempDir();
    const pluginDir = await createPlugin('bad-manifest', { template: 'backend-only' }, root);
    const manifestPath = path.join(pluginDir, 'plugin.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf-8'));
    await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, name: 'Not Valid' }));
    await expect(packPlugin({}, pluginDir)).rejects.toThrow(/Invalid plugin\.json/);

    await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, backend: { entry: '../evil.js' } }));
    await expect(packPlugin({}, pluginDir)).rejects.toThrow(/must be a clean relative path/);

    await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, backend: { entry: 'evil.js' } }));
    await fs.mkdir(path.join(pluginDir, 'backend'));
    await fs.writeFile(path.join(pluginDir, 'evil.js'), 'export default {};');
    await expect(packPlugin({}, pluginDir)).rejects.toThrow(/must live under backend\//);
  });

  it('packages the entry file with a matching sha256 sidecar', async () => {
    const root = await tempDir();
    const pluginDir = await createPlugin('pack-ok', { template: 'backend-only' }, root);
    await fs.mkdir(path.join(pluginDir, 'backend'), { recursive: true });
    await fs.writeFile(path.join(pluginDir, 'backend/index.js'), 'export default {};\n');
    const outDir = path.join(root, 'out');
    const result = await packPlugin({ out: outDir }, pluginDir);

    expect(fsSync.existsSync(result.outFile)).toBe(true);
    const sidecar = await fs.readFile(`${result.outFile}.sha256`, 'utf-8');
    const digest = crypto.createHash('sha256').update(await fs.readFile(result.outFile)).digest('hex');
    expect(sidecar).toBe(`${digest}  ${path.basename(result.outFile)}\n`);

    const extracted = await tempDir('catalyst-extract-');
    await extractZip(result.outFile, extracted);
    expect(await fs.readFile(path.join(extracted, 'backend/index.js'), 'utf-8')).toContain('export default');
    const packagedManifest = JSON.parse(await fs.readFile(path.join(extracted, 'plugin.json'), 'utf-8'));
    expect(packagedManifest.name).toBe('pack-ok');
  });
});

describe('buildPlugin and testPlugin', () => {
  it('propagates build failures from tsc instead of treating them as missing tsconfig', async () => {
    const root = await tempDir();
    const pluginDir = await createPlugin('build-demo', { template: 'backend-only' }, root);
    const binDir = path.join(pluginDir, 'node_modules', '.bin');
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(path.join(binDir, 'tsc'), '#!/bin/sh\nexit 3\n');
    await fs.chmod(path.join(binDir, 'tsc'), 0o755);
    await expect(buildPlugin(pluginDir)).rejects.toThrow();
  });

  it('propagates a failing test run exit code', async () => {
    const root = await tempDir();
    const pluginDir = await createPlugin('test-fail', { template: 'backend-only' }, root);
    const binDir = path.join(pluginDir, 'node_modules', '.bin');
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(path.join(binDir, 'vitest'), '#!/bin/sh\necho "1 failed"\nexit 5\n');
    await fs.chmod(path.join(binDir, 'vitest'), 0o755);
    expect(await testPlugin(pluginDir)).toBe(5);
  });

  it('skips only when no runner or no test files exist', async () => {
    expect(classifyTestFailure({ code: 'ENOENT' })).toMatchObject({ skip: true, exitCode: 0 });
    expect(classifyTestFailure({ status: 1, stdout: 'No test files found' })).toMatchObject({ skip: true });
    expect(classifyTestFailure({ status: 2, stdout: 'expected 1 to be 2' })).toEqual({ skip: false, exitCode: 2 });
  });

  it('treats a vitest run with no test files as a skip', async () => {
    const root = await tempDir();
    const pluginDir = await createPlugin('test-empty', { template: 'backend-only' }, root);
    const binDir = path.join(pluginDir, 'node_modules', '.bin');
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(path.join(binDir, 'vitest'), '#!/bin/sh\necho "No test files found"\nexit 1\n');
    await fs.chmod(path.join(binDir, 'vitest'), 0o755);
    expect(await testPlugin(pluginDir)).toBe(0);
  });
});
