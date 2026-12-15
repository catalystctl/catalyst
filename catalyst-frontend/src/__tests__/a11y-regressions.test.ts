/**
 * Static a11y regressions for F31/F33/F36/F38/F39.
 * These pin the structural fixes across the large admin pages.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(__dirname, '../..');
const read = (rel: string) => readFileSync(resolve(root, rel), 'utf8');

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) {
      if (entry === '__tests__' || entry === 'node_modules') continue;
      files.push(...walk(p));
    } else if (/\.(ts|tsx)$/.test(entry)) {
      files.push(p);
    }
  }
  return files;
}

const sourceFiles = walk(resolve(root, 'src')).filter(
  (f) => !/\.(test|spec)\.(ts|tsx)$/.test(f),
);

describe('F31 — no ARIA rows without a table/grid ancestor', () => {
  it('has no orphan role="row" left in the source tree', () => {
    const offenders = sourceFiles.filter((f) => readFileSync(f, 'utf8').includes('role="row"'));
    expect(offenders.map((f) => f.replace(root + '/', ''))).toEqual([]);
  });

  it('every listitem lives next to a role="list" container in the same file', () => {
    const offenders = sourceFiles.filter((f) => {
      const text = readFileSync(f, 'utf8');
      return text.includes('role="listitem"') && !text.includes('role="list"') && !text.includes('DataList');
    });
    expect(offenders.map((f) => f.replace(root + '/', ''))).toEqual([]);
  });
});

describe('F33 — every SelectTrigger has an accessible name', () => {
  it('all Radix select triggers carry aria-label or aria-labelledby', () => {
    const offenders: string[] = [];
    for (const f of sourceFiles) {
      const text = readFileSync(f, 'utf8');
      const re = /<SelectTrigger\b([^>]*)>/g;
      let match: RegExpExecArray | null;
      while ((match = re.exec(text))) {
        if (!/aria-label|aria-labelledby/.test(match[1])) {
          offenders.push(`${f.replace(root + '/', '')}: ${match[0].slice(0, 80)}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('ServerAdminTab associates its native crash-recovery labels', () => {
    const text = read('src/components/servers/tabs/ServerAdminTab.tsx');
    expect(text).toContain('htmlFor="restart-policy"');
    expect(text).toContain('id="restart-policy"');
    expect(text).toContain('htmlFor="max-crashes"');
    expect(text).toContain('id="max-crashes"');
  });
});

describe('F36 — shared tooltip provider and status semantics', () => {
  it('mounts one TooltipProvider at the app root', () => {
    const main = read('src/main.tsx');
    expect(main).toContain('<TooltipProvider>');
    expect(main).toContain("from './components/ui/tooltip'");
  });

  it('SecurityPage uses a real tooltip trigger button instead of a per-tooltip provider', () => {
    const page = read('src/pages/admin/SecurityPage.tsx');
    expect(page).not.toContain('TooltipProvider');
    expect(page).toContain('<TooltipTrigger asChild>');
    expect(page).toContain('<button');
  });

  it('loading states are announced and errors are alerts', () => {
    expect(read('src/components/servers/tabs/TabLoadingState.tsx')).toContain('role="status"');
    expect(read('src/components/servers/tabs/TabErrorState.tsx')).toContain('role="alert"');
    expect(read('src/App.tsx')).toContain('role="status"');
    expect(read('src/main.tsx')).toContain('role="status"');
  });
});

describe('F38/F39 — viewport unit and media-query hook consolidation', () => {
  it('SetupPage uses 100dvh like the auth pages', () => {
    const page = read('src/pages/setup/SetupPage.tsx');
    expect(page).toContain('min-h-[100dvh]');
    expect(page).not.toContain('min-h-screen');
  });

  it('AppLayout and Sidebar share useIsMobile instead of hand-rolled listeners', () => {
    for (const rel of [
      'src/components/layout/AppLayout.tsx',
      'src/components/layout/Sidebar.tsx',
    ]) {
      const text = read(rel);
      expect(text, rel).toContain('useIsMobile()');
      expect(text, rel).not.toContain("matchMedia('(max-width: 1023px)')");
    }
  });
});
