/**
 * DB-backed tests for createServerBackup's backupRoot plumbing: the effective
 * local root (server override > node setting > default) must be sent as
 * `create_backup.backupRoot` and captured on the Backup row's `localRoot`.
 */
import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { createServerBackup } from '../services/create-backup.js';
import type { Server, Node } from '../generated/prisma/client.js';

let roleId = '';
let userId = '';
let locationId = '';
let nodeId = '';
let templateId = '';
const serverIds: string[] = [];

beforeAll(async () => {
  const role = await prisma.role.create({
    data: { name: `test-cbr-role-${nanoid(8)}`, permissions: ['*'] },
  });
  roleId = role.id;
  const user = await prisma.user.create({
    data: {
      email: `cbr-${nanoid(6)}@t.com`,
      username: `cbr_${nanoid(4)}`,
      name: 'cbr',
      emailVerified: true,
      roles: { connect: { id: roleId } },
    },
  });
  userId = user.id;
  const loc = await prisma.location.create({ data: { name: `cbr-loc-${nanoid(8)}` } });
  locationId = loc.id;
  const node = await prisma.node.create({
    data: {
      name: `cbr-node-${nanoid(8)}`,
      locationId,
      hostname: 'cbr.example.com',
      publicAddress: '10.0.0.50',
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
      name: `cbr-tpl-${nanoid(8)}`,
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
  for (const id of serverIds) {
    await prisma.backup.deleteMany({ where: { serverId: id } }).catch(() => {});
    await prisma.server.delete({ where: { id } }).catch(() => {});
  }
  if (nodeId) await prisma.node.delete({ where: { id: nodeId } }).catch(() => {});
  if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
  if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {});
  if (roleId) await prisma.role.delete({ where: { id: roleId } }).catch(() => {});
});

async function createServer(overrides: Record<string, unknown> = {}) {
  const server = await prisma.server.create({
    data: {
      uuid: `cbr-${nanoid(12)}`,
      name: `cbr-srv-${nanoid(8)}`,
      templateId,
      nodeId,
      locationId,
      ownerId: userId,
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      primaryPort: 25620,
      status: 'stopped',
      backupStorageMode: 'local',
      backupAllocationMb: 1024,
      ...overrides,
    },
    include: { node: true },
  });
  serverIds.push(server.id);
  return server;
}

type SentMessage = Record<string, unknown> & { type: string; backupRoot?: string };

describe('createServerBackup — backupRoot and localRoot', () => {
  it('sends create_backup.backupRoot and sets Backup.localRoot when the node root is set', async () => {
    await prisma.node.update({
      where: { id: nodeId },
      data: { backupLocalDir: '/mnt/node-root' },
    });

    const server = await createServer();
    const sent: SentMessage[] = [];
    const result = await createServerBackup({
      prisma,
      server: server as Server & { node: Node },
      name: 'nightly',
      sendToAgent: async (_nodeId: string, message: Record<string, unknown>) => {
        sent.push(message as SentMessage);
        return true;
      },
    });

    expect(result.ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe('create_backup');
    expect(sent[0].backupRoot).toBe('/mnt/node-root');

    const backup = await prisma.backup.findUnique({
      where: { id: result.ok ? result.backupId : '' },
      select: { localRoot: true },
    });
    expect(backup?.localRoot).toBe('/mnt/node-root');
  });

  it('server override beats the node root', async () => {
    await prisma.node.update({
      where: { id: nodeId },
      data: { backupLocalDir: '/mnt/node-root' },
    });

    const server = await createServer({ backupLocalDir: '/mnt/server-override' });
    const sent: SentMessage[] = [];
    const result = await createServerBackup({
      prisma,
      server: server as Server & { node: Node },
      name: 'nightly',
      sendToAgent: async (_nodeId: string, message: Record<string, unknown>) => {
        sent.push(message as SentMessage);
        return true;
      },
    });

    expect(result.ok).toBe(true);
    expect(sent[0].backupRoot).toBe('/mnt/server-override');

    const backup = await prisma.backup.findUnique({
      where: { id: result.ok ? result.backupId : '' },
      select: { localRoot: true },
    });
    expect(backup?.localRoot).toBe('/mnt/server-override');
  });

  it('omits the backupRoot key and stores localRoot null when nothing is set', async () => {
    await prisma.node.update({
      where: { id: nodeId },
      data: { backupLocalDir: null },
    });

    const server = await createServer();
    const sent: SentMessage[] = [];
    const result = await createServerBackup({
      prisma,
      server: server as Server & { node: Node },
      name: 'nightly',
      sendToAgent: async (_nodeId: string, message: Record<string, unknown>) => {
        sent.push(message as SentMessage);
        return true;
      },
    });

    expect(result.ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect('backupRoot' in sent[0]).toBe(false);

    const backup = await prisma.backup.findUnique({
      where: { id: result.ok ? result.backupId : '' },
      select: { localRoot: true },
    });
    expect(backup?.localRoot).toBeNull();
  });
});
