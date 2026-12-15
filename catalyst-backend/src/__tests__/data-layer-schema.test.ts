import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';

/**
 * Regression tests for the data-layer schema findings:
 *  #6 session.expiresAt index
 *  #7 foreign keys on Server.ownerId / actor & history columns
 *  #11 redundant indexes removed
 *  #12 FK indexes on ServerRole.roleId / ServerAccessInvite.invitedByUserId
 *  #13 IpAllocation.releasedAt removed
 *  #14 CHECK constraints on enum-like String columns
 *  #15 ServerStat byte counters are BIGINT; DatabaseHost default matches engine
 *  #16 typed AlertRule target relations cascade with the target
 */
let ownerRoleId = '';
let userId = '';
let secondUserId = '';
let locationId = '';
let nodeId = '';
let templateId = '';
let serverId = '';

async function indexExists(name: string): Promise<boolean> {
  const rows = await prisma.$queryRaw<Array<{ indexname: string }>>`
    SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = ${name}
  `;
  return rows.length > 0;
}

async function columnExists(table: string, column: string): Promise<boolean> {
  const rows = await prisma.$queryRaw<Array<{ column_name: string }>>`
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = ${table} AND column_name = ${column}
  `;
  return rows.length > 0;
}

beforeAll(async () => {
  const role = await prisma.role.create({
    data: { name: `test-dl-role-${nanoid(8)}`, permissions: ['*'] },
  });
  ownerRoleId = role.id;
  const user = await prisma.user.create({
    data: {
      email: `dl-${nanoid(6)}@t.com`,
      username: `dl_${nanoid(4)}`,
      name: 'dl',
      emailVerified: true,
      roles: { connect: { id: ownerRoleId } },
    },
  });
  userId = user.id;
  const second = await prisma.user.create({
    data: {
      email: `dl2-${nanoid(6)}@t.com`,
      username: `dl2_${nanoid(4)}`,
      name: 'dl2',
      emailVerified: true,
    },
  });
  secondUserId = second.id;
  const loc = await prisma.location.create({ data: { name: `dl-loc-${nanoid(8)}` } });
  locationId = loc.id;
  const node = await prisma.node.create({
    data: {
      name: `dl-node-${nanoid(8)}`,
      locationId,
      hostname: 'dl.example.com',
      publicAddress: '10.0.0.51',
      secret: `s-${nanoid(16)}`,
      maxMemoryMb: 8192,
      maxCpuCores: 4,
    },
  });
  nodeId = node.id;
  const template = await prisma.serverTemplate.create({
    data: {
      name: `dl-tpl-${nanoid(8)}`,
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
      uuid: `dl-${nanoid(12)}`,
      name: `dl-srv-${nanoid(8)}`,
      templateId,
      nodeId,
      locationId,
      ownerId: userId,
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      primaryPort: 25593,
      status: 'stopped',
    },
  });
  serverId = server.id;
});

afterAll(async () => {
  await prisma.alertRule.deleteMany({ where: { serverId } }).catch(() => {});
  await prisma.alertRule.deleteMany({ where: { nodeId } }).catch(() => {});
  if (serverId) await prisma.server.delete({ where: { id: serverId } }).catch(() => {});
  if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  if (nodeId) await prisma.node.delete({ where: { id: nodeId } }).catch(() => {});
  if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
  if (secondUserId) await prisma.user.delete({ where: { id: secondUserId } }).catch(() => {});
  if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {});
  if (ownerRoleId) await prisma.role.delete({ where: { id: ownerRoleId } }).catch(() => {});
});

describe('indexes and columns', () => {
  it('has the session.expiresAt index (finding 6)', async () => {
    expect(await indexExists('session_expiresAt_idx')).toBe(true);
  });

  it('keeps the declared performance indexes from finding 4', async () => {
    expect(await indexExists('ServerLog_serverId_stream_timestamp_idx')).toBe(true);
    expect(await indexExists('AuditLog_action_timestamp_idx')).toBe(true);
    expect(await indexExists('Alert_type_severity_createdAt_idx')).toBe(true);
  });

  it('dropped redundant indexes and added FK indexes (findings 11, 12)', async () => {
    expect(await indexExists('ServerMetrics_serverId_timestamp_idx')).toBe(false);
    expect(await indexExists('PluginCollectionItem_pluginName_collectionName_idx')).toBe(false);
    expect(await indexExists('AuthLockout_email_idx')).toBe(false);
    expect(await indexExists('ServerAccess_userId_idx')).toBe(false);
    expect(await indexExists('IpAllocation_poolId_ip_idx')).toBe(false);
    expect(await indexExists('SftpPermanentToken_userId_idx')).toBe(false);
    expect(await indexExists('PluginStorage_pluginName_idx')).toBe(false);
    expect(await indexExists('ServerRole_roleId_idx')).toBe(true);
    expect(await indexExists('ServerAccessInvite_invitedByUserId_idx')).toBe(true);
  });

  it('dropped IpAllocation.releasedAt (finding 13)', async () => {
    expect(await columnExists('IpAllocation', 'releasedAt')).toBe(false);
  });

  it('stores ServerStat byte counters as BIGINT and matches DatabaseHost default (finding 15)', async () => {
    const types = await prisma.$queryRaw<Array<{ column_name: string; data_type: string }>>`
      SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'ServerStat'
        AND column_name IN ('netRx','netTx','blockRead','blockWrite')
    `;
    expect(types).toHaveLength(4);
    for (const row of types) expect(row.data_type).toBe('bigint');

    const defaults = await prisma.$queryRaw<Array<{ column_name: string; column_default: string | null }>>`
      SELECT column_name, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'DatabaseHost'
        AND column_name IN ('engine','database')
    `;
    const map = Object.fromEntries(defaults.map((d) => [d.column_name, d.column_default]));
    expect(map.engine).toContain('mysql');
    expect(map.database).toContain('mysql');
  });

  it('enforces CHECK constraints on enum-like columns (finding 14)', async () => {
    await expect(
      prisma.$executeRawUnsafe(
        `INSERT INTO "SystemError" ("id","level","component","message") VALUES ('${nanoid(10)}','not-a-level','Test','x')`,
      ),
    ).rejects.toThrow();
    await expect(
      prisma.$executeRawUnsafe(
        `UPDATE "Server" SET "status" = 'bogus-status' WHERE "id" = '${serverId}'`,
      ),
    ).rejects.toThrow();
    await expect(
      prisma.$executeRawUnsafe(
        `UPDATE "Server" SET "networkMode" = 'bogus-mode' WHERE "id" = '${serverId}'`,
      ),
    ).rejects.toThrow();
  });
});

describe('foreign keys and relations', () => {
  it('refuses to delete a user who still owns a server (finding 7)', async () => {
    await expect(prisma.user.delete({ where: { id: userId } })).rejects.toMatchObject({
      code: 'P2003',
    });
    expect(await prisma.server.findUnique({ where: { id: serverId } })).not.toBeNull();
  });

  it('sets actor/history references to NULL when their user is deleted (finding 7)', async () => {
    const alert = await prisma.alert.create({
      data: {
        type: 'custom',
        severity: 'warning',
        title: `dl-alert-${nanoid(6)}`,
        message: 'm',
        resolved: true,
        resolvedBy: secondUserId,
      },
    });
    try {
      await prisma.user.delete({ where: { id: secondUserId } });
      secondUserId = '';
      const updated = await prisma.alert.findUniqueOrThrow({ where: { id: alert.id } });
      expect(updated.resolvedBy).toBeNull();
    } finally {
      await prisma.alert.delete({ where: { id: alert.id } }).catch(() => {});
    }
  });

  it('cascades AlertRule rows through the typed server/node relations (finding 16)', async () => {
    const rule = await prisma.alertRule.create({
      data: {
        name: `dl-rule-${nanoid(6)}`,
        type: 'resource_threshold',
        target: 'server',
        targetId: serverId,
        serverId,
        conditions: {},
        actions: {},
      },
    });
    const nodeRule = await prisma.alertRule.create({
      data: {
        name: `dl-node-rule-${nanoid(6)}`,
        type: 'node_offline',
        target: 'node',
        targetId: nodeId,
        nodeId,
        conditions: {},
        actions: {},
      },
    });
    // Deleting the node must remove its rule (and NOT touch the server's).
    const tempNode = await prisma.node.create({
      data: {
        name: `dl-node2-${nanoid(8)}`,
        locationId,
        hostname: 'dl2.example.com',
        publicAddress: '10.0.0.52',
        secret: `s-${nanoid(16)}`,
        maxMemoryMb: 1024,
        maxCpuCores: 1,
      },
    });
    const tempRule = await prisma.alertRule.create({
      data: {
        name: `dl-temp-rule-${nanoid(6)}`,
        type: 'node_offline',
        target: 'node',
        targetId: tempNode.id,
        nodeId: tempNode.id,
        conditions: {},
        actions: {},
      },
    });
    try {
      await prisma.node.delete({ where: { id: tempNode.id } });
      expect(await prisma.alertRule.findUnique({ where: { id: tempRule.id } })).toBeNull();
      expect(await prisma.alertRule.findUnique({ where: { id: rule.id } })).not.toBeNull();
    } finally {
      await prisma.alertRule.deleteMany({ where: { id: { in: [rule.id, nodeRule.id, tempRule.id] } } }).catch(() => {});
      await prisma.node.delete({ where: { id: tempNode.id } }).catch(() => {});
    }
  });
});

describe('JSON/array columns', () => {
  it('stores IpPool.reserved as a native text array (finding 16)', async () => {
    const pool = await prisma.ipPool.create({
      data: {
        nodeId,
        networkName: `dl-net-${nanoid(6)}`,
        cidr: '10.42.0.0/24',
        reserved: ['10.42.0.1', '10.42.0.2'],
      },
    });
    try {
      const row = await prisma.ipPool.findUniqueOrThrow({ where: { id: pool.id } });
      expect(Array.isArray(row.reserved)).toBe(true);
      expect(row.reserved).toEqual(['10.42.0.1', '10.42.0.2']);
    } finally {
      await prisma.ipPool.delete({ where: { id: pool.id } }).catch(() => {});
    }
  });

  it('adds optimistic-lock version to PluginCollectionItem and counts without loading docs (finding 16)', async () => {
    const pluginName = `dl-plugin-${nanoid(6)}`;
    const item = await prisma.pluginCollectionItem.create({
      data: {
        pluginName,
        collectionName: 'items',
        docId: 'd1',
        document: { kind: 'test', value: 1 },
      },
    });
    try {
      expect(item.version).toBe(0);
      const { CollectionStorage } = await import('../plugins/storage/collection-storage.js');
      const storage = new CollectionStorage(prisma, pluginName, 'items');
      expect(await storage.count({ kind: 'test' })).toBe(1);
      expect(await storage.count({ kind: 'other' })).toBe(0);
    } finally {
      await prisma.pluginCollectionItem.deleteMany({ where: { pluginName } }).catch(() => {});
    }
  });
});
