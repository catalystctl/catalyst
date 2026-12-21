/**
 * The node header used to render `v{node.agentVersion} → v{stats.latestAgentVersion}`,
 * where `latestAgentVersion` is a GitHub release tag ("v1.93.7"). That printed
 * `vv1.93.7` next to the version it was asking the operator to move to. The
 * badge now formats both sides through the shared version helper.
 *
 * jsdom cannot check the CSS breakpoints, so the "every width" half of the
 * fix lives in NodesPage.adminUx.test.tsx (the list chip is no longer `hidden`
 * below `sm`); here we pin the prefix arithmetic the badge renders.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, act, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router';

type UpdateModalProps = {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  createdLocationId?: string | null;
};
type LocationsModalProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canRead: boolean;
  canCreate: boolean;
  canUpdate: boolean;
  canDelete: boolean;
};

const h = vi.hoisted(() => ({
  node: {} as Record<string, unknown>,
  stats: {} as Record<string, unknown>,
  permissions: ['*'] as string[],
  agentControlProps: { canControl: false },
  updateModalProps: null as UpdateModalProps | null,
  locationsModalProps: null as LocationsModalProps | null,
}));

vi.mock('../../../hooks/useNodes', () => ({
  useNode: () => ({ data: h.node, isLoading: false, isError: false, refetch: vi.fn() }),
  useNodeStats: () => ({ data: h.stats }),
}));
vi.mock('../../../hooks/useEffectiveAccess', () => ({
  useEffectiveAccess: () => ({
    check: (required: readonly string[]) =>
      h.permissions.includes('*') || required.some((permission) => h.permissions.includes(permission)),
  }),
}));
vi.mock('../../../services/api/nodes', () => ({
  nodesApi: {
    getUnregisteredContainers: vi.fn().mockResolvedValue([]),
    stats: vi.fn(),
    get: vi.fn(),
  },
}));
vi.mock('../../../components/nodes/AgentControlPanel', () => ({
  default: (props: { canControl: boolean }) => {
    h.agentControlProps = props;
    return null;
  },
}));
vi.mock('../../../components/nodes/NodeUpdateModal', () => ({
  default: (props: UpdateModalProps) => {
    h.updateModalProps = props;
    return props.open ? (
      <button
        type="button"
        onClick={() => {
          props.onOpenChange?.(false);
          window.dispatchEvent(new CustomEvent('catalyst:open-locations-modal', {
            detail: { returnTo: 'node-update' },
          }));
        }}
      >
        Open locations
      </button>
    ) : null;
  },
}));
vi.mock('../../../components/nodes/LocationsManagerModal', () => ({
  default: (props: LocationsModalProps) => {
    h.locationsModalProps = props;
    return props.open ? (
      <div data-testid="locations-manager">
        <button type="button" onClick={() => props.onOpenChange(false)}>Close locations</button>
      </div>
    ) : null;
  },
}));
vi.mock('../../../components/nodes/NodeDeleteDialog', () => ({ default: () => null }));
vi.mock('../../../components/nodes/NodeAssignmentsList', () => ({ default: () => null }));
vi.mock('../../../components/nodes/NodeAssignmentModal', () => ({ default: () => null }));
vi.mock('../../../components/nodes/ServerImportModal', () => ({ default: () => null }));
vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQuery: () => ({ data: [] }),
  };
});
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, getItemKey }: { count: number; getItemKey: (i: number) => unknown }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: getItemKey(index), start: index * 50 })),
    getTotalSize: () => count * 50,
    measureElement: vi.fn(),
  }),
}));

import { QueryClientProvider } from '@tanstack/react-query';
import { queryClient } from '../../../lib/queryClient';
import NodeDetailsPage from '../NodeDetailsPage';

function page() {
  return render(
    <MemoryRouter initialEntries={['/admin/nodes/node-1']}>
      <QueryClientProvider client={queryClient}>
        <NodeDetailsPage />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe('Node details access and agent-update badge', () => {
  beforeEach(() => {
    queryClient.clear();
    h.permissions = ['*'];
    h.agentControlProps = { canControl: false };
    h.updateModalProps = null;
    h.locationsModalProps = null;
    h.node = {
      id: 'node-1',
      name: 'LOCAL-1',
      isOnline: true,
      agentVersion: '1.93.6',
      hostname: 'node.example',
      _count: { servers: 0 },
      servers: [],
    };
    h.stats = {
      agentUpdateAvailable: true,
      latestAgentVersion: 'v1.93.7',
      servers: { total: 0, running: 0, stopped: 0 },
    };
  });
  afterEach(() => {
    cleanup();
    queryClient.clear();
  });

  it('prints exactly one v per side when the agent is behind a release tag', () => {
    page();
    const badge = screen.getByText(/v1\.93\.6/);
    expect(badge.textContent).toBe('v1.93.6 → v1.93.7');
    expect(badge.textContent).not.toContain('vv');
  });

  it('does not double the prefix when the agent already reports a v-prefixed version', () => {
    h.node = { ...h.node, agentVersion: 'v1.93.6' };
    page();
    const badge = screen.getByText(/1\.93\.6/);
    expect(badge.textContent).toBe('v1.93.6 → v1.93.7');
  });

  it('keeps read-only node viewers away from every mutating header action', () => {
    h.permissions = ['node.read'];
    page();
    expect(screen.getByRole('link', { name: 'Allocations' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Generate Key' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Deploy' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
    expect(h.agentControlProps.canControl).toBe(false);
  });

  it('allows agent control without implying node update or delete', () => {
    h.permissions = ['node.read', 'node.agent_control'];
    page();
    expect(screen.getByRole('button', { name: 'Generate Key' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Deploy' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
    expect(h.agentControlProps.canControl).toBe(true);
  });

  it('evaluates update and delete independently from agent control', () => {
    h.permissions = ['node.update', 'node.delete'];
    page();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Generate Key' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Deploy' })).not.toBeInTheDocument();
    expect(h.agentControlProps.canControl).toBe(false);
  });

  it('opens the locations manager from node update and restores the created selection', () => {
    h.permissions = ['node.update', 'location.read', 'location.create'];
    page();

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open locations' }));

    expect(screen.getByTestId('locations-manager')).toBeInTheDocument();
    expect(h.locationsModalProps).toMatchObject({
      open: true,
      canRead: true,
      canCreate: true,
      canUpdate: false,
      canDelete: false,
    });
    expect(screen.queryByRole('button', { name: 'Open locations' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close locations' }));
    act(() => {
      window.dispatchEvent(new CustomEvent('catalyst:return-to-node-update', {
        detail: { createdId: 'loc-new' },
      }));
    });

    expect(screen.getByRole('button', { name: 'Open locations' })).toBeInTheDocument();
    expect(h.updateModalProps).toMatchObject({ createdLocationId: 'loc-new' });
  });

  it('requires both assignment rights and a grant on the concrete node', () => {
    h.permissions = ['node.grant_access'];
    page();
    expect(screen.queryByRole('button', { name: 'Assign Node to User or Role' })).not.toBeInTheDocument();
    cleanup();

    h.permissions = ['node.grant_access', 'node.read'];
    page();
    expect(screen.getByRole('button', { name: 'Assign Node to User or Role' })).toBeInTheDocument();
  });
});
