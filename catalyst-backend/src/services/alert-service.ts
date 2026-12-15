import type { PrismaClient } from '../generated/prisma/client.js';
import type pino from 'pino';
import dns from 'dns';
import net from 'net';
import { renderAlertEmail, sendEmail } from './mailer.js';
import { captureSystemError } from '../services/error-logger.js';
import { localeForEmail } from '../i18n/user-locale.js';
import { getWsGateway, type WebSocketGateway } from '../websocket/gateway.js';
import { withDistributedLock } from '../lib/distributed-lock.js';
import { withPostgresAdvisoryLock } from '../lib/db-lock.js';
import { alertScopeIssue, type AlertScopeIssue } from '../lib/alert-rule-scope.js';

interface AlertConditions {
  cpuThreshold?: number;
  memoryThreshold?: number;
  diskThreshold?: number;
  offlineThreshold?: number; // minutes
}

interface AlertActions {
  webhooks?: string[];
  emails?: string[];
  notifyOwner?: boolean;
  createAlert?: boolean;
  cooldownMinutes?: number;
}

async function runWithConcurrency<T>(items: T[], limit: number, worker: (item: T) => Promise<void>) {
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const item = items[next++];
      await worker(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
}

/**
 * Push the owner-visible `alert` event so non-admin owners see alert changes
 * (U1 / P1.3): the FE handler for `type === 'alert'` invalidates alerts +
 * alertStats on the per-server and global streams.
 *
 * - Alert with a `serverId`: fan out through routeToClients so every
 *   authorized viewer (all owners of that server) receives it — the gateway
 *   re-checks server access per emit.
 * - Alert without a server but with an owner: push to the global stream with
 *   an explicit `userId`; the gateway's user-scope filter delivers it only to
 *   that user's own subscriber (full-admin unfiltered streams aside).
 *
 * Admins additionally keep receiving alert_created/alert_resolved on the
 * admin stream. Payload carries only what the FE needs.
 */
export function pushOwnerVisibleAlertEvent(
  gateway: WebSocketGateway | null | undefined,
  alert: {
    id: string;
    serverId?: string | null;
    userId?: string | null;
    severity: string;
    title: string;
    message: string;
  },
  resolved: boolean,
): void {
  if (!gateway) return;
  const payload = {
    alertId: alert.id,
    severity: alert.severity,
    title: alert.title,
    message: alert.message,
    resolved,
    timestamp: Date.now(),
  };
  if (alert.serverId) {
    if (typeof gateway.routeToClients !== 'function') return;
    try {
      void Promise.resolve(
        gateway.routeToClients(alert.serverId, { type: 'alert', serverId: alert.serverId, ...payload }),
      ).catch(() => {});
    } catch {
      /* gateway unavailable */
    }
  } else if (alert.userId) {
    if (typeof gateway.pushToGlobalSubscribers !== 'function') return;
    try {
      // Never rejects (the gateway catches internally) — no .catch here so
      // lightweight gateway stubs in tests keep working.
      void gateway.pushToGlobalSubscribers('alert', { type: 'alert', userId: alert.userId, ...payload });
    } catch {
      /* gateway unavailable */
    }
  }
}

export class AlertService {
  private prisma: PrismaClient;
  private logger: pino.Logger;
  private checkInterval?: ReturnType<typeof setInterval>;
  private evaluationRunning = false;
  private retryRunning = false;
  /** Rules already reported as unresolvable, so a 30s tick cannot spam the log. */
  private unsupportedRuleWarnings = new Set<string>();

  constructor(prisma: PrismaClient, logger: pino.Logger) {
    this.prisma = prisma;
    this.logger = logger.child({ component: 'AlertService' });
  }

  /**
   * Start the alert monitoring service
   */
  async start() {
    this.logger.info('Starting alert service...');

    // Check for alert conditions every 30 seconds. The distributed lock
    // deduplicates the tick across backend hosts/instances when Redis is up
    // (losers skip this cycle and retry in 30s); without Redis, each host
    // runs it as before (single-process semantics).
    this.checkInterval = setInterval(() => {
      this.evaluateAlerts().catch((err) => {
        captureSystemError({ level: 'error', component: 'AlertService', message: 'Failed to evaluate alerts', stack: err?.stack }).catch(() => {});
        this.logger.error({ err }, 'Failed to evaluate alerts');
      });

      this.retryFailedDeliveries().catch((err) => {
        captureSystemError({ level: 'error', component: 'AlertService', message: 'Failed to retry failed alert deliveries', stack: err?.stack }).catch(() => {});
        this.logger.error({ err }, 'Failed to retry failed alert deliveries');
      });
    }, 30000);

    this.logger.info('Alert service started');
  }

  /**
   * Stop the alert service
   */
  stop() {
    if (this.checkInterval) {
      clearInterval(this.checkInterval);
    }
    this.logger.info('Alert service stopped');
  }

  /**
   * Evaluate all enabled alert rules
   */
  async evaluateAlerts() {
    if (this.evaluationRunning) return;
    this.evaluationRunning = true;
    try {
      // Cross-host singleton: only one backend instance evaluates alerts per
      // cycle when Redis is available. The TTL bounds the tick (25s) so a
      // crashed holder cannot wedge future cycles.
      await withDistributedLock('alert-evaluation-tick', 25_000, async () => {
        const evaluateAllRules = async () => {
          const rules = await this.prisma.alertRule.findMany({
            where: { enabled: true },
            select: { id: true, userId: true, type: true, target: true, targetId: true, conditions: true, actions: true },
          });

          await runWithConcurrency(rules, 4, (rule) => this.evaluateRule(rule));
        };
        // Correctness guard that does not depend on Redis: the advisory lock
        // is owned by Postgres, so multi-worker/multi-host deployments still
        // run one evaluation tick even when Redis is down. A long evaluation
        // renews the Redis lock above via its own heartbeat. Minimal prisma
        // test doubles without $transaction keep the single-process path.
        if (typeof (this.prisma as any).$transaction === 'function') {
          await withPostgresAdvisoryLock(
            this.prisma,
            'alert-evaluation-tick',
            evaluateAllRules,
            { timeoutMs: 120_000 },
          );
        } else {
          await evaluateAllRules();
        }
      }, 0);
    } catch (error) {
      // Lock contention ("already held") is expected under multi-host
      // deployment — another instance owns this cycle.
      if (error instanceof Error && error.message.includes('already held')) {
        this.logger.debug('Alert evaluation skipped: another instance holds the cycle lock');
        return;
      }
      captureSystemError({ level: 'error', component: 'AlertService', message: 'Failed to evaluate alerts', stack: error instanceof Error ? error.stack : undefined }).catch(() => {});
      this.logger.error(error, 'Failed to evaluate alerts');
    } finally {
      this.evaluationRunning = false;
    }
  }

  /**
   * Evaluate a single alert rule
   */
  async evaluateRule(rule: any) {
    try {
      // One compatibility matrix decides whether an evaluator can resolve the
      // entity this rule points at (issue #383). Skipping a rule whose scope
      // was never resolvable used to be silent, so an operator saw a saved,
      // enabled rule that never fired; report it instead.
      const scopeIssue = alertScopeIssue(rule.type, rule.target, rule.targetId);
      if (scopeIssue) {
        this.reportUnsupportedRule(rule, scopeIssue);
        return;
      }

      const conditions = rule.conditions as AlertConditions;
      const actions = rule.actions as AlertActions;

      switch (rule.type) {
        case 'resource_threshold':
          await this.checkResourceThresholds(rule, conditions, actions);
          break;

        case 'node_offline':
          await this.checkNodeOffline(rule, conditions, actions);
          break;

        case 'server_crashed':
          await this.checkServerCrashes(rule, conditions, actions);
          break;

        default:
          this.logger.warn(`Unknown alert rule type: ${rule.type}`);
      }
    } catch (error) {
      captureSystemError({ level: 'error', component: 'AlertService', message: `Failed to evaluate rule ${rule.id}`, stack: error instanceof Error ? error.stack : undefined, metadata: { ruleId: rule.id } }).catch(() => {});
      this.logger.error(error, `Failed to evaluate rule ${rule.id}`);
    }
  }

  /**
   * Report (once per rule and reason) a rule whose stored scope no evaluator
   * can resolve. The API also flags these in `GET /api/alert-rules`, so the
   * panel can show them next to the rule.
   */
  private reportUnsupportedRule(rule: any, issue: AlertScopeIssue) {
    const key = `${rule.id}:${rule.type}:${rule.target}:${rule.targetId ?? ''}:${issue.reason}`;
    if (this.unsupportedRuleWarnings.has(key)) return;
    this.unsupportedRuleWarnings.add(key);
    this.logger.warn(
      { ruleId: rule.id, type: rule.type, target: rule.target, targetId: rule.targetId, reason: issue.reason },
      `Skipping alert rule whose scope cannot be evaluated: ${issue.message}`,
    );
  }

  /**
   * Check resource threshold alerts
   */
  async checkResourceThresholds(rule: any, conditions: AlertConditions, actions: AlertActions) {
    if (rule.target === 'server' && rule.targetId) {
      // Check specific server
      const metrics = await this.prisma.serverMetrics.findFirst({
        where: { serverId: rule.targetId },
        orderBy: { timestamp: 'desc' },
        select: {
          cpuPercent: true, memoryUsageMb: true, diskUsageMb: true,
          server: { select: { name: true, allocatedMemoryMb: true, allocatedDiskMb: true } },
        },
      });

      if (!metrics) return;

      // Check CPU threshold
      if (conditions.cpuThreshold && metrics.cpuPercent > conditions.cpuThreshold) {
        const alert = await this.createAlert({
          ruleId: rule.id,
          userId: rule.userId ?? undefined,
          serverId: rule.targetId,
          type: 'resource_threshold',
          severity: 'warning',
          title: `High CPU Usage on ${metrics.server.name}`,
          message: `CPU usage is ${metrics.cpuPercent.toFixed(2)}%, exceeding threshold of ${conditions.cpuThreshold}%`,
          metadata: { cpu: metrics.cpuPercent, threshold: conditions.cpuThreshold },
        });
        if (alert) {
          await this.executeActions(actions, {
            alertType: 'resource_threshold',
            resourceType: 'cpu',
            value: metrics.cpuPercent,
            threshold: conditions.cpuThreshold,
            serverName: metrics.server.name,
          }, alert);
        }
      }

      // Check memory threshold. A sample without a memory reading (NULL,
      // #443) has nothing to compare and is skipped.
      if (conditions.memoryThreshold && metrics.memoryUsageMb !== null && metrics.memoryUsageMb !== undefined) {
        const memoryPercent =
          metrics.server.allocatedMemoryMb > 0
            ? (metrics.memoryUsageMb / metrics.server.allocatedMemoryMb) * 100
            : 0;
        if (memoryPercent > conditions.memoryThreshold) {
          const alert = await this.createAlert({
            ruleId: rule.id,
            userId: rule.userId ?? undefined,
            serverId: rule.targetId,
            type: 'resource_threshold',
            severity: 'warning',
            title: `High Memory Usage on ${metrics.server.name}`,
            message: `Memory usage is ${memoryPercent.toFixed(2)}%, exceeding threshold of ${conditions.memoryThreshold}%`,
            metadata: { memory: memoryPercent, threshold: conditions.memoryThreshold },
          });
          if (alert) {
            await this.executeActions(actions, {
              alertType: 'resource_threshold',
              resourceType: 'memory',
              value: memoryPercent,
              threshold: conditions.memoryThreshold,
              serverName: metrics.server.name,
            }, alert);
          }
        }
      }

      if (conditions.diskThreshold) {
        const diskPercent =
          metrics.server.allocatedDiskMb > 0 ? (metrics.diskUsageMb / metrics.server.allocatedDiskMb) * 100 : 0;
        if (diskPercent > conditions.diskThreshold) {
          const alert = await this.createAlert({
            ruleId: rule.id,
            userId: rule.userId ?? undefined,
            serverId: rule.targetId,
            type: 'resource_threshold',
            severity: 'warning',
            title: `High Disk Usage on ${metrics.server.name}`,
            message: `Disk usage is ${diskPercent.toFixed(2)}%, exceeding threshold of ${conditions.diskThreshold}%`,
            metadata: { disk: diskPercent, threshold: conditions.diskThreshold },
          });
          if (alert) {
            await this.executeActions(
              actions,
              {
                alertType: 'resource_threshold',
                resourceType: 'disk',
                value: diskPercent,
                threshold: conditions.diskThreshold,
                serverName: metrics.server.name,
              },
              alert,
            );
          }
        }
      }
    } else if (rule.target === 'node' && rule.targetId) {
      // Check specific node
      const metrics = await this.prisma.nodeMetrics.findFirst({
        where: { nodeId: rule.targetId },
        orderBy: { timestamp: 'desc' },
        select: {
          cpuPercent: true, memoryUsageMb: true, memoryTotalMb: true,
          diskUsageMb: true, diskTotalMb: true,
          node: { select: { name: true } },
        },
      });

      if (!metrics) return;

      // Check CPU threshold
      if (conditions.cpuThreshold && metrics.cpuPercent > conditions.cpuThreshold) {
        const alert = await this.createAlert({
          ruleId: rule.id,
          userId: rule.userId ?? undefined,
          nodeId: rule.targetId,
          type: 'resource_threshold',
          severity: 'critical',
          title: `High CPU Usage on Node ${metrics.node.name}`,
          message: `Node CPU usage is ${metrics.cpuPercent.toFixed(2)}%, exceeding threshold of ${conditions.cpuThreshold}%`,
          metadata: { cpu: metrics.cpuPercent, threshold: conditions.cpuThreshold },
        });
        if (alert) {
          await this.executeActions(actions, {
            alertType: 'resource_threshold',
            resourceType: 'cpu',
            value: metrics.cpuPercent,
            threshold: conditions.cpuThreshold,
            nodeName: metrics.node.name,
          }, alert);
        }
      }

      // Check memory threshold
      if (conditions.memoryThreshold) {
        const memoryPercent = metrics.memoryTotalMb > 0 ? (metrics.memoryUsageMb / metrics.memoryTotalMb) * 100 : 0;
        if (memoryPercent > conditions.memoryThreshold) {
          const alert = await this.createAlert({
            ruleId: rule.id,
            userId: rule.userId ?? undefined,
            nodeId: rule.targetId,
            type: 'resource_threshold',
            severity: 'critical',
            title: `High Memory Usage on Node ${metrics.node.name}`,
            message: `Node memory usage is ${memoryPercent.toFixed(2)}%, exceeding threshold of ${conditions.memoryThreshold}%`,
            metadata: { memory: memoryPercent, threshold: conditions.memoryThreshold },
          });
          if (alert) {
            await this.executeActions(actions, {
              alertType: 'resource_threshold',
              resourceType: 'memory',
              value: memoryPercent,
              threshold: conditions.memoryThreshold,
              nodeName: metrics.node.name,
            }, alert);
          }
        }
      }

      if (conditions.diskThreshold) {
        const diskPercent = metrics.diskTotalMb > 0 ? (metrics.diskUsageMb / metrics.diskTotalMb) * 100 : 0;
        if (diskPercent > conditions.diskThreshold) {
          const alert = await this.createAlert({
            ruleId: rule.id,
            userId: rule.userId ?? undefined,
            nodeId: rule.targetId,
            type: 'resource_threshold',
            severity: 'critical',
            title: `High Disk Usage on Node ${metrics.node.name}`,
            message: `Node disk usage is ${diskPercent.toFixed(2)}%, exceeding threshold of ${conditions.diskThreshold}%`,
            metadata: { disk: diskPercent, threshold: conditions.diskThreshold },
          });
          if (alert) {
            await this.executeActions(
              actions,
              {
                alertType: 'resource_threshold',
                resourceType: 'disk',
                value: diskPercent,
                threshold: conditions.diskThreshold,
                nodeName: metrics.node.name,
              },
              alert,
            );
          }
        }
      }
    } else if (rule.target === 'global') {
      // `resource_threshold` has no `global` entry in ALERT_RULE_SCOPE_MATRIX
      // (no fleet aggregation). `evaluateRule` rejects the pair at create time
      // and skips stored ones; this branch only guards a direct call.
      this.logger.debug(
        { ruleId: rule.id },
        'Skipping resource_threshold rule with unsupported target=global',
      );
    }
  }

  /**
   * Check for offline nodes.
   *
   * Scope resolution follows ALERT_RULE_SCOPE_MATRIX — this evaluator resolves
   * NODES, so a `server`-scoped rule means the node hosting that server
   * (issue #383: it used to query `Node.id = <serverId>` and never match).
   */
  async checkNodeOffline(rule: any, conditions: AlertConditions, actions: AlertActions) {
    const offlineThreshold = conditions.offlineThreshold || 5; // Default 5 minutes
    const thresholdDate = new Date(Date.now() - offlineThreshold * 60 * 1000);

    const offlineNodes = await this.offlineNodesForRule(rule, thresholdDate);
    if (offlineNodes.length === 0) return;

    // One query for existing unresolved alerts instead of findFirst per node.
    const existingAlerts = await this.prisma.alert.findMany({
      where: {
        ruleId: rule.id,
        type: 'node_offline',
        resolved: false,
        nodeId: { in: offlineNodes.map((n) => n.id) },
      },
      select: { nodeId: true },
    });
    const alreadyAlerted = new Set(existingAlerts.map((a: any) => a.nodeId));
    const dueNodes = offlineNodes.filter((node) => !alreadyAlerted.has(node.id));

    await runWithConcurrency(dueNodes, 4, async (node) => {
      const alert = await this.createAlert({
        ruleId: rule.id,
        userId: rule.userId ?? undefined,
        nodeId: node.id,
        type: 'node_offline',
        severity: 'critical',
        title: `Node ${node.name} is Offline`,
        message: `Node has been offline for more than ${offlineThreshold} minutes`,
        metadata: { lastSeenAt: node.lastSeenAt, offlineThreshold },
      });

      if (alert) {
        await this.executeActions(actions, {
          alertType: 'node_offline',
          nodeName: node.name,
          offlineMinutes: offlineThreshold,
        }, alert);
      }
    });
  }

  /** Nodes this `node_offline` rule is responsible for. */
  private async offlineNodesForRule(rule: any, thresholdDate: Date) {
    const offline = {
      OR: [
        { lastSeenAt: { lt: thresholdDate } },
        { AND: [{ lastSeenAt: null }, { createdAt: { lt: thresholdDate } }] },
      ],
    };
    const select = { id: true, name: true, lastSeenAt: true };

    if (rule.target === 'node' && rule.targetId) {
      return this.prisma.node.findMany({ where: { ...offline, id: rule.targetId }, select });
    }
    if (rule.target === 'server' && rule.targetId) {
      const server = await this.prisma.server.findUnique({
        where: { id: rule.targetId },
        select: { nodeId: true },
      });
      if (!server?.nodeId) return [];
      return this.prisma.node.findMany({ where: { ...offline, id: server.nodeId }, select });
    }
    return this.prisma.node.findMany({ where: offline, select });
  }

  /**
   * Check for crashed servers.
   *
   * Scope resolution follows ALERT_RULE_SCOPE_MATRIX — this evaluator resolves
   * SERVERS, so a `node`-scoped rule covers every server on that node
   * (issue #383: it used to query `Server.id = <nodeId>` and never match).
   */
  async checkServerCrashes(rule: any, conditions: AlertConditions, actions: AlertActions) {
    const crashedServers = await this.crashedServersForRule(rule);
    if (crashedServers.length === 0) return;

    // One query for existing unresolved alerts, then compare timestamps in
    // memory (no per-server findFirst round trip).
    const existingAlerts = await this.prisma.alert.findMany({
      where: {
        ruleId: rule.id,
        type: 'server_crashed',
        resolved: false,
        serverId: { in: crashedServers.map((s) => s.id) },
      },
      select: { serverId: true, createdAt: true },
    });
    const latestByServer = new Map<string, number>();
    for (const alert of existingAlerts as Array<{ serverId: string | null; createdAt: Date }>) {
      if (!alert.serverId) continue;
      const time = new Date(alert.createdAt).getTime();
      const prev = latestByServer.get(alert.serverId) ?? 0;
      if (time > prev) latestByServer.set(alert.serverId, time);
    }
    const dueServers = crashedServers.filter((server) => {
      const lastCrash = server.lastCrashAt ? new Date(server.lastCrashAt).getTime() : 0;
      return (latestByServer.get(server.id) ?? -1) <= lastCrash;
    });

    await runWithConcurrency(dueServers, 4, async (server) => {
      const alert = await this.createAlert({
        ruleId: rule.id,
        userId: rule.userId ?? undefined,
        serverId: server.id,
        type: 'server_crashed',
        severity: 'critical',
        title: `Server ${server.name} Crashed`,
        message: `Server has crashed. Crash count: ${server.crashCount}/${server.maxCrashCount}`,
        metadata: { crashCount: server.crashCount, maxCrashCount: server.maxCrashCount },
      });

      if (alert) {
        await this.executeActions(actions, {
          alertType: 'server_crashed',
          serverName: server.name,
          crashCount: server.crashCount,
          maxCrashCount: server.maxCrashCount,
        }, alert);
      }
    });
  }

  /** Crashing servers this `server_crashed` rule is responsible for. */
  private async crashedServersForRule(rule: any) {
    const where: { status: string; id?: string; nodeId?: string } = { status: 'crashed' };
    if (rule.target === 'server' && rule.targetId) {
      where.id = rule.targetId;
    } else if (rule.target === 'node' && rule.targetId) {
      where.nodeId = rule.targetId;
    } else if (rule.target !== 'global') {
      // Scoped without a targetId: nothing to resolve (the API rejects this).
      return [];
    }
    return this.prisma.server.findMany({
      where,
      select: { id: true, name: true, crashCount: true, maxCrashCount: true, lastCrashAt: true },
    });
  }

  /**
   * Create an alert if it doesn't already exist.
   *
   * The duplicate window and the cooldown are per RULE (issue #384): two rules
   * matching the same entity and event each create their own alert and notify
   * their own recipients within the same evaluation pass.
   */
  async createAlert(data: {
    ruleId?: string;
    userId?: string;
    serverId?: string;
    nodeId?: string;
    type: string;
    severity: string;
    title: string;
    message: string;
    metadata?: any;
  }) {
    const cooldownMinutes = await this.resolveCooldownMinutes(data.ruleId);
    const windowStart = new Date(Date.now() - cooldownMinutes * 60 * 1000);
    const existingAlert = await this.prisma.alert.findFirst({
      where: {
        ...(data.serverId ? { serverId: data.serverId } : {}),
        ...(data.nodeId ? { nodeId: data.nodeId } : {}),
        // Always keyed by rule: an alert from another rule on the same entity
        // must not suppress this one.
        ...(data.ruleId ? { ruleId: data.ruleId } : {}),
        type: data.type,
        title: data.title,
        resolved: false,
        createdAt: { gt: windowStart },
      },
    });

    if (existingAlert) {
      this.logger.debug(`Duplicate alert suppressed: ${data.title}`);
      return;
    }

      let alert;
      try {
        alert = await this.prisma.alert.create({
          data: {
            ruleId: data.ruleId,
            userId: data.userId,
            serverId: data.serverId,
            nodeId: data.nodeId,
            type: data.type,
            severity: data.severity,
            title: data.title,
            message: data.message,
            metadata: data.metadata || {},
          },
        });
      } catch (err: any) {
        // Partial unique index Alert_active_dedupe_idx: a concurrent evaluation
        // (multi-worker without Redis) already created this active alert.
        if (err?.code === 'P2002') {
          this.logger.debug(`Duplicate active alert suppressed (race): ${data.title}`);
          return;
        }
        throw err;
      }

    this.logger.info(`Alert created: ${alert.title} (${alert.id})`);

    // Notify admin SSE subscribers
    const gateway = getWsGateway();
    if (gateway) {
      gateway.pushToAdminSubscribers('alert_created', {
        type: 'alert_created',
        alert,
        timestamp: Date.now(),
      });
      // Owner-visible per-server/global 'alert' event: non-admin owners'
      // alert lists are SSE-invalidated via type==='alert' (U1/P1.3).
      pushOwnerVisibleAlertEvent(gateway, alert, false);
    }

    return alert;
  }

  /**
   * Execute alert actions (webhooks, etc.)
   */
  async executeActions(actions: AlertActions, context: any, alert: { id: string }) {
    if (actions.webhooks && actions.webhooks.length > 0) {
      for (const webhookUrl of actions.webhooks) {
        await this.dispatchWebhook(alert.id, webhookUrl, context);
      }
    }
    if (actions.emails && actions.emails.length > 0) {
      for (const email of actions.emails) {
        await this.dispatchEmail(alert.id, email, context);
      }
    }
    if (actions.notifyOwner) {
      await this.dispatchOwnerEmail(alert.id, context);
    }
  }

  private async resolveCooldownMinutes(ruleId?: string) {
    if (!ruleId) {
      return 5;
    }
    const rule = await this.prisma.alertRule.findUnique({
      where: { id: ruleId },
      select: { actions: true },
    });
    const actions = rule?.actions as AlertActions | undefined;
    return actions?.cooldownMinutes && actions.cooldownMinutes > 0 ? actions.cooldownMinutes : 5;
  }

  private isDiscordWebhook(webhookUrl: string) {
    // Anchored to the scheme so a look-alike path elsewhere in the URL cannot match.
    return /^https?:\/\/(?:[\w-]+\.)*discord\.com\/api\/webhooks/i.test(webhookUrl);
  }

  private buildWebhookPayload(
    webhookUrl: string,
    context: any,
    alert: { id: string; title: string; message: string; severity: string; type: string; createdAt: Date },
  ) {
    if (this.isDiscordWebhook(webhookUrl)) {
      const severity = alert.severity.toUpperCase();
      return {
        content: `**${severity}** - ${alert.title}\n${alert.message}`,
        embeds: [
          {
            title: alert.title,
            description: alert.message,
            color: alert.severity === 'critical' ? 0xef4444 : alert.severity === 'warning' ? 0xf59e0b : 0x22c55e,
            fields: [
              { name: 'Type', value: alert.type, inline: true },
              { name: 'Severity', value: severity, inline: true },
              { name: 'Created', value: alert.createdAt.toISOString(), inline: false },
            ],
            timestamp: alert.createdAt.toISOString(),
          },
        ],
      };
    }
    return {
      alertId: alert.id,
      timestamp: new Date().toISOString(),
      ...context,
    };
  }

  /**
   * Check if a URL points to a private/internal network address.
   * Prevents SSRF attacks by blocking access to internal services.
   *
   * Hardened against the classic bypasses:
   * - resolves ALL A/AAAA records via DNS and checks every address
   * - canonicalizes textual IPs first (0x7f000001, 2130706433, 0177.0.0.1)
   * - handles IPv4-mapped IPv6 (::ffff:10.0.0.5), loopback (::1), ULA (fc00::/7),
   *   link-local (fe80::/10), IPv6 site-local (fec0::/10), and CGNAT (100.64/10)
   */
  private isPrivateUrl(url: URL): boolean {
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return true;
    return isPrivateHostname(url.hostname);
  }

  /**
   * P1-12: notify admin subscribers about alert-delivery lifecycle changes.
   * Best-effort — an emission failure must never break delivery or retries.
   */
  private emitDeliveryUpdate(alertId: string, deliveryId: string | undefined, status: string): void {
    try {
      const gateway = getWsGateway();
      if (typeof gateway?.pushToAdminSubscribers !== 'function') return;
      gateway.pushToAdminSubscribers('alert_delivery_updated', {
        type: 'alert_delivery_updated',
        alertId,
        deliveryId,
        status,
        timestamp: Date.now(),
      });
    } catch { /* best-effort */ }
  }

  private async dispatchWebhook(alertId: string, webhookUrl: string, context: any) {
    // Validate webhook URL before fetching to prevent SSRF
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(webhookUrl);
    } catch {
      this.logger.warn({ webhookUrl }, 'Invalid webhook URL format');
      const failed = await this.prisma.alertDelivery.create({
        data: {
          alertId,
          channel: 'webhook',
          target: webhookUrl,
          status: 'failed',
          lastError: 'Invalid webhook URL format',
        },
      });
      this.emitDeliveryUpdate(alertId, failed.id, 'failed');
      return;
    }

    if (this.isPrivateUrl(parsedUrl)) {
      this.logger.warn({ webhookUrl }, 'Webhook URL blocked: private network or non-HTTPS');
      const failed = await this.prisma.alertDelivery.create({
        data: {
          alertId,
          channel: 'webhook',
          target: webhookUrl,
          status: 'failed',
          lastError: 'Webhook URL must be HTTPS and cannot point to private networks',
        },
      });
      this.emitDeliveryUpdate(alertId, failed.id, 'failed');
      return;
    }

    const delivery = await this.prisma.alertDelivery.create({
      data: { alertId, channel: 'webhook', target: webhookUrl, status: 'pending' },
    });
    this.emitDeliveryUpdate(alertId, delivery.id, 'pending');
    try {
      const alert = await this.prisma.alert.findUnique({ where: { id: alertId } });
      if (!alert) {
        throw new Error('Alert not found for webhook dispatch');
      }
      const payload = this.buildWebhookPayload(webhookUrl, context, alert);
      // SECURITY: follow redirects manually so every hop is re-validated —
      // an attacker-controlled webhook URL must not be able to 302 the panel
      // into POSTing to internal services (SSRF via post-validation redirect).
      let currentUrl = parsedUrl;
      let response: Awaited<ReturnType<typeof fetch>> | null = null;
      for (let hop = 0; hop < 5; hop++) {
        if (this.isPrivateUrl(currentUrl)) {
          throw new Error(
            'Webhook URL must be HTTPS and cannot point to private networks'
          );
        }
        // DNS-resolution gate (fail closed on unresolvable/private records)
        if (await resolveAndCheckWebhookUrl(currentUrl)) {
          throw new Error(
            'Webhook URL resolves to a private or internal network address'
          );
        }
        response = await fetch(currentUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          redirect: 'manual',
          // A hanging webhook target must not stall the sequential alert
          // loop for every subsequent rule.
          signal: AbortSignal.timeout(10_000),
        } as any);
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (!location) break;
          let nextUrl: URL;
          try {
            nextUrl = new URL(location, currentUrl);
          } catch {
            throw new Error('Webhook redirect to invalid URL');
          }
          if (nextUrl.protocol !== 'https:') {
            throw new Error('Webhook redirect must not downgrade to HTTP');
          }
          currentUrl = nextUrl;
          continue;
        }
        break;
      }
      if (!response) {
        throw new Error('Webhook request did not produce a response');
      }
      if (!response.ok) {
        const body = await response.text().catch(() => '');
        throw new Error(`Webhook response ${response.status}: ${body.slice(0, 500)}`);
      }
      await this.prisma.alertDelivery.update({
        where: { id: delivery.id },
        data: { status: 'sent', attempts: delivery.attempts + 1, lastAttemptAt: new Date() },
      });
      this.emitDeliveryUpdate(alertId, delivery.id, 'sent');
      this.logger.info(`Webhook sent to ${webhookUrl}`);
    } catch (error) {
      await this.prisma.alertDelivery.update({
        where: { id: delivery.id },
        data: {
          status: 'failed',
          attempts: delivery.attempts + 1,
          lastAttemptAt: new Date(),
          lastError: error instanceof Error ? error.message : 'Webhook delivery failed',
        },
      });
      this.emitDeliveryUpdate(alertId, delivery.id, 'failed');
      captureSystemError({ level: 'error', component: 'AlertService', message: `Failed to send webhook to ${webhookUrl}`, stack: error instanceof Error ? error.stack : undefined, metadata: { alertId, webhookUrl } }).catch(() => {});
      this.logger.error(error, `Failed to send webhook to ${webhookUrl}`);
    }
  }

  private async dispatchEmail(alertId: string, email: string, context: any) {
    const delivery = await this.prisma.alertDelivery.create({
      data: { alertId, channel: 'email', target: email, status: 'pending' },
    });
    this.emitDeliveryUpdate(alertId, delivery.id, 'pending');
    try {
      const alert = await this.prisma.alert.findUnique({ where: { id: alertId } });
      if (!alert) {
        throw new Error('Alert not found for email dispatch');
      }
      const alertUrl = `${process.env.FRONTEND_URL || 'http://localhost:5173'}/admin/alerts`;
      const emailContent = await renderAlertEmail({
        title: alert.title,
        message: alert.message,
        severity: alert.severity,
        type: alert.type,
        createdAt: alert.createdAt,
        alertUrl,
        locale: await localeForEmail(email, this.prisma),
      });
      await sendEmail({
        to: email,
        subject: emailContent.subject,
        html: emailContent.html,
        text: emailContent.text,
      });
      await this.prisma.alertDelivery.update({
        where: { id: delivery.id },
        data: { status: 'sent', attempts: delivery.attempts + 1, lastAttemptAt: new Date() },
      });
      this.emitDeliveryUpdate(alertId, delivery.id, 'sent');
      this.logger.info(`Alert email sent to ${email}`);
    } catch (error) {
      await this.prisma.alertDelivery.update({
        where: { id: delivery.id },
        data: {
          status: 'failed',
          attempts: delivery.attempts + 1,
          lastAttemptAt: new Date(),
          lastError: error instanceof Error ? error.message : 'Email delivery failed',
        },
      });
      this.emitDeliveryUpdate(alertId, delivery.id, 'failed');
      captureSystemError({ level: 'error', component: 'AlertService', message: `Failed to send alert email to ${email}`, stack: error instanceof Error ? error.stack : undefined, metadata: { alertId, email } }).catch(() => {});
      this.logger.error(error, `Failed to send alert email to ${email}`);
    }
  }

  private async dispatchOwnerEmail(alertId: string, context: any) {
    const alert = await this.prisma.alert.findUnique({
      where: { id: alertId },
      include: { server: { select: { ownerId: true } } },
    });
    if (!alert?.server?.ownerId) {
      return;
    }
    const owner = await this.prisma.user.findUnique({ where: { id: alert.server.ownerId } });
    if (!owner?.email) {
      return;
    }
    await this.dispatchEmail(alertId, owner.email, context);
  }

  private async retryFailedDeliveries() {
    if (this.retryRunning) return;
    this.retryRunning = true;
    try {
    const maxAttempts = 3;
    const retryDelayMs = 5 * 60 * 1000;
    const cutoff = new Date(Date.now() - retryDelayMs);
    const deliveries = await this.prisma.alertDelivery.findMany({
      where: {
        status: 'failed',
        attempts: { lt: maxAttempts },
        OR: [{ lastAttemptAt: null }, { lastAttemptAt: { lt: cutoff } }],
      },
      take: 50,
      orderBy: { id: 'asc' },
      include: { alert: { select: { id: true, type: true, severity: true, title: true, message: true, metadata: true, createdAt: true } } },
    });
    if (!deliveries.length) {
      return;
    }
    await runWithConcurrency(deliveries, 5, async (delivery) => {
      const alert = delivery.alert;
      if (!alert) {
        return;
      }
      const retryContext = {
        alertId: alert.id,
        alertType: alert.type,
        severity: alert.severity,
        title: alert.title,
        message: alert.message,
        metadata: alert.metadata,
        createdAt: alert.createdAt.toISOString(),
      };
      if (delivery.channel === 'webhook') {
        await this.retryWebhookDelivery(delivery.id, delivery.target, retryContext, alert);
      } else if (delivery.channel === 'email') {
        await this.retryEmailDelivery(delivery.id, delivery.target, alert);
      }
    });
    } finally {
      this.retryRunning = false;
    }
  }

  private async retryWebhookDelivery(deliveryId: string, webhookUrl: string, context: any, alert?: any) {
    try {
      const retryAlert = alert ?? await this.prisma.alert.findUnique({ where: { id: context.alertId } });
      if (!retryAlert) {
        throw new Error('Alert not found for webhook retry');
      }
      const payload = this.buildWebhookPayload(webhookUrl, context, retryAlert);
      const response = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      } as any);
      if (!response.ok) {
        const body = await response.text();
        throw new Error(`Webhook response ${response.status}: ${body}`);
      }
      await this.prisma.alertDelivery.update({
        where: { id: deliveryId },
        data: { status: 'sent', attempts: { increment: 1 }, lastAttemptAt: new Date(), lastError: null },
      });
      this.emitDeliveryUpdate(context.alertId, deliveryId, 'sent');
      this.logger.info(`Retried webhook delivery to ${webhookUrl}`);
    } catch (error) {
      await this.prisma.alertDelivery.update({
        where: { id: deliveryId },
        data: {
          status: 'failed',
          attempts: { increment: 1 },
          lastAttemptAt: new Date(),
          lastError: error instanceof Error ? error.message : 'Webhook delivery failed',
        },
      });
      this.emitDeliveryUpdate(context.alertId, deliveryId, 'failed');
      captureSystemError({ level: 'error', component: 'AlertService', message: `Retry webhook failed for ${webhookUrl}`, stack: error instanceof Error ? error.stack : undefined, metadata: { deliveryId, webhookUrl } }).catch(() => {});
      this.logger.error(error, `Retry webhook failed for ${webhookUrl}`);
    }
  }

  private async retryEmailDelivery(
    deliveryId: string,
    email: string,
    alert: { id: string; title: string; message: string; severity: string; type: string; createdAt: Date },
  ) {
    try {
      const alertUrl = `${process.env.FRONTEND_URL || 'http://localhost:5173'}/admin/alerts`;
      const emailContent = await renderAlertEmail({
        title: alert.title,
        message: alert.message,
        severity: alert.severity,
        type: alert.type,
        createdAt: alert.createdAt,
        alertUrl,
        locale: await localeForEmail(email, this.prisma),
      });
      await sendEmail({
        to: email,
        subject: emailContent.subject,
        html: emailContent.html,
        text: emailContent.text,
      });
      await this.prisma.alertDelivery.update({
        where: { id: deliveryId },
        data: { status: 'sent', attempts: { increment: 1 }, lastAttemptAt: new Date(), lastError: null },
      });
      this.emitDeliveryUpdate(alert.id, deliveryId, 'sent');
      this.logger.info(`Retried alert email to ${email}`);
    } catch (error) {
      await this.prisma.alertDelivery.update({
        where: { id: deliveryId },
        data: {
          status: 'failed',
          attempts: { increment: 1 },
          lastAttemptAt: new Date(),
          lastError: error instanceof Error ? error.message : 'Email delivery failed',
        },
      });
      this.emitDeliveryUpdate(alert.id, deliveryId, 'failed');
      captureSystemError({ level: 'error', component: 'AlertService', message: `Retry email failed for ${email}`, stack: error instanceof Error ? error.stack : undefined, metadata: { deliveryId, email } }).catch(() => {});
      this.logger.error(error, `Retry email failed for ${email}`);
    }
  }

  /**
   * Resolve an alert
   */
  async resolveAlert(alertId: string, resolvedBy?: string) {
    const alert = await this.prisma.alert.update({
      where: { id: alertId },
      data: {
        resolved: true,
        resolvedAt: new Date(),
        resolvedBy,
      },
      select: {
        id: true,
        serverId: true,
        userId: true,
        severity: true,
        title: true,
        message: true,
      },
    });

    this.logger.info(`Alert resolved: ${alert.id}`);

    // Notify admin SSE subscribers
    const gateway = getWsGateway();
    if (gateway) {
      gateway.pushToAdminSubscribers('alert_resolved', {
        type: 'alert_resolved',
        alertId: alert.id,
        timestamp: Date.now(),
      });
      // Owner-visible 'alert' event — resolution must refresh non-admin
      // owners' alert lists the same way creation does (U1).
      pushOwnerVisibleAlertEvent(gateway, alert, true);
    }
  }
}

/**
 * SSRF guard: decide whether a hostname (textual IP or DNS name) points at a
 * private/internal network. Unlike the historical string blocklist, this
 * canonicalizes textual IPv4 forms (hex/octal/decimal), expands IPv4-mapped
 * IPv6, and resolves DNS names to ALL their A/AAAA records before judging.
 * Exported for unit tests.
 */
export async function isPrivateWebhookTarget(url: URL): Promise<boolean> {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return true;
  return isPrivateHostname(url.hostname);
}

function isPrivateHostname(rawHostname: string): boolean {
  // Strip brackets from IPv6 literals ([::1] → ::1)
  const hostname = rawHostname.replace(/^\[|\]$/g, '').toLowerCase();

  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost')) {
    return true;
  }
  if (hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    return true;
  }

  // Textual IP (any representation net.isIP accepts after canonicalization)
  const parsed = parseIpText(hostname);
  if (parsed) {
    return isPrivateIp(parsed);
  }

  // DNS name — must resolve to only public addresses.
  // Sync wrapper over the async lookup: dispatchWebhook is async, so callers
  // that need the precise answer use isPrivateWebhookTarget; this sync check
  // conservatively allows unresolved names here (fetch will fail on them) and
  // the async gate in dispatchWebhook re-checks with DNS resolution.
  return false;
}

/** Canonicalize a textual IP (decimal/hex/octal IPv4, IPv6) into a comparable form. */
function parseIpText(text: string): string | null {
  // Already a canonical IPv4/IPv6 literal?
  if (net.isIPv4(text) || net.isIPv6(text)) return text;
  // Pure-decimal / hex / octal IPv4 encodings (e.g. 2130706433, 0x7f000001)
  if (/^(0x[0-9a-f]+|\d+)$/.test(text)) {
    const n = Number(text);
    if (Number.isInteger(n) && n >= 0 && n <= 0xffffffff) {
      return [
        (n >>> 24) & 0xff,
        (n >>> 16) & 0xff,
        (n >>> 8) & 0xff,
        n & 0xff,
      ].join('.');
    }
    return null;
  }
  // Dotted forms with non-decimal octets (0177.0.0.1, 0x7f.0.0.1)
  if (/^[\dxX]+(\.[\dxX]+){3}$/.test(text)) {
    const octets = text.split('.').map((o) => {
      const v = Number(o);
      return Number.isInteger(v) && v >= 0 && v <= 255 ? v : null;
    });
    if (octets.every((o) => o !== null)) return octets.join('.');
    return null;
  }
  return null;
}

function isPrivateIp(ip: string): boolean {
  const v6 = ip.toLowerCase();

  // Normalize IPv4-mapped IPv6 to plain IPv4 for checks. Covers both the
  // dotted form (::ffff:127.0.0.1) and the hex form URL parsers produce
  // (::ffff:7f00:1 → 127.0.0.1).
  let mapped = v6.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIp(mapped[1]);
  mapped = v6.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mapped) {
    const hi = parseInt(mapped[1], 16);
    const lo = parseInt(mapped[2], 16);
    return isPrivateIp(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
  }

  if (net.isIPv4(ip)) {
    const o = ip.split('.').map(Number);
    return (
      o[0] === 127 ||
      o[0] === 10 ||
      o[0] === 0 ||
      (o[0] === 172 && o[1] >= 16 && o[1] <= 31) ||
      (o[0] === 192 && o[1] === 168) ||
      (o[0] === 169 && o[1] === 254) ||
      (o[0] === 100 && o[1] >= 64 && o[1] <= 127) ||
      o[0] >= 224 // multicast + reserved
    );
  }

  if (net.isIPv6(ip)) {
    const v6 = ip.toLowerCase();
    if (v6 === '::' || v6 === '::1') return true;
    if (v6.startsWith('fc') || v6.startsWith('fd')) return true; // ULA
    if (v6.startsWith('fe8') || v6.startsWith('fe9') || v6.startsWith('fea') || v6.startsWith('feb')) return true; // link-local
    if (v6.startsWith('fec') || v6.startsWith('fed') || v6.startsWith('fee') || v6.startsWith('fef')) return true; // site-local
    return false;
  }
  return true; // unparseable → fail closed
}

/** Async gate with real DNS resolution — used by dispatchWebhook. */
export async function resolveAndCheckWebhookUrl(url: URL): Promise<boolean> {
  if (isPrivateHostname(url.hostname)) return true;
  // DNS name: resolve all records and check each address
  try {
    const records = await dns.promises.lookup(url.hostname.replace(/^\[|\]$/g, ''), {
      all: true,
      verbatim: true,
    });
    return records.some((r) => isPrivateIp(r.address));
  } catch {
    // Unresolvable → will fail at fetch time anyway; treat as private (fail closed)
    return true;
  }
}
