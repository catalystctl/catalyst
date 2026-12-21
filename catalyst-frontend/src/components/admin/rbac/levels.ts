/** Canonical RBAC level sets and pure access-rule helpers. */

import type { AccessGrant } from './types';

export interface PanelGroupDefinition {
  id: string;
  universe: readonly string[];
  view: readonly string[];
  edit: readonly string[];
}

export interface LevelDefinition {
  id: string;
  permissions: readonly string[];
}

export const PANEL_PERMISSION_VALUES = [
  'user.read',
  'user.create',
  'user.update',
  'user.delete',
  'user.ban',
  'user.unban',
  'user.set_roles',
  'role.read',
  'role.create',
  'role.update',
  'role.delete',
  'template.read',
  'template.create',
  'template.update',
  'template.delete',
  'location.read',
  'location.create',
  'location.update',
  'location.delete',
  'apikey.read',
  'apikey.write',
  'apikey.read_all',
  'node.create',
  'node.grant_access',
  'server.create',
  'settings.read',
  'settings.write',
  'diagnostics.download',
  'migration.manage',
  'update.trigger',
] as const;

export const NODE_PERMISSION_VALUES = [
  'node.read',
  'node.view_stats',
  'node.update',
  'node.delete',
  'node.agent_control',
  'node.manage_allocation',
  'node.create_servers',
] as const;

export const SERVER_PERMISSION_VALUES = [
  'server.read',
  'server.start',
  'server.stop',
  'server.kill',
  'server.install',
  'server.reinstall',
  'server.rebuild',
  'server.update',
  'server.startup',
  'server.resources',
  'server.network',
  'server.storage',
  'server.archive',
  'server.migrate',
  'server.transfer',
  'server.delete',
  'server.schedule',
  'server.clone',
  'server.suspend',
  'server.share',
  'console.read',
  'console.write',
  'file.read',
  'file.write',
  'backup.read',
  'backup.create',
  'backup.restore',
  'backup.delete',
  'backup.download',
  'backup.pin',
  'database.read',
  'database.create',
  'database.rotate',
  'database.delete',
  'alert.read',
  'alert.create',
  'alert.update',
  'alert.delete',
  'mods.manage',
  'plugins.manage',
] as const;

export const PANEL_GROUPS: readonly PanelGroupDefinition[] = [
  {
    id: 'usersRoles',
    universe: [
      'user.read',
      'user.create',
      'user.update',
      'user.delete',
      'user.ban',
      'user.unban',
      'user.set_roles',
      'role.read',
      'role.create',
      'role.update',
      'role.delete',
    ],
    view: ['user.read', 'role.read'],
    edit: [
      'user.read',
      'role.read',
      'user.create',
      'user.update',
      'user.delete',
      'user.ban',
      'user.unban',
      'user.set_roles',
      'role.create',
      'role.update',
      'role.delete',
    ],
  },
  {
    id: 'templates',
    universe: ['template.read', 'template.create', 'template.update', 'template.delete'],
    view: ['template.read'],
    edit: ['template.read', 'template.create', 'template.update', 'template.delete'],
  },
  {
    id: 'locations',
    universe: ['location.read', 'location.create', 'location.update', 'location.delete'],
    view: ['location.read'],
    edit: ['location.read', 'location.create', 'location.update', 'location.delete'],
  },
  {
    id: 'apiKeys',
    universe: ['apikey.read', 'apikey.write'],
    view: ['apikey.read'],
    edit: ['apikey.read', 'apikey.write'],
  },
  {
    id: 'settingsLogs',
    universe: ['settings.read', 'settings.write'],
    view: ['settings.read'],
    edit: ['settings.read', 'settings.write'],
  },
];

export const PANEL_TOGGLES = [
  'node.create',
  'server.create',
  'node.grant_access',
  'apikey.read_all',
  'diagnostics.download',
  'migration.manage',
  'update.trigger',
] as const;

export const NODE_LEVELS: readonly LevelDefinition[] = [
  { id: 'off', permissions: [] },
  { id: 'can_view', permissions: ['node.read', 'node.view_stats'] },
  {
    id: 'can_manage',
    permissions: [
      'node.read',
      'node.view_stats',
      'node.update',
      'node.manage_allocation',
      'node.agent_control',
      'node.create_servers',
    ],
  },
];

export const VIEWER_PERMISSIONS = [
  'server.read',
  'console.read',
  'file.read',
  'backup.read',
  'database.read',
  'alert.read',
] as const;
export const OPERATOR_PERMISSIONS = [
  ...VIEWER_PERMISSIONS,
  'server.start',
  'server.stop',
  'server.kill',
  'console.write',
  'file.write',
  'backup.create',
  'backup.download',
  'server.schedule',
] as const;
export const MANAGER_EXCLUDED: readonly string[] = [
  'server.delete',
  'server.transfer',
  'server.migrate',
  'server.suspend',
  'server.archive',
  'server.share',
];
export const MANAGER_PERMISSIONS = SERVER_PERMISSION_VALUES.filter(
  (permission) => !MANAGER_EXCLUDED.includes(permission),
);
export const SERVER_LEVELS: readonly LevelDefinition[] = [
  { id: 'off', permissions: [] },
  { id: 'viewer', permissions: VIEWER_PERMISSIONS },
  { id: 'operator', permissions: OPERATOR_PERMISSIONS },
  { id: 'manager', permissions: MANAGER_PERMISSIONS },
  { id: 'full', permissions: SERVER_PERMISSION_VALUES },
];

export function samePermissions(left: readonly string[], right: readonly string[]): boolean {
  const a = new Set(left);
  const b = new Set(right);
  return a.size === b.size && [...a].every((permission) => b.has(permission));
}

export function detectLevel(
  permissions: readonly string[],
  levels: readonly { id: string; permissions: readonly string[] }[],
): string {
  return levels.find((level) => samePermissions(level.permissions, permissions))?.id ?? 'custom';
}

/** Powerful panel grants have protected-account consequences; settings.read is deliberately absent. */
export const PROTECTED_PANEL_PERMISSIONS = [
  '*',
  'role.update',
  'user.set_roles',
  'settings.write',
] as const;

export function protectedPanelPermissions(
  grants: readonly Pick<AccessGrant, 'scope' | 'permissions'>[],
): string[] {
  return [
    ...new Set(
      grants
        .filter((grant) => grant.scope === 'panel')
        .flatMap((grant) => grant.permissions)
        .filter((permission) =>
          (PROTECTED_PANEL_PERMISSIONS as readonly string[]).includes(permission),
        ),
    ),
  ];
}

export function hasProtectedPanelAccess(
  grants: readonly Pick<AccessGrant, 'scope' | 'permissions'>[],
): boolean {
  return protectedPanelPermissions(grants).length > 0;
}

export function hasSuperuserGrant(
  grants: readonly Pick<AccessGrant, 'scope' | 'permissions'>[],
): boolean {
  return grants.some((grant) => grant.scope === 'panel' && grant.permissions.includes('*'));
}
