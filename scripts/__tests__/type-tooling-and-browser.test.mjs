import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { compareCounts, countByRule } from '../eslint-ratchet.mjs';
import { repoRoot } from './helpers.mjs';

const read = (rel) => readFileSync(`${repoRoot}/${rel}`, 'utf8');
const json = (rel) => JSON.parse(read(rel));

test('backend uses NodeNext module resolution with noImplicitAny and no ESM rewrite script', () => {
  const tsconfig = json('catalyst-backend/tsconfig.json');
  assert.equal(tsconfig.compilerOptions.module, 'NodeNext');
  assert.equal(tsconfig.compilerOptions.moduleResolution, 'NodeNext');
  assert.equal(tsconfig.compilerOptions.noImplicitAny, true);
  assert.equal(tsconfig.compilerOptions.strict, true);
  assert.equal(tsconfig.compilerOptions.target, 'ES2023');
  const scriptsTsconfig = json('catalyst-backend/tsconfig.scripts.json');
  assert.equal(scriptsTsconfig.compilerOptions.strict, true);
  assert.equal(
    existsSync(`${repoRoot}/catalyst-backend/scripts/fix-esm-extensions.mjs`),
    false,
    'emitted-JS extension rewrite script must stay deleted',
  );
  const backendPkg = json('catalyst-backend/package.json');
  assert.match(backendPkg.scripts.build, /copy-build-assets\.mjs/);
  assert.equal(existsSync(`${repoRoot}/catalyst-backend/scripts/copy-build-assets.mjs`), true);
});

test('frontend declares its own tsx dependency (no implicit hoisting)', () => {
  const frontendPkg = json('catalyst-frontend/package.json');
  assert.ok(frontendPkg.devDependencies?.tsx, 'catalyst-frontend must declare tsx for i18n:hardcoded');
});

test('dead .eslintrc files are deleted and type-aware ESLint ratchet is wired', () => {
  for (const dead of ['.eslintrc.json', 'catalyst-backend/.eslintrc.json', 'catalyst-frontend/.eslintrc.cjs']) {
    assert.equal(existsSync(`${repoRoot}/${dead}`), false, `${dead} should be deleted`);
  }
  const backendConfig = read('catalyst-backend/eslint.config.mjs');
  for (const rule of [
    '@typescript-eslint/no-floating-promises',
    '@typescript-eslint/no-misused-promises',
    '@typescript-eslint/await-thenable',
    '@typescript-eslint/consistent-type-imports',
  ]) {
    assert.match(backendConfig, new RegExp(rule.replace('/', '\\/') + "'\\s*:\\s*\\[?'error'"));
  }
  const frontendConfig = read('catalyst-frontend/eslint.config.js');
  assert.match(frontendConfig, /recommendedTypeChecked/);
  assert.match(frontendConfig, /projectService:\s*true/);
  assert.match(frontendConfig, /no-floating-promises/);
  for (const pkg of ['catalyst-backend', 'catalyst-frontend']) {
    assert.match(json(`${pkg}/package.json`).scripts.lint, /eslint-ratchet\.mjs/);
  }
  for (const baseline of ['eslint-baseline.backend.json', 'eslint-baseline.frontend.json']) {
    const data = json(`scripts/${baseline}`);
    assert.ok(data.rules && typeof data.rules === 'object');
    assert.equal(data.total, Object.values(data.rules).reduce((sum, n) => sum + n, 0));
    assert.ok(data.total > 0 && data.total < 5000);
  }
});

test('eslint ratchet blocks new rules/count growth and allows reductions', () => {
  const results = [
    {
      filePath: 'x.ts',
      fatalErrorCount: 0,
      messages: [
        { ruleId: '@typescript-eslint/no-floating-promises' },
        { ruleId: '@typescript-eslint/no-floating-promises' },
      ],
    },
  ];
  const { counts, fatal } = countByRule(results);
  assert.equal(fatal, 0);
  assert.deepEqual(counts, { '@typescript-eslint/no-floating-promises': 2 });

  const regressions = compareCounts(counts, { '@typescript-eslint/no-floating-promises': 1 });
  assert.equal(regressions.length, 1);
  assert.equal(regressions[0].rule, '@typescript-eslint/no-floating-promises');
  assert.equal(regressions[0].count, 2);

  assert.deepEqual(compareCounts(counts, { '@typescript-eslint/no-floating-promises': 2 }), []);
  assert.deepEqual(
    compareCounts({ '@typescript-eslint/no-floating-promises': 1 }, { '@typescript-eslint/no-floating-promises': 2 }),
    [],
  );
  assert.equal(compareCounts({ 'new-rule': 1 }, {}).length, 1);
});

test('backend and frontend coverage thresholds are non-zero', () => {
  const backend = read('catalyst-backend/vitest.config.ts');
  const frontend = read('catalyst-frontend/vitest.config.ts');
  for (const [name, source] of [['backend', backend], ['frontend', frontend]]) {
    const block = /thresholds:\s*\{([\s\S]*?)\}/.exec(source)?.[1];
    assert.ok(block, `${name} thresholds block missing`);
    for (const metric of ['lines', 'functions', 'branches', 'statements']) {
      const value = Number(new RegExp(`${metric}:\\s*([0-9.]+)`).exec(block)?.[1]);
      assert.ok(value > 0, `${name} ${metric} threshold should be > 0 (got ${value})`);
    }
  }
});

test('Playwright config boots backend and frontend and CI runs the browser job', () => {
  const config = read('catalyst-frontend/playwright.config.ts');
  assert.match(config, /webServer:/);
  assert.match(config, /PLAYWRIGHT_BACKEND_COMMAND/);
  assert.match(config, /PLAYWRIGHT_FRONTEND_COMMAND/);
  assert.match(config, /BACKEND_URL/);
  assert.match(config, /FRONTEND_URL/);
  assert.match(config, /dependencies:\s*\['setup'\]/);

  const helpers = read('catalyst-frontend/e2e/test-helpers.ts');
  assert.match(helpers, /process\.env\.BACKEND_URL/);
  assert.doesNotMatch(helpers, /http:\/\/localhost:3000\/api\/auth\/sign-up/);
  assert.match(helpers, /\/api\/admin\/users/);

  for (const spec of ['setup.spec.ts', 'auth-lifecycle.spec.ts', 'server-lifecycle.spec.ts']) {
    assert.equal(existsSync(`${repoRoot}/catalyst-frontend/e2e/${spec}`), true, `${spec} missing`);
  }
  for (const unit of [
    'src/pages/__tests__/RegisterPage.test.tsx',
    'src/pages/__tests__/ForgotPasswordPage.test.tsx',
    'src/pages/__tests__/ResetPasswordPage.test.tsx',
    'src/pages/__tests__/LoginPage.flows.test.tsx',
  ]) {
    assert.equal(existsSync(`${repoRoot}/catalyst-frontend/${unit}`), true, `${unit} missing`);
  }

  const ci = read('.github/workflows/ci.yml');
  const job = /\n  playwright:\n([\s\S]*?)(?=\n  [a-z0-9_-]+:\n|\s*$)/.exec(ci)?.[1] ?? '';
  assert.ok(job.length > 0, 'playwright job missing from ci.yml');
  for (const needle of [
    'ci-postgres.sh',
    'db:migrate:deploy',
    'playwright install',
    'playwright test',
    'playwright-report',
  ]) {
    assert.match(job, new RegExp(needle.replace('/', '\\/')), `playwright job missing ${needle}`);
  }
});

test('shared agent WebSocket protocol schema and fixtures exist and are consumed by both sides', () => {
  const schema = json('tests/shared/agent-ws-protocol.json');
  const fixtures = json('tests/shared/agent-ws-fixtures.json');
  assert.equal(schema.schema_version, 1);
  assert.ok(Object.keys(schema.messages).length > 10);
  assert.ok(fixtures.fixtures.length > 10);
  assert.match(read('catalyst-backend/src/__tests__/agent-protocol-contract.test.ts'), /tests\/shared|agent-ws-protocol/);
  assert.match(read('catalyst-agent/src/websocket_handler/protocol_fixtures.rs'), /agent-ws-protocol\.json/);
  assert.match(read('catalyst-agent/src/websocket_handler/mod.rs'), /mod protocol_fixtures/);
});

test('branch has no skipped auth/pages work markers left in e2e helpers', () => {
  const helpers = read('catalyst-frontend/e2e/test-helpers.ts');
  assert.doesNotMatch(helpers, /Reads? DATABASE_URL.*hardcoded/);
  // Admin helper no longer depends on local-only user ids.
  assert.match(helpers, /E2E_ADMIN_EMAIL/);
});
