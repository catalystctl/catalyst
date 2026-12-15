/**
 * ProfilePage — two-factor enrollment (GitHub #398).
 *
 * The page used to report "2FA enabled" as soon as `enableTwoFactor` returned
 * the QR material, and the only completion action was Done. better-auth does
 * not activate TOTP until `/two-factor/verify-totp` verifies a code from the
 * authenticator, so accounts stayed unenrolled and sign-ins never prompted.
 *
 * These tests pin the staged flow: the dialog stays on setup until a code is
 * submitted, success + recovery codes only appear after the server confirms
 * enrollment, and a rejected code or a cancel leaves the account unenrolled.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const profile = {
  id: 'user-1',
  username: 'toil',
  image: null,
  email: 'toil@example.com',
  emailVerified: true,
  twoFactorEnabled: false,
  hasPassword: true,
  firstName: 'Toil',
  lastName: 'Operator',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const BACKUP_CODES = ['AAAA-BBBB', 'CCCC-DDDD'];

const enableTwoFactor = vi.fn();
const verifyTwoFactorSetup = vi.fn();
const notifySuccess = vi.fn();
const notifyError = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  Trans: ({ children }: { children?: unknown }) => children,
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: ({ queryKey }: { queryKey?: unknown[] }) => ({
    data: queryKey?.[1] === 'passkeys' ? [] : [],
    isLoading: false,
    refetch: vi.fn(),
  }),
  // Each ProfilePage mutation is driven to its onSuccess/onError so the test
  // observes the same state transitions the browser gets.
  useMutation: ({ mutationFn, onSuccess, onError, onSettled }: any) => ({
    mutate: (...args: unknown[]) => {
      Promise.resolve()
        .then(() => mutationFn(...args))
        .then(async (res) => { await onSuccess?.(res); await onSettled?.(); })
        .catch(async (err) => { await onError?.(err); await onSettled?.(); });
    },
    isPending: false,
  }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock('@/lib/queryClient', () => ({ queryClient: { invalidateQueries: vi.fn() } }));
vi.mock('../../hooks/useProfile', () => ({
  useProfile: () => ({ data: profile, isLoading: false }),
  useProfileSsoAccounts: () => ({ data: [] }),
  useSessions: () => ({ data: [], isLoading: false }),
  useAuditLog: () => ({ data: { logs: [] } }),
  useProfileApiKeys: () => ({ data: [] }),
}));
vi.mock('../../stores/authStore', () => ({
  useAuthStore: Object.assign(
    (selector: (state: { user: { permissions: string[] } }) => unknown) =>
      selector({ user: { permissions: [] } }),
    { getState: () => ({ refresh: vi.fn(() => Promise.resolve()) }) },
  ),
}));
vi.mock('../../stores/themeStore', () => ({
  useThemeStore: (selector: (state: { themeSettings: unknown }) => unknown) =>
    selector({ themeSettings: { authProviders: {} } }),
}));
vi.mock('../../utils/notify', () => ({
  notifySuccess: (msg: string) => notifySuccess(msg),
  notifyError: (err: unknown) => notifyError(err),
}));
vi.mock('../../services/api/profile', () => ({
  profileApi: {
    listPasskeys: () => Promise.resolve([]),
    enableTwoFactor: (payload: unknown) => enableTwoFactor(payload),
    verifyTwoFactorSetup: (payload: unknown) => verifyTwoFactorSetup(payload),
    disableTwoFactor: vi.fn(),
    generateBackupCodes: vi.fn(),
    deletePasskey: vi.fn(),
    updatePasskey: vi.fn(),
    createPasskey: vi.fn(),
    removeAvatar: vi.fn(),
    uploadAvatar: vi.fn(),
    updateProfile: vi.fn(),
    changePassword: vi.fn(),
    setPassword: vi.fn(),
    revokeSession: vi.fn(),
    revokeAllSessions: vi.fn(),
    resendVerification: vi.fn(),
    unlinkSso: vi.fn(),
    linkSso: vi.fn(),
  },
}));
vi.mock('../../components/profile/AppearanceSettings', () => ({ default: () => null }));
vi.mock('../../plugins/PluginSlot', () => ({ PluginSlot: () => null }));

import ProfilePage from '../ProfilePage';

beforeEach(() => {
  enableTwoFactor.mockReset();
  verifyTwoFactorSetup.mockReset();
  notifySuccess.mockReset();
  notifyError.mockReset();
  enableTwoFactor.mockResolvedValue({
    method: 'totp',
    totpURI: 'otpauth://totp/Catalyst:toil@example.com?secret=JBSWY3DPEHPK3PXP&digits=6&period=30',
    backupCodes: BACKUP_CODES,
  });
});

afterEach(cleanup);

const renderPage = () =>
  render(
    <MemoryRouter>
      <ProfilePage />
    </MemoryRouter>,
  );

/** Fill the password field and click Enable, then wait for the setup dialog. */
async function startEnrollment() {
  renderPage();
  fireEvent.change(await screen.findByPlaceholderText('twoFactor.confirmPlaceholder'), {
    target: { value: 'correct horse battery staple' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'twoFactor.enable' }));
  await waitFor(() => expect(enableTwoFactor).toHaveBeenCalledWith({ password: 'correct horse battery staple' }));
  return await screen.findByLabelText('twoFactor.codeLabel');
}

describe('ProfilePage — 2FA enrollment stays pending until verified', () => {
  it('renders the otpauth QR locally instead of sending the secret to a third party', async () => {
    await startEnrollment();

    // The QR is generated in-browser from the otpauth URI. No image request is
    // made to the old external QR service (or any other remote host).
    const qr = await screen.findByRole('img', { name: 'twoFactor.qrAlt' });
    expect(qr.tagName.toLowerCase()).toBe('svg');
    expect(qr).toHaveAttribute('viewBox');
    expect(document.querySelector('img[src*="qrserver"]')).toBeNull();
    expect(document.querySelector('image[href*="qrserver"]')).toBeNull();
  });

  it('still renders a backend-provided qrCode image when one is supplied', async () => {
    enableTwoFactor.mockResolvedValue({
      method: 'totp',
      qrCode: 'data:image/png;base64,iVBORw0KGgo=',
      totpURI: 'otpauth://totp/Catalyst:toil@example.com?secret=JBSWY3DPEHPK3PXP&digits=6&period=30',
      backupCodes: BACKUP_CODES,
    });
    await startEnrollment();

    const qr = await screen.findByRole('img', { name: 'twoFactor.qrAlt' });
    expect(qr.tagName.toLowerCase()).toBe('img');
    expect(qr).toHaveAttribute('src', 'data:image/png;base64,iVBORw0KGgo=');
  });

  it('asks for an authenticator code and only reports success after verification', async () => {
    const codeInput = await startEnrollment();

    // Pending: no success toast, no recovery codes, no way to claim Done.
    expect(notifySuccess).not.toHaveBeenCalledWith('toasts.twoFactorEnabled');
    expect(screen.queryByText(BACKUP_CODES[0])).toBeNull();
    expect(screen.queryByRole('button', { name: 'done' })).toBeNull();
    expect(verifyTwoFactorSetup).not.toHaveBeenCalled();

    const verifyButton = screen.getByRole('button', { name: 'twoFactor.verifyEnable' });
    expect(verifyButton).toBeDisabled();

    fireEvent.change(codeInput, { target: { value: '123456' } });
    verifyTwoFactorSetup.mockResolvedValue({ token: 'session' });
    fireEvent.click(verifyButton);

    await waitFor(() => expect(verifyTwoFactorSetup).toHaveBeenCalledWith({ code: '123456' }));

    // Verified: success is reported and the recovery codes are revealed.
    await waitFor(() => expect(notifySuccess).toHaveBeenCalledWith('toasts.twoFactorEnabled'));
    expect(notifyError).not.toHaveBeenCalled();
    expect(await screen.findByText(BACKUP_CODES[0])).toBeInTheDocument();
    expect(screen.getByText(BACKUP_CODES[1])).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'done' })).toBeInTheDocument();
  });

  it('keeps the account unenrolled and shows an error when the code is rejected', async () => {
    const codeInput = await startEnrollment();
    fireEvent.change(codeInput, { target: { value: '000000' } });
    verifyTwoFactorSetup.mockRejectedValue(new Error('Failed to verify 2FA setup: INVALID_CODE'));

    fireEvent.click(screen.getByRole('button', { name: 'twoFactor.verifyEnable' }));

    await waitFor(() => expect(verifyTwoFactorSetup).toHaveBeenCalledWith({ code: '000000' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('twoFactor.invalidCode');
    // Still unenrolled: no success, no recovery codes, setup steps remain.
    expect(notifySuccess).not.toHaveBeenCalledWith('toasts.twoFactorEnabled');
    expect(screen.queryByText(BACKUP_CODES[0])).toBeNull();
    expect(screen.getByLabelText('twoFactor.codeLabel')).toBeInTheDocument();
  });

  it('cancelling closes setup without verifying or reporting success', async () => {
    const codeInput = await startEnrollment();
    fireEvent.change(codeInput, { target: { value: '123456' } });

    fireEvent.click(screen.getByRole('button', { name: 'common:actions.cancel' }));

    await waitFor(() => expect(screen.queryByLabelText('twoFactor.codeLabel')).toBeNull());
    expect(verifyTwoFactorSetup).not.toHaveBeenCalled();
    expect(notifySuccess).not.toHaveBeenCalledWith('toasts.twoFactorEnabled');
    expect(screen.getByRole('button', { name: 'twoFactor.enable' })).toBeInTheDocument();
  });
});
