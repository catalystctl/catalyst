import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/**
 * Uploading a file whose name already exists used to replace the server copy
 * silently. Both upload entry points now ask before overwriting, and decline
 * leaves the existing file untouched.
 */

const h = vi.hoisted(() => ({
  upload: vi.fn(),
  mutateAsync: vi.fn(),
}));

const FILES = [
  { name: 'motd.txt', path: '/motd.txt', isDirectory: false, size: 10, mode: 0o644 },
];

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

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useQuery: () => ({ data: { files: FILES }, isLoading: false, isError: false, refetch: vi.fn() }),
    useMutation: () => ({
      isPending: false,
      mutate: vi.fn(),
      mutateAsync: (...args: unknown[]) => h.mutateAsync(...args),
    }),
    useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  };
});

vi.mock('../../services/api/files', () => ({
  filesApi: {
    list: vi.fn(),
    upload: (...args: unknown[]) => h.upload(...args),
    readText: vi.fn(),
    download: vi.fn(),
  },
  DEFAULT_MAX_UPLOAD_MB: 50,
}));
vi.mock('../../services/api/admin', () => ({
  adminApi: { getFileTunnelUploadLimit: vi.fn().mockResolvedValue(50), getConfig: vi.fn() },
}));
vi.mock('../../services/api/systemErrors', () => ({ reportSystemError: vi.fn() }));
vi.mock('../../utils/notify', () => ({
  notifyError: vi.fn(),
  notifySuccess: vi.fn(),
  notifyInfo: vi.fn(),
}));
vi.mock('./FileTree', () => ({ default: () => <div data-testid="file-tree" /> }));
vi.mock('./FileUploader', () => ({ default: () => <div data-testid="uploader" /> }));
vi.mock('../shared/LastUpdated', () => ({ default: () => null }));
vi.mock('./FileEditor', () => ({ default: () => <div data-testid="editor" /> }));

import { filesApi } from '../../services/api/files';
import FileManager from './FileManager';

/** A plain-file drop payload: one file with no relative folder. */
const fileDrop = (name: string) => {
  const file = new File(['new bytes'], name);
  return {
    file,
    dataTransfer: {
      items: [{ kind: 'file', getAsFile: () => file, webkitGetAsEntry: () => null }],
      files: [file],
      types: ['Files'],
    } as unknown as DataTransfer,
  };
};

const dropTarget = () => {
  const target = document.querySelector('div[class*="min-h-[12rem]"]');
  expect(target).not.toBeNull();
  return target!;
};

describe('FileManager — upload overwrite confirmation', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    h.mutateAsync.mockResolvedValue(undefined);
  });

  it('asks before replacing an existing file and uploads only after confirmation', async () => {
    render(<FileManager serverId="server-1" canWrite />);

    const { dataTransfer } = fileDrop('motd.txt');
    fireEvent.drop(dropTarget(), { dataTransfer });

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('motd.txt')).toBeInTheDocument();
    expect(within(dialog).getByText('files.manager.overwriteTitle')).toBeInTheDocument();
    expect(h.upload).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'files.manager.overwriteConfirm' }));

    await waitFor(() => expect(h.mutateAsync).toHaveBeenCalledTimes(1));
    const payload = h.mutateAsync.mock.calls[0][0] as {
      files: File[];
      batches: Array<{ files: File[]; targetPath: string }>;
    };
    expect(payload.files.map((f) => f.name)).toEqual(['motd.txt']);
    expect(payload.batches).toEqual([
      { files: payload.files, targetPath: '/' },
    ]);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('leaves the file untouched when the overwrite is declined', async () => {
    render(<FileManager serverId="server-1" canWrite />);

    const { dataTransfer } = fileDrop('motd.txt');
    fireEvent.drop(dropTarget(), { dataTransfer });

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'common:actions.cancel' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(h.upload).not.toHaveBeenCalled();
    expect(h.mutateAsync).not.toHaveBeenCalled();
  });

  it('uploads a file with no name collision directly, with no confirmation', async () => {
    render(<FileManager serverId="server-1" canWrite />);

    const { dataTransfer } = fileDrop('brand-new.txt');
    fireEvent.drop(dropTarget(), { dataTransfer });

    await waitFor(() => expect(h.mutateAsync).toHaveBeenCalledTimes(1));
    const payload = h.mutateAsync.mock.calls[0][0] as {
      files: File[];
      batches: Array<{ files: File[]; targetPath: string }>;
    };
    expect(payload.files.map((f) => f.name)).toEqual(['brand-new.txt']);
    expect(payload.batches[0].targetPath).toBe('/');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('detects a collision inside a dropped subfolder from that folder’s listing', async () => {
    vi.mocked(filesApi.list).mockResolvedValue({
      path: '/configs',
      files: [
        { name: 'app.yml', path: '/configs/app.yml', isDirectory: false, size: 5 },
      ],
    });
    render(<FileManager serverId="server-1" canWrite />);

    const file = new File(['v2'], 'app.yml');
    const dirEntry = {
      isFile: false,
      isDirectory: true,
      name: 'configs',
      createReader: () => ({
        readEntries: vi
          .fn()
          .mockImplementationOnce((ok: (entries: unknown[]) => void) =>
            ok([
              {
                isFile: true,
                isDirectory: false,
                name: 'app.yml',
                file: (done: (f: File) => void) => done(file),
              },
            ]),
          )
          .mockImplementationOnce((ok: (entries: unknown[]) => void) => ok([])),
      }),
    };
    const dataTransfer = {
      items: [
        {
          kind: 'file',
          getAsFile: () => null,
          webkitGetAsEntry: () => dirEntry,
        },
      ],
      files: [],
      types: ['Files'],
    } as unknown as DataTransfer;

    fireEvent.drop(dropTarget(), { dataTransfer });

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('configs/app.yml')).toBeInTheDocument();
    expect(h.upload).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'files.manager.overwriteConfirm' }));
    await waitFor(() => expect(h.mutateAsync).toHaveBeenCalledTimes(1));
    const payload = h.mutateAsync.mock.calls[0][0] as {
      batches: Array<{ files: File[]; targetPath: string }>;
    };
    expect(payload.batches.map((b) => b.targetPath)).toEqual(['/configs']);
  });
});
