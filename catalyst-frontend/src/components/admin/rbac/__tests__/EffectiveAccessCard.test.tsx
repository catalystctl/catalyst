import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';

import { EffectiveAccessCard } from '../EffectiveAccessCard';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key}|${JSON.stringify(options)}` : key,
  }),
}));

afterEach(cleanup);

describe('EffectiveAccessCard', () => {
  it('renders allowed rows with their sources and hides not-allowed rows behind a toggle', () => {
    render(
      <EffectiveAccessCard
        panelRows={[
          {
            id: 'panel-users',
            label: 'Users & roles',
            level: 'View',
            allowed: true,
            sources: ['Role Mods', { roleName: 'Support' }],
          },
        ]}
        node={[
          {
            label: 'Alpha',
            allowed: false,
            sources: [],
          },
        ]}
        serverRows={[
          {
            label: 'Survival',
            level: 'Operator',
            allowed: true,
            sources: [{ kind: 'owner' }, 'Shared by alice'],
          },
        ]}
      />,
    );

    expect(screen.getByTestId('effective-panel-section')).toBeInTheDocument();
    expect(screen.getByTestId('effective-node-section')).toBeInTheDocument();
    expect(screen.getByTestId('effective-server-section')).toBeInTheDocument();
    expect(screen.getByText('Role Mods')).toBeInTheDocument();
    expect(screen.getByText(/rbac\.effective\.roleSource/).textContent).toContain('Support');
    expect(screen.getByText('Shared by alice')).toBeInTheDocument();
    expect(screen.getByText(/rbac\.effective\.sources\.owner/)).toBeInTheDocument();
    expect(screen.getAllByText('rbac.effective.allowed')).toHaveLength(2);

    // The not-allowed node row is collapsed by default: the section shows the
    // empty message and a disclosure toggle instead of the row itself.
    expect(screen.queryByText('rbac.effective.notAllowed')).not.toBeInTheDocument();
    expect(screen.queryByText('rbac.effective.noSources')).not.toBeInTheDocument();
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument();
    expect(screen.getByText('rbac.effective.noNodeAccess')).toBeInTheDocument();

    const toggle = screen.getByTestId('effective-node-denied-toggle');
    expect(toggle.textContent).toContain('rbac.effective.showDenied');
    expect(toggle.textContent).toContain('"count":1');

    // Read-only card: the disclosure toggle is the only button, no checkboxes.
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.getByText('rbac.effective.readOnlyNote')).toBeInTheDocument();

    // Expanding reveals the not-allowed row without any sources block.
    fireEvent.click(toggle);
    expect(screen.getByText('Alpha')).toBeInTheDocument();
    expect(screen.getByText('rbac.effective.notAllowed')).toBeInTheDocument();
    expect(screen.queryByText('rbac.effective.noSources')).not.toBeInTheDocument();
    const deniedRow = screen.getByTestId('effective-node-denied-row-0');
    expect(within(deniedRow).queryByText('rbac.effective.sourcesLabel')).not.toBeInTheDocument();
    expect(toggle.textContent).toContain('rbac.effective.hideDenied');

    fireEvent.click(toggle);
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument();
  });

  it('accepts nested rows and shows a per-section message when nothing is allowed', () => {
    render(
      <EffectiveAccessCard
        rows={{
          panel: { label: 'Panel read', allowed: true, sources: 'Direct access' },
          nodes: [],
          servers: [],
        }}
      />,
    );

    expect(screen.getByText('Direct access')).toBeInTheDocument();
    expect(screen.getByText('rbac.effective.allowed')).toBeInTheDocument();
    expect(screen.getByText('rbac.effective.noNodeAccess')).toBeInTheDocument();
    expect(screen.getByText('rbac.effective.noServerAccess')).toBeInTheDocument();
    // Sections without any rows have no disclosure toggle either.
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('shows only allowed rows by default and reveals the denied ones on demand', () => {
    render(
      <EffectiveAccessCard
        panelRows={[
          { id: 'p1', label: 'View users', allowed: true, sources: ['Role Mods'] },
          { id: 'p2', label: 'Edit users', allowed: true, sources: [{ kind: 'direct' }] },
          { id: 'p3', label: 'Delete users', allowed: false, sources: ['Should not render'] },
          { id: 'p4', label: 'Ban users', allowed: false },
          { id: 'p5', label: 'Assign roles', allowed: false },
        ]}
      />,
    );

    expect(screen.getAllByText('rbac.effective.allowed')).toHaveLength(2);
    expect(screen.queryByText('rbac.effective.notAllowed')).not.toBeInTheDocument();
    expect(screen.queryByText('Delete users')).not.toBeInTheDocument();

    const toggle = screen.getByTestId('effective-panel-denied-toggle');
    expect(toggle.textContent).toContain('"count":3');
    fireEvent.click(toggle);

    expect(screen.getAllByText('rbac.effective.notAllowed')).toHaveLength(3);
    expect(screen.getByText('Delete users')).toBeInTheDocument();
    // Denied rows never render a sources block, even when sources exist.
    expect(screen.queryByText('Should not render')).not.toBeInTheDocument();
    const deniedRow = screen.getByTestId('effective-panel-denied-row-0');
    expect(within(deniedRow).queryByText('rbac.effective.sourcesLabel')).not.toBeInTheDocument();
    // Allowed rows keep their sources.
    expect(screen.getByText('Role Mods')).toBeInTheDocument();
    expect(screen.getAllByText('rbac.effective.sourcesLabel')).toHaveLength(2);
  });

  it('shows a loading message instead of "No panel access" while data is loading', () => {
    render(<EffectiveAccessCard loading />);

    expect(screen.getByTestId('effective-access-loading')).toBeInTheDocument();
    expect(screen.getByText('rbac.effective.loading')).toBeInTheDocument();
    // Must not claim "No panel access" while the query is still in flight.
    expect(screen.queryByText('rbac.effective.noPanelAccess')).not.toBeInTheDocument();
    expect(screen.queryByText('rbac.effective.noNodeAccess')).not.toBeInTheDocument();
    expect(screen.queryByText('rbac.effective.noServerAccess')).not.toBeInTheDocument();
    expect(screen.queryByTestId('effective-panel-section')).not.toBeInTheDocument();
  });

  it('shows an unavailable message instead of "No panel access" when the query failed', () => {
    render(<EffectiveAccessCard unavailable />);

    expect(screen.getByTestId('effective-access-unavailable')).toBeInTheDocument();
    expect(screen.getByText('rbac.effective.unavailable')).toBeInTheDocument();
    expect(screen.queryByText('rbac.effective.noPanelAccess')).not.toBeInTheDocument();
    expect(screen.queryByText('rbac.effective.noNodeAccess')).not.toBeInTheDocument();
    expect(screen.queryByText('rbac.effective.noServerAccess')).not.toBeInTheDocument();
    expect(screen.queryByTestId('effective-panel-section')).not.toBeInTheDocument();
  });

  it('sets aria-expanded and aria-controls on the denied-rows toggle', () => {
    render(
      <EffectiveAccessCard
        panelRows={[
          { id: 'p1', label: 'View users', allowed: true, sources: [] },
          { id: 'p2', label: 'Delete users', allowed: false },
        ]}
      />,
    );

    const toggle = screen.getByTestId('effective-panel-denied-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    const controlsId = toggle.getAttribute('aria-controls');
    expect(controlsId).toBeTruthy();

    // The controlled region does not exist while collapsed.
    expect(document.getElementById(controlsId!)).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    // After expanding, the controlled region exists with the matching id.
    const region = document.getElementById(controlsId!);
    expect(region).not.toBeNull();
    expect(region!.textContent).toContain('Delete users');
  });
});
