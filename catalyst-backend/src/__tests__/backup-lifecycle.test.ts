import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify from 'fastify';
import { nanoid } from 'nanoid';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { prisma } from '../db.js';
import { backupRoutes } from '../routes/backups.js';
import { createServerBackup } from '../services/create-backup.js';

/**
 * Regression for audit finding 9: backup lifecycle state lives in real
 * columns (status/error/encryption flags/storage keys), checksum mismatches
 * block restore/download, and restores leave a BackupRestore history row.
 */
let roleId = '';
let userId = '';
let locationId = '';
let nodeId = '';
let templateId = '';
let serverId = '';
const sent: any[] = [];
const streamDir = process.env.BACKUP_STREAM_DIR || '/tmp/catalyst-backup-stream';

function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: any) => {
    request.user = { userId, email: 'bl@t.com', username: 'bl', permissions: ['*'] };
  });
  app.decorate('wsGateway', {
    sendToAgent: async (_nodeId: string, message: any) => {
      sent.push(message);
      return true;
    },
    routeToClients: async () => {},
    pushToAdminSubscribers: () => {},
  } as any);
  app.register(backupRoutes, { prefix: '/api/servers' });
  return app;
}

function sha256(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

beforeAll(async () => {
  mkdirSync(streamDir, { recursive: true });
  const role = await prisma.role.create({
    data: { name: `test-bl-role-${nanoid(8)}`, permissions: ['*'] },
  });
  roleId = role.id;
  const user = await prisma.user.create({
    data: {
      email: `bl-${nanoid(6)}@t.com`,
      username: `bl_${nanoid(4)}`,
      name: 'bl',
      emailVerified: true,
      roles: { connect: { id: roleId } },
    },
  });
  userId = user.id;
  const loc = await prisma.location.create({ data: { name: `bl-loc-${nanoid(8)}` } });
  locationId = loc.id;
  const node = await prisma.node.create({
    data: {
      name: `bl-node-${nanoid(8)}`,
      locationId,
      hostname: 'bl.example.com',
      publicAddress: '10.0.0.41',
      secret: `s-${nanoid(16)}`,
      maxMemoryMb: 8192,
      maxCpuCores: 4,
      isOnline: true,
    },
  });
  nodeId = node.id;
  const template = await prisma.serverTemplate.create({
    data: {
      name: `bl-tpl-${nanoid(8)}`,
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
      uuid: `bl-${nanoid(12)}`,
      name: `bl-srv-${nanoid(8)}`,
      templateId,
      nodeId,
      locationId,
      ownerId: userId,
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      primaryPort: 25592,
      status: 'stopped',
      backupAllocationMb: 1024,
    },
  });
  serverId = server.id;
});

afterAll(async () => {
  if (serverId) {
    await prisma.backupRestore.deleteMany({ where: { serverId } }).catch(() => {});
    await prisma.backup.deleteMany({ where: { serverId } }).catch(() => {});
    await prisma.server.delete({ where: { id: serverId } }).catch(() => {});
  }
  if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  if (nodeId) await prisma.node.delete({ where: { id: nodeId } }).catch(() => {});
  if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
  if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {});
  if (roleId) await prisma.role.delete({ where: { id: roleId } }).catch(() => {});
});

describe('backup lifecycle columns', () => {
  it('createServerBackup records status/flags in columns, not only metadata', async () => {
    const server = await prisma.server.findUniqueOrThrow({
      where: { id: serverId },
      include: { node: true },
    });
    const result = await createServerBackup({
      prisma,
      server: server as any,
      name: `lifecycle-${nanoid(6)}`,
      startAfterBackup: true,
      sendToAgent: async () => true,
    });
    expect(result.ok).toBe(true);
    try {
      const row = await prisma.backup.findUniqueOrThrow({
        where: { id: result.ok ? result.backupId : '' },
      });
      expect(row.status).toBe('pending');
      expect(row.startAfterBackup).toBe(true);
      expect(row.encryptionRequested).toBe(false);
      expect(row.encrypted).toBe(false);
      expect(row.agentPath).toBeTruthy();
    } finally {
      await prisma.backupRestore.deleteMany({ where: { serverId } }).catch(() => {});
      await prisma.backup.deleteMany({ where: { serverId } }).catch(() => {});
      await prisma.server.update({ where: { id: serverId }, data: { status: 'stopped' } });
    }
  });
});

describe('checksum verification and restore history', () => {
  it('refuses to restore a streamed archive whose checksum does not match', async () => {
    const fileName = `corrupt-${nanoid(6)}.tar.gz`;
    const filePath = path.join(streamDir, fileName);
    const onDisk = Buffer.from('this is not the original archive');
    writeFileSync(filePath, onDisk);
    const backup = await prisma.backup.create({
      data: {
        serverId,
        name: fileName,
        path: filePath,
        storageMode: 'stream',
        sizeMb: 1,
        status: 'completed',
        checksum: sha256('the original bytes'),
      },
    });
    try {
      sent.length = 0;
      const app = buildApp();
      const res = await app.inject({
        method: 'POST',
        url: `/api/servers/${serverId}/backups/${backup.id}/restore`,
      });
      await app.close();

      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('BACKUP_CHECKSUM_MISMATCH');
      expect(sent).toHaveLength(0);
      const server = await prisma.server.findUniqueOrThrow({ where: { id: serverId } });
      expect(server.status).toBe('stopped');
      const history = await prisma.backupRestore.findMany({ where: { backupId: backup.id } });
      expect(history).toHaveLength(1);
      expect(history[0].status).toBe('failed');
      expect(history[0].userId).toBe(userId);
    } finally {
      await prisma.backupRestore.deleteMany({ where: { backupId: backup.id } }).catch(() => {});
      await prisma.backup.delete({ where: { id: backup.id } }).catch(() => {});
      rmSync(filePath, { force: true });
    }
  });

  it('starts a restore with a valid checksum, passes it to the agent, and records history', async () => {
    const fileName = `valid-${nanoid(6)}.tar.gz`;
    const filePath = path.join(streamDir, fileName);
    const onDisk = Buffer.from('the original archive bytes');
    writeFileSync(filePath, onDisk);
    const backup = await prisma.backup.create({
      data: {
        serverId,
        name: fileName,
        path: filePath,
        storageMode: 'stream',
        sizeMb: 1,
        status: 'completed',
        checksum: sha256(onDisk),
      },
    });
    try {
      sent.length = 0;
      const app = buildApp();
      const res = await app.inject({
        method: 'POST',
        url: `/api/servers/${serverId}/backups/${backup.id}/restore`,
      });
      await app.close();

      expect(res.statusCode).toBe(200);
      expect(sent).toHaveLength(1);
      expect(sent[0].type).toBe('restore_backup');
      expect(sent[0].checksum).toBe(sha256(onDisk));
      expect(typeof sent[0].backupRestoreId).toBe('string');

      const history = await prisma.backupRestore.findUniqueOrThrow({
        where: { id: sent[0].backupRestoreId },
      });
      expect(history.status).toBe('pending');
      expect(history.backupId).toBe(backup.id);
      expect(history.userId).toBe(userId);

      const server = await prisma.server.findUniqueOrThrow({ where: { id: serverId } });
      expect(server.status).toBe('restoring');
    } finally {
      await prisma.backupRestore.deleteMany({ where: { backupId: backup.id } }).catch(() => {});
      await prisma.backup.delete({ where: { id: backup.id } }).catch(() => {});
      await prisma.server.update({ where: { id: serverId }, data: { status: 'stopped' } });
      rmSync(filePath, { force: true });
    }
  });

  it('refuses to restore a backup whose status is failed', async () => {
    const backup = await prisma.backup.create({
      data: {
        serverId,
        name: `failed-${nanoid(6)}`,
        path: `/var/lib/catalyst/backups/x/failed.tar.gz`,
        storageMode: 'local',
        sizeMb: 0,
        status: 'failed',
        error: 'agent failed',
      },
    });
    try {
      sent.length = 0;
      const app = buildApp();
      const res = await app.inject({
        method: 'POST',
        url: `/api/servers/${serverId}/backups/${backup.id}/restore`,
      });
      await app.close();
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('BACKUP_FAILED');
      expect(sent).toHaveLength(0);
    } finally {
      await prisma.backup.delete({ where: { id: backup.id } }).catch(() => {});
    }
  });
});
