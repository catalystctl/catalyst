/**
 * Regression (#395): clearing the custom favicon in the admin theme form must
 * restore the shipped icon in the already-open tab.
 *
 * The form trims an empty field to null, and the save response feeds that null
 * back into the theme store. The store used to skip the document-icon update
 * for a falsy URL, leaving the removed icon in the tab until a reload.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

const getThemeSettingsMock = vi.fn();
const updateThemeSettingsMock = vi.fn();
const getOidcConfigMock = vi.fn();

vi.mock('../../../services/api/admin', () => ({
  adminApi: {
    getThemeSettings: (...args: unknown[]) => getThemeSettingsMock(...args),
    updateThemeSettings: (...args: unknown[]) => updateThemeSettingsMock(...args),
    getOidcConfig: (...args: unknown[]) => getOidcConfigMock(...args),
    updateOidcConfig: vi.fn(),
  },
}));

import { queryClient } from '../../../lib/queryClient';
import { QueryClientProvider } from '@tanstack/react-query';
import ThemeSettingsPage from '../ThemeSettingsPage';
import { useThemeStore, DEFAULT_FAVICON_HREF, defaultThemeColors } from '../../../stores/themeStore';

const CUSTOM_FAVICON = 'https://cdn.example.com/favicon.ico';

const SAVED_SETTINGS = {
  panelName: 'My Custom Panel',
  logoUrl: null,
  faviconUrl: CUSTOM_FAVICON,
  defaultTheme: 'dark',
  enabledThemes: ['light', 'dark'],
  primaryColor: '#112233',
  secondaryColor: '#445566',
  accentColor: '#778899',
  customCss: '',
  metadata: { themeColors: { ...defaultThemeColors } },
};

function renderPage() {
  return render(
    <QueryClientProvider client={queryClient}>
      <ThemeSettingsPage />
    </QueryClientProvider>,
  );
}

function iconHref(): string | null {
  return document.querySelector("link[rel~='icon']")?.getAttribute('href') ?? null;
}

describe('ThemeSettingsPage — clearing the custom favicon', () => {
  beforeEach(() => {
    localStorage.clear();
    queryClient.clear();
    document.head.querySelectorAll("link[rel~='icon']").forEach((node) => node.remove());
    const shipped = document.createElement('link');
    shipped.rel = 'icon';
    shipped.href = DEFAULT_FAVICON_HREF;
    document.head.appendChild(shipped);
    useThemeStore.setState({
      theme: 'dark',
      themePreference: 'panel',
      personalColors: null,
      themeSettings: null,
    });

    getThemeSettingsMock.mockReset().mockResolvedValue(SAVED_SETTINGS);
    getOidcConfigMock.mockReset().mockResolvedValue({});
    updateThemeSettingsMock.mockReset().mockResolvedValue({
      ...SAVED_SETTINGS,
      faviconUrl: null,
    });
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
  });

  it('restores /favicon.ico in the open tab when the field is cleared and saved', async () => {
    // The app has already applied the saved (custom) favicon before this page
    // mounts, so the open tab is showing the custom icon.
    useThemeStore.getState().setThemeSettings(SAVED_SETTINGS);
    expect(iconHref()).toBe(CUSTOM_FAVICON);

    renderPage();

    // Brand fields live on the Brand tab.
    fireEvent.click(await screen.findByRole('button', { name: /^Brand$/ }));
    const input = (await screen.findByDisplayValue(CUSTOM_FAVICON)) as HTMLInputElement;

    fireEvent.change(input, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /Save changes/i }));

    await waitFor(() =>
      expect(updateThemeSettingsMock).toHaveBeenCalledWith(
        expect.objectContaining({ faviconUrl: null }),
      ),
    );

    // No reload: the tab icon is the shipped one again.
    await waitFor(() => expect(iconHref()).toBe(DEFAULT_FAVICON_HREF));
    expect(document.querySelectorAll("link[rel~='icon']")).toHaveLength(1);
  });
});