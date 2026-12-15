import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function readRepo(relativePath) {
  return readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

export function readJson(relativePath) {
  return JSON.parse(readRepo(relativePath));
}

/** Return the YAML text of one top-level job in ci.yml. */
export function ciJob(jobName) {
  const yaml = readRepo('.github/workflows/ci.yml');
  const lines = yaml.split('\n');
  const start = lines.findIndex((line) => line === `  ${jobName}:`);
  if (start === -1) return '';
  const rest = lines.slice(start + 1);
  const endOffset = rest.findIndex((line) => /^ {2}[A-Za-z0-9_-]+:\s*$/.test(line));
  return rest.slice(0, endOffset === -1 ? undefined : endOffset).join('\n');
}

/** All job names declared under `jobs:` in ci.yml. */
export function ciJobNames() {
  const yaml = readRepo('.github/workflows/ci.yml');
  const jobsBlock = yaml.slice(yaml.indexOf('\njobs:\n') + '\njobs:\n'.length);
  return [...jobsBlock.matchAll(/^ {2}([A-Za-z0-9_-]+):\s*$/gm)].map((m) => m[1]);
}

/** All workflow YAML text concatenated (for adoption checks). */
export function allWorkflows() {
  const dir = path.join(repoRoot, '.github/workflows');
  return readdirSync(dir)
    .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
    .map((f) => readFileSync(path.join(dir, f), 'utf8'))
    .join('\n');
}
