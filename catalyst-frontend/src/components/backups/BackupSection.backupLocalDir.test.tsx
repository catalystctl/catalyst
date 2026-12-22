import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/**
 * BackupSection local backup directory: the read-only effective location line
 * stays visible to anyone who can see the settings; the override input is
 * gated on the backend's PATCH /api/servers/:id/backup-settings rule —
 * canWrite (backup.create) AND (server owner OR node.update/admin.write on the
 * server's node). Save payload rules: sent only when changed and only in local
 * mode, null clears, invalid paths blocked client-side with the translated
 * reason from the always-loaded `errors` namespace.
 *
 * These tests run against the real i18n instance (vitest.setup.ts loads every
 * English catalog eagerly), so assertions use the translated copy — this is
 * also the proof that the reason strings render as sentences, not raw keys,
 * now that they live in the always-loaded `errors` namespace instead of the
 * lazy-loaded `nodes` namespace.
 */

const h = vi.hoisted(() => ({
  updateBackupSettings: vi.fn(),
  notifyError: vi.fn(),
  notifySuccess: vi.fn(),
  reportSystemError: vi.fn(),
  check: vi.fn(),
  userId: 'user-1',
  server: {
    id: 'server-1',
    nodeId: 'node-1',
    ownerId: 'user-1',
    backupStorageMode: 'local',
    backupAllocationMb: 4096,
    backupLocalDir: null as string | null,
    effectiveBackupLocation: null as { path: string; source: 'server' | 'node' | 'default' } | null,
    effectivePermissions: ['backup.read', 'backup.create'] as string[],
  },
}));
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, getItemKey = (index: number) => index }: { count: number; getItemKey?: (index: number) => unknown }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: getItemKey(index),
        start: index * 50,
        size: 50,
      })),
    getTotalSize: () => count * 50,
    measureElement: vi.fn(),
  }),
}));

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useQueryClient: () => ({ invalidateQueries: vi.fn() }),
    useQuery: () => ({ data: undefined }),
    useMutation: () => ({ isPending: false, mutate: vi.fn(), mutateAsync: vi.fn() }),
  };
});

vi.mock('../../hooks/useServer', () => ({
  useServer: () => ({ data: h.server }),
}));

vi.mock('../../hooks/useBackups', () => ({
  useBackups: () => ({
    data: { backups: [], pagination: { page: 1, limit: 10, total: 0, totalPages: 1 } },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
}));

vi.mock('../../hooks/useSeedOnIdentity', async (importOriginal) =>
  importOriginal<Record<string, unknown>>(),
);

vi.mock('../../hooks/useEffectiveAccess', () => ({
  useEffectiveAccess: () => ({ check: h.check }),
}));

vi.mock('../../stores/authStore', () => ({
  useAuthStore: (selector: (s: { user: { id: string } | null }) => unknown) =>
    selector({ user: { id: h.userId } }),
}));

vi.mock('../../stores/backupDownloadStore', () => ({
  useBackupDownloadStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      progressByBackup: {},
      setProgress: vi.fn(),
      clearProgress: vi.fn(),
    }),
}));

vi.mock('../../services/api/backups', () => ({ backupsApi: { downloadWithSignal: vi.fn() } }));
vi.mock('../../services/api/servers', () => ({
  serversApi: {
    updateBackupSettings: (...args: unknown[]) => h.updateBackupSettings(...args),
    get: vi.fn(),
    stop: vi.fn(),
  },
}));
vi.mock('../../services/api/systemErrors', () => ({
  reportSystemError: (...args: unknown[]) => h.reportSystemError(...args),
}));
vi.mock('../../utils/notify', () => ({
  notifyError: (...args: unknown[]) => h.notifyError(...args),
  notifySuccess: (...args: unknown[]) => h.notifySuccess(...args),
  notifyInfo: vi.fn(),
}));

import BackupSection from './BackupSection';
import i18n from '../../i18n';

const EFFECTIVE_PATH = '/var/lib/catalyst/servers/backups/server-1';
const PLACEHOLDER = '/mnt/backup/catalyst';

// Translated copy from the en catalogs (vitest.setup.ts loads them all).
const T = {
  effectiveLocation: 'Backups are stored in',
  effectiveLocationSourceNode: 'node setting',
  backupDirOverride: 'Backup directory override',
  save: 'Save settings',
  reasonSystemDirectory: 'Cannot be a system directory (for example /etc or /usr)',
  reasonNotAbsolute: 'Must be an absolute path starting with /',
} as const;

const renderSection = () => render(<BackupSection serverId="server-1" serverStatus="running" />);

/** The override input, located by its static example placeholder. */
const overrideInput = () => screen.getByPlaceholderText(PLACEHOLDER);

const saveSettings = () =>
  fireEvent.click(screen.getByRole('button', { name: T.save }));

beforeEach(() => {
  h.server.backupStorageMode = 'local';
  h.server.backupLocalDir = null;
  h.server.ownerId = 'user-1';
  h.server.effectiveBackupLocation = { path: EFFECTIVE_PATH, source: 'default' };
  h.server.effectivePermissions = ['backup.read', 'backup.create'];
  h.userId = 'user-1';
  // Default: hasAccess returns false for everything (no node.update grant).
  h.check.mockReset().mockReturnValue(false);
  h.updateBackupSettings.mockResolvedValue({});
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('BackupSection backup directory', () => {
  it('shows the effective location with its source label in local mode', () => {
    h.server.effectiveBackupLocation = { path: '/mnt/backup/catalyst', source: 'node' };
    renderSection();

    expect(screen.getByText(T.effectiveLocation)).toBeInTheDocument();
    expect(screen.getByText('/mnt/backup/catalyst')).toBeInTheDocument();
    // The source label renders in parentheses next to the path.
    expect(screen.getByText(`(${T.effectiveLocationSourceNode})`)).toBeInTheDocument();
  });

  it('hides the effective location line when the field is absent', () => {
    h.server.effectiveBackupLocation = null;
    renderSection();

    expect(screen.queryByText(T.effectiveLocation)).toBeNull();
  });

  describe('privilege gate on the override input', () => {
    it('(a) hides the input from a non-owner with only backup.create', () => {
      h.server.ownerId = 'someone-else';
      h.userId = 'user-1';
      h.check.mockReturnValue(false); // no node.update, no admin.write
      renderSection();

      // The read-only location line stays visible…
      expect(screen.getByText(T.effectiveLocation)).toBeInTheDocument();
      expect(screen.getByText(EFFECTIVE_PATH)).toBeInTheDocument();
      // …but the override input is not offered.
      expect(screen.queryByText(T.backupDirOverride)).toBeNull();
      expect(screen.queryByPlaceholderText(PLACEHOLDER)).toBeNull();
    });

    it('(b) shows the input to the server owner', () => {
      h.server.ownerId = 'user-1';
      h.userId = 'user-1';
      h.check.mockReturnValue(false); // owner does not need node.update
      renderSection();

      expect(screen.getByText(T.backupDirOverride)).toBeInTheDocument();
      expect(overrideInput()).toBeInTheDocument();
    });

    it('(c) shows the input to a non-owner with node.update on the node', () => {
      h.server.ownerId = 'someone-else';
      h.userId = 'user-1';
      h.check.mockImplementation(
        (required: readonly string[], options?: { target?: { nodeId?: string } }) =>
          required.includes('node.update') && options?.target?.nodeId === 'node-1',
      );
      renderSection();

      expect(screen.getByText(T.backupDirOverride)).toBeInTheDocument();
      expect(overrideInput()).toBeInTheDocument();
      // The check was scoped to the server's node.
      expect(h.check).toHaveBeenCalledWith(
        ['node.update', 'admin.write'],
        { target: { nodeId: 'node-1' } },
      );
    });

    it('hides the input without backup.create even for the owner', () => {
      h.server.ownerId = 'user-1';
      h.userId = 'user-1';
      h.server.effectivePermissions = ['backup.read'];
      renderSection();

      expect(screen.queryByText(T.backupDirOverride)).toBeNull();
    });
  });

  it('seeds the override input from the server and uses a static placeholder', () => {
    h.server.backupLocalDir = '/mnt/backup/catalyst';
    h.server.effectiveBackupLocation = { path: '/mnt/backup/catalyst', source: 'server' };
    renderSection();

    expect(screen.getByDisplayValue('/mnt/backup/catalyst')).toBeInTheDocument();
    // The placeholder is a static example, never the effective location
    // (which would double the server uuid when copied).
    expect(overrideInput()).toHaveAttribute('placeholder', PLACEHOLDER);
  });

  it('sends backupLocalDir on save only when it changed', async () => {
    renderSection();
    fireEvent.change(overrideInput(), { target: { value: '/mnt/backup/catalyst' } });
    saveSettings();

    await waitFor(() => expect(h.updateBackupSettings).toHaveBeenCalled());
    expect(h.updateBackupSettings).toHaveBeenCalledWith(
      'server-1',
      expect.objectContaining({ backupLocalDir: '/mnt/backup/catalyst' }),
    );
  });

  it('omits backupLocalDir from the payload when it did not change', async () => {
    h.server.backupLocalDir = '/mnt/backup/catalyst';
    h.server.effectiveBackupLocation = { path: '/mnt/backup/catalyst', source: 'server' };
    renderSection();
    saveSettings();

    await waitFor(() => expect(h.updateBackupSettings).toHaveBeenCalled());
    const payload = h.updateBackupSettings.mock.calls[0][1] as Record<string, unknown>;
    expect('backupLocalDir' in payload).toBe(false);
  });

  it('sends null when the override is cleared', async () => {
    h.server.backupLocalDir = '/mnt/backup/catalyst';
    h.server.effectiveBackupLocation = { path: '/mnt/backup/catalyst', source: 'server' };
    renderSection();
    fireEvent.change(screen.getByDisplayValue('/mnt/backup/catalyst'), {
      target: { value: '' },
    });
    saveSettings();

    await waitFor(() => expect(h.updateBackupSettings).toHaveBeenCalled());
    expect(h.updateBackupSettings).toHaveBeenCalledWith(
      'server-1',
      expect.objectContaining({ backupLocalDir: null }),
    );
  });

  it('does not validate or send backupLocalDir outside local mode', async () => {
    renderSection();
    // Type an invalid override in local mode, then switch to S3: the hidden
    // override must be neither validated nor sent.
    fireEvent.change(screen.getByPlaceholderText('/mnt/backup/catalyst'), {
      target: { value: '/etc' },
    });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 's3' } });
    fireEvent.change(screen.getByPlaceholderText('catalyst-backups'), {
      target: { value: 'bucket' },
    });
    fireEvent.change(screen.getByPlaceholderText('us-east-1'), {
      target: { value: 'us-east-1' },
    });
    fireEvent.change(screen.getByPlaceholderText('AKIA...'), {
      target: { value: 'key' },
    });
    fireEvent.change(screen.getByPlaceholderText('••••••••'), {
      target: { value: 'secret' },
    });
    saveSettings();

    await waitFor(() => expect(h.updateBackupSettings).toHaveBeenCalled());
    const payload = h.updateBackupSettings.mock.calls[0][1] as Record<string, unknown>;
    expect('backupLocalDir' in payload).toBe(false);
  });

  it('blocks the save and shows the translated reason for an invalid override', async () => {
    renderSection();
    fireEvent.change(overrideInput(), { target: { value: '/etc' } });
    saveSettings();

    await waitFor(() => expect(h.notifyError).toHaveBeenCalled());
    expect(h.updateBackupSettings).not.toHaveBeenCalled();
    // notifyError receives the thrown Error; its message is what the toast shows.
    expect((h.notifyError.mock.calls[0][0] as Error).message).toBe(T.reasonSystemDirectory);
  });

  it('renders the translated reason from the real i18n instance, not a raw key', async () => {
    // Prove the errors namespace resolves synchronously: the reason strings
    // were moved out of the lazy-loaded `nodes` namespace into `errors`,
    // which is in INITIAL_NAMESPACES.
    expect(i18n.hasLoadedNamespace('errors')).toBe(true);
    expect(i18n.t('errors:backupLocalDirErrors.system_directory')).toBe(T.reasonSystemDirectory);

    renderSection();
    fireEvent.change(overrideInput(), { target: { value: 'relative/path' } });
    saveSettings();

    await waitFor(() => expect(h.notifyError).toHaveBeenCalled());
    const message = (h.notifyError.mock.calls[0][0] as Error).message;
    expect(message).toBe(T.reasonNotAbsolute);
    expect(message).not.toContain('backupLocalDirErrors');
  });

  it('reseeds the input from the normalized value after a successful save', async () => {
    renderSection();
    // Trailing slash normalizes away on save.
    fireEvent.change(overrideInput(), { target: { value: '/mnt/backup/catalyst/' } });
    saveSettings();

    await waitFor(() => expect(h.updateBackupSettings).toHaveBeenCalled());
    expect(h.updateBackupSettings).toHaveBeenCalledWith(
      'server-1',
      expect.objectContaining({ backupLocalDir: '/mnt/backup/catalyst' }),
    );
    // The input now shows the normalized value, not the raw typed one.
    await waitFor(() =>
      expect(screen.getByDisplayValue('/mnt/backup/catalyst')).toBeInTheDocument(),
    );
  });
});
