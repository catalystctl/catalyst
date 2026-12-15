import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const PKG_DIR = path.resolve(import.meta.dirname, '../..');
const sdkPkg = JSON.parse(readFileSync(path.join(PKG_DIR, 'package.json'), 'utf-8'));
const cliPkg = JSON.parse(readFileSync(path.join(PKG_DIR, 'cli/package.json'), 'utf-8'));

describe('package metadata and exports', () => {
  it('publishes types-first subpaths with a default condition and never publishes by accident', () => {
    expect(sdkPkg.private).toBe(true);
    expect(sdkPkg.license).toBeTruthy();
    expect(sdkPkg.files).toEqual(expect.arrayContaining(['dist', 'templates']));
    for (const [subpath, entry] of Object.entries<Record<string, string>>(sdkPkg.exports)) {
      expect(Object.keys(entry), subpath).toEqual(['types', 'import', 'default']);
      expect(entry.types, subpath).toMatch(/^\.\/dist\/.*\.d\.ts$/);
      expect(entry.import, subpath).toBe(entry.default);
    }
    expect(sdkPkg.scripts).toMatchObject({
      build: expect.any(String),
      typecheck: expect.any(String),
      test: expect.any(String),
      lint: expect.any(String),
    });
  });

  it('declares the CLI runtime deps and its own gate scripts', () => {
    expect(cliPkg.private).toBe(true);
    expect(cliPkg.license).toBeTruthy();
    expect(cliPkg.files).toEqual(['dist']);
    expect(cliPkg.bin['catalyst-plugin']).toBe('./dist/index.js');
    expect(cliPkg.dependencies.archiver).toBeTruthy();
    expect(cliPkg.dependencies['@catalyst/plugin-sdk']).toBe('workspace:*');
    expect(Object.keys(cliPkg.exports['.'])).toEqual(['types', 'import', 'default']);
    expect(cliPkg.scripts).toMatchObject({
      build: expect.any(String),
      typecheck: expect.any(String),
      test: expect.any(String),
      lint: expect.any(String),
    });
  });
});
