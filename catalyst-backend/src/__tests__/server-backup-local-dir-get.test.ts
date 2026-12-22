/**
 * DB-backed tests for the server GET response shape: `backupLocalDir` and
 * `effectiveBackupLocation` must reflect the per-server override, the node
 * setting, or the default — with the correct `source` label.
 *
 * Every test is self-contained: it creates its own node (with a non-default
 * serverDataDir) and server, so no test depends on another test's mutations.
 */
import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify from 'fastify';
import type { WebSocketGateway } from '../websocket/gateway.js';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { serverRoutes } from '../routes/servers.js';

let roleId = '';
let userId = '';
let locationId = '';
let templateId = '';
const createdNodeIds: string[] = [];
const createdServerIds: string[] = [];

function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request) => {
    request.user = {
      userId,
      email: 'sbld@t.com',
      username: 'sbld',
      permissions: ['*'],
    };
  });
  app.decorate('wsGateway', {
    pushToAdminSubscribers: () => {},
    pushToGlobalSubscribers: () => {},
    sendToAgent: async () => true,
    routeToClients: async () => {},
  } as unknown as WebSocketGateway);
  app.decorate('webhookService', {
    serverCreated: async () => {},
    serverDeleted: async () => {},
  });
  app.decorate('fileTunnel', {
    createTunnel: async () => ({ tunnelId: 'test-tunnel' }),
  });
  app.register(serverRoutes, { prefix: '/api/servers' });
  return app;
}

beforeAll(async () => {
  const role = await prisma.role.create({
    data: { name: `test-sbld-role-${nanoid(8)}`, permissions: ['*'] },
  });
  roleId = role.id;
  const user = await prisma.user.create({
    data: {
      email: `sbld-${nanoid(6)}@t.com`,
      username: `sbld_${nanoid(4)}`,
      name: 'sbld',
      emailVerified: true,
      roles: { connect: { id: roleId } },
    },
  });
  userId = user.id;
  const loc = await prisma.location.create({ data: { name: `test-sbld-loc-${nanoid(8)}` } });
  locationId = loc.id;
  const template = await prisma.serverTemplate.create({
    data: {
      name: `test-sbld-tpl-${nanoid(8)}`,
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
});

afterAll(async () => {
  for (const id of createdServerIds) {
    await prisma.server.delete({ where: { id } }).catch(() => {});
  }
  for (const id of createdNodeIds) {
    await prisma.server.deleteMany({ where: { nodeId: id } }).catch(() => {});
    await prisma.node.delete({ where: { id } }).catch(() => {});
  }
  if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
  if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {});
  if (roleId) await prisma.role.delete({ where: { id: roleId } }).catch(() => {});
});

/** Create a fresh node with a non-default serverDataDir, tracked for cleanup. */
async function createNode(overrides: Record<string, unknown> = {}) {
  const node = await prisma.node.create({
    data: {
      name: `sbld-node-${nanoid(8)}`,
      locationId,
      hostname: `sbld-${nanoid(6)}.example.com`,
      publicAddress: '10.0.0.40',
      secret: `s-${nanoid(16)}`,
      maxMemoryMb: 8192,
      maxCpuCores: 4,
      serverDataDir: '/srv/custom-data',
      ...overrides,
    },
  });
  createdNodeIds.push(node.id);
  return node;
}

async function createServer(nodeId: string, overrides: Record<string, unknown> = {}) {
  const server = await prisma.server.create({
    data: {
      uuid: `sbld-${nanoid(12)}`,
      name: `sbld-srv-${nanoid(8)}`,
      templateId,
      nodeId,
      locationId,
      ownerId: userId,
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      primaryPort: 25610,
      status: 'stopped',
      ...overrides,
    },
  });
  createdServerIds.push(server.id);
  return server;
}

async function getServer(id: string) {
  const app = buildApp();
  const res = await app.inject({ method: 'GET', url: `/api/servers/${id}` });
  await app.close();
  return res;
}

interface ServerGetResponse {
  data: {
    backupLocalDir: string | null;
    effectiveBackupLocation: { path: string; source: string };
  };
}

describe('GET /api/servers/:id — backupLocalDir + effectiveBackupLocation', () => {
  it('returns source "default" with the non-default serverDataDir when neither server nor node sets backupLocalDir', async () => {
    const node = await createNode({ serverDataDir: '/srv/custom-data' });
    const server = await createServer(node.id);

    const res = await getServer(server.id);
    expect(res.statusCode).toBe(200);
    const body = res.json() as ServerGetResponse;
    expect(body.data.backupLocalDir).toBeNull();
    expect(body.data.effectiveBackupLocation).toEqual({
      path: `/srv/custom-data/backups/${server.uuid}`,
      source: 'default',
    });
  });

  it('returns source "node" when only the node sets backupLocalDir', async () => {
    const node = await createNode({
      serverDataDir: '/srv/custom-data',
      backupLocalDir: '/mnt/node-backups',
    });
    const server = await createServer(node.id);

    const res = await getServer(server.id);
    expect(res.statusCode).toBe(200);
    const body = res.json() as ServerGetResponse;
    expect(body.data.backupLocalDir).toBeNull();
    expect(body.data.effectiveBackupLocation).toEqual({
      path: `/mnt/node-backups/${server.uuid}`,
      source: 'node',
    });
  });

  it('returns source "server" when the server override beats the node setting', async () => {
    const node = await createNode({
      serverDataDir: '/srv/custom-data',
      backupLocalDir: '/mnt/node-backups',
    });
    const server = await createServer(node.id, { backupLocalDir: '/mnt/server-override' });

    const res = await getServer(server.id);
    expect(res.statusCode).toBe(200);
    const body = res.json() as ServerGetResponse;
    expect(body.data.backupLocalDir).toBe('/mnt/server-override');
    expect(body.data.effectiveBackupLocation).toEqual({
      path: `/mnt/server-override/${server.uuid}`,
      source: 'server',
    });
  });

  it('falls back to source "node" when the server override is cleared', async () => {
    const node = await createNode({
      serverDataDir: '/srv/custom-data',
      backupLocalDir: '/mnt/node-backups',
    });
    const server = await createServer(node.id, { backupLocalDir: '/mnt/server-override' });
    await prisma.server.update({
      where: { id: server.id },
      data: { backupLocalDir: null },
    });

    const res = await getServer(server.id);
    expect(res.statusCode).toBe(200);
    const body = res.json() as ServerGetResponse;
    expect(body.data.backupLocalDir).toBeNull();
    expect(body.data.effectiveBackupLocation).toEqual({
      path: `/mnt/node-backups/${server.uuid}`,
      source: 'node',
    });
  });

  it('falls back to source "default" with the node serverDataDir when both overrides are cleared', async () => {
    const node = await createNode({
      serverDataDir: '/srv/custom-data',
      backupLocalDir: '/mnt/node-backups',
    });
    const server = await createServer(node.id, { backupLocalDir: '/mnt/server-override' });
    await prisma.server.update({
      where: { id: server.id },
      data: { backupLocalDir: null },
    });
    await prisma.node.update({
      where: { id: node.id },
      data: { backupLocalDir: null },
    });

    const res = await getServer(server.id);
    expect(res.statusCode).toBe(200);
    const body = res.json() as ServerGetResponse;
    expect(body.data.backupLocalDir).toBeNull();
    expect(body.data.effectiveBackupLocation).toEqual({
      path: `/srv/custom-data/backups/${server.uuid}`,
      source: 'default',
    });
  });
});
