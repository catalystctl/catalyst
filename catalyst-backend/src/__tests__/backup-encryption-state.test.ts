/**
 * GHSA-hg89-9qpg-jx76 — an archive can be uploaded as an encrypted backup
 * after the agent's encryption step fails.
 *
 * `backup_complete` reads the backup row, records the agent's result (including
 * the verified `encrypted` flag), and only then uploads to S3/SFTP. The upload
 * branches used to spread that PRE-completion snapshot back over the row, which
 * restored the create-time `metadata.encrypted` (`true` whenever a key was
 * configured) and overwrote the `false` the agent had just reported. The
 * archive that reached S3/SFTP was plaintext while the row said "encrypted", so
 * a storage reader without the Catalyst key could read the server's files and
 * every restore tried to decrypt a plain archive.
 *
 * These tests pin the three parts of the fix:
 *   1. remote-upload writes merge onto the row as the completion left it,
 *   2. a backup whose stored metadata says encryption was requested but whose
 *      verified archive is plaintext is never published,
 *   3. the `remoteUploadStatus` transition and the `backup_updated` fan-out
 *      still happen for the normal paths.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const uploads = vi.hoisted(() => ({ s3: [] as any[], sftp: [] as any[] }));

// Only the two uploads are replaced: `createServerBackup` below uses the real
// path helpers from the same module.
vi.mock("../services/backup-storage.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/backup-storage.js")>();
  return {
    ...actual,
    streamAgentBackupToS3: vi.fn(async (...args: any[]) => {
      uploads.s3.push(args);
    }),
    streamAgentBackupToSftp: vi.fn(async (...args: any[]) => {
      uploads.sftp.push(args);
    }),
  };
});

vi.mock("../services/error-logger.js", () => ({
  captureSystemError: vi.fn(async () => {}),
  setErrorLoggerGateway: vi.fn(),
}));

import { WebSocketGateway } from "../websocket/gateway.js";
import { createServerBackup } from "../services/create-backup.js";

const loggerStub: any = {
  child: () => loggerStub,
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

const AGENT_PATH = "/var/lib/catalyst/backups/uuid-1/nightly.tar.gz";
const STORAGE_KEY = "srv-1/nightly.tar.gz";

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

/**
 * Minimal in-memory Prisma.
 *
 * Reads hand back a detached copy of the row, like Prisma does: the regression
 * only reproduces when the pre-completion snapshot is a different object from
 * the one the update writes.
 */
function makeDb(seed: { servers?: any[]; backups?: any[] } = {}) {
  const clone = <T>(row: T): T => {
    if (!row || typeof row !== "object") return row;
    const copy: any = { ...(row as any) };
    if (copy.metadata && typeof copy.metadata === "object") {
      copy.metadata = JSON.parse(JSON.stringify(copy.metadata));
    }
    return copy;
  };

  const servers = (seed.servers ?? []).map(clone);
  const backups = (seed.backups ?? []).map(clone);
  const logs: any[] = [];
  const updates = { servers: [] as any[], backups: [] as any[] };

  const matches = (row: any, where: any): boolean => {
    for (const [key, value] of Object.entries(where ?? {})) {
      if (key === "server") {
        const server = servers.find((s) => s.id === row.serverId);
        if (!server || !matches(server, value)) return false;
      } else if (value && typeof value === "object" && !(value instanceof Date)) {
        for (const [op, operand] of Object.entries(value as any)) {
          const left = row[key] instanceof Date ? row[key].getTime() : row[key];
          const right = operand instanceof Date ? operand.getTime() : (operand as any);
          if (op === "lt" && !(left < right)) return false;
          if (op === "gt" && !(left > right)) return false;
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
      findUnique: async ({ where }: any) => clone(servers.find((s) => matches(s, where)) ?? null),
      findFirst: async ({ where }: any) => clone(servers.find((s) => matches(s, where)) ?? null),
      findMany: async ({ where }: any = {}) => servers.filter((s) => matches(s, where)).map(clone),
      update: async ({ where, data }: any) => {
        const row = servers.find((s) => matches(s, where));
        if (!row) throw new Error("server not found");
        Object.assign(row, data);
        updates.servers.push({ where, data });
        return clone(row);
      },
      updateMany: async ({ where, data }: any) => {
        const rows = servers.filter((s) => matches(s, where));
        for (const row of rows) Object.assign(row, data);
        updates.servers.push({ where, data, count: rows.length });
        return { count: rows.length };
      },
    },
    backup: {
      create: async ({ data }: any) => {
        const row = { id: `b${backups.length + 1}`, createdAt: new Date(), ...data };
        backups.push(clone(row));
        return clone(row);
      },
      findUnique: async ({ where }: any) => clone(backups.find((b) => matches(b, where)) ?? null),
      findFirst: async ({ where, orderBy }: any) =>
        clone(sortRows(backups.filter((b) => matches(b, where)), orderBy)[0] ?? null),
      findMany: async ({ where, orderBy }: any = {}) =>
        sortRows(backups.filter((b) => matches(b, where)), orderBy).map(clone),
      update: async ({ where, data }: any) => {
        const row = backups.find((b) => matches(b, where));
        if (!row) throw new Error("backup not found");
        Object.assign(row, clone(data));
        updates.backups.push({ where, data });
        return clone(row);
      },
      deleteMany: async () => ({ count: 0 }),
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

/** The server row the gateway loads with `include: { node: true }`. */
function serverRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "s1",
    uuid: "uuid-1",
    nodeId: "n1",
    status: "stopped",
    backupRetentionCount: 0,
    backupRetentionDays: 0,
    node: { id: "n1", isOnline: true },
    ...overrides,
  };
}

/**
 * A backup created while `BACKUP_ENCRYPTION_KEY` was configured.
 *
 * 1.95.1 recorded the request in `metadata.encrypted` (there was nothing else
 * to record it in); rows created by the fixed panel also carry
 * `encryptionRequested`, which is what the upload guard reads.
 */
function backupRow(overrides: Record<string, unknown> = {}, metadata: Record<string, unknown> = {}) {
  return {
    id: "b1",
    serverId: "s1",
    name: "nightly",
    path: "/var/lib/catalyst/backups/uuid-1/nightly.tar.gz",
    storageMode: "s3",
    sizeMb: 0,
    checksum: null,
    metadata: { agentPath: AGENT_PATH, storageKey: STORAGE_KEY, encrypted: true, ...metadata },
    createdAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

function completionEvent(overrides: Record<string, unknown> = {}) {
  return {
    type: "backup_complete",
    serverId: "s1",
    backupId: "b1",
    backupName: "nightly",
    backupPath: AGENT_PATH,
    sizeMb: 42,
    checksum: "abc",
    encrypted: false,
    ...overrides,
  };
}

async function ingest(
  gw: any,
  nodeId: string,
  socket: any,
  message: Record<string, unknown>,
) {
  await gw.handleAgentMessage(nodeId, socket, JSON.stringify(message), false);
}

function makeGateway(db: any) {
  const gw: any = new WebSocketGateway(db, loggerStub);
  const routed: any[] = [];
  gw.routeToClients = async (serverId: string, msg: any) => {
    routed.push({ serverId, msg });
  };
  const socket = makeSocket();
  seedAgent(gw, "n1", socket);
  return { gw, routed, socket };
}

beforeEach(() => {
  uploads.s3.length = 0;
  uploads.sftp.length = 0;
});

describe("backup_complete keeps the verified encryption state", () => {
  it("keeps encrypted: false after the S3 upload path", async () => {
    const db = makeDb({ servers: [serverRow()], backups: [backupRow({ storageMode: "s3" })] });
    const { gw, routed, socket } = makeGateway(db);

    await ingest(gw, "n1", socket, completionEvent({ encrypted: false }));

    // The upload ran …
    expect(uploads.s3).toHaveLength(1);
    // … and the row still says what the agent verified: plaintext.
    expect(db.backups[0].metadata.encrypted).toBe(false);
    // The transition the UI keys off is preserved, and so are the fields the
    // upload needed (they must not be dropped by the narrower merge either).
    expect(db.backups[0].metadata.remoteUploadStatus).toBe("completed");
    expect(db.backups[0].metadata.storageKey).toBe(STORAGE_KEY);
    expect(db.backups[0].metadata.agentPath).toBe(AGENT_PATH);
    expect(routed.some((entry) => entry.msg.type === "backup_updated")).toBe(true);
    expect(db.backups[0].sizeMb).toBe(42);
    gw.destroy();
  });

  it("keeps encrypted: false after the SFTP upload path", async () => {
    const db = makeDb({
      servers: [serverRow()],
      backups: [backupRow({ storageMode: "sftp" })],
    });
    const { gw, routed, socket } = makeGateway(db);

    await ingest(gw, "n1", socket, completionEvent({ encrypted: false }));

    expect(uploads.sftp).toHaveLength(1);
    expect(db.backups[0].metadata.encrypted).toBe(false);
    expect(db.backups[0].metadata.remoteUploadStatus).toBe("completed");
    expect(routed.some((entry) => entry.msg.type === "backup_updated")).toBe(true);
    gw.destroy();
  });

  it("keeps encrypted: true and records the completed upload for an encrypted archive", async () => {
    const db = makeDb({
      servers: [serverRow()],
      backups: [backupRow({ storageMode: "s3" }, { encryptionRequested: true })],
    });
    const { gw, socket } = makeGateway(db);

    await ingest(gw, "n1", socket, completionEvent({ encrypted: true }));

    expect(uploads.s3).toHaveLength(1);
    expect(db.backups[0].metadata.encrypted).toBe(true);
    expect(db.backups[0].metadata.remoteUploadStatus).toBe("completed");
    gw.destroy();
  });
});

describe("a plaintext archive is never published as an encrypted backup", () => {
  it("refuses the S3 upload when encryption was requested but the archive is plaintext", async () => {
    const db = makeDb({
      servers: [serverRow()],
      backups: [backupRow({ storageMode: "s3" }, { encryptionRequested: true })],
    });
    const { gw, routed, socket } = makeGateway(db);

    await ingest(gw, "n1", socket, completionEvent({ encrypted: false }));

    // Nothing left the node …
    expect(uploads.s3).toHaveLength(0);
    // … the row keeps the verified state …
    expect(db.backups[0].metadata.encrypted).toBe(false);
    // … and the refusal is recorded instead of a "completed" upload.
    expect(db.backups[0].metadata.remoteUploadStatus).toBe("failed");
    expect(String(db.backups[0].metadata.remoteUploadError)).toMatch(/encryption was requested/i);
    expect(
      db.logs.some((log: { data: unknown }) => String(log.data).toLowerCase().includes("refusing")),
    ).toBe(true);
    expect(routed.some((entry) => entry.msg.type === "backup_updated")).toBe(true);
    gw.destroy();
  });

  it("refuses the SFTP upload when encryption was requested but the archive is plaintext", async () => {
    const db = makeDb({
      servers: [serverRow()],
      backups: [backupRow({ storageMode: "sftp" }, { encryptionRequested: true })],
    });
    const { gw, socket } = makeGateway(db);

    await ingest(gw, "n1", socket, completionEvent({ encrypted: false }));

    expect(uploads.sftp).toHaveLength(0);
    expect(db.backups[0].metadata.encrypted).toBe(false);
    expect(db.backups[0].metadata.remoteUploadStatus).toBe("failed");
    gw.destroy();
  });

  it("still uploads a plaintext archive when encryption was never requested", async () => {
    const db = makeDb({
      servers: [serverRow()],
      backups: [
        backupRow(
          { storageMode: "s3" },
          { encrypted: false, encryptionRequested: false },
        ),
      ],
    });
    const { gw, socket } = makeGateway(db);

    await ingest(gw, "n1", socket, completionEvent({ encrypted: false }));

    expect(uploads.s3).toHaveLength(1);
    expect(db.backups[0].metadata.encrypted).toBe(false);
    expect(db.backups[0].metadata.remoteUploadStatus).toBe("completed");
    gw.destroy();
  });
});

describe("backup creation records the encryption that was requested", () => {
  function stubPrisma() {
    const created: any[] = [];
    const prisma: any = {
      server: {
        updateMany: async () => ({ count: 1 }),
        update: async () => ({}),
        findUnique: async () => ({ status: "creating_backup" }),
      },
      backup: {
        findMany: async () => [],
        create: async (args: any) => {
          created.push(args);
          return { id: "backup-1" };
        },
      },
    };
    return { created, prisma };
  }

  function makeServer() {
    return {
      id: "server-1",
      uuid: "uuid-1",
      name: "Test server",
      nodeId: "node-1",
      status: "stopped",
      suspendedAt: null,
      backupStorageMode: "local",
      backupAllocationMb: 1024,
      node: { isOnline: true },
    } as any;
  }

  async function createWithKey(encryptionKey: string | undefined) {
    const previous = process.env.BACKUP_ENCRYPTION_KEY;
    if (encryptionKey === undefined) delete process.env.BACKUP_ENCRYPTION_KEY;
    else process.env.BACKUP_ENCRYPTION_KEY = encryptionKey;
    try {
      const stub = stubPrisma();
      const result = await createServerBackup({
        prisma: stub.prisma,
        server: makeServer(),
        name: "nightly",
        sendToAgent: async () => true,
      });
      expect(result.ok).toBe(true);
      return stub.created[0].data.metadata;
    } finally {
      if (previous === undefined) delete process.env.BACKUP_ENCRYPTION_KEY;
      else process.env.BACKUP_ENCRYPTION_KEY = previous;
    }
  }

  it("records the request next to the flag the agent will overwrite", async () => {
    const metadata = await createWithKey("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=");
    expect(metadata.encryptionRequested).toBe(true);
    expect(metadata.encrypted).toBe(true);
  });

  it("records that no encryption was requested when no key is configured", async () => {
    const metadata = await createWithKey(undefined);
    expect(metadata.encryptionRequested).toBe(false);
    expect(metadata.encrypted).toBe(false);
  });
});