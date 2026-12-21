/**
 * Sidebar footer — account controls read as one group (GitHub #435).
 *
 * Expanded, the profile link used to be an outlined card with a chevron that
 * only appeared on hover, wedged between the theme toggle and Logout. Both
 * neighbours are plain rows, so the card read as an account menu that never
 * opened. The row now shares Logout's rhythm and states its destination.
 * jsdom has no layout, so this pins the structure: same row class, no card
 * border, no chevron, and a "View profile" cue that is not hover-gated.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { TooltipProvider } from '../../ui/tooltip';

const state = vi.hoisted(() => ({ expanded: true }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

vi.mock('../../../stores/authStore', () => ({
  useAuthStore: Object.assign(
    (selector: (s: unknown) => unknown) =>
      selector({
        user: { username: 'toil', firstName: 'Toil', lastName: '', role: 'admin', permissions: [], image: null },
      }),
    { getState: () => ({ logout: vi.fn() }) },
  ),
}));
vi.mock('../../../stores/themeStore', () => ({
  useThemeStore: (selector: (s: unknown) => unknown) =>
    selector({ navExpanded: state.expanded, themeSettings: { panelName: 'Catalyst' }, toggleNav: vi.fn(), theme: 'dark', setTheme: vi.fn() }),
}));
vi.mock('../../auth/ProtectedRoute', () => ({ hasAnyPermission: () => false }));
vi.mock('../../../hooks/useEffectiveAccess', () => ({ useEffectiveAccess: () => ({ check: () => false }) }));
vi.mock('../../../plugins/hooks', () => ({ usePluginTabs: () => [] }));
vi.mock('../../../hooks/useUpdateCheck', () => ({ useUpdateCheck: () => ({ data: undefined }) }));
vi.mock('../../../hooks/useDashboard', () => ({ useDashboardStats: () => ({ data: undefined }) }));
vi.mock('../NavSectionsMenu', () => ({ default: () => null }));

import Sidebar from '../Sidebar';

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

afterEach(cleanup);

const renderSidebar = () =>
  render(
    <MemoryRouter initialEntries={['/servers']}>
      <TooltipProvider>
        <Sidebar />
      </TooltipProvider>
    </MemoryRouter>,
  );

const classTokens = (el: Element) => new Set((el.getAttribute('class') ?? '').split(/\s+/).filter(Boolean));

describe('Sidebar account controls (#435)', () => {
  it('renders the profile link as a plain footer row with a visible destination', () => {
    state.expanded = true;
    renderSidebar();

    const profile = screen.getByRole('link', { name: /sidebar\.viewProfile/ });
    expect(profile).toHaveAttribute('href', '/profile');
    // Name and role are still on the row.
    expect(profile).toHaveTextContent('Toil');
    expect(profile).toHaveTextContent('admin');

    const tokens = classTokens(profile);
    // Same density as Logout: identical height and horizontal padding, no card.
    const logout = screen.getByRole('button', { name: 'sidebar.logout' });
    const logoutTokens = classTokens(logout);
    expect([...tokens].filter((c) => logoutTokens.has(c))).toContain('h-[1.875rem]');
    expect(tokens.has('px-2')).toBe(true);
    expect([...tokens].some((c) => c.startsWith('border'))).toBe(false);
    expect([...tokens].some((c) => c.startsWith('mt-'))).toBe(false);
    // No chevron hinting at an account menu.
    expect(profile.querySelector('svg')).toBeNull();

    // The "View profile" cue is in the row itself and never hover-gated.
    const cue = screen.getByText('sidebar.viewProfile');
    expect(profile).toContainElement(cue);
    expect([...classTokens(cue)].some((c) => c.startsWith('opacity-0'))).toBe(false);
    // Focus stays visible on the link.
    expect(tokens.has('focus-visible:ring-2')).toBe(true);
  });

  it('keeps the theme toggle, profile link and Logout together in the footer', () => {
    state.expanded = true;
    renderSidebar();

    const profile = screen.getByRole('link', { name: /sidebar\.viewProfile/ });
    // Nearest common ancestor of Logout and the profile link = the footer group.
    const logout = screen.getByRole('button', { name: 'sidebar.logout' });
    let footer: Element | null = logout.parentElement;
    while (footer && !footer.contains(profile)) footer = footer.parentElement;
    expect(footer).not.toBeNull();
    const theme = screen.getByRole('button', { name: /sidebar\.(darkMode|lightMode)/ });
    expect(footer).toContainElement(theme);
    // Order: theme, profile, logout.
    expect(
      theme.compareDocumentPosition(profile) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      profile.compareDocumentPosition(logout) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('keeps the collapsed rail avatar with its tooltip label', () => {
    state.expanded = false;
    renderSidebar();

    const profile = screen.getByRole('link', { name: 'Toil' });
    expect(profile).toHaveAttribute('href', '/profile');
    expect(screen.queryByText('sidebar.viewProfile')).toBeNull();
  });
});
