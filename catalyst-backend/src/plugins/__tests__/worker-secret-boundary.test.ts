/**
 * Regression (audit 01-backend-security #7): the isolated plugin worker is
 * runtime hygiene, not a secret boundary — a worker_threads thread shares the
 * panel's process/UID, so /proc/self/environ still exposes host secrets. The
 * trust disclosure must say so instead of advertising the empty env as secret
 * isolation.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarizeExecutionTrust } from '../trust.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

describe('isolated plugin worker secret-boundary disclosure', () => {
  it('reports host secrets as readable for an isolated worker plugin', () => {
    const trust = summarizeExecutionTrust({
      backend: { entry: 'backend/index.mjs' },
      runtime: 'isolated',
    });
    expect(trust.executionModel).toBe('worker');
    expect(trust.isolationRequested).toBe(true);
    expect(trust.hostSecretsReadable).toBe(true);
  });

  it('reports host secrets as readable for an in-process plugin', () => {
    const trust = summarizeExecutionTrust({ backend: { entry: 'main.js' } });
    expect(trust.hostSecretsReadable).toBe(true);
  });

  it('reports no host secret exposure for a frontend-only plugin', () => {
    const trust = summarizeExecutionTrust({ runtime: 'isolated' });
    expect(trust.executionModel).toBe('frontend-only');
    expect(trust.hostSecretsReadable).toBe(false);
  });

  it('does not claim the worker env is a secret boundary in source', () => {
    const trustSrc = readFileSync(path.join(HERE, '..', 'trust.ts'), 'utf8');
    expect(trustSrc).toContain('/proc/self/environ');
    expect(trustSrc).toMatch(/NOT a security boundary/i);
    const hostSrc = readFileSync(
      path.join(HERE, '..', 'runtime', 'plugin-worker-host.ts'),
      'utf8',
    );
    expect(hostSrc).toContain('/proc/self/environ');
  });
});
