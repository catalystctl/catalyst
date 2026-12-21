/**
 * Write-time normalisation and the explicit legacy expansion.
 *
 * Two strictly separate paths:
 *
 * 1. normalizeForWrite / normalizeShareForWrite — the ONLY write path for new
 *    grants, shares, invites and key grants. Accepts exact canonical
 *    permissions only; rejects retired values, unknown values, out-of-family
 *    values, scoped panel strings, bad targets and protected-class grants
 *    with an expiry. Idempotent: normalising its own output changes nothing.
 *
 * 2. expandLegacyForMigration / expandLegacyShareForMigration — the explicit
 *    adapter/migration path for legacy stores. Additive alias expansion
 *    happens ONLY here, never inside normalizeForWrite and never inside
 *    shares (out-of-family share values are dropped + reported, never
 *    admin-expanded).
 *
 * Entity existence is validated through an injected callback so this module
 * stays zero-DB.
 */

import type {
  GrantScope,
  GrantWriteInput,
  NormalizedGrant,
} from './types.js';
import {
  ALL_CANONICAL_PERMISSIONS,
  FAMILY_PERMISSIONS,
  LEGACY_ADDITIVE_EXPANSIONS,
  NO_EXPIRY_PERMISSIONS,
  NODE_PERMISSIONS,
  PANEL_PERMISSIONS,
  READ_PERMISSIONS,
  RETIRED_PERMISSIONS,
  SERVER_PERMISSIONS,
  SUPERUSER_PERMISSION,
  classifyPermission,
  familyForScope,
  parseScopedPermission,
} from './vocabulary.js';

export type ExistsCallback = (target: { kind: 'node' | 'server'; id: string }) => boolean;

export type NormalizeIssueCode =
  | 'RETIRED_PERMISSION'
  | 'UNKNOWN_PERMISSION'
  | 'FAMILY_MISMATCH'
  | 'OUT_OF_FAMILY_SHARE'
  | 'SCOPED_PANEL_STRING'
  | 'SCOPED_TARGET_MISMATCH'
  | 'INVALID_TARGET'
  | 'TARGET_NOT_FOUND'
  | 'PROTECTED_CLASS_EXPIRY'
  | 'INVALID_EXPIRY'
  | 'PAIRING_REQUIRED';

export interface NormalizeIssue {
  code: NormalizeIssueCode;
  message: string;
  permission?: string;
  scope?: GrantScope;
  target?: string | null;
  /**
   * True when the value was deliberately preserved (plugin/unknown panel token
   * kept verbatim by keepUnknownInPanel). Reported but not fatal for legacy
   * adapters so a GET -> PUT round-trip keeps plugin tokens.
   */
  preserved?: boolean;
}

export interface NormalizeOptions {
  /** Injected entity existence check for node/server targets. */
  exists?: ExistsCallback;
  /**
   * 'share' reports out-of-family values as OUT_OF_FAMILY_SHARE (dropped +
   * reported, never expanded). 'grant' reports FAMILY_MISMATCH.
   */
  context?: 'grant' | 'share';
  /**
   * Plugin-token preservation (migration + API-key read-back only): unscoped
   * unknown values in PANEL scope are kept verbatim and reported through
   * NormalizeResult.preservedUnknown instead of being rejected. Every other
   * rule (retired values, scoped strings, families, targets, protected
   * expiry) stays strict, and ordinary grant writers never set this option.
   */
  preserveUnknownPanelTokens?: boolean;
}

export interface NormalizeResult {
  ok: boolean;
  grants: NormalizedGrant[];
  issues: NormalizeIssue[];
  /** Unknown panel values kept verbatim when preserveUnknownPanelTokens is set. */
  preservedUnknown?: string[];
}

function issue(
  code: NormalizeIssueCode,
  message: string,
  extra: { permission?: string; scope?: GrantScope; target?: string | null; preserved?: boolean } = {},
): NormalizeIssue {
  return { code, message, ...extra };
}

function familyMismatchCode(context: 'grant' | 'share'): NormalizeIssueCode {
  return context === 'share' ? 'OUT_OF_FAMILY_SHARE' : 'FAMILY_MISMATCH';
}

function mergeGrants(grants: NormalizedGrant[]): NormalizedGrant[] {
  const byKey = new Map<string, NormalizedGrant>();
  for (const grant of grants) {
    const key = [
      grant.scope,
      grant.nodeId ?? '',
      grant.serverId ?? '',
      grant.expiresAt === null ? '' : String(grant.expiresAt.getTime()),
    ].join('|');
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, { ...grant, permissions: [...grant.permissions] });
      continue;
    }
    for (const permission of grant.permissions) {
      if (!existing.permissions.includes(permission)) existing.permissions.push(permission);
    }
  }
  return [...byKey.values()];
}

/**
 * Validate one write grant. Returns the normalized grant, or null when the
 * grant is rejected (issues explain why). Target shape rules mirror the
 * RoleGrant CHECK constraints: panel ⇒ both targets null; server ⇒ serverId
 * set and nodeId null; node/node_servers ⇒ serverId null.
 */
function normalizeGrant(
  input: GrantWriteInput,
  options: NormalizeOptions,
  issues: NormalizeIssue[],
  preservedUnknown: string[],
): NormalizedGrant | null {
  const context = options.context ?? 'grant';
  const { scope } = input;
  const nodeId = input.nodeId ?? null;
  const serverId = input.serverId ?? null;

  // --- target shape -------------------------------------------------------
  if (scope === 'panel' && (nodeId !== null || serverId !== null)) {
    issues.push(issue('INVALID_TARGET', 'panel grants must not carry a nodeId or serverId', { scope }));
    return null;
  }
  if ((scope === 'node' || scope === 'node_servers') && serverId !== null) {
    issues.push(issue('INVALID_TARGET', `${scope} grants must not carry a serverId`, { scope }));
    return null;
  }
  if (scope === 'server' && (serverId === null || nodeId !== null)) {
    issues.push(issue('INVALID_TARGET', 'server grants require a serverId and no nodeId', { scope }));
    return null;
  }

  // --- target existence (injected callback) --------------------------------
  if (scope === 'node' || scope === 'node_servers') {
    if (nodeId !== null && options.exists !== undefined && !options.exists({ kind: 'node', id: nodeId })) {
      issues.push(issue('TARGET_NOT_FOUND', `node ${nodeId} does not exist`, { scope, target: nodeId }));
      return null;
    }
  }
  if (scope === 'server' && serverId !== null) {
    if (options.exists !== undefined && !options.exists({ kind: 'server', id: serverId })) {
      issues.push(issue('TARGET_NOT_FOUND', `server ${serverId} does not exist`, { scope, target: serverId }));
      return null;
    }
  }

  // Invalid expiry fails closed: the whole grant is rejected.
  let expiresAt: Date | null = null;
  if (input.expiresAt !== null && input.expiresAt !== undefined) {
    if (Number.isNaN(input.expiresAt.getTime())) {
      issues.push(issue('INVALID_EXPIRY', 'expiresAt is not a valid date', { scope }));
      return null;
    }
    expiresAt = input.expiresAt;
  }
  const expectedFamily = familyForScope(scope);
  const kept: string[] = [];

  for (const raw of input.permissions) {
    if (typeof raw !== 'string' || raw.length === 0) {
      issues.push(issue('UNKNOWN_PERMISSION', 'empty permission value', { scope, permission: String(raw) }));
      continue;
    }
    const parsed = parseScopedPermission(raw);
    if (parsed.malformed) {
      issues.push(issue('UNKNOWN_PERMISSION', `malformed permission string ${raw}`, { scope, permission: raw }));
      continue;
    }
    const classification = classifyPermission(parsed.base);

    if (classification.kind === 'retired') {
      issues.push(
        issue('RETIRED_PERMISSION', `${parsed.base} is retired; use its canonical replacement`, {
          scope,
          permission: raw,
        }),
      );
      continue;
    }
    if (classification.kind === 'unknown') {
      if (scope === 'panel' && parsed.target !== null) {
        // Scoped plugin/unknown values are never widened into a panel grant,
        // including on the migration's preserve-unknown read-back path.
        issues.push(
          issue('SCOPED_PANEL_STRING', `scoped unknown permission ${raw} is dropped, never widened`, {
            scope,
            permission: raw,
            target: parsed.target,
          }),
        );
        continue;
      }
      if (options.preserveUnknownPanelTokens === true && scope === 'panel' && parsed.target === null) {
        // Plugin token deliberately retained by the legacy adapter: keep it
        // verbatim in the panel grant instead of silently dropping it.
        if (!kept.includes(parsed.base)) kept.push(parsed.base);
        if (!preservedUnknown.includes(parsed.base)) preservedUnknown.push(parsed.base);
        continue;
      }
      issues.push(issue('UNKNOWN_PERMISSION', `unknown permission ${parsed.base}`, { scope, permission: raw }));
      continue;
    }

    // Scoped strings: never in panel scope; elsewhere the target must match
    // the grant target and reference an existing entity of the matching type.
    if (parsed.target !== null) {
      if (scope === 'panel' || parsed.base === SUPERUSER_PERMISSION) {
        issues.push(
          issue('SCOPED_PANEL_STRING', `scoped panel string ${raw} is rejected, never widened`, {
            scope,
            permission: raw,
            target: parsed.target,
          }),
        );
        continue;
      }
      const grantTarget = scope === 'server' ? serverId : nodeId;
      if (grantTarget === null || parsed.target !== grantTarget) {
        issues.push(
          issue('SCOPED_TARGET_MISMATCH', `scoped permission ${raw} does not match the grant target`, {
            scope,
            permission: raw,
            target: parsed.target,
          }),
        );
        continue;
      }
      if (options.exists !== undefined) {
        const kind = scope === 'server' ? 'server' : 'node';
        if (!options.exists({ kind, id: parsed.target })) {
          issues.push(
            issue('TARGET_NOT_FOUND', `${kind} ${parsed.target} does not exist`, {
              scope,
              permission: raw,
              target: parsed.target,
            }),
          );
          continue;
        }
      }
      if (classification.family !== expectedFamily) {
        issues.push(
          issue(familyMismatchCode(context), `${parsed.base} is not a ${expectedFamily} permission`, {
            scope,
            permission: raw,
          }),
        );
        continue;
      }
      if (!kept.includes(parsed.base)) kept.push(parsed.base);
      continue;
    }

    // Unscoped values must belong to the scope's family ('*' only in panel).
    if (parsed.base === SUPERUSER_PERMISSION) {
      if (scope !== 'panel') {
        issues.push(
          issue(familyMismatchCode(context), '* is only valid in panel scope', { scope, permission: raw }),
        );
        continue;
      }
      if (!kept.includes(parsed.base)) kept.push(parsed.base);
      continue;
    }
    if (classification.family !== expectedFamily) {
      issues.push(
        issue(familyMismatchCode(context), `${parsed.base} is a ${classification.family} permission, not ${expectedFamily}`, {
          scope,
          permission: raw,
        }),
      );
      continue;
    }
    if (!kept.includes(parsed.base)) kept.push(parsed.base);
  }

  if (kept.length === 0) return null;

  // Protected-class grants cannot expire.
  if (expiresAt !== null && kept.some((p) => NO_EXPIRY_PERMISSIONS.has(p))) {
    issues.push(
      issue('PROTECTED_CLASS_EXPIRY', 'protected-class grants (*, role.update, user.set_roles, settings.write) cannot expire', {
        scope,
        target: scope === 'server' ? serverId : nodeId,
      }),
    );
    return null;
  }

  return { scope, nodeId, serverId, permissions: kept, expiresAt };
}

/**
 * The single write-time normaliser for grants, shares, invites and key
 * grants. Rejects retired/unknown/out-of-family values and bad targets;
 * idempotent for stable inputs and a stable exists callback.
 */
export function normalizeForWrite(
  inputs: readonly GrantWriteInput[],
  options: NormalizeOptions = {},
): NormalizeResult {
  const issues: NormalizeIssue[] = [];
  const grants: NormalizedGrant[] = [];
  const preservedUnknown: string[] = [];
  for (const input of inputs) {
    const normalized = normalizeGrant(input, options, issues, preservedUnknown);
    if (normalized !== null) grants.push(normalized);
  }
  const merged = mergeGrants(grants);
  return { ok: issues.length === 0, grants: merged, issues, preservedUnknown };
}

/** Share writes: server scope only; out-of-family values dropped + reported. */
export function normalizeShareForWrite(
  share: { serverId: string; permissions: readonly string[]; expiresAt?: Date | null },
  options: { exists?: ExistsCallback } = {},
): NormalizeResult {
  return normalizeForWrite(
    [{ scope: 'server', serverId: share.serverId, permissions: share.permissions, expiresAt: share.expiresAt }],
    { exists: options.exists, context: 'share' },
  );
}

// ---------------------------------------------------------------------------
// Explicit legacy expansion (migration / adapter path only)
// ---------------------------------------------------------------------------

export interface LegacyExpandOptions {
  exists?: ExistsCallback;
  /**
   * Unknown strings are dropped + reported by default. Set true to keep them
   * verbatim in a panel grant (spec §7.1 step 4) — still reported.
   */
  keepUnknownInPanel?: boolean;
  /** Roles pair unscoped node values with assignments; API keys use a null-target ceiling. */
  unscopedNodeTarget?: 'pairing' | 'all';
}

export interface LegacyExpandResult {
  grants: NormalizedGrant[];
  issues: NormalizeIssue[];
  /** Unscoped node permissions that must be paired with assignments by the adapter. */
  nodePermissions: string[];
  /** True when legacy node.update/node.server_manage requires server pairing. */
  legacyNodeManage: boolean;
}

function readSubset(family: readonly string[]): string[] {
  return family.filter((p) => READ_PERMISSIONS.has(p));
}

function grant(
  scope: GrantScope,
  permissions: readonly string[],
  target: { nodeId?: string | null; serverId?: string | null } = {},
): NormalizedGrant {
  return {
    scope,
    nodeId: target.nodeId ?? null,
    serverId: target.serverId ?? null,
    permissions: [...new Set(permissions)],
    expiresAt: null,
  };
}

/**
 * Expand legacy stored values (flat role/key arrays, possibly scoped
 * 'perm:resourceId' strings) into new-style grants. This is the ONLY place
 * legacy aliases are expanded; new writes never come through here.
 *
 * Mapping:
 * - '*' → panel ['*'].
 * - admin.write → every panel permission + all-target node grant (every node
 *   permission) + all-target node_servers grant (every server permission incl.
 *   server.share). admin.read → the same restricted to explicit reads.
 * - apikey.manage → panel [apikey.read, apikey.write]; node.assign → panel
 *   [node.grant_access].
 * - node.server_manage → node_servers grant with every server permission +
 *   server.share on the scoped node; unscoped it needs assignment pairing and
 *   is reported (PAIRING_REQUIRED) instead of guessed.
 * - Legacy split values that remain canonical (server.stop, server.update,
 *   server.suspend, server.transfer, node.update) expand additively.
 * - server.create → panel server.create PLUS an all-server server.clone grant.
 * - Other canonical values pass through into their family's scope; unscoped
 *   server-family values become an all-server node_servers grant (today's
 *   "server rights on every server"). Unscoped node permissions are returned
 *   as nodePermissions for assignment pairing, never as all-node grants.
 *   Scoped node/server values become narrow targeted grants; scoped panel
 *   strings are dropped + reported.
 */
export function expandLegacyForMigration(
  values: readonly string[],
  options: LegacyExpandOptions = {},
): LegacyExpandResult {
  const issues: NormalizeIssue[] = [];
  const grants: NormalizedGrant[] = [];
  const nodePermissions = new Set<string>();
  let legacyNodeManage = false;

  const checkTarget = (kind: 'node' | 'server', id: string, raw: string): boolean => {
    if (options.exists !== undefined && !options.exists({ kind, id })) {
      issues.push(issue('TARGET_NOT_FOUND', `${kind} ${id} does not exist`, { permission: raw, target: id }));
      return false;
    }
    return true;
  };

  for (const raw of values) {
    if (typeof raw !== 'string' || raw.length === 0) {
      issues.push(issue('UNKNOWN_PERMISSION', 'empty permission value', { permission: String(raw) }));
      continue;
    }
    const parsed = parseScopedPermission(raw);
    if (parsed.malformed) {
      issues.push(issue('UNKNOWN_PERMISSION', `malformed permission string ${raw}`, { permission: raw }));
      continue;
    }
    const { base, target } = parsed;
    const classification = classifyPermission(base);

    if (base === SUPERUSER_PERMISSION) {
      if (target !== null) {
        issues.push(issue('INVALID_TARGET', '* cannot be scoped', { permission: raw, target }));
        continue;
      }
      grants.push(grant('panel', [SUPERUSER_PERMISSION]));
      continue;
    }

    if (classification.kind === 'unknown') {
      if (target !== null) {
        issues.push(issue('SCOPED_PANEL_STRING', `scoped unknown permission ${raw} is dropped, never widened`, { permission: raw, target }));
        continue;
      }
      issues.push(issue('UNKNOWN_PERMISSION', `unknown permission ${base}`, {
        permission: raw,
        ...(options.keepUnknownInPanel === true ? { preserved: true } : {}),
      }));
      if (options.keepUnknownInPanel === true) {
        grants.push(grant('panel', [base]));
      }
      continue;
    }

    if (classification.kind === 'retired') {
      switch (base) {
        case 'admin.write':
        case 'admin.read': {
          if (target !== null) {
            issues.push(issue('SCOPED_PANEL_STRING', `scoped admin string ${raw} is dropped`, { permission: raw, target }));
            continue;
          }
          const readOnly = base === 'admin.read';
          const panelPerms = readOnly ? readSubset(PANEL_PERMISSIONS) : [...PANEL_PERMISSIONS];
          const nodePerms = readOnly ? readSubset(NODE_PERMISSIONS) : [...NODE_PERMISSIONS];
          const serverPerms = readOnly ? readSubset(SERVER_PERMISSIONS) : [...SERVER_PERMISSIONS];
          grants.push(grant('panel', panelPerms));
          grants.push(grant('node', nodePerms));
          grants.push(grant('node_servers', serverPerms));
          continue;
        }
        case 'apikey.manage':
        case 'node.assign': {
          if (target !== null) {
            issues.push(issue('SCOPED_PANEL_STRING', `scoped panel string ${raw} is dropped`, { permission: raw, target }));
            continue;
          }
          const replacement = RETIRED_PERMISSIONS.find((r) => r.value === base)?.replacedBy ?? [];
          grants.push(grant('panel', replacement));
          continue;
        }
        case 'node.server_manage': {
          if (target === null) {
            legacyNodeManage = true;
            if (options.unscopedNodeTarget !== 'all') {
              issues.push(
                issue('PAIRING_REQUIRED', 'node.server_manage needs node-assignment pairing during migration; no grant emitted', {
                  permission: raw,
                }),
              );
            }
            continue;
          }
          if (!checkTarget('node', target, raw)) continue;
          grants.push(grant('node_servers', [...SERVER_PERMISSIONS], { nodeId: target }));
          continue;
        }
        default:
          issues.push(issue('RETIRED_PERMISSION', `${base} is retired`, { permission: raw }));
          continue;
      }
    }

    // Canonical values.
    const family = classification.family;
    if (family === 'panel') {
      if (target !== null) {
        issues.push(issue('SCOPED_PANEL_STRING', `scoped panel string ${raw} is dropped, never widened`, { permission: raw, target }));
        continue;
      }
      if (base === 'server.create') {
        // Legacy server.create: panel create right + clone on all servers.
        grants.push(grant('panel', ['server.create']));
        grants.push(grant('node_servers', ['server.clone']));
        continue;
      }
      grants.push(grant('panel', [base]));
      continue;
    }
    if (family === 'node') {
      if (target !== null) {
        if (!checkTarget('node', target, raw)) continue;
        // Scoped legacy aliases stay narrow, matching permissionMatches today.
        grants.push(grant('node', [base], { nodeId: target }));
        continue;
      }
      const expanded = [base, ...(LEGACY_ADDITIVE_EXPANSIONS[base] ?? [])];
      if (base === 'node.update') legacyNodeManage = true;
      if (options.unscopedNodeTarget === 'all') {
        grants.push(grant('node', expanded, { nodeId: null }));
        continue;
      }
      // Unscoped node permissions are not global role grants. The adapter
      // pairs them with direct/role assignments, including cross-role pairing.
      for (const permission of expanded) nodePermissions.add(permission);
      issues.push(
        issue('PAIRING_REQUIRED', `${base} needs node-assignment pairing; no all-node grant emitted`, {
          permission: raw,
        }),
      );
      continue;
    }
    // server family
    if (target !== null) {
      if (!checkTarget('server', target, raw)) continue;
      // Scoped legacy aliases are not expanded (current scoped semantics).
      grants.push(grant('server', [base], { serverId: target }));
      continue;
    }
    // Unscoped server-family values applied to every server today.
    grants.push(grant('node_servers', [base, ...(LEGACY_ADDITIVE_EXPANSIONS[base] ?? [])]));
  }

  return {
    grants: mergeGrants(grants),
    issues,
    nodePermissions: [...nodePermissions],
    legacyNodeManage,
  };
}

/**
 * Legacy share/store adaptation (ServerAccess rows, invites): rewrite a
 * stored share array in place. Server-family values are kept and additively
 * expanded; out-of-family, retired and unknown values are dropped + reported,
 * never admin-expanded. Scoped strings must reference this server.
 */
export function expandLegacyShareForMigration(
  serverId: string,
  values: readonly string[],
  options: { exists?: ExistsCallback } = {},
): { permissions: string[]; issues: NormalizeIssue[] } {
  const issues: NormalizeIssue[] = [];
  const kept: string[] = [];

  for (const raw of values) {
    if (typeof raw !== 'string' || raw.length === 0) {
      issues.push(issue('UNKNOWN_PERMISSION', 'empty permission value', { permission: String(raw) }));
      continue;
    }
    const parsed = parseScopedPermission(raw);
    if (parsed.malformed) {
      issues.push(issue('UNKNOWN_PERMISSION', `malformed permission string ${raw}`, { permission: raw }));
      continue;
    }
    const { base, target } = parsed;
    if (target !== null && target !== serverId) {
      issues.push(
        issue('SCOPED_TARGET_MISMATCH', `scoped share value ${raw} does not match server ${serverId}`, {
          permission: raw,
          target,
        }),
      );
      continue;
    }
    if (target !== null && options.exists !== undefined && !options.exists({ kind: 'server', id: target })) {
      issues.push(issue('TARGET_NOT_FOUND', `server ${target} does not exist`, { permission: raw, target }));
      continue;
    }
    const classification = classifyPermission(base);
    if (classification.kind === 'retired') {
      issues.push(issue('RETIRED_PERMISSION', `${base} is retired and never expanded inside shares`, { permission: raw }));
      continue;
    }
    if (classification.kind === 'unknown') {
      issues.push(issue('UNKNOWN_PERMISSION', `unknown permission ${base}`, { permission: raw }));
      continue;
    }
    if (classification.family !== 'server') {
      issues.push(
        issue('OUT_OF_FAMILY_SHARE', `${base} is a ${classification.family} permission; shares accept server permissions only`, {
          permission: raw,
        }),
      );
      continue;
    }
    for (const value of [base, ...(LEGACY_ADDITIVE_EXPANSIONS[base] ?? [])]) {
      if (!kept.includes(value)) kept.push(value);
    }
  }

  return { permissions: kept, issues };
}

/** Every canonical permission, for callers that need the full universe. */
export const CANONICAL_UNIVERSE: readonly string[] = ALL_CANONICAL_PERMISSIONS;

/** Panel read subset, exported for the admin.read expansion consumers. */
export const PANEL_READ_PERMISSIONS: readonly string[] = readSubset(PANEL_PERMISSIONS);
export const NODE_READ_PERMISSIONS: readonly string[] = readSubset(NODE_PERMISSIONS);
export const SERVER_READ_PERMISSIONS: readonly string[] = readSubset(SERVER_PERMISSIONS);

/** Family lists re-exported for adapter convenience. */
export { FAMILY_PERMISSIONS };
