import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const h = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
}));

vi.mock('../../../services/api/locations', () => ({
  locationsApi: {
    list: h.list,
    create: h.create,
    update: h.update,
    remove: h.remove,
  },
}));

vi.mock('../../../utils/notify', () => ({
  notifyError: vi.fn(),
  notifySuccess: vi.fn(),
}));

vi.mock('../../../components/shared/ConfirmDialog', () => ({
  default: ({ open, title, onConfirm }: { open: boolean; title: string; onConfirm: () => void }) =>
    open ? (
      <div role="alertdialog" aria-label={title}>
        <button type="button" onClick={onConfirm}>Confirm delete</button>
      </div>
    ) : null,
}));

import LocationsManagerModal from '../LocationsManagerModal';

const LOCATION = {
  id: 'loc-1',
  name: 'US East',
  description: 'Virginia',
  nodeCount: 2,
};

type Capabilities = {
  canRead: boolean;
  canCreate: boolean;
  canUpdate: boolean;
  canDelete: boolean;
};

function renderManager(
  capabilities: Partial<Capabilities> = {},
  onOpenChange = vi.fn(),
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const props: Capabilities = {
    canRead: true,
    canCreate: false,
    canUpdate: false,
    canDelete: false,
    ...capabilities,
  };
  const view = render(
    <QueryClientProvider client={client}>
      <LocationsManagerModal open onOpenChange={onOpenChange} {...props} />
    </QueryClientProvider>,
  );
  return { ...view, client, onOpenChange, props };
}

describe('LocationsManagerModal permissions', () => {
  beforeEach(() => {
    h.list.mockReset().mockResolvedValue([LOCATION]);
    h.create.mockReset().mockResolvedValue({ id: 'loc-new', name: 'EU West' });
    h.update.mockReset().mockResolvedValue({ ...LOCATION, name: 'US West' });
    h.remove.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('lets a read-only viewer see locations without any mutating controls', async () => {
    renderManager();

    expect(await screen.findByText('US East')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Manage locations' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add location' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
    expect(screen.queryByRole('alertdialog', { hidden: true })).not.toBeInTheDocument();
    expect(h.create).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('does not fetch or misreport an empty list without read access', () => {
    renderManager({ canRead: false, canCreate: true });

    expect(screen.getByText('You need location.read to view the location list.')).toBeInTheDocument();
    expect(screen.queryByText('No locations yet')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add location' })).toBeInTheDocument();
    expect(h.list).not.toHaveBeenCalled();
  });

  it('allows creation without granting edit or delete', async () => {
    renderManager({ canCreate: true });

    fireEvent.click(await screen.findByRole('button', { name: 'Add location' }));
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText('US-East'), {
      target: { value: 'EU West' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(h.create).toHaveBeenCalled());
    expect(h.create.mock.calls[0][0]).toEqual({ name: 'EU West', description: undefined });
    expect(h.update).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('allows editing without granting create or delete', async () => {
    renderManager({ canUpdate: true });

    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(screen.queryByRole('button', { name: 'Add location' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();

    fireEvent.change(screen.getByDisplayValue('US East'), {
      target: { value: 'US West' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));

    await waitFor(() =>
      expect(h.update).toHaveBeenCalledWith(
        'loc-1',
        expect.objectContaining({ name: 'US West' }),
      ),
    );
    expect(h.create).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('allows deletion and its confirmation without granting create or edit', async () => {
    renderManager({ canDelete: true });

    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    expect(screen.queryByRole('button', { name: 'Add location' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
    expect(screen.getByRole('alertdialog', { name: 'Delete Location', hidden: true })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete', hidden: true }));
    await waitFor(() => expect(h.remove).toHaveBeenCalled());
    expect(h.remove.mock.calls[0][0]).toBe('loc-1');
    expect(h.create).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('closes a pending delete confirmation if delete access is removed', async () => {
    const view = renderManager({ canDelete: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    expect(screen.getByRole('alertdialog', { hidden: true })).toBeInTheDocument();

    view.rerender(
      <QueryClientProvider client={view.client}>
        <LocationsManagerModal
          open
          onOpenChange={view.onOpenChange}
          canRead={true}
          canCreate={false}
          canUpdate={false}
          canDelete={false}
        />
      </QueryClientProvider>,
    );

    expect(screen.queryByRole('alertdialog', { hidden: true })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
  });
});
