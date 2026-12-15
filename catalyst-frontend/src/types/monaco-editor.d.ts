/**
 * `monaco-editor` exposes its ESM build only through package `exports`
 * patterns; the root entry has types, but the narrower editor-only entry the
 * file editor imports (`editor/editor.main.js`) does not ship a .d.ts.
 */
declare module 'monaco-editor/editor/editor.main.js' {
  export * from 'monaco-editor';
}
