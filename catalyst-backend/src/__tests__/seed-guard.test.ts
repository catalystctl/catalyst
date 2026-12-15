import { describe, it, expect } from 'vitest';
import { seedAllowed } from '../lib/seed-guard.js';

/**
 * Regression for audit finding 24: prisma/seed.ts had a guard that warned
 * about SEED_ALLOW_DEFAULT_ADMIN without enforcing it and then exited
 * unconditionally in production, contradicting seed-admin.ts. One shared
 * guard now honours the override for both scripts.
 */
describe('seed production guard', () => {
  it('allows development and test environments', () => {
    expect(seedAllowed({ NODE_ENV: 'development' })).toBe(true);
    expect(seedAllowed({ NODE_ENV: 'test' })).toBe(true);
    expect(seedAllowed({})).toBe(true);
  });

  it('refuses production without SEED_ALLOW_DEFAULT_ADMIN', () => {
    expect(seedAllowed({ NODE_ENV: 'production' })).toBe(false);
    expect(seedAllowed({ NODE_ENV: 'production', SEED_ALLOW_DEFAULT_ADMIN: 'false' })).toBe(false);
  });

  it('honours SEED_ALLOW_DEFAULT_ADMIN=true|1 in production', () => {
    expect(seedAllowed({ NODE_ENV: 'production', SEED_ALLOW_DEFAULT_ADMIN: 'true' })).toBe(true);
    expect(seedAllowed({ NODE_ENV: 'production', SEED_ALLOW_DEFAULT_ADMIN: '1' })).toBe(true);
  });
});
