import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { getCopyName } from './fileManagerHelpers';

/**
 * Copy / Cut / Paste in the file manager:
 *  - copy then paste in the same folder copies under a `(copy)` name;
 *  - cut then paste in another folder moves via rename and clears the clipboard;
 *  - a folder cannot be cut and pasted into itself;
 *  - a cut-paste name collision fails instead of overwriting.
 */

const h = vi.hoisted(() => ({
  copy: vi.fn(),
  rename: vi.fn(),
  invalidateQueries: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  notifyInfo: vi.fn(),
}));

type TestEntry = {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
  mode: number;
};

const DIRS: Record<string, TestEntry[]> = {
  '/': [
    { name: 'motd.txt', path: '/motd.txt', isDirectory: false, size: 10, mode: 0o644 },
    { name: 'configs', path: '/configs', isDirectory: true, size: 0, mode: 0o755 },
    { name: 'backup', path: '/backup', isDirectory: true, size: 0, mode: 0o755 },
  ],
  '/configs': [
    { name: 'motd.txt', path: '/configs/motd.txt', isDirectory: false, size: 10, mode: 0o644 },
    { name: 'server.properties', path: '/configs/server.properties', isDirectory: false, size: 10, mode: 0o644 },
  ],
  '/backup': [],
};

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
    useQuery: (options: { queryKey?: unknown[] }) => {
      const dirKey = options.queryKey?.[3];
      const dir = typeof dirKey === 'string' ? dirKey : '/';
      return {
        data: { files: DIRS[dir] ?? [] },
        isLoading: false,
        isError: false,
        refetch: vi.fn(),
      };
    },
    useMutation: (options: {
      mutationFn?: (vars: unknown) => Promise<unknown>;
      onSuccess?: (data: unknown, vars: unknown) => void;
      onError?: (error: unknown, vars: unknown) => void;
      onSettled?: (data: unknown, error: unknown, vars: unknown) => void;
    }) => ({
      isPending: false,
      mutate: (vars: unknown) => {
        void (async () => {
          try {
            const result = await options.mutationFn?.(vars);
            options.onSuccess?.(result, vars);
          } catch (error) {
            options.onError?.(error, vars);
          } finally {
            options.onSettled?.(undefined, undefined, vars);
          }
        })();
      },
      mutateAsync: (vars: unknown) => options.mutationFn?.(vars),
    }),
    useQueryClient: () => ({ invalidateQueries: h.invalidateQueries }),
  };
});

vi.mock('../../services/api/files', () => ({
  filesApi: {
    list: vi.fn(),
    upload: vi.fn(),
    readText: vi.fn(),
    download: vi.fn(),
    create: vi.fn(),
    write: vi.fn(),
    remove: vi.fn(),
    compress: vi.fn(),
    decompress: vi.fn(),
    updatePermissions: vi.fn(),
    listArchiveContents: vi.fn(),
    copy: (...args: unknown[]) => h.copy(...args),
    rename: (...args: unknown[]) => h.rename(...args),
  },
  DEFAULT_MAX_UPLOAD_MB: 50,
}));
vi.mock('../../services/api/admin', () => ({
  adminApi: { getFileTunnelUploadLimit: vi.fn().mockResolvedValue(50), getConfig: vi.fn() },
}));
vi.mock('../../services/api/systemErrors', () => ({ reportSystemError: vi.fn() }));
vi.mock('../../utils/notify', () => ({
  notifyError: (...args: unknown[]) => h.notifyError(...args),
  notifySuccess: (...args: unknown[]) => h.notifySuccess(...args),
  notifyInfo: (...args: unknown[]) => h.notifyInfo(...args),
}));
vi.mock('./FileTree', () => ({ default: () => <div data-testid="file-tree" /> }));
vi.mock('./FileUploader', () => ({ default: () => <div data-testid="uploader" /> }));
vi.mock('../shared/LastUpdated', () => ({ default: () => null }));
vi.mock('./FileEditor', () => ({ default: () => <div data-testid="editor" /> }));

import FileManager from './FileManager';

const rowFor = (name: string) => {
  const node = screen.getByText(name);
  let el: HTMLElement | null = node;
  while (el && el.getAttribute('role') !== 'listitem') el = el.parentElement;
  if (!el) throw new Error(`no row for ${name}`);
  return el;
};

/** The row's selection checkbox is its first button. */
const checkboxFor = (name: string) => within(rowFor(name)).getAllByRole('button')[0];

const openFolder = (name: string) => {
  fireEvent.click(within(rowFor(name)).getByText(name));
};

const pasteButton = () => screen.getByRole('button', { name: 'files.manager.pasteCount' });

describe('getCopyName', () => {
  it('inserts (copy) before the extension of a file', () => {
    expect(getCopyName('server.properties', false, new Set(['server.properties']))).toBe(
      'server (copy).properties',
    );
  });

  it('returns the first candidate when the name is not taken', () => {
    expect(getCopyName('motd.txt', false, new Set())).toBe('motd (copy).txt');
  });

  it('appends (copy) to a directory without splitting on dots', () => {
    expect(getCopyName('configs', true, new Set(['configs']))).toBe('configs (copy)');
    expect(getCopyName('my.folder', true, new Set(['my.folder']))).toBe('my.folder (copy)');
  });

  it('treats a dotfile as having no extension', () => {
    expect(getCopyName('.env', false, new Set(['.env']))).toBe('.env (copy)');
    expect(getCopyName('.config.json', false, new Set(['.config.json']))).toBe(
      '.config.json (copy)',
    );
  });

  it('treats .tar.gz as the extension', () => {
    expect(getCopyName('archive.tar.gz', false, new Set(['archive.tar.gz']))).toBe(
      'archive (copy).tar.gz',
    );
    expect(
      getCopyName('archive.tar.gz', false, new Set(['archive.tar.gz', 'archive (copy).tar.gz'])),
    ).toBe('archive (copy 2).tar.gz');
  });

  it('keeps counting past repeated collisions', () => {
    const existing = new Set(['motd.txt', 'motd (copy).txt', 'motd (copy 2).txt']);
    expect(getCopyName('motd.txt', false, existing)).toBe('motd (copy 3).txt');
  });
});

describe('FileManager — copy / cut / paste', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    h.copy.mockResolvedValue(undefined);
    h.rename.mockResolvedValue(undefined);
  });

  it('copies a selected file into the same folder under a (copy) name', async () => {
    render(<FileManager serverId="server-1" canWrite />);

    fireEvent.click(checkboxFor('motd.txt'));
    fireEvent.click(screen.getByRole('button', { name: 'files.actions.copy' }));
    expect(h.notifyInfo).toHaveBeenCalledWith('files.manager.clipboardCopied');

    fireEvent.click(pasteButton());

    await waitFor(() =>
      expect(h.copy).toHaveBeenCalledWith('server-1', '/motd.txt', '/motd (copy).txt'),
    );
    await waitFor(() =>
      expect(h.notifySuccess).toHaveBeenCalledWith('files.manager.pasteSuccess'),
    );
  });

  it('copies a directory from its row context menu without splitting its name', async () => {
    render(<FileManager serverId="server-1" canWrite />);

    fireEvent.contextMenu(rowFor('configs'), { clientX: 20, clientY: 20 });
    const menu = document.querySelector('[data-file-context-menu="true"]');
    expect(menu).not.toBeNull();
    fireEvent.click(within(menu as HTMLElement).getByText('files.contextMenu.copy'));

    fireEvent.click(pasteButton());
    await waitFor(() =>
      expect(h.copy).toHaveBeenCalledWith('server-1', '/configs', '/configs (copy)'),
    );
  });

  it('copies a file into another folder under its original name', async () => {
    render(<FileManager serverId="server-1" canWrite />);

    fireEvent.click(checkboxFor('motd.txt'));
    fireEvent.click(screen.getByRole('button', { name: 'files.actions.copy' }));

    openFolder('backup');
    await waitFor(() => expect(pasteButton()).toBeInTheDocument());

    fireEvent.click(pasteButton());

    await waitFor(() =>
      expect(h.copy).toHaveBeenCalledWith('server-1', '/motd.txt', '/backup/motd.txt'),
    );
  });

  it('pastes with Ctrl+V when focus has dropped to the page body after opening a folder', async () => {
    render(<FileManager serverId="server-1" canWrite />);

    fireEvent.click(checkboxFor('motd.txt'));
    fireEvent.click(screen.getByRole('button', { name: 'files.actions.copy' }));

    openFolder('backup');
    await waitFor(() => expect(pasteButton()).toBeInTheDocument());

    fireEvent.keyDown(document.body, { key: 'v', ctrlKey: true });

    await waitFor(() =>
      expect(h.copy).toHaveBeenCalledWith('server-1', '/motd.txt', '/backup/motd.txt'),
    );
  });

  it('cuts a file, pastes it into another folder via rename, and clears the clipboard', async () => {
    render(<FileManager serverId="server-1" canWrite />);

    fireEvent.click(checkboxFor('motd.txt'));
    fireEvent.click(screen.getByRole('button', { name: 'files.actions.cut' }));
    expect(rowFor('motd.txt')).toHaveAttribute('data-cut', 'true');

    openFolder('backup');
    await waitFor(() => expect(pasteButton()).toBeInTheDocument());

    fireEvent.click(pasteButton());

    await waitFor(() =>
      expect(h.rename).toHaveBeenCalledWith('server-1', '/motd.txt', '/backup/motd.txt'),
    );
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'files.manager.pasteCount' })).toBeNull(),
    );
    expect(h.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['servers', 'server-1', 'files', '/backup'],
    });
    expect(h.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['servers', 'server-1', 'files', '/'],
    });
  });

  it('refuses to cut-paste a folder into itself', async () => {
    render(<FileManager serverId="server-1" canWrite />);

    fireEvent.click(checkboxFor('configs'));
    fireEvent.click(screen.getByRole('button', { name: 'files.actions.cut' }));

    openFolder('configs');
    await waitFor(() => expect(pasteButton()).toBeInTheDocument());

    fireEvent.click(pasteButton());

    expect(h.rename).not.toHaveBeenCalled();
    expect(h.copy).not.toHaveBeenCalled();
    expect(h.notifyError).toHaveBeenCalledWith('files.manager.pasteIntoSelf');
  });

  it('reports a cut-paste name collision as an error instead of overwriting', async () => {
    render(<FileManager serverId="server-1" canWrite />);

    fireEvent.click(checkboxFor('motd.txt'));
    fireEvent.click(screen.getByRole('button', { name: 'files.actions.cut' }));

    openFolder('configs');
    await waitFor(() => expect(pasteButton()).toBeInTheDocument());

    fireEvent.click(pasteButton());

    await waitFor(() =>
      expect(h.notifyError).toHaveBeenCalledWith('files.manager.pasteFailed'),
    );
    expect(h.rename).not.toHaveBeenCalled();
    // The item that did not move stays on the clipboard for a retry.
    expect(pasteButton()).toBeInTheDocument();
  });

  it('hides clipboard controls when the user cannot write', () => {
    render(<FileManager serverId="server-1" canWrite={false} />);

    // With a selection, Copy/Cut would render for a writer.
    fireEvent.click(checkboxFor('motd.txt'));
    expect(screen.queryByRole('button', { name: 'files.actions.copy' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'files.actions.cut' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'files.manager.pasteCount' })).toBeNull();

    fireEvent.contextMenu(rowFor('motd.txt'), { clientX: 20, clientY: 20 });
    const menu = document.querySelector('[data-file-context-menu="true"]');
    expect(menu).not.toBeNull();
    expect(within(menu as HTMLElement).queryByText('files.contextMenu.copy')).toBeNull();
    expect(within(menu as HTMLElement).queryByText('files.contextMenu.cut')).toBeNull();
  });
});
