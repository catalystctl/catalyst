/**
 * F36 — shared tab loading/error states announce themselves to assistive tech.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import TabErrorState from './TabErrorState';
import TabLoadingState from './TabLoadingState';

describe('tab state ARIA roles (F36)', () => {
  it('renders errors as an alert with a retry action', () => {
    const onRetry = vi.fn();
    render(<TabErrorState message="Load failed" onRetry={onRetry} />);
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Load failed');
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('renders loading skeletons as a busy status region', () => {
    render(<TabLoadingState rows={2} />);
    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-busy', 'true');
    expect(status).toHaveAttribute('aria-label', 'common:actions.loading');
  });
});
