/**
 * F36 — SecurityPage info icons are real keyboard-focusable tooltip triggers
 * (single app-root TooltipProvider, Radix aria-describedby) instead of a
 * per-tooltip provider around a tabIndex span.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '../../../components/ui/tooltip';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('../../../hooks/useAdmin', () => ({
  useSecuritySettings: () => ({ data: undefined, isLoading: false }),
  useSmtpSettings: () => ({ data: undefined }),
  useMcpSettings: () => ({ data: undefined }),
  useAuthLockouts: () => ({ data: undefined, isLoading: false }),
}));
vi.mock('../../../components/shared/LastUpdated', () => ({ default: () => null }));
vi.mock('../../../components/servers/tabs/TabHeader', () => ({
  default: ({ title }: { title: string }) => <h1>{title}</h1>,
}));
vi.mock('../../../services/api/admin', () => ({
  adminApi: {
    updateSecuritySettings: vi.fn(),
    updateMcpSettings: vi.fn(),
    clearAuthLockout: vi.fn(),
  },
}));
vi.mock('../../../utils/notify', () => ({ notifyError: vi.fn(), notifySuccess: vi.fn() }));
vi.mock('../../../components/shared/ConfirmDialog', () => ({ default: () => null }));

import SecurityPage from '../SecurityPage';

afterEach(cleanup);

function renderPage() {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider delayDuration={0}>
        <SecurityPage />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe('SecurityPage tooltip accessibility (F36)', () => {
  it('renders info hints as focusable buttons that open a Radix tooltip with aria-describedby', async () => {
    renderPage();

    const trigger = screen.getByRole('button', { name: 'security.authRequestsTooltip' });
    expect(trigger.tagName).toBe('BUTTON');
    expect(trigger).toHaveAttribute('type', 'button');

    fireEvent.focus(trigger);
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip).toHaveTextContent('security.authRequestsTooltip');
    expect(trigger.getAttribute('aria-describedby')).toContain(tooltip.id);
  });
});
