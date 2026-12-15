import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { TaskScheduler } from '../services/task-scheduler.js';

/**
 * Regression for audit finding 21: the scheduler's claim was a status string
 * with a 15-minute stale reclaim and no heartbeat, so a legitimate long task
 * could be reclaimed and executed twice. The lease now lives in
 * lockedBy/lockedUntil, renewed by a heartbeat while the task runs.
 */
const loggerStub: any = {
  child: () => loggerStub,
  info: () => {},
  warn: () => {},
  debug: () => {},
  error: () => {},
};

let roleId = '';
let userId = '';
let locationId = '';
let nodeId = '';
let templateId = '';
let serverId = '';
const taskIds: string[] = [];
const previousLease = process.env.TASK_LEASE_MS;

beforeAll(async () => {
  process.env.TASK_LEASE_MS = '150';
  const role = await prisma.role.create({
    data: { name: `test-lease-role-${nanoid(8)}`, permissions: ['*'] },
  });
  roleId = role.id;
  const user = await prisma.user.create({
    data: {
      email: `lease-${nanoid(6)}@t.com`,
      username: `ls_${nanoid(4)}`,
      name: 'ls',
      emailVerified: true,
      roles: { connect: { id: roleId } },
    },
  });
  userId = user.id;
  const loc = await prisma.location.create({ data: { name: `lease-loc-${nanoid(8)}` } });
  locationId = loc.id;
  const node = await prisma.node.create({
    data: {
      name: `lease-node-${nanoid(8)}`,
      locationId,
      hostname: 'lease.example.com',
      publicAddress: '10.0.0.71',
      secret: `s-${nanoid(16)}`,
      maxMemoryMb: 1024,
      maxCpuCores: 1,
    },
  });
  nodeId = node.id;
  const template = await prisma.serverTemplate.create({
    data: {
      name: `lease-tpl-${nanoid(8)}`,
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
      uuid: `lease-${nanoid(12)}`,
      name: `lease-srv-${nanoid(8)}`,
      templateId,
      nodeId,
      locationId,
      ownerId: userId,
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      primaryPort: 25595,
      status: 'stopped',
    },
  });
  serverId = server.id;
});

afterAll(async () => {
  if (previousLease === undefined) delete process.env.TASK_LEASE_MS;
  else process.env.TASK_LEASE_MS = previousLease;
  await prisma.scheduledTask.deleteMany({ where: { id: { in: taskIds } } }).catch(() => {});
  await prisma.systemError.deleteMany({ where: { component: 'TaskScheduler' } }).catch(() => {});
  if (serverId) await prisma.server.delete({ where: { id: serverId } }).catch(() => {});
  if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  if (nodeId) await prisma.node.delete({ where: { id: nodeId } }).catch(() => {});
  if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
  if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {});
  if (roleId) await prisma.role.delete({ where: { id: roleId } }).catch(() => {});
});

function makeScheduler(executor: (task: any) => Promise<void>) {
  const scheduler = new TaskScheduler(prisma, loggerStub);
  scheduler.setTaskExecutor({ executeTask: executor });
  return scheduler;
}

describe('task scheduler lease', () => {
  it('renews the lease while a long task runs and blocks a second worker', async () => {
    const task = await prisma.scheduledTask.create({
      data: {
        serverId,
        name: `lease-task-${nanoid(6)}`,
        action: 'restart',
        schedule: '0 3 * * *',
      },
    });
    taskIds.push(task.id);
    const fullTask = await prisma.scheduledTask.findUniqueOrThrow({ where: { id: task.id } });

    let runs = 0;
    const slow = makeScheduler(async () => {
      runs++;
      await new Promise((r) => setTimeout(r, 300));
    });
    const second = makeScheduler(async () => {
      runs++;
    });

    const firstRun = slow.executeTask(fullTask);
    await new Promise((r) => setTimeout(r, 40));
    // Second worker sees an active lease and skips.
    await second.executeTask(fullTask);
    // Wait past the original 150ms lease; the heartbeat must have extended it.
    await new Promise((r) => setTimeout(r, 160));
    const mid = await prisma.scheduledTask.findUniqueOrThrow({ where: { id: task.id } });
    expect(mid.lockedBy).toBeTruthy();
    expect(mid.lockedUntil!.getTime()).toBeGreaterThan(Date.now());

    await firstRun;
    expect(runs).toBe(1);
    const done = await prisma.scheduledTask.findUniqueOrThrow({ where: { id: task.id } });
    expect(done.lastStatus).toBe('success');
    expect(done.runCount).toBe(1);
    expect(done.lockedBy).toBeNull();
    expect(done.lockedUntil).toBeNull();
  });

  it('reclaims a task whose lease has expired after a crashed worker', async () => {
    const task = await prisma.scheduledTask.create({
      data: {
        serverId,
        name: `lease-expired-${nanoid(6)}`,
        action: 'restart',
        schedule: '0 3 * * *',
        lastStatus: 'running',
        lockedBy: 'dead-worker',
        lockedUntil: new Date(Date.now() - 60_000),
      },
    });
    taskIds.push(task.id);
    const fullTask = await prisma.scheduledTask.findUniqueOrThrow({ where: { id: task.id } });
    let runs = 0;
    const scheduler = makeScheduler(async () => {
      runs++;
    });
    await scheduler.executeTask(fullTask);
    expect(runs).toBe(1);
    const done = await prisma.scheduledTask.findUniqueOrThrow({ where: { id: task.id } });
    expect(done.lastStatus).toBe('success');
    expect(done.lockedBy).toBeNull();
  });
});
