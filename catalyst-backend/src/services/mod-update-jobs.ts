import { randomUUID } from 'node:crypto';

export type UpdateJobKind = 'mod' | 'plugin';
export type UpdateJobState = 'queued' | 'running' | 'completed' | 'failed';

export interface UpdateItemResult {
  filename: string;
  success: boolean;
  error?: string;
}

export interface UpdateJobView {
  id: string;
  kind: UpdateJobKind;
  serverId: string;
  status: UpdateJobState;
  total: number;
  processed: number;
  succeeded: number;
  failed: number;
  results: UpdateItemResult[];
  error?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
}

interface UpdateJobRecord extends Omit<UpdateJobView, 'createdAt' | 'startedAt' | 'finishedAt'> {
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
}

export interface StartUpdateJobArgs {
  kind: UpdateJobKind;
  serverId: string;
  filenames: string[];
  runOne: (filename: string) => Promise<UpdateItemResult>;
  onComplete?: (job: UpdateJobView) => void;
  concurrency?: number;
}

export const UPDATE_JOB_CONCURRENCY = 3;
const MAX_RETAINED_JOBS = 200;
const FINISHED_JOB_TTL_MS = 30 * 60 * 1000;

const jobs = new Map<string, UpdateJobRecord>();

function pruneFinishedJobs(now = Date.now()): void {
  for (const [id, job] of jobs) {
    if (job.finishedAt && now - job.finishedAt > FINISHED_JOB_TTL_MS) {
      jobs.delete(id);
    }
  }
  while (jobs.size > MAX_RETAINED_JOBS) {
    const oldest = [...jobs.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
    if (!oldest) break;
    jobs.delete(oldest.id);
  }
}

function toView(job: UpdateJobRecord): UpdateJobView {
  return {
    id: job.id,
    kind: job.kind,
    serverId: job.serverId,
    status: job.status,
    total: job.total,
    processed: job.processed,
    succeeded: job.succeeded,
    failed: job.failed,
    results: job.results.slice(0, job.processed),
    ...(job.error ? { error: job.error } : {}),
    createdAt: new Date(job.createdAt).toISOString(),
    ...(job.startedAt ? { startedAt: new Date(job.startedAt).toISOString() } : {}),
    ...(job.finishedAt ? { finishedAt: new Date(job.finishedAt).toISOString() } : {}),
  };
}

async function runJob(job: UpdateJobRecord, args: StartUpdateJobArgs): Promise<void> {
  job.status = 'running';
  job.startedAt = Date.now();
  const concurrency = Math.max(
    1,
    Math.min(args.concurrency ?? UPDATE_JOB_CONCURRENCY, args.filenames.length),
  );
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex++;
      if (index >= args.filenames.length) return;
      const filename = args.filenames[index];
      let result: UpdateItemResult;
      try {
        result = await args.runOne(filename);
      } catch (error) {
        result = {
          filename,
          success: false,
          error: error instanceof Error ? error.message : 'Update failed',
        };
      }
      // Keep results aligned with the submitted filename order.
      job.results[index] = result;
      job.processed += 1;
      if (result.success) job.succeeded += 1;
      else job.failed += 1;
    }
  };

  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    job.status = 'completed';
  } catch (error) {
    job.status = 'failed';
    job.error = error instanceof Error ? error.message : 'Update job failed';
  } finally {
    job.finishedAt = Date.now();
    try {
      args.onComplete?.(toView(job));
    } catch {
      /* notification is best-effort */
    }
  }
}

/**
 * Start a background package-update job. The caller replies immediately with
 * `job.id` and the frontend polls `getUpdateJob` for progress.
 */
export function startUpdateJob(args: StartUpdateJobArgs): UpdateJobView {
  pruneFinishedJobs();
  const id = randomUUID();
  const job: UpdateJobRecord = {
    id,
    kind: args.kind,
    serverId: args.serverId,
    status: 'queued',
    total: args.filenames.length,
    processed: 0,
    succeeded: 0,
    failed: 0,
    results: [],
    createdAt: Date.now(),
  };
  jobs.set(id, job);
  void runJob(job, args);
  return toView(job);
}

export function getUpdateJob(
  kind: UpdateJobKind,
  serverId: string,
  jobId: string,
): UpdateJobView | null {
  const job = jobs.get(jobId);
  if (!job || job.kind !== kind || job.serverId !== serverId) return null;
  return toView(job);
}

/** Test-only: clear retained job records. */
export function clearUpdateJobs(): void {
  jobs.clear();
}

/** JSON schema for `POST .../update` 202 responses (also kept non-opaque for OpenAPI). */
export const updateJobStartResponseSchema = {
  type: 'object',
  additionalProperties: true,
  properties: {
    success: { type: 'boolean' },
    data: {
      type: 'object',
      additionalProperties: true,
      properties: {
        jobId: { type: 'string' },
        status: { type: 'string' },
        total: { type: 'number' },
      },
    },
  },
} as const;

/** JSON schema for `GET .../update/:jobId` polling responses. */
export const updateJobProgressResponseSchema = {
  type: 'object',
  additionalProperties: true,
  properties: {
    success: { type: 'boolean' },
    data: {
      type: 'object',
      additionalProperties: true,
      properties: {
        id: { type: 'string' },
        kind: { type: 'string' },
        serverId: { type: 'string' },
        status: { type: 'string' },
        total: { type: 'number' },
        processed: { type: 'number' },
        succeeded: { type: 'number' },
        failed: { type: 'number' },
        results: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              filename: { type: 'string' },
              success: { type: 'boolean' },
              error: { type: 'string' },
            },
          },
        },
        error: { type: 'string' },
        createdAt: { type: 'string' },
        startedAt: { type: 'string' },
        finishedAt: { type: 'string' },
      },
    },
  },
} as const;
