import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const pkg = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as {
  exports: Record<string, { import?: string }>;
  files?: string[];
};

describe('plugin SDK packaging', () => {
  it('maps every published subpath to a source module that exists', () => {
    const exports = pkg.exports ?? {};
    expect(Object.keys(exports).sort()).toEqual(
      ['.', './config', './context', './frontend', './licensing', './routes', './storage', './testing'].sort(),
    );
    for (const [subpath, entry] of Object.entries(exports)) {
      expect(entry.import, `${subpath} import target`).toMatch(/^\.\/dist\/.*\.js$/);
      const srcRelative = entry.import!.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts');
      expect(existsSync(path.join(packageRoot, srcRelative)), `${subpath} source ${srcRelative}`).toBe(true);
    }
  });

  it('declares build, lint, typecheck and test scripts', () => {
    const scripts = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8')).scripts as Record<string, string>;
    for (const script of ['build', 'lint', 'typecheck', 'test']) {
      expect(scripts[script], `missing script ${script}`).toBeTruthy();
    }
  });
});
