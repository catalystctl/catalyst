import 'dotenv/config';
import { describe, it, expect, afterAll } from 'vitest';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { syncUserAdminRoleColumn } from '../auth.js';

/**
 * Regression for audit finding 23: User.role is derived state maintained by
 * syncUserAdminRoleColumn; it must stay aligned with the Role relation after
 * role changes (and sync failures are recorded instead of silently swallowed).
 */
let roleId = '';
let userId = '';

afterAll(async () => {
  if (userId) {
    await prisma.systemError
      .deleteMany({ where: { component: 'RbacRoleSync', message: { contains: userId } } })
      .catch(() => {});
    await prisma.user.delete({ where: { id: userId } }).catch(() => {});
  }
  if (roleId) await prisma.role.delete({ where: { id: roleId } }).catch(() => {});
});

describe('derived User.role column', () => {
  it('tracks superuser grants through the Role relation without promoting legacy admin.write', async () => {
    const role = await prisma.role.create({
      data: { name: `test-role-sync-${nanoid(8)}`, permissions: ['admin.write'] },
    });
    roleId = role.id;
    const user = await prisma.user.create({
      data: {
        email: `rsync-${nanoid(6)}@t.com`,
        username: `rs_${nanoid(4)}`,
        name: 'rs',
        emailVerified: true,
        role: 'user',
        roles: { connect: { id: roleId } },
      },
    });
    userId = user.id;

    await syncUserAdminRoleColumn(userId);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: userId } })).role).toBe('user');

    await prisma.role.update({ where: { id: roleId }, data: { permissions: ['*'] } });
    await syncUserAdminRoleColumn(userId);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: userId } })).role).toBe(
      'administrator',
    );

    await prisma.role.update({ where: { id: roleId }, data: { permissions: ['server.read'] } });
    await syncUserAdminRoleColumn(userId);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: userId } })).role).toBe('user');
  });
});
