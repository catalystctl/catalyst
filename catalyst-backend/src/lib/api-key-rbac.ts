/**
 * Target-aware API-key authorization helpers (binding rulings C10-C12).
 *
 * Pure module: zero DB/Fastify/cache imports. The route and the key service
 * wire in database lookups (entity existence, server targets) through
 * callbacks so every rule here is unit-testable without a database.
 *
 * Implemented rulings:
 * - C10: the editor principal is the live user AND the request's API-key
 *   ceiling evaluated on the same target. The flat-array fallback principal
 *   never adds authority beyond the array it is built from.
 * - C11: mint decisions use the target-aware coversGrant relation. A session
 *   user may mint an allPermissions key for themselves; cross-user minting
 *   and every other all-permission mint are superuser-only; scoped keys may
 *   contain only grants the editor currently covers.
 * - C12: the key row's expiresAt is the only key expiry (grant-level expiry
 *   inside apikey.grants is rejected on writes) and the verification cache
 *   TTL clamps to 1s..30s and the key-row expiry; expired input is never
 *   cached as valid.
 */

import { canPanel, coversGrant, type CoverageContext } from './rbac/check.js';
import { compilePrincipal } from './rbac/compile.js';
import { adaptLegacyApiKey } from './rbac/legacy.js';
import type {
  Compiled,
  GrantScope,
  GrantWriteInput,
  NormalizedGrant,
  Principal,
} from './rbac/types.js';
import { parseScopedPermission, permissionFamily } from './rbac/vocabulary.js';

/**
 * Stored shape of one apikey.grants entry. Mirrors the resolver's
 * parseKeyGrantInputs read-back and the migration's KeyGrantJson so minted
 * keys and migrated keys share one ceiling format.
 */
export interface KeyGrantJson {
  scope: GrantScope;
  nodeId: string | null;
  serverId: string | null;
  permissions: string[];
  /** Always null on key writes: C12 makes the key row the only expiry. */
  expiresAt: string | null;
}

/**
 * Compile a flat legacy permission array into a Compiled for the given user.
 * Used only when the request carries no rbacPrincipal (legacy callers and
 * test harnesses); production authentication always attaches the principal.
 * The userId is the real account id so ownership-based server checks
 * evaluate against the actual owner.
 */
export function compileFlatLegacyPermissions(
  userId: string,
  permissions: readonly string[],
  now: Date,
): Compiled {
  const adapted = adaptLegacyApiKey({ id: userId, now, allPermissions: false, permissions }).value;
  const grants = adapted.grants.map((grant) => ({
    ...grant,
    source: { kind: 'legacy' as const },
  }));
  return compilePrincipal({
    userId,
    now,
    roles: [{ id: `flat:${userId}`, name: 'Flat permissions', grants }],
  });
}

/** Minimal shape of request.user needed to resolve the editor principal. */
export interface ApiKeyActorLike {
  userId?: string;
  apiKeyId?: string | null;
  permissions?: unknown;
  rbacPrincipal?: Principal;
}

/**
 * Resolve the editor principal for API-key routes: the attached rbacPrincipal
 * when present, otherwise a fallback compiled from the flat permission array.
 * When an apiKeyId is present without a principal, both sides compile from
 * the same flat array, so the user AND key intersection can never exceed the
 * array itself (fail-closed for legacy harnesses).
 */
export function apiKeyEditorPrincipal(actor: ApiKeyActorLike, now: Date = new Date()): Principal {
  if (actor.rbacPrincipal) return actor.rbacPrincipal;
  const userId = actor.userId ?? '';
  const permissions = Array.isArray(actor.permissions)
    ? actor.permissions.filter((entry): entry is string => typeof entry === 'string')
    : [];
  const user = compileFlatLegacyPermissions(userId, permissions, now);
  if (!actor.apiKeyId) return { user, key: null };
  return {
    user,
    key: {
      allPermissions: false,
      compiled: compileFlatLegacyPermissions(`apikey:${actor.apiKeyId}`, permissions, now),
    },
  };
}

/**
 * Map flat key-permission values to target-aware grant inputs (new-write
 * semantics: exact canonical values, no alias expansion). Family decides the
 * scope: panel → panel, unscoped node → null-target node grant (all nodes,
 * design §13.5), unscoped server → null-target node_servers grant (all
 * servers), scoped 'base:target' → a targeted grant of the matching family.
 * Retired/unknown/malformed/scoped-panel values are passed through in panel
 * scope so normalizeForWrite reports and rejects them.
 */
export function flatPermissionsToGrantInputs(permissions: readonly string[]): GrantWriteInput[] {
  return permissions.map((raw) => {
    const parsed = parseScopedPermission(raw);
    const family = permissionFamily(parsed.base);
    if (parsed.target !== null && !parsed.malformed) {
      if (family === 'node') {
        return { scope: 'node', nodeId: parsed.target, serverId: null, permissions: [parsed.base] };
      }
      if (family === 'server') {
        return { scope: 'server', nodeId: null, serverId: parsed.target, permissions: [parsed.base] };
      }
      return { scope: 'panel', nodeId: null, serverId: null, permissions: [raw] };
    }
    if (family === 'node') {
      return { scope: 'node', nodeId: null, serverId: null, permissions: [parsed.base] };
    }
    if (family === 'server') {
      return { scope: 'node_servers', nodeId: null, serverId: null, permissions: [parsed.base] };
    }
    return {
      scope: 'panel',
      nodeId: null,
      serverId: null,
      permissions: [parsed.malformed ? raw : parsed.base],
    };
  });
}

/** Combine the flat permissions array and the target-aware grants array. */
export function keyMintGrantInputs(scope: {
  permissions?: readonly string[];
  grants?: readonly GrantWriteInput[];
}): GrantWriteInput[] {
  return [
    ...flatPermissionsToGrantInputs(scope.permissions ?? []),
    ...(scope.grants ?? []).map((grant) => ({
      scope: grant.scope,
      nodeId: grant.nodeId ?? null,
      serverId: grant.serverId ?? null,
      permissions: [...grant.permissions],
      expiresAt: grant.expiresAt ?? null,
    })),
  ];
}

/**
 * C12: grant-level expiry inside apikey.grants is rejected; the key row's
 * expiresAt (expiresIn on create) is the only key expiry. Returns an error
 * message when any grant carries an expiry, else null.
 */
export function keyGrantExpiryIssue(grants: readonly { expiresAt?: unknown }[]): string | null {
  for (const grant of grants) {
    if (grant.expiresAt !== null && grant.expiresAt !== undefined) {
      return 'expiresAt inside apikey.grants is rejected; set the key-row expiry (expiresIn) instead';
    }
  }
  return null;
}

/** Serialize normalized grants into the stored apikey.grants JSON shape. */
export function keyGrantsToJson(grants: readonly NormalizedGrant[]): KeyGrantJson[] {
  return grants.map((grant) => ({
    scope: grant.scope,
    nodeId: grant.nodeId,
    serverId: grant.serverId,
    permissions: [...grant.permissions].sort(),
    expiresAt: null,
  }));
}

export interface KeyMintRequest {
  actorUserId: string;
  targetUserId: string;
  /** True when the request authenticated with an API key rather than a session. */
  viaApiKey: boolean;
  allPermissions: boolean;
  /** Normalized requested grants (empty for allPermissions mints). */
  grants: readonly NormalizedGrant[];
}

export type KeyMintDecision =
  | { ok: true }
  | {
      ok: false;
      status: 403;
      code: 'PERMISSION_DENIED';
      message: string;
      uncovered: string[];
    };

function describeGrant(grant: NormalizedGrant): string {
  return `${grant.scope}:${grant.nodeId ?? grant.serverId ?? 'all'}:${grant.permissions.join(',')}`;
}

/**
 * C11 mint decision on the editor principal (live user AND key ceiling, C10):
 * - cross-user minting is superuser-only;
 * - an allPermissions key may be minted by a session user for themselves, or
 *   by a superuser (the key ceiling still applies to the superuser check);
 * - scoped keys may contain only grants the editor currently covers, evaluated
 *   with the target-aware coversGrant relation on the same target.
 */
export function decideKeyMint(
  editor: Principal,
  request: KeyMintRequest,
  context: CoverageContext,
): KeyMintDecision {
  const self = request.targetUserId === request.actorUserId;
  const superuser = canPanel(editor, '*');
  if (!self && !superuser) {
    return {
      ok: false,
      status: 403,
      code: 'PERMISSION_DENIED',
      message: 'Only a superuser can mint an API key for another user',
      uncovered: [],
    };
  }
  if (request.allPermissions) {
    if (!superuser && (request.viaApiKey || !self)) {
      return {
        ok: false,
        status: 403,
        code: 'PERMISSION_DENIED',
        message: 'Only a superuser can mint an all-permissions API key',
        uncovered: [],
      };
    }
    return { ok: true };
  }
  const uncovered = request.grants.filter((grant) => !coversGrant(editor, grant, context));
  if (uncovered.length > 0) {
    const described = uncovered.map(describeGrant);
    return {
      ok: false,
      status: 403,
      code: 'PERMISSION_DENIED',
      message: `Cannot grant permissions you don't have: ${described.join('; ')}`,
      uncovered: described,
    };
  }
  return { ok: true };
}

export const API_KEY_CACHE_TTL_MIN_MS = 1_000;
export const API_KEY_CACHE_TTL_MAX_MS = 30_000;
export const API_KEY_CACHE_TTL_DEFAULT_MS = 15_000;

/**
 * C12: the API-key verification cache TTL clamps to 1s..30s. A non-positive
 * or non-finite value disables the cache (0) or falls back to the default.
 */
export function clampApiKeyCacheTtl(
  raw: unknown,
  fallback: number = API_KEY_CACHE_TTL_DEFAULT_MS,
): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  if (raw <= 0) return 0;
  return Math.min(API_KEY_CACHE_TTL_MAX_MS, Math.max(API_KEY_CACHE_TTL_MIN_MS, Math.floor(raw)));
}

/**
 * C12: clamp a cache TTL to the key-row expiry. Expired input is never cached
 * as valid (returns 0), and the TTL never outlives the key row.
 */
export function cacheTtlBoundedByExpiry(
  ttlMs: number,
  expiresAt: Date | null | undefined,
  now: Date,
): number {
  if (ttlMs <= 0) return 0;
  if (expiresAt === null || expiresAt === undefined) return ttlMs;
  const expiry = expiresAt.getTime();
  if (Number.isNaN(expiry)) return 0;
  const remaining = expiry - now.getTime();
  if (remaining <= 0) return 0;
  return Math.min(ttlMs, remaining);
}
