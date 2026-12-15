import 'dotenv/config';
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { nanoid } from 'nanoid';

// Simulate a deployment where Redis is not configured/reachable. The
// idempotency store must fall back to Postgres so another worker still sees a
// retried request as a replay (audit finding 20).
vi.mock('../lib/redis.js', () => ({
  getRedis: () => null,
}));

import {
  claimIdempotency,
  completeIdempotency,
  getIdempotency,
  releaseIdempotency,
  clearIdempotencyMemory,
} from '../lib/idempotency.js';
import { prisma } from '../db.js';

const scope = `idem-db-${nanoid(8)}`;
const createdHashes: string[] = [];

afterAll(async () => {
  await prisma.idempotencyKey
    .deleteMany({ where: { key: { contains: scope } } })
    .catch(() => {});
});

beforeEach(() => {
  clearIdempotencyMemory();
});

describe('idempotency Postgres fallback (Redis unavailable)', () => {
  it('claims once, reports replay to another worker, and stores the result durably', async () => {
    const hash = 'hash1';
    createdHashes.push(hash);
    expect(await claimIdempotency(scope, hash, 60)).toBe(true);
    // A second worker (fresh in-memory state) sees the claim in Postgres.
    clearIdempotencyMemory();
    expect(await claimIdempotency(scope, hash, 60)).toBe(false);

    clearIdempotencyMemory();
    expect(await getIdempotency(scope, hash)).toBe('claimed');
    await completeIdempotency(scope, hash, JSON.stringify({ jobId: 'j1' }), 60);
    clearIdempotencyMemory();
    expect(await getIdempotency(scope, hash)).toBe(JSON.stringify({ jobId: 'j1' }));
    // A loser must not overwrite the winner's stored result.
    await completeIdempotency(scope, hash, JSON.stringify({ jobId: 'j2' }), 60);
    expect(await getIdempotency(scope, hash)).toBe(JSON.stringify({ jobId: 'j1' }));
  });

  it('releases a claim that never produced a result', async () => {
    const hash = 'hash2';
    expect(await claimIdempotency(scope, hash, 60)).toBe(true);
    await releaseIdempotency(scope, hash);
    clearIdempotencyMemory();
    expect(await claimIdempotency(scope, hash, 60)).toBe(true);
  });

  it('treats an expired claim as free', async () => {
    const hash = 'hash3';
    expect(await claimIdempotency(scope, hash, 60)).toBe(true);
    await prisma.idempotencyKey.updateMany({
      where: { key: { contains: hash } },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    clearIdempotencyMemory();
    expect(await claimIdempotency(scope, hash, 60)).toBe(true);
  });
});
