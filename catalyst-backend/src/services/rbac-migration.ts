/**
 * RBAC data migration service: plan / apply / rollback against Prisma.
 *
 * The pure planner lives in lib/rbac/migration.ts; this module only loads the
 * snapshot, verifies checksums, and writes the plan inside one transaction.
 *
 * Guarantees:
 * - planRbacMigration is read-only and deterministic for a given state.
 * - applyRbacMigration re-plans inside the transaction and refuses when the
 *   current checksum differs from the confirmed/plan checksum, when the plan
 *   (or the fresh re-plan) has unexplained dry-run differences, or when a
 *   migration is already active. Legacy stores (Role.permissions,
 *   RoleServerGrant, RoleNodeGrant, NodeAssignment) are never modified, so
 *   rollback stays possible.
 * - SystemSetting rbacGrantsVersion = 1 + rbacGrantsChecksum (the post-apply
 *   checksum) are written only after every other write succeeded.
 * - rollbackRbacMigration refuses when the current checksum differs from the
 *   stored baseline (post-upgrade edits), restores share/invite/API-key
 *   original values saved in notes, moves quarantined shares back, and clears
 *   the active version marker.
 */

import { prisma as defaultPrisma } from '../db.js';
import { lockAdvisoryTx } from '../lib/db-lock.js';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import {
  applyPlanToSnapshot,
  buildRbacMigrationPlan,
  checksumRbacSnapshot,
  RBAC_MIGRATION_LOCK_KEY,
  type RbacMigrationPlan,
  type RbacMigrationSnapshot,
  type SnapshotApiKey,
  type SnapshotGrantRow,
  type SnapshotInvite,
  type SnapshotNodeAssignment,
  type SnapshotNote,
  type SnapshotQuarantinedShare,
  type SnapshotRole,
  type SnapshotServer,
  type SnapshotShare,
  type SnapshotUser,
} from '../lib/rbac/migration.js';
import type { GrantScope } from '../lib/rbac/types.js';

type PrismaLike = PrismaClient | Prisma.TransactionClient;

export class RbacMigrationError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly statusCode = 409,
  ) {
    super(message);
    this.name = 'RbacMigrationError';
  }
}

export class RbacMigrationChecksumError extends RbacMigrationError {
  constructor(
    public readonly expected: string,
    public readonly actual: string,
  ) {
    super(`RBAC migration checksum mismatch: expected ${expected}, found ${actual}`, 'RBAC_MIGRATION_CHECKSUM_MISMATCH');
    this.name = 'RbacMigrationChecksumError';
  }
}

export class RbacMigrationDiffError extends RbacMigrationError {
  constructor(public readonly differences: RbacMigrationPlan['unexplainedDifferences']) {
    super(
      `RBAC migration has ${differences.length} unexplained old-vs-new difference(s); refusing to apply`,
      'RBAC_MIGRATION_UNEXPLAINED_DIFF',
    );
    this.name = 'RbacMigrationDiffError';
  }
}

export class RbacMigrationSerializationError extends RbacMigrationError {
  public readonly retryable = true;

  constructor() {
    super(
      'RBAC migration hit a PostgreSQL serialization failure (P2034); retry the request',
      'RBAC_MIGRATION_SERIALIZATION_FAILURE',
      409,
    );
    this.name = 'RbacMigrationSerializationError';
  }
}

function isSerializationFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2034';
}

/**
 * Single transaction path for apply and rollback. The advisory lock is always
 * acquired before the callback reads the marker or snapshot, and Serializable
 * isolation plus realistic interactive timeouts protect the whole read/verify/
 * write sequence. Review services must take RBAC_MIGRATION_LOCK_KEY too.
 */
async function runInMigrationTransaction<T>(
  client: PrismaClient,
  callback: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  try {
    return await client.$transaction(
      async (tx) => {
        await lockAdvisoryTx(tx, RBAC_MIGRATION_LOCK_KEY);
        return callback(tx);
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        timeout: 120_000,
        maxWait: 10_000,
      },
    );
  } catch (error) {
    if (isSerializationFailure(error)) throw new RbacMigrationSerializationError();
    throw error;
  }
}

export interface RbacMigrationApplyResult {
  /** Verified pre-apply checksum. */
  checksum: string;
  /** Post-apply checksum stored as SystemSetting.rbacGrantsChecksum. */
  appliedChecksum: string;
  plan: RbacMigrationPlan;
  counts: {
    grantWrites: number;
    personalRolesCreated: number;
    personalRolesUpdated: number;
    shareUpdates: number;
    shareQuarantines: number;
    inviteUpdates: number;
    apiKeyGrants: number;
    notes: number;
  };
}

// ---------------------------------------------------------------------------
// Snapshot loading
// ---------------------------------------------------------------------------

const grantSelect = {
  id: true,
  roleId: true,
  scope: true,
  nodeId: true,
  serverId: true,
  permissions: true,
  expiresAt: true,
} as const;

/** Load every migration-relevant store. Read-only; safe on a transaction. */
export async function loadRbacMigrationSnapshot(client: PrismaLike): Promise<RbacMigrationSnapshot> {
  const [users, roles, nodeAssignments, servers, shares, invites, apiKeys, nodes, quarantinedShares, notes] =
    await Promise.all([
    client.user.findMany({
      select: {
        id: true,
        username: true,
        banned: true,
        lockedUntil: true,
        roles: { select: { id: true } },
      },
    }),
    client.role.findMany({
      select: {
        id: true,
        name: true,
        permissions: true,
        personalForUserId: true,
        migratedFrom: true,
        administratorLevel: true,
        grants: { select: grantSelect },
        serverGrants: { select: { id: true, roleId: true, serverId: true, permissions: true } },
        nodeGrants: { select: { id: true, roleId: true, nodeId: true, permissions: true } },
      },
    }),
    client.nodeAssignment.findMany({
      select: { id: true, nodeId: true, userId: true, roleId: true, expiresAt: true },
    }),
    client.server.findMany({ select: { id: true, nodeId: true, ownerId: true } }),
    client.serverAccess.findMany({
      select: {
        id: true,
        userId: true,
        serverId: true,
        permissions: true,
        grantedById: true,
        systemOwnerGrant: true,
      },
    }),
    client.serverAccessInvite.findMany({
      select: {
        id: true,
        serverId: true,
        email: true,
        permissions: true,
        expiresAt: true,
        acceptedAt: true,
        cancelledAt: true,
      },
    }),
    client.apikey.findMany({
      select: {
        id: true,
        userId: true,
        enabled: true,
        expiresAt: true,
        allPermissions: true,
        permissions: true,
        grants: true,
      },
    }),
    client.node.findMany({ select: { id: true } }),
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
      },
    }),
    client.rbacMigrationNote.findMany({
      select: { id: true, kind: true, userId: true, roleId: true, detail: true },
    }),
  ]);

  const snapshotUsers: SnapshotUser[] = users.map((user) => ({
    id: user.id,
    username: user.username,
    banned: user.banned,
    lockedUntil: user.lockedUntil,
    roleIds: user.roles.map((role) => role.id),
  }));
  const snapshotRoles: SnapshotRole[] = roles.map((role) => ({
    id: role.id,
    name: role.name,
    permissions: [...(role.permissions ?? [])],
    personalForUserId: role.personalForUserId ?? null,
    migratedFrom: [...(role.migratedFrom ?? [])],
    administratorLevel: role.administratorLevel ?? false,
    grants: (role.grants ?? []).map(
      (grant): SnapshotGrantRow => ({
        id: grant.id,
        roleId: grant.roleId,
        scope: grant.scope as GrantScope,
        nodeId: grant.nodeId ?? null,
        serverId: grant.serverId ?? null,
        permissions: [...(grant.permissions ?? [])],
        expiresAt: grant.expiresAt ?? null,
      }),
    ),
    serverGrants: (role.serverGrants ?? []).map((grant) => ({
      id: grant.id,
      roleId: grant.roleId,
      serverId: grant.serverId,
      permissions: [...(grant.permissions ?? [])],
    })),
    nodeGrants: (role.nodeGrants ?? []).map((grant) => ({
      id: grant.id,
      roleId: grant.roleId,
      nodeId: grant.nodeId ?? null,
      permissions: [...(grant.permissions ?? [])],
    })),
  }));
  const snapshotAssignments: SnapshotNodeAssignment[] = nodeAssignments.map((assignment) => ({
    id: assignment.id,
    nodeId: assignment.nodeId ?? null,
    userId: assignment.userId ?? null,
    roleId: assignment.roleId ?? null,
    expiresAt: assignment.expiresAt ?? null,
  }));
  const snapshotServers: SnapshotServer[] = servers.map((server) => ({
    id: server.id,
    nodeId: server.nodeId,
    ownerId: server.ownerId,
  }));
  const snapshotShares: SnapshotShare[] = shares.map((share) => ({
    id: share.id,
    userId: share.userId,
    serverId: share.serverId,
    permissions: [...(share.permissions ?? [])],
    grantedById: share.grantedById ?? null,
    systemOwnerGrant: share.systemOwnerGrant ?? false,
  }));
  const snapshotInvites: SnapshotInvite[] = invites.map((invite) => ({
    id: invite.id,
    serverId: invite.serverId,
    email: invite.email,
    permissions: [...(invite.permissions ?? [])],
    expiresAt: invite.expiresAt,
    acceptedAt: invite.acceptedAt ?? null,
    cancelledAt: invite.cancelledAt ?? null,
  }));
  const snapshotApiKeys: SnapshotApiKey[] = apiKeys.map((key) => ({
    id: key.id,
    userId: key.userId,
    enabled: key.enabled ?? true,
    expiresAt: key.expiresAt ?? null,
    allPermissions: key.allPermissions ?? false,
    permissions: [...(key.permissions ?? [])],
    grants: key.grants === null || (key.grants as unknown) === Prisma.DbNull ? null : key.grants,
  }));
  const snapshotQuarantinedShares: SnapshotQuarantinedShare[] = quarantinedShares.map((row) => ({
    id: row.id,
    originalShareId: row.originalShareId,
    userId: row.userId,
    serverId: row.serverId,
    permissions: [...(row.permissions ?? [])],
    grantedById: row.grantedById ?? null,
    systemOwnerGrant: row.systemOwnerGrant ?? false,
    reason: row.reason,
    detail: row.detail === null || (row.detail as unknown) === Prisma.DbNull ? null : row.detail,
    originalCreatedAt: row.originalCreatedAt,
    originalUpdatedAt: row.originalUpdatedAt,
  }));
  const snapshotNotes: SnapshotNote[] = notes.map((note) => ({
    id: note.id,
    kind: note.kind,
    userId: note.userId ?? null,
    roleId: note.roleId ?? null,
    detail: note.detail as Record<string, unknown>,
  }));

  return {
    users: snapshotUsers,
    roles: snapshotRoles,
    nodeAssignments: snapshotAssignments,
    servers: snapshotServers,
    shares: snapshotShares,
    invites: snapshotInvites,
    apiKeys: snapshotApiKeys,
    nodeIds: nodes.map((node) => node.id),
    quarantinedShares: snapshotQuarantinedShares,
    notes: snapshotNotes,
  };
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

/** Read-only deterministic plan for the current database state. */
export async function planRbacMigration(
  client: PrismaClient = defaultPrisma,
  now: Date = new Date(),
): Promise<RbacMigrationPlan> {
  const snapshot = await loadRbacMigrationSnapshot(client);
  return buildRbacMigrationPlan(snapshot, now);
}

export async function getRbacMigrationStatus(client: PrismaClient = defaultPrisma) {
  const marker = await client.systemSetting.findFirst({
    where: { rbacGrantsVersion: { gte: 1 } },
    select: { rbacGrantsVersion: true, rbacGrantsChecksum: true },
  });
  const currentChecksum = checksumRbacSnapshot(await loadRbacMigrationSnapshot(client));
  const [notes, quarantines] = await Promise.all([
    client.rbacMigrationNote.count(),
    client.rbacQuarantinedShare.count(),
  ]);
  const baselineChecksum = marker?.rbacGrantsChecksum ?? null;
  return {
    active: marker !== null,
    version: marker?.rbacGrantsVersion ?? 0,
    baselineChecksum,
    currentChecksum,
    canRollback: marker !== null && baselineChecksum !== null && currentChecksum === baselineChecksum,
    notes,
    quarantines,
  };
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

async function findActiveMarker(client: PrismaLike): Promise<{ id: string; rbacGrantsChecksum: string | null } | null> {
  return client.systemSetting.findFirst({
    where: { rbacGrantsVersion: { gte: 1 } },
    select: { id: true, rbacGrantsChecksum: true },
  });
}

/**
 * Apply a plan inside the shared advisory-locked Serializable transaction. The
 * live state is re-planned with a server-derived evaluation time and the FRESH
 * plan's writes are applied — caller-supplied plan content is never written
 * (F2). Refuses on checksum drift, unexplained differences (fresh re-plan), or
 * an active migration; verifies the post-state and writes the marker last.
 */
export async function applyRbacMigration(
  plan: RbacMigrationPlan,
  options?: { client?: PrismaClient; confirmedChecksum?: string },
): Promise<RbacMigrationApplyResult> {
  const client = options?.client ?? defaultPrisma;
  const expected = options?.confirmedChecksum ?? plan.checksum;
  if (options?.confirmedChecksum !== undefined && options.confirmedChecksum !== plan.checksum) {
    throw new RbacMigrationChecksumError(plan.checksum, options.confirmedChecksum);
  }
  if (plan.unexplainedDifferences.length > 0) {
    throw new RbacMigrationDiffError(plan.unexplainedDifferences);
  }

  return runInMigrationTransaction(client, async (tx) => {
    const active = await findActiveMarker(tx);
    if (active !== null) {
      throw new RbacMigrationError(
        `An RBAC grants migration is already active (SystemSetting ${active.id}); roll it back first`,
        'RBAC_MIGRATION_ALREADY_ACTIVE',
      );
    }

    // F2: re-plan against the live state inside the transaction and derive
    // the evaluation time server-side. The caller-supplied plan contributes
    // ONLY its checksum (the optimistic-concurrency token); its writes,
    // postChecksum and `now` are never written, so a forged plan cannot
    // inject arbitrary grants.
    const evaluatedAt = new Date();
    const freshSnapshot = await loadRbacMigrationSnapshot(tx);
    const currentChecksum = checksumRbacSnapshot(freshSnapshot);
    if (currentChecksum !== expected) {
      throw new RbacMigrationChecksumError(expected, currentChecksum);
    }
    const freshPlan = buildRbacMigrationPlan(freshSnapshot, evaluatedAt);
    if (freshPlan.unexplainedDifferences.length > 0) {
      throw new RbacMigrationDiffError(freshPlan.unexplainedDifferences);
    }

    // 1. Personal Direct access roles (before their grants: FK order).
    for (const personal of freshPlan.personalRoles) {
      if (personal.create) {
        await tx.role.upsert({
          where: { id: personal.roleId },
          create: {
            id: personal.roleId,
            name: personal.name,
            permissions: [],
            personalForUserId: personal.userId,
            migratedFrom: personal.migratedFrom,
            administratorLevel: false,
          },
          update: { migratedFrom: personal.migratedFrom },
        });
      } else {
        await tx.role.updateMany({
          where: { id: personal.roleId },
          data: { migratedFrom: personal.migratedFrom },
        });
      }
    }

    // 2. RoleGrant writes (deterministic ids; update in place when present).
    for (const write of freshPlan.grantWrites) {
      const data = {
        permissions: write.permissions,
        expiresAt: write.expiresAt,
      };
      if (write.operation === 'update') {
        await tx.roleGrant.updateMany({ where: { id: write.id }, data });
      } else {
        await tx.roleGrant.upsert({
          where: { id: write.id },
          create: {
            id: write.id,
            roleId: write.roleId,
            scope: write.scope,
            nodeId: write.nodeId,
            serverId: write.serverId,
            permissions: write.permissions,
            expiresAt: write.expiresAt,
          },
          update: data,
        });
      }
    }

    // 3. Share normalization + evidence-backed owner-row quarantine.
    for (const update of freshPlan.shareUpdates) {
      await tx.serverAccess.updateMany({
        where: { id: update.shareId },
        data: { permissions: update.after },
      });
    }
    for (const quarantine of freshPlan.quarantines) {
      await tx.rbacQuarantinedShare.upsert({
        where: { originalShareId: quarantine.shareId },
        create: {
          id: quarantine.quarantineId,
          originalShareId: quarantine.shareId,
          userId: quarantine.userId,
          serverId: quarantine.serverId,
          permissions: quarantine.permissions,
          grantedById: quarantine.grantedById,
          systemOwnerGrant: quarantine.systemOwnerGrant,
          reason: quarantine.reason,
        },
        update: {
          permissions: quarantine.permissions,
          grantedById: quarantine.grantedById,
          systemOwnerGrant: quarantine.systemOwnerGrant,
          reason: quarantine.reason,
        },
      });
      await tx.serverAccess.deleteMany({ where: { id: quarantine.shareId } });
    }

    // 4. Pending invite normalization.
    for (const update of freshPlan.inviteUpdates) {
      await tx.serverAccessInvite.updateMany({
        where: { id: update.inviteId },
        data: { permissions: update.after },
      });
    }

    // 5. API-key exact grant ceilings.
    for (const key of freshPlan.apiKeyGrants) {
      await tx.apikey.updateMany({
        where: { id: key.keyId },
        data: { grants: key.grants as unknown as Prisma.InputJsonValue },
      });
    }

    // 6. Review / rollback notes (deterministic ids; upsert keeps dismissals).
    for (const note of freshPlan.notes) {
      await tx.rbacMigrationNote.upsert({
        where: { id: note.id },
        create: {
          id: note.id,
          kind: note.kind,
          userId: note.userId,
          roleId: note.roleId,
          detail: note.detail as Prisma.InputJsonValue,
        },
        update: { detail: note.detail as Prisma.InputJsonValue },
      });
    }

    // 7. Verify the written state matches the planned post-state, then mark.
    const postSnapshot = await loadRbacMigrationSnapshot(tx);
    const appliedChecksum = checksumRbacSnapshot(postSnapshot);
    if (appliedChecksum !== freshPlan.postChecksum) {
      throw new RbacMigrationError(
        `Post-apply state diverged from the plan (expected ${freshPlan.postChecksum}, found ${appliedChecksum}); rolling back`,
        'RBAC_MIGRATION_POST_STATE_DIVERGED',
      );
    }
    // SystemSetting ids are restricted by a CHECK constraint; the marker
    // lives on the existing 'security' settings row (see the schema comment
    // on rbacGrantsVersion). rbacGrantsOnly() reads any row at version >= 1.
    await tx.systemSetting.upsert({
      where: { id: 'security' },
      create: { id: 'security', rbacGrantsVersion: 1, rbacGrantsChecksum: appliedChecksum },
      update: { rbacGrantsVersion: 1, rbacGrantsChecksum: appliedChecksum },
    });

    return {
      checksum: currentChecksum,
      appliedChecksum,
      plan: freshPlan,
      counts: {
        grantWrites: freshPlan.grantWrites.length,
        personalRolesCreated: freshPlan.personalRoles.filter((role) => role.create).length,
        personalRolesUpdated: freshPlan.personalRoles.filter((role) => !role.create).length,
        shareUpdates: freshPlan.shareUpdates.length,
        shareQuarantines: freshPlan.quarantines.length,
        inviteUpdates: freshPlan.inviteUpdates.length,
        apiKeyGrants: freshPlan.apiKeyGrants.length,
        notes: freshPlan.notes.length,
      },
    };
  });
}

// ---------------------------------------------------------------------------
// Rollback
// ---------------------------------------------------------------------------

interface RollbackNoteDetail {
  shareId?: string;
  inviteId?: string;
  keyId?: string;
  grantId?: string;
  roleId?: string;
  permissions?: string[];
  expiresAt?: string | null;
  migratedFrom?: string[];
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') return null;
    result.push(entry);
  }
  return result;
}

/**
 * Roll back the active migration under the same advisory lock and Serializable
 * transaction path as apply. Refuses when post-upgrade edits changed the
 * checksum (the baseline covers grants, shares, invites, keys, notes,
 * quarantine rows and every other migration-relevant store), when the optional
 * caller checksum differs from the marker baseline, or when the created-id
 * manifest is absent/invalid. Then, in one transaction:
 * 1. restores the original permissions/expiresAt of every pre-existing
 *    RoleGrant row the migration updated, and the original migratedFrom of
 *    every pre-existing role it updated (saved in notes at plan time);
 * 2. deletes exactly the migration-created RoleGrant rows and personal
 *    Direct-access roles recorded in the manifest, so legacy-mode union cannot
 *    keep widened/frozen access alive after subsequent legacy role edits (F3);
 * 3. moves quarantined shares back to ServerAccess and restores
 *    share/invite/API-key original values saved in manifest-listed notes;
 * 4. removes exactly the migration's manifest-listed notes and clears the
 *    version marker.
 * Legacy stores (Role.permissions, RoleServerGrant, RoleNodeGrant,
 * NodeAssignment) were never modified, so they need no restore.
 */
export async function rollbackRbacMigration(options?: {
  client?: PrismaClient;
  expectedChecksum?: string;
}): Promise<void> {
  const client = options?.client ?? defaultPrisma;

  await runInMigrationTransaction(client, async (tx) => {
    const marker = await findActiveMarker(tx);
    if (marker === null) return; // No active migration: nothing to roll back.

    // The marker is authoritative. A caller may confirm that baseline, but may
    // never substitute a different one for the stored post-apply checksum.
    const baseline = marker.rbacGrantsChecksum;
    if (baseline === null) {
      throw new RbacMigrationError(
        'No checksum baseline stored for the active migration; refusing to roll back',
        'RBAC_MIGRATION_NO_BASELINE',
      );
    }
    if (options?.expectedChecksum !== undefined && options.expectedChecksum !== baseline) {
      throw new RbacMigrationError(
        `Caller-supplied expectedChecksum ${options.expectedChecksum} does not match the marker baseline ${baseline}`,
        'RBAC_MIGRATION_BASELINE_MISMATCH',
      );
    }

    const snapshot = await loadRbacMigrationSnapshot(tx);
    const currentChecksum = checksumRbacSnapshot(snapshot);
    if (currentChecksum !== baseline) {
      throw new RbacMigrationChecksumError(baseline, currentChecksum);
    }

    // The manifest and every restore note are covered by the checksum just
    // verified. Trust only notes listed by that manifest, not prefix matches.
    const manifestNotes = (snapshot.notes ?? []).filter((note) => note.kind === 'rbac-created-ids');
    const manifestNote = manifestNotes[0];
    if (manifestNote === undefined) {
      throw new RbacMigrationError(
        'Active RBAC migration has no created-id manifest note; refusing to roll back',
        'RBAC_MIGRATION_MANIFEST_MISSING',
      );
    }
    if (manifestNotes.length !== 1) {
      throw new RbacMigrationError(
        'Active RBAC migration has multiple created-id manifest notes; refusing to roll back',
        'RBAC_MIGRATION_MANIFEST_INVALID',
      );
    }
    const grantIds = stringArray(manifestNote.detail.grantIds);
    const personalRoleIds = stringArray(manifestNote.detail.personalRoleIds);
    const noteIds = stringArray(manifestNote.detail.noteIds);
    if (grantIds === null || personalRoleIds === null || noteIds === null) {
      throw new RbacMigrationError(
        'Active RBAC migration created-id manifest is malformed; refusing to roll back',
        'RBAC_MIGRATION_MANIFEST_INVALID',
      );
    }
    const migrationNoteIds = new Set([...noteIds, manifestNote.id]);
    const notes = (snapshot.notes ?? []).filter((note) => migrationNoteIds.has(note.id));
    const detailsOf = (kind: string): RollbackNoteDetail[] =>
      notes.filter((note) => note.kind === kind).map((note) => note.detail as RollbackNoteDetail);

    // 1a. Restore pre-existing RoleGrant rows updated by exact-expiry merges.
    for (const detail of detailsOf('rbac-grant-original')) {
      if (typeof detail.grantId !== 'string' || !Array.isArray(detail.permissions)) continue;
      await tx.roleGrant.updateMany({
        where: { id: detail.grantId },
        data: {
          permissions: detail.permissions,
          expiresAt: typeof detail.expiresAt === 'string' ? new Date(detail.expiresAt) : null,
        },
      });
    }

    // 1b. Restore pre-existing roles' migratedFrom.
    for (const detail of detailsOf('rbac-role-original')) {
      if (typeof detail.roleId !== 'string' || !Array.isArray(detail.migratedFrom)) continue;
      await tx.role.updateMany({
        where: { id: detail.roleId },
        data: { migratedFrom: detail.migratedFrom },
      });
    }

    // 2. Delete exactly the rows created by this plan (F3/F5). A pre-existing
    // row that happens to share an id prefix is deliberately not matched.
    if (grantIds.length > 0) {
      await tx.roleGrant.deleteMany({ where: { id: { in: grantIds } } });
    }
    if (personalRoleIds.length > 0) {
      await tx.role.deleteMany({ where: { id: { in: personalRoleIds } } });
    }

    // 3a. Move quarantined shares back to ServerAccess. Quarantine state is in
    // the verified baseline, so post-apply inserts/edits refused above cannot
    // be restored as arbitrary shares.
    const quarantined = await tx.rbacQuarantinedShare.findMany({
      select: {
        id: true,
        originalShareId: true,
        userId: true,
        serverId: true,
        permissions: true,
        grantedById: true,
        systemOwnerGrant: true,
      },
    });
    for (const row of quarantined) {
      await tx.serverAccess.upsert({
        where: { id: row.originalShareId },
        create: {
          id: row.originalShareId,
          userId: row.userId,
          serverId: row.serverId,
          permissions: [...(row.permissions ?? [])],
          grantedById: row.grantedById,
          systemOwnerGrant: row.systemOwnerGrant,
        },
        update: {
          permissions: [...(row.permissions ?? [])],
          grantedById: row.grantedById,
          systemOwnerGrant: row.systemOwnerGrant,
        },
      });
      await tx.rbacQuarantinedShare.deleteMany({ where: { id: row.id } });
    }

    // 3b. Restore original share/invite/API-key values saved in manifest notes.
    for (const detail of detailsOf('rbac-share-original')) {
      if (typeof detail.shareId === 'string' && Array.isArray(detail.permissions)) {
        await tx.serverAccess.updateMany({
          where: { id: detail.shareId },
          data: { permissions: detail.permissions },
        });
      }
    }
    for (const detail of detailsOf('rbac-invite-original')) {
      if (typeof detail.inviteId === 'string' && Array.isArray(detail.permissions)) {
        await tx.serverAccessInvite.updateMany({
          where: { id: detail.inviteId },
          data: { permissions: detail.permissions },
        });
      }
    }
    for (const detail of detailsOf('rbac-apikey-original')) {
      if (typeof detail.keyId === 'string') {
        await tx.apikey.updateMany({ where: { id: detail.keyId }, data: { grants: Prisma.DbNull } });
      }
    }

    // 4a. Remove exactly the migration's manifest + listed notes.
    await tx.rbacMigrationNote.deleteMany({ where: { id: { in: [...migrationNoteIds] } } });

    // 4b. Clear the active version marker.
    await tx.systemSetting.updateMany({
      where: { id: marker.id },
      data: { rbacGrantsVersion: null, rbacGrantsChecksum: null },
    });
  });
}

// Shared with callers and the quarantined-share review service. The lock key
// is identical for apply, rollback and review mutations; the loader and
// checksum include notes + quarantines for optimistic concurrency checks.
export {
  applyPlanToSnapshot,
  buildRbacMigrationPlan,
  checksumRbacSnapshot,
  RBAC_MIGRATION_LOCK_KEY,
};
export type { RbacMigrationPlan, RbacMigrationSnapshot };
