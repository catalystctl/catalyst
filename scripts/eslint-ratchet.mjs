#!/usr/bin/env node
/**
 * ESLint ratchet: type-aware rules are enabled, and the current violation
 * counts per rule are recorded in a checked-in baseline. CI fails when any
 * rule's count grows (or a new rule starts reporting); `--update` lowers or
 * records the baseline after fixing violations.
 *
 * Usage: node scripts/eslint-ratchet.mjs <package-dir> [--update]
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const eslintBin = path.join(repoRoot, 'node_modules', '.bin', 'eslint');

const TARGETS = {
  'catalyst-backend': ['src'],
  'catalyst-frontend': ['.'],
};

export function countByRule(results) {
  const counts = {};
  let fatal = 0;
  for (const result of results) {
    if (result.fatalErrorCount > 0) fatal += result.fatalErrorCount;
    for (const message of result.messages ?? []) {
      const rule = message.ruleId ?? (message.fatal ? '<fatal>' : '<unclassified>');
      counts[rule] = (counts[rule] ?? 0) + 1;
    }
  }
  return { counts, fatal };
}

export function compareCounts(counts, baseline) {
  const regressions = [];
  for (const [rule, count] of Object.entries(counts)) {
    const allowed = baseline[rule] ?? 0;
    if (count > allowed) {
      regressions.push({ rule, count, allowed });
    }
  }
  return regressions;
}

function runEslint(packageDir, targetArgs) {
  if (!existsSync(eslintBin)) {
    throw new Error(`eslint binary not found at ${eslintBin}`);
  }
  const result = spawnSync(eslintBin, [...targetArgs, '--format', 'json'], {
    cwd: path.join(repoRoot, packageDir),
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  });
  if (!result.stdout || !result.stdout.trim().startsWith('[')) {
    throw new Error(
      `eslint did not return JSON for ${packageDir} (exit ${result.status}):\n${result.stderr || result.stdout}`,
    );
  }
  return JSON.parse(result.stdout);
}

function main() {
  const args = process.argv.slice(2);
  const update = args.includes('--update');
  const packageDir = args.find((arg) => !arg.startsWith('--'));
  if (!packageDir || !(packageDir in TARGETS)) {
    console.error(`Usage: node scripts/eslint-ratchet.mjs <${Object.keys(TARGETS).join('|')}> [--update]`);
    process.exit(1);
  }
  const targetArgs = TARGETS[packageDir];
  const baselinePath = path.join(repoRoot, 'scripts', `eslint-baseline.${packageDir.replace('catalyst-', '')}.json`);
  const results = runEslint(packageDir, targetArgs);
  const { counts, fatal } = countByRule(results);
  if (fatal > 0) {
    console.error(`eslint ratchet: ${fatal} fatal lint error(s) in ${packageDir}`);
    for (const result of results) {
      for (const message of result.messages ?? []) {
        if (message.fatal) {
          console.error(`  ${path.relative(repoRoot, result.filePath)}:${message.line} ${message.message}`);
        }
      }
    }
    process.exit(1);
  }

  const sorted = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
  if (update) {
    const payload = {
      note:
        'Ratchet baseline for type-aware ESLint rules. Counts may only go down: fix violations and run ' +
        '`node scripts/eslint-ratchet.mjs <package> --update` to tighten the baseline.',
      rules: sorted,
      total: Object.values(sorted).reduce((sum, value) => sum + value, 0),
    };
    writeFileSync(baselinePath, `${JSON.stringify(payload, null, 2)}\n`);
    console.log(`eslint ratchet: updated ${path.relative(repoRoot, baselinePath)} (${payload.total} findings, ${Object.keys(sorted).length} rules)`);
    process.exit(0);
  }

  let baselineRules = {};
  try {
    baselineRules = JSON.parse(readFileSync(baselinePath, 'utf8')).rules ?? {};
  } catch {
    console.error(
      `eslint ratchet: missing baseline ${path.relative(repoRoot, baselinePath)} — run with --update once`,
    );
    process.exit(1);
  }
  const regressions = compareCounts(sorted, baselineRules);
  if (regressions.length > 0) {
    console.error(`eslint ratchet: ${regressions.length} rule(s) grew past the baseline in ${packageDir}:`);
    for (const regression of regressions) {
      console.error(
        `  ${regression.rule}: ${regression.count} (baseline ${regression.allowed}, +${regression.count - regression.allowed})`,
      );
    }
    console.error('Fix the new violations or explain additions in the PR; do not raise the baseline silently.');
    process.exit(1);
  }
  const tightened = Object.entries(baselineRules).filter(
    ([rule, allowed]) => (sorted[rule] ?? 0) < allowed,
  );
  if (tightened.length > 0) {
    console.log(
      `eslint ratchet: ${tightened.length} rule(s) below baseline — run --update to lock in the improvement`,
    );
  }
  console.log(
    `eslint ratchet: ok (${Object.values(sorted).reduce((sum, value) => sum + value, 0)} findings <= baseline for ${packageDir})`,
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
