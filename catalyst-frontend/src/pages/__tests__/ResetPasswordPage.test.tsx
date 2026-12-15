import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  validateResetToken: vi.fn(),
  resetPassword: vi.fn(),
  notifyError: vi.fn(),
  notifySuccess: vi.fn(),
  searchParams: new URLSearchParams('token=valid-token'),
  queryState: { data: true as boolean | undefined, isLoading: false, isSuccess: true, isError: false },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('react-router', () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
  useSearchParams: () => [mocks.searchParams],
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: { queryFn: () => Promise<unknown>; enabled?: boolean }) => {
    if (options.enabled) void options.queryFn();
    return mocks.queryState;
  },
}));
vi.mock('../../services/api/auth', () => ({
  authApi: {
    validateResetToken: mocks.validateResetToken,
    resetPassword: mocks.resetPassword,
  },
}));
vi.mock('../../utils/notify', () => ({
  notifyError: mocks.notifyError,
  notifySuccess: mocks.notifySuccess,
}));
vi.mock('../../components/shared/PasswordStrengthMeter', () => ({
  PasswordStrengthMeter: () => null,
}));
vi.mock('../../hooks/usePanelBranding', () => ({
  usePanelBranding: () => ({ panelName: 'Catalyst', logoUrl: '/logo.png' }),
}));
vi.mock('../../services/api/systemErrors', () => ({
  reportSystemError: vi.fn(),
}));
vi.mock('../../components/shared/BrandFooter', () => ({ BrandFooter: () => null }));
vi.mock('../../components/shared/LanguageSwitcher', () => ({ default: () => null }));
vi.mock('../../demo/isDemo', () => ({ showsDemoChrome: false }));

import ResetPasswordPage from '../auth/ResetPasswordPage';

beforeEach(() => {
  mocks.searchParams = new URLSearchParams('token=valid-token');
  mocks.queryState = { data: true, isLoading: false, isSuccess: true, isError: false };
  mocks.resetPassword.mockReset();
  mocks.resetPassword.mockResolvedValue({ success: true });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ResetPasswordPage', () => {
  it('shows the invalid-link state when the token fails validation', async () => {
    mocks.queryState = { data: undefined, isLoading: false, isSuccess: false, isError: true };
    render(<ResetPasswordPage />);
    expect(screen.getByText('resetPassword.invalidTitle')).toBeInTheDocument();
  });

  it('rejects mismatched passwords and resets when they match', async () => {
    render(<ResetPasswordPage />);
    const password = screen.getByLabelText('resetPassword.newPassword');
    const confirm = screen.getByLabelText('resetPassword.confirmPassword');

    fireEvent.change(password, { target: { value: 'NewPassword1!' } });
    fireEvent.change(confirm, { target: { value: 'NewPassword2!' } });
    expect(screen.getByText('resetPassword.passwordMismatch')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'resetPassword.submit' })).toBeDisabled();

    fireEvent.change(confirm, { target: { value: 'NewPassword1!' } });
    fireEvent.click(screen.getByRole('button', { name: 'resetPassword.submit' }));

    await waitFor(() => {
      expect(mocks.resetPassword).toHaveBeenCalledWith('valid-token', 'NewPassword1!');
      expect(mocks.notifySuccess).toHaveBeenCalledWith('resetPassword.successToast');
      expect(screen.getByText('resetPassword.success')).toBeInTheDocument();
    });
  });

  it('requires a token before rendering the form', () => {
    mocks.searchParams = new URLSearchParams('');
    mocks.queryState = { data: undefined, isLoading: false, isSuccess: false, isError: false };
    render(<ResetPasswordPage />);
    expect(screen.getByText('resetPassword.invalidTitle')).toBeInTheDocument();
  });
});
