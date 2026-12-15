// @vitest-environment jsdom
/**
 * F1 — Monaco must load from the local Vite bundle, never the jsDelivr CDN,
 * because the shipped nginx CSP is `script-src 'self'`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => {
  class FakeEditorWorker {}
  const fakeMonaco = {
    editor: { create: vi.fn(), defineTheme: vi.fn() },
    languages: { register: vi.fn() },
  };
  return { FakeEditorWorker, fakeMonaco };
});

vi.mock('monaco-editor/editor/editor.main.js', () => h.fakeMonaco);
vi.mock('monaco-editor/editor/editor.worker.js?worker', () => ({ default: h.FakeEditorWorker }));

import { loader } from '@monaco-editor/react';
import { configureLocalMonaco, __resetLocalMonacoForTests } from '../monaco-setup';

beforeEach(() => {
  __resetLocalMonacoForTests();
  document.head.querySelectorAll('script').forEach((s) => s.remove());
});

describe('local Monaco bundle (F1)', () => {
  it('configures the loader with the bundled monaco instance, not a CDN path', async () => {
    const configSpy = vi.spyOn(loader, 'config');
    configureLocalMonaco();

    expect(configSpy).toHaveBeenCalledTimes(1);
    const cfg = configSpy.mock.calls[0][0] as Record<string, unknown>;
    const monacoInstance = cfg.monaco as typeof h.fakeMonaco;
    expect(monacoInstance.editor).toBe(h.fakeMonaco.editor);
    expect(monacoInstance.languages).toBe(h.fakeMonaco.languages);
    // No CDN fallback path is configured: the loader is fed the instance itself.
    expect('paths' in cfg).toBe(false);
    expect(JSON.stringify({ paths: cfg.paths })).not.toContain('jsdelivr');

    const resolved = (await loader.init()) as typeof h.fakeMonaco;
    expect(resolved.editor).toBe(h.fakeMonaco.editor);
    // No <script src=...> was injected by the loader.
    expect(document.head.querySelector('script[src]')).toBeNull();
  });

  it('wires a same-origin Vite worker for the editor', () => {
    configureLocalMonaco();
    const env = (self as unknown as {
      MonacoEnvironment?: { getWorker: (id: string, label: string) => unknown };
    }).MonacoEnvironment;
    expect(env).toBeDefined();
    expect(env!.getWorker('', 'editorWorkerService')).toBeInstanceOf(h.FakeEditorWorker);
    expect(env!.getWorker('', 'json')).toBeInstanceOf(h.FakeEditorWorker);
  });

  it('is idempotent', () => {
    const configSpy = vi.spyOn(loader, 'config');
    configureLocalMonaco();
    configureLocalMonaco();
    expect(configSpy).toHaveBeenCalledTimes(1);
  });
});
