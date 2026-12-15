import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { i18nCheck } from '../i18n-check.mjs';
import {
  evaluateFindings,
  findMissingReasons,
  runHardcodedCheck,
} from '../i18n-hardcoded-check.mjs';

function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function makeRepoFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'catalyst-i18n-test-'));
  for (const locale of ['en', 'fr', 'ru', 'zh-CN']) {
    writeJson(path.join(root, 'catalyst-frontend/src/i18n/locales', locale, 'common.json'), {
      hello: 'Hello',
    });
    writeJson(path.join(root, 'catalyst-frontend/src/i18n/locales', locale, 'errors.json'), {
      NOT_FOUND: 'Not found',
    });
    writeJson(path.join(root, 'catalyst-backend/src/i18n/locales', locale, 'email.json'), {
      subject: 'Subject',
    });
  }
  return root;
}

test('i18n-check passes a complete multi-locale fixture', () => {
  const root = makeRepoFixture();
  try {
    const result = i18nCheck({ repoRoot: root, strict: true, log: () => {}, warn: () => {} });
    assert.deepEqual(result.problems, []);
    assert.equal(result.totalKeys, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('i18n-check fails on missing and empty translations', () => {
  const root = makeRepoFixture();
  try {
    writeJson(path.join(root, 'catalyst-frontend/src/i18n/locales/fr/common.json'), { hello: '' });
    writeJson(path.join(root, 'catalyst-frontend/src/i18n/locales/ru/common.json'), {});
    const result = i18nCheck({ repoRoot: root, strict: true, log: () => {}, warn: () => {} });
    const text = result.problems.join('\n');
    assert.match(text, /fr: 1 empty translation value/);
    assert.match(text, /ru: 1 untranslated key/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('i18n-check enforces backend email catalog parity and completeness', () => {
  const root = makeRepoFixture();
  try {
    writeJson(path.join(root, 'catalyst-backend/src/i18n/locales/fr/email.json'), {
      subject: 'Sujet',
      extra: 'Stale',
    });
    writeJson(path.join(root, 'catalyst-backend/src/i18n/locales/ru/email.json'), {});
    const result = i18nCheck({ repoRoot: root, strict: true, log: () => {}, warn: () => {} });
    const text = result.problems.join('\n');
    assert.match(text, /backend\/fr\/email\.json: key "extra" does not exist in en/);
    assert.match(text, /backend\/ru: 1 untranslated key/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('hardcoded baseline entries must carry a non-empty reason', () => {
  assert.equal(findMissingReasons([{ reason: '' }, { reason: '   ' }, { reason: 'unit symbol' }]).length, 2);
  const baseline = [
    { file: 'a.ts', type: 'string', text: 'ok', count: 1, reason: '' },
    { file: 'b.ts', type: 'string', text: 'known', count: 1, reason: 'technical token' },
  ];
  const findings = [
    { file: 'b.ts', type: 'string', text: 'known', line: 1 },
    { file: 'c.ts', type: 'string', text: 'new', line: 2 },
  ];
  const evaluation = evaluateFindings(findings, baseline);
  assert.equal(evaluation.added.length, 1);
  assert.equal(evaluation.missingReasons.length, 1);
  assert.equal(evaluation.stale.length, 1);
});

test('verify mode fails on a blank reason and on new hardcoded strings', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'catalyst-baseline-test-'));
  const baselinePath = path.join(dir, 'baseline.json');
  try {
    writeFileSync(
      baselinePath,
      JSON.stringify({
        entries: [{ file: 'b.ts', type: 'string', text: 'known', count: 1, reason: '' }],
      }),
    );
    const findings = [{ file: 'b.ts', type: 'string', text: 'known', line: 1 }];
    assert.equal(
      runHardcodedCheck({ argv: [], findings, baselinePath, log: () => {}, error: () => {} }),
      1,
    );

    writeFileSync(
      baselinePath,
      JSON.stringify({
        entries: [{ file: 'b.ts', type: 'string', text: 'known', count: 1, reason: 'unit symbol' }],
      }),
    );
    assert.equal(
      runHardcodedCheck({ argv: [], findings, baselinePath, log: () => {}, error: () => {} }),
      0,
    );
    assert.equal(
      runHardcodedCheck({
        argv: [],
        findings: [...findings, { file: 'c.ts', type: 'string', text: 'new', line: 2 }],
        baselinePath,
        log: () => {},
        error: () => {},
      }),
      1,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('update mode exits non-zero while any baseline entry lacks a reason', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'catalyst-baseline-update-'));
  const baselinePath = path.join(dir, 'baseline.json');
  try {
    const findings = [{ file: 'a.ts', type: 'string', text: 'fresh literal', line: 3 }];
    assert.equal(
      runHardcodedCheck({ argv: ['--update'], findings, baselinePath, log: () => {}, error: () => {} }),
      1,
    );
    writeFileSync(
      baselinePath,
      JSON.stringify({
        entries: [{ file: 'a.ts', type: 'string', text: 'fresh literal', count: 1, reason: 'product name' }],
      }),
    );
    assert.equal(
      runHardcodedCheck({ argv: ['--update'], findings, baselinePath, log: () => {}, error: () => {} }),
      0,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
