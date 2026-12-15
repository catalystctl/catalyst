/**
 * Local Monaco bundle (audit F1).
 *
 * `@monaco-editor/react` defaults to fetching Monaco's AMD build from
 * jsDelivr, which the shipped CSP (`script-src 'self'`) refuses. This module
 * imports the `monaco-editor` ESM entry that Vite bundles locally, wires its
 * worker as a same-origin Vite asset, and points the loader at that instance
 * so no CDN script or worker URL is ever requested.
 *
 * We import the editor build directly (not the package root) so the JSON/CSS/
 * HTML/TypeScript language-service bundles — several MB of workers the file
 * editor does not need — are not shipped; Monarch tokenizers for every
 * language still register and load on demand from local chunks.
 */
import * as monaco from 'monaco-editor/editor/editor.main.js';
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker';
import { loader } from '@monaco-editor/react';

type MonacoEnvironment = {
  getWorker: (_workerId: string, label: string) => Worker;
};

let configured = false;

export function configureLocalMonaco(): void {
  if (configured) return;
  configured = true;

  (self as unknown as { MonacoEnvironment?: MonacoEnvironment }).MonacoEnvironment = {
    getWorker() {
      return new EditorWorker();
    },
  };

  // `loader.config({ monaco })` makes @monaco-editor/react use the bundled
  // instance directly: loader.init() resolves it without injecting a script
  // from paths.vs (the jsDelivr default).
  loader.config({ monaco: monaco as never });
}

/** Test-only reset so the singleton can be re-configured between cases. */
export function __resetLocalMonacoForTests(): void {
  configured = false;
}
