/**
 * Legacy node-assignment adapter (design spec §6.2, §7.1 step 8, §13.6).
 *
 * Once the RBAC migration marker is present, the legacy node-assignment
 * endpoints write NodeAssignment rows with grantsMode: true instead of
 * RoleGrant rows. Each row records the exact step-8 pairing for that holder
 * at assign time: node-scope permissions in nodePermissions, node_servers
 * permissions (when the holder had node.update/node.server_manage) in
 * serverPermissions. The resolver reads these rows back as extra grants.
 *
 * Role targets receive role-local pairing with that role's node permissions;
 * user targets receive the holder's step-8 pairing. Nothing here touches
 * RoleGrant rows, so role-editor grants and adapter assignments can never
 * collide on the same unique key.
 */
import type { PrismaClient } from '../../generated/prisma/client.js';
import {
  assertCanChangeUserAccess,
  assertGrantChangesCovered,
  assertInvariantHoldersRemain,
  invariantHolderCounts,
  isProtectedRole,
  RbacGuardError,
} from './guards.js';
import {
  flushRbacResolver,
  invalidateRbacResolver,
  resolvePrincipal,
} from './resolver.js';
import { canNodeOnTarget, canPanel } from './check.js';
import {
  buildNodePairingGrants,
  deriveHolderNodeCapabilities,
  type NodePairingCapabilities,
} from './node-pairing.js';
import { publishCacheInvalidate } from '../event-bus.js';
import type { GrantScope, NormalizedGrant } from './types.js';

export { deriveRoleNodeCapabilities } from './node-pairing.js';

const ASSIGNMENT_SCOPES = ['node', 'node_servers'] as const;

const holderRoleSelect = {
  id: true,
  name: true,
  permissions: true,
  personalForUserId: true,
  grants: {
    select: {
      id: true,
      roleId: true,
      scope: true,
      nodeId: true,
      serverId: true,
      permissions: true,
      expiresAt: true,
      createdAt: true,
    },
  },
} as const;

const nodeAssignmentSelect = {
  id: true,
  nodeId: true,
  userId: true,
  roleId: true,
  assignedBy: true,
  assignedAt: true,
  expiresAt: true,
  grantsMode: true,
  nodePermissions: true,
  serverPermissions: true,
} as const;

interface GrantRecord {
  id: string;
  roleId: string;
  scope: GrantScope;
  nodeId: string | null;
  serverId: string | null;
  permissions: string[];
  expiresAt: Date | null;
  createdAt: Date;
}

interface HolderRoleRecord {
  id: string;
  name: string;
  permissions: string[];
  personalForUserId: string | null;
  grants: GrantRecord[];
}

interface NodeAssignmentRow {
  id: string;
  nodeId: string | null;
  userId: string | null;
  roleId: string | null;
  assignedBy: string | null;
  assignedAt: Date;
  expiresAt: Date | null;
  grantsMode: boolean;
  nodePermissions: string[];
  serverPermissions: string[];
}

export interface GrantAssignmentRecord {
  id: string;
  holderRoleId: string;
  nodeId: string | null;
  nodeName?: string;
  userId: string | null;
  roleId: string | null;
  roleName: string | null;
  assignedBy: string | null;
  assignedAt: Date;
  expiresAt: Date | null;
  source: 'user' | 'role';
}

export interface GrantAssignmentTarget {
  nodeId: string | null;
  targetType: 'user' | 'role';
  targetId: string;
}

function normalized(grant: {
  scope: GrantScope;
  nodeId: string | null;
  serverId: string | null;
  permissions: readonly string[];
  expiresAt: Date | null;
}): NormalizedGrant {
  return {
    scope: grant.scope,
    nodeId: grant.nodeId,
    serverId: grant.serverId,
    permissions: [...new Set(grant.permissions)],
    expiresAt: grant.expiresAt,
  };
}

function assignmentFromRow(
  row: NodeAssignmentRow,
  roleName: string | null,
  nodeName?: string,
): GrantAssignmentRecord {
  const isUser = row.userId !== null;
  return {
    id: row.id,
    holderRoleId: row.roleId ?? '',
    nodeId: row.nodeId,
    ...(nodeName !== undefined ? { nodeName } : {}),
    userId: row.userId,
    roleId: isUser ? null : row.roleId,
    roleName: isUser ? null : roleName,
    assignedBy: row.assignedBy,
    assignedAt: row.assignedAt,
    expiresAt: row.expiresAt,
    source: isUser ? 'user' : 'role',
  };
}

/** Find the holder's role row without creating a personal role. */
async function findHolderRoleForTarget(
  client: PrismaClient,
  targetType: 'user' | 'role',
  targetId: string,
): Promise<HolderRoleRecord | null> {
  if (targetType === 'user') {
    const personal = await client.role.findUnique({
      where: { personalForUserId: targetId },
      select: holderRoleSelect,
    }) as unknown as HolderRoleRecord | null;
    return personal;
  }
  const role = await client.role.findFirst({
    where: { id: targetId, personalForUserId: null },
    select: holderRoleSelect,
  }) as unknown as HolderRoleRecord | null;
  return role;
}

async function loadHolderRoleById(client: PrismaClient, roleId: string): Promise<HolderRoleRecord | null> {
  const role = await client.role.findUnique({
    where: { id: roleId },
    select: holderRoleSelect,
  }) as unknown as HolderRoleRecord | null;
  return role;
}

/**
 * Resolve the pairing capabilities for the assignment holder.
 *
 * Role targets use only that role's own capabilities (role-local pairing).
 * User targets use the legacy cross-role union (all assigned roles plus the
 * personal role) — spec §13.6 runs the holder's full step-8 pairing.
 */
async function holderCapabilities(
  client: PrismaClient,
  input: { targetType: 'user' | 'role'; targetId: string; nodeId: string | null; now: Date },
): Promise<NodePairingCapabilities> {
  if (input.targetType === 'role') {
    const role = await findHolderRoleForTarget(client, 'role', input.targetId);
    if (role === null) {
      throw new RbacGuardError('Role not found', 404, 'ROLE_NOT_FOUND');
    }
    return deriveHolderNodeCapabilities([role], input.nodeId, input.now);
  }
  const user = await client.user.findUnique({
    where: { id: input.targetId },
    select: { id: true },
  });
  if (user === null) {
    throw new RbacGuardError('User not found', 404, 'USER_NOT_FOUND');
  }
  const roles = await client.role.findMany({
    where: {
      OR: [
        { users: { some: { id: input.targetId } } },
        { personalForUserId: input.targetId },
      ],
    },
    select: holderRoleSelect,
  }) as unknown as HolderRoleRecord[];
  return deriveHolderNodeCapabilities(roles, input.nodeId, input.now);
}

/** An expired row grants nothing and is treated as absent everywhere. */
function isExpiredAssignment(row: { expiresAt: Date | null }, now: Date): boolean {
  return row.expiresAt !== null && row.expiresAt.getTime() <= now.getTime();
}

/** True when Prisma reports a Serializable isolation failure (P2034). */
export function isSerializationFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2034';
}

/**
 * Run the assignment write in a Serializable transaction, retrying once on a
 * serialization failure (P2034). A second failure propagates so the route can
 * answer 409 CONFLICT instead of an unexplained 500.
 */
async function runSerializableWithRetry<T>(
  client: PrismaClient,
  callback: (tx: PrismaClient) => Promise<T>,
): Promise<T> {
  const run = () => client.$transaction(
    (tx) => callback(tx as unknown as PrismaClient),
    { isolationLevel: 'Serializable' },
  );
  try {
    return await run();
  } catch (error) {
    if (!isSerializationFailure(error)) throw error;
    return await run();
  }
}

/** The recorded pairing of the existing grants-mode rows coverage will replace. */
function recordedCoverage(rows: readonly NodeAssignmentRow[], now: Date): NormalizedGrant[] {
  return rows
    .filter((row) => row.grantsMode && !isExpiredAssignment(row, now))
    .flatMap((row) => pairingFromRow(row))
    .map((grant) => normalized(grant));
}

function invalidateAssignmentCaches(
  targetType: 'user' | 'role',
  targetId: string,
): void {
  if (targetType === 'user') {
    invalidateRbacResolver(targetId);
  } else {
    flushRbacResolver();
  }
  try {
    publishCacheInvalidate('server-access', { flushAll: true });
  } catch {
    /* cache bus is best-effort */
  }
}

/** Convert a NodeAssignment row's recorded pairing back to NormalizedGrants. */
function pairingFromRow(row: NodeAssignmentRow): NormalizedGrant[] {
  const grants: NormalizedGrant[] = [];
  if (row.nodePermissions.length > 0) {
    grants.push({
      scope: 'node',
      nodeId: row.nodeId,
      serverId: null,
      permissions: [...row.nodePermissions],
      expiresAt: row.expiresAt,
    });
  }
  if (row.serverPermissions.length > 0) {
    grants.push({
      scope: 'node_servers',
      nodeId: row.nodeId,
      serverId: null,
      permissions: [...row.serverPermissions],
      expiresAt: row.expiresAt,
    });
  }
  return grants;
}

export async function assignNodeGrant(
  client: PrismaClient,
  input: {
    nodeId: string | null;
    targetType: 'user' | 'role';
    targetId: string;
    assignedBy: string;
    expiresAt?: Date | null;
    apiKeyId?: string | null;
  },
): Promise<GrantAssignmentRecord> {
  const now = new Date();
  const editor = await resolvePrincipal({
    client,
    userId: input.assignedBy,
    apiKeyId: input.apiKeyId ?? null,
    bypassCache: true,
  });
  await assertAssignmentTargetGates(client, editor, {
    nodeId: input.nodeId,
    userId: input.targetType === 'user' ? input.targetId : null,
    roleId: input.targetType === 'role' ? input.targetId : null,
  });

  const holderFilter = input.targetType === 'user'
    ? { userId: input.targetId, roleId: null }
    : { roleId: input.targetId, userId: null };

  const beforeHolders = await invariantHolderCounts(client);
  const created = await runSerializableWithRetry(client, async (txClient) => {
    // Coverage inputs are read inside the transaction so coverage is computed
    // from the same snapshot the write uses.
    const capabilities = await holderCapabilities(txClient, {
      targetType: input.targetType,
      targetId: input.targetId,
      nodeId: input.nodeId,
      now,
    });
    const pairing = buildNodePairingGrants(capabilities, {
      nodeId: input.nodeId,
      expiresAt: input.expiresAt ?? null,
    });

    // Coverage gate: the editor must hold every permission in the recorded
    // pairing on this target, in both directions (grant and future removal).
    // `before` is the recorded pairing of the active grants-mode rows this
    // write replaces (including the opposite wildcard/specific rows), never
    // the holder's current RoleGrants. Expired rows grant nothing and are
    // excluded, so re-assigning onto an expired row checks only what the new
    // pairing grants (`before` = [] for that row).
    const existingHolderRows = await txClient.nodeAssignment.findMany({
      where: {
        ...holderFilter,
        AND: [
          { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
          ...(input.nodeId === null
            ? []
            : [{ OR: [{ nodeId: input.nodeId }, { nodeId: null }] }]),
        ],
      },
      select: nodeAssignmentSelect,
    }) as unknown as NodeAssignmentRow[];
    const beforeTarget = recordedCoverage(existingHolderRows, now);
    const afterTarget = pairing.map((grant) => normalized(grant));
    assertGrantChangesCovered(editor, beforeTarget, afterTarget, { getServerTarget: () => undefined });

    const nodePermissions = pairing
      .filter((grant) => grant.scope === 'node')
      .flatMap((grant) => grant.permissions);
    const serverPermissions = pairing
      .filter((grant) => grant.scope === 'node_servers')
      .flatMap((grant) => grant.permissions);

    // Resolve the holder role for roleName in the response record.
    let roleName: string | null = null;
    if (input.targetType === 'role') {
      const role = await txClient.role.findFirst({
        where: { id: input.targetId, personalForUserId: null },
        select: { id: true, name: true },
      });
      if (role === null) {
        throw new RbacGuardError('Role not found', 404, 'ROLE_NOT_FOUND');
      }
      roleName = role.name;
    } else {
      const user = await txClient.user.findUnique({
        where: { id: input.targetId },
        select: { id: true },
      });
      if (user === null) {
        throw new RbacGuardError('User not found', 404, 'USER_NOT_FOUND');
      }
    }

    const existing = await txClient.nodeAssignment.findFirst({
      where: { nodeId: input.nodeId, ...holderFilter },
      orderBy: { grantsMode: 'desc' },
      select: nodeAssignmentSelect,
    }) as unknown as NodeAssignmentRow | null;

    let row: NodeAssignmentRow;
    if (existing !== null) {
      // Reuse any existing row for this holder/node, including pre-switch
      // grantsMode:false rows and expired rows, instead of colliding with
      // the unique key. An expired row grants nothing, so reusing it needs
      // no coverage of its stale recorded pairing (excluded from `before`).
      row = await txClient.nodeAssignment.update({
        where: { id: existing.id },
        data: {
          grantsMode: true,
          nodePermissions: [...new Set(nodePermissions)].sort(),
          serverPermissions: [...new Set(serverPermissions)].sort(),
          expiresAt: input.expiresAt ?? null,
          assignedBy: input.assignedBy,
        },
        select: nodeAssignmentSelect,
      }) as unknown as NodeAssignmentRow;
    } else {
      row = await txClient.nodeAssignment.create({
        data: {
          nodeId: input.nodeId,
          userId: input.targetType === 'user' ? input.targetId : null,
          roleId: input.targetType === 'role' ? input.targetId : null,
          assignedBy: input.assignedBy,
          expiresAt: input.expiresAt ?? null,
          grantsMode: true,
          nodePermissions: [...new Set(nodePermissions)].sort(),
          serverPermissions: [...new Set(serverPermissions)].sort(),
        },
        select: nodeAssignmentSelect,
      }) as unknown as NodeAssignmentRow;
    }

    // Mirror the legacy replacement rule: one holder holds either a wildcard
    // or specific-node grantsMode rows, never both. Specific creation removes
    // an active wildcard; wildcard creation removes every specific row,
    // including expired ones (they grant nothing, so no coverage is required
    // for them — they are excluded from `before` above).
    if (input.nodeId !== null) {
      await txClient.nodeAssignment.deleteMany({
        where: {
          ...holderFilter,
          grantsMode: true,
          nodeId: null,
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        },
      });
    } else {
      await txClient.nodeAssignment.deleteMany({
        where: { ...holderFilter, grantsMode: true, nodeId: { not: null } },
      });
    }

    await assertInvariantHoldersRemain(txClient, beforeHolders);
    return { row, roleName };
  });

  invalidateAssignmentCaches(input.targetType, input.targetId);
  return assignmentFromRow(created.row, created.roleName);
}

export async function findGrantAssignmentForTarget(
  client: PrismaClient,
  target: GrantAssignmentTarget,
  options: { includeLegacy?: boolean; includeExpired?: boolean } = {},
): Promise<GrantAssignmentRecord | null> {
  const now = new Date();
  const holderFilter = target.targetType === 'user'
    ? { userId: target.targetId, roleId: null }
    : { roleId: target.targetId, userId: null };
  const row = await client.nodeAssignment.findFirst({
    where: {
      nodeId: target.nodeId,
      ...(options.includeLegacy === true ? {} : { grantsMode: true }),
      // Expired rows grant nothing and are treated as absent, so they never
      // trigger the assign routes' 409. The wildcard-delete route opts back
      // in (includeExpired) so an expired wildcard row stays deletable.
      ...(options.includeExpired === true
        ? {}
        : { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }),
      ...holderFilter,
    },
    orderBy: { grantsMode: 'desc' },
    select: {
      ...nodeAssignmentSelect,
      role: { select: { name: true } },
      node: { select: { name: true } },
    },
  }) as unknown as (NodeAssignmentRow & {
    role: { name: string } | null;
    node: { name: string } | null;
  }) | null;
  if (row === null) return null;
  return assignmentFromRow(row, row.role?.name ?? null, row.node?.name ?? undefined);
}

export async function loadGrantAssignment(
  client: PrismaClient,
  assignmentId: string,
): Promise<GrantAssignmentRecord | null> {
  const row = await client.nodeAssignment.findUnique({
    where: { id: assignmentId },
    select: {
      ...nodeAssignmentSelect,
      role: { select: { name: true } },
      node: { select: { name: true } },
    },
  }) as unknown as (NodeAssignmentRow & {
    role: { name: string } | null;
    node: { name: string } | null;
  }) | null;
  // A RoleGrant id never resolves as an assignment. Pre-switch grantsMode:false
  // NodeAssignment rows are still real assignment rows: grants-mode DELETE may
  // remove them so they cannot block the unique key. PATCH still 404s inside
  // updateGrantAssignmentExpiry.
  if (row === null) return null;
  return assignmentFromRow(row, row.role?.name ?? null, row.node?.name ?? undefined);
}

type LoadedAssignmentRow = NodeAssignmentRow & {
  role: { id: string; name: string; personalForUserId: string | null } | null;
  node: { name: string } | null;
};

async function loadAssignmentRow(
  client: PrismaClient,
  assignmentId: string,
): Promise<LoadedAssignmentRow | null> {
  return await client.nodeAssignment.findUnique({
    where: { id: assignmentId },
    select: {
      ...nodeAssignmentSelect,
      role: { select: { id: true, name: true, personalForUserId: true } },
      node: { select: { name: true } },
    },
  }) as unknown as LoadedAssignmentRow | null;
}

/**
 * Target gates that apply to every assignment mutation, independent of the
 * permission diff (an expired or legacy row has an empty diff, so coverage
 * alone would not enforce them): node.grant_access, protected user/role
 * targets, and the API key's node scope on the row's target.
 */
async function assertAssignmentTargetGates(
  client: PrismaClient,
  editor: Awaited<ReturnType<typeof resolvePrincipal>>,
  row: Pick<NodeAssignmentRow, 'userId' | 'roleId' | 'nodeId'>,
): Promise<void> {
  if (!canPanel(editor, 'node.grant_access')) {
    throw new RbacGuardError('Requires node.grant_access permission');
  }
  if (editor.key !== null && !canNodeOnTarget(editor, 'node.read', row.nodeId)) {
    throw new RbacGuardError('API key does not cover this node');
  }
  if (row.userId !== null) {
    await assertCanChangeUserAccess(client, editor, row.userId, 'user.set_roles');
    return;
  }
  if (row.roleId !== null && !canPanel(editor, '*')) {
    const role = await client.role.findUnique({
      where: { id: row.roleId },
      select: {
        id: true,
        name: true,
        permissions: true,
        personalForUserId: true,
        migratedFrom: true,
        administratorLevel: true,
        grants: {
          select: {
            id: true,
            roleId: true,
            scope: true,
            nodeId: true,
            serverId: true,
            permissions: true,
            expiresAt: true,
          },
        },
      },
    });
    if (role !== null && await isProtectedRole(client, role)) {
      throw new RbacGuardError('Cannot modify protected-role assignments');
    }
  }
}

export async function removeGrantAssignment(
  client: PrismaClient,
  assignmentId: string,
  editorUserId?: string,
  apiKeyId?: string | null,
): Promise<GrantAssignmentRecord | null> {
  const editor = editorUserId === undefined
    ? null
    : await resolvePrincipal({
        client,
        userId: editorUserId,
        apiKeyId: apiKeyId ?? null,
        bypassCache: true,
      });

  const beforeHolders = await invariantHolderCounts(client);
  // Load, expiry check, gates and delete share one Serializable snapshot, so a
  // concurrent re-activation cannot be deleted under stale "expired" coverage.
  const loaded = await runSerializableWithRetry(client, async (txClient) => {
    const row = await loadAssignmentRow(txClient, assignmentId);
    if (row === null) return null;
    if (editor !== null) {
      await assertAssignmentTargetGates(txClient, editor, row);
      // The recorded pairing is what gets removed. A pre-switch grantsMode:false
      // row or an expired row grants nothing, so its stale pairing does not
      // gate its own deletion.
      const pairing = row.grantsMode && !isExpiredAssignment(row, new Date())
        ? pairingFromRow(row)
        : [];
      assertGrantChangesCovered(
        editor,
        pairing.map((grant) => normalized(grant)),
        [],
        { getServerTarget: () => undefined },
      );
    }
    await txClient.nodeAssignment.delete({ where: { id: row.id } });
    await assertInvariantHoldersRemain(txClient, beforeHolders);
    return row;
  });
  if (loaded === null) return null;

  invalidateAssignmentCaches(loaded.userId !== null ? 'user' : 'role', loaded.userId ?? loaded.roleId ?? '');
  return assignmentFromRow(loaded, loaded.role?.name ?? null, loaded.node?.name ?? undefined);
}

export async function updateGrantAssignmentExpiry(
  client: PrismaClient,
  input: {
    assignmentId: string;
    nodeId: string;
    expiresAt: Date | null;
    editorUserId: string;
    apiKeyId?: string | null;
  },
): Promise<{ status: 'ok'; assignment: GrantAssignmentRecord } | { status: 'not_found' } | { status: 'node_mismatch' }> {
  const editor = await resolvePrincipal({
    client,
    userId: input.editorUserId,
    apiKeyId: input.apiKeyId ?? null,
    bypassCache: true,
  });

  const beforeHolders = await invariantHolderCounts(client);
  // Load, expiry check, gates and update share one Serializable snapshot, so
  // coverage is checked against the pairing the row actually holds.
  const result = await runSerializableWithRetry(client, async (txClient) => {
    const loaded = await loadAssignmentRow(txClient, input.assignmentId);
    if (loaded === null || !loaded.grantsMode) return { status: 'not_found' as const };
    if (loaded.nodeId !== input.nodeId) return { status: 'node_mismatch' as const };
    await assertAssignmentTargetGates(txClient, editor, loaded);

    // An active row keeps the union check (before = its recorded pairing). An
    // expired row grants nothing, so re-activating it is checked like a new
    // assign: before = [], after = the recorded pairing it will grant again.
    const pairing = pairingFromRow(loaded);
    const before = isExpiredAssignment(loaded, new Date())
      ? []
      : pairing.map((grant) => normalized(grant));
    const after = pairing.map((grant) => normalized({ ...grant, expiresAt: input.expiresAt }));
    assertGrantChangesCovered(editor, before, after, { getServerTarget: () => undefined });

    const updated = await txClient.nodeAssignment.update({
      where: { id: loaded.id },
      data: { expiresAt: input.expiresAt },
      select: nodeAssignmentSelect,
    }) as unknown as NodeAssignmentRow;
    await assertInvariantHoldersRemain(txClient, beforeHolders);
    return { status: 'ok' as const, loaded, updated };
  });
  if (result.status !== 'ok') return { status: result.status };
  const { loaded, updated } = result;

  const record = assignmentFromRow(
    { ...updated, expiresAt: input.expiresAt },
    loaded.role?.name ?? null,
    loaded.node?.name ?? undefined,
  );
  invalidateAssignmentCaches(
    loaded.userId !== null ? 'user' : 'role',
    loaded.userId ?? loaded.roleId ?? '',
  );
  return { status: 'ok', assignment: record };
}

export async function getGrantsNodeAssignments(
  client: PrismaClient,
  nodeId: string,
): Promise<GrantAssignmentRecord[]> {
  const now = new Date();
  const node = await client.node.findUnique({
    where: { id: nodeId },
    select: { id: true, name: true },
  });
  const rows = await client.nodeAssignment.findMany({
    where: {
      nodeId,
      grantsMode: true,
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    select: {
      ...nodeAssignmentSelect,
      role: { select: { name: true } },
    },
    orderBy: { assignedAt: 'desc' },
  }) as unknown as Array<NodeAssignmentRow & { role: { name: string } | null }>;
  return rows.map((row) => assignmentFromRow(row, row.role?.name ?? null, node?.name ?? ''));
}

export async function getGrantsUserNodeAssignments(
  client: PrismaClient,
  userId: string,
): Promise<{ wildcard: GrantAssignmentRecord | null; assignments: GrantAssignmentRecord[] }> {
  const now = new Date();
  const roles = await client.role.findMany({
    where: {
      OR: [
        { users: { some: { id: userId } } },
        { personalForUserId: userId },
      ],
    },
    select: { id: true, name: true },
  });
  const roleIds = roles.map((role) => role.id);
  const roleNameById = new Map(roles.map((role) => [role.id, role.name]));

  const rows = await client.nodeAssignment.findMany({
    where: {
      grantsMode: true,
      AND: [
        {
          OR: [
            { userId },
            ...(roleIds.length > 0 ? [{ roleId: { in: roleIds } }] : []),
          ],
        },
        { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      ],
    },
    select: {
      ...nodeAssignmentSelect,
      node: { select: { id: true, name: true } },
    },
    orderBy: { assignedAt: 'desc' },
  }) as unknown as Array<NodeAssignmentRow & { node: { id: string; name: string } | null }>;

  let wildcard: GrantAssignmentRecord | null = null;
  const specific: GrantAssignmentRecord[] = [];
  for (const row of rows) {
    const roleName = row.roleId !== null ? roleNameById.get(row.roleId) ?? null : null;
    const record = assignmentFromRow(row, roleName, row.node?.name ?? '');
    if (record.nodeId === null) {
      // Prefer the user's own wildcard (direct assignment wins).
      if (wildcard === null || record.source === 'user') wildcard = record;
    } else {
      specific.push(record);
    }
  }
  specific.sort((left, right) => right.assignedAt.getTime() - left.assignedAt.getTime());
  return { wildcard, assignments: specific };
}

export async function getGrantsRoleNodeAssignments(
  client: PrismaClient,
  role: { id: string; name: string; personalForUserId?: string | null },
): Promise<{ wildcard: GrantAssignmentRecord | null; specific: GrantAssignmentRecord[] }> {
  const now = new Date();
  const rows = await client.nodeAssignment.findMany({
    where: {
      roleId: role.id,
      grantsMode: true,
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    select: {
      ...nodeAssignmentSelect,
      node: { select: { id: true, name: true } },
    },
    orderBy: { assignedAt: 'desc' },
  }) as unknown as Array<NodeAssignmentRow & { node: { id: string; name: string } | null }>;

  let wildcard: GrantAssignmentRecord | null = null;
  const specific: GrantAssignmentRecord[] = [];
  for (const row of rows) {
    const record = assignmentFromRow(row, role.name, row.node?.name ?? '');
    if (record.nodeId === null) wildcard = record;
    else specific.push(record);
  }
  specific.sort((left, right) => right.assignedAt.getTime() - left.assignedAt.getTime());
  return { wildcard, specific };
}
