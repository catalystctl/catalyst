import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { repoRoot } from './helpers.mjs';

const MANIFEST_SCRIPT = path.join(repoRoot, 'scripts/release/build-install-manifest.sh');
const DIGEST = `sha256:${'a'.repeat(64)}`;

test('build-install-manifest.sh writes a flat schema_version 1 manifest', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'manifest-test-'));
  try {
    const output = path.join(dir, 'install-manifest.json');
    execFileSync('bash', [
      MANIFEST_SCRIPT,
      '--version', '1.92.3',
      '--backend-digest', DIGEST,
      '--frontend-digest', DIGEST,
      '--output', output,
    ]);
    const manifest = JSON.parse(readFileSync(output, 'utf8'));
    assert.equal(manifest.schema_version, 1);
    assert.equal(manifest.version, '1.92.3');
    assert.equal(manifest.tag, 'v1.92.3');
    assert.equal(manifest.stack_ref, 'v1.92.3');
    assert.equal(manifest.backend_image, 'ghcr.io/catalystctl/catalyst-backend');
    assert.equal(manifest.backend_digest, DIGEST);
    assert.equal(manifest.frontend_ref, `ghcr.io/catalystctl/catalyst-frontend@${DIGEST}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('build-install-manifest.sh rejects malformed versions and digests', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'manifest-bad-'));
  try {
    const output = path.join(dir, 'out.json');
    assert.throws(() =>
      execFileSync('bash', [
        MANIFEST_SCRIPT, '--version', 'not-a-version',
        '--backend-digest', DIGEST, '--frontend-digest', DIGEST, '--output', output,
      ], { stdio: 'pipe' }),
    );
    assert.throws(() =>
      execFileSync('bash', [
        MANIFEST_SCRIPT, '--version', '1.0.0',
        '--backend-digest', 'sha256:short', '--frontend-digest', DIGEST, '--output', output,
      ], { stdio: 'pipe' }),
    );
    assert.throws(() =>
      execFileSync('bash', [
        MANIFEST_SCRIPT, '--version', '1.0.0',
        '--backend-digest', DIGEST, '--frontend-digest', DIGEST,
      ], { stdio: 'pipe' }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verify-docker-plugin-path.mjs parses and resolves PLUGINS_REPO_DIR from the environment', () => {
  const script = path.join(repoRoot, 'scripts/verify-docker-plugin-path.mjs');
  execFileSync(process.execPath, ['--check', script], { stdio: 'pipe' });
  const source = readFileSync(script, 'utf8');
  assert.match(source, /process\.env\.PLUGINS_REPO_DIR/);
  assert.match(source, /allowLocalDownloads:\s*true/);
  assert.match(source, /catalyst-backend\/dist/);
});

test('audit-validation-contract helper is wired into CI and run-workflow.sh', () => {
  const ci = readFileSync(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
  const workflow = readFileSync(path.join(repoRoot, 'run-workflow.sh'), 'utf8');
  assert.match(ci, /node scripts\/audit-validation-contract\.mjs/);
  assert.match(workflow, /audit-validation-contract\.mjs/);
});
