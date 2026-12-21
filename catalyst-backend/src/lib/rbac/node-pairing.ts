/**
 * Shared node-assignment pairing rules (design spec §7.1 step 8 / §6.2).
 *
 * Migration step 8 and the legacy node-assignment adapters must write the
 * exact same grants for a holder and node target, so the permission sets live
 * here and both callers delegate to buildNodePairingGrants.
 *
 * The same module owns the holder-capability derivation used both when a
 * grants-mode row is recorded and when the resolver recomputes the live
 * pairing that bounds an existing row. Keeping it dependency-light (types,
 * vocabulary, normalisation) lets the resolver and the adapter share it with
 * no circular imports.
 */
import type { GrantScope, NormalizedGrant } from './types.js';
import { expandLegacyForMigration } from './normalize.js';
import {
  NODE_PERMISSIONS,
  SERVER_PERMISSIONS,
  parseScopedPermission,
} from './vocabulary.js';

export interface NodePairingCapabilities {
  /** Unscoped node-family permissions the holder pairs with assignments. */
  nodePermissions: readonly string[];
  /** Legacy node.update / node.server_manage requires full server pairing. */
  legacyNodeManage: boolean;
}

export interface NodePairingTarget {
  nodeId: string | null;
  expiresAt: Date | null;
}

export interface NodeCapabilityGrant {
  scope: GrantScope;
  nodeId: string | null;
  serverId?: string | null;
  permissions: readonly string[];
  expiresAt: Date | null;
}

export interface NodeCapabilityRole {
  permissions: readonly string[];
  grants?: readonly NodeCapabilityGrant[];
}

export interface DeriveNodeCapabilitiesOptions {
  /**
   * Ignore RoleGrants that carry any expiry. Used for assignment pairing:
   * time-bound grants must apply through their own RoleGrant rather than
   * being baked into a permanent node assignment.
   */
  excludeExpiringGrants?: boolean;
}

function activeAt(expiresAt: Date | null, now: Date): boolean {
  if (expiresAt === null) return true;
  const ms = expiresAt.getTime();
  return !Number.isNaN(ms) && ms > now.getTime();
}

/** Derive a role's unscoped node permissions and legacy manage flag. */
export function deriveRoleNodeCapabilities(
  role: NodeCapabilityRole,
  targetNodeId: string | null,
  now = new Date(),
  options: DeriveNodeCapabilitiesOptions = {},
): NodePairingCapabilities {
  const expanded = expandLegacyForMigration(role.permissions, { keepUnknownInPanel: true });
  const nodePermissions = new Set(expanded.nodePermissions);
  let legacyNodeManage = expanded.legacyNodeManage;
  for (const grant of role.grants ?? []) {
    if (grant.scope !== 'node' || !activeAt(grant.expiresAt, now)) continue;
    if (options.excludeExpiringGrants === true && grant.expiresAt !== null) continue;
    // A node-scoped grant applies to this target when it targets the same node
    // or is a wildcard (nodeId null). Specific other-node grants never leak.
    if (grant.nodeId !== null && (targetNodeId === null || grant.nodeId !== targetNodeId)) continue;
    for (const permission of grant.permissions) {
      if (NODE_PERMISSIONS.includes(permission)) nodePermissions.add(permission);
    }
    if (grant.permissions.includes('node.update')) legacyNodeManage = true;
  }
  return { nodePermissions: [...nodePermissions], legacyNodeManage };
}

/**
 * Live pairing capabilities for a holder (one role for a role target, all of
 * a user's roles for a user target). Time-bound RoleGrants are excluded so
 * only non-expiring capabilities bound an existing assignment.
 */
export function deriveHolderNodeCapabilities(
  roles: readonly NodeCapabilityRole[],
  targetNodeId: string | null,
  now = new Date(),
): NodePairingCapabilities {
  const nodePermissions = new Set<string>();
  let legacyNodeManage = false;
  for (const role of roles) {
    const derived = deriveRoleNodeCapabilities(role, targetNodeId, now, {
      excludeExpiringGrants: true,
    });
    for (const permission of derived.nodePermissions) nodePermissions.add(permission);
    legacyNodeManage ||= derived.legacyNodeManage;
  }
  return { nodePermissions: [...nodePermissions], legacyNodeManage };
}

/** Raw node-family values from a legacy Role.permissions column. */
export function legacyNodeFamilyPermissions(permissions: readonly string[]): string[] {
  const kept: string[] = [];
  for (const raw of permissions) {
    if (typeof raw !== 'string' || raw.length === 0) continue;
    const parsed = parseScopedPermission(raw);
    const base = parsed.malformed ? raw : parsed.base;
    if (NODE_PERMISSIONS.includes(base) || base === 'node.server_manage') kept.push(raw);
  }
  return kept;
}

/**
 * Remove node-family values from a legacy Role.permissions column. The new
 * role editor replaces grants explicitly; leaving stale node-family legacy
 * values behind would keep feeding assignment pairing.
 */
export function stripNodeFamilyLegacyPermissions(permissions: readonly string[]): string[] {
  const kept: string[] = [];
  for (const raw of permissions) {
    if (typeof raw !== 'string' || raw.length === 0) {
      kept.push(raw);
      continue;
    }
    const parsed = parseScopedPermission(raw);
    const base = parsed.malformed ? raw : parsed.base;
    if (NODE_PERMISSIONS.includes(base) || base === 'node.server_manage') continue;
    kept.push(raw);
  }
  return kept;
}

export function buildNodePairingGrants(
  capabilities: NodePairingCapabilities,
  target: NodePairingTarget,
): NormalizedGrant[] {
  const pairedNodePermissions = [
    ...new Set([
      ...capabilities.nodePermissions,
      'node.read',
      'node.view_stats',
      ...(capabilities.legacyNodeManage ? ['node.create_servers', 'node.agent_control'] : []),
    ]),
  ].sort();
  const grants: NormalizedGrant[] = [{
    scope: 'node',
    nodeId: target.nodeId,
    serverId: null,
    permissions: pairedNodePermissions,
    expiresAt: target.expiresAt,
  }];
  if (capabilities.legacyNodeManage) {
    grants.push({
      scope: 'node_servers',
      nodeId: target.nodeId,
      serverId: null,
      permissions: [...SERVER_PERMISSIONS].sort(),
      expiresAt: target.expiresAt,
    });
  }
  return grants;
}

export interface NodeAssignmentPairingRecord {
  nodeId: string | null;
  expiresAt: Date | null;
  nodePermissions: readonly string[];
  serverPermissions: readonly string[];
}

/** An expired row grants nothing and is treated as absent everywhere. */
export function isExpiredNodeAssignment(
  row: { expiresAt: Date | null },
  now = new Date(),
): boolean {
  return row.expiresAt !== null && row.expiresAt.getTime() <= now.getTime();
}

/**
 * Effective grants of one grants-mode NodeAssignment row against the holder's
 * current (non-expiring) pairing capabilities. This is the single derivation
 * shared by the resolver (what a user actually has) and the role-assignment
 * coverage footprint (what assigning or removing the role would change):
 *
 * - expired rows grant nothing;
 * - recorded nodePermissions/serverPermissions are intersected with the live
 *   pairing derived with `excludeExpiringGrants: true`;
 * - the baseline node.read/node.view_stats permissions are present only when the
 *   row recorded a non-empty nodePermissions set (matching the resolver).
 */
export function effectiveNodeAssignmentGrants(
  row: NodeAssignmentPairingRecord,
  capabilities: NodePairingCapabilities,
  now = new Date(),
): NormalizedGrant[] {
  if (isExpiredNodeAssignment(row, now)) return [];
  const livePairing = buildNodePairingGrants(capabilities, {
    nodeId: row.nodeId,
    expiresAt: row.expiresAt,
  });
  const liveNodePermissions = new Set(
    livePairing.find((grant) => grant.scope === 'node')?.permissions ?? [],
  );
  const liveServerPermissions = new Set(
    livePairing.find((grant) => grant.scope === 'node_servers')?.permissions ?? [],
  );
  const effectiveNodePermissions = row.nodePermissions.filter((permission) =>
    liveNodePermissions.has(permission),
  );
  if (row.nodePermissions.length > 0) {
    for (const baseline of ['node.read', 'node.view_stats']) {
      if (!effectiveNodePermissions.includes(baseline)) effectiveNodePermissions.push(baseline);
    }
  }
  const effectiveServerPermissions = row.serverPermissions.filter((permission) =>
    liveServerPermissions.has(permission),
  );

  const grants: NormalizedGrant[] = [];
  if (effectiveNodePermissions.length > 0) {
    grants.push({
      scope: 'node',
      nodeId: row.nodeId,
      serverId: null,
      permissions: effectiveNodePermissions,
      expiresAt: row.expiresAt,
    });
  }
  if (effectiveServerPermissions.length > 0) {
    grants.push({
      scope: 'node_servers',
      nodeId: row.nodeId,
      serverId: null,
      permissions: effectiveServerPermissions,
      expiresAt: row.expiresAt,
    });
  }
  return grants;
}
