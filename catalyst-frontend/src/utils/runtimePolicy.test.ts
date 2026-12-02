import { describe, expect, it } from 'vitest';
import { effectiveRuntimePolicy } from './runtimePolicy';

describe('effectiveRuntimePolicy (issue #394)', () => {
  it('uses the agent migration defaults when the template declares nothing', () => {
    expect(effectiveRuntimePolicy(undefined)).toEqual({
      directories: [],
      javaMemory: { enabled: true },
      eula: { enabled: true },
      steamcmd: { retryOnSelfUpdate: true, maxAttempts: 2 },
      steamCompat: { implicitDefaults: true },
    });
  });

  it('preserves explicit template choices and disables retries with one attempt', () => {
    expect(
      effectiveRuntimePolicy({
        directories: ['world'],
        javaMemory: { enabled: false, xmsMb: 512 },
        eula: { enabled: false },
        steamcmd: { retryOnSelfUpdate: false, maxAttempts: 4 },
        steamCompat: { implicitDefaults: false },
      }),
    ).toEqual({
      directories: ['world'],
      javaMemory: { enabled: false, xmsMb: 512 },
      eula: { enabled: false },
      steamcmd: { retryOnSelfUpdate: false, maxAttempts: 1 },
      steamCompat: { implicitDefaults: false },
    });
  });

  it('filters unsafe directories like the agent', () => {
    expect(
      effectiveRuntimePolicy({
        directories: ['world', '../escape', '/absolute', 'ok/nested', 'world'],
      }).directories,
    ).toEqual(['world', 'ok/nested']);
  });

  it('fills unset fields from the legacy defaults', () => {
    expect(effectiveRuntimePolicy({ javaMemory: { enabled: false } })).toMatchObject({
      directories: [],
      javaMemory: { enabled: false },
      eula: { enabled: true },
      steamcmd: { retryOnSelfUpdate: true, maxAttempts: 2 },
      steamCompat: { implicitDefaults: true },
    });
  });
});