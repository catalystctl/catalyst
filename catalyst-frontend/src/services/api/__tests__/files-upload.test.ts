import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../systemErrors', () => ({ reportSystemError: vi.fn() }));

import { filesApi } from '../files';

/**
 * #414: `upload` starts every file in parallel and only resolves once the whole
 * batch settles. The explorer used to mark files done after that resolve, so the
 * "x of y" counter sat at 1 while the byte bar advanced. These tests pin the
 * per-file hooks: a file is reported the moment its own request finishes.
 */
class FakeXHR {
  static instances: FakeXHR[] = [];
  timeout = 0;
  status = 0;
  responseText = '';
  withCredentials = false;
  upload = { addEventListener: vi.fn() };
  private listeners: Record<string, Array<() => void>> = {};

  open() {}
  send() {
    FakeXHR.instances.push(this);
  }
  abort() {
    this.emit('abort');
  }
  addEventListener(type: string, fn: () => void) {
    (this.listeners[type] ??= []).push(fn);
  }
  emit(type: string) {
    (this.listeners[type] ?? []).forEach((fn) => fn());
  }
}

const file = (name: string) => new File(['payload'], name);

describe('filesApi.upload per-file lifecycle', () => {
  beforeEach(() => {
    FakeXHR.instances = [];
    vi.stubGlobal('XMLHttpRequest', FakeXHR);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('reports a file done as soon as its own request succeeds, before the batch resolves', async () => {
    const onFileDone = vi.fn();
    const onFileError = vi.fn();
    let settled = false;
    const batch = filesApi
      .upload('s1', '/plugins', [file('small.jar'), file('large.jar')], undefined, undefined, {
        onFileDone,
        onFileError,
      })
      .then(() => {
        settled = true;
      });

    // Two parallel requests, one per file, in order.
    const [small, large] = FakeXHR.instances;
    expect(FakeXHR.instances).toHaveLength(2);

    small.status = 200;
    small.emit('load');
    await Promise.resolve();
    expect(onFileDone.mock.calls).toEqual([[0]]);
    expect(onFileError).not.toHaveBeenCalled();
    // The larger upload is still in flight: the batch must not have resolved.
    expect(settled).toBe(false);

    large.status = 200;
    large.emit('load');
    await batch;
    expect(onFileDone.mock.calls).toEqual([[0], [1]]);
  });

  it('names the failed file and still rejects the batch', async () => {
    const onFileDone = vi.fn();
    const onFileError = vi.fn();
    const batch = filesApi.upload('s1', '/', [file('a.txt'), file('b.txt')], undefined, undefined, {
      onFileDone,
      onFileError,
    });
    const [a, b] = FakeXHR.instances;
    a.status = 200;
    a.emit('load');
    b.status = 413;
    b.responseText = JSON.stringify({ error: 'File too large' });
    b.emit('load');

    await expect(batch).rejects.toThrow('File too large');
    expect(onFileDone.mock.calls).toEqual([[0]]);
    expect(onFileError.mock.calls).toEqual([[1, 'File too large']]);
  });

  it('leaves per-file state to the caller when the batch is aborted', async () => {
    const onFileDone = vi.fn();
    const onFileError = vi.fn();
    const batch = filesApi.upload('s1', '/', [file('a.txt')], undefined, undefined, {
      onFileDone,
      onFileError,
    });
    FakeXHR.instances[0].abort();
    await expect(batch).rejects.toThrow('Upload aborted');
    // The caller marks the whole session canceled; no file is singled out.
    expect(onFileDone).not.toHaveBeenCalled();
    expect(onFileError).not.toHaveBeenCalled();
  });
});
