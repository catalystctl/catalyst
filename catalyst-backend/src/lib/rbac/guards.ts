import type { PrismaClient } from '../../generated/prisma/client.js';
import { compilePrincipal } from './compile.js';
import {
  canPanel,
  coversGrant,
  type CoverageContext,
} from './check.js';
import { adaptLegacyUser } from './legacy.js';
import { resolveUserCompiled } from './resolver.js';
import type {
  GrantRow,
  NormalizedGrant,
  Principal,
} from './types.js';
import { PROTECTED_ACCOUNT_PERMISSIONS } from './vocabulary.js';

export const INVARIANT_PANEL_PERMISSIONS = [
  '*',
  'role.update',
  'user.set_roles',
  'settings.write',
] as const;

export type InvariantPanelPermission = (typeof INVARIANT_PANEL_PERMISSIONS)[number];
export type InvariantHolderCounts = Record<InvariantPanelPermission, number>;

export class RbacGuardError extends Error {
  public readonly params?: Record<string, unknown>;

  constructor(
    message: string,
    public readonly statusCode: 400 | 403 | 404 | 409 = 403,
    public readonly code = 'PERMISSION_DENIED',
    public readonly details?: unknown,
    /** `params` fills the error message's {{placeholders}} (i18n). */
    extras?: { params?: Record<string, unknown> },
  ) {
    super(message);
    this.name = 'RbacGuardError';
    this.params = extras?.params;
  }
}

export async function rbacGrantsOnly(client: PrismaClient): Promise<boolean> {
  const setting = await client.systemSetting.findFirst({
    where: { rbacGrantsVersion: { gte: 1 } },
    select: { id: true },
  });
  return setting !== null;
}

function hasProtectedPanelPermission(compiled: { superuser: boolean; panel: Set<string> }): boolean {
  return compiled.superuser || [...PROTECTED_ACCOUNT_PERMISSIONS].some((permission) => compiled.panel.has(permission));
}

/** Protected status deliberately ignores ban/lock and uses live, uncached rows. */
export async function isProtectedAccount(client: PrismaClient, userId: string, now = new Date()): Promise<boolean> {
  const user = await client.user.findUnique({
    where: { id: userId },
    select: {
      roles: { select: { administratorLevel: true } },
      personalRole: { select: { administratorLevel: true } },
    },
  });
  if (user === null) return false;
  if (user.personalRole?.administratorLevel === true || user.roles.some((role) => role.administratorLevel)) {
    return true;
  }
  const compiled = await resolveUserCompiled({
    client,
    userId,
    now,
    bypassCache: true,
    ignoreAccountStatus: true,
    // An empty principal would read as "not protected": fail closed instead.
    throwOnError: true,
  });
  return hasProtectedPanelPermission(compiled);
}

interface RoleProtectionRow {
  id: string;
  name: string;
  permissions: string[];
  administratorLevel: boolean;
  personalForUserId: string | null;
  migratedFrom: string[];
  grants: Array<{
    id: string;
    roleId: string;
    scope: 'panel' | 'node' | 'node_servers' | 'server';
    nodeId: string | null;
    serverId: string | null;
    permissions: string[];
    expiresAt: Date | null;
  }>;
}

/** Evaluate a role even when it currently has no members. */
export async function isProtectedRole(
  client: PrismaClient,
  role: RoleProtectionRow,
  now = new Date(),
): Promise<boolean> {
  if (role.administratorLevel) return true;
  const grantsOnly = await rbacGrantsOnly(client);
  const grants: GrantRow[] = role.grants.map((grant) => ({ ...grant, roleName: role.name }));
  const input = grantsOnly
    ? {
        userId: `role-protection:${role.id}`,
        now,
        roles: [{
          id: role.id,
          name: role.name,
          grants,
          personalForUserId: role.personalForUserId,
          migratedFrom: role.migratedFrom,
          administratorLevel: role.administratorLevel,
        }],
      }
    : adaptLegacyUser({
        userId: `role-protection:${role.id}`,
        now,
        roles: [{
          id: role.id,
          name: role.name,
          permissions: role.permissions,
          personalForUserId: role.personalForUserId,
          migratedFrom: role.migratedFrom,
          administratorLevel: role.administratorLevel,
        }],
        grants,
      }).value;
  return hasProtectedPanelPermission(compilePrincipal(input));
}

export function assertSuperuser(editor: Principal): void {
  if (!canPanel(editor, '*')) {
    throw new RbacGuardError('Only a superuser can change protected access');
  }
}

export async function assertCanEditRole(
  client: PrismaClient,
  editor: Principal,
  role: RoleProtectionRow & { users?: Array<{ id: string }> },
  options: { allowSelf?: boolean; editorUserId?: string } = {},
): Promise<void> {
  if (role.personalForUserId !== null) {
    throw new RbacGuardError('Personal Direct access roles must be changed through the user access endpoint');
  }
  if (options.allowSelf !== true && options.editorUserId !== undefined &&
    role.users?.some((user) => user.id === options.editorUserId)) {
    throw new RbacGuardError('You cannot edit a role assigned to your own account');
  }

  let protectedRole = await isProtectedRole(client, role);
  if (!protectedRole) {
    for (const member of role.users ?? []) {
      if (await isProtectedAccount(client, member.id)) {
        protectedRole = true;
        break;
      }
    }
  }
  if (protectedRole) {
    assertSuperuser(editor);
    return;
  }
  if (!canPanel(editor, 'role.update')) {
    throw new RbacGuardError('Requires role.update permission');
  }
}

export async function assertCanChangeUserAccess(
  client: PrismaClient,
  editor: Principal,
  targetUserId: string,
  permission: 'user.set_roles' | 'user.update' | 'user.delete' | 'user.ban' | 'user.unban' = 'user.set_roles',
): Promise<void> {
  if (await isProtectedAccount(client, targetUserId)) {
    assertSuperuser(editor);
    return;
  }
  if (!canPanel(editor, permission)) {
    throw new RbacGuardError(`Requires ${permission} permission`);
  }
}

function grantTargetKey(grant: NormalizedGrant): string {
  return [grant.scope, grant.nodeId ?? '', grant.serverId ?? ''].join('|');
}

function expiryKey(grant: NormalizedGrant): string {
  return grant.expiresAt === null ? 'null' : String(grant.expiresAt.getTime());
}

/**
 * Return the permissions whose change must be covered by the editor, per
 * target. Only the symmetric difference (added or removed permissions) needs
 * coverage — unchanged permissions on an edited grant stay untouched — plus
 * every permission whose effective expiry changes, since moving an expiry
 * changes what that permission grants on the target.
 *
 * Expiry is compared per (target, permission), not as a set per target: when
 * several roles are flattened together, an editor must not be able to move an
 * expiry between permissions they do not hold while keeping the target's
 * expiry set identical. Multiple entries on the same (target, permission)
 * merge with null-wins / latest-expiry semantics, matching mergeNormalizedGrants.
 */
export function grantChangeRequirements(
  before: readonly NormalizedGrant[],
  after: readonly NormalizedGrant[],
): NormalizedGrant[] {
  // Build per-(target, permission) → effective expiry maps.
  // Expiry values are 'null' or String(ms), matching expiryKey.
  const buildExpiryMap = (
    grants: readonly NormalizedGrant[],
  ): Map<string, Map<string, string>> => {
    const byTarget = new Map<string, Map<string, string>>();
    for (const grant of grants) {
      const targetKey = grantTargetKey(grant);
      let perms = byTarget.get(targetKey);
      if (perms === undefined) {
        perms = new Map<string, string>();
        byTarget.set(targetKey, perms);
      }
      const expiry = expiryKey(grant);
      for (const permission of grant.permissions) {
        const existing = perms.get(permission);
        if (existing === undefined) {
          perms.set(permission, expiry);
        } else if (existing !== 'null' && expiry === 'null') {
          perms.set(permission, 'null'); // null expiry wins
        } else if (existing !== 'null' && expiry !== 'null' && Number(expiry) > Number(existing)) {
          perms.set(permission, expiry); // latest expiry wins
        }
        // existing === 'null' → keep null (null already wins)
      }
    }
    return byTarget;
  };

  const beforeMap = buildExpiryMap(before);
  const afterMap = buildExpiryMap(after);

  // Target metadata for the output rows.
  const targetMeta = new Map<string, { scope: NormalizedGrant['scope']; nodeId: string | null; serverId: string | null }>();
  for (const grant of [...before, ...after]) {
    const key = grantTargetKey(grant);
    if (!targetMeta.has(key)) {
      targetMeta.set(key, { scope: grant.scope, nodeId: grant.nodeId, serverId: grant.serverId });
    }
  }

  const requirements: NormalizedGrant[] = [];
  for (const [targetKey, meta] of targetMeta) {
    const beforePerms = beforeMap.get(targetKey) ?? new Map<string, string>();
    const afterPerms = afterMap.get(targetKey) ?? new Map<string, string>();
    const required = new Set<string>();

    for (const [permission, beforeExpiry] of beforePerms) {
      const afterExpiry = afterPerms.get(permission);
      if (afterExpiry === undefined || afterExpiry !== beforeExpiry) {
        // Removed, or effective expiry changed.
        required.add(permission);
      }
    }
    for (const permission of afterPerms.keys()) {
      if (!beforePerms.has(permission)) {
        // Added.
        required.add(permission);
      }
    }

    if (required.size === 0) continue;
    requirements.push({
      scope: meta.scope,
      nodeId: meta.nodeId,
      serverId: meta.serverId,
      permissions: [...required],
      expiresAt: null,
    });
  }
  return requirements;
}

export function uncoveredGrantChanges(
  editor: Principal,
  before: readonly NormalizedGrant[],
  after: readonly NormalizedGrant[],
  context: CoverageContext,
): NormalizedGrant[] {
  return grantChangeRequirements(before, after).filter((grant) => !coversGrant(editor, grant, context));
}

export function assertGrantChangesCovered(
  editor: Principal,
  before: readonly NormalizedGrant[],
  after: readonly NormalizedGrant[],
  context: CoverageContext,
): void {
  const uncovered = uncoveredGrantChanges(editor, before, after, context);
  if (uncovered.length > 0) {
    const detail = uncovered.map((grant) => `${grant.scope}:${grant.nodeId ?? grant.serverId ?? 'all'}:${grant.permissions.join(',')}`);
    throw new RbacGuardError(`Cannot add, remove, or narrow access you do not hold: ${detail.join('; ')}`);
  }
}

/**
 * Count active holders directly from current rows. This runs inside the same
 * transaction as a mutation, so a last-holder violation can roll the write back.
 */
export async function invariantHolderCounts(
  client: PrismaClient,
  now = new Date(),
  excludeUserId?: string,
): Promise<InvariantHolderCounts> {
  const grantsOnly = await rbacGrantsOnly(client);
  const counts = {} as InvariantHolderCounts;
  for (const permission of INVARIANT_PANEL_PERMISSIONS) {
    const legacyValues = grantsOnly
      ? []
      : permission === '*'
        ? ['*']
        : [permission, 'admin.write', '*'];
    const panelValues = permission === '*' ? ['*'] : [permission, '*'];
    const roleGrantFilter = {
      some: {
        scope: 'panel' as const,
        permissions: { hasSome: panelValues },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
    };
    const roleFilter = {
      some: {
        OR: [
          ...(legacyValues.length > 0 ? [{ permissions: { hasSome: legacyValues } }] : []),
          { grants: roleGrantFilter },
        ],
      },
    };
    counts[permission] = await client.user.count({
      where: {
        ...(excludeUserId === undefined ? {} : { id: { not: excludeUserId } }),
        banned: false,
        OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }],
        AND: [{
          OR: [
            { roles: roleFilter },
            { personalRole: { is: { OR: [
              ...(legacyValues.length > 0 ? [{ permissions: { hasSome: legacyValues } }] : []),
              { grants: roleGrantFilter },
            ] } } },
          ],
        }],
      },
    });
  }
  return counts;
}

export async function assertInvariantHoldersRemain(
  client: PrismaClient,
  before: InvariantHolderCounts,
  now = new Date(),
  excludeUserId?: string,
): Promise<void> {
  const after = await invariantHolderCounts(client, now, excludeUserId);
  const lost = INVARIANT_PANEL_PERMISSIONS.filter((permission) => before[permission] > 0 && after[permission] === 0);
  if (lost.length > 0) {
    throw new RbacGuardError(
      `This change would remove the last active holder of: ${lost.join(', ')}`,
      409,
      'LAST_ADMIN_HOLDER',
    );
  }
}
