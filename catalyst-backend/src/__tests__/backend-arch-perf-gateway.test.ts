import { describe, it, expect, vi, afterAll } from "vitest";
import { WebSocketGateway } from "../websocket/gateway.js";
import { resolveAllowedUsersForServerBatch } from "../lib/server-access-batch.js";

const loggerStub: any = {
  child: () => loggerStub,
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

const gateways: WebSocketGateway[] = [];
function makeGateway(prismaStub: any): WebSocketGateway {
  const gw = new WebSocketGateway(prismaStub, loggerStub);
  gateways.push(gw);
  return gw;
}

afterAll(() => {
  for (const gw of gateways) {
    try {
      gw.destroy();
    } catch {
      /* ignore */
    }
  }
});

describe("F5 batched allow-list resolution", () => {
  it("resolves any number of candidates in a fixed 4-query batch", async () => {
    let queries = 0;
    const count = <T>(value: T): Promise<T> => {
      queries += 1;
      return Promise.resolve(value);
    };
    const prismaStub: any = {
      role: {
        findMany: () =>
          count([
            { id: "r-read", permissions: ["server.read"], users: [{ id: "u-read" }] },
            { id: "r-admin", permissions: ["*"], users: [{ id: "u-admin" }] },
            { id: "r-node", permissions: ["node.server_manage"], users: [{ id: "u-node" }] },
          ]),
      },
      roleServerGrant: {
        findMany: () =>
          count([
            { permissions: ["console.read"], role: { users: [{ id: "u-sgrant" }] } },
          ]),
      },
      roleNodeGrant: { findMany: () => count([]) },
      nodeAssignment: {
        findMany: () =>
          count([
            { userId: "u-node2", role: null },
            { userId: null, role: { users: [{ id: "u-node" }] } },
          ]),
      },
    };
    const server = {
      id: "s1",
      ownerId: "owner",
      nodeId: "n1",
      access: [
        { userId: "u-explicit", permissions: ["server.read"] },
        { userId: "u-console", permissions: ["console.read"] },
      ],
    };
    const strangers = Array.from({ length: 40 }, (_, i) => `u-stranger-${i}`);
    const candidates = [
      ...strangers,
      "u-read",
      "u-admin",
      "u-node",
      "u-node2",
      "u-sgrant",
    ];

    const allowRead = await resolveAllowedUsersForServerBatch(
      prismaStub,
      server,
      "server.read",
      candidates,
    );
    expect(queries).toBe(4);
    expect(allowRead.has("owner")).toBe(true);
    expect(allowRead.has("u-explicit")).toBe(true);
    expect(allowRead.has("u-read")).toBe(true);
    expect(allowRead.has("u-admin")).toBe(true);
    expect(allowRead.has("u-node")).toBe(true);
    expect(allowRead.has("u-node2")).toBe(false);
    expect(allowRead.has("u-sgrant")).toBe(false);
    for (const stranger of strangers) expect(allowRead.has(stranger)).toBe(false);

    queries = 0;
    const allowConsole = await resolveAllowedUsersForServerBatch(
      prismaStub,
      server,
      "console.read",
      candidates,
    );
    expect(queries).toBe(4);
    expect(allowConsole.has("owner")).toBe(true);
    expect(allowConsole.has("u-console")).toBe(true);
    expect(allowConsole.has("u-sgrant")).toBe(true);
    expect(allowConsole.has("u-admin")).toBe(true);
    expect(allowConsole.has("u-explicit")).toBe(false);
    expect(allowConsole.has("u-read")).toBe(false);
  });

  it("caches the allow-list and is consulted without a cache-bypass flag on routeToClients", async () => {
    let serverLookups = 0;
    const prismaStub: any = {
      server: {
        findUnique: async () => {
          serverLookups += 1;
          return {
            id: "s1",
            ownerId: "owner",
            nodeId: "n1",
            access: [],
            node: { id: "n1", nodeAssignments: [] },
          };
        },
      },
      role: { findMany: async () => [] },
      roleServerGrant: { findMany: async () => [] },
      roleNodeGrant: { findMany: async () => [] },
      nodeAssignment: { findMany: async () => [] },
    };
    const gw = makeGateway(prismaStub);
    const spy = vi.spyOn(gw as any, "getAllowedUsersForServer");
    await gw.routeToClients("s1", { type: "server_state_update", serverId: "s1" });
    expect(spy).toHaveBeenCalledWith("s1");
    expect(serverLookups).toBe(1);
    // Second state-change event (previously bypassed the cache) reuses it.
    await gw.routeToClients("s1", { type: "server_state_update", serverId: "s1" });
    expect(serverLookups).toBe(1);
  });

  it("filters the gateway candidate seed query by the active grantsMode", async () => {
    const capturedWhere: unknown[] = [];
    let marker: { id: string } | null = null;
    const prismaStub = {
      systemSetting: { findFirst: async () => marker },
      server: {
        findUnique: async ({
          include,
        }: {
          include: { node: { select: { nodeAssignments: { where: unknown } } } };
        }) => {
          capturedWhere.push(include.node.select.nodeAssignments.where);
          return null;
        },
      },
    };
    const gw = makeGateway(prismaStub);
    await gw.getAllowedUsersForServer("s1", true);
    expect(capturedWhere[0]).toEqual({ grantsMode: false });

    marker = { id: "security" };
    await gw.getAllowedUsersForServer("s1", true, "console.read");
    expect(capturedWhere[1]).toEqual({ grantsMode: true });
  });

  it("legacy server-access batch filters node assignments to grantsMode:false", async () => {
    let capturedWhere: unknown = null;
    const prismaStub = {
      role: { findMany: async () => [] },
      roleServerGrant: { findMany: async () => [] },
      roleNodeGrant: { findMany: async () => [] },
      nodeAssignment: {
        findMany: async ({ where }: { where: unknown }) => {
          capturedWhere = where;
          return [];
        },
      },
    };
    await resolveAllowedUsersForServerBatch(
      prismaStub as unknown as Parameters<typeof resolveAllowedUsersForServerBatch>[0],
      { id: "s1", ownerId: "owner", nodeId: "n1", access: [] },
      "server.read",
      ["u1"],
    );
    expect((capturedWhere as { grantsMode?: boolean } | null)?.grantsMode).toBe(false);
  });
});

describe("F7 reverse client index", () => {
  it("only iterates clients indexed for the server, never every connected client", async () => {
    const prismaStub: any = {};
    const gw = makeGateway(prismaStub);
    (gw as any).getAllowedUsersForServer = async () =>
      new Set(["u-subscribed"]);

    const touched = new Set<string>();
    const makeClient = (userId: string, serverId: string | null) => {
      const subscriptions = new Set<string>(serverId ? [serverId] : []);
      const proxiedSubs = new Proxy(subscriptions, {
        get(target, prop, receiver) {
          if (prop === "has") {
            return (value: string) => {
              touched.add(userId);
              return target.has(value);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      return {
        userId,
        authenticated: true,
        subscriptions: proxiedSubs,
        consoleSubscriptions: new Set<string>(),
        socket: { readyState: 1, bufferedAmount: 0, send: () => {} },
      };
    };
    // 500 unrelated clients on other servers.
    for (let i = 0; i < 500; i++) {
      (gw as any).clients.set(`other-${i}`, makeClient(`u-other-${i}`, `srv-other-${i}`));
    }
    const subscribedId = "target-client";
    const subscribed = makeClient("u-subscribed", "srv-target");
    (gw as any).clients.set(subscribedId, subscribed);
    (gw as any).indexClientSubscription(subscribedId, "srv-target");

    await gw.routeToClients("srv-target", { type: "server_state_update", serverId: "srv-target" });

    expect(touched.has("u-other-0")).toBe(false);
    expect(touched.has("u-other-499")).toBe(false);
    expect(touched.has("u-subscribed")).toBe(true);
  });
});

describe("F8 resource_stats server metadata cache", () => {
  it("caches the selected server fields across samples and invalidates on demand", async () => {
    let lookups = 0;
    let lastSelect: any = null;
    const prismaStub: any = {
      server: {
        findUnique: async ({ select }: any) => {
          lookups += 1;
          lastSelect = select;
          return {
            id: "s1",
            nodeId: "n1",
            allocatedCpuCores: 4,
            allocatedMemoryMb: 4096,
            allocatedDiskMb: 20480,
          };
        },
      },
    };
    const gw = makeGateway(prismaStub);
    const a = await (gw as any).getServerStatsMeta("s1");
    const b = await (gw as any).getServerStatsMeta("s1");
    expect(a.id).toBe("s1");
    expect(b.allocatedMemoryMb).toBe(4096);
    expect(lookups).toBe(1);
    expect(Object.keys(lastSelect).sort()).toEqual(
      ["allocatedCpuCores", "allocatedDiskMb", "allocatedMemoryMb", "id", "nodeId"].sort(),
    );
    gw.invalidateServerStatsMeta("s1");
    await (gw as any).getServerStatsMeta("s1");
    expect(lookups).toBe(2);
  });
});

describe("F9 stuck-state reversion batched", () => {
  it("batches server updates, backup lookup and log inserts with bounded fan-out", async () => {
    const calls: Record<string, number> = {};
    const bump = (name: string) => {
      calls[name] = (calls[name] ?? 0) + 1;
    };
    const prismaStub: any = {
      server: {
        findMany: async () => {
          bump("server.findMany");
          return [
            { id: "s1", status: "creating_backup" },
            { id: "s2", status: "restoring" },
          ];
        },
        update: async () => {
          bump("server.update");
          return {};
        },
        updateMany: async () => {
          bump("server.updateMany");
          return { count: 2 };
        },
      },
      backup: {
        findMany: async () => {
          bump("backup.findMany");
          return [{ id: "b1", serverId: "s1", metadata: null }];
        },
        update: async () => {
          bump("backup.update");
          return {};
        },
      },
      serverLog: {
        createMany: async () => {
          bump("serverLog.createMany");
          return { count: 2 };
        },
      },
    };
    const gw = makeGateway(prismaStub);
    const routed: Array<{ serverId: string; type: string }> = [];
    (gw as any).routeToClients = async (serverId: string, msg: any) => {
      routed.push({ serverId, type: msg.type });
    };
    (gw as any).broadcastZeroedResourceStats = async () => {};

    await (gw as any).revertStuckBackupStatesForNode("n1");

    expect(calls["server.findMany"]).toBe(1);
    expect(calls["server.updateMany"]).toBe(1);
    expect(calls["server.update"]).toBeUndefined();
    expect(calls["backup.findMany"]).toBe(1);
    expect(calls["serverLog.createMany"]).toBe(1);
    expect(calls["backup.update"]).toBe(1);
    expect(routed.filter((r) => r.type === "server_state_update")).toHaveLength(2);
    expect(routed.filter((r) => r.type === "backup_updated")).toHaveLength(1);
  });
});
