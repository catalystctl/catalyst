import { describe, it, expect, vi, afterAll } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import { TaskScheduler } from "../services/task-scheduler.js";
import { WebSocketGateway } from "../websocket/gateway.js";

const loggerStub: any = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  child: () => loggerStub,
};

const gateways: WebSocketGateway[] = [];
afterAll(() => {
  for (const gw of gateways) {
    try {
      gw.destroy();
    } catch {
      /* ignore */
    }
  }
});

function dueTask(i: number) {
  return {
    id: `task-${i}`,
    serverId: `srv-${i}`,
    name: `Task ${i}`,
    action: "command",
    payload: {},
    schedule: "*/5 * * * *",
    enabled: true,
    nextRunAt: new Date(Date.now() - 1000),
    lastStatus: null,
    lastRunAt: null,
  };
}

describe("F10 single-timer task scheduler", () => {
  it("uses one interval and never imports node-cron", () => {
    const src = readFileSync(join(process.cwd(), "src/services/task-scheduler.ts"), "utf8");
    expect(src).not.toContain("node-cron");
    expect(src).not.toContain("cron.schedule");
  });

  it("polls only indexed due tasks with a bounded batch and bounded concurrency", async () => {
    const findManyCalls: any[] = [];
    const prismaStub: any = {
      scheduledTask: {
        count: async () => 10,
        findMany: async (args: any) => {
          findManyCalls.push(args);
          if (args?.where?.nextRunAt?.lte) {
            return Array.from({ length: 10 }, (_, i) => dueTask(i));
          }
          return [];
        },
        updateMany: async () => ({ count: 1 }),
        update: async () => ({}),
      },
      server: { findUnique: async () => ({ id: "srv" }) },
    };
    const scheduler = new TaskScheduler(prismaStub, loggerStub);
    let active = 0;
    let maxActive = 0;
    let executed = 0;
    scheduler.executeTask = async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      executed += 1;
      await new Promise((r) => setTimeout(r, 10));
      active -= 1;
    };

    await scheduler.checkAndUpdateTasks();

    expect(executed).toBe(10);
    expect(maxActive).toBeLessThanOrEqual(5);
    expect(maxActive).toBeGreaterThan(1);
    const dueCall = findManyCalls.find((c) => c?.where?.nextRunAt?.lte);
    expect(dueCall).toBeTruthy();
    expect(dueCall.where.enabled).toBe(true);
    expect(dueCall.take).toBeLessThanOrEqual(100);
    expect(dueCall.where.OR).toBeUndefined();
  });

  it("scheduleTask/unscheduleTask do not create per-task timers", async () => {
    const prismaStub: any = {
      scheduledTask: {
        count: async () => 1,
        update: async () => ({}),
        updateMany: async () => ({ count: 1 }),
      },
    };
    const scheduler = new TaskScheduler(prismaStub, loggerStub);
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const before = setIntervalSpy.mock.calls.length;
    scheduler.scheduleTask(dueTask(1));
    scheduler.unscheduleTask("task-1");
    expect(setIntervalSpy.mock.calls.length).toBe(before);
    expect((scheduler as any).scheduledJobs).toBeUndefined();
    setIntervalSpy.mockRestore();
  });
});

describe("F11 missed-task recovery does not block boot and is bounded", () => {
  it("start() resolves without awaiting recovery", async () => {
    const prismaStub: any = {
      scheduledTask: {
        count: async () => 0,
        findMany: async () => [],
        updateMany: async () => ({ count: 0 }),
      },
    };
    const scheduler = new TaskScheduler(prismaStub, loggerStub);
    let recoveryStarted = false;
    scheduler.recoverMissedTasks = () => {
      recoveryStarted = true;
      return new Promise<void>(() => {});
    };
    const started = Date.now();
    await scheduler.start();
    expect(Date.now() - started).toBeLessThan(1000);
    scheduler.stop();
  });

  it("runs missed tasks with bounded concurrency instead of serially", async () => {
    const prismaStub: any = {
      scheduledTask: {
        findMany: async () => Array.from({ length: 12 }, (_, i) => dueTask(i)),
      },
    };
    const scheduler = new TaskScheduler(prismaStub, loggerStub);
    let active = 0;
    let maxActive = 0;
    let executed = 0;
    scheduler.executeTask = async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      executed += 1;
      await new Promise((r) => setTimeout(r, 10));
      active -= 1;
    };
    await scheduler.recoverMissedTasks();
    expect(executed).toBe(12);
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(5);
  });

  it("gateway exposes server state-update events for event-driven waits (no DB poll)", async () => {
    const prismaStub: any = {};
    const gw = new WebSocketGateway(prismaStub, loggerStub);
    gateways.push(gw);
    (gw as any).getAllowedUsersForServer = async () => null;
    const seen: string[] = [];
    const unsubscribe = gw.onServerStateUpdate("srv-1", (state) => seen.push(state));
    await gw.routeToClients("srv-1", {
      type: "server_state_update",
      serverId: "srv-1",
      state: "stopped",
    });
    expect(seen).toEqual(["stopped"]);
    unsubscribe();
    await gw.routeToClients("srv-1", {
      type: "server_state_update",
      serverId: "srv-1",
      state: "running",
    });
    expect(seen).toEqual(["stopped"]);
  });
});
