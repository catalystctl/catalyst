/**
 * Pure unit tests for the agent `backupRoot` message field and the
 * restore-root selection rule. No DB, no filesystem.
 */
import { describe, it, expect } from "vitest";
import {
  backupRootField,
  resolveRestoreBackupRoot,
} from "../lib/backup-local-dir.js";

const SERVER_DATA_DIR = "/var/lib/catalyst/servers";
const uuid = "11111111-2222-3333-4444-555555555555";

describe("backupRootField", () => {
  it("returns the backupRoot key for a configured root", () => {
    expect(backupRootField("/mnt/backup/catalyst")).toEqual({
      backupRoot: "/mnt/backup/catalyst",
    });
  });

  it("trims surrounding whitespace", () => {
    expect(backupRootField("  /mnt/backup/catalyst  ")).toEqual({
      backupRoot: "/mnt/backup/catalyst",
    });
  });

  it("omits the key for null, undefined and blank values", () => {
    for (const value of [null, undefined, "", "   ", "\t\n"]) {
      const field = backupRootField(value);
      expect(field, String(value)).toEqual({});
      expect("backupRoot" in field, String(value)).toBe(false);
    }
  });
});

describe("resolveRestoreBackupRoot", () => {
  it("uses the backup's captured localRoot for local and stream backups", () => {
    const backup = { storageMode: "local", localRoot: "/mnt/backup/old" };
    const server = { uuid, backupLocalDir: "/mnt/backup/new" };
    const node = { backupLocalDir: null, serverDataDir: SERVER_DATA_DIR };

    // Neither current server nor node settings may override the root the
    // archive was actually written to.
    expect(resolveRestoreBackupRoot(backup, server, node)).toBe("/mnt/backup/old");
    expect(
      resolveRestoreBackupRoot({ storageMode: "stream", localRoot: "/mnt/backup/old" }, server, node),
    ).toBe("/mnt/backup/old");
  });

  it("uses the server's current effective root for s3/sftp staging restores", () => {
    const server = { uuid, backupLocalDir: "/mnt/backup/current" };
    const node = { backupLocalDir: "/mnt/backup/node", serverDataDir: SERVER_DATA_DIR };

    // Staging ignores the backup row's old root: the upload and the restore
    // both target the current effective root.
    expect(
      resolveRestoreBackupRoot(
        { storageMode: "s3", localRoot: "/mnt/backup/old" },
        server,
        node,
      ),
    ).toBe("/mnt/backup/current");
    expect(
      resolveRestoreBackupRoot(
        { storageMode: "sftp", localRoot: "/mnt/backup/old" },
        { uuid, backupLocalDir: null },
        node,
      ),
    ).toBe("/mnt/backup/node");
  });

  it("returns null when the effective or captured root is the default", () => {
    const defaultServer = { uuid, backupLocalDir: null };
    const defaultNode = { backupLocalDir: null, serverDataDir: SERVER_DATA_DIR };

    expect(
      resolveRestoreBackupRoot({ storageMode: "s3", localRoot: "/mnt/backup/old" }, defaultServer, defaultNode),
    ).toBeNull();
    expect(
      resolveRestoreBackupRoot({ storageMode: "local", localRoot: null }, { uuid, backupLocalDir: "/mnt/ignored" }, defaultNode),
    ).toBeNull();
    expect(
      resolveRestoreBackupRoot({ storageMode: "local", localRoot: "   " }, { uuid, backupLocalDir: "/mnt/ignored" }, defaultNode),
    ).toBeNull();
  });
});
