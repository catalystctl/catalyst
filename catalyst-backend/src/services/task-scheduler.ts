import { CronExpressionParser } from 'cron-parser';
import type { PrismaClient } from '../generated/prisma/client.js';
import type pino from 'pino';
import { getWsGateway } from '../websocket/gateway.js';
import { captureSystemError } from './error-logger.js';
import { config } from '../config.js';

interface TaskExecutor {
  executeTask(task: any): Promise<void>;
}

const TASK_SELECT = {
  id: true, serverId: true, name: true, action: true, payload: true,
  schedule: true, timeOffset: true, sequenceId: true, enabled: true,
  lastRunAt: true, nextRunAt: true, lastStatus: true, lastError: true,
  runCount: true, createdAt: true, updatedAt: true,
} as const;

/** Poll cadence for due tasks (single timer, uses the [enabled, nextRunAt] index). */
const TICK_INTERVAL_MS = 15_000;
/** Bounded concurrency for due-task execution and missed-task recovery. */
const MAX_CONCURRENT_TASKS = 5;
/** Maximum due tasks claimed per tick so one timer cannot fan out unbounded. */
const MAX_DUE_PER_TICK = 100;

function validateCronExpression(schedule: string): boolean {
  try {
    CronExpressionParser.parse(schedule, { tz: config.timezone.tz });
    return true;
  } catch {
    return false;
  }
}

export class TaskScheduler {
  private prisma: PrismaClient;
  private logger: pino.Logger;
  private taskExecutor?: TaskExecutor;
  private checkInterval?: ReturnType<typeof setInterval>;
  private runningTasks: Set<string>;
  /** Lease TTL renewed by a heartbeat while a task runs. */
  private readonly leaseMs: number;
  private tickInFlight = false;
  private activeTaskCount = 0;
  private stopped = false;

  constructor(prisma: PrismaClient, logger: pino.Logger) {
    this.prisma = prisma;
    this.logger = logger;
    this.runningTasks = new Set();
    const configured = Number(process.env.TASK_LEASE_MS);
    this.leaseMs = Number.isFinite(configured) && configured > 0 ? configured : 60_000;
  }

  /**
   * Set the task executor (e.g., WebSocketGateway for sending commands to agents)
   */
  setTaskExecutor(executor: TaskExecutor) {
    this.taskExecutor = executor;
  }

  /**
   * Start the task scheduler. One timer polls the indexed due-task query;
   * missed-task recovery runs in the background so it never blocks boot.
   */
  async start() {
    this.logger.info('Starting task scheduler...');
    this.stopped = false;
    try {
      this.activeTaskCount = await this.prisma.scheduledTask.count({
        where: { enabled: true },
      });
    } catch {
      this.activeTaskCount = 0;
    }

    // Defer recovery past the current boot stack: start() must return before
    // recovery runs so alert evaluation and retention scheduling are not
    // blocked by a backlog of missed tasks.
    setTimeout(() => {
      if (this.stopped) return;
      void this.recoverMissedTasks();
    }, 0).unref?.();

    this.checkInterval = setInterval(() => {
      void this.checkAndUpdateTasks();
    }, TICK_INTERVAL_MS);
    this.checkInterval.unref?.();

    // Run the first due-task sweep asynchronously as well.
    setTimeout(() => {
      if (this.stopped) return;
      void this.checkAndUpdateTasks();
    }, 0).unref?.();

    this.logger.info('Task scheduler started');
  }

  /**
   * Stop the task scheduler
   */
  stop() {
    this.logger.info('Stopping task scheduler...');
    this.stopped = true;
    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      this.checkInterval = undefined;
    }
    this.logger.info('Task scheduler stopped');
  }

  /**
   * Refresh the enabled-task count (kept for callers that previously reloaded
   * every task into the in-memory job map).
   */
  async loadTasks() {
    try {
      this.activeTaskCount = await this.prisma.scheduledTask.count({
        where: { enabled: true },
      });
    } catch (err) {
      this.logger.warn({ err }, 'Failed to count scheduled tasks');
    }
  }

  /**
   * Register/refresh a task. The single poller picks tasks up from the DB, so
   * this only validates the cron expression and refreshes nextRunAt.
   */
  scheduleTask(task: any) {
    if (!validateCronExpression(task.schedule)) {
      captureSystemError({ level: 'warn', component: 'TaskScheduler', message: `Invalid cron expression for task ${task.id}: ${task.schedule}`, metadata: { taskId: task.id, schedule: task.schedule } }).catch(() => {});
      this.logger.error(`Invalid cron expression for task ${task.id}: ${task.schedule}`);
      return;
    }
    if (task.enabled === false) return;
    void this.updateNextRunTime(task.id, task.schedule);
  }

  /**
   * A task disabled in the DB is excluded by the due-task query; nothing to
   * tear down in memory.
   */
  unscheduleTask(taskId: string) {
    this.logger.debug(`Task ${taskId} disabled; poller will skip it`);
  }

  /**
   * Execute a task
   */
  async executeTask(task: any) {
    if (this.runningTasks.has(task.id)) {
      this.logger.warn(`Task ${task.id} is already running, skipping`);
      return;
    }

    this.runningTasks.add(task.id);
    const startedAt = new Date();
    const lockOwner = `${process.pid}:${Math.random().toString(36).slice(2)}:${startedAt.getTime()}`;
    const leaseUntil = () => new Date(Date.now() + this.leaseMs);
    let heartbeat: ReturnType<typeof setInterval> | undefined;

    // Cross-path lock: the legacy per-task cron path and the minute check loop can both fire the
    // same task in the same second, and multiple workers share the table.
    // Claim a lease (lockedBy/lockedUntil) so only one execution proceeds; the
    // heartbeat below renews it while the task runs, so a legitimate long
    // backup/restore is never reclaimed as stale. Legacy rows without a lease
    // keep the lastStatus=null/not-running fast path; a crashed 'running' row
    // is reclaimable after the 15-minute stale window.
    const staleCutoff = new Date(Date.now() - 15 * 60 * 1000);
    try {
      const claimed = await this.prisma.scheduledTask.updateMany({
        where: {
          id: task.id,
          enabled: true,
          OR: [
            { lockedUntil: { lt: new Date() } },
            {
              lockedUntil: null,
              OR: [
                { lastStatus: null },
                { lastStatus: { not: 'running' } },
                { lastStatus: 'running', updatedAt: { lt: staleCutoff } },
              ],
            },
          ],
        },
        data: { lastStatus: 'running', lockedBy: lockOwner, lockedUntil: leaseUntil() },
      });
      if (claimed.count === 0) {
        this.logger.warn(
          `Task ${task.id} could not be claimed (already running or disabled), skipping`,
        );
        this.runningTasks.delete(task.id);
        return;
      }
      heartbeat = setInterval(() => {
        void this.prisma.scheduledTask
          .updateMany({
            where: { id: task.id, lockedBy: lockOwner },
            data: { lockedUntil: leaseUntil() },
          })
          .catch(() => {});
      }, Math.max(50, Math.floor(this.leaseMs / 3)));
      heartbeat.unref?.();
    } catch (error) {
      this.logger.error(error, `Failed to claim task lock for ${task.id}`);
      captureSystemError({
        level: 'error',
        component: 'TaskScheduler',
        message: `Failed to claim task lock for ${task.id}`,
        stack: error instanceof Error ? error.stack : undefined,
        metadata: { taskId: task.id },
      }).catch(() => {});
      this.runningTasks.delete(task.id);
      return;
    }

    this.logger.info(`Executing task: ${task.name} (${task.id})`);

    // Notify clients that task is running
    const gateway = getWsGateway();
    if (gateway) {
      gateway.routeToClients(task.serverId, {
        type: 'task_progress',
        taskId: task.id,
        serverId: task.serverId,
        status: 'running',
        timestamp: Date.now(),
      }).catch((err) => {
        this.logger.debug({ err }, 'Failed to route task progress event to clients');
      });
    }

    let nextRunAt: Date | undefined;
    try {
      nextRunAt = this.calculateNextRun(task.schedule, startedAt);
    } catch {
      nextRunAt = undefined;
    }

    try {
      // Check if server still exists
      const server = await this.prisma.server.findUnique({
        where: { id: task.serverId },
        select: { id: true },
      });

      if (!server) {
        throw new Error(`Server not found for task ${task.id}`);
      }

      // Execute based on action type
      if (this.taskExecutor) {
        await this.taskExecutor.executeTask(task);
      } else {
        throw new Error(`Task executor not set for task ${task.id}`);
      }

      // Update task statistics + next run in one write
      await this.prisma.scheduledTask.update({
        where: { id: task.id },
        data: {
          lastRunAt: startedAt,
          runCount: { increment: 1 },
          lastStatus: 'success',
          lastError: null,
          lockedBy: null,
          lockedUntil: null,
          ...(nextRunAt ? { nextRunAt } : {}),
        },
      });

      // Notify clients that task completed
      if (gateway) {
        gateway.routeToClients(task.serverId, {
          type: 'task_complete',
          taskId: task.id,
          serverId: task.serverId,
          status: 'success',
          lastRunAt: new Date().toISOString(),
          timestamp: Date.now(),
        }).catch((err) => {
          this.logger.debug({ err }, 'Failed to route task complete event to clients');
        });
      }

      if (!nextRunAt) await this.updateNextRunTime(task.id, task.schedule, startedAt);

      this.logger.info(`Task executed successfully: ${task.name} (${task.id})`);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown task error';
      this.logger.error(error, `Failed to execute task: ${task.name} (${task.id})`);
      captureSystemError({
        level: 'error',
        component: 'TaskScheduler',
        message: `Failed to execute task: ${task.name} (${task.id})`,
        stack: error instanceof Error ? error.stack : undefined,
        metadata: { taskId: task.id, taskName: task.name, serverId: task.serverId },
      }).catch(() => {});
      // Failure-path DB write must not throw inside the poller.
      await this.prisma.scheduledTask.update({
        where: { id: task.id },
        data: {
          lastRunAt: startedAt,
          runCount: { increment: 1 },
          lastStatus: 'failed',
          lastError: message,
          lockedBy: null,
          lockedUntil: null,
          ...(nextRunAt ? { nextRunAt } : {}),
        },
      }).catch((updateError) => {
        this.logger.error(
          updateError,
          `Failed to record failure status for task ${task.id}`,
        );
      });

      // Notify clients that task failed
      if (gateway) {
        gateway.routeToClients(task.serverId, {
          type: 'task_complete',
          taskId: task.id,
          serverId: task.serverId,
          status: 'failed',
          lastRunAt: new Date().toISOString(),
          timestamp: Date.now(),
        }).catch((err) => {
          this.logger.debug({ err }, 'Failed to route task failed event to clients');
        });
      }
      if (!nextRunAt) await this.updateNextRunTime(task.id, task.schedule, startedAt);
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      this.runningTasks.delete(task.id);
    }
  }

  /**
   * Calculate and update next run time for a task
   */
  async updateNextRunTime(taskId: string, schedule: string, baseDate = new Date()) {
    try {
      const nextRun = this.calculateNextRun(schedule, baseDate);

      await this.prisma.scheduledTask.update({
        where: { id: taskId },
        data: { nextRunAt: nextRun },
      });
    } catch (error) {
      this.logger.error(error, `Failed to update next run time for task ${taskId}`);
      captureSystemError({
        level: 'error',
        component: 'TaskScheduler',
        message: `Failed to update next run time for task ${taskId}`,
        stack: error instanceof Error ? error.stack : undefined,
        metadata: { taskId },
      }).catch(() => {});
    }
  }

  /**
   * Simple next run calculation (approximation)
   */
  calculateNextRun(schedule: string, baseDate = new Date()): Date {
    const interval = CronExpressionParser.parse(schedule, {
      currentDate: baseDate,
      tz: config.timezone.tz,
    });
    return interval.next().toDate();
  }

  private async runBounded<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
    let index = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (index < items.length) {
        const item = items[index++];
        await worker(item);
      }
    });
    await Promise.all(runners);
  }

  /**
   * Recover tasks that were missed while the scheduler was offline.
   * Bounded concurrency so a backlog does not serialise for minutes or spin
   * the event loop with unbounded parallel work.
   */
  async recoverMissedTasks() {
    try {
      const now = new Date();
      const missedTasks = await this.prisma.scheduledTask.findMany({
        where: {
          enabled: true,
          nextRunAt: { lte: now },
        },
        select: TASK_SELECT,
        orderBy: { nextRunAt: 'asc' },
        take: MAX_DUE_PER_TICK,
      });
      if (missedTasks.length === 0) return;
      this.logger.info(`Recovering ${missedTasks.length} missed task(s)`);
      await this.runBounded(missedTasks, MAX_CONCURRENT_TASKS, async (task) => {
        if (this.runningTasks.has(task.id)) {
          this.logger.warn(`Skipping recovery of already running task ${task.id}`);
          return;
        }
        this.logger.info(`Recovering missed task: ${task.name} (${task.id})`);
        await this.executeTask(task);
      });
    } catch (error) {
      this.logger.error(error, 'Failed to recover missed tasks');
      captureSystemError({
        level: 'error',
        component: 'TaskScheduler',
        message: 'Failed to recover missed tasks',
        stack: error instanceof Error ? error.stack : undefined,
      }).catch(() => {});
    }
  }

  /**
   * Single poller tick: fetch only due tasks through the [enabled, nextRunAt]
   * index and dispatch them with bounded concurrency. Tasks with a null
   * nextRunAt (legacy rows) get one calculated.
   */
  async checkAndUpdateTasks() {
    if (this.tickInFlight) return;
    this.tickInFlight = true;
    try {
      const now = new Date();
      const dueTasks = await this.prisma.scheduledTask.findMany({
        where: {
          enabled: true,
          nextRunAt: { lte: now },
        },
        select: TASK_SELECT,
        orderBy: { nextRunAt: 'asc' },
        take: MAX_DUE_PER_TICK,
      });

      const unscheduled = await this.prisma.scheduledTask.findMany({
        where: { enabled: true, nextRunAt: null },
        select: { id: true, schedule: true },
        take: MAX_DUE_PER_TICK,
      });
      await this.runBounded(unscheduled, MAX_CONCURRENT_TASKS, async (task) => {
        if (!validateCronExpression(task.schedule)) return;
        await this.updateNextRunTime(task.id, task.schedule, now);
      });

      await this.runBounded(dueTasks, MAX_CONCURRENT_TASKS, async (task) => {
        if (this.runningTasks.has(task.id)) {
          this.logger.warn(`Task ${task.id} is already running, skipping scheduled execution`);
          return;
        }
        await this.executeTask(task);
      });
    } catch (error) {
      this.logger.error(error, 'Failed to check and update tasks');
      captureSystemError({
        level: 'error',
        component: 'TaskScheduler',
        message: 'Failed to check and update tasks',
        stack: error instanceof Error ? error.stack : undefined,
      }).catch(() => {});
    } finally {
      this.tickInFlight = false;
    }
  }

  /**
   * Enabled task count as of the last poll/start.
   */
  getScheduledTasksCount(): number {
    return this.activeTaskCount;
  }
}
