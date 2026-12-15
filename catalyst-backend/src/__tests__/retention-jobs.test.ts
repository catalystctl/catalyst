import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { runRetentionPass, loadRetentionWindows } from '../services/log-retention.js';

/**
 * Regression for audit finding 18: append-only tables had no retention job
 * (plugin audit, alerts/deliveries, migration jobs, real-email auth lockout)
 * and the log/system-error windows were hardcoded. runRetentionPass prunes
 * every table using SystemSetting-configurable windows.
 */
const loggerStub: any = {
  child: () => loggerStub,
  info: () => {},
  warn: () => {},
  debug: () => {},
  error: () => {},
};

const DAY = 24 * 60 * 60 * 1000;
const now = new Date('2026-12-15T12:00:00.000Z');
const ids = {
  serverLog: [] as string[],
  systemError: [] as string[],
  pluginAudit: [] as string[],
  alert: [] as string[],
  alertDelivery: [] as string[],
  migrationJob: [] as string[],
  authLockout: [] as string[],
};
let roleId = '';
let userId = '';
let locationId = '';
let nodeId = '';
let templateId = '';
let serverId = '';
let previousSecurity: any = null;

beforeAll(async () => {
  previousSecurity = await prisma.systemSetting.findUnique({ where: { id: 'security' } });
  await prisma.systemSetting.upsert({
    where: { id: 'security' },
    create: {
      id: 'security',
      serverLogRetentionDays: 5,
      systemErrorRetentionDays: 10,
      pluginAuditRetentionDays: 20,
      alertRetentionDays: 30,
      migrationRetentionDays: 40,
      lockoutRetentionDays: 15,
    },
    update: {
      serverLogRetentionDays: 5,
      systemErrorRetentionDays: 10,
      pluginAuditRetentionDays: 20,
      alertRetentionDays: 30,
      migrationRetentionDays: 40,
      lockoutRetentionDays: 15,
    },
  });

  const role = await prisma.role.create({
    data: { name: `test-ret-role-${nanoid(8)}`, permissions: ['*'] },
  });
  roleId = role.id;
  const user = await prisma.user.create({
    data: {
      email: `ret-${nanoid(6)}@t.com`,
      username: `ret_${nanoid(4)}`,
      name: 'ret',
      emailVerified: true,
      roles: { connect: { id: roleId } },
    },
  });
  userId = user.id;
  const loc = await prisma.location.create({ data: { name: `ret-loc-${nanoid(8)}` } });
  locationId = loc.id;
  const node = await prisma.node.create({
    data: {
      name: `ret-node-${nanoid(8)}`,
      locationId,
      hostname: 'ret.example.com',
      publicAddress: '10.0.0.61',
      secret: `s-${nanoid(16)}`,
      maxMemoryMb: 1024,
      maxCpuCores: 1,
    },
  });
  nodeId = node.id;
  const template = await prisma.serverTemplate.create({
    data: {
      name: `ret-tpl-${nanoid(8)}`,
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
      uuid: `ret-${nanoid(12)}`,
      name: `ret-srv-${nanoid(8)}`,
      templateId,
      nodeId,
      locationId,
      ownerId: userId,
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      primaryPort: 25594,
      status: 'stopped',
    },
  });
  serverId = server.id;

  const old = (days: number) => new Date(now.getTime() - days * DAY);

  // Server logs: default window override is 5 days.
  for (const [key, ts] of [['old', old(10)], ['fresh', old(1)]] as const) {
    const row = await prisma.serverLog.create({
      data: { serverId, stream: 'system', data: `ret-${key}`, timestamp: ts },
    });
    ids.serverLog.push(row.id);
  }
  for (const [key, ts] of [['old', old(20)], ['fresh', old(2)]] as const) {
    const row = await prisma.systemError.create({
      data: { level: 'error', component: 'RetTest', message: `ret-${key}`, createdAt: ts },
    });
    ids.systemError.push(row.id);
  }
  for (const [key, ts] of [['old', old(30)], ['fresh', old(2)]] as const) {
    const row = await prisma.pluginActionAudit.create({
      data: { pluginName: 'ret-test', action: `ret-${key}`, createdAt: ts },
    });
    ids.pluginAudit.push(row.id);
  }
  for (const [key, ts] of [['old', old(60)], ['fresh', old(2)]] as const) {
    const alert = await prisma.alert.create({
      data: {
        type: 'custom',
        severity: 'warning',
        title: `ret-alert-${key}`,
        message: 'm',
        createdAt: ts,
      },
    });
    ids.alert.push(alert.id);
    const delivery = await prisma.alertDelivery.create({
      data: { alertId: alert.id, channel: 'webhook', target: 'https://example.com', createdAt: ts },
    });
    ids.alertDelivery.push(delivery.id);
  }
  const jobOld = await prisma.migrationJob.create({
    data: {
      status: 'completed',
      sourceUrl: 'https://old.example.com',
      sourceKey: 'k',
      createdAt: old(60),
    },
  });
  const jobRunning = await prisma.migrationJob.create({
    data: {
      status: 'running',
      sourceUrl: 'https://running.example.com',
      sourceKey: 'k',
      createdAt: old(60),
    },
  });
  const jobFresh = await prisma.migrationJob.create({
    data: {
      status: 'completed',
      sourceUrl: 'https://fresh.example.com',
      sourceKey: 'k',
      createdAt: old(2),
    },
  });
  ids.migrationJob.push(jobOld.id, jobRunning.id, jobFresh.id);
  const lockoutOld = await prisma.authLockout.create({
    data: {
      email: `old-${nanoid(6)}@example.com`,
      ipAddress: '10.0.0.1',
      lastFailedAt: old(20),
    },
  });
  const lockoutActive = await prisma.authLockout.create({
    data: {
      email: `active-${nanoid(6)}@example.com`,
      ipAddress: '10.0.0.2',
      lastFailedAt: old(20),
      lockedUntil: new Date(now.getTime() + 60_000),
    },
  });
  const lockoutFresh = await prisma.authLockout.create({
    data: {
      email: `fresh-${nanoid(6)}@example.com`,
      ipAddress: '10.0.0.3',
      lastFailedAt: old(1),
    },
  });
  ids.authLockout.push(lockoutOld.id, lockoutActive.id, lockoutFresh.id);
});

afterAll(async () => {
  await prisma.alertDelivery.deleteMany({ where: { id: { in: ids.alertDelivery } } }).catch(() => {});
  await prisma.alert.deleteMany({ where: { id: { in: ids.alert } } }).catch(() => {});
  await prisma.migrationJob.deleteMany({ where: { id: { in: ids.migrationJob } } }).catch(() => {});
  await prisma.authLockout.deleteMany({ where: { id: { in: ids.authLockout } } }).catch(() => {});
  await prisma.pluginActionAudit.deleteMany({ where: { id: { in: ids.pluginAudit } } }).catch(() => {});
  await prisma.systemError.deleteMany({ where: { id: { in: ids.systemError } } }).catch(() => {});
  await prisma.serverLog.deleteMany({ where: { id: { in: ids.serverLog } } }).catch(() => {});
  if (serverId) await prisma.server.delete({ where: { id: serverId } }).catch(() => {});
  if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  if (nodeId) await prisma.node.delete({ where: { id: nodeId } }).catch(() => {});
  if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
  if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {});
  if (roleId) await prisma.role.delete({ where: { id: roleId } }).catch(() => {});
  if (previousSecurity) {
    await prisma.systemSetting
      .update({
        where: { id: 'security' },
        data: {
          serverLogRetentionDays: previousSecurity.serverLogRetentionDays,
          systemErrorRetentionDays: previousSecurity.systemErrorRetentionDays,
          pluginAuditRetentionDays: previousSecurity.pluginAuditRetentionDays,
          alertRetentionDays: previousSecurity.alertRetentionDays,
          migrationRetentionDays: previousSecurity.migrationRetentionDays,
          lockoutRetentionDays: previousSecurity.lockoutRetentionDays,
        },
      })
      .catch(() => {});
  } else {
    await prisma.systemSetting.delete({ where: { id: 'security' } }).catch(() => {});
  }
});

describe('retention jobs prune every append-only table', () => {
  it('reads configurable windows from SystemSetting', async () => {
    const windows = await loadRetentionWindows(prisma);
    expect(windows).toEqual({
      serverLog: 5,
      systemError: 10,
      pluginAudit: 20,
      alert: 30,
      migration: 40,
      lockout: 15,
    });
  });

  it('prunes old rows and keeps fresh/in-progress ones', async () => {
    const result = await runRetentionPass(prisma, loggerStub, now);
    expect(result.serverLog).toBeGreaterThanOrEqual(1);
    expect(result.systemError).toBeGreaterThanOrEqual(1);
    expect(result.pluginAudit).toBeGreaterThanOrEqual(1);
    expect(result.alert).toBeGreaterThanOrEqual(1);
    expect(result.migration).toBeGreaterThanOrEqual(1);
    expect(result.lockout).toBeGreaterThanOrEqual(1);

    // Old rows gone.
    expect(await prisma.serverLog.findUnique({ where: { id: ids.serverLog[0] } })).toBeNull();
    expect(await prisma.systemError.findUnique({ where: { id: ids.systemError[0] } })).toBeNull();
    expect(await prisma.pluginActionAudit.findUnique({ where: { id: ids.pluginAudit[0] } })).toBeNull();
    expect(await prisma.alert.findUnique({ where: { id: ids.alert[0] } })).toBeNull();
    expect(await prisma.alertDelivery.findUnique({ where: { id: ids.alertDelivery[0] } })).toBeNull();
    expect(await prisma.migrationJob.findUnique({ where: { id: ids.migrationJob[0] } })).toBeNull();
    expect(await prisma.authLockout.findUnique({ where: { id: ids.authLockout[0] } })).toBeNull();

    // Fresh rows and the running migration are kept.
    expect(await prisma.serverLog.findUnique({ where: { id: ids.serverLog[1] } })).not.toBeNull();
    expect(await prisma.systemError.findUnique({ where: { id: ids.systemError[1] } })).not.toBeNull();
    expect(await prisma.pluginActionAudit.findUnique({ where: { id: ids.pluginAudit[1] } })).not.toBeNull();
    expect(await prisma.alert.findUnique({ where: { id: ids.alert[1] } })).not.toBeNull();
    expect(await prisma.alertDelivery.findUnique({ where: { id: ids.alertDelivery[1] } })).not.toBeNull();
    expect(await prisma.migrationJob.findUnique({ where: { id: ids.migrationJob[1] } })).not.toBeNull();
    expect(await prisma.migrationJob.findUnique({ where: { id: ids.migrationJob[2] } })).not.toBeNull();
    // Still-locked auth row is kept even though its last failure is old.
    expect(await prisma.authLockout.findUnique({ where: { id: ids.authLockout[1] } })).not.toBeNull();
    expect(await prisma.authLockout.findUnique({ where: { id: ids.authLockout[2] } })).not.toBeNull();
  });
});
