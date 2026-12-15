import cron from 'node-cron';
import { CronExpressionParser } from 'cron-parser';
import type { PrismaClient } from '@prisma/client';
import type pino from 'pino';
import { getWsGateway } from '../websocket/gateway.js';
import { captureSystemError } from './error-logger.js';

interface TaskExecutor {
  executeTask(task: any): Promise<void>;
}

export class TaskScheduler {
  private prisma: PrismaClient;
  private logger: pino.Logger;
  private scheduledJobs: Map<string, any>;
  private taskExecutor?: TaskExecutor;
  private checkInterval?: ReturnType<typeof setInterval>;
  private runningTasks: Set<string>;
  /** Lease TTL renewed by a heartbeat while a task runs. */
  private readonly leaseMs: number;

  constructor(prisma: PrismaClient, logger: pino.Logger) {
    this.prisma = prisma;
    this.logger = logger;
    this.scheduledJobs = new Map();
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
   * Start the task scheduler
   */
  async start() {
    this.logger.info('Starting task scheduler...');

    // Load all enabled tasks
    await this.loadTasks();

    // Recovery: restart tasks that should have run while the scheduler was down
    await this.recoverMissedTasks();

    // Check for tasks every minute to handle nextRunAt updates
    this.checkInterval = setInterval(() => {
      this.checkAndUpdateTasks();
    }, 60000); // 1 minute

    this.logger.info('Task scheduler started');
  }

  /**
   * Stop the task scheduler
   */
  stop() {
    this.logger.info('Stopping task scheduler...');

    // Stop all scheduled jobs
    for (const [taskId, job] of this.scheduledJobs.entries()) {
      job.stop();
      this.scheduledJobs.delete(taskId);
    }

    if (this.checkInterval) {
      clearInterval(this.checkInterval);
    }

    this.logger.info('Task scheduler stopped');
  }

  /**
   * Load all enabled tasks from database and schedule them
   */
  async loadTasks() {
    const tasks = await this.prisma.scheduledTask.findMany({
      where: { enabled: true },
      select: {
        id: true, serverId: true, name: true, action: true, payload: true,
        schedule: true, timeOffset: true, sequenceId: true, enabled: true,
        lastRunAt: true, nextRunAt: true, lastStatus: true, lastError: true,
        runCount: true, createdAt: true, updatedAt: true,
      },
    });

    this.logger.info(`Loading ${tasks.length} scheduled tasks`);

    for (const task of tasks) {
      this.scheduleTask(task);
    }
  }

  /**
   * Schedule a single task
   */
  scheduleTask(task: any) {
    // Validate cron expression
    if (!cron.validate(task.schedule)) {
      captureSystemError({ level: 'warn', component: 'TaskScheduler', message: `Invalid cron expression for task ${task.id}: ${task.schedule}`, metadata: { taskId: task.id, schedule: task.schedule } }).catch(() => {});
      this.logger.error(`Invalid cron expression for task ${task.id}: ${task.schedule}`);
      return;
    }

    // Stop existing job if it exists
    if (this.scheduledJobs.has(task.id)) {
      this.scheduledJobs.get(task.id)?.stop();
    }

    let job;
    try {
      // Create new scheduled job
      job = cron.schedule(
        task.schedule,
        async () => {
          await this.executeTask(task);
        },
        {
          timezone: process.env.TZ || 'UTC',
        }
      );
      job.start();
    } catch (error) {
      this.logger.error(error, `Failed to schedule task ${task.id}`);
      captureSystemError({
        level: 'error',
        component: 'TaskScheduler',
        message: `Failed to schedule task ${task.id}`,
        stack: error instanceof Error ? error.stack : undefined,
        metadata: { taskId: task.id, schedule: task.schedule },
      }).catch(() => {});
      return;
    }

    this.scheduledJobs.set(task.id, job);

    // Calculate next run time
    this.updateNextRunTime(task.id, task.schedule);

    this.logger.info(`Scheduled task: ${task.name} (${task.id}) with schedule: ${task.schedule}`);
  }

  /**
   * Unschedule a task
   */
  unscheduleTask(taskId: string) {
    const job = this.scheduledJobs.get(taskId);
    if (job) {
      job.stop();
      this.scheduledJobs.delete(taskId);
      this.logger.info(`Unscheduled task: ${taskId}`);
    }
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

    // Cross-path lock: node-cron and the minute check loop can both fire the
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

      // Update task statistics
      await this.prisma.scheduledTask.update({
        where: { id: task.id },
        data: {
          lastRunAt: startedAt,
          runCount: { increment: 1 },
          lastStatus: 'success',
          lastError: null,
          lockedBy: null,
          lockedUntil: null,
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

      // Update next run time
      await this.updateNextRunTime(task.id, task.schedule, startedAt);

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
      // Failure-path DB write must not throw inside the node-cron callback.
      await this.prisma.scheduledTask.update({
        where: { id: task.id },
        data: {
          lastRunAt: startedAt,
          runCount: { increment: 1 },
          lastStatus: 'failed',
          lastError: message,
          lockedBy: null,
          lockedUntil: null,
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
      await this.updateNextRunTime(task.id, task.schedule, startedAt);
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
      tz: process.env.TZ || 'UTC',
    });
    return interval.next().toDate();
  }

  /**
   * Recover tasks that were missed while the scheduler was offline.
   * Only runs tasks whose nextRunAt has passed and that are not already running.
   */
  async recoverMissedTasks() {
    try {
      const now = new Date();
      const missedTasks = await this.prisma.scheduledTask.findMany({
        where: {
          enabled: true,
          nextRunAt: { lte: now },
        },
        select: {
          id: true, serverId: true, name: true, action: true, payload: true,
          schedule: true, timeOffset: true, sequenceId: true, enabled: true,
          lastRunAt: true, nextRunAt: true, lastStatus: true, lastError: true,
          runCount: true, createdAt: true, updatedAt: true,
        },
      });
      for (const task of missedTasks) {
        if (this.runningTasks.has(task.id)) {
          this.logger.warn(`Skipping recovery of already running task ${task.id}`);
          continue;
        }
        this.logger.info(`Recovering missed task: ${task.name} (${task.id})`);
        await this.executeTask(task);
      }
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
   * Check for tasks that need to be reloaded or updated.
   * Uses lightweight queries to avoid full table scans.
   */
  async checkAndUpdateTasks() {
    try {
      // Fetch only IDs of enabled tasks for scheduling comparison (lightweight)
      const enabledTaskIdRows = await this.prisma.scheduledTask.findMany({
        where: { enabled: true },
        select: { id: true },
      });
      const enabledTaskIds = new Set(enabledTaskIdRows.map((t) => t.id));

      // Find tasks that are scheduled but disabled in DB
      for (const [taskId] of this.scheduledJobs.entries()) {
        if (!enabledTaskIds.has(taskId)) {
          this.unscheduleTask(taskId);
        }
      }

      // Fetch tasks that need execution or scheduling (targeted query)
      const now = new Date();
      const tasks = await this.prisma.scheduledTask.findMany({
        where: {
          enabled: true,
          OR: [
            { nextRunAt: { lte: now } },
            { nextRunAt: null },
          ],
        },
        select: {
          id: true, serverId: true, name: true, action: true, payload: true,
          schedule: true, timeOffset: true, sequenceId: true, enabled: true,
          lastRunAt: true, nextRunAt: true, lastStatus: true, lastError: true,
          runCount: true, createdAt: true, updatedAt: true,
        },
      });

      // Find tasks that are in DB but not scheduled
      for (const task of tasks) {
        if (!this.scheduledJobs.has(task.id)) {
          this.scheduleTask(task);
        }
      }

      for (const task of tasks) {
        if (task.nextRunAt && task.nextRunAt <= now) {
          if (this.runningTasks.has(task.id)) {
            this.logger.warn(`Task ${task.id} is already running, skipping scheduled execution`);
            continue;
          }
          await this.executeTask(task);
        } else if (!task.nextRunAt) {
          await this.updateNextRunTime(task.id, task.schedule, now);
        }
      }
    } catch (error) {
      this.logger.error(error, 'Failed to check and update tasks');
      captureSystemError({
        level: 'error',
        component: 'TaskScheduler',
        message: 'Failed to check and update tasks',
        stack: error instanceof Error ? error.stack : undefined,
      }).catch(() => {});
    }
  }

  /**
   * Get current scheduled tasks count
   */
  getScheduledTasksCount(): number {
    return this.scheduledJobs.size;
  }
}
