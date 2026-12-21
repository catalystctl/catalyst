/**
 * Alert rule type ⇄ scope compatibility (issues #383 and #384).
 *
 * One matrix decides what the wizard offers, what `POST /api/alert-rules`
 * accepts, and what the evaluator can resolve. This file pins the matrix and
 * the route's use of it; `alert-service-scope.test.ts` pins evaluation.
 *
 * The table below is the authority. It is duplicated verbatim in
 * `catalyst-frontend/src/lib/alertRuleScope.ts` /
 * `catalyst-frontend/src/lib/alertRuleScope.test.ts`; both sides must agree
 * with this block or a test fails.
 */
import 'dotenv/config';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import { alertRoutes } from '../routes/alerts.js';
import { apiKeyEditorPrincipal } from '../lib/api-key-rbac.js';
import {
  ALERT_OWNER_NOTIFY_MATRIX,
  ALERT_RULE_SCOPE_MATRIX,
  ALERT_RULE_TYPES,
  ALERT_RULE_TARGETS,
  alertScopeIssue,
  defaultAlertTarget,
  ownerNotifyIssue,
  supportedAlertTargets,
  supportsOwnerNotify,
} from '../lib/alert-rule-scope.js';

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

const h = vi.hoisted(() => ({
  rules: [] as any[],
  created: [] as any[],
}));

vi.mock('../db.js', () => {
  const match = (rule: any, where: any = {}) =>
    Object.entries(where).every(([key, value]) => (rule as any)[key] === value);
  const prisma = {
    alertRule: {
      create: async ({ data }: any) => {
        const rule = {
          id: `rule-${h.created.length + 1}`,
          enabled: true,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        h.created.push(rule);
        h.rules.push(rule);
        return rule;
      },
      findMany: async ({ where }: any) => h.rules.filter((rule) => match(rule, where)),
      findUnique: async ({ where }: any) => h.rules.find((rule) => match(rule, where)) ?? null,
      update: async ({ where, data }: any) => {
        const rule = h.rules.find((r) => r.id === where.id);
        Object.assign(rule, data);
        return rule;
      },
      delete: async ({ where }: any) => {
        h.rules = h.rules.filter((r) => r.id !== where.id);
        return {};
      },
    },
    server: {
      findUnique: async ({ where }: any) => ({ id: where.id, ownerId: 'admin-1', nodeId: 'node-1' }),
    },
    node: { findUnique: async ({ where }: any) => ({ id: where.id }) },
    serverAccess: { findFirst: async () => null },
  };
  return { prisma };
});

const ALL_PAIRS = ALERT_RULE_TYPES.flatMap((type) =>
  ALERT_RULE_TARGETS.map((target) => ({ type, target })),
);

function buildApp(permissions: string[] = ['admin.write']) {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: any) => {
    request.user = {
      userId: 'admin-1',
      email: 'admin@example.com',
      username: 'admin',
      permissions,
      rbacPrincipal: apiKeyEditorPrincipal({ userId: 'admin-1', permissions }),
    };
  });
  app.decorate('wsGateway', { pushToAdminSubscribers: () => {} } as any);
  app.register(alertRoutes, { prefix: '/api' });
  return app;
}

async function createRule(payload: Record<string, unknown>, permissions?: string[]) {
  const app = buildApp(permissions);
  const res = await app.inject({ method: 'POST', url: '/api/alert-rules', payload: payload as any });
  await app.close();
  return res;
}

const baseRule = { name: 'scope probe', conditions: { cpuThreshold: 90 }, actions: { webhooks: [] } };

beforeEach(() => {
  h.rules = [];
  h.created = [];
});

describe('alert rule scope matrix', () => {
  it('matches the documented type/scope table', () => {
    expect(ALERT_RULE_SCOPE_MATRIX).toEqual(EXPECTED_MATRIX);
  });

  it('offers a default scope that is itself supported, for every type', () => {
    for (const type of ALERT_RULE_TYPES) {
      for (const allowGlobal of [true, false]) {
        const target = defaultAlertTarget(type, { allowGlobal });
        expect(
          supportedAlertTargets(type),
          `${type} default ${target} (allowGlobal=${allowGlobal}) must be a supported scope`,
        ).toContain(target);
      }
    }
  });

  it('does not default a resource threshold to global (the wizard bug)', () => {
    expect(defaultAlertTarget('resource_threshold', { allowGlobal: true })).toBe('server');
    expect(defaultAlertTarget('resource_threshold')).toBe('server');
  });

  it('flags a scoped rule with no targetId as unresolvable', () => {
    for (const type of ALERT_RULE_TYPES) {
      expect(alertScopeIssue(type, 'server', null)?.reason).toBe('missing_target_id');
      expect(alertScopeIssue(type, 'node', '')?.reason).toBe('missing_target_id');
    }
  });

  it('reports an unsupported pair with the supported scopes in the params', () => {
    const issue = alertScopeIssue('resource_threshold', 'global', null);
    expect(issue?.reason).toBe('unsupported_scope');
    expect(issue?.params).toEqual({ type: 'resource_threshold', target: 'global', scopes: 'server, node' });
  });
});

describe('POST /api/alert-rules enforces the matrix', () => {
  it('accepts every supported type/scope pair', async () => {
    for (const { type, target } of ALL_PAIRS) {
      if (!EXPECTED_MATRIX[type].includes(target)) continue;
      const res = await createRule({
        ...baseRule,
        type,
        target,
        targetId: target === 'global' ? null : target === 'node' ? 'node-1' : 'server-1',
      });
      expect(res.statusCode, `${type} + ${target} must be accepted: ${res.body}`).toBe(200);
      const body = res.json();
      expect(body.rule.scopeSupported).toBe(true);
      expect(body.rule.scopeIssue).toBeNull();
    }
    expect(h.created).toHaveLength(
      Object.values(EXPECTED_MATRIX).reduce((sum, targets) => sum + targets.length, 0),
    );
  });

  it('rejects every unsupported type/scope pair with a stable code', async () => {
    for (const { type, target } of ALL_PAIRS) {
      if (EXPECTED_MATRIX[type].includes(target)) continue;
      const res = await createRule({
        ...baseRule,
        type,
        target,
        targetId: target === 'global' ? null : 'node-1',
      });
      expect(res.statusCode, `${type} + ${target} must be rejected`).toBe(400);
      const body = res.json();
      expect(body.code).toBe('ALERT_RULE_SCOPE_UNSUPPORTED');
      expect(body.error).toContain('cannot be scoped to');
    }
    expect(h.created).toHaveLength(0);
  });

  it('rejects a scoped rule without a targetId instead of storing a no-op', async () => {
    for (const type of ALERT_RULE_TYPES) {
      const res = await createRule({ ...baseRule, type, target: 'server', targetId: null });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe('ALERT_RULE_SCOPE_UNSUPPORTED');
      expect(res.json().error).toContain('requires a targetId');
    }
    expect(h.created).toHaveLength(0);
  });

  it('keeps rejecting unknown types and targets as validation errors', async () => {
    const badType = await createRule({ ...baseRule, type: 'custom', target: 'server', targetId: 'server-1' });
    expect(badType.statusCode).toBe(400);
    expect(badType.json().code).toBe('VALIDATION_ERROR');

    const badTarget = await createRule({ ...baseRule, type: 'node_offline', target: 'fleet', targetId: null });
    expect(badTarget.statusCode).toBe(400);
    expect(badTarget.json().code).toBe('VALIDATION_ERROR');
  });

  it('lets a server owner save a node_offline rule scoped to their own server', async () => {
    const res = await createRule(
      { ...baseRule, type: 'node_offline', target: 'server', targetId: 'server-1', conditions: { offlineThreshold: 5 } },
      ['alert.create'],
    );
    // The caller owns the fake server, so no admin tier is needed for a
    // server-scoped rule — and the pair is supported (node hosting the server).
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().rule.type).toBe('node_offline');
    expect(res.json().rule.scopeSupported).toBe(true);
  });
});

describe('alert rule owner-notify matrix (#424)', () => {
  it('matches the documented table and is a subset of the scope matrix', () => {
    expect(ALERT_OWNER_NOTIFY_MATRIX).toEqual(EXPECTED_OWNER_NOTIFY);
    for (const type of ALERT_RULE_TYPES) {
      for (const target of ALERT_OWNER_NOTIFY_MATRIX[type]) {
        expect(ALERT_RULE_SCOPE_MATRIX[type]).toContain(target);
      }
    }
  });

  it('only supports owner delivery where the alert names a server', () => {
    for (const target of ALERT_RULE_TARGETS) {
      expect(supportsOwnerNotify('node_offline', target), `node_offline + ${target}`).toBe(false);
    }
    expect(supportsOwnerNotify('resource_threshold', 'server')).toBe(true);
    expect(supportsOwnerNotify('resource_threshold', 'node')).toBe(false);
    // A crash rule may monitor a node yet the event names the crashed server.
    expect(supportsOwnerNotify('server_crashed', 'node')).toBe(true);
    expect(supportsOwnerNotify('server_crashed', 'global')).toBe(true);
    expect(supportsOwnerNotify('custom', 'server')).toBe(false);
  });

  it('explains an unsupported owner delivery with the pair', () => {
    expect(ownerNotifyIssue('node_offline', 'node')).toEqual({
      message: expect.stringContaining('do not identify a server'),
      params: { type: 'node_offline', target: 'node' },
    });
    expect(ownerNotifyIssue('resource_threshold', 'server')).toBeNull();
    expect(ownerNotifyIssue('server_crashed', 'global')).toBeNull();
  });

  it('rejects notifyOwner on a node-offline rule instead of storing a no-op', async () => {
    for (const target of ['server', 'node', 'global'] as const) {
      const res = await createRule({
        ...baseRule,
        type: 'node_offline',
        target,
        targetId: target === 'global' ? null : target === 'node' ? 'node-1' : 'server-1',
        actions: { notifyOwner: true },
      });
      expect(res.statusCode, `node_offline + ${target}`).toBe(400);
      expect(res.json().code).toBe('ALERT_RULE_OWNER_NOTIFY_UNSUPPORTED');
    }
    expect(h.created).toHaveLength(0);
  });

  it('rejects notifyOwner for a node-scoped resource threshold', async () => {
    const res = await createRule({
      ...baseRule,
      type: 'resource_threshold',
      target: 'node',
      targetId: 'node-1',
      actions: { notifyOwner: true },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('ALERT_RULE_OWNER_NOTIFY_UNSUPPORTED');
  });

  it('accepts notifyOwner where the alert names a server', async () => {
    const threshold = await createRule({
      ...baseRule,
      type: 'resource_threshold',
      target: 'server',
      targetId: 'server-1',
      actions: { notifyOwner: true },
    });
    expect(threshold.statusCode, threshold.body).toBe(200);

    // Node-wide crash rule: the event still names the crashed server.
    const crash = await createRule({
      ...baseRule,
      type: 'server_crashed',
      target: 'node',
      targetId: 'node-1',
      actions: { notifyOwner: true },
    });
    expect(crash.statusCode, crash.body).toBe(200);
  });

  it('rejects notifyOwner on update against the stored pair', async () => {
    h.rules = [
      {
        id: 'node-rule',
        userId: 'admin-1',
        name: 'node offline',
        type: 'node_offline',
        target: 'node',
        targetId: 'node-1',
        conditions: {},
        actions: {},
        enabled: true,
        createdAt: new Date(),
      },
    ];
    const app = buildApp();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/alert-rules/node-rule',
      payload: { actions: { notifyOwner: true } },
    });
    await app.close();
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('ALERT_RULE_OWNER_NOTIFY_UNSUPPORTED');
    expect(h.rules[0].actions).toEqual({});
  });
});

describe('stored rules carry the matrix verdict', () => {
  beforeEach(() => {
    h.rules = [
      {
        id: 'legacy-ok',
        userId: 'admin-1',
        name: 'node offline',
        type: 'node_offline',
        target: 'node',
        targetId: 'node-1',
        conditions: {},
        actions: {},
        enabled: true,
        createdAt: new Date(),
      },
      {
        id: 'legacy-bad',
        userId: 'admin-1',
        name: 'node offline per server (pre-matrix)',
        type: 'node_offline',
        target: 'server',
        targetId: null,
        conditions: {},
        actions: {},
        enabled: true,
        createdAt: new Date(),
      },
    ];
  });

  it('flags an incompatible rule in the list response', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'GET', url: '/api/alert-rules' });
    await app.close();
    expect(res.statusCode).toBe(200);
    const byId = Object.fromEntries(
      res.json().rules.map((rule: any) => [rule.id, rule]),
    );
    expect(byId['legacy-ok'].scopeSupported).toBe(true);
    expect(byId['legacy-ok'].scopeIssue).toBeNull();
    expect(byId['legacy-bad'].scopeSupported).toBe(false);
    expect(byId['legacy-bad'].scopeIssue).toContain('requires a targetId');
  });

  it('flags an incompatible rule on its detail route', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'GET', url: '/api/alert-rules/legacy-bad' });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(res.json().rule.scopeSupported).toBe(false);
    expect(res.json().rule.scopeIssue).toContain('requires a targetId');
  });
});