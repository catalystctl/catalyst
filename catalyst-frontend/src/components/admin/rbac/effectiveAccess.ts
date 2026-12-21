import type { TFunction } from 'i18next';

import type {
  AccessGrant,
  AccessLevelCatalog,
  EffectiveAccessRow,
  EffectiveAccessSourceInput,
} from './types';
import type { EffectiveAccessResponse, EffectivePermissionRow } from '@/services/api/rbac';
import {
  NODE_LEVELS,
  PROTECTED_PANEL_PERMISSIONS,
  SERVER_LEVELS,
  hasProtectedPanelAccess,
} from './levels';
import { rbacPermissionLabel, rbacPermissionSetLabel } from './permissionLabels';

export interface EffectiveAccessRows {
  panel: EffectiveAccessRow[];
  nodes: EffectiveAccessRow[];
  servers: EffectiveAccessRow[];
}

function uniqueSources(rows: readonly EffectivePermissionRow[]): EffectiveAccessSourceInput[] {
  const seen = new Set<string>();
  const result: EffectiveAccessSourceInput[] = [];
  for (const row of rows) {
    for (const source of row.sources ?? []) {
      const key = typeof source === 'string' ? `string:${source}` : JSON.stringify(source);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(source);
    }
  }
  return result;
}

function catalogLevels(
  supplied: AccessLevelCatalog['nodeLevels'],
  fallback: readonly { id: string; permissions: readonly string[] }[],
) {
  return supplied?.length ? supplied : fallback;
}

/**
 * Convert the API's permission rows into target-level explanation rows.
 * Node and server sources are unioned only for display; the API does not
 * expose the originating grant scope, so this module deliberately does not
 * invent a "direct" versus "node-wide" source label.
 */
export function buildEffectiveAccessRows(
  access: EffectiveAccessResponse | undefined,
  t: TFunction<'admin-access'>,
  levelCatalog?: AccessLevelCatalog,
): EffectiveAccessRows {
  if (!access) return { panel: [], nodes: [], servers: [] };

  const panel: EffectiveAccessRow[] = access.panel.map((row) => ({
    id: `panel:${row.permission}`,
    permission: row.permission,
    label: rbacPermissionLabel(t, row.permission),
    allowed: row.allowed,
    sources: row.sources ?? [],
  }));
  if (access.superuser && !access.panel.some((row) => row.permission === '*')) {
    panel.unshift({
      id: 'panel:*',
      permission: '*',
      label: rbacPermissionLabel(t, '*'),
      allowed: true,
      sources: [{ kind: 'superuser' }],
    });
  }

  const nodeLevels = catalogLevels(levelCatalog?.nodeLevels, NODE_LEVELS);
  const nodes = access.nodes.flatMap((node) => {
    const allowedRows = node.permissions.filter((row) => row.allowed);
    if (allowedRows.length === 0) return [];
    const permissions = allowedRows.map((row) => row.permission);
    return [
      {
        id: `node:${node.nodeId}`,
        label: node.nodeName,
        target: node.nodeId,
        level: rbacPermissionSetLabel(t, 'node', permissions, nodeLevels),
        description: t('rbac.effective.nodeScopeDescription'),
        allowed: true,
        sources: uniqueSources(allowedRows),
      },
    ];
  });

  const serverLevels = catalogLevels(levelCatalog?.serverLevels, SERVER_LEVELS);
  const nodeNames = new Map(access.nodes.map((node) => [node.nodeId, node.nodeName]));
  const servers = access.servers.flatMap((server) => {
    const allowedRows = server.permissions.filter((row) => row.allowed);
    if (allowedRows.length === 0) return [];
    const permissions = allowedRows.map((row) => row.permission);
    const nodeName = nodeNames.get(server.nodeId) ?? server.nodeId;
    return [
      {
        id: `server:${server.serverId}`,
        label: server.serverName,
        target: server.serverId,
        level: rbacPermissionSetLabel(t, 'server', permissions, serverLevels),
        description: t('rbac.effective.serverScopeDescription', {
          server: server.serverName,
          node: nodeName,
        }),
        allowed: true,
        sources: uniqueSources(allowedRows),
      },
    ];
  });

  return { panel, nodes, servers };
}

/** Only facts proven by the loaded rows; unknown protection remains unknown. */
export function knownProtectedFromAccess(
  access: EffectiveAccessResponse | undefined,
  directGrants: readonly AccessGrant[],
  assignedRolesProtected = false,
): boolean {
  if (assignedRolesProtected || access?.superuser || hasProtectedPanelAccess(directGrants)) {
    return true;
  }
  const protectedPermissions = new Set<string>(PROTECTED_PANEL_PERMISSIONS);
  return (access?.panel ?? []).some(
    (row) => row.allowed && protectedPermissions.has(row.permission),
  );
}
