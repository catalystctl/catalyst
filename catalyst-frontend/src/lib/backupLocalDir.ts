import type { TFunction } from 'i18next';

/**
 * Local backup directory bounds the panel enforces in its forms.
 *
 * This mirrors the backend contract in
 * `catalyst-backend/src/lib/backup-local-dir.ts` (the validator behind the
 * `BACKUP_LOCAL_DIR_INVALID` error code). It is duplicated rather than fetched
 * because the forms need it before any request; a mismatch shows up as the API
 * rejecting a value the form offered. Keep it in sync with the backend.
 *
 * An empty value is valid and means "no override": the node or server falls
 * back to the default `<serverDataDir>/backups/<serverUuid>` location.
 */
export const BACKUP_LOCAL_DIR_MAX_LENGTH = 512;

/**
 * Backend fallback for the inside_server_data rule: a blank, relative or `/`
 * serverDataDir is validated against this default, never skipped.
 */
export const DEFAULT_SERVER_DATA_DIR = '/var/lib/catalyst/servers';

/** Rejection reasons, matching the backend's `params.reason` values. */
export const BACKUP_LOCAL_DIR_REJECT_REASONS = [
  'not_absolute',
  'invalid_characters',
  'root',
  'too_long',
  'invalid_segment',
  'system_directory',
  'inside_server_data',
] as const;

export type BackupLocalDirRejectReason = (typeof BACKUP_LOCAL_DIR_REJECT_REASONS)[number];

export type BackupLocalDirValidation =
  | { ok: true; value: string }
  | { ok: false; reason: BackupLocalDirRejectReason };

/**
 * System directories a backup directory may not be or live under. Compared
 * segment-aware, so `/usrdata` stays allowed while `/usr/local` does not.
 */
const SYSTEM_DIRECTORIES = [
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/lib',
  '/lib32',
  '/lib64',
  '/proc',
  '/root',
  '/run',
  '/sbin',
  '/sys',
  '/usr',
] as const;

/** NUL, other C0 controls, DEL and the Windows path separator. */
// eslint-disable-next-line no-control-regex -- rejecting control characters is the point
const INVALID_CHARACTERS = /[\u0000-\u001f\u007f\\]/;

/** True when `path` is `dir` itself or lives somewhere under it. */
function isSameOrUnder(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}/`);
}

/**
 * Normalize the server data dir for the inside_server_data comparison: trim
 * and drop trailing slashes. The backend falls back to
 * `DEFAULT_SERVER_DATA_DIR` when the result is blank, relative or `/` — the
 * rule is never skipped on the server.
 */
function normalizeServerDataDir(serverDataDir: string): string {
  let dir = serverDataDir.trim();
  while (dir.length > 1 && dir.endsWith('/')) dir = dir.slice(0, -1);
  if (dir === '' || dir === '/' || !dir.startsWith('/') || INVALID_CHARACTERS.test(dir)) {
    return DEFAULT_SERVER_DATA_DIR;
  }
  return dir;
}

/**
 * Validate a backup local directory the same way the backend does.
 *
 * Rule order matches the backend exactly: not_absolute → invalid_characters →
 * root → too_long → invalid_segment → system_directory → inside_server_data.
 * One trailing `/` is stripped before the too_long check; `/` alone is `root`;
 * `//` is `invalid_segment`.
 *
 * @param value        Raw form input. Empty (after trim) is valid and means
 *                     "use the default location".
 * @param serverDataDir Node's server data directory, used for the
 *                     `inside_server_data` rule. When `undefined`/`null` that
 *                     rule is skipped (the server payload does not expose the
 *                     node's data dir); when a string is given, a blank,
 *                     relative or `/` value falls back to
 *                     `DEFAULT_SERVER_DATA_DIR`, matching the backend.
 */
export function validateBackupLocalDir(
  value: string,
  serverDataDir?: string | null,
): BackupLocalDirValidation {
  const trimmed = value.trim();
  if (trimmed === '') return { ok: true, value: '' };
  if (!trimmed.startsWith('/')) return { ok: false, reason: 'not_absolute' };

  // Strip one trailing slash so "/mnt/backup/" canonicalizes to "/mnt/backup".
  const path = trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;

  // Backend order: invalid_characters before root and too_long, so a path
  // that is both too long and full of control characters reports the
  // characters first.
  if (INVALID_CHARACTERS.test(path)) return { ok: false, reason: 'invalid_characters' };

  // "/" strips to "": the filesystem root is never a valid backup directory.
  if (path === '') return { ok: false, reason: 'root' };

  if (path.length > BACKUP_LOCAL_DIR_MAX_LENGTH) return { ok: false, reason: 'too_long' };

  // Segments after the leading slash: no empty ("//"), "." or "..".
  for (const segment of path.split('/').slice(1)) {
    if (segment === '' || segment === '.' || segment === '..') {
      return { ok: false, reason: 'invalid_segment' };
    }
  }

  for (const dir of SYSTEM_DIRECTORIES) {
    if (isSameOrUnder(path, dir)) return { ok: false, reason: 'system_directory' };
  }

  if (serverDataDir != null) {
    const dataDir = normalizeServerDataDir(serverDataDir);
    // The default location itself (<dataDir>/backups) and anything under it
    // stays allowed; the rest of the server data dir does not.
    const backupsDir = `${dataDir}/backups`;
    if (isSameOrUnder(path, dataDir) && !isSameOrUnder(path, backupsDir)) {
      return { ok: false, reason: 'inside_server_data' };
    }
  }

  return { ok: true, value: path };
}

export function isBackupLocalDirRejectReason(value: unknown): value is BackupLocalDirRejectReason {
  return (
    typeof value === 'string' &&
    (BACKUP_LOCAL_DIR_REJECT_REASONS as readonly string[]).includes(value)
  );
}

/**
 * Translated text for a rejection reason, from the `errors` namespace
 * (`backupLocalDirErrors.<reason>`), shared by the node modals, the server
 * backups tab and the API error resolver. The `errors` namespace is bundled
 * into the initial payload (`INITIAL_NAMESPACES`), so these keys resolve
 * synchronously on every page — unlike `nodes`, which is lazy-loaded.
 * Literal `t('…')` keys on purpose: the i18n extractor only sees literal keys
 * and prunes dynamic ones from the catalogs.
 */
export function backupLocalDirReasonText(
  t: TFunction,
  reason: BackupLocalDirRejectReason,
): string {
  switch (reason) {
    case 'not_absolute':
      return t('errors:backupLocalDirErrors.not_absolute');
    case 'too_long':
      return t('errors:backupLocalDirErrors.too_long');
    case 'invalid_characters':
      return t('errors:backupLocalDirErrors.invalid_characters');
    case 'invalid_segment':
      return t('errors:backupLocalDirErrors.invalid_segment');
    case 'root':
      return t('errors:backupLocalDirErrors.root');
    case 'system_directory':
      return t('errors:backupLocalDirErrors.system_directory');
    case 'inside_server_data':
      return t('errors:backupLocalDirErrors.inside_server_data');
  }
}
