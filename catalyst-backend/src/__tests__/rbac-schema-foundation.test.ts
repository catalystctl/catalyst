import 'dotenv/config';
import { afterEach, describe, expect, it } from 'vitest';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { GrantScope } from '../generated/prisma/enums.js';

const roleIds: string[] = [];

async function createRole(): Promise<string> {
  const role = await prisma.role.create({
    data: {
      name: `rbac-schema-${nanoid(10)}`,
      permissions: [],
    },
  });
  roleIds.push(role.id);
  return role.id;
}

afterEach(async () => {
  await prisma.role.deleteMany({ where: { id: { in: roleIds } } });
  roleIds.length = 0;
});

describe('RBAC grant foundation constraints', () => {
  it('prevents duplicate targeted and wildcard grants, including NULL targets', async () => {
    const roleId = await createRole();
    const base = { roleId, permissions: ['user.read'] };

    await prisma.roleGrant.create({ data: { ...base, scope: GrantScope.panel } });
    await expect(
      prisma.roleGrant.create({ data: { ...base, scope: GrantScope.panel } }),
    ).rejects.toThrow();

    await prisma.roleGrant.create({ data: { ...base, scope: GrantScope.node } });
    await expect(
      prisma.roleGrant.create({ data: { ...base, scope: GrantScope.node } }),
    ).rejects.toThrow();
  });

  it('enforces scope targets and non-empty permissions', async () => {
    const roleId = await createRole();

    await expect(
      prisma.roleGrant.create({
        data: { roleId, scope: GrantScope.server, permissions: ['server.read'] },
      }),
    ).rejects.toThrow();
    await expect(
      prisma.roleGrant.create({
        data: {
          roleId,
          scope: GrantScope.node,
          serverId: 'not-a-node-target',
          permissions: ['node.read'],
        },
      }),
    ).rejects.toThrow();
    await expect(
      prisma.roleGrant.create({
        data: { roleId, scope: GrantScope.panel, permissions: [] },
      }),
    ).rejects.toThrow();
  });

  it('rejects expiry on protected-class grants but allows ordinary expiry', async () => {
    const roleId = await createRole();
    const expiresAt = new Date(Date.now() + 60_000);

    await expect(
      prisma.roleGrant.create({
        data: {
          roleId,
          scope: GrantScope.panel,
          permissions: ['settings.write'],
          expiresAt,
        },
      }),
    ).rejects.toThrow();

    const ordinary = await prisma.roleGrant.create({
      data: {
        roleId,
        scope: GrantScope.panel,
        permissions: ['user.read'],
        expiresAt,
      },
    });
    expect(ordinary.expiresAt).toEqual(expiresAt);
  });
});
