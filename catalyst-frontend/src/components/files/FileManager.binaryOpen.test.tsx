import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/**
 * Issue #419: clicking a PDF (or any known binary) opened it in the text
 * editor, which printed the file's bytes. Such files have no inline
 * renderer, so the manager now says so and offers Download, and the
 * editor's Prev/Next walk skips them.
 */

const h = vi.hoisted(() => ({
  readText: vi.fn(),
  download: vi.fn(),
  editorProps: [] as Array<Record<string, unknown>>,
}));

const FILES = [
  { name: 'guide.pdf', path: '/guide.pdf', isDirectory: false, size: 2048, mode: 0o644 },
  { name: 'motd.txt', path: '/motd.txt', isDirectory: false, size: 10, mode: 0o644 },
  { name: 'server.jar', path: '/server.jar', isDirectory: false, size: 99999, mode: 0o644 },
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
    useMutation: () => ({ isPending: false, mutate: vi.fn() }),
    useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  };
});

vi.mock('../../services/api/files', () => ({
  filesApi: {
    list: vi.fn(),
    readText: (...args: unknown[]) => h.readText(...args),
    download: (...args: unknown[]) => h.download(...args),
  },
  DEFAULT_MAX_UPLOAD_MB: 50,
}));
vi.mock('../../services/api/admin', () => ({ adminApi: { getConfig: vi.fn() } }));
vi.mock('../../services/api/systemErrors', () => ({ reportSystemError: vi.fn() }));
vi.mock('../../utils/notify', () => ({
  notifyError: vi.fn(),
  notifySuccess: vi.fn(),
  notifyInfo: vi.fn(),
}));
vi.mock('../../stores/downloadStore', () => ({
  useDownloadStore: {
    getState: () => ({
      beginSession: () => 'session-1',
      registerAbort: vi.fn(),
      setFileProgress: vi.fn(),
      setFileDone: vi.fn(),
      setFileError: vi.fn(),
      markSessionCanceled: vi.fn(),
    }),
  },
}));
// Heavy children that do not take part in opening a file.
vi.mock('./FileTree', () => ({ default: () => <div data-testid="file-tree" /> }));
vi.mock('./FileUploader', () => ({ default: () => <div data-testid="uploader" /> }));
vi.mock('../shared/LastUpdated', () => ({ default: () => null }));
vi.mock('./FileEditor', () => ({
  default: (props: Record<string, unknown>) => {
    h.editorProps.push(props);
    return <div data-testid="editor" data-previous={String(props.previousName ?? '')} data-next={String(props.nextName ?? '')} />;
  },
}));

import FileManager from './FileManager';

const renderManager = () => render(<FileManager serverId="server-1" canWrite />);

/** The row's name button (the selection checkbox carries the same accessible name). */
const nameButton = (name: string) => {
  const button = screen.getByText(name).closest('button');
  expect(button).not.toBeNull();
  return button!;
};

describe('FileManager — files without an inline text view (#419)', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    h.editorProps.length = 0;
    URL.createObjectURL = vi.fn(() => 'blob:guide');
    URL.revokeObjectURL = vi.fn();
  });

  it('offers Download for a PDF instead of loading its bytes into the editor', async () => {
    renderManager();

    fireEvent.click(nameButton('guide.pdf'));
    expect(await screen.findByText('files.manager.noInlinePreview')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toHaveTextContent('guide.pdf');
    expect(h.readText).not.toHaveBeenCalled();
    expect(screen.queryByTestId('editor')).toBeNull();

    h.download.mockResolvedValue(new Blob(['%PDF-1.7']));
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.download' }));
    await waitFor(() => expect(h.download).toHaveBeenCalledTimes(1));
    expect(h.download.mock.calls[0][1]).toBe('/guide.pdf');
    await waitFor(() => expect(screen.queryByText('files.manager.noInlinePreview')).toBeNull());
  });

  it('closes the notice without touching the file', async () => {
    renderManager();

    fireEvent.click(nameButton('guide.pdf'));
    await screen.findByText('files.manager.noInlinePreview');
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.close' }));

    await waitFor(() => expect(screen.queryByText('files.manager.noInlinePreview')).toBeNull());
    expect(h.readText).not.toHaveBeenCalled();
    expect(h.download).not.toHaveBeenCalled();
  });

  it('still opens text files in the editor, and Prev/Next skip the binaries', async () => {
    h.readText.mockResolvedValue('a motd');
    renderManager();

    fireEvent.click(nameButton('motd.txt'));
    await waitFor(() => expect(h.readText).toHaveBeenCalledWith('server-1', '/motd.txt'));
    await waitFor(() => expect(screen.getByTestId('editor')).toBeInTheDocument());

    const editor = screen.getByTestId('editor');
    // guide.pdf (before) and server.jar (after) are not text, so neither is offered.
    expect(editor).toHaveAttribute('data-previous', '');
    expect(editor).toHaveAttribute('data-next', '');
  });
});
