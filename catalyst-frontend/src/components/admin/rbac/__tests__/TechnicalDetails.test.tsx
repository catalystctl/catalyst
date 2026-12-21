import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import { TechnicalDetails } from '../TechnicalDetails';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

afterEach(cleanup);

describe('TechnicalDetails', () => {
  it('keeps the raw payload collapsed until the toggle is clicked', () => {
    render(
      <TechnicalDetails
        detail={{ shareId: 'share-1', permissions: ['server.read'] }}
        testId="details"
      />,
    );

    const toggle = screen.getByTestId('details-toggle');
    expect(toggle.textContent).toContain('rbac.migrationReview.technicalDetails');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText(/share-1/)).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText(/"shareId": "share-1"/)).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText(/"shareId": "share-1"/)).not.toBeInTheDocument();
  });

  it('sets aria-controls pointing to the revealed region', () => {
    render(
      <TechnicalDetails detail={{ shareId: 'share-1' }} testId="details" />,
    );

    const toggle = screen.getByTestId('details-toggle');
    const controlsId = toggle.getAttribute('aria-controls');
    expect(controlsId).toBeTruthy();

    // Region is absent while collapsed.
    expect(document.getElementById(controlsId!)).toBeNull();

    fireEvent.click(toggle);
    const region = document.getElementById(controlsId!);
    expect(region).not.toBeNull();
    expect(region!.textContent).toContain('share-1');
  });

  it('renders nothing when there is no detail payload', () => {
    const { container } = render(<TechnicalDetails detail={null} />);
    expect(container).toBeEmptyDOMElement();
  });
});
