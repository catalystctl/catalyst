/**
 * ProfilePage — page header (GitHub #436).
 *
 * The bracket label above the heading repeated the heading ("Profile" /
 * "Profile") because both used the same key. The label is reserved for a
 * navigation category the page does not have, so the header is the heading
 * and description only — identical while the profile loads and once loaded.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const state = vi.hoisted(() => ({ loading: true }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  Trans: ({ children }: { children?: unknown }) => children,
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: [], isLoading: false, refetch: vi.fn() }),
  useMutation: () => ({ mutate: vi.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock('../../hooks/useProfile', () => ({
  useProfile: () => ({
    data: state.loading
      ? undefined
      : { id: 'user-1', username: 'toil', email: 'toil@example.com', emailVerified: true },
    isLoading: state.loading,
  }),
  useProfileSsoAccounts: () => ({ data: [] }),
  useSessions: () => ({ data: [], isLoading: false }),
  useAuditLog: () => ({ data: { logs: [] } }),
  useProfileApiKeys: () => ({ data: [] }),
}));
vi.mock('../../stores/authStore', () => ({
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: string[] } }) => unknown) =>
      selector({ user: { permissions: [] } }),
    { getState: () => ({ refresh: vi.fn(() => Promise.resolve()) }) },
  ),
}));
vi.mock('../../stores/themeStore', () => ({
  useThemeStore: (selector: (s: { themeSettings: unknown }) => unknown) =>
    selector({ themeSettings: { authProviders: {} } }),
}));
vi.mock('../../utils/notify', () => ({ notifySuccess: vi.fn(), notifyError: vi.fn() }));
vi.mock('../../services/api/profile', () => ({ profileApi: { listPasskeys: () => Promise.resolve([]) } }));
vi.mock('../../components/profile/AppearanceSettings', () => ({ default: () => null }));
vi.mock('../../plugins/PluginSlot', () => ({ PluginSlot: () => null }));

import ProfilePage from '../ProfilePage';

afterEach(cleanup);

const renderPage = () =>
  render(
    <MemoryRouter>
      <ProfilePage />
    </MemoryRouter>,
  );

describe('ProfilePage header (#436)', () => {
  it('names the page once: a heading, no bracket label repeating it', () => {
    state.loading = false;
    renderPage();

    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading).toHaveTextContent(/^title$/);
    // Only the heading carries the page name; the label slot stays empty.
    expect(screen.getAllByText('title')).toHaveLength(1);
    expect(heading.parentElement?.firstElementChild).toBe(heading);
    expect(screen.getByText('description')).toBeInTheDocument();
  });

  it('renders the same header while the profile is still loading', () => {
    state.loading = true;
    renderPage();

    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading).toHaveTextContent(/^title$/);
    expect(screen.getAllByText('title')).toHaveLength(1);
    expect(heading.parentElement?.firstElementChild).toBe(heading);
  });
});
