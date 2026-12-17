import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import FileUploader from './FileUploader';
import type { DroppedFile } from '../../utils/droppedFiles';

/**
 * #415: the Upload dialog used to hand the uploader bare `File`s, dropping the
 * relative folder a drop on the file list preserves, and its picker could not
 * select a folder at all. Both entry points now produce the same
 * `DroppedFile[]` shape and share the explorer's grouping.
 */
const dirEntry = (name: string, children: unknown[]) => ({
  isFile: false,
  isDirectory: true,
  name,
  createReader: () => ({
    readEntries: vi
      .fn()
      .mockImplementationOnce((ok: (entries: unknown[]) => void) => ok(children))
      .mockImplementationOnce((ok: (entries: unknown[]) => void) => ok([])),
  }),
});

const fileEntry = (file: File) => ({
  isFile: true,
  isDirectory: false,
  name: file.name,
  file: (done: (f: File) => void) => done(file),
});

/** A `dataTransfer` carrying one dropped folder with a nested file. */
const folderDrop = (folder: string, file: File) =>
  ({
    items: [
      {
        kind: 'file',
        getAsFile: () => null,
        webkitGetAsEntry: () => dirEntry(folder, [fileEntry(file)]),
      },
    ],
    files: [],
    types: ['Files'],
  }) as unknown as DataTransfer;

const pickedFile = (name: string, relative: string) => {
  const file = new File(['x'], name);
  Object.defineProperty(file, 'webkitRelativePath', { value: relative });
  return file;
};

const renderUploader = () => {
  const onUpload = vi.fn();
  render(<FileUploader path="/server" isUploading={false} onUpload={onUpload} onClose={vi.fn()} inModal />);
  return onUpload;
};

describe('FileUploader folder handling', () => {
  afterEach(cleanup);

  it('offers both a file and a folder picker', () => {
    renderUploader();
    expect(screen.getByRole('button', { name: 'files.uploader.chooseFiles' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'files.uploader.chooseFolder' })).toBeInTheDocument();
    const folderInput = screen.getByTestId('folder-picker-input');
    expect(folderInput).toHaveAttribute('webkitdirectory');
  });

  it('keeps the relative folder of a directory dropped into the dialog', async () => {
    const onUpload = renderUploader();
    const nested = new File(['mod'], 'fabric.jar');
    const zone = screen.getByText('files.uploader.dragHere').closest('div[class*="border-dashed"]')!;
    fireEvent.drop(zone, { dataTransfer: folderDrop('mods', nested) });

    await waitFor(() => expect(onUpload).toHaveBeenCalledTimes(1));
    const [dropped] = onUpload.mock.calls[0] as [DroppedFile[]];
    expect(dropped).toEqual([{ file: nested, relativeDir: 'mods' }]);
  });

  it('derives relative folders from the folder picker, like a drop would', async () => {
    const onUpload = renderUploader();
    const jar = pickedFile('fabric.jar', 'mods/fabric.jar');
    const yml = pickedFile('app.yml', 'app.yml');
    fireEvent.change(screen.getByTestId('folder-picker-input'), {
      target: { files: [jar, yml] },
    });

    await waitFor(() => expect(onUpload).toHaveBeenCalledTimes(1));
    const [dropped] = onUpload.mock.calls[0] as [DroppedFile[]];
    expect(dropped.map((d) => d.relativeDir)).toEqual(['mods', '']);
  });

  it('lists folder uploads by their relative path so the progress reads like the resulting tree', async () => {
    renderUploader();
    const jar = pickedFile('fabric.jar', 'mods/fabric.jar');
    fireEvent.change(screen.getByTestId('folder-picker-input'), { target: { files: [jar] } });

    expect(await screen.findByTitle('mods/fabric.jar')).toBeInTheDocument();
    expect(screen.queryByText('fabric.jar')).not.toBeInTheDocument();
  });

  it('aborts the signal it handed to the uploader when Cancel is pressed', () => {
    const onUpload = vi.fn();
    const props = { path: '/server', onUpload, onClose: vi.fn(), inModal: true };
    const view = render(<FileUploader {...props} isUploading={false} />);
    fireEvent.change(screen.getByTestId('folder-picker-input'), {
      target: { files: [pickedFile('a.txt', 'a.txt')] },
    });
    expect(onUpload).toHaveBeenCalledTimes(1);
    const signal = (onUpload.mock.calls[0] as unknown as [unknown, unknown, AbortSignal])[2];

    view.rerender(<FileUploader {...props} isUploading />);
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.cancel' }));
    expect(signal.aborted).toBe(true);
  });

  it('does not start the upload when the overwrite prompt is declined', async () => {
    const onUpload = vi.fn();
    const confirmOverwrite = vi.fn().mockResolvedValue(false);
    render(
      <FileUploader
        path="/server"
        isUploading={false}
        onUpload={onUpload}
        confirmOverwrite={confirmOverwrite}
        onClose={vi.fn()}
        inModal
      />,
    );

    const file = new File(['x'], 'motd.txt');
    fireEvent.change(screen.getByTestId('folder-picker-input'), {
      target: { files: [file] },
    });

    await waitFor(() =>
      expect(confirmOverwrite).toHaveBeenCalledWith([{ file, relativeDir: '' }]),
    );
    expect(onUpload).not.toHaveBeenCalled();
    expect(screen.queryByTitle('motd.txt')).not.toBeInTheDocument();
  });

  it('starts the upload after the overwrite prompt is accepted', async () => {
    const onUpload = vi.fn();
    const confirmOverwrite = vi.fn().mockResolvedValue(true);
    render(
      <FileUploader
        path="/server"
        isUploading={false}
        onUpload={onUpload}
        confirmOverwrite={confirmOverwrite}
        onClose={vi.fn()}
        inModal
      />,
    );

    const file = new File(['x'], 'motd.txt');
    fireEvent.change(screen.getByTestId('folder-picker-input'), {
      target: { files: [file] },
    });

    await waitFor(() => expect(onUpload).toHaveBeenCalledTimes(1));
    expect(confirmOverwrite).toHaveBeenCalledTimes(1);
    const [dropped] = onUpload.mock.calls[0] as [DroppedFile[]];
    expect(dropped).toEqual([{ file, relativeDir: '' }]);
  });
});
