import { canNodeOnTarget, canNodeServersOnTarget, canPanel } from './check.js';
import type { Compiled, Principal } from './types.js';
import {
  NODE_PERMISSIONS,
  PANEL_PERMISSIONS,
  READ_PERMISSIONS,
  SERVER_PERMISSIONS,
  permissionFamily,
} from './vocabulary.js';

export const EXACT_PERMISSION_SET = Symbol.for('catalyst.rbac.exactPermissionSet');

export type LegacyPermissionArray = string[] & {
  [EXACT_PERMISSION_SET]?: boolean;
};

export function isExactPermissionCollection(value: unknown): boolean {
  return (Array.isArray(value) || value instanceof Set) &&
    (value as unknown as Record<symbol, unknown>)[EXACT_PERMISSION_SET] === true;
}

export function isExactPermissionArray(value: unknown): value is LegacyPermissionArray {
  return Array.isArray(value) && isExactPermissionCollection(value);
}

export function exactPermissionSet(values: Iterable<string>): Set<string> {
  const result = new Set(values);
  Object.defineProperty(result, EXACT_PERMISSION_SET, { value: true, enumerable: false });
  return result;
}

export function exactPermissionArray(values: Iterable<string>): LegacyPermissionArray {
  const result = [...values] as LegacyPermissionArray;
  Object.defineProperty(result, EXACT_PERMISSION_SET, { value: true, enumerable: false });
  return result;
}

function includesAll(values: Set<string>, expected: readonly string[]): boolean {
  return expected.every((permission) => values.has(permission));
}

export function hasLegacyWriteAdminSet(compiled: Compiled): boolean {
  return compiled.superuser || (
    includesAll(compiled.panel, PANEL_PERMISSIONS) &&
    includesAll(compiled.nodeAll, NODE_PERMISSIONS) &&
    includesAll(compiled.serversAll, SERVER_PERMISSIONS)
  );
}

export function hasLegacyReadAdminSet(compiled: Compiled): boolean {
  if (hasLegacyWriteAdminSet(compiled)) return true;
  const panelReads = PANEL_PERMISSIONS.filter((permission) => READ_PERMISSIONS.has(permission));
  const nodeReads = NODE_PERMISSIONS.filter((permission) => READ_PERMISSIONS.has(permission));
  const serverReads = SERVER_PERMISSIONS.filter((permission) => READ_PERMISSIONS.has(permission));
  return includesAll(compiled.panel, panelReads) &&
    includesAll(compiled.nodeAll, nodeReads) &&
    includesAll(compiled.serversAll, serverReads);
}

/**
 * Flat compatibility view for old consumers. Only panel and all-target grants
 * are included; targeted grants remain available through Principal and can
 * never accidentally become global through this array. The symbol makes
 * hasGrant use exact matching instead of re-applying legacy aliases.
 */
export function flattenCompiledForLegacy(compiled: Compiled): LegacyPermissionArray {
  const values = new Set<string>([...compiled.panel, ...compiled.nodeAll, ...compiled.serversAll]);
  if (compiled.superuser) values.add('*');
  if (hasLegacyWriteAdminSet(compiled)) values.add('admin.write');
  if (hasLegacyReadAdminSet(compiled)) values.add('admin.read');
  const result = [...values] as LegacyPermissionArray;
  Object.defineProperty(result, EXACT_PERMISSION_SET, { value: true, enumerable: false });
  return result;
}

export function flattenPrincipalForLegacy(principal: Principal): LegacyPermissionArray {
  const user = flattenCompiledForLegacy(principal.user);
  if (principal.key === null || principal.key.allPermissions) return user;
  const key = new Set(flattenCompiledForLegacy(principal.key.compiled));
  const result = user.filter((permission) => key.has(permission)) as LegacyPermissionArray;
  Object.defineProperty(result, EXACT_PERMISSION_SET, { value: true, enumerable: false });
  return result;
}

function sortedPermissions(values: ReadonlySet<string>): string[] {
  return [...values].sort();
}

/** Stable cache identity for every effective target, including targeted grants. */
export function compiledCacheShape(compiled: Compiled): string {
  const targeted = (map: ReadonlyMap<string, ReadonlySet<string>>) =>
    [...map.entries()]
      .map(([id, permissions]) => [id, sortedPermissions(permissions)] as const)
      .sort(([left], [right]) => left.localeCompare(right));
  return JSON.stringify({
    ownerImplicit: compiled.ownerImplicit,
    superuser: compiled.superuser,
    panel: sortedPermissions(compiled.panel),
    nodeAll: sortedPermissions(compiled.nodeAll),
    node: targeted(compiled.node),
    serversAll: sortedPermissions(compiled.serversAll),
    serversOnNode: targeted(compiled.serversOnNode),
    server: targeted(compiled.server),
    minExpiry: compiled.minExpiry?.getTime() ?? null,
  });
}

export function principalCacheShape(principal: Principal): string {
  const key = principal.key === null
    ? 'all'
    : `${principal.key.allPermissions ? 'all' : 'scoped'}:${compiledCacheShape(principal.key.compiled)}`;
  return `${compiledCacheShape(principal.user)}:${key}`;
}

function anyNodePermission(principal: Principal, permission: string): boolean {
  if (canNodeOnTarget(principal, permission, null)) return true;
  const nodeIds = new Set([
    ...principal.user.node.keys(),
    ...(principal.key?.compiled.node.keys() ?? []),
  ]);
  for (const nodeId of nodeIds) {
    if (canNodeOnTarget(principal, permission, nodeId)) return true;
  }
  return false;
}

/** Synchronous request-gate answer when no resource target is supplied. */
export function flatPrincipalPermission(principal: Principal, permission: string, resourceId?: string): boolean {
  if (permission === 'admin.write') {
    const user = hasLegacyWriteAdminSet(principal.user);
    if (!user) return false;
    return principal.key === null || principal.key.allPermissions || hasLegacyWriteAdminSet(principal.key.compiled);
  }
  if (permission === 'admin.read') {
    const user = hasLegacyReadAdminSet(principal.user);
    if (!user) return false;
    return principal.key === null || principal.key.allPermissions || hasLegacyReadAdminSet(principal.key.compiled);
  }
  const family = permissionFamily(permission);
  if (family === 'panel' || family === null) {
    if (resourceId !== undefined) return false;
    return canPanel(principal, permission);
  }
  if (family === 'node') {
    return resourceId === undefined
      ? anyNodePermission(principal, permission)
      : canNodeOnTarget(principal, permission, resourceId);
  }
  // A flat server check is a global/all-server check. Targeted server checks
  // must load ServerTarget and call canServer instead.
  return resourceId === undefined && canNodeServersOnTarget(principal, permission, null);
}
