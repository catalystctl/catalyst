/**
 * Alert evaluation: scope resolution and per-rule notification fan-out.
 *
 * Two regressions are pinned here:
 *  - #383: a rule's type and target must agree on WHICH entity the evaluator
 *    queries. A `node_offline` rule scoped to a server used to query
 *    `Node.id = <serverId>` (never matches); a `server_crashed` rule scoped to a
 *    node used to query `Server.id = <nodeId>` (never matches). Both now
 *    resolve through the compatibility matrix.
 *  - #384: the duplicate check matched entity + event type across ALL rules, so
 *    the first rule's unresolved alert suppressed every other rule with
 *    different recipients. Dedupe is per rule, so N matching rules produce N
 *    alerts and N notification sets — sequentially and concurrently — while
 *    each rule keeps its own cooldown.
 *
 * The database is an in-memory double (no dev DB needed) and email delivery is
 * a double, so the assertions are about alerts created and recipients notified.
 */
import 'dotenv/config';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AlertService } from '../services/alert-service.js';

type Row = Record<string, any>;

const db = {
  nodes: [] as Row[],
  servers: [] as Row[],
  metrics: { server: [] as Row[], node: [] as Row[] },
  rules: new Map<string, Row>(),
  alerts: [] as Row[],
  seq: 0,
};

/** Matches the scalar/date-comparison where-shapes the service actually uses. */
function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, expected]) => {
    const value = row[key];
    if (expected && typeof expected === 'object' && !(expected instanceof Date)) {
      if (value === null || value === undefined) return false;
      const actual = new Date(value).getTime();
      if ('gt' in expected) return actual > new Date(expected.gt).getTime();
      if ('lt' in expected) return actual < new Date(expected.lt).getTime();
    }
    return value === expected;
  });
}

function offlineMatches(row: Row, where: Row): boolean {
  if (where.id && row.id !== where.id) return false;
  if (where.nodeId && row.nodeId !== where.nodeId) return false;
  const branches: Row[] = where.OR ?? [where];
  return branches.some((branch) => {
    if (branch.AND) return branch.AND.every((part: Row) => matches(row, part));
    return matches(row, branch);
  });
}

const prismaFake = {
  alert: {
    findFirst: async ({ where }: any) => db.alerts.find((alert) => matches(alert, where)) ?? null,
    findMany: async ({ where = {} }: any = {}) =>
      db.alerts.filter((alert) => {
        for (const key of ['ruleId', 'type', 'resolved', 'userId']) {
          if (where[key] !== undefined && alert[key] !== where[key]) return false;
        }
        if (where.nodeId?.in && !where.nodeId.in.includes(alert.nodeId)) return false;
        if (where.serverId?.in && !where.serverId.in.includes(alert.serverId)) return false;
        return true;
      }),
    findUnique: async ({ where }: any) => db.alerts.find((alert) => alert.id === where.id) ?? null,
    create: async ({ data }: any) => {
      const alert = {
        id: `alert-${++db.seq}`,
        resolved: false,
        createdAt: new Date(),
        resolvedAt: null,
        resolvedBy: null,
        metadata: {},
        ...data,
      };
      db.alerts.push(alert);
      return alert;
    },
  },
  alertRule: {
    findUnique: async ({ where }: any) => db.rules.get(where.id) ?? null,
    findMany: async () => [...db.rules.values()],
  },
  node: {
    findMany: async ({ where }: any) => db.nodes.filter((node) => offlineMatches(node, where)),
    findUnique: async ({ where }: any) => db.nodes.find((node) => node.id === where.id) ?? null,
  },
  server: {
    findMany: async ({ where }: any) => db.servers.filter((server) => matches(server, where)),
    findUnique: async ({ where }: any) => db.servers.find((server) => server.id === where.id) ?? null,
  },
  serverMetrics: {
    findFirst: async ({ where }: any) =>
      db.metrics.server.find((metric) => metric.serverId === where.serverId) ?? null,
  },
  nodeMetrics: {
    findFirst: async ({ where }: any) =>
      db.metrics.node.find((metric) => metric.nodeId === where.nodeId) ?? null,
  },
};

function loggerFake() {
  const logger: any = {
    warns: [] as any[],
    debug: () => {},
    info: () => {},
    error: () => {},
    warn: (payload: any, message?: string) => logger.warns.push({ payload, message }),
    child: () => logger,
  };
  return logger;
}

function minutesAgo(minutes: number) {
  return new Date(Date.now() - minutes * 60 * 1000);
}

function rule(overrides: Row): Row {
  const value: Row = {
    userId: 'user-1',
    type: 'node_offline',
    target: 'node',
    targetId: 'node-1',
    conditions: { offlineThreshold: 5 },
    actions: { emails: ['default@example.com'], cooldownMinutes: 5 },
    enabled: true,
    ...overrides,
  };
  db.rules.set(value.id, value);
  return value;
}

let logger: any;
let service: AlertService;
let deliveries: Array<{ alertId: string; target: string }>;

beforeEach(() => {
  db.nodes = [];
  db.servers = [];
  db.metrics = { server: [], node: [] };
  db.rules = new Map();
  db.alerts = [];
  db.seq = 0;

  logger = loggerFake();
  service = new AlertService(prismaFake as any, logger);
  deliveries = [];
  vi.spyOn(service as any, 'dispatchEmail').mockImplementation((async (
    alertId: string,
    email: string,
  ) => {
    deliveries.push({ alertId, target: email });
  }) as any);
  vi.spyOn(service as any, 'dispatchOwnerEmail').mockImplementation(async () => {});
});

const alertRuleIds = () => db.alerts.map((alert) => alert.ruleId).sort();

describe('node_offline (#384): every matching rule notifies its own recipients', () => {
  function oneOfflineNode() {
    db.nodes = [{ id: 'node-1', name: 'node one', lastSeenAt: minutesAgo(60), createdAt: minutesAgo(120) }];
  }

  it('delivers for both rules when evaluated sequentially', async () => {
    oneOfflineNode();
    const first = rule({ id: 'rule-a', actions: { emails: ['ops-a@example.com'], cooldownMinutes: 5 } });
    const second = rule({ id: 'rule-b', actions: { emails: ['ops-b@example.com'], cooldownMinutes: 5 } });

    await service.evaluateRule(first);
    await service.evaluateRule(second);

    expect(alertRuleIds()).toEqual(['rule-a', 'rule-b']);
    expect(deliveries.map((delivery) => delivery.target).sort()).toEqual([
      'ops-a@example.com',
      'ops-b@example.com',
    ]);
    // Each delivery hangs off its own rule's alert.
    const byTarget = Object.fromEntries(
      deliveries.map((delivery) => [delivery.target, delivery.alertId]),
    );
    const alerts = Object.fromEntries(db.alerts.map((alert) => [alert.ruleId, alert.id]));
    expect(byTarget['ops-a@example.com']).toBe(alerts['rule-a']);
    expect(byTarget['ops-b@example.com']).toBe(alerts['rule-b']);
  });

  it('delivers for both rules when evaluated concurrently', async () => {
    oneOfflineNode();
    const first = rule({ id: 'rule-a', actions: { emails: ['ops-a@example.com'] } });
    const second = rule({ id: 'rule-b', actions: { emails: ['ops-b@example.com'] } });

    await Promise.all([service.evaluateRule(first), service.evaluateRule(second)]);

    expect(alertRuleIds()).toEqual(['rule-a', 'rule-b']);
    expect(deliveries.map((delivery) => delivery.target).sort()).toEqual([
      'ops-a@example.com',
      'ops-b@example.com',
    ]);
  });

  it('delivers for both rules through the production evaluation pass', async () => {
    oneOfflineNode();
    rule({ id: 'rule-a', actions: { emails: ['ops-a@example.com'] } });
    rule({ id: 'rule-b', actions: { emails: ['ops-b@example.com'] } });

    await service.evaluateAlerts();

    expect(alertRuleIds()).toEqual(['rule-a', 'rule-b']);
    expect(deliveries.map((delivery) => delivery.target).sort()).toEqual([
      'ops-a@example.com',
      'ops-b@example.com',
    ]);
  });

  it('suppresses repeats per rule once its own alert is unresolved', async () => {
    oneOfflineNode();
    const first = rule({ id: 'rule-a', actions: { emails: ['ops-a@example.com'] } });
    const second = rule({ id: 'rule-b', actions: { emails: ['ops-b@example.com'] } });

    await service.evaluateRule(first);
    await service.evaluateRule(first);
    await service.evaluateRule(second);
    await service.evaluateRule(second);

    expect(alertRuleIds()).toEqual(['rule-a', 'rule-b']);
    expect(deliveries).toHaveLength(2);
  });

  it('alerts for a global node_offline rule on every offline node', async () => {
    db.nodes = [
      { id: 'node-1', name: 'node one', lastSeenAt: minutesAgo(60), createdAt: minutesAgo(120) },
      { id: 'node-2', name: 'node two', lastSeenAt: null, createdAt: minutesAgo(30) },
      { id: 'node-3', name: 'node three', lastSeenAt: minutesAgo(1), createdAt: minutesAgo(120) },
    ];
    const globalRule = rule({ id: 'rule-global', target: 'global', targetId: null });

    await service.evaluateRule(globalRule);

    expect(db.alerts.map((alert) => alert.nodeId).sort()).toEqual(['node-1', 'node-2']);
  });
});

describe('server_crashed (#384): every matching rule notifies its own recipients', () => {
  function oneCrashedServer() {
    db.servers = [
      {
        id: 'server-1',
        name: 'survival',
        nodeId: 'node-1',
        status: 'crashed',
        crashCount: 3,
        maxCrashCount: 5,
        lastCrashAt: minutesAgo(10),
      },
    ];
  }

  it('delivers for both rules when evaluated sequentially', async () => {
    oneCrashedServer();
    const first = rule({
      id: 'rule-a',
      type: 'server_crashed',
      target: 'server',
      targetId: 'server-1',
      conditions: {},
      actions: { emails: ['ops-a@example.com'] },
    });
    const second = rule({
      id: 'rule-b',
      type: 'server_crashed',
      target: 'server',
      targetId: 'server-1',
      conditions: {},
      actions: { emails: ['ops-b@example.com'] },
    });

    await service.evaluateRule(first);
    await service.evaluateRule(second);

    expect(alertRuleIds()).toEqual(['rule-a', 'rule-b']);
    expect(deliveries.map((delivery) => delivery.target).sort()).toEqual([
      'ops-a@example.com',
      'ops-b@example.com',
    ]);
  });

  it('delivers for both rules when evaluated concurrently', async () => {
    oneCrashedServer();
    const first = rule({
      id: 'rule-a',
      type: 'server_crashed',
      target: 'server',
      targetId: 'server-1',
      conditions: {},
      actions: { emails: ['ops-a@example.com'] },
    });
    const second = rule({
      id: 'rule-b',
      type: 'server_crashed',
      target: 'server',
      targetId: 'server-1',
      conditions: {},
      actions: { emails: ['ops-b@example.com'] },
    });

    await Promise.all([service.evaluateRule(first), service.evaluateRule(second)]);

    expect(alertRuleIds()).toEqual(['rule-a', 'rule-b']);
    expect(deliveries.map((delivery) => delivery.target).sort()).toEqual([
      'ops-a@example.com',
      'ops-b@example.com',
    ]);
  });

  it('keeps each rule cooldown independent of the other rule', async () => {
    oneCrashedServer();
    const short = rule({
      id: 'rule-short',
      type: 'server_crashed',
      target: 'server',
      targetId: 'server-1',
      conditions: {},
      actions: { emails: ['ops-a@example.com'], cooldownMinutes: 1 },
    });
    const long = rule({
      id: 'rule-long',
      type: 'server_crashed',
      target: 'server',
      targetId: 'server-1',
      conditions: {},
      actions: { emails: ['ops-b@example.com'], cooldownMinutes: 60 },
    });

    await service.evaluateRule(short);
    await service.evaluateRule(long);
    // Age both alerts past the short rule's cooldown but not the long one's.
    for (const alert of db.alerts) alert.createdAt = minutesAgo(30);

    await service.evaluateRule(short);
    await service.evaluateRule(long);

    expect(db.alerts.map((alert) => alert.ruleId).sort()).toEqual([
      'rule-long',
      'rule-short',
      'rule-short',
    ]);
  });
});

describe('cooldown window is per rule and event', () => {
  it('suppresses a duplicate inside the rule cooldown and allows it after', async () => {
    db.nodes = [{ id: 'node-1', name: 'node one', lastSeenAt: minutesAgo(60), createdAt: minutesAgo(120) }];
    rule({ id: 'rule-a', actions: { cooldownMinutes: 5 } });

    const data = {
      ruleId: 'rule-a',
      nodeId: 'node-1',
      type: 'node_offline',
      severity: 'critical',
      title: 'Node node one is Offline',
      message: 'offline',
    };

    expect(await service.createAlert(data)).toBeTruthy();
    expect(await service.createAlert(data)).toBeUndefined();

    db.alerts[0].createdAt = minutesAgo(6);
    expect(await service.createAlert(data)).toBeTruthy();
    expect(db.alerts).toHaveLength(2);
  });
});

describe('scope resolution follows the matrix (#383)', () => {
  it('node_offline scoped to a server alerts on the node hosting it', async () => {
    db.nodes = [
      { id: 'node-1', name: 'node one', lastSeenAt: minutesAgo(60), createdAt: minutesAgo(120) },
      { id: 'node-2', name: 'node two', lastSeenAt: minutesAgo(60), createdAt: minutesAgo(120) },
    ];
    db.servers = [
      { id: 'server-1', name: 'survival', nodeId: 'node-1', status: 'running' },
      { id: 'server-2', name: 'creative', nodeId: 'node-2', status: 'running' },
    ];
    const scoped = rule({ id: 'rule-a', target: 'server', targetId: 'server-1' });

    await service.evaluateRule(scoped);

    expect(db.alerts.map((alert) => alert.nodeId)).toEqual(['node-1']);
  });

  it('node_offline scoped to a server whose node is online stays quiet', async () => {
    db.nodes = [{ id: 'node-1', name: 'node one', lastSeenAt: minutesAgo(1), createdAt: minutesAgo(120) }];
    db.servers = [{ id: 'server-1', name: 'survival', nodeId: 'node-1', status: 'running' }];
    const scoped = rule({ id: 'rule-a', target: 'server', targetId: 'server-1' });

    await service.evaluateRule(scoped);

    expect(db.alerts).toHaveLength(0);
  });

  it('server_crashed scoped to a node covers every server on that node', async () => {
    db.servers = [
      { id: 's-1', name: 'a', nodeId: 'node-1', status: 'crashed', crashCount: 1, maxCrashCount: 3, lastCrashAt: minutesAgo(10) },
      { id: 's-2', name: 'b', nodeId: 'node-1', status: 'crashed', crashCount: 1, maxCrashCount: 3, lastCrashAt: minutesAgo(10) },
      { id: 's-3', name: 'c', nodeId: 'node-2', status: 'crashed', crashCount: 1, maxCrashCount: 3, lastCrashAt: minutesAgo(10) },
      { id: 's-4', name: 'd', nodeId: 'node-1', status: 'running', crashCount: 0, maxCrashCount: 3, lastCrashAt: null },
    ];
    const scoped = rule({
      id: 'rule-a',
      type: 'server_crashed',
      target: 'node',
      targetId: 'node-1',
      conditions: {},
      actions: { emails: ['ops@example.com'] },
    });

    await service.evaluateRule(scoped);

    expect(db.alerts.map((alert) => alert.serverId).sort()).toEqual(['s-1', 's-2']);
  });

  it('server_crashed global covers every crashed server', async () => {
    db.servers = [
      { id: 's-1', name: 'a', nodeId: 'node-1', status: 'crashed', crashCount: 1, maxCrashCount: 3, lastCrashAt: minutesAgo(10) },
      { id: 's-3', name: 'c', nodeId: 'node-2', status: 'crashed', crashCount: 1, maxCrashCount: 3, lastCrashAt: minutesAgo(10) },
    ];
    const globalRule = rule({
      id: 'rule-g',
      type: 'server_crashed',
      target: 'global',
      targetId: null,
      conditions: {},
      actions: { emails: ['ops@example.com'] },
    });

    await service.evaluateRule(globalRule);

    expect(db.alerts.map((alert) => alert.serverId).sort()).toEqual(['s-1', 's-3']);
  });

  it('resource_threshold still evaluates against server and node metrics', async () => {
    db.metrics.server = [
      {
        serverId: 'server-1',
        cpuPercent: 95,
        memoryUsageMb: 100,
        diskUsageMb: 100,
        server: { name: 'survival', allocatedMemoryMb: 1024, allocatedDiskMb: 10240 },
      },
    ];
    db.metrics.node = [
      {
        nodeId: 'node-1',
        cpuPercent: 97,
        memoryUsageMb: 100,
        memoryTotalMb: 1024,
        diskUsageMb: 100,
        diskTotalMb: 10240,
        node: { name: 'node one' },
      },
    ];
    const serverRule = rule({
      id: 'rule-server',
      type: 'resource_threshold',
      target: 'server',
      targetId: 'server-1',
      conditions: { cpuThreshold: 90 },
      actions: { emails: ['ops@example.com'] },
    });
    const nodeRule = rule({
      id: 'rule-node',
      type: 'resource_threshold',
      target: 'node',
      targetId: 'node-1',
      conditions: { cpuThreshold: 90 },
      actions: { emails: ['ops@example.com'] },
    });

    await service.evaluateRule(serverRule);
    await service.evaluateRule(nodeRule);

    expect(db.alerts.map((alert) => alert.ruleId).sort()).toEqual(['rule-node', 'rule-server']);
    expect(db.alerts.find((alert) => alert.ruleId === 'rule-server')?.serverId).toBe('server-1');
    expect(db.alerts.find((alert) => alert.ruleId === 'rule-node')?.nodeId).toBe('node-1');
  });

  it('skips and reports a resource_threshold rule stored with global scope', async () => {
    const globalRule = rule({
      id: 'rule-legacy',
      type: 'resource_threshold',
      target: 'global',
      targetId: null,
      conditions: { cpuThreshold: 90 },
    });

    await service.evaluateRule(globalRule);
    await service.evaluateRule(globalRule);

    expect(db.alerts).toHaveLength(0);
    // Reported once — a 30s tick must not repeat the same warning forever.
    expect(logger.warns).toHaveLength(1);
    expect(logger.warns[0].payload).toMatchObject({ ruleId: 'rule-legacy', reason: 'unsupported_scope' });
  });

  it('skips and reports a scoped rule with no target id', async () => {
    const broken = rule({ id: 'rule-broken', target: 'server', targetId: null });

    await service.evaluateRule(broken);

    expect(db.alerts).toHaveLength(0);
    expect(logger.warns).toHaveLength(1);
    expect(logger.warns[0].payload).toMatchObject({ ruleId: 'rule-broken', reason: 'missing_target_id' });
  });
});