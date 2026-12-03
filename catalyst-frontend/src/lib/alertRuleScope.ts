/**
 * Alert rule type ⇄ target-scope compatibility matrix (frontend mirror).
 *
 * The backend authority is `catalyst-backend/src/lib/alert-rule-scope.ts`. It
 * is duplicated rather than fetched because the wizard needs it before any
 * request — the same reason `lib/serverLimits.ts` mirrors the server schemas.
 * `alertRuleScope.test.ts` pins this table; `alert-rule-scope.test.ts` in the
 * backend pins the other side to the same table, so the two can no longer drift
 * apart silently (issue #383: the wizard defaulted to a pair the API rejected).
 */
export const ALERT_RULE_TYPES = ['resource_threshold', 'node_offline', 'server_crashed'] as const;
export type AlertRuleType = (typeof ALERT_RULE_TYPES)[number];

export const ALERT_RULE_TARGETS = ['server', 'node', 'global'] as const;
export type AlertRuleTarget = (typeof ALERT_RULE_TARGETS)[number];

/** Supported target scopes per alert type: what an evaluator can resolve. */
export const ALERT_RULE_SCOPE_MATRIX: Readonly<Record<AlertRuleType, readonly AlertRuleTarget[]>> = {
  resource_threshold: ['server', 'node'],
  node_offline: ['server', 'node', 'global'],
  server_crashed: ['server', 'node', 'global'],
};

/**
 * Type/target pairs whose alerts can notify the server owner (mirror of
 * `ALERT_OWNER_NOTIFY_MATRIX` in the backend). Owner delivery resolves the
 * alert's server owner; only events that name a server qualify — a
 * `server_crashed` event always does, `resource_threshold` only in server
 * scope, `node_offline` never (issue #424).
 */
export const ALERT_OWNER_NOTIFY_MATRIX: Readonly<Record<AlertRuleType, readonly AlertRuleTarget[]>> = {
  resource_threshold: ['server'],
  node_offline: [],
  server_crashed: ['server', 'node', 'global'],
};

export function supportsOwnerNotify(type: string, target: string): boolean {
  return (ALERT_OWNER_NOTIFY_MATRIX[type as AlertRuleType] ?? []).includes(
    target as AlertRuleTarget,
  );
}

export function supportedAlertTargets(type: string): readonly AlertRuleTarget[] {
  return ALERT_RULE_SCOPE_MATRIX[type as AlertRuleType] ?? [];
}

/**
 * Scope a new rule of `type` starts on. `allowGlobal` is false for a page that
 * can only create rules scoped to its own server.
 */
export function defaultAlertTarget(
  type: string,
  options: { allowGlobal?: boolean } = {},
): AlertRuleTarget {
  const supported = supportedAlertTargets(type);
  if (options.allowGlobal && supported.includes('global')) return 'global';
  if (supported.includes('server')) return 'server';
  return supported[0] ?? 'server';
}

export function isSupportedAlertScope(
  type: string,
  target: string,
  targetId?: string | null,
): boolean {
  const supported = supportedAlertTargets(type);
  if (supported.length === 0) return false;
  if (!supported.includes(target as AlertRuleTarget)) return false;
  if (target !== 'global' && !targetId) return false;
  return true;
}
