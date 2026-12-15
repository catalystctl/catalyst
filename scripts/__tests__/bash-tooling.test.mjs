import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { allWorkflows, ciJob, readRepo, repoRoot } from './helpers.mjs';

function shellFiles() {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(path.join(repoRoot, dir), { withFileTypes: true })) {
      const rel = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        walk(rel);
      } else if (entry.name.endsWith('.sh')) {
        out.push(rel);
      }
    }
  };
  for (const dir of ['tests', 'scripts', 'catalyst-docker']) walk(dir);
  for (const file of ['install.sh', 'fix-containerd-events.sh', 'dev.sh', 'dev_run.sh']) out.push(file);
  return out.sort();
}

test('every shell script parses with bash -n', () => {
  const files = shellFiles();
  assert.ok(files.length > 20);
  for (const file of files) {
    const result = spawnSync('bash', ['-n', file], { cwd: repoRoot, encoding: 'utf8' });
    assert.equal(result.status, 0, `${file}: ${result.stderr}`);
  }
});

test('tests/23 security hardening suite parses (SQL injection payload built with jq)', () => {
  const result = spawnSync('bash', ['-n', 'tests/23-security-hardening.test.sh'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(readRepo('tests/23-security-hardening.test.sh'), /jq -n --arg name/);
});

test('shell lint job exists in CI and blocks on shellcheck warnings', () => {
  const job = ciJob('shell-lint');
  assert.ok(job, 'ci.yml must define a shell-lint job');
  assert.match(job, /shellcheck -S warning -x/);
  assert.match(job, /bash -n/);
  const workflow = readRepo('run-workflow.sh');
  assert.match(workflow, /shellcheck/);
});

test('no hard-coded /root/catalyst3 checkout paths remain in test suites', () => {
  for (const file of ['tests/run-all-tests.sh', 'tests/lib/utils.sh', 'tests/08-container-lifecycle.test.sh', 'tests/10-full-workflow.test.sh', 'tests/16-real-container-deploy.test.sh', 'tests/19-system-setup.test.sh', 'tests/24-real-agent-e2e.test.sh']) {
    const text = readRepo(file);
    assert.doesNotMatch(text, /\/root\/catalyst3/, `${file} still hard-codes /root/catalyst3`);
  }
});

test('run-all-tests.sh counts failures and prints the final report', () => {
  const failSuite = '__selftest-fail.test.sh';
  const passSuite = '__selftest-pass.test.sh';
  const stubDir = mkdtempSync(path.join(os.tmpdir(), 'catalyst-runner-stub-'));
  try {
    const docker = path.join(stubDir, 'docker');
    writeFileSync(docker, '#!/bin/sh\nexit 0\n');
    chmodSync(docker, 0o755);
    writeFileSync(path.join(repoRoot, 'tests', failSuite), '#!/bin/bash\necho boom\nexit 3\n');
    writeFileSync(path.join(repoRoot, 'tests', passSuite), '#!/bin/bash\necho ok\nexit 0\n');

    const failing = spawnSync('bash', ['tests/run-all-tests.sh'], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        DOCKER_E2E_MODE: 'true',
        PATH: `${stubDir}:${process.env.PATH}`,
        CATALYST_TEST_SUITES_OVERRIDE: failSuite,
      },
    });
    assert.equal(failing.status, 1, failing.stdout + failing.stderr);
    assert.match(failing.stdout, /FINAL REPORT/, 'runner aborted before printing its report');
    assert.match(failing.stdout, /Failed:\s+1/, 'runner did not count the failed suite');

    const passing = spawnSync('bash', ['tests/run-all-tests.sh'], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        DOCKER_E2E_MODE: 'true',
        PATH: `${stubDir}:${process.env.PATH}`,
        CATALYST_TEST_SUITES_OVERRIDE: passSuite,
      },
    });
    assert.equal(passing.status, 0, passing.stdout + passing.stderr);
    assert.match(passing.stdout, /Passed:\s+1/);
  } finally {
    for (const file of [failSuite, passSuite]) {
      const p = path.join(repoRoot, 'tests', file);
      if (existsSync(p)) rmSync(p);
    }
    rmSync(stubDir, { recursive: true, force: true });
  }
});

test('every tests/*.test.sh suite is adopted by a runner or workflow', () => {
  const runner = readRepo('tests/run-all-tests.sh');
  const workflows = allWorkflows();
  const suites = readdirSync(path.join(repoRoot, 'tests'))
    .filter((f) => f.endsWith('.test.sh'))
    .sort();
  for (const suite of suites) {
    const inRunner = runner.includes(`"${suite}"`);
    const inWorkflow = workflows.includes(suite);
    assert.ok(inRunner || inWorkflow, `${suite} is orphaned (not in TEST_SUITES or any workflow)`);
  }
});
