import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && 'template' in options ? `${key}:${String(options.template)}` : key,
  }),
}));

import ServerOverviewTab from './ServerOverviewTab';

describe('ServerOverviewTab (#450)', () => {
  it('renders the template guide as Markdown', () => {
    const { container } = render(
      <ServerOverviewTab
        templateName="Valheim"
        overview={'## How players join\n\nTurn on the **public listing**.'}
      />,
    );
    expect(screen.getByText('overview.title')).toBeInTheDocument();
    expect(screen.getByText('overview.description:Valheim')).toBeInTheDocument();
    // The guide's own headings are rendered below the tab header.
    const heading = container.querySelector('.template-overview h2');
    expect(heading?.textContent).toBe('How players join');
    expect(container.querySelector('strong')?.textContent).toBe('public listing');
  });

  it('renders nothing when the guide is empty, so the tab has no content to show', () => {
    const { container } = render(<ServerOverviewTab overview={'   \n'} />);
    expect(container).toBeEmptyDOMElement();
    const { container: missing } = render(<ServerOverviewTab overview={null} />);
    expect(missing).toBeEmptyDOMElement();
  });

  it('never renders script tags or event handlers from a guide', () => {
    const { container } = render(
      <ServerOverviewTab overview={'<script>alert(1)</script>\n\n<img src=x onerror="alert(1)">\n\n[click](javascript:alert(1))'} />,
    );
    expect(container.querySelector('script')).toBeNull();
    // The markup itself carries no handler; the source text stays readable.
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('[onerror]')).toBeNull();
    expect(container.innerHTML).not.toMatch(/href="javascript:/i);
  });
});
