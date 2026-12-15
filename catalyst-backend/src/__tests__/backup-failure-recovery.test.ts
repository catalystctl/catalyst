import { describe, it, expect } from "vitest";
import { WebSocketGateway } from "../websocket/gateway.js";
import { cleanupStuckBackupStates } from "../services/backup-retention.js";
import { backupFailureReason, isFailedBackupMetadata } from "../lib/backup-progress.js";

/**
 * Regression tests for #446 (a failed archive left the panel showing
 * "Creating backup") and #447 (the panel discarded a backup that was still
 * queued or running, then ignored its late completion).
 */

const loggerStub: any = {
  child: () => loggerStub,
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

function makeSocket() {
  return {
    readyState: 1,
    bufferedAmount: 0,
    sent: [] as any[],
    on: () => {},
    once: () => {},
    off: () => {},
    send: (data: any) => {},
    close: () => {},
    terminate: () => {},
    ping: () => {},
  };
}

function seedAgent(gw: any, nodeId: string, socket: any) {
  gw.agents.set(nodeId, {
    nodeId,
    socket,
    authenticated: true,
    lastHeartbeat: Date.now(),
    agentVersion: "1.0.0",
    protocolVersion: 1,
    connectedAt: Date.now(),
  });
}

/** Minimal in-memory Prisma for the backup/agent paths exercised here. */
function makeDb(seed: {
  servers: any[];
  backups: any[];
}) {
  const servers = seed.servers.map((s) => ({ ...s }));
  const backups = seed.backups.map((b) => ({ ...b }));
  const logs: any[] = [];
  const updates = { servers: [] as any[], backups: [] as any[] };

  const matches = (row: any, where: any): boolean => {
    for (const [key, value] of Object.entries(where ?? {})) {
      if (key === "server") {
        const server = servers.find((s) => s.id === row.serverId);
        if (!server || !matches(server, value)) return false;
      } else if (key === "OR") {
        if (!(value as any[]).some((part) => matches(row, part))) return false;
      } else if (value && typeof value === "object" && !(value instanceof Date)) {
        // { lt, gte, ... } comparisons
        for (const [op, operand] of Object.entries(value as any)) {
          const left = row[key] instanceof Date ? row[key].getTime() : row[key];
          const right = operand instanceof Date ? operand.getTime() : (operand as any);
          if (op === "lt" && !(left < right)) return false;
          if (op === "gte" && !(left >= right)) return false;
        }
      } else if (row[key] !== value) {
        return false;
      }
    }
    return true;
  };

  const sortRows = (rows: any[], orderBy: any) => {
    if (!orderBy) return rows;
    const [field, direction] = Object.entries(orderBy)[0] as [string, string];
    return [...rows].sort((a, b) => {
      const left = a[field] instanceof Date ? a[field].getTime() : a[field];
      const right = b[field] instanceof Date ? b[field].getTime() : b[field];
      return direction === "desc" ? right - left : left - right;
    });
  };

  const db: any = {
    servers,
    backups,
    logs,
    updates,
    systemSetting: { findUnique: async () => null },
    node: { findUnique: async () => null, update: async () => ({}) },
    server: {
      findUnique: async ({ where }: any) =>
        servers.find((s) => matches(s, where)) ?? null,
      findFirst: async ({ where }: any) =>
        servers.find((s) => matches(s, where)) ?? null,
      findMany: async ({ where }: any = {}) =>
        servers.filter((s) => matches(s, where)),
      update: async ({ where, data }: any) => {
        const row = servers.find((s) => matches(s, where));
        if (!row) throw new Error("server not found");
        Object.assign(row, data);
        updates.servers.push({ where, data });
        return row;
      },
      updateMany: async ({ where, data }: any) => {
        const rows = servers.filter((s) => matches(s, where));
        for (const row of rows) Object.assign(row, data);
        updates.servers.push({ where, data, count: rows.length });
        return { count: rows.length };
      },
    },
    backup: {
      findFirst: async ({ where, orderBy }: any) =>
        sortRows(backups.filter((b) => matches(b, where)), orderBy)[0] ?? null,
      findMany: async ({ where, orderBy }: any = {}) =>
        sortRows(backups.filter((b) => matches(b, where)), orderBy),
      update: async ({ where, data }: any) => {
        const row = backups.find((b) => matches(b, where));
        if (!row) throw new Error("backup not found");
        Object.assign(row, data);
        updates.backups.push({ where, data });
        return row;
      },
    },
    serverLog: {
      create: async ({ data }: any) => {
        logs.push(data);
        return data;
      },
    },
  };
  return db;
}

async function ingest(gw: any, nodeId: string, socket: any, message: Record<string, unknown>) {
  await (gw as any).handleAgentMessage(nodeId, socket, JSON.stringify(message), false);
}

describe("failed backup recovery (#446)", () => {
  it("marks the pending backup failed and stops the server when the agent reports a create failure without a server id", async () => {
    const pending = {
      id: "b1",
      serverId: "s1",
      name: "nightly",
      path: "/backups/nightly.tar.gz",
      storageMode: "local",
      sizeMb: 0,
      metadata: { agentPath: "/backups/nightly.tar.gz" },
      createdAt: new Date("2026-01-01T00:00:00Z"),
    };
    const db = makeDb({
      servers: [{ id: "s1", nodeId: "n1", status: "creating_backup" }],
      backups: [pending],
    });
    const gw: any = new WebSocketGateway(db, loggerStub);
    const routed: any[] = [];
    gw.routeToClients = async (serverId: string, msg: any) => {
      routed.push({ serverId, msg });
    };
    const socket = makeSocket();
    seedAgent(gw, "n1", socket);

    await ingest(gw, "n1", socket, {
      type: "agent_error_report",
      level: "error",
      component: "agent:create_backup",
      message: "Backup archive failed: tar exited with status 2",
    });

    expect(isFailedBackupMetadata(db.backups[0].metadata)).toBe(true);
    expect(backupFailureReason(db.backups[0].metadata)).toContain("tar exited with status 2");
    expect(db.servers[0].status).toBe("stopped");
    expect(db.logs.some((log: { data: unknown }) => String(log.data).includes("tar exited with status 2"))).toBe(true);
    expect(routed.map((entry) => entry.msg.type)).toContain("server_state_update");
    expect(routed.map((entry) => entry.msg.type)).toContain("backup_failed");
    gw.destroy();
  });

  it("attributes a create failure to the node's oldest pending backup", async () => {
    const db = makeDb({
      servers: [
        { id: "s1", nodeId: "n1", status: "creating_backup" },
        { id: "s2", nodeId: "n1", status: "creating_backup" },
      ],
      backups: [
        {
          id: "old",
          serverId: "s1",
          name: "old",
          sizeMb: 0,
          metadata: {},
          createdAt: new Date("2026-01-01T00:00:00Z"),
        },
        {
          id: "new",
          serverId: "s2",
          name: "new",
          sizeMb: 0,
          metadata: {},
          createdAt: new Date("2026-01-01T00:05:00Z"),
        },
      ],
    });
    const gw: any = new WebSocketGateway(db, loggerStub);
    gw.routeToClients = async () => {};
    const socket = makeSocket();
    seedAgent(gw, "n1", socket);

    await ingest(gw, "n1", socket, {
      type: "agent_error_report",
      level: "error",
      component: "agent:create_backup",
      message: "disk full",
    });

    const byId = Object.fromEntries(db.backups.map((b: { id: string }) => [b.id, b]));
    expect(isFailedBackupMetadata(byId.old.metadata)).toBe(true);
    expect(isFailedBackupMetadata(byId.new.metadata)).toBe(false);
    expect(db.servers.find((s: { id: string }) => s.id === "s1")?.status).toBe("stopped");
    expect(db.servers.find((s: { id: string }) => s.id === "s2")?.status).toBe("creating_backup");
    gw.destroy();
  });

  it("handles an explicit backup_failed message and rejects one from another node", async () => {
    const db = makeDb({
      servers: [{ id: "s1", nodeId: "n1", status: "creating_backup" }],
      backups: [
        {
          id: "b1",
          serverId: "s1",
          name: "nightly",
          sizeMb: 0,
          metadata: {},
          createdAt: new Date("2026-01-01T00:00:00Z"),
        },
      ],
    });
    const gw: any = new WebSocketGateway(db, loggerStub);
    gw.routeToClients = async () => {};
    const socket = makeSocket();
    seedAgent(gw, "n1", socket);

    await ingest(gw, "n1", socket, {
      type: "backup_failed",
      serverId: "s1",
      backupId: "b1",
      error: "encryption key rejected",
    });

    expect(backupFailureReason(db.backups[0].metadata)).toBe("encryption key rejected");
    expect(db.servers[0].status).toBe("stopped");

    // A node may only report on its own servers.
    db.servers[0].status = "creating_backup";
    db.backups[0].metadata = {};
    const attacker = makeSocket();
    seedAgent(gw, "attacker", attacker);
    await ingest(gw, "attacker", attacker, {
      type: "backup_failed",
      serverId: "s1",
      backupId: "b1",
      error: "forged",
    });
    expect(isFailedBackupMetadata(db.backups[0].metadata)).toBe(false);
    expect(db.servers[0].status).toBe("creating_backup");
    gw.destroy();
  });

  it("clears the failure marker when a late completion arrives and returns the server to stopped", async () => {
    const db = makeDb({
      servers: [{ id: "s1", nodeId: "n1", status: "error" }],
      backups: [
        {
          id: "b1",
          serverId: "s1",
          name: "nightly",
          path: "/backups/nightly.tar.gz",
          storageMode: "local",
          sizeMb: 0,
          checksum: null,
          metadata: { agentPath: "/backups/nightly.tar.gz", backupStatus: "failed", backupError: "timeout" },
          createdAt: new Date("2026-01-01T00:00:00Z"),
        },
      ],
    });
    const gw: any = new WebSocketGateway(db, loggerStub);
    const routed: any[] = [];
    gw.routeToClients = async (_serverId: string, msg: any) => {
      routed.push(msg);
    };
    const socket = makeSocket();
    seedAgent(gw, "n1", socket);

    await ingest(gw, "n1", socket, {
      type: "backup_complete",
      serverId: "s1",
      backupId: "b1",
      backupName: "nightly",
      backupPath: "/backups/nightly.tar.gz",
      sizeMb: 42,
      checksum: "abc",
      encrypted: false,
    });

    expect(db.backups[0].sizeMb).toBe(42);
    expect(isFailedBackupMetadata(db.backups[0].metadata)).toBe(false);
    expect(backupFailureReason(db.backups[0].metadata)).toBeNull();
    expect(db.servers[0].status).toBe("stopped");
    expect(routed.some((msg) => msg.type === "backup_complete")).toBe(true);
    gw.destroy();
  });
});

describe("stuck backup watchdog (#447)", () => {
  const old = new Date(Date.now() - 30 * 60 * 1000);

  function watchdogDb(backups: any[], isOnline = true) {
    return makeDb({
      servers: [
        {
          id: "s1",
          nodeId: "n1",
          status: "creating_backup",
          updatedAt: old,
          node: { isOnline },
        },
      ],
      backups,
    });
  }

  it("defers expiry while the backup is still queued or running on an online agent", async () => {
    const db = watchdogDb([
      {
        id: "b1",
        serverId: "s1",
        name: "nightly",
        sizeMb: 0,
        metadata: {},
        createdAt: old,
      },
    ]);

    await cleanupStuckBackupStates(db, loggerStub, undefined, new Date());

    expect(db.servers[0].status).toBe("creating_backup");
    expect(db.backups).toHaveLength(1);
    expect(isFailedBackupMetadata(db.backups[0].metadata)).toBe(false);
    // The row is touched so the next sweep re-evaluates instead of expiring.
    expect(db.updates.servers.some((u: any) => u.data.updatedAt)).toBe(true);
  });

  it("gives a queued backup extra windows based on its queue position", async () => {
    const db = makeDb({
      servers: [
        {
          id: "s1",
          nodeId: "n1",
          status: "creating_backup",
          updatedAt: old,
          node: { isOnline: true },
        },
        {
          id: "s2",
          nodeId: "n1",
          status: "creating_backup",
          updatedAt: old,
          node: { isOnline: true },
        },
      ],
      backups: [
        {
          id: "running",
          serverId: "s2",
          name: "running",
          sizeMb: 0,
          metadata: {},
          createdAt: old,
        },
        {
          id: "queued",
          serverId: "s1",
          name: "queued",
          sizeMb: 0,
          metadata: {},
          createdAt: new Date(old.getTime() + 1000),
        },
      ],
    });
    // Only the queued server is reported as stuck by the server query stub.
    db.servers = db.servers.filter((s: { id: string }) => s.id === "s1");

    await cleanupStuckBackupStates(db, loggerStub, undefined, new Date());

    expect(db.servers[0].status).toBe("creating_backup");
    expect(isFailedBackupMetadata(db.backups.find((b: { id: string }) => b.id === "queued")!.metadata)).toBe(false);
  });

  it("marks an expired pending backup failed instead of deleting it, and stops the server", async () => {
    const db = watchdogDb([
      {
        id: "b1",
        serverId: "s1",
        name: "nightly",
        sizeMb: 0,
        metadata: {},
        createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      },
    ]);

    await cleanupStuckBackupStates(db, loggerStub, undefined, new Date());

    expect(db.backups).toHaveLength(1);
    expect(isFailedBackupMetadata(db.backups[0].metadata)).toBe(true);
    expect(backupFailureReason(db.backups[0].metadata)).toMatch(/did not report completion/);
    expect(db.servers[0].status).toBe("stopped");
    expect(db.logs.some((log: { data: unknown }) => String(log.data).includes("State Watchdog"))).toBe(true);
  });

  it("expires immediately when the agent is offline", async () => {
    const db = watchdogDb(
      [
        {
          id: "b1",
          serverId: "s1",
          name: "nightly",
          sizeMb: 0,
          metadata: {},
          createdAt: old,
        },
      ],
      false,
    );

    await cleanupStuckBackupStates(db, loggerStub, undefined, new Date());

    expect(isFailedBackupMetadata(db.backups[0].metadata)).toBe(true);
    expect(db.servers[0].status).toBe("stopped");
  });
});
