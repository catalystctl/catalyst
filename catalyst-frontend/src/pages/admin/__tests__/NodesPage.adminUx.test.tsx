import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';

const h = vi.hoisted(() => ({
  nodes: [] as Array<Record<string, unknown>>,
  isError: false,
  refetch: vi.fn(),
  remove: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  update: undefined as { latestVersion: string } | undefined,
  deleteNodeIds: new Set<string>(),
}));

vi.mock('../../../hooks/useAdmin', () => ({
  useAdminNodes: () => ({ data: h.isError ? undefined : { nodes: h.nodes }, isLoading: false, isError: h.isError, refetch: h.refetch }),
}));
vi.mock('../../../hooks/useUpdateCheck', () => ({ useUpdateCheck: () => ({ data: h.update }) }));
vi.mock('../../../hooks/useEffectiveAccess', async () => {
  const { useAuthStore } = await import('../../../stores/authStore');
  const { hasAnyPermission } = await import('../../../utils/permissions');
  return {
    useEffectiveAccess: () => {
      const permissions = useAuthStore((state) => state.user?.permissions) ?? [];
      return {
        check: (required: readonly string[], options?: { target?: { nodeId?: string } }) => {
          const nodeId = options?.target?.nodeId;
          if (
            nodeId &&
            required.includes('node.delete') &&
            hasAnyPermission(permissions, ['node.delete']) &&
            !hasAnyPermission(permissions, ['*', 'admin.write'])
          ) {
            return h.deleteNodeIds.has(nodeId) || permissions.includes(`node.delete:${nodeId}`);
          }
          return hasAnyPermission(permissions, required);
        },
      };
    },
  };
});
vi.mock('../../../services/api/locations', () => ({ locationsApi: { list: vi.fn().mockResolvedValue([]) } }));
vi.mock('../../../services/api/nodes', () => ({ nodesApi: { remove: h.remove } }));
vi.mock('../../../components/nodes/LocationsManagerModal', () => ({ default: () => null }));
vi.mock('../../../components/nodes/NodeCreateModal', () => ({
  default: () => <button>Register Node</button>,
  NodeCreateButton: () => <button>Register Node</button>,
}));
vi.mock('../../../components/shared/ConfirmDialog', () => ({
  default: ({ open, onConfirm }: { open: boolean; onConfirm: () => void }) =>
    open ? <div role="dialog"><button onClick={onConfirm}>Confirm removal</button></div> : null,
}));
vi.mock('../../../utils/notify', () => ({ notifySuccess: h.success, notifyError: h.error }));
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({
    count,
    getItemKey = (index: number) => index,
  }: {
    count: number;
    getItemKey?: (index: number) => unknown;
  }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: getItemKey(index),
        start: index * 50,
        size: 50,
      })),
    getTotalSize: () => count * 50,
    measureElement: vi.fn(),
  }),
}));

import { queryClient } from '../../../lib/queryClient';
import { QueryClientProvider } from '@tanstack/react-query';
import { useAuthStore } from '../../../stores/authStore';
import AdminNodesPage from '../NodesPage';

const node = (id: string) => ({
  id, name: id, hostname: `${id}.example`, isOnline: false, maxCpuCores: 1,
  maxMemoryMb: 1024, _count: { servers: 0 },
});

function page() {
  return render(<MemoryRouter><QueryClientProvider client={queryClient}><AdminNodesPage /></QueryClientProvider></MemoryRouter>);
}

describe('Admin nodes list access and failures', () => {
  beforeEach(() => {
    h.nodes = [];
    h.isError = false;
    h.update = undefined;
    h.deleteNodeIds = new Set<string>();
    h.remove.mockReset();
    h.refetch.mockReset();
    h.success.mockReset();
    h.error.mockReset();
    queryClient.clear();
  });
  afterEach(() => { cleanup(); queryClient.clear(); vi.unstubAllGlobals(); });

  it('surfaces create/delete for admin.write and explicit grants while denying admin.read (backend parity)', () => {
    h.nodes = [node('node-1')];
    // Backend parity: hasGrant admits admin.write on node writes, so the
    // affordances surface; read-everything admins stay denied.
    useAuthStore.setState({ user: { id: 'admin', permissions: ['admin.write'] } as never });
    const view = page();
    expect(screen.getByRole('button', { name: 'Register Node' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Locations' })).toBeInTheDocument();
    expect(within(screen.getByRole('listitem')).getByRole('checkbox')).toBeInTheDocument();

    act(() => useAuthStore.setState({ user: { id: 'reader', permissions: ['admin.read'] } as never }));
    view.rerender(<MemoryRouter><QueryClientProvider client={queryClient}><AdminNodesPage /></QueryClientProvider></MemoryRouter>);
    expect(screen.queryByRole('button', { name: 'Register Node' })).not.toBeInTheDocument();
    expect(within(screen.getByRole('listitem')).queryByRole('checkbox')).not.toBeInTheDocument();

    act(() => useAuthStore.setState({ user: { id: 'creator', permissions: ['node.create'] } as never }));
    view.rerender(<MemoryRouter><QueryClientProvider client={queryClient}><AdminNodesPage /></QueryClientProvider></MemoryRouter>);
    expect(screen.getByRole('button', { name: 'Register Node' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Locations' })).not.toBeInTheDocument();
    expect(within(screen.getByRole('listitem')).queryByRole('checkbox')).not.toBeInTheDocument();

    // Scoped grant: node.create:node_x satisfies the base gate.
    act(() => useAuthStore.setState({ user: { id: 'scoped', permissions: ['node.create:node_x'] } as never }));
    view.rerender(<MemoryRouter><QueryClientProvider client={queryClient}><AdminNodesPage /></QueryClientProvider></MemoryRouter>);
    expect(screen.getByRole('button', { name: 'Register Node' })).toBeInTheDocument();
  });

  it('shows retry instead of an empty state after a failed node fetch', () => {
    h.isError = true;
    useAuthStore.setState({ user: { id: 'admin', permissions: ['*'] } as never });
    page();
    expect(screen.queryByText('No nodes')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(h.refetch).toHaveBeenCalledOnce();
  });

  it('does not offer delete on nodes outside a node.delete holder’s assignments', async () => {
    h.nodes = [node('node-1'), node('node-2')];
    h.deleteNodeIds = new Set(['node-2']);
    useAuthStore.setState({ user: { id: 'deleter', permissions: ['node.delete'] } as never });
    page();
    const rows = screen.getAllByRole('listitem');
    await waitFor(() => expect(within(rows[1]).getByRole('checkbox')).toBeInTheDocument());
    expect(within(rows[0]).queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('reports successful and failed deletions separately and retains failed selection', async () => {
    h.nodes = [node('node-1'), node('node-2')];
    h.deleteNodeIds = new Set(['node-1', 'node-2']);
    h.remove.mockImplementation((id: string) => id === 'node-2' ? Promise.reject(new Error('blocked')) : Promise.resolve());
    useAuthStore.setState({ user: { id: 'deleter', permissions: ['node.delete'] } as never });
    page();
    const rows = screen.getAllByRole('listitem');
    await waitFor(() => expect(within(rows[0]).getByRole('checkbox')).toBeInTheDocument());
    rows.forEach((row) => fireEvent.click(within(row).getByRole('checkbox')));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm removal' }));
    await waitFor(() => expect(h.remove).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(h.success).toHaveBeenCalledOnce());
    expect(h.error).toHaveBeenCalledOnce();
    expect(within(rows[0]).getByRole('checkbox')).not.toBeChecked();
    expect(within(rows[1]).getByRole('checkbox')).toBeChecked();
  });

  it('offers Manage once per row: the menu only repeats it where the row link collapses (#421)', async () => {
    h.nodes = [node('node-1')];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: h.nodes }) }));
    useAuthStore.setState({ user: { id: 'admin', permissions: ['admin.write'] } as never });
    page();

    const row = screen.getByRole('listitem');
    // The row's own Manage link, always present (icon-only on narrow screens).
    // Its accessible name is the visible label plus the icon, so match loosely.
    const rowLinks = within(row)
      .getAllByRole('link')
      .filter((link) => (link.textContent ?? '').includes('Manage'));
    expect(rowLinks).toHaveLength(1);

    // Radix opens the menu on pointerdown, not click.
    fireEvent.pointerDown(within(row).getByRole('button', { name: 'More node actions' }), {
      button: 0,
      ctrlKey: false,
      pointerType: 'mouse',
    });

    const menu = await screen.findByRole('menu');
    // Delete stays available with its confirmation flow…
    expect(within(menu).getByText('Delete')).toBeInTheDocument();
    // …while the duplicate Manage entry is scoped to the compact layout only.
    const menuManage = within(menu).getByText('Manage').closest('[role="menuitem"]');
    expect(menuManage).toHaveClass('sm:hidden');
  });

  // The list is the only place a phone user sees the fleet, so a pending agent
  // update has to be readable there. It used to be `hidden ... sm:flex`, which
  // meant the mobile list agreed with nothing: the desktop list and the node
  // page both showed the agent as outdated while this one showed no version.
  it('flags an outdated agent at every width, naming the release it is behind', () => {
    h.nodes = [{ ...node('node-1'), agentVersion: '1.93.6' }];
    h.update = { latestVersion: 'v1.94.0' };
    useAuthStore.setState({ user: { id: 'admin', permissions: ['admin.write'] } as never });
    page();

    const chip = within(screen.getByRole('listitem')).getByText('Agent v1.93.6 → v1.94.0');
    expect(chip).toBeInTheDocument();
    // Exactly one `v` per side: `latestVersion` is a GitHub tag ("v1.94.0").
    expect(chip.textContent).not.toContain('vv');
    expect(chip).toHaveClass('text-warning');
    expect(chip.className).not.toMatch(/\bhidden\b/);
  });

  it('shows the current agent version without an arrow when the agent is current', () => {
    h.nodes = [{ ...node('node-1'), agentVersion: '1.95.0' }];
    h.update = { latestVersion: 'v1.95.0' };
    useAuthStore.setState({ user: { id: 'admin', permissions: ['admin.write'] } as never });
    page();

    const chip = within(screen.getByRole('listitem')).getByText('Agent v1.95.0');
    expect(chip.textContent).not.toContain('→');
    expect(chip).toHaveClass('text-muted-foreground/70');
  });
});
