import type {
  CompileInput,
  GrantRow,
  GrantSource,
  KeyCompileInput,
  NormalizedGrant,
  RoleRow,
  ShareRow,
} from './types.js';
import {
  expandLegacyForMigration,
  expandLegacyShareForMigration,
  type NormalizeIssue,
} from './normalize.js';
import { SERVER_PERMISSIONS } from './vocabulary.js';

export interface LegacyRole {
  id: string;
  name: string;
  permissions: readonly string[];
  personalForUserId?: string | null;
  migratedFrom?: readonly string[];
  administratorLevel?: boolean;
}

export interface LegacyRoleServerGrant {
  id: string;
  roleId: string;
  serverId: string;
  permissions: readonly string[];
}

export interface LegacyRoleNodeGrant {
  id: string;
  roleId: string;
  nodeId: string | null;
  permissions: readonly string[];
}

export interface LegacyNodeAssignment {
  id: string;
  nodeId: string | null;
  userId?: string | null;
  roleId?: string | null;
  expiresAt?: Date | null;
}

export interface LegacyShare {
  id: string;
  userId: string;
  serverId: string;
  serverOwnerId: string;
  permissions: readonly string[];
  grantedById?: string | null;
  systemOwnerGrant?: boolean;
}

export interface LegacyUserFixture {
  userId: string;
  now: Date;
  banned?: boolean;
  lockedUntil?: Date | null;
  roles: readonly LegacyRole[];
  roleServerGrants?: readonly LegacyRoleServerGrant[];
  roleNodeGrants?: readonly LegacyRoleNodeGrant[];
  nodeAssignments?: readonly LegacyNodeAssignment[];
  shares?: readonly LegacyShare[];
  grants?: readonly GrantRow[];
  personalRole?: RoleRow | null;
}

export interface LegacyAdapterResult<T> {
  value: T;
  issues: NormalizeIssue[];
}

function prefixed(prefix: string, issues: readonly NormalizeIssue[]): NormalizeIssue[] {
  return issues.map((issue) => ({ ...issue, message: `${prefix}: ${issue.message}` }));
}

function normalizedRow(
  id: string,
  role: LegacyRole,
  grant: NormalizedGrant,
  source?: GrantSource,
): GrantRow {
  return {
    ...grant,
    id,
    roleId: role.id,
    roleName: role.name,
    permissions: [...grant.permissions],
    source: source ?? {
      kind: role.personalForUserId ? 'direct' : 'role',
      roleId: role.id,
      roleName: role.name,
      migratedFrom: role.migratedFrom ?? [],
    },
  };
}

function activeAssignment(assignment: LegacyNodeAssignment, now: Date): boolean {
  if (assignment.expiresAt === null || assignment.expiresAt === undefined) return true;
  const expiry = assignment.expiresAt.getTime();
  return !Number.isNaN(expiry) && expiry > now.getTime();
}

/** Convert one user's legacy rows without reading a database or changing live auth. */
export function adaptLegacyUser(fixture: LegacyUserFixture): LegacyAdapterResult<CompileInput> {
  const issues: NormalizeIssue[] = [];
  const roleIds = new Set(fixture.roles.map((role) => role.id));
  const roles: RoleRow[] = [];
  const pairingGrants: GrantRow[] = [];
  const nodePermissions = new Set<string>();
  let legacyNodeManage = false;

  for (const legacyRole of fixture.roles) {
    const expanded = expandLegacyForMigration(legacyRole.permissions, { keepUnknownInPanel: true });
    issues.push(...prefixed(`Role ${legacyRole.name}`, expanded.issues));
    for (const permission of expanded.nodePermissions) nodePermissions.add(permission);
    legacyNodeManage ||= expanded.legacyNodeManage;
    const grants = expanded.grants.map((grant, index) =>
      normalizedRow(`legacy:role:${legacyRole.id}:${index}`, legacyRole, grant),
    );
    roles.push({
      id: legacyRole.id,
      name: legacyRole.name,
      grants,
      personalForUserId: legacyRole.personalForUserId ?? null,
      migratedFrom: legacyRole.migratedFrom ?? [],
      administratorLevel: legacyRole.administratorLevel ?? false,
    });
  }

  for (const grant of fixture.roleServerGrants ?? []) {
    if (!roleIds.has(grant.roleId)) continue;
    const role = fixture.roles.find((entry) => entry.id === grant.roleId);
    if (!role) continue;
    const expanded = expandLegacyShareForMigration(grant.serverId, grant.permissions);
    issues.push(...prefixed(`Role server grant ${grant.id}`, expanded.issues));
    if (expanded.permissions.length === 0) continue;
    pairingGrants.push(normalizedRow(`legacy:server-grant:${grant.id}`, role, {
      scope: 'server',
      nodeId: null,
      serverId: grant.serverId,
      permissions: expanded.permissions,
      expiresAt: null,
    }));
  }

  for (const grant of fixture.roleNodeGrants ?? []) {
    if (!roleIds.has(grant.roleId)) continue;
    const role = fixture.roles.find((entry) => entry.id === grant.roleId);
    if (!role) continue;
    const expanded = expandLegacyForMigration(grant.permissions);
    issues.push(...prefixed(`Role node grant ${grant.id}`, expanded.issues));
    for (const normalized of expanded.grants) {
      if (normalized.scope !== 'node_servers') {
        issues.push({
          code: 'OUT_OF_FAMILY_SHARE',
          message: `Role node grant ${grant.id}: only server-family values are valid`,
          scope: normalized.scope,
          target: normalized.serverId ?? normalized.nodeId,
        });
        continue;
      }
      pairingGrants.push(normalizedRow(`legacy:node-grant:${grant.id}:${pairingGrants.length}`, role, {
        ...normalized,
        scope: 'node_servers',
        nodeId: grant.nodeId,
        serverId: null,
      }));
    }
  }

  const assignments = (fixture.nodeAssignments ?? []).filter((assignment) =>
    (assignment.userId === fixture.userId || (assignment.roleId !== null && assignment.roleId !== undefined && roleIds.has(assignment.roleId))) &&
    activeAssignment(assignment, fixture.now),
  );
  for (const assignment of assignments) {
    const source: GrantSource = assignment.userId === fixture.userId
      ? { kind: 'direct', detail: 'Legacy direct node assignment', migratedFrom: [...roleIds] }
      : {
          kind: 'legacy',
          roleId: assignment.roleId ?? undefined,
          detail: 'Legacy role node assignment',
          migratedFrom: [...roleIds],
        };
    const syntheticRole: LegacyRole = {
      id: assignment.roleId ?? `direct:${fixture.userId}`,
      name: 'Legacy node assignment',
      permissions: [],
    };
    const pairedNodePermissions = legacyNodeManage
      ? [...nodePermissions, 'node.read', 'node.view_stats', 'node.create_servers', 'node.agent_control']
      : [...nodePermissions, 'node.read', 'node.view_stats'];
    const nodeGrant = normalizedRow(`legacy:assignment:${assignment.id}:node`, syntheticRole, {
      scope: 'node',
      nodeId: assignment.nodeId,
      serverId: null,
      permissions: [...new Set(pairedNodePermissions)],
      expiresAt: assignment.expiresAt ?? null,
    }, source);
    pairingGrants.push(nodeGrant);
    if (legacyNodeManage) {
      pairingGrants.push(normalizedRow(`legacy:assignment:${assignment.id}:servers`, syntheticRole, {
        scope: 'node_servers',
        nodeId: assignment.nodeId,
        serverId: null,
        permissions: [...SERVER_PERMISSIONS],
        expiresAt: assignment.expiresAt ?? null,
      }, source));
    }
  }

  const shares: ShareRow[] = [];
  for (const share of fixture.shares ?? []) {
    if (share.userId !== fixture.userId) continue;
    const expanded = expandLegacyShareForMigration(share.serverId, share.permissions);
    issues.push(...prefixed(`Share ${share.id}`, expanded.issues));
    shares.push({
      ...share,
      permissions: expanded.permissions,
    });
  }

  return {
    value: {
      userId: fixture.userId,
      now: fixture.now,
      banned: fixture.banned,
      lockedUntil: fixture.lockedUntil,
      roles,
      personalRole: fixture.personalRole,
      grants: [...pairingGrants, ...(fixture.grants ?? [])],
      shares,
    },
    issues,
  };
}

export interface LegacyApiKeyFixture {
  id: string;
  now: Date;
  allPermissions: boolean;
  permissions: readonly string[];
  expiresAt?: Date | null;
}

/** Convert a legacy flat API-key ceiling into target-aware key grants. */
export function adaptLegacyApiKey(fixture: LegacyApiKeyFixture): LegacyAdapterResult<KeyCompileInput> {
  const expanded = expandLegacyForMigration(fixture.permissions, {
    keepUnknownInPanel: true,
    unscopedNodeTarget: 'all',
  });
  const role: LegacyRole = { id: `apikey:${fixture.id}`, name: 'API key', permissions: [] };
  const grants = expanded.grants.map((grant, index) => normalizedRow(
    `legacy:key:${fixture.id}:${index}`,
    role,
    grant,
    { kind: 'api-key' },
  ));
  if (expanded.nodePermissions.length > 0) {
    grants.push(normalizedRow(`legacy:key:${fixture.id}:node`, role, {
      scope: 'node',
      nodeId: null,
      serverId: null,
      permissions: expanded.nodePermissions,
      expiresAt: null,
    }, { kind: 'api-key' }));
  }
  if (expanded.legacyNodeManage) {
    grants.push(normalizedRow(`legacy:key:${fixture.id}:servers`, role, {
      scope: 'node_servers',
      nodeId: null,
      serverId: null,
      permissions: [...SERVER_PERMISSIONS],
      expiresAt: null,
    }, { kind: 'api-key' }));
  }
  return {
    value: {
      id: fixture.id,
      now: fixture.now,
      allPermissions: fixture.allPermissions,
      grants,
      expiresAt: fixture.expiresAt ?? null,
    },
    issues: prefixed(`API key ${fixture.id}`, expanded.issues),
  };
}
