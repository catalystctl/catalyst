import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  login: vi.fn(),
  verifyTwoFactor: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('react-router-dom', () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
  useLocation: () => ({ state: undefined }),
  useNavigate: () => mocks.navigate,
  useSearchParams: () => [new URLSearchParams()],
}));
vi.mock('../../stores/authStore', () => ({
  useAuthStore: (selector: (state: unknown) => unknown) => selector({
    login: mocks.login,
    verifyTwoFactor: mocks.verifyTwoFactor,
    isLoading: false,
    error: null,
    setSession: vi.fn(),
    isAuthenticated: false,
    isReady: true,
  }),
}));
vi.mock('../../stores/themeStore', () => ({
  useThemeStore: (selector: (state: unknown) => unknown) => selector({ themeSettings: {} }),
}));
vi.mock('../../services/api/auth', () => ({
  authApi: {
    getOAuthProviders: vi.fn().mockResolvedValue([]),
    refresh: vi.fn(),
  },
}));
vi.mock('../../services/api/profile', () => ({
  profileApi: { resendVerification: vi.fn() },
}));
vi.mock('../../services/api/systemErrors', () => ({ reportSystemError: vi.fn() }));
vi.mock('../../utils/notify', () => ({
  notifyError: vi.fn(),
  notifySuccess: vi.fn(),
}));
vi.mock('../../hooks/usePanelBranding', () => ({
  usePanelBranding: () => ({ panelName: 'Catalyst', logoUrl: '/logo.png' }),
}));
vi.mock('../../hooks/useSetupStatus', () => ({
  useSetupStatus: () => ({ setupRequired: false, isLoading: false }),
}));
vi.mock('../../components/shared/BrandFooter', () => ({ BrandFooter: () => null }));
vi.mock('../../components/shared/LanguageSwitcher', () => ({ default: () => null }));
vi.mock('../../demo/isDemo', () => ({ showsDemoChrome: false }));

import LoginPage from '../auth/LoginPage';

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  mocks.login.mockReset();
  mocks.verifyTwoFactor.mockReset();
  mocks.login.mockResolvedValue(undefined);
  mocks.verifyTwoFactor.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function submitCredentials(password = 'password123') {
  fireEvent.change(screen.getByLabelText('fields.email'), { target: { value: 'user@example.com' } });
  fireEvent.change(screen.getByLabelText('fields.password'), { target: { value: password } });
  fireEvent.click(screen.getByRole('button', { name: 'login.submit' }));
}

describe('LoginPage flows', () => {
  it('submits credentials through the auth store and remembers the choice', async () => {
    render(<LoginPage />);
    submitCredentials();
    await waitFor(() => {
      expect(mocks.login).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'user@example.com', password: 'password123' }),
      );
    });
    expect(localStorage.getItem('catalyst-remember-me')).toBe('false');
  });

  it('shows the TOTP step when the API requires two-factor and completes verification', async () => {
    mocks.login.mockRejectedValue({ response: { data: { code: 'TWO_FACTOR_REQUIRED' } } });
    render(<LoginPage />);
    submitCredentials();

    await screen.findByRole('button', { name: 'twoFactor.verify' });
    fireEvent.change(screen.getByPlaceholderText('123456'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'twoFactor.verify' }));

    await waitFor(() => {
      expect(mocks.verifyTwoFactor).toHaveBeenCalledWith({ code: '123456', trustDevice: false });
    });
  });

  it('rejects an empty TOTP code without calling the API', async () => {
    mocks.login.mockRejectedValue({ response: { data: { code: 'TWO_FACTOR_REQUIRED' } } });
    render(<LoginPage />);
    submitCredentials();

    await screen.findByRole('button', { name: 'twoFactor.verify' });
    fireEvent.click(screen.getByRole('button', { name: 'twoFactor.verify' }));
    await waitFor(() => {
      expect(screen.getByText('twoFactor.codeRequired')).toBeInTheDocument();
    });
    expect(mocks.verifyTwoFactor).not.toHaveBeenCalled();
  });
});
