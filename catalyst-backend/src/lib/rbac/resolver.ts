import { prisma } from '../../db.js';
import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { broadcastCacheInvalidate } from '../cache-bus.js';
import { rbacResolverCache } from './cache.js';
import { compileKey, compilePrincipal, createEmptyCompiled } from './compile.js';
import {
  adaptLegacyApiKey,
  adaptLegacyUser,
  type LegacyNodeAssignment,
  type LegacyRole,
  type LegacyRoleNodeGrant,
  type LegacyRoleServerGrant,
  type LegacyShare,
} from './legacy.js';
import { normalizeForWrite, normalizeShareForWrite } from './normalize.js';
import {
  deriveHolderNodeCapabilities,
  effectiveNodeAssignmentGrants,
} from './node-pairing.js';
import type { NodeCapabilityRole, NodePairingCapabilities } from './node-pairing.js';
import type {
  Compiled,
  CompileInput,
  GrantRow,
  GrantScope,
  GrantSource,
  GrantWriteInput,
  KeyCompileInput,
  Principal,
  RoleRow,
  ShareRow,
} from './types.js';
import { GRANT_SCOPES } from './types.js';

export type RbacResolverLegacyMode = 'auto' | 'legacy' | 'grants';

export interface ResolveUserCompiledOptions {
  userId: string;
  client?: PrismaClient;
  now?: Date;
  bypassCache?: boolean;
  legacyMode?: RbacResolverLegacyMode;
  /** Compile authority for guards without applying ban/lock status. Never cached. */
  ignoreAccountStatus?: boolean;
  /** Request-preloaded ServerAccess rows. Always bypasses the snapshot cache. */
  shareOverrides?: readonly LegacyShare[];
  /**
   * Rethrow resolution errors instead of returning an empty principal. Only for
   * guards where an empty result would mean "allow" (protected-account checks).
   */
  throwOnError?: boolean;
}

export interface ResolvePrincipalOptions extends ResolveUserCompiledOptions {
  apiKeyId?: string | null;
}

type ResolvedMode = Exclude<RbacResolverLegacyMode, 'auto'>;

interface GrantRecord {
  id: string;
  roleId: string;
  scope: GrantScope;
  nodeId: string | null;
  serverId: string | null;
  permissions: string[];
  expiresAt: Date | null;
}

interface RoleRecord {
  id: string;
  name: string;
  permissions?: readonly string[];
  personalForUserId: string | null;
  migratedFrom: readonly string[];
  administratorLevel: boolean;
}

interface LoadedRoleRecord extends RoleRecord {
  grants: GrantRecord[];
  serverGrants: LegacyRoleServerGrant[];
  nodeGrants: LegacyRoleNodeGrant[];
}

interface UserRecord {
  id: string;
  banned: boolean;
  lockedUntil: Date | null;
  roles: RoleRecord[];
  personalRole: RoleRecord | null;
}

interface AccessRecord {
  id: string;
  userId: string;
  serverId: string;
  permissions: string[];
  grantedById: string | null;
  systemOwnerGrant: boolean;
  server: { ownerId: string };
}

interface ApiKeyRecord {
  id: string;
  userId: string;
  enabled: boolean;
  expiresAt: Date | null;
  allPermissions: boolean;
  permissions: string[];
  grants: unknown;
}

interface GrantsModeAssignmentRecord {
  id: string;
  nodeId: string | null;
  userId: string | null;
  roleId: string | null;
  expiresAt: Date | null;
  nodePermissions: string[];
  serverPermissions: string[];
  role: { id: string; name: string; personalForUserId: string | null } | null;
}

interface UserSnapshot {
  input: CompileInput;
  validUntil: number | null;
}

interface KeySnapshot {
  input: KeyCompileInput;
  allPermissions: boolean;
  enabled: boolean;
  expiresAt: Date | null;
  validUntil: number | null;
}

const grantSelect = {
  id: true,
  roleId: true,
  scope: true,
  nodeId: true,
  serverId: true,
  permissions: true,
  expiresAt: true,
} as const;

const roleSelect = {
  id: true,
  name: true,
  permissions: true,
  personalForUserId: true,
  migratedFrom: true,
  administratorLevel: true,
} as const;

const clientIds = new WeakMap<object, number>();
let nextClientId = 1;

function clientId(client: PrismaClient): number {
  const existing = clientIds.get(client);
  if (existing !== undefined) return existing;
  const id = nextClientId;
  nextClientId += 1;
  clientIds.set(client, id);
  return id;
}

function cacheKey(
  kind: 'user' | 'key',
  client: PrismaClient,
  mode: ResolvedMode,
  userId: string,
  apiKeyId: string | null = null,
): string {
  return JSON.stringify([kind, clientId(client), mode, userId, apiKeyId]);
}

async function resolveMode(client: PrismaClient, requested: RbacResolverLegacyMode): Promise<ResolvedMode> {
  if (requested === 'legacy' || requested === 'grants') return requested;
  if (requested !== 'auto') throw new Error('Unknown RBAC resolver mode');
  // There can be unrelated SystemSetting rows. Any row at version >= 1 is the
  // migration marker, matching rbacGrantsOnly() in the guards module.
  const migrated = await client.systemSetting.findFirst({
    where: { rbacGrantsVersion: { gte: 1 } },
    select: { id: true },
  });
  return migrated === null ? 'legacy' : 'grants';
}

function grantRow(row: GrantRecord, role: RoleRecord): GrantRow {
  return {
    id: row.id,
    roleId: row.roleId,
    roleName: role.name,
    scope: row.scope,
    nodeId: row.nodeId,
    serverId: row.serverId,
    permissions: [...(row.permissions ?? [])],
    expiresAt: row.expiresAt ?? null,
  };
}

function roleRow(role: LoadedRoleRecord): RoleRow {
  return {
    id: role.id,
    name: role.name,
    personalForUserId: role.personalForUserId ?? null,
    migratedFrom: [...(role.migratedFrom ?? [])],
    administratorLevel: role.administratorLevel ?? false,
    grants: (role.grants ?? []).map((grant) => grantRow(grant, role)),
  };
}

function legacyRole(role: RoleRecord): LegacyRole {
  return {
    id: role.id,
    name: role.name,
    permissions: [...(role.permissions ?? [])],
    personalForUserId: role.personalForUserId ?? null,
    migratedFrom: [...(role.migratedFrom ?? [])],
    administratorLevel: role.administratorLevel ?? false,
  };
}

function legacyShare(row: AccessRecord): LegacyShare {
  if (row.server === null || row.server === undefined) {
    throw new Error('Share target server is missing');
  }
  return {
    id: row.id,
    userId: row.userId,
    serverId: row.serverId,
    serverOwnerId: row.server.ownerId,
    permissions: [...(row.permissions ?? [])],
    grantedById: row.grantedById ?? null,
    systemOwnerGrant: row.systemOwnerGrant ?? false,
  };
}

function explicitShare(share: LegacyShare): ShareRow {
  // ServerAccess is already the explicit share store after cutover. Normalize
  // its values as exact server-family values; never run legacy alias expansion
  // on this path.
  const normalized = normalizeShareForWrite({
    serverId: share.serverId,
    permissions: share.permissions,
  });
  return {
    id: share.id,
    userId: share.userId,
    serverId: share.serverId,
    serverOwnerId: share.serverOwnerId,
    permissions: normalized.grants[0]?.permissions ?? [],
    grantedById: share.grantedById ?? null,
    systemOwnerGrant: share.systemOwnerGrant ?? false,
  };
}

function expiryDates(input: CompileInput): Date[] {
  const dates: Date[] = [];
  const add = (grant: { expiresAt: Date | null }): void => {
    if (grant.expiresAt !== null && grant.expiresAt !== undefined) dates.push(grant.expiresAt);
  };
  for (const grant of input.grants ?? []) add(grant);
  for (const role of input.roles ?? []) for (const grant of role.grants ?? []) add(grant);
  for (const grant of input.personalRole?.grants ?? []) add(grant);
  return dates;
}

function earliestFutureExpiry(dates: readonly Date[], now: Date): number | null {
  const nowMs = now.getTime();
  let earliest: number | null = null;
  for (const date of dates) {
    const expiry = date.getTime();
    if (Number.isNaN(expiry) || expiry <= nowMs) continue;
    if (earliest === null || expiry < earliest) earliest = expiry;
  }
  return earliest;
}

function userValidUntil(input: CompileInput, now: Date): number | null {
  const dates = expiryDates(input);
  if (input.lockedUntil !== null && input.lockedUntil !== undefined) dates.push(input.lockedUntil);
  return earliestFutureExpiry(dates, now);
}

function keyValidUntil(input: KeyCompileInput, now: Date): number | null {
  const dates = input.grants.map((grant) => grant.expiresAt).filter((date): date is Date => date !== null);
  if (input.expiresAt !== null && input.expiresAt !== undefined) dates.push(input.expiresAt);
  return earliestFutureExpiry(dates, now);
}

async function loadUserSnapshot(
  client: PrismaClient,
  userId: string,
  mode: ResolvedMode,
  now: Date,
  shareOverrides?: readonly LegacyShare[],
): Promise<UserSnapshot | null> {
  const user = await client.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      banned: true,
      lockedUntil: true,
      roles: { select: roleSelect },
      personalRole: { select: roleSelect },
    },
  }) as unknown as UserRecord | null;
  if (user === null) return null;

  const assigned = user.roles ?? [];
  const personal = user.personalRole ?? null;
  const assignedIds = new Set(assigned.map((role) => role.id));
  const personalId = personal?.id ?? null;
  const baseRoles = personal !== null && !assignedIds.has(personal.id)
    ? [...assigned, personal]
    : [...assigned];
  const roleIds = baseRoles.map((role) => role.id);

  // Grants mode must not depend on any legacy grant/assignment store. Besides
  // avoiding unnecessary reads, this keeps the cutover path usable during the
  // later removal release. The one exception is grantsMode NodeAssignment rows
  // written by the legacy-endpoint adapter: those are first-class grant
  // records in grants mode and are compiled as extra node/node_servers grants.
  const [grantRows, serverGrantRows, nodeGrantRows, assignmentRows, grantsModeAssignmentRows, accessRows] = await Promise.all([
    client.roleGrant.findMany({
      where: { roleId: { in: roleIds } },
      select: grantSelect,
    }),
    mode === 'legacy'
      ? client.roleServerGrant.findMany({
          where: { roleId: { in: roleIds } },
          select: { id: true, roleId: true, serverId: true, permissions: true },
        })
      : Promise.resolve([]),
    mode === 'legacy'
      ? client.roleNodeGrant.findMany({
          where: { roleId: { in: roleIds } },
          select: { id: true, roleId: true, nodeId: true, permissions: true },
        })
      : Promise.resolve([]),
    mode === 'legacy'
      ? client.nodeAssignment.findMany({
          where: {
            grantsMode: false,
            OR: [{ userId }, { roleId: { in: roleIds } }],
          },
          select: { id: true, nodeId: true, userId: true, roleId: true, expiresAt: true },
        })
      : Promise.resolve([]),
    mode === 'grants'
      ? client.nodeAssignment.findMany({
          where: {
            grantsMode: true,
            OR: [
              { expiresAt: null },
              { expiresAt: { gt: now } },
            ],
            AND: [
              {
                OR: [
                  { userId },
                  ...(roleIds.length > 0 ? [{ roleId: { in: roleIds } }] : []),
                ],
              },
            ],
          },
          select: {
            id: true,
            nodeId: true,
            userId: true,
            roleId: true,
            expiresAt: true,
            nodePermissions: true,
            serverPermissions: true,
            role: { select: { id: true, name: true, personalForUserId: true } },
          },
        })
      : Promise.resolve([]),
    client.serverAccess.findMany({
      where: { userId },
      select: {
        id: true,
        userId: true,
        serverId: true,
        permissions: true,
        grantedById: true,
        systemOwnerGrant: true,
        server: { select: { ownerId: true } },
      },
    }),
  ]);

  const roles: LoadedRoleRecord[] = baseRoles.map((role) => ({
    ...role,
    grants: [],
    serverGrants: [],
    nodeGrants: [],
  }));
  const roleById = new Map(roles.map((role) => [role.id, role]));
  for (const grant of grantRows as unknown as GrantRecord[]) {
    roleById.get(grant.roleId)?.grants.push(grant);
  }
  for (const grant of serverGrantRows as unknown as LegacyRoleServerGrant[]) {
    roleById.get(grant.roleId)?.serverGrants.push(grant);
  }
  for (const grant of nodeGrantRows as unknown as LegacyRoleNodeGrant[]) {
    roleById.get(grant.roleId)?.nodeGrants.push(grant);
  }

  const allRoles = roles;
  const assignedRoles = roles.filter((role) => assignedIds.has(role.id));
  const personalRole = personalId === null ? null : roleById.get(personalId) ?? null;
  const assignments = assignmentRows as unknown as LegacyNodeAssignment[];
  const grantsModeAssignments = grantsModeAssignmentRows as unknown as GrantsModeAssignmentRecord[];
  const shares = shareOverrides ?? (accessRows as unknown as AccessRecord[]).map(legacyShare);

  let input: CompileInput;
  if (mode === 'legacy') {
    const newGrants = allRoles.flatMap((role) => role.grants.map((grant) => grantRow(grant, role)));
    input = adaptLegacyUser({
      userId,
      now,
      banned: user.banned,
      lockedUntil: user.lockedUntil,
      // Including the personal role here lets the legacy adapter retain any
      // pre-cutover direct permissions as well as its new RoleGrant rows.
      roles: allRoles.map(legacyRole),
      personalRole: null,
      roleServerGrants: allRoles.flatMap((role) => role.serverGrants),
      roleNodeGrants: allRoles.flatMap((role) => role.nodeGrants),
      nodeAssignments: assignments,
      shares,
      grants: newGrants,
    }).value;
  } else {
    // Grants mode: compile grantsMode NodeAssignment rows as extra
    // node/node_servers grants with a distinguishable source kind. Each row
    // records the step-8 pairing captured at assign time, but its effective
    // grant is recorded pairing ∩ live pairing for the holder (recomputed now
    // from non-expiring capabilities), plus node.read/node.view_stats. A
    // narrowed role therefore narrows the assignment, and an expiring
    // RoleGrant can never be baked into a permanent assignment.
    const livePairingCache = new Map<string, NodePairingCapabilities>();
    const userPairingRoles: NodeCapabilityRole[] = allRoles.map((role) => ({
      permissions: role.permissions ?? [],
      grants: role.grants,
    }));
    const liveCapabilitiesFor = (assignment: GrantsModeAssignmentRecord): NodePairingCapabilities => {
      const isUserTarget = assignment.userId === userId;
      const cacheKey = isUserTarget
        ? `user|${assignment.nodeId ?? '*'}`
        : `role|${assignment.roleId ?? ''}|${assignment.nodeId ?? '*'}`;
      const cached = livePairingCache.get(cacheKey);
      if (cached !== undefined) return cached;
      let capabilities: NodePairingCapabilities;
      if (isUserTarget) {
        capabilities = deriveHolderNodeCapabilities(userPairingRoles, assignment.nodeId, now);
      } else {
        const holderRole = assignment.roleId === null ? undefined : roleById.get(assignment.roleId);
        capabilities = deriveHolderNodeCapabilities(
          holderRole === undefined
            ? []
            : [{ permissions: holderRole.permissions ?? [], grants: holderRole.grants }],
          assignment.nodeId,
          now,
        );
      }
      livePairingCache.set(cacheKey, capabilities);
      return capabilities;
    };

    const assignmentGrants: GrantRow[] = [];
    for (const assignment of grantsModeAssignments) {
      const isUserTarget = assignment.userId === userId;
      const sourceRole = assignment.role;
      const source: GrantSource = {
        kind: 'node-assignment',
        roleId: sourceRole?.id ?? assignment.roleId ?? undefined,
        roleName: sourceRole?.name ?? undefined,
        detail: isUserTarget ? 'Node assignment (user)' : 'Node assignment (role)',
      };
      const effectiveGrants = effectiveNodeAssignmentGrants(
        assignment,
        liveCapabilitiesFor(assignment),
        now,
      );
      for (const grant of effectiveGrants) {
        assignmentGrants.push({
          ...grant,
          id: `node-assignment:${assignment.id}:${grant.scope === 'node' ? 'node' : 'servers'}`,
          roleId: sourceRole?.id ?? assignment.roleId ?? `assignment:${assignment.id}`,
          roleName: sourceRole?.name,
          source,
        });
      }
    }
    input = {
      userId,
      now,
      banned: user.banned,
      lockedUntil: user.lockedUntil,
      roles: assignedRoles.map(roleRow),
      personalRole: personalRole === null ? null : roleRow(personalRole),
      grants: assignmentGrants,
      shares: shares.map(explicitShare),
    };
  }

  return {
    input,
    // Explicit shares are high-churn revocation boundaries. Re-read them
    // instead of allowing a cached row to survive a direct share update.
    validUntil: shares.length > 0 ? now.getTime() : userValidUntil(input, now),
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jsonTarget(value: unknown, field: 'nodeId' | 'serverId'): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error(`API key grant ${field} must be a string or null`);
  return value;
}

function jsonExpiry(value: unknown): Date | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' && typeof value !== 'number' && !(value instanceof Date)) {
    throw new Error('API key grant expiresAt must be a date string or null');
  }
  const expiry = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(expiry.getTime())) throw new Error('API key grant expiresAt is invalid');
  return expiry;
}

function parseKeyGrantInputs(value: unknown): GrantWriteInput[] {
  if (!Array.isArray(value)) throw new Error('API key grants must be an array');
  return value.map((entry): GrantWriteInput => {
    if (!isObject(entry)) throw new Error('API key grant must be an object');
    if (typeof entry.scope !== 'string' || !GRANT_SCOPES.includes(entry.scope as GrantScope)) {
      throw new Error('API key grant scope is invalid');
    }
    if (!Array.isArray(entry.permissions) || entry.permissions.some((permission) => typeof permission !== 'string')) {
      throw new Error('API key grant permissions must be strings');
    }
    return {
      scope: entry.scope as GrantScope,
      nodeId: jsonTarget(entry.nodeId, 'nodeId'),
      serverId: jsonTarget(entry.serverId, 'serverId'),
      permissions: [...entry.permissions] as string[],
      expiresAt: jsonExpiry(entry.expiresAt),
    };
  });
}

function exactKeyGrants(key: ApiKeyRecord): GrantRow[] {
  // Plugin-token preservation: unknown panel values deliberately retained by
  // the migration (adaptLegacyApiKey keepUnknownInPanel) must survive the
  // read-back instead of closing the key. Every other rule stays strict, so
  // corruption or hand-edited invalid values still fail closed.
  const normalized = normalizeForWrite(parseKeyGrantInputs(key.grants), { preserveUnknownPanelTokens: true });
  // Stored key JSON is a write-time normalized artifact. Treat corruption or
  // hand-edited invalid values as a closed key rather than partially widening
  // or silently accepting a different ceiling.
  if (!normalized.ok) throw new Error('API key grants failed exact normalization');
  return normalized.grants.map((grant, index) => ({
    ...grant,
    id: `apikey:${key.id}:grant:${index}`,
    roleId: `apikey:${key.id}`,
    roleName: 'API key',
    permissions: [...grant.permissions],
    source: { kind: 'api-key' },
  }));
}

async function loadKeySnapshot(
  client: PrismaClient,
  userId: string,
  apiKeyId: string,
  now: Date,
): Promise<KeySnapshot | null> {
  const key = await client.apikey.findUnique({
    where: { id: apiKeyId },
    select: {
      id: true,
      userId: true,
      enabled: true,
      expiresAt: true,
      allPermissions: true,
      permissions: true,
      grants: true,
    },
  }) as unknown as ApiKeyRecord | null;
  // A key id is never allowed to fall back to the user's unbounded principal.
  if (key === null || key.userId !== userId) return null;

  const databaseNull = key.grants === null || key.grants === Prisma.DbNull;
  const allPermissions = key.allPermissions && databaseNull;
  const input = databaseNull
    ? adaptLegacyApiKey({
        id: key.id,
        now,
        allPermissions: key.allPermissions,
        permissions: key.permissions ?? [],
        expiresAt: key.expiresAt,
      }).value
    : {
        id: key.id,
        now,
        // Non-NULL JSON is an exact ceiling, even if a corrupt row also has
        // the legacy allPermissions flag set.
        allPermissions: false,
        grants: exactKeyGrants(key),
        expiresAt: key.expiresAt ?? null,
      };
  return {
    input,
    allPermissions,
    enabled: key.enabled !== false,
    expiresAt: key.expiresAt ?? null,
    validUntil: keyValidUntil(input, now),
  };
}

function shouldBypass(options: ResolveUserCompiledOptions): boolean {
  return options.bypassCache === true || options.ignoreAccountStatus === true || options.shareOverrides !== undefined;
}

async function getUserSnapshot(
  client: PrismaClient,
  options: ResolveUserCompiledOptions,
  mode: ResolvedMode,
  now: Date,
): Promise<UserSnapshot | null> {
  const key = cacheKey('user', client, mode, options.userId);
  const bypass = shouldBypass(options);
  if (!bypass) {
    const cached = rbacResolverCache.get<UserSnapshot>(key, now);
    if (cached !== undefined) return cached;
  }
  const snapshot = await loadUserSnapshot(client, options.userId, mode, now, options.shareOverrides);
  if (snapshot !== null && !bypass) {
    rbacResolverCache.set(key, snapshot, {
      userId: options.userId,
      now,
      validUntil: snapshot.validUntil,
    });
  }
  return snapshot;
}

async function getKeySnapshot(
  client: PrismaClient,
  options: ResolvePrincipalOptions,
  mode: ResolvedMode,
  now: Date,
  apiKeyId: string,
): Promise<KeySnapshot | null> {
  const key = cacheKey('key', client, mode, options.userId, apiKeyId);
  const bypass = shouldBypass(options);
  if (!bypass) {
    const cached = rbacResolverCache.get<KeySnapshot>(key, now);
    if (cached !== undefined) return cached;
  }
  const snapshot = await loadKeySnapshot(client, options.userId, apiKeyId, now);
  if (snapshot !== null && !bypass) {
    rbacResolverCache.set(key, snapshot, {
      userId: options.userId,
      now,
      validUntil: snapshot.validUntil,
    });
  }
  return snapshot;
}

function compileUser(snapshot: UserSnapshot, now: Date, ignoreAccountStatus: boolean): Compiled {
  return compilePrincipal({
    ...snapshot.input,
    now,
    banned: ignoreAccountStatus ? false : snapshot.input.banned,
    lockedUntil: ignoreAccountStatus ? null : snapshot.input.lockedUntil,
  });
}

function emptyKey(apiKeyId: string): Principal['key'] {
  return {
    allPermissions: false,
    compiled: createEmptyCompiled(`apikey:${apiKeyId}`),
  };
}

function keyIsActive(snapshot: KeySnapshot, now: Date): boolean {
  if (!snapshot.enabled) return false;
  if (snapshot.expiresAt === null) return true;
  const expiry = snapshot.expiresAt.getTime();
  return !Number.isNaN(expiry) && expiry > now.getTime();
}

function compileKeySnapshot(snapshot: KeySnapshot, now: Date): NonNullable<Principal['key']> {
  const keyUserId = `apikey:${snapshot.input.id}`;
  if (!keyIsActive(snapshot, now)) {
    return { allPermissions: false, compiled: createEmptyCompiled(keyUserId) };
  }
  return {
    // compileKey also checks expiry; keyIsActive additionally prevents the
    // allPermissions shortcut in check.ts from bypassing an expired key.
    allPermissions: snapshot.allPermissions,
    compiled: compileKey({ ...snapshot.input, now }),
  };
}

function emptyPrincipal(userId: string, apiKeyId?: string | null): Principal {
  return {
    user: createEmptyCompiled(userId),
    key: apiKeyId === undefined || apiKeyId === null ? null : emptyKey(apiKeyId),
  };
}

/** Resolve only the user's compiled authority, optionally for guard checks. */
export async function resolveUserCompiled(options: ResolveUserCompiledOptions): Promise<Compiled> {
  const userId = options?.userId ?? '';
  try {
    const now = options.now ?? new Date();
    if (Number.isNaN(now.getTime())) return createEmptyCompiled(userId);
    const client = options.client ?? prisma;
    const mode = await resolveMode(client, options.legacyMode ?? 'auto');
    const snapshot = await getUserSnapshot(client, options, mode, now);
    return snapshot === null
      ? createEmptyCompiled(userId)
      : compileUser(snapshot, now, options.ignoreAccountStatus === true);
  } catch (error) {
    if (options?.throwOnError === true) throw error;
    // Resolution is an authorization boundary: no error may become allow.
    return createEmptyCompiled(userId);
  }
}

/** Resolve a user and, when supplied, that user's API-key ceiling. */
export async function resolvePrincipal(options: ResolvePrincipalOptions): Promise<Principal> {
  const userId = options?.userId ?? '';
  const apiKeyId = options?.apiKeyId;
  try {
    const now = options.now ?? new Date();
    if (Number.isNaN(now.getTime())) return emptyPrincipal(userId, apiKeyId);
    const client = options.client ?? prisma;
    const mode = await resolveMode(client, options.legacyMode ?? 'auto');
    const snapshot = await getUserSnapshot(client, options, mode, now);
    if (snapshot === null) return emptyPrincipal(userId, apiKeyId);
    const user = compileUser(snapshot, now, options.ignoreAccountStatus === true);
    if (apiKeyId === undefined || apiKeyId === null) return { user, key: null };
    const keySnapshot = await getKeySnapshot(client, options, mode, now, apiKeyId);
    return {
      user,
      key: keySnapshot === null ? emptyKey(apiKeyId) : compileKeySnapshot(keySnapshot, now),
    };
  } catch {
    return emptyPrincipal(userId, apiKeyId);
  }
}

/** Invalidate this resolver locally and through the existing permissions bus. */
export function invalidateRbacResolver(userId?: string): void {
  rbacResolverCache.invalidate(userId);
  broadcastCacheInvalidate('permissions', userId === undefined ? { flushAll: true } : { userId });
}

/** Flush every resolver entry, including entries for injected DB clients. */
export function flushRbacResolver(): void {
  invalidateRbacResolver();
}
