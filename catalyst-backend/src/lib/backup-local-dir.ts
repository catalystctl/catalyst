/**
 * Configurable local backup directory: validation and effective-location
 * resolution.
 *
 * Admins can point a node at an absolute directory on the game node
 * (`Node.backupLocalDir`), and optionally override it per server
 * (`Server.backupLocalDir`). When both are unset the effective location is the
 * historical default `<serverDataDir>/backups/<uuid>`, so existing installs
 * behave exactly as before.
 *
 * Pure module: no database, no filesystem access (the directory lives on the
 * remote node; the agent enforces it on disk).
 */

export const BACKUP_LOCAL_DIR_MAX_LENGTH = 512;

/** Default node serverDataDir when the node does not set one. */
export const DEFAULT_SERVER_DATA_DIR = "/var/lib/catalyst/servers";

export type BackupLocalDirReason =
  | "not_absolute"
  | "too_long"
  | "invalid_characters"
  | "invalid_segment"
  | "root"
  | "system_directory"
  | "inside_server_data";

export type BackupLocalDirValidationResult =
  | { ok: true; value: string }
  | { ok: false; reason: BackupLocalDirReason };

export type EffectiveBackupLocation = {
  root: string | null;
  path: string;
  source: "server" | "node" | "default";
};

// Directories a backup root must never be or live under. Compared
// segment-aware, so `/usrdata` is allowed while `/usr` and `/usr/local` are
// not.
const SYSTEM_DIRECTORIES = [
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
] as const;

// Control characters (including NUL) and backslashes have no business in a
// POSIX backup path.
// eslint-disable-next-line no-control-regex
const INVALID_CHARACTERS = /[\u0000-\u001f\u007f\\]/;

/**
 * Sentinel returned by {@link normalizeBackupLocalDirInput} for non-string,
 * non-null JSON values. It is deliberately not absolute so the validator
 * rejects it with `not_absolute` instead of a coercion trick (e.g. turning
 * `["/etc"]` into `"/etc"`) smuggling a bogus path through.
 */
const INVALID_INPUT_SENTINEL = "invalid";

function isSameOrUnder(candidate: string, base: string): boolean {
  return candidate === base || candidate.startsWith(`${base}/`);
}

function stripTrailingSlashes(value: string): string {
  let out = value;
  while (out.length > 1 && out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

/**
 * Canonical server data dir used only for containment comparisons. A blank,
 * relative or otherwise unusable value falls back to the default data dir, so
 * a bad stored serverDataDir never disables the containment rule.
 */
function canonicalServerDataDir(serverDataDir: unknown): string {
  if (typeof serverDataDir !== "string") return DEFAULT_SERVER_DATA_DIR;
  const trimmed = serverDataDir.trim();
  if (!trimmed.startsWith("/") || INVALID_CHARACTERS.test(trimmed)) {
    return DEFAULT_SERVER_DATA_DIR;
  }
  const canonical = stripTrailingSlashes(trimmed);
  return canonical === "/" ? DEFAULT_SERVER_DATA_DIR : canonical;
}

/**
 * Validate and normalize a backup local directory.
 *
 * Normalization: trim whitespace and strip one trailing `/`. The value must
 * already be absolute (the panel does not invent a leading slash), so the
 * normalized value round-trips through a second validation unchanged.
 *
 * Rejection reasons, checked in this order:
 * - `not_absolute`: not a string or does not start with `/`
 * - `invalid_characters`: NUL/control characters or a backslash
 * - `root`: exactly `/`
 * - `too_long`: normalized value longer than {@link BACKUP_LOCAL_DIR_MAX_LENGTH}
 * - `invalid_segment`: empty (`//`), `.` or `..` segments
 * - `system_directory`: equal to or under a system directory (segment-aware)
 * - `inside_server_data`: equal to or under `serverDataDir`, except the
 *   `serverDataDir/backups` subtree (also segment-aware)
 */
export function validateBackupLocalDir(
  value: string,
  serverDataDir: string,
): BackupLocalDirValidationResult {
  if (typeof value !== "string") return { ok: false, reason: "not_absolute" };

  const trimmed = value.trim();
  if (!trimmed.startsWith("/")) return { ok: false, reason: "not_absolute" };
  if (INVALID_CHARACTERS.test(trimmed)) {
    return { ok: false, reason: "invalid_characters" };
  }
  if (trimmed === "/") return { ok: false, reason: "root" };

  // Strip exactly one trailing slash; a second one leaves an empty segment and
  // is rejected below.
  const normalized = trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
  if (normalized.length > BACKUP_LOCAL_DIR_MAX_LENGTH) {
    return { ok: false, reason: "too_long" };
  }

  const segments = normalized.slice(1).split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return { ok: false, reason: "invalid_segment" };
  }

  for (const dir of SYSTEM_DIRECTORIES) {
    if (isSameOrUnder(normalized, dir)) {
      return { ok: false, reason: "system_directory" };
    }
  }

  const dataDir = canonicalServerDataDir(serverDataDir);
  if (dataDir && isSameOrUnder(normalized, dataDir)) {
    if (!isSameOrUnder(normalized, `${dataDir}/backups`)) {
      return { ok: false, reason: "inside_server_data" };
    }
  }

  return { ok: true, value: normalized };
}

/**
 * Normalize a raw request value for `backupLocalDir`.
 *
 * - `undefined` (absent): leave the stored value unchanged
 * - `null` or an empty/whitespace string: clear the setting (`null`)
 * - a string: trimmed string (feed it to {@link validateBackupLocalDir})
 * - any other value (number, boolean, array, object, …): treated as invalid and
 *   returned as a string the validator rejects (`not_absolute`). Never throws.
 */
export function normalizeBackupLocalDirInput(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed === "" ? null : trimmed;
  }
  if (typeof raw === "object") return INVALID_INPUT_SENTINEL;
  return String(raw);
}

function nonEmptyPath(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Resolve the effective local backup location for a server.
 *
 * Precedence: per-server override, then node-level setting, then the default
 * `<serverDataDir>/backups/<uuid>` (`root: null`, `source: "default"`).
 * For an override the path is `<root>/<uuid>`.
 */
export function resolveEffectiveBackupLocation(
  server: { uuid: string; backupLocalDir?: string | null },
  node: { backupLocalDir?: string | null; serverDataDir?: string | null },
): EffectiveBackupLocation {
  const serverOverride = nonEmptyPath(server.backupLocalDir);
  if (serverOverride) {
    return {
      root: serverOverride,
      path: `${stripTrailingSlashes(serverOverride)}/${server.uuid}`,
      source: "server",
    };
  }

  const nodeOverride = nonEmptyPath(node.backupLocalDir);
  if (nodeOverride) {
    return {
      root: nodeOverride,
      path: `${stripTrailingSlashes(nodeOverride)}/${server.uuid}`,
      source: "node",
    };
  }

  const dataDir = nonEmptyPath(node.serverDataDir) ?? DEFAULT_SERVER_DATA_DIR;
  return {
    root: null,
    path: `${stripTrailingSlashes(dataDir)}/backups/${server.uuid}`,
    source: "default",
  };
}


/**
 * Optional `backupRoot` field for agent backup messages.
 *
 * An absent key tells the agent to use its historical default directory, so
 * null, undefined and blank values omit the key entirely instead of sending
 * `backupRoot: null` or `backupRoot: ""`.
 */
export function backupRootField(root: string | null | undefined): { backupRoot?: string } {
  if (typeof root !== "string") return {};
  const trimmed = root.trim();
  return trimmed === "" ? {} : { backupRoot: trimmed };
}

/**
 * Local root sent with `restore_backup` for a backup.
 *
 * S3/SFTP restores stream the archive to the agent first; that staging upload
 * and the restore that follows both use the server's current effective root.
 * Every other mode restores the archive the agent created at backup time,
 * which stays under the root captured on the Backup row (`localRoot`), even
 * if the node/server setting has changed since.
 */
export function resolveRestoreBackupRoot(
  backup: { storageMode?: string | null; localRoot?: string | null },
  server: { uuid: string; backupLocalDir?: string | null },
  node: { backupLocalDir?: string | null; serverDataDir?: string | null },
): string | null {
  if (backup.storageMode === "s3" || backup.storageMode === "sftp") {
    return resolveEffectiveBackupLocation(server, node).root;
  }
  return nonEmptyPath(backup.localRoot);
}
