import type { EffectiveAccessResponse } from '@/services/api/rbac';
import {
  NODE_PERMISSION_VALUES,
  PANEL_PERMISSION_VALUES,
  SERVER_PERMISSION_VALUES,
} from '@/components/admin/rbac/levels';
import { hasAnyPermission } from './permissions';

export type EffectivePermissionFamily = 'panel' | 'node' | 'server' | 'unknown';

export interface EffectivePermissionCheckOptions {
  /** Set false for panel-only gates. Targeted node/server grants never count. */
  includeTargets?: boolean;
  /** Restrict a node/server check to one concrete target. */
  target?: { nodeId?: string; serverId?: string };
  /** Optionally restrict the check to one family. */
  scope?: 'any' | 'panel' | 'node' | 'server';
  /** Allow the flat compatibility array only while the first document loads. */
  legacyFallback?: boolean;
}

const PANEL = new Set<string>(PANEL_PERMISSION_VALUES);
const NODE = new Set<string>(NODE_PERMISSION_VALUES);
const SERVER = new Set<string>(SERVER_PERMISSION_VALUES);

export function effectivePermissionFamily(permission: string): EffectivePermissionFamily {
  if (permission === '*' || permission === 'admin.read' || permission === 'admin.write' || PANEL.has(permission)) {
    return 'panel';
  }
  if (NODE.has(permission)) return 'node';
  if (SERVER.has(permission)) return 'server';
  return 'unknown';
}

function rowsAllow(
  rows: Array<{ permissions: Array<{ permission: string; allowed: boolean }> }>,
  permission: string,
): boolean {
  return rows.some((row) =>
    row.permissions.some((entry) => entry.permission === permission && entry.allowed),
  );
}

/**
 * Evaluate UI gates against exact effective rows. The legacy array is used
 * only while the first effective document is loading and for explicit admin
 * compatibility synonyms/plugin tokens; canonical checks never re-apply
 * legacy aliases to new exact grants or hide a failed access lookup.
 */
export function effectivePermissionAllowed(
  access: EffectiveAccessResponse | undefined,
  legacyPermissions: readonly string[] | undefined,
  required: readonly string[] | undefined,
  options: EffectivePermissionCheckOptions = {},
): boolean {
  if (!required || required.length === 0) return false;
  if (!access) {
    return options.legacyFallback === true && hasAnyPermission(legacyPermissions, required);
  }
  if (access.superuser) return true;

  return required.some((permission) => {
    const family = effectivePermissionFamily(permission);
    if (
      options.scope &&
      options.scope !== 'any' &&
      options.scope !== family &&
      !(options.scope === 'panel' && family === 'unknown')
    ) return false;

    if (permission === '*') return legacyPermissions?.includes('*') ?? false;
    if (permission === 'admin.read' || permission === 'admin.write') {
      return hasAnyPermission(legacyPermissions, [permission]);
    }

    if (family === 'panel') {
      return access.panel.some((row) => row.permission === permission && row.allowed);
    }

    if (family === 'unknown') {
      // Unknown values are plugin compatibility tokens, not canonical grants.
      // The flat array is the key-intersected compatibility projection; raw
      // Direct Access rows describe the user and must never widen a scoped key.
      return hasAnyPermission(legacyPermissions, [permission]);
    }

    if (options.includeTargets === false) return false;
    if (family === 'node') {
      const rows = options.target?.nodeId
        ? access.nodes.filter((row) => row.nodeId === options.target?.nodeId)
        : access.nodes;
      return rowsAllow(rows, permission);
    }

    const rows = access.servers.filter((row) => {
      if (options.target?.serverId) return row.serverId === options.target.serverId;
      if (options.target?.nodeId) return row.nodeId === options.target.nodeId;
      return true;
    });
    return rowsAllow(rows, permission);
  });
}
