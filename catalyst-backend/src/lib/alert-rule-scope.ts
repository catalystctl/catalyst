/**
 * Alert rule type ⇄ target-scope compatibility matrix.
 *
 * One table answers a single question: *can an evaluator resolve the entity
 * this rule points at?* Three consumers read it, so they can no longer
 * disagree (issue #383):
 *
 *  - the wizard offers only the scopes a type supports and derives its default
 *    from the same table (`catalyst-frontend/src/lib/alertRuleScope.ts`
 *    mirrors this module; both sides are pinned by tests),
 *  - `POST /api/alert-rules` rejects an unsupported pair before it is saved
 *    instead of storing a rule that silently never fires,
 *  - `AlertService` skips (and reports) rules whose stored scope the evaluator
 *    cannot resolve, and uses the table to decide which entity to query.
 *
 * Each row mirrors what the evaluator actually does:
 *  - `resource_threshold` reads `serverMetrics` / `nodeMetrics`, so it is
 *    meaningful for one server or one node. There is no fleet aggregation, so
 *    `global` stays unsupported.
 *  - `node_offline` resolves NODES: `server` scope means the node hosting that
 *    server, `node` that exact node, `global` any node.
 *  - `server_crashed` resolves SERVERS: `server` that exact server, `node` any
 *    server on that node, `global` any server.
 *
 * A scoped (`server` / `node`) rule also needs a `targetId`; without one there
 * is no entity to resolve.
 */

export const ALERT_RULE_TYPES = ['resource_threshold', 'node_offline', 'server_crashed'] as const;
export type AlertRuleType = (typeof ALERT_RULE_TYPES)[number];

export const ALERT_RULE_TARGETS = ['server', 'node', 'global'] as const;
export type AlertRuleTarget = (typeof ALERT_RULE_TARGETS)[number];

/**
 * Supported target scopes per alert type. `resource_threshold` has no `global`
 * entry: a fleet-wide threshold needs an aggregation the evaluator does not do.
 */
export const ALERT_RULE_SCOPE_MATRIX: Readonly<Record<AlertRuleType, readonly AlertRuleTarget[]>> = {
  resource_threshold: ['server', 'node'],
  node_offline: ['server', 'node', 'global'],
  server_crashed: ['server', 'node', 'global'],
};

/**
 * Type/target pairs whose alerts can notify the server owner.
 *
 * Owner delivery resolves the alert's SERVER owner and gives up when the alert
 * names no server, so only events that identify a server qualify (issue #424):
 *  - `server_crashed` always names the crashed server, even when the rule
 *    monitors a whole node or every server,
 *  - `resource_threshold` names a server only in `server` scope; node scope
 *    reports node-level metrics,
 *  - `node_offline` names a node.
 */
export const ALERT_OWNER_NOTIFY_MATRIX: Readonly<Record<AlertRuleType, readonly AlertRuleTarget[]>> = {
  resource_threshold: ['server'],
  node_offline: [],
  server_crashed: ['server', 'node', 'global'],
};

/** Whether owner delivery can reach a server owner for this pair. */
export function supportsOwnerNotify(type: string, target: string): boolean {
  return (ALERT_OWNER_NOTIFY_MATRIX[type as AlertRuleType] ?? []).includes(
    target as AlertRuleTarget,
  );
}

export type AlertOwnerNotifyIssue = { message: string; params: Record<string, string> };

/**
 * Why `notifyOwner` cannot work for this pair, or null when it can. The API
 * rejects the action instead of storing a rule whose owner mail never sends.
 */
export function ownerNotifyIssue(type: string, target: string): AlertOwnerNotifyIssue | null {
  if (!isAlertRuleType(type) || !isAlertRuleTarget(target)) {
    // Scope validation reports unknown types/targets.
    return null;
  }
  if (supportsOwnerNotify(type, target)) return null;
  return {
    message: `Alert type "${type}" scoped to "${target}" cannot notify the server owner because its alerts do not identify a server`,
    params: { type, target },
  };
}

export type AlertScopeIssue =
  | { reason: 'invalid_type' | 'invalid_target'; message: string; params: Record<string, string> }
  | {
      reason: 'unsupported_scope';
      message: string;
      params: { type: string; target: string; scopes: string };
    }
  | { reason: 'missing_target_id'; message: string; params: { type: string; target: string } };

export function isAlertRuleType(value: unknown): value is AlertRuleType {
  return typeof value === 'string' && (ALERT_RULE_TYPES as readonly string[]).includes(value);
}

export function isAlertRuleTarget(value: unknown): value is AlertRuleTarget {
  return typeof value === 'string' && (ALERT_RULE_TARGETS as readonly string[]).includes(value);
}

/** Scopes this type may be saved with, in preference order. */
export function supportedAlertTargets(type: AlertRuleType): readonly AlertRuleTarget[] {
  return ALERT_RULE_SCOPE_MATRIX[type] ?? [];
}

/**
 * Scope a new rule of `type` starts on. `allowGlobal` is false where the form
 * can only create user-scoped rules (a server's own alert page): those always
 * use `server` scope, which every type supports.
 */
export function defaultAlertTarget(
  type: AlertRuleType,
  options: { allowGlobal?: boolean } = {},
): AlertRuleTarget {
  const supported = supportedAlertTargets(type);
  if (options.allowGlobal && supported.includes('global')) return 'global';
  if (supported.includes('server')) return 'server';
  return supported[0] ?? 'server';
}

/**
 * Why a rule's scope cannot be evaluated, or `null` when it can. The API turns
 * the reason into a 400 so an unsupported pair is never saved, and flags rules
 * already stored with one.
 */
export function alertScopeIssue(
  type: string,
  target: string,
  targetId?: string | null,
): AlertScopeIssue | null {
  if (!isAlertRuleType(type)) {
    return {
      reason: 'invalid_type',
      message: `Invalid type. Must be one of: ${ALERT_RULE_TYPES.join(', ')}`,
      params: { types: ALERT_RULE_TYPES.join(', ') },
    };
  }
  if (!isAlertRuleTarget(target)) {
    return {
      reason: 'invalid_target',
      message: `Invalid target. Must be one of: ${ALERT_RULE_TARGETS.join(', ')}`,
      params: { targets: ALERT_RULE_TARGETS.join(', ') },
    };
  }
  const supported = supportedAlertTargets(type);
  if (!supported.includes(target)) {
    return {
      reason: 'unsupported_scope',
      message: `Alert type "${type}" cannot be scoped to "${target}". Supported scopes: ${supported.join(', ')}`,
      params: { type, target, scopes: supported.join(', ') },
    };
  }
  if (target !== 'global' && !targetId) {
    return {
      reason: 'missing_target_id',
      message: `Alert type "${type}" scoped to "${target}" requires a targetId`,
      params: { type, target },
    };
  }
  return null;
}

/** Whether the evaluator can resolve the entity a rule points at. */
export function isSupportedAlertScope(
  type: string,
  target: string,
  targetId?: string | null,
): boolean {
  return alertScopeIssue(type, target, targetId) === null;
}
