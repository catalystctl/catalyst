import { afterEach, describe, expect, it } from 'vitest';
import {
  UPDATE_JOB_CONCURRENCY,
  clearUpdateJobs,
  getUpdateJob,
  startUpdateJob,
  type UpdateJobView,
} from '../services/mod-update-jobs.js';

const waitFor = async (predicate: () => boolean, timeoutMs = 2000) => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

afterEach(() => clearUpdateJobs());

describe('background package update job', () => {
  it('processes the files with bounded concurrency and reports progress', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const completed = new Promise<UpdateJobView>((resolve) => {
      startUpdateJob({
        kind: 'mod',
        serverId: 'srv-1',
        filenames: ['a.jar', 'b.jar', 'c.jar', 'd.jar', 'e.jar'],
        runOne: async (filename) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 5));
          inFlight -= 1;
          if (filename === 'c.jar') return { filename, success: false, error: 'nope' };
          return { filename, success: true };
        },
        onComplete: resolve,
      });
    });

    const finalJob = await completed;
    expect(maxInFlight).toBeLessThanOrEqual(UPDATE_JOB_CONCURRENCY);
    expect(finalJob.status).toBe('completed');
    expect(finalJob.total).toBe(5);
    expect(finalJob.processed).toBe(5);
    expect(finalJob.succeeded).toBe(4);
    expect(finalJob.failed).toBe(1);
    expect(finalJob.results.map((r) => r.filename)).toEqual([
      'a.jar', 'b.jar', 'c.jar', 'd.jar', 'e.jar',
    ]);
    expect(finalJob.results[2]).toEqual({ filename: 'c.jar', success: false, error: 'nope' });
  });

  it('exposes a polling view scoped to its kind and server', async () => {
    let jobId = '';
    await new Promise<void>((resolve) => {
      const job = startUpdateJob({
        kind: 'plugin',
        serverId: 'srv-2',
        filenames: ['p.jar'],
        runOne: async (filename) => {
          await new Promise((r) => setTimeout(r, 10));
          return { filename, success: true };
        },
        onComplete: () => resolve(),
      });
      jobId = job.id;
    });

    await waitFor(() => getUpdateJob('plugin', 'srv-2', jobId)?.status === 'completed');
    const view = getUpdateJob('plugin', 'srv-2', jobId);
    expect(view?.processed).toBe(1);
    expect(view?.succeeded).toBe(1);
    expect(getUpdateJob('mod', 'srv-2', jobId)).toBeNull();
    expect(getUpdateJob('plugin', 'other-server', jobId)).toBeNull();
  });

  it('turns a throwing item runner into a failed item instead of crashing the job', async () => {
    const finalJob = await new Promise<UpdateJobView>((resolve) => {
      startUpdateJob({
        kind: 'mod',
        serverId: 'srv-3',
        filenames: ['boom.jar'],
        runOne: async () => {
          throw new Error('download exploded');
        },
        onComplete: resolve,
      });
    });
    expect(finalJob.status).toBe('completed');
    expect(finalJob.failed).toBe(1);
    expect(finalJob.results[0]?.error).toBe('download exploded');
  });
});
