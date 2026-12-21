/*
 * Pure/static concurrency contract tests for services/rbac-migration.ts.
 *
 * The service imports db.js, so these tests deliberately read its source
 * instead of importing it. Runtime planner/checksum behavior is covered by
 * rbac-migration.test.ts; no database is created or mutated here.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { RBAC_MIGRATION_LOCK_KEY } from '../lib/rbac/migration.js';

function readSrc(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
}

function block(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  if (start === -1) throw new Error(`marker not found: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  if (end === -1) throw new Error(`marker not found: ${endMarker}`);
  return source.slice(start, end);
}

const source = readSrc('../services/rbac-migration.ts');
const applyBody = block(source, 'export async function applyRbacMigration', '// Rollback');
const rollbackBody = block(source, 'export async function rollbackRbacMigration', '// Shared with callers');

describe('RBAC migration service concurrency contract (static, no DB)', () => {
  it('exports the stable shared advisory-lock key for apply, rollback and review', () => {
    expect(RBAC_MIGRATION_LOCK_KEY).toBe('rbac-grants-migration');
    expect(source).toContain("import { lockAdvisoryTx } from '../lib/db-lock.js';");
    expect(source).toContain('  RBAC_MIGRATION_LOCK_KEY,\n};');
  });

  it('uses one transaction path and takes the lock before either callback reads state', () => {
    expect(applyBody).toContain('return runInMigrationTransaction(client, async (tx) => {');
    expect(rollbackBody).toContain('await runInMigrationTransaction(client, async (tx) => {');
    const lockIndex = source.indexOf('await lockAdvisoryTx(tx, RBAC_MIGRATION_LOCK_KEY);');
    const callbackIndex = source.indexOf('return callback(tx);', lockIndex);
    expect(lockIndex).toBeGreaterThan(-1);
    expect(callbackIndex).toBeGreaterThan(lockIndex);
  });

  it('uses Serializable isolation and realistic interactive transaction timeouts', () => {
    expect([...source.matchAll(/client\.\$transaction\(/g)]).toHaveLength(1);
    expect(source).toContain('isolationLevel: Prisma.TransactionIsolationLevel.Serializable');
    expect(source).toContain('timeout: 120_000');
    expect(source).toContain('maxWait: 10_000');
  });

  it('maps P2034 to a stable retryable 409 error', () => {
    expect(source).toContain("code === 'P2034'");
    expect(source).toContain("'RBAC_MIGRATION_SERIALIZATION_FAILURE'");
    expect(source).toContain('public readonly retryable = true;');
    expect(source).toContain("'RBAC_MIGRATION_SERIALIZATION_FAILURE',\n      409,");
  });

  it('makes the marker baseline authoritative and fails closed without a valid manifest', () => {
    expect(rollbackBody).toContain('options.expectedChecksum !== baseline');
    expect(rollbackBody).toContain("'RBAC_MIGRATION_BASELINE_MISMATCH'");
    expect(rollbackBody).toContain('new RbacMigrationChecksumError(baseline, currentChecksum)');
    expect(rollbackBody).not.toContain('options?.expectedChecksum ?? marker');
    expect(rollbackBody).toContain("'RBAC_MIGRATION_MANIFEST_MISSING'");
    expect(rollbackBody).toContain("'RBAC_MIGRATION_MANIFEST_INVALID'");
  });

  it('deletes exact manifest IDs rather than prefix-matched grants, roles or notes', () => {
    expect(rollbackBody).toContain('id: { in: grantIds }');
    expect(rollbackBody).toContain('id: { in: personalRoleIds }');
    expect(rollbackBody).toContain('id: { in: [...migrationNoteIds] }');
    expect(rollbackBody).toContain('migrationNoteIds.has(note.id)');
    expect(rollbackBody).not.toContain('startsWith:');
  });

  it('exports the snapshot loader/checksum and loads notes plus quarantine review state', () => {
    expect(source).toContain('export async function loadRbacMigrationSnapshot');
    expect(source).toContain('client.rbacMigrationNote.findMany');
    expect(source).toContain('client.rbacQuarantinedShare.findMany');
    expect(source).toContain('detail: true');
    expect(source).toContain('originalCreatedAt: true');
    expect(source).toContain('originalUpdatedAt: true');
    expect(source).toContain('quarantinedShares: snapshotQuarantinedShares');
    expect(source).toContain('notes: snapshotNotes');
    expect(source).toContain('  checksumRbacSnapshot,');
  });

  it('writes the fresh re-plan and verifies post-state before storing the marker', () => {
    const freshPlan = applyBody.indexOf('const freshPlan = buildRbacMigrationPlan(freshSnapshot, evaluatedAt);');
    const postSnapshot = applyBody.indexOf('const postSnapshot = await loadRbacMigrationSnapshot(tx);');
    const marker = applyBody.indexOf('await tx.systemSetting.upsert');
    expect(freshPlan).toBeGreaterThan(-1);
    expect(postSnapshot).toBeGreaterThan(freshPlan);
    expect(marker).toBeGreaterThan(postSnapshot);
    expect(applyBody).toContain('if (appliedChecksum !== freshPlan.postChecksum)');
    expect(applyBody).toContain('for (const write of freshPlan.grantWrites)');
    expect(applyBody).not.toContain('for (const write of plan.grantWrites)');
  });
});
