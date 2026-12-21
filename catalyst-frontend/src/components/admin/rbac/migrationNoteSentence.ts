import type { TFunction } from 'i18next';

import type { RbacMigrationNote } from '@/services/api/rbac';
import { roleLabel } from '@/utils/constants';

import { rbacPermissionLabel } from './permissionLabels';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    : [];
}

/**
 * Plain-language sentence for a migration review note, or null when the note
 * kind has no known sentence (the caller then shows the raw kind title).
 *
 * The permission id is passed as the supplied label so values the label
 * catalog does not know (plugin permissions) fall back to the raw id instead
 * of a title-cased guess. Actor names are omitted from the sentence when the
 * note carries no user or role; raw userId/roleId values are never printed.
 * Seeded role names are translated through roleLabel.
 */
export function migrationNoteSentence(
  t: TFunction<'admin-access'>,
  note: RbacMigrationNote,
): string | null {
  const detail = asRecord(note.detail);
  const userName = note.user?.username || note.user?.email || null;
  const detailRoleName = typeof detail?.roleName === 'string' ? detail.roleName : null;
  const rawRoleName = note.role?.name || detailRoleName || null;
  const roleName = rawRoleName ? roleLabel(t, rawRoleName) : null;

  switch (note.kind) {
    case 'rbac-role-node-perms-unassigned': {
      const labels = stringList(detail?.nodePermissions).map((permission) =>
        rbacPermissionLabel(t, permission, permission),
      );
      const permissions =
        detail?.legacyNodeManage === true
          ? t('rbac.migrationReview.sentences.legacyNodeAccess')
          : labels.join(', ');
      return roleName
        ? t('rbac.migrationReview.sentences.unassignedNode', { role: roleName, permissions })
        : t('rbac.migrationReview.sentences.unassignedNodeNoRole', { permissions });
    }
    case 'rbac-cross-role-remainder': {
      if (userName && roleName) {
        return t('rbac.migrationReview.sentences.crossRoleUserRole', {
          user: userName,
          role: roleName,
        });
      }
      if (userName) return t('rbac.migrationReview.sentences.crossRoleUser', { user: userName });
      if (roleName) return t('rbac.migrationReview.sentences.crossRoleRole', { role: roleName });
      return t('rbac.migrationReview.sentences.crossRole');
    }
    case 'rbac-grant-expiry-conflict':
      return roleName
        ? t('rbac.migrationReview.sentences.expiryConflict', { role: roleName })
        : t('rbac.migrationReview.sentences.expiryConflictNoRole');
    case 'rbac-share-quarantined':
      return userName
        ? t('rbac.migrationReview.sentences.quarantinedShare', { user: userName })
        : t('rbac.migrationReview.sentences.quarantinedShareNoUser');
    default:
      return null;
  }
}
