/**
 * Cross-package alert scope contract (issue #434).
 *
 * The wizard (`lib/alertRuleScope.ts`) and the API
 * (`catalyst-backend/src/lib/alert-rule-scope.ts`) each keep a copy of the
 * supported type/target pairs, because the wizard needs the table before any
 * request. Two independently pinned copies can drift: editing one module and
 * its local test leaves the other package green while the wizard offers a pair
 * the API rejects. This test imports the backend authority directly and
 * compares every entry, so changing one side alone fails CI.
 */
import { describe, expect, it } from 'vitest';
import {
  ALERT_OWNER_NOTIFY_MATRIX,
  ALERT_RULE_SCOPE_MATRIX,
  ALERT_RULE_TARGETS,
  ALERT_RULE_TYPES,
  supportsOwnerNotify,
} from './alertRuleScope';
import {
  ALERT_OWNER_NOTIFY_MATRIX as BACKEND_OWNER_NOTIFY_MATRIX,
  ALERT_RULE_SCOPE_MATRIX as BACKEND_SCOPE_MATRIX,
  ALERT_RULE_TARGETS as BACKEND_TARGETS,
  ALERT_RULE_TYPES as BACKEND_TYPES,
  supportsOwnerNotify as backendSupportsOwnerNotify,
} from '../../../catalyst-backend/src/lib/alert-rule-scope';

describe('alert rule matrices agree across packages', () => {
  it('declares the same types and targets', () => {
    expect([...ALERT_RULE_TYPES]).toEqual([...BACKEND_TYPES]);
    expect([...ALERT_RULE_TARGETS]).toEqual([...BACKEND_TARGETS]);
  });

  it('agrees on every type/target pair of the scope matrix', () => {
    expect(ALERT_RULE_SCOPE_MATRIX).toEqual(BACKEND_SCOPE_MATRIX);
    for (const type of ALERT_RULE_TYPES) {
      for (const target of ALERT_RULE_TARGETS) {
        expect(
          ALERT_RULE_SCOPE_MATRIX[type].includes(target),
          `${type} + ${target} differs between the wizard and the API`,
        ).toBe(BACKEND_SCOPE_MATRIX[type].includes(target));
      }
    }
  });

  it('agrees on every owner-notify pair', () => {
    expect(ALERT_OWNER_NOTIFY_MATRIX).toEqual(BACKEND_OWNER_NOTIFY_MATRIX);
    for (const type of ALERT_RULE_TYPES) {
      for (const target of ALERT_RULE_TARGETS) {
        expect(
          supportsOwnerNotify(type, target),
          `owner notify for ${type} + ${target} differs between the wizard and the API`,
        ).toBe(backendSupportsOwnerNotify(type, target));
      }
    }
  });
});
