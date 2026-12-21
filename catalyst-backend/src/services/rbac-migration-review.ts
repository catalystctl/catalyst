import { prisma as defaultPrisma } from '../db.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { lockAdvisoryTx } from '../lib/db-lock.js';
import {
  checksumRbacSnapshot,
  loadRbacMigrationSnapshot,
  RBAC_MIGRATION_LOCK_KEY,
  RbacMigrationChecksumError,
  RbacMigrationError,
  RbacMigrationSerializationError,
} from './rbac-migration.js';

const actorSelect = { id: true, email: true, username: true } as const;
const REVIEW_NOTE_KINDS = [
  'rbac-cross-role-remainder',
  'rbac-role-node-perms-unassigned',
  'rbac-grant-expiry-conflict',
  'rbac-share-quarantined',
] as const;

export async function listRbacMigrationReview(
  actorUserId: string,
  client: PrismaClient = defaultPrisma,
) {
  const [notes, quarantines] = await Promise.all([
    client.rbacMigrationNote.findMany({
      where: { kind: { in: [...REVIEW_NOTE_KINDS] } },
      select: {
        id: true,
        kind: true,
        userId: true,
        roleId: true,
        detail: true,
        createdAt: true,
        user: { select: actorSelect },
        role: { select: { id: true, name: true } },
        dismissals: { where: { userId: actorUserId }, select: { userId: true } },
      },
      orderBy: { createdAt: 'asc' },
    }),
    client.rbacQuarantinedShare.findMany({
      select: {
        id: true,
        originalShareId: true,
        userId: true,
        serverId: true,
        permissions: true,
        grantedById: true,
        systemOwnerGrant: true,
        reason: true,
        detail: true,
        originalCreatedAt: true,
        originalUpdatedAt: true,
        createdAt: true,
        user: { select: actorSelect },
        server: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'asc' },
    }),
  ]);

  return {
    notes: notes.map(({ dismissals, ...note }) => ({ ...note, dismissed: dismissals.length > 0 })),
    quarantines,
  };
}

export async function setRbacMigrationNoteDismissal(options: {
  noteId: string;
  userId: string;
  dismissed: boolean;
  client?: PrismaClient;
}): Promise<void> {
  const client = options.client ?? defaultPrisma;
  const note = await client.rbacMigrationNote.findFirst({
    where: { id: options.noteId, kind: { in: [...REVIEW_NOTE_KINDS] } },
    select: { id: true },
  });
  if (note === null) {
    throw new RbacMigrationError('Migration review note not found', 'RBAC_MIGRATION_NOTE_NOT_FOUND', 404);
  }

  if (options.dismissed) {
    await client.rbacMigrationNoteDismissal.upsert({
      where: { noteId_userId: { noteId: options.noteId, userId: options.userId } },
      create: { noteId: options.noteId, userId: options.userId },
      update: {},
    });
  } else {
    await client.rbacMigrationNoteDismissal.deleteMany({
      where: { noteId: options.noteId, userId: options.userId },
    });
  }
}

function serializationFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2034';
}

async function withReviewLock<T>(
  client: PrismaClient,
  expectedChecksum: string,
  write: (tx: PrismaClient) => Promise<T>,
): Promise<T> {
  try {
    return await client.$transaction(async (transaction) => {
      const tx = transaction as unknown as PrismaClient;
      await lockAdvisoryTx(tx, RBAC_MIGRATION_LOCK_KEY);
      const marker = await tx.systemSetting.findFirst({
        where: { rbacGrantsVersion: { gte: 1 } },
        select: { id: true },
      });
      if (marker === null) {
        throw new RbacMigrationError('No active RBAC migration to review', 'RBAC_MIGRATION_NOT_ACTIVE');
      }
      const currentChecksum = checksumRbacSnapshot(await loadRbacMigrationSnapshot(tx));
      if (currentChecksum !== expectedChecksum) {
        throw new RbacMigrationChecksumError(expectedChecksum, currentChecksum);
      }
      return write(tx);
    }, { isolationLevel: 'Serializable', timeout: 120_000, maxWait: 10_000 });
  } catch (error) {
    if (serializationFailure(error)) throw new RbacMigrationSerializationError();
    throw error;
  }
}

async function loadQuarantine(tx: PrismaClient, quarantineId: string) {
  const row = await tx.rbacQuarantinedShare.findUnique({ where: { id: quarantineId } });
  if (row === null) {
    throw new RbacMigrationError('Quarantined share not found', 'RBAC_QUARANTINE_NOT_FOUND', 404);
  }
  return row;
}

export async function restoreQuarantinedShare(options: {
  quarantineId: string;
  expectedChecksum: string;
  client?: PrismaClient;
}) {
  const client = options.client ?? defaultPrisma;
  return withReviewLock(client, options.expectedChecksum, async (tx) => {
    const row = await loadQuarantine(tx, options.quarantineId);
    const [user, server, existingShare, existingId] = await Promise.all([
      tx.user.findUnique({ where: { id: row.userId }, select: { id: true } }),
      tx.server.findUnique({ where: { id: row.serverId }, select: { id: true } }),
      tx.serverAccess.findUnique({
        where: { userId_serverId: { userId: row.userId, serverId: row.serverId } },
        select: { id: true },
      }),
      tx.serverAccess.findUnique({ where: { id: row.originalShareId }, select: { id: true } }),
    ]);
    if (user === null || server === null) {
      throw new RbacMigrationError('The quarantined share user or server no longer exists', 'RBAC_QUARANTINE_TARGET_MISSING');
    }
    if (existingShare !== null || existingId !== null) {
      throw new RbacMigrationError('A newer share already exists; review it before restoring the quarantined row', 'RBAC_QUARANTINE_CONFLICT');
    }

    const restored = await tx.serverAccess.create({
      data: {
        id: row.originalShareId,
        userId: row.userId,
        serverId: row.serverId,
        permissions: row.permissions,
        grantedById: row.grantedById,
        systemOwnerGrant: row.systemOwnerGrant,
        ...(row.originalCreatedAt ? { createdAt: row.originalCreatedAt } : {}),
        ...(row.originalUpdatedAt ? { updatedAt: row.originalUpdatedAt } : {}),
      },
    });
    await tx.rbacQuarantinedShare.delete({ where: { id: row.id } });
    return restored;
  });
}

export async function discardQuarantinedShare(options: {
  quarantineId: string;
  expectedChecksum: string;
  client?: PrismaClient;
}) {
  const client = options.client ?? defaultPrisma;
  return withReviewLock(client, options.expectedChecksum, async (tx) => {
    const row = await loadQuarantine(tx, options.quarantineId);
    await tx.rbacQuarantinedShare.delete({ where: { id: row.id } });
    return row;
  });
}
