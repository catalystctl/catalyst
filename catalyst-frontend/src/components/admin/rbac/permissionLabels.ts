import type { TFunction } from 'i18next';

import { formatPermission } from '@/pages/admin/role-creator/permissionLabels';
import { detectLevel } from './levels';

/** Localized permission label with the new canonical RBAC values added. */
export function rbacPermissionLabel(
  t: TFunction<'admin-access'>,
  permission: string,
  suppliedLabel?: string,
): string {
  switch (permission) {
    case 'apikey.read_all':
      return t('rbac.permissions.apikeyReadAll');
    case 'node.grant_access':
      return t('rbac.permissions.nodeGrantAccess');
    case 'node.create_servers':
      return t('rbac.permissions.nodeCreateServers');
    case 'settings.read':
      return t('rbac.permissions.settingsRead');
    case 'settings.write':
      return t('rbac.permissions.settingsWrite');
    case 'server.share':
      return t('rbac.permissions.serverShare');
    case '*':
      return t('rbac.permissions.superuser');
    default:
      return formatPermission(t, permission, suppliedLabel);
  }
}

export function rbacLevelLabel(
  t: TFunction<'admin-access'>,
  family: 'panel' | 'node' | 'server',
  id: string,
): string {
  if (id === 'off' || id === 'none') return t('rbac.levels.off');
  if (id === 'custom') return t('rbac.levels.custom');
  if (family === 'panel') {
    if (id === 'view') return t('rbac.levels.view');
    if (id === 'edit') return t('rbac.levels.edit');
    return id;
  }
  if (family === 'node') {
    if (id === 'can_view') return t('rbac.levels.canView');
    if (id === 'can_manage') return t('rbac.levels.canManage');
    return id;
  }
  switch (id) {
    case 'viewer':
      return t('rbac.levels.viewer');
    case 'operator':
      return t('rbac.levels.operator');
    case 'manager':
      return t('rbac.levels.manager');
    case 'full':
      return t('rbac.levels.fullControl');
    default:
      return id;
  }
}

export function rbacPermissionSetLabel(
  t: TFunction<'admin-access'>,
  family: 'panel' | 'node' | 'server',
  permissions: readonly string[],
  levels: readonly { id: string; permissions: readonly string[] }[],
): string {
  const id = detectLevel(permissions, levels);
  return id === 'custom'
    ? t('rbac.levels.customCount', { count: new Set(permissions).size })
    : rbacLevelLabel(t, family, id);
}
