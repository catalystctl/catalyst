#!/usr/bin/env node
/**
 * Copy runtime-read JSON assets into dist after `tsc`.
 *
 * TypeScript emits JS/declarations only; these files are read from disk (or
 * imported) at runtime, so the build must place them next to the compiled
 * modules.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcRoot = path.join(backendRoot, 'src');
const distRoot = path.join(backendRoot, 'dist');

if (!fs.existsSync(distRoot)) {
  console.error(`copy-build-assets: dist not found at ${distRoot}`);
  process.exit(1);
}

function copyJsonFiles(fromDir, toDir, label) {
  if (!fs.existsSync(fromDir)) return 0;
  fs.mkdirSync(toDir, { recursive: true });
  let copied = 0;
  for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
    const from = path.join(fromDir, entry.name);
    const to = path.join(toDir, entry.name);
    if (entry.isDirectory()) {
      copied += copyJsonFiles(from, to, '');
    } else if (entry.name.endsWith('.json')) {
      fs.copyFileSync(from, to);
      copied += 1;
    }
  }
  if (label) console.log(`copy-build-assets: copied ${copied} ${label} file(s)`);
  return copied;
}

copyJsonFiles(
  path.join(srcRoot, 'mod-manager'),
  path.join(distRoot, 'mod-manager'),
  'mod-manager config',
);
copyJsonFiles(
  path.join(srcRoot, 'i18n', 'locales'),
  path.join(distRoot, 'i18n', 'locales'),
  'i18n catalog',
);
