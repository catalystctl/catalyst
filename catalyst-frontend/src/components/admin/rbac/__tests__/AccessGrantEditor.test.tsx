import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';

import type { AccessGrant, AccessGrantEditorProps } from '../types';
import { AccessGrantEditor } from '../AccessGrantEditor';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key}|${JSON.stringify(options)}` : key,
  }),
}));

const nodes = [
  { id: 'node-a', name: 'Alpha', hostname: 'alpha.example' },
  { id: 'node-b', name: 'Bravo', hostname: 'bravo.example' },
];
const servers = [
  { id: 'server-a', name: 'Survival', nodeId: 'node-a', nodeName: 'Alpha' },
  { id: 'server-b', name: 'Creative', nodeId: 'node-b', nodeName: 'Bravo' },
];

const viewer = [
  'server.read',
  'console.read',
  'file.read',
  'backup.read',
  'database.read',
  'alert.read',
];
const operator = [
  ...viewer,
  'server.start',
  'server.stop',
  'server.kill',
  'console.write',
  'file.write',
  'backup.create',
  'backup.download',
  'server.schedule',
];
const canManage = [
  'node.read',
  'node.view_stats',
  'node.update',
  'node.manage_allocation',
  'node.agent_control',
  'node.create_servers',
];

function grant(
  scope: AccessGrant['scope'],
  permissions: string[],
  target: string | null = null,
): AccessGrant {
  return {
    scope,
    nodeId: scope === 'node' || scope === 'node_servers' ? target : null,
    serverId: scope === 'server' ? target : null,
    permissions,
    expiresAt: null,
  };
}

afterEach(cleanup);

function renderEditor(initial: AccessGrant[] = [], props: Partial<AccessGrantEditorProps> = {}) {
  const onChange = vi.fn();
  function Harness() {
    const [value, setValue] = useState(initial);
    return (
      <AccessGrantEditor
        value={value}
        nodes={nodes}
        servers={servers}
        {...props}
        onChange={(next) => {
          onChange(next);
          setValue(next);
        }}
      />
    );
  }
  render(<Harness />);
  return { onChange };
}

function lastGrants(onChange: ReturnType<typeof vi.fn>): AccessGrant[] {
  const calls = onChange.mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  return calls[calls.length - 1][0] as AccessGrant[];
}

describe('AccessGrantEditor', () => {
  it('always renders three independent sections and keeps node management separate from server grants', () => {
    const { onChange } = renderEditor([
      grant('panel', ['user.read']),
      grant('node', ['node.read', 'node.view_stats'], 'node-a'),
      grant('server', viewer, 'server-a'),
    ]);

    expect(screen.getByTestId('panel-section')).toBeInTheDocument();
    expect(screen.getByTestId('nodes-section')).toBeInTheDocument();
    expect(screen.getByTestId('servers-section')).toBeInTheDocument();
    expect(screen.getByText('rbac.nodes.independenceNote')).toBeInTheDocument();

    const nodeRow = screen.getByTestId('node-row-node-a');
    fireEvent.click(within(nodeRow).getByRole('button', { name: 'rbac.levels.canManage' }));

    const next = lastGrants(onChange);
    expect(next.find((entry) => entry.scope === 'node')?.permissions).toEqual(canManage);
    expect(next.some((entry) => entry.scope === 'node_servers')).toBe(false);
    expect(next.find((entry) => entry.scope === 'server')?.permissions).toEqual(viewer);
    expect(next.find((entry) => entry.scope === 'panel')?.permissions).toEqual(['user.read']);
  });

  it('applies panel View/Edit presets and edits exact custom checkboxes', () => {
    const { onChange } = renderEditor();
    const group = screen.getByTestId('panel-group-usersRoles');

    fireEvent.click(within(group).getByRole('button', { name: 'rbac.levels.view' }));
    expect(lastGrants(onChange).find((entry) => entry.scope === 'panel')?.permissions).toEqual([
      'user.read',
      'role.read',
    ]);

    fireEvent.click(within(group).getByRole('button', { name: 'rbac.levels.edit' }));
    expect(lastGrants(onChange).find((entry) => entry.scope === 'panel')?.permissions).toEqual(
      expect.arrayContaining(['user.read', 'role.read', 'user.create', 'role.delete']),
    );

    fireEvent.click(within(group).getByRole('button', { name: 'rbac.levels.custom' }));
    const customCheckbox = within(group).getByRole('checkbox', { name: /user\.ban/ });
    fireEvent.click(customCheckbox);
    const customGrant = lastGrants(onChange).find((entry) => entry.scope === 'panel');
    expect(customGrant?.permissions).not.toContain('user.ban');
    expect(customGrant?.permissions).toContain('user.read');
    expect(customGrant?.permissions).not.toContain('template.read');
  });

  it('edits servers-on-node independently and supports exact server custom permissions', () => {
    const { onChange } = renderEditor([
      grant('node', canManage, 'node-a'),
      grant('node_servers', viewer, 'node-a'),
    ]);
    const row = screen.getByTestId('node-row-node-a');

    fireEvent.click(within(row).getByRole('button', { name: 'rbac.levels.operator' }));
    let next = lastGrants(onChange);
    expect(next.find((entry) => entry.scope === 'node')?.permissions).toEqual(canManage);
    expect(next.find((entry) => entry.scope === 'node_servers')?.permissions).toEqual(operator);

    const serverGroup = within(row).getByRole('group', { name: /rbac\.nodes\.serversOnNode/ });
    fireEvent.click(within(serverGroup).getByRole('button', { name: 'rbac.levels.custom' }));
    fireEvent.click(within(row).getByRole('checkbox', { name: /server\.delete/ }));
    next = lastGrants(onChange);
    expect(next.find((entry) => entry.scope === 'node_servers')?.permissions).toContain(
      'server.delete',
    );
    expect(next.find((entry) => entry.scope === 'node')?.permissions).toEqual(canManage);
  });

  it('adds and removes local node and server target rows', () => {
    renderEditor();

    fireEvent.change(screen.getByLabelText('rbac.nodes.addLabel'), { target: { value: 'node-a' } });
    fireEvent.click(screen.getByTestId('add-node-row'));
    expect(screen.getByTestId('node-row-node-a')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('remove-node-node-a'));
    expect(screen.queryByTestId('node-row-node-a')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('rbac.servers.addLabel'), {
      target: { value: 'server-a' },
    });
    fireEvent.click(screen.getByTestId('add-server-row'));
    expect(screen.getByTestId('server-row-server-a')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('remove-server-server-a'));
    expect(screen.queryByTestId('server-row-server-a')).not.toBeInTheDocument();
  });

  it('keeps all-target node-server grants in Nodes and direct server edits independent', () => {
    const { onChange } = renderEditor([
      grant('node_servers', viewer, null),
      grant('server', viewer, 'server-a'),
    ]);

    expect(screen.getByTestId('all-server-access-note')).toBeInTheDocument();
    expect(screen.queryByTestId('server-row-all')).not.toBeInTheDocument();
    const allNodesRow = screen.getByTestId('node-row-all');
    fireEvent.click(within(allNodesRow).getByRole('button', { name: 'rbac.levels.operator' }));
    let next = lastGrants(onChange);
    expect(next.find((entry) => entry.scope === 'node_servers')?.permissions).toEqual(operator);
    expect(next.find((entry) => entry.scope === 'server')?.permissions).toEqual(viewer);

    const directRow = screen.getByTestId('server-row-server-a');
    fireEvent.click(within(directRow).getByRole('button', { name: 'rbac.levels.fullControl' }));
    next = lastGrants(onChange);
    expect(next.find((entry) => entry.scope === 'node_servers')?.permissions).toEqual(operator);
    expect(next.find((entry) => entry.scope === 'server')?.permissions).toContain('server.share');
  });

  it('warns when direct server access overlaps node-server access, but not for node management alone', () => {
    const { unmount } = render(
      <AccessGrantEditor
        value={[grant('node_servers', viewer, 'node-a'), grant('server', operator, 'server-a')]}
        nodes={nodes}
        servers={servers}
        onChange={vi.fn()}
      />,
    );
    expect(screen.getByTestId('server-overlap-warning')).toBeInTheDocument();
    expect(screen.getByText(/rbac\.overlap\.description/).textContent).toContain('Survival');
    unmount();

    renderEditor([grant('node', canManage, 'node-a'), grant('server', viewer, 'server-a')]);
    expect(screen.queryByTestId('server-overlap-warning')).not.toBeInTheDocument();
  });

  it('disables editing controls while leaving the explanation visible', () => {
    renderEditor([], { disabled: true });
    expect(screen.getByTestId('add-node-row')).toBeDisabled();
    expect(screen.getByTestId('add-server-row')).toBeDisabled();
    expect(screen.getByTestId('summary-section')).toBeInTheDocument();
    const group = screen.getByTestId('panel-group-usersRoles');
    expect(within(group).getByRole('button', { name: 'rbac.levels.view' })).toBeDisabled();
  });

  it('states the node/server independence idea exactly once across the dialog', () => {
    renderEditor();

    // The Nodes section keeps its independence note.
    expect(screen.getByText('rbac.nodes.independenceNote')).toBeInTheDocument();

    // The servers section no longer repeats an additive note.
    expect(screen.queryByText('rbac.servers.additiveNote')).not.toBeInTheDocument();

    // The summary section no longer repeats the node-management note.
    expect(screen.queryByText('rbac.summary.nodeManagementNote')).not.toBeInTheDocument();
  });
});
