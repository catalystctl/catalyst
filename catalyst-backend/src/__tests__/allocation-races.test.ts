import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { allocateIpForServer, releaseIpForServer } from '../utils/ipam.js';
import { lockAdvisoryTx, lockNodeAllocation, withPostgresAdvisoryLock } from '../lib/db-lock.js';
import { tryAcquireLock } from '../lib/distributed-lock.js';

/**
 * Regression for audit finding 8: concurrent allocation paths could overcommit
 * or fail with P2002. Covers:
 *  - IPAM auto-allocation retrying on a P2002 race instead of failing,
 *  - the per-node advisory lock serializing concurrent placement work,
 *  - the alert/service advisory lock refusing a second holder.
 */
let roleId = '';
let userId = '';
let locationId = '';
let nodeId = '';
let templateId = '';
const serverIds: string[] = [];
let poolId = '';

beforeAll(async () => {
  const role = await prisma.role.create({
    data: { name: `test-race-role-${nanoid(8)}`, permissions: ['*'] },
  });
  roleId = role.id;
  const user = await prisma.user.create({
    data: {
      email: `race-${nanoid(6)}@t.com`,
      username: `rc_${nanoid(4)}`,
      name: 'rc',
      emailVerified: true,
      roles: { connect: { id: roleId } },
    },
  });
  userId = user.id;
  const loc = await prisma.location.create({ data: { name: `race-loc-${nanoid(8)}` } });
  locationId = loc.id;
  const node = await prisma.node.create({
    data: {
      name: `race-node-${nanoid(8)}`,
      locationId,
      hostname: 'race.example.com',
      publicAddress: '10.0.0.81',
      secret: `s-${nanoid(16)}`,
      maxMemoryMb: 8192,
      maxCpuCores: 4,
    },
  });
  nodeId = node.id;
  const template = await prisma.serverTemplate.create({
    data: {
      name: `race-tpl-${nanoid(8)}`,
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
  for (let i = 0; i < 2; i++) {
    const server = await prisma.server.create({
      data: {
        uuid: `race-${nanoid(12)}`,
        name: `race-srv-${nanoid(8)}`,
        templateId,
        nodeId,
        locationId,
        ownerId: userId,
        allocatedMemoryMb: 512,
        allocatedCpuCores: 1,
        primaryPort: 25610 + i,
        status: 'stopped',
      },
    });
    serverIds.push(server.id);
  }
});

afterAll(async () => {
  await prisma.ipAllocation.deleteMany({ where: { serverId: { in: serverIds } } }).catch(() => {});
  if (poolId) await prisma.ipPool.delete({ where: { id: poolId } }).catch(() => {});
  await prisma.server.deleteMany({ where: { id: { in: serverIds } } }).catch(() => {});
  if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  if (nodeId) await prisma.node.delete({ where: { id: nodeId } }).catch(() => {});
  if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
  if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {});
  if (roleId) await prisma.role.delete({ where: { id: roleId } }).catch(() => {});
});

describe('allocation race protection', () => {
  it('serializes concurrent transactions on the same node advisory lock', async () => {
    const events: string[] = [];
    const first = prisma.$transaction(
      async (tx) => {
        await lockNodeAllocation(tx, nodeId);
        events.push('first-start');
        await new Promise((r) => setTimeout(r, 200));
        events.push('first-end');
      },
      { maxWait: 10_000, timeout: 10_000 },
    );
    await new Promise((r) => setTimeout(r, 30));
    const second = prisma.$transaction(
      async (tx) => {
        await lockNodeAllocation(tx, nodeId);
        events.push('second-start');
        events.push('second-end');
      },
      { maxWait: 10_000, timeout: 10_000 },
    );
    await Promise.all([first, second]);
    expect(events).toEqual(['first-start', 'first-end', 'second-start', 'second-end']);
  });

  it('retries auto IP allocation on a P2002 race and takes the next IP', async () => {
    const pool = await prisma.ipPool.create({
      data: {
        nodeId,
        networkName: `race-net-${nanoid(6)}`,
        cidr: '10.77.0.0/28',
        startIp: '10.77.0.2',
        endIp: '10.77.0.6',
      },
    });
    poolId = pool.id;
    // Simulate a concurrent allocation taking .2 between our snapshot and the
    // insert: the first create call fails P2002, the retry must take .3.
    let createCalls = 0;
    const fakePrisma: any = {
      ipPool: {
        findUnique: async () => ({
          id: pool.id,
          nodeId,
          networkName: pool.networkName,
          cidr: pool.cidr,
          gateway: null,
          startIp: pool.startIp,
          endIp: pool.endIp,
          reserved: pool.reserved,
          allocations: [],
        }),
      },
      ipAllocation: {
        deleteMany: async () => ({ count: 0 }),
        create: async ({ data }: any) => {
          createCalls++;
          if (createCalls === 1) {
            const err: any = new Error('unique violation');
            err.code = 'P2002';
            throw err;
          }
          return prisma.ipAllocation.create({ data });
        },
      },
    };
    try {
      const ip = await allocateIpForServer(fakePrisma, {
        nodeId,
        networkName: pool.networkName,
        serverId: serverIds[0],
      });
      expect(createCalls).toBe(2);
      expect(ip).toBe('10.77.0.3');
      const row = await prisma.ipAllocation.findFirst({ where: { serverId: serverIds[0] } });
      expect(row?.ip).toBe('10.77.0.3');
      await releaseIpForServer(prisma, serverIds[0]);
    } finally {
      await prisma.ipAllocation.deleteMany({ where: { poolId: pool.id } }).catch(() => {});
      await prisma.ipPool.delete({ where: { id: pool.id } }).catch(() => {});
      poolId = '';
    }
  });

  it('distributed lock can renew its TTL while the owner still holds it', async () => {
    const calls: any[] = [];
    const fakeRedis: any = {
      set: async () => true,
      evalSha: async (script: string, keys: string[], args: any[]) => {
        calls.push({ script, keys, args });
        return 1;
      },
    };
    const acquisition = await tryAcquireLock('test-renew-lock', 1500, 0, fakeRedis);
    expect(acquisition.status).toBe('acquired');
    if (acquisition.status !== 'acquired') return;
    expect(await acquisition.lock.renew(5000)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].script).toContain('EXPIRE');
    expect(calls[0].args[1]).toBe(5);
  });

  it('withPostgresAdvisoryLock refuses a second holder without Redis', async () => {
    let releaseHolder: () => void = () => {};
    const holderReady = new Promise<void>((resolve) => {
      void prisma
        .$transaction(
          async (tx) => {
            await lockAdvisoryTx(tx, 'test-alert-lock');
            resolve();
            await new Promise<void>((r) => {
              releaseHolder = r;
            });
          },
          { timeout: 10_000, maxWait: 10_000 },
        )
        .catch(() => {});
    });
    await holderReady;
    const skipped = await withPostgresAdvisoryLock(prisma, 'test-alert-lock', async () => 'ran');
    expect(skipped).toBeUndefined();
    releaseHolder();
    await new Promise((r) => setTimeout(r, 50));
    const ran = await withPostgresAdvisoryLock(prisma, 'test-alert-lock', async () => 'ran');
    expect(ran).toBe('ran');
  });
});
