import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  forgotPassword: vi.fn(),
  notifyError: vi.fn(),
  notifySuccess: vi.fn(),
  reportSystemError: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('react-router-dom', () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
}));
vi.mock('../../services/api/auth', () => ({
  authApi: { forgotPassword: mocks.forgotPassword },
}));
vi.mock('../../utils/notify', () => ({
  notifyError: mocks.notifyError,
  notifySuccess: mocks.notifySuccess,
}));
vi.mock('../../services/api/systemErrors', () => ({
  reportSystemError: mocks.reportSystemError,
}));
vi.mock('../../hooks/usePanelBranding', () => ({
  usePanelBranding: () => ({ panelName: 'Catalyst', logoUrl: '/logo.png' }),
}));
vi.mock('../../components/shared/BrandFooter', () => ({ BrandFooter: () => null }));
vi.mock('../../components/shared/LanguageSwitcher', () => ({ default: () => null }));
vi.mock('../../demo/isDemo', () => ({ showsDemoChrome: false }));

import ForgotPasswordPage from '../auth/ForgotPasswordPage';

beforeEach(() => {
  mocks.forgotPassword.mockReset();
  mocks.forgotPassword.mockResolvedValue({ success: true });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ForgotPasswordPage', () => {
  it('requires an email before calling the API', async () => {
    render(<ForgotPasswordPage />);
    fireEvent.click(screen.getByRole('button', { name: 'forgotPassword.submit' }));
    expect(mocks.notifyError).toHaveBeenCalledWith('forgotPassword.emailRequired');
    expect(mocks.forgotPassword).not.toHaveBeenCalled();
  });

  it('requests a reset link and shows the confirmation state', async () => {
    render(<ForgotPasswordPage />);
    fireEvent.change(screen.getByLabelText('fields.emailAddress'), {
      target: { value: 'user@example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'forgotPassword.submit' }));

    await waitFor(() => {
      expect(mocks.forgotPassword).toHaveBeenCalledWith('user@example.com');
      expect(mocks.notifySuccess).toHaveBeenCalledWith('forgotPassword.sentToast');
      expect(screen.getByText('forgotPassword.success')).toBeInTheDocument();
    });
  });
});
