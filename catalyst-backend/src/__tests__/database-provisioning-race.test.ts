import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Fastify from 'fastify';
import { nanoid } from 'nanoid';

// Mock the remote database host so the quota/locking logic is exercised
// without a real MySQL/PostgreSQL server (audit finding 8).
const provisionMock = vi.fn(async (..._args: any[]) => {});
const dropMock = vi.fn(async (..._args: any[]) => {});
vi.mock('../services/mysql.js', () => ({
  provisionDatabase: (...args: any[]) => provisionMock(...args),
  dropDatabase: (...args: any[]) => dropMock(...args),
  rotateDatabasePassword: vi.fn(async () => {}),
  DatabaseProvisioningError: class DatabaseProvisioningError extends Error {
    statusCode = 500;
  },
}));

import { prisma } from '../db.js';
import { serverDatabasesRoutes } from '../routes/servers/databases.js';

let roleId = '';
let userId = '';
let locationId = '';
let nodeId = '';
let templateId = '';
let serverId = '';
let hostId = '';
const previousEncryptionKey = process.env.BACKUP_CREDENTIALS_ENCRYPTION_KEY;

function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: any) => {
    request.user = { userId, email: 'db@t.com', username: 'db', permissions: ['*'] };
  });
  app.decorate('wsGateway', {
    pushToAdminSubscribers: () => {},
    pushToGlobalSubscribers: () => {},
    routeToClients: async () => {},
  } as any);
  app.register(serverDatabasesRoutes, { prefix: '/api/servers' });
  return app;
}

beforeAll(async () => {
  // Database passwords are encrypted at rest; provide a throwaway 32-byte
  // base64 key for this test process.
  process.env.BACKUP_CREDENTIALS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
  const role = await prisma.role.create({
    data: { name: `test-dbrace-role-${nanoid(8)}`, permissions: ['*'] },
  });
  roleId = role.id;
  const user = await prisma.user.create({
    data: {
      email: `dbrace-${nanoid(6)}@t.com`,
      username: `db_${nanoid(4)}`,
      name: 'db',
      emailVerified: true,
      roles: { connect: { id: roleId } },
    },
  });
  userId = user.id;
  const loc = await prisma.location.create({ data: { name: `dbrace-loc-${nanoid(8)}` } });
  locationId = loc.id;
  const node = await prisma.node.create({
    data: {
      name: `dbrace-node-${nanoid(8)}`,
      locationId,
      hostname: 'dbrace.example.com',
      publicAddress: '10.0.0.101',
      secret: `s-${nanoid(16)}`,
      maxMemoryMb: 1024,
      maxCpuCores: 1,
    },
  });
  nodeId = node.id;
  const template = await prisma.serverTemplate.create({
    data: {
      name: `dbrace-tpl-${nanoid(8)}`,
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
      uuid: `dbrace-${nanoid(12)}`,
      name: `dbrace-srv-${nanoid(8)}`,
      templateId,
      nodeId,
      locationId,
      ownerId: userId,
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      primaryPort: 25640,
      status: 'stopped',
      databaseAllocation: 1,
    },
  });
  serverId = server.id;
  const host = await prisma.databaseHost.create({
    data: {
      name: `dbrace-host-${nanoid(8)}`,
      host: 'db.invalid',
      port: 3306,
      username: 'root',
      password: 'pw',
    },
  });
  hostId = host.id;
});

afterAll(async () => {
  if (previousEncryptionKey === undefined) delete process.env.BACKUP_CREDENTIALS_ENCRYPTION_KEY;
  else process.env.BACKUP_CREDENTIALS_ENCRYPTION_KEY = previousEncryptionKey;
  await prisma.auditLog.deleteMany({ where: { resourceId: serverId } }).catch(() => {});
  await prisma.serverDatabase.deleteMany({ where: { serverId } }).catch(() => {});
  if (hostId) await prisma.databaseHost.delete({ where: { id: hostId } }).catch(() => {});
  if (serverId) await prisma.server.delete({ where: { id: serverId } }).catch(() => {});
  if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  if (nodeId) await prisma.node.delete({ where: { id: nodeId } }).catch(() => {});
  if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
  if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {});
  if (roleId) await prisma.role.delete({ where: { id: roleId } }).catch(() => {});
});

describe('concurrent database provisioning respects allocation', () => {
  it('serializes concurrent creates so only one database is provisioned when allocation is 1', async () => {
    provisionMock.mockClear();
    dropMock.mockClear();
    const app = buildApp();
    const [a, b] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/servers/${serverId}/databases`,
        payload: { name: `racea_${nanoid(4)}`, hostId },
      }),
      app.inject({
        method: 'POST',
        url: `/api/servers/${serverId}/databases`,
        payload: { name: `raceb_${nanoid(4)}`, hostId },
      }),
    ]);
    await app.close();
    const statuses = [a.statusCode, b.statusCode].sort((x, y) => x - y);
    expect(statuses).toEqual([201, 409]);
    const failed = a.statusCode === 409 ? a : b;
    expect(failed.json().code).toBe('DATABASE_LIMIT_REACHED');
    // Only the winner provisioned a remote database; nothing orphaned.
    expect(provisionMock).toHaveBeenCalledTimes(1);
    expect(dropMock).not.toHaveBeenCalled();
    expect(await prisma.serverDatabase.count({ where: { serverId } })).toBe(1);
  });
});
