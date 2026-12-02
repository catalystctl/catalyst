/**
 * Execution-trust disclosure (#378).
 *
 * The loader imports backend plugin code into the panel process, where it
 * inherits the database connection and authentication secrets. These tests pin
 * the three properties the install/enable flows depend on:
 *
 *  - a plugin that ships `backend.entry` is reported as fully trusted;
 *  - a plugin without one is reported as frontend-only;
 *  - no manifest can claim limited-trust backend execution, because no process
 *    boundary exists to enforce it (and the loader rejects `runtime: isolated`).
 */
import { describe, expect, it } from 'vitest';
import {
  LIMITED_TRUST_ENFORCEABLE,
  summarizeExecutionTrust,
  type ExecutionTrustManifestInput,
} from '../trust';

describe('summarizeExecutionTrust', () => {
  it('marks a backend plugin as full process trust', () => {
    const trust = summarizeExecutionTrust({ backend: { entry: 'backend/index.mjs' } });

    expect(trust).toEqual({
      executionModel: 'in-process',
      fullProcessTrust: true,
      limitedTrustEnforceable: false,
      declaredRuntime: null,
      isolationRequested: false,
    });
  });

  it('marks a plugin with only a frontend as frontend-only', () => {
    const trust = summarizeExecutionTrust({ backend: undefined });

    expect(trust.executionModel).toBe('frontend-only');
    expect(trust.fullProcessTrust).toBe(false);
    expect(trust.limitedTrustEnforceable).toBe(false);
  });

  it('treats an empty or whitespace backend entry as no backend code', () => {
    expect(summarizeExecutionTrust({ backend: { entry: '' } }).fullProcessTrust).toBe(false);
    expect(summarizeExecutionTrust({ backend: { entry: '   ' } }).fullProcessTrust).toBe(false);
    expect(summarizeExecutionTrust({ backend: {} }).fullProcessTrust).toBe(false);
  });

  it('survives a null or absent manifest', () => {
    expect(summarizeExecutionTrust(null).executionModel).toBe('frontend-only');
    expect(summarizeExecutionTrust(undefined).fullProcessTrust).toBe(false);
  });

  it('records an explicit legacy runtime without changing the execution model', () => {
    const trust = summarizeExecutionTrust({
      backend: { entry: 'main.js' },
      runtime: 'legacy',
    });

    expect(trust.declaredRuntime).toBe('legacy');
    expect(trust.executionModel).toBe('in-process');
  });

  it('reports an isolation request but never as an enforced restriction', () => {
    const trust = summarizeExecutionTrust({
      backend: { entry: 'main.js' },
      runtime: 'isolated',
    });

    expect(trust.isolationRequested).toBe(true);
    // The loader refuses this manifest; the disclosure must not read as if the
    // requested boundary were in force.
    expect(trust.limitedTrustEnforceable).toBe(false);
    expect(trust.fullProcessTrust).toBe(true);
  });

  it('ignores an unrecognised runtime value', () => {
    const trust = summarizeExecutionTrust({
      backend: { entry: 'main.js' },
      runtime: 'sandboxed' as never,
    });

    expect(trust.declaredRuntime).toBeNull();
    expect(trust.isolationRequested).toBe(false);
  });

  it('keeps limited trust unenforceable for every manifest shape', () => {
    const manifests: ExecutionTrustManifestInput[] = [
      {},
      { backend: { entry: 'a.js' } },
      { backend: { entry: 'a.js' }, runtime: 'legacy' },
      { backend: { entry: 'a.js' }, runtime: 'isolated' },
      { runtime: 'isolated' },
    ];

    for (const manifest of manifests) {
      const trust = summarizeExecutionTrust(manifest);
      expect(trust.limitedTrustEnforceable).toBe(LIMITED_TRUST_ENFORCEABLE);
      // fullProcessTrust must mirror executionModel exactly — an admin must
      // never see "frontend-only" on a plugin the loader would import.
      expect(trust.fullProcessTrust).toBe(trust.executionModel === 'in-process');
    }
  });
});