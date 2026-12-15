/**
 * ProfilePage — 2FA dialog dismissal while the first code is verified (#430).
 *
 * #398 added server-confirmed enrollment: the dialog shows the recovery codes
 * only after `verifyTwoFactorSetup` succeeds. Cancel was disabled while that
 * request was in flight, but the dialog's close control (and Esc / overlay)
 * still cleared the staged setup, so a verification that then succeeded
 * enrolled the account with the initial recovery codes never shown.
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

// Unlike the enrollment suite, `isPending` must follow the real request
// here: the regression only shows while the verification promise is open.
vi.mock('@tanstack/react-query', async () => {
  const { useState } = await import('react');
  return {
    useQuery: () => ({ data: [], isLoading: false, refetch: vi.fn() }),
    useMutation: ({ mutationFn, onSuccess, onError, onSettled }: any) => {
      const [isPending, setIsPending] = useState(false);
      return {
        isPending,
        mutate: (...args: unknown[]) => {
          setIsPending(true);
          Promise.resolve()
            .then(() => mutationFn(...args))
            .then(async (res) => { await onSuccess?.(res); await onSettled?.(); })
            .catch(async (err) => { await onError?.(err); await onSettled?.(); })
            .finally(() => setIsPending(false));
        },
      };
    },
    useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  };
});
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

/** Render the page, stage enrollment and submit a code against a deferred verification. */
async function submitCodeWhileVerifying() {
  render(
    <MemoryRouter>
      <ProfilePage />
    </MemoryRouter>,
  );
  fireEvent.change(await screen.findByPlaceholderText('twoFactor.confirmPlaceholder'), {
    target: { value: 'correct horse battery staple' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'twoFactor.enable' }));
  fireEvent.change(await screen.findByLabelText('twoFactor.codeLabel'), { target: { value: '123456' } });

  let resolveVerification!: (value: unknown) => void;
  verifyTwoFactorSetup.mockImplementation(
    () => new Promise<unknown>((resolve) => { resolveVerification = resolve; }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'twoFactor.verifyEnable' }));
  await waitFor(() => expect(verifyTwoFactorSetup).toHaveBeenCalledWith({ code: '123456' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'common:actions.cancel' })).toBeDisabled());
  return () => resolveVerification({ token: 'session' });
}

describe('ProfilePage — dismissal paths agree while the 2FA code is verified (#430)', () => {
  it('keeps the dialog open through every dismissal path until verification settles', async () => {
    const finishVerification = await submitCodeWhileVerifying();

    // The top-right close control: still rendered, still clickable.
    fireEvent.click(screen.getByRole('button', { name: 'actions.close' }));
    expect(screen.getByLabelText('twoFactor.codeLabel')).toBeInTheDocument();

    fireEvent.keyDown(document.body, { key: 'Escape', code: 'Escape' });
    expect(screen.getByLabelText('twoFactor.codeLabel')).toBeInTheDocument();

    // Verification succeeds: the account is enrolled and the recovery codes
    // staged at setup are still there to save.
    finishVerification();
    await waitFor(() => expect(notifySuccess).toHaveBeenCalledWith('toasts.twoFactorEnabled'));
    expect(await screen.findByText(BACKUP_CODES[0])).toBeInTheDocument();
    expect(screen.getByText(BACKUP_CODES[1])).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'done' })).toBeInTheDocument();
  });

  it('lets the dialog close again once verification has settled', async () => {
    const finishVerification = await submitCodeWhileVerifying();
    finishVerification();
    await waitFor(() => expect(screen.getByRole('button', { name: 'done' })).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'done' }));
    await waitFor(() => expect(screen.queryByText(BACKUP_CODES[0])).toBeNull());
  });
});
