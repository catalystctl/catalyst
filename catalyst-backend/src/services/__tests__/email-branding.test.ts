import { describe, expect, it } from 'vitest';
import { Buffer } from 'node:buffer';

import {
  DEFAULT_EMAIL_LOGO_SRC,
  EMAIL_LOGO_DISPLAY_PX,
  INVITE_EMAIL_MAX_BYTES,
  MAX_INLINE_LOGO_BYTES,
  clampEmailText,
  fitsInviteBudget,
  renderedEmailBytes,
  resolveEmailLogo,
} from '../email-branding.js';
import { DEFAULT_EMAIL_LOGO_BASE64 } from '../../assets/email-brand-logo.js';

/** The 2,095,336-character payload every invitation used to carry (#385). */
const OVERSIZED_DATA_URI = `data:image/png;base64,${'A'.repeat(2_095_336)}`;
const SMALL_PNG_DATA_URI = `data:image/png;base64,${'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='}`;

/** Read width/height straight out of a PNG's IHDR chunk. */
function pngSize(base64: string): { width: number; height: number; bytes: number } {
  const png = Buffer.from(base64, 'base64');
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20), bytes: png.length };
}

describe('bundled default email mark', () => {
  it('is a real PNG, not a placeholder', () => {
    const png = Buffer.from(DEFAULT_EMAIL_LOGO_BASE64, 'base64');
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(DEFAULT_EMAIL_LOGO_SRC.startsWith('data:image/png;base64,')).toBe(true);
  });

  it('is sized for the display box instead of being a 1024px source', () => {
    const { width, height } = pngSize(DEFAULT_EMAIL_LOGO_BASE64);
    // 2x the CSS display size, so it stays sharp on retina without being large.
    expect(width).toBe(EMAIL_LOGO_DISPLAY_PX * 2);
    expect(height).toBe(EMAIL_LOGO_DISPLAY_PX * 2);
  });

  it('stays inside the inline budget (this is the #385 regression guard)', () => {
    const { bytes } = pngSize(DEFAULT_EMAIL_LOGO_BASE64);
    // The asset it replaced: 1,571,500 bytes / 2,095,336 base64 characters.
    expect(bytes).toBeLessThan(4 * 1024);
    expect(DEFAULT_EMAIL_LOGO_SRC.length).toBeLessThan(MAX_INLINE_LOGO_BYTES);
  });
});

describe('resolveEmailLogo', () => {
  it('falls back to the bundled mark when no logo is configured', () => {
    for (const value of [undefined, null, '', '   ']) {
      expect(resolveEmailLogo(value)).toEqual({ src: DEFAULT_EMAIL_LOGO_SRC, source: 'default' });
    }
  });

  it('uses an operator logo served over http(s)', () => {
    expect(resolveEmailLogo('https://cdn.example.com/brand/logo.png')).toEqual({
      src: 'https://cdn.example.com/brand/logo.png',
      source: 'configured',
    });
    expect(resolveEmailLogo('  http://panel.example.com/logo.svg  ')).toEqual({
      src: 'http://panel.example.com/logo.svg',
      source: 'configured',
    });
  });

  it('inlines a configured data URI while it fits the budget', () => {
    expect(resolveEmailLogo(SMALL_PNG_DATA_URI)).toEqual({
      src: SMALL_PNG_DATA_URI,
      source: 'configured',
    });
  });

  it('refuses to inline an oversized data URI', () => {
    expect(resolveEmailLogo(OVERSIZED_DATA_URI)).toEqual({
      src: DEFAULT_EMAIL_LOGO_SRC,
      source: 'default',
    });
    // Just over the budget is enough to reject it.
    const overBudget = `data:image/png;base64,${'A'.repeat(MAX_INLINE_LOGO_BYTES)}`;
    expect(resolveEmailLogo(overBudget).source).toBe('default');
  });

  it('only inlines raster image types a mail client can render', () => {
    // SVG data URIs are stripped by most clients and can carry script.
    expect(resolveEmailLogo('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=').source).toBe('default');
    expect(resolveEmailLogo('data:text/html;base64,PHNjcmlwdD4=').source).toBe('default');
  });

  it('rejects anything a mail client cannot resolve or should not follow', () => {
    for (const value of ['/logo.png', 'logo.png', 'javascript:alert(1)', 'not a url']) {
      expect(resolveEmailLogo(value)).toEqual({ src: DEFAULT_EMAIL_LOGO_SRC, source: 'default' });
    }
  });
});

describe('email size budget helpers', () => {
  it('clamps a long panel name so stored data cannot blow the budget', () => {
    const clamped = clampEmailText('Catalyst '.repeat(50));
    expect(clamped.length).toBeLessThanOrEqual(80);
    expect(clamped.endsWith('…')).toBe(true);
    expect(clampEmailText('  Catalyst  ')).toBe('Catalyst');
  });

  it('counts every part of the rendered message in UTF-8 bytes', () => {
    const parts = { subject: 'You’re invited', html: '<p>a</p>', text: 'a' };
    expect(renderedEmailBytes(parts)).toBe(
      Buffer.byteLength(parts.subject) + Buffer.byteLength(parts.html) + Buffer.byteLength(parts.text),
    );
    expect(fitsInviteBudget(parts)).toBe(true);
    expect(fitsInviteBudget({ ...parts, html: 'x'.repeat(INVITE_EMAIL_MAX_BYTES) })).toBe(false);
  });
});