/**
 * DB integration tests for the RBAC migration service: plan → apply (incl.
 * forged-plan resistance) → refusal paths → rollback → post-rollback legacy
 * behavior, against the real (per-worker cloned) database. All fixture rows
 * are cleaned up in afterAll.
 */
import 'dotenv/config';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import {
  RbacMigrationChecksumError,
  RbacMigrationDiffError,
  applyRbacMigration,
  planRbacMigration,
  rollbackRbacMigration,
} from '../services/rbac-migration.js';
import { adaptLegacyUser } from '../lib/rbac/legacy.js';
import { compilePrincipal } from '../lib/rbac/compile.js';
import { nodeAllows, nodeServersAllows, panelAllows } from '../lib/rbac/check.js';
import { resolvePrincipal } from '../lib/rbac/resolver.js';
import { GRANT_WRITE_ID_PREFIX, PERSONAL_ROLE_ID_PREFIX } from '../lib/rbac/migration.js';

const NOW = new Date();
const FUTURE = new Date(Date.now() + 365 * 24 * 3600 * 1000);

let locationId = '';
let nodeId = '';
let templateId = '';
let serverId = '';
let ownerId = '';
let memberId = '';
let member2Id = '';
let roleReaderId = '';
let roleManagerId = '';
let personalRole2Id = '';
let shareId = '';
let ownerShareId = '';
let inviteId = '';
let apiKeyId = '';
let securityRowExisted = false;

beforeAll(async () => {
  const suffix = nanoid(8);
  securityRowExisted = (await prisma.systemSetting.findUnique({ where: { id: 'security' } })) !== null;
  locationId = (await prisma.location.create({ data: { name: `rbac-mig-loc-${suffix}` } })).id;
  nodeId = (
    await prisma.node.create({
      data: {
        name: `rbac-mig-node-${suffix}`,
        locationId,
        hostname: 'rbac-mig.example.com',
        publicAddress: '10.99.0.1',
        secret: `secret-${nanoid(16)}`,
        maxMemoryMb: 8192,
        maxCpuCores: 4,
      },
    })
  ).id;
  templateId = (
    await prisma.serverTemplate.create({
      data: {
        name: `rbac-mig-template-${suffix}`,
        author: 'Test',
        version: '1.0.0',
        image: 'alpine:latest',
        startup: 'echo hello',
        stopCommand: 'stop',
        supportedPorts: [],
        variables: [],
        allocatedMemoryMb: 512,
        allocatedCpuCores: 1,
      },
    })
  ).id;
  ownerId = (
    await prisma.user.create({
      data: { email: `rbac-mig-owner-${suffix}@example.com`, username: `rbacmigowner${suffix}`, name: 'Owner' },
    })
  ).id;
  memberId = (
    await prisma.user.create({
      data: { email: `rbac-mig-member-${suffix}@example.com`, username: `rbacmigmember${suffix}`, name: 'Member' },
    })
  ).id;
  member2Id = (
    await prisma.user.create({
      data: { email: `rbac-mig-member2-${suffix}@example.com`, username: `rbacmigmember2${suffix}`, name: 'Member2' },
    })
  ).id;
  serverId = (
    await prisma.server.create({
      data: {
        uuid: `rbac-mig-${nanoid(12)}`,
        name: `rbac-mig-server-${suffix}`,
        templateId,
        nodeId,
        locationId,
        ownerId,
        allocatedMemoryMb: 512,
        allocatedCpuCores: 1,
        primaryPort: 25999,
        status: 'stopped',
      },
    })
  ).id;

  // Reader role holds the assignment; manager role (node.update) is NOT
  // assigned → legacy cross-role pairing must be snapshotted into personal
  // Direct access roles. Panel values exercise an exact-expiry merge with the
  // pre-existing panel grant below.
  roleReaderId = (
    await prisma.role.create({
      data: { name: `rbac-mig-reader-${suffix}`, permissions: ['node.read', 'user.read', 'user.create'] },
    })
  ).id;
  roleManagerId = (
    await prisma.role.create({ data: { name: `rbac-mig-manager-${suffix}`, permissions: ['node.update'] } })
  ).id;
  await prisma.user.update({
    where: { id: memberId },
    data: { roles: { connect: [{ id: roleReaderId }, { id: roleManagerId }] } },
  });
  await prisma.user.update({
    where: { id: member2Id },
    data: { roles: { connect: [{ id: roleReaderId }, { id: roleManagerId }] } },
  });
  await prisma.nodeAssignment.create({ data: { nodeId, roleId: roleReaderId, expiresAt: FUTURE } });

  // Pre-existing grant with the SAME (null) expiry as the expansion draft →
  // exact-expiry merge: permissions union, expiry untouched, original saved.
  await prisma.roleGrant.create({
    data: { roleId: roleReaderId, scope: 'panel', permissions: ['user.read'], expiresAt: null },
  });
  // Pre-existing personal role for member2 (migratedFrom will be updated).
  personalRole2Id = (
    await prisma.role.create({
      data: {
        name: `rbac-mig-personal2-${suffix}`,
        permissions: [],
        personalForUserId: member2Id,
        migratedFrom: ['seed-role'],
      },
    })
  ).id;

  // Share with a legacy alias value (expanded in place).
  shareId = (
    await prisma.serverAccess.create({
      data: { userId: memberId, serverId, permissions: ['server.stop'], grantedById: ownerId },
    })
  ).id;
  // Evidence-backed system owner row (quarantined by apply).
  ownerShareId = (
    await prisma.serverAccess.create({
      data: { userId: ownerId, serverId, permissions: ['server.read'], systemOwnerGrant: true },
    })
  ).id;
  // Pending invite with a legacy umbrella value.
  inviteId = (
    await prisma.serverAccessInvite.create({
      data: {
        serverId,
        email: `rbac-mig-invite-${suffix}@example.com`,
        token: `rbac-mig-token-${nanoid(16)}`,
        permissions: ['server.update'],
        invitedByUserId: ownerId,
        expiresAt: FUTURE,
      },
    })
  ).id;
  // Legacy flat API-key ceiling incl. an unknown plugin panel token (F4).
  apiKeyId = (
    await prisma.apikey.create({
      data: {
        name: 'rbac-mig-key',
        key: `rbac-mig-key-${nanoid(24)}`,
        userId: memberId,
        permissions: ['user.read', 'server.stop', 'plugin.panel_token'],
      },
    })
  ).id;
});

afterAll(async () => {
  await prisma.rbacMigrationNote.deleteMany({ where: { id: { startsWith: 'rbac-mig:note:' } } });
  await prisma.rbacQuarantinedShare.deleteMany({});
  if (securityRowExisted) {
    await prisma.systemSetting.updateMany({
      where: { id: 'security' },
      data: { rbacGrantsVersion: null, rbacGrantsChecksum: null },
    });
  } else {
    await prisma.systemSetting.deleteMany({ where: { id: 'security' } });
  }
  await prisma.serverAccessInvite.deleteMany({ where: { id: inviteId } });
  await prisma.serverAccess.deleteMany({ where: { serverId } });
  await prisma.apikey.deleteMany({ where: { id: apiKeyId } });
  await prisma.nodeAssignment.deleteMany({ where: { nodeId } });
  await prisma.server.deleteMany({ where: { id: serverId } });
  await prisma.role.deleteMany({ where: { id: { in: [roleReaderId, roleManagerId, personalRole2Id] } } });
  await prisma.role.deleteMany({ where: { id: { startsWith: PERSONAL_ROLE_ID_PREFIX } } });
  await prisma.user.deleteMany({ where: { id: { in: [memberId, member2Id, ownerId] } } });
  await prisma.node.deleteMany({ where: { id: nodeId } });
  await prisma.serverTemplate.deleteMany({ where: { id: templateId } });
  await prisma.location.deleteMany({ where: { id: locationId } });
});

describe('rbac migration service (DB)', () => {
  it('plans deterministically with no unexplained differences and content-based note ids', async () => {
    const first = await planRbacMigration(prisma, NOW);
    const second = await planRbacMigration(prisma, NOW);
    expect(second.checksum).toBe(first.checksum);
    expect(second.postChecksum).toBe(first.postChecksum);
    expect(first.unexplainedDifferences).toEqual([]);
    // Cross-role remainder → personal role planned for member (create) and
    // member2 (pre-existing personal role → migratedFrom update).
    expect(first.personalRoles.some((role) => role.userId === memberId && role.create)).toBe(true);
    expect(first.personalRoles.some((role) => role.userId === member2Id && !role.create)).toBe(true);
    expect(first.shareUpdates.some((update) => update.shareId === shareId)).toBe(true);
    expect(first.quarantines.some((quarantine) => quarantine.shareId === ownerShareId)).toBe(true);
    expect(first.inviteUpdates.some((update) => update.inviteId === inviteId)).toBe(true);
    expect(first.apiKeyGrants.some((key) => key.keyId === apiKeyId)).toBe(true);
    for (const note of first.notes) {
      expect(note.id).toMatch(/^rbac-mig:note:[0-9a-f]{64}$/);
    }
    // F3: originals saved for the exact-expiry merge + migratedFrom update.
    expect(first.notes.some((note) => note.kind === 'rbac-grant-original')).toBe(true);
    expect(first.notes.some((note) => note.kind === 'rbac-role-original')).toBe(true);
  });

  it('F2: ignores forged plan writes/now/postChecksum and applies the fresh server-side re-plan', async () => {
    const plan = await planRbacMigration(prisma, NOW);
    const forgedNow = new Date(Date.now() + 10 * 365 * 24 * 3600 * 1000).toISOString();
    const forged = {
      ...plan,
      now: forgedNow,
      postChecksum: 'f'.repeat(64),
      grantWrites: [
        ...plan.grantWrites,
        {
          id: 'rbac-mig:grant:forged',
          roleId: roleReaderId,
          scope: 'panel' as const,
          nodeId: null,
          serverId: null,
          permissions: ['*'],
          expiresAt: null,
          operation: 'create' as const,
          origins: ['role-expansion' as const],
        },
      ],
    };
    const result = await applyRbacMigration(forged, { client: prisma, confirmedChecksum: plan.checksum });

    // The forged write was NOT applied; the fresh re-plan was.
    expect(await prisma.roleGrant.findUnique({ where: { id: 'rbac-mig:grant:forged' } })).toBeNull();
    const readerPanelGrants = await prisma.roleGrant.findMany({ where: { roleId: roleReaderId, scope: 'panel' } });
    expect(readerPanelGrants.every((grant) => !grant.permissions.includes('*'))).toBe(true);
    expect(result.plan.grantWrites.some((write) => write.id === 'rbac-mig:grant:forged')).toBe(false);
    // Evaluation time was derived server-side, not from the forged `now`.
    expect(result.plan.now).not.toBe(forgedNow);
    expect(Math.abs(new Date(result.plan.now).getTime() - Date.now())).toBeLessThan(60_000);
    // Pairing grants exist → evaluation did not use the forged far-future now
    // (which would have expired the assignment).
    expect(
      await prisma.roleGrant.findFirst({ where: { roleId: roleReaderId, scope: 'node', nodeId } }),
    ).not.toBeNull();

    // Marker stamped last with the fresh post-apply checksum.
    const marker = await prisma.systemSetting.findFirst({ where: { rbacGrantsVersion: { gte: 1 } } });
    expect(marker?.rbacGrantsVersion).toBe(1);
    expect(marker?.rbacGrantsChecksum).toBe(result.appliedChecksum);
    expect(result.appliedChecksum).toBe(result.plan.postChecksum);

    // Written state matches the fresh plan.
    const personal = await prisma.role.findUnique({ where: { personalForUserId: memberId } });
    expect(personal).not.toBeNull();
    expect(personal?.id.startsWith(PERSONAL_ROLE_ID_PREFIX)).toBe(true);
    const personal2 = await prisma.role.findUnique({ where: { id: personalRole2Id } });
    expect(new Set(personal2?.migratedFrom)).toEqual(new Set([roleReaderId, roleManagerId, 'seed-role']));
    const share = await prisma.serverAccess.findUnique({ where: { id: shareId } });
    expect(share?.permissions).toEqual(['server.kill', 'server.stop']);
    expect(await prisma.serverAccess.findUnique({ where: { id: ownerShareId } })).toBeNull();
    expect(await prisma.rbacQuarantinedShare.findUnique({ where: { originalShareId: ownerShareId } })).not.toBeNull();
    const invite = await prisma.serverAccessInvite.findUnique({ where: { id: inviteId } });
    expect(invite?.permissions).toEqual(
      ['server.network', 'server.resources', 'server.startup', 'server.storage', 'server.update'].sort(),
    );
    // Exact-expiry merge updated the pre-existing panel grant (union), expiry untouched.
    const panelGrant = await prisma.roleGrant.findFirst({ where: { roleId: roleReaderId, scope: 'panel' } });
    expect(panelGrant?.permissions).toEqual(['user.create', 'user.read']);
    expect(panelGrant?.expiresAt).toBeNull();
    // F4: the plugin token survived into the key grants JSON.
    const key = await prisma.apikey.findUnique({ where: { id: apiKeyId } });
    const keyGrants = key?.grants as Array<{ scope: string; permissions: string[] }>;
    expect(keyGrants.some((grant) => grant.scope === 'panel' && grant.permissions.includes('plugin.panel_token'))).toBe(true);
    // Legacy stores untouched.
    expect((await prisma.role.findUnique({ where: { id: roleReaderId } }))?.permissions).toEqual([
      'node.read',
      'user.read',
      'user.create',
    ]);
    expect(await prisma.nodeAssignment.count({ where: { roleId: roleReaderId } })).toBe(1);
  });

  it('F4: the resolver reads migrated key grants with the plugin token intact', async () => {
    const principal = await resolvePrincipal({
      client: prisma,
      userId: memberId,
      apiKeyId,
      legacyMode: 'grants',
      bypassCache: true,
      now: new Date(),
    });
    expect(principal.key).not.toBeNull();
    if (principal.key === null) throw new Error('expected a key principal');
    expect(panelAllows(principal.key.compiled, 'plugin.panel_token')).toBe(true);
    expect(panelAllows(principal.key.compiled, 'user.read')).toBe(true);
  });

  it('refuses to apply when a migration is already active', async () => {
    const plan = await planRbacMigration(prisma, NOW);
    await expect(applyRbacMigration(plan, { client: prisma })).rejects.toMatchObject({
      code: 'RBAC_MIGRATION_ALREADY_ACTIVE',
    });
  });

  it('refuses rollback on post-upgrade grant edits and on forged quarantine rows (F6)', async () => {
    const grant = await prisma.roleGrant.findFirst({ where: { roleId: roleReaderId, scope: 'node' } });
    expect(grant).not.toBeNull();
    await prisma.roleGrant.update({
      where: { id: grant?.id },
      data: { permissions: [...(grant?.permissions ?? []), 'node.delete'] },
    });
    await expect(rollbackRbacMigration({ client: prisma })).rejects.toBeInstanceOf(RbacMigrationChecksumError);
    await prisma.roleGrant.update({ where: { id: grant?.id }, data: { permissions: grant?.permissions } });

    // F6: a quarantine row inserted after apply changes the baseline checksum,
    // so it cannot be restored as an arbitrary share on rollback.
    await prisma.rbacQuarantinedShare.create({
      data: {
        originalShareId: `forged-${nanoid(8)}`,
        userId: memberId,
        serverId,
        permissions: ['server.delete'],
        reason: 'forged',
      },
    });
    await expect(rollbackRbacMigration({ client: prisma })).rejects.toBeInstanceOf(RbacMigrationChecksumError);
    await prisma.rbacQuarantinedShare.deleteMany({ where: { reason: 'forged' } });
  });

  it('rolls back: restores originals, removes migration-created rows, un-quarantines, clears the marker', async () => {
    await rollbackRbacMigration({ client: prisma });

    const marker = await prisma.systemSetting.findUnique({ where: { id: 'security' } });
    expect(marker?.rbacGrantsVersion ?? null).toBeNull();
    expect(marker?.rbacGrantsChecksum ?? null).toBeNull();

    // Share/invite/key originals restored; owner row back; quarantine gone.
    expect((await prisma.serverAccess.findUnique({ where: { id: shareId } }))?.permissions).toEqual(['server.stop']);
    const ownerShare = await prisma.serverAccess.findUnique({ where: { id: ownerShareId } });
    expect(ownerShare?.permissions).toEqual(['server.read']);
    expect(ownerShare?.systemOwnerGrant).toBe(true);
    expect(await prisma.rbacQuarantinedShare.findUnique({ where: { originalShareId: ownerShareId } })).toBeNull();
    expect((await prisma.serverAccessInvite.findUnique({ where: { id: inviteId } }))?.permissions).toEqual(['server.update']);
    expect((await prisma.apikey.findUnique({ where: { id: apiKeyId } }))?.grants).toBeNull();

    // F3: migration-created grant rows and personal roles are removed.
    expect(await prisma.roleGrant.count({ where: { id: { startsWith: GRANT_WRITE_ID_PREFIX } } })).toBe(0);
    expect(await prisma.role.findUnique({ where: { personalForUserId: memberId } })).toBeNull();
    // Pre-existing rows restored: panel grant permissions + member2 migratedFrom.
    const panelGrant = await prisma.roleGrant.findFirst({ where: { roleId: roleReaderId, scope: 'panel' } });
    expect(panelGrant?.permissions).toEqual(['user.read']);
    const personal2 = await prisma.role.findUnique({ where: { id: personalRole2Id } });
    expect(personal2?.migratedFrom).toEqual(['seed-role']);
    expect(await prisma.roleGrant.count({ where: { roleId: personalRole2Id } })).toBe(0);
    // Migration notes removed.
    expect(await prisma.rbacMigrationNote.count({ where: { id: { startsWith: 'rbac-mig:note:' } } })).toBe(0);
  });

  it('is a no-op when no migration is active', async () => {
    await expect(rollbackRbacMigration({ client: prisma })).resolves.toBeUndefined();
  });

  it('F3: migrated access does not survive rollback + a subsequent legacy role edit', async () => {
    // Remove the legacy manage permission after rollback.
    await prisma.role.update({ where: { id: roleManagerId }, data: { permissions: [] } });

    // Build the legacy-mode compile exactly like the resolver's legacy mode:
    // assigned roles + their RoleGrant rows + assignments + shares.
    const roles = await prisma.role.findMany({
      where: { users: { some: { id: memberId } } },
      select: {
        id: true,
        name: true,
        permissions: true,
        personalForUserId: true,
        migratedFrom: true,
        administratorLevel: true,
        grants: { select: { id: true, roleId: true, scope: true, nodeId: true, serverId: true, permissions: true, expiresAt: true } },
        serverGrants: { select: { id: true, roleId: true, serverId: true, permissions: true } },
        nodeGrants: { select: { id: true, roleId: true, nodeId: true, permissions: true } },
      },
    });
    const roleIds = roles.map((role) => role.id);
    const assignments = await prisma.nodeAssignment.findMany({
      where: { OR: [{ userId: memberId }, { roleId: { in: roleIds } }] },
      select: { id: true, nodeId: true, userId: true, roleId: true, expiresAt: true },
    });
    const shares = await prisma.serverAccess.findMany({
      where: { userId: memberId },
      select: { id: true, userId: true, serverId: true, permissions: true, grantedById: true, systemOwnerGrant: true },
    });
    const server = await prisma.server.findUniqueOrThrow({ where: { id: serverId }, select: { ownerId: true } });
    const compiled = compilePrincipal(
      adaptLegacyUser({
        userId: memberId,
        now: new Date(),
        roles: roles.map((role) => ({
          id: role.id,
          name: role.name,
          permissions: role.permissions,
          personalForUserId: role.personalForUserId,
          migratedFrom: role.migratedFrom ?? [],
          administratorLevel: role.administratorLevel,
        })),
        roleServerGrants: roles.flatMap((role) => role.serverGrants),
        roleNodeGrants: roles.flatMap((role) => role.nodeGrants),
        nodeAssignments: assignments,
        shares: shares.map((share) => ({ ...share, serverOwnerId: server.ownerId })),
        grants: roles.flatMap((role) =>
          role.grants.map((grant) => ({ ...grant, roleName: role.name, scope: grant.scope as 'panel' })),
        ),
      }).value,
    );
    // The frozen cross-role access (node.update + full node_servers) is gone;
    // dynamic same-role pairing still works.
    expect(nodeAllows(compiled, 'node.update', nodeId)).toBe(false);
    expect(nodeServersAllows(compiled, 'server.start', nodeId)).toBe(false);
    expect(nodeAllows(compiled, 'node.read', nodeId)).toBe(true);
  });

  it('refuses a genuinely stale plan (state changed since planning)', async () => {
    const plan = await planRbacMigration(prisma, NOW);
    await prisma.role.update({
      where: { id: roleReaderId },
      data: { permissions: ['node.read', 'user.read', 'user.create', 'user.delete'] },
    });
    await expect(applyRbacMigration(plan, { client: prisma })).rejects.toBeInstanceOf(RbacMigrationChecksumError);
    expect(await prisma.systemSetting.findFirst({ where: { rbacGrantsVersion: { gte: 1 } } })).toBeNull();
    await prisma.role.update({
      where: { id: roleReaderId },
      data: { permissions: ['node.read', 'user.read', 'user.create'] },
    });
  });

  it('refuses when the fresh re-plan has unexplained differences (F1 expiry conflict)', async () => {
    // Pre-existing node grant with null expiry conflicts with the pairing
    // draft's FUTURE expiry on the same key.
    const conflictGrant = await prisma.roleGrant.create({
      data: { roleId: roleReaderId, scope: 'node', nodeId, permissions: ['node.delete'], expiresAt: null },
    });
    const plan = await planRbacMigration(prisma, NOW);
    expect(plan.unexplainedDifferences.some((difference) => difference.dimension === 'grant-expiry-conflict')).toBe(true);
    await expect(applyRbacMigration(plan, { client: prisma })).rejects.toBeInstanceOf(RbacMigrationDiffError);
    expect(await prisma.systemSetting.findFirst({ where: { rbacGrantsVersion: { gte: 1 } } })).toBeNull();
    // The pre-existing row was left unchanged by the refused plan.
    expect((await prisma.roleGrant.findUnique({ where: { id: conflictGrant.id } }))?.permissions).toEqual(['node.delete']);
    await prisma.roleGrant.delete({ where: { id: conflictGrant.id } });
  });

  it('refuses caller plans that admit unexplained differences before writing', async () => {
    const plan = await planRbacMigration(prisma, NOW);
    const crafted = {
      ...plan,
      unexplainedDifferences: [
        {
          userId: memberId,
          dimension: 'panel' as const,
          target: null,
          permission: 'user.read',
          at: NOW.toISOString(),
          legacy: true,
          migrated: false,
          intentionalId: null,
        },
      ],
    };
    await expect(applyRbacMigration(crafted, { client: prisma })).rejects.toBeInstanceOf(RbacMigrationDiffError);
    expect(await prisma.systemSetting.findFirst({ where: { rbacGrantsVersion: { gte: 1 } } })).toBeNull();
  });
});
