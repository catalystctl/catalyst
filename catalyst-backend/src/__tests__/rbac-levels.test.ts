import { describe, expect, it } from 'vitest';
import {
  MANAGER_EXCLUDED_PERMISSIONS,
  NODE_LEVELS,
  PANEL_LEVEL_GROUPS,
  PANEL_TOGGLES,
  PANEL_UNIVERSE_UNCOVERED,
  SERVER_LEVELS,
  describeServerLevel,
  detectNodeLevel,
  detectPanelGroupLevel,
  detectServerLevel,
  nodeLevel,
  panelGroup,
  serverLevel,
  summarizeGrants,
} from '../lib/rbac/levels.js';
import { classifyPermission } from '../lib/rbac/vocabulary.js';

function permissions(levelId: string, levels = SERVER_LEVELS): string[] {
  const level = levels.find((entry) => entry.id === levelId);
  if (!level) throw new Error(`Unknown level ${levelId}`);
  return [...level.permissions];
}

describe('panel levels', () => {
  it('detects exact Off, View, and Edit sets and marks everything else Custom', () => {
    const group = panelGroup('usersRoles');
    expect(group).toBeDefined();
    const view = group?.levels.find((level) => level.id === 'view')?.permissions ?? [];
    const edit = group?.levels.find((level) => level.id === 'edit')?.permissions ?? [];
    expect(detectPanelGroupLevel('usersRoles', []).kind).toBe('level');
    expect(detectPanelGroupLevel('usersRoles', view)).toMatchObject({ kind: 'level', level: { id: 'view' } });
    expect(detectPanelGroupLevel('usersRoles', edit)).toMatchObject({ kind: 'level', level: { id: 'edit' } });
    expect(detectPanelGroupLevel('usersRoles', ['user.read'])).toEqual({ kind: 'custom', count: 1 });
    expect(detectPanelGroupLevel('usersRoles', [...edit, 'settings.read'])).toEqual({ kind: 'custom', count: edit.length + 1 });
  });

  it('keeps toggles independent and covers the panel universe', () => {
    expect(PANEL_TOGGLES.map((toggle) => toggle.permission)).toContain('server.create');
    expect(PANEL_TOGGLES.map((toggle) => toggle.permission)).toContain('apikey.read_all');
    expect(PANEL_UNIVERSE_UNCOVERED).toEqual([]);
    for (const group of PANEL_LEVEL_GROUPS) {
      for (const level of group.levels) {
        for (const permission of level.permissions) {
          expect(classifyPermission(permission)).toMatchObject({ kind: 'canonical', family: 'panel' });
        }
      }
    }
  });
});

describe('node and server levels', () => {
  it('defines Can view and Can manage while node.delete remains Custom', () => {
    expect(detectNodeLevel(permissions('can_view', NODE_LEVELS))).toMatchObject({ kind: 'level', level: { id: 'can_view' } });
    expect(detectNodeLevel(permissions('can_manage', NODE_LEVELS))).toMatchObject({ kind: 'level', level: { id: 'can_manage' } });
    expect(detectNodeLevel(['node.delete'])).toEqual({ kind: 'custom', count: 1 });
    expect(nodeLevel('can_manage')?.permissions).not.toContain('node.delete');
  });

  it('defines Viewer, Operator, Manager, and Full control as exact canonical sets', () => {
    for (const id of ['viewer', 'operator', 'manager', 'full']) {
      expect(detectServerLevel(permissions(id))).toMatchObject({ kind: 'level', level: { id } });
    }
    expect(serverLevel('manager')?.permissions).not.toContain('server.delete');
    expect(serverLevel('manager')?.permissions).not.toContain('server.share');
    expect(serverLevel('full')?.permissions).toContain('server.share');
    expect(serverLevel('full')?.permissions).toContain('server.suspend');
    expect(detectServerLevel(['server.read', 'server.delete'])).toEqual({ kind: 'custom', count: 2 });
    for (const level of SERVER_LEVELS) {
      for (const permission of level.permissions) {
        expect(classifyPermission(permission)).toMatchObject({ kind: 'canonical', family: 'server' });
      }
    }
  });

  it('describes Manager exclusions explicitly', () => {
    const description = describeServerLevel('manager');
    expect(description).not.toBeNull();
    for (const permission of MANAGER_EXCLUDED_PERMISSIONS) {
      expect(description?.excludes).toContain(permission);
      expect(description?.includes).not.toContain(permission);
    }
  });
});

describe('grant summaries', () => {
  it('produces section, target, level, and all-target data from grants', () => {
    const summary = summarizeGrants([
      { scope: 'panel', permissions: ['user.read', 'role.read', 'server.create'] },
      { scope: 'node', nodeId: 'node1', permissions: permissions('can_manage', NODE_LEVELS) },
      { scope: 'node_servers', nodeId: null, permissions: permissions('operator') },
      { scope: 'server', serverId: 'srv1', permissions: permissions('viewer') },
    ]);
    expect(summary.superuser).toBe(false);
    expect(summary.entries).toContainEqual(expect.objectContaining({
      section: 'panel', groupId: 'usersRoles', levelId: 'view',
    }));
    expect(summary.entries).toContainEqual(expect.objectContaining({
      section: 'panel', groupId: 'server.create', levelId: 'on',
    }));
    expect(summary.entries).toContainEqual(expect.objectContaining({
      section: 'nodes', target: 'node1', levelId: 'can_manage', allTargets: false,
    }));
    expect(summary.entries).toContainEqual(expect.objectContaining({
      section: 'servers', target: null, levelId: 'operator', allTargets: true,
    }));
    expect(summary.entries).toContainEqual(expect.objectContaining({
      section: 'servers', target: 'srv1', levelId: 'viewer', allTargets: false,
    }));
  });

  it('marks superuser and preserves Custom permission counts', () => {
    const admin = summarizeGrants([{ scope: 'panel', permissions: ['*'] }]);
    expect(admin.superuser).toBe(true);
    expect(admin.entries[0]).toMatchObject({ levelId: 'superuser' });

    const custom = summarizeGrants([{ scope: 'server', serverId: 'srv1', permissions: ['server.read', 'server.delete'] }]);
    expect(custom.entries[0]).toMatchObject({ levelId: 'custom', label: 'Custom (2)' });
  });
});
