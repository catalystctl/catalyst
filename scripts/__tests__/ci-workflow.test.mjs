import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ciJob, ciJobNames, readJson, readRepo, repoRoot } from './helpers.mjs';

test('CI applies committed Prisma migrations instead of db push', () => {
  const testJob = ciJob('test');
  assert.match(testJob, /prisma migrate deploy|db:migrate:deploy/, 'test job must apply committed migrations');
  assert.match(testJob, /db:migrate:diff|migrate diff/, 'test job must run a blocking migration drift check');
  const diffScript = readJson('catalyst-backend/package.json').scripts['db:migrate:diff'];
  assert.match(diffScript, /--exit-code/, 'drift check must fail on a non-empty diff');
  assert.doesNotMatch(testJob, /db:push/, 'CI must not validate the schema with db push');
  const config = readRepo('catalyst-backend/prisma/prisma.config.ts');
  assert.match(config, /shadowDatabaseUrl/, 'prisma.config.ts must define a shadow database for migrate diff');
  const scripts = readJson('catalyst-backend/package.json').scripts;
  assert.match(scripts['db:migrate:deploy'], /prisma migrate deploy/);
  assert.match(scripts['db:migrate:diff'], /migrate diff .*--exit-code/);
});

test('run-workflow.sh mirrors the migration validation steps', () => {
  const script = readRepo('run-workflow.sh');
  assert.match(script, /db:migrate:deploy/, 'run-workflow must run migrate deploy');
  assert.match(script, /db:migrate:diff/, 'run-workflow must run the drift check');
  assert.doesNotMatch(script, /pnpm run db:push/, 'run-workflow must not rely on db push');
});

test('CI typechecks the backend (including tests) and run-workflow mirrors it', () => {
  const lintJob = ciJob('lint');
  assert.match(lintJob, /catalyst-backend run typecheck/, 'lint job must typecheck the backend');
  assert.match(readRepo('run-workflow.sh'), /catalyst-backend run typecheck/);
  const rootScripts = readJson('package.json').scripts;
  assert.ok(rootScripts.typecheck, 'root package.json must expose a typecheck script');
  assert.ok(rootScripts['test:tooling'], 'root package.json must expose test:tooling');
  for (const pkg of [
    'catalyst-backend/package.json',
    'catalyst-frontend/package.json',
    'packages/mcp-server/package.json',
    'packages/plugin-sdk/package.json',
  ]) {
    assert.ok(readJson(pkg).scripts.typecheck, `${pkg} must define a typecheck script`);
  }
});

test('root tsconfig does not reference a missing catalyst-plugins checkout', () => {
  assert.equal(existsSync(path.join(repoRoot, 'tsconfig.json')), false, 'dead root tsconfig.json should be removed');
});

