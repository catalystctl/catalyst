import type { AccessGrant } from './types';
import { PROTECTED_PANEL_PERMISSIONS } from './levels';

/** Legacy-only values are migration input, never valid new RBAC writes. */
export const RETIRED_PERMISSION_VALUES = [
  'admin.read',
  'admin.write',
  'apikey.manage',
  'node.assign',
  'node.server_manage',
] as const;

export type GrantValidationIssue =
  | { kind: 'retired'; permissions: string[] }
  | { kind: 'protected-expiry'; permissions: string[] }
  | { kind: 'invalid-target'; scope: AccessGrant['scope'] }
  | { kind: 'duplicate-target-expiry'; scope: AccessGrant['scope']; target: string | null };

function unique(values: Iterable<string>): string[] {
  return [...new Set(values)];
}

export function cloneAccessGrant(grant: AccessGrant): AccessGrant {
  return {
    scope: grant.scope,
    nodeId: grant.nodeId ?? null,
    serverId: grant.serverId ?? null,
    permissions: unique(grant.permissions ?? []),
    expiresAt: grant.expiresAt ?? null,
  };
}

export function retiredGrantPermissions(grants: readonly AccessGrant[]): string[] {
  const retired = new Set<string>(RETIRED_PERMISSION_VALUES);
  return unique(
    grants.flatMap((grant) => grant.permissions).filter((permission) => retired.has(permission)),
  );
}

export function expiringProtectedGrantPermissions(grants: readonly AccessGrant[]): string[] {
  const protectedPermissions = new Set<string>(PROTECTED_PANEL_PERMISSIONS);
  return unique(
    grants
      .filter((grant) => grant.scope === 'panel' && grant.expiresAt !== null)
      .flatMap((grant) => grant.permissions)
      .filter((permission) => protectedPermissions.has(permission)),
  );
}

/** Validate without silently expanding aliases or changing the meaning of a target. */
export function grantValidationIssues(grants: readonly AccessGrant[]): GrantValidationIssue[] {
  const issues: GrantValidationIssue[] = [];
  const retired = retiredGrantPermissions(grants);
  if (retired.length > 0) issues.push({ kind: 'retired', permissions: retired });
  const expiring = expiringProtectedGrantPermissions(grants);
  if (expiring.length > 0) issues.push({ kind: 'protected-expiry', permissions: expiring });

  for (const grant of grants) {
    if (grant.permissions.length === 0) continue;
    const invalidTarget =
      (grant.scope === 'panel' && (grant.nodeId !== null || grant.serverId !== null)) ||
      ((grant.scope === 'node' || grant.scope === 'node_servers') && grant.serverId !== null) ||
      (grant.scope === 'server' && (grant.nodeId !== null || grant.serverId === null));
    if (invalidTarget) issues.push({ kind: 'invalid-target', scope: grant.scope });
  }

  const targets = new Map<string, AccessGrant>();
  for (const grant of grants) {
    if (grant.permissions.length === 0) continue;
    const target = grant.nodeId ?? grant.serverId;
    const key = `${grant.scope}:${target ?? 'all'}`;
    const previous = targets.get(key);
    if (previous && previous.expiresAt !== grant.expiresAt) {
      issues.push({ kind: 'duplicate-target-expiry', scope: grant.scope, target });
    } else {
      targets.set(key, grant);
    }
  }
  return issues;
}

export class GrantValidationError extends Error {
  readonly issues: GrantValidationIssue[];

  constructor(issues: GrantValidationIssue[]) {
    super('RBAC grants contain values that cannot be written');
    this.name = 'GrantValidationError';
    this.issues = issues;
  }
}

/**
 * Canonical write shape shared by the dialogs and API client. Empty rows are
 * omitted; permissions are de-duplicated without alias expansion. Invalid
 * legacy/protected/target input is rejected rather than silently rewritten.
 */
export function normalizeGrantsForWrite(grants: readonly AccessGrant[]): AccessGrant[] {
  const normalized = grants
    .map(cloneAccessGrant)
    .filter((grant) => grant.permissions.length > 0)
    .map((grant) => ({
      scope: grant.scope,
      nodeId: grant.scope === 'node' || grant.scope === 'node_servers' ? grant.nodeId : null,
      serverId: grant.scope === 'server' ? grant.serverId : null,
      permissions: unique(grant.permissions),
      expiresAt: grant.expiresAt,
    }));
  // Target normalization above intentionally canonicalizes null fields. Check
  // the original shape as well so a malformed server/panel row is not hidden.
  const issues = grantValidationIssues(grants);
  if (issues.length > 0) throw new GrantValidationError(issues);
  return normalized;
}
