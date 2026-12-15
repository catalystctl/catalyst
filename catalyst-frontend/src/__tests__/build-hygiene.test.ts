/**
 * Static build-hygiene regressions for the frontend audit:
 *  F2 route/tab lazy loading, F3 route transition without framer-motion in the
 *  entry, F4 public assets, F6 vite chunk budget configuration.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, statSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(__dirname, '../..');
const read = (rel: string) => readFileSync(resolve(root, rel), 'utf8');

describe('F2 — eager imports stay off the entry path', () => {
  const app = read('src/App.tsx');

  it('lazy-loads setup, invites, plugin routes and api keys', () => {
    expect(app).not.toMatch(/import SetupPage from/);
    expect(app).not.toMatch(/import InvitesPage from/);
    expect(app).not.toMatch(/import PluginRoutePage from/);
    expect(app).not.toMatch(/import \{ ApiKeysPage \}/);
    expect(app).toMatch(/lazy\(\(\) => import\('\.\/pages\/setup\/SetupPage'\)\)/);
    expect(app).toMatch(/lazy\(\(\) => import\('\.\/pages\/InvitesPage'\)\)/);
    expect(app).toMatch(/lazy\(\(\) => import\('\.\/pages\/PluginRoutePage'\)\)/);
    expect(app).toMatch(/import\('\.\/pages\/ApiKeysPage'\)/);
  });

  it('keeps FileManager and BackupSection under the lazy server tabs', () => {
    const page = read('src/pages/servers/ServerDetailsPage.tsx');
    const config = read('src/components/servers/serverDetailsConfig.tsx');
    expect(page).not.toMatch(/import FileManager from/);
    expect(page).not.toMatch(/import BackupSection from/);
    expect(config).toMatch(/lazy\(\(\) => import\('\.\.\/files\/FileManager(\.js)?'\)\)/);
    expect(config).toMatch(/lazy\(\(\) => import\('\.\.\/backups\/BackupSection(\.js)?'\)\)/);
  });
});

describe('F3 — route transition is CSS-only, not framer-motion', () => {
  it('App.tsx no longer imports framer-motion or wraps Routes in AnimatePresence', () => {
    const app = read('src/App.tsx');
    expect(app).not.toMatch(/from 'framer-motion'/);
    expect(app).not.toContain('AnimatePresence');
    expect(app).toContain('page-transition');
  });

  it('the CSS keyframe honours prefers-reduced-motion', () => {
    const css = read('src/styles/globals.css');
    expect(css).toContain('@keyframes page-enter');
    expect(css).toContain('prefers-reduced-motion');
  });
});

describe('F4 — oversized/dead public assets are gone', () => {
  it('removes the unused background and showcase theme CSS', () => {
    expect(existsSync(resolve(root, 'public/background.png'))).toBe(false);
    expect(existsSync(resolve(root, 'public/themes'))).toBe(false);
  });

  it('ships a small logo sized for its 24–32 px render slots', () => {
    const logoPath = resolve(root, 'public/logo.png');
    const bytes = statSync(logoPath).size;
    expect(bytes).toBeLessThan(20_000);
    const buf = readFileSync(logoPath);
    // PNG IHDR dimensions (big-endian 32-bit at offsets 16 and 20)
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    expect(width).toBeLessThanOrEqual(128);
    expect(height).toBeLessThanOrEqual(128);
  });

  it('theme presets no longer reference deleted showcase stylesheets', () => {
    const presets = read('src/utils/themePresets.ts');
    expect(presets).not.toContain('showcase-cyberpunk.css');
    expect(presets).not.toContain('showcase-brutalist.css');
  });
});

describe('F6 — vite chunk configuration and budget check', () => {
  const config = read('vite.config.ts');

  it('drops the unused date-fns chunk and the removed csync chunk', () => {
    expect(config).not.toContain('vendor-date');
    expect(config).not.toContain('date-fns');
    expect(config).not.toContain('vendor-csync');
    expect(config).not.toContain('manualChunks');
  });

  it('lowers the warning limit and enforces entry / ServerDetailsPage budgets', () => {
    expect(config).toMatch(/chunkSizeWarningLimit:\s*600/);
    expect(config).toContain("name: 'bundle-budget'");
    expect(config).toContain('maxBytes');
    expect(config).toMatch(/ServerDetailsPage/);
  });
});
