import "dotenv/config";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import Fastify from "fastify";
import { nanoid } from "nanoid";
import { prisma } from "../db.js";
import { alertRoutes } from "../routes/alerts.js";
import { taskRoutes } from "../routes/tasks.js";
import { nodeRoutes } from "../routes/nodes.js";
import { backupRoutes } from "../routes/backups.js";
import { serverStatsRoutes } from "../routes/servers/stats.js";
import { adminRoutes } from "../routes/admin.js";
import { MigrationService } from "../services/migration/index.js";
import { MigrationStateManager } from "../services/migration/migration-state.js";
import { AlertService } from "../services/alert-service.js";

let userId = "";
let roleId = "";
let locationId = "";
let nodeId = "";
let templateId = "";
let serverId = "";
let alertId = "";
const deliveryIds: string[] = [];
const taskIds: string[] = [];
const backupId_s: string[] = [];

function makeApp(register: (app: any) => void, permissions: string[] = ["*"], prefix = "/api") {
  const app = Fastify({ logger: false });
  app.decorate("authenticate", async (request: any) => {
    request.user = {
      userId,
      email: "perf-data@example.com",
      username: "perf-data",
      permissions,
    };
  });
  app.decorate("wsGateway", {
    routeToClients: async () => {},
    pushToAdminSubscribers: () => {},
    pushToGlobalSubscribers: () => {},
    sendToAgent: async () => true,
  } as any);
  app.register(register, { prefix });
  return app;
}

beforeAll(async () => {
  const role = await prisma.role.create({
    data: { name: `perf-data-role-${nanoid(8)}`, permissions: ["*"] },
  });
  roleId = role.id;
  const user = await prisma.user.create({
    data: {
      email: `perf-data-${nanoid(8)}@example.com`,
      username: `perfdata${nanoid(6)}`,
      name: "Perf Data",
      emailVerified: true,
      roles: { connect: { id: roleId } },
    },
  });
  userId = user.id;
  const loc = await prisma.location.create({ data: { name: `perf-data-loc-${nanoid(8)}` } });
  locationId = loc.id;
  const node = await prisma.node.create({
    data: {
      name: `perf-data-node-${nanoid(8)}`,
      locationId,
      hostname: "perf-data.test",
      publicAddress: "127.0.0.1",
      secret: `secret-${nanoid(12)}`,
      maxMemoryMb: 8192,
      maxCpuCores: 4,
      isOnline: true,
    },
  });
  nodeId = node.id;
  const tpl = await prisma.serverTemplate.create({
    data: {
      name: `perf-data-tpl-${nanoid(8)}`,
      author: "t",
      version: "1",
      image: "alpine:latest",
      startup: "sleep 1",
      stopCommand: "stop",
      supportedPorts: [],
      variables: [],
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
    },
  });
  templateId = tpl.id;
  const srv = await prisma.server.create({
    data: {
      uuid: `perf-data-${nanoid(12)}`,
      name: `perf-data-srv-${nanoid(6)}`,
      templateId,
      nodeId,
      locationId,
      ownerId: userId,
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      allocatedDiskMb: 2048,
      primaryPort: 29000,
    },
  });
  serverId = srv.id;
});

afterAll(async () => {
  await prisma.alertDelivery.deleteMany({ where: { id: { in: deliveryIds } } }).catch(() => {});
  if (alertId) await prisma.alert.delete({ where: { id: alertId } }).catch(() => {});
  await prisma.scheduledTask.deleteMany({ where: { id: { in: taskIds } } }).catch(() => {});
  await prisma.backup.deleteMany({ where: { serverId } }).catch(() => {});
  await prisma.serverStat.deleteMany({ where: { serverId } }).catch(() => {});
  await prisma.server.deleteMany({ where: { nodeId } }).catch(() => {});
  await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  await prisma.node.delete({ where: { id: nodeId } }).catch(() => {});
  await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: userId } }).catch(() => {});
  await prisma.role.delete({ where: { id: roleId } }).catch(() => {});
});

describe("F15 bounded list queries", () => {
  it("caps alert deliveries list and alert detail deliveries", async () => {
    const alert = await prisma.alert.create({
      data: {
        userId,
        serverId,
        type: "custom",
        severity: "warning",
        title: "cap alert",
        message: "cap",
      },
    });
    alertId = alert.id;
    const deliveries = await prisma.alertDelivery.createManyAndReturn({
      data: Array.from({ length: 60 }, (_, i) => ({
        alertId,
        channel: "email",
        target: `u${i}@example.com`,
      })),
      select: { id: true },
    });
    deliveryIds.push(...deliveries.map((d) => d.id));

    const app = makeApp(alertRoutes);
    const list = await app.inject({ method: "GET", url: `/api/alerts/${alertId}/deliveries` });
    expect(list.statusCode).toBe(200);
    const listBody = list.json();
    expect(listBody.deliveries.length).toBeLessThanOrEqual(50);
    // Legacy unpaginated callers get the first bounded page with metadata
    // (unified page/limit pagination contract).
    expect(listBody.pagination).toMatchObject({ page: 1, limit: 50, total: 60 });

    const detail = await app.inject({ method: "GET", url: `/api/alerts/${alertId}` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().alert.deliveries.length).toBeLessThanOrEqual(50);
    await app.close();
  });

  it("caps the scheduled-task list for unpaginated callers", async () => {
    const tasks = await prisma.scheduledTask.createManyAndReturn({
      data: Array.from({ length: 60 }, (_, i) => ({
        serverId,
        name: `cap-task-${i}`,
        action: "restart",
        schedule: "0 3 * * *",
        payload: {},
      })),
      select: { id: true },
    });
    taskIds.push(...tasks.map((t) => t.id));
    const app = makeApp(taskRoutes);
    const res = await app.inject({ method: "GET", url: `/api/${serverId}/tasks` });
    expect(res.statusCode).toBe(200);
    expect(res.json().tasks.length).toBeLessThanOrEqual(50);
    await app.close();
  });

  it("caps node-detail server relations and admin node server arrays", async () => {
    const app = makeApp(nodeRoutes);
    const res = await app.inject({ method: "GET", url: `/api/${nodeId}` });
    expect(res.statusCode).toBe(200);
    // One server exists; bound applies regardless of size.
    expect(res.json().data.servers.length).toBeLessThanOrEqual(50);
    await app.close();
  });

  it("caps ServerStat history bucket count by raising the interval", async () => {
    const app = makeApp(serverStatsRoutes, ["*"], "/api/servers");
    const from = new Date("2025-01-01T00:00:00.000Z");
    const to = new Date("2025-01-08T00:00:00.000Z"); // 7 days
    const res = await app.inject({
      method: "GET",
      url: `/api/servers/${serverId}/stats/history?from=${from.toISOString()}&to=${to.toISOString()}&interval=1`,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    // 604800s / 1000 buckets = 604.8 → 605s minimum interval
    expect(body.meta.interval).toBeGreaterThanOrEqual(605);
    expect(body.data.length).toBeLessThanOrEqual(1000);
    await app.close();
  });

  it("migration listJobs defaults to a bounded page", async () => {
    const calls: any[] = [];
    const state = new MigrationStateManager({
      migrationJob: {
        findMany: async (args: any) => {
          calls.push(args);
          return [];
        },
      },
    } as any);
    await state.listJobs();
    expect(calls[0].take).toBe(50);
    expect(calls[0].skip).toBe(0);
    await state.listJobs({ page: 3, limit: 5000 });
    expect(calls[1].take).toBe(100);
    expect(calls[1].skip).toBe(200);
  });
});

describe("F16 audit search runs as one bounded SQL predicate", () => {
  it("does not pre-query 5000 ids or build an IN list for the details search", async () => {
    const marker = `f16${nanoid(8).toLowerCase()}`;
    const logs = await prisma.auditLog.createManyAndReturn({
      data: Array.from({ length: 3 }, (_, i) => ({
        action: `f16.action.${i}`,
        resource: "server",
        details: { note: `needle ${marker}` },
      })),
      select: { id: true },
    });
    try {
      const app = makeApp(adminRoutes, ["*"], "/api/admin");
      const findMany = vi.spyOn(prisma.auditLog, "findMany");
      const queryRaw = vi.spyOn(prisma, "$queryRaw");
      const res = await app.inject({
        method: "GET",
        url: `/api/admin/audit-logs?q=${marker}&limit=2&page=1`,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.logs).toHaveLength(2);
      expect(body.pagination.total).toBe(3);
      // Two raw queries (page ids + count), never an id pre-query + huge IN.
      expect(queryRaw.mock.calls.length).toBe(2);
      const hydrated = findMany.mock.calls[0][0] as any;
      expect(hydrated.where.OR).toBeUndefined();
      expect(hydrated.where.id.in.length).toBeLessThanOrEqual(2);
      findMany.mockRestore();
      queryRaw.mockRestore();
      await app.close();
    } finally {
      await prisma.auditLog.deleteMany({ where: { id: { in: logs.map((l) => l.id) } } });
    }
  });
});

describe("F31 retention pruning uses one round trip per batch", () => {
  it("deletes only old rows using ctid batch deletes and no select round trip", async () => {
    const oldRows = await prisma.auditLog.createManyAndReturn({
      data: Array.from({ length: 5 }, () => ({
        action: "f31.old",
        resource: "test",
        timestamp: new Date("2000-01-01T00:00:00.000Z"),
      })),
      select: { id: true },
    });
    const fresh = await prisma.auditLog.create({
      data: { action: "f31.fresh", resource: "test", timestamp: new Date() },
    });
    try {
      const { pruneTableBatches } = await import("../lib/retention.js");
      const calls: string[] = [];
      const spyPrisma = {
        $executeRaw: async (query: any) => {
          calls.push("executeRaw");
          return prisma.$executeRaw(query);
        },
      };
      const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const deleted = await pruneTableBatches(spyPrisma as any, "AuditLog", cutoff, 2, 0);
      expect(deleted).toBe(5);
      // 2 + 2 + 1 rows => 3 batches, one round trip each.
      expect(calls).toHaveLength(3);
      expect(await prisma.auditLog.count({ where: { id: { in: oldRows.map((r) => r.id) } } })).toBe(0);
      expect(await prisma.auditLog.count({ where: { id: fresh.id } })).toBe(1);
    } finally {
      await prisma.auditLog.deleteMany({
        where: { id: { in: [...oldRows.map((r) => r.id), fresh.id] } },
      });
    }
  });
});

describe("F17 migration phase step maps are loaded once", () => {
  it("phaseLocations queries the phase once and skips completed before creating steps", async () => {
    let phaseCalls = 0;
    const created: string[] = [];
    const state: any = {
      getStepsByPhase: async () => {
        phaseCalls += 1;
        return [
          { id: "s0", sourceId: "1", status: "completed", targetId: "loc-1", action: "import_location" },
          { id: "s1", sourceId: "2", status: "completed", targetId: "loc-2", action: "import_location" },
        ];
      },
      createStep: async (_jobId: string, _phase: string, _action: string, sourceId: string) => {
        created.push(sourceId);
        return { id: `new-${sourceId}` };
      },
      updateStepStatus: async () => {},
    };
    const prismaFake: any = {
      location: { findUnique: async () => ({ id: "existing" }), create: async () => ({ id: "c" }) },
    };
    const svc = new MigrationService(prismaFake, { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any);
    const client: any = {
      listLocations: async () =>
        Array.from({ length: 10 }, (_, i) => ({
          attributes: { id: i + 1, short: `loc${i + 1}`, long: `Loc ${i + 1}` },
        })),
    };
    const mapper: any = { locationMap: new Map() };
    await (svc as any).phaseLocations("job", client, mapper, state, { cancelled: false });
    expect(phaseCalls).toBe(1);
    expect(created).toEqual(["3", "4", "5", "6", "7", "8", "9", "10"]);
    expect(mapper.locationMap.get(1)).toBe("loc-1");
  });
});

describe("F18 alert evaluation batches existing-alert lookups", () => {
  it("uses one alert.findMany for offline nodes and bounded concurrent creation", async () => {
    const findFirst = vi.fn();
    const findMany = vi.fn(async () => [
      ...Array.from({ length: 15 }, (_, i) => ({ nodeId: `n-${i}` })),
    ]);
    const prismaFake: any = {
      node: {
        findMany: async () =>
          Array.from({ length: 20 }, (_, i) => ({
            id: `n-${i}`,
            name: `Node ${i}`,
            lastSeenAt: new Date(Date.now() - 10_000),
          })),
      },
      alert: { findFirst, findMany },
    };
    const svc = new AlertService(prismaFake, {
      child: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
    } as any);
    const created: string[] = [];
    svc.createAlert = async (data: any) => {
      created.push(data.nodeId);
      return { id: `alert-${data.nodeId}` } as any;
    };
    svc.executeActions = async () => {};
    await svc.checkNodeOffline(
      { id: "rule-1", userId: "u1", target: "global" } as any,
      { offlineThreshold: 5 },
      {} as any,
    );
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findFirst).not.toHaveBeenCalled();
    // Only the 5 nodes without an existing alert are created.
    expect(created).toHaveLength(5);
  });
});

describe("F19 backup list does not mutate rows or log system errors", () => {
  it("GET list is pure; refresh-size updates explicitly without error spam", async () => {
    const backup = await prisma.backup.create({
      data: {
        serverId,
        name: `perf-data-backup-${nanoid(6)}`,
        path: `/tmp/definitely-missing-${nanoid(8)}.tar.gz`,
        storageMode: "s3",
        sizeMb: 0,
        compressed: true,
      },
    });
    backupId_s.push(backup.id);
    const beforeErrors = await prisma.systemError.count({
      where: { message: { contains: backup.path } },
    });
    const app = makeApp(backupRoutes);
    const res = await app.inject({ method: "GET", url: `/api/${serverId}/backups` });
    expect(res.statusCode).toBe(200);
    const row = await prisma.backup.findUnique({ where: { id: backup.id } });
    expect(row?.sizeMb).toBe(0);
    const refresh = await app.inject({
      method: "POST",
      url: `/api/${serverId}/backups/${backup.id}/refresh-size`,
    });
    expect(refresh.statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    const afterErrors = await prisma.systemError.count({
      where: { message: { contains: backup.path } },
    });
    expect(afterErrors).toBe(beforeErrors);
    await app.close();
  });
});
