import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  register: vi.fn(),
  navigate: vi.fn(),
  reportSystemError: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('react-router-dom', () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
  useNavigate: () => mocks.navigate,
}));
vi.mock('../../stores/authStore', () => ({
  useAuthStore: (selector: (state: unknown) => unknown) => selector({
    register: mocks.register,
    isLoading: false,
    error: null,
  }),
}));
vi.mock('../../services/api/systemErrors', () => ({
  reportSystemError: mocks.reportSystemError,
}));
vi.mock('../../components/shared/PasswordStrengthMeter', () => ({
  PasswordStrengthMeter: () => null,
}));
vi.mock('../../hooks/usePanelBranding', () => ({
  usePanelBranding: () => ({ panelName: 'Catalyst', logoUrl: '/logo.png' }),
}));
vi.mock('../../components/shared/BrandFooter', () => ({ BrandFooter: () => null }));
vi.mock('../../components/shared/LanguageSwitcher', () => ({ default: () => null }));
vi.mock('../../demo/isDemo', () => ({ showsDemoChrome: false }));

import RegisterPage from '../auth/RegisterPage';

beforeEach(() => {
  mocks.register.mockReset();
  mocks.register.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function fillValidForm() {
  fireEvent.change(screen.getByLabelText('fields.username'), { target: { value: 'newuser' } });
  fireEvent.change(screen.getByLabelText('fields.email'), { target: { value: 'new@example.com' } });
  fireEvent.change(screen.getByLabelText('fields.password'), { target: { value: 'StrongPass1!' } });
}

describe('RegisterPage', () => {
  it('submits valid credentials to the auth store', async () => {
    render(<RegisterPage />);
    fillValidForm();
    fireEvent.click(screen.getByRole('button', { name: 'register.submit' }));

    await waitFor(() => {
      expect(mocks.register).toHaveBeenCalledWith(
        expect.objectContaining({
          username: 'newuser',
          email: 'new@example.com',
          password: 'StrongPass1!',
        }),
      );
    });
  });

  it('blocks invalid passwords before calling the API', async () => {
    render(<RegisterPage />);
    fireEvent.change(screen.getByLabelText('fields.username'), { target: { value: 'newuser' } });
    fireEvent.change(screen.getByLabelText('fields.email'), { target: { value: 'new@example.com' } });
    fireEvent.change(screen.getByLabelText('fields.password'), { target: { value: 'weak' } });
    fireEvent.click(screen.getByRole('button', { name: 'register.submit' }));

    await waitFor(() => {
      expect(screen.getByText('VALIDATION_TOO_SMALL')).toBeInTheDocument();
    });
    expect(mocks.register).not.toHaveBeenCalled();
  });
});
