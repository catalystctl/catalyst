import type { TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';
import {
  BACKUP_LOCAL_DIR_MAX_LENGTH,
  DEFAULT_SERVER_DATA_DIR,
  backupLocalDirReasonText,
  isBackupLocalDirRejectReason,
  validateBackupLocalDir,
} from './backupLocalDir';

const DATA_DIR = '/var/lib/catalyst/servers';

describe('validateBackupLocalDir', () => {
  it('treats empty input as "no override" (the default location)', () => {
    expect(validateBackupLocalDir('', DATA_DIR)).toEqual({ ok: true, value: '' });
    expect(validateBackupLocalDir('   ', DATA_DIR)).toEqual({ ok: true, value: '' });
  });

  it('trims whitespace and strips one trailing slash', () => {
    expect(validateBackupLocalDir('  /mnt/backup/catalyst  ', DATA_DIR)).toEqual({
      ok: true,
      value: '/mnt/backup/catalyst',
    });
    expect(validateBackupLocalDir('/mnt/backup/catalyst/', DATA_DIR)).toEqual({
      ok: true,
      value: '/mnt/backup/catalyst',
    });
  });

  const accepted: string[] = [
    '/mnt/backup/catalyst',
    '/var/backups',
    '/usrdata', // segment-aware: not under /usr
    '/var/lib/catalyst/servers2', // segment-aware: not under the data dir
    `${DATA_DIR}/backups`, // the default location itself
    `${DATA_DIR}/backups/server-1`, // under the default backups dir
    '/mnt/backup/' + 'a'.repeat(BACKUP_LOCAL_DIR_MAX_LENGTH - '/mnt/backup/'.length),
  ];

  it.each(accepted)('accepts %j', (input) => {
    const result = validateBackupLocalDir(input, DATA_DIR);
    expect(result.ok).toBe(true);
  });

  it('accepts a path of exactly the maximum length', () => {
    const exact = '/' + 'a'.repeat(BACKUP_LOCAL_DIR_MAX_LENGTH - 1);
    expect(exact).toHaveLength(BACKUP_LOCAL_DIR_MAX_LENGTH);
    expect(validateBackupLocalDir(exact, DATA_DIR)).toEqual({ ok: true, value: exact });
  });

  const rejected: Array<[string, string, Parameters<typeof validateBackupLocalDir>[1]]> = [
    ['relative/path', 'not_absolute', DATA_DIR],
    ['mnt/backup', 'not_absolute', DATA_DIR],
    ['/', 'root', DATA_DIR],
    ['/' + 'a'.repeat(BACKUP_LOCAL_DIR_MAX_LENGTH), 'too_long', DATA_DIR],
    ['/mnt/backup\u0000x', 'invalid_characters', DATA_DIR],
    ['/mnt/backup\u001fx', 'invalid_characters', DATA_DIR],
    ['/mnt\\backup', 'invalid_characters', DATA_DIR],
    ['/mnt//backup', 'invalid_segment', DATA_DIR],
    ['//mnt/backup', 'invalid_segment', DATA_DIR],
    ['//', 'invalid_segment', DATA_DIR],
    ['/mnt/./backup', 'invalid_segment', DATA_DIR],
    ['/mnt/../backup', 'invalid_segment', DATA_DIR],
    ['/mnt/.', 'invalid_segment', DATA_DIR],
    ['/bin', 'system_directory', DATA_DIR],
    ['/boot', 'system_directory', DATA_DIR],
    ['/dev/sda1', 'system_directory', DATA_DIR],
    ['/etc', 'system_directory', DATA_DIR],
    ['/etc/catalyst', 'system_directory', DATA_DIR],
    ['/lib', 'system_directory', DATA_DIR],
    ['/lib32', 'system_directory', DATA_DIR],
    ['/lib64', 'system_directory', DATA_DIR],
    ['/proc', 'system_directory', DATA_DIR],
    ['/root', 'system_directory', DATA_DIR],
    ['/run', 'system_directory', DATA_DIR],
    ['/sbin', 'system_directory', DATA_DIR],
    ['/sys', 'system_directory', DATA_DIR],
    ['/usr', 'system_directory', DATA_DIR],
    ['/usr/local', 'system_directory', DATA_DIR],
    [DATA_DIR, 'inside_server_data', DATA_DIR],
    [`${DATA_DIR}/server-1`, 'inside_server_data', DATA_DIR],
    [`${DATA_DIR}/other`, 'inside_server_data', `${DATA_DIR}/`],
  ];

  it.each(rejected)('rejects %j with %s', (input, reason, serverDataDir) => {
    expect(validateBackupLocalDir(input, serverDataDir)).toEqual({ ok: false, reason });
  });

  describe('backend reason order (first broken rule wins)', () => {
    it('invalid_characters beats too_long', () => {
      // 1 + 600 + 2 = 603 chars (> 512) and contains a backslash.
      const input = '/' + 'a'.repeat(600) + '\\x';
      expect(validateBackupLocalDir(input, DATA_DIR)).toEqual({
        ok: false,
        reason: 'invalid_characters',
      });
    });

    it('invalid_characters beats root', () => {
      // "/\" strips to "/\" — has a backslash, so invalid_characters fires
      // before the root check would see the stripped-empty path.
      expect(validateBackupLocalDir('/\\', DATA_DIR)).toEqual({
        ok: false,
        reason: 'invalid_characters',
      });
    });

    it('invalid_characters beats system_directory', () => {
      expect(validateBackupLocalDir('/etc\\x', DATA_DIR)).toEqual({
        ok: false,
        reason: 'invalid_characters',
      });
    });

    it('root beats too_long', () => {
      // "/" is root regardless of length considerations.
      expect(validateBackupLocalDir('/', DATA_DIR)).toEqual({ ok: false, reason: 'root' });
    });

    it('too_long beats invalid_segment', () => {
      // Over-long AND has a "//" segment: too_long is checked first.
      const input = '/mnt//' + 'a'.repeat(BACKUP_LOCAL_DIR_MAX_LENGTH);
      expect(validateBackupLocalDir(input, DATA_DIR)).toEqual({
        ok: false,
        reason: 'too_long',
      });
    });

    it('invalid_segment beats system_directory', () => {
      expect(validateBackupLocalDir('/etc//x', DATA_DIR)).toEqual({
        ok: false,
        reason: 'invalid_segment',
      });
    });

    it('system_directory beats inside_server_data', () => {
      // /usr is both a system directory and (with this data dir) not under it;
      // use a data dir that makes the path also inside_server_data.
      expect(validateBackupLocalDir('/usr', '/usr')).toEqual({
        ok: false,
        reason: 'system_directory',
      });
    });

    it('not_absolute beats everything', () => {
      expect(validateBackupLocalDir('etc\\x', DATA_DIR)).toEqual({
        ok: false,
        reason: 'not_absolute',
      });
    });
  });

  describe('server data dir fallback (backend parity)', () => {
    it('falls back to the default for a blank serverDataDir', () => {
      expect(validateBackupLocalDir(DEFAULT_SERVER_DATA_DIR, '')).toEqual({
        ok: false,
        reason: 'inside_server_data',
      });
      expect(validateBackupLocalDir(DEFAULT_SERVER_DATA_DIR, '   ')).toEqual({
        ok: false,
        reason: 'inside_server_data',
      });
    });

    it('falls back to the default for a "/" serverDataDir', () => {
      expect(validateBackupLocalDir(DEFAULT_SERVER_DATA_DIR, '/')).toEqual({
        ok: false,
        reason: 'inside_server_data',
      });
    });

    it('falls back to the default for a relative serverDataDir', () => {
      expect(validateBackupLocalDir(DEFAULT_SERVER_DATA_DIR, 'relative/dir')).toEqual({
        ok: false,
        reason: 'inside_server_data',
      });
    });

    it('still allows the default backups subdirectory with the fallback', () => {
      expect(
        validateBackupLocalDir(`${DEFAULT_SERVER_DATA_DIR}/backups/server-1`, ''),
      ).toEqual({
        ok: true,
        value: `${DEFAULT_SERVER_DATA_DIR}/backups/server-1`,
      });
    });

    it('uses a custom absolute serverDataDir as-is', () => {
      expect(validateBackupLocalDir('/custom/data', '/custom/data')).toEqual({
        ok: false,
        reason: 'inside_server_data',
      });
      expect(validateBackupLocalDir('/custom/data/backups/x', '/custom/data')).toEqual({
        ok: true,
        value: '/custom/data/backups/x',
      });
    });
  });

  it('skips the inside_server_data rule when no server data dir is known', () => {
    // The server payload does not expose the node data dir, so the backups tab
    // relies on the backend for this one rule.
    expect(validateBackupLocalDir(DATA_DIR, undefined)).toEqual({
      ok: true,
      value: DATA_DIR,
    });
    expect(validateBackupLocalDir(`${DATA_DIR}/server-1`, null)).toEqual({
      ok: true,
      value: `${DATA_DIR}/server-1`,
    });
  });

  it('still enforces the other rules without a server data dir', () => {
    expect(validateBackupLocalDir('/etc', undefined)).toEqual({
      ok: false,
      reason: 'system_directory',
    });
  });
});

describe('isBackupLocalDirRejectReason', () => {
  it('accepts exactly the contract reasons', () => {
    for (const reason of [
      'not_absolute',
      'invalid_characters',
      'root',
      'too_long',
      'invalid_segment',
      'system_directory',
      'inside_server_data',
    ]) {
      expect(isBackupLocalDirRejectReason(reason)).toBe(true);
    }
    expect(isBackupLocalDirRejectReason('something_else')).toBe(false);
    expect(isBackupLocalDirRejectReason(undefined)).toBe(false);
    expect(isBackupLocalDirRejectReason(42)).toBe(false);
  });
});

describe('backupLocalDirReasonText', () => {
  it('maps every reason to its literal catalog key in the errors namespace', () => {
    const t = ((key: string) => key) as unknown as TFunction;
    const expected: Record<string, string> = {
      not_absolute: 'errors:backupLocalDirErrors.not_absolute',
      invalid_characters: 'errors:backupLocalDirErrors.invalid_characters',
      root: 'errors:backupLocalDirErrors.root',
      too_long: 'errors:backupLocalDirErrors.too_long',
      invalid_segment: 'errors:backupLocalDirErrors.invalid_segment',
      system_directory: 'errors:backupLocalDirErrors.system_directory',
      inside_server_data: 'errors:backupLocalDirErrors.inside_server_data',
    };
    for (const [reason, key] of Object.entries(expected)) {
      expect(backupLocalDirReasonText(t, reason as never)).toBe(key);
    }
  });
});
