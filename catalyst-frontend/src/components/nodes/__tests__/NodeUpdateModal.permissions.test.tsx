import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { NodeInfo } from '../../../types/node';

const h = vi.hoisted(() => ({
  grants: [] as string[],
  check: vi.fn(),
  list: vi.fn(),
  update: vi.fn(),
}));

vi.mock('../../../hooks/useEffectiveAccess', () => ({
  useEffectiveAccess: () => ({ check: h.check }),
}));

vi.mock('../../../services/api/locations', () => ({
  locationsApi: { list: h.list },
}));

vi.mock('../../../services/api/nodes', () => ({
  nodesApi: { update: h.update },
}));

vi.mock('../../../utils/notify', () => ({
  notifyError: vi.fn(),
  notifySuccess: vi.fn(),
}));

import NodeUpdateModal from '../NodeUpdateModal';

const NODE: NodeInfo = {
  id: 'node-1',
  name: 'Node 1',
  locationId: '',
  isOnline: false,
  hostname: 'node1.example.com',
  publicAddress: '203.0.113.10',
  maxMemoryMb: 1024,
  maxCpuCores: 1,
};

function renderUpdate(
  options: {
    createdLocationId?: string | null;
    onOpenChange?: (open: boolean) => void;
    client?: QueryClient;
  } = {},
) {
  const client = options.client ?? new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const element = (createdLocationId: string | null = options.createdLocationId ?? null) => (
    <QueryClientProvider client={client}>
      <NodeUpdateModal
        node={NODE}
        open
        onOpenChange={options.onOpenChange}
        createdLocationId={createdLocationId}
      />
    </QueryClientProvider>
  );
  const view = render(element());
  return { ...view, client, element };
}

describe('NodeUpdateModal location permissions', () => {
  beforeEach(() => {
    h.grants = [];
    h.check.mockReset().mockImplementation((required: readonly string[]) =>
      required.some((permission) => h.grants.includes(permission)),
    );
    h.list.mockReset().mockResolvedValue([]);
    h.update.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('does not fetch locations or show inline creation to a node.update-only holder', async () => {
    h.grants = ['node.update'];
    renderUpdate();

    expect(await screen.findByText('You need location.read to view the location list.')).toBeInTheDocument();
    expect(screen.queryByText(/No locations exist yet/)).not.toBeInTheDocument();
    expect(screen.queryByText('Create a location')).not.toBeInTheDocument();
    expect(h.list).not.toHaveBeenCalled();
    expect(h.check).toHaveBeenCalledWith(
      ['location.create', 'admin.write'],
      { includeTargets: false },
    );
  });

  it('keeps the node-update return event for a holder of both capabilities', async () => {
    h.grants = ['node.update', 'location.read', 'location.create'];
    const onOpenChange = vi.fn();
    const returned = vi.fn();
    window.addEventListener('catalyst:open-locations-modal', returned);
    try {
      renderUpdate({ onOpenChange });
      fireEvent.click(await screen.findByText('Create a location'));

      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(returned).toHaveBeenCalledTimes(1);
      expect((returned.mock.calls[0][0] as CustomEvent).detail).toEqual({
        returnTo: 'node-update',
      });
    } finally {
      window.removeEventListener('catalyst:open-locations-modal', returned);
    }
  });

  it('selects and submits a location returned to the update form', async () => {
    h.grants = ['node.update', 'location.read', 'location.create'];
    h.list.mockResolvedValue([{ id: 'loc-new', name: 'EU West' }]);
    const view = renderUpdate();

    view.rerender(view.element('loc-new'));
    expect(await screen.findAllByText('EU West')).not.toHaveLength(0);

    fireEvent.click(screen.getByText('Save changes'));
    await waitFor(() =>
      expect(h.update).toHaveBeenCalledWith(
        'node-1',
        expect.objectContaining({ locationId: 'loc-new' }),
      ),
    );
  });
});
