import { describe, expect, it } from 'vitest';
import { getLocalizedErrorMessage } from '../api-errors';

/**
 * BACKUP_LOCAL_DIR_INVALID carries the specific rule that rejected the path in
 * `params.reason`. The resolver must surface that reason's translated text
 * from the always-loaded `errors` namespace instead of the generic code
 * message, so the user sees why the path was refused.
 */

function makeApiError(code: string, params?: Record<string, unknown>) {
  return {
    response: {
      data: {
        code,
        params,
        details: [{ field: 'backupLocalDir', code: 'BACKUP_LOCAL_DIR_INVALID' }],
      },
    },
  };
}

describe('getLocalizedErrorMessage — BACKUP_LOCAL_DIR_INVALID params.reason', () => {
  const reasonCases: Array<[string, string]> = [
    ['not_absolute', 'Must be an absolute path starting with /'],
    ['invalid_characters', 'Contains control characters or backslashes'],
    ['root', 'Cannot be the filesystem root /'],
    ['too_long', 'Must be at most 512 characters long'],
    ['invalid_segment', 'Contains an empty, . or .. path segment'],
    ['system_directory', 'Cannot be a system directory (for example /etc or /usr)'],
    [
      'inside_server_data',
      'Cannot be inside the server data directory (except its backups subdirectory)',
    ],
  ];

  it.each(reasonCases)('surfaces the specific reason text for %s', (reason, expected) => {
    const error = makeApiError('BACKUP_LOCAL_DIR_INVALID', { reason });
    const message = getLocalizedErrorMessage(error);
    expect(message).toContain(expected);
  });

  it('falls back to the generic code message for an unknown reason', () => {
    const error = makeApiError('BACKUP_LOCAL_DIR_INVALID', { reason: 'something_else' });
    const message = getLocalizedErrorMessage(error);
    expect(message).toContain('The backup directory path is invalid.');
  });

  it('falls back to the generic code message when params.reason is absent', () => {
    const error = makeApiError('BACKUP_LOCAL_DIR_INVALID');
    const message = getLocalizedErrorMessage(error);
    expect(message).toContain('The backup directory path is invalid.');
  });

  it('does not affect other error codes', () => {
    const error = makeApiError('BACKUP_NOT_FOUND', { reason: 'root' });
    const message = getLocalizedErrorMessage(error);
    expect(message).not.toContain('Cannot be the filesystem root');
  });
});
