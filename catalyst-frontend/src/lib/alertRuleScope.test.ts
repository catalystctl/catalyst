/**
 * Pins the frontend mirror of the alert type/scope matrix (issue #383) and the
 * owner-notify matrix (issue #424).
 *
 * The wizard derives both its defaults AND its target choices from this table,
 * while the API validates against `catalyst-backend/src/lib/alert-rule-scope.ts`.
 * If the two tables disagree, the wizard offers a pair the API rejects — the
 * exact bug this guards. `alertRuleScope.contract.test.ts` compares this module
 * against the backend one directly (issue #434).
 */
import { describe, expect, it } from 'vitest';
import {
  ALERT_OWNER_NOTIFY_MATRIX,
  ALERT_RULE_SCOPE_MATRIX,
  ALERT_RULE_TARGETS,
  ALERT_RULE_TYPES,
  defaultAlertTarget,
  isSupportedAlertScope,
  supportedAlertTargets,
  supportsOwnerNotify,
} from './alertRuleScope';

const EXPECTED_MATRIX: Record<string, string[]> = {
  resource_threshold: ['server', 'node'],
  node_offline: ['server', 'node', 'global'],
  server_crashed: ['server', 'node', 'global'],
};

const EXPECTED_OWNER_NOTIFY: Record<string, string[]> = {
  resource_threshold: ['server'],
  node_offline: [],
  server_crashed: ['server', 'node', 'global'],
};

describe('alert rule scope matrix (frontend)', () => {
  it('matches the backend table', () => {
    expect(ALERT_RULE_SCOPE_MATRIX).toEqual(EXPECTED_MATRIX);
  });

  it('lists every type and target exactly once', () => {
    expect([...ALERT_RULE_TYPES]).toEqual(Object.keys(EXPECTED_MATRIX));
    for (const targets of Object.values(ALERT_RULE_SCOPE_MATRIX)) {
      for (const target of targets) expect(ALERT_RULE_TARGETS).toContain(target);
    }
  });

  it('never defaults a rule to a scope the API rejects', () => {
    for (const type of ALERT_RULE_TYPES) {
      for (const allowGlobal of [true, false]) {
        const target = defaultAlertTarget(type, { allowGlobal });
        expect(
          supportedAlertTargets(type),
          `${type} default ${target} (allowGlobal=${allowGlobal}) must be supported`,
        ).toContain(target);
      }
    }
  });

  it('defaults an admin resource threshold to server scope, not global', () => {
    expect(defaultAlertTarget('resource_threshold', { allowGlobal: true })).toBe('server');
  });

  it('defaults admin offline/crash rules to global and server pages to server', () => {
    expect(defaultAlertTarget('node_offline', { allowGlobal: true })).toBe('global');
    expect(defaultAlertTarget('server_crashed', { allowGlobal: true })).toBe('global');
    expect(defaultAlertTarget('node_offline')).toBe('server');
    expect(defaultAlertTarget('server_crashed')).toBe('server');
  });

  it('requires a target id for every scoped pair', () => {
    for (const type of ALERT_RULE_TYPES) {
      expect(isSupportedAlertScope(type, 'server', null)).toBe(false);
      expect(isSupportedAlertScope(type, 'node', '')).toBe(false);
      expect(isSupportedAlertScope(type, 'server', 'server-1')).toBe(true);
    }
  });

  it('rejects a pair the evaluator cannot resolve', () => {
    expect(isSupportedAlertScope('resource_threshold', 'global', null)).toBe(false);
    expect(isSupportedAlertScope('custom', 'server', 'server-1')).toBe(false);
  });
});

describe('alert owner-notify matrix (frontend)', () => {
  it('matches the documented table', () => {
    expect(ALERT_OWNER_NOTIFY_MATRIX).toEqual(EXPECTED_OWNER_NOTIFY);
  });

  it('only enables owner delivery for pairs whose alerts name a server', () => {
    expect(supportsOwnerNotify('node_offline', 'node')).toBe(false);
    expect(supportsOwnerNotify('node_offline', 'server')).toBe(false);
    expect(supportsOwnerNotify('node_offline', 'global')).toBe(false);
    expect(supportsOwnerNotify('resource_threshold', 'node')).toBe(false);
    expect(supportsOwnerNotify('resource_threshold', 'server')).toBe(true);
    // A crash rule monitors a whole node but the event names its server.
    expect(supportsOwnerNotify('server_crashed', 'node')).toBe(true);
    expect(supportsOwnerNotify('server_crashed', 'global')).toBe(true);
    expect(supportsOwnerNotify('custom', 'server')).toBe(false);
  });
});