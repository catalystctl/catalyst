/**
 * F20 — unsaved theme edits must survive a settings refetch, and saving OIDC
 * config must not refetch/invalidates the theme settings form at all.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';

const h = vi.hoisted(() => ({
  getThemeSettings: vi.fn(),
  getOidcConfig: vi.fn(),
  updateOidcConfig: vi.fn(),
}));

vi.mock('../../../services/api/admin', () => ({
  adminApi: {
    getThemeSettings: (...args: unknown[]) => h.getThemeSettings(...args),
    updateThemeSettings: vi.fn(),
    getOidcConfig: (...args: unknown[]) => h.getOidcConfig(...args),
    updateOidcConfig: (...args: unknown[]) => h.updateOidcConfig(...args),
  },
}));

import { queryClient } from '../../../lib/queryClient';
import { qk } from '../../../lib/queryKeys';
import ThemeSettingsPage from '../ThemeSettingsPage';

const SAVED_SETTINGS = {
  panelName: 'Original Panel',
  logoUrl: '',
  faviconUrl: '',
  defaultTheme: 'dark',
  enabledThemes: ['light', 'dark'],
  primaryColor: '#112233',
  secondaryColor: '#445566',
  accentColor: '#778899',
  customCss: '',
  metadata: { themeColors: {} },
};

const SAVED_OIDC = {
  paymenter: { clientId: 'pay-client', clientSecret: 'secret', discoveryUrl: 'https://pay.example.com', source: 'database' },
};

function renderPage() {
  return render(
    <QueryClientProvider client={queryClient}>
      <ThemeSettingsPage />
    </QueryClientProvider>,
  );
}

async function openBrandTab() {
  fireEvent.click(await screen.findByRole('button', { name: /Brand/ }));
}

describe('ThemeSettingsPage unsaved edits (F20)', () => {
  beforeEach(() => {
    queryClient.clear();
    h.getThemeSettings.mockReset().mockResolvedValue(SAVED_SETTINGS);
    h.getOidcConfig.mockReset().mockResolvedValue(SAVED_OIDC);
    h.updateOidcConfig.mockReset().mockResolvedValue({ success: true });
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
  });

  it('keeps unsaved panel name when the theme settings query refetches', async () => {
    renderPage();
    await openBrandTab();
    const input = await screen.findByDisplayValue('Original Panel');
    fireEvent.change(input, { target: { value: 'My Unsaved Edit' } });
    expect(input).toHaveValue('My Unsaved Edit');

    // A background refetch returns a new object identity (same or changed data).
    h.getThemeSettings.mockResolvedValue({ ...SAVED_SETTINGS, primaryColor: '#224466' });
    await queryClient.invalidateQueries({ queryKey: qk.adminThemeSettings() });
    await waitFor(() => expect(h.getThemeSettings).toHaveBeenCalledTimes(2));

    // The admin's unsaved edit must not be silently overwritten.
    expect(screen.getByDisplayValue('My Unsaved Edit')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Original Panel')).not.toBeInTheDocument();
  });

  it('saving OIDC config does not invalidate theme settings or wipe theme edits', async () => {
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    renderPage();
    await openBrandTab();
    const input = await screen.findByDisplayValue('Original Panel');
    fireEvent.change(input, { target: { value: 'Keep Me' } });

    fireEvent.click(await screen.findByRole('button', { name: /Advanced/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Save OAuth/ }));
    await waitFor(() => expect(h.updateOidcConfig).toHaveBeenCalled());

    const invalidatedKeys = invalidateSpy.mock.calls.map((call) => JSON.stringify(call[0]));
    expect(invalidatedKeys.some((key) => key.includes('admin-theme-settings'))).toBe(false);

    // No refetch of the theme settings occurred, so the edit survives.
    await openBrandTab();
    expect(screen.getByDisplayValue('Keep Me')).toBeInTheDocument();
    expect(h.getThemeSettings).toHaveBeenCalledTimes(1);
    invalidateSpy.mockRestore();
  });
});
