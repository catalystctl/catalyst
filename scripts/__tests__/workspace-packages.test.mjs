import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ciJob, readJson, readRepo } from './helpers.mjs';

test('CI gates the published workspace packages', () => {
  const lintJob = ciJob('lint');
  const testJob = ciJob('test');
  assert.match(lintJob, /@catalyst\/mcp-server run lint/);
  assert.match(lintJob, /@catalyst\/mcp-server run typecheck/);
  assert.match(lintJob, /@catalyst\/plugin-sdk run lint/);
  assert.match(lintJob, /@catalyst\/plugin-sdk run typecheck/);
  assert.match(testJob, /@catalyst\/mcp-server run test/);
  assert.match(testJob, /@catalyst\/plugin-sdk run test/);
  for (const pkg of ['packages/mcp-server/package.json', 'packages/plugin-sdk/package.json']) {
    for (const script of ['lint', 'typecheck', 'test', 'build']) {
      assert.ok(readJson(pkg).scripts[script], `${pkg} missing ${script} script`);
    }
  }
});

test('plugin-sdk has regression tests and an eslint config', () => {
  const scripts = readJson('packages/plugin-sdk/package.json').scripts;
  assert.equal(scripts.test, 'vitest run');
  assert.equal(scripts.lint, 'eslint src');
  assert.match(readRepo('packages/plugin-sdk/eslint.config.mjs'), /eslint\.configs\.recommended/);
});

test('plugin tests are decoupled from local catalyst-plugins checkout', () => {
  for (const file of [
    'catalyst-backend/src/plugins/__tests__/discord-oauth-logic.test.ts',
    'catalyst-backend/src/plugins/__tests__/discord-oauth-flow.test.ts',
    'catalyst-backend/src/plugins/__tests__/fastdl-sync-logic.test.ts',
    'catalyst-backend/src/plugins/__tests__/fastdl-sync-packaging.test.ts',
  ]) {
    const source = readRepo(file);
    assert.match(source, /skipIf\(/, `${file} must skip when the plugin checkout is absent`);
    assert.doesNotMatch(source, /from ['"]\.\.\/\.\.\/\.\.\/\.\.\/catalyst-plugins\//, `${file} still statically imports the plugin checkout`);
  }
  const fixture = readRepo('catalyst-backend/src/plugins/__tests__/plugin-fixture.ts');
  assert.match(fixture, /CATALYST_PLUGINS_DIR/);
  const workflows = readRepo('.github/workflows/ci.yml');
  assert.doesNotMatch(workflows, /8e2d87975fe05a33793e03024f4e6e8c65a0ab38/, 'CI pins an old catalyst-plugins snapshot');
});
