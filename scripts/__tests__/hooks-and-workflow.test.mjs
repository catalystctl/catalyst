import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ciJob, readJson, readRepo, repoRoot } from './helpers.mjs';

test('frontend test script is non-interactive (vitest run)', () => {
  const scripts = readJson('catalyst-frontend/package.json').scripts;
  assert.equal(scripts.test, 'vitest run');
  assert.equal(scripts['test:watch'], 'vitest');
});

test('git hooks are wired through husky to the shared githooks', () => {
  for (const hook of ['pre-push', 'pre-commit']) {
    const huskyHook = path.join(repoRoot, '.husky', hook);
    assert.ok(existsSync(huskyHook), `.husky/${hook} missing`);
    assert.ok(statSync(huskyHook).mode & 0o111, `.husky/${hook} is not executable`);
    const content = readRepo(`.husky/${hook}`);
    assert.match(content, new RegExp(`\\.githooks/${hook}`));
  }
  const prePush = readRepo('.githooks/pre-push');
  for (const check of [
    'catalyst-backend run typecheck',
    'catalyst-frontend run lint',
    'catalyst-frontend run typecheck',
    'catalyst-frontend run test',
    'i18n:check',
    'i18n:hardcoded',
    'i18n:verify',
    'openapi:check',
    'catalyst/plugin-sdk',
    'test:tooling',
  ]) {
    assert.ok(prePush.includes(check), `.githooks/pre-push must run ${check}`);
  }
  const preCommit = readRepo('.githooks/pre-commit');
  assert.match(preCommit, /cargo fmt/);
});

test('run-workflow.sh aligns with the blocking CI gates', () => {
  const runWorkflow = readRepo('run-workflow.sh');
  assert.match(runWorkflow, /pnpm audit --audit-level=high/);
  assert.doesNotMatch(runWorkflow, /pnpm audit 2>\/dev\/null \|\| true/);
  assert.match(runWorkflow, /cargo audit/);
  assert.match(runWorkflow, /cargo deny/);
  for (const marker of [
    'catalyst-backend run lint',
    'catalyst-frontend run lint',
    'catalyst-backend run typecheck',
    'catalyst-frontend run typecheck',
    'catalyst-backend run db:migrate:deploy',
    'catalyst-backend run db:migrate:diff',
    'catalyst-backend run openapi:check',
    'i18n:check',
    'i18n:verify',
    'i18n:hardcoded',
    'test:tooling',
    'audit-validation-contract.mjs',
    '@catalyst/mcp-server',
    '@catalyst/plugin-sdk',
    'shellcheck',
  ]) {
    assert.ok(runWorkflow.includes(marker), `run-workflow.sh is missing CI gate: ${marker}`);
  }
});

test('run-workflow.sh mirrors the new CI package and tooling steps from ci.yml', () => {
  const ci = readRepo('.github/workflows/ci.yml');
  const runWorkflow = readRepo('run-workflow.sh');
  const commands = [
    'pnpm --filter catalyst-backend run typecheck',
    'pnpm --filter catalyst-frontend run lint',
    'pnpm --filter @catalyst/mcp-server run lint',
    'pnpm --filter @catalyst/mcp-server run typecheck',
    'pnpm --filter @catalyst/mcp-server run test',
    'pnpm --filter @catalyst/plugin-sdk run lint',
    'pnpm --filter @catalyst/plugin-sdk run typecheck',
    'pnpm --filter @catalyst/plugin-sdk run test',
    'pnpm i18n:check',
    'pnpm i18n:hardcoded',
    'pnpm test:tooling',
  ];
  for (const command of commands) {
    assert.ok(ci.includes(command), `ci.yml no longer runs expected command: ${command}`);
    assert.ok(runWorkflow.includes(command), `run-workflow.sh does not mirror ci.yml command: ${command}`);
  }
  assert.match(ciJob('lint'), /pnpm audit --audit-level=high/);
  assert.match(ciJob('lint'), /cargo audit/);
  assert.match(ciJob('lint'), /cargo deny/);
});
