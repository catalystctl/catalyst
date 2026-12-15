import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ROOT = resolve(HERE, '../../..');
const read = (path: string) => readFileSync(resolve(ROOT, path), 'utf8');
const readJson = (path: string) => JSON.parse(read(path)) as Record<string, any>;

const workspace = read('pnpm-workspace.yaml');
const rootPkg = readJson('package.json');
const backendPkg = readJson('catalyst-backend/package.json');
const frontendPkg = readJson('catalyst-frontend/package.json');
const sdkPkg = readJson('packages/plugin-sdk/package.json');
const cliPkg = readJson('packages/plugin-sdk/cli/package.json');
const mcpPkg = readJson('packages/mcp-server/package.json');

describe('dependency and toolchain policy', () => {
  it('registers the plugin SDK CLI as a workspace package with a matching importer', () => {
    expect(workspace).toMatch(/^ {2}- packages\/plugin-sdk\/cli$/m);
    expect(read('pnpm-lock.yaml')).toContain('  packages/plugin-sdk/cli:');
    expect(cliPkg.dependencies['@catalyst/plugin-sdk']).toBe('workspace:*');
  });

  it('keeps the vulnerable minimatch range forced above the patched floor', () => {
    expect(workspace).toMatch(/'minimatch@<11\.0\.10':\s*'>=11\.0\.10 <12'/);
    expect(workspace).not.toMatch(/minimatch@<11\.0\.1\b/);
    // The lockfile must not resolve any vulnerable 11.0.6-11.0.9 copy.
    const lock = read('pnpm-lock.yaml');
    const vulnerable = [...lock.matchAll(/^\s{2}minimatch@(11\.0\.[6-9]):/gm)].map((m) => m[1]);
    expect(vulnerable).toEqual([]);
  });

  it('replaces extract-zip with a maintained archive reader and drops its ignore', () => {
    expect(backendPkg.dependencies['extract-zip']).toBeUndefined();
    expect(backendPkg.dependencies.yauzl).toBeTruthy();
    expect(read('pnpm-lock.yaml')).not.toContain('extract-zip@');
    expect(workspace).not.toContain('GHSA-jmr9-qjv8-65gv');
    expect(workspace).not.toContain('GHSA-7pqw-9j4j-h8q3');
  });

  it('requires every ignored advisory to carry an unexpired review date', () => {
    const lines = workspace.split('\n');
    const start = lines.findIndex((line) => /^auditConfig:\s*$/.test(line));
    expect(start).toBeGreaterThan(-1);
    let inList = false;
    const entries: Array<{ ghsa: string; line: number; expires: string | null }> = [];
    for (let i = start + 1; i < lines.length; i++) {
      if (/^\S/.test(lines[i])) break;
      if (/^ {2}ignoreGhsas:\s*$/.test(lines[i])) { inList = true; continue; }
      if (inList && /^ {2}\S/.test(lines[i])) inList = false;
      if (!inList) continue;
      const item = lines[i].match(/^\s{4}-\s*['"]?(GHSA-[A-Za-z0-9-]+)['"]?\s*$/);
      if (!item) continue;
      let expires: string | null = null;
      for (let j = i - 1; j >= Math.max(0, i - 60); j--) {
        const comment = lines[j].match(/^\s*#.*\bexpires:\s*(\d{4}-\d{2}-\d{2})\b/);
        if (comment) { expires = comment[1]; break; }
        if (/^\s{4}-\s/.test(lines[j])) break;
        if (/^\S/.test(lines[j]) && !/^auditConfig:/.test(lines[j])) break;
      }
      entries.push({ ghsa: item[1], line: i + 1, expires });
    }
    for (const entry of entries) {
      expect(entry.expires, `${entry.ghsa} needs # expires: YYYY-MM-DD`).toBeTruthy();
      expect(new Date(`${entry.expires}T00:00:00Z`).getTime(), `${entry.ghsa} expired`).toBeGreaterThan(Date.now() - 1);
    }
  });

  it('drops legacy HTTP/schema dependencies from the backend manifest', () => {
    expect(backendPkg.dependencies['node-fetch']).toBeUndefined();
    expect(backendPkg.dependencies['zod-to-json-schema']).toBeUndefined();
    expect(backendPkg.dependencies['@types/nodemailer']).toBeUndefined();
    expect(backendPkg.devDependencies['@types/nodemailer']).toBeTruthy();
    expect(frontendPkg.devDependencies['@types/js-yaml']).toBeUndefined();
    expect(existsSync(resolve(ROOT, 'catalyst-backend/src/utils/openapi-helpers.ts'))).toBe(false);
    expect(existsSync(resolve(ROOT, 'catalyst-backend/src/utils/route-decorator.ts'))).toBe(false);
  });

  it('targets supported Node releases and aligns @types/node with Node 22', () => {
    for (const pkg of [backendPkg, frontendPkg, sdkPkg, cliPkg, mcpPkg]) {
      expect(pkg.engines.node).toBe('>=22 <23 || >=24');
    }
    expect(workspace).toMatch(/catalog:\n(?:.*\n)*?\s+'@types\/node': ~22\./);
    for (const pkg of [backendPkg, sdkPkg, cliPkg, mcpPkg]) {
      expect(pkg.devDependencies['@types/node']).toBe('catalog:');
    }
  });

  it('pins both TypeScript compilers once and uses the native compiler for builds', () => {
    expect(workspace).toMatch(/catalog:\n(?:.*\n)*?\s+'@typescript\/native': npm:typescript@~/);
    expect(workspace).toMatch(/catalog:\n(?:.*\n)*?\s+typescript: npm:@typescript\/typescript6@~/);
    for (const pkg of [backendPkg, frontendPkg, sdkPkg, cliPkg, mcpPkg]) {
      expect(JSON.stringify(pkg)).not.toMatch(/npm:(?:@typescript\/typescript6|typescript)@/);
    }
    expect(backendPkg.scripts.build).toMatch(/^tsc\b/);
    expect(backendPkg.scripts.build).toContain('copy-build-assets.mjs');
    expect(backendPkg.scripts.build).not.toContain('fix-esm-extensions');
    expect(existsSync(resolve(ROOT, 'catalyst-backend/scripts/fix-esm-extensions.mjs'))).toBe(false);
  });

  it('removes legacy config left over from ESLint and npm workspaces', () => {
    for (const legacy of ['.eslintrc.json', 'catalyst-backend/.eslintrc.json', 'catalyst-frontend/.eslintrc.cjs']) {
      expect(existsSync(resolve(ROOT, legacy)), legacy).toBe(false);
    }
    expect(rootPkg.workspaces).toBeUndefined();
    // The dead root tsconfig (project references to a missing plugins checkout)
    // was removed; each workspace package owns its compiler options.
    expect(existsSync(resolve(ROOT, 'tsconfig.json'))).toBe(false);
  });

  it('modernizes the frontend dependency set and keeps ws patched in tests/lib', () => {
    expect(frontendPkg.dependencies['framer-motion']).toBeUndefined();
    expect(frontendPkg.dependencies.motion).toBeTruthy();
    expect(frontendPkg.dependencies['react-router-dom']).toBeUndefined();
    expect(frontendPkg.dependencies['react-router']).toBeTruthy();
    expect(frontendPkg.dependencies.dompurify).not.toBe('3.5.1');
    expect(frontendPkg.devDependencies.autoprefixer).toBeUndefined();
    expect(frontendPkg.devDependencies['tailwindcss-animate']).toBeUndefined();
    expect(frontendPkg.devDependencies['tw-animate-css']).toBeTruthy();
    expect(existsSync(resolve(ROOT, 'catalyst-frontend/tailwind.config.js'))).toBe(false);
    expect(read('catalyst-frontend/src/styles/globals.css')).toContain('@theme inline');
    const testsLib = readJson('tests/lib/package.json');
    expect(testsLib.dependencies.ws).toBe('~8.23.2');
    expect(testsLib.devDependencies.jsdom).toBe('^31.3.0');
  });

  it('configures Dependabot cooldowns for every ecosystem', () => {
    const dependabot = read('.github/dependabot.yml');
    const ecosystems = (dependabot.match(/package-ecosystem:/g) ?? []).length;
    const cooldowns = (dependabot.match(/^\s+cooldown:/gm) ?? []).length;
    expect(cooldowns).toBe(ecosystems);
    expect(dependabot).not.toContain('dependency-type: "all"');
  });

  it('moves the Rust agent off serde_yaml, once_cell, num_cpus and direct chrono/ssh-key', () => {
    const cargoToml = read('catalyst-agent/Cargo.toml');
    expect(cargoToml).toMatch(/^edition = "2024"$/m);
    expect(cargoToml).toMatch(/^rust-version = "1\.95"$/m);
    for (const dep of ['serde_yaml', 'once_cell', 'num_cpus', 'chrono', 'ssh-key']) {
      expect(cargoToml, dep).not.toMatch(new RegExp(`^${dep}\\s*=`, 'm'));
    }
    expect(cargoToml).toMatch(/^serde-saphyr\s*=/m);
    const deny = read('catalyst-agent/deny.toml');
    expect(deny).not.toContain('RUSTSEC-2023-0071');
    expect(deny).not.toContain('RUSTSEC-2024-0449');
    expect(deny).toMatch(/^multiple-versions = "deny"$/m);
    expect(deny).toMatch(/^unused-ignored-advisory = "deny"$/m);
    const lock = read('catalyst-agent/Cargo.lock');
    expect(lock).not.toContain('unsafe-libyaml');
    expect(lock).not.toContain('name = "serde_yaml"');
    expect(lock).not.toContain('name = "num_cpus"');
  });
});
