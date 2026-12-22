/**
 * DB-backed tests for the restore route's backupRoot selection:
 * - local/stream backups restore from the root captured on the Backup row
 *   (localRoot), even when the current server/node setting has changed;
 * - s3/sftp backups stage under the server's current effective root, and both
 *   upload_backup_start and restore_backup carry that same root.
 *
 * The real uploadStreamToAgent runs against the test gateway mock — only
 * openStorageStream is mocked (to avoid real S3/SFTP connections). This pins
 * the actual message shape the production code builds, not a test-side
 * reconstruction of it.
 */
import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Fastify from 'fastify';
import type { WebSocketGateway } from '../websocket/gateway.js';
import { nanoid } from 'nanoid';
import { Readable } from 'node:stream';
import { prisma } from '../db.js';
import { backupRoutes } from '../routes/backups.js';
import { resolveRestoreBackupRoot } from '../lib/backup-local-dir.js';

// Mock only openStorageStream so the S3/SFTP restore path can run without
// real remote storage. uploadStreamToAgent is NOT mocked — the real
// implementation builds the upload_backup_start / upload_backup_complete
// messages and pushes binary frames through the gateway mock below.
vi.mock('../services/backup-storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/backup-storage.js')>();
  return {
    ...actual,
    openStorageStream: vi.fn(async () => ({
      stream: Readable.from([Buffer.from('fake-archive-bytes')]),
      contentLength: 18,
    })),
  };
});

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
const binaryFrames: Buffer[] = [];

function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request) => {
    request.user = {
      userId,
      email: 'rbr@t.com',
      username: 'rbr',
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
      return { requestId: 'test-request-id', success: true };
    },
    sendBinaryToAgent: (_nodeId: string, frame: Buffer) => {
      binaryFrames.push(frame);
      return true;
    },
    streamBinaryFromAgent: async () => {},
    routeToClients: async () => {},
    pushToAdminSubscribers: () => {},
  } as unknown as WebSocketGateway);
  app.register(backupRoutes, { prefix: '/api/servers' });
  return app;
}

beforeAll(async () => {
  const role = await prisma.role.create({
    data: { name: `test-rbr-role-${nanoid(8)}`, permissions: ['*'] },
  });
  roleId = role.id;
  const user = await prisma.user.create({
    data: {
      email: `rbr-${nanoid(6)}@t.com`,
      username: `rbr_${nanoid(4)}`,
      name: 'rbr',
      emailVerified: true,
      roles: { connect: { id: roleId } },
    },
  });
  userId = user.id;
  const loc = await prisma.location.create({ data: { name: `rbr-loc-${nanoid(8)}` } });
  locationId = loc.id;
  const node = await prisma.node.create({
    data: {
      name: `rbr-node-${nanoid(8)}`,
      locationId,
      hostname: 'rbr.example.com',
      publicAddress: '10.0.0.60',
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
      name: `rbr-tpl-${nanoid(8)}`,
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
      uuid: `rbr-${nanoid(12)}`,
      name: `rbr-srv-${nanoid(8)}`,
      templateId,
      nodeId,
      locationId,
      ownerId: userId,
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      primaryPort: 25630,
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

describe('resolveRestoreBackupRoot — table-driven unit test', () => {
  const server = { uuid: 'srv-1', backupLocalDir: '/current' };
  const node = { backupLocalDir: null, serverDataDir: '/var/lib/catalyst/servers' };

  it('local mode returns the row localRoot', () => {
    expect(
      resolveRestoreBackupRoot({ storageMode: 'local', localRoot: '/old' }, server, node),
    ).toBe('/old');
  });

  it('stream mode returns the row localRoot', () => {
    expect(
      resolveRestoreBackupRoot({ storageMode: 'stream', localRoot: '/old-stream' }, server, node),
    ).toBe('/old-stream');
  });

  it('s3 mode returns the current effective root, not the row localRoot', () => {
    expect(
      resolveRestoreBackupRoot({ storageMode: 's3', localRoot: '/old-s3' }, server, node),
    ).toBe('/current');
  });

  it('sftp mode returns the current effective root, not the row localRoot', () => {
    expect(
      resolveRestoreBackupRoot({ storageMode: 'sftp', localRoot: '/old-sftp' }, server, node),
    ).toBe('/current');
  });

  it('returns null when the row localRoot is null and mode is not s3/sftp', () => {
    expect(
      resolveRestoreBackupRoot({ storageMode: 'local', localRoot: null }, server, node),
    ).toBeNull();
  });

  it('s3/sftp fall back to the node-level root when the server has no override', () => {
    const nodeWithRoot = { backupLocalDir: '/node-root', serverDataDir: '/data' };
    const serverNoOverride = { uuid: 'srv-1', backupLocalDir: null };
    expect(
      resolveRestoreBackupRoot({ storageMode: 's3', localRoot: '/old' }, serverNoOverride, nodeWithRoot),
    ).toBe('/node-root');
    expect(
      resolveRestoreBackupRoot({ storageMode: 'sftp', localRoot: '/old' }, serverNoOverride, nodeWithRoot),
    ).toBe('/node-root');
  });

  it('s3/sftp return null root when neither server nor node sets a directory', () => {
    const bareServer = { uuid: 'srv-1', backupLocalDir: null };
    const bareNode = { backupLocalDir: null, serverDataDir: '/data' };
    expect(
      resolveRestoreBackupRoot({ storageMode: 's3', localRoot: '/old' }, bareServer, bareNode),
    ).toBeNull();
  });
});

describe('POST /:serverId/backups/:backupId/restore — backupRoot', () => {
  it('local backup restores from its captured localRoot even when the current setting changed', async () => {
    // The backup was written under /old; the server now points at /new.
    const backup = await prisma.backup.create({
      data: {
        serverId,
        name: `local-${nanoid(6)}`,
        path: `/old/${serverUuid}/archive.tar.gz`,
        storageMode: 'local',
        sizeMb: 12,
        status: 'completed',
        localRoot: '/old',
        metadata: { agentPath: `/old/${serverUuid}/archive.tar.gz` },
      },
    });
    await prisma.server.update({
      where: { id: serverId },
      data: { backupLocalDir: '/new', status: 'stopped' },
    });

    try {
      sent.length = 0;
      agentRequests.length = 0;
      binaryFrames.length = 0;
      const app = buildApp();
      const res = await app.inject({
        method: 'POST',
        url: `/api/servers/${serverId}/backups/${backup.id}/restore`,
      });
      await app.close();

      expect(res.statusCode).toBe(200);
      // Local mode does not stage an upload — no upload_backup_start.
      expect(agentRequests.find((m) => m.type === 'upload_backup_start')).toBeUndefined();
      const restoreMsg = sent.find((m) => m.type === 'restore_backup');
      expect(restoreMsg).toBeTruthy();
      expect(restoreMsg?.backupRoot).toBe('/old');
    } finally {
      await prisma.backupRestore.deleteMany({ where: { backupId: backup.id } }).catch(() => {});
      await prisma.backup.delete({ where: { id: backup.id } }).catch(() => {});
      await prisma.server.update({ where: { id: serverId }, data: { status: 'stopped', backupLocalDir: null } });
    }
  });

  it('stream backup restores from its captured localRoot (row rule, same as local)', async () => {
    const backup = await prisma.backup.create({
      data: {
        serverId,
        name: `stream-${nanoid(6)}`,
        path: `/old-stream/${serverUuid}/archive.tar.gz`,
        storageMode: 'stream',
        sizeMb: 12,
        status: 'completed',
        localRoot: '/old-stream',
        metadata: { agentPath: `/old-stream/${serverUuid}/archive.tar.gz` },
      },
    });
    await prisma.server.update({
      where: { id: serverId },
      data: { backupLocalDir: '/new', status: 'stopped' },
    });

    try {
      sent.length = 0;
      agentRequests.length = 0;
      binaryFrames.length = 0;
      const app = buildApp();
      const res = await app.inject({
        method: 'POST',
        url: `/api/servers/${serverId}/backups/${backup.id}/restore`,
      });
      await app.close();

      expect(res.statusCode).toBe(200);
      // Stream mode does not stage an upload either.
      expect(agentRequests.find((m) => m.type === 'upload_backup_start')).toBeUndefined();
      const restoreMsg = sent.find((m) => m.type === 'restore_backup');
      expect(restoreMsg).toBeTruthy();
      expect(restoreMsg?.backupRoot).toBe('/old-stream');
    } finally {
      await prisma.backupRestore.deleteMany({ where: { backupId: backup.id } }).catch(() => {});
      await prisma.backup.delete({ where: { id: backup.id } }).catch(() => {});
      await prisma.server.update({ where: { id: serverId }, data: { status: 'stopped', backupLocalDir: null } });
    }
  });

  it('s3 backup sends the current effective root on both upload_backup_start and restore_backup (real uploadStreamToAgent)', async () => {
    // S3 backup stored under an old root; the server now uses /current.
    const backup = await prisma.backup.create({
      data: {
        serverId,
        name: `s3-${nanoid(6)}`,
        path: `s3://bucket/backups/${serverUuid}/archive.tar.gz`,
        storageMode: 's3',
        sizeMb: 12,
        status: 'completed',
        localRoot: '/old-s3-root',
        storageKey: `backups/${serverUuid}/archive.tar.gz`,
        metadata: {
          agentPath: `backups/${serverUuid}/archive.tar.gz`,
          storageKey: `backups/${serverUuid}/archive.tar.gz`,
        },
      },
    });
    await prisma.server.update({
      where: { id: serverId },
      data: { backupLocalDir: '/current', status: 'stopped' },
    });

    try {
      sent.length = 0;
      agentRequests.length = 0;
      binaryFrames.length = 0;
      const app = buildApp();
      const res = await app.inject({
        method: 'POST',
        url: `/api/servers/${serverId}/backups/${backup.id}/restore`,
      });
      await app.close();

      expect(res.statusCode).toBe(200);

      // The real uploadStreamToAgent built this message — assert the backupRoot
      // it put on upload_backup_start, not a test-side reconstruction.
      const uploadStart = agentRequests.find((m) => m.type === 'upload_backup_start');
      expect(uploadStart).toBeTruthy();
      expect(uploadStart?.backupRoot).toBe('/current');
      expect(typeof uploadStart?.requestId).toBe('string');
      expect(uploadStart?.serverId).toBe(serverId);
      expect(uploadStart?.serverUuid).toBe(serverUuid);

      // Binary frames were pushed through the real chunking loop.
      expect(binaryFrames.length).toBeGreaterThan(0);

      // upload_backup_complete follows the start.
      const uploadComplete = agentRequests.find((m) => m.type === 'upload_backup_complete');
      expect(uploadComplete).toBeTruthy();
      expect(uploadComplete?.requestId).toBe(uploadStart?.requestId);

      const restoreMsg = sent.find((m) => m.type === 'restore_backup');
      expect(restoreMsg).toBeTruthy();
      expect(restoreMsg?.backupRoot).toBe('/current');
    } finally {
      await prisma.backupRestore.deleteMany({ where: { backupId: backup.id } }).catch(() => {});
      await prisma.backup.delete({ where: { id: backup.id } }).catch(() => {});
      await prisma.server.update({ where: { id: serverId }, data: { status: 'stopped', backupLocalDir: null } });
    }
  });

  it('sftp backup sends the current effective root on both upload_backup_start and restore_backup (real uploadStreamToAgent)', async () => {
    const backup = await prisma.backup.create({
      data: {
        serverId,
        name: `sftp-${nanoid(6)}`,
        path: `sftp://host/backups/${serverUuid}/archive.tar.gz`,
        storageMode: 'sftp',
        sizeMb: 12,
        status: 'completed',
        localRoot: '/old-sftp-root',
        storageKey: `backups/${serverUuid}/archive.tar.gz`,
        metadata: {
          agentPath: `backups/${serverUuid}/archive.tar.gz`,
          storageKey: `backups/${serverUuid}/archive.tar.gz`,
        },
      },
    });
    await prisma.server.update({
      where: { id: serverId },
      data: { backupLocalDir: '/current', status: 'stopped' },
    });

    try {
      sent.length = 0;
      agentRequests.length = 0;
      binaryFrames.length = 0;
      const app = buildApp();
      const res = await app.inject({
        method: 'POST',
        url: `/api/servers/${serverId}/backups/${backup.id}/restore`,
      });
      await app.close();

      expect(res.statusCode).toBe(200);

      const uploadStart = agentRequests.find((m) => m.type === 'upload_backup_start');
      expect(uploadStart).toBeTruthy();
      expect(uploadStart?.backupRoot).toBe('/current');

      const restoreMsg = sent.find((m) => m.type === 'restore_backup');
      expect(restoreMsg).toBeTruthy();
      expect(restoreMsg?.backupRoot).toBe('/current');
    } finally {
      await prisma.backupRestore.deleteMany({ where: { backupId: backup.id } }).catch(() => {});
      await prisma.backup.delete({ where: { id: backup.id } }).catch(() => {});
      await prisma.server.update({ where: { id: serverId }, data: { status: 'stopped', backupLocalDir: null } });
    }
  });

  it('omits backupRoot on restore_backup when both the captured root and current setting are default', async () => {
    const backup = await prisma.backup.create({
      data: {
        serverId,
        name: `default-${nanoid(6)}`,
        path: `/var/lib/catalyst/backups/${serverUuid}/archive.tar.gz`,
        storageMode: 'local',
        sizeMb: 12,
        status: 'completed',
        localRoot: null,
        metadata: { agentPath: `/var/lib/catalyst/backups/${serverUuid}/archive.tar.gz` },
      },
    });
    await prisma.server.update({
      where: { id: serverId },
      data: { backupLocalDir: null, status: 'stopped' },
    });
    await prisma.node.update({
      where: { id: nodeId },
      data: { backupLocalDir: null },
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
      const restoreMsg = sent.find((m) => m.type === 'restore_backup');
      expect(restoreMsg).toBeTruthy();
      expect('backupRoot' in restoreMsg!).toBe(false);
    } finally {
      await prisma.backupRestore.deleteMany({ where: { backupId: backup.id } }).catch(() => {});
      await prisma.backup.delete({ where: { id: backup.id } }).catch(() => {});
      await prisma.server.update({ where: { id: serverId }, data: { status: 'stopped' } });
    }
  });
});
