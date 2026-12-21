import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';

const create = vi.fn();
const install = vi.fn();
const navigate = vi.fn();
const invalidateQueries = vi.fn();
const createAllocations = vi.fn();
const allocationList = vi.fn();
const setPermissions = { current: ['admin.write'] };
const templates: Array<{ id: string; name: string; allocatedMemoryMb?: number; allocatedDiskMb?: number }> = [{ id: 'template-1', name: 'Minecraft' }];
const templateDetail = { id: 'template-1', variables: [] };
const nodes = [{ id: 'node-1', name: 'Node', locationId: 'location-1', hostCpuSet: '0-3' }];

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, args?: { field?: string; error?: string }) => args?.field ? `${key}: ${args.field}` : args?.error ? `${key}: ${args.error}` : key }) }));
vi.mock('react-router', () => ({ useNavigate: () => navigate }));
vi.mock('../../stores/authStore', () => ({ useAuthStore: (select: (state: any) => unknown) => select({ user: { permissions: setPermissions.current } }) }));
vi.mock('../../hooks/useTemplates', () => ({ useTemplates: () => ({ data: templates }), useTemplate: () => ({ data: templateDetail }) }));
vi.mock('../../hooks/useNodes', () => ({ useNodes: () => ({ data: nodes }), useAccessibleNodes: () => ({ data: { nodes, hasWildcard: false } }), useCreationNodes: () => ({ data: nodes }) }));
vi.mock('../../hooks/useEffectiveAccess', () => ({
  useEffectiveAccess: () => ({
    check: (required: readonly string[]) =>
      setPermissions.current.includes('*') ||
      setPermissions.current.includes('admin.write') ||
      required.some((permission) => setPermissions.current.includes(permission)),
  }),
}));
vi.mock('@/lib/queryClient', () => ({ queryClient: { invalidateQueries } }));
vi.mock('../../services/api/nodes', () => ({
  nodesApi: {
    allocations: (...args: unknown[]) => allocationList(...args),
    creationInventory: (...args: unknown[]) => allocationList(...args).then((allocations: Array<{ id: string; ip: string; port: number; serverId: string | null }>) => ({ allocations, ipPools: [] })),
    ipPools: () => Promise.resolve([]),
    createAllocations: (...args: unknown[]) => createAllocations(...args),
  },
}));
vi.mock('../../services/api/admin', () => ({ adminApi: { listUsers: vi.fn() } }));
vi.mock('../../services/api/servers', () => ({ serversApi: { create: (...args: unknown[]) => create(...args), install: (...args: unknown[]) => install(...args) } }));
vi.mock('../../utils/notify', () => ({ notifyError: vi.fn(), notifySuccess: vi.fn() }));
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries }),
  useQuery: (options: { enabled: boolean; queryFn: () => Promise<unknown> }) => ({
    data: options.enabled ? [{ id: 'customer-1', username: 'customer', email: 'customer@example.test' }] : [],
    isLoading: false,
    error: null,
  }),
  useMutation: (options: { mutationFn: () => Promise<unknown>; onSuccess: (result: unknown) => void; onError: (error: unknown) => void; onSettled: () => void }) => ({
    isPending: false,
    mutate: () => { options.mutationFn().then(options.onSuccess, options.onError).finally(options.onSettled); },
  }),
}));
vi.mock('@/components/ui/combobox', () => ({ default: ({ value, onChange, options, placeholder }: { value: string; onChange: (value: string) => void; options: { value: string; label: string }[]; placeholder?: string }) => <button type="button" role="combobox" aria-label={placeholder} onClick={() => options[0] && onChange(options[0].value)}>{value ? options.find((option) => option.value === value)?.label : 'Select'}</button> }));
vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children, open }: { children: ReactNode; open: boolean }) => open ? <div>{children}</div> : null,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogToolbar: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogBody: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
}));

import CreateServerModal from './CreateServerModal';

describe('server creation installation recovery', () => {
  beforeEach(() => { create.mockReset().mockResolvedValue({ id: 'created-1' }); install.mockReset().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({}); navigate.mockReset(); setPermissions.current = ['admin.write']; allocationList.mockReset().mockResolvedValue([{ id: 'allocation-1', ip: '127.0.0.1', port: 25565, serverId: null }]); createAllocations.mockReset().mockResolvedValue({ created: 1 }); });
  afterEach(() => { cleanup(); templates.splice(0, templates.length, { id: 'template-1', name: 'Minecraft' }); });

  it('retries installation on the created server without another create request', async () => {
    render(<CreateServerModal />);
    fireEvent.click(screen.getByRole('button', { name: 'createServer.newServer' }));
    fireEvent.change(screen.getByPlaceholderText('my-awesome-server'), { target: { value: 'my-server' } });
    fireEvent.click(screen.getByRole('combobox', { name: 'createServer.fields.templatePlaceholder' }));
    fireEvent.click(screen.getByRole('combobox', { name: 'createServer.fields.nodePlaceholder' }));
    fireEvent.click(screen.getByRole('button', { name: 'createServer.submit' }));
    await screen.findByText(/createServer.installFailed/);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].ownerId).toBeUndefined();
    expect(install).toHaveBeenCalledWith('created-1');
    fireEvent.click(screen.getByRole('button', { name: 'createServer.retryInstall' }));
    await waitFor(() => expect(install).toHaveBeenCalledTimes(2));
    expect(create).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/servers/created-1/console'));
  });

  it('passes the selected owner to the create request', async () => {
    setPermissions.current = ['admin.write'];
    render(<CreateServerModal />);
    fireEvent.click(screen.getByRole('button', { name: 'createServer.newServer' }));
    fireEvent.change(screen.getByPlaceholderText('my-awesome-server'), { target: { value: 'customer-server' } });
    fireEvent.click(screen.getByRole('combobox', { name: 'createServer.fields.templatePlaceholder' }));
    fireEvent.click(screen.getByRole('combobox', { name: 'createServer.fields.nodePlaceholder' }));
    fireEvent.click(screen.getByRole('combobox', { name: 'createServer.fields.ownerPlaceholder' }));
    fireEvent.click(screen.getByRole('button', { name: 'createServer.submit' }));
    await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({ ownerId: 'customer-1' })));
  });

  it('does not offer allocation creation to users without node allocation permissions', async () => {
    setPermissions.current = ['server.create'];
    render(<CreateServerModal />);
    fireEvent.click(screen.getByRole('button', { name: 'createServer.newServer' }));
    fireEvent.change(screen.getByPlaceholderText('my-awesome-server'), { target: { value: 'my-server' } });
    fireEvent.click(screen.getAllByRole('combobox')[0]);
    fireEvent.click(screen.getAllByRole('combobox')[1]);
    await waitFor(() => expect(screen.getByRole('option', { name: '127.0.0.1:25565' })).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /createServer\.network\.newAllocation/ })).not.toBeInTheDocument();
  });

  it('creates a node allocation inline instead of opening the node page in a new tab', async () => {
    // The pool grows between the two loads: the modal's list must pick it up.
    allocationList
      .mockResolvedValueOnce([{ id: 'allocation-1', ip: '127.0.0.1', port: 25565, serverId: null }])
      .mockResolvedValue([
        { id: 'allocation-1', ip: '127.0.0.1', port: 25565, serverId: null },
        { id: 'allocation-2', ip: '0.0.0.0', port: 25566, serverId: null },
      ]);
    render(<CreateServerModal />);
    fireEvent.click(screen.getByRole('button', { name: 'createServer.newServer' }));
    fireEvent.change(screen.getByPlaceholderText('my-awesome-server'), { target: { value: 'my-server' } });
    fireEvent.click(screen.getByRole('combobox', { name: 'createServer.fields.templatePlaceholder' }));
    fireEvent.click(screen.getByRole('combobox', { name: 'createServer.fields.nodePlaceholder' }));
    await waitFor(() => expect(screen.getByRole('option', { name: '127.0.0.1:25565' })).toBeInTheDocument());

    // No new-tab link survives; creation happens in place.
    expect(screen.queryByRole('link')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /createServer\.network\.newAllocation/ }));
    // Ports default to the next free port on this node (25565 is taken).
    const ports = screen.getByPlaceholderText('25566');
    fireEvent.change(ports, { target: { value: '25566' } });
    fireEvent.click(screen.getByRole('button', { name: 'createServer.network.createAllocation' }));

    await waitFor(() =>
      expect(createAllocations).toHaveBeenCalledWith('node-1', { ip: '0.0.0.0', ports: '25566' }),
    );
    // The refreshed list supplies the new allocation and it becomes the pick:
    // the summary rail and the option both carry the address.
    await waitFor(() => expect(screen.getAllByText('0.0.0.0:25566').length).toBeGreaterThan(1));
  });

  it('sends the selected node location and refuses to submit without a node', async () => {
    render(<CreateServerModal />);
    fireEvent.click(screen.getByRole('button', { name: 'createServer.newServer' }));
    fireEvent.change(screen.getByPlaceholderText('my-awesome-server'), { target: { value: 'my-server' } });
    fireEvent.click(screen.getByRole('combobox', { name: 'createServer.fields.templatePlaceholder' }));
    const submit = screen.getByRole('button', { name: 'createServer.submit' });
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByRole('combobox', { name: 'createServer.fields.nodePlaceholder' }));
    fireEvent.click(submit);
    await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({ locationId: 'location-1' })));
  });

  it('sends the picked CPU mask with the create request', async () => {
    render(<CreateServerModal />);
    fireEvent.click(screen.getByRole('button', { name: 'createServer.newServer' }));
    fireEvent.change(screen.getByPlaceholderText('my-awesome-server'), { target: { value: 'pinned-server' } });
    fireEvent.click(screen.getByRole('combobox', { name: 'createServer.fields.templatePlaceholder' }));
    fireEvent.click(screen.getByRole('combobox', { name: 'createServer.fields.nodePlaceholder' }));
    // The node reported "0-3", so the picker offers one chip per CPU.
    fireEvent.click(screen.getByRole('button', { name: '1' }));
    fireEvent.click(screen.getByRole('button', { name: '2' }));
    fireEvent.click(screen.getByRole('button', { name: 'createServer.submit' }));
    await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({ cpuAffinity: '1-2' })));
  });

  it('omits cpuAffinity when nothing is pinned', async () => {
    render(<CreateServerModal />);
    fireEvent.click(screen.getByRole('button', { name: 'createServer.newServer' }));
    fireEvent.change(screen.getByPlaceholderText('my-awesome-server'), { target: { value: 'unpinned-server' } });
    fireEvent.click(screen.getByRole('combobox', { name: 'createServer.fields.templatePlaceholder' }));
    fireEvent.click(screen.getByRole('combobox', { name: 'createServer.fields.nodePlaceholder' }));
    fireEvent.click(screen.getByRole('button', { name: 'createServer.submit' }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0][0]).not.toHaveProperty('cpuAffinity');
  });

  it('keeps edited memory and disk when the same template is re-fetched (#418)', () => {
    const defaults = { id: 'template-1', name: 'Minecraft', allocatedMemoryMb: 1024, allocatedDiskMb: 10240 };
    templates.splice(0, templates.length, defaults);
    const view = render(<CreateServerModal />);
    fireEvent.click(screen.getByRole('button', { name: 'createServer.newServer' }));
    fireEvent.click(screen.getByRole('combobox', { name: 'createServer.fields.templatePlaceholder' }));
    const memory = screen.getByRole('spinbutton', { name: 'fields.memoryMb' });
    const disk = screen.getByRole('spinbutton', { name: 'fields.diskMb' });
    expect(memory).toHaveValue(1024);
    expect(disk).toHaveValue(10240);

    fireEvent.change(memory, { target: { value: '3072' } });
    fireEvent.change(disk, { target: { value: '25000' } });

    // A refetch/SSE invalidation hands the form a new copy of the same template.
    templates.splice(0, templates.length, { ...defaults });
    view.rerender(<CreateServerModal />);
    expect(memory).toHaveValue(3072);
    expect(disk).toHaveValue(25000);

    // Selecting a different template still applies its defaults.
    templates.splice(0, templates.length, { ...defaults, id: 'template-2', allocatedMemoryMb: 2048, allocatedDiskMb: 20480 }, defaults);
    view.rerender(<CreateServerModal />);
    fireEvent.click(screen.getByRole('combobox', { name: 'createServer.fields.templatePlaceholder' }));
    expect(memory).toHaveValue(2048);
    expect(disk).toHaveValue(20480);
    templates.splice(0, templates.length, { id: 'template-1', name: 'Minecraft' });
  });
});
