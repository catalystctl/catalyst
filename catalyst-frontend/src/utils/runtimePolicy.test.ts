import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { TemplateRuntimePolicy } from '../types/template';
import { effectiveRuntimePolicy } from './runtimePolicy';

/** The importer stores `features.runtime` verbatim, so sections can be bare booleans. */
const shorthand = (runtime: Record<string, unknown>) => runtime as TemplateRuntimePolicy;

/** The profile new templates record, shared with the backend and agent tests (#433). */
const NEW_TEMPLATE_FIXTURE = JSON.parse(
  readFileSync(
    resolve(__dirname, '../../../tests/shared/runtime-policy-legacy-defaults.json'),
    'utf8',
  ),
) as { features: { runtime: TemplateRuntimePolicy } };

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

  it('honours the boolean section shorthand the agent accepts (issue #426)', () => {
    expect(
      effectiveRuntimePolicy(
        shorthand({ eula: false, steamcmd: false, javaMemory: false, steamCompat: false }),
      ),
    ).toEqual({
      directories: [],
      javaMemory: { enabled: false },
      eula: { enabled: false },
      steamcmd: { retryOnSelfUpdate: false, maxAttempts: 1 },
      steamCompat: { implicitDefaults: false },
    });
    expect(effectiveRuntimePolicy(shorthand({ eula: true, steamcmd: true })).steamcmd).toEqual({
      retryOnSelfUpdate: true,
      maxAttempts: 2,
    });
  });

  it('ignores malformed sections like the agent and keeps the legacy default', () => {
    expect(
      effectiveRuntimePolicy(shorthand({ eula: 'no', steamcmd: ['x'], steamCompat: 1 })),
    ).toMatchObject({
      eula: { enabled: true },
      steamcmd: { retryOnSelfUpdate: true, maxAttempts: 2 },
      steamCompat: { implicitDefaults: true },
    });
    // A non-boolean `enabled` inside the object form is ignored too.
    expect(effectiveRuntimePolicy(shorthand({ eula: { enabled: 'false' } })).eula).toEqual({
      enabled: true,
    });
  });

  it('clamps attempts and parses numeric strings like the agent', () => {
    // The agent clamps a declared value to 1..=5, so an explicit 0 is one attempt, not the default two.
    expect(effectiveRuntimePolicy({ steamcmd: { maxAttempts: 0 } }).steamcmd.maxAttempts).toBe(1);
    expect(effectiveRuntimePolicy({ steamcmd: { maxAttempts: 99 } }).steamcmd.maxAttempts).toBe(5);
    expect(
      effectiveRuntimePolicy(shorthand({ steamcmd: { maxAttempts: ' 3 ' } })).steamcmd.maxAttempts,
    ).toBe(3);
    expect(
      effectiveRuntimePolicy(shorthand({ javaMemory: { xmsMb: '512', xmsPercent: '0' } }))
        .javaMemory,
    ).toEqual({ enabled: true, xmsMb: 512 });
  });

  it('shows the same behavior for the profile new templates record (issue #433)', () => {
    const explicit = NEW_TEMPLATE_FIXTURE.features.runtime;
    // Recording the legacy profile explicitly must not change what the agent does.
    expect(effectiveRuntimePolicy(explicit)).toEqual(effectiveRuntimePolicy(undefined));
    // The recorded profile is already effective, so nothing is filled in on top.
    expect(effectiveRuntimePolicy(explicit)).toEqual(explicit);
  });
});
