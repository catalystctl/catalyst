/**
 * F23 — OidcProviderSection was pulled out of ThemeSettingsPage into its own
 * module. Pins that it hydrates from the OIDC query and saves through the
 * dedicated config endpoint (never invalidating the theme settings query, F20).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';

const h = vi.hoisted(() => ({
  getOidcConfig: vi.fn(),
  updateOidcConfig: vi.fn(),
  invalidate: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key), i18n: { language: 'en' } }),
}));
const OIDC_DATA = {
  paymenter: { clientId: 'pay-client', clientSecret: 'pay-secret', discoveryUrl: 'https://pay.example.com', source: 'database' },
};
vi.mock('../../../hooks/useAdmin', () => ({
  useOidcConfig: () => ({
    data: OIDC_DATA,
    isLoading: false,
  }),
}));
vi.mock('../../../services/api/admin', () => ({
  adminApi: { updateOidcConfig: (...args: unknown[]) => h.updateOidcConfig(...args) },
}));
vi.mock('@/lib/queryClient', () => ({
  queryClient: { invalidateQueries: (...args: unknown[]) => h.invalidate(...args) },
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../utils/notify', () => ({ notifyError: vi.fn() }));

import OidcProviderSection from './OidcProviderSection';

const renderSection = () =>
  render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(OidcProviderSection)));

beforeEach(() => {
  h.updateOidcConfig.mockReset().mockResolvedValue({});
  h.invalidate.mockReset();
});

afterEach(cleanup);

describe('OidcProviderSection (extracted from ThemeSettingsPage)', () => {
  it('hydrates from the OIDC query and saves only the OIDC config', async () => {
    renderSection();

    expect(screen.getByDisplayValue('pay-client')).toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue('pay-client'), { target: { value: 'new-client' } });
    fireEvent.click(screen.getByRole('button', { name: /theme\.saveOAuthConfig/ }));

    await waitFor(() => expect(h.updateOidcConfig).toHaveBeenCalledTimes(1));
    expect(h.updateOidcConfig.mock.calls[0][0].paymenter.clientId).toBe('new-client');
    // Theme settings are a separate resource and must not be invalidated (F20).
    const keys = h.invalidate.mock.calls.map((call) => JSON.stringify(call[0]));
    expect(keys.some((key) => key.includes('admin-theme-settings'))).toBe(false);
  });
});
