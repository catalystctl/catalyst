import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key}|${JSON.stringify(options)}` : key,
  }),
}));

vi.mock('@/hooks/useNodes', () => ({
  useNodes: () => ({ data: [] }),
}));

vi.mock('@/services/api/rbac', () => ({
  rbacApi: { getCatalog: vi.fn() },
}));

vi.mock('@/services/api/servers', () => ({
  serversApi: { list: vi.fn() },
}));

import { RbacRoleDialog } from '../RbacRoleDialog';
import type { Role } from '@/types/admin';

function renderDialog(role?: Role | null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RbacRoleDialog
        open
        onOpenChange={vi.fn()}
        role={role}
        onSubmit={vi.fn()}
      />
    </QueryClientProvider>,
  );
}

afterEach(cleanup);

describe('RbacRoleDialog', () => {
  it('shows the pre-selection hint when the role is neither administrator-level nor protected', () => {
    renderDialog(null);

    expect(screen.getByText('rbac.dialog.protectedPreSelectionHint')).toBeInTheDocument();
    expect(screen.queryByTestId('rbac-protected-warning')).not.toBeInTheDocument();
  });

  it('shows only the protected warning for an administrator-level role, not the pre-selection hint', () => {
    renderDialog({
      id: 'role-1',
      name: 'Admin role',
      permissions: [],
      grants: [],
      administratorLevel: true,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });

    expect(screen.getByTestId('rbac-protected-warning')).toBeInTheDocument();
    expect(screen.queryByText('rbac.dialog.protectedPreSelectionHint')).not.toBeInTheDocument();
  });

  it('shows only the protected warning when grants carry protected permissions, not the pre-selection hint', () => {
    renderDialog({
      id: 'role-2',
      name: 'Protected role',
      permissions: ['user.set_roles'],
      grants: [
        {
          scope: 'panel',
          nodeId: null,
          serverId: null,
          permissions: ['user.set_roles'],
          expiresAt: null,
        },
      ],
      administratorLevel: false,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });

    expect(screen.getByTestId('rbac-protected-warning')).toBeInTheDocument();
    expect(screen.queryByText('rbac.dialog.protectedPreSelectionHint')).not.toBeInTheDocument();
  });

  it('states the node/server independence idea exactly once inside the grant editor', () => {
    renderDialog(null);

    // The Nodes section note is present.
    expect(screen.getByText('rbac.nodes.independenceNote')).toBeInTheDocument();
    // The removed duplicates are absent.
    expect(screen.queryByText('rbac.servers.additiveNote')).not.toBeInTheDocument();
    expect(screen.queryByText('rbac.summary.nodeManagementNote')).not.toBeInTheDocument();
  });
});
