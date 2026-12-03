import { describe, expect, it } from 'vitest';
import { getFileTypeInfo, hasInlineTextPreview, isMarkdownFile } from './fileTypes';

describe('fileTypes — inline text preview (issue #419)', () => {
  it('keeps the PDF icon/label and refuses an inline text view for it', () => {
    expect(getFileTypeInfo('manual.PDF').label).toBe('PDF');
    expect(hasInlineTextPreview('manual.pdf')).toBe(false);
    expect(hasInlineTextPreview('/deep/path/to/Valheim Guide.PDF')).toBe(false);
  });

  it('refuses other known binary formats', () => {
    for (const name of [
      'server.jar', 'libnative.so', 'paper.jar', 'world.db', 'level.dat.zip',
      'screenshot.PNG', 'backup.tar.gz', 'pack.rar', 'clip.mp4', 'server.exe',
    ]) {
      expect(hasInlineTextPreview(name), name).toBe(false);
    }
  });

  it('keeps the editor for text, configs and unknown extensions', () => {
    for (const name of [
      'server.properties', 'eula.txt', 'config.yml', 'plugins.json', 'start.sh',
      'README.md', 'paper.jar.old', 'notes', 'world.dat', 'user GUIDE.pdf.txt',
    ]) {
      expect(hasInlineTextPreview(name), name).toBe(true);
    }
  });
});

describe('fileTypes — markdown detection (issue #449)', () => {
  it('recognises .md and .markdown in any case, and nothing else', () => {
    expect(isMarkdownFile('README.md')).toBe(true);
    expect(isMarkdownFile('docs/Setup.MARKDOWN')).toBe(true);
    expect(isMarkdownFile('README.mdown')).toBe(false);
    expect(isMarkdownFile('notes.txt')).toBe(false);
    expect(isMarkdownFile('md')).toBe(false);
  });
});
