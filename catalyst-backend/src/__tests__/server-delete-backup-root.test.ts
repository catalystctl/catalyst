/**
 * DB-backed tests for the server delete route's agent cleanup: archives under
 * a custom backup root live outside the server data dir, so delete_server
 * would not remove them. The route must send delete_backup (with backupRoot)
 * for each custom-root backup BEFORE delete_server, and must not send extra
 * delete_backup messages for default-root backups.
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
let nodeId = '';
let templateId = '';

type SentMessage = Record<string, unknown> & { type: string; backupRoot?: string };
const sent: SentMessage[] = [];

function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request) => {
    request.user = {
      userId,
      email: 'sdel@t.com',
      username: 'sdel',
      permissions: ['*'],
    };
  });
  app.decorate('wsGateway', {
    sendToAgent: async (_nodeId: string, message: Record<string, unknown>) => {
      sent.push(message as SentMessage);
      return true;
    },
    routeToClients: async () => {},
    pushToAdminSubscribers: () => {},
    pushToGlobalSubscribers: () => {},
    removeDiscoveredContainer: () => {},
    invalidateServerAccess: () => {},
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
    data: { name: `test-sdel-role-${nanoid(8)}`, permissions: ['*'] },
  });
  roleId = role.id;
  const user = await prisma.user.create({
    data: {
      email: `sdel-${nanoid(6)}@t.com`,
      username: `sdel_${nanoid(4)}`,
      name: 'sdel',
      emailVerified: true,
      roles: { connect: { id: roleId } },
    },
  });
  userId = user.id;
  const loc = await prisma.location.create({ data: { name: `sdel-loc-${nanoid(8)}` } });
  locationId = loc.id;
  const node = await prisma.node.create({
    data: {
      name: `sdel-node-${nanoid(8)}`,
      locationId,
      hostname: 'sdel.example.com',
      publicAddress: '10.0.0.80',
      secret: `s-${nanoid(16)}`,
      maxMemoryMb: 8192,
      maxCpuCores: 4,
      isOnline: true,
      serverDataDir: '/var/lib/catalyst/servers',
    },
  });
  nodeId = node.id;
  const template = await prisma.serverTemplate.create({
    data: {
      name: `sdel-tpl-${nanoid(8)}`,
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
  // Fallback cleanup: remove any servers still referencing the node (e.g. a
  // test that failed before its own finally block ran) so the node delete
  // below does not hit a foreign-key violation.
  if (nodeId) {
    await prisma.backup.deleteMany({ where: { server: { nodeId } } }).catch(() => {});
    await prisma.server.deleteMany({ where: { nodeId } }).catch(() => {});
    await prisma.node.delete({ where: { id: nodeId } }).catch(() => {});
  }
  if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
  if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {});
  if (roleId) await prisma.role.delete({ where: { id: roleId } }).catch(() => {});
});

async function createServerWithBackups(
  backups: Array<{ localRoot: string | null; name: string }>,
) {
  const server = await prisma.server.create({
    data: {
      uuid: `sdel-${nanoid(12)}`,
      name: `sdel-srv-${nanoid(8)}`,
      templateId,
      nodeId,
      locationId,
      ownerId: userId,
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      primaryPort: 25650,
      status: 'stopped',
      backupStorageMode: 'local',
      backupAllocationMb: 1024,
    },
  });

  for (const b of backups) {
    await prisma.backup.create({
      data: {
        serverId: server.id,
        name: b.name,
        path: b.localRoot
          ? `${b.localRoot}/${server.uuid}/${b.name}.tar.gz`
          : `/var/lib/catalyst/backups/${server.uuid}/${b.name}.tar.gz`,
        storageMode: 'local',
        sizeMb: 12,
        status: 'completed',
        localRoot: b.localRoot,
        metadata: {
          agentPath: b.localRoot
            ? `${b.localRoot}/${server.uuid}/${b.name}.tar.gz`
            : `/var/lib/catalyst/backups/${server.uuid}/${b.name}.tar.gz`,
        },
      },
    });
  }

  return server;
}

describe('DELETE /api/servers/:id — backupRoot on delete_backup before delete_server', () => {
  it('sends delete_backup with backupRoot for each custom-root backup before delete_server', async () => {
    const server = await createServerWithBackups([
      { localRoot: '/mnt/custom-root-a', name: 'backup-a' },
      { localRoot: '/mnt/custom-root-b', name: 'backup-b' },
      { localRoot: null, name: 'backup-default' },
    ]);

    try {
      sent.length = 0;
      const app = buildApp();
      const res = await app.inject({
        method: 'DELETE',
        url: `/api/servers/${server.id}`,
      });
      await app.close();

      expect(res.statusCode).toBe(200);

      const deleteBackupMsgs = sent.filter((m) => m.type === 'delete_backup');
      const deleteServerMsg = sent.find((m) => m.type === 'delete_server');

      // Only the two custom-root backups get a delete_backup; the default-root
      // backup is inside the server data dir and delete_server handles it.
      expect(deleteBackupMsgs).toHaveLength(2);
      expect(deleteServerMsg).toBeTruthy();

      // Each delete_backup carries the row's localRoot as backupRoot.
      const roots = deleteBackupMsgs.map((m) => m.backupRoot).sort();
      expect(roots).toEqual(['/mnt/custom-root-a', '/mnt/custom-root-b']);

      // All delete_backup messages come before delete_server.
      const deleteServerIdx = sent.indexOf(deleteServerMsg!);
      for (const msg of deleteBackupMsgs) {
        expect(sent.indexOf(msg)).toBeLessThan(deleteServerIdx);
      }
    } finally {
      // The server row is cascade-deleted by the route; clean up any leftovers.
      await prisma.backup.deleteMany({ where: { serverId: server.id } }).catch(() => {});
      await prisma.server.delete({ where: { id: server.id } }).catch(() => {});
    }
  });

  it('sends no delete_backup at all when every backup uses the default root', async () => {
    const server = await createServerWithBackups([
      { localRoot: null, name: 'backup-default-1' },
      { localRoot: null, name: 'backup-default-2' },
    ]);

    try {
      sent.length = 0;
      const app = buildApp();
      const res = await app.inject({
        method: 'DELETE',
        url: `/api/servers/${server.id}`,
      });
      await app.close();

      expect(res.statusCode).toBe(200);

      const deleteBackupMsgs = sent.filter((m) => m.type === 'delete_backup');
      const deleteServerMsg = sent.find((m) => m.type === 'delete_server');

      expect(deleteBackupMsgs).toHaveLength(0);
      expect(deleteServerMsg).toBeTruthy();
      expect('backupRoot' in deleteServerMsg!).toBe(false);
    } finally {
      await prisma.backup.deleteMany({ where: { serverId: server.id } }).catch(() => {});
      await prisma.server.delete({ where: { id: server.id } }).catch(() => {});
    }
  });

  it('sends no delete_backup when the server has no backups', async () => {
    const server = await createServerWithBackups([]);

    try {
      sent.length = 0;
      const app = buildApp();
      const res = await app.inject({
        method: 'DELETE',
        url: `/api/servers/${server.id}`,
      });
      await app.close();

      expect(res.statusCode).toBe(200);

      const deleteBackupMsgs = sent.filter((m) => m.type === 'delete_backup');
      const deleteServerMsg = sent.find((m) => m.type === 'delete_server');

      expect(deleteBackupMsgs).toHaveLength(0);
      expect(deleteServerMsg).toBeTruthy();
    } finally {
      await prisma.server.delete({ where: { id: server.id } }).catch(() => {});
    }
  });
});
