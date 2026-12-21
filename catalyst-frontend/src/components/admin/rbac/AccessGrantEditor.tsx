import { useId, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Info, Plus, Server, Shield, Trash2 } from 'lucide-react';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';

import type {
  AccessGrant,
  AccessGrantEditorProps,
  AccessGrantScope,
  AccessLevelDefinition,
  AccessPermissionCatalog,
  AccessServer,
} from './types';

import {
  detectLevel,
  NODE_LEVELS,
  NODE_PERMISSION_VALUES,
  PANEL_GROUPS,
  PANEL_PERMISSION_VALUES,
  PANEL_TOGGLES,
  SERVER_LEVELS,
  SERVER_PERMISSION_VALUES,
  type LevelDefinition,
  type PanelGroupDefinition,
} from './levels';
import {
  rbacLevelLabel as levelLabel,
  rbacPermissionLabel as permissionLabel,
} from './permissionLabels';

export type {
  AccessGrant,
  AccessGrantEditorProps,
  AccessGrantScope,
  AccessNode,
  AccessPermissionCatalog,
  AccessPermissionInput,
  AccessPermissionOption,
  AccessServer,
  Grant,
  GrantScope,
} from './types';

interface PermissionOption {
  value: string;
  label?: string;
  group?: string;
}

interface PanelGroupView extends PanelGroupDefinition {
  values: string[];
}

interface UiLevel {
  id: string;
  label: string;
  permissions: string[];
}

interface LevelDefinitions {
  node: readonly LevelDefinition[];
  server: readonly LevelDefinition[];
}

function catalogLevelDefinitions(
  levels: readonly AccessLevelDefinition[] | undefined,
  fallback: readonly LevelDefinition[],
): readonly LevelDefinition[] {
  if (!levels?.length) return fallback;
  return levels.map((level) => ({
    id: level.id === 'none' ? 'off' : level.id,
    permissions: level.permissions,
  }));
}

function unique(values: Iterable<string>): string[] {
  return [...new Set(values)];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && value.length > 0);
}

/** Accept both flat permission arrays and the existing grouped admin catalog. */
function normalizePermissionCatalog(
  catalog: AccessPermissionCatalog | undefined,
): PermissionOption[] {
  const result = new Map<string, PermissionOption>();

  const add = (value: string, label?: string, group?: string) => {
    const previous = result.get(value);
    result.set(value, {
      value,
      label: previous?.label ?? label,
      group: previous?.group ?? group,
    });
  };

  const visit = (input: unknown, groupHint?: string): void => {
    if (typeof input === 'string') {
      if (input.length > 0) add(input, undefined, groupHint);
      return;
    }
    if (Array.isArray(input)) {
      input.forEach((entry) => visit(entry, groupHint));
      return;
    }
    const record = asRecord(input);
    if (!record) return;

    const nested = record.permissions ?? record.values ?? record.options;
    const nextGroup =
      firstString(record.group, record.category, record.id, record.key) ?? groupHint;
    if (Array.isArray(nested)) {
      nested.forEach((entry) => visit(entry, nextGroup));
      return;
    }

    const value = firstString(record.value, record.permission, record.id, record.key);
    if (value) {
      add(
        value,
        firstString(record.label, record.name),
        firstString(record.group, record.category) ?? groupHint,
      );
    }
  };

  if (Array.isArray(catalog)) {
    visit(catalog);
  } else if (catalog && typeof catalog === 'object') {
    Object.entries(catalog).forEach(([group, entries]) => visit(entries, group));
  }
  return [...result.values()];
}

function normalizeGrant(grant: AccessGrant): AccessGrant {
  return {
    scope: grant.scope,
    nodeId: grant.nodeId ?? null,
    serverId: grant.serverId ?? null,
    permissions: unique(grant.permissions ?? []),
    expiresAt: grant.expiresAt ?? null,
  };
}

function makeGrant(
  scope: AccessGrantScope,
  target: string | null,
  permissions: readonly string[],
  expiresAt: string | null = null,
): AccessGrant {
  return {
    scope,
    nodeId: scope === 'node' || scope === 'node_servers' ? target : null,
    serverId: scope === 'server' ? target : null,
    permissions: unique(permissions),
    expiresAt,
  };
}

/** Replace all matching rows with one logical row, retaining its original position. */
function replaceMatchingGrants(
  grants: readonly AccessGrant[],
  predicate: (grant: AccessGrant) => boolean,
  replacement: AccessGrant | null,
): AccessGrant[] {
  const firstIndex = grants.findIndex(predicate);
  const retained = grants.filter((grant) => !predicate(grant));
  if (!replacement) return retained;
  const insertAt = firstIndex < 0 ? retained.length : Math.min(firstIndex, retained.length);
  return [...retained.slice(0, insertAt), replacement, ...retained.slice(insertAt)];
}

function permissionsWhere(
  grants: readonly AccessGrant[],
  predicate: (grant: AccessGrant) => boolean,
): string[] {
  return unique(grants.filter(predicate).flatMap((grant) => grant.permissions));
}

function expiryWhere(
  grants: readonly AccessGrant[],
  predicate: (grant: AccessGrant) => boolean,
): string | null {
  return grants.find(predicate)?.expiresAt ?? null;
}

function isNodeTarget(grant: AccessGrant, nodeId: string | null): boolean {
  return (grant.scope === 'node' || grant.scope === 'node_servers') && grant.nodeId === nodeId;
}

function isServerTarget(grant: AccessGrant, serverId: string): boolean {
  return grant.scope === 'server' && grant.serverId === serverId;
}

function serverNodeId(server: AccessServer | undefined): string | null {
  return server?.nodeId ?? server?.node?.id ?? null;
}

function serverNodeName(server: AccessServer | undefined): string | undefined {
  return server?.nodeName ?? server?.node?.name ?? undefined;
}

function panelGroupLabel(t: TFunction<'admin-access'>, id: string): string {
  switch (id) {
    case 'usersRoles':
      return t('rbac.groups.usersRoles');
    case 'templates':
      return t('rbac.groups.templates');
    case 'locations':
      return t('rbac.groups.locations');
    case 'apiKeys':
      return t('rbac.groups.apiKeys');
    case 'settingsLogs':
      return t('rbac.groups.settingsLogs');
    default:
      return t('rbac.groups.otherPanel');
  }
}

function panelToggleLabel(t: TFunction<'admin-access'>, permission: string): string {
  switch (permission) {
    case 'node.create':
      return t('rbac.panelToggles.createNodes');
    case 'server.create':
      return t('rbac.panelToggles.createServers');
    case 'node.grant_access':
      return t('rbac.panelToggles.grantNodeAccess');
    case 'apikey.read_all':
      return t('rbac.panelToggles.readAllKeys');
    case 'diagnostics.download':
      return t('rbac.panelToggles.diagnostics');
    case 'migration.manage':
      return t('rbac.panelToggles.migrations');
    case 'update.trigger':
      return t('rbac.panelToggles.updates');
    default:
      return permission;
  }
}

function describeLevel(
  t: TFunction<'admin-access'>,
  permissions: readonly string[],
  levels: readonly UiLevel[],
): string {
  const id = detectLevel(permissions, levels);
  return id === 'custom'
    ? t('rbac.levels.customCount', { count: unique(permissions).length })
    : (levels.find((level) => level.id === id)?.label ?? id);
}

/**
 * Presets are exact sets, never approximations derived from suffixes or from
 * whichever options happen to be loaded. Unknown/plugin values therefore stay
 * Custom instead of being silently folded into View, Operator, or Manager.
 */
function buildLevels(
  t: TFunction<'admin-access'>,
  family: 'panel' | 'node' | 'server',
  _availableValues: readonly string[],
  panelGroup?: PanelGroupDefinition,
  definitions: LevelDefinitions = { node: NODE_LEVELS, server: SERVER_LEVELS },
): UiLevel[] {
  const level = (id: string, permissions: readonly string[]): UiLevel => ({
    id,
    label: levelLabel(t, family, id),
    permissions: unique(permissions),
  });

  if (family === 'panel') {
    if (!panelGroup) return [];
    // The synthetic "other panel permissions" group is Custom-only.
    if (
      panelGroup.universe.length === 0 &&
      panelGroup.view.length === 0 &&
      panelGroup.edit.length === 0
    ) {
      return [];
    }
    return [level('off', []), level('view', panelGroup.view), level('edit', panelGroup.edit)];
  }

  const definitionsForFamily = family === 'node' ? definitions.node : definitions.server;
  return definitionsForFamily.map((definition) => level(definition.id, definition.permissions));
}

function optionValues(options: readonly PermissionOption[]): string[] {
  return options.map((option) => option.value);
}

function PermissionCheckboxes({
  idPrefix,
  options,
  selected,
  disabled,
  onChange,
  labelFor,
  t,
}: {
  idPrefix: string;
  options: readonly PermissionOption[];
  selected: readonly string[];
  disabled?: boolean;
  onChange: (permissions: string[]) => void;
  labelFor: (permission: string, suppliedLabel?: string) => string;
  t: TFunction<'admin-access'>;
}) {
  const allOptions = useMemo(() => {
    const map = new Map<string, PermissionOption>();
    options.forEach((option) => map.set(option.value, option));
    selected.forEach((permission) => {
      if (!map.has(permission)) map.set(permission, { value: permission });
    });
    return [...map.values()];
  }, [options, selected]);

  if (allOptions.length === 0) {
    return <p className="text-micro text-muted-foreground">{t('rbac.editor.noPermissions')}</p>;
  }

  return (
    <fieldset className="grid gap-2 sm:grid-cols-2" data-testid={`${idPrefix}-permissions`}>
      <legend className="sr-only">{t('rbac.editor.customPermissions')}</legend>
      {allOptions.map((option, index) => {
        const id = `${idPrefix}-${index}-${option.value.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
        const checked = selected.includes(option.value);
        return (
          <div
            key={option.value}
            className="flex items-start gap-2 rounded-sm border border-border/60 px-2 py-1.5"
          >
            <Checkbox
              id={id}
              checked={checked}
              disabled={disabled}
              data-testid={`${idPrefix}-permission-${option.value}`}
              onCheckedChange={(next) => {
                const isChecked = next === true;
                onChange(
                  isChecked
                    ? unique([...selected, option.value])
                    : selected.filter((permission) => permission !== option.value),
                );
              }}
            />
            <Label htmlFor={id} className="min-w-0 flex-1 cursor-pointer text-micro leading-snug">
              <span className="block text-foreground">{labelFor(option.value, option.label)}</span>
              <span className="block break-all font-mono text-[0.65rem] text-muted-foreground">
                {option.value}
              </span>
            </Label>
          </div>
        );
      })}
    </fieldset>
  );
}

function PresetControl({
  idPrefix,
  label,
  levels,
  selected,
  options,
  disabled,
  onChange,
  labelFor,
  t,
}: {
  idPrefix: string;
  label: string;
  levels: UiLevel[];
  selected: readonly string[];
  options: readonly PermissionOption[];
  disabled?: boolean;
  onChange: (permissions: string[]) => void;
  labelFor: (permission: string, suppliedLabel?: string) => string;
  t: TFunction<'admin-access'>;
}) {
  const [customOpen, setCustomOpen] = useState(false);
  const current = detectLevel(selected, levels);
  const showCustom = customOpen || current === 'custom';

  return (
    <div className="space-y-2" data-testid={idPrefix}>
      <div role="group" aria-label={label} className="flex flex-wrap gap-1">
        {levels.map((level) => {
          const active = current === level.id;
          return (
            <Button
              key={level.id}
              type="button"
              size="sm"
              variant={active ? 'default' : 'outline'}
              aria-pressed={active}
              disabled={disabled}
              data-testid={`${idPrefix}-${level.id}`}
              className="h-7 px-2 text-micro"
              title={
                level.permissions.length > 0
                  ? t('rbac.levels.includes', {
                      permissions: level.permissions
                        .map((permission) => labelFor(permission))
                        .join(', '),
                    })
                  : t('rbac.levels.noPermissions')
              }
              onClick={() => {
                setCustomOpen(false);
                onChange([...level.permissions]);
              }}
            >
              {level.label}
            </Button>
          );
        })}
        <Button
          type="button"
          size="sm"
          variant={current === 'custom' || customOpen ? 'secondary' : 'outline'}
          aria-pressed={current === 'custom' || customOpen}
          disabled={disabled}
          data-testid={`${idPrefix}-custom`}
          className="h-7 px-2 text-micro"
          onClick={() => setCustomOpen((open) => !open)}
        >
          {t('rbac.levels.custom')}
        </Button>
        {current === 'custom' && (
          <span
            className="self-center text-micro text-muted-foreground"
            data-testid={`${idPrefix}-custom-count`}
          >
            {t('rbac.levels.customCount', { count: unique(selected).length })}
          </span>
        )}
      </div>
      {showCustom && (
        <div className="rounded-sm border border-border/60 bg-surface-1/30 p-2">
          <p className="mb-2 text-micro text-muted-foreground">{t('rbac.editor.customHint')}</p>
          <PermissionCheckboxes
            idPrefix={`${idPrefix}-custom`}
            options={options}
            selected={selected}
            disabled={disabled}
            onChange={onChange}
            labelFor={labelFor}
            t={t}
          />
        </div>
      )}
    </div>
  );
}

function ExpiryNote({
  grants,
  t,
}: {
  grants: readonly AccessGrant[];
  t: TFunction<'admin-access'>;
}) {
  const dates = unique(
    grants.map((grant) => grant.expiresAt).filter((date): date is string => Boolean(date)),
  );
  if (dates.length === 0) return null;
  return (
    <p className="mt-1 text-micro text-muted-foreground">
      {t('rbac.editor.expiresAt', { date: dates.join(', ') })}
    </p>
  );
}

function SectionHeading({ children, icon }: { children: ReactNode; icon?: ReactNode }) {
  return (
    <div className="flex items-center gap-2">
      {icon}
      <CardTitle className="text-mini">{children}</CardTitle>
    </div>
  );
}

interface Overlap {
  left: number;
  right: number;
  serverId: string | null;
  nodeId: string | null;
}

function grantCoversServer(
  grant: AccessGrant,
  serverId: string | null,
  nodeId: string | null,
): boolean {
  if (grant.permissions.length === 0) return false;
  if (grant.scope === 'server') return grant.serverId !== null && grant.serverId === serverId;
  if (grant.scope === 'node_servers') {
    return grant.nodeId === null || (nodeId !== null && grant.nodeId === nodeId);
  }
  return false;
}

/** Find pairs of actual server-access grants whose targets intersect. */
function findOverlaps(grants: readonly AccessGrant[], servers: readonly AccessServer[]): Overlap[] {
  const candidates: Array<{ serverId: string | null; nodeId: string | null }> = servers.map(
    (server) => ({
      serverId: server.id,
      nodeId: serverNodeId(server),
    }),
  );
  grants.forEach((grant) => {
    if (grant.scope === 'server' && grant.serverId !== null) {
      const server = servers.find((entry) => entry.id === grant.serverId);
      candidates.push({ serverId: grant.serverId, nodeId: serverNodeId(server) });
    }
    if (grant.scope === 'node_servers') {
      candidates.push({ serverId: null, nodeId: grant.nodeId });
    }
  });

  const overlaps: Overlap[] = [];
  for (let left = 0; left < grants.length; left += 1) {
    for (let right = left + 1; right < grants.length; right += 1) {
      const a = grants[left];
      const b = grants[right];
      if (a.scope !== 'server' && a.scope !== 'node_servers') continue;
      if (b.scope !== 'server' && b.scope !== 'node_servers') continue;
      const match = candidates.find(
        (candidate) =>
          grantCoversServer(a, candidate.serverId, candidate.nodeId) &&
          grantCoversServer(b, candidate.serverId, candidate.nodeId),
      );
      if (match) overlaps.push({ left, right, ...match });
    }
  }
  return overlaps;
}

export function AccessGrantEditor({
  value = [],
  onChange,
  nodes = [],
  servers = [],
  panelPermissions,
  nodePermissions,
  serverPermissions,
  levelCatalog,
  disabled = false,
  className,
}: AccessGrantEditorProps) {
  const { t } = useTranslation('admin-access');
  const editorId = useId();
  const grants = useMemo(() => value.map(normalizeGrant), [value]);
  const panelOptions = useMemo(
    () => normalizePermissionCatalog(panelPermissions ?? PANEL_PERMISSION_VALUES),
    [panelPermissions],
  );
  const nodeOptions = useMemo(
    () => normalizePermissionCatalog(nodePermissions ?? NODE_PERMISSION_VALUES),
    [nodePermissions],
  );
  const serverOptions = useMemo(
    () => normalizePermissionCatalog(serverPermissions ?? SERVER_PERMISSION_VALUES),
    [serverPermissions],
  );
  const labelFor = (permission: string, suppliedLabel?: string) =>
    permissionLabel(t, permission, suppliedLabel);

  const levelDefinitions = useMemo<LevelDefinitions>(
    () => ({
      node: catalogLevelDefinitions(levelCatalog?.nodeLevels, NODE_LEVELS),
      server: catalogLevelDefinitions(levelCatalog?.serverLevels, SERVER_LEVELS),
    }),
    [levelCatalog],
  );
  const panelGroupDefinitions = useMemo<readonly PanelGroupDefinition[]>(() => {
    if (!levelCatalog?.panelGroups?.length) return PANEL_GROUPS;
    return levelCatalog.panelGroups.map((group) => ({
      id: group.id,
      universe: unique(group.levels.flatMap((level) => level.permissions)),
      view: group.levels.find((level) => level.id === 'view')?.permissions ?? [],
      edit: group.levels.find((level) => level.id === 'edit')?.permissions ?? [],
    }));
  }, [levelCatalog]);
  const panelTogglePermissions = useMemo<readonly string[]>(
    () =>
      levelCatalog?.panelToggles?.length
        ? levelCatalog.panelToggles.map((toggle) => toggle.permission)
        : PANEL_TOGGLES,
    [levelCatalog],
  );

  const [addedNodeIds, setAddedNodeIds] = useState<string[]>([]);
  const [removedNodeIds, setRemovedNodeIds] = useState<string[]>([]);
  const [nodeToAdd, setNodeToAdd] = useState('');
  const [addedServerIds, setAddedServerIds] = useState<string[]>([]);
  const [removedServerIds, setRemovedServerIds] = useState<string[]>([]);
  const [serverToAdd, setServerToAdd] = useState('');

  const panelValues = useMemo(
    () => permissionsWhere(grants, (grant) => grant.scope === 'panel'),
    [grants],
  );
  const nonWildcardPanelValues = useMemo(
    () => panelValues.filter((permission) => permission !== '*'),
    [panelValues],
  );

  const panelGroups = useMemo<PanelGroupView[]>(() => {
    const groups = panelGroupDefinitions
      .map((definition) => {
        const values = unique([
          ...panelOptions
            .filter(
              (option) =>
                option.group === definition.id || definition.universe.includes(option.value),
            )
            .map((option) => option.value),
          ...panelValues.filter((permission) => definition.universe.includes(permission)),
        ]);
        return { ...definition, values };
      })
      .filter((group) => group.values.length > 0);
    const assigned = new Set(groups.flatMap((group) => group.values));
    const toggleValues = new Set<string>(panelTogglePermissions);
    const customValues = unique(
      [...panelOptions.map((option) => option.value), ...panelValues].filter(
        (permission) => !assigned.has(permission) && !toggleValues.has(permission),
      ),
    );
    if (customValues.length > 0 || groups.length === 0) {
      groups.push({ id: 'custom', universe: [], view: [], edit: [], values: customValues });
    }
    return groups;
  }, [panelGroupDefinitions, panelOptions, panelTogglePermissions, panelValues]);

  const visiblePanelToggles = useMemo(() => {
    const available = new Set([...optionValues(panelOptions), ...panelValues]);
    return panelTogglePermissions.filter((permission) => available.has(permission));
  }, [panelOptions, panelTogglePermissions, panelValues]);

  const grantNodeIds = useMemo(
    () =>
      unique(
        grants
          .filter((grant) => grant.scope === 'node' || grant.scope === 'node_servers')
          .map((grant) => grant.nodeId)
          .filter((id): id is string => id !== null),
      ),
    [grants],
  );
  const nodeRowIds = useMemo(() => {
    const ids = unique([...grantNodeIds, ...addedNodeIds]);
    const ordered = nodes.map((node) => node.id).filter((id) => ids.includes(id));
    const known = new Set(ordered);
    return [
      ...ordered,
      ...ids.filter(
        (id) => !known.has(id) && (grantNodeIds.includes(id) || !removedNodeIds.includes(id)),
      ),
    ].filter((id) => grantNodeIds.includes(id) || !removedNodeIds.includes(id));
  }, [addedNodeIds, grantNodeIds, nodes, removedNodeIds]);

  const grantServerIds = useMemo(
    () =>
      unique(
        grants
          .filter((grant) => grant.scope === 'server')
          .map((grant) => grant.serverId)
          .filter((id): id is string => id !== null),
      ),
    [grants],
  );
  const serverRowIds = useMemo(() => {
    const ids = unique([...grantServerIds, ...addedServerIds]);
    const ordered = servers.map((server) => server.id).filter((id) => ids.includes(id));
    const known = new Set(ordered);
    return [
      ...ordered,
      ...ids.filter(
        (id) => !known.has(id) && (grantServerIds.includes(id) || !removedServerIds.includes(id)),
      ),
    ].filter((id) => grantServerIds.includes(id) || !removedServerIds.includes(id));
  }, [addedServerIds, grantServerIds, removedServerIds, servers]);

  const nodeName = (nodeId: string | null): string => {
    if (nodeId === null) return t('rbac.targets.allNodes');
    return nodes.find((node) => node.id === nodeId)?.name ?? nodeId;
  };
  const serverName = (serverId: string | null): string => {
    if (serverId === null) return t('rbac.targets.allServers');
    return servers.find((server) => server.id === serverId)?.name ?? serverId;
  };

  const commit = (next: AccessGrant[]) => {
    if (!disabled) onChange(next);
  };

  const updatePanel = (nextPermissions: readonly string[]) => {
    const nextValues = unique(nextPermissions);
    const existing = grants.filter((grant) => grant.scope === 'panel');
    const replacement =
      nextValues.length > 0
        ? makeGrant('panel', null, nextValues, existing[0]?.expiresAt ?? null)
        : null;
    commit(replaceMatchingGrants(grants, (grant) => grant.scope === 'panel', replacement));
  };

  const updatePanelGroup = (group: PanelGroupView, nextPermissions: readonly string[]) => {
    const managed = new Set([...group.universe, ...group.values]);
    updatePanel([
      ...nonWildcardPanelValues.filter((permission) => !managed.has(permission)),
      ...nextPermissions,
      ...(panelValues.includes('*') ? ['*'] : []),
    ]);
  };

  const updateNodeGrant = (
    scope: 'node' | 'node_servers',
    nodeId: string | null,
    nextPermissions: readonly string[],
  ) => {
    const predicate = (grant: AccessGrant) => grant.scope === scope && grant.nodeId === nodeId;
    const replacement =
      unique(nextPermissions).length > 0
        ? makeGrant(scope, nodeId, nextPermissions, expiryWhere(grants, predicate))
        : null;
    commit(replaceMatchingGrants(grants, predicate, replacement));
  };

  const updateServerGrant = (serverId: string, nextPermissions: readonly string[]) => {
    const predicate = (grant: AccessGrant) => isServerTarget(grant, serverId);
    const replacement =
      unique(nextPermissions).length > 0
        ? makeGrant('server', serverId, nextPermissions, expiryWhere(grants, predicate))
        : null;
    commit(replaceMatchingGrants(grants, predicate, replacement));
  };

  const removeNodeRow = (nodeId: string) => {
    setRemovedNodeIds((previous) => unique([...previous, nodeId]));
    setAddedNodeIds((previous) => previous.filter((id) => id !== nodeId));
    commit(grants.filter((grant) => !isNodeTarget(grant, nodeId)));
  };

  const removeServerRow = (serverId: string) => {
    setRemovedServerIds((previous) => unique([...previous, serverId]));
    setAddedServerIds((previous) => previous.filter((id) => id !== serverId));
    commit(grants.filter((grant) => !isServerTarget(grant, serverId)));
  };

  const addNodeRow = () => {
    if (!nodeToAdd || disabled) return;
    setAddedNodeIds((previous) => unique([...previous, nodeToAdd]));
    setRemovedNodeIds((previous) => previous.filter((id) => id !== nodeToAdd));
    setNodeToAdd('');
  };

  const addServerRow = () => {
    if (!serverToAdd || disabled) return;
    setAddedServerIds((previous) => unique([...previous, serverToAdd]));
    setRemovedServerIds((previous) => previous.filter((id) => id !== serverToAdd));
    setServerToAdd('');
  };

  const availableNodeOptions = nodes.filter((node) => !nodeRowIds.includes(node.id));
  const availableServerOptions = servers.filter((server) => !serverRowIds.includes(server.id));
  const overlaps = useMemo(() => findOverlaps(grants, servers), [grants, servers]);

  const grantDescription = (grant: AccessGrant): string => {
    if (grant.scope === 'node_servers') {
      const selected = grant.permissions;
      const levels = buildLevels(
        t,
        'server',
        [...optionValues(serverOptions), ...selected],
        undefined,
        levelDefinitions,
      );
      return t('rbac.summary.nodeServers', {
        target:
          grant.nodeId === null
            ? t('rbac.targets.allServers')
            : t('rbac.targets.serversOnNode', { node: nodeName(grant.nodeId) }),
        level: describeLevel(t, selected, levels),
      });
    }
    if (grant.scope === 'server') {
      const selected = grant.permissions;
      const levels = buildLevels(
        t,
        'server',
        [...optionValues(serverOptions), ...selected],
        undefined,
        levelDefinitions,
      );
      return t('rbac.summary.server', {
        target: serverName(grant.serverId),
        level: describeLevel(t, selected, levels),
      });
    }
    const selected = grant.permissions;
    const levels = buildLevels(
      t,
      'node',
      [...optionValues(nodeOptions), ...selected],
      undefined,
      levelDefinitions,
    );
    return t('rbac.summary.node', {
      target: nodeName(grant.nodeId),
      level: describeLevel(t, selected, levels),
    });
  };

  const summaryEntries: string[] = [];
  if (panelValues.includes('*')) summaryEntries.push(t('rbac.summary.superuser'));
  panelGroups.forEach((group) => {
    const selected = nonWildcardPanelValues.filter(
      (permission) => group.values.includes(permission) || group.universe.includes(permission),
    );
    if (selected.length === 0) return;
    const levels = buildLevels(t, 'panel', group.values, group, levelDefinitions);
    summaryEntries.push(
      t('rbac.summary.panelGroup', {
        group: panelGroupLabel(t, group.id),
        level: describeLevel(t, selected, levels),
      }),
    );
  });
  visiblePanelToggles.forEach((permission) => {
    if (nonWildcardPanelValues.includes(permission)) {
      summaryEntries.push(
        t('rbac.summary.panelToggle', { permission: panelToggleLabel(t, permission) }),
      );
    }
  });
  grants
    .filter((grant) => grant.scope !== 'panel' && grant.permissions.length > 0)
    .forEach((grant) => {
      const expiry = grant.expiresAt ? t('rbac.summary.expiry', { date: grant.expiresAt }) : '';
      summaryEntries.push(`${grantDescription(grant)}${expiry}`);
    });

  const overlapWarnings = overlaps.map((overlap) => {
    const left = grants[overlap.left];
    const right = grants[overlap.right];
    const target =
      overlap.serverId !== null
        ? serverName(overlap.serverId)
        : overlap.nodeId !== null
          ? t('rbac.targets.serversOnNode', { node: nodeName(overlap.nodeId) })
          : t('rbac.targets.allServers');
    return {
      id: `${overlap.left}-${overlap.right}-${overlap.serverId ?? overlap.nodeId ?? 'all'}`,
      target,
      description: t('rbac.overlap.description', {
        target,
        first: grantDescription(left),
        second: grantDescription(right),
      }),
    };
  });

  const renderNodeRow = (nodeId: string | null) => {
    const key = nodeId ?? 'all';
    const nodePredicate = (grant: AccessGrant) => grant.scope === 'node' && grant.nodeId === nodeId;
    const serversPredicate = (grant: AccessGrant) =>
      grant.scope === 'node_servers' && grant.nodeId === nodeId;
    const nodeSelected = permissionsWhere(grants, nodePredicate);
    const serversSelected = permissionsWhere(grants, serversPredicate);
    const nodeGrants = grants.filter(nodePredicate);
    const serverGrants = grants.filter(serversPredicate);
    const title = nodeName(nodeId);
    const nodeLevels = buildLevels(
      t,
      'node',
      [...optionValues(nodeOptions), ...nodeSelected],
      undefined,
      levelDefinitions,
    );
    const serverLevels = buildLevels(
      t,
      'server',
      [...optionValues(serverOptions), ...serversSelected],
      undefined,
      levelDefinitions,
    );
    return (
      <section
        key={key}
        data-testid={`node-row-${key}`}
        className="rounded-sm border border-border/70 bg-surface-1/20 p-3"
        aria-label={title}
      >
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h4 className="truncate text-mini font-semibold text-foreground">{title}</h4>
            {nodeId !== null && nodes.find((node) => node.id === nodeId)?.hostname && (
              <p className="truncate text-micro text-muted-foreground">
                {nodes.find((node) => node.id === nodeId)?.hostname}
              </p>
            )}
          </div>
          {nodeId !== null && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={disabled}
              aria-label={t('rbac.actions.removeNode', { node: title })}
              data-testid={`remove-node-${key}`}
              className="h-7 shrink-0 px-2 text-micro"
              onClick={() => removeNodeRow(nodeId)}
            >
              <Trash2 aria-hidden="true" />
              {t('rbac.actions.remove')}
            </Button>
          )}
        </div>
        <div className={nodeId === null ? 'space-y-3' : 'grid gap-4 lg:grid-cols-2'}>
          <div>
            <h5 className="mb-2 text-micro font-medium text-foreground">
              {t('rbac.nodes.nodeItself')}
            </h5>
            <PresetControl
              idPrefix={`${editorId}-node-${key}-itself`}
              label={`${title} — ${t('rbac.nodes.nodeItself')}`}
              levels={nodeLevels}
              selected={nodeSelected}
              options={nodeOptions}
              disabled={disabled}
              onChange={(permissions) => updateNodeGrant('node', nodeId, permissions)}
              labelFor={labelFor}
              t={t}
            />
            <ExpiryNote grants={nodeGrants} t={t} />
          </div>
          <div>
            <h5 className="mb-2 text-micro font-medium text-foreground">
              {nodeId === null ? t('rbac.targets.allServers') : t('rbac.nodes.serversOnNode')}
            </h5>
            <PresetControl
              idPrefix={`${editorId}-node-${key}-servers`}
              label={`${title} — ${nodeId === null ? t('rbac.targets.allServers') : t('rbac.nodes.serversOnNode')}`}
              levels={serverLevels}
              selected={serversSelected}
              options={serverOptions}
              disabled={disabled}
              onChange={(permissions) => updateNodeGrant('node_servers', nodeId, permissions)}
              labelFor={labelFor}
              t={t}
            />
            <ExpiryNote grants={serverGrants} t={t} />
          </div>
        </div>
        {nodeId === null && (
          <p className="mt-3 text-micro text-muted-foreground" data-testid="all-server-access-note">
            {t('rbac.nodes.allNodeServersElsewhere')}
          </p>
        )}
      </section>
    );
  };

  const renderServerRow = (serverId: string) => {
    const predicate = (grant: AccessGrant) => isServerTarget(grant, serverId);
    const selected = permissionsWhere(grants, predicate);
    const matchingGrants = grants.filter(predicate);
    const levels = buildLevels(
      t,
      'server',
      [...optionValues(serverOptions), ...selected],
      undefined,
      levelDefinitions,
    );
    const title = serverName(serverId);
    const server = servers.find((entry) => entry.id === serverId);
    return (
      <section
        key={serverId}
        data-testid={`server-row-${serverId}`}
        className="rounded-sm border border-border/70 bg-surface-1/20 p-3"
        aria-label={title}
      >
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h4 className="truncate text-mini font-semibold text-foreground">{title}</h4>
            {server && (
              <p className="truncate text-micro text-muted-foreground">
                {serverNodeName(server) ??
                  (serverNodeId(server) ? nodeName(serverNodeId(server)) : server.id)}
              </p>
            )}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled}
            aria-label={t('rbac.actions.removeServer', { server: title })}
            data-testid={`remove-server-${serverId}`}
            className="h-7 shrink-0 px-2 text-micro"
            onClick={() => removeServerRow(serverId)}
          >
            <Trash2 aria-hidden="true" />
            {t('rbac.actions.remove')}
          </Button>
        </div>
        <PresetControl
          idPrefix={`${editorId}-server-${serverId}`}
          label={title}
          levels={levels}
          selected={selected}
          options={serverOptions}
          disabled={disabled}
          onChange={(permissions) => updateServerGrant(serverId, permissions)}
          labelFor={labelFor}
          t={t}
        />
        <ExpiryNote grants={matchingGrants} t={t} />
      </section>
    );
  };

  return (
    <div className={cn('space-y-4', className)} data-testid="access-grant-editor">
      <div className="flex items-start gap-2">
        <Shield className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
        <div>
          <h2 className="text-mini font-semibold text-foreground">{t('rbac.editor.title')}</h2>
          <p className="text-micro text-muted-foreground">{t('rbac.editor.description')}</p>
        </div>
      </div>

      <Card data-testid="panel-section">
        <CardHeader>
          <SectionHeading icon={<Shield className="h-3.5 w-3.5 text-primary" aria-hidden="true" />}>
            {t('rbac.sections.panel')}
          </SectionHeading>
          <CardDescription>{t('rbac.sections.panelDescription')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {panelValues.includes('*') && (
            <Alert variant="warning" data-testid="superuser-note">
              <Info aria-hidden="true" />
              <AlertTitle>{t('rbac.summary.superuser')}</AlertTitle>
              <AlertDescription>{t('rbac.editor.superuserNote')}</AlertDescription>
            </Alert>
          )}
          {panelGroups.map((group) => {
            const selected = nonWildcardPanelValues.filter(
              (permission) =>
                group.values.includes(permission) || group.universe.includes(permission),
            );
            const levels = buildLevels(t, 'panel', group.values, group, levelDefinitions);
            const title = panelGroupLabel(t, group.id);
            return (
              <section
                key={group.id}
                data-testid={`panel-group-${group.id}`}
                className="rounded-sm border border-border/70 p-3"
              >
                <h3 className="mb-2 text-micro font-semibold text-foreground">{title}</h3>
                <PresetControl
                  idPrefix={`${editorId}-panel-${group.id}`}
                  label={title}
                  levels={levels}
                  selected={selected}
                  options={panelOptions.filter((option) => group.values.includes(option.value))}
                  disabled={disabled}
                  onChange={(permissions) => updatePanelGroup(group, permissions)}
                  labelFor={labelFor}
                  t={t}
                />
              </section>
            );
          })}
          {visiblePanelToggles.length > 0 && (
            <fieldset className="grid gap-2 sm:grid-cols-2" data-testid="panel-toggles">
              <legend className="mb-1 text-micro font-semibold text-foreground">
                {t('rbac.panelToggles.heading')}
              </legend>
              {visiblePanelToggles.map((permission) => {
                const id = `${editorId}-panel-toggle-${permission.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
                const checked = panelValues.includes(permission);
                return (
                  <div
                    key={permission}
                    className="flex items-start gap-2 rounded-sm border border-border/60 px-2 py-1.5"
                  >
                    <Checkbox
                      id={id}
                      checked={checked}
                      disabled={disabled}
                      data-testid={`panel-toggle-${permission}`}
                      onCheckedChange={(next) => {
                        const isChecked = next === true;
                        updatePanel([
                          ...panelValues.filter((entry) => entry !== permission),
                          ...(isChecked ? [permission] : []),
                        ]);
                      }}
                    />
                    <Label
                      htmlFor={id}
                      className="min-w-0 flex-1 cursor-pointer text-micro leading-snug"
                    >
                      <span className="block text-foreground">
                        {panelToggleLabel(t, permission)}
                      </span>
                      <span className="block break-all font-mono text-[0.65rem] text-muted-foreground">
                        {permission}
                      </span>
                    </Label>
                  </div>
                );
              })}
            </fieldset>
          )}
        </CardContent>
      </Card>

      <Card data-testid="nodes-section">
        <CardHeader>
          <SectionHeading icon={<Server className="h-3.5 w-3.5 text-primary" aria-hidden="true" />}>
            {t('rbac.sections.nodes')}
          </SectionHeading>
          <CardDescription>{t('rbac.sections.nodesDescription')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="rounded-sm border border-primary/20 bg-primary/5 px-2.5 py-2 text-micro text-muted-foreground">
            {t('rbac.nodes.independenceNote')}
          </p>
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-48 flex-1">
              <Label htmlFor={`${editorId}-add-node`} className="mb-1 block text-micro">
                {t('rbac.nodes.addLabel')}
              </Label>
              <select
                id={`${editorId}-add-node`}
                value={nodeToAdd}
                disabled={disabled || availableNodeOptions.length === 0}
                onChange={(event) => setNodeToAdd(event.target.value)}
                className="h-8 w-full rounded-sm border border-border/50 bg-card px-2 text-mini text-foreground"
              >
                <option value="">{t('rbac.nodes.selectPlaceholder')}</option>
                {availableNodeOptions.map((node) => (
                  <option key={node.id} value={node.id}>
                    {node.name}
                  </option>
                ))}
              </select>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled || !nodeToAdd}
              onClick={addNodeRow}
              data-testid="add-node-row"
              className="h-8"
            >
              <Plus aria-hidden="true" />
              {t('rbac.actions.addNode')}
            </Button>
          </div>
          <div className="space-y-3">
            {renderNodeRow(null)}
            {nodeRowIds.map((nodeId) => renderNodeRow(nodeId))}
          </div>
        </CardContent>
      </Card>

      <Card data-testid="servers-section">
        <CardHeader>
          <SectionHeading icon={<Server className="h-3.5 w-3.5 text-primary" aria-hidden="true" />}>
            {t('rbac.sections.servers')}
          </SectionHeading>
          <CardDescription>{t('rbac.sections.serversDescription')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-48 flex-1">
              <Label htmlFor={`${editorId}-add-server`} className="mb-1 block text-micro">
                {t('rbac.servers.addLabel')}
              </Label>
              <select
                id={`${editorId}-add-server`}
                value={serverToAdd}
                disabled={disabled || availableServerOptions.length === 0}
                onChange={(event) => setServerToAdd(event.target.value)}
                className="h-8 w-full rounded-sm border border-border/50 bg-card px-2 text-mini text-foreground"
              >
                <option value="">{t('rbac.servers.selectPlaceholder')}</option>
                {availableServerOptions.map((server) => (
                  <option key={server.id} value={server.id}>
                    {server.name}
                  </option>
                ))}
              </select>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled || !serverToAdd}
              onClick={addServerRow}
              data-testid="add-server-row"
              className="h-8"
            >
              <Plus aria-hidden="true" />
              {t('rbac.actions.addServer')}
            </Button>
          </div>
          <div className="space-y-3">
            {serverRowIds.map((serverId) => renderServerRow(serverId))}
          </div>
          {overlapWarnings.length > 0 && (
            <div className="space-y-2" data-testid="overlap-warnings">
              {overlapWarnings.map((warning) => (
                <Alert key={warning.id} variant="warning" data-testid="server-overlap-warning">
                  <Info aria-hidden="true" />
                  <AlertTitle>{t('rbac.overlap.title')}</AlertTitle>
                  <AlertDescription>{warning.description}</AlertDescription>
                </Alert>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Card data-testid="summary-section">
        <CardHeader>
          <CardTitle className="text-mini">{t('rbac.summary.title')}</CardTitle>
          <CardDescription>{t('rbac.summary.description')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {summaryEntries.length === 0 ? (
            <p className="text-micro italic text-muted-foreground" data-testid="summary-empty">
              {t('rbac.summary.empty')}
            </p>
          ) : (
            <ul className="space-y-1" data-testid="access-summary">
              {summaryEntries.map((entry, index) => (
                <li
                  key={`${index}-${entry}`}
                  className="flex items-start gap-2 text-micro leading-relaxed text-foreground"
                >
                  <span
                    aria-hidden="true"
                    className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-primary"
                  />
                  <span>{entry}</span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

export default AccessGrantEditor;
