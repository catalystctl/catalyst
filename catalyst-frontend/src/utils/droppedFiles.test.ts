import { describe, expect, it, vi } from 'vitest';
import {
  collectDroppedFiles,
  displayPath,
  groupByTargetDir,
  isFileDrag,
  withRelativeDirs,
  type DroppedFile,
} from './droppedFiles';

function fileItem(file: File, entry?: { isFile?: boolean; isDirectory?: boolean; name?: string }) {
  return {
    kind: 'file' as const,
    type: file.type,
    getAsFile: () => file,
    webkitGetAsEntry: entry
      ? () => ({
          isFile: Boolean(entry.isFile),
          isDirectory: Boolean(entry.isDirectory),
          name: entry.name ?? file.name,
          file: (ok: (f: File) => void) => ok(file),
        })
      : () => null,
  };
}

describe('isFileDrag', () => {
  it('is true when types include Files', () => {
    expect(isFileDrag({ types: ['Files'], items: [], files: [] } as unknown as DataTransfer)).toBe(
      true,
    );
  });

  it('is true for Firefox application/x-moz-file drags', () => {
    expect(
      isFileDrag({
        types: ['application/x-moz-file'],
        items: [],
        files: [],
      } as unknown as DataTransfer),
    ).toBe(true);
  });

  it('is false for non-file drags', () => {
    expect(
      isFileDrag({ types: ['text/plain'], items: [], files: [] } as unknown as DataTransfer),
    ).toBe(false);
    expect(isFileDrag(null)).toBe(false);
  });
});

describe('collectDroppedFiles', () => {
  it('reads files from dataTransfer.files when items are empty', async () => {
    const file = new File(['hello'], 'server.properties');
    const dt = { items: [], files: [file] } as unknown as DataTransfer;
    await expect(collectDroppedFiles(dt)).resolves.toEqual([{ file, relativeDir: '' }]);
  });

  it('prefers webkitGetAsEntry file entries', async () => {
    const file = new File(['jar'], 'plugin.jar');
    const dt = {
      items: [fileItem(file, { isFile: true, name: 'plugin.jar' })],
      files: [],
    } as unknown as DataTransfer;
    await expect(collectDroppedFiles(dt)).resolves.toEqual([{ file, relativeDir: '' }]);
  });

  it('walks a dropped directory and keeps the relative folder', async () => {
    const nested = new File(['mod'], 'fabric.jar');
    const reader = {
      readEntries: vi
        .fn()
        .mockImplementationOnce((ok: (entries: unknown[]) => void) =>
          ok([
            {
              isFile: true,
              isDirectory: false,
              name: 'fabric.jar',
              file: (done: (f: File) => void) => done(nested),
            },
          ]),
        )
        .mockImplementationOnce((ok: (entries: unknown[]) => void) => ok([])),
    };
    const dt = {
      items: [
        {
          kind: 'file',
          getAsFile: () => null,
          webkitGetAsEntry: () => ({
            isFile: false,
            isDirectory: true,
            name: 'mods',
            createReader: () => reader,
          }),
        },
      ],
      files: [],
    } as unknown as DataTransfer;

    await expect(collectDroppedFiles(dt)).resolves.toEqual([
      { file: nested, relativeDir: 'mods' },
    ]);
  });

  it('falls back to getAsFile when entries are unavailable', async () => {
    const file = new File(['x'], 'eula.txt');
    const dt = {
      items: [fileItem(file)],
      files: [],
    } as unknown as DataTransfer;
    await expect(collectDroppedFiles(dt)).resolves.toEqual([{ file, relativeDir: '' }]);
  });
});

describe('withRelativeDirs (#415)', () => {
  const picked = (name: string, relative: string) => {
    const file = new File(['x'], name);
    Object.defineProperty(file, 'webkitRelativePath', { value: relative });
    return file;
  };

  it('derives the relative folder from webkitRelativePath like a drop would', () => {
    const files = [picked('fabric.jar', 'mods/sub/fabric.jar'), picked('readme.txt', 'readme.txt')];
    expect(withRelativeDirs(files)).toEqual([
      { file: files[0], relativeDir: 'mods/sub' },
      { file: files[1], relativeDir: '' },
    ]);
  });

  it('leaves bare files (no webkitRelativePath) at the drop target root', () => {
    const file = new File(['x'], 'server.properties');
    expect(withRelativeDirs([file])).toEqual([{ file, relativeDir: '' }]);
  });
});

describe('groupByTargetDir (#415)', () => {
  const dropped = (name: string, relativeDir: string): DroppedFile => ({
    file: new File(['x'], name),
    relativeDir,
  });

  it('groups files by their relative directory under the current path', () => {
    const root = dropped('eula.txt', '');
    const modA = dropped('a.jar', 'mods');
    const modB = dropped('b.jar', 'mods');
    const nested = dropped('c.yml', 'configs/sub');
    const batches = groupByTargetDir([root, modA, nested, modB], '/server');
    expect(batches.map((b) => b.targetPath)).toEqual(['/server', '/server/mods', '/server/configs/sub']);
    expect(batches[0].files).toEqual([root.file]);
    expect(batches[1].files).toEqual([modA.file, modB.file]);
    expect(batches[2].files).toEqual([nested.file]);
  });

  it('uses the normalized current path for root files, including at /', () => {
    expect(groupByTargetDir([dropped('a.txt', '')], '/')[0].targetPath).toBe('/');
  });
});

describe('displayPath (#415)', () => {
  it('prefixes the relative folder when present', () => {
    const file = new File(['x'], 'a.jar');
    expect(displayPath({ file, relativeDir: 'mods' })).toBe('mods/a.jar');
    expect(displayPath({ file, relativeDir: '' })).toBe('a.jar');
  });
});
