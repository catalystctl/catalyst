import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));

describe('Fastify requestTimeout configuration', () => {
  it('defaults to 120s and accepts an env override', async () => {
    vi.stubEnv('BETTER_AUTH_SECRET', 'test-secret');
    vi.stubEnv('DATABASE_URL', 'postgresql://x:y@localhost:5432/x');
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('REQUEST_TIMEOUT_MS', '');
    vi.resetModules();
    const defaults = await import('../config.js');
    expect(defaults.config.server.requestTimeoutMs).toBe(120_000);

    vi.stubEnv('REQUEST_TIMEOUT_MS', '45000');
    vi.resetModules();
    const overridden = await import('../config.js');
    expect(overridden.config.server.requestTimeoutMs).toBe(45_000);
  });

  it('passes the configured requestTimeout to Fastify', () => {
    const server = readFileSync(resolve(HERE, '../server.ts'), 'utf8');
    expect(server).toContain('requestTimeout: config.server.requestTimeoutMs');
  });
});
