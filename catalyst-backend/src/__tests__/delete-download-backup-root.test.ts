/**
 * DB-backed tests for backupRoot on delete_backup (delete route + retention
 * path via deleteBackupFromStorage and the real enforceRetention job) and on
 * download_backup_start / download_backup (download route). The root sent
 * must always be the one captured on the Backup row (localRoot), never the
 * current node/server setting — a legacy row with localRoot null omits the
 * key entirely.
 */
import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify from 'fastify';
import type { WebSocketGateway } from '../websocket/gateway.js';
import { nanoid } from 'nanoid';
import pino from 'pino';
import { prisma } from '../db.js';
import { backupRoutes } from '../routes/backups.js';
import { deleteBackupFromStorage } from '../services/backup-storage.js';
import { enforceRetention } from '../services/backup-retention.js';

let roleId = '';
let userId = '';
let locationId = '';
let nodeId = '';
let templateId = '';
let serverId = '';
let serverUuid = '';

type SentMessage = Record<string, unknown> & { type: string; backupRoot?: string };
const sent: SentMessage[] = [];
const agentRequests: SentMessage[] = [];
const binaryFrames: SentMessage[] = [];

const silentLogger = pino({ enabled: false });

function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request) => {
    request.user = {
      userId,
      email: 'dbr@t.com',
      username: 'dbr',
      permissions: ['*'],
    };
  });
  app.decorate('wsGateway', {
    sendToAgent: async (_nodeId: string, message: Record<string, unknown>) => {
      sent.push(message as SentMessage);
      return true;
    },
    requestFromAgent: async (_nodeId: string, message: Record<string, unknown>) => {
      agentRequests.push(message as SentMessage);
      return { requestId: 'download-req-1', success: true };
    },
    sendBinaryToAgent: () => true,
    streamBinaryFromAgent: async (
      _nodeId: string,
      message: Record<string, unknown>,
      onChunk: (chunk: Buffer) => void,
    ) => {
      binaryFrames.push(message as SentMessage);
      onChunk(Buffer.from('fake-archive'));
    },
    routeToClients: async () => {},
    pushToAdminSubscribers: () => {},
  } as unknown as WebSocketGateway);
  app.register(backupRoutes, { prefix: '/api/servers' });
  return app;
}

beforeAll(async () => {
  const role = await prisma.role.create({
    data: { name: `test-dbr-role-${nanoid(8)}`, permissions: ['*'] },
  });
  roleId = role.id;
  const user = await prisma.user.create({
    data: {
      email: `dbr-${nanoid(6)}@t.com`,
      username: `dbr_${nanoid(4)}`,
      name: 'dbr',
      emailVerified: true,
      roles: { connect: { id: roleId } },
    },
  });
  userId = user.id;
  const loc = await prisma.location.create({ data: { name: `dbr-loc-${nanoid(8)}` } });
  locationId = loc.id;
  const node = await prisma.node.create({
    data: {
      name: `dbr-node-${nanoid(8)}`,
      locationId,
      hostname: 'dbr.example.com',
      publicAddress: '10.0.0.70',
      secret: `s-${nanoid(16)}`,
      maxMemoryMb: 8192,
      maxCpuCores: 4,
      isOnline: true,
      serverDataDir: '/var/lib/catalyst/servers',
      backupLocalDir: '/mnt/node-configured-root',
    },
  });
  nodeId = node.id;
  const template = await prisma.serverTemplate.create({
    data: {
      name: `dbr-tpl-${nanoid(8)}`,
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
      uuid: `dbr-${nanoid(12)}`,
      name: `dbr-srv-${nanoid(8)}`,
      templateId,
      nodeId,
      locationId,
      ownerId: userId,
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      primaryPort: 25640,
      status: 'stopped',
      backupStorageMode: 'local',
      backupAllocationMb: 1024,
    },
  });
  serverId = server.id;
  serverUuid = server.uuid;
});

afterAll(async () => {
  if (serverId) {
    await prisma.backup.deleteMany({ where: { serverId } }).catch(() => {});
    await prisma.server.delete({ where: { id: serverId } }).catch(() => {});
  }
  if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  if (nodeId) await prisma.node.delete({ where: { id: nodeId } }).catch(() => {});
  if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
  if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {});
  if (roleId) await prisma.role.delete({ where: { id: roleId } }).catch(() => {});
});

describe('DELETE /:serverId/backups/:backupId — delete_backup.backupRoot', () => {
  it('sends delete_backup.backupRoot equal to the row localRoot', async () => {
    const backup = await prisma.backup.create({
      data: {
        serverId,
        name: `del-${nanoid(6)}`,
        path: `/mnt/backup-root/${serverUuid}/archive.tar.gz`,
        storageMode: 'local',
        sizeMb: 12,
        status: 'completed',
        localRoot: '/mnt/backup-root',
        metadata: { agentPath: `/mnt/backup-root/${serverUuid}/archive.tar.gz` },
      },
    });

    try {
      sent.length = 0;
      const app = buildApp();
      const res = await app.inject({
        method: 'DELETE',
        url: `/api/servers/${serverId}/backups/${backup.id}`,
      });
      await app.close();

      expect(res.statusCode).toBe(200);
      const deleteMsg = sent.find((m) => m.type === 'delete_backup');
      expect(deleteMsg).toBeTruthy();
      expect(deleteMsg?.backupRoot).toBe('/mnt/backup-root');
    } finally {
      await prisma.backup.deleteMany({ where: { id: backup.id } }).catch(() => {});
    }
  });

  it('omits backupRoot for a legacy row (localRoot null) even when the node has a root configured', async () => {
    const backup = await prisma.backup.create({
      data: {
        serverId,
        name: `legacy-${nanoid(6)}`,
        path: `/var/lib/catalyst/backups/${serverUuid}/archive.tar.gz`,
        storageMode: 'local',
        sizeMb: 12,
        status: 'completed',
        localRoot: null,
        metadata: { agentPath: `/var/lib/catalyst/backups/${serverUuid}/archive.tar.gz` },
      },
    });

    try {
      sent.length = 0;
      const app = buildApp();
      const res = await app.inject({
        method: 'DELETE',
        url: `/api/servers/${serverId}/backups/${backup.id}`,
      });
      await app.close();

      expect(res.statusCode).toBe(200);
      const deleteMsg = sent.find((m) => m.type === 'delete_backup');
      expect(deleteMsg).toBeTruthy();
      expect('backupRoot' in deleteMsg!).toBe(false);
    } finally {
      await prisma.backup.deleteMany({ where: { id: backup.id } }).catch(() => {});
    }
  });
});

describe('deleteBackupFromStorage (retention path) — delete_backup.backupRoot', () => {
  it('sends delete_backup.backupRoot equal to the row localRoot', async () => {
    const backup = await prisma.backup.create({
      data: {
        serverId,
        name: `ret-${nanoid(6)}`,
        path: `/mnt/retention-root/${serverUuid}/archive.tar.gz`,
        storageMode: 'local',
        sizeMb: 12,
        status: 'completed',
        localRoot: '/mnt/retention-root',
        metadata: { agentPath: `/mnt/retention-root/${serverUuid}/archive.tar.gz` },
      },
    });

    try {
      sent.length = 0;
      const server = await prisma.server.findUniqueOrThrow({
        where: { id: serverId },
        include: { node: true },
      });
      const gateway = {
        sendToAgent: async (_nodeId: string, message: Record<string, unknown>) => {
          sent.push(message as SentMessage);
          return true;
        },
      } as unknown as WebSocketGateway;

      await deleteBackupFromStorage(gateway, backup, {
        id: server.id,
        uuid: server.uuid,
        nodeId: server.nodeId,
        node: server.node,
      });

      const deleteMsg = sent.find((m) => m.type === 'delete_backup');
      expect(deleteMsg).toBeTruthy();
      expect(deleteMsg?.backupRoot).toBe('/mnt/retention-root');
    } finally {
      await prisma.backup.deleteMany({ where: { id: backup.id } }).catch(() => {});
    }
  });

  it('omits backupRoot for a legacy row (localRoot null)', async () => {
    const backup = await prisma.backup.create({
      data: {
        serverId,
        name: `ret-legacy-${nanoid(6)}`,
        path: `/var/lib/catalyst/backups/${serverUuid}/archive.tar.gz`,
        storageMode: 'local',
        sizeMb: 12,
        status: 'completed',
        localRoot: null,
        metadata: { agentPath: `/var/lib/catalyst/backups/${serverUuid}/archive.tar.gz` },
      },
    });

    try {
      sent.length = 0;
      const server = await prisma.server.findUniqueOrThrow({
        where: { id: serverId },
        include: { node: true },
      });
      const gateway = {
        sendToAgent: async (_nodeId: string, message: Record<string, unknown>) => {
          sent.push(message as SentMessage);
          return true;
        },
      } as unknown as WebSocketGateway;

      await deleteBackupFromStorage(gateway, backup, {
        id: server.id,
        uuid: server.uuid,
        nodeId: server.nodeId,
        node: server.node,
      });

      const deleteMsg = sent.find((m) => m.type === 'delete_backup');
      expect(deleteMsg).toBeTruthy();
      expect('backupRoot' in deleteMsg!).toBe(false);
    } finally {
      await prisma.backup.deleteMany({ where: { id: backup.id } }).catch(() => {});
    }
  });
});

describe('enforceRetention (real retention job) — delete_backup.backupRoot on pruned rows', () => {
  it('prunes a custom-root backup row and sends delete_backup.backupRoot equal to that row localRoot', async () => {
    // Give the server a retention count of 1 so the older of two backups is
    // pruned. The older backup carries a custom localRoot; the newer one uses
    // the default root. enforceRetention must send delete_backup with the
    // pruned row's own localRoot, not the current node/server setting.
    await prisma.server.update({
      where: { id: serverId },
      data: { backupRetentionCount: 1, backupRetentionDays: 0, status: 'stopped' },
    });

    const olderCustom = await prisma.backup.create({
      data: {
        serverId,
        name: `retention-old-${nanoid(6)}`,
        path: `/mnt/pruned-custom-root/${serverUuid}/old.tar.gz`,
        storageMode: 'local',
        sizeMb: 12,
        status: 'completed',
        localRoot: '/mnt/pruned-custom-root',
        metadata: { agentPath: `/mnt/pruned-custom-root/${serverUuid}/old.tar.gz` },
        createdAt: new Date(Date.now() - 60_000),
      },
    });
    const newerDefault = await prisma.backup.create({
      data: {
        serverId,
        name: `retention-new-${nanoid(6)}`,
        path: `/var/lib/catalyst/backups/${serverUuid}/new.tar.gz`,
        storageMode: 'local',
        sizeMb: 12,
        status: 'completed',
        localRoot: null,
        metadata: { agentPath: `/var/lib/catalyst/backups/${serverUuid}/new.tar.gz` },
        createdAt: new Date(),
      },
    });

    try {
      sent.length = 0;
      const gateway = {
        sendToAgent: async (_nodeId: string, message: Record<string, unknown>) => {
          sent.push(message as SentMessage);
          return true;
        },
        routeToClients: async () => {},
      } as unknown as WebSocketGateway;

      await enforceRetention(prisma, silentLogger, gateway);

      // The older custom-root backup was pruned; the newer default-root one kept.
      // enforceRetention scans every server; count only this test's messages.
      const deleteMsgs = sent.filter(
        (m) => m.type === 'delete_backup' && m.serverUuid === serverUuid,
      );
      expect(deleteMsgs).toHaveLength(1);
      expect(deleteMsgs[0].backupRoot).toBe('/mnt/pruned-custom-root');
      expect(deleteMsgs[0].backupPath).toBe(`/mnt/pruned-custom-root/${serverUuid}/old.tar.gz`);

      const prunedGone = await prisma.backup.findUnique({ where: { id: olderCustom.id } });
      expect(prunedGone).toBeNull();
      const keptStillThere = await prisma.backup.findUnique({ where: { id: newerDefault.id } });
      expect(keptStillThere).toBeTruthy();
    } finally {
      await prisma.backup.deleteMany({ where: { id: { in: [olderCustom.id, newerDefault.id] } } }).catch(() => {});
      await prisma.server.update({
        where: { id: serverId },
        data: { backupRetentionCount: 0, backupRetentionDays: 0 },
      });
    }
  });

  it('omits backupRoot when the pruned row is a legacy row (localRoot null)', async () => {
    await prisma.server.update({
      where: { id: serverId },
      data: { backupRetentionCount: 1, backupRetentionDays: 0, status: 'stopped' },
    });

    const olderLegacy = await prisma.backup.create({
      data: {
        serverId,
        name: `retention-legacy-old-${nanoid(6)}`,
        path: `/var/lib/catalyst/backups/${serverUuid}/old-legacy.tar.gz`,
        storageMode: 'local',
        sizeMb: 12,
        status: 'completed',
        localRoot: null,
        metadata: { agentPath: `/var/lib/catalyst/backups/${serverUuid}/old-legacy.tar.gz` },
        createdAt: new Date(Date.now() - 60_000),
      },
    });
    const newerCustom = await prisma.backup.create({
      data: {
        serverId,
        name: `retention-custom-new-${nanoid(6)}`,
        path: `/mnt/keep-root/${serverUuid}/new.tar.gz`,
        storageMode: 'local',
        sizeMb: 12,
        status: 'completed',
        localRoot: '/mnt/keep-root',
        metadata: { agentPath: `/mnt/keep-root/${serverUuid}/new.tar.gz` },
        createdAt: new Date(),
      },
    });

    try {
      sent.length = 0;
      const gateway = {
        sendToAgent: async (_nodeId: string, message: Record<string, unknown>) => {
          sent.push(message as SentMessage);
          return true;
        },
        routeToClients: async () => {},
      } as unknown as WebSocketGateway;

      await enforceRetention(prisma, silentLogger, gateway);

      // enforceRetention scans every server; count only this test's messages.
      const deleteMsgs = sent.filter(
        (m) => m.type === 'delete_backup' && m.serverUuid === serverUuid,
      );
      expect(deleteMsgs).toHaveLength(1);
      expect('backupRoot' in deleteMsgs[0]).toBe(false);

      const prunedGone = await prisma.backup.findUnique({ where: { id: olderLegacy.id } });
      expect(prunedGone).toBeNull();
    } finally {
      await prisma.backup.deleteMany({ where: { id: { in: [olderLegacy.id, newerCustom.id] } } }).catch(() => {});
      await prisma.server.update({
        where: { id: serverId },
        data: { backupRetentionCount: 0, backupRetentionDays: 0 },
      });
    }
  });
});

describe('GET /:serverId/backups/:backupId/download — backupRoot on both messages', () => {
  it('carries the row localRoot on download_backup_start and download_backup', async () => {
    const backup = await prisma.backup.create({
      data: {
        serverId,
        name: `dl-${nanoid(6)}`,
        path: `/mnt/download-root/${serverUuid}/archive.tar.gz`,
        storageMode: 'local',
        sizeMb: 12,
        status: 'completed',
        localRoot: '/mnt/download-root',
        metadata: { agentPath: `/mnt/download-root/${serverUuid}/archive.tar.gz` },
      },
    });

    try {
      sent.length = 0;
      agentRequests.length = 0;
      binaryFrames.length = 0;
      const app = buildApp();
      const res = await app.inject({
        method: 'GET',
        url: `/api/servers/${serverId}/backups/${backup.id}/download`,
      });
      await app.close();

      expect(res.statusCode).toBe(200);

      const startMsg = agentRequests.find((m) => m.type === 'download_backup_start');
      expect(startMsg).toBeTruthy();
      expect(startMsg?.backupRoot).toBe('/mnt/download-root');

      const downloadMsg = binaryFrames.find((m) => m.type === 'download_backup');
      expect(downloadMsg).toBeTruthy();
      expect(downloadMsg?.backupRoot).toBe('/mnt/download-root');
    } finally {
      await prisma.backup.deleteMany({ where: { id: backup.id } }).catch(() => {});
    }
  });

  it('omits backupRoot on both messages for a legacy row (localRoot null)', async () => {
    const backup = await prisma.backup.create({
      data: {
        serverId,
        name: `dl-legacy-${nanoid(6)}`,
        path: `/var/lib/catalyst/backups/${serverUuid}/archive.tar.gz`,
        storageMode: 'local',
        sizeMb: 12,
        status: 'completed',
        localRoot: null,
        metadata: { agentPath: `/var/lib/catalyst/backups/${serverUuid}/archive.tar.gz` },
      },
    });

    try {
      sent.length = 0;
      agentRequests.length = 0;
      binaryFrames.length = 0;
      const app = buildApp();
      const res = await app.inject({
        method: 'GET',
        url: `/api/servers/${serverId}/backups/${backup.id}/download`,
      });
      await app.close();

      expect(res.statusCode).toBe(200);

      const startMsg = agentRequests.find((m) => m.type === 'download_backup_start');
      expect(startMsg).toBeTruthy();
      expect('backupRoot' in startMsg!).toBe(false);

      const downloadMsg = binaryFrames.find((m) => m.type === 'download_backup');
      expect(downloadMsg).toBeTruthy();
      expect('backupRoot' in downloadMsg!).toBe(false);
    } finally {
      await prisma.backup.deleteMany({ where: { id: backup.id } }).catch(() => {});
    }
  });
});
