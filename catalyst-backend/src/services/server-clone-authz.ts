import { prisma } from '../db.js';
import { effectiveServerPermissionsUser } from '../lib/rbac/check.js';
import { compilePrincipal } from '../lib/rbac/compile.js';
import { adaptLegacyUser } from '../lib/rbac/legacy.js';
import {
  expandLegacyShareForMigration,
  normalizeShareForWrite,
} from '../lib/rbac/normalize.js';
import { rbacGrantsOnly } from '../lib/rbac/guards.js';
import type { GrantRow } from '../lib/rbac/types.js';
import type { CloneAuth } from './server-clone-types.js';

export interface CloneCoverageIssue {
  surface: 'access' | 'roleGrants';
  rowId: string;
  permissions: string[];
  reason: 'uncovered' | 'invalid';
}

interface CloneSourceTarget {
  id: string;
  nodeId: string;
  ownerId: string;
}

interface CoverageArgs {
  source: CloneSourceTarget;
  targetOwnerId: string;
  includeAccess: boolean;
  includeRoleGrants: boolean;
  auth: CloneAuth;
}

function grantRow(row: Omit<GrantRow, 'roleName'>, roleName: string): GrantRow {
  return {
    id: row.id,
    roleId: row.roleId,
    roleName,
    scope: row.scope,
    nodeId: row.nodeId ?? null,
    serverId: row.serverId ?? null,
    permissions: [...(row.permissions ?? [])],
    expiresAt: row.expiresAt ?? null,
  };
}

/**
 * Return the server rights a linked role would have on the source. ServerRole
 * itself has no permission column, but older consumers can give the link
 * meaning, so cloning it must not smuggle in rights the caller lacks.
 */
async function linkedRolePermissions(
  roleId: string,
  source: CloneSourceTarget,
  grantsOnly: boolean,
): Promise<{ permissions: string[]; invalid: boolean }> {
  const role = await prisma.role.findUnique({
    where: { id: roleId },
    include: { grants: true, serverGrants: true, nodeGrants: true, nodeAssignments: true },
  });
  if (!role || role.personalForUserId !== null) return { permissions: [], invalid: true };

  const now = new Date();
  const userId = `clone-role:${role.id}`;
  const target = { id: source.id, nodeId: source.nodeId, ownerId: source.ownerId };
  let compiled;
  if (grantsOnly) {
    compiled = compilePrincipal({
      userId,
      now,
      roles: [{
        id: role.id,
        name: role.name,
        grants: role.grants.map((row) => grantRow(row, role.name)),
        personalForUserId: null,
        migratedFrom: role.migratedFrom,
        administratorLevel: role.administratorLevel,
      }],
      grants: [],
      shares: [],
    });
  } else {
    const adapted = adaptLegacyUser({
      userId,
      now,
      roles: [{
        id: role.id,
        name: role.name,
        permissions: role.permissions,
        personalForUserId: null,
        migratedFrom: role.migratedFrom,
        administratorLevel: role.administratorLevel,
      }],
      roleServerGrants: role.serverGrants,
      roleNodeGrants: role.nodeGrants,
      nodeAssignments: role.nodeAssignments,
      grants: role.grants.map((row) => grantRow(row, role.name)),
    });
    compiled = compilePrincipal(adapted.value);
  }
  return {
    permissions: [...effectiveServerPermissionsUser(compiled, target)],
    invalid: false,
  };
}

function shareCoverage(
  sourceId: string,
  permissions: readonly string[],
  effective: ReadonlySet<string>,
  grantsOnly: boolean,
): { permissions: string[]; invalid: boolean } {
  const normalized = grantsOnly
    ? (() => {
        const result = normalizeShareForWrite({ serverId: sourceId, permissions });
        return {
          permissions: result.grants.flatMap((grant) => grant.permissions),
          invalid: !result.ok,
        };
      })()
    : (() => {
        const result = expandLegacyShareForMigration(sourceId, permissions);
        return { permissions: result.permissions, invalid: result.issues.length > 0 };
      })();
  return {
    permissions: normalized.permissions.filter((permission) => !effective.has(permission)),
    invalid: normalized.invalid,
  };
}

/**
 * Find access rows or role links whose rights are not covered by the caller's
 * effective source set (including a scoped API-key ceiling). Invalid stored
 * values are reported as well; they are never copied as a way to bypass the
 * write normalizer.
 */
export async function findCloneCoverageIssues(args: CoverageArgs): Promise<CloneCoverageIssue[]> {
  const { source, auth } = args;
  if (!args.includeAccess && !args.includeRoleGrants) return [];
  const effective = new Set(auth.sourcePermissions);
  const grantsOnly = await rbacGrantsOnly(prisma);
  const issues: CloneCoverageIssue[] = [];

  if (args.includeAccess) {
    const rows = await prisma.serverAccess.findMany({
      where: {
        serverId: source.id,
        systemOwnerGrant: false,
        userId: { notIn: [source.ownerId, args.targetOwnerId] },
      },
    });
    for (const row of rows) {
      const coverage = shareCoverage(source.id, row.permissions, effective, grantsOnly);
      if (coverage.invalid || coverage.permissions.length > 0) {
        issues.push({
          surface: 'access',
          rowId: row.id,
          permissions: coverage.permissions.length > 0 ? coverage.permissions : [...row.permissions],
          reason: coverage.invalid ? 'invalid' : 'uncovered',
        });
      }
    }
  }

  if (args.includeRoleGrants) {
    const links = await prisma.serverRole.findMany({ where: { serverId: source.id } });
    for (const link of links) {
      const role = await linkedRolePermissions(link.roleId, source, grantsOnly);
      const uncovered = role.permissions.filter((permission) => !effective.has(permission));
      if (role.invalid || uncovered.length > 0) {
        issues.push({
          surface: 'roleGrants',
          rowId: link.id,
          permissions: uncovered,
          reason: role.invalid ? 'invalid' : 'uncovered',
        });
      }
    }
  }
  return issues;
}
