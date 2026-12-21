import type { PrismaClient } from '../../generated/prisma/client.js';
import {
  deriveHolderNodeCapabilities,
  effectiveNodeAssignmentGrants,
  isExpiredNodeAssignment,
  type NodeCapabilityRole,
} from './node-pairing.js';
import type { GrantScope } from './types.js';

interface CapabilityGrantRow {
  scope: GrantScope;
  nodeId: string | null;
  serverId: string | null;
  permissions: string[];
  expiresAt: Date | null;
}

interface CapabilityRoleRow {
  permissions: string[];
  grants: CapabilityGrantRow[];
}

const capabilityRoleSelect = {
  permissions: true,
  grants: {
    select: {
      scope: true,
      nodeId: true,
      serverId: true,
      permissions: true,
      expiresAt: true,
    },
  },
} as const;

const assignmentSelect = {
  id: true,
  nodeId: true,
  userId: true,
  roleId: true,
  expiresAt: true,
  nodePermissions: true,
  serverPermissions: true,
} as const;

interface AssignmentRow {
  id: string;
  nodeId: string | null;
  userId: string | null;
  roleId: string | null;
  expiresAt: Date | null;
  nodePermissions: string[];
  serverPermissions: string[];
}

function samePermissionSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const set = new Set(left);
  return right.every((permission) => set.has(permission));
}

function toCapabilityRole(row: CapabilityRoleRow): NodeCapabilityRole {
  return { permissions: row.permissions, grants: row.grants };
}

/**
 * S1: assignments only ever shrink.
 *
 * After any write that can change a holder's live pairing, narrow every
 * affected grants-mode NodeAssignment row to recorded ∩ live pairing, using the
 * exact resolver derivation. Narrowing never widens a row; regaining a
 * permission on an existing assignment requires re-assigning through the
 * coverage-checked node-assignment adapter.
 *
 * - userIds: narrows user-target rows of those users (live pairing = all of the
 *   user's assigned roles plus the personal role).
 * - roleIds: narrows role-target rows of those roles (live pairing = the role's
 *   own capabilities, matching the resolver).
 *
 * Expired rows grant nothing in the resolver and are left untouched so their
 * recorded pairing stays intact for a later expiry re-activation check.
 */
export async function narrowAssignmentsForHolders(
  tx: Pick<PrismaClient, 'nodeAssignment' | 'user' | 'role'>,
  input: { userIds?: readonly string[]; roleIds?: readonly string[] },
  now = new Date(),
): Promise<number> {
  const userIds = [...new Set(input.userIds ?? [])].filter((id) => id.length > 0);
  const roleIds = [...new Set(input.roleIds ?? [])].filter((id) => id.length > 0);
  if (userIds.length === 0 && roleIds.length === 0) return 0;

  const [userRows, roleRows, assignmentRows] = await Promise.all([
    userIds.length > 0
      ? tx.user.findMany({
          where: { id: { in: userIds } },
          select: {
            id: true,
            roles: { select: { id: true, ...capabilityRoleSelect } },
            personalRole: { select: { id: true, ...capabilityRoleSelect } },
          },
        })
      : Promise.resolve([]),
    roleIds.length > 0
      ? tx.role.findMany({
          where: { id: { in: roleIds } },
          select: { id: true, ...capabilityRoleSelect },
        })
      : Promise.resolve([]),
    tx.nodeAssignment.findMany({
      where: {
        grantsMode: true,
        OR: [
          ...(userIds.length > 0 ? [{ userId: { in: userIds }, roleId: null }] : []),
          ...(roleIds.length > 0 ? [{ roleId: { in: roleIds }, userId: null }] : []),
        ],
      },
      select: assignmentSelect,
    }),
  ]) as unknown as [
    Array<{
      id: string;
      roles: Array<CapabilityRoleRow & { id: string }>;
      personalRole: (CapabilityRoleRow & { id: string }) | null;
    }>,
    Array<CapabilityRoleRow & { id: string }>,
    AssignmentRow[],
  ];

  const userRoles = new Map<string, NodeCapabilityRole[]>();
  for (const user of userRows) {
    const seen = new Set<string>();
    const roles: NodeCapabilityRole[] = [];
    for (const role of user.roles) {
      if (seen.has(role.id)) continue;
      seen.add(role.id);
      roles.push(toCapabilityRole(role));
    }
    if (user.personalRole !== null && !seen.has(user.personalRole.id)) {
      seen.add(user.personalRole.id);
      roles.push(toCapabilityRole(user.personalRole));
    }
    userRoles.set(user.id, roles);
  }

  const roleCapabilities = new Map<string, NodeCapabilityRole[]>();
  for (const role of roleRows) {
    roleCapabilities.set(role.id, [toCapabilityRole(role)]);
  }

  let narrowed = 0;
  for (const assignment of assignmentRows) {
    if (isExpiredNodeAssignment(assignment, now)) continue;
    const isUserTarget = assignment.userId !== null;
    const holderRoles = isUserTarget
      ? userRoles.get(assignment.userId as string) ?? []
      : roleCapabilities.get(assignment.roleId ?? '') ?? [];
    const capabilities = deriveHolderNodeCapabilities(holderRoles, assignment.nodeId, now);
    const effectiveGrants = effectiveNodeAssignmentGrants(assignment, capabilities, now);
    const nextNodePermissions = [...new Set(
      effectiveGrants.find((grant) => grant.scope === 'node')?.permissions ?? [],
    )].sort();
    const nextServerPermissions = [...new Set(
      effectiveGrants.find((grant) => grant.scope === 'node_servers')?.permissions ?? [],
    )].sort();
    if (
      samePermissionSet(assignment.nodePermissions, nextNodePermissions) &&
      samePermissionSet(assignment.serverPermissions, nextServerPermissions)
    ) {
      continue;
    }
    await tx.nodeAssignment.update({
      where: { id: assignment.id },
      data: {
        nodePermissions: nextNodePermissions,
        serverPermissions: nextServerPermissions,
      },
    });
    narrowed += 1;
  }
  return narrowed;
}
