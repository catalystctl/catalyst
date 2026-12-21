import 'dotenv/config';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import type { FastifyRequest } from 'fastify';
import type { WebSocketGateway } from '../websocket/gateway.js';
import { nanoid } from 'nanoid';

import { prisma } from '../db.js';
import { dashboardRoutes, __resetDashboardCachesForTests } from '../routes/dashboard.js';
import { registerAdminServersRoutes } from '../routes/admin/servers.js';
import { nodeRoutes } from '../routes/nodes.js';
import { invalidateNodeListCache } from '../routes/nodes/shared.js';
import { compileKey, compilePrincipal } from '../lib/rbac/compile.js';
import { flattenPrincipalForLegacy } from '../lib/rbac/principal.js';
import type { GrantRow, GrantScope, Principal } from '../lib/rbac/types.js';

let viewerId: string;
let otherViewerId: string;
let ownerId: string;
let locationId: string;
let templateId: string;
let nodeAId: string;
let nodeBId: string;
let serverAId: string;
let serverBId: string;
let serverCId: string;
let alertAId: string;
let alertBId: string;

function grant(
  id: string,
  scope: GrantScope,
  permissions: string[],
  target: { nodeId?: string | null; serverId?: string | null } = {},
): GrantRow {
  return {
    id,
    roleId: `dashboard-test-${id}`,
    scope,
    nodeId: target.nodeId ?? null,
    serverId: target.serverId ?? null,
    permissions,
    expiresAt: null,
  };
}

function principalFor(
  userId: string,
  grants: GrantRow[],
  key?: { id: string; grants: GrantRow[]; allPermissions?: boolean },
): Principal {
  const now = new Date();
  return {
    user: compilePrincipal({ userId, now, grants }),
    key: key === undefined ? null : {
      allPermissions: key.allPermissions ?? false,
      compiled: compileKey({ id: key.id, now, allPermissions: key.allPermissions ?? false, grants: key.grants }),
    },
  };
}

async function inject(
  userId: string,
  principal: Principal,
  path: string,
  apiKeyId: string | null = null,
) {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: FastifyRequest) => {
    request.user = {
      userId,
      email: 'dashboard-rbac@example.com',
      username: 'dashboard-rbac',
      ...(apiKeyId === null ? {} : { apiKeyId }),
      permissions: flattenPrincipalForLegacy(principal),
      rbacPrincipal: principal,
    };
  });
  await app.register(dashboardRoutes, { prefix: '/api/dashboard' });
  try {
    return await app.inject({ method: 'GET', url: `/api/dashboard${path}` });
  } finally {
    await app.close();
  }
}

async function injectAdmin(
  userId: string,
  principal: Principal,
  path: string,
  apiKeyId: string | null = null,
) {
  const app = Fastify({ logger: false });
  const authenticate = async (request: FastifyRequest) => {
    request.user = {
      userId,
      email: 'dashboard-rbac@example.com',
      username: 'dashboard-rbac',
      ...(apiKeyId === null ? {} : { apiKeyId }),
      permissions: flattenPrincipalForLegacy(principal),
      rbacPrincipal: principal,
    };
  };
  await registerAdminServersRoutes(app, {
    authenticate,
    isSuspensionEnforced: () => true,
    isSuspensionDeleteBlocked: () => false,
    checkPerm: () => false,
    checkAnyPerm: () => false,
    canManageUsers: () => false,
    pushUserUpdated: () => {},
  });
  try {
    return await app.inject({ method: 'GET', url: path });
  } finally {
    await app.close();
  }
}

async function injectNodes(
  userId: string,
  principal: Principal,
  path: string,
  apiKeyId: string | null = null,
) {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: FastifyRequest) => {
    request.user = {
      userId,
      email: 'dashboard-rbac@example.com',
      username: 'dashboard-rbac',
      ...(apiKeyId === null ? {} : { apiKeyId }),
      permissions: flattenPrincipalForLegacy(principal),
      rbacPrincipal: principal,
    };
  });
  app.decorate('wsGateway', {
    pushToAdminSubscribers: () => {},
    pushToGlobalSubscribers: () => {},
    sendToAgent: async () => true,
    requestFromAgent: async () => ({ success: true }),
    relayBackupStream: async () => {},
    getDiscoveredContainers: () => [],
  } as unknown as WebSocketGateway);
  await app.register(nodeRoutes, { prefix: '/api/nodes' });
  try {
    return await app.inject({ method: 'GET', url: `/api/nodes${path}` });
  } finally {
    await app.close();
  }
}

beforeAll(async () => {
  const viewer = await prisma.user.create({
    data: {
      email: `dashboard-rbac-viewer-${nanoid(8)}@example.com`,
      username: `dashrbacv${nanoid(5)}`,
      name: 'Dashboard RBAC Viewer',
      emailVerified: true,
    },
  });
  const otherViewer = await prisma.user.create({
    data: {
      email: `dashboard-rbac-other-${nanoid(8)}@example.com`,
      username: `dashrbaco${nanoid(5)}`,
      name: 'Dashboard RBAC Other',
      emailVerified: true,
    },
  });
  const owner = await prisma.user.create({
    data: {
      email: `dashboard-rbac-owner-${nanoid(8)}@example.com`,
      username: `dashrbacow${nanoid(5)}`,
      name: 'Dashboard RBAC Owner',
      emailVerified: true,
    },
  });
  viewerId = viewer.id;
  otherViewerId = otherViewer.id;
  ownerId = owner.id;

  const location = await prisma.location.create({
    data: { name: `dashboard-rbac-location-${nanoid(8)}` },
  });
  locationId = location.id;

  const nodeA = await prisma.node.create({
    data: {
      name: `dashboard-rbac-node-a-${nanoid(8)}`,
      locationId,
      hostname: 'dashboard-rbac-a.example.com',
      publicAddress: '10.80.0.1',
      secret: `dashboard-rbac-a-${nanoid(12)}`,
      maxMemoryMb: 4096,
      maxCpuCores: 4,
      isOnline: true,
    },
  });
  const nodeB = await prisma.node.create({
    data: {
      name: `dashboard-rbac-node-b-${nanoid(8)}`,
      locationId,
      hostname: 'dashboard-rbac-b.example.com',
      publicAddress: '10.80.0.2',
      secret: `dashboard-rbac-b-${nanoid(12)}`,
      maxMemoryMb: 8192,
      maxCpuCores: 8,
      isOnline: true,
    },
  });
  nodeAId = nodeA.id;
  nodeBId = nodeB.id;

  const base = Date.now();
  for (const [nodeId, rxMb] of [[nodeAId, 100], [nodeBId, 300]] as const) {
    await prisma.nodeMetrics.createMany({
      data: [
        {
          nodeId,
          cpuPercent: 25,
          memoryUsageMb: 1024,
          memoryTotalMb: 4096,
          diskUsageMb: 512,
          diskTotalMb: 4096,
          networkRxBytes: 0,
          networkTxBytes: 0,
          containerCount: 1,
          timestamp: new Date(base - 1000),
        },
        {
          nodeId,
          cpuPercent: 25,
          memoryUsageMb: 1024,
          memoryTotalMb: 4096,
          diskUsageMb: 512,
          diskTotalMb: 4096,
          networkRxBytes: rxMb * 1024 * 1024,
          networkTxBytes: 0,
          containerCount: 1,
          timestamp: new Date(base),
        },
      ],
    });
  }

  const template = await prisma.serverTemplate.create({
    data: {
      name: `dashboard-rbac-template-${nanoid(8)}`,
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
  });
  templateId = template.id;

  const serverA = await prisma.server.create({
    data: {
      uuid: `dashboard-rbac-a-${nanoid(12)}`,
      name: `dashboard-rbac-server-a-${nanoid(8)}`,
      templateId,
      nodeId: nodeAId,
      locationId,
      ownerId,
      status: 'running',
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      primaryPort: 25601,
    },
  });
  const serverB = await prisma.server.create({
    data: {
      uuid: `dashboard-rbac-b-${nanoid(12)}`,
      name: `dashboard-rbac-server-b-${nanoid(8)}`,
      templateId,
      nodeId: nodeBId,
      locationId,
      ownerId,
      status: 'stopped',
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      primaryPort: 25602,
    },
  });
  const serverC = await prisma.server.create({
    data: {
      uuid: `dashboard-rbac-c-${nanoid(12)}`,
      name: `dashboard-rbac-server-c-${nanoid(8)}`,
      templateId,
      nodeId: nodeAId,
      locationId,
      ownerId,
      status: 'stopped',
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      primaryPort: 25603,
    },
  });
  serverAId = serverA.id;
  serverBId = serverB.id;
  serverCId = serverC.id;

  const alertA = await prisma.alert.create({
    data: {
      userId: ownerId,
      serverId: serverAId,
      type: 'server_crashed',
      severity: 'critical',
      title: 'Dashboard RBAC alert A',
      message: 'Dashboard RBAC alert A',
    },
  });
  const alertB = await prisma.alert.create({
    data: {
      userId: ownerId,
      serverId: serverBId,
      type: 'server_crashed',
      severity: 'critical',
      title: 'Dashboard RBAC alert B',
      message: 'Dashboard RBAC alert B',
      resolved: true,
    },
  });
  alertAId = alertA.id;
  alertBId = alertB.id;
});

afterAll(async () => {
  for (const id of [alertAId, alertBId]) {
    if (id) await prisma.alert.delete({ where: { id } }).catch(() => {});
  }
  for (const id of [serverAId, serverBId, serverCId]) {
    if (id) await prisma.server.delete({ where: { id } }).catch(() => {});
  }
  if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  for (const id of [nodeAId, nodeBId]) {
    if (id) await prisma.node.delete({ where: { id } }).catch(() => {});
  }
  for (const id of [viewerId, otherViewerId, ownerId]) {
    if (id) await prisma.user.delete({ where: { id } }).catch(() => {});
  }
  if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
});

beforeEach(() => {
  __resetDashboardCachesForTests();
  invalidateNodeListCache();
});

describe('dashboard attached-principal target scoping', () => {
  it('counts only servers visible through the targeted grant', async () => {
    const principal = principalFor(viewerId, [
      grant('server-a-read', 'server', ['server.read'], { serverId: serverAId }),
    ]);
    const res = await inject(viewerId, principal, '/stats');
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ servers: 1, serversOnline: 1, nodes: 1, nodesOnline: 1, alerts: 0 });
  });

  it('does not turn a targeted node read into fleet-wide node counts', async () => {
    const principal = principalFor(viewerId, [
      grant('node-a-read', 'node', ['node.read'], { nodeId: nodeAId }),
    ]);
    const res = await inject(viewerId, principal, '/stats');
    expect(res.statusCode).toBe(200);
    expect(res.json().data.nodes).toBe(1);
    expect(res.json().data.nodesOnline).toBe(1);
  });

  it('counts only alerts on servers with alert.read', async () => {
    const principal = principalFor(viewerId, [
      grant('server-a-alert', 'server', ['alert.read'], { serverId: serverAId }),
    ]);
    const res = await inject(viewerId, principal, '/stats');
    expect(res.statusCode).toBe(200);
    expect(res.json().data.alerts).toBe(1);
    expect(res.json().data.alertsUnacknowledged).toBe(1);
  });

  it('does not let a scoped key inherit ownership of every alert', async () => {
    const principal = principalFor(
      ownerId,
      [],
      {
        id: 'dashboard-owner-key-a',
        grants: [grant('owner-key-alert-a', 'server', ['alert.read'], { serverId: serverAId })],
      },
    );
    const res = await inject(ownerId, principal, '/stats', 'dashboard-owner-key-a');
    expect(res.statusCode).toBe(200);
    expect(res.json().data.alerts).toBe(1);
    expect(res.json().data.alertsUnacknowledged).toBe(1);
  });

  it('aggregates resources only on nodes covered by the key and user', async () => {
    const principal = principalFor(
      viewerId,
      [grant('all-nodes-read', 'node', ['node.read'], { nodeId: null })],
      {
        id: 'dashboard-key-a',
        grants: [grant('key-node-a', 'node', ['node.read'], { nodeId: nodeAId })],
      },
    );
    const res = await inject(viewerId, principal, '/resources', 'dashboard-key-a');
    expect(res.statusCode).toBe(200);
    expect(res.json().data.networkThroughput).toBe(100);
  });

  it('separates cached stats for different targeted scopes on one user', async () => {
    const first = principalFor(viewerId, [
      grant('cache-server-a', 'server', ['server.read'], { serverId: serverAId }),
    ]);
    const second = principalFor(viewerId, [
      grant('cache-server-b', 'server', ['server.read'], { serverId: serverBId }),
    ]);
    const firstRes = await inject(viewerId, first, '/stats');
    const secondRes = await inject(viewerId, second, '/stats');
    expect(firstRes.json().data.serversOnline).toBe(1);
    expect(secondRes.json().data.serversOnline).toBe(0);
  });

  it('separates cached resources for different viewers', async () => {
    const viewerPrincipal = principalFor(viewerId, [
      grant('viewer-node-a', 'node', ['node.read'], { nodeId: nodeAId }),
    ]);
    const otherPrincipal = principalFor(otherViewerId, [
      grant('other-node-b', 'node', ['node.read'], { nodeId: nodeBId }),
    ]);
    const first = await inject(viewerId, viewerPrincipal, '/resources');
    const second = await inject(otherViewerId, otherPrincipal, '/resources');
    expect(first.json().data.networkThroughput).toBe(100);
    expect(second.json().data.networkThroughput).toBe(300);
  });
});

describe('admin inventory attached-principal scoping', () => {
  it('lists only nodes covered by a targeted node.read grant', async () => {
    const principal = principalFor(viewerId, [
      grant('admin-node-a', 'node', ['node.read'], { nodeId: nodeAId }),
    ]);
    const res = await injectAdmin(viewerId, principal, '/nodes');
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      nodes: Array<{ id: string; servers: Array<{ id: string }>; _count: { servers: number } }>;
    };
    expect(body.nodes.map((node) => node.id)).toEqual([nodeAId]);
    expect(body.nodes[0].servers.map((server) => server.id)).toEqual(
      expect.arrayContaining([serverAId, serverCId]),
    );
    expect(body.nodes[0].servers).toHaveLength(2);
    expect(body.nodes[0]._count.servers).toBe(2);
  });

  it('lists and paginates only servers covered by a targeted server.read grant', async () => {
    const principal = principalFor(viewerId, [
      grant('admin-server-a', 'server', ['server.read'], { serverId: serverAId }),
    ]);
    const res = await injectAdmin(viewerId, principal, '/servers?page=1&limit=1');
    expect(res.statusCode).toBe(200);
    const body = res.json() as { pagination: { total: number }; servers: Array<{ id: string }> };
    expect(body.pagination.total).toBe(1);
    expect(body.servers.map((server) => server.id)).toEqual([serverAId]);
  });

  it('intersects admin inventory with the API-key target ceiling', async () => {
    const principal = principalFor(
      viewerId,
      [grant('admin-all-servers', 'node_servers', ['server.read'], { nodeId: null })],
      {
        id: 'dashboard-admin-key-a',
        grants: [grant('admin-key-server-a', 'server', ['server.read'], { serverId: serverAId })],
      },
    );
    const res = await injectAdmin(viewerId, principal, '/servers', 'dashboard-admin-key-a');
    expect(res.statusCode).toBe(200);
    expect(res.json().pagination.total).toBe(1);
    const body = res.json() as { servers: Array<{ id: string }> };
    expect(body.servers.map((server) => server.id)).toEqual([serverAId]);
  });
});

describe('node list attached-principal scoping', () => {
  it('counts only visible servers on a visible node', async () => {
    const principal = principalFor(viewerId, [
      grant('node-list-server-a', 'server', ['server.read'], { serverId: serverAId }),
    ]);
    const res = await injectNodes(viewerId, principal, '/');
    expect(res.statusCode).toBe(200);
    const nodes = (res.json() as { data: Array<{ id: string; _count: { servers: number } }> }).data;
    expect(nodes.map((node) => node.id)).toEqual([nodeAId]);
    expect(nodes[0]._count.servers).toBe(1);
  });

  it('does not reuse a node-list cache entry across targeted principals', async () => {
    const broad = principalFor(viewerId, [
      grant('node-list-broad', 'node', ['node.read'], { nodeId: nodeAId }),
    ]);
    const narrow = principalFor(viewerId, [
      grant('node-list-narrow', 'server', ['server.read'], { serverId: serverAId }),
    ]);
    const first = await injectNodes(viewerId, broad, '/');
    const second = await injectNodes(viewerId, narrow, '/');
    expect(first.json().data[0]._count.servers).toBe(2);
    expect(second.json().data[0]._count.servers).toBe(1);
  });
});
