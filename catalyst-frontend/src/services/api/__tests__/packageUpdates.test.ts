import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  waitForPackageUpdateJob,
  type PackageUpdateJob,
} from '../packageUpdates';

const job = (overrides: Partial<PackageUpdateJob>): PackageUpdateJob => ({
  id: 'job-1',
  kind: 'mod',
  serverId: 'srv-1',
  status: 'running',
  total: 2,
  processed: 0,
  succeeded: 0,
  failed: 0,
  results: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

describe('waitForPackageUpdateJob', () => {
  afterEach(() => vi.restoreAllMocks());

  it('polls until the job completes and reports each progress step', async () => {
    const responses = [
      job({ processed: 1 }),
      job({ processed: 2, status: 'completed', succeeded: 2, results: [
        { filename: 'a.jar', success: true },
        { filename: 'b.jar', success: true },
      ] }),
    ];
    const fetchJob = vi.fn(async () => responses.shift() as PackageUpdateJob);
    const seen: number[] = [];
    const final = await waitForPackageUpdateJob(fetchJob, 'job-1', (current) => seen.push(current.processed), {
      intervalMs: 0,
    });
    expect(seen).toEqual([1, 2]);
    expect(final.status).toBe('completed');
    expect(fetchJob).toHaveBeenCalledTimes(2);
  });

  it('retries transient poll failures and gives up after three in a row', async () => {
    let calls = 0;
    const fetchJob = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error('network blip');
      return job({ processed: 1, status: 'completed', succeeded: 1, results: [{ filename: 'a.jar', success: true }] });
    });
    const final = await waitForPackageUpdateJob(fetchJob, 'job-1', () => {}, { intervalMs: 0 });
    expect(final.status).toBe('completed');

    const failing = vi.fn(async () => { throw new Error('down'); });
    await expect(waitForPackageUpdateJob(failing, 'job-1', () => {}, { intervalMs: 0 })).rejects.toThrow('down');
    expect(failing).toHaveBeenCalledTimes(3);
  });
});
