/**
 * UI levels as exact permission sets, plus level detection and plain-English
 * summary DATA (the i18n'd strings are rendered by the frontend from this
 * data; this module stays zero-DB and zero-framework).
 *
 * Panel rows: Off / View / Edit per group. Node itself: Can view / Can
 * manage. Servers: Viewer / Operator / Manager / Full control. "Custom" is
 * never a level — a set matching no level exactly is reported as
 * Custom (n).
 */

import type { GrantScope } from './types.js';
import {
  NODE_PERMISSIONS,
  PANEL_PERMISSIONS,
  SERVER_PERMISSIONS,
} from './vocabulary.js';

export interface LevelDefinition {
  id: string;
  label: string;
  permissions: readonly string[];
}

// ---------------------------------------------------------------------------
// Panel levels (Off / View / Edit per group) + toggles
// ---------------------------------------------------------------------------

export interface PanelLevelGroup {
  id: string;
  label: string;
  levels: readonly LevelDefinition[];
}

const off = (id = 'off'): LevelDefinition => ({ id, label: 'Off', permissions: [] });
const level = (id: string, label: string, permissions: readonly string[]): LevelDefinition => ({
  id,
  label,
  permissions,
});

const USERS_ROLES_VIEW = ['user.read', 'role.read'];
const USERS_ROLES_EDIT = [
  ...USERS_ROLES_VIEW,
  'user.create', 'user.update', 'user.delete', 'user.ban', 'user.unban', 'user.set_roles',
  'role.create', 'role.update', 'role.delete',
];
const TEMPLATES_EDIT = ['template.read', 'template.create', 'template.update', 'template.delete'];
const LOCATIONS_EDIT = ['location.read', 'location.create', 'location.update', 'location.delete'];
const API_KEYS_EDIT = ['apikey.read', 'apikey.write'];
const SETTINGS_EDIT = ['settings.read', 'settings.write'];

export const PANEL_LEVEL_GROUPS: readonly PanelLevelGroup[] = [
  {
    id: 'usersRoles',
    label: 'Users & roles',
    levels: [
      off(),
      level('view', 'View', USERS_ROLES_VIEW),
      level('edit', 'Edit', USERS_ROLES_EDIT),
    ],
  },
  {
    id: 'templates',
    label: 'Templates',
    levels: [off(), level('view', 'View', ['template.read']), level('edit', 'Edit', TEMPLATES_EDIT)],
  },
  {
    id: 'locations',
    label: 'Locations',
    levels: [off(), level('view', 'View', ['location.read']), level('edit', 'Edit', LOCATIONS_EDIT)],
  },
  {
    id: 'apiKeys',
    label: 'API keys',
    levels: [off(), level('view', 'View', ['apikey.read']), level('edit', 'Edit', API_KEYS_EDIT)],
  },
  {
    id: 'settingsLogs',
    label: 'Settings & logs',
    levels: [off(), level('view', 'View', ['settings.read']), level('edit', 'Edit', SETTINGS_EDIT)],
  },
];

export interface PanelToggle {
  id: string;
  permission: string;
  label: string;
}

/** Panel checkboxes: independent permissions, never part of a level. */
export const PANEL_TOGGLES: readonly PanelToggle[] = [
  { id: 'node.create', permission: 'node.create', label: 'Create nodes' },
  { id: 'server.create', permission: 'server.create', label: 'Create servers on any node' },
  { id: 'node.grant_access', permission: 'node.grant_access', label: 'Give people access to nodes' },
  { id: 'apikey.read_all', permission: 'apikey.read_all', label: "See all users' keys" },
  { id: 'diagnostics.download', permission: 'diagnostics.download', label: 'Download diagnostics' },
  { id: 'migration.manage', permission: 'migration.manage', label: 'Run migrations' },
  { id: 'update.trigger', permission: 'update.trigger', label: 'Trigger panel updates' },
];

// ---------------------------------------------------------------------------
// Node levels (the node itself)
// ---------------------------------------------------------------------------

export const NODE_LEVELS: readonly LevelDefinition[] = [
  { id: 'none', label: '—', permissions: [] },
  { id: 'can_view', label: 'Can view', permissions: ['node.read', 'node.view_stats'] },
  {
    id: 'can_manage',
    label: 'Can manage',
    permissions: [
      'node.read', 'node.view_stats', 'node.update',
      'node.manage_allocation', 'node.agent_control', 'node.create_servers',
    ],
  },
];
// node.delete is intentionally in NO node level: it only appears via
// "Custom permissions…" (§16.16).

// ---------------------------------------------------------------------------
// Server levels (Viewer / Operator / Manager / Full control)
// ---------------------------------------------------------------------------

export const MANAGER_EXCLUDED_PERMISSIONS: readonly string[] = [
  'server.delete',
  'server.transfer',
  'server.migrate',
  'server.suspend',
  'server.archive',
  'server.share',
];

const VIEWER_PERMISSIONS = [
  'server.read', 'console.read', 'file.read', 'backup.read', 'database.read', 'alert.read',
];
const OPERATOR_PERMISSIONS = [
  ...VIEWER_PERMISSIONS,
  'server.start', 'server.stop', 'server.kill',
  'console.write', 'file.write',
  'backup.create', 'backup.download',
  'server.schedule',
];
const MANAGER_PERMISSIONS = SERVER_PERMISSIONS.filter(
  (p) => !MANAGER_EXCLUDED_PERMISSIONS.includes(p),
);

export const SERVER_LEVELS: readonly LevelDefinition[] = [
  { id: 'none', label: '—', permissions: [] },
  { id: 'viewer', label: 'Viewer', permissions: VIEWER_PERMISSIONS },
  { id: 'operator', label: 'Operator', permissions: OPERATOR_PERMISSIONS },
  { id: 'manager', label: 'Manager', permissions: MANAGER_PERMISSIONS },
  { id: 'full', label: 'Full control', permissions: [...SERVER_PERMISSIONS] },
];

export function serverLevel(id: string): LevelDefinition | undefined {
  return SERVER_LEVELS.find((l) => l.id === id);
}

export function nodeLevel(id: string): LevelDefinition | undefined {
  return NODE_LEVELS.find((l) => l.id === id);
}

export function panelGroup(id: string): PanelLevelGroup | undefined {
  return PANEL_LEVEL_GROUPS.find((g) => g.id === id);
}

// ---------------------------------------------------------------------------
// Detection: exact set match, otherwise Custom (n)
// ---------------------------------------------------------------------------

export type LevelDetection =
  | { kind: 'level'; level: LevelDefinition }
  | { kind: 'custom'; count: number };

/**
 * Exact set equality against the level definitions (order-independent).
 * The empty set matches the leading 'off'/'none' level when present.
 * Anything else is Custom with the permission count.
 */
export function detectLevel(
  permissions: Iterable<string>,
  levels: readonly LevelDefinition[],
): LevelDetection {
  const set = new Set(permissions);
  for (const definition of levels) {
    if (definition.permissions.length !== set.size) continue;
    if (definition.permissions.every((p) => set.has(p))) {
      return { kind: 'level', level: definition };
    }
  }
  return { kind: 'custom', count: set.size };
}

export function detectServerLevel(permissions: Iterable<string>): LevelDetection {
  return detectLevel(permissions, SERVER_LEVELS);
}

export function detectNodeLevel(permissions: Iterable<string>): LevelDetection {
  return detectLevel(permissions, NODE_LEVELS);
}

export function detectPanelGroupLevel(groupId: string, permissions: Iterable<string>): LevelDetection {
  const group = panelGroup(groupId);
  if (group === undefined) return { kind: 'custom', count: new Set(permissions).size };
  return detectLevel(permissions, group.levels);
}

/** 'View', 'Can manage', 'Operator', 'Custom (3)'… for summary rendering. */
export function detectionLabel(detection: LevelDetection): string {
  return detection.kind === 'level' ? detection.level.label : `Custom (${detection.count})`;
}

// ---------------------------------------------------------------------------
// Level descriptions (hover/summary data: includes + excludes)
// ---------------------------------------------------------------------------

export interface LevelDescription {
  id: string;
  label: string;
  includes: string[];
  excludes: string[];
}

function describe(definition: LevelDefinition, universe: readonly string[]): LevelDescription {
  const included = new Set(definition.permissions);
  return {
    id: definition.id,
    label: definition.label,
    includes: [...definition.permissions],
    excludes: universe.filter((p) => !included.has(p)),
  };
}

export function describeServerLevel(id: string): LevelDescription | null {
  const definition = serverLevel(id);
  return definition === undefined ? null : describe(definition, SERVER_PERMISSIONS);
}

export function describeNodeLevel(id: string): LevelDescription | null {
  const definition = nodeLevel(id);
  return definition === undefined ? null : describe(definition, NODE_PERMISSIONS);
}

export function describePanelGroupLevel(groupId: string, levelId: string): LevelDescription | null {
  const group = panelGroup(groupId);
  if (group === undefined) return null;
  const definition = group.levels.find((l) => l.id === levelId);
  if (definition === undefined) return null;
  // The group universe is its own Edit set (every permission the group can grant).
  const universe = group.levels.reduce<readonly string[]>(
    (acc, l) => (l.permissions.length > acc.length ? l.permissions : acc),
    [],
  );
  return describe(definition, universe);
}

// ---------------------------------------------------------------------------
// Plain-English summary data, a pure function of the grants
// ---------------------------------------------------------------------------

export interface SummaryGrantInput {
  scope: GrantScope;
  nodeId?: string | null;
  serverId?: string | null;
  permissions: readonly string[];
}

export interface AccessSummaryEntry {
  section: 'panel' | 'nodes' | 'servers';
  /** Panel group id, toggle permission, or null for node/server rows. */
  groupId: string | null;
  /** nodeId / serverId target; null = panel row or all-target row. */
  target: string | null;
  /** True when target null means "every node" / "every server". */
  allTargets: boolean;
  levelId: string;
  label: string;
  permissions: string[];
}

export interface AccessSummary {
  superuser: boolean;
  entries: AccessSummaryEntry[];
}

function summaryEntry(
  section: AccessSummaryEntry['section'],
  groupId: string | null,
  target: string | null,
  allTargets: boolean,
  detection: LevelDetection,
  permissions: readonly string[],
): AccessSummaryEntry {
  return {
    section,
    groupId,
    target,
    allTargets,
    levelId: detection.kind === 'level' ? detection.level.id : 'custom',
    label: detectionLabel(detection),
    permissions: [...new Set(permissions)].sort(),
  };
}

/**
 * Summarize normalized grants into section/level data for the role editor
 * and user page. Panel permissions are attributed to their group or toggle;
 * node grants to node levels; node_servers and server grants to server
 * levels. A panel ['*'] grant marks the summary superuser.
 */
export function summarizeGrants(grants: readonly SummaryGrantInput[]): AccessSummary {
  const entries: AccessSummaryEntry[] = [];
  let superuser = false;

  // Collect panel permissions across all panel grants (union).
  const panelPermissions = new Set<string>();
  for (const grant of grants) {
    if (grant.scope !== 'panel') continue;
    for (const permission of grant.permissions) {
      if (permission === '*') superuser = true;
      else panelPermissions.add(permission);
    }
  }

  if (superuser) {
    entries.push({
      section: 'panel',
      groupId: null,
      target: null,
      allTargets: false,
      levelId: 'superuser',
      label: 'Full access to everything',
      permissions: ['*'],
    });
  }

  const attributed = new Set<string>();
  for (const group of PANEL_LEVEL_GROUPS) {
    const universe = new Set(group.levels.flatMap((l) => l.permissions));
    const held = [...panelPermissions].filter((p) => universe.has(p));
    for (const p of held) attributed.add(p);
    if (held.length === 0) continue;
    entries.push(
      summaryEntry('panel', group.id, null, false, detectLevel(held, group.levels), held),
    );
  }
  for (const toggle of PANEL_TOGGLES) {
    if (!panelPermissions.has(toggle.permission)) continue;
    attributed.add(toggle.permission);
    entries.push({
      section: 'panel',
      groupId: toggle.permission,
      target: null,
      allTargets: false,
      levelId: 'on',
      label: toggle.label,
      permissions: [toggle.permission],
    });
  }
  // Defensive: canonical panel permissions no group/toggle claims.
  const unattributed = [...panelPermissions].filter((p) => !attributed.has(p));
  if (unattributed.length > 0) {
    entries.push(
      summaryEntry('panel', null, null, false, { kind: 'custom', count: unattributed.length }, unattributed),
    );
  }

  for (const grant of grants) {
    if (grant.scope === 'panel') continue;
    const target = grant.scope === 'server' ? grant.serverId ?? null : grant.nodeId ?? null;
    const allTargets = target === null;
    if (grant.scope === 'node') {
      entries.push(
        summaryEntry('nodes', null, target, allTargets, detectNodeLevel(grant.permissions), grant.permissions),
      );
      continue;
    }
    // node_servers and server grants both render as server levels.
    entries.push(
      summaryEntry('servers', null, target, allTargets, detectServerLevel(grant.permissions), grant.permissions),
    );
  }

  return { superuser, entries };
}

/** Every panel permission claimed by some group or toggle (drift guard). */
export const PANEL_UNIVERSE_COVERED: readonly string[] = [
  ...new Set([
    ...PANEL_LEVEL_GROUPS.flatMap((g) => g.levels.flatMap((l) => l.permissions)),
    ...PANEL_TOGGLES.map((t) => t.permission),
  ]),
];

/** Panel permissions not covered by any group/toggle (should stay empty). */
export const PANEL_UNIVERSE_UNCOVERED: readonly string[] = PANEL_PERMISSIONS.filter(
  (p) => !PANEL_UNIVERSE_COVERED.includes(p),
);
