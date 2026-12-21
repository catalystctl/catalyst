import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

type ManagerProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canRead: boolean;
  canCreate: boolean;
  canUpdate: boolean;
  canDelete: boolean;
};

const h = vi.hoisted(() => ({
  grants: [] as string[],
  check: vi.fn(),
  manager: vi.fn(),
  list: vi.fn(),
}));

vi.mock('../../../hooks/useEffectiveAccess', () => ({
  useEffectiveAccess: () => ({ check: h.check }),
}));

vi.mock('../../../hooks/useAdmin', () => ({
  useAdminNodes: () => ({
    data: { nodes: [] },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
}));

vi.mock('../../../hooks/useUpdateCheck', () => ({
  useUpdateCheck: () => ({ data: undefined }),
}));

vi.mock('../../../services/api/locations', () => ({
  locationsApi: { list: h.list },
}));

vi.mock('../../../services/api/nodes', () => ({
  nodesApi: { remove: vi.fn() },
}));

vi.mock('../../../components/nodes/LocationsManagerModal', () => ({
  default: (props: ManagerProps) => {
    h.manager(props);
    return props.open ? <div data-testid="locations-manager" /> : null;
  },
}));

vi.mock('../../../components/nodes/NodeCreateModal', () => ({
  default: () => null,
  NodeCreateButton: () => null,
}));

vi.mock('../../../components/shared/ConfirmDialog', () => ({
  default: () => null,
}));

vi.mock('../../../components/shared/LastUpdated', () => ({
  default: () => null,
}));

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: () => ({
    getVirtualItems: () => [],
    getTotalSize: () => 0,
    measureElement: vi.fn(),
  }),
}));

import AdminNodesPage from '../NodesPage';

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <AdminNodesPage />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe('AdminNodesPage location capabilities', () => {
  beforeEach(() => {
    h.grants = ['node.read'];
    h.check.mockReset().mockImplementation((required: readonly string[]) =>
      required.some((permission) => h.grants.includes(permission)),
    );
    h.manager.mockClear();
    h.list.mockReset().mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('opens the manager for location.read without granting mutation capabilities', () => {
    h.grants = ['node.read', 'location.read'];
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: 'Locations' }));

    expect(screen.getByTestId('locations-manager')).toBeInTheDocument();
    expect(h.manager.mock.lastCall?.[0]).toMatchObject({
      open: true,
      canRead: true,
      canCreate: false,
      canUpdate: false,
      canDelete: false,
    });
  });

  it.each([
    ['location.create', { canCreate: true, canUpdate: false, canDelete: false }],
    ['location.update', { canCreate: false, canUpdate: true, canDelete: false }],
    ['location.delete', { canCreate: false, canUpdate: false, canDelete: true }],
  ])('passes %s independently to the manager', (grant, expected) => {
    h.grants = ['node.read', 'location.read', grant];
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: 'Locations' }));

    expect(h.manager.mock.lastCall?.[0]).toMatchObject({
      open: true,
      canRead: true,
      ...expected,
    });
  });

  it('opens a create-only manager without granting list read access', () => {
    h.grants = ['node.read', 'location.create'];
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: 'Locations' }));

    expect(h.manager.mock.lastCall?.[0]).toMatchObject({
      open: true,
      canRead: false,
      canCreate: true,
      canUpdate: false,
      canDelete: false,
    });
  });

  it('does not open the manager without any location capability', () => {
    renderPage();

    expect(screen.queryByRole('button', { name: 'Locations' })).not.toBeInTheDocument();
    fireEvent(window, new CustomEvent('catalyst:open-locations-modal'));
    expect(h.manager.mock.lastCall?.[0]).toMatchObject({ open: false, canRead: false });
  });
});
