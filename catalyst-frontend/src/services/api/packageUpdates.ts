export type PackageUpdateJobStatus = 'queued' | 'running' | 'completed' | 'failed';

export interface PackageUpdateItemResult {
  filename: string;
  success: boolean;
  error?: string;
}

export interface PackageUpdateJob {
  id: string;
  kind: 'mod' | 'plugin';
  serverId: string;
  status: PackageUpdateJobStatus;
  total: number;
  processed: number;
  succeeded: number;
  failed: number;
  results: PackageUpdateItemResult[];
  error?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface PackageUpdateJobStart {
  jobId: string;
  status: PackageUpdateJobStatus;
  total: number;
}

export type PackageUpdateJobResponse = { success: boolean; data: PackageUpdateJob };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Poll a background package-update job until it settles, reporting progress
 * after every poll. Transient poll failures are retried a few times so a
 * single dropped request does not abort a running update.
 */
export async function waitForPackageUpdateJob(
  fetchJob: (jobId: string) => Promise<PackageUpdateJob>,
  jobId: string,
  onProgress: (job: PackageUpdateJob) => void,
  options: { intervalMs?: number; maxPolls?: number } = {},
): Promise<PackageUpdateJob> {
  const intervalMs = options.intervalMs ?? 1000;
  const maxPolls = options.maxPolls ?? 900;
  let consecutiveErrors = 0;
  for (let poll = 0; poll < maxPolls; poll += 1) {
    try {
      const job = await fetchJob(jobId);
      consecutiveErrors = 0;
      onProgress(job);
      if (job.status === 'completed' || job.status === 'failed') return job;
    } catch (error) {
      consecutiveErrors += 1;
      if (consecutiveErrors >= 3) throw error;
    }
    await sleep(intervalMs);
  }
  throw new Error('Timed out waiting for the update job');
}
