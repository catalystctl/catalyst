/**
 * Pure RBAC data-migration planner: snapshot in, deterministic plan out.
 *
 * Zero-DB module. The service (services/rbac-migration.ts) loads the snapshot
 * from Prisma, calls buildRbacMigrationPlan, and applies the writes. Every
 * output (grant writes, share/invite rewrites, quarantine actions, notes,
 * dry-run differences, checksums) is a deterministic function of the snapshot
 * and `now`, so a plan can be verified by re-planning and comparing checksums.
 *
 * Node pairing algorithm (preserves today's cross-role behavior once, without
 * freezing same-role access):
 * 1. Expand each role's non-assignment stores (Role.permissions,
 *    RoleServerGrant, RoleNodeGrant) into new-style grants, mirroring
 *    adaptLegacyUser exactly.
 * 2. For each active role assignment, write same-role pairing grants from
 *    that role's OWN node permissions (+ node.read/node.view_stats, plus
 *    node.create_servers/node.agent_control when that role itself holds
 *    legacy manage (node.server_manage / node.update) — mirroring
 *    adaptLegacyUser), plus a full node_servers grant only when that role
 *    itself holds legacy manage.
 * 3. For each user, compute the legacy union across all their roles for every
 *    active direct/role assignment and write only the missing remainder into
 *    the user's personal Direct access role, tagged with the latest assignment
 *    expiry on that target (null = non-expiring). The remainder is computed
 *    against the grants active just before that latest expiry; because grants
 *    only expire (never appear) over time, the union then equals the legacy
 *    answer at now AND at every expiry boundary.
 * 4. Merge duplicate role/target rows: null expiry wins (non-expiring),
 *    otherwise the latest expiry; permissions union.
 *
 * The dry run compiles both sides through the same public modules the
 * resolver uses: the legacy side via adaptLegacyUser (resolver legacy mode),
 * the migrated side via the post-apply RoleGrant rows and normalized shares
 * (resolver grants mode). Differences are attributed to an explicit
 * intentional-change id or reported as unexplained (which blocks apply).
 */

import { createHash } from 'node:crypto';
import {
  canCreateServerOn,
  canServer,
  canUseSftp,
  isServerVisible,
  nodeAllows,
  nodeServersAllows,
  panelAllows,
  serverAllows,
} from './check.js';
import { compileKey, compilePrincipal } from './compile.js';
import {
  adaptLegacyApiKey,
  adaptLegacyUser,
  type LegacyNodeAssignment,
  type LegacyRole,
  type LegacyRoleNodeGrant,
  type LegacyRoleServerGrant,
  type LegacyShare,
} from './legacy.js';
import {
  expandLegacyForMigration,
  expandLegacyShareForMigration,
  normalizeForWrite,
  normalizeShareForWrite,
  type ExistsCallback,
  type NormalizeIssue,
} from './normalize.js';
import type {
  Compiled,
  GrantRow,
  GrantScope,
  KeyCompileInput,
  Principal,
  RoleRow,
  ServerTarget,
  ShareRow,
} from './types.js';
import {
  NODE_PERMISSIONS,
  OWNER_IMPLICIT_EXCLUSIONS,
  PANEL_PERMISSIONS,
  SERVER_PERMISSIONS,
  classifyPermission,
  parseScopedPermission,
} from './vocabulary.js';
import { buildNodePairingGrants } from './node-pairing.js';

// ---------------------------------------------------------------------------
// Snapshot (pure input; loaded from Prisma by the service)
// ---------------------------------------------------------------------------

export interface SnapshotGrantRow {
  id: string;
  roleId: string;
  scope: GrantScope;
  nodeId: string | null;
  serverId: string | null;
  permissions: string[];
  expiresAt: Date | null;
}

export interface SnapshotRoleServerGrant {
  id: string;
  roleId: string;
  serverId: string;
  permissions: string[];
}

export interface SnapshotRoleNodeGrant {
  id: string;
  roleId: string;
  nodeId: string | null;
  permissions: string[];
}

export interface SnapshotRole {
  id: string;
  name: string;
  permissions: string[];
  personalForUserId: string | null;
  migratedFrom: string[];
  administratorLevel: boolean;
  grants: SnapshotGrantRow[];
  serverGrants: SnapshotRoleServerGrant[];
  nodeGrants: SnapshotRoleNodeGrant[];
}

export interface SnapshotUser {
  id: string;
  username: string;
  banned: boolean;
  lockedUntil: Date | null;
  /** Assigned role ids (User.roles). The personal role is NOT included. */
  roleIds: string[];
}

export interface SnapshotNodeAssignment {
  id: string;
  nodeId: string | null;
  userId: string | null;
  roleId: string | null;
  expiresAt: Date | null;
}

export interface SnapshotServer {
  id: string;
  nodeId: string;
  ownerId: string;
}

export interface SnapshotShare {
  id: string;
  userId: string;
  serverId: string;
  permissions: string[];
  grantedById: string | null;
  systemOwnerGrant: boolean;
}

export interface SnapshotInvite {
  id: string;
  serverId: string;
  email: string;
  permissions: string[];
  expiresAt: Date;
  acceptedAt: Date | null;
  cancelledAt: Date | null;
}

export interface SnapshotApiKey {
  id: string;
  userId: string;
  enabled: boolean;
  expiresAt: Date | null;
  allPermissions: boolean;
  permissions: string[];
  /** null = legacy flat ceiling (SQL NULL). Otherwise the stored JSON value. */
  grants: unknown;
}

export interface SnapshotQuarantinedShare {
  id: string;
  originalShareId: string;
  userId: string;
  serverId: string;
  permissions: string[];
  grantedById: string | null;
  systemOwnerGrant: boolean;
  reason: string;
  /** Review metadata and original timestamps are checksum-protected when present. */
  detail?: unknown;
  originalCreatedAt?: Date | null;
  originalUpdatedAt?: Date | null;
}

export interface SnapshotNote {
  id: string;
  kind: string;
  userId: string | null;
  roleId: string | null;
  detail: Record<string, unknown>;
}

export interface RbacMigrationSnapshot {
  users: SnapshotUser[];
  roles: SnapshotRole[];
  nodeAssignments: SnapshotNodeAssignment[];
  servers: SnapshotServer[];
  shares: SnapshotShare[];
  invites: SnapshotInvite[];
  apiKeys: SnapshotApiKey[];
  nodeIds: string[];
  /**
   * Existing RbacQuarantinedShare rows. Part of the checksum/rollback
   * baseline so rows inserted after apply cannot be restored as arbitrary
   * shares. Optional so hand-built pure fixtures need not set it.
   */
  quarantinedShares?: SnapshotQuarantinedShare[];
  /**
   * Existing RbacMigrationNote rows, including restore originals and the
   * created-id manifest. They are checksum-protected because rollback trusts
   * their contents. Optional so hand-built pure fixtures need not set it.
   */
  notes?: SnapshotNote[];
}

// ---------------------------------------------------------------------------
// Plan output types
// ---------------------------------------------------------------------------

export type GrantWriteOrigin =
  | 'role-expansion'
  | 'role-server-grant'
  | 'role-node-grant'
  | 'role-pairing'
  | 'personal-remainder';

export interface PlannedGrantWrite {
  /** Existing row id for updates; deterministic id for creates. */
  id: string;
  roleId: string;
  scope: GrantScope;
  nodeId: string | null;
  serverId: string | null;
  permissions: string[];
  expiresAt: Date | null;
  operation: 'create' | 'update';
  origins: GrantWriteOrigin[];
}

export interface PlannedPersonalRole {
  userId: string;
  roleId: string;
  name: string;
  create: boolean;
  /** Final migratedFrom value (existing union contributing roles). */
  migratedFrom: string[];
}

export interface DroppedValue {
  value: string;
  code: string;
  message: string;
}

export interface PlannedShareUpdate {
  shareId: string;
  userId: string;
  serverId: string;
  before: string[];
  after: string[];
  dropped: DroppedValue[];
}

export interface PlannedInviteUpdate {
  inviteId: string;
  serverId: string;
  email: string;
  before: string[];
  after: string[];
  dropped: DroppedValue[];
}

export interface PlannedQuarantine {
  shareId: string;
  quarantineId: string;
  userId: string;
  serverId: string;
  permissions: string[];
  grantedById: string | null;
  systemOwnerGrant: boolean;
  reason: string;
}

export interface KeyGrantJson {
  scope: GrantScope;
  nodeId: string | null;
  serverId: string | null;
  permissions: string[];
  expiresAt: string | null;
}

export interface PlannedApiKeyGrant {
  keyId: string;
  userId: string;
  grants: KeyGrantJson[];
  dropped: DroppedValue[];
  /**
   * Unknown panel values (plugin tokens) deliberately preserved verbatim by
   * the legacy adapter and the migration — never silently dropped.
   */
  preservedUnknown: string[];
}

export type PlannedNote = SnapshotNote;

export type IntentionalChangeId =
  | 'owner-implicit-exclusions'
  | 'out-of-family-share-drops'
  | 'row-exists-share-visibility'
  | 'sftp-file-write-widening'
  | 'sftp-manage-share'
  | 'cross-role-pairing-snapshot'
  | 'owner-row-quarantine'
  | 'scoped-unknown-drops';

export const INTENTIONAL_CHANGE_DESCRIPTIONS: Record<IntentionalChangeId, string> = {
  'owner-implicit-exclusions':
    'Server owners no longer implicitly hold backup.pin, server.archive or server.suspend; those need an explicit grant (OWNER_IMPLICIT_EXCLUSIONS).',
  'out-of-family-share-drops':
    'Out-of-family, retired, unknown or mis-scoped values stored in ServerAccess / ServerAccessInvite rows are dropped and reported; legitimate server-family values are alias-expanded in place.',
  'row-exists-share-visibility':
    'Row-exists share semantics end: a share row whose values all dropped (or a redundant current-owner row) no longer makes the server visible by itself.',
  'sftp-file-write-widening':
    'SFTP self-service accepts file.read OR file.write on the server; file.write-only users gain access (a widening).',
  'sftp-manage-share':
    'Managing other users’ SFTP tokens moves from server.update to server.share; server.update-only holders lose access and server.share holders gain it.',
  'cross-role-pairing-snapshot':
    'Cross-role node pairing is snapshotted into personal Direct access roles at migration time; later role changes no longer combine across roles.',
  'owner-row-quarantine':
    'ServerAccess rows flagged systemOwnerGrant for the current owner are redundant with ownership and are moved to RbacQuarantinedShare (restorable).',
  'scoped-unknown-drops':
    'Scoped unknown/plugin values (for example plugin.special:s1) are dropped and reported instead of being widened into panel-wide grants; unscoped unknown panel tokens are preserved verbatim (SCOPED_PANEL_STRING).',
};

export interface IntentionalChange {
  id: IntentionalChangeId;
  description: string;
  entries: Record<string, unknown>[];
}

export type MigrationDimension =
  | 'superuser'
  | 'panel'
  | 'node'
  | 'node_servers'
  | 'server'
  | 'server-visibility'
  | 'server-creation'
  | 'sftp'
  | 'sftp-manage'
  | 'grant-expiry-conflict'
  | 'api-key:superuser'
  | 'api-key:panel'
  | 'api-key:node'
  | 'api-key:node_servers'
  | 'api-key:server';

export interface MigrationDifference {
  /** User id, or `apikey:<id>` for key-ceiling dimensions. */
  userId: string;
  dimension: MigrationDimension;
  /** nodeId / serverId / null depending on the dimension. */
  target: string | null;
  permission: string;
  /** ISO evaluation time (now or an expiry boundary). */
  at: string;
  legacy: boolean;
  migrated: boolean;
  /** Set when the difference is an explicit intentional change. */
  intentionalId: IntentionalChangeId | null;
}

export interface RbacMigrationStats {
  users: number;
  roles: number;
  grantWrites: number;
  grantCreates: number;
  grantUpdates: number;
  personalRolesCreated: number;
  personalRolesUpdated: number;
  shareUpdates: number;
  shareQuarantines: number;
  inviteUpdates: number;
  apiKeyGrants: number;
  notes: number;
  differences: number;
  unexplainedDifferences: number;
}

export interface RbacMigrationPlan {
  version: 1;
  /** ISO evaluation time of the plan. */
  now: string;
  /** SHA-256 over the pre-migration snapshot (concurrency token). */
  checksum: string;
  /** SHA-256 over the expected post-apply snapshot (rollback baseline). */
  postChecksum: string;
  /** ISO times the dry run evaluated (now + just after each expiry boundary). */
  dryRunEvaluatedAt: string[];
  grantWrites: PlannedGrantWrite[];
  personalRoles: PlannedPersonalRole[];
  shareUpdates: PlannedShareUpdate[];
  inviteUpdates: PlannedInviteUpdate[];
  quarantines: PlannedQuarantine[];
  apiKeyGrants: PlannedApiKeyGrant[];
  notes: PlannedNote[];
  intentionalChanges: IntentionalChange[];
  differences: MigrationDifference[];
  unexplainedDifferences: MigrationDifference[];
  issues: NormalizeIssue[];
  stats: RbacMigrationStats;
}

// ---------------------------------------------------------------------------
// Deterministic serialization + checksums
// ---------------------------------------------------------------------------

function dateKey(value: Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const ms = value.getTime();
  if (Number.isNaN(ms)) return 'invalid-date';
  return new Date(ms).toISOString();
}

/** Canonical JSON: object keys sorted, Dates as ISO strings, undefined dropped. */
export function canonicalizeJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (value instanceof Date) return JSON.stringify(dateKey(value));
  if (typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalizeJson(entry)).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
    const body = keys.map((key) => `${JSON.stringify(key)}:${canonicalizeJson(record[key])}`).join(',');
    return `{${body}}`;
  }
  return JSON.stringify(String(value));
}

function sortedStrings(values: readonly string[]): string[] {
  return [...values].sort();
}

function byId<T extends { id: string }>(a: T, b: T): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Stable SHA-256 over every migration-relevant store, including quarantine
 * rows and migration notes: rollback trusts both, so post-apply insertion or
 * editing must change the baseline. Only timestamps (createdAt/updatedAt) and
 * the SystemSetting marker are excluded. Array order, permission order and
 * note detail object key order are normalized for equivalent states.
 */
export function checksumRbacSnapshot(snapshot: RbacMigrationSnapshot): string {
  const canonical = {
    users: [...snapshot.users].sort(byId).map((user) => ({
      id: user.id,
      username: user.username,
      banned: user.banned,
      lockedUntil: dateKey(user.lockedUntil),
      roleIds: sortedStrings(user.roleIds),
    })),
    roles: [...snapshot.roles].sort(byId).map((role) => ({
      id: role.id,
      name: role.name,
      permissions: sortedStrings(role.permissions),
      personalForUserId: role.personalForUserId,
      migratedFrom: sortedStrings(role.migratedFrom),
      administratorLevel: role.administratorLevel,
      grants: [...role.grants].sort(byId).map((grant) => ({
        id: grant.id,
        scope: grant.scope,
        nodeId: grant.nodeId,
        serverId: grant.serverId,
        permissions: sortedStrings(grant.permissions),
        expiresAt: dateKey(grant.expiresAt),
      })),
      serverGrants: [...role.serverGrants].sort(byId).map((grant) => ({
        id: grant.id,
        serverId: grant.serverId,
        permissions: sortedStrings(grant.permissions),
      })),
      nodeGrants: [...role.nodeGrants].sort(byId).map((grant) => ({
        id: grant.id,
        nodeId: grant.nodeId,
        permissions: sortedStrings(grant.permissions),
      })),
    })),
    nodeAssignments: [...snapshot.nodeAssignments].sort(byId).map((assignment) => ({
      id: assignment.id,
      nodeId: assignment.nodeId,
      userId: assignment.userId,
      roleId: assignment.roleId,
      expiresAt: dateKey(assignment.expiresAt),
    })),
    servers: [...snapshot.servers].sort(byId).map((server) => ({
      id: server.id,
      nodeId: server.nodeId,
      ownerId: server.ownerId,
    })),
    shares: [...snapshot.shares].sort(byId).map((share) => ({
      id: share.id,
      userId: share.userId,
      serverId: share.serverId,
      permissions: sortedStrings(share.permissions),
      grantedById: share.grantedById,
      systemOwnerGrant: share.systemOwnerGrant,
    })),
    invites: [...snapshot.invites].sort(byId).map((invite) => ({
      id: invite.id,
      serverId: invite.serverId,
      email: invite.email,
      permissions: sortedStrings(invite.permissions),
      expiresAt: dateKey(invite.expiresAt),
      acceptedAt: dateKey(invite.acceptedAt),
      cancelledAt: dateKey(invite.cancelledAt),
    })),
    apiKeys: [...snapshot.apiKeys].sort(byId).map((key) => ({
      id: key.id,
      userId: key.userId,
      enabled: key.enabled,
      expiresAt: dateKey(key.expiresAt),
      allPermissions: key.allPermissions,
      permissions: sortedStrings(key.permissions),
      grants: key.grants === null || key.grants === undefined ? null : canonicalizeJson(key.grants),
    })),
    quarantinedShares: [...(snapshot.quarantinedShares ?? [])].sort(byId).map((row) => ({
      id: row.id,
      originalShareId: row.originalShareId,
      userId: row.userId,
      serverId: row.serverId,
      permissions: sortedStrings(row.permissions),
      grantedById: row.grantedById,
      systemOwnerGrant: row.systemOwnerGrant,
      reason: row.reason,
      detail: row.detail === null || row.detail === undefined ? null : canonicalizeJson(row.detail),
      originalCreatedAt: dateKey(row.originalCreatedAt),
      originalUpdatedAt: dateKey(row.originalUpdatedAt),
    })),
    notes: [...(snapshot.notes ?? [])].sort(byId).map((note) => ({
      id: note.id,
      kind: note.kind,
      userId: note.userId,
      roleId: note.roleId,
      detail: canonicalizeJson(note.detail),
    })),
    nodeIds: sortedStrings(snapshot.nodeIds),
  };
  return createHash('sha256').update(canonicalizeJson(canonical)).digest('hex');
}

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function activeAt(expiresAt: Date | null, now: Date): boolean {
  if (expiresAt === null || expiresAt === undefined) return true;
  const ms = expiresAt.getTime();
  return !Number.isNaN(ms) && ms > now.getTime();
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((value) => set.has(value));
}

function grantTargetKey(roleId: string, scope: GrantScope, nodeId: string | null, serverId: string | null): string {
  return [roleId, scope, nodeId ?? '', serverId ?? ''].join('|');
}

/** Merge expiry rule: null (non-expiring) wins; otherwise the latest expiry. */
function mergeExpiry(a: Date | null, b: Date | null): Date | null {
  if (a === null || b === null) return null;
  return a.getTime() >= b.getTime() ? a : b;
}

function prefixed(prefix: string, issues: readonly NormalizeIssue[]): NormalizeIssue[] {
  return issues.map((issue) => ({ ...issue, message: `${prefix}: ${issue.message}` }));
}

function droppedFromIssues(issues: readonly NormalizeIssue[]): DroppedValue[] {
  return issues
    .filter((issue) => issue.permission !== undefined)
    .map((issue) => ({
      value: issue.permission as string,
      code: issue.code,
      message: issue.message,
    }));
}

/** Scoped unknown/plugin drops, distinguished from scoped known panel values. */
function scopedUnknownDropEntries(issues: readonly NormalizeIssue[]): Record<string, unknown>[] {
  const entries = new Map<string, Record<string, unknown>>();
  for (const issue of issues) {
    if (issue.code !== 'SCOPED_PANEL_STRING' || typeof issue.permission !== 'string') continue;
    const parsed = parseScopedPermission(issue.permission);
    if (parsed.malformed || parsed.target === null || classifyPermission(parsed.base).kind !== 'unknown') continue;
    const entry = { permission: issue.permission, target: parsed.target, message: issue.message };
    entries.set(canonicalizeJson(entry), entry);
  }
  return [...entries.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, entry]) => entry);
}

// ---------------------------------------------------------------------------
// Plan application to a snapshot (pure; drives postChecksum + migrated compile)
// ---------------------------------------------------------------------------

/** Apply a plan's writes to a snapshot in memory, producing the post-apply state. */
export function applyPlanToSnapshot(
  snapshot: RbacMigrationSnapshot,
  plan: Pick<
    RbacMigrationPlan,
    'grantWrites' | 'personalRoles' | 'shareUpdates' | 'inviteUpdates' | 'quarantines' | 'apiKeyGrants'
  > & { notes?: PlannedNote[] },
): RbacMigrationSnapshot {
  const roles: SnapshotRole[] = snapshot.roles.map((role) => ({
    ...role,
    permissions: [...role.permissions],
    migratedFrom: [...role.migratedFrom],
    grants: role.grants.map((grant) => ({ ...grant, permissions: [...grant.permissions] })),
    serverGrants: role.serverGrants.map((grant) => ({ ...grant, permissions: [...grant.permissions] })),
    nodeGrants: role.nodeGrants.map((grant) => ({ ...grant, permissions: [...grant.permissions] })),
  }));
  const rolesById = new Map(roles.map((role) => [role.id, role]));

  for (const personal of plan.personalRoles) {
    if (personal.create) {
      const created: SnapshotRole = {
        id: personal.roleId,
        name: personal.name,
        permissions: [],
        personalForUserId: personal.userId,
        migratedFrom: [...personal.migratedFrom],
        administratorLevel: false,
        grants: [],
        serverGrants: [],
        nodeGrants: [],
      };
      roles.push(created);
      rolesById.set(created.id, created);
    } else {
      const existing = rolesById.get(personal.roleId);
      if (existing !== undefined) existing.migratedFrom = [...personal.migratedFrom];
    }
  }

  for (const write of plan.grantWrites) {
    const role = rolesById.get(write.roleId);
    if (role === undefined) continue;
    const row: SnapshotGrantRow = {
      id: write.id,
      roleId: write.roleId,
      scope: write.scope,
      nodeId: write.nodeId,
      serverId: write.serverId,
      permissions: [...write.permissions],
      expiresAt: write.expiresAt,
    };
    const index = role.grants.findIndex((grant) => grant.id === write.id);
    if (index >= 0) role.grants[index] = row;
    else role.grants.push(row);
  }

  const quarantinedIds = new Set(plan.quarantines.map((quarantine) => quarantine.shareId));
  const shareUpdatesById = new Map(plan.shareUpdates.map((update) => [update.shareId, update]));
  const shares = snapshot.shares
    .filter((share) => !quarantinedIds.has(share.id))
    .map((share) => {
      const update = shareUpdatesById.get(share.id);
      return update === undefined
        ? { ...share, permissions: [...share.permissions] }
        : { ...share, permissions: [...update.after] };
    });

  const inviteUpdatesById = new Map(plan.inviteUpdates.map((update) => [update.inviteId, update]));
  const invites = snapshot.invites.map((invite) => {
    const update = inviteUpdatesById.get(invite.id);
    return update === undefined
      ? { ...invite, permissions: [...invite.permissions] }
      : { ...invite, permissions: [...update.after] };
  });

  const keyGrantsById = new Map(plan.apiKeyGrants.map((key) => [key.keyId, key]));
  const apiKeys = snapshot.apiKeys.map((key) => {
    const planned = keyGrantsById.get(key.id);
    return planned === undefined ? { ...key } : { ...key, grants: planned.grants };
  });

  // Match the service's note upserts exactly: planned notes replace the same
  // id, while unrelated pre-existing notes survive. This makes postChecksum
  // cover the actual post-apply note state used as the rollback baseline.
  const notesById = new Map<string, SnapshotNote>(
    (snapshot.notes ?? []).map((note) => [note.id, { ...note, detail: { ...note.detail } }]),
  );
  for (const note of plan.notes ?? []) {
    notesById.set(note.id, { ...note, detail: { ...note.detail } });
  }
  const notes = [...notesById.values()];

  return {
    users: snapshot.users.map((user) => ({ ...user, roleIds: [...user.roleIds] })),
    roles,
    nodeAssignments: snapshot.nodeAssignments.map((assignment) => ({ ...assignment })),
    servers: snapshot.servers.map((server) => ({ ...server })),
    shares,
    invites,
    apiKeys,
    nodeIds: [...snapshot.nodeIds],
    quarantinedShares: [
      ...(snapshot.quarantinedShares ?? []).map((row) => ({ ...row, permissions: [...row.permissions] })),
      ...plan.quarantines.map((quarantine) => ({
        id: quarantine.quarantineId,
        originalShareId: quarantine.shareId,
        userId: quarantine.userId,
        serverId: quarantine.serverId,
        permissions: [...quarantine.permissions],
        grantedById: quarantine.grantedById,
        systemOwnerGrant: quarantine.systemOwnerGrant,
        reason: quarantine.reason,
      })),
    ],
    notes,
  };
}

// ---------------------------------------------------------------------------
// The planner
// ---------------------------------------------------------------------------

interface GrantDraft {
  roleId: string;
  scope: GrantScope;
  nodeId: string | null;
  serverId: string | null;
  permissions: string[];
  expiresAt: Date | null;
  origin: GrantWriteOrigin;
}

interface RoleExpansion {
  drafts: GrantDraft[];
  nodePermissions: string[];
  legacyNodeManage: boolean;
}

interface MergedGrant {
  key: string;
  id: string;
  roleId: string;
  scope: GrantScope;
  nodeId: string | null;
  serverId: string | null;
  permissions: string[];
  expiresAt: Date | null;
  operation: 'create' | 'update';
  hasDraft: boolean;
  /** True when a pre-existing RoleGrant row backs this entry. */
  preExisting: boolean;
  /** Original permissions of the pre-existing row (rollback baseline, F3). */
  originalPermissions: string[];
  origins: Set<GrantWriteOrigin>;
}

/**
 * A same-key draft whose expiry differs from the pre-existing row's expiry.
 * One row cannot represent both safely, so the row is left unchanged, a
 * review note is produced, and a blocking dry-run difference is recorded.
 */
export interface GrantExpiryConflict {
  roleId: string;
  scope: GrantScope;
  nodeId: string | null;
  serverId: string | null;
  existingGrantId: string;
  existingPermissions: string[];
  existingExpiresAt: Date | null;
  draftExpiresAt: Date | null;
  draftPermissions: string[];
  draftOrigin: GrantWriteOrigin;
}

export const PERSONAL_ROLE_ID_PREFIX = 'rbac-mig-personal:';
export const GRANT_WRITE_ID_PREFIX = 'rbac-mig:grant:';
export const QUARANTINE_ID_PREFIX = 'rbac-mig:quarantine:';
export const NOTE_ID_PREFIX = 'rbac-mig:note:';
/**
 * Stable Postgres advisory-lock key shared by migration apply, rollback and
 * quarantined-share review. The service re-exports this exact constant; all
 * writers must take it before reading the marker or migration snapshot.
 */
export const RBAC_MIGRATION_LOCK_KEY = 'rbac-grants-migration';

export function deterministicPersonalRoleId(userId: string): string {
  return `${PERSONAL_ROLE_ID_PREFIX}${userId}`;
}

export function deterministicGrantWriteId(
  roleId: string,
  scope: GrantScope,
  nodeId: string | null,
  serverId: string | null,
): string {
  return `${GRANT_WRITE_ID_PREFIX}${roleId}:${scope}:${nodeId ?? '-'}:${serverId ?? '-'}`;
}

/**
 * Expand one role's non-assignment stores into grant drafts, mirroring
 * adaptLegacyUser's expansion exactly (same functions, same options) so the
 * migrated compile matches the legacy compile on every evaluated target.
 * `exists` additionally drops scoped values that reference missing entities
 * (RoleGrant has real FKs; the legacy adapter never evaluates those targets).
 */
function expandRole(role: SnapshotRole, exists: ExistsCallback, issues: NormalizeIssue[]): RoleExpansion {
  const drafts: GrantDraft[] = [];
  const nodePermissions = new Set<string>();
  let legacyNodeManage = false;

  const expanded = expandLegacyForMigration(role.permissions, { keepUnknownInPanel: true, exists });
  issues.push(...prefixed(`Role ${role.name}`, expanded.issues));
  for (const permission of expanded.nodePermissions) nodePermissions.add(permission);
  legacyNodeManage ||= expanded.legacyNodeManage;
  for (const grant of expanded.grants) {
    drafts.push({
      roleId: role.id,
      scope: grant.scope,
      nodeId: grant.nodeId,
      serverId: grant.serverId,
      permissions: [...grant.permissions],
      expiresAt: grant.expiresAt,
      origin: 'role-expansion',
    });
  }

  for (const serverGrant of role.serverGrants) {
    const shareExpanded = expandLegacyShareForMigration(serverGrant.serverId, serverGrant.permissions, { exists });
    issues.push(...prefixed(`Role server grant ${serverGrant.id}`, shareExpanded.issues));
    if (shareExpanded.permissions.length === 0) continue;
    drafts.push({
      roleId: role.id,
      scope: 'server',
      nodeId: null,
      serverId: serverGrant.serverId,
      permissions: shareExpanded.permissions,
      expiresAt: null,
      origin: 'role-server-grant',
    });
  }

  for (const nodeGrant of role.nodeGrants) {
    const nodeExpanded = expandLegacyForMigration(nodeGrant.permissions, { exists });
    issues.push(...prefixed(`Role node grant ${nodeGrant.id}`, nodeExpanded.issues));
    for (const normalized of nodeExpanded.grants) {
      if (normalized.scope !== 'node_servers') {
        issues.push({
          code: 'OUT_OF_FAMILY_SHARE',
          message: `Role node grant ${nodeGrant.id}: only server-family values are valid`,
          scope: normalized.scope,
          target: normalized.serverId ?? normalized.nodeId,
        });
        continue;
      }
      drafts.push({
        roleId: role.id,
        scope: 'node_servers',
        nodeId: nodeGrant.nodeId,
        serverId: null,
        permissions: [...normalized.permissions],
        expiresAt: normalized.expiresAt,
        origin: 'role-node-grant',
      });
    }
  }

  return { drafts, nodePermissions: [...nodePermissions], legacyNodeManage };
}

/** True when two expiries are exactly equal (both null, or same instant). */
function sameExpiry(a: Date | null, b: Date | null): boolean {
  if (a === null || b === null) return a === null && b === null;
  return a.getTime() === b.getTime();
}

/**
 * Merge one draft into a role's interim grant map.
 *
 * Expiry-erosion guard (F1): a draft must never erase or move a pre-existing
 * row's expiry. When the key is backed by a pre-existing row:
 * - exact-expiry drafts merge permissions only (the expiry is untouched);
 * - different-expiry drafts are NOT applied: the row stays unchanged, a
 *   conflict is recorded for a review note + blocking dry-run difference.
 * Draft-only keys merge with the draft rule (null expiry wins, else latest).
 */
function mergeDraftIntoInterim(
  interim: Map<string, MergedGrant>,
  draft: GrantDraft,
  conflicts: GrantExpiryConflict[],
): void {
  const key = grantTargetKey(draft.roleId, draft.scope, draft.nodeId, draft.serverId);
  const entry = interim.get(key);
  if (entry === undefined) {
    interim.set(key, {
      key,
      id: deterministicGrantWriteId(draft.roleId, draft.scope, draft.nodeId, draft.serverId),
      roleId: draft.roleId,
      scope: draft.scope,
      nodeId: draft.nodeId,
      serverId: draft.serverId,
      permissions: [...draft.permissions].sort(),
      expiresAt: draft.expiresAt,
      operation: 'create',
      hasDraft: true,
      preExisting: false,
      originalPermissions: [],
      origins: new Set<GrantWriteOrigin>([draft.origin]),
    });
    return;
  }
  if (entry.preExisting) {
    if (!sameExpiry(entry.expiresAt, draft.expiresAt)) {
      conflicts.push({
        roleId: draft.roleId,
        scope: draft.scope,
        nodeId: draft.nodeId,
        serverId: draft.serverId,
        existingGrantId: entry.id,
        existingPermissions: [...entry.permissions],
        existingExpiresAt: entry.expiresAt,
        draftExpiresAt: draft.expiresAt,
        draftPermissions: [...draft.permissions],
        draftOrigin: draft.origin,
      });
      return; // leave the pre-existing row unchanged
    }
    entry.hasDraft = true;
    entry.origins.add(draft.origin);
    for (const permission of draft.permissions) {
      if (!entry.permissions.includes(permission)) entry.permissions.push(permission);
    }
    entry.permissions.sort();
    return;
  }
  entry.hasDraft = true;
  entry.origins.add(draft.origin);
  entry.expiresAt = mergeExpiry(entry.expiresAt, draft.expiresAt);
  for (const permission of draft.permissions) {
    if (!entry.permissions.includes(permission)) entry.permissions.push(permission);
  }
  entry.permissions.sort();
}

/** Build a role's interim grant map: pre-existing rows first, then drafts. */
function buildInterim(
  existing: readonly SnapshotGrantRow[],
  drafts: readonly GrantDraft[],
  conflicts: GrantExpiryConflict[],
): Map<string, MergedGrant> {
  const interim = new Map<string, MergedGrant>();
  for (const row of existing) {
    const key = grantTargetKey(row.roleId, row.scope, row.nodeId, row.serverId);
    interim.set(key, {
      key,
      id: row.id,
      roleId: row.roleId,
      scope: row.scope,
      nodeId: row.nodeId,
      serverId: row.serverId,
      permissions: [...row.permissions].sort(),
      expiresAt: row.expiresAt,
      operation: 'update',
      hasDraft: false,
      preExisting: true,
      originalPermissions: [...row.permissions].sort(),
      origins: new Set<GrantWriteOrigin>(),
    });
  }
  for (const draft of drafts) {
    mergeDraftIntoInterim(interim, draft, conflicts);
  }
  return interim;
}

/** True when the grant row is active just before `lastExpiry` (null = forever). */
function activeBeforeLastExpiry(expiresAt: Date | null, lastExpiry: Date | null): boolean {
  if (expiresAt === null) return true;
  if (lastExpiry === null) return false;
  const ms = expiresAt.getTime();
  if (Number.isNaN(ms)) return false;
  return ms >= lastExpiry.getTime();
}

/**
 * Build the deterministic migration plan for a snapshot at `now`.
 * Pure: same snapshot + same now ⇒ same plan (and same checksums).
 */
export function buildRbacMigrationPlan(snapshot: RbacMigrationSnapshot, now: Date): RbacMigrationPlan {
  const issues: NormalizeIssue[] = [];
  const conflicts: GrantExpiryConflict[] = [];
  const rolesById = new Map(snapshot.roles.map((role) => [role.id, role]));
  const serversById = new Map(snapshot.servers.map((server) => [server.id, server]));
  const nodeIdSet = new Set(snapshot.nodeIds);
  const personalRoleByUser = new Map<string, SnapshotRole>();
  for (const role of snapshot.roles) {
    if (role.personalForUserId !== null) personalRoleByUser.set(role.personalForUserId, role);
  }

  const exists: ExistsCallback = (target) =>
    target.kind === 'node' ? nodeIdSet.has(target.id) : serversById.has(target.id);

  // --- Step 1: per-role expansion of the non-assignment stores -------------
  const expansions = new Map<string, RoleExpansion>();
  for (const role of snapshot.roles) {
    expansions.set(role.id, expandRole(role, exists, issues));
  }

  // --- Step 2: same-role pairing grants for active role assignments --------
  const pairingDrafts: GrantDraft[] = [];
  for (const assignment of snapshot.nodeAssignments) {
    if (assignment.roleId === null) continue;
    const role = rolesById.get(assignment.roleId);
    if (role === undefined) {
      issues.push({
        code: 'TARGET_NOT_FOUND',
        message: `Node assignment ${assignment.id} references missing role ${assignment.roleId}`,
        target: assignment.roleId,
      });
      continue;
    }
    if (!activeAt(assignment.expiresAt, now)) continue;
    if (assignment.nodeId !== null && !nodeIdSet.has(assignment.nodeId)) {
      issues.push({
        code: 'TARGET_NOT_FOUND',
        message: `Node assignment ${assignment.id} references missing node ${assignment.nodeId}`,
        target: assignment.nodeId,
      });
      continue;
    }
    const expansion = expansions.get(role.id) as RoleExpansion;
    // Mirror adaptLegacyUser's assignment pairing exactly: the role's OWN
    // node permissions + node.read/node.view_stats, plus node.create_servers
    // and node.agent_control when that role itself holds legacy manage.
    const pairingGrants = buildNodePairingGrants(
      {
        nodePermissions: expansion.nodePermissions,
        legacyNodeManage: expansion.legacyNodeManage,
      },
      { nodeId: assignment.nodeId, expiresAt: assignment.expiresAt },
    );
    for (const grant of pairingGrants) {
      pairingDrafts.push({
        roleId: role.id,
        ...grant,
        origin: 'role-pairing',
      });
    }
  }

  // --- Interim merge: expansion + pairing drafts with existing rows --------
  const pairingByRole = new Map<string, GrantDraft[]>();
  for (const draft of pairingDrafts) {
    const list = pairingByRole.get(draft.roleId) ?? [];
    list.push(draft);
    pairingByRole.set(draft.roleId, list);
  }
  const interimByRole = new Map<string, Map<string, MergedGrant>>();
  for (const role of snapshot.roles) {
    const expansion = expansions.get(role.id) as RoleExpansion;
    interimByRole.set(
      role.id,
      buildInterim(role.grants, [...expansion.drafts, ...(pairingByRole.get(role.id) ?? [])], conflicts),
    );
  }

  // --- Step 3: per-user cross-role remainder into the personal role --------
  const remainderDrafts: GrantDraft[] = [];
  const personalRoles: PlannedPersonalRole[] = [];
  const remainderNotes: Array<{ userId: string; roleId: string; detail: Record<string, unknown> }> = [];
  /** Originals of pre-existing rows the migration updates (rollback, F3). */
  const roleOriginalNotes: Array<{ roleId: string; detail: Record<string, unknown> }> = [];
  const grantOriginalNotes: Array<{ roleId: string; detail: Record<string, unknown> }> = [];
  const roleNames = new Set(snapshot.roles.map((role) => role.name));

  for (const user of snapshot.users) {
    const personal = personalRoleByUser.get(user.id) ?? null;
    const allRoles: SnapshotRole[] = [
      ...user.roleIds.map((id) => rolesById.get(id)).filter((role): role is SnapshotRole => role !== undefined),
      ...(personal !== null && !user.roleIds.includes(personal.id) ? [personal] : []),
    ];
    const allRoleIds = new Set(allRoles.map((role) => role.id));

    const unionNodePermissions = new Set<string>();
    let anyManage = false;
    const contributingRoleIds: string[] = [];
    for (const role of allRoles) {
      const expansion = expansions.get(role.id);
      if (expansion === undefined) continue;
      if (expansion.nodePermissions.length > 0 || expansion.legacyNodeManage) contributingRoleIds.push(role.id);
      for (const permission of expansion.nodePermissions) unionNodePermissions.add(permission);
      anyManage ||= expansion.legacyNodeManage;
    }
    // Mirror adaptLegacyUser's user-level union: every active assignment
    // pairs with the union of all roles' node permissions + read/view_stats,
    // plus node.create_servers/node.agent_control when any role manages.
    const unionAllNode = [
      ...new Set([
        ...unionNodePermissions,
        'node.read',
        'node.view_stats',
        ...(anyManage ? ['node.create_servers', 'node.agent_control'] : []),
      ]),
    ].sort();
    const unionAllServers = anyManage ? [...SERVER_PERMISSIONS].sort() : [];

    const assignments = snapshot.nodeAssignments.filter(
      (assignment) =>
        activeAt(assignment.expiresAt, now) &&
        (assignment.userId === user.id || (assignment.roleId !== null && allRoleIds.has(assignment.roleId))),
    );
    const byTarget = new Map<string, SnapshotNodeAssignment[]>();
    for (const assignment of assignments) {
      const key = assignment.nodeId === null ? '' : assignment.nodeId;
      const list = byTarget.get(key) ?? [];
      list.push(assignment);
      byTarget.set(key, list);
    }

    let personalRoleId: string | null = personal !== null ? personal.id : null;
    let personalMigratedFrom = personal !== null ? [...personal.migratedFrom] : [];
    const userRemainderTargets: Record<string, unknown>[] = [];

    for (const [targetKey, targetAssignments] of [...byTarget.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const nodeId = targetKey === '' ? null : targetKey;
      if (nodeId !== null && !nodeIdSet.has(nodeId)) {
        issues.push({
          code: 'TARGET_NOT_FOUND',
          message: `User ${user.id} has an assignment on missing node ${nodeId}; remainder skipped`,
          target: nodeId,
        });
        continue;
      }
      let lastExpiry: Date | null = null;
      let sawNull = false;
      for (const assignment of targetAssignments) {
        if (assignment.expiresAt === null) sawNull = true;
        else if (lastExpiry === null || assignment.expiresAt.getTime() > lastExpiry.getTime()) {
          lastExpiry = assignment.expiresAt;
        }
      }
      if (sawNull) lastExpiry = null;

      // Same-target grants the migrated compile already provides just before
      // the last expiry (null expiry = non-expiring, always active).
      const coveredNode = new Set<string>();
      const coveredServers = new Set<string>();
      for (const role of allRoles) {
        const interim = interimByRole.get(role.id);
        if (interim === undefined) continue;
        for (const grant of interim.values()) {
          if (grant.nodeId !== nodeId || grant.serverId !== null) continue;
          if (!activeBeforeLastExpiry(grant.expiresAt, lastExpiry)) continue;
          if (grant.scope === 'node') {
            for (const permission of grant.permissions) coveredNode.add(permission);
          } else if (grant.scope === 'node_servers') {
            for (const permission of grant.permissions) coveredServers.add(permission);
          }
        }
      }

      const remainderNode = unionAllNode.filter((permission) => !coveredNode.has(permission));
      const remainderServers = unionAllServers.filter((permission) => !coveredServers.has(permission));
      if (remainderNode.length === 0 && remainderServers.length === 0) continue;

      if (personalRoleId === null) {
        personalRoleId = deterministicPersonalRoleId(user.id);
        // Loop until unique: Role.name has a unique index, and both the base
        // name and the first fallback may already be taken.
        const base = `Direct access: ${user.username}`;
        let name = base;
        if (roleNames.has(name)) {
          const fallback = `${base} (${user.id})`;
          name = fallback;
          let attempt = 2;
          while (roleNames.has(name)) {
            name = `${fallback} #${attempt}`;
            attempt += 1;
          }
        }
        roleNames.add(name);
        personalMigratedFrom = [];
        personalRoles.push({ userId: user.id, roleId: personalRoleId, name, create: true, migratedFrom: [] });
        interimByRole.set(personalRoleId, new Map());
      }

      if (remainderNode.length > 0) {
        remainderDrafts.push({
          roleId: personalRoleId,
          scope: 'node',
          nodeId,
          serverId: null,
          permissions: remainderNode,
          expiresAt: lastExpiry,
          origin: 'personal-remainder',
        });
      }
      if (remainderServers.length > 0) {
        remainderDrafts.push({
          roleId: personalRoleId,
          scope: 'node_servers',
          nodeId,
          serverId: null,
          permissions: remainderServers,
          expiresAt: lastExpiry,
          origin: 'personal-remainder',
        });
      }
      for (const roleId of contributingRoleIds) {
        if (!personalMigratedFrom.includes(roleId)) personalMigratedFrom.push(roleId);
      }
      userRemainderTargets.push({
        nodeId,
        nodePermissions: remainderNode,
        serverPermissions: remainderServers,
        expiresAt: dateKey(lastExpiry),
      });
    }

    if (userRemainderTargets.length > 0 && personalRoleId !== null) {
      personalMigratedFrom.sort();
      const existingEntry = personalRoles.find((entry) => entry.roleId === personalRoleId);
      if (existingEntry !== undefined) existingEntry.migratedFrom = personalMigratedFrom;
      else if (personal !== null && !sameStringSet(personal.migratedFrom, personalMigratedFrom)) {
        // Pre-existing personal role whose migratedFrom will be updated:
        // save the original so rollback can restore it (F3).
        personalRoles.push({
          userId: user.id,
          roleId: personalRoleId,
          name: personal.name,
          create: false,
          migratedFrom: personalMigratedFrom,
        });
        roleOriginalNotes.push({
          roleId: personalRoleId,
          detail: { roleId: personalRoleId, migratedFrom: [...personal.migratedFrom] },
        });
      }
      remainderNotes.push({
        userId: user.id,
        roleId: personalRoleId,
        detail: { targets: userRemainderTargets, migratedFrom: personalMigratedFrom },
      });
    }
  }

  // --- Merge remainder drafts into the personal roles' interim grants ------
  for (const draft of remainderDrafts) {
    const interim = interimByRole.get(draft.roleId) ?? new Map<string, MergedGrant>();
    mergeDraftIntoInterim(interim, draft, conflicts);
    interimByRole.set(draft.roleId, interim);
  }

  // --- Final grant write set (only keys with at least one planned draft) ---
  const grantWrites: PlannedGrantWrite[] = [];
  for (const [, interim] of [...interimByRole.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    for (const entry of [...interim.values()].sort((a, b) => (a.key < b.key ? -1 : 1))) {
      if (!entry.hasDraft || entry.permissions.length === 0) continue;
      grantWrites.push({
        id: entry.id,
        roleId: entry.roleId,
        scope: entry.scope,
        nodeId: entry.nodeId,
        serverId: entry.serverId,
        permissions: [...entry.permissions].sort(),
        expiresAt: entry.expiresAt,
        operation: entry.operation,
        origins: [...entry.origins].sort(),
      });
      if (entry.preExisting) {
        // Save the pre-existing row's original values for rollback (F3).
        // entry.expiresAt is never mutated for pre-existing rows (F1 guard).
        grantOriginalNotes.push({
          roleId: entry.roleId,
          detail: {
            grantId: entry.id,
            roleId: entry.roleId,
            permissions: [...entry.originalPermissions],
            expiresAt: dateKey(entry.expiresAt),
          },
        });
      }
    }
  }

  // --- Step 4: shares (normalize in place; quarantine proven owner rows) ---
  const shareUpdates: PlannedShareUpdate[] = [];
  const quarantines: PlannedQuarantine[] = [];
  const shareOriginalNotes: Array<{ userId: string | null; kind: string; detail: Record<string, unknown> }> = [];
  const shareDropEntries: Record<string, unknown>[] = [];
  const quarantineEntries: Record<string, unknown>[] = [];

  for (const share of [...snapshot.shares].sort(byId)) {
    const server = serversById.get(share.serverId);
    if (server === undefined) {
      issues.push({
        code: 'TARGET_NOT_FOUND',
        message: `Share ${share.id} references missing server ${share.serverId}`,
        target: share.serverId,
      });
      continue;
    }
    if (share.systemOwnerGrant && share.userId === server.ownerId) {
      // Evidence-backed system owner row: redundant with ownership.
      quarantines.push({
        shareId: share.id,
        quarantineId: `${QUARANTINE_ID_PREFIX}${share.id}`,
        userId: share.userId,
        serverId: share.serverId,
        permissions: [...share.permissions],
        grantedById: share.grantedById,
        systemOwnerGrant: share.systemOwnerGrant,
        reason: 'system-owner-row',
      });
      quarantineEntries.push({ shareId: share.id, userId: share.userId, serverId: share.serverId });
      shareOriginalNotes.push({
        userId: share.userId,
        kind: 'rbac-share-quarantined',
        detail: {
          shareId: share.id,
          serverId: share.serverId,
          permissions: [...share.permissions],
          grantedById: share.grantedById,
          systemOwnerGrant: share.systemOwnerGrant,
          reason: 'system-owner-row',
        },
      });
      continue;
    }
    const expanded = expandLegacyShareForMigration(share.serverId, share.permissions, { exists });
    issues.push(...prefixed(`Share ${share.id}`, expanded.issues));
    const dropped = droppedFromIssues(expanded.issues);
    if (share.systemOwnerGrant && share.userId !== server.ownerId) {
      issues.push({
        code: 'OUT_OF_FAMILY_SHARE',
        message: `Share ${share.id} is flagged systemOwnerGrant but the user is not the current owner; kept and reported (no evidence to remove)`,
        target: share.serverId,
      });
    }
    const after = [...expanded.permissions].sort();
    if (dropped.length > 0) {
      shareDropEntries.push({ shareId: share.id, userId: share.userId, serverId: share.serverId, dropped });
    }
    if (sameStringSet(after, share.permissions)) continue;
    shareUpdates.push({
      shareId: share.id,
      userId: share.userId,
      serverId: share.serverId,
      before: [...share.permissions],
      after,
      dropped,
    });
    shareOriginalNotes.push({
      userId: share.userId,
      kind: 'rbac-share-original',
      detail: {
        shareId: share.id,
        serverId: share.serverId,
        permissions: [...share.permissions],
        grantedById: share.grantedById,
        systemOwnerGrant: share.systemOwnerGrant,
      },
    });
  }

  // --- Step 5: pending invites (normalize in place) -------------------------
  const inviteUpdates: PlannedInviteUpdate[] = [];
  const inviteOriginalNotes: Array<{ kind: string; detail: Record<string, unknown> }> = [];
  for (const invite of [...snapshot.invites].sort(byId)) {
    if (invite.acceptedAt !== null || invite.cancelledAt !== null) continue;
    if (!serversById.has(invite.serverId)) {
      issues.push({
        code: 'TARGET_NOT_FOUND',
        message: `Invite ${invite.id} references missing server ${invite.serverId}`,
        target: invite.serverId,
      });
      continue;
    }
    const expanded = expandLegacyShareForMigration(invite.serverId, invite.permissions, { exists });
    issues.push(...prefixed(`Invite ${invite.id}`, expanded.issues));
    const dropped = droppedFromIssues(expanded.issues);
    if (dropped.length > 0) {
      shareDropEntries.push({ inviteId: invite.id, serverId: invite.serverId, email: invite.email, dropped });
    }
    const after = [...expanded.permissions].sort();
    if (sameStringSet(after, invite.permissions)) continue;
    inviteUpdates.push({
      inviteId: invite.id,
      serverId: invite.serverId,
      email: invite.email,
      before: [...invite.permissions],
      after,
      dropped,
    });
    inviteOriginalNotes.push({
      kind: 'rbac-invite-original',
      detail: {
        inviteId: invite.id,
        serverId: invite.serverId,
        email: invite.email,
        permissions: [...invite.permissions],
      },
    });
  }

  // --- Step 6: API keys (legacy flat ceiling -> exact grants JSON) ----------
  const apiKeyGrants: PlannedApiKeyGrant[] = [];
  const apiKeyOriginalNotes: Array<{ userId: string; detail: Record<string, unknown> }> = [];
  for (const key of [...snapshot.apiKeys].sort(byId)) {
    if (key.grants !== null && key.grants !== undefined) continue;
    // allPermissions keys keep their flag; writing grants would revoke it.
    if (key.allPermissions) continue;
    const adapted = adaptLegacyApiKey({
      id: key.id,
      now,
      allPermissions: false,
      permissions: key.permissions,
      expiresAt: key.expiresAt,
    });
    issues.push(...adapted.issues);
    // Plugin-token preservation (F4): unknown panel values deliberately
    // retained by adaptLegacyApiKey (keepUnknownInPanel) must survive the
    // write and the resolver's read-back. Everything else stays strict.
    const normalized = normalizeForWrite(
      adapted.value.grants.map((grant) => ({
        scope: grant.scope,
        nodeId: grant.nodeId,
        serverId: grant.serverId,
        permissions: grant.permissions,
        expiresAt: grant.expiresAt,
      })),
      { preserveUnknownPanelTokens: true },
    );
    issues.push(...prefixed(`API key ${key.id}`, normalized.issues));
    const grants: KeyGrantJson[] = normalized.grants.map((grant) => ({
      scope: grant.scope,
      nodeId: grant.nodeId,
      serverId: grant.serverId,
      permissions: [...grant.permissions].sort(),
      expiresAt: dateKey(grant.expiresAt),
    }));
    if (grants.length === 0) continue;
    apiKeyGrants.push({
      keyId: key.id,
      userId: key.userId,
      grants,
      dropped: droppedFromIssues(normalized.issues),
      preservedUnknown: [...(normalized.preservedUnknown ?? [])].sort(),
    });
    apiKeyOriginalNotes.push({
      userId: key.userId,
      detail: {
        keyId: key.id,
        permissions: [...key.permissions],
        allPermissions: key.allPermissions,
        grants: null,
      },
    });
  }

  // --- Notes for roles with node permissions but no active assignment -------
  const unassignedRoleNotes: Array<{ roleId: string; detail: Record<string, unknown> }> = [];
  for (const role of [...snapshot.roles].sort(byId)) {
    const expansion = expansions.get(role.id) as RoleExpansion;
    if (expansion.nodePermissions.length === 0 && !expansion.legacyNodeManage) continue;
    const hasActiveAssignment = snapshot.nodeAssignments.some(
      (assignment) => assignment.roleId === role.id && activeAt(assignment.expiresAt, now),
    );
    if (hasActiveAssignment) continue;
    unassignedRoleNotes.push({
      roleId: role.id,
      detail: {
        roleId: role.id,
        roleName: role.name,
        nodePermissions: [...expansion.nodePermissions].sort(),
        legacyNodeManage: expansion.legacyNodeManage,
      },
    });
  }

  // --- Assemble notes with deterministic ids --------------------------------
  const noteSeeds: Array<{ kind: string; userId: string | null; roleId: string | null; detail: Record<string, unknown> }> = [
    ...remainderNotes.map((note) => ({
      kind: 'rbac-cross-role-remainder',
      userId: note.userId,
      roleId: note.roleId,
      detail: note.detail,
    })),
    ...shareOriginalNotes.map((note) => ({
      kind: note.kind,
      userId: note.userId,
      roleId: null,
      detail: note.detail,
    })),
    ...inviteOriginalNotes.map((note) => ({ kind: note.kind, userId: null, roleId: null, detail: note.detail })),
    ...apiKeyOriginalNotes.map((note) => ({
      kind: 'rbac-apikey-original',
      userId: note.userId,
      roleId: null,
      detail: note.detail,
    })),
    ...unassignedRoleNotes.map((note) => ({
      kind: 'rbac-role-node-perms-unassigned',
      userId: null,
      roleId: note.roleId,
      detail: note.detail,
    })),
    // F1: expiry conflicts — the pre-existing row was left unchanged.
    ...conflicts.map((conflict) => ({
      kind: 'rbac-grant-expiry-conflict',
      userId: null,
      roleId: conflict.roleId,
      detail: {
        roleId: conflict.roleId,
        scope: conflict.scope,
        nodeId: conflict.nodeId,
        serverId: conflict.serverId,
        existingGrantId: conflict.existingGrantId,
        existingPermissions: conflict.existingPermissions,
        existingExpiresAt: dateKey(conflict.existingExpiresAt),
        draftExpiresAt: dateKey(conflict.draftExpiresAt),
        draftPermissions: conflict.draftPermissions,
        draftOrigin: conflict.draftOrigin,
      },
    })),
    // F3: originals of pre-existing rows updated by the migration.
    ...grantOriginalNotes.map((note) => ({
      kind: 'rbac-grant-original',
      userId: null,
      roleId: note.roleId,
      detail: note.detail,
    })),
    ...roleOriginalNotes.map((note) => ({
      kind: 'rbac-role-original',
      userId: null,
      roleId: note.roleId,
      detail: note.detail,
    })),
  ];
  noteSeeds.sort((a, b) => {
    const keyA = `${a.kind}|${a.userId ?? ''}|${a.roleId ?? ''}|${canonicalizeJson(a.detail)}`;
    const keyB = `${b.kind}|${b.userId ?? ''}|${b.roleId ?? ''}|${canonicalizeJson(b.detail)}`;
    return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
  });
  // Content-based deterministic ids: stable across runs regardless of note
  // ordering; identical seeds collapse to one row (upsert target).
  const notesById = new Map<string, PlannedNote>();
  for (const seed of noteSeeds) {
    const id = `${NOTE_ID_PREFIX}${createHash('sha256')
      .update(canonicalizeJson({ kind: seed.kind, userId: seed.userId, roleId: seed.roleId, detail: seed.detail }))
      .digest('hex')}`;
    if (!notesById.has(id)) {
      notesById.set(id, { id, kind: seed.kind, userId: seed.userId, roleId: seed.roleId, detail: seed.detail });
    }
  }
  const notes: PlannedNote[] = [...notesById.values()];

  // Exact-ID rollback manifest. Rollback deletes only these migration-created
  // rows, never every row sharing an id prefix. noteIds intentionally excludes
  // the manifest itself (avoiding a circular content hash); rollback deletes
  // the manifest row it loaded as well. Notes are checksum-protected, so the
  // manifest cannot be edited after apply without refusing rollback.
  const manifestDetail: Record<string, unknown> = {
    grantIds: grantWrites.filter((write) => write.operation === 'create').map((write) => write.id).sort(),
    personalRoleIds: personalRoles.filter((role) => role.create).map((role) => role.roleId).sort(),
    noteIds: notes.map((note) => note.id).sort(),
  };
  const manifestId = `${NOTE_ID_PREFIX}${createHash('sha256')
    .update(canonicalizeJson({ kind: 'rbac-created-ids', userId: null, roleId: null, detail: manifestDetail }))
    .digest('hex')}`;
  notes.push({ id: manifestId, kind: 'rbac-created-ids', userId: null, roleId: null, detail: manifestDetail });

  // --- Post-apply snapshot + checksums --------------------------------------
  const checksum = checksumRbacSnapshot(snapshot);
  const postSnapshot = applyPlanToSnapshot(snapshot, {
    grantWrites,
    personalRoles,
    shareUpdates,
    inviteUpdates,
    quarantines,
    apiKeyGrants,
    notes,
  });
  const postChecksum = checksumRbacSnapshot(postSnapshot);

  // --- Step 7: dry-run equivalence proof ------------------------------------
  const evaluatedTimes = [now, ...collectBoundaries(snapshot, postSnapshot, now)];
  const { differences, intentionalEntries } = runDryRun(snapshot, postSnapshot, evaluatedTimes, {
    rolesById,
    serversById,
    personalRoleByUser,
  });
  // F1: every expiry conflict is an explicit blocking difference (the row was
  // left unchanged; a human must resolve the conflict before apply).
  const conflictDifferences: MigrationDifference[] = conflicts.map((conflict) => ({
    userId: `role:${conflict.roleId}`,
    dimension: 'grant-expiry-conflict',
    target: conflict.nodeId ?? conflict.serverId ?? null,
    permission: [...conflict.draftPermissions].sort().join(','),
    at: now.toISOString(),
    legacy: true,
    migrated: false,
    intentionalId: null,
  }));
  const allDifferences = [...differences, ...conflictDifferences];

  const intentionalChanges: IntentionalChange[] = (
    [
      'owner-implicit-exclusions',
      'out-of-family-share-drops',
      'row-exists-share-visibility',
      'sftp-file-write-widening',
      'sftp-manage-share',
      'cross-role-pairing-snapshot',
      'owner-row-quarantine',
      'scoped-unknown-drops',
    ] as IntentionalChangeId[]
  ).map((id) => ({
    id,
    description: INTENTIONAL_CHANGE_DESCRIPTIONS[id],
    entries:
      id === 'out-of-family-share-drops'
        ? shareDropEntries
        : id === 'owner-row-quarantine'
          ? quarantineEntries
          : id === 'cross-role-pairing-snapshot'
            ? remainderNotes.map((note) => ({ userId: note.userId, roleId: note.roleId, ...note.detail }))
            : id === 'scoped-unknown-drops'
              ? scopedUnknownDropEntries(issues)
              : intentionalEntries[id] ?? [],
  }));

  const unexplainedDifferences = allDifferences.filter((difference) => difference.intentionalId === null);

  return {
    version: 1,
    now: now.toISOString(),
    checksum,
    postChecksum,
    dryRunEvaluatedAt: evaluatedTimes.map((time) => time.toISOString()),
    grantWrites,
    personalRoles: [...personalRoles].sort((a, b) => (a.roleId < b.roleId ? -1 : a.roleId > b.roleId ? 1 : 0)),
    shareUpdates,
    inviteUpdates,
    quarantines,
    apiKeyGrants,
    notes,
    intentionalChanges,
    differences: [...allDifferences].sort(compareDifferences),
    unexplainedDifferences: [...unexplainedDifferences].sort(compareDifferences),
    issues,
    stats: {
      users: snapshot.users.length,
      roles: snapshot.roles.length,
      grantWrites: grantWrites.length,
      grantCreates: grantWrites.filter((write) => write.operation === 'create').length,
      grantUpdates: grantWrites.filter((write) => write.operation === 'update').length,
      personalRolesCreated: personalRoles.filter((role) => role.create).length,
      personalRolesUpdated: personalRoles.filter((role) => !role.create).length,
      shareUpdates: shareUpdates.length,
      shareQuarantines: quarantines.length,
      inviteUpdates: inviteUpdates.length,
      apiKeyGrants: apiKeyGrants.length,
      notes: notes.length,
      differences: allDifferences.length,
      unexplainedDifferences: unexplainedDifferences.length,
    },
  };
}

function compareDifferences(a: MigrationDifference, b: MigrationDifference): number {
  const keyA = `${a.userId}|${a.at}|${a.dimension}|${a.target ?? ''}|${a.permission}`;
  const keyB = `${b.userId}|${b.at}|${b.dimension}|${b.target ?? ''}|${b.permission}`;
  return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Dry run: legacy compile (adaptLegacyUser) vs migrated compile (post-apply)
// ---------------------------------------------------------------------------

interface DryRunIndexes {
  rolesById: Map<string, SnapshotRole>;
  serversById: Map<string, SnapshotServer>;
  personalRoleByUser: Map<string, SnapshotRole>;
}

/** Legacy owner semantics: owners passed every old server gate. */
function legacyServerAllows(compiled: Compiled, permission: string, target: ServerTarget): boolean {
  if (compiled.superuser) return true;
  if (compiled.userId === target.ownerId) return true;
  return (
    nodeServersAllows(compiled, permission, target.nodeId) ||
    (compiled.server.get(target.id)?.has(permission) ?? false)
  );
}

function roleRowFromSnapshot(role: SnapshotRole): RoleRow {
  return {
    id: role.id,
    name: role.name,
    personalForUserId: role.personalForUserId,
    migratedFrom: [...role.migratedFrom],
    administratorLevel: role.administratorLevel,
    grants: role.grants.map((grant) => ({
      id: grant.id,
      roleId: grant.roleId,
      roleName: role.name,
      scope: grant.scope,
      nodeId: grant.nodeId,
      serverId: grant.serverId,
      permissions: [...grant.permissions],
      expiresAt: grant.expiresAt,
    })),
  };
}

function legacyRoleFromSnapshot(role: SnapshotRole): LegacyRole {
  return {
    id: role.id,
    name: role.name,
    permissions: [...role.permissions],
    personalForUserId: role.personalForUserId,
    migratedFrom: [...role.migratedFrom],
    administratorLevel: role.administratorLevel,
  };
}

function grantRowFromSnapshot(role: SnapshotRole, grant: SnapshotGrantRow): GrantRow {
  return {
    id: grant.id,
    roleId: grant.roleId,
    roleName: role.name,
    scope: grant.scope,
    nodeId: grant.nodeId,
    serverId: grant.serverId,
    permissions: [...grant.permissions],
    expiresAt: grant.expiresAt,
  };
}

/** Mirror of the resolver's grants-mode explicitShare (exact normalization). */
function explicitShareFromSnapshot(share: SnapshotShare, serverOwnerId: string): ShareRow {
  const normalized = normalizeShareForWrite({ serverId: share.serverId, permissions: share.permissions });
  return {
    id: share.id,
    userId: share.userId,
    serverId: share.serverId,
    serverOwnerId,
    permissions: normalized.grants[0]?.permissions ?? [],
    grantedById: share.grantedById,
    systemOwnerGrant: share.systemOwnerGrant,
  };
}

function collectBoundaries(snapshot: RbacMigrationSnapshot, postSnapshot: RbacMigrationSnapshot, now: Date): Date[] {
  const nowMs = now.getTime();
  const seen = new Set<number>();
  const add = (value: Date | null): void => {
    if (value === null || value === undefined) return;
    const ms = value.getTime();
    if (Number.isNaN(ms) || ms <= nowMs || seen.has(ms)) return;
    seen.add(ms);
  };
  for (const assignment of snapshot.nodeAssignments) add(assignment.expiresAt);
  for (const user of snapshot.users) add(user.lockedUntil);
  for (const key of snapshot.apiKeys) add(key.expiresAt);
  // Pre-existing grant expiries are boundaries too (F1) — a row left
  // unchanged by a conflict still stops being active at its expiry.
  for (const role of snapshot.roles) {
    for (const grant of role.grants) add(grant.expiresAt);
  }
  for (const role of postSnapshot.roles) {
    for (const grant of role.grants) add(grant.expiresAt);
  }
  // Sample just after each boundary: at expiry + 1ms the grant is inactive
  // in both compiles (expiresAt <= now), representing the next interval.
  return [...seen].sort((a, b) => a - b).map((ms) => new Date(ms + 1));
}

/**
 * Unscoped unknown values stored in panel-scope stores (plugin tokens
 * deliberately retained by the legacy adapters). The dry-run compares these
 * beyond the canonical lists so a silent drop becomes a blocking difference
 * (F4). Scoped unknown strings are dropped by both sides and never stored.
 */
function collectUnknownPanelValues(snapshot: RbacMigrationSnapshot, postSnapshot: RbacMigrationSnapshot): string[] {
  const values = new Set<string>();
  const add = (raw: unknown, scope?: GrantScope): void => {
    if (typeof raw !== 'string') return;
    if (scope !== undefined && scope !== 'panel') return;
    const parsed = parseScopedPermission(raw);
    if (parsed.malformed || parsed.target !== null) return;
    if (classifyPermission(parsed.base).kind === 'unknown') values.add(parsed.base);
  };
  for (const role of snapshot.roles) {
    for (const permission of role.permissions) add(permission);
    for (const grant of role.grants) {
      if (grant.scope !== 'panel') continue;
      for (const permission of grant.permissions) add(permission, 'panel');
    }
  }
  for (const role of postSnapshot.roles) {
    for (const grant of role.grants) {
      if (grant.scope !== 'panel') continue;
      for (const permission of grant.permissions) add(permission, 'panel');
    }
  }
  for (const key of snapshot.apiKeys) {
    for (const permission of key.permissions) add(permission);
  }
  for (const key of postSnapshot.apiKeys) {
    if (!Array.isArray(key.grants)) continue;
    for (const entry of key.grants) {
      if (typeof entry !== 'object' || entry === null) continue;
      const grant = entry as { scope?: unknown; permissions?: unknown };
      if (grant.scope !== 'panel' || !Array.isArray(grant.permissions)) continue;
      for (const permission of grant.permissions) add(permission, 'panel');
    }
  }
  return [...values].sort();
}

function runDryRun(
  snapshot: RbacMigrationSnapshot,
  postSnapshot: RbacMigrationSnapshot,
  times: Date[],
  indexes: DryRunIndexes,
): { differences: MigrationDifference[]; intentionalEntries: Record<IntentionalChangeId, Record<string, unknown>[]> } {
  const differences: MigrationDifference[] = [];
  const intentionalEntries: Record<IntentionalChangeId, Record<string, unknown>[]> = {
    'owner-implicit-exclusions': [],
    'out-of-family-share-drops': [],
    'row-exists-share-visibility': [],
    'sftp-file-write-widening': [],
    'sftp-manage-share': [],
    'cross-role-pairing-snapshot': [],
    'owner-row-quarantine': [],
    'scoped-unknown-drops': [],
  };
  const { rolesById, serversById, personalRoleByUser } = indexes;
  const nodeIds = [...snapshot.nodeIds].sort();
  const unknownPanelValues = collectUnknownPanelValues(snapshot, postSnapshot);
  const servers = [...snapshot.servers].sort(byId);

  const record = (
    userId: string,
    dimension: MigrationDimension,
    target: string | null,
    permission: string,
    at: Date,
    legacy: boolean,
    migrated: boolean,
    intentionalId: IntentionalChangeId | null,
  ): void => {
    if (legacy === migrated) return;
    const difference: MigrationDifference = {
      userId,
      dimension,
      target,
      permission,
      at: at.toISOString(),
      legacy,
      migrated,
      intentionalId,
    };
    differences.push(difference);
    if (intentionalId !== null) {
      intentionalEntries[intentionalId].push({
        userId,
        dimension,
        target,
        permission,
        at: difference.at,
        legacy,
        migrated,
      });
    }
  };

  for (const user of snapshot.users) {
    const personal = personalRoleByUser.get(user.id) ?? null;
    const assignedRoles = user.roleIds
      .map((id) => rolesById.get(id))
      .filter((role): role is SnapshotRole => role !== undefined);
    const allRoles = [
      ...assignedRoles,
      ...(personal !== null && !user.roleIds.includes(personal.id) ? [personal] : []),
    ];
    const allRoleIds = new Set(allRoles.map((role) => role.id));
    const assignments = snapshot.nodeAssignments.filter(
      (assignment) => assignment.userId === user.id || (assignment.roleId !== null && allRoleIds.has(assignment.roleId)),
    );
    const rawShares = snapshot.shares.filter((share) => share.userId === user.id);
    const postShares = postSnapshot.shares.filter((share) => share.userId === user.id);
    const postPersonal = postSnapshot.roles.find((role) => role.personalForUserId === user.id) ?? null;
    const postAssignedRoles = user.roleIds
      .map((id) => postSnapshot.roles.find((role) => role.id === id))
      .filter((role): role is SnapshotRole => role !== undefined);

    for (const at of times) {
      // Legacy side: exactly what the resolver's legacy mode compiles.
      const legacy = compilePrincipal(
        adaptLegacyUser({
          userId: user.id,
          now: at,
          banned: user.banned,
          lockedUntil: user.lockedUntil,
          roles: allRoles.map(legacyRoleFromSnapshot),
          personalRole: null,
          roleServerGrants: allRoles.flatMap((role) =>
            role.serverGrants.map(
              (grant): LegacyRoleServerGrant => ({
                id: grant.id,
                roleId: grant.roleId,
                serverId: grant.serverId,
                permissions: [...grant.permissions],
              }),
            ),
          ),
          roleNodeGrants: allRoles.flatMap((role) =>
            role.nodeGrants.map(
              (grant): LegacyRoleNodeGrant => ({
                id: grant.id,
                roleId: grant.roleId,
                nodeId: grant.nodeId,
                permissions: [...grant.permissions],
              }),
            ),
          ),
          nodeAssignments: assignments.map(
            (assignment): LegacyNodeAssignment => ({
              id: assignment.id,
              nodeId: assignment.nodeId,
              userId: assignment.userId,
              roleId: assignment.roleId,
              expiresAt: assignment.expiresAt,
            }),
          ),
          shares: rawShares.flatMap((share): LegacyShare[] => {
            const server = serversById.get(share.serverId);
            if (server === undefined) return [];
            return [
              {
                id: share.id,
                userId: share.userId,
                serverId: share.serverId,
                serverOwnerId: server.ownerId,
                permissions: [...share.permissions],
                grantedById: share.grantedById,
                systemOwnerGrant: share.systemOwnerGrant,
              },
            ];
          }),
          grants: allRoles.flatMap((role) => role.grants.map((grant) => grantRowFromSnapshot(role, grant))),
        }).value,
      );

      // Migrated side: exactly what the resolver's grants mode compiles
      // from the post-apply rows.
      const migrated = compilePrincipal({
        userId: user.id,
        now: at,
        banned: user.banned,
        lockedUntil: user.lockedUntil,
        roles: postAssignedRoles.map(roleRowFromSnapshot),
        personalRole: postPersonal === null ? null : roleRowFromSnapshot(postPersonal),
        grants: [],
        shares: postShares.flatMap((share) => {
          const server = serversById.get(share.serverId);
          if (server === undefined) return [];
          return [explicitShareFromSnapshot(share, server.ownerId)];
        }),
      });

      const legacyPrincipal: Principal = { user: legacy, key: null };
      const migratedPrincipal: Principal = { user: migrated, key: null };

      record(user.id, 'superuser', null, '*', at, legacy.superuser, migrated.superuser, null);
      for (const permission of PANEL_PERMISSIONS) {
        record(user.id, 'panel', null, permission, at, panelAllows(legacy, permission), panelAllows(migrated, permission), null);
      }
      // F4: stored unknown panel values (plugin tokens) are compared too.
      for (const permission of unknownPanelValues) {
        record(user.id, 'panel', null, permission, at, panelAllows(legacy, permission), panelAllows(migrated, permission), null);
      }
      for (const target of [null, ...nodeIds]) {
        for (const permission of NODE_PERMISSIONS) {
          record(user.id, 'node', target, permission, at, nodeAllows(legacy, permission, target), nodeAllows(migrated, permission, target), null);
        }
        for (const permission of SERVER_PERMISSIONS) {
          record(
            user.id,
            'node_servers',
            target,
            permission,
            at,
            nodeServersAllows(legacy, permission, target),
            nodeServersAllows(migrated, permission, target),
            null,
          );
        }
      }
      for (const server of servers) {
        const target: ServerTarget = { id: server.id, nodeId: server.nodeId, ownerId: server.ownerId };
        const isOwner = user.id === server.ownerId;
        const shareRow = rawShares.some((share) => share.serverId === server.id);
        for (const permission of SERVER_PERMISSIONS) {
          const legacyAnswer = legacyServerAllows(legacy, permission, target);
          const migratedAnswer = serverAllows(migrated, permission, target);
          const intentionalId: IntentionalChangeId | null =
            isOwner && legacyAnswer && !migratedAnswer && (OWNER_IMPLICIT_EXCLUSIONS as readonly string[]).includes(permission)
              ? 'owner-implicit-exclusions'
              : null;
          record(user.id, 'server', server.id, permission, at, legacyAnswer, migratedAnswer, intentionalId);
        }
        // Visibility: legacy adds row-exists share semantics to the new model.
        const legacyVisible = isServerVisible(legacyPrincipal, target) || shareRow;
        const migratedVisible = isServerVisible(migratedPrincipal, target);
        record(
          user.id,
          'server-visibility',
          server.id,
          'server.read',
          at,
          legacyVisible,
          migratedVisible,
          legacyVisible && !migratedVisible && shareRow ? 'row-exists-share-visibility' : null,
        );
        // SFTP: the legacy route gate required file.read; the new check is
        // file.read OR file.write (a documented widening).
        const legacySftp = legacyServerAllows(legacy, 'file.read', target);
        const migratedSftp = canUseSftp(migratedPrincipal, target);
        const widening =
          !legacySftp &&
          migratedSftp &&
          serverAllows(migrated, 'file.write', target) &&
          !serverAllows(migrated, 'file.read', target);
        record(user.id, 'sftp', server.id, 'sftp', at, legacySftp, migratedSftp, widening ? 'sftp-file-write-widening' : null);
        // Managing other users' tokens intentionally moves from the old
        // server.update gate to owner/server.share. Keep this separate from
        // the self-service comparison so either behaviour change is visible.
        record(
          user.id,
          'sftp-manage',
          server.id,
          'server.share',
          at,
          legacyServerAllows(legacy, 'server.update', target),
          canServer(migratedPrincipal, 'server.share', target),
          'sftp-manage-share',
        );
      }
      for (const nodeId of nodeIds) {
        record(
          user.id,
          'server-creation',
          nodeId,
          'server.create',
          at,
          canCreateServerOn(legacyPrincipal, nodeId),
          canCreateServerOn(migratedPrincipal, nodeId),
          null,
        );
      }
    }
  }

  // API-key ceilings: legacy adaptLegacyApiKey vs the exact grants JSON.
  for (const key of snapshot.apiKeys) {
    if (key.grants !== null && key.grants !== undefined) continue;
    if (key.allPermissions) continue;
    const planned = postSnapshot.apiKeys.find((entry) => entry.id === key.id);
    if (planned === undefined || planned.grants === null || planned.grants === undefined) continue;
    for (const at of times) {
      const legacyKey = compileKey(
        adaptLegacyApiKey({
          id: key.id,
          now: at,
          allPermissions: key.allPermissions,
          permissions: key.permissions,
          expiresAt: key.expiresAt,
        }).value,
      );
      const grantsJson = planned.grants as KeyGrantJson[];
      const migratedInput: KeyCompileInput = {
        id: key.id,
        now: at,
        allPermissions: false,
        expiresAt: key.expiresAt,
        grants: grantsJson.map((grant, index) => ({
          id: `apikey:${key.id}:grant:${index}`,
          roleId: `apikey:${key.id}`,
          roleName: 'API key',
          scope: grant.scope,
          nodeId: grant.nodeId,
          serverId: grant.serverId,
          permissions: [...grant.permissions],
          expiresAt: grant.expiresAt === null ? null : new Date(grant.expiresAt),
          source: { kind: 'api-key' },
        })),
      };
      const migratedKey = compileKey(migratedInput);
      const keyUserId = `apikey:${key.id}`;
      record(keyUserId, 'api-key:superuser', null, '*', at, legacyKey.superuser, migratedKey.superuser, null);
      for (const permission of PANEL_PERMISSIONS) {
        record(keyUserId, 'api-key:panel', null, permission, at, panelAllows(legacyKey, permission), panelAllows(migratedKey, permission), null);
      }
      for (const permission of unknownPanelValues) {
        record(keyUserId, 'api-key:panel', null, permission, at, panelAllows(legacyKey, permission), panelAllows(migratedKey, permission), null);
      }
      for (const target of [null, ...nodeIds]) {
        for (const permission of NODE_PERMISSIONS) {
          record(keyUserId, 'api-key:node', target, permission, at, nodeAllows(legacyKey, permission, target), nodeAllows(migratedKey, permission, target), null);
        }
        for (const permission of SERVER_PERMISSIONS) {
          record(
            keyUserId,
            'api-key:node_servers',
            target,
            permission,
            at,
            nodeServersAllows(legacyKey, permission, target),
            nodeServersAllows(migratedKey, permission, target),
            null,
          );
        }
      }
      for (const server of servers) {
        const target: ServerTarget = { id: server.id, nodeId: server.nodeId, ownerId: server.ownerId };
        for (const permission of SERVER_PERMISSIONS) {
          record(keyUserId, 'api-key:server', server.id, permission, at, serverAllows(legacyKey, permission, target), serverAllows(migratedKey, permission, target), null);
        }
      }
    }
  }

  return { differences, intentionalEntries };
}
