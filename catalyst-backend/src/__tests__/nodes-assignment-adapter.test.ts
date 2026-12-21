/**
 * Legacy node-assignment adapter (design spec §6.2, §7.1 step 8, §13.6).
 *
 * Once the RBAC marker is present, the legacy node-assignment endpoints write
 * NodeAssignment rows with grantsMode: true (recording the exact step-8
 * pairing in nodePermissions/serverPermissions) instead of RoleGrant rows:
 *  - user targets get node.read + node.view_stats recorded on their own row;
 *  - role targets get role-local pairing with the role's node permissions,
 *    plus node_servers pairing when the role holds node.update/node.server_manage;
 *  - wildcard assignments map to null-nodeId rows and expiry carries over;
 *  - unassign deletes exactly that NodeAssignment row — RoleGrant rows written
 *    by the role editor on the same role+node are never touched;
 *  - DELETE/PATCH with a RoleGrant id 404 (only grantsMode rows are valid ids);
 *  - legacy mode (marker absent) still writes grantsMode: false rows.
 */
import 'dotenv/config';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { nodeRoutes } from '../routes/nodes.js';
import { roleRoutes } from '../routes/roles.js';
import { rbacRoutes } from '../routes/rbac.js';
import { adminRoutes } from '../routes/admin.js';
import { initAuth } from '../auth.js';
import { createPluginContext } from '../plugins/context.js';
import { resolvePrincipal, flushRbacResolver } from '../lib/rbac/resolver.js';
import { assignNodeGrant, removeGrantAssignment } from '../lib/rbac/node-assignment-adapter.js';
import { SERVER_PERMISSIONS } from '../lib/rbac/vocabulary.js';
import { canServer } from '../lib/rbac/check.js';
import { runSerializableGrantRetry } from '../lib/rbac/role-grants.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { onCacheInvalidate } from '../lib/cache-bus.js';
import { getUserAccessibleNodes } from '../lib/permissions.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { WebSocketGateway } from '../websocket/gateway.js';

const MARKER_ID = 'security';
const suffix = nanoid(8);
const userIds: string[] = [];
const roleIds: string[] = [];
const nodeIds: string[] = [];

let markerExisted = false;
let markerOriginal: number | null = null;
let locationId = '';
let nodeAId = '';
let nodeBId = '';
let adminId = '';
let plainUserId = '';
let wildcardUserId = '';
let legacyUserId = '';
let manageRoleId = '';
let manageRoleName = '';
let wildcardRoleId = '';
let protectedRoleId = '';
let memberUserId = '';

async function setGrantsMode(enabled: boolean): Promise<void> {
  await prisma.systemSetting.upsert({
    where: { id: MARKER_ID },
    create: { id: MARKER_ID, rbacGrantsVersion: enabled ? 1 : null },
    update: { rbacGrantsVersion: enabled ? 1 : null },
  });
  flushRbacResolver();
}

function buildTestApp(
  principal: Awaited<ReturnType<typeof resolvePrincipal>>,
  userId: string,
  apiKeyId?: string,
) {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: FastifyRequest, _reply: FastifyReply) => {
    (request as FastifyRequest & { user: Record<string, unknown> }).user = {
      userId,
      email: `${userId}@example.com`,
      username: userId,
      permissions: [],
      rbacPrincipal: principal,
      ...(apiKeyId !== undefined ? { apiKeyId } : {}),
    };
  });
  app.decorate('wsGateway', {
    pushToAdminSubscribers: () => {},
    pushToGlobalSubscribers: () => {},
    sendToAgent: async () => true,
    requestFromAgent: async () => ({ success: true }),
    relayBackupStream: async () => {},
  } as unknown as WebSocketGateway);
  return app;
}

function createPluginRoleBridge() {
  const logger: Record<string, unknown> = {
    child: () => logger,
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  };
  return createPluginContext(
    {
      name: 'f2-plugin-role-bridge',
      version: '1.0.0',
      displayName: 'F2 Role Bridge',
      description: '',
      author: '',
      catalystVersion: '>=1.0.0',
      permissions: ['roles.assign'],
    },
    undefined,
    prisma,
    logger as never,
    {} as WebSocketGateway,
    [],
    [],
    new Map(),
    new Map(),
    new Map(),
    { emit: vi.fn(), on: vi.fn() } as never,
  );
}

interface AssignmentRow {
  id: string;
  nodeId: string | null;
  userId: string | null;
  roleId: string | null;
  roleName: string | null;
  assignmentId?: string;
  isWildcard?: boolean;
  source: string;
}

interface NodeListingRow {
  id: string;
  assignmentId?: string;
  isWildcard?: boolean;
}

async function injectAs(
  actorId: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  payload?: Record<string, unknown>,
) {
  const principal = await resolvePrincipal({ userId: actorId, bypassCache: true });
  const app = buildTestApp(principal, actorId);
  await app.register(nodeRoutes, { prefix: '/api/nodes' });
  await app.register(roleRoutes, { prefix: '/api/roles' });
  await app.register(rbacRoutes, { prefix: '/api/rbac' });
  await app.register(adminRoutes, { prefix: '/api/admin' });
  try {
    return await app.inject({
      method,
      url,
      ...(payload !== undefined ? { payload } : {}),
    });
  } finally {
    await app.close();
  }
}

/** Session principal for the actor plus an API-key id, to test adapter key ceilings. */
async function injectAsWithApiKey(
  actorId: string,
  apiKeyId: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  payload?: Record<string, unknown>,
) {
  const principal = await resolvePrincipal({ userId: actorId, bypassCache: true });
  const app = buildTestApp(principal, actorId, apiKeyId);
  await app.register(nodeRoutes, { prefix: '/api/nodes' });
  await app.register(roleRoutes, { prefix: '/api/roles' });
  await app.register(rbacRoutes, { prefix: '/api/rbac' });
  try {
    return await app.inject({
      method,
      url,
      ...(payload !== undefined ? { payload } : {}),
    });
  } finally {
    await app.close();
  }
}

async function createUser(label: string, roleId?: string): Promise<string> {
  const user = await prisma.user.create({
    data: {
      email: `node-adapter-${label}-${suffix}@example.com`,
      username: `nodead${label}${suffix}`.slice(0, 30),
      name: label,
      emailVerified: true,
      ...(roleId ? { roles: { connect: { id: roleId } } } : {}),
    },
  });
  userIds.push(user.id);
  return user.id;
}

async function createRole(
  label: string,
  legacyPermissions: string[],
  panelGrants: string[],
): Promise<{ id: string; name: string }> {
  const name = `node-adapter-${label}-${suffix}`;
  const role = await prisma.role.create({
    data: { name, permissions: legacyPermissions },
  });
  roleIds.push(role.id);
  if (panelGrants.length > 0) {
    await prisma.roleGrant.create({
      data: { roleId: role.id, scope: 'panel', permissions: panelGrants },
    });
  }
  return { id: role.id, name };
}

async function createNode(label: string): Promise<string> {
  const node = await prisma.node.create({
    data: {
      name: `node-adapter-${label}-${suffix}`,
      hostname: `node-adapter-${label}`,
      publicAddress: `10.94.0.${label === 'a' ? 1 : 2}`,
      secret: `node-adapter-${label}-${nanoid(12)}`,
      maxMemoryMb: 8192,
      maxCpuCores: 4,
      locationId,
    },
  });
  nodeIds.push(node.id);
  return node.id;
}

const futureIso = (hours = 24) => new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();

beforeAll(async () => {
  const existing = await prisma.systemSetting.findUnique({
    where: { id: MARKER_ID },
    select: { rbacGrantsVersion: true },
  });
  markerExisted = existing !== null;
  markerOriginal = existing?.rbacGrantsVersion ?? null;
  await setGrantsMode(true);

  const location = await prisma.location.create({
    data: { name: `node-adapter-loc-${suffix}` },
  });
  locationId = location.id;
  nodeAId = await createNode('a');
  nodeBId = await createNode('b');

  const adminRole = await createRole('admin', ['*'], ['*']);
  adminId = await createUser('admin', adminRole.id);

  plainUserId = await createUser('plain');
  wildcardUserId = await createUser('wild');
  legacyUserId = await createUser('legacy');

  const manageRole = await createRole(
    'manage',
    ['node.update', 'node.read', 'node.view_stats'],
    ['role.read'],
  );
  manageRoleId = manageRole.id;
  manageRoleName = manageRole.name;
  memberUserId = await createUser('member', manageRoleId);

  const wildcardRole = await createRole('wildrole', ['node.read'], []);
  wildcardRoleId = wildcardRole.id;

  // A protected (administrator-level) role for the hierarchy-guard test.
  const protectedRole = await prisma.role.create({
    data: {
      name: `node-adapter-protected-${suffix}`,
      permissions: [],
      administratorLevel: true,
    },
  });
  roleIds.push(protectedRole.id);
  protectedRoleId = protectedRole.id;
});

afterAll(async () => {
  await prisma.auditLog.deleteMany({
    where: {
      OR: [
        { userId: { in: userIds } },
        { resourceId: { in: [...userIds, ...roleIds, ...nodeIds, '*'] } },
      ],
    },
  }).catch(() => {});
  await prisma.pluginActionAudit.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
  await prisma.nodeAssignment.deleteMany({
    where: {
      OR: [
        { userId: { in: userIds } },
        { roleId: { in: roleIds } },
        { nodeId: { in: nodeIds } },
      ],
    },
  }).catch(() => {});
  await prisma.serverAccess.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
  await prisma.roleServerGrant.deleteMany({ where: { roleId: { in: roleIds } } }).catch(() => {});
  await prisma.roleNodeGrant.deleteMany({ where: { roleId: { in: roleIds } } }).catch(() => {});
  await prisma.roleGrant.deleteMany({ where: { roleId: { in: roleIds } } }).catch(() => {});
  await prisma.role.deleteMany({ where: { personalForUserId: { in: userIds } } }).catch(() => {});
  await prisma.role.deleteMany({ where: { id: { in: roleIds } } }).catch(() => {});
  await prisma.node.deleteMany({ where: { id: { in: nodeIds } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});

  if (markerExisted) {
    await prisma.systemSetting.update({
      where: { id: MARKER_ID },
      data: { rbacGrantsVersion: markerOriginal },
    }).catch(() => {});
  } else {
    await prisma.systemSetting.deleteMany({ where: { id: MARKER_ID } }).catch(() => {});
  }
  flushRbacResolver();
});

describe('legacy node-assignment adapter — grants mode (NodeAssignment storage)', () => {
  it('user assign stores pairing on a grantsMode NodeAssignment row and grants effective access', async () => {
    const expiresAt = futureIso();
    const res = await injectAs(adminId, 'POST', `/api/nodes/${nodeAId}/assign`, {
      targetType: 'user',
      targetId: plainUserId,
      expiresAt,
    });
    expect(res.statusCode).toBe(201);
    const assignmentId = res.json().data.id;
    expect(assignmentId).toBeTruthy();

    // The assignment is a NodeAssignment row with grantsMode: true.
    const row = await prisma.nodeAssignment.findUnique({ where: { id: assignmentId } });
    expect(row).toMatchObject({
      nodeId: nodeAId,
      userId: plainUserId,
      roleId: null,
      grantsMode: true,
    });
    expect(row?.nodePermissions.slice().sort()).toEqual(['node.read', 'node.view_stats']);
    expect(row?.serverPermissions).toEqual([]);
    expect(row?.expiresAt?.toISOString()).toBe(new Date(expiresAt).toISOString());

    // No RoleGrant rows are written by the adapter.
    const roleGrants = await prisma.roleGrant.count({
      where: { scope: { in: ['node', 'node_servers'] }, nodeId: nodeAId },
    });
    expect(roleGrants).toBe(0);

    // Effective access shows node.read + node.view_stats sourced from the assignment.
    const effective = await injectAs(plainUserId, 'GET', '/api/rbac/effective-access');
    expect(effective.statusCode).toBe(200);
    const effectiveBody = effective.json() as {
      data: {
        nodes: Array<{
          nodeId: string;
          permissions: Array<{ permission: string; allowed: boolean; sources: Array<{ kind: string }> }>;
        }>;
      };
    };
    const nodeRow = effectiveBody.data.nodes.find((row) => row.nodeId === nodeAId);
    expect(nodeRow).toBeTruthy();
    const readPerm = nodeRow!.permissions.find((p) => p.permission === 'node.read');
    expect(readPerm?.allowed).toBe(true);
    expect(readPerm?.sources.some((s) => s.kind === 'node-assignment')).toBe(true);
    const statsPerm = nodeRow!.permissions.find((p) => p.permission === 'node.view_stats');
    expect(statsPerm?.allowed).toBe(true);

    // Listing shows the assignment.
    const listed = await injectAs(adminId, 'GET', `/api/nodes/${nodeAId}/assignments`);
    expect(listed.statusCode).toBe(200);
    const listedBody = listed.json() as { data: AssignmentRow[] };
    const entry = listedBody.data.find((row) => row.id === assignmentId);
    expect(entry).toMatchObject({
      nodeId: nodeAId,
      userId: plainUserId,
      roleId: null,
      source: 'user',
    });

    // PATCH updates only this row's expiry.
    const newExpiry = futureIso(48);
    const patched = await injectAs(
      adminId,
      'PATCH',
      `/api/nodes/${nodeAId}/assignments/${assignmentId}`,
      { expiresAt: newExpiry },
    );
    expect(patched.statusCode).toBe(200);
    const rowAfterPatch = await prisma.nodeAssignment.findUnique({ where: { id: assignmentId } });
    expect(rowAfterPatch?.expiresAt?.toISOString()).toBe(new Date(newExpiry).toISOString());

    // Unassign deletes exactly this NodeAssignment row.
    const removed = await injectAs(adminId, 'DELETE', `/api/nodes/${nodeAId}/assignments/${assignmentId}`);
    expect(removed.statusCode).toBe(200);
    expect(await prisma.nodeAssignment.findUnique({ where: { id: assignmentId } })).toBeNull();

    const listedAfter = await injectAs(adminId, 'GET', `/api/nodes/${nodeAId}/assignments`);
    const listedAfterBody = listedAfter.json() as { data: AssignmentRow[] };
    expect(listedAfterBody.data.some((row) => row.id === assignmentId)).toBe(false);
  });

  it('role assign with node.update records node + node_servers pairing; members get access', async () => {
    const res = await injectAs(adminId, 'POST', `/api/nodes/${nodeAId}/assign`, {
      targetType: 'role',
      targetId: manageRoleId,
    });
    expect(res.statusCode).toBe(201);
    const assignmentId = res.json().data.id;

    const row = await prisma.nodeAssignment.findUnique({ where: { id: assignmentId } });
    expect(row).toMatchObject({ nodeId: nodeAId, roleId: manageRoleId, userId: null, grantsMode: true });
    expect(row?.nodePermissions.slice().sort()).toEqual([
      'node.agent_control',
      'node.create_servers',
      'node.read',
      'node.update',
      'node.view_stats',
    ]);
    expect(row?.serverPermissions.slice().sort()).toEqual([...SERVER_PERMISSIONS].sort());

    // No RoleGrant rows written for this assignment.
    expect(await prisma.roleGrant.count({
      where: { roleId: manageRoleId, scope: { in: ['node', 'node_servers'] }, nodeId: nodeAId },
    })).toBe(0);

    // A member of the role gets node + node_servers access via the resolver.
    const effective = await injectAs(memberUserId, 'GET', '/api/rbac/effective-access');
    expect(effective.statusCode).toBe(200);
    const effectiveBody = effective.json() as {
      data: {
        nodes: Array<{ nodeId: string; permissions: Array<{ permission: string; allowed: boolean }> }>;
        servers: Array<{ serverId: string; permissions: Array<{ permission: string; allowed: boolean }> }>;
      };
    };
    const nodeRow = effectiveBody.data.nodes.find((r) => r.nodeId === nodeAId);
    expect(nodeRow).toBeTruthy();
    const allowedNodePerms = nodeRow!.permissions.filter((p) => p.allowed).map((p) => p.permission);
    expect(allowedNodePerms).toContain('node.read');
    expect(allowedNodePerms).toContain('node.update');

    // Role nodes listing shows the assignment.
    const roleNodes = await injectAs(adminId, 'GET', `/api/roles/${manageRoleId}/nodes`);
    expect(roleNodes.statusCode).toBe(200);
    const roleNodesBody = roleNodes.json() as { hasWildcard: boolean; data: NodeListingRow[] };
    expect(roleNodesBody.hasWildcard).toBe(false);
    const roleNode = roleNodesBody.data.find((r) => r.id === nodeAId);
    expect(roleNode?.assignmentId).toBe(assignmentId);

    // A second assignment on node B stays independent.
    const resB = await injectAs(adminId, 'POST', `/api/nodes/${nodeBId}/assign`, {
      targetType: 'role',
      targetId: manageRoleId,
    });
    expect(resB.statusCode).toBe(201);
    const assignmentBId = resB.json().data.id;
    expect(await prisma.nodeAssignment.count({
      where: { roleId: manageRoleId, grantsMode: true, nodeId: { in: [nodeAId, nodeBId] } },
    })).toBe(2);

    // Unassign node A removes only A's row.
    const removed = await injectAs(adminId, 'DELETE', `/api/nodes/${nodeAId}/assignments/${assignmentId}`);
    expect(removed.statusCode).toBe(200);
    expect(await prisma.nodeAssignment.count({
      where: { roleId: manageRoleId, grantsMode: true, nodeId: nodeAId },
    })).toBe(0);
    expect(await prisma.nodeAssignment.count({
      where: { roleId: manageRoleId, grantsMode: true, nodeId: nodeBId },
    })).toBe(1);

    const removedB = await injectAs(adminId, 'DELETE', `/api/nodes/${nodeBId}/assignments/${assignmentBId}`);
    expect(removedB.statusCode).toBe(200);
  });

  it('wildcard assignments store null-nodeId grantsMode rows and unassign cleans them up', async () => {
    const expiresAt = futureIso();
    const userRes = await injectAs(adminId, 'POST', '/api/nodes/assign-wildcard', {
      targetType: 'user',
      targetId: wildcardUserId,
      expiresAt,
    });
    expect(userRes.statusCode).toBe(201);
    const userAssignmentId = userRes.json().data.id;

    const userRow = await prisma.nodeAssignment.findUnique({ where: { id: userAssignmentId } });
    expect(userRow).toMatchObject({
      nodeId: null,
      userId: wildcardUserId,
      grantsMode: true,
    });
    expect(userRow?.nodePermissions.slice().sort()).toEqual(['node.read', 'node.view_stats']);
    expect(userRow?.expiresAt?.toISOString()).toBe(new Date(expiresAt).toISOString());

    const userNodes = await injectAs(adminId, 'GET', `/api/roles/users/${wildcardUserId}/nodes`);
    expect(userNodes.statusCode).toBe(200);
    const userNodesBody = userNodes.json() as {
      hasWildcard: boolean;
      wildcardSource: string;
      data: NodeListingRow[];
    };
    expect(userNodesBody.hasWildcard).toBe(true);
    expect(userNodesBody.wildcardSource).toBe('user');
    expect(userNodesBody.data.some((node) => node.id === nodeAId)).toBe(true);

    const removedUser = await injectAs(adminId, 'DELETE', `/api/nodes/assign-wildcard/user/${wildcardUserId}`);
    expect(removedUser.statusCode).toBe(200);
    expect(await prisma.nodeAssignment.findUnique({ where: { id: userAssignmentId } })).toBeNull();

    // Role wildcard.
    const roleRes = await injectAs(adminId, 'POST', '/api/nodes/assign-wildcard', {
      targetType: 'role',
      targetId: wildcardRoleId,
    });
    expect(roleRes.statusCode).toBe(201);
    const roleAssignmentId = roleRes.json().data.id;
    const roleRow = await prisma.nodeAssignment.findUnique({ where: { id: roleAssignmentId } });
    expect(roleRow).toMatchObject({ nodeId: null, roleId: wildcardRoleId, grantsMode: true });
    expect(roleRow?.nodePermissions.slice().sort()).toEqual(['node.read', 'node.view_stats']);

    const roleNodes = await injectAs(adminId, 'GET', `/api/roles/${wildcardRoleId}/nodes`);
    expect(roleNodes.statusCode).toBe(200);
    const roleNodesBody = roleNodes.json() as {
      hasWildcard: boolean;
      wildcardAssignmentId: string;
      data: NodeListingRow[];
    };
    expect(roleNodesBody.hasWildcard).toBe(true);
    expect(roleNodesBody.wildcardAssignmentId).toBe(roleAssignmentId);

    const removedRole = await injectAs(adminId, 'DELETE', `/api/nodes/assign-wildcard/role/${wildcardRoleId}`);
    expect(removedRole.statusCode).toBe(200);
    expect(await prisma.nodeAssignment.findUnique({ where: { id: roleAssignmentId } })).toBeNull();
  });

  it('expired assignment grants nothing', async () => {
    const expiredUser = await createUser('expired');
    // Create an assignment that is already expired.
    const pastDate = new Date(Date.now() - 60_000);
    const row = await prisma.nodeAssignment.create({
      data: {
        nodeId: nodeAId,
        userId: expiredUser,
        assignedBy: adminId,
        expiresAt: pastDate,
        grantsMode: true,
        nodePermissions: ['node.read', 'node.view_stats'],
        serverPermissions: [],
      },
    });

    const effective = await injectAs(expiredUser, 'GET', '/api/rbac/effective-access');
    expect(effective.statusCode).toBe(200);
    const effectiveBody = effective.json() as {
      data: { nodes: Array<{ nodeId: string; permissions: Array<{ permission: string; allowed: boolean }> }> };
    };
    const allowedNodePermissions = effectiveBody.data.nodes
      .flatMap((node) => node.permissions)
      .filter((permission) => permission.allowed)
      .map((permission) => permission.permission);
    expect(allowedNodePermissions).toEqual([]);
    expect(effectiveBody.data.nodes.find((node) => node.nodeId === nodeAId)).toBeUndefined();

    const accessible = await getUserAccessibleNodes(prisma, expiredUser);
    expect(accessible.hasWildcard).toBe(false);
    expect(accessible.nodeIds).not.toContain(nodeAId);

    const listed = await injectAs(adminId, 'GET', `/api/nodes/${nodeAId}/assignments`);
    expect(listed.statusCode).toBe(200);
    const listedBody = listed.json() as { data: AssignmentRow[] };
    expect(listedBody.data.some((r) => r.id === row.id)).toBe(false);

    const userNodes = await injectAs(adminId, 'GET', `/api/roles/users/${expiredUser}/nodes`);
    expect(userNodes.statusCode).toBe(200);
    const userNodesBody = userNodes.json() as { data: NodeListingRow[]; hasWildcard: boolean };
    expect(userNodesBody.hasWildcard).toBe(false);
    expect(userNodesBody.data.some((node) => node.id === nodeAId)).toBe(false);

    // Cleanup.
    await prisma.nodeAssignment.delete({ where: { id: row.id } });
  });

  it('unassign removes exactly that assignment; a role-editor RoleGrant on the same role+node survives', async () => {
    // Role editor writes a RoleGrant directly on the manage role for node A.
    const editorGrant = await prisma.roleGrant.create({
      data: {
        roleId: manageRoleId,
        scope: 'node',
        nodeId: nodeAId,
        serverId: null,
        permissions: ['node.read', 'node.view_stats'],
      },
    });

    // Adapter writes a grantsMode NodeAssignment for the same role+node.
    const res = await injectAs(adminId, 'POST', `/api/nodes/${nodeAId}/assign`, {
      targetType: 'role',
      targetId: manageRoleId,
    });
    expect(res.statusCode).toBe(201);
    const assignmentId = res.json().data.id;

    // Both rows exist independently.
    expect(await prisma.roleGrant.findUnique({ where: { id: editorGrant.id } })).not.toBeNull();
    expect(await prisma.nodeAssignment.findUnique({ where: { id: assignmentId } })).not.toBeNull();

    // Listing shows only the grantsMode assignment, not the RoleGrant.
    const listed = await injectAs(adminId, 'GET', `/api/nodes/${nodeAId}/assignments`);
    const listedBody = listed.json() as { data: AssignmentRow[] };
    expect(listedBody.data.some((r) => r.id === assignmentId)).toBe(true);
    expect(listedBody.data.some((r) => r.id === editorGrant.id)).toBe(false);

    // Unassign deletes only the NodeAssignment row.
    const removed = await injectAs(adminId, 'DELETE', `/api/nodes/${nodeAId}/assignments/${assignmentId}`);
    expect(removed.statusCode).toBe(200);
    expect(await prisma.nodeAssignment.findUnique({ where: { id: assignmentId } })).toBeNull();
    // The role-editor RoleGrant survives untouched.
    const survivingGrant = await prisma.roleGrant.findUnique({ where: { id: editorGrant.id } });
    expect(survivingGrant).not.toBeNull();
    expect(survivingGrant?.permissions.slice().sort()).toEqual(['node.read', 'node.view_stats']);

    // Cleanup.
    await prisma.roleGrant.delete({ where: { id: editorGrant.id } });
  });

  it('DELETE/PATCH with a RoleGrant id returns 404', async () => {
    // Create a RoleGrant that looks like an assignment (node scope, node target).
    const roleGrant = await prisma.roleGrant.create({
      data: {
        roleId: manageRoleId,
        scope: 'node',
        nodeId: nodeAId,
        serverId: null,
        permissions: ['node.read'],
      },
    });

    const delRes = await injectAs(adminId, 'DELETE', `/api/nodes/${nodeAId}/assignments/${roleGrant.id}`);
    expect(delRes.statusCode).toBe(404);

    const patchRes = await injectAs(adminId, 'PATCH', `/api/nodes/${nodeAId}/assignments/${roleGrant.id}`, {
      expiresAt: futureIso(),
    });
    expect(patchRes.statusCode).toBe(404);

    // The RoleGrant is untouched.
    expect(await prisma.roleGrant.findUnique({ where: { id: roleGrant.id } })).not.toBeNull();

    // Cleanup.
    await prisma.roleGrant.delete({ where: { id: roleGrant.id } });
  });

  it('POST assign onto a protected role by a non-superuser is rejected', async () => {
    // Create a non-superuser editor with node.grant_access and node access.
    const editorRole = await createRole('editor', ['node.assign', 'node.read'], ['node.grant_access']);
    const editorId = await createUser('editor', editorRole.id);
    await prisma.roleGrant.create({
      data: {
        roleId: editorRole.id,
        scope: 'node',
        nodeId: nodeAId,
        permissions: ['node.read', 'node.grant_access'],
      },
    });

    const res = await injectAs(editorId, 'POST', `/api/nodes/${nodeAId}/assign`, {
      targetType: 'role',
      targetId: protectedRoleId,
    });
    expect(res.statusCode).toBe(403);

    // No assignment row was created.
    expect(await prisma.nodeAssignment.count({
      where: { roleId: protectedRoleId, grantsMode: true },
    })).toBe(0);
  });

  it('unassign after the role lost node.update still removes the node_servers access', async () => {
    // Assign the manage role (which has node.update) to node A.
    const res = await injectAs(adminId, 'POST', `/api/nodes/${nodeAId}/assign`, {
      targetType: 'role',
      targetId: manageRoleId,
    });
    expect(res.statusCode).toBe(201);
    const assignmentId = res.json().data.id;

    const rowBefore = await prisma.nodeAssignment.findUnique({ where: { id: assignmentId } });
    expect(rowBefore?.serverPermissions.length).toBeGreaterThan(0);

    // Now remove node.update from the role's legacy permissions.
    await prisma.role.update({
      where: { id: manageRoleId },
      data: { permissions: ['node.read', 'node.view_stats'] },
    });
    flushRbacResolver();

    // Unassign must still delete the row (with its recorded serverPermissions),
    // not recompute from the role's current (reduced) capabilities.
    const removed = await injectAs(adminId, 'DELETE', `/api/nodes/${nodeAId}/assignments/${assignmentId}`);
    expect(removed.statusCode).toBe(200);
    expect(await prisma.nodeAssignment.findUnique({ where: { id: assignmentId } })).toBeNull();

    // Restore the role's permissions for other tests.
    await prisma.role.update({
      where: { id: manageRoleId },
      data: { permissions: ['node.update', 'node.read', 'node.view_stats'] },
    });
    flushRbacResolver();
  });

  it('two holders with different expiries stay independent', async () => {
    const expiry1 = futureIso(24);
    const expiry2 = futureIso(48);

    const res1 = await injectAs(adminId, 'POST', `/api/nodes/${nodeAId}/assign`, {
      targetType: 'user',
      targetId: plainUserId,
      expiresAt: expiry1,
    });
    expect(res1.statusCode).toBe(201);
    const id1 = res1.json().data.id;

    const res2 = await injectAs(adminId, 'POST', `/api/nodes/${nodeAId}/assign`, {
      targetType: 'role',
      targetId: wildcardRoleId,
      expiresAt: expiry2,
    });
    expect(res2.statusCode).toBe(201);
    const id2 = res2.json().data.id;

    const row1 = await prisma.nodeAssignment.findUnique({ where: { id: id1 } });
    const row2 = await prisma.nodeAssignment.findUnique({ where: { id: id2 } });
    expect(row1?.expiresAt?.toISOString()).toBe(new Date(expiry1).toISOString());
    expect(row2?.expiresAt?.toISOString()).toBe(new Date(expiry2).toISOString());
    expect(row1?.userId).toBe(plainUserId);
    expect(row2?.roleId).toBe(wildcardRoleId);

    // PATCH one does not affect the other.
    const newExpiry = futureIso(72);
    await injectAs(adminId, 'PATCH', `/api/nodes/${nodeAId}/assignments/${id1}`, { expiresAt: newExpiry });
    const row1After = await prisma.nodeAssignment.findUnique({ where: { id: id1 } });
    const row2After = await prisma.nodeAssignment.findUnique({ where: { id: id2 } });
    expect(row1After?.expiresAt?.toISOString()).toBe(new Date(newExpiry).toISOString());
    expect(row2After?.expiresAt?.toISOString()).toBe(new Date(expiry2).toISOString());

    // Cleanup.
    await injectAs(adminId, 'DELETE', `/api/nodes/${nodeAId}/assignments/${id1}`);
    await injectAs(adminId, 'DELETE', `/api/nodes/${nodeAId}/assignments/${id2}`);
  });

  it('legacy mode (marker absent) still writes grantsMode: false rows', async () => {
    await setGrantsMode(false);
    try {
      const res = await injectAs(adminId, 'POST', `/api/nodes/${nodeAId}/assign`, {
        targetType: 'user',
        targetId: legacyUserId,
      });
      expect(res.statusCode).toBe(201);
      const assignmentId = res.json().data.id;

      const legacyRow = await prisma.nodeAssignment.findUnique({ where: { id: assignmentId } });
      expect(legacyRow).toMatchObject({
        nodeId: nodeAId,
        userId: legacyUserId,
        grantsMode: false,
      });
      expect(legacyRow?.nodePermissions).toEqual([]);
      expect(legacyRow?.serverPermissions).toEqual([]);

      const removed = await injectAs(adminId, 'DELETE', `/api/nodes/${nodeAId}/assignments/${assignmentId}`);
      expect(removed.statusCode).toBe(200);
      expect(await prisma.nodeAssignment.findUnique({ where: { id: assignmentId } })).toBeNull();
    } finally {
      await setGrantsMode(true);
    }
  });

  it('rejects assignment mutations the editor does not cover', async () => {
    // A node.grant_access-only editor on this node lacks the server permissions
    // needed to pair a manage role (node.update -> full node_servers grant).
    const limitedRole = await createRole(
      'limited',
      ['node.assign', 'node.read'],
      ['node.grant_access'],
    );
    const limitedUserId = await createUser('limited', limitedRole.id);
    await prisma.roleGrant.create({
      data: {
        roleId: limitedRole.id,
        scope: 'node',
        nodeId: nodeAId,
        permissions: ['node.read'],
      },
    });
    const res = await injectAs(limitedUserId, 'POST', `/api/nodes/${nodeAId}/assign`, {
      targetType: 'role',
      targetId: manageRoleId,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('PERMISSION_DENIED');
    expect(await prisma.nodeAssignment.count({
      where: { roleId: manageRoleId, grantsMode: true, nodeId: nodeAId },
    })).toBe(0);

    // Removal is also coverage-gated: the limited editor may not remove manage
    // pairing whose server permissions they do not hold.
    await prisma.roleGrant.create({
      data: {
        roleId: limitedRole.id,
        scope: 'node',
        nodeId: nodeBId,
        permissions: ['node.read'],
      },
    });
    const adminAssign = await injectAs(adminId, 'POST', `/api/nodes/${nodeBId}/assign`, {
      targetType: 'role',
      targetId: manageRoleId,
    });
    expect(adminAssign.statusCode).toBe(201);
    const assignmentBId = adminAssign.json().data.id;
    const deniedRemove = await injectAs(
      limitedUserId,
      'DELETE',
      `/api/nodes/${nodeBId}/assignments/${assignmentBId}`,
    );
    expect(deniedRemove.statusCode).toBe(403);
    expect(deniedRemove.json().code).toBe('PERMISSION_DENIED');
    expect(await prisma.nodeAssignment.count({
      where: { roleId: manageRoleId, grantsMode: true, nodeId: nodeBId },
    })).toBe(1);
    const adminRemove = await injectAs(
      adminId,
      'DELETE',
      `/api/nodes/${nodeBId}/assignments/${assignmentBId}`,
    );
    expect(adminRemove.statusCode).toBe(200);
  });

  it('expiring RoleGrants are excluded from recorded pairing but still apply through their own grant', async () => {
    const expRole = await createRole('expgrant', [], ['role.read']);
    const expGrant = await prisma.roleGrant.create({
      data: {
        roleId: expRole.id,
        scope: 'node',
        nodeId: nodeAId,
        permissions: ['node.update'],
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });
    const expMember = await createUser('expmember', expRole.id);

    const res = await injectAs(adminId, 'POST', `/api/nodes/${nodeAId}/assign`, {
      targetType: 'role',
      targetId: expRole.id,
    });
    expect(res.statusCode).toBe(201);
    const assignmentId = res.json().data.id;

    const row = await prisma.nodeAssignment.findUnique({ where: { id: assignmentId } });
    expect(row?.nodePermissions.slice().sort()).toEqual(['node.read', 'node.view_stats']);
    expect(row?.serverPermissions).toEqual([]);

    const allowedNodePermissions = async (): Promise<string[]> => {
      const effective = await injectAs(expMember, 'GET', '/api/rbac/effective-access');
      expect(effective.statusCode).toBe(200);
      const body = effective.json() as {
        data: { nodes: Array<{ nodeId: string; permissions: Array<{ permission: string; allowed: boolean }> }> };
      };
      return (body.data.nodes.find((node) => node.nodeId === nodeAId)?.permissions ?? [])
        .filter((permission) => permission.allowed)
        .map((permission) => permission.permission);
    };

    // While active, the time-bound RoleGrant still applies through itself.
    expect(await allowedNodePermissions()).toContain('node.update');

    await prisma.roleGrant.update({
      where: { id: expGrant.id },
      data: { expiresAt: new Date(Date.now() - 1_000) },
    });
    flushRbacResolver();
    const afterExpiry = await allowedNodePermissions();
    expect(afterExpiry).not.toContain('node.update');
    expect(afterExpiry).toContain('node.read');

    await injectAs(adminId, 'DELETE', `/api/nodes/${nodeAId}/assignments/${assignmentId}`);
  });

  it('narrowing a role narrows its existing role-target assignment', async () => {
    const narrowRole = await createRole('narrow', ['node.update', 'node.read', 'node.view_stats'], []);
    const narrowMember = await createUser('narrowmember', narrowRole.id);

    const res = await injectAs(adminId, 'POST', `/api/nodes/${nodeAId}/assign`, {
      targetType: 'role',
      targetId: narrowRole.id,
    });
    expect(res.statusCode).toBe(201);
    const assignmentId = res.json().data.id;

    const before = await resolvePrincipal({ userId: narrowMember, bypassCache: true });
    expect(before.user.node.get(nodeAId)?.has('node.update')).toBe(true);
    expect(before.user.serversOnNode.get(nodeAId)?.has('server.read')).toBe(true);

    await prisma.role.update({
      where: { id: narrowRole.id },
      data: { permissions: ['node.read'] },
    });
    flushRbacResolver();

    const after = await resolvePrincipal({ userId: narrowMember, bypassCache: true });
    expect(after.user.node.get(nodeAId)?.has('node.read')).toBe(true);
    expect(after.user.node.get(nodeAId)?.has('node.update') ?? false).toBe(false);
    expect(after.user.serversOnNode.get(nodeAId)?.has('server.read') ?? false).toBe(false);

    await injectAs(adminId, 'DELETE', `/api/nodes/${nodeAId}/assignments/${assignmentId}`);
  });

  it('narrowing a role narrows a user-target assignment through all the user roles', async () => {
    const userRole = await createRole('narrowuser', ['node.update', 'node.read'], []);
    const narrowUser = await createUser('narrowuser', userRole.id);

    const res = await injectAs(adminId, 'POST', `/api/nodes/${nodeAId}/assign`, {
      targetType: 'user',
      targetId: narrowUser,
    });
    expect(res.statusCode).toBe(201);
    const assignmentId = res.json().data.id;

    const before = await resolvePrincipal({ userId: narrowUser, bypassCache: true });
    expect(before.user.node.get(nodeAId)?.has('node.update')).toBe(true);
    expect(before.user.serversOnNode.get(nodeAId)?.has('server.read')).toBe(true);

    await prisma.role.update({
      where: { id: userRole.id },
      data: { permissions: ['node.read'] },
    });
    flushRbacResolver();

    const after = await resolvePrincipal({ userId: narrowUser, bypassCache: true });
    expect(after.user.node.get(nodeAId)?.has('node.read')).toBe(true);
    expect(after.user.node.get(nodeAId)?.has('node.update') ?? false).toBe(false);
    expect(after.user.serversOnNode.get(nodeAId)?.has('server.read') ?? false).toBe(false);

    await injectAs(adminId, 'DELETE', `/api/nodes/${nodeAId}/assignments/${assignmentId}`);
  });

  it('rejects assignment writes when the scoped API key lacks node coverage', async () => {
    const key = await prisma.apikey.create({
      data: {
        key: `adapter-key-${nanoid(16)}`,
        userId: adminId,
        permissions: [],
        allPermissions: false,
        grants: [
          {
            scope: 'panel',
            nodeId: null,
            serverId: null,
            permissions: ['node.grant_access', 'user.set_roles'],
            expiresAt: null,
          },
        ] as unknown as Prisma.InputJsonValue,
      },
    });
    const targetUserId = await createUser('keytarget');
    try {
      const rejectedAssign = await injectAsWithApiKey(
        adminId,
        key.id,
        'POST',
        `/api/nodes/${nodeAId}/assign`,
        { targetType: 'user', targetId: targetUserId },
      );
      expect(rejectedAssign.statusCode).toBe(403);
      expect(rejectedAssign.json().code).toBe('PERMISSION_DENIED');
      expect(await prisma.nodeAssignment.count({
        where: { userId: targetUserId, nodeId: nodeAId },
      })).toBe(0);

      const adminAssign = await injectAs(adminId, 'POST', `/api/nodes/${nodeAId}/assign`, {
        targetType: 'user',
        targetId: targetUserId,
      });
      expect(adminAssign.statusCode).toBe(201);
      const assignmentId = adminAssign.json().data.id;

      const rejectedDelete = await injectAsWithApiKey(
        adminId,
        key.id,
        'DELETE',
        `/api/nodes/${nodeAId}/assignments/${assignmentId}`,
      );
      expect(rejectedDelete.statusCode).toBe(403);
      expect(await prisma.nodeAssignment.findUnique({ where: { id: assignmentId } })).not.toBeNull();

      await injectAs(adminId, 'DELETE', `/api/nodes/${nodeAId}/assignments/${assignmentId}`);
    } finally {
      await prisma.apikey.delete({ where: { id: key.id } }).catch(() => {});
    }
  });

  it('pre-switch grantsMode:false rows are reused in place and deletable in grants mode', async () => {
    const preUser = await createUser('preswitch');
    const legacyRow = await prisma.nodeAssignment.create({
      data: {
        nodeId: nodeAId,
        userId: preUser,
        assignedBy: adminId,
        grantsMode: false,
      },
    });

    const res = await injectAs(adminId, 'POST', `/api/nodes/${nodeAId}/assign`, {
      targetType: 'user',
      targetId: preUser,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.id).toBe(legacyRow.id);
    const updated = await prisma.nodeAssignment.findUnique({ where: { id: legacyRow.id } });
    expect(updated?.grantsMode).toBe(true);
    expect(updated?.nodePermissions.slice().sort()).toEqual(['node.read', 'node.view_stats']);
    expect(await prisma.nodeAssignment.count({
      where: { userId: preUser, nodeId: nodeAId },
    })).toBe(1);

    const removed = await injectAs(adminId, 'DELETE', `/api/nodes/${nodeAId}/assignments/${legacyRow.id}`);
    expect(removed.statusCode).toBe(200);
    expect(await prisma.nodeAssignment.findUnique({ where: { id: legacyRow.id } })).toBeNull();

    // Pre-switch wildcard row reused in place on wildcard assign.
    const preWildAssign = await createUser('prewildassign');
    const legacyWildAssign = await prisma.nodeAssignment.create({
      data: {
        nodeId: null,
        userId: preWildAssign,
        assignedBy: adminId,
        grantsMode: false,
      },
    });
    const wildRes = await injectAs(adminId, 'POST', '/api/nodes/assign-wildcard', {
      targetType: 'user',
      targetId: preWildAssign,
    });
    expect(wildRes.statusCode).toBe(201);
    expect(wildRes.json().data.id).toBe(legacyWildAssign.id);
    const wildUpdated = await prisma.nodeAssignment.findUnique({ where: { id: legacyWildAssign.id } });
    expect(wildUpdated?.grantsMode).toBe(true);
    await injectAs(adminId, 'DELETE', `/api/nodes/assign-wildcard/user/${preWildAssign}`);

    // Grants-mode DELETE removes a legacy-only specific row.
    const preDelUser = await createUser('predel');
    const legacyDel = await prisma.nodeAssignment.create({
      data: {
        nodeId: nodeAId,
        userId: preDelUser,
        assignedBy: adminId,
        grantsMode: false,
      },
    });
    const legacyDelRes = await injectAs(adminId, 'DELETE', `/api/nodes/${nodeAId}/assignments/${legacyDel.id}`);
    expect(legacyDelRes.statusCode).toBe(200);
    expect(await prisma.nodeAssignment.findUnique({ where: { id: legacyDel.id } })).toBeNull();

    // Grants-mode DELETE removes a legacy-only wildcard row by holder.
    const preWild = await createUser('prewild');
    const legacyWild = await prisma.nodeAssignment.create({
      data: {
        nodeId: null,
        userId: preWild,
        assignedBy: adminId,
        grantsMode: false,
      },
    });
    const legacyWildRes = await injectAs(adminId, 'DELETE', `/api/nodes/assign-wildcard/user/${preWild}`);
    expect(legacyWildRes.statusCode).toBe(200);
    expect(await prisma.nodeAssignment.findUnique({ where: { id: legacyWild.id } })).toBeNull();
  });

  it('coverage before uses the existing recorded pairing, not holder RoleGrants', async () => {
    const covRole = await createRole('covrole', ['node.update', 'node.read', 'node.view_stats'], []);
    const seed = await injectAs(adminId, 'POST', `/api/nodes/${nodeAId}/assign`, {
      targetType: 'role',
      targetId: covRole.id,
    });
    expect(seed.statusCode).toBe(201);
    const assignmentId = seed.json().data.id;

    await prisma.role.update({
      where: { id: covRole.id },
      data: { permissions: ['node.read', 'node.view_stats'] },
    });
    flushRbacResolver();

    const editorRole = await createRole('coveditor', [], ['node.grant_access']);
    const editorId = await createUser('coveditor', editorRole.id);
    await prisma.roleGrant.create({
      data: {
        roleId: editorRole.id,
        scope: 'node',
        nodeId: nodeAId,
        permissions: ['node.read', 'node.view_stats'],
      },
    });

    await expect(assignNodeGrant(prisma, {
      nodeId: nodeAId,
      targetType: 'role',
      targetId: covRole.id,
      assignedBy: editorId,
    })).rejects.toMatchObject({ statusCode: 403, code: 'PERMISSION_DENIED' });
    const row = await prisma.nodeAssignment.findUnique({ where: { id: assignmentId } });
    expect(row?.nodePermissions).toContain('node.update');

    await injectAs(adminId, 'DELETE', `/api/nodes/${nodeAId}/assignments/${assignmentId}`);
  });

  it('specific and wildcard assignments replace each other for the same holder', async () => {
    const scopeUser = await createUser('scope');
    const specificA = await injectAs(adminId, 'POST', `/api/nodes/${nodeAId}/assign`, {
      targetType: 'user',
      targetId: scopeUser,
    });
    expect(specificA.statusCode).toBe(201);
    const specificAId = specificA.json().data.id;

    const wildcard = await injectAs(adminId, 'POST', '/api/nodes/assign-wildcard', {
      targetType: 'user',
      targetId: scopeUser,
    });
    expect(wildcard.statusCode).toBe(201);
    const wildcardId = wildcard.json().data.id;
    expect(await prisma.nodeAssignment.findUnique({ where: { id: specificAId } })).toBeNull();
    expect(await prisma.nodeAssignment.findUnique({ where: { id: wildcardId } })).toMatchObject({
      nodeId: null,
      grantsMode: true,
    });

    const specificB = await injectAs(adminId, 'POST', `/api/nodes/${nodeBId}/assign`, {
      targetType: 'user',
      targetId: scopeUser,
    });
    expect(specificB.statusCode).toBe(201);
    const specificBId = specificB.json().data.id;
    expect(await prisma.nodeAssignment.findUnique({ where: { id: wildcardId } })).toBeNull();
    expect(await prisma.nodeAssignment.findUnique({ where: { id: specificBId } })).not.toBeNull();
    expect(await prisma.nodeAssignment.count({
      where: { userId: scopeUser, grantsMode: true },
    })).toBe(1);

    await injectAs(adminId, 'DELETE', `/api/nodes/${nodeBId}/assignments/${specificBId}`);
  });

  it('coverage includes pairings of rows removed by wildcard/specific replacement', async () => {
    const repRole = await createRole('reprole', ['node.update', 'node.read', 'node.view_stats'], []);
    const wildcard = await injectAs(adminId, 'POST', '/api/nodes/assign-wildcard', {
      targetType: 'role',
      targetId: repRole.id,
    });
    expect(wildcard.statusCode).toBe(201);

    await prisma.role.update({
      where: { id: repRole.id },
      data: { permissions: ['node.read', 'node.view_stats'] },
    });
    flushRbacResolver();

    const editorRole = await createRole('repeditor', [], ['node.grant_access']);
    const editorId = await createUser('repeditor', editorRole.id);
    await prisma.roleGrant.create({
      data: {
        roleId: editorRole.id,
        scope: 'node',
        nodeId: nodeAId,
        permissions: ['node.read', 'node.view_stats'],
      },
    });
    const denied = await injectAs(editorId, 'POST', `/api/nodes/${nodeAId}/assign`, {
      targetType: 'role',
      targetId: repRole.id,
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().code).toBe('PERMISSION_DENIED');

    const cleanup = await injectAs(adminId, 'DELETE', `/api/nodes/assign-wildcard/role/${repRole.id}`);
    expect(cleanup.statusCode).toBe(200);
  });

  it('legacy-mode assignment writes immediately invalidate the resolver cache', async () => {
    await setGrantsMode(false);
    try {
      const legacyRevokeUser = await createUser('legacyrevoke');
      const before = await resolvePrincipal({ userId: legacyRevokeUser });
      expect(before.user.node.get(nodeAId)?.has('node.read') ?? false).toBe(false);

      const assigned = await injectAs(adminId, 'POST', `/api/nodes/${nodeAId}/assign`, {
        targetType: 'user',
        targetId: legacyRevokeUser,
      });
      expect(assigned.statusCode).toBe(201);
      const assignmentId = assigned.json().data.id;
      const granted = await resolvePrincipal({ userId: legacyRevokeUser });
      expect(granted.user.node.get(nodeAId)?.has('node.read')).toBe(true);

      const removed = await injectAs(adminId, 'DELETE', `/api/nodes/${nodeAId}/assignments/${assignmentId}`);
      expect(removed.statusCode).toBe(200);
      const revoked = await resolvePrincipal({ userId: legacyRevokeUser });
      expect(revoked.user.node.get(nodeAId)?.has('node.read') ?? false).toBe(false);
    } finally {
      await setGrantsMode(true);
    }
  });

  it('every assignment write publishes a server-access invalidation', async () => {
    const events: Array<{ flushAll?: boolean }> = [];
    const off = onCacheInvalidate('server-access', (payload) => events.push(payload));
    const gwUser = await createUser('gwcache');
    try {
      const assigned = await injectAs(adminId, 'POST', `/api/nodes/${nodeAId}/assign`, {
        targetType: 'user',
        targetId: gwUser,
      });
      expect(assigned.statusCode).toBe(201);
      const assignmentId = assigned.json().data.id;
      expect(events.some((payload) => payload.flushAll === true)).toBe(true);

      events.length = 0;
      const removed = await injectAs(adminId, 'DELETE', `/api/nodes/${nodeAId}/assignments/${assignmentId}`);
      expect(removed.statusCode).toBe(200);
      expect(events.length).toBeGreaterThan(0);

      await setGrantsMode(false);
      try {
        events.length = 0;
        const legacyAssigned = await injectAs(adminId, 'POST', `/api/nodes/${nodeAId}/assign`, {
          targetType: 'user',
          targetId: gwUser,
        });
        expect(legacyAssigned.statusCode).toBe(201);
        const legacyId = legacyAssigned.json().data.id;
        expect(events.length).toBeGreaterThan(0);

        events.length = 0;
        const legacyRemoved = await injectAs(
          adminId,
          'DELETE',
          `/api/nodes/${nodeAId}/assignments/${legacyId}`,
        );
        expect(legacyRemoved.statusCode).toBe(200);
        expect(events.length).toBeGreaterThan(0);
      } finally {
        await setGrantsMode(true);
      }
    } finally {
      off();
    }
  });

  it('role editor PUT strips node-family legacy permissions so they stop feeding pairing', async () => {
    const stripRole = await createRole(
      'striprole',
      ['node.read', 'node.update', 'node.server_manage', 'server.read', 'role.read'],
      [],
    );
    const put = await injectAs(adminId, 'PUT', `/api/rbac/roles/${stripRole.id}`, {
      grants: [{ scope: 'panel', permissions: ['role.read'] }],
    });
    expect(put.statusCode).toBe(200);
    const stored = await prisma.role.findUnique({
      where: { id: stripRole.id },
      select: { permissions: true },
    });
    // The editor derives the column from the grants it writes (spec §6.1):
    // 'server.read' lived only in the stale column, not in any grant, so it is
    // gone; node-family values are stripped either way and stop feeding pairing.
    expect(stored?.permissions).toEqual(['role.read']);

    const assigned = await injectAs(adminId, 'POST', `/api/nodes/${nodeAId}/assign`, {
      targetType: 'role',
      targetId: stripRole.id,
    });
    expect(assigned.statusCode).toBe(201);
    const assignmentId = assigned.json().data.id;
    const row = await prisma.nodeAssignment.findUnique({ where: { id: assignmentId } });
    expect(row?.nodePermissions.slice().sort()).toEqual(['node.read', 'node.view_stats']);
    expect(row?.serverPermissions).toEqual([]);

    await injectAs(adminId, 'DELETE', `/api/nodes/${nodeAId}/assignments/${assignmentId}`);
  });

  it('assign-wildcard validates targetType and targetId before the hierarchy guard', async () => {
    const missingId = await injectAs(adminId, 'POST', '/api/nodes/assign-wildcard', {
      targetType: 'role',
    });
    expect(missingId.statusCode).toBe(400);
    const badType = await injectAs(adminId, 'POST', '/api/nodes/assign-wildcard', {
      targetType: 'bogus',
      targetId: 'x',
    });
    expect(badType.statusCode).toBe(400);
  });

  it('an expired grants-mode row does not 409 on re-assign and is reused in place', async () => {
    const reuseUser = await createUser('reuse');
    const stale = await prisma.nodeAssignment.create({
      data: {
        nodeId: nodeAId,
        userId: reuseUser,
        assignedBy: adminId,
        expiresAt: new Date(Date.now() - 60_000),
        grantsMode: true,
        nodePermissions: ['node.read', 'node.update'],
        serverPermissions: ['server.read'],
      },
    });

    const newExpiry = futureIso(36);
    const res = await injectAs(adminId, 'POST', `/api/nodes/${nodeAId}/assign`, {
      targetType: 'user',
      targetId: reuseUser,
      expiresAt: newExpiry,
    });
    expect(res.statusCode).toBe(201);
    // The expired row is reused in place, not duplicated.
    expect(res.json().data.id).toBe(stale.id);
    const row = await prisma.nodeAssignment.findUnique({ where: { id: stale.id } });
    expect(row?.expiresAt?.toISOString()).toBe(new Date(newExpiry).toISOString());
    expect(row?.nodePermissions.slice().sort()).toEqual(['node.read', 'node.view_stats']);
    expect(row?.serverPermissions).toEqual([]);
    expect(await prisma.nodeAssignment.count({
      where: { userId: reuseUser, nodeId: nodeAId },
    })).toBe(1);

    // The reused row grants access again immediately.
    const principal = await resolvePrincipal({ userId: reuseUser, bypassCache: true });
    expect(principal.user.node.get(nodeAId)?.has('node.read')).toBe(true);

    const removed = await injectAs(adminId, 'DELETE', `/api/nodes/${nodeAId}/assignments/${stale.id}`);
    expect(removed.statusCode).toBe(200);
  });

  it('an editor covering only the current pairing can delete an expired row whose stale recorded pairing they do not hold', async () => {
    // The target role's current capabilities pair only node.read + node.view_stats.
    const staleRole = await createRole('stalerole', ['node.read'], []);
    // The expired row records a stale, wider pairing (node.update + all server
    // permissions) that the editor below does not hold.
    const expiredRow = await prisma.nodeAssignment.create({
      data: {
        nodeId: nodeAId,
        roleId: staleRole.id,
        assignedBy: adminId,
        expiresAt: new Date(Date.now() - 60_000),
        grantsMode: true,
        nodePermissions: ['node.read', 'node.update', 'node.view_stats'],
        serverPermissions: [...SERVER_PERMISSIONS],
      },
    });

    // Editor: node.grant_access plus only the current pairing on node A.
    const editorRole = await createRole('deleditor', [], ['node.grant_access']);
    const editorId = await createUser('deleditor', editorRole.id);
    await prisma.roleGrant.create({
      data: {
        roleId: editorRole.id,
        scope: 'node',
        nodeId: nodeAId,
        permissions: ['node.read', 'node.view_stats'],
      },
    });

    // An expired row grants nothing, so its stale recorded pairing must not
    // gate its own deletion.
    const res = await injectAs(editorId, 'DELETE', `/api/nodes/${nodeAId}/assignments/${expiredRow.id}`);
    expect(res.statusCode).toBe(200);
    expect(await prisma.nodeAssignment.findUnique({ where: { id: expiredRow.id } })).toBeNull();
  });

  it('a wildcard assign is not blocked by the same holder\'s expired specific rows', async () => {
    const targetRole = await createRole('wildtarget', ['node.read'], []);
    // Expired specific rows with a stale pairing (node.update) the editor
    // does not hold.
    const expiredA = await prisma.nodeAssignment.create({
      data: {
        nodeId: nodeAId,
        roleId: targetRole.id,
        assignedBy: adminId,
        expiresAt: new Date(Date.now() - 60_000),
        grantsMode: true,
        nodePermissions: ['node.read', 'node.update'],
        serverPermissions: ['server.read'],
      },
    });
    const expiredB = await prisma.nodeAssignment.create({
      data: {
        nodeId: nodeBId,
        roleId: targetRole.id,
        assignedBy: adminId,
        expiresAt: new Date(Date.now() - 60_000),
        grantsMode: true,
        nodePermissions: ['node.read', 'node.update'],
        serverPermissions: ['server.read'],
      },
    });

    // Editor: write-admin + node.grant_access, with wildcard node coverage of
    // exactly the current pairing (node.read + node.view_stats).
    const editorRole = await createRole('wildeditor', [], ['node.grant_access', 'admin.write']);
    const editorId = await createUser('wildeditor', editorRole.id);
    await prisma.roleGrant.create({
      data: {
        roleId: editorRole.id,
        scope: 'node',
        nodeId: null,
        permissions: ['node.read', 'node.view_stats'],
      },
    });

    const res = await injectAs(editorId, 'POST', '/api/nodes/assign-wildcard', {
      targetType: 'role',
      targetId: targetRole.id,
    });
    expect(res.statusCode).toBe(201);
    const wildcardId = res.json().data.id;
    const wildcardRow = await prisma.nodeAssignment.findUnique({ where: { id: wildcardId } });
    expect(wildcardRow).toMatchObject({ nodeId: null, roleId: targetRole.id, grantsMode: true });

    // The replacement removed the expired specific rows without requiring
    // coverage of their stale recorded pairing.
    expect(await prisma.nodeAssignment.findUnique({ where: { id: expiredA.id } })).toBeNull();
    expect(await prisma.nodeAssignment.findUnique({ where: { id: expiredB.id } })).toBeNull();

    const cleanup = await injectAs(adminId, 'DELETE', `/api/nodes/assign-wildcard/role/${targetRole.id}`);
    expect(cleanup.statusCode).toBe(200);
  });

  it('PATCH re-activating an expired row is coverage-checked against its recorded pairing', async () => {
    const targetRole = await createRole('patchtarget', ['node.read'], []);
    const pastExpiry = new Date(Date.now() - 60_000);
    const expiredRow = await prisma.nodeAssignment.create({
      data: {
        nodeId: nodeAId,
        roleId: targetRole.id,
        assignedBy: adminId,
        expiresAt: pastExpiry,
        grantsMode: true,
        nodePermissions: ['node.read', 'node.update', 'node.view_stats'],
        serverPermissions: [...SERVER_PERMISSIONS],
      },
    });

    // Editor covers only the current pairing, not the stale recorded one.
    const editorRole = await createRole('patcheditor', [], ['node.grant_access']);
    const editorId = await createUser('patcheditor', editorRole.id);
    await prisma.roleGrant.create({
      data: {
        roleId: editorRole.id,
        scope: 'node',
        nodeId: nodeAId,
        permissions: ['node.read', 'node.view_stats'],
      },
    });

    // Re-activating the row would grant the recorded pairing again, so the
    // editor must cover it — they do not (no node.update / server permissions).
    const denied = await injectAs(
      editorId,
      'PATCH',
      `/api/nodes/${nodeAId}/assignments/${expiredRow.id}`,
      { expiresAt: futureIso() },
    );
    expect(denied.statusCode).toBe(403);
    expect(denied.json().code).toBe('PERMISSION_DENIED');
    const unchanged = await prisma.nodeAssignment.findUnique({ where: { id: expiredRow.id } });
    expect(unchanged?.expiresAt?.toISOString()).toBe(pastExpiry.toISOString());

    // An editor who covers the recorded pairing can re-activate it.
    const newExpiry = futureIso(48);
    const allowed = await injectAs(
      adminId,
      'PATCH',
      `/api/nodes/${nodeAId}/assignments/${expiredRow.id}`,
      { expiresAt: newExpiry },
    );
    expect(allowed.statusCode).toBe(200);
    const reactivated = await prisma.nodeAssignment.findUnique({ where: { id: expiredRow.id } });
    expect(reactivated?.expiresAt?.toISOString()).toBe(new Date(newExpiry).toISOString());

    const removed = await injectAs(adminId, 'DELETE', `/api/nodes/${nodeAId}/assignments/${expiredRow.id}`);
    expect(removed.statusCode).toBe(200);
  });

  it('the adapter enforces the API-key ceiling directly on assign and remove', async () => {
    // The key ceiling holds the panel gates but no node coverage, while the
    // user alone (admin, '*') would pass every check.
    const key = await prisma.apikey.create({
      data: {
        key: `adapter-direct-${nanoid(16)}`,
        userId: adminId,
        permissions: [],
        allPermissions: false,
        grants: [
          {
            scope: 'panel',
            nodeId: null,
            serverId: null,
            permissions: ['node.grant_access', 'user.set_roles'],
            expiresAt: null,
          },
        ] as unknown as Prisma.InputJsonValue,
      },
    });
    const targetUserId = await createUser('keydirect');
    try {
      // Direct assignNodeGrant call: no route-level denial can mask the
      // adapter's own ceiling check.
      const assignError = await assignNodeGrant(prisma, {
        nodeId: nodeAId,
        targetType: 'user',
        targetId: targetUserId,
        assignedBy: adminId,
        apiKeyId: key.id,
      }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(assignError).toMatchObject({ statusCode: 403, code: 'PERMISSION_DENIED' });
      expect((assignError as Error).message).toMatch(/API key does not cover this node|Cannot add, remove, or narrow/);
      expect(await prisma.nodeAssignment.count({
        where: { userId: targetUserId, nodeId: nodeAId },
      })).toBe(0);

      // Seed a row as the user alone (no key), then a direct remove with the
      // key must be rejected by the same ceiling.
      const seeded = await assignNodeGrant(prisma, {
        nodeId: nodeAId,
        targetType: 'user',
        targetId: targetUserId,
        assignedBy: adminId,
      });
      const removeError = await removeGrantAssignment(prisma, seeded.id, adminId, key.id).then(
        () => null,
        (error: unknown) => error,
      );
      expect(removeError).toMatchObject({ statusCode: 403, code: 'PERMISSION_DENIED' });
      expect((removeError as Error).message).toMatch(/API key does not cover this node|Cannot add, remove, or narrow/);
      expect(await prisma.nodeAssignment.findUnique({ where: { id: seeded.id } })).not.toBeNull();

      // An expired row has an empty permission diff; the key ceiling must
      // still reject deleting it.
      await prisma.nodeAssignment.update({
        where: { id: seeded.id },
        data: { expiresAt: new Date(Date.now() - 60_000) },
      });
      const expiredRemoveError = await removeGrantAssignment(prisma, seeded.id, adminId, key.id).then(
        () => null,
        (error: unknown) => error,
      );
      expect(expiredRemoveError).toMatchObject({ statusCode: 403, code: "PERMISSION_DENIED" });
      expect(await prisma.nodeAssignment.findUnique({ where: { id: seeded.id } })).not.toBeNull();

      const cleaned = await removeGrantAssignment(prisma, seeded.id, adminId);
      expect(cleaned).not.toBeNull();
      expect(await prisma.nodeAssignment.findUnique({ where: { id: seeded.id } })).toBeNull();
    } finally {
      await prisma.apikey.delete({ where: { id: key.id } }).catch(() => {});
    }
  });
});

/**
 * Legacy role endpoints as grants-mode adapters (design spec §6.2, §7.1).
 *
 * POST /roles, PUT /roles/:id, POST/DELETE /roles/:id/permissions and PUT
 * /roles/:id `scope` translate their legacy stores into RoleGrant rows:
 *  - legacy permission sets expand into panel / node_servers / server grants,
 *    leaving node-family values in Role.permissions for step-8 pairing and
 *    never granting them globally;
 *  - a scope payload replaces node_servers + server grants only;
 *  - a permission-set payload replaces only the grants its legacy store owns,
 *    leaving panel/node grants untouched on a scope-only write and scope grants
 *    untouched on a panel-only write;
 *  - the new editor's gates apply (protected role, coverage, API-key ceiling);
 *  - legacy mode (marker absent) keeps writing the legacy tables only.
 */
describe('legacy role endpoints as grants-mode adapters', () => {
  let scopeTemplateId = '';
  const scopeServerIds: string[] = [];
  let serverAId = '';
  let serverBId = '';

  async function createGrantRole(
    label: string,
    legacyPermissions: string[],
    grants: Array<{
      scope: 'panel' | 'node' | 'node_servers' | 'server';
      nodeId?: string | null;
      serverId?: string | null;
      permissions: string[];
      expiresAt?: Date | null;
    }> = [],
    extra: { administratorLevel?: boolean } = {},
  ): Promise<string> {
    const role = await prisma.role.create({
      data: {
        name: `legacy-role-grants-${label}-${suffix}`,
        permissions: legacyPermissions,
        ...(extra.administratorLevel ? { administratorLevel: true } : {}),
      },
    });
    roleIds.push(role.id);
    for (const grant of grants) {
      await prisma.roleGrant.create({
        data: {
          roleId: role.id,
          scope: grant.scope,
          nodeId: grant.nodeId ?? null,
          serverId: grant.serverId ?? null,
          permissions: grant.permissions,
          expiresAt: grant.expiresAt ?? null,
        },
      });
    }
    return role.id;
  }

  let editorId = '';

  beforeAll(async () => {
    const template = await prisma.serverTemplate.create({
      data: {
        name: `legacy-role-grants-tpl-${suffix}`,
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
    scopeTemplateId = template.id;

    const createScopeServer = async (label: string, nodeId: string, port: number) => {
      const server = await prisma.server.create({
        data: {
          uuid: `lrg-${label}-${nanoid(12)}`,
          name: `legacy-role-grants-srv-${label}-${suffix}`,
          templateId: scopeTemplateId,
          nodeId,
          locationId,
          ownerId: adminId,
          allocatedMemoryMb: 512,
          allocatedCpuCores: 1,
          primaryPort: port,
          status: 'stopped',
        },
      });
      scopeServerIds.push(server.id);
      return server.id;
    };
    serverAId = await createScopeServer('a', nodeAId, 25601);
    serverBId = await createScopeServer('b', nodeBId, 25602);

    const editorRoleId = await createGrantRole('editor', ['role.update', 'role.read'], [
      { scope: 'panel', permissions: ['role.update', 'role.read'] },
    ]);
    editorId = await createUser('lrgeditor', editorRoleId);
  });

  afterAll(async () => {
    await prisma.server.deleteMany({ where: { id: { in: scopeServerIds } } }).catch(() => {});
    if (scopeTemplateId) {
      await prisma.serverTemplate.delete({ where: { id: scopeTemplateId } }).catch(() => {});
    }
  });

  it('PUT /roles/:id scope replaces server and node_servers grants and changes member access', async () => {
    const role = await createGrantRole('scope', [], [
      { scope: 'panel', permissions: ['role.read'] },
    ]);
    const scopeMemberId = await createUser('scopemember', role);

    const serverRes = await injectAs(adminId, 'PUT', `/api/roles/${role}`, {
      scope: { mode: 'servers', serverIds: [serverAId], permissions: ['server.start'] },
    });
    expect(serverRes.statusCode).toBe(200);
    const serverGrants = await prisma.roleGrant.findMany({ where: { roleId: role, scope: 'server' } });
    expect(serverGrants).toHaveLength(1);
    expect(serverGrants[0]).toMatchObject({ serverId: serverAId });
    expect(serverGrants[0].permissions).toContain('server.start');

    let member = await resolvePrincipal({ userId: scopeMemberId, bypassCache: true });
    const serverATarget = { id: serverAId, nodeId: nodeAId, ownerId: adminId };
    const serverBTarget = { id: serverBId, nodeId: nodeBId, ownerId: adminId };
    expect(canServer(member, 'server.start', serverATarget)).toBe(true);
    expect(canServer(member, 'server.start', serverBTarget)).toBe(false);
    expect(member.user.panel.has('role.read')).toBe(true);

    const nodeRes = await injectAs(adminId, 'PUT', `/api/roles/${role}`, {
      scope: { mode: 'nodes', nodeIds: [nodeBId], permissions: ['server.read', 'file.read'] },
    });
    expect(nodeRes.statusCode).toBe(200);
    expect(await prisma.roleGrant.count({ where: { roleId: role, scope: 'server' } })).toBe(0);
    const nodeServerGrants = await prisma.roleGrant.findMany({
      where: { roleId: role, scope: 'node_servers' },
    });
    expect(nodeServerGrants).toHaveLength(1);
    expect(nodeServerGrants[0].nodeId).toBe(nodeBId);
    expect(nodeServerGrants[0].permissions).toEqual(expect.arrayContaining(['server.read', 'file.read']));

    member = await resolvePrincipal({ userId: scopeMemberId, bypassCache: true });
    expect(canServer(member, 'server.start', serverATarget)).toBe(false);
    expect(canServer(member, 'file.read', serverBTarget)).toBe(true);
    expect(member.user.panel.has('role.read')).toBe(true);

    const listed = await injectAs(adminId, 'GET', `/api/roles/${role}/nodes`);
    expect(listed.statusCode).toBe(200);
    const listedBody = listed.json() as {
      hasWildcard: boolean;
      data: Array<{ id: string; assignmentId?: string }>;
    };
    // Grants mode lists only NodeAssignment rows: the node_servers scope grant
    // on node B is a scope grant, not an assignment, so it is not listed (and
    // no RoleGrant id leaks into the assignment list).
    expect(listedBody.hasWildcard).toBe(false);
    expect(listedBody.data.some((node) => node.id === nodeBId)).toBe(false);
    expect(listedBody.data.some((node) => node.id === nodeAId)).toBe(false);

    const wildcardRes = await injectAs(adminId, 'PUT', `/api/roles/${role}`, {
      scope: { mode: 'nodes', nodeIds: ['*'], permissions: ['server.read'] },
    });
    expect(wildcardRes.statusCode).toBe(200);
    const wildcardList = await injectAs(adminId, 'GET', `/api/roles/${role}/nodes`);
    expect(wildcardList.statusCode).toBe(200);
    const wildcardBody = wildcardList.json() as {
      hasWildcard: boolean;
      wildcardAssignmentId?: string;
      data: Array<{ id: string }>;
    };
    // A null-target node_servers scope grant is still not an assignment.
    expect(wildcardBody.hasWildcard).toBe(false);
    expect(wildcardBody.wildcardAssignmentId).toBeUndefined();
    expect(wildcardBody.data.some((node) => node.id === nodeBId)).toBe(false);
  });

  it('POST/DELETE /roles/:id/permissions changes a member panel access', async () => {
    const role = await createGrantRole('perm', ['role.read'], [
      { scope: 'panel', permissions: ['role.read'] },
    ]);
    const permMemberId = await createUser('permmember', role);

    let member = await resolvePrincipal({ userId: permMemberId, bypassCache: true });
    expect(member.user.panel.has('role.read')).toBe(true);
    expect(member.user.panel.has('role.create')).toBe(false);

    const added = await injectAs(adminId, 'POST', `/api/roles/${role}/permissions`, {
      permission: 'role.create',
    });
    expect(added.statusCode).toBe(200);
    member = await resolvePrincipal({ userId: permMemberId, bypassCache: true });
    expect(member.user.panel.has('role.create')).toBe(true);
    const panelGrant = await prisma.roleGrant.findFirst({
      where: { roleId: role, scope: 'panel', nodeId: null, serverId: null },
    });
    expect(panelGrant?.permissions).toEqual(expect.arrayContaining(['role.read', 'role.create']));

    const removed = await injectAs(adminId, 'DELETE', `/api/roles/${role}/permissions/role.create`);
    expect(removed.statusCode).toBe(200);
    member = await resolvePrincipal({ userId: permMemberId, bypassCache: true });
    expect(member.user.panel.has('role.create')).toBe(false);
    expect(member.user.panel.has('role.read')).toBe(true);
  });

  it('unscoped server permissions map to an all-server node_servers grant', async () => {
    const role = await createGrantRole('unscoped', ['server.start'], [
      { scope: 'panel', permissions: ['role.read'] },
      { scope: 'node_servers', nodeId: null, permissions: ['server.start'] },
    ]);
    const unscopedMemberId = await createUser('unscopedmember', role);

    const member = await resolvePrincipal({ userId: unscopedMemberId, bypassCache: true });
    expect(member.user.serversAll.has('server.start')).toBe(true);

    const res = await injectAs(adminId, 'PUT', `/api/roles/${role}`, {
      permissions: ['role.read'],
    });
    expect(res.statusCode).toBe(200);
    expect(await prisma.roleGrant.count({
      where: { roleId: role, scope: 'node_servers', nodeId: null },
    })).toBe(0);
    const after = await resolvePrincipal({ userId: unscopedMemberId, bypassCache: true });
    expect(after.user.serversAll.has('server.start')).toBe(false);
    expect(after.user.panel.has('role.read')).toBe(true);
  });

  it('node-family permissions stay in Role.permissions and are never granted globally', async () => {
    const role = await createGrantRole('nodefamily', [], [
      { scope: 'panel', permissions: ['role.read'] },
    ]);
    const nodeFamilyMemberId = await createUser('nodefamilymember', role);

    const res = await injectAs(adminId, 'PUT', `/api/roles/${role}`, {
      permissions: ['node.read', 'node.update'],
    });
    expect(res.statusCode).toBe(200);
    const stored = await prisma.role.findUniqueOrThrow({
      where: { id: role },
      select: { permissions: true },
    });
    expect(stored.permissions).toEqual(['node.read', 'node.update']);
    expect(await prisma.roleGrant.count({ where: { roleId: role, scope: 'node' } })).toBe(0);
    const member = await resolvePrincipal({ userId: nodeFamilyMemberId, bypassCache: true });
    expect(member.user.nodeAll.has('node.read')).toBe(false);
    expect(member.user.nodeAll.has('node.update')).toBe(false);
  });

  it('keeps panel/node grants untouched on a scope-only update and scope grants untouched on a panel-only update', async () => {
    const role = await createGrantRole('ownership', ['role.read'], [
      { scope: 'panel', permissions: ['role.read'] },
      { scope: 'node', nodeId: nodeAId, permissions: ['node.read', 'node.view_stats'] },
      { scope: 'node_servers', nodeId: nodeBId, permissions: ['server.read'] },
      { scope: 'server', serverId: serverBId, permissions: ['server.start'] },
    ]);
    const panelBefore = await prisma.roleGrant.findFirstOrThrow({ where: { roleId: role, scope: 'panel' } });
    const nodeBefore = await prisma.roleGrant.findFirstOrThrow({
      where: { roleId: role, scope: 'node', nodeId: nodeAId },
    });

    const scopeRes = await injectAs(adminId, 'PUT', `/api/roles/${role}`, {
      scope: { mode: 'servers', serverIds: [serverAId], permissions: ['server.stop'] },
    });
    expect(scopeRes.statusCode).toBe(200);
    const panelAfterScope = await prisma.roleGrant.findUniqueOrThrow({ where: { id: panelBefore.id } });
    const nodeAfterScope = await prisma.roleGrant.findUniqueOrThrow({ where: { id: nodeBefore.id } });
    expect(panelAfterScope.permissions).toEqual(['role.read']);
    expect(nodeAfterScope.permissions).toEqual(['node.read', 'node.view_stats']);
    expect(await prisma.roleGrant.count({ where: { roleId: role, scope: 'node_servers' } })).toBe(0);
    const scopeServer = await prisma.roleGrant.findMany({ where: { roleId: role, scope: 'server' } });
    expect(scopeServer).toHaveLength(1);
    expect(scopeServer[0].serverId).toBe(serverAId);
    expect(scopeServer[0].permissions).toEqual(expect.arrayContaining(['server.stop']));

    const scopeServerBeforePerm = scopeServer[0];
    const permRes = await injectAs(adminId, 'PUT', `/api/roles/${role}`, {
      permissions: ['role.create'],
    });
    expect(permRes.statusCode).toBe(200);
    const panelAfterPerm = await prisma.roleGrant.findFirstOrThrow({
      where: { roleId: role, scope: 'panel' },
    });
    expect(panelAfterPerm.permissions).toEqual(['role.create']);
    const nodeAfterPerm = await prisma.roleGrant.findUniqueOrThrow({ where: { id: nodeBefore.id } });
    expect(nodeAfterPerm.permissions).toEqual(['node.read', 'node.view_stats']);
    const scopeAfterPerm = await prisma.roleGrant.findUniqueOrThrow({
      where: { id: scopeServerBeforePerm.id },
    });
    expect(scopeAfterPerm.permissions).toEqual(scopeServerBeforePerm.permissions);
  });

  it('POST /roles translates permissions and scope into grants', async () => {
    const res = await injectAs(adminId, 'POST', '/api/roles', {
      name: `legacy-role-grants-created-${suffix}`,
      permissions: ['role.read', 'server.start'],
      scope: { mode: 'servers', serverIds: [serverAId], permissions: ['server.read'] },
    });
    expect(res.statusCode).toBe(201);
    const role = res.json().data.id as string;
    roleIds.push(role);
    const panel = await prisma.roleGrant.findFirst({ where: { roleId: role, scope: 'panel' } });
    expect(panel?.permissions).toEqual(['role.read']);
    const nodeServers = await prisma.roleGrant.findFirst({
      where: { roleId: role, scope: 'node_servers', nodeId: null },
    });
    expect(nodeServers?.permissions).toEqual(expect.arrayContaining(['server.start']));
    const server = await prisma.roleGrant.findFirst({
      where: { roleId: role, scope: 'server', serverId: serverAId },
    });
    expect(server?.permissions).toEqual(expect.arrayContaining(['server.read']));
  });

  it('rejects malformed and scoped unknown permission values with VALIDATION_ERROR and leaves grants unchanged', async () => {
    const role = await createGrantRole('unknown', ['role.read'], [
      { scope: 'panel', permissions: ['role.read'] },
    ]);
    for (const permission of ['not.a.real.permission:', 'not.a.real.permission:serverA']) {
      const res = await injectAs(adminId, 'POST', `/api/roles/${role}/permissions`, {
        permission,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe('VALIDATION_ERROR');
    }
    const panel = await prisma.roleGrant.findFirst({ where: { roleId: role, scope: 'panel' } });
    expect(panel?.permissions).toEqual(['role.read']);
  });

  it('rejects a protected role edit by a non-superuser', async () => {
    const role = await createGrantRole('protected', ['role.read'], [
      { scope: 'panel', permissions: ['role.read'] },
    ], { administratorLevel: true });

    const res = await injectAs(editorId, 'PUT', `/api/roles/${role}`, {
      scope: { mode: 'servers', serverIds: [serverAId], permissions: ['server.read'] },
    });
    expect(res.statusCode).toBe(403);
    expect(await prisma.roleGrant.count({ where: { roleId: role, scope: 'server' } })).toBe(0);
  });

  it('rejects a scoped API key whose ceiling does not cover the grant change', async () => {
    const role = await createGrantRole('keyscope', [], [
      { scope: 'panel', permissions: ['role.read'] },
    ]);
    const key = await prisma.apikey.create({
      data: {
        key: `legacy-role-key-${nanoid(16)}`,
        userId: adminId,
        permissions: [],
        allPermissions: false,
        grants: [
          {
            scope: 'panel',
            nodeId: null,
            serverId: null,
            permissions: ['role.update', 'role.read'],
            expiresAt: null,
          },
        ] as unknown as Prisma.InputJsonValue,
      },
    });
    try {
      const res = await injectAsWithApiKey(adminId, key.id, 'PUT', `/api/roles/${role}`, {
        scope: { mode: 'servers', serverIds: [serverAId], permissions: ['server.start'] },
      });
      expect(res.statusCode).toBe(403);
      expect(await prisma.roleGrant.count({ where: { roleId: role, scope: 'server' } })).toBe(0);
    } finally {
      await prisma.apikey.delete({ where: { id: key.id } }).catch(() => {});
    }
  });

  it('retries a Serializable P2034 conflict once and answers 409 CONFLICT when persistent', async () => {
    let calls = 0;
    const succeedsOnRetry = {
      $transaction: async (callback: (tx: unknown) => Promise<string>) => {
        calls += 1;
        if (calls === 1) throw Object.assign(new Error('serialization'), { code: 'P2034' });
        return callback({});
      },
    } as unknown as PrismaClient;
    await expect(runSerializableGrantRetry(succeedsOnRetry, async () => 'ok')).resolves.toBe('ok');
    expect(calls).toBe(2);

    let failures = 0;
    const alwaysFails = {
      $transaction: async () => {
        failures += 1;
        throw Object.assign(new Error('serialization'), { code: 'P2034' });
      },
    } as unknown as PrismaClient;
    await expect(runSerializableGrantRetry(alwaysFails, async () => 'never'))
      .rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT' });
    expect(failures).toBe(2);
  });

  it('legacy mode (marker absent) still writes only the legacy scope tables', async () => {
    const role = await createGrantRole('legacy', [], []);
    await setGrantsMode(false);
    try {
      const res = await injectAs(adminId, 'PUT', `/api/roles/${role}`, {
        scope: { mode: 'servers', serverIds: [serverAId], permissions: ['server.read'] },
      });
      expect(res.statusCode).toBe(200);
      expect(await prisma.roleServerGrant.count({ where: { roleId: role, serverId: serverAId } })).toBe(1);
      expect(await prisma.roleGrant.count({ where: { roleId: role } })).toBe(0);
    } finally {
      await setGrantsMode(true);
    }
  });

  it('legacy POST /permissions applies a per-permission delta and keeps editor-added grants', async () => {
    // Grants ahead of a stale column (the pre-fix editor left the column
    // behind): the legacy write must only add its own delta, never replace the
    // whole target row.
    const role = await createGrantRole('delta', ['role.read'], [
      { scope: 'panel', permissions: ['role.read', 'role.create'] },
    ]);

    const res = await injectAs(adminId, 'POST', `/api/roles/${role}/permissions`, {
      permission: 'role.update',
    });
    expect(res.statusCode).toBe(200);

    const panel = await prisma.roleGrant.findFirst({ where: { roleId: role, scope: 'panel' } });
    expect(panel?.permissions.slice().sort()).toEqual(['role.create', 'role.read', 'role.update']);
    // The column still records exactly what the legacy route wrote.
    const stored = await prisma.role.findUniqueOrThrow({
      where: { id: role },
      select: { permissions: true },
    });
    expect(stored.permissions.slice().sort()).toEqual(['role.read', 'role.update']);
  });

  it('legacy DELETE /permissions removes only the delta and deletes a row it empties', async () => {
    // Removing the last value deletes the grant row entirely.
    const role = await createGrantRole('delta-remove', ['role.read'], [
      { scope: 'panel', permissions: ['role.read'] },
      { scope: 'node', nodeId: nodeAId, permissions: ['node.read'] },
    ]);
    const res = await injectAs(adminId, 'DELETE', `/api/roles/${role}/permissions/role.read`);
    expect(res.statusCode).toBe(200);
    expect(await prisma.roleGrant.count({ where: { roleId: role, scope: 'panel' } })).toBe(0);
    // Targets outside the delta are untouched.
    const nodeGrant = await prisma.roleGrant.findFirst({ where: { roleId: role, scope: 'node' } });
    expect(nodeGrant?.permissions).toEqual(['node.read']);

    // Removing one of several values keeps the row and the permissions the
    // legacy write did not name (editor-added role.delete survives).
    const partial = await createGrantRole('delta-remove-partial', ['role.read', 'role.create'], [
      { scope: 'panel', permissions: ['role.read', 'role.create', 'role.delete'] },
    ]);
    const partialRes = await injectAs(adminId, 'DELETE', `/api/roles/${partial}/permissions/role.read`);
    expect(partialRes.statusCode).toBe(200);
    const partialPanel = await prisma.roleGrant.findFirst({ where: { roleId: partial, scope: 'panel' } });
    expect(partialPanel?.permissions.slice().sort()).toEqual(['role.create', 'role.delete']);
  });

  it('editor clear keeps the column consistent so a legacy round-trip cannot resurrect grants', async () => {
    const role = await createGrantRole('clear', ['role.read', 'role.create'], [
      { scope: 'panel', permissions: ['role.read', 'role.create'] },
    ]);

    const put = await injectAs(adminId, 'PUT', `/api/rbac/roles/${role}`, { grants: [] });
    expect(put.statusCode).toBe(200);
    expect(await prisma.roleGrant.count({ where: { roleId: role } })).toBe(0);
    // The new editor leaves Role.permissions derived from the grants it wrote.
    const cleared = await prisma.role.findUniqueOrThrow({
      where: { id: role },
      select: { permissions: true },
    });
    expect(cleared.permissions).toEqual([]);

    // A legacy write afterwards adds only what it names — the cleared grants
    // are not resurrected from a stale column.
    const res = await injectAs(adminId, 'POST', `/api/roles/${role}/permissions`, {
      permission: 'role.update',
    });
    expect(res.statusCode).toBe(200);
    const grants = await prisma.roleGrant.findMany({ where: { roleId: role } });
    expect(grants).toHaveLength(1);
    expect(grants[0].scope).toBe('panel');
    expect(grants[0].permissions).toEqual(['role.update']);
  });

  it('GET /roles/:id derives permissions from the grants in grants mode', async () => {
    // Stale column values (role.delete) are not in any grant; the editor-added
    // role.create is; node-family values are stripped; targeted grants never
    // flatten into global values.
    const role = await createGrantRole('getderived', ['role.read', 'role.delete'], [
      { scope: 'panel', permissions: ['role.read', 'role.create'] },
      { scope: 'node', nodeId: null, permissions: ['node.read'] },
      { scope: 'node_servers', nodeId: null, permissions: ['server.start'] },
      { scope: 'server', serverId: serverAId, permissions: ['server.read'] },
    ]);

    const res = await injectAs(adminId, 'GET', `/api/roles/${role}`);
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: { permissions: string[] } };
    expect(body.data.permissions.slice().sort()).toEqual(['role.create', 'role.read', 'server.start']);
  });

  it('rejects a non-superuser editor adding node-family values without node coverage', async () => {
    // Editor holds only role.update (panel) — no node-family coverage at all.
    const editorRoleId = await createGrantRole('nodecov-editor', [], [
      { scope: 'panel', permissions: ['role.update'] },
    ]);
    const nodeCovEditorId = await createUser('nodecoveditor', editorRoleId);
    const role = await createGrantRole('nodecov-target', [], []);

    const res = await injectAs(nodeCovEditorId, 'POST', `/api/roles/${role}/permissions`, {
      permission: 'node.update',
    });
    expect(res.statusCode).toBe(403);

    // Nothing was written: node-family values need coverage like any grant.
    const stored = await prisma.role.findUniqueOrThrow({
      where: { id: role },
      select: { permissions: true },
    });
    expect(stored.permissions).toEqual([]);
    expect(await prisma.roleGrant.count({ where: { roleId: role } })).toBe(0);
  });

  it('GET /roles/:id/nodes lists only real, deletable NodeAssignment ids in grants mode', async () => {
    const role = await createGrantRole('listassign', [], [
      { scope: 'panel', permissions: ['role.read'] },
    ]);
    // A node_servers scope grant must not leak into the assignment list.
    await prisma.roleGrant.create({
      data: { roleId: role, scope: 'node_servers', nodeId: nodeBId, permissions: ['server.read'] },
    });

    const assignA = await injectAs(adminId, 'POST', `/api/nodes/${nodeAId}/assign`, {
      targetType: 'role',
      targetId: role,
    });
    expect(assignA.statusCode).toBe(201);
    const assignB = await injectAs(adminId, 'POST', `/api/nodes/${nodeBId}/assign`, {
      targetType: 'role',
      targetId: role,
    });
    expect(assignB.statusCode).toBe(201);

    const listed = await injectAs(adminId, 'GET', `/api/roles/${role}/nodes`);
    expect(listed.statusCode).toBe(200);
    const body = listed.json() as {
      hasWildcard: boolean;
      data: Array<{ id: string; assignmentId?: string }>;
    };
    expect(body.hasWildcard).toBe(false);
    expect(body.data.map((node) => node.id).sort()).toEqual([nodeAId, nodeBId].sort());

    // Every listed assignmentId is a real grants-mode NodeAssignment row ...
    for (const node of body.data) {
      expect(node.assignmentId).toBeTruthy();
      const row = await prisma.nodeAssignment.findUnique({ where: { id: node.assignmentId } });
      expect(row).toMatchObject({ roleId: role, grantsMode: true, nodeId: node.id });
    }
    // ... and deletable through the assignment DELETE route.
    for (const node of body.data) {
      const del = await injectAs(adminId, 'DELETE', `/api/nodes/${node.id}/assignments/${node.assignmentId}`);
      expect(del.statusCode).toBe(200);
    }
    expect(await prisma.nodeAssignment.count({ where: { roleId: role } })).toBe(0);
    // The scope grant is not an assignment and survives the assignment deletes.
    expect(await prisma.roleGrant.count({ where: { roleId: role, scope: 'node_servers' } })).toBe(1);

    // Wildcard listings also carry a real assignment id.
    const wild = await injectAs(adminId, 'POST', '/api/nodes/assign-wildcard', {
      targetType: 'role',
      targetId: role,
    });
    expect(wild.statusCode).toBe(201);
    const wildId = wild.json().data.id as string;
    const wildList = await injectAs(adminId, 'GET', `/api/roles/${role}/nodes`);
    expect(wildList.statusCode).toBe(200);
    const wildBody = wildList.json() as {
      hasWildcard: boolean;
      wildcardAssignmentId?: string;
      data: Array<{ id: string; assignmentId?: string; isWildcard?: boolean }>;
    };
    expect(wildBody.hasWildcard).toBe(true);
    expect(wildBody.wildcardAssignmentId).toBe(wildId);
    expect(wildBody.data.length).toBeGreaterThan(0);
    for (const node of wildBody.data) {
      expect(node.assignmentId).toBe(wildId);
      expect(node.isWildcard).toBe(true);
    }
    const wildRow = await prisma.nodeAssignment.findUnique({
      where: { id: wildBody.wildcardAssignmentId },
    });
    expect(wildRow).toMatchObject({ roleId: role, grantsMode: true, nodeId: null });
    const wildDel = await injectAs(adminId, 'DELETE', `/api/nodes/assign-wildcard/role/${role}`);
    expect(wildDel.statusCode).toBe(200);
  });

  it('rejects assigning or unassigning a role with a targeted server RoleGrant the editor lacks (roles route and admin users roleIds)', async () => {
    const targetRole = await createGrantRole('assigncov-target', ['role.read'], [
      { scope: 'panel', permissions: ['role.read'] },
      { scope: 'server', serverId: serverAId, permissions: ['server.read'] },
    ]);
    const editorRoleId = await createGrantRole('assigncov-editor', [], [
      { scope: 'panel', permissions: ['user.set_roles', 'role.read'] },
    ]);
    const covEditorId = await createUser('assigncoveditor', editorRoleId);
    const targetUser1 = await createUser('assigncovtarget1');
    const targetUser2 = await createUser('assigncovtarget2');
    const rolesOf = async (id: string) =>
      (await prisma.user.findUnique({ where: { id }, select: { roles: { select: { id: true } } } }))
        ?.roles.map((role) => role.id) ?? [];

    // Roles route: assign rejected, nothing written.
    let res = await injectAs(covEditorId, 'POST', `/api/roles/${targetRole}/users/${targetUser1}`);
    expect(res.statusCode).toBe(403);
    expect(await rolesOf(targetUser1)).toEqual([]);

    // Roles route: unassign rejected, membership retained.
    const assigned1 = await injectAs(adminId, 'POST', `/api/roles/${targetRole}/users/${targetUser1}`);
    expect(assigned1.statusCode).toBe(200);
    res = await injectAs(covEditorId, 'DELETE', `/api/roles/${targetRole}/users/${targetUser1}`);
    expect(res.statusCode).toBe(403);
    expect(await rolesOf(targetUser1)).toContain(targetRole);

    // PUT /api/admin/users/:id roleIds: assign rejected, nothing written.
    res = await injectAs(covEditorId, 'PUT', `/api/admin/users/${targetUser2}`, {
      roleIds: [targetRole],
    });
    expect(res.statusCode).toBe(403);
    expect(await rolesOf(targetUser2)).toEqual([]);

    // PUT /api/admin/users/:id roleIds: unassign rejected, membership retained.
    const assigned2 = await injectAs(adminId, 'POST', `/api/roles/${targetRole}/users/${targetUser2}`);
    expect(assigned2.statusCode).toBe(200);
    res = await injectAs(covEditorId, 'PUT', `/api/admin/users/${targetUser2}`, { roleIds: [] });
    expect(res.statusCode).toBe(403);
    expect(await rolesOf(targetUser2)).toContain(targetRole);
  });

  it('GET /roles/:id excludes expired scope grants from scope, lists and counts', async () => {
    const future = new Date(Date.now() + 60 * 60 * 1000);
    const past = new Date(Date.now() - 60 * 60 * 1000);
    const role = await createGrantRole('expiredget', ['role.read'], [
      { scope: 'panel', permissions: ['role.read'] },
      { scope: 'server', serverId: serverAId, permissions: ['console.read'], expiresAt: future },
      { scope: 'server', serverId: serverBId, permissions: ['server.start'], expiresAt: past },
      { scope: 'node_servers', nodeId: nodeAId, permissions: ['file.write'], expiresAt: past },
      { scope: 'node_servers', nodeId: nodeBId, permissions: ['server.read'], expiresAt: future },
    ]);

    const res = await injectAs(adminId, 'GET', `/api/roles/${role}?relationPage=1&relationLimit=50`);
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      data: {
        scope: { mode: string; serverIds?: string[]; permissions: string[] };
        serverGrants: Array<{ serverId: string }>;
        nodeGrants: Array<{ nodeId: string | null }>;
        relationPagination: {
          serverGrants: { total: number };
          nodeGrants: { total: number };
        };
      };
    };
    expect(body.data.serverGrants.map((grant) => grant.serverId)).toEqual([serverAId]);
    expect(body.data.nodeGrants.map((grant) => grant.nodeId)).toEqual([nodeBId]);
    expect(body.data.scope.mode).toBe('servers');
    expect(body.data.scope.serverIds).toEqual([serverAId]);
    expect(body.data.scope.permissions).not.toContain('server.start');
    expect(body.data.scope.permissions).not.toContain('file.write');
    expect(body.data.scope.permissions).toEqual(expect.arrayContaining(['console.read', 'server.read']));
    expect(body.data.relationPagination.serverGrants.total).toBe(1);
    expect(body.data.relationPagination.nodeGrants.total).toBe(1);
  });

  it('legacy scope save preserves an unexpired target expiry and never recreates an expired target', async () => {
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const past = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const role = await createGrantRole('scopexp', [], [
      { scope: 'panel', permissions: ['role.read'] },
      { scope: 'server', serverId: serverAId, permissions: ['server.read'], expiresAt: future },
      { scope: 'server', serverId: serverBId, permissions: ['server.read'], expiresAt: past },
    ]);

    const res = await injectAs(adminId, 'PUT', `/api/roles/${role}`, {
      scope: { mode: 'servers', serverIds: [serverAId, serverBId], permissions: ['server.start'] },
    });
    expect(res.statusCode).toBe(200);
    const serverRows = await prisma.roleGrant.findMany({ where: { roleId: role, scope: 'server' } });
    expect(serverRows).toHaveLength(1);
    expect(serverRows[0].serverId).toBe(serverAId);
    expect(serverRows[0].expiresAt?.toISOString()).toBe(future.toISOString());
    expect(serverRows[0].permissions).toContain('server.start');
    expect(await prisma.roleGrant.count({ where: { roleId: role, serverId: serverBId } })).toBe(0);
  });

  it('PUT with both permissions and scope keeps permission-derived unscoped server grants, matching POST', async () => {
    const role = await createGrantRole('both', ['role.read'], [
      { scope: 'panel', permissions: ['role.read'] },
    ]);

    const putRes = await injectAs(adminId, 'PUT', `/api/roles/${role}`, {
      permissions: ['role.read', 'server.start'],
      scope: { mode: 'servers', serverIds: [serverAId], permissions: ['server.read'] },
    });
    expect(putRes.statusCode).toBe(200);

    const postRes = await injectAs(adminId, 'POST', '/api/roles', {
      name: `legacy-role-both-post-${suffix}`,
      permissions: ['role.read', 'server.start'],
      scope: { mode: 'servers', serverIds: [serverAId], permissions: ['server.read'] },
    });
    expect(postRes.statusCode).toBe(201);
    const postRoleId = postRes.json().data.id as string;
    roleIds.push(postRoleId);

    const snapshot = async (roleId: string) => (await prisma.roleGrant.findMany({
      where: { roleId },
      select: { scope: true, nodeId: true, serverId: true, permissions: true },
    }))
      .map((grant) => ({
        scope: grant.scope,
        nodeId: grant.nodeId,
        serverId: grant.serverId,
        permissions: [...grant.permissions].sort(),
      }))
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

    const putGrants = await snapshot(role);
    const postGrants = await snapshot(postRoleId);
    expect(putGrants).toEqual(postGrants);
    expect(putGrants.find((grant) => grant.scope === 'node_servers' && grant.nodeId === null)?.permissions)
      .toEqual(expect.arrayContaining(['server.start']));
    expect(putGrants.find((grant) => grant.scope === 'server' && grant.serverId === serverAId)?.permissions)
      .toEqual(expect.arrayContaining(['server.read']));
  });

  it('rejects adding a no-expiry protected permission onto a row with an expiry with 400 VALIDATION_ERROR', async () => {
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const role = await createGrantRole('protected-expiry', ['role.read'], [
      { scope: 'panel', permissions: ['role.read'], expiresAt: future },
    ]);

    const post = await injectAs(adminId, 'POST', `/api/roles/${role}/permissions`, {
      permission: 'role.update',
    });
    expect(post.statusCode).toBe(400);
    expect(post.json().code).toBe('VALIDATION_ERROR');
    const panel = await prisma.roleGrant.findFirstOrThrow({ where: { roleId: role, scope: 'panel' } });
    expect(panel.permissions).toEqual(['role.read']);
    expect(panel.expiresAt?.toISOString()).toBe(future.toISOString());
    const stored = await prisma.role.findUniqueOrThrow({
      where: { id: role },
      select: { permissions: true },
    });
    expect(stored.permissions).toEqual(['role.read']);

    const put = await injectAs(adminId, 'PUT', `/api/roles/${role}`, {
      permissions: ['role.read', 'user.set_roles'],
    });
    expect(put.statusCode).toBe(400);
    expect(put.json().code).toBe('VALIDATION_ERROR');
    const afterPut = await prisma.roleGrant.findFirstOrThrow({ where: { roleId: role, scope: 'panel' } });
    expect(afterPut.permissions).toEqual(['role.read']);
  });

  it('GET -> PUT round-trip preserves plugin panel tokens', async () => {
    const role = await createGrantRole('plugin', ['role.read'], [
      { scope: 'panel', permissions: ['role.read', 'acme.widget'] },
    ]);

    const getRes = await injectAs(adminId, 'GET', `/api/roles/${role}`);
    expect(getRes.statusCode).toBe(200);
    const permissions = getRes.json().data.permissions as string[];
    expect(permissions).toEqual(expect.arrayContaining(['role.read', 'acme.widget']));

    const putRes = await injectAs(adminId, 'PUT', `/api/roles/${role}`, { permissions });
    expect(putRes.statusCode).toBe(200);
    const panel = await prisma.roleGrant.findFirstOrThrow({ where: { roleId: role, scope: 'panel' } });
    expect([...panel.permissions].sort()).toEqual(['acme.widget', 'role.read']);
    const getAgain = await injectAs(adminId, 'GET', `/api/roles/${role}`);
    expect(getAgain.json().data.permissions).toEqual(expect.arrayContaining(['role.read', 'acme.widget']));
  });

  it('a Serializable retry recomputes the role and grant diff from the transaction snapshot', async () => {
    const role = await createGrantRole('retrysnapshot', ['role.read'], [
      { scope: 'panel', permissions: ['role.read'] },
    ]);
    const originalTransaction = prisma.$transaction.bind(prisma) as (
      ...args: unknown[]
    ) => Promise<unknown>;
    let attempts = 0;
    let injected = false;
    const spy = vi.spyOn(prisma, '$transaction').mockImplementation((async (...args: unknown[]) => {
      attempts += 1;
      if (!injected) {
        injected = true;
        // A concurrent editor adds role.delete to the same panel row after the
        // request's pre-check and before the first transaction snapshot.
        await prisma.roleGrant.updateMany({
          where: { roleId: role, scope: 'panel' },
          data: { permissions: ['role.read', 'role.delete'] },
        });
        await originalTransaction(...args);
        throw Object.assign(new Error('serialization failure'), { code: 'P2034' });
      }
      return originalTransaction(...args);
    }) as never);
    try {
      const res = await injectAs(adminId, 'PUT', `/api/roles/${role}`, {
        permissions: ['role.create'],
      });
      expect(res.statusCode).toBe(200);
      expect(attempts).toBe(2);
      const panel = await prisma.roleGrant.findFirstOrThrow({ where: { roleId: role, scope: 'panel' } });
      expect([...panel.permissions].sort()).toEqual(['role.create', 'role.delete']);
    } finally {
      spy.mockRestore();
    }
  });

  it('GET /roles list counts unexpired RoleGrant scope grants in grants mode', async () => {
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const past = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const role = await createGrantRole('listcounts', ['role.read'], [
      { scope: 'panel', permissions: ['role.read'] },
      { scope: 'server', serverId: serverAId, permissions: ['server.read'], expiresAt: future },
      { scope: 'server', serverId: serverBId, permissions: ['server.read'], expiresAt: past },
      { scope: 'node_servers', nodeId: nodeAId, permissions: ['server.read'], expiresAt: past },
      { scope: 'node_servers', nodeId: nodeBId, permissions: ['server.read'], expiresAt: future },
    ]);
    // Legacy scope tables must not contribute counts in grants mode.
    await prisma.roleServerGrant.create({
      data: { roleId: role, serverId: serverAId, permissions: ['server.read'] },
    });

    const res = await injectAs(adminId, 'GET', '/api/roles');
    expect(res.statusCode).toBe(200);
    const entry = (res.json().data as Array<{
      id: string;
      serverGrantCount: number;
      nodeGrantCount: number;
    }>).find((row) => row.id === role);
    expect(entry?.serverGrantCount).toBe(1);
    expect(entry?.nodeGrantCount).toBe(1);
  });

  it('GET /roles/:id derives a wildcard role without retired admin aliases', async () => {
    const created = await injectAs(adminId, 'POST', '/api/rbac/roles', {
      name: `legacy-role-star-roundtrip-${suffix}`,
      grants: [{ scope: 'panel', permissions: ['*'] }],
    });
    expect(created.statusCode).toBe(201);
    const roleId = created.json().data.id as string;
    roleIds.push(roleId);

    const res = await injectAs(adminId, 'GET', `/api/roles/${roleId}`);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.permissions).toEqual(['*']);
  });

  it('F3: rejects assigning a role whose grants-mode NodeAssignment confers node_servers pairing the editor lacks', async () => {
    // The target role's column has node.update (legacyNodeManage → full
    // node_servers pairing) and it holds a grants-mode NodeAssignment on
    // nodeA. Assigning it confers server permissions through the pairing.
    const targetRole = await createGrantRole('f3-target', ['node.update'], [
      { scope: 'panel', permissions: ['role.read'] },
    ]);
    await prisma.nodeAssignment.create({
      data: {
        nodeId: nodeAId,
        roleId: targetRole,
        assignedBy: adminId,
        grantsMode: true,
        nodePermissions: ['node.read', 'node.update', 'node.view_stats'],
        serverPermissions: [...SERVER_PERMISSIONS].sort(),
      },
    });

    // Editor has user.set_roles and all-node node.update, but no server
    // permissions. The pairing confers node_servers grants (all SERVER_PERMISSIONS
    // on nodeA) which the editor does not hold.
    const editorRoleId = await createGrantRole('f3-editor', [], [
      { scope: 'panel', permissions: ['user.set_roles', 'role.read'] },
      { scope: 'node', nodeId: null, permissions: ['node.update', 'node.read'] },
    ]);
    const f3EditorId = await createUser('f3editor', editorRoleId);
    const f3TargetUser = await createUser('f3target');

    const rolesOf = async (id: string) =>
      (await prisma.user.findUnique({ where: { id }, select: { roles: { select: { id: true } } } }))
        ?.roles.map((role) => role.id) ?? [];

    // Roles route assign: rejected, nothing written.
    let res = await injectAs(f3EditorId, 'POST', `/api/roles/${targetRole}/users/${f3TargetUser}`);
    expect(res.statusCode).toBe(403);
    expect(await rolesOf(f3TargetUser)).toEqual([]);

    // rbac route assign: rejected, nothing written.
    res = await injectAs(f3EditorId, 'POST', `/api/rbac/users/${f3TargetUser}/roles/${targetRole}`);
    expect(res.statusCode).toBe(403);
    expect(await rolesOf(f3TargetUser)).toEqual([]);

    // admin users roleIds: rejected, nothing written.
    res = await injectAs(f3EditorId, 'PUT', `/api/admin/users/${f3TargetUser}`, {
      roleIds: [targetRole],
    });
    expect(res.statusCode).toBe(403);
    expect(await rolesOf(f3TargetUser)).toEqual([]);
  });

  it('F5: scope-only PUT replaces scope and keeps the column consistent', async () => {
    // Role column has server.start (unscoped → all-nodes node_servers grant).
    const role = await createGrantRole('f5-scopeonly', ['role.read', 'server.start'], [
      { scope: 'panel', permissions: ['role.read'] },
    ]);

    // Verify the column expansion produced an all-nodes node_servers grant.
    const beforeGrants = await prisma.roleGrant.findMany({
      where: { roleId: role, scope: 'node_servers' },
    });
    // The column value server.start mirrors to a node_servers grant on save;
    // create one explicitly to simulate the post-migration state.
    if (beforeGrants.length === 0) {
      await prisma.roleGrant.create({
        data: {
          roleId: role,
          scope: 'node_servers',
          nodeId: null,
          permissions: ['server.start'],
        },
      });
    }

    // Scope-only PUT to mode 'none': replaces all scope grants.
    const res = await injectAs(adminId, 'PUT', `/api/roles/${role}`, {
      scope: { mode: 'none' },
    });
    expect(res.statusCode).toBe(200);

    // All-server access is removed: no node_servers/server grants remain.
    expect(await prisma.roleGrant.count({
      where: { roleId: role, scope: { in: ['node_servers', 'server'] } },
    })).toBe(0);

    // The column is derived from the final grants (plus retained node-family
    // values) so server.start no longer lingers and cannot be resurrected.
    const stored = await prisma.role.findUniqueOrThrow({
      where: { id: role },
      select: { permissions: true },
    });
    expect(stored.permissions).not.toContain('server.start');
    expect(stored.permissions).toContain('role.read');
  });

  it('B1: scope-only save preserves a time-bound server grant expiry', async () => {
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const role = await createGrantRole('b1-expiry', ['node.update', 'role.read'], [
      { scope: 'panel', permissions: ['role.read'] },
      { scope: 'server', serverId: serverAId, permissions: ['server.read'], expiresAt: future },
    ]);

    const res = await injectAs(adminId, 'PUT', `/api/roles/${role}`, {
      scope: { mode: 'servers', serverIds: [serverAId], permissions: ['server.start'] },
    });
    expect(res.statusCode).toBe(200);
    const serverRows = await prisma.roleGrant.findMany({ where: { roleId: role, scope: 'server' } });
    expect(serverRows).toHaveLength(1);
    expect(serverRows[0]?.serverId).toBe(serverAId);
    expect(serverRows[0]?.expiresAt?.toISOString()).toBe(future.toISOString());
    expect(serverRows[0]?.permissions).toContain('server.start');

    // Retained node-family values stay in the derived column for pairing.
    const stored = await prisma.role.findUniqueOrThrow({
      where: { id: role },
      select: { permissions: true },
    });
    expect(stored.permissions).toContain('node.update');
    expect(stored.permissions).toContain('role.read');
  });

  it('S1: user-target assignment narrows when a role is removed and is not widened by later direct access', async () => {
    const unlockRole = await createGrantRole('s1-unlock', ['node.update', 'node.read', 'node.view_stats'], [
      { scope: 'panel', permissions: ['role.read'] },
    ]);
    const unlockUserId = await createUser('s1unlock', unlockRole);
    const assigned = await injectAs(adminId, 'POST', `/api/nodes/${nodeAId}/assign`, {
      targetType: 'user',
      targetId: unlockUserId,
    });
    expect(assigned.statusCode).toBe(201);
    const assignmentId = assigned.json().data.id as string;
    const before = await prisma.nodeAssignment.findUniqueOrThrow({ where: { id: assignmentId } });
    expect(before.serverPermissions.length).toBeGreaterThan(0);

    // Removing the user's node.update role shrinks the recorded row.
    const removedRole = await injectAs(adminId, 'DELETE', `/api/roles/${unlockRole}/users/${unlockUserId}`);
    expect(removedRole.statusCode).toBe(200);
    const narrowed = await prisma.nodeAssignment.findUniqueOrThrow({ where: { id: assignmentId } });
    expect(narrowed.serverPermissions).toEqual([]);
    expect(narrowed.nodePermissions).not.toContain('node.update');

    // A later direct-access node.update grant must not restore the row's
    // server permissions (re-assigning through the adapter would be required).
    const direct = await injectAs(adminId, 'PUT', `/api/rbac/users/${unlockUserId}/direct-access`, {
      grants: [{ scope: 'node', nodeId: nodeAId, permissions: ['node.update'] }],
    });
    expect(direct.statusCode).toBe(200);
    const afterDirect = await prisma.nodeAssignment.findUniqueOrThrow({ where: { id: assignmentId } });
    expect(afterDirect.serverPermissions).toEqual([]);
    expect(afterDirect.nodePermissions).not.toContain('node.update');

    const principal = await resolvePrincipal({ userId: unlockUserId, bypassCache: true });
    expect(principal.user.serversOnNode.get(nodeAId)?.has('server.read') ?? false).toBe(false);
    await injectAs(adminId, 'DELETE', `/api/nodes/${nodeAId}/assignments/${assignmentId}`);
  });

  it('S1: role-target assignment narrows when the role loses node.update and is not widened when it returns', async () => {
    const targetRole = await createGrantRole('s1-role-target', ['node.update', 'node.read', 'node.view_stats'], [
      { scope: 'panel', permissions: ['role.read'] },
    ]);
    const memberId = await createUser('s1rolemember', targetRole);
    const assigned = await injectAs(adminId, 'POST', `/api/nodes/${nodeAId}/assign`, {
      targetType: 'role',
      targetId: targetRole,
    });
    expect(assigned.statusCode).toBe(201);
    const assignmentId = assigned.json().data.id as string;
    const before = await prisma.nodeAssignment.findUniqueOrThrow({ where: { id: assignmentId } });
    expect(before.serverPermissions.length).toBeGreaterThan(0);

    // New-editor PUT strips the column node.update and narrows role-target rows.
    const stripped = await injectAs(adminId, 'PUT', `/api/rbac/roles/${targetRole}`, {
      grants: [{ scope: 'panel', permissions: ['role.read'] }],
    });
    expect(stripped.statusCode).toBe(200);
    const narrowed = await prisma.nodeAssignment.findUniqueOrThrow({ where: { id: assignmentId } });
    expect(narrowed.serverPermissions).toEqual([]);
    expect(narrowed.nodePermissions).not.toContain('node.update');

    // Restoring node.update on the role does not widen the existing row.
    const restored = await injectAs(adminId, 'PUT', `/api/roles/${targetRole}`, {
      permissions: ['node.update', 'node.read', 'node.view_stats'],
    });
    expect(restored.statusCode).toBe(200);
    const after = await prisma.nodeAssignment.findUniqueOrThrow({ where: { id: assignmentId } });
    expect(after.serverPermissions).toEqual([]);
    expect(after.nodePermissions).not.toContain('node.update');
    const principal = await resolvePrincipal({ userId: memberId, bypassCache: true });
    expect(principal.user.serversOnNode.get(nodeAId)?.has('server.read') ?? false).toBe(false);
    await injectAs(adminId, 'DELETE', `/api/nodes/${nodeAId}/assignments/${assignmentId}`);
  });

  it('S1: new-editor PUT stripping column node.update requires node.update coverage', async () => {
    const targetRole = await createGrantRole('s1-strip-target', ['node.update', 'role.read'], [
      { scope: 'panel', permissions: ['role.read'] },
    ]);
    const editorRole = await createGrantRole('s1-strip-editor', [], [
      { scope: 'panel', permissions: ['role.update', 'role.read'] },
    ]);
    const stripEditorId = await createUser('s1strippeditor', editorRole);

    const res = await injectAs(stripEditorId, 'PUT', `/api/rbac/roles/${targetRole}`, {
      grants: [{ scope: 'panel', permissions: ['role.read'] }],
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('PERMISSION_DENIED');
    const stored = await prisma.role.findUniqueOrThrow({
      where: { id: targetRole },
      select: { permissions: true },
    });
    expect(stored.permissions).toContain('node.update');
    const panel = await prisma.roleGrant.findFirst({ where: { roleId: targetRole, scope: 'panel' } });
    expect(panel?.permissions).toEqual(['role.read']);
  });

  it('S2: protected role membership is superuser-only across membership routes', async () => {
    const protectedRole = await prisma.role.create({
      data: {
        name: `s2-protected-${suffix}`,
        permissions: [],
        administratorLevel: true,
      },
    });
    roleIds.push(protectedRole.id);
    const editorRole = await createGrantRole('s2-editor', [], [
      { scope: 'panel', permissions: ['user.set_roles', 'role.read', 'user.update'] },
    ]);
    const membershipEditorId = await createUser('s2editor', editorRole);
    const s2TargetId = await createUser('s2target');

    // Assigning a protected role is rejected for a non-superuser on every path.
    let res = await injectAs(membershipEditorId, 'POST', `/api/roles/${protectedRole.id}/users/${s2TargetId}`);
    expect(res.statusCode).toBe(403);
    res = await injectAs(membershipEditorId, 'POST', `/api/rbac/users/${s2TargetId}/roles/${protectedRole.id}`);
    expect(res.statusCode).toBe(403);
    res = await injectAs(membershipEditorId, 'PUT', `/api/admin/users/${s2TargetId}`, {
      roleIds: [protectedRole.id],
    });
    expect(res.statusCode).toBe(403);

    // Superuser can assign.
    res = await injectAs(adminId, 'POST', `/api/roles/${protectedRole.id}/users/${s2TargetId}`);
    expect(res.statusCode).toBe(200);

    // Removing a protected role is rejected for a non-superuser on every path.
    res = await injectAs(membershipEditorId, 'DELETE', `/api/roles/${protectedRole.id}/users/${s2TargetId}`);
    expect(res.statusCode).toBe(403);
    res = await injectAs(membershipEditorId, 'DELETE', `/api/rbac/users/${s2TargetId}/roles/${protectedRole.id}`);
    expect(res.statusCode).toBe(403);
    res = await injectAs(membershipEditorId, 'PUT', `/api/admin/users/${s2TargetId}`, { roleIds: [] });
    expect(res.statusCode).toBe(403);

    // Superuser can remove.
    res = await injectAs(adminId, 'DELETE', `/api/roles/${protectedRole.id}/users/${s2TargetId}`);
    expect(res.statusCode).toBe(200);
  });

  it('B2: failed admin user creation removes the orphan user', async () => {
    initAuth();
    const editorRole = await createGrantRole('b2-editor', [], [
      { scope: 'panel', permissions: ['user.create', 'user.set_roles', 'role.read'] },
    ]);
    const b2EditorId = await createUser('b2editor', editorRole);
    const targetRole = await createGrantRole('b2-role', [], [
      { scope: 'panel', permissions: ['role.read'] },
    ]);
    const email = `b2-orphan-${suffix}@example.com`;
    const username = `b2orphan${suffix}`.slice(0, 30);

    const originalTransaction = prisma.$transaction.bind(prisma) as (
      ...args: unknown[]
    ) => Promise<unknown>;
    let injected = false;
    const spy = vi.spyOn(prisma, '$transaction').mockImplementation((async (...args: unknown[]) => {
      if (!injected) {
        injected = true;
        // Make the transaction-snapshot coverage check fail after signUpEmail
        // created the user but after the fast-path coverage check passed.
        await prisma.roleGrant.updateMany({
          where: { roleId: targetRole, scope: 'panel' },
          data: { permissions: ['role.read', 'user.delete'] },
        });
      }
      return originalTransaction(...args);
    }) as never);
    try {
      const res = await injectAs(b2EditorId, 'POST', '/api/admin/users', {
        email,
        username,
        password: 'StrongPassword!123',
        roleIds: [targetRole],
      });
      expect(res.statusCode).toBe(403);
      expect(await prisma.user.findFirst({ where: { email } })).toBeNull();
    } finally {
      spy.mockRestore();
      await prisma.user.deleteMany({ where: { email } }).catch(() => {});
    }
  });

  it('F2: plugin role bridge disconnect narrows a user NodeAssignment and reconnect does not widen it', async () => {
    const bridgeRole = await createGrantRole('f2-bridge', ['node.update', 'node.read', 'node.view_stats'], [
      { scope: 'panel', permissions: ['role.read'] },
    ]);
    const bridgeUserId = await createUser('f2bridge', bridgeRole);
    const assigned = await injectAs(adminId, 'POST', `/api/nodes/${nodeAId}/assign`, {
      targetType: 'user',
      targetId: bridgeUserId,
    });
    expect(assigned.statusCode).toBe(201);
    const assignmentId = assigned.json().data.id as string;
    try {
      const before = await prisma.nodeAssignment.findUniqueOrThrow({ where: { id: assignmentId } });
      expect(before.serverPermissions.length).toBeGreaterThan(0);
      expect(before.nodePermissions).toContain('node.update');
      const beforePrincipal = await resolvePrincipal({ userId: bridgeUserId, bypassCache: true });
      expect(beforePrincipal.user.serversOnNode.get(nodeAId)?.has('server.read') ?? false).toBe(true);

      const ctx = createPluginRoleBridge();
      await ctx.auth!.removeRoles(bridgeUserId, [bridgeRole], { reason: 'f2 test' });

      const narrowed = await prisma.nodeAssignment.findUniqueOrThrow({ where: { id: assignmentId } });
      expect(narrowed.serverPermissions).toEqual([]);
      expect(narrowed.nodePermissions).not.toContain('node.update');
      const member = await prisma.user.findUniqueOrThrow({
        where: { id: bridgeUserId },
        select: { roles: { select: { id: true } } },
      });
      expect(member.roles.map((role) => role.id)).not.toContain(bridgeRole);

      await ctx.auth!.assignRoles(bridgeUserId, [bridgeRole], { reason: 'f2 test' });
      const reconnected = await prisma.user.findUniqueOrThrow({
        where: { id: bridgeUserId },
        select: { roles: { select: { id: true } } },
      });
      expect(reconnected.roles.map((role) => role.id)).toContain(bridgeRole);
      const reconnectedRow = await prisma.nodeAssignment.findUniqueOrThrow({ where: { id: assignmentId } });
      expect(reconnectedRow.serverPermissions).toEqual([]);
      expect(reconnectedRow.nodePermissions).not.toContain('node.update');
      const afterPrincipal = await resolvePrincipal({ userId: bridgeUserId, bypassCache: true });
      expect(afterPrincipal.user.serversOnNode.get(nodeAId)?.has('server.read') ?? false).toBe(false);
      expect(afterPrincipal.user.node.get(nodeAId)?.has('node.update') ?? false).toBe(false);
    } finally {
      await prisma.nodeAssignment.deleteMany({ where: { id: assignmentId } });
    }
  });

  it('F2: plugin role bridge still refuses protected roles in grants mode', async () => {
    const protectedRole = await createGrantRole('f2-protected', [], [
      { scope: 'panel', permissions: ['role.update'] },
    ]);
    const targetUserId = await createUser('f2protectedtarget');
    const ctx = createPluginRoleBridge();
    await expect(ctx.auth!.assignRoles(targetUserId, [protectedRole], { reason: 'f2 test' }))
      .rejects.toThrow(/protected/);
    const target = await prisma.user.findUniqueOrThrow({
      where: { id: targetUserId },
      select: { roles: { select: { id: true } } },
    });
    expect(target.roles).toEqual([]);
  });

  it('B3: an editor covering exactly the effective assignment grants can assign and unassign the role', async () => {
    // The role column holds node.update, but its active assignment row recorded
    // only node.read/node.view_stats. The resolver grants only the recorded ∩
    // live pairing, so that effective set is the coverage footprint.
    const targetRole = await createGrantRole('b3-target', ['node.update'], [
      { scope: 'panel', permissions: ['role.read'] },
    ]);
    await prisma.nodeAssignment.create({
      data: {
        nodeId: nodeAId,
        roleId: targetRole,
        assignedBy: adminId,
        grantsMode: true,
        nodePermissions: ['node.read', 'node.view_stats'],
        serverPermissions: [],
      },
    });
    const editorRole = await createGrantRole('b3-editor', [], [
      { scope: 'panel', permissions: ['user.set_roles', 'role.read'] },
      {
        scope: 'node',
        nodeId: null,
        permissions: ['node.update', 'node.agent_control', 'node.create_servers', 'node.read', 'node.view_stats'],
      },
    ]);
    const b3EditorId = await createUser('b3editor', editorRole);
    const b3TargetId = await createUser('b3target');

    const assigned = await injectAs(b3EditorId, 'POST', `/api/roles/${targetRole}/users/${b3TargetId}`);
    expect(assigned.statusCode).toBe(200);

    const unassigned = await injectAs(b3EditorId, 'DELETE', `/api/roles/${targetRole}/users/${b3TargetId}`);
    expect(unassigned.statusCode).toBe(200);

    await prisma.nodeAssignment.deleteMany({ where: { roleId: targetRole } });
  });
});
