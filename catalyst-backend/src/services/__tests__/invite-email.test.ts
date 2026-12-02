import { describe, expect, it, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { Buffer } from 'node:buffer';

/**
 * The invitation is rendered from the panel's theme row. Only that lookup is
 * stubbed (same pattern as i18n/__tests__/emails.test.ts); the rendering code
 * under test is the real one.
 */
const themeRow: { value: { panelName: string; logoUrl: string | null } | null } = {
  value: { panelName: 'Catalyst', logoUrl: null },
};

vi.mock('../../db.js', () => ({
  prisma: {
    themeSettings: {
      findUnique: vi.fn(async () => themeRow.value),
    },
  },
}));

// Keep the import graph off Redis: the invite renderer never reads the cache.
vi.mock('../../lib/config-cache.js', () => ({
  cachedConfig: vi.fn(async (_kind: string, load: () => Promise<unknown>) => load()),
  invalidateConfig: vi.fn(async () => {}),
}));

const { renderInviteEmail } = await import('../mailer.js');
const { DEFAULT_EMAIL_LOGO_SRC, INVITE_EMAIL_MAX_BYTES, renderedEmailBytes, fitsInviteBudget } =
  await import('../email-branding.js');

const INVITE_URL = 'https://panel.example.com/invites/token-abc123';
const EXPIRES = new Date('2026-03-01T12:00:00Z');

async function render(overrides: { locale?: 'en' | 'fr' | 'ru' | 'zh-CN'; serverName?: string } = {}) {
  return renderInviteEmail({
    serverName: overrides.serverName ?? 'Valheim - Friends',
    inviteUrl: INVITE_URL,
    expiresAt: EXPIRES,
    locale: overrides.locale ?? 'en',
  });
}

/** Drop every <img>, the way a client with remote images blocked would. */
function withoutImages(html: string): string {
  return html.replace(/<img\b[^>]*>/gi, '');
}

beforeEach(() => {
  themeRow.value = { panelName: 'Catalyst', logoUrl: null };
});

describe('server invitation email: size budget (#385)', () => {
  it('renders a complete invitation well inside the budget', async () => {
    const rendered = await render();
    expect(fitsInviteBudget(rendered)).toBe(true);
    expect(renderedEmailBytes(rendered)).toBeLessThan(INVITE_EMAIL_MAX_BYTES);
    // The message it replaced was a single 2 MB line; nothing may approach that.
    expect(rendered.html.length).toBeLessThan(16 * 1024);
  });

  it('keeps an oversized configured logo out of the message', async () => {
    // The exact shape of the old inline payload: 2,095,336 base64 characters.
    themeRow.value = {
      panelName: 'Catalyst',
      logoUrl: `data:image/png;base64,${'A'.repeat(2_095_336)}`,
    };
    const rendered = await render();
    expect(rendered.html).not.toContain('A'.repeat(1000));
    expect(rendered.html).toContain(DEFAULT_EMAIL_LOGO_SRC);
    expect(renderedEmailBytes(rendered)).toBeLessThan(INVITE_EMAIL_MAX_BYTES);
  });

  it('stays inside the budget even with adversarial stored fields', async () => {
    // A very long server name plus the largest logo the renderer will inline.
    themeRow.value = {
      panelName: `${'VeryLongPanelName'.repeat(90)}`,
      logoUrl: `data:image/png;base64,${'A'.repeat(8 * 1024)}`,
    };
    const rendered = await render({ serverName: 'S'.repeat(500) });
    expect(fitsInviteBudget(rendered)).toBe(true);
    expect(rendered.html).toContain('…');
  });

  it('keeps every supported locale inside the budget', async () => {
    for (const locale of ['en', 'fr', 'ru', 'zh-CN'] as const) {
      const rendered = await render({ locale });
      expect(fitsInviteBudget(rendered), locale).toBe(true);
      expect(rendered.html, locale).toContain(INVITE_URL);
    }
  });

  it('no longer carries image data in the mailer source', () => {
    const source = readFileSync(new URL('../mailer.ts', import.meta.url), 'utf8');
    expect(source).not.toContain('data:image/');
    expect(source).not.toContain('base64,');
    const longestLine = source.split('\n').reduce((max, line) => Math.max(max, line.length), 0);
    expect(longestLine).toBeLessThan(2000);
  });
});

describe('server invitation email: panel branding (#389)', () => {
  it('uses the bundled Catalyst mark when no logo is configured', async () => {
    const rendered = await render();
    expect(rendered.html).toContain(`src="${DEFAULT_EMAIL_LOGO_SRC}"`);
    expect(rendered.html).toContain('alt="Catalyst logo"');
    // Default branding still credits Catalyst.
    expect(rendered.html).toContain('Powered by Catalyst');
  });

  it('uses the configured panel logo instead of the Catalyst mark', async () => {
    themeRow.value = { panelName: 'Nebula Hosting', logoUrl: 'https://cdn.nebula.example/logo.png' };
    const rendered = await render();
    expect(rendered.html).toContain('src="https://cdn.nebula.example/logo.png"');
    expect(rendered.html).not.toContain(DEFAULT_EMAIL_LOGO_SRC);
    expect(rendered.html).toContain('alt="Nebula Hosting logo"');
    // Panel identity survives (uppercased by CSS, not by the text), and
    // Catalyst is credited as the sub-line.
    expect(rendered.html).toContain('>Nebula Hosting</div>');
    expect(rendered.html).toContain('Powered by Catalyst');
    expect(rendered.subject).toContain('Nebula Hosting');
  });

  it('inlines a small uploaded logo so it renders without network access', async () => {
    const uploaded =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    themeRow.value = { panelName: 'Nebula Hosting', logoUrl: uploaded };
    const rendered = await render();
    expect(rendered.html).toContain(`src="${uploaded}"`);
    expect(fitsInviteBudget(rendered)).toBe(true);
  });

  it('falls back to default branding when the theme row is missing', async () => {
    themeRow.value = null;
    const rendered = await render();
    expect(rendered.subject).toContain('Catalyst');
    expect(rendered.html).toContain(DEFAULT_EMAIL_LOGO_SRC);
  });

  it('keeps the panel name and invitation link readable with images blocked', async () => {
    themeRow.value = { panelName: 'Nebula Hosting', logoUrl: 'https://cdn.nebula.example/logo.png' };
    const rendered = await render();
    const htmlWithoutImages = withoutImages(rendered.html);

    expect(htmlWithoutImages).toContain('>Nebula Hosting</div>');
    expect(htmlWithoutImages).toContain('You have a new server invite');
    // The link appears as the button target and again as copyable text.
    expect(htmlWithoutImages).toContain(`href="${INVITE_URL}"`);
    expect(htmlWithoutImages).toContain(`>${INVITE_URL}</a>`);
    expect(htmlWithoutImages).toContain('If the button does not work');
    // The plain-text part stands on its own, as before.
    expect(rendered.text).toContain(INVITE_URL);
    expect(rendered.text).toContain('Nebula Hosting');
  });

  it('localizes the new branding lines', async () => {
    themeRow.value = { panelName: 'Nebula', logoUrl: null };
    expect((await render({ locale: 'fr' })).html).toContain('Propulsé par Catalyst');
    expect((await render({ locale: 'ru' })).html).toContain('Работает на Catalyst');
    expect((await render({ locale: 'zh-CN' })).html).toContain('由 Catalyst 提供支持');
  });
});

describe('server invitation email: escaping', () => {
  it('escapes operator-supplied names and URLs', async () => {
    themeRow.value = { panelName: '<script>x</script>', logoUrl: 'https://cdn.example/logo.png?a=1&b=2' };
    const rendered = await renderInviteEmail({
      serverName: '<b>Server</b>',
      inviteUrl: 'https://panel.example/invites/t?x=1&y="2"',
      expiresAt: EXPIRES,
      locale: 'en',
    });
    expect(rendered.html).not.toContain('<script>');
    expect(rendered.html).toContain('&lt;script&gt;');
    expect(rendered.html).toContain('logo.png?a=1&amp;b=2');
    expect(rendered.html).toContain('y=&quot;2&quot;');
    // The text part stays copy-pasteable.
    expect(rendered.text).toContain('https://panel.example/invites/t?x=1&y="2"');
    expect(rendered.html).toContain(`width="56" height="56"`);
    expect(Buffer.byteLength(rendered.html)).toBeLessThan(INVITE_EMAIL_MAX_BYTES);
  });
});