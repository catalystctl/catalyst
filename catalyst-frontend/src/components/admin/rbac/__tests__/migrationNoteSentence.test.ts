import { describe, expect, it } from 'vitest';
import type { TFunction } from 'i18next';

import en from '@/i18n/locales/en/admin-access.json';
import enCommon from '@/i18n/locales/en/common.json';
import type { RbacMigrationNote } from '@/services/api/rbac';

import { migrationNoteSentence } from '../migrationNoteSentence';

/** Real English catalog values with {{placeholder}} interpolation. */
function catalogT(): TFunction<'admin-access'> {
  const lookup = (key: string): string => {
    // Handle namespaced keys like "common:roles.moderator".
    const colonIndex = key.indexOf(':');
    const root = colonIndex === -1 ? en : enCommon;
    const path = colonIndex === -1 ? key : key.slice(colonIndex + 1);
    let node: unknown = root;
    for (const part of path.split('.')) {
      if (node === null || typeof node !== 'object') return key;
      node = (node as Record<string, unknown>)[part];
    }
    return typeof node === 'string' ? node : key;
  };
  return ((key: string, options?: Record<string, unknown>) => {
    let text = lookup(key);
    for (const [name, value] of Object.entries(options ?? {})) {
      text = text.replaceAll(`{{${name}}}`, String(value));
    }
    return text;
  }) as unknown as TFunction<'admin-access'>;
}

function note(partial: Partial<RbacMigrationNote> & { kind: string }): RbacMigrationNote {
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

describe('migrationNoteSentence', () => {
  it('renders a plain sentence for unassigned node permissions with friendly labels', () => {
    const sentence = migrationNoteSentence(
      catalogT(),
      note({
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
    );

    expect(sentence).toBe(
      "Role Moderator has node permissions (View nodes, Edit nodes) but isn't assigned to any node, so they don't grant anything. Assign it to nodes in the role editor, or dismiss this note.",
    );
  });

  it('translates seeded role names through roleLabel', () => {
    const sentence = migrationNoteSentence(
      catalogT(),
      note({
        kind: 'rbac-role-node-perms-unassigned',
        roleId: 'role-1',
        role: { id: 'role-1', name: 'administrator' },
        detail: {
          roleName: 'administrator',
          nodePermissions: ['node.read'],
          legacyNodeManage: false,
        },
      }),
    );

    // roleLabel maps "administrator" (any case) to the translated common:roles.administrator.
    expect(sentence).toContain('Role Administrator has node permissions');
    expect(sentence).not.toContain('role-1');
  });

  it('omits the role reference when the note carries no role', () => {
    const sentence = migrationNoteSentence(
      catalogT(),
      note({
        kind: 'rbac-role-node-perms-unassigned',
        detail: { nodePermissions: ['node.read'] },
      }),
    );

    expect(sentence).toBe(
      "A role has node permissions (View nodes) but isn't assigned to any node, so they don't grant anything. Assign it to nodes in the role editor, or dismiss this note.",
    );
  });

  it('never prints a raw roleId when only the id is available', () => {
    const sentence = migrationNoteSentence(
      catalogT(),
      note({
        kind: 'rbac-role-node-perms-unassigned',
        roleId: 'role-raw-id-123',
        detail: { nodePermissions: ['node.read'] },
      }),
    );

    expect(sentence).not.toContain('role-raw-id-123');
    expect(sentence).toBe(
      "A role has node permissions (View nodes) but isn't assigned to any node, so they don't grant anything. Assign it to nodes in the role editor, or dismiss this note.",
    );
  });

  it('never prints a raw userId when only the id is available', () => {
    const sentence = migrationNoteSentence(
      catalogT(),
      note({
        kind: 'rbac-share-quarantined',
        userId: 'user-raw-id-456',
        detail: { shareId: 'share-1', reason: 'system-owner-row' },
      }),
    );

    expect(sentence).not.toContain('user-raw-id-456');
    expect(sentence).toBe('A server share was held back for review instead of being migrated.');
  });

  it('falls back to the raw permission id for values the label catalog does not know', () => {
    const sentence = migrationNoteSentence(
      catalogT(),
      note({
        kind: 'rbac-role-node-perms-unassigned',
        roleId: 'role-1',
        role: { id: 'role-1', name: 'Moderator' },
        detail: { nodePermissions: ['node.read', 'plugin.custom_perm'] },
      }),
    );

    expect(sentence).toContain('(View nodes, plugin.custom_perm)');
  });

  it('uses the legacy wording only when legacyNodeManage is true', () => {
    const withFlag = migrationNoteSentence(
      catalogT(),
      note({
        kind: 'rbac-role-node-perms-unassigned',
        roleId: 'role-1',
        role: { id: 'role-1', name: 'Moderator' },
        detail: { nodePermissions: [], legacyNodeManage: true },
      }),
    );
    expect(withFlag).toContain('(legacy node management access)');

    // Without the flag, an empty permission list must not produce legacy wording.
    const withoutFlag = migrationNoteSentence(
      catalogT(),
      note({
        kind: 'rbac-role-node-perms-unassigned',
        roleId: 'role-1',
        role: { id: 'role-1', name: 'Moderator' },
        detail: { nodePermissions: [], legacyNodeManage: false },
      }),
    );
    expect(withoutFlag).not.toContain('legacy node management access');
  });

  it('renders the cross-role sentence with user and role, omitting either when absent', () => {
    const base = { kind: 'rbac-cross-role-remainder', detail: { targets: [], migratedFrom: [] } };

    expect(
      migrationNoteSentence(
        catalogT(),
        note({
          ...base,
          userId: 'user-1',
          user: { id: 'user-1', username: 'alice', email: 'alice@example.com' },
          roleId: 'role-1',
          role: { id: 'role-1', name: 'alice (personal)' },
        }),
      ),
    ).toBe(
      "alice's access came from several roles at once. It was combined into the personal role alice (personal) so nothing was lost.",
    );

    expect(
      migrationNoteSentence(
        catalogT(),
        note({
          ...base,
          userId: 'user-1',
          user: { id: 'user-1', username: 'alice', email: 'alice@example.com' },
        }),
      ),
    ).toBe(
      "alice's access came from several roles at once. It was combined into one personal role so nothing was lost.",
    );

    expect(migrationNoteSentence(catalogT(), note(base))).toBe(
      'Access from several roles was combined into one personal role so nothing was lost.',
    );
  });

  it('renders the expiry-conflict sentence and omits the role when absent', () => {
    expect(
      migrationNoteSentence(
        catalogT(),
        note({
          kind: 'rbac-grant-expiry-conflict',
          roleId: 'role-1',
          role: { id: 'role-1', name: 'Moderator' },
          detail: { scope: 'node', existingExpiresAt: '2026-02-01', draftExpiresAt: '2026-03-01' },
        }),
      ),
    ).toBe(
      'Role Moderator has two grants for the same target with different expiry dates. The existing expiry was kept. Review the grants in the role editor and set a single expiry, or dismiss this note.',
    );

    expect(
      migrationNoteSentence(catalogT(), note({ kind: 'rbac-grant-expiry-conflict', detail: {} })),
    ).toBe(
      'A role has two grants for the same target with different expiry dates. The existing expiry was kept. Review the grants in the role editor and set a single expiry, or dismiss this note.',
    );
  });

  it('renders the quarantined-share sentence and omits the user when absent', () => {
    expect(
      migrationNoteSentence(
        catalogT(),
        note({
          kind: 'rbac-share-quarantined',
          userId: 'user-1',
          user: { id: 'user-1', username: 'alice', email: 'alice@example.com' },
          detail: { shareId: 'share-1', reason: 'system-owner-row' },
        }),
      ),
    ).toBe('A server share for alice was held back for review instead of being migrated.');

    expect(
      migrationNoteSentence(catalogT(), note({ kind: 'rbac-share-quarantined', detail: {} })),
    ).toBe('A server share was held back for review instead of being migrated.');
  });

  it('returns null for unknown note kinds so the caller can show the raw title', () => {
    expect(
      migrationNoteSentence(catalogT(), note({ kind: 'rbac-future-kind', detail: {} })),
    ).toBeNull();
  });
});
