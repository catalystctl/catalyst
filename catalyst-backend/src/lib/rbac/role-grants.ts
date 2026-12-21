/**
 * Shared role-grant write helpers for the new RBAC editor and the legacy role
 * endpoints' grants-mode adapters (design spec §6.1, §6.2, §7.1).
 *
 * The new editor writes exact grants through normalizeForWrite. The legacy
 * endpoints in grants mode translate their legacy stores (Role.permissions,
 * RoleNodeGrant/RoleServerGrant scope payloads) into grants through the
 * explicit legacy expansion, then reconcile only the grant targets the route
 * owns so untouched scopes (panel/node vs node_servers/server) stay intact.
 */
import type { PrismaClient } from '../../generated/prisma/client.js';
import { ErrorCodes } from '../../shared-types.js';
import { compileGrantList } from './compile.js';
import { RbacGuardError } from './guards.js';
import {
  expandLegacyForMigration,
  expandLegacyShareForMigration,
  normalizeForWrite,
  type NormalizeIssue,
} from './normalize.js';
import { flattenCompiledForLegacy } from './principal.js';
import type {
  GrantScope,
  GrantWriteInput,
  NormalizedGrant,
} from './types.js';
import { classifyPermission, NO_EXPIRY_PERMISSIONS, parseScopedPermission } from './vocabulary.js';

export interface GrantWriteInputShape {
  scope: GrantScope;
  nodeId?: string | null;
  serverId?: string | null;
  permissions: readonly string[];
  expiresAt?: string | Date | null;
}

export interface NormalizedGrantInputRow {
  scope: GrantScope;
  nodeId: string | null;
  serverId: string | null;
  permissions: readonly string[];
  expiresAt: Date | null;
}

export interface LegacyRoleExpansion {
  grants: NormalizedGrant[];
  nodePermissions: string[];
  legacyNodeManage: boolean;
  issues: NormalizeIssue[];
}

export interface PreparedScopeGrantInput {
  mode: 'none' | 'nodes' | 'servers';
  nodeGrants: Array<{ nodeId: string | null; permissions: readonly string[] }>;
  serverGrants: Array<{ serverId: string; permissions: readonly string[] }>;
}

export function grantTargetKey(grant: {
  scope: GrantScope;
  nodeId: string | null;
  serverId: string | null;
}): string {
  return [grant.scope, grant.nodeId ?? '', grant.serverId ?? ''].join('|');
}

function samePermissions(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((permission) => set.has(permission));
}

function sameExpiry(a: Date | null, b: Date | null): boolean {
  if (a === null || b === null) return a === null && b === null;
  return a.getTime() === b.getTime();
}

/** Merge grants with the same role/scope/target (null expiry wins). */
export function mergeNormalizedGrants(grants: readonly NormalizedGrant[]): NormalizedGrant[] {
  const byKey = new Map<string, NormalizedGrant>();
  const order: string[] = [];
  for (const grant of grants) {
    const key = grantTargetKey(grant);
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, {
        scope: grant.scope,
        nodeId: grant.nodeId,
        serverId: grant.serverId,
        permissions: [...new Set(grant.permissions)],
        expiresAt: grant.expiresAt,
      });
      order.push(key);
      continue;
    }
    const permissions = [...new Set([...existing.permissions, ...grant.permissions])];
    let expiresAt = existing.expiresAt;
    if (existing.expiresAt === null || grant.expiresAt === null) {
      expiresAt = null;
    } else if (grant.expiresAt.getTime() > existing.expiresAt.getTime()) {
      expiresAt = grant.expiresAt;
    }
    existing.permissions = permissions;
    existing.expiresAt = expiresAt;
  }
  return order.flatMap((key) => {
    const grant = byKey.get(key);
    return grant === undefined ? [] : [grant];
  });
}

export function normalizeGrantInputsToRows(
  rows: readonly NormalizedGrantInputRow[],
): NormalizedGrant[] {
  return mergeNormalizedGrants(rows.map((row) => ({
    scope: row.scope,
    nodeId: row.nodeId,
    serverId: row.serverId,
    permissions: [...row.permissions],
    expiresAt: row.expiresAt,
  })));
}

/**
 * Legacy-flattened view of a grant set — the same projection
 * flattenCompiledForLegacy gives /auth/me: panel values plus all-target
 * node/node_servers values, with '*' included. The retired admin.read/admin.write
 * aliases are deliberately stripped so they are never persisted into
 * Role.permissions or returned by GET output. Targeted grants never become
 * global through this array. Expired grants are excluded, matching resolver
 * semantics.
 */
export function flattenGrantsForLegacy(grants: readonly NormalizedGrant[]): string[] {
  return [...flattenCompiledForLegacy(compileGrantList(grants))]
    .filter((permission) => permission !== 'admin.write' && permission !== 'admin.read');
}

/**
 * The new editor's strict write normaliser. Accepts exact canonical
 * permissions only and rejects invalid grants with 400 VALIDATION_ERROR.
 */
export async function normalizeGrantsForWrite(
  client: Pick<PrismaClient, 'node' | 'server'>,
  inputs: readonly GrantWriteInputShape[],
): Promise<NormalizedGrant[]> {
  const nodeIds = [...new Set(inputs.map((grant) => grant.nodeId).filter((id): id is string => Boolean(id)))];
  const serverIds = [...new Set(inputs.map((grant) => grant.serverId).filter((id): id is string => Boolean(id)))];
  const [nodes, servers] = await Promise.all([
    nodeIds.length > 0 ? client.node.findMany({ where: { id: { in: nodeIds } }, select: { id: true } }) : [],
    serverIds.length > 0 ? client.server.findMany({ where: { id: { in: serverIds } }, select: { id: true } }) : [],
  ]);
  const nodeSet = new Set(nodes.map((node) => node.id));
  const serverSet = new Set(servers.map((server) => server.id));
  const writeInputs: GrantWriteInput[] = inputs.map((grant) => ({
    scope: grant.scope,
    nodeId: grant.nodeId ?? null,
    serverId: grant.serverId ?? null,
    permissions: [...grant.permissions],
    expiresAt: grant.expiresAt === null || grant.expiresAt === undefined
      ? null
      : grant.expiresAt instanceof Date
        ? grant.expiresAt
        : new Date(grant.expiresAt),
  }));
  const result = normalizeForWrite(writeInputs, {
    exists: ({ kind, id }) => kind === 'node' ? nodeSet.has(id) : serverSet.has(id),
  });
  if (!result.ok) {
    throw new RbacGuardError(
      result.issues.map((issue) => issue.message).join('; '),
      400,
      'VALIDATION_ERROR',
    );
  }

  // RoleGrant has one row per role/scope/target; expiry is not part of the
  // uniqueness key. Reject ambiguous duplicate target rows explicitly.
  const byTarget = new Map<string, NormalizedGrant>();
  for (const grant of result.grants) {
    const key = grantTargetKey(grant);
    const existing = byTarget.get(key);
    if (existing === undefined) {
      byTarget.set(key, grant);
      continue;
    }
    const existingExpiry = existing.expiresAt?.getTime() ?? null;
    const nextExpiry = grant.expiresAt?.getTime() ?? null;
    if (existingExpiry !== nextExpiry) {
      throw new RbacGuardError(
        'Each target can have only one expiry; combine its permissions into one row',
        400,
        'VALIDATION_ERROR',
      );
    }
    existing.permissions = [...new Set([...existing.permissions, ...grant.permissions])];
  }
  return [...byTarget.values()];
}

/** Replace every grant row of a role (new editor replace-all semantics). */
export async function replaceRoleGrants(
  client: Pick<PrismaClient, 'roleGrant'>,
  roleId: string,
  grants: readonly NormalizedGrant[],
): Promise<void> {
  await client.roleGrant.deleteMany({ where: { roleId } });
  if (grants.length > 0) {
    await client.roleGrant.createMany({
      data: grants.map((grant) => ({
        roleId,
        scope: grant.scope,
        nodeId: grant.nodeId,
        serverId: grant.serverId,
        permissions: [...grant.permissions],
        expiresAt: grant.expiresAt,
      })),
    });
  }
}

/**
 * Apply only the grant targets that changed between `before` and `after`.
 * Unchanged rows (for example panel/node grants on a scope-only update, or
 * scope grants on a panel-only update) are left untouched.
 */
export async function writeRoleGrantDiff(
  client: Pick<PrismaClient, 'roleGrant'>,
  roleId: string,
  before: readonly NormalizedGrant[],
  after: readonly NormalizedGrant[],
): Promise<void> {
  const beforeByKey = new Map(before.map((grant) => [grantTargetKey(grant), grant]));
  const afterByKey = new Map(after.map((grant) => [grantTargetKey(grant), grant]));
  const toDelete: NormalizedGrant[] = [];
  const toCreate: NormalizedGrant[] = [];

  for (const [key, previous] of beforeByKey) {
    const next = afterByKey.get(key);
    if (next === undefined) {
      toDelete.push(previous);
      continue;
    }
    if (!samePermissions(previous.permissions, next.permissions) || !sameExpiry(previous.expiresAt, next.expiresAt)) {
      toDelete.push(previous);
    }
  }
  for (const [key, next] of afterByKey) {
    const previous = beforeByKey.get(key);
    if (previous === undefined) {
      toCreate.push(next);
      continue;
    }
    if (!samePermissions(previous.permissions, next.permissions) || !sameExpiry(previous.expiresAt, next.expiresAt)) {
      toCreate.push(next);
    }
  }

  if (toDelete.length > 0) {
    await client.roleGrant.deleteMany({
      where: {
        roleId,
        OR: toDelete.map((grant) => ({
          scope: grant.scope,
          nodeId: grant.nodeId,
          serverId: grant.serverId,
        })),
      },
    });
  }
  if (toCreate.length > 0) {
    await client.roleGrant.createMany({
      data: toCreate.map((grant) => ({
        roleId,
        scope: grant.scope,
        nodeId: grant.nodeId,
        serverId: grant.serverId,
        permissions: [...grant.permissions],
        expiresAt: grant.expiresAt,
      })),
    });
  }
}

/** True when Prisma reports a Serializable isolation failure (P2034). */
export function isSerializationFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2034';
}

/**
 * Run a grant write in a Serializable transaction, retrying once on a
 * serialization failure (P2034). A persistent failure answers 409 CONFLICT.
 */
export async function runSerializableGrantRetry<T>(
  client: PrismaClient,
  callback: (tx: PrismaClient) => Promise<T>,
): Promise<T> {
  const run = () => client.$transaction(
    (tx) => callback(tx as unknown as PrismaClient),
    { maxWait: 10_000, timeout: 60_000, isolationLevel: 'Serializable' },
  );
  try {
    return await run();
  } catch (error) {
    if (!isSerializationFailure(error)) throw error;
    try {
      return await run();
    } catch (retryError) {
      if (isSerializationFailure(retryError)) {
        throw new RbacGuardError(
          'Concurrent role change conflict; please retry',
          409,
          ErrorCodes.CONFLICT,
        );
      }
      throw retryError;
    }
  }
}

/**
 * Explicit legacy expansion for a role's Role.permissions array, validating
 * scoped targets against existing nodes/servers (matching the migration).
 */
export async function expandLegacyRolePermissions(
  client: Pick<PrismaClient, 'node' | 'server'>,
  permissions: readonly string[],
  options: { keepUnknownInPanel?: boolean } = {},
): Promise<LegacyRoleExpansion> {
  const nodeIds = new Set<string>();
  const serverIds = new Set<string>();
  for (const raw of permissions) {
    if (typeof raw !== 'string' || raw.length === 0) continue;
    const parsed = parseScopedPermission(raw);
    if (parsed.malformed || parsed.target === null) continue;
    const classification = classifyPermission(parsed.base);
    if (parsed.base === 'node.server_manage' ||
      (classification.kind === 'canonical' && classification.family === 'node')) {
      nodeIds.add(parsed.target);
    } else if (classification.kind === 'canonical' && classification.family === 'server') {
      serverIds.add(parsed.target);
    }
  }
  const [nodes, servers] = await Promise.all([
    nodeIds.size > 0
      ? client.node.findMany({ where: { id: { in: [...nodeIds] } }, select: { id: true } })
      : [],
    serverIds.size > 0
      ? client.server.findMany({ where: { id: { in: [...serverIds] } }, select: { id: true } })
      : [],
  ]);
  const nodeSet = new Set(nodes.map((node) => node.id));
  const serverSet = new Set(servers.map((server) => server.id));
  const expanded = expandLegacyForMigration(permissions, {
    keepUnknownInPanel: options.keepUnknownInPanel,
    exists: ({ kind, id }) => kind === 'node' ? nodeSet.has(id) : serverSet.has(id),
  });
  return {
    grants: expanded.grants,
    nodePermissions: expanded.nodePermissions,
    legacyNodeManage: expanded.legacyNodeManage,
    issues: expanded.issues,
  };
}

/** PAIRING_REQUIRED and preserved unknown panel tokens are informational. */
export function fatalLegacyIssues(issues: readonly NormalizeIssue[]): NormalizeIssue[] {
  return issues.filter((issue) => issue.code !== 'PAIRING_REQUIRED' && issue.preserved !== true);
}

export interface ScopeExpiryOptions {
  /**
   * The role's current grants (including expired rows). When supplied, a
   * rewritten target keeps its existing unexpired expiry and a target whose
   * current row is expired is never recreated.
   */
  current?: readonly NormalizedGrant[];
  now?: Date;
}

function scopeCurrentByKey(
  current: readonly NormalizedGrant[] | undefined,
): Map<string, NormalizedGrant> | null {
  if (current === undefined) return null;
  return new Map(
    current
      .filter((grant) => grant.scope === 'node_servers' || grant.scope === 'server')
      .map((grant) => [grantTargetKey(grant), grant]),
  );
}

function resolveScopeGrantExpiry(
  grant: NormalizedGrant,
  currentByKey: Map<string, NormalizedGrant> | null,
  now: Date,
): NormalizedGrant | null {
  if (currentByKey === null) return grant;
  const existing = currentByKey.get(grantTargetKey(grant));
  if (existing === undefined) return grant;
  if (existing.expiresAt !== null && existing.expiresAt.getTime() <= now.getTime()) {
    return null;
  }
  return { ...grant, expiresAt: existing.expiresAt };
}

/** Translate a validated legacy scope payload into node_servers/server grants. */
export function translatePreparedRoleScope(
  scope: PreparedScopeGrantInput,
  options: ScopeExpiryOptions = {},
): NormalizedGrant[] {
  const grants: NormalizedGrant[] = [];
  for (const nodeGrant of scope.nodeGrants) {
    const expanded = expandLegacyForMigration(nodeGrant.permissions);
    for (const normalized of expanded.grants) {
      if (normalized.scope !== 'node_servers') continue;
      grants.push({
        scope: 'node_servers',
        nodeId: nodeGrant.nodeId,
        serverId: null,
        permissions: [...normalized.permissions],
        expiresAt: null,
      });
    }
  }
  for (const serverGrant of scope.serverGrants) {
    const expanded = expandLegacyShareForMigration(serverGrant.serverId, serverGrant.permissions);
    if (expanded.permissions.length === 0) continue;
    grants.push({
      scope: 'server',
      nodeId: null,
      serverId: serverGrant.serverId,
      permissions: [...expanded.permissions],
      expiresAt: null,
    });
  }
  const currentByKey = scopeCurrentByKey(options.current);
  const now = options.now ?? new Date();
  return mergeNormalizedGrants(
    mergeNormalizedGrants(grants)
      .map((grant) => resolveScopeGrantExpiry(grant, currentByKey, now))
      .filter((grant): grant is NormalizedGrant => grant !== null),
  );
}

/**
 * Reconcile the grants owned by a legacy Role.permissions write as
 * per-permission deltas against the role's CURRENT grant rows.
 *
 * added   = expand(after) − expand(before column), per target
 * removed = expand(before column) − expand(after), per target
 *
 * Only the delta permissions are added to / removed from the matching current
 * row (created when missing, deleted when it becomes empty); permissions outside
 * the delta — including grants the new editor added or cleared while the legacy
 * column was stale — are never touched. Node-family values produce no grant
 * (§7.1 step 6); they stay in Role.permissions to feed step-8 assignment pairing.
 */
export function applyLegacyPermissionTranslation(
  current: readonly NormalizedGrant[],
  beforeExpansion: readonly NormalizedGrant[],
  afterExpansion: readonly NormalizedGrant[],
): NormalizedGrant[] {
  const beforeByKey = new Map(beforeExpansion.map((grant) => [grantTargetKey(grant), grant]));
  const afterByKey = new Map(afterExpansion.map((grant) => [grantTargetKey(grant), grant]));
  const result = new Map(
    current.map((grant) => [grantTargetKey(grant), { ...grant, permissions: [...grant.permissions] }]),
  );

  for (const key of new Set([...beforeByKey.keys(), ...afterByKey.keys()])) {
    const beforeGrant = beforeByKey.get(key);
    const afterGrant = afterByKey.get(key);
    const beforePermissions = new Set(beforeGrant?.permissions ?? []);
    const afterPermissions = new Set(afterGrant?.permissions ?? []);
    const added = [...afterPermissions].filter((permission) => !beforePermissions.has(permission));
    const removed = [...beforePermissions].filter((permission) => !afterPermissions.has(permission));
    if (added.length === 0 && removed.length === 0) continue;

    const row = result.get(key);
    if (row === undefined) {
      // No current row on this target: only additions can create one.
      if (added.length > 0 && afterGrant !== undefined) {
        if (afterGrant.expiresAt !== null) {
          const protectedPermissions = added.filter((permission) => NO_EXPIRY_PERMISSIONS.has(permission));
          if (protectedPermissions.length > 0) {
            throw new RbacGuardError(
              `protected-class grants (${protectedPermissions.join(', ')}) cannot expire`,
              400,
              ErrorCodes.VALIDATION_ERROR,
            );
          }
        }
        result.set(key, {
          scope: afterGrant.scope,
          nodeId: afterGrant.nodeId,
          serverId: afterGrant.serverId,
          permissions: added,
          expiresAt: afterGrant.expiresAt,
        });
      }
      continue;
    }
    if (row.expiresAt !== null) {
      const protectedPermissions = added.filter((permission) => NO_EXPIRY_PERMISSIONS.has(permission));
      if (protectedPermissions.length > 0) {
        throw new RbacGuardError(
          `protected-class grants (${protectedPermissions.join(', ')}) cannot expire`,
          400,
          ErrorCodes.VALIDATION_ERROR,
        );
      }
    }
    const next = [
      ...new Set([
        ...row.permissions.filter((permission) => !removed.includes(permission)),
        ...added,
      ]),
    ];
    if (next.length === 0) {
      result.delete(key);
    } else {
      // Keep the current row (and its expiry); only the delta permissions change.
      row.permissions = next;
    }
  }
  return mergeNormalizedGrants([...result.values()]);
}

/**
 * Scope store ownership: replace every node_servers and server grant with the
 * translated scope set, keeping panel and node grants untouched. A rewritten
 * target keeps its existing unexpired expiry; a target whose current row is
 * expired is never recreated.
 */
export function applyPreparedScopeTranslation(
  current: readonly NormalizedGrant[],
  scopeGrants: readonly NormalizedGrant[],
  options: { now?: Date } = {},
): NormalizedGrant[] {
  const kept = current.filter((grant) => grant.scope !== 'node_servers' && grant.scope !== 'server');
  const currentByKey = scopeCurrentByKey(current);
  const now = options.now ?? new Date();
  const resolved = scopeGrants
    .map((grant) => resolveScopeGrantExpiry({ ...grant, permissions: [...grant.permissions] }, currentByKey, now))
    .filter((grant): grant is NormalizedGrant => grant !== null);
  return mergeNormalizedGrants([...kept, ...resolved]);
}
