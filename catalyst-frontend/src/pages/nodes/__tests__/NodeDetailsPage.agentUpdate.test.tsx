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
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const h = vi.hoisted(() => ({
  node: {} as Record<string, unknown>,
  stats: {} as Record<string, unknown>,
}));

vi.mock('../../../hooks/useNodes', () => ({
  useNode: () => ({ data: h.node, isLoading: false, isError: false, refetch: vi.fn() }),
  useNodeStats: () => ({ data: h.stats }),
}));
vi.mock('../../../services/api/nodes', () => ({
  nodesApi: {
    getUnregisteredContainers: vi.fn().mockResolvedValue([]),
    stats: vi.fn(),
    get: vi.fn(),
  },
}));
vi.mock('../../../components/nodes/AgentControlPanel', () => ({ default: () => null }));
vi.mock('../../../components/nodes/NodeUpdateModal', () => ({ default: () => null }));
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
})
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, getItemKey }: { count: number; getItemKey: (i: number) => unknown }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: getItemKey(index), start: index * 50 })),
    getTotalSize: () => count * 50,
    measureElement: vi.fn(),
  }),
}));

import { QueryClientProvider } from '@tanstack/react-query';
import { queryClient } from '../../../lib/queryClient';
import { useAuthStore } from '../../../stores/authStore';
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

describe('Node details agent-update badge', () => {
  beforeEach(() => {
    queryClient.clear();
    useAuthStore.setState({ user: { id: 'admin', permissions: ['*'] } as never });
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
});
