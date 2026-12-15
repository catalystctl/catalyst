#!/usr/bin/env node
import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execSync } from 'child_process';
import { CATALYST_MIN_VERSION, validatePluginManifest } from '@catalyst/plugin-sdk';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Templates shipped with the SDK. An allowlist — never a user-supplied path. */
export const TEMPLATES = ['backend-only', 'fullstack', 'minimal'] as const;
export type TemplateName = (typeof TEMPLATES)[number];

const PACK_INCLUDE = ['plugin.json', 'README.md', 'LICENSE'];
const PACK_DIRS = ['backend', 'frontend', 'assets'];
const PACK_SKIP_SEGMENTS = new Set(['node_modules', '.git', '.cache', '.staging', '.backups']);

export interface CliOptions {
  template?: string;
  path?: string;
  out?: string;
  watch?: boolean;
  help?: boolean;
}

export interface ParsedArgs {
  command: string;
  name: string;
  options: CliOptions;
}

function showHelp() {
  console.log(`
catalyst-plugin — CLI for Catalyst plugin development

Usage:
  catalyst-plugin create <name> [options]
  catalyst-plugin build [--watch]
  catalyst-plugin test
  catalyst-plugin pack [--out <dir>]

Commands:
  create <name>      Create a new plugin from a template
  build              Build the plugin for production
  test               Run plugin tests
  pack               Package the plugin into a marketplace-ready .catpkg.zip

Pack options:
  --out <dir>        Output directory (default: current directory)

Create options:
  --template, -t     Template type (backend-only | fullstack | minimal)
  --path, -p         Directory to create plugin in
  --help, -h         Show this help
`);
}

export function parseArgs(argv: string[]): ParsedArgs {
  const args = argv.slice(2);
  if (args.length === 0) {
    return { command: '', name: '', options: { help: true } };
  }

  const command = args[0];
  if (command === '--help' || command === '-h') {
    return { command: '', name: '', options: { help: true } };
  }
  // Commands like `pack`/`build`/`test` take no name — don't swallow a flag.
  const secondArgIsName = !!args[1] && !args[1].startsWith('-');
  const name = secondArgIsName ? args[1] : '';
  const options: CliOptions = {};

  const valueFor = (flag: string, index: number): string => {
    const value = args[index + 1];
    if (value === undefined || value.startsWith('-')) {
      throw new Error(`Option ${flag} requires a value`);
    }
    return value;
  };

  for (let i = secondArgIsName ? 2 : 1; i < args.length; i++) {
    const arg = args[i];
    switch (arg) {
      case '--help':
      case '-h':
        options.help = true;
        break;
      case '--template':
      case '-t':
        options.template = valueFor(arg, i);
        i++;
        break;
      case '--path':
      case '-p':
        options.path = valueFor(arg, i);
        i++;
        break;
      case '--out':
        options.out = valueFor(arg, i);
        i++;
        break;
      case '--watch':
        options.watch = true;
        break;
      default:
        if (arg.startsWith('-')) {
          throw new Error(`Unknown option: ${arg}`);
        }
        // A stray positional argument is an authoring mistake — fail loudly.
        throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  return { command, name, options };
}

function titleCase(name: string): string {
  return name
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export async function createPlugin(
  name: string,
  options: CliOptions,
  cwd: string = process.cwd(),
): Promise<string> {
  if (!name) {
    throw new Error('Plugin name is required');
  }
  if (!/^[a-z0-9-]+$/.test(name)) {
    throw new Error('Plugin name must be lowercase alphanumeric with hyphens');
  }

  const template = (options.template as string) || 'backend-only';
  if (!(TEMPLATES as readonly string[]).includes(template)) {
    throw new Error(`Template "${template}" not found. Available: ${TEMPLATES.join(', ')}`);
  }
  const targetPath = path.resolve(cwd, options.path || '.', name);
  const templatesRoot = path.join(__dirname, '..', '..', 'templates');
  const templatesDir = path.join(templatesRoot, template);
  const resolvedTemplatesDir = path.resolve(templatesDir);
  const relTemplate = path.relative(path.resolve(templatesRoot), resolvedTemplatesDir);
  if (!relTemplate || relTemplate.startsWith('..') || path.isAbsolute(relTemplate)) {
    throw new Error(`Template "${template}" resolves outside the SDK templates directory`);
  }

  try {
    await fs.access(resolvedTemplatesDir);
  } catch {
    throw new Error(`Template "${template}" is missing from the SDK install`);
  }

  await fs.mkdir(targetPath, { recursive: true });

  const displayName = titleCase(name);
  const description = `A Catalyst plugin: ${displayName}`;
  const author = 'Catalyst Developer';

  // withFileTypes: the directory/file decision comes from the same readdir
  // call, so there is no stat-then-use window on each entry.
  const entries = await fs.readdir(resolvedTemplatesDir, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    const rel = path.relative(resolvedTemplatesDir, path.join(entry.parentPath, entry.name));
    if (rel.split(path.sep).some((seg) => PACK_SKIP_SEGMENTS.has(seg))) continue;
    const src = path.join(resolvedTemplatesDir, rel);
    const dst = path.join(targetPath, rel);

    if (entry.isDirectory()) {
      await fs.mkdir(dst, { recursive: true });
    } else {
      const handle = await fs.open(src, 'r');
      let content: string;
      try {
        content = await handle.readFile('utf-8');
      } finally {
        await handle.close();
      }
      content = content
        .replace(/\{\{pluginName\}\}/g, name)
        .replace(/\{\{PluginName\}\}/g, displayName)
        .replace(/\{\{name\}\}/g, name)
        .replace(/\{\{displayName\}\}/g, displayName)
        .replace(/\{\{description\}\}/g, description)
        .replace(/\{\{author\}\}/g, author)
        .replace(/\{\{catalystVersion\}\}/g, CATALYST_MIN_VERSION);

      await fs.mkdir(path.dirname(dst), { recursive: true });
      await fs.writeFile(dst, content);
    }
  }

  try {
    execSync('git init', { cwd: targetPath, stdio: 'ignore' });
  } catch {
    // Git not available
  }

  console.log(`✅ Created plugin "${name}" at ${targetPath}`);
  console.log(`   Template: ${template}`);
  console.log(`\nNext steps:`);
  console.log(`  cd ${name}`);
  console.log(`  npm install`);
  console.log(`  npm run build   # compile TS → JavaScript under backend/`);
  console.log(`  # Place this folder under catalyst-plugins/ and restart the panel`);
  return targetPath;
}

export async function buildPlugin(cwd: string = process.cwd()): Promise<void> {
  console.log('🔨 Building plugin...');
  const manifest = validatePluginManifest(JSON.parse(await fs.readFile(path.join(cwd, 'plugin.json'), 'utf-8')));
  console.log(`✅ Manifest valid: ${manifest.name} v${manifest.version}`);

  if (fsSync.existsSync(path.join(cwd, 'tsconfig.json'))) {
    execSync('npx tsc', { cwd, stdio: 'inherit' });
  } else {
    console.log('⚠️  No tsconfig.json found, skipping compile');
  }

  console.log('✅ Build complete');
}

export function classifyTestFailure(err: unknown): { skip: boolean; message?: string; exitCode: number } {
  const e = err as { status?: number; code?: string; stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
  const exitCode = typeof e.status === 'number' && e.status > 0 ? e.status : 1;
  const output = `${e.stdout ?? ''}\n${e.stderr ?? ''}\n${e.message ?? ''}`;
  if (e.code === 'ENOENT' || exitCode === 127 || /vitest: not found|command not found|No test files found/i.test(output)) {
    return {
      skip: true,
      message: /No test files found/i.test(output)
        ? 'No test files found — skipping.'
        : 'No test runner found. Install vitest: npm install -D vitest',
      exitCode: 0,
    };
  }
  return { skip: false, exitCode };
}

export async function testPlugin(cwd: string = process.cwd()): Promise<number> {
  console.log('🧪 Running plugin tests...');
  try {
    const output = execSync('npx vitest run', {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (output) process.stdout.write(output);
    return 0;
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    if (e.stdout) process.stdout.write(e.stdout);
    if (e.stderr) process.stderr.write(e.stderr);
    const classified = classifyTestFailure(err);
    if (classified.skip) {
      console.log(`⚠️  ${classified.message}`);
      return 0;
    }
    console.error(`❌ Plugin tests failed (exit code ${classified.exitCode})`);
    return classified.exitCode;
  }
}

/** Recursively list regular files under `dir` (posix-style relative paths). */
async function walkFiles(cwd: string, dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await fs.readdir(path.join(cwd, dir), { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const rel = path.relative(cwd, path.join(entry.parentPath, entry.name));
    const segments = rel.split(path.sep);
    if (segments.some((seg) => PACK_SKIP_SEGMENTS.has(seg))) continue;
    out.push(segments.join('/'));
  }
  return out;
}

function assertEntryInPackage(entry: string, prefix: 'backend/' | 'frontend/', files: string[]): void {
  const normalized = entry.replace(/\\/g, '/').replace(/^\.\//, '');
  if (
    normalized.startsWith('/') ||
    normalized.split('/').some((seg) => seg === '..' || seg === '.' || seg === '')
  ) {
    throw new Error(`Manifest entry "${entry}" must be a clean relative path`);
  }
  if (!normalized.startsWith(prefix)) {
    throw new Error(`Manifest entry "${entry}" must live under ${prefix}`);
  }
  if (!files.includes(normalized)) {
    throw new Error(
      `Manifest entry "${entry}" is not in the package — build the plugin first (catalyst-plugin build)`,
    );
  }
}

export interface PackResult {
  outFile: string;
  digest: string;
  entries: string[];
}

export async function packPlugin(
  options: CliOptions,
  cwd: string = process.cwd(),
): Promise<PackResult> {
  let manifest: ReturnType<typeof validatePluginManifest>;
  try {
    const raw = JSON.parse(await fs.readFile(path.join(cwd, 'plugin.json'), 'utf-8'));
    manifest = validatePluginManifest(raw);
  } catch (err) {
    throw new Error(
      `pack must be run from a plugin directory containing a valid plugin.json: ${(err as Error).message}`,
    );
  }

  // Collect every file that will land in the archive before writing it, so
  // the manifest entries can be checked against what is actually packaged.
  const entries: string[] = [];
  for (const name of PACK_INCLUDE) {
    if (fsSync.existsSync(path.join(cwd, name))) entries.push(name);
  }
  for (const dir of PACK_DIRS) {
    if (fsSync.existsSync(path.join(cwd, dir))) {
      entries.push(...(await walkFiles(cwd, dir)));
    }
  }
  if (manifest.backend?.entry) {
    assertEntryInPackage(manifest.backend.entry, 'backend/', entries);
  }
  if (manifest.frontend?.entry) {
    assertEntryInPackage(manifest.frontend.entry, 'frontend/', entries);
  }
  if (!manifest.backend && !manifest.frontend) {
    console.log('⚠️  No backend/ or frontend/ directory — package will install but do nothing.');
  }

  const outDir = path.resolve(cwd, options.out || '.');
  await fs.mkdir(outDir, { recursive: true });
  const outFile = path.join(outDir, `${manifest.name}-${manifest.version}.catpkg.zip`);

  console.log(`📦 Packaging ${manifest.name}@${manifest.version} → ${outFile}`);

  const archiverMod = await import('archiver').catch(() => null);
  if (!archiverMod) {
    throw new Error('archiver is unavailable — reinstall @catalyst/plugin-sdk-cli');
  }
  // archiver >=8 exports ZipArchive/TarArchive classes; archiver <=7 exposes a
  // factory function. Support both since this resolves the plugin author's copy.
  const archiverAny = archiverMod as any;
  const factory = archiverAny.default ?? archiverAny;
  const archive = typeof factory === 'function'
    ? factory('zip', { zlib: { level: 9 } })
    : new archiverAny.ZipArchive({ zlib: { level: 9 } });
  const { createHash } = await import('crypto');
  const hash = createHash('sha256');
  const ws = fsSync.createWriteStream(outFile);
  archive.on('data', (chunk: Buffer) => hash.update(chunk));
  const done = new Promise<void>((resolve, reject) => {
    ws.on('close', resolve);
    archive.on('error', reject);
    ws.on('error', reject);
  });

  archive.pipe(ws);

  for (const name of PACK_INCLUDE) {
    if (entries.includes(name)) {
      archive.file(path.join(cwd, name), { name });
      console.log(`   + ${name}`);
    }
  }
  for (const dir of PACK_DIRS) {
    if (fsSync.existsSync(path.join(cwd, dir))) {
      archive.directory(path.join(cwd, dir), dir, (entry: { name: string }) => {
        const rel = entry.name.split('/');
        if (rel.some((seg: string) => PACK_SKIP_SEGMENTS.has(seg))) return false;
        return entry;
      });
      console.log(`   + ${dir}/`);
    }
  }

  await archive.finalize();
  await done;

  const digest = hash.digest('hex');
  await fs.writeFile(`${outFile}.sha256`, `${digest}  ${path.basename(outFile)}\n`, 'utf-8');
  console.log('✅ Packaged.');
  console.log(`   Archive : ${outFile}`);
  console.log(`   sha256  : ${digest}`);
  console.log('   Publish both the archive and its digest to your marketplace index.');
  return { outFile, digest, entries };
}

export async function main(argv: string[] = process.argv): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    console.error(`Error: ${(err as Error).message}`);
    return 1;
  }
  const { command, name, options } = parsed;

  if (options.help || !command) {
    showHelp();
    return 0;
  }

  try {
    switch (command) {
      case 'create':
        await createPlugin(name, options);
        return 0;
      case 'build':
        await buildPlugin();
        return 0;
      case 'test':
        return await testPlugin();
      case 'pack':
        await packPlugin(options);
        return 0;
      default:
        console.error(`Unknown command: ${command}`);
        showHelp();
        return 1;
    }
  } catch (err) {
    console.error(`❌ ${(err as Error).message}`);
    return 1;
  }
}

function isEntrypoint(): boolean {
  const invoked = process.argv[1];
  if (!invoked) return false;
  try {
    return fsSync.realpathSync(invoked) === fsSync.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(invoked) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isEntrypoint()) {
  main().then((code) => {
    if (code !== 0) process.exitCode = code;
  });
}
