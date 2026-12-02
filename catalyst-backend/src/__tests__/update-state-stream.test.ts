/**
 * Panel update state-stream alignment (auto-updater ↔ UpdateProgressModal).
 *
 * Regression (customer report, 1.85.0 → 1.85.1 update):
 *  1. The backend emitted SSE states (`downloading`/`installing`) that the
 *     frontend modal does not know, plus a premature `completed` fired right
 *     after spawning `docker compose up -d` — while the panel was about to go
 *     DOWN, not after it came back.
 *  2. Completion is now reported by the NEXT process at boot
 *     (emitUpdateCompletedFromBoot): the dying process writes the in-flight
 *     marker, the new process clears it and emits `completed`.
 *
 * These tests pin the wire contract the frontend relies on.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SOURCE = readFileSync(
  resolve(__dirname, '../services/auto-updater.ts'),
  'utf8',
);
const SERVER_SOURCE = readFileSync(resolve(__dirname, '../server.ts'), 'utf8');

describe('panel update state stream contract', () => {

  it('SSE event states are exactly the frontend modal phases', () => {
    // UpdateProgressModal maps `phase` against these names; anything else
    // (checking/downloading/installing) leaves it in an unknown state.
    const states = [...SOURCE.matchAll(/"(idle|pulling|restarting|failed|completed)"/g)].map(
      (m) => m[1],
    );
    const typeUnion = SOURCE.match(
      /type PanelUpdateEventState[\s\S]*?;/,
    )?.[0];
    expect(typeUnion).toBeDefined();
    for (const phase of ['idle', 'pulling', 'restarting', 'failed', 'completed']) {
      expect(typeUnion).toContain(`"${phase}"`);
    }
    // The old vocabulary must be gone.
    expect(typeUnion).not.toContain('"downloading"');
    expect(typeUnion).not.toContain('"installing"');
    expect(typeUnion).not.toContain('"checking"');
    expect(states.length).toBeGreaterThan(0);
  });

  it('UPDATE_STATE_EVENT maps every internal state 1:1 (no null swallowing)', () => {
    const map = SOURCE.match(
      /const UPDATE_STATE_EVENT[\s\S]*?\};/,
    )?.[0];
    expect(map).toBeDefined();
    for (const state of ['idle', 'pulling', 'restarting', 'failed']) {
      expect(map).toContain(`${state}:`);
    }
    // idle must now map to "idle" (previously null — silent transitions).
    expect(map).toMatch(/idle:\s*"idle"/);
    expect(map).toMatch(/pulling:\s*"pulling"/);
    expect(map).toMatch(/restarting:\s*"restarting"/);
  });

  it('performUpdate does NOT emit completed while the panel is going down', () => {
    const performUpdateBody = SOURCE.match(
      /export async function performUpdate[\s\S]*?\n\}/,
    )?.[0];
    expect(performUpdateBody).toBeDefined();
    expect(performUpdateBody).not.toContain('"completed"');
  });

  it('restarting records the durable attempt the next process reads', () => {
    const setUpdateStateBody = SOURCE.match(
      /function setUpdateState\([\s\S]*?\n\}/,
    )?.[0];
    expect(setUpdateStateBody).toBeDefined();
    expect(setUpdateStateBody).toContain('markUpdateInFlight()');
    expect(SOURCE).toContain('markUpdateInFlight');
    expect(SOURCE).toContain('updateAttemptPath');
  });

  it('boot reports completion only after verifying the requested release', () => {
    const bootFn = SOURCE.match(
      /export function emitUpdateCompletedFromBoot[\s\S]*?\n\}/,
    )?.[0];
    expect(bootFn).toBeDefined();
    // Reads the attempt, checks the running version, writes a durable result
    // and clears the attempt — a bare marker would confirm any healthy boot.
    expect(bootFn).toContain('readUpdateAttempt');
    expect(bootFn).toContain('updateConfirmsRelease');
    expect(bootFn).toContain('writeJsonAtomic(updateResultPath()');
    expect(bootFn).toContain('clearUpdateAttempt');
    expect(bootFn).toMatch(/emitPanelUpdateState\(\s*"completed"/);
    // An unconfirmed boot must not announce completion.
    expect(bootFn).toContain('"unconfirmed"');
  });

  it('server.ts calls emitUpdateCompletedFromBoot after boot', () => {
    expect(SERVER_SOURCE).toContain('emitUpdateCompletedFromBoot');
  });

  it('attempt/result files live in the panel state dir, not a temp directory', () => {
    // A predictable name under /tmp is a symlink target for any other local
    // user (CWE-377, CodeQL js/insecure-temporary-file): the writer would
    // follow a planted link. The panel's own state root is writable by the
    // backend user only, and the compose stack mounts it as a named volume so
    // the attempt survives container recreation (#393).
    expect(SOURCE).toContain('process.env.CATALYST_STATE_DIR || "/var/lib/catalyst/panel"');
    expect(SOURCE).toContain('"update-attempt.json"');
    expect(SOURCE).toContain('"update-result.json"');
    expect(SOURCE).not.toContain('/tmp/catalyst-update');
    expect(SOURCE).toMatch(/flag: "wx"/);
  });

  it('marker is only written on the restarting transition, never at import', () => {
    // A top-level write would announce a completed update on every boot: the
    // marker must appear exactly once, inside setUpdateState's restarting
    // branch (asserted above).
    expect([...SOURCE.matchAll(/markUpdateInFlight\(\);/g)]).toHaveLength(1);
  });
});
