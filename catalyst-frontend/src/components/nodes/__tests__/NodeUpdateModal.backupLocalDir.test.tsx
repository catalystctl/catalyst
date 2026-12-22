import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { NodeInfo } from '../../../types/node';

/**
 * NodeUpdateModal backup directory: the save handler mirrors the backend
 * validator (lib/backupLocalDir) — an invalid path blocks the mutation and
 * shows the translated reason, an empty field sends `backupLocalDir: null`,
 * and a valid path is sent normalized (trimmed, one trailing slash stripped).
 * The form's serverDataDir feeds the inside_server_data rule, with the
 * backend's fallback to /var/lib/catalyst/servers for blank/relative/`/`.
 */

const h = vi.hoisted(() => ({
  check: vi.fn(),
  list: vi.fn(),
  update: vi.fn(),
  notifyError: vi.fn(),
  notifySuccess: vi.fn(),
}));

vi.mock('../../../hooks/useEffectiveAccess', () => ({
  useEffectiveAccess: () => ({ check: h.check }),
}));

vi.mock('../../../services/api/locations', () => ({
  locationsApi: { list: h.list },
}));

vi.mock('../../../services/api/nodes', () => ({
  nodesApi: { update: h.update },
}));

vi.mock('../../../utils/notify', () => ({
  notifyError: (...args: unknown[]) => h.notifyError(...args),
  notifySuccess: (...args: unknown[]) => h.notifySuccess(...args),
}));

import NodeUpdateModal from '../NodeUpdateModal';

const NODE: NodeInfo = {
  id: 'node-1',
  name: 'Node 1',
  locationId: '',
  isOnline: false,
  hostname: 'node1.example.com',
  publicAddress: '203.0.113.10',
  maxMemoryMb: 1024,
  maxCpuCores: 1,
  serverDataDir: '/var/lib/catalyst/servers',
  backupLocalDir: null,
};

function renderUpdate(node: NodeInfo = NODE) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <NodeUpdateModal node={node} open onOpenChange={vi.fn()} />
    </QueryClientProvider>,
  );
}

const backupDirInput = () => screen.getByPlaceholderText('/mnt/backup/catalyst');
const saveButton = () => screen.getByRole('button', { name: 'Save changes' });

beforeEach(() => {
  h.check.mockReset().mockReturnValue(true);
  h.list.mockReset().mockResolvedValue([]);
  h.update.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('NodeUpdateModal backup directory', () => {
  it('blocks the mutation and shows the reason for an invalid path', async () => {
    renderUpdate();
    fireEvent.change(backupDirInput(), { target: { value: '/etc' } });
    fireEvent.click(saveButton());

    expect(h.update).not.toHaveBeenCalled();
    expect(
      await screen.findByText('Cannot be a system directory (for example /etc or /usr)'),
    ).toBeInTheDocument();
  });

  it('sends backupLocalDir: null when the field is empty', async () => {
    renderUpdate({ ...NODE, backupLocalDir: '/mnt/backup/catalyst' });
    fireEvent.change(screen.getByDisplayValue('/mnt/backup/catalyst'), {
      target: { value: '' },
    });
    fireEvent.click(saveButton());

    await waitFor(() => expect(h.update).toHaveBeenCalled());
    expect(h.update).toHaveBeenCalledWith(
      'node-1',
      expect.objectContaining({ backupLocalDir: null }),
    );
  });

  it('sends a valid path normalized (trailing slash stripped)', async () => {
    renderUpdate();
    fireEvent.change(backupDirInput(), { target: { value: '  /mnt/backup/catalyst/  ' } });
    fireEvent.click(saveButton());

    await waitFor(() => expect(h.update).toHaveBeenCalled());
    expect(h.update).toHaveBeenCalledWith(
      'node-1',
      expect.objectContaining({ backupLocalDir: '/mnt/backup/catalyst' }),
    );
  });

  it('enforces inside_server_data against the form serverDataDir', async () => {
    renderUpdate();
    fireEvent.change(backupDirInput(), {
      target: { value: '/var/lib/catalyst/servers/server-1' },
    });
    fireEvent.click(saveButton());

    expect(h.update).not.toHaveBeenCalled();
    expect(
      await screen.findByText(
        'Cannot be inside the server data directory (except its backups subdirectory)',
      ),
    ).toBeInTheDocument();
  });

  it('falls back to the default data dir when the form serverDataDir is blank', async () => {
    renderUpdate({ ...NODE, serverDataDir: '' });
    fireEvent.change(backupDirInput(), {
      target: { value: '/var/lib/catalyst/servers/server-1' },
    });
    fireEvent.click(saveButton());

    expect(h.update).not.toHaveBeenCalled();
    expect(
      await screen.findByText(
        'Cannot be inside the server data directory (except its backups subdirectory)',
      ),
    ).toBeInTheDocument();
  });

  it('allows the default backups subdirectory', async () => {
    renderUpdate();
    fireEvent.change(backupDirInput(), {
      target: { value: '/var/lib/catalyst/servers/backups/server-1' },
    });
    fireEvent.click(saveButton());

    await waitFor(() => expect(h.update).toHaveBeenCalled());
    expect(h.update).toHaveBeenCalledWith(
      'node-1',
      expect.objectContaining({
        backupLocalDir: '/var/lib/catalyst/servers/backups/server-1',
      }),
    );
  });

  describe('all 7 reason-to-text mappings', () => {
    const cases: Array<[string, string]> = [
      ['relative/path', 'Must be an absolute path starting with /'],
      ['/mnt\\backup', 'Contains control characters or backslashes'],
      ['/', 'Cannot be the filesystem root /'],
      ['/' + 'a'.repeat(600), 'Must be at most 512 characters long'],
      ['/mnt//backup', 'Contains an empty, . or .. path segment'],
      ['/etc', 'Cannot be a system directory (for example /etc or /usr)'],
      [
        '/var/lib/catalyst/servers/server-1',
        'Cannot be inside the server data directory (except its backups subdirectory)',
      ],
    ];

    it.each(cases)('shows the translated reason for %j', async (input, expectedText) => {
      renderUpdate();
      fireEvent.change(backupDirInput(), { target: { value: input } });
      fireEvent.click(saveButton());

      expect(h.update).not.toHaveBeenCalled();
      expect(await screen.findByText(expectedText)).toBeInTheDocument();
    });
  });

  it('clears the error when the input changes', async () => {
    renderUpdate();
    fireEvent.change(backupDirInput(), { target: { value: '/etc' } });
    fireEvent.click(saveButton());
    expect(
      await screen.findByText('Cannot be a system directory (for example /etc or /usr)'),
    ).toBeInTheDocument();

    fireEvent.change(backupDirInput(), { target: { value: '/mnt/backup/catalyst' } });
    expect(
      screen.queryByText('Cannot be a system directory (for example /etc or /usr)'),
    ).toBeNull();
  });
});
