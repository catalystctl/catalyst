import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../generated/prisma/client.js';

const mocks = vi.hoisted(() => {
  class MigrationError extends Error {
    constructor(message: string, public readonly code: string, public readonly statusCode = 409) {
      super(message);
    }
  }
  class ChecksumError extends MigrationError {
    constructor(public readonly expected: string, public readonly actual: string) {
      super(`checksum mismatch: ${expected} != ${actual}`, 'RBAC_MIGRATION_CHECKSUM_MISMATCH');
    }
  }
  class SerializationError extends MigrationError {
    constructor() {
      super('serialization failure', 'RBAC_MIGRATION_SERIALIZATION_FAILURE');
    }
  }
  return {
    lock: vi.fn(),
    load: vi.fn(),
    checksum: vi.fn(),
    MigrationError,
    ChecksumError,
    SerializationError,
  };
});

vi.mock('../db.js', () => ({ prisma: {} }));
vi.mock('../lib/db-lock.js', () => ({ lockAdvisoryTx: mocks.lock }));
vi.mock('../services/rbac-migration.js', () => ({
  checksumRbacSnapshot: mocks.checksum,
  loadRbacMigrationSnapshot: mocks.load,
  RBAC_MIGRATION_LOCK_KEY: 'rbac-grants-migration',
  RbacMigrationChecksumError: mocks.ChecksumError,
  RbacMigrationError: mocks.MigrationError,
  RbacMigrationSerializationError: mocks.SerializationError,
}));

import {
  discardQuarantinedShare,
  restoreQuarantinedShare,
  setRbacMigrationNoteDismissal,
} from '../services/rbac-migration-review.js';

const CHECKSUM = 'a'.repeat(64);
const quarantine = {
  id: 'q1',
  originalShareId: 'share1',
  userId: 'user1',
  serverId: 'server1',
  permissions: ['server.read', 'file.read'],
  grantedById: 'admin1',
  systemOwnerGrant: false,
  reason: 'system-owner-row',
  detail: null,
  originalCreatedAt: null,
  originalUpdatedAt: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
};

function fixture() {
  const tx = {
    systemSetting: { findFirst: vi.fn().mockResolvedValue({ id: 'security' }) },
    rbacQuarantinedShare: {
      findUnique: vi.fn().mockResolvedValue(quarantine),
      delete: vi.fn().mockResolvedValue(quarantine),
    },
    user: { findUnique: vi.fn().mockResolvedValue({ id: quarantine.userId }) },
    server: { findUnique: vi.fn().mockResolvedValue({ id: quarantine.serverId }) },
    serverAccess: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ ...quarantine, id: quarantine.originalShareId }),
    },
  };
  const transaction = vi.fn(async (
    callback: (client: PrismaClient) => Promise<unknown>,
    _options?: unknown,
  ) => callback(tx as unknown as PrismaClient));
  const client = { $transaction: transaction } as unknown as PrismaClient;
  return { tx, transaction, client };
}

describe('RBAC migration review mutations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.lock.mockResolvedValue(undefined);
    mocks.load.mockResolvedValue({});
    mocks.checksum.mockReturnValue(CHECKSUM);
  });

  it('restores the exact quarantined row under the shared serializable lock', async () => {
    const { tx, transaction, client } = fixture();
    const restored = await restoreQuarantinedShare({
      quarantineId: quarantine.id,
      expectedChecksum: CHECKSUM,
      client,
    });

    expect(restored.id).toBe(quarantine.originalShareId);
    expect(mocks.lock).toHaveBeenCalledWith(expect.anything(), 'rbac-grants-migration');
    expect(transaction.mock.calls[0]?.[1]).toMatchObject({
      isolationLevel: 'Serializable',
      timeout: 120_000,
      maxWait: 10_000,
    });
    expect(tx.serverAccess.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        id: quarantine.originalShareId,
        userId: quarantine.userId,
        serverId: quarantine.serverId,
        permissions: quarantine.permissions,
        grantedById: quarantine.grantedById,
        systemOwnerGrant: false,
      }),
    });
    expect(tx.rbacQuarantinedShare.delete).toHaveBeenCalledWith({ where: { id: quarantine.id } });
  });

  it('refuses to overwrite a newer share', async () => {
    const { tx, client } = fixture();
    tx.serverAccess.findUnique.mockResolvedValue({ id: 'newer-share' });

    await expect(restoreQuarantinedShare({
      quarantineId: quarantine.id,
      expectedChecksum: CHECKSUM,
      client,
    })).rejects.toMatchObject({ code: 'RBAC_QUARANTINE_CONFLICT' });
    expect(tx.serverAccess.create).not.toHaveBeenCalled();
    expect(tx.rbacQuarantinedShare.delete).not.toHaveBeenCalled();
  });

  it('verifies the fresh checksum before reading or mutating quarantine state', async () => {
    const { tx, client } = fixture();
    mocks.checksum.mockReturnValue('b'.repeat(64));

    await expect(restoreQuarantinedShare({
      quarantineId: quarantine.id,
      expectedChecksum: CHECKSUM,
      client,
    })).rejects.toMatchObject({ code: 'RBAC_MIGRATION_CHECKSUM_MISMATCH' });
    expect(tx.rbacQuarantinedShare.findUnique).not.toHaveBeenCalled();
    expect(tx.serverAccess.create).not.toHaveBeenCalled();
  });

  it('discards only the selected quarantine after the same checks', async () => {
    const { tx, client } = fixture();
    await expect(discardQuarantinedShare({
      quarantineId: quarantine.id,
      expectedChecksum: CHECKSUM,
      client,
    })).resolves.toEqual(quarantine);
    expect(tx.rbacQuarantinedShare.delete).toHaveBeenCalledWith({ where: { id: quarantine.id } });
    expect(tx.serverAccess.create).not.toHaveBeenCalled();
  });

  it('maps serialization conflicts to the stable retryable migration error', async () => {
    const { transaction, client } = fixture();
    transaction.mockRejectedValue(Object.assign(new Error('conflict'), { code: 'P2034' }));

    await expect(discardQuarantinedShare({
      quarantineId: quarantine.id,
      expectedChecksum: CHECKSUM,
      client,
    })).rejects.toMatchObject({
      code: 'RBAC_MIGRATION_SERIALIZATION_FAILURE',
      statusCode: 409,
    });
  });

  it('stores dismissal per admin without editing the note', async () => {
    const upsert = vi.fn().mockResolvedValue({});
    const findFirst = vi.fn().mockResolvedValue({ id: 'note1' });
    const client = {
      rbacMigrationNote: { findFirst },
      rbacMigrationNoteDismissal: { upsert },
    } as unknown as PrismaClient;

    await setRbacMigrationNoteDismissal({ noteId: 'note1', userId: 'admin1', dismissed: true, client });
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        id: 'note1',
        kind: { in: [
          'rbac-cross-role-remainder',
          'rbac-role-node-perms-unassigned',
          'rbac-grant-expiry-conflict',
          'rbac-share-quarantined',
        ] },
      },
      select: { id: true },
    });
    expect(upsert).toHaveBeenCalledWith({
      where: { noteId_userId: { noteId: 'note1', userId: 'admin1' } },
      create: { noteId: 'note1', userId: 'admin1' },
      update: {},
    });
  });
});
