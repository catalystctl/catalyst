/**
 * Route-level permission gates on /api/nodes (audit/permission-audit §4 + §5a):
 *  - ensurePermission is hasGrant-based: '*' / admin.write / admin.read
 *    (read class) pass; a bare catalog permission no longer admits unrelated
 *    callers, and admin bits no longer 403 at the raw-includes gate.
 *  - Node-scoped reads (hasNodeScope read): admin.read sees every node;
 *    node.read holders need an assignment.
 *  - Node-scoped writes (hasNodeScope write) incl. the agent-control
 *    cluster: node.agent_control (legacy node.update rides the alias) plus
 *    node access.
 *  - node.view_stats stats route admits admin bits without an assignment.
 */
import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify from 'fastify';
import { prisma } from '../db.js';
import { nodeRoutes } from '../routes/nodes.js';
import { resolvePrincipal } from '../lib/rbac/resolver.js';
import { compilePrincipal } from '../lib/rbac/compile.js';
import { nanoid } from 'nanoid';

let testLocationId: string;
let testNodeId: string;
let plainUserId: string;
let assignedUserId: string;
let assignedRoleId: string;
let adminWriteUserId: string;
let adminWriteRoleId: string;
let allocationUserId: string;
let allocationRoleId: string;
let otherNodeId: string;
let panelCreatorUserId: string;
let panelCreatorRoleId: string;

function buildTestApp(userId: string, permissions: string[], overrides: Record<string, any> = {}) {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: any, _reply: any) => {
    request.user = {
      userId,
      email: 'gates-test@example.com',
      username: 'gates-test',
      permissions,
      ...overrides,
    };
  });
  app.decorate('wsGateway', {
    pushToAdminSubscribers: () => {},
    pushToGlobalSubscribers: () => {},
    sendToAgent: async () => true,
    requestFromAgent: async () => ({ success: true }),
    relayBackupStream: async () => {},
    getDiscoveredContainers: () => [],
  } as any);
  return app;
}

async function injectAs(
  userId: string,
  permissions: string[],
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH',
  url: string,
  payload?: Record<string, any>,
  overrides: Record<string, any> = {},
) {
  const app = buildTestApp(userId, permissions, overrides);
  await app.register(nodeRoutes, { prefix: '/api/nodes' });
  const res = await app.inject({
    method,
    url,
    ...(payload !== undefined ? { payload: payload as any } : {}),
  });
  await app.close();
  return res;
}

beforeAll(async () => {
  const location = await prisma.location.create({
    data: { name: `gates-location-${nanoid(8)}` },
  });
  testLocationId = location.id;

  const node = await prisma.node.create({
    data: {
      name: `gates-node-${nanoid(8)}`,
      hostname: 'gates-host',
      publicAddress: '10.99.0.1',
      secret: `gates-${nanoid(12)}`,
      maxMemoryMb: 8192,
      maxCpuCores: 4,
      locationId: testLocationId,
    },
  });
  testNodeId = node.id;

  const plain = await prisma.user.create({
    data: {
      email: `gates-plain-${nanoid(8)}@example.com`,
      username: `gatesplain${nanoid(4)}`,
      name: 'Gates Plain',
      emailVerified: true,
    },
  });
  plainUserId = plain.id;

  const assignedRole = await prisma.role.create({
    data: { name: `gates-assigned-${nanoid(8)}`, permissions: ['node.update'] },
  });
  assignedRoleId = assignedRole.id;
  const assigned = await prisma.user.create({
    data: {
      email: `gates-assigned-${nanoid(8)}@example.com`,
      username: `gatesassign${nanoid(4)}`,
      name: 'Gates Assigned',
      emailVerified: true,
      roles: { connect: { id: assignedRoleId } },
    },
  });
  assignedUserId = assigned.id;
  await prisma.nodeAssignment.create({
    data: { nodeId: testNodeId, userId: assignedUserId, assignedBy: plainUserId },
  });

  const adminWriteRole = await prisma.role.create({
    data: { name: `gates-admin-${nanoid(8)}`, permissions: ['admin.write'] },
  });
  adminWriteRoleId = adminWriteRole.id;
  const adminWrite = await prisma.user.create({
    data: {
      email: `gates-admin-${nanoid(8)}@example.com`,
      username: `gatesadmin${nanoid(4)}`,
      name: 'Gates Admin',
      emailVerified: true,
      roles: { connect: { id: adminWriteRoleId } },
    },
  });
  adminWriteUserId = adminWrite.id;

  const allocationRole = await prisma.role.create({
    data: {
      name: `gates-allocation-${nanoid(8)}`,
      permissions: ['node.read', 'node.manage_allocation'],
    },
  });
  allocationRoleId = allocationRole.id;
  const allocationUser = await prisma.user.create({
    data: {
      email: `gates-allocation-${nanoid(8)}@example.com`,
      username: `gatesalloc${nanoid(4)}`,
      name: 'Gates Allocation',
      emailVerified: true,
      roles: { connect: { id: allocationRoleId } },
    },
  });
  allocationUserId = allocationUser.id;
  await prisma.nodeAssignment.create({
    data: { nodeId: testNodeId, userId: allocationUserId, assignedBy: plainUserId },
  });

  const otherNode = await prisma.node.create({
    data: {
      name: `gates-other-node-${nanoid(8)}`,
      hostname: 'gates-other-host',
      publicAddress: '10.99.0.2',
      secret: `gates-${nanoid(12)}`,
      maxMemoryMb: 8192,
      maxCpuCores: 4,
      locationId: testLocationId,
    },
  });
  otherNodeId = otherNode.id;

  const panelCreatorRole = await prisma.role.create({
    data: { name: `gates-panel-creator-${nanoid(8)}`, permissions: ['server.create'] },
  });
  panelCreatorRoleId = panelCreatorRole.id;
  const panelCreator = await prisma.user.create({
    data: {
      email: `gates-panel-creator-${nanoid(8)}@example.com`,
      username: `gatescreator${nanoid(4)}`,
      name: 'Gates Panel Creator',
      emailVerified: true,
      roles: { connect: { id: panelCreatorRoleId } },
    },
  });
  panelCreatorUserId = panelCreator.id;
});

afterAll(async () => {
  await prisma.deploymentToken.deleteMany({ where: { nodeId: testNodeId } }).catch(() => {});
  await prisma.apikey.deleteMany({ where: { name: `agent-${testNodeId.slice(0, 8)}` } }).catch(() => {});
  await prisma.nodeAssignment.deleteMany({ where: { nodeId: { in: [testNodeId, otherNodeId] } } }).catch(() => {});
  await prisma.nodeAllocation.deleteMany({ where: { nodeId: { in: [testNodeId, otherNodeId] } } }).catch(() => {});
  if (testNodeId) await prisma.node.delete({ where: { id: testNodeId } }).catch(() => {});
  if (otherNodeId) await prisma.node.delete({ where: { id: otherNodeId } }).catch(() => {});
  for (const id of [plainUserId, assignedUserId, adminWriteUserId, allocationUserId, panelCreatorUserId]) {
    if (id) await prisma.user.delete({ where: { id } }).catch(() => {});
  }
  for (const id of [assignedRoleId, adminWriteRoleId, allocationRoleId, panelCreatorRoleId]) {
    if (id) await prisma.role.delete({ where: { id } }).catch(() => {});
  }
  if (testLocationId) await prisma.location.delete({ where: { id: testLocationId } }).catch(() => {});
});

describe('nodes permission gates (hasGrant)', () => {
  it('rejects a caller with no permissions', async () => {
    const res = await injectAs(plainUserId, [], 'GET', '/api/nodes');
    expect(res.statusCode).toBe(403);
  });

  it('admits admin.read, admin.write and "*" through the admin gate', async () => {
    for (const perms of [['admin.read'], ['admin.write'], ['*']]) {
      const res = await injectAs(plainUserId, perms, 'GET', '/api/nodes');
      expect(res.statusCode).toBe(200);
    }
  });

  it('node.read alone does not read a node the caller cannot access', async () => {
    const res = await injectAs(plainUserId, ['node.read'], 'GET', `/api/nodes/${testNodeId}`);
    expect(res.statusCode).toBe(403);
  });

  it('admin.read reads node detail without an assignment', async () => {
    const res = await injectAs(plainUserId, ['admin.read'], 'GET', `/api/nodes/${testNodeId}`);
    expect(res.statusCode).toBe(200);
  });

  it('a node assignment scopes node.read holders to the node', async () => {
    const res = await injectAs(assignedUserId, ['node.read'], 'GET', `/api/nodes/${testNodeId}`);
    expect(res.statusCode).toBe(200);
  });
});

describe('node stats gate', () => {
  it('requires node.view_stats (node.read is not enough)', async () => {
    const res = await injectAs(plainUserId, ['node.read'], 'GET', `/api/nodes/${testNodeId}/stats`);
    expect(res.statusCode).toBe(403);
  });

  it('admin.read reads stats without an assignment', async () => {
    const res = await injectAs(plainUserId, ['admin.read'], 'GET', `/api/nodes/${testNodeId}/stats`);
    expect(res.statusCode).toBe(200);
  });

  it('node.view_stats with a node assignment reads stats', async () => {
    const res = await injectAs(assignedUserId, ['node.view_stats'], 'GET', `/api/nodes/${testNodeId}/stats`);
    expect(res.statusCode).toBe(200);
  });
});

describe('node write scoping', () => {
  it('node.update without node access cannot PUT a node', async () => {
    const res = await injectAs(plainUserId, ['node.update'], 'PUT', `/api/nodes/${testNodeId}`, {
      name: `gates-renamed-${nanoid(6)}`,
    });
    expect(res.statusCode).toBe(403);
  });

  it('node.update with a node assignment may PUT a node', async () => {
    const res = await injectAs(assignedUserId, ['node.update'], 'PUT', `/api/nodes/${testNodeId}`, {
      name: `gates-renamed-${nanoid(6)}`,
    });
    expect(res.statusCode).toBe(200);
  });
});

describe('agent-control cluster (node.agent_control + hasNodeScope)', () => {
  it('node.update (legacy) without node access cannot restart the agent', async () => {
    const res = await injectAs(plainUserId, ['node.update'], 'POST', `/api/nodes/${testNodeId}/agent/restart`);
    expect(res.statusCode).toBe(403);
  });

  it('node.agent_control without node access cannot restart the agent', async () => {
    const res = await injectAs(plainUserId, ['node.agent_control'], 'POST', `/api/nodes/${testNodeId}/agent/restart`);
    expect(res.statusCode).toBe(403);
  });

  it('node.agent_control with a node assignment passes the scope (offline 409, not 403)', async () => {
    const res = await injectAs(assignedUserId, ['node.agent_control'], 'POST', `/api/nodes/${testNodeId}/agent/restart`);
    expect(res.statusCode).toBe(409);
  });

  it('legacy node.update with a node assignment still controls the agent (alias window)', async () => {
    const res = await injectAs(assignedUserId, ['node.update'], 'POST', `/api/nodes/${testNodeId}/agent/restart`);
    expect(res.statusCode).toBe(409);
  });

  it('admin.write passes scope without an assignment (offline 409, not 403)', async () => {
    const res = await injectAs(adminWriteUserId, ['admin.write'], 'POST', `/api/nodes/${testNodeId}/agent/restart`);
    expect(res.statusCode).toBe(409);
  });

  it('agent status is visible to admin.read without an assignment', async () => {
    const res = await injectAs(plainUserId, ['admin.read'], 'GET', `/api/nodes/${testNodeId}/agent/status`);
    expect(res.statusCode).toBe(200);
  });

  it('agent status is node-scoped for plain node.read holders', async () => {
    const denied = await injectAs(plainUserId, ['node.read'], 'GET', `/api/nodes/${testNodeId}/agent/status`);
    expect(denied.statusCode).toBe(403);
    const allowed = await injectAs(assignedUserId, ['node.read'], 'GET', `/api/nodes/${testNodeId}/agent/status`);
    expect(allowed.statusCode).toBe(200);
  });

  it('agent config reads are node-scoped (TARGET-§2.6)', async () => {
    const denied = await injectAs(plainUserId, ['node.read'], 'GET', `/api/nodes/${testNodeId}/agent/config`);
    expect(denied.statusCode).toBe(403);
    // Scope passes; the fixture node is offline, so the agent answers 409.
    const allowed = await injectAs(plainUserId, ['admin.read'], 'GET', `/api/nodes/${testNodeId}/agent/config`);
    expect(allowed.statusCode).toBe(409);
  });
});

describe('read-route any-of expansions', () => {
  it('allocations list accepts node.read with node access', async () => {
    const denied = await injectAs(plainUserId, ['node.read'], 'GET', `/api/nodes/${testNodeId}/allocations`);
    expect(denied.statusCode).toBe(403);
    const allowed = await injectAs(assignedUserId, ['node.read'], 'GET', `/api/nodes/${testNodeId}/allocations`);
    expect(allowed.statusCode).toBe(200);
  });

  it('assignments list accepts node.read with node access', async () => {
    const denied = await injectAs(plainUserId, ['node.read'], 'GET', `/api/nodes/${testNodeId}/assignments`);
    expect(denied.statusCode).toBe(403);
    const allowed = await injectAs(assignedUserId, ['node.read'], 'GET', `/api/nodes/${testNodeId}/assignments`);
    expect(allowed.statusCode).toBe(200);
  });

  it('unregistered containers gate on node.read + node scope, not literal admin.write', async () => {
    const denied = await injectAs(plainUserId, ['node.read'], 'GET', `/api/nodes/${testNodeId}/unregistered-containers`);
    expect(denied.statusCode).toBe(403);
    const allowed = await injectAs(plainUserId, ['admin.read'], 'GET', `/api/nodes/${testNodeId}/unregistered-containers`);
    expect(allowed.statusCode).toBe(200);
  });
});

describe('server creation target inventory', () => {
  it('gives a panel-only creator minimal targets for every node', async () => {
    const res = await injectAs(panelCreatorUserId, [], 'GET', '/api/nodes/creation-targets');
    expect(res.statusCode).toBe(200);
    const nodes = res.json().data;
    expect(nodes.map((node: any) => node.id).sort()).toEqual([testNodeId, otherNodeId].sort());
    for (const node of nodes) {
      expect(node.name).toBeTruthy();
      expect(node.locationId).toBe(testLocationId);
      expect(node).not.toHaveProperty('hostname');
      expect(node).not.toHaveProperty('secret');
      expect(node).not.toHaveProperty('maxMemoryMb');
      expect(node).not.toHaveProperty('_count');
    }
  });

  it('intersects creation targets with node scope and the API-key ceiling', async () => {
    const assigned = await injectAs(assignedUserId, [], 'GET', '/api/nodes/creation-targets');
    expect(assigned.statusCode).toBe(200);
    expect(assigned.json().data.map((node: any) => node.id)).toEqual([testNodeId]);

    const narrowKey = await injectAs(
      panelCreatorUserId,
      ['node.read'],
      'GET',
      '/api/nodes/creation-targets',
      undefined,
      { apiKeyId: 'creation-target-narrow-key' },
    );
    expect(narrowKey.statusCode).toBe(200);
    expect(narrowKey.json().data).toEqual([]);

    const panelKey = await injectAs(
      panelCreatorUserId,
      ['server.create'],
      'GET',
      '/api/nodes/creation-targets',
      undefined,
      { apiKeyId: 'creation-target-panel-key' },
    );
    expect(panelKey.statusCode).toBe(200);
    expect(panelKey.json().data.map((node: any) => node.id).sort()).toEqual([testNodeId, otherNodeId].sort());

    const scopedNodeKey = await injectAs(
      assignedUserId,
      ['node.create_servers'],
      'GET',
      '/api/nodes/creation-targets',
      undefined,
      { apiKeyId: 'creation-target-node-key' },
    );
    expect(scopedNodeKey.statusCode).toBe(200);
    expect(scopedNodeKey.json().data.map((node: any) => node.id)).toEqual([testNodeId]);
  });

  it('limits creation inventory to free rows and creation-authorized callers', async () => {
    const allocation = await prisma.nodeAllocation.create({
      data: {
        nodeId: testNodeId,
        ip: '192.0.2.50',
        port: 25200,
        alias: 'creation-free',
        notes: 'administrative-only-note',
      },
    });
    try {
      const allowed = await injectAs(
        panelCreatorUserId,
        [],
        'GET',
        `/api/nodes/${testNodeId}/creation-inventory`,
      );
      expect(allowed.statusCode).toBe(200);
      const row = allowed.json().data.allocations.find((entry: any) => entry.id === allocation.id);
      expect(row).toEqual({
        id: allocation.id,
        ip: '192.0.2.50',
        port: 25200,
        alias: 'creation-free',
      });
      expect(row).not.toHaveProperty('notes');
      expect(row).not.toHaveProperty('serverId');

      const noCreate = await injectAs(
        allocationUserId,
        [],
        'GET',
        `/api/nodes/${testNodeId}/creation-inventory`,
      );
      expect(noCreate.statusCode).toBe(403);
      const wrongNode = await injectAs(
        assignedUserId,
        [],
        'GET',
        `/api/nodes/${otherNodeId}/creation-inventory`,
      );
      expect(wrongNode.statusCode).toBe(403);
      const narrowKey = await injectAs(
        panelCreatorUserId,
        ['node.read'],
        'GET',
        `/api/nodes/${testNodeId}/creation-inventory`,
        undefined,
        { apiKeyId: 'creation-inventory-narrow-key' },
      );
      expect(narrowKey.statusCode).toBe(403);

      const missingPool = await injectAs(
        panelCreatorUserId,
        [],
        'GET',
        `/api/nodes/${testNodeId}/creation-inventory/ips?networkName=missing`,
      );
      expect(missingPool.statusCode).toBe(404);
      expect(missingPool.json().code).toBe('NODE_IP_POOL_NOT_FOUND');
    } finally {
      await prisma.nodeAllocation.delete({ where: { id: allocation.id } }).catch(() => {});
    }
  });
});

describe('target-aware node allocation authorization', () => {
  it('scopes allocation reads and writes to the concrete assigned node', async () => {
    const readAllowed = await injectAs(allocationUserId, [], 'GET', `/api/nodes/${testNodeId}/allocations`);
    expect(readAllowed.statusCode).toBe(200);
    const readDenied = await injectAs(allocationUserId, [], 'GET', `/api/nodes/${otherNodeId}/allocations`);
    expect(readDenied.statusCode).toBe(403);

    const writeAllowed = await injectAs(allocationUserId, [], 'POST', `/api/nodes/${testNodeId}/allocations`, {
      ip: '192.0.2.10',
      ports: '25101',
    });
    expect(writeAllowed.statusCode).toBe(201);
    const writeDenied = await injectAs(allocationUserId, [], 'POST', `/api/nodes/${otherNodeId}/allocations`, {
      ip: '192.0.2.11',
      ports: '25102',
    });
    expect(writeDenied.statusCode).toBe(403);
  });

  it('intersects read and manage permissions independently with the API-key ceiling', async () => {
    const readKey = { apiKeyId: 'allocation-read-key' };
    const readAllowed = await injectAs(
      allocationUserId,
      ['node.read'],
      'GET',
      `/api/nodes/${testNodeId}/allocations`,
      undefined,
      readKey,
    );
    expect(readAllowed.statusCode).toBe(200);
    const readKeyWrite = await injectAs(
      allocationUserId,
      ['node.read'],
      'POST',
      `/api/nodes/${testNodeId}/allocations`,
      { ip: '192.0.2.12', ports: '25103' },
      readKey,
    );
    expect(readKeyWrite.statusCode).toBe(403);

    const manageKey = { apiKeyId: 'allocation-manage-key' };
    const manageKeyWrite = await injectAs(
      allocationUserId,
      ['node.manage_allocation'],
      'POST',
      `/api/nodes/${testNodeId}/allocations`,
      { ip: '192.0.2.13', ports: '25104' },
      manageKey,
    );
    expect(manageKeyWrite.statusCode).toBe(201);
    const manageKeyRead = await injectAs(
      allocationUserId,
      ['node.manage_allocation'],
      'GET',
      `/api/nodes/${testNodeId}/allocations`,
      undefined,
      manageKey,
    );
    expect(manageKeyRead.statusCode).toBe(403);
  });
});

describe('server-creation contract on import-server (TARGET-§2.4)', () => {
  it('server.create passes the gate (validation-blocked, not 403)', async () => {
    const res = await injectAs(plainUserId, ['server.create'], 'POST', `/api/nodes/${testNodeId}/import-server`, {});
    expect(res.statusCode).toBe(400);
  });

  it('admin.write passes the gate (validation-blocked, not 403)', async () => {
    const res = await injectAs(plainUserId, ['admin.write'], 'POST', `/api/nodes/${testNodeId}/import-server`, {});
    expect(res.statusCode).toBe(400);
  });

  it('the node-manage path (assignment + legacy node.update) passes the gate', async () => {
    const res = await injectAs(assignedUserId, ['node.update'], 'POST', `/api/nodes/${testNodeId}/import-server`, {});
    expect(res.statusCode).toBe(400);
  });

  it('node.update without node access is 403', async () => {
    const res = await injectAs(plainUserId, ['node.update'], 'POST', `/api/nodes/${testNodeId}/import-server`, {});
    expect(res.statusCode).toBe(403);
  });
});

describe('agent-key minting requires the node-manage pairing (node.server_manage)', () => {
  it('node.create alone is no longer the gate (403)', async () => {
    const res = await injectAs(plainUserId, ['node.create'], 'POST', `/api/nodes/${testNodeId}/api-key`);
    expect(res.statusCode).toBe(403);
  });

  it('node.server_manage without node access is 403', async () => {
    const res = await injectAs(plainUserId, ['node.server_manage'], 'POST', `/api/nodes/${testNodeId}/api-key`);
    expect(res.statusCode).toBe(403);
  });

  it('assignment + legacy node.update role may mint the agent key', async () => {
    const res = await injectAs(assignedUserId, ['node.update'], 'POST', `/api/nodes/${testNodeId}/api-key`);
    expect(res.statusCode).toBe(200);
    await prisma.apikey.deleteMany({ where: { name: `agent-${testNodeId.slice(0, 8)}` } }).catch(() => {});
  });

  it('write-admin may mint the deployment token', async () => {
    const res = await injectAs(adminWriteUserId, ['admin.write'], 'POST', `/api/nodes/${testNodeId}/deployment-token`);
    expect(res.statusCode).toBe(200);
    await prisma.deploymentToken.deleteMany({ where: { nodeId: testNodeId } }).catch(() => {});
    await prisma.apikey.deleteMany({ where: { name: `agent-${testNodeId.slice(0, 8)}` } }).catch(() => {});
  });
});

describe('GET /accessible widens for admin.read', () => {
  it('admin.read sees every node with wildcard semantics', async () => {
    const res = await injectAs(plainUserId, ['admin.read'], 'GET', '/api/nodes/accessible');
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.hasWildcard).toBe(true);
    expect(body.data.some((n: any) => n.id === testNodeId)).toBe(true);
  });

  it('node.read without assignment sees an empty list', async () => {
    const res = await injectAs(plainUserId, ['node.read'], 'GET', '/api/nodes/accessible');
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.hasWildcard).toBe(false);
    expect(body.data.some((n: any) => n.id === testNodeId)).toBe(false);
  });

  it('an assigned node.read holder sees the node', async () => {
    const res = await injectAs(assignedUserId, ['node.read'], 'GET', '/api/nodes/accessible');
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.data.some((n: any) => n.id === testNodeId)).toBe(true);
  });
});

describe('target-aware RoleGrant node gates', () => {
  it('allows node.update only on the granted node', async () => {
    const role = await prisma.role.create({
      data: { name: `gates-targeted-${nanoid(8)}`, permissions: [] },
    });
    const user = await prisma.user.create({
      data: {
        email: `gates-targeted-${nanoid(8)}@example.com`,
        username: `gatestargeted${nanoid(4)}`,
        name: 'Gates Targeted',
        emailVerified: true,
        roles: { connect: { id: role.id } },
      },
    });
    const otherNode = await prisma.node.create({
      data: {
        name: `gates-other-${nanoid(8)}`,
        hostname: 'gates-other-host',
        publicAddress: '10.99.0.2',
        secret: `gates-other-${nanoid(12)}`,
        maxMemoryMb: 8192,
        maxCpuCores: 4,
        locationId: testLocationId,
      },
    });
    await prisma.roleGrant.create({
      data: {
        roleId: role.id,
        scope: 'node',
        nodeId: testNodeId,
        permissions: ['node.update'],
      },
    });

    const app = buildTestApp(user.id, [], {
      rbacPrincipal: await resolvePrincipal({ userId: user.id, bypassCache: true }),
    });
    try {
      await app.register(nodeRoutes, { prefix: '/api/nodes' });
      const allowed = await app.inject({
        method: 'PUT',
        url: `/api/nodes/${testNodeId}`,
        payload: { name: `gates-targeted-renamed-${nanoid(6)}` },
      });
      const denied = await app.inject({
        method: 'PUT',
        url: `/api/nodes/${otherNode.id}`,
        payload: { name: `gates-targeted-denied-${nanoid(6)}` },
      });
      expect(allowed.statusCode).toBe(200);
      expect(denied.statusCode).toBe(403);
    } finally {
      await app.close();
      await prisma.user.delete({ where: { id: user.id } }).catch(() => {});
      await prisma.role.delete({ where: { id: role.id } }).catch(() => {});
      await prisma.node.delete({ where: { id: otherNode.id } }).catch(() => {});
    }
  });
});

describe('node import owner delegation', () => {
  it('requires user.create before importing a container for another owner', async () => {
    const user = await prisma.user.create({
      data: {
        email: `gates-import-owner-${nanoid(8)}@example.com`,
        username: `gatesimport${nanoid(4)}`,
        name: 'Gates Import Owner',
        emailVerified: true,
      },
    });
    const principal = {
      user: compilePrincipal({
        userId: user.id,
        now: new Date(),
        grants: [{
          id: 'import-create-only',
          roleId: 'import-create-only',
          scope: 'panel' as const,
          nodeId: null,
          serverId: null,
          permissions: ['server.create'],
          expiresAt: null,
        }],
      }),
      key: null,
    };
    try {
      const res = await injectAs(
        user.id,
        [],
        'POST',
        `/api/nodes/${testNodeId}/import-server`,
        {
          containerId: 'missing-container',
          name: 'Imported server',
          templateId: 'missing-template',
          ownerId: plainUserId,
        },
        { rbacPrincipal: principal },
      );
      expect(res.statusCode).toBe(403);
    } finally {
      await prisma.user.delete({ where: { id: user.id } }).catch(() => {});
    }
  });
});
