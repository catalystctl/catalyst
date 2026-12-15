/**
 * F11 — ProfilePage surfaces query errors with a retry instead of fabricating
 * defaults, and a failed passkey list is an error (not an empty list).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const h = vi.hoisted(() => ({
  profile: {
    data: undefined as unknown,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  },
  sessions: {
    data: [] as unknown,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  },
  listPasskeys: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  Trans: ({ children }: { children?: unknown }) => children,
}));
vi.mock('../../hooks/useProfile', () => ({
  useProfile: () => h.profile,
  useProfileSsoAccounts: () => ({ data: [], isError: false, refetch: vi.fn() }),
  useSessions: () => h.sessions,
  useAuditLog: () => ({ data: { logs: [] }, isError: false, refetch: vi.fn() }),
  useProfileApiKeys: () => ({ data: [], isError: false, refetch: vi.fn() }),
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
vi.mock('../../services/api/profile', () => ({
  profileApi: { listPasskeys: (...args: unknown[]) => h.listPasskeys(...args) },
}));
vi.mock('../../components/profile/AppearanceSettings', () => ({ default: () => null }));
vi.mock('../../plugins/PluginSlot', () => ({ PluginSlot: () => null }));

import ProfilePage from '../ProfilePage';

const OK_PROFILE = {
  data: {
    id: 'user-1',
    username: 'toil',
    email: 'toil@example.com',
    emailVerified: true,
    twoFactorEnabled: false,
    hasPassword: true,
  },
  isLoading: false,
  isError: false,
  refetch: h.profile.refetch,
};

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ProfilePage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  h.profile = { data: OK_PROFILE.data, isLoading: false, isError: false, refetch: h.profile.refetch };
  h.sessions = { data: [], isLoading: false, isError: false, refetch: h.sessions.refetch };
  h.profile.refetch.mockReset();
  h.sessions.refetch.mockReset();
  h.listPasskeys.mockReset();
});

describe('ProfilePage query errors (F11)', () => {
  it('renders a retryable error when the profile fetch fails', () => {
    h.profile = {
      data: undefined,
      isLoading: false,
      isError: true,
      refetch: h.profile.refetch,
    };
    h.listPasskeys.mockResolvedValue([]);
    renderPage();

    expect(screen.getByRole('alert')).toBeInTheDocument();
    // Fabricated defaults must not render.
    expect(screen.queryByText('twoFactor.title')).not.toBeInTheDocument();
    expect(screen.queryByText('sessions.title')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'common:actions.retry' }));
    expect(h.profile.refetch).toHaveBeenCalledTimes(1);
  });

  it('shows an error (not an empty list) when passkeys fail to load, with retry', async () => {
    h.profile = { data: OK_PROFILE.data, isLoading: false, isError: false, refetch: h.profile.refetch };
    h.listPasskeys.mockRejectedValue(new Error('passkeys 500'));
    renderPage();

    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.queryByText('passkeys.emptyTitle')).not.toBeInTheDocument();
    expect(h.listPasskeys).toHaveBeenCalledTimes(1);

    h.listPasskeys.mockResolvedValue([]);
    const retryButtons = screen.getAllByRole('button', { name: 'common:actions.retry' });
    fireEvent.click(retryButtons[0]);
    await waitFor(() => expect(h.listPasskeys.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it('shows an error with retry when the sessions fetch fails', () => {
    h.profile = { data: OK_PROFILE.data, isLoading: false, isError: false, refetch: h.profile.refetch };
    h.sessions = { data: undefined, isLoading: false, isError: true, refetch: h.sessions.refetch };
    h.listPasskeys.mockResolvedValue([]);
    renderPage();

    const alerts = screen.getAllByRole('alert');
    expect(alerts.length).toBeGreaterThan(0);
    expect(screen.queryByText('sessions.emptyTitle')).not.toBeInTheDocument();

    const retryButtons = screen.getAllByRole('button', { name: 'common:actions.retry' });
    fireEvent.click(retryButtons[retryButtons.length - 1]);
    expect(h.sessions.refetch).toHaveBeenCalledTimes(1);
  });
});
