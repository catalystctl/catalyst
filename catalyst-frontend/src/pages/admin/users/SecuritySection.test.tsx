/**
 * F23 — SecuritySection was pulled out of UsersPage into its own module.
 * These tests pin the read-only security panel's contract so the extraction
 * cannot silently drop a section or a callback.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

import SecuritySection, { providerLabel } from './SecuritySection';
import type { AdminUser } from '../../../types/admin';

const user = {
  id: 'u1',
  email: 'ada@example.com',
  username: 'ada',
  twoFactorEnabled: false,
  twoFactor: [{ id: 'tfa1' }],
  lastSuccessfulLogin: '2026-01-01T00:00:00.000Z',
  lastSignInIp: '203.0.113.7',
  passkeys: [{ id: 'pk1', name: 'Laptop', createdAt: '2026-01-02T00:00:00.000Z' }],
  accounts: [
    { id: 'acc1', providerId: 'credential', accountId: 'cred-1' },
    { id: 'acc2', providerId: 'google', accountId: 'google-account-id' },
  ],
} as unknown as AdminUser;

afterEach(cleanup);

describe('SecuritySection (extracted from UsersPage)', () => {
  it('renders sign-in info, 2FA, passkeys and linked accounts with the unlink callback', () => {
    const onWipePasskeys = vi.fn();
    const onWipe2fa = vi.fn();
    const onEnforce2fa = vi.fn();
    const onUnlink = vi.fn();
    render(
      <SecuritySection
        user={user}
        loading={false}
        onWipePasskeys={onWipePasskeys}
        onWipe2fa={onWipe2fa}
        onEnforce2fa={onEnforce2fa}
        onUnlink={onUnlink}
      />,
    );

    expect(screen.getByText('users.lastIpLabel')).toBeInTheDocument();
    expect(screen.getByText('203.0.113.7')).toBeInTheDocument();
    expect(screen.getByText('users.twoFactorAuth')).toBeInTheDocument();
    expect(screen.getByText('users.passkeys')).toBeInTheDocument();
    expect(screen.getByText('Laptop')).toBeInTheDocument();
    expect(screen.getByText('Google')).toBeInTheDocument();

    // 2FA is set up but not enforced, so "enforce" must be offered.
    fireEvent.click(screen.getByRole('button', { name: /users\.enforce/ }));
    expect(onEnforce2fa).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByRole('button', { name: /users\.wipeAll/ }));
    expect(onWipePasskeys).toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /users\.unlink/ }));
    expect(onUnlink).toHaveBeenCalledWith('acc2', 'google');
  });

  it('labels provider ids, keeping brand names and translating the credential row', () => {
    const t = ((key: string) => key) as never;
    expect(providerLabel(t, 'credential')).toBe('users.providerCredential');
    expect(providerLabel(t, 'github')).toBe('GitHub');
    expect(providerLabel(t, 'unknown-provider')).toBe('unknown-provider');
  });
});
