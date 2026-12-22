/**
 * Pure unit tests for the configurable local backup directory helpers.
 * No DB, no filesystem: the directory lives on the remote game node.
 */
import { describe, it, expect } from "vitest";
import {
  BACKUP_LOCAL_DIR_MAX_LENGTH,
  DEFAULT_SERVER_DATA_DIR,
  validateBackupLocalDir,
  normalizeBackupLocalDirInput,
  resolveEffectiveBackupLocation,
} from "../lib/backup-local-dir.js";

const SERVER_DATA_DIR = "/var/lib/catalyst/servers";

describe("validateBackupLocalDir", () => {
  it("accepts a normal absolute directory and trims whitespace", () => {
    expect(validateBackupLocalDir("/mnt/backup/catalyst", SERVER_DATA_DIR)).toEqual({
      ok: true,
      value: "/mnt/backup/catalyst",
    });
    expect(validateBackupLocalDir("  /mnt/backup/catalyst  ", SERVER_DATA_DIR)).toEqual({
      ok: true,
      value: "/mnt/backup/catalyst",
    });
  });

  it("falls back to the default data dir when serverDataDir is unusable", () => {
    for (const bad of ["", "   ", "data", "/", "relative/path"]) {
      expect(validateBackupLocalDir(`${DEFAULT_SERVER_DATA_DIR}/abc`, bad)).toEqual({
        ok: false,
        reason: "inside_server_data",
      });
      expect(validateBackupLocalDir(`${DEFAULT_SERVER_DATA_DIR}/backups/x`, bad)).toEqual({
        ok: true,
        value: `${DEFAULT_SERVER_DATA_DIR}/backups/x`,
      });
    }
  });

  it("strips one trailing slash", () => {
    expect(validateBackupLocalDir("/mnt/backup/catalyst/", SERVER_DATA_DIR)).toEqual({
      ok: true,
      value: "/mnt/backup/catalyst",
    });
    // A second trailing slash leaves an empty segment and is rejected.
    expect(validateBackupLocalDir("/mnt/backup/catalyst//", SERVER_DATA_DIR)).toEqual({
      ok: false,
      reason: "invalid_segment",
    });
  });

  it("rejects relative paths", () => {
    expect(validateBackupLocalDir("mnt/backup", SERVER_DATA_DIR)).toEqual({
      ok: false,
      reason: "not_absolute",
    });
    expect(validateBackupLocalDir("./backups", SERVER_DATA_DIR)).toEqual({
      ok: false,
      reason: "not_absolute",
    });
    expect(validateBackupLocalDir("", SERVER_DATA_DIR)).toEqual({
      ok: false,
      reason: "not_absolute",
    });
  });

  it("rejects values longer than the max length", () => {
    const exact = `/${"a".repeat(BACKUP_LOCAL_DIR_MAX_LENGTH - 1)}`;
    expect(exact.length).toBe(BACKUP_LOCAL_DIR_MAX_LENGTH);
    expect(validateBackupLocalDir(exact, SERVER_DATA_DIR)).toEqual({ ok: true, value: exact });

    const tooLong = `/${"a".repeat(BACKUP_LOCAL_DIR_MAX_LENGTH)}`;
    expect(validateBackupLocalDir(tooLong, SERVER_DATA_DIR)).toEqual({
      ok: false,
      reason: "too_long",
    });
  });

  it("rejects control characters, NUL and backslashes", () => {
    expect(validateBackupLocalDir("/mnt/back\0up", SERVER_DATA_DIR)).toEqual({
      ok: false,
      reason: "invalid_characters",
    });
    expect(validateBackupLocalDir("/mnt/back\nup", SERVER_DATA_DIR)).toEqual({
      ok: false,
      reason: "invalid_characters",
    });
    expect(validateBackupLocalDir("/mnt\\backup", SERVER_DATA_DIR)).toEqual({
      ok: false,
      reason: "invalid_characters",
    });
  });

  it("rejects the filesystem root", () => {
    expect(validateBackupLocalDir("/", SERVER_DATA_DIR)).toEqual({
      ok: false,
      reason: "root",
    });
    expect(validateBackupLocalDir("  /  ", SERVER_DATA_DIR)).toEqual({
      ok: false,
      reason: "root",
    });
  });

  it("rejects empty, dot and dot-dot segments", () => {
    for (const value of [
      "/mnt//backup",
      "/mnt/./backup",
      "/mnt/../backup",
      "/mnt/backup/.",
      "/mnt/backup/..",
      "/..",
    ]) {
      expect(validateBackupLocalDir(value, SERVER_DATA_DIR), value).toEqual({
        ok: false,
        reason: "invalid_segment",
      });
    }
  });

  it("rejects system directories and their subtrees, segment-aware", () => {
    for (const dir of [
      "/bin",
      "/boot",
      "/dev",
      "/etc",
      "/lib",
      "/lib32",
      "/lib64",
      "/proc",
      "/root",
      "/run",
      "/sbin",
      "/sys",
      "/usr",
    ]) {
      expect(validateBackupLocalDir(dir, SERVER_DATA_DIR), dir).toEqual({
        ok: false,
        reason: "system_directory",
      });
      expect(validateBackupLocalDir(`${dir}/subdir`, SERVER_DATA_DIR), `${dir}/subdir`).toEqual({
        ok: false,
        reason: "system_directory",
      });
    }
    // Segment-aware: prefixes of system dirs are not system dirs.
    expect(validateBackupLocalDir("/usrdata", SERVER_DATA_DIR)).toEqual({
      ok: true,
      value: "/usrdata",
    });
    expect(validateBackupLocalDir("/libexec/backups", SERVER_DATA_DIR)).toEqual({
      ok: true,
      value: "/libexec/backups",
    });
  });

  it("rejects the server data directory except the backups subtree", () => {
    for (const value of [
      SERVER_DATA_DIR,
      `${SERVER_DATA_DIR}/`,
      `${SERVER_DATA_DIR}/my-uuid`,
      `${SERVER_DATA_DIR}/backups-extra`,
      `${SERVER_DATA_DIR}/backups/../my-uuid`,
    ]) {
      const result = validateBackupLocalDir(value, SERVER_DATA_DIR);
      // The `..` case is caught earlier by segment validation; the rest are
      // inside the server data dir.
      expect(result.ok, value).toBe(false);
      if (!result.ok && value.includes("..")) {
        expect(result.reason, value).toBe("invalid_segment");
      } else if (!result.ok) {
        expect(result.reason, value).toBe("inside_server_data");
      }
    }

    // The backups subtree (and its children) is explicitly allowed.
    expect(validateBackupLocalDir(`${SERVER_DATA_DIR}/backups`, SERVER_DATA_DIR)).toEqual({
      ok: true,
      value: `${SERVER_DATA_DIR}/backups`,
    });
    expect(validateBackupLocalDir(`${SERVER_DATA_DIR}/backups/`, SERVER_DATA_DIR)).toEqual({
      ok: true,
      value: `${SERVER_DATA_DIR}/backups`,
    });
    expect(validateBackupLocalDir(`${SERVER_DATA_DIR}/backups/nested`, SERVER_DATA_DIR)).toEqual({
      ok: true,
      value: `${SERVER_DATA_DIR}/backups/nested`,
    });
  });

  it("is segment-aware about the server data dir prefix", () => {
    expect(validateBackupLocalDir(`${SERVER_DATA_DIR}2`, SERVER_DATA_DIR)).toEqual({
      ok: true,
      value: `${SERVER_DATA_DIR}2`,
    });
    expect(validateBackupLocalDir(`${SERVER_DATA_DIR}2/backups`, SERVER_DATA_DIR)).toEqual({
      ok: true,
      value: `${SERVER_DATA_DIR}2/backups`,
    });
  });

  it("handles a non-default serverDataDir", () => {
    expect(validateBackupLocalDir("/srv/catalyst/myserver", "/srv/catalyst")).toEqual({
      ok: false,
      reason: "inside_server_data",
    });
    expect(validateBackupLocalDir("/srv/catalyst/backups", "/srv/catalyst")).toEqual({
      ok: true,
      value: "/srv/catalyst/backups",
    });
    expect(validateBackupLocalDir("/mnt/backups", "/srv/catalyst")).toEqual({
      ok: true,
      value: "/mnt/backups",
    });
  });

  it("round-trips an already-normalized value", () => {
    const first = validateBackupLocalDir("/mnt/backup/catalyst/", SERVER_DATA_DIR);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = validateBackupLocalDir(first.value, SERVER_DATA_DIR);
    expect(second).toEqual({ ok: true, value: first.value });
  });
});

describe("normalizeBackupLocalDirInput", () => {
  it("returns undefined when absent", () => {
    expect(normalizeBackupLocalDirInput(undefined)).toBeUndefined();
  });

  it("clears on null or empty/whitespace strings", () => {
    expect(normalizeBackupLocalDirInput(null)).toBeNull();
    expect(normalizeBackupLocalDirInput("")).toBeNull();
    expect(normalizeBackupLocalDirInput("   ")).toBeNull();
    expect(normalizeBackupLocalDirInput("\t\n")).toBeNull();
  });

  it("trims strings", () => {
    expect(normalizeBackupLocalDirInput("  /mnt/backup/catalyst  ")).toBe("/mnt/backup/catalyst");
  });

  it("turns non-string junk into a value the validator rejects", () => {
    for (const raw of [42, true, false, {}, ["/etc"], ["/mnt/backup"]]) {
      const normalized = normalizeBackupLocalDirInput(raw);
      expect(typeof normalized, String(raw)).toBe("string");
      expect(validateBackupLocalDir(normalized as string, SERVER_DATA_DIR).ok, String(raw)).toBe(false);
    }
  });
});

describe("resolveEffectiveBackupLocation", () => {
  const uuid = "11111111-2222-3333-4444-555555555555";

  it("prefers the per-server override", () => {
    expect(
      resolveEffectiveBackupLocation(
        { uuid, backupLocalDir: "/mnt/server-override" },
        { backupLocalDir: "/mnt/node-override", serverDataDir: SERVER_DATA_DIR },
      ),
    ).toEqual({
      root: "/mnt/server-override",
      path: `/mnt/server-override/${uuid}`,
      source: "server",
    });
  });

  it("falls back to the node override", () => {
    expect(
      resolveEffectiveBackupLocation(
        { uuid, backupLocalDir: null },
        { backupLocalDir: "/mnt/node-override", serverDataDir: SERVER_DATA_DIR },
      ),
    ).toEqual({
      root: "/mnt/node-override",
      path: `/mnt/node-override/${uuid}`,
      source: "node",
    });
  });

  it("uses the default location under serverDataDir/backups", () => {
    expect(
      resolveEffectiveBackupLocation(
        { uuid, backupLocalDir: null },
        { backupLocalDir: null, serverDataDir: "/srv/catalyst" },
      ),
    ).toEqual({
      root: null,
      path: `/srv/catalyst/backups/${uuid}`,
      source: "default",
    });
  });

  it("falls back to the default serverDataDir when the node has none", () => {
    expect(
      resolveEffectiveBackupLocation(
        { uuid },
        { backupLocalDir: null, serverDataDir: null },
      ),
    ).toEqual({
      root: null,
      path: `${DEFAULT_SERVER_DATA_DIR}/backups/${uuid}`,
      source: "default",
    });
  });

  it("treats blank overrides as unset", () => {
    expect(
      resolveEffectiveBackupLocation(
        { uuid, backupLocalDir: "   " },
        { backupLocalDir: "", serverDataDir: SERVER_DATA_DIR },
      ),
    ).toEqual({
      root: null,
      path: `${SERVER_DATA_DIR}/backups/${uuid}`,
      source: "default",
    });
  });

  it("does not double a slash when an override ends with one", () => {
    const resolved = resolveEffectiveBackupLocation(
      { uuid, backupLocalDir: "/mnt/backups/" },
      { backupLocalDir: null, serverDataDir: SERVER_DATA_DIR },
    );
    expect(resolved.path).toBe(`/mnt/backups/${uuid}`);
  });
});
