import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  disconnect: vi.fn(),
  end: vi.fn(),
  sync: vi.fn(),
  status: vi.fn(),
  plan: vi.fn(),
  apply: vi.fn(),
  rollback: vi.fn(),
}));

vi.mock('../db.js', () => ({
  prisma: { $disconnect: mocks.disconnect },
  pool: { end: mocks.end },
}));
vi.mock('../auth.js', () => ({ syncAllUserAdminRoleColumns: mocks.sync }));
vi.mock('../services/rbac-migration.js', () => ({
  getRbacMigrationStatus: mocks.status,
  planRbacMigration: mocks.plan,
  applyRbacMigration: mocks.apply,
  rollbackRbacMigration: mocks.rollback,
}));

import { main } from '../scripts/migrate-role-grants.js';

const cleanPlan = {
  checksum: 'a'.repeat(64),
  unexplainedDifferences: [],
  intentionalChanges: [],
  issues: [],
};

describe('RBAC migration CLI safety', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    mocks.status.mockResolvedValue({ active: false });
    mocks.plan.mockResolvedValue(cleanPlan);
    mocks.apply.mockResolvedValue({ checksum: cleanPlan.checksum, appliedChecksum: 'b'.repeat(64) });
    mocks.rollback.mockResolvedValue(undefined);
    mocks.sync.mockResolvedValue(undefined);
    mocks.disconnect.mockResolvedValue(undefined);
    mocks.end.mockResolvedValue(undefined);
  });

  it('applies a clean entrypoint plan with its server-generated checksum', async () => {
    await expect(main(['--entrypoint'])).resolves.toBe(0);
    expect(mocks.apply).toHaveBeenCalledWith(cleanPlan, { confirmedChecksum: cleanPlan.checksum });
    expect(mocks.sync).toHaveBeenCalledOnce();
    expect(mocks.disconnect).toHaveBeenCalledOnce();
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it('does nothing when the entrypoint finds an active migration', async () => {
    mocks.status.mockResolvedValue({ active: true });
    await expect(main(['--entrypoint'])).resolves.toBe(0);
    expect(mocks.plan).not.toHaveBeenCalled();
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it('defers an entrypoint plan with unexplained differences', async () => {
    mocks.plan.mockResolvedValue({ ...cleanPlan, unexplainedDifferences: [{ permission: 'user.read' }] });
    await expect(main(['--entrypoint'])).resolves.toBe(2);
    expect(mocks.apply).not.toHaveBeenCalled();
    expect(mocks.sync).not.toHaveBeenCalled();
  });

  it('requires explicit confirmation for manual apply', async () => {
    await expect(main(['apply', '--checksum', cleanPlan.checksum])).resolves.toBe(2);
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it('passes only the confirmed baseline to manual rollback', async () => {
    const checksum = 'c'.repeat(64);
    await expect(main(['rollback', '--checksum', checksum, '--yes'])).resolves.toBe(0);
    expect(mocks.rollback).toHaveBeenCalledWith({ expectedChecksum: checksum });
    expect(mocks.sync).toHaveBeenCalledOnce();
  });

  it('returns a failure code instead of throwing operational errors', async () => {
    mocks.plan.mockRejectedValue(new Error('database unavailable'));
    await expect(main(['plan'])).resolves.toBe(1);
    expect(mocks.disconnect).toHaveBeenCalledOnce();
    expect(mocks.end).toHaveBeenCalledOnce();
  });
});
