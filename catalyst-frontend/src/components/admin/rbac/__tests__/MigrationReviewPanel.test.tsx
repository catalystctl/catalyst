import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TFunction } from 'i18next';

import en from '@/i18n/locales/en/admin-access.json';
import enCommon from '@/i18n/locales/en/common.json';
import type { RbacMigrationNote, RbacQuarantinedShare } from '@/services/api/rbac';

const api = vi.hoisted(() => ({
  getMigrationStatus: vi.fn(),
  getMigrationReview: vi.fn(),
  getMigrationPlan: vi.fn(),
  applyMigration: vi.fn(),
  dismissMigrationNote: vi.fn(),
  restoreQuarantinedShare: vi.fn(),
  discardQuarantinedShare: vi.fn(),
}));

vi.mock('@/services/api/rbac', () => ({ rbacApi: api }));
vi.mock('@/hooks/useApiKeys', () => ({
  useMyPermissions: () => ({ data: ['*'] }),
}));
vi.mock('@/utils/notify', () => ({ notifyError: vi.fn(), notifySuccess: vi.fn() }));
vi.mock('@/i18n/api-errors', () => ({ getApiErrorCode: vi.fn() }));

/** Real English catalog values with {{placeholder}} interpolation. */
function lookup(key: string): string {
  const colonIndex = key.indexOf(':');
  const root = colonIndex === -1 ? en : enCommon;
  const path = colonIndex === -1 ? key : key.slice(colonIndex + 1);
  let node: unknown = root;
  for (const part of path.split('.')) {
    if (node === null || typeof node !== 'object') return key;
    node = (node as Record<string, unknown>)[part];
  }
  return typeof node === 'string' ? node : key;
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: ((key: string, options?: Record<string, unknown>) => {
      let text = lookup(key);
      for (const [name, value] of Object.entries(options ?? {})) {
        text = text.replaceAll(`{{${name}}}`, String(value));
      }
      return text;
    }) as unknown as TFunction<'admin-access'>,
  }),
}));

import { MigrationReviewPanel } from '../MigrationReviewPanel';

function makeNote(partial: Partial<RbacMigrationNote> & { kind: string }): RbacMigrationNote {
  return {
    id: 'note-1',
    userId: null,
    roleId: null,
    detail: null,
    createdAt: '2026-01-01T00:00:00Z',
    dismissed: false,
    ...partial,
  };
}

function makeQuarantine(
  partial: Partial<RbacQuarantinedShare>,
): RbacQuarantinedShare {
  return {
    id: 'quarantine-1',
    originalShareId: 'share-1',
    userId: 'user-1',
    serverId: 'server-1',
    permissions: ['server.read', 'server.start'],
    grantedById: 'admin-1',
    systemOwnerGrant: false,
    reason: 'system-owner-row',
    detail: null,
    originalCreatedAt: '2025-06-01T00:00:00Z',
    originalUpdatedAt: '2025-06-02T00:00:00Z',
    createdAt: '2026-01-01T00:00:00Z',
    user: { id: 'user-1', username: 'alice', email: 'alice@example.com' },
    server: { id: 'server-1', name: 'Survival' },
    ...partial,
  };
}

function renderPanel(
  notes: RbacMigrationNote[],
  quarantines: RbacQuarantinedShare[] = [],
) {
  api.getMigrationStatus.mockResolvedValue({
    active: true,
    version: 1,
    currentChecksum: 'checksum-123',
  });
  api.getMigrationReview.mockResolvedValue({ notes, quarantines });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MigrationReviewPanel />
    </QueryClientProvider>,
  );
}

afterEach(cleanup);

describe('MigrationReviewPanel', () => {
  it('renders a plain sentence per note and keeps the raw JSON behind a toggle', async () => {
    renderPanel([
      makeNote({
        id: 'note-1',
        kind: 'rbac-role-node-perms-unassigned',
        roleId: 'role-1',
        role: { id: 'role-1', name: 'Moderator' },
        detail: {
          roleId: 'role-1',
          roleName: 'Moderator',
          nodePermissions: ['node.read', 'node.update'],
          legacyNodeManage: false,
        },
      }),
    ]);

    const note = await screen.findByTestId('rbac-migration-note-note-1');
    expect(note.textContent).toContain(
      "Role Moderator has node permissions (View nodes, Edit nodes) but isn't assigned to any node",
    );
    // No raw JSON dump and no "User: ... | Role: ..." context line by default.
    expect(note.textContent).not.toContain('nodePermissions');
    expect(note.textContent).not.toContain('User:');

    const toggle = within(note).getByTestId('rbac-migration-note-details-note-1-toggle');
    expect(toggle.textContent).toContain('Technical details');
    fireEvent.click(toggle);
    expect(note.textContent).toContain('nodePermissions');
  });

  it('falls back to the raw kind title for unknown note kinds', async () => {
    renderPanel([makeNote({ id: 'note-9', kind: 'rbac-future-kind', detail: { some: 'data' } })]);

    const note = await screen.findByTestId('rbac-migration-note-note-9');
    expect(note.textContent).toContain('rbac-future-kind');
    expect(note.textContent).not.toContain('some');
    fireEvent.click(within(note).getByTestId('rbac-migration-note-details-note-9-toggle'));
    expect(note.textContent).toContain('some');
  });

  it('shows composed quarantine fields in Technical details when detail is null', async () => {
    renderPanel([], [makeQuarantine({ detail: null })]);

    const row = await screen.findByTestId('rbac-migration-quarantine-quarantine-1');

    // The toggle must be present even though the backend never writes detail.
    const toggle = within(row).getByTestId(
      'rbac-migration-quarantine-details-quarantine-1-toggle',
    );
    expect(toggle).toBeInTheDocument();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    // The composed object surfaces the fields the backend stores on the row.
    expect(row.textContent).toContain('originalShareId');
    expect(row.textContent).toContain('share-1');
    expect(row.textContent).toContain('grantedById');
    expect(row.textContent).toContain('admin-1');
    expect(row.textContent).toContain('systemOwnerGrant');
    expect(row.textContent).toContain('originalCreatedAt');
    expect(row.textContent).toContain('originalUpdatedAt');
  });

  it('renders quarantine permission badges with translated labels and maps known reason codes', async () => {
    renderPanel([], [makeQuarantine({ reason: 'system-owner-row' })]);

    const row = await screen.findByTestId('rbac-migration-quarantine-quarantine-1');

    // Known reason code is translated to a plain-language sentence.
    expect(row.textContent).toContain(
      'The server owner already has full access, so this share was redundant.',
    );
    expect(row.textContent).not.toContain('system-owner-row');

    // Permission badges use translated labels, not raw ids.
    expect(within(row).getByText('View servers')).toBeInTheDocument();
    expect(within(row).getByText('Start servers')).toBeInTheDocument();
    expect(within(row).queryByText('server.read')).toBeNull();
    expect(within(row).queryByText('server.start')).toBeNull();
  });

  it('falls back to the raw reason code for unknown codes', async () => {
    renderPanel([], [makeQuarantine({ reason: 'future-reason-code' })]);

    const row = await screen.findByTestId('rbac-migration-quarantine-quarantine-1');
    expect(row.textContent).toContain('future-reason-code');
  });
});
