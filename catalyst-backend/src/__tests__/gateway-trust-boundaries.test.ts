import { describe, it, expect } from "vitest";
import {
  sanitizeIntMetric,
  toByteCounterBig,
} from "../websocket/gateway.js";
import { WebSocketGateway } from "../websocket/gateway.js";

/**
 * Regression tests for agent-message trust boundaries and metric column
 * clamping (audit findings H3/H4/H8, A6 cross-node matrix).
 */

const prismaStub: any = {
  systemSetting: { findUnique: async () => null },
  node: { findUnique: async () => null, update: async () => ({}) },
  server: { findUnique: async () => null, findMany: async () => [] },
};

const loggerStub: any = {
  child: () => loggerStub,
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

function makeFakeSocket() {
  const sent: any[] = [];
  return {
    readyState: 1,
    sent,
    bufferedAmount: 0,
    terminated: false,
    on: () => {},
    once: () => {},
    off: () => {},
    send: (data: any) => sent.push(data),
    close: () => {},
    terminate: () => {},
    ping: () => {},
  };
}

function seedAgent(gw: any, nodeId: string, socket: any, authenticated = true) {
  gw.agents.set(nodeId, {
    nodeId,
    socket,
    authenticated,
    lastHeartbeat: Date.now(),
    agentVersion: "1.0.0",
    protocolVersion: 1,
    connectedAt: Date.now(),
  });
}

describe("metric clamping (int4/int8 column safety)", () => {
  it("H8: sanitizeIntMetric clamps to int4 max when callers pass INT4 ceiling", () => {
    // The batch/single metric paths now pass INT4_MAX as the ceiling — values
    // beyond it must not reach the DB.
    expect(sanitizeIntMetric(3e9, 0, 2147483647)).toBe(2147483647);
    expect(sanitizeIntMetric(-5, 0, 2147483647)).toBe(0);
    expect(sanitizeIntMetric(Number.NaN, 0, 2147483647)).toBe(0);
  });

  it("H8: toByteCounterBig clamps to int8 max (1e20 input must not overflow)", () => {
    expect(toByteCounterBig(1e20)).toBe(9223372036854775807n);
    expect(toByteCounterBig(-1)).toBe(0n);
    expect(toByteCounterBig(Number.NaN)).toBe(0n);
    expect(toByteCounterBig(1024)).toBe(1024n);
  });
});

describe("agent message trust boundaries", () => {
  it("H3: console_output from a node that does not own the server is dropped", async () => {
    let logCreated = 0;
    const gw: any = new WebSocketGateway(
      {
        ...prismaStub,
        server: {
          ...prismaStub.server,
          // Server lives on node "owner-node"
          findUnique: async () => ({ id: "s1", nodeId: "owner-node" }),
        },
        serverLog: { create: async () => void logCreated++ },
      },
      loggerStub,
    );
    const attackerSocket = makeFakeSocket();
    seedAgent(gw, "attacker-node", attackerSocket);

    await gw.handleAgentMessage(
      "attacker-node",
      attackerSocket,
      JSON.stringify({ type: "console_output", serverId: "s1", data: "forged" }),
      false,
    );

    expect(logCreated).toBe(0);
    gw.destroy();
  });

  it("H3: console_output from the owning node still persists", async () => {
    let logCreated = 0;
    const gw: any = new WebSocketGateway(
      {
        ...prismaStub,
        server: {
          findUnique: async () => ({ id: "s1", nodeId: "owner-node" }),
          findMany: async () => [],
        },
        serverLog: { create: async () => void logCreated++ },
      },
      loggerStub,
    );
    const socket = makeFakeSocket();
    seedAgent(gw, "owner-node", socket);

    await gw.handleAgentMessage(
      "owner-node",
      socket,
      JSON.stringify({ type: "console_output", serverId: "s1", data: "hello" }),
      false,
    );

    expect(logCreated).toBe(1);
    gw.destroy();
  });

  it("H4: eula_required from a non-owning node is dropped", async () => {
    const routed: any[] = [];
    const gw: any = new WebSocketGateway(
      {
        ...prismaStub,
        server: {
          findUnique: async () => ({ id: "s1", nodeId: "owner-node" }),
          findMany: async () => [],
        },
      },
      loggerStub,
    );
    (gw as any).routeToClients = async (serverId: string, msg: any) => {
      routed.push({ serverId, msg });
    };
    const socket = makeFakeSocket();
    seedAgent(gw, "attacker-node", socket);

    await gw.handleAgentMessage(
      "attacker-node",
      socket,
      JSON.stringify({
        type: "eula_required",
        serverId: "s1",
        eulaText: "click here evil.com",
      }),
      false,
    );

    expect(routed.length).toBe(0);
    gw.destroy();
  });

  it("cross-node backup_restore_complete is dropped", async () => {
    const gw: any = new WebSocketGateway(
      {
        ...prismaStub,
        server: {
          findUnique: async () => ({ id: "s1", nodeId: "owner-node" }),
          findMany: async () => [],
          updateMany: async () => {
            throw new Error("must not be called");
          },
        },
        backup: { update: async () => ({}) },
      },
      loggerStub,
    );
    (gw as any).routeToClients = async () => {};
    const socket = makeFakeSocket();
    seedAgent(gw, "attacker-node", socket);

    await gw.handleAgentMessage(
      "attacker-node",
      socket,
      JSON.stringify({ type: "backup_restore_complete", serverId: "s1" }),
      false,
    );
    gw.destroy();
  });

  it("cross-node backup_restore_failed cannot revert another node's server", async () => {
    const routed: any[] = [];
    let serverUpdated = 0;
    const gw: any = new WebSocketGateway(
      {
        ...prismaStub,
        server: {
          findUnique: async () => ({ id: "s1", nodeId: "owner-node" }),
          findMany: async () => [],
          updateMany: async () => {
            serverUpdated += 1;
            return { count: 1 };
          },
        },
      },
      loggerStub,
    );
    (gw as any).routeToClients = async (serverId: string, msg: any) => {
      routed.push({ serverId, msg });
    };
    const socket = makeFakeSocket();
    seedAgent(gw, "attacker-node", socket);

    await gw.handleAgentMessage(
      "attacker-node",
      socket,
      JSON.stringify({ type: "backup_restore_failed", serverId: "s1", error: "boom" }),
      false,
    );

    expect(serverUpdated).toBe(0);
    expect(routed.length).toBe(0);
    gw.destroy();
  });

  it("backup_restore_failed from the owning node reverts RESTORING to STOPPED", async () => {
    const routed: any[] = [];
    const gw: any = new WebSocketGateway(
      {
        ...prismaStub,
        server: {
          findUnique: async () => ({ id: "s1", nodeId: "owner-node" }),
          findMany: async () => [],
          updateMany: async () => ({ count: 1 }),
        },
      },
      loggerStub,
    );
    (gw as any).routeToClients = async (serverId: string, msg: any) => {
      routed.push({ serverId, msg });
    };
    const socket = makeFakeSocket();
    seedAgent(gw, "owner-node", socket);

    await gw.handleAgentMessage(
      "owner-node",
      socket,
      JSON.stringify({
        type: "backup_restore_failed",
        serverId: "s1",
        backupId: "b1",
        error: "Backup contains link escaping the server directory",
      }),
      false,
    );

    expect(routed.map((r) => r.msg.type)).toEqual([
      "server_state_update",
      "backup_restore_failed",
    ]);
    expect(routed[0].msg.state).toBe("stopped");
    expect(routed[1].msg.backupId).toBe("b1");
    expect(routed[1].msg.error).toContain("escaping");
    gw.destroy();
  });

  it("agent_error_report cannot flip another node's server to ERROR", async () => {
    let serverUpdated = 0;
    const gw: any = new WebSocketGateway(
      {
        ...prismaStub,
        server: {
          // findFirst scoped by nodeId — attacker node yields nothing.
          findFirst: async () => null,
          findUnique: async () => null,
          findMany: async () => [],
          update: async () => {
            serverUpdated += 1;
            return {};
          },
        },
        serverLog: { create: async () => {} },
      },
      loggerStub,
    );
    const socket = makeFakeSocket();
    seedAgent(gw, "attacker-node", socket);

    await gw.handleAgentMessage(
      "attacker-node",
      socket,
      JSON.stringify({
        type: "agent_error_report",
        component: "backup",
        message: "boom",
        metadata: { serverId: "victim-server" },
      }),
      false,
    );

    expect(serverUpdated).toBe(0);
    gw.destroy();
  });

  it("backup_complete cannot rewrite another server's backup record", async () => {
    let backupUpdated = 0;
    const gw: any = new WebSocketGateway(
      {
        ...prismaStub,
        server: {
          findUnique: async () => ({
            id: "s1",
            nodeId: "n1",
            status: "stopped",
          }),
          findMany: async () => [],
          update: async () => ({}),
        },
        backup: {
          findFirst: async () => null, // scoped lookup (id+serverId) → none
          update: async () => {
            backupUpdated += 1;
            return {};
          },
        },
      },
      loggerStub,
    );
    (gw as any).routeToClients = async () => {};
    const socket = makeFakeSocket();
    seedAgent(gw, "n1", socket);

    await gw.handleAgentMessage(
      "n1",
      socket,
      JSON.stringify({
        type: "backup_complete",
        serverId: "s1",
        backupId: "victim-backup",
        sizeMb: 1,
      }),
      false,
    );

    expect(backupUpdated).toBe(0);
    gw.destroy();
  });

  it("backup_complete with startAfterBackup starts the server again", async () => {
    let serverReads = 0;
    const serverUpdates: any[] = [];
    const gw: any = new WebSocketGateway(
      {
        ...prismaStub,
        server: {
          findUnique: async () => {
            serverReads += 1;
            // First read: the handler sees CREATING_BACKUP; the start-after
            // re-read sees the STOPPED the handler just wrote.
            return {
              id: "s1",
              uuid: "uuid-1",
              nodeId: "n1",
              status: serverReads === 1 ? "creating_backup" : "stopped",
              environment: {},
              primaryIp: null,
              networkMode: "bridge",
              allocatedMemoryMb: 512,
              allocatedCpuCores: 1,
              allocatedDiskMb: 1024,
              primaryPort: 25570,
              portBindings: {},
              suspendedAt: null,
              template: { startup: "echo hi" },
              node: { publicAddress: "10.0.0.1", isOnline: true },
            };
          },
          findMany: async () => [],
          update: async (args: any) => {
            serverUpdates.push(args);
            return {};
          },
        },
        backup: {
          findFirst: async () => ({
            id: "b1",
            serverId: "s1",
            name: "nightly",
            path: "/var/lib/catalyst/backups/b1.tar.gz",
            storageMode: "local",
            sizeMb: 0,
            metadata: { agentPath: "/backups/b1.tar.gz", startAfterBackup: true },
          }),
          update: async () => ({ id: "b1", sizeMb: 12 }),
        },
      },
      loggerStub,
    );
    (gw as any).routeToClients = async () => {};
    const socket = makeFakeSocket();
    seedAgent(gw, "n1", socket);

    await gw.handleAgentMessage(
      "n1",
      socket,
      JSON.stringify({ type: "backup_complete", serverId: "s1", backupId: "b1", sizeMb: 12 }),
      false,
    );

    const startMessages = socket.sent
      .map((raw: string) => JSON.parse(raw))
      .filter((m: any) => m.type === "start_server");
    expect(startMessages.length).toBe(1);
    expect(startMessages[0].serverId).toBe("s1");
    // The handler parks the server at STOPPED before the start is dispatched.
    expect(serverUpdates.some((u) => u?.data?.status === "stopped")).toBe(true);
    gw.destroy();
  });
});

// ============================================================================
// Console output fidelity (regression: angle-bracket stripping)
// ============================================================================

describe("console output is relayed verbatim", () => {
  const OWNED_SERVER = {
    id: "s1",
    nodeId: "owner-node",
    ownerId: "u1",
    access: [],
    node: { id: "owner-node", nodeAssignments: [] },
  };

  it("persists console data with angle brackets and trailing newline intact", async () => {
    const persisted: any[] = [];
    const gw: any = new WebSocketGateway(
      {
        ...prismaStub,
        server: {
          findUnique: async () => OWNED_SERVER,
          findMany: async () => [],
        },
        serverLog: { create: async (args: any) => { persisted.push(args.data); return { id: 1 }; } },
      },
      loggerStub,
    );
    const socket = makeFakeSocket();
    seedAgent(gw, "owner-node", socket);

    const raw = "Xvfb :99 -screen 0 1024x768x24 >/dev/null 2>&1 &\n";
    await gw.handleAgentMessage(
      "owner-node",
      socket,
      JSON.stringify({ type: "console_output", serverId: "s1", data: raw }),
      false,
    );

    // Old behavior stripped every < and > and trimmed the chunk, turning
    // `2>&1` into `2&1` and eating newlines — corrupting what customers see
    // and copy out of the console (this exact line misled an Enshrouded
    // crash-loop investigation).
    expect(persisted.length).toBe(1);
    expect(persisted[0].data).toBe(raw);
    gw.destroy();
  });

  it("relays verbatim data to subscribed console clients", async () => {
    const gw: any = new WebSocketGateway(
      {
        ...prismaStub,
        server: {
          findUnique: async () => OWNED_SERVER,
          findMany: async () => [],
        },
        serverLog: { create: async () => ({ id: 1 }) },
      },
      loggerStub,
    );
    const agentSocket = makeFakeSocket();
    seedAgent(gw, "owner-node", agentSocket);

    // Browser client owned by the server owner, subscribed to the console.
    const browserSocket = makeFakeSocket();
    gw.clients.set("c1", {
      userId: "u1",
      socket: browserSocket,
      subscriptions: new Set(["s1"]),
      consoleSubscriptions: new Set(["s1"]),
    });
    gw.indexClientSubscription("c1", "s1");

    const raw = "server started with args <extra> >/dev/null 2>&1\n";
    await gw.handleAgentMessage(
      "owner-node",
      agentSocket,
      JSON.stringify({ type: "console_output", serverId: "s1", data: raw }),
      false,
    );

    const consoleMessages = browserSocket.sent
      .map((r: string) => JSON.parse(r))
      .filter((m: any) => m.type === "console_output");
    expect(consoleMessages.length).toBe(1);
    expect(consoleMessages[0].data).toBe(raw);
    gw.destroy();
  });
});
