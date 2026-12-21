import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { queryClient } from '@/lib/queryClient';
import SearchPalette from './SearchPalette';

function renderPalette(ui: React.ReactElement) {
  return render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
}

const navigate = vi.fn();
const h = vi.hoisted(() => ({
  permissions: ['*'] as string[],
  targetServerId: null as string | null,
  targetNodeId: null as string | null,
  servers: [] as any[],
  nodes: [] as any[],
  creationNodes: [{ id: 'node-1' }] as any[],
}));
vi.mock('react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useNavigate: () => navigate,
}));
vi.mock('../../hooks/useEffectiveAccess', () => ({
  useEffectiveAccess: () => ({
    check: (
      required: readonly string[],
      options?: { target?: { serverId?: string; nodeId?: string } },
    ) => {
      if (h.permissions.includes('*')) return true;
      return required.some((permission) => {
        if (!h.permissions.includes(permission)) return false;
        if (options?.target?.serverId && h.targetServerId && options.target.serverId !== h.targetServerId) {
          return false;
        }
        if (options?.target?.nodeId && h.targetNodeId && options.target.nodeId !== h.targetNodeId) {
          return false;
        }
        return true;
      });
    },
  }),
}));
vi.mock('../../hooks/useServers', () => ({ useServers: () => ({ data: h.servers, isLoading: false }) }));
vi.mock('../../hooks/useNodes', () => ({
  useNodes: () => ({ data: h.nodes, isLoading: false }),
  useCreationNodes: () => ({ data: h.creationNodes, isLoading: false }),
}));
vi.mock('../../hooks/useTemplates', () => ({ useTemplates: () => ({ data: [], isLoading: false }) }));
vi.mock('../../hooks/useServerDatabases', () => ({ useAvailableDatabaseHosts: () => ({ data: [] }) }));
vi.mock('../../plugins/hooks', () => ({
  usePluginTabs: () => [
    { id: 'tickets', label: 'Tickets', location: 'admin', order: 1 },
    { id: 'secret', label: 'Secret Tab', location: 'admin', order: 2, requiredPermissions: ['admin.write'] },
  ],
}));

beforeEach(() => {
  navigate.mockClear();
  h.permissions = ['*'];
  h.targetServerId = null;
  h.targetNodeId = null;
  h.servers = [];
  h.nodes = [];
  h.creationNodes = [{ id: 'node-1' }];
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(cleanup);

describe('SearchPalette', () => {
  it('navigates to the Create server URL intent on keyboard activation', async () => {
    const onClose = vi.fn();
    renderPalette(<SearchPalette isOpen onClose={onClose} />);
    const input = screen.getByRole('combobox', { name: /search pages/i });
    fireEvent.change(input, { target: { value: 'Create New Server' } });
    const option = await screen.findByRole('option', { name: /Create New Server/i });
    expect(input).toHaveAttribute('aria-activedescendant', option.id);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(navigate).toHaveBeenCalledWith('/servers?action=create');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('returns focus to its opener on Escape and handles empty results safely', async () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    const onClose = vi.fn();
    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <SearchPalette
          isOpen={open}
          onClose={() => {
            setOpen(false);
            onClose();
          }}
        />
      );
    }
    renderPalette(<Harness />);
    const input = screen.getByRole('combobox', { name: /search pages/i });
    fireEvent.change(input, { target: { value: 'unlikely-result-string-123456' } });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input).not.toHaveAttribute('aria-activedescendant');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
    await waitFor(() => expect(opener).toHaveFocus());
    opener.remove();
  });

  it('gives every theme section its own anchored deep link, with no duplicate destinations', async () => {
    // Contract ids from the keys-theme-profile handshake — the destination page
    // scrolls on exactly these. The overview row is the only unanchored one, so
    // ~11 rows can no longer all land at the top of one page.
    const sections = [
      ['Theme Settings', '/admin/theme-settings'],
      ['Branding & Identity', '/admin/theme-settings#branding'],
      ['Color Palette Generator', '/admin/theme-settings#palette-generator'],
      ['Brand Colors', '/admin/theme-settings#brand-colors'],
      ['Semantic Colors', '/admin/theme-settings#semantic-colors'],
      ['Dark Mode Surfaces', '/admin/theme-settings#dark-surfaces'],
      ['Light Mode Surfaces', '/admin/theme-settings#light-surfaces'],
      ['Theme Mode', '/admin/theme-settings#theme-mode'],
      ['Layout & Border Radius', '/admin/theme-settings#layout-radius'],
      ['Custom CSS', '/admin/theme-settings#custom-css'],
      ['SSO / OAuth Providers', '/admin/theme-settings#sso'],
    ] as const;

    for (const [label, target] of sections) {
      renderPalette(<SearchPalette isOpen onClose={vi.fn()} />);
      const input = screen.getByRole('combobox', { name: /search pages/i });
      fireEvent.change(input, { target: { value: label } });
      fireEvent.click(await screen.findByRole('option', { name: new RegExp(label, 'i') }));
      expect(navigate).toHaveBeenCalledWith(target);
      navigate.mockClear();
      cleanup();
    }

    const destinations = sections.map(([, target]) => target);
    expect(new Set(destinations).size).toBe(destinations.length);
  });

  it('lists admin plugin tabs from the same source as the rail', async () => {
    renderPalette(<SearchPalette isOpen onClose={vi.fn()} />);
    const input = screen.getByRole('combobox', { name: /search pages/i });
    fireEvent.change(input, { target: { value: 'Tickets' } });
    fireEvent.click(await screen.findByRole('option', { name: /Tickets/i }));
    expect(navigate).toHaveBeenCalledWith('/admin/plugin/tickets');
  });

  it('offers permission-gated quick actions beyond create-server', async () => {
    renderPalette(<SearchPalette isOpen onClose={vi.fn()} />);
    const input = screen.getByRole('combobox', { name: /search pages/i });
    // Quick actions are searched by their translated label and keywords, so the
    // query and the option name are the English copy from the catalog
    // (layout:search.quickActions.createUser.label = "New User").
    fireEvent.change(input, { target: { value: 'New User' } });
    const option = await screen.findByRole('option', { name: /New User/i });
    fireEvent.click(option);
    expect(navigate).toHaveBeenCalledWith('/admin/users');
  });

  it('shows node admin links only for nodes with a target read grant', async () => {
    h.permissions = ['node.read'];
    h.targetNodeId = 'node-1';
    h.nodes = [
      { id: 'node-1', name: 'Node One', hostname: 'one', _count: { servers: 0 } },
      { id: 'node-2', name: 'Node Two', hostname: 'two', _count: { servers: 0 } },
    ];
    renderPalette(<SearchPalette isOpen onClose={vi.fn()} />);
    const input = screen.getByRole('combobox', { name: /search pages/i });
    fireEvent.change(input, { target: { value: 'Node Two' } });
    expect(screen.queryByRole('option', { name: /Node Two/i })).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: 'Node One' } });
    expect(await screen.findAllByRole('option', { name: /Node One/i })).toHaveLength(2);
  });

  it('filters server tabs on the concrete server instead of flat admin rights', async () => {
    h.permissions = ['console.read'];
    h.targetServerId = 'server-1';
    h.servers = [
      { id: 'server-1', name: 'Alpha', status: 'running', node: { name: 'Node' } },
      { id: 'server-2', name: 'Beta', status: 'running', node: { name: 'Node' } },
    ];
    renderPalette(<SearchPalette isOpen onClose={vi.fn()} />);
    const input = screen.getByRole('combobox', { name: /search pages/i });
    fireEvent.change(input, { target: { value: 'Alpha' } });
    const alphaOptions = await screen.findAllByRole('option');
    expect(alphaOptions.some((option) => option.textContent?.includes('Console'))).toBe(true);
    expect(alphaOptions.some((option) => option.textContent?.includes('Files'))).toBe(false);

    fireEvent.change(input, { target: { value: 'Beta' } });
    const betaOptions = await screen.findAllByRole('option');
    expect(betaOptions.some((option) => option.textContent?.includes('Console'))).toBe(false);
  });

  it('uses creation targets rather than panel-wide admin rights for create-server', async () => {
    h.permissions = [];
    h.creationNodes = [];
    renderPalette(<SearchPalette isOpen onClose={vi.fn()} />);
    const input = screen.getByRole('combobox', { name: /search pages/i });
    fireEvent.change(input, { target: { value: 'Create New Server' } });
    expect(screen.queryByRole('option', { name: /Create New Server/i })).not.toBeInTheDocument();
    cleanup();

    h.creationNodes = [{ id: 'node-1' }];
    renderPalette(<SearchPalette isOpen onClose={vi.fn()} />);
    const nextInput = screen.getByRole('combobox', { name: /search pages/i });
    fireEvent.change(nextInput, { target: { value: 'Create New Server' } });
    expect(await screen.findByRole('option', { name: /Create New Server/i })).toBeInTheDocument();
  });

  it('admits explicit settings.read without admitting unrelated admin pages', async () => {
    h.permissions = ['settings.read'];
    renderPalette(<SearchPalette isOpen onClose={vi.fn()} />);
    const input = screen.getByRole('combobox', { name: /search pages/i });
    fireEvent.change(input, { target: { value: 'Admin Overview' } });
    expect(await screen.findByRole('option', { name: /Admin Overview/i })).toBeInTheDocument();
    fireEvent.change(input, { target: { value: 'New User' } });
    expect(screen.queryByRole('option', { name: /New User/i })).not.toBeInTheDocument();
  });

  it('finds API keys already in the cache without fetching', async () => {
    const { queryClient } = await import('@/lib/queryClient');
    const { qk } = await import('@/lib/queryKeys');
    queryClient.setQueryData(qk.apiKeys(), [
      { id: 'key_1', name: 'CI deploy key', enabled: true, start: 'sk_live_abc', prefix: 'sk_live' },
    ]);
    try {
      renderPalette(<SearchPalette isOpen onClose={vi.fn()} />);
      const input = screen.getByRole('combobox', { name: /search pages/i });
      fireEvent.change(input, { target: { value: 'CI deploy key' } });
      const option = await screen.findByRole('option', { name: /CI deploy key/i });
      fireEvent.click(option);
      expect(navigate).toHaveBeenCalledWith('/admin/api-keys');
    } finally {
      queryClient.removeQueries({ queryKey: qk.apiKeys() });
    }
  });

  it('marks the list expanded only while it has results', async () => {
    renderPalette(<SearchPalette isOpen onClose={vi.fn()} />);
    const input = screen.getByRole('combobox', { name: /search pages/i });
    expect(input).toHaveAttribute('aria-expanded', 'true');
    fireEvent.change(input, { target: { value: 'unlikely-result-string-123456' } });
    expect(input).toHaveAttribute('aria-expanded', 'false');
  });

  it('exposes the result groups so the listbox is not a flat soup', async () => {
    renderPalette(<SearchPalette isOpen onClose={vi.fn()} />);
    const groups = screen.getAllByRole('group');
    expect(groups.length).toBeGreaterThan(0);
    for (const group of groups) {
      expect(group.getAttribute('aria-label')).toBeTruthy();
    }
  });

  it('locks the page behind the palette while it is open', () => {
    const { unmount } = renderPalette(<SearchPalette isOpen onClose={vi.fn()} />);
    expect(document.body.style.overflow).toBe('hidden');
    unmount();
    expect(document.body.style.overflow).not.toBe('hidden');
  });

  it('reacts to cache updates while the palette stays open (F12)', async () => {
    const { qk } = await import('@/lib/queryKeys');
    queryClient.removeQueries({ queryKey: qk.apiKeys() });
    renderPalette(<SearchPalette isOpen onClose={vi.fn()} />);
    const input = screen.getByRole('combobox', { name: /search pages/i });
    fireEvent.change(input, { target: { value: 'CI deploy key' } });
    expect(screen.queryByRole('option', { name: /CI deploy key/i })).toBeNull();

    // The cache is filled after the palette opened — the subscribed observer
    // must pick it up without toggling isOpen (old imperative read could not).
    fireEvent.change(input, { target: { value: 'CI' } });
    queryClient.setQueryData(qk.apiKeys(), [
      { id: 'key_1', name: 'CI deploy key', enabled: true, start: 'sk_live_abc', prefix: 'sk_live' },
    ]);
    const option = await screen.findByRole('option', { name: /CI deploy key/i });
    expect(option).toBeInTheDocument();
    queryClient.removeQueries({ queryKey: qk.apiKeys() });
  });

  it('renders a Radix modal dialog that hides the background from assistive tech (F27/F34)', async () => {
    renderPalette(
      <>
        <div data-testid="palette-background">background page</div>
        <SearchPalette isOpen onClose={vi.fn()} />
      </>,
    );
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    // Radix marks the rest of the page aria-hidden/inert while the modal is open.
    const bg = screen.getByTestId('palette-background');
    expect(bg.closest('[aria-hidden="true"]') ?? (bg.getAttribute('aria-hidden') === 'true' ? bg : null)).not.toBeNull();
  });

  it('maps every option to its keyboard index without indexOf (F19)', async () => {
    renderPalette(<SearchPalette isOpen onClose={vi.fn()} />);
    const input = screen.getByRole('combobox', { name: /search pages/i });
    const enabled = screen.getAllByRole('option');
    expect(enabled.length).toBeGreaterThan(2);
    enabled.forEach((option, index) => {
      expect(option.id).toBe(`${input.getAttribute('aria-controls')}-option-${index}`);
      expect(option).toHaveAttribute('data-index', String(index));
    });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe(enabled[1].id);
  });
});
