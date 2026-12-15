/**
 * Regression (audit 01-backend-security #14): database provisioning must
 * authorize the selected DatabaseHost against the server, not just the server
 * itself. A non-admin may only use a host established for the server's node;
 * arbitrary host ids require admin.write.
 */
import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify from 'fastify';
import { prisma } from '../db.js';
import { serverDatabasesRoutes } from '../routes/servers/databases.js';
import { nanoid } from 'nanoid';

let currentUser: { userId: string; permissions: string[] } = { userId: '', permissions: [] };

function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: any) => {
    request.user = {
      userId: currentUser.userId,
      email: 'db-host-authz@example.com',
      username: 'db-host-authz',
      permissions: currentUser.permissions,
    };
  });
  app.decorate('wsGateway', {
    pushToAdminSubscribers: () => {},
    pushToGlobalSubscribers: () => {},
    routeToClients: async () => {},
  } as any);
  app.register(serverDatabasesRoutes, { prefix: '/api/servers' });
  return app;
}

const userIds: string[] = [];
const roleIds: string[] = [];
const serverIds: string[] = [];
const hostIds: string[] = [];
let locationId = '';
let nodeAId = '';
let nodeBId = '';
let templateId = '';
let targetServerId = '';
let hostNodeAId = '';
let hostNodeBId = '';

beforeAll(async () => {
  const location = await prisma.location.create({
    data: { name: `test-dbhost-loc-${nanoid(8)}` },
  });
  locationId = location.id;
  nodeAId = (
    await prisma.node.create({
      data: {
        name: `test-dbhost-node-a-${nanoid(8)}`,
        locationId,
        hostname: 'dbhost-a.example.com',
        publicAddress: '10.0.0.21',
        secret: `secret-${nanoid(16)}`,
        maxMemoryMb: 8192,
        maxCpuCores: 4,
        isOnline: true,
      },
    })
  ).id;
  nodeBId = (
    await prisma.node.create({
      data: {
        name: `test-dbhost-node-b-${nanoid(8)}`,
        locationId,
        hostname: 'dbhost-b.example.com',
        publicAddress: '10.0.0.22',
        secret: `secret-${nanoid(16)}`,
        maxMemoryMb: 8192,
        maxCpuCores: 4,
        isOnline: true,
      },
    })
  ).id;
  templateId = (
    await prisma.serverTemplate.create({
      data: {
        name: `test-dbhost-template-${nanoid(8)}`,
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

  const owner = await prisma.user.create({
    data: {
      email: `dbhost-owner-${nanoid(8)}@example.com`,
      username: `dbhostowner${nanoid(6)}`,
      name: 'owner',
      emailVerified: true,
    },
  });
  userIds.push(owner.id);
  const adminRole = await prisma.role.create({
    data: { name: `test-dbhost-admin-${nanoid(8)}`, permissions: ['admin.write'] },
  });
  roleIds.push(adminRole.id);
  const admin = await prisma.user.create({
    data: {
      email: `dbhost-admin-${nanoid(8)}@example.com`,
      username: `dbhostadmin${nanoid(6)}`,
      name: 'admin',
      emailVerified: true,
      roles: { connect: { id: adminRole.id } },
    },
  });
  userIds.push(admin.id);

  const mkServer = async (name: string, nodeId: string, port: number, ownerId: string) => {
    const server = await prisma.server.create({
      data: {
        uuid: `test-dbhost-${nanoid(12)}`,
        name: `${name}-${nanoid(6)}`,
        templateId,
        nodeId,
        locationId,
        ownerId,
        allocatedMemoryMb: 512,
        allocatedCpuCores: 1,
        primaryPort: port,
        databaseAllocation: 5,
      },
    });
    serverIds.push(server.id);
    return server.id;
  };

  targetServerId = await mkServer('target', nodeAId, 25600, owner.id);
  const siblingNodeAServer = await mkServer('sibling-a', nodeAId, 25601, owner.id);
  const serverOnNodeB = await mkServer('server-b', nodeBId, 25602, owner.id);

  hostNodeAId = (
    await prisma.databaseHost.create({
      data: {
        name: `test-dbhost-a-${nanoid(8)}`,
        host: 'db-a.example.com',
        port: 3306,
        username: 'dba',
        password: 'x',
      },
    })
  ).id;
  hostNodeBId = (
    await prisma.databaseHost.create({
      data: {
        name: `test-dbhost-b-${nanoid(8)}`,
        host: 'db-b.example.com',
        port: 3306,
        username: 'dbb',
        password: 'x',
      },
    })
  ).id;
  hostIds.push(hostNodeAId, hostNodeBId);

  await prisma.serverDatabase.create({
    data: {
      serverId: siblingNodeAServer,
      hostId: hostNodeAId,
      name: 'existing_a',
      username: 'existing_a',
      password: 'x',
    },
  });
  await prisma.serverDatabase.create({
    data: {
      serverId: serverOnNodeB,
      hostId: hostNodeBId,
      name: 'existing_b',
      username: 'existing_b',
      password: 'x',
    },
  });
});

afterAll(async () => {
  if (serverIds.length) {
    await prisma.serverDatabase.deleteMany({ where: { serverId: { in: serverIds } } }).catch(() => {});
    await prisma.server.deleteMany({ where: { id: { in: serverIds } } }).catch(() => {});
  }
  if (hostIds.length) await prisma.databaseHost.deleteMany({ where: { id: { in: hostIds } } }).catch(() => {});
  if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  if (nodeAId) await prisma.node.delete({ where: { id: nodeAId } }).catch(() => {});
  if (nodeBId) await prisma.node.delete({ where: { id: nodeBId } }).catch(() => {});
  if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
  if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  if (roleIds.length) await prisma.role.deleteMany({ where: { id: { in: roleIds } } }).catch(() => {});
});

describe('database host authorization', () => {
  it('refuses a host not established for the server node', async () => {
    const app = buildApp();
    currentUser = { userId: userIds[0], permissions: [] };
    const res = await app.inject({
      method: 'POST',
      url: `/api/servers/${targetServerId}/databases`,
      payload: { name: 'newdb', hostId: hostNodeBId },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('DATABASE_HOST_NOT_AUTHORIZED');
    await app.close();
  });

  it('lets a non-admin use a host established for the server node', async () => {
    const app = buildApp();
    currentUser = { userId: userIds[0], permissions: [] };
    const res = await app.inject({
      method: 'POST',
      url: `/api/servers/${targetServerId}/databases`,
      payload: { name: 'newdb', hostId: hostNodeAId },
    });
    expect(res.statusCode).not.toBe(403);
    expect(res.json().code).not.toBe('DATABASE_HOST_NOT_AUTHORIZED');
    await app.close();
  });

  it('lets an admin.write holder select any host', async () => {
    const app = buildApp();
    currentUser = { userId: userIds[1], permissions: ['admin.write'] };
    const res = await app.inject({
      method: 'POST',
      url: `/api/servers/${targetServerId}/databases`,
      payload: { name: 'newdb', hostId: hostNodeBId },
    });
    expect(res.statusCode).not.toBe(403);
    expect(res.json().code).not.toBe('DATABASE_HOST_NOT_AUTHORIZED');
    await app.close();
  });
});
