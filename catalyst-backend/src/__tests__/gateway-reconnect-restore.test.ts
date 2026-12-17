import { describe, it, expect, afterEach } from "vitest";
import { WebSocketGateway } from "../websocket/gateway.js";

/**
 * Regression tests for automatic server restoration after a node outage.
 *
 * A host power loss leaves containerd with the container record still present
 * in Exited state. The agent's initial reconcile therefore reports the server
 * as stopped *before* `server_state_sync_complete`, and the old restore branch
 * (which only fired when the container was missing and DB status was still
 * running) never ran. These tests pin the fixed flow:
 *  - desired-running servers are snapshotted at agent connect,
 *  - their non-running state syncs are deferred until reconciliation completes,
 *  - the complete frame restores them when the container is missing OR
 *    affirmatively stopped,
 *  - running/unknown/intentionally-stopped/suspended servers are left alone.
 */

type GatewayCtor = ConstructorParameters<typeof WebSocketGateway>;

interface LoggerStub {
  child(): LoggerStub;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  debug(...args: unknown[]): void;
}

const loggerStub: LoggerStub = {
  child: () => loggerStub,
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

interface FakeSocket {
  readyState: number;
  sent: unknown[];
  bufferedAmount: number;
  on(): void;
  once(): void;
  off(): void;
  send(data: unknown): void;
  close(): void;
  terminate(): void;
  ping(): void;
}

interface ReconcileContextHook {
  desiredRunning: Set<string>;
  desiredStatus: Map<string, string>;
  states: Map<string, { state: string }>;
}

interface FindManyArgs {
  where?: { status?: { in?: string[]; notIn?: string[] } };
  select?: Record<string, boolean>;
}

interface GatewayHooks {
  agents: Map<string, unknown>;
  pendingReconcile: Map<string, ReconcileContextHook>;
  prisma: {
    server: {
      findMany: (args: FindManyArgs) => Promise<unknown>;
    };
  };
  sendToAgent: (nodeId: string, message: unknown) => Promise<boolean>;
  routeToClients: (serverId: string, message: unknown) => Promise<void>;
  broadcastZeroedResourceStats: (serverId: string) => Promise<void>;
  captureReconnectDesiredState(nodeId: string): Promise<void>;
  handleAgentMessage(
    nodeId: string,
    socket: FakeSocket,
    data: string,
    isBinary?: boolean,
  ): Promise<void>;
  destroy(): void;
}

const hooks = (gw: WebSocketGateway): GatewayHooks => gw as unknown as GatewayHooks;

const openGateways: WebSocketGateway[] = [];

afterEach(() => {
  for (const gw of openGateways.splice(0)) {
    gw.destroy();
  }
});

function makeFakeSocket(): FakeSocket {
  const sent: unknown[] = [];
  return {
    readyState: 1,
    sent,
    bufferedAmount: 0,
    on: () => {},
    once: () => {},
    off: () => {},
    send: (data: unknown) => sent.push(data),
    close: () => {},
    terminate: () => {},
    ping: () => {},
  };
}

function seedAgent(gw: WebSocketGateway, nodeId: string, socket: FakeSocket) {
  hooks(gw).agents.set(nodeId, {
    nodeId,
    socket,
    authenticated: true,
    lastHeartbeat: Date.now(),
  });
}

interface ServerRow {
  id: string;
  uuid: string;
  nodeId: string;
  name: string;
  status: string;
  suspendedAt: Date | null;
  allocatedMemoryMb: number;
  allocatedCpuCores: number;
  allocatedDiskMb: number;
  allocatedSwapMb: number;
  ioWeight: number;
  cpuAffinity: string | null;
  primaryPort: number;
  primaryIp: string | null;
  portBindings: Record<string, number>;
  networkMode: string;
  environment: Record<string, string>;
  startupCommand: string | null;
  restartPolicy: string;
  maxCrashCount: number;
  node: { publicAddress: string; serverDataDir: string };
  template: { image: string; startup: string; variables: unknown[] };
}

function makeServerRow(overrides: Partial<ServerRow> = {}): ServerRow {
  return {
    id: "s1",
    uuid: "u1",
    nodeId: "n1",
    name: "Survival",
    status: "running",
    suspendedAt: null,
    allocatedMemoryMb: 2048,
    allocatedCpuCores: 2,
    allocatedDiskMb: 10240,
    allocatedSwapMb: 0,
    ioWeight: 500,
    cpuAffinity: "0-1",
    primaryPort: 25565,
    primaryIp: null,
    portBindings: {},
    networkMode: "bridge",
    environment: {},
    startupCommand: null,
    restartPolicy: "on-failure",
    maxCrashCount: 5,
    node: { publicAddress: "127.0.0.1", serverDataDir: "/var/lib/catalyst/servers" },
    template: { image: "example/image", startup: "run", variables: [] },
    ...overrides,
  };
}

interface DesiredRow {
  id: string;
  status: string;
  suspendedAt: Date | null;
}

interface HarnessOptions {
  captureRows?: DesiredRow[];
  completeRows?: ServerRow[];
  findUniqueRows?: Record<string, ServerRow>;
  sendResult?: boolean;
}

function makeHarness(opts: HarnessOptions = {}) {
  const updates: Array<{ where: { id: string }; data: { status?: string; lastExitCode?: number } }> = [];
  const logs: Array<{ data: { serverId: string; stream: string; data: string } }> = [];
  const routed: Array<Record<string, unknown>> = [];
  const sent: Array<Record<string, unknown>> = [];
  const findManyCalls: FindManyArgs[] = [];

  const prisma = {
    systemSetting: { findUnique: async () => null },
    node: { findUnique: async () => null, update: async () => ({}) },
    server: {
      findMany: async (args: FindManyArgs): Promise<Array<DesiredRow | ServerRow>> => {
        findManyCalls.push(args);
        if (args?.where?.status?.in) return opts.captureRows ?? [];
        if (args?.where?.status?.notIn) return opts.completeRows ?? [];
        return [];
      },
      findUnique: async ({ where }: { where: { id?: string } }) => {
        if (opts.findUniqueRows && where?.id && where.id in opts.findUniqueRows) {
          return opts.findUniqueRows[where.id];
        }
        return null;
      },
      update: async (args: {
        where: { id: string };
        data: { status?: string; lastExitCode?: number };
      }) => {
        updates.push(args);
        return {};
      },
    },
    serverLog: {
      create: async (args: { data: { serverId: string; stream: string; data: string } }) => {
        logs.push(args);
        return { id: "log-1" };
      },
    },
  };

  const gw = new WebSocketGateway(
    prisma as unknown as GatewayCtor[0],
    loggerStub as unknown as GatewayCtor[1],
  );
  openGateways.push(gw);
  const h = hooks(gw);
  const socket = makeFakeSocket();
  seedAgent(gw, "n1", socket);
  h.sendToAgent = async (_nodeId: string, message: unknown) => {
    sent.push(message as Record<string, unknown>);
    return opts.sendResult ?? true;
  };
  h.routeToClients = async (_serverId: string, message: unknown) => {
    routed.push(message as Record<string, unknown>);
  };
  h.broadcastZeroedResourceStats = async () => {};

  const sendSync = (payload: Record<string, unknown>) =>
    h.handleAgentMessage("n1", socket, JSON.stringify(payload), false);

  return { gw, h, socket, sent, updates, logs, routed, findManyCalls, sendSync };
}

const desiredRow = (id: string, status = "running", suspendedAt: Date | null = null): DesiredRow => ({
  id,
  status,
  suspendedAt,
});

describe("reconnect desired-state capture", () => {
  it("captures RUNNING/STARTING/UNHEALTHY servers and skips suspended ones", async () => {
    const { h, findManyCalls } = makeHarness({
      captureRows: [
        desiredRow("s1"),
        desiredRow("s2", "running", new Date()),
        desiredRow("s3", "starting"),
      ],
    });

    await h.captureReconnectDesiredState("n1");

    const ctx = h.pendingReconcile.get("n1");
    expect(ctx).toBeTruthy();
    expect([...(ctx?.desiredRunning ?? new Set<string>())].sort()).toEqual(["s1", "s3"]);
    // Query must select the desired-running states (never stopped/stopping).
    const statusIn = findManyCalls[0]?.where?.status?.in ?? [];
    expect([...statusIn].sort()).toEqual(["running", "starting", "unhealthy"]);
  });

  it("leaves no context when the capture query fails", async () => {
    const { h } = makeHarness();
    h.prisma.server.findMany = async () => {
      throw new Error("db down");
    };

    await h.captureReconnectDesiredState("n1");

    expect(h.pendingReconcile.has("n1")).toBe(false);
  });
});

describe("reconnect restore after node outage", () => {
  it("restores a previously running server whose container exists but is stopped", async () => {
    const server = makeServerRow();
    const { h, sent, updates, logs, sendSync } = makeHarness({
      captureRows: [desiredRow("s1")],
      completeRows: [server],
      findUniqueRows: { s1: server },
    });
    await h.captureReconnectDesiredState("n1");

    // Agent's initial reconcile: container exists in Exited state.
    await sendSync({
      type: "server_state_sync",
      serverUuid: "s1",
      containerId: "s1",
      state: "stopped",
    });
    // The non-running sync must be deferred, not written as stopped.
    expect(updates).toHaveLength(0);
    expect(h.pendingReconcile.get("n1")?.states.get("s1")?.state).toBe("stopped");

    await sendSync({
      type: "server_state_sync_complete",
      nodeId: "n1",
      foundContainers: ["s1"],
      runningContainers: [],
      stoppedContainers: ["s1"],
    });

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: "start_server",
      serverId: "s1",
      serverUuid: "u1",
      // CPU affinity must survive the replay.
      cpuAffinity: "0-1",
    });
    expect(updates.some((u) => u.data?.status === "stopped")).toBe(false);
    expect(logs.some((l) => l.data.data.includes("not running after node reconnect"))).toBe(true);
  });

  it("restores from the complete frame alone (new agent, order-independent)", async () => {
    const server = makeServerRow();
    const { h, sent, updates, logs, sendSync } = makeHarness({
      captureRows: [desiredRow("s1")],
      completeRows: [server],
      findUniqueRows: { s1: server },
    });
    await h.captureReconnectDesiredState("n1");

    // No server_state_sync frame at all: the complete frame is authoritative.
    await sendSync({
      type: "server_state_sync_complete",
      nodeId: "n1",
      foundContainers: ["s1"],
      runningContainers: [],
      stoppedContainers: ["s1"],
    });

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "start_server", serverId: "s1" });
    expect(updates).toHaveLength(0);
    expect(logs.some((l) => l.data.data.includes("not running after node reconnect"))).toBe(true);
  });

  it("works with an older agent that only sends foundContainers plus deferred sync", async () => {
    const server = makeServerRow();
    const { h, sent, sendSync } = makeHarness({
      captureRows: [desiredRow("s1")],
      completeRows: [server],
      findUniqueRows: { s1: server },
    });
    await h.captureReconnectDesiredState("n1");

    await sendSync({
      type: "server_state_sync",
      serverUuid: "s1",
      state: "stopped",
    });
    await sendSync({
      type: "server_state_sync_complete",
      nodeId: "n1",
      foundContainers: ["s1"],
    });

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "start_server", serverId: "s1" });
  });

  it("restores a running server whose container is missing entirely", async () => {
    const server = makeServerRow();
    const { h, sent, sendSync } = makeHarness({
      captureRows: [desiredRow("s1")],
      completeRows: [server],
    });
    await h.captureReconnectDesiredState("n1");

    await sendSync({
      type: "server_state_sync_complete",
      nodeId: "n1",
      foundContainers: [],
      runningContainers: [],
      stoppedContainers: [],
    });

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "start_server", serverId: "s1" });
  });

  it("does not restart a server that is still running after reconnect", async () => {
    const server = makeServerRow();
    const { h, sent, updates, sendSync } = makeHarness({
      captureRows: [desiredRow("s1")],
      completeRows: [server],
      findUniqueRows: { s1: server },
    });
    await h.captureReconnectDesiredState("n1");

    await sendSync({
      type: "server_state_sync",
      serverUuid: "s1",
      state: "running",
    });
    await sendSync({
      type: "server_state_sync_complete",
      nodeId: "n1",
      foundContainers: ["s1"],
      runningContainers: ["s1"],
      stoppedContainers: [],
    });

    expect(sent).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  it("leaves a container with unknown liveness untouched (no double start)", async () => {
    const server = makeServerRow();
    const { h, sent, updates, sendSync } = makeHarness({
      captureRows: [desiredRow("s1")],
      completeRows: [server],
      findUniqueRows: { s1: server },
    });
    await h.captureReconnectDesiredState("n1");

    await sendSync({
      type: "server_state_sync_complete",
      nodeId: "n1",
      foundContainers: ["s1"],
      runningContainers: [],
      stoppedContainers: [],
    });

    expect(sent).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  it("does not restore a server the operator stopped while the node was down", async () => {
    const server = makeServerRow({ status: "stopping" });
    const { h, sent, sendSync } = makeHarness({
      captureRows: [desiredRow("s1")],
      completeRows: [server],
      findUniqueRows: { s1: server },
    });
    await h.captureReconnectDesiredState("n1");

    await sendSync({ type: "server_state_sync", serverUuid: "s1", state: "stopped" });
    await sendSync({
      type: "server_state_sync_complete",
      nodeId: "n1",
      foundContainers: ["s1"],
      runningContainers: [],
      stoppedContainers: ["s1"],
    });

    expect(sent).toHaveLength(0);
  });

  it("does not double-start a server the operator started during reconciliation", async () => {
    // Captured as running, but the operator clicked start before the complete
    // frame arrived (DB now starting) — its own start_server is already out.
    const server = makeServerRow({ status: "starting" });
    const { h, sent, sendSync } = makeHarness({
      captureRows: [desiredRow("s1", "running")],
      completeRows: [server],
      findUniqueRows: { s1: server },
    });
    await h.captureReconnectDesiredState("n1");

    await sendSync({
      type: "server_state_sync_complete",
      nodeId: "n1",
      foundContainers: ["s1"],
      runningContainers: [],
      stoppedContainers: ["s1"],
    });

    expect(sent).toHaveLength(0);
  });

  it("does not restart a server reported crashed after the snapshot was taken", async () => {
    const server = makeServerRow({ status: "crashed" });
    const { h, sent, sendSync } = makeHarness({
      captureRows: [desiredRow("s1", "running")],
      completeRows: [server],
      findUniqueRows: { s1: server },
    });
    await h.captureReconnectDesiredState("n1");

    await sendSync({
      type: "server_state_sync_complete",
      nodeId: "n1",
      foundContainers: ["s1"],
      runningContainers: [],
      stoppedContainers: ["s1"],
    });

    expect(sent).toHaveLength(0);
  });

  it("never captures or restores intentionally stopped servers", async () => {
    // A stopped server is excluded by the capture query and by the complete
    // query (notIn stopped), so a real database returns nothing to restore.
    const { h, sent, findManyCalls, sendSync } = makeHarness({
      captureRows: [],
      completeRows: [],
    });
    await h.captureReconnectDesiredState("n1");

    await sendSync({
      type: "server_state_sync_complete",
      nodeId: "n1",
      foundContainers: ["s1"],
      runningContainers: [],
      stoppedContainers: ["s1"],
    });

    expect(sent).toHaveLength(0);
    expect(findManyCalls[0]?.where?.status?.in).not.toContain("stopped");
    expect(findManyCalls[1]?.where?.status?.notIn).toContain("stopped");
  });

  it("skips suspended servers even if they were running at reconnect", async () => {
    const suspendedAt = new Date();
    const server = makeServerRow({ suspendedAt });
    const { h, sent, sendSync } = makeHarness({
      captureRows: [desiredRow("s1", "running", suspendedAt)],
      completeRows: [server],
      findUniqueRows: { s1: server },
    });
    await h.captureReconnectDesiredState("n1");
    expect(h.pendingReconcile.get("n1")?.desiredRunning.size).toBe(0);

    await sendSync({
      type: "server_state_sync_complete",
      nodeId: "n1",
      foundContainers: ["s1"],
      runningContainers: [],
      stoppedContainers: ["s1"],
    });

    expect(sent).toHaveLength(0);
  });

  it("promotes a STARTING server reported running to RUNNING without restarting it", async () => {
    const server = makeServerRow({ status: "starting" });
    const { h, sent, updates, sendSync } = makeHarness({
      captureRows: [desiredRow("s1", "starting")],
      completeRows: [server],
      findUniqueRows: { s1: server },
    });
    await h.captureReconnectDesiredState("n1");

    await sendSync({ type: "server_state_sync", serverUuid: "s1", state: "running" });
    await sendSync({
      type: "server_state_sync_complete",
      nodeId: "n1",
      foundContainers: ["s1"],
      runningContainers: ["s1"],
      stoppedContainers: [],
    });

    expect(sent).toHaveLength(0);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toEqual({ where: { id: "s1" }, data: { status: "running" } });
  });
});
