import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify from 'fastify';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { roleRoutes } from '../routes/roles.js';
import { prepareRoleScope } from '../routes/roles-shared.js';
import { compilePrincipal } from '../lib/rbac/compile.js';

/**
 * Regression for audit finding 2: replace-all role scoping validated AFTER
 * deleting existing grants, so a rejected save wiped a role's scoped access.
 * Regression for finding 10: duplicate wildcard (nodeId NULL) grants must be
 * refused by the database.
 */
let adminRoleId = '';
let adminUserId = '';
let roleId = '';
let locationId = '';
let nodeId = '';
let templateId = '';
let serverId = '';

function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: any) => {
    request.user = {
      userId: adminUserId,
      email: 'rs@t.com',
      username: 'rs',
      permissions: ['*'],
    };
  });
  app.register(roleRoutes, { prefix: '/api/roles' });
  return app;
}

beforeAll(async () => {
  const adminRole = await prisma.role.create({
    data: { name: `test-scope-admin-${nanoid(8)}`, permissions: ['*'] },
  });
  adminRoleId = adminRole.id;
  const adminUser = await prisma.user.create({
    data: {
      email: `scope-admin-${nanoid(6)}@t.com`,
      username: `sa_${nanoid(4)}`,
      name: 'sa',
      emailVerified: true,
      roles: { connect: { id: adminRoleId } },
    },
  });
  adminUserId = adminUser.id;

  const role = await prisma.role.create({
    data: {
      name: `test-scope-role-${nanoid(8)}`,
      permissions: ['server.read'],
    },
  });
  roleId = role.id;

  const loc = await prisma.location.create({ data: { name: `scope-loc-${nanoid(8)}` } });
  locationId = loc.id;
  const node = await prisma.node.create({
    data: {
      name: `scope-node-${nanoid(8)}`,
      locationId,
      hostname: 'sc.example.com',
      publicAddress: '10.0.0.31',
      secret: `s-${nanoid(16)}`,
      maxMemoryMb: 8192,
      maxCpuCores: 4,
    },
  });
  nodeId = node.id;
  const template = await prisma.serverTemplate.create({
    data: {
      name: `scope-tpl-${nanoid(8)}`,
      author: 'T',
      version: '1.0.0',
      image: 'alpine:latest',
      startup: 'echo hi',
      stopCommand: 'stop',
      supportedPorts: [],
      variables: [],
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
    },
  });
  templateId = template.id;
  const server = await prisma.server.create({
    data: {
      uuid: `scope-${nanoid(12)}`,
      name: `scope-srv-${nanoid(8)}`,
      templateId: template.id,
      nodeId,
      locationId,
      ownerId: adminUserId,
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      primaryPort: 25591,
      status: 'stopped',
    },
  });
  serverId = server.id;

  // Existing scope the role must keep if a later save is rejected.
  await prisma.roleNodeGrant.create({
    data: { roleId, nodeId, permissions: ['server.read'] },
  });
  await prisma.roleServerGrant.create({
    data: { roleId, serverId, permissions: ['server.read'] },
  });
});

afterAll(async () => {
  if (roleId) {
    await prisma.roleServerGrant.deleteMany({ where: { roleId } }).catch(() => {});
    await prisma.roleNodeGrant.deleteMany({ where: { roleId } }).catch(() => {});
    await prisma.role.delete({ where: { id: roleId } }).catch(() => {});
  }
  if (serverId) await prisma.server.delete({ where: { id: serverId } }).catch(() => {});
  if (nodeId) await prisma.node.delete({ where: { id: nodeId } }).catch(() => {});
  if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
  if (adminUserId) await prisma.user.delete({ where: { id: adminUserId } }).catch(() => {});
  if (adminRoleId) await prisma.role.delete({ where: { id: adminRoleId } }).catch(() => {});
});

describe('role scoped-access replace-all atomicity', () => {
  it('keeps existing grants when the replacement fails validation', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'PUT',
      url: `/api/roles/${roleId}`,
      payload: {
        scope: {
          mode: 'servers',
          serverIds: ['does-not-exist'],
          permissions: ['server.read'],
        },
      },
    });
    await app.close();

    expect(res.statusCode).toBe(400);
    const nodeGrants = await prisma.roleNodeGrant.findMany({ where: { roleId } });
    const serverGrants = await prisma.roleServerGrant.findMany({ where: { roleId } });
    expect(nodeGrants).toHaveLength(1);
    expect(nodeGrants[0].nodeId).toBe(nodeId);
    expect(serverGrants).toHaveLength(1);
    expect(serverGrants[0].serverId).toBe(serverId);
  });

  it('keeps existing grants when the replacement carries an invalid permission', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'PUT',
      url: `/api/roles/${roleId}`,
      payload: {
        name: `renamed-${nanoid(4)}`,
        scope: {
          mode: 'nodes',
          nodeIds: [nodeId],
          permissions: ['not.a.real.permission'],
        },
      },
    });
    await app.close();

    expect(res.statusCode).toBe(400);
    expect(await prisma.roleNodeGrant.count({ where: { roleId } })).toBe(1);
    expect(await prisma.roleServerGrant.count({ where: { roleId } })).toBe(1);
    // The rejected save must not have applied the role rename either.
    const role = await prisma.role.findUnique({ where: { id: roleId } });
    expect(role?.name.startsWith('test-scope-role-')).toBe(true);
  });

  it('replaces grants when validation passes', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'PUT',
      url: `/api/roles/${roleId}`,
      payload: {
        scope: {
          mode: 'nodes',
          nodeIds: ['*'],
          permissions: ['server.read', 'server.start'],
        },
      },
    });
    await app.close();

    expect(res.statusCode).toBe(200);
    const nodeGrants = await prisma.roleNodeGrant.findMany({ where: { roleId } });
    expect(nodeGrants).toHaveLength(1);
    expect(nodeGrants[0].nodeId).toBeNull();
    expect(await prisma.roleServerGrant.count({ where: { roleId } })).toBe(0);
  });
});

describe('wildcard grant uniqueness (partial unique indexes)', () => {
  it('rejects a second wildcard RoleNodeGrant for the same role', async () => {
    await expect(
      prisma.roleNodeGrant.create({
        data: { roleId, nodeId: null, permissions: ['server.read'] },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('rejects duplicate wildcard NodeAssignment rows for the same user and role', async () => {
    const first = await prisma.nodeAssignment.create({
      data: { nodeId: null, userId: adminUserId, assignedBy: adminUserId },
    });
    try {
      await expect(
        prisma.nodeAssignment.create({
          data: { nodeId: null, userId: adminUserId, assignedBy: adminUserId },
        }),
      ).rejects.toMatchObject({ code: 'P2002' });

      const roleFirst = await prisma.nodeAssignment.create({
        data: { nodeId: null, roleId, assignedBy: adminUserId },
      });
      try {
        await expect(
          prisma.nodeAssignment.create({
            data: { nodeId: null, roleId, assignedBy: adminUserId },
          }),
        ).rejects.toMatchObject({ code: 'P2002' });
      } finally {
        await prisma.nodeAssignment.delete({ where: { id: roleFirst.id } }).catch(() => {});
      }
    } finally {
      await prisma.nodeAssignment.delete({ where: { id: first.id } }).catch(() => {});
    }
  });
});

describe('target-aware role scope validation', () => {
  it('allows an editor to delegate an exact grant on the selected server', async () => {
    const editor = {
      user: compilePrincipal({
        userId: 'targeted-scope-editor',
        now: new Date(),
        grants: [{
          id: 'targeted-scope-grant',
          roleId: 'targeted-scope-role',
          scope: 'server' as const,
          nodeId: null,
          serverId,
          permissions: ['server.read'],
          expiresAt: null,
        }],
      }),
      key: null,
    };
    await expect(prepareRoleScope({
      mode: 'servers',
      serverIds: [serverId],
      permissions: ['server.read'],
    }, editor)).resolves.toMatchObject({
      mode: 'servers',
      serverGrants: [{ serverId, permissions: ['server.read'] }],
    });
  });
});
