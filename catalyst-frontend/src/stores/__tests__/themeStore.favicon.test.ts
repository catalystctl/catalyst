/**
 * Regression: clearing the custom favicon (#395).
 *
 * The theme form saves an empty favicon as null. `applyTheme` used to update
 * the document icon only when the new URL was truthy, so an already-open tab
 * kept the previous custom icon until reload. Clearing must restore the
 * shipped /favicon.ico in the current document.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { useThemeStore, DEFAULT_FAVICON_HREF } from '../themeStore';
import type { PublicThemeSettings } from '../../services/api/theme';

const CUSTOM_FAVICON = 'https://cdn.example.com/custom-icon.png';

const BASE_SETTINGS: PublicThemeSettings = {
  panelName: 'Catalyst',
  logoUrl: null,
  faviconUrl: null,
  defaultTheme: 'dark',
  enabledThemes: ['light', 'dark'],
  primaryColor: '#ff3d7f',
  secondaryColor: '#252b35',
  accentColor: '#ff3d7f',
};

function iconLinks(): HTMLLinkElement[] {
  return Array.from(document.querySelectorAll("link[rel~='icon']")) as HTMLLinkElement[];
}

/** icon href as authored (`/favicon.ico`), not jsdom's resolved absolute URL. */
function iconHref(link: HTMLLinkElement): string | null {
  return link.getAttribute('href');
}

describe('themeStore favicon', () => {
  beforeEach(() => {
    localStorage.clear();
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
  });

  it('applies a custom favicon to the existing document icon', () => {
    useThemeStore.getState().setThemeSettings({ ...BASE_SETTINGS, faviconUrl: CUSTOM_FAVICON });

    const links = iconLinks();
    expect(links).toHaveLength(1);
    expect(iconHref(links[0])).toBe(CUSTOM_FAVICON);
  });

  it('restores /favicon.ico when the custom favicon is cleared in the same tab', () => {
    const store = useThemeStore.getState();

    // 1. Admin saves a custom favicon; the open tab shows it.
    store.setThemeSettings({ ...BASE_SETTINGS, faviconUrl: CUSTOM_FAVICON });
    expect(iconHref(iconLinks()[0])).toBe(CUSTOM_FAVICON);

    // 2. Admin clears the field. The form sends null and the save response
    //    carries faviconUrl: null back into the store.
    useThemeStore.getState().setThemeSettings({ ...BASE_SETTINGS, faviconUrl: null });

    // No reload: the open document must already point at the default icon.
    const links = iconLinks();
    expect(links).toHaveLength(1);
    expect(iconHref(links[0])).toBe(DEFAULT_FAVICON_HREF);
  });

  it('restores the default icon on a plain re-apply after clearing', () => {
    const store = useThemeStore.getState();
    store.setThemeSettings({ ...BASE_SETTINGS, faviconUrl: CUSTOM_FAVICON });

    // e.g. a colour-picker save re-runs applyTheme with the cleared settings.
    useThemeStore.setState({ themeSettings: { ...BASE_SETTINGS, faviconUrl: null } });
    useThemeStore.getState().applyTheme();

    expect(iconHref(iconLinks()[0])).toBe(DEFAULT_FAVICON_HREF);
  });

  it('creates a default icon when the document has none', () => {
    document.head.querySelectorAll("link[rel~='icon']").forEach((node) => node.remove());

    useThemeStore.getState().setThemeSettings({ ...BASE_SETTINGS, faviconUrl: null });

    const links = iconLinks();
    expect(links).toHaveLength(1);
    expect(iconHref(links[0])).toBe(DEFAULT_FAVICON_HREF);
  });
});