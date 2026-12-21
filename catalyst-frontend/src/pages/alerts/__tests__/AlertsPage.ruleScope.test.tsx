/**
 * Alert rule wizard ⇄ API scope contract (issue #383).
 *
 * The admin wizard used to default to `resource_threshold` + `global`, a pair
 * `POST /api/alert-rules` always rejected, and it offered target scopes the
 * evaluator cannot resolve. The wizard now derives its default and its target
 * choices from the same compatibility matrix the API validates with, and flags
 * stored rules the evaluator skips.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const h = vi.hoisted(() => ({
  createRule: vi.fn(),
  rules: [] as any[],
  servers: [
    { id: 'server-1', name: 'survival' },
    { id: 'server-2', name: 'creative' },
  ] as any[],
  nodes: [{ id: 'node-1', name: 'node one' }] as any[],
  permissions: ['*'] as string[],
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: any) => {
      if (!values) return key;
      const rendered = Object.entries(values)
        .map(([name, value]) => `${name}=${value}`)
        .join(',');
      return `${key}(${rendered})`;
    },
    i18n: { language: 'en' },
  }),
}));

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, getItemKey }: any) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ index, key: getItemKey(index), start: index * 96 })),
    getTotalSize: () => count * 96,
    measureElement: vi.fn(),
  }),
}));

vi.mock('../../../services/api/alerts', () => ({
  alertsApi: {
    list: async () => ({ alerts: [], pagination: {} }),
    statsScoped: async () => ({ total: 0, unresolved: 0, bySeverity: {}, byType: {} }),
    resolve: vi.fn(),
    bulkResolve: vi.fn(),
    createRule: h.createRule,
    updateRule: vi.fn(),
    deleteRule: vi.fn(),
  },
}));

vi.mock('../../../hooks/useAlertRules', () => ({
  useAlertRules: () => ({ data: h.rules }),
}));

vi.mock('../../../hooks/useNodes', () => ({ useNodes: () => ({ data: h.nodes }) }));
vi.mock('../../../hooks/useServers', () => ({ useServers: () => ({ data: h.servers }) }));
vi.mock('../../../hooks/useStreamAwareInterval', () => ({
  useStreamAwareInterval: () => false,
}));

vi.mock('../../../stores/authStore', () => ({
  useAuthStore: (selector: any) => selector({ user: { id: 'admin-1' } }),
}));
vi.mock('../../../hooks/useEffectiveAccess', () => ({
  useEffectiveAccess: () => ({
    check: (required: readonly string[]) =>
      h.permissions.includes('*') || required.some((permission) => h.permissions.includes(permission)),
  }),
}));

vi.mock('../../../utils/notify', () => ({
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
}));

import AlertsPage from '../AlertsPage';

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AlertsPage scope="all" showAdminTargets />
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

async function openCreateModal() {
  fireEvent.click(await screen.findByRole('button', { name: /page\.createRule/ }));
  await screen.findByText('ruleModal.createTitle');
}

const typeSelect = () => screen.getByLabelText('ruleModal.ruleType') as HTMLSelectElement;
const targetSelect = () => screen.getByLabelText('ruleModal.target') as HTMLSelectElement;
const targetIdSelect = () => screen.getByLabelText('ruleModal.targetId') as HTMLSelectElement;
const optionValues = (select: HTMLSelectElement) =>
  Array.from(select.querySelectorAll('option')).map((option) => option.value);

const saveButton = () =>
  screen.getByRole('button', { name: /ruleModal\.(create|creating|save|saving)/ });

function nameRule(name = 'High CPU') {
  fireEvent.change(screen.getByPlaceholderText('ruleModal.namePlaceholder'), {
    target: { value: name },
  });
}

beforeEach(() => {
  h.createRule.mockReset();
  h.createRule.mockResolvedValue({ id: 'rule-new' });
  h.rules = [];
  h.permissions = ['*'];
});

afterEach(cleanup);

describe('alert rule wizard defaults', () => {
  it('defaults to a scope the API accepts (resource threshold + server, not global)', async () => {
    renderPage();
    await openCreateModal();

    expect(typeSelect().value).toBe('resource_threshold');
    expect(targetSelect().value).toBe('server');
    // `global` is not offered: no fleet-wide aggregation exists for thresholds.
    expect(optionValues(targetSelect())).toEqual(['server', 'node']);
  });

  it('switches to a compatible default when the type changes', async () => {
    renderPage();
    await openCreateModal();

    fireEvent.change(typeSelect(), { target: { value: 'node_offline' } });
    expect(targetSelect().value).toBe('global');
    expect(optionValues(targetSelect())).toEqual(['server', 'node', 'global']);

    // Back to a type without a global scope: the pair must not stay invalid.
    fireEvent.change(typeSelect(), { target: { value: 'resource_threshold' } });
    expect(targetSelect().value).toBe('server');
    expect(optionValues(targetSelect())).not.toContain('global');
  });

  it('refuses to submit until the selected type has a resolvable target', async () => {
    renderPage();
    await openCreateModal();
    nameRule();
    // resource_threshold + server needs a server pick.
    expect(saveButton()).toBeDisabled();

    fireEvent.change(targetIdSelect(), { target: { value: 'server-1' } });
    await waitFor(() => expect(saveButton()).toBeEnabled());
  });

  it('creates a resource threshold rule scoped to the chosen server', async () => {
    renderPage();
    await openCreateModal();
    nameRule('CPU watch');
    fireEvent.change(targetIdSelect(), { target: { value: 'server-2' } });
    fireEvent.click(saveButton());

    await waitFor(() => expect(h.createRule).toHaveBeenCalledTimes(1));
    expect(h.createRule.mock.calls[0][0]).toMatchObject({
      name: 'CPU watch',
      type: 'resource_threshold',
      target: 'server',
      targetId: 'server-2',
    });
  });

  it('creates a global node_offline rule the API accepts', async () => {
    renderPage();
    await openCreateModal();
    nameRule('Node down');
    fireEvent.change(typeSelect(), { target: { value: 'node_offline' } });
    fireEvent.click(saveButton());

    await waitFor(() => expect(h.createRule).toHaveBeenCalledTimes(1));
    expect(h.createRule.mock.calls[0][0]).toMatchObject({
      type: 'node_offline',
      target: 'global',
      targetId: null,
    });
  });

  it('uses alert.update rather than alert.create for edit target choices', async () => {
    h.permissions = ['alert.update'];
    h.rules = [
      {
        id: 'rule-edit',
        userId: 'admin-1',
        name: 'Editable server rule',
        enabled: true,
        target: 'server',
        targetId: 'server-1',
        type: 'resource_threshold',
        conditions: {},
        actions: {},
        scopeSupported: true,
        scopeIssue: null,
      },
    ];
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'common:actions.edit' }));
    expect(await screen.findAllByText('ruleModal.editTitle')).not.toHaveLength(0);
    expect(optionValues(targetIdSelect())).toContain('server-1');
  });

  it('hides rule creation from a settings.read-only viewer', async () => {
    h.permissions = ['settings.read'];
    renderPage();
    expect(screen.queryByRole('button', { name: /page\.createRule/ })).not.toBeInTheDocument();
  });

  it('does not let settings.write imply alert.create on a server', async () => {
    h.permissions = ['settings.write'];
    renderPage();
    await openCreateModal();
    nameRule();
    expect(optionValues(targetIdSelect())).toEqual(['']);
    expect(saveButton()).toBeDisabled();
  });
});

describe('stored rules with an unresolvable scope', () => {
  it('flags them next to the rule instead of leaving a silent no-op', async () => {
    const issue = 'Alert type "node_offline" scoped to "server" requires a targetId';
    h.rules = [
      {
        id: 'rule-legacy',
        name: 'node offline per server',
        enabled: true,
        target: 'server',
        targetId: null,
        type: 'node_offline',
        conditions: {},
        actions: {},
        scopeSupported: false,
        scopeIssue: issue,
      },
    ];
    renderPage();

    const warning = await screen.findByTestId('rule-scope-warning');
    expect(warning).toHaveTextContent('ruleRow.scopeUnsupported');
    // The visible hint is translated; the backend's reason rides in the tooltip.
    const hint = screen.getByText('ruleRow.scopeUnsupportedHint');
    expect(hint).toHaveAttribute('title', issue);
  });

  it('leaves a resolvable rule unmarked', async () => {
    h.rules = [
      {
        id: 'rule-ok',
        name: 'watch node one',
        enabled: true,
        target: 'node',
        targetId: 'node-1',
        type: 'node_offline',
        conditions: {},
        actions: {},
        scopeSupported: true,
        scopeIssue: null,
      },
    ];
    renderPage();

    expect(await screen.findByText('watch node one')).toBeInTheDocument();
    expect(screen.queryByTestId('rule-scope-warning')).toBeNull();
  });
});