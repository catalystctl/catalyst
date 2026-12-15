/**
 * ProfilePage — regenerating 2FA recovery codes (GitHub #429).
 *
 * On an already-enrolled account the "New Codes" action replaced the stored
 * codes and only raised a toast. The returned list was kept in state that
 * solely the enrollment dialog rendered, so the user never saw (and could
 * not save) the new set. The dialog must open on a recovery-code view.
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
  twoFactorEnabled: true,
  hasPassword: true,
  firstName: 'Toil',
  lastName: 'Operator',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const NEW_CODES = ['NEW-0001', 'NEW-0002', 'NEW-0003', 'NEW-0004'];

const generateBackupCodes = vi.fn();
const writeText = vi.fn();
const notifySuccess = vi.fn();
const notifyError = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  Trans: ({ children }: { children?: unknown }) => children,
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: [], isLoading: false, refetch: vi.fn() }),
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
    enableTwoFactor: vi.fn(),
    verifyTwoFactorSetup: vi.fn(),
    generateBackupCodes: (payload: unknown) => generateBackupCodes(payload),
  },
}));
vi.mock('../../components/profile/AppearanceSettings', () => ({ default: () => null }));
vi.mock('../../plugins/PluginSlot', () => ({ PluginSlot: () => null }));

import ProfilePage from '../ProfilePage';

beforeEach(() => {
  generateBackupCodes.mockReset();
  writeText.mockReset();
  notifySuccess.mockReset();
  notifyError.mockReset();
  writeText.mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  });
});

afterEach(cleanup);

const renderPage = () =>
  render(
    <MemoryRouter>
      <ProfilePage />
    </MemoryRouter>,
  );

/** Re-authenticate and request a new code set. */
async function regenerateCodes() {
  renderPage();
  fireEvent.change(await screen.findByPlaceholderText('twoFactor.confirmPlaceholder'), {
    target: { value: 'correct horse battery staple' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'twoFactor.newCodes' }));
  await waitFor(() =>
    expect(generateBackupCodes).toHaveBeenCalledWith({ password: 'correct horse battery staple' }),
  );
}

describe('ProfilePage — regenerated recovery codes are shown (#429)', () => {
  it('opens a recovery-code view with the new codes instead of only a toast', async () => {
    generateBackupCodes.mockResolvedValue({ backupCodes: NEW_CODES });
    await regenerateCodes();

    expect(await screen.findByText('twoFactor.recoveryCodesTitle')).toBeInTheDocument();
    expect(notifySuccess).toHaveBeenCalledWith('toasts.codesGenerated');
    // Every returned code is on screen, and the setup steps are not.
    for (const code of NEW_CODES) expect(screen.getByText(code)).toBeInTheDocument();
    expect(screen.queryByLabelText('twoFactor.codeLabel')).toBeNull();
    expect(screen.getByRole('button', { name: 'done' })).toBeInTheDocument();
  });

  it('copies the whole set and lets the user dismiss only afterwards', async () => {
    generateBackupCodes.mockResolvedValue({ data: { backupCodes: NEW_CODES } });
    await regenerateCodes();

    fireEvent.click(await screen.findByRole('button', { name: 'twoFactor.copyAll' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(NEW_CODES.join('\n')));
    expect(await screen.findByRole('button', { name: 'common:actions.copied' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'done' }));
    await waitFor(() => expect(screen.queryByText(NEW_CODES[0])).toBeNull());
  });

  it('keeps the page usable when the request fails', async () => {
    generateBackupCodes.mockRejectedValue(new Error('Invalid password'));
    await regenerateCodes();

    await waitFor(() => expect(notifyError).toHaveBeenCalled());
    expect(notifySuccess).not.toHaveBeenCalledWith('toasts.codesGenerated');
    expect(screen.queryByText('twoFactor.recoveryCodesTitle')).toBeNull();
    // The password field is offered again so the user can retry.
    expect(screen.getByPlaceholderText('twoFactor.confirmPlaceholder')).toBeInTheDocument();
  });
});
