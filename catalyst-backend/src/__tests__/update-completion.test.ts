/**
 * Panel self-update completion (issue #393).
 *
 * `docker compose up -d` recreates the backend container, so the process that
 * started the update cannot report the outcome. The NEXT process must decide
 * whether the requested release is actually running:
 *
 *  - The attempt/result files must live in a directory the default Compose
 *    stack persists across container recreation (`catalyst-panel-data`).
 *  - `completed` requires the running version to satisfy the recorded target;
 *    a healthy OLD instance leaves the update unconfirmed.
 *  - nginx must proxy /health instead of answering it with index.html, and the
 *    health payload must carry the running version the dialog verifies.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  emitUpdateCompletedFromBoot,
  getUpdateState,
  readUpdateAttempt,
  readUpdateResult,
  updateConfirmsRelease,
} from '../services/auto-updater.js';
import { getCurrentVersion } from '../lib/panel-version.js';

const SOURCE = readFileSync(resolve(__dirname, '../services/auto-updater.ts'), 'utf8');
const SERVER_SOURCE = readFileSync(resolve(__dirname, '../server.ts'), 'utf8');
const HEALTH_SOURCE = readFileSync(resolve(__dirname, '../lib/health.ts'), 'utf8');
const NGINX = readFileSync(
  resolve(__dirname, '../../../catalyst-docker/nginx/default.conf.template'),
  'utf8',
);
const COMPOSE = readFileSync(
  resolve(__dirname, '../../../catalyst-docker/docker-compose.yml'),
  'utf8',
);

let stateDir: string;
const previousStateDir = process.env.CATALYST_STATE_DIR;

function writeAttempt(overrides: Record<string, unknown> = {}) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(stateDir, 'update-attempt.json'),
    JSON.stringify({
      attemptId: 'attempt-1',
      fromVersion: '1.0.0',
      targetVersion: null,
      startedAt: new Date().toISOString(),
      phase: 'restarting',
      ...overrides,
    }),
  );
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalyst-panel-state-'));
  process.env.CATALYST_STATE_DIR = stateDir;
});

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.CATALYST_STATE_DIR;
  else process.env.CATALYST_STATE_DIR = previousStateDir;
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('boot completion check (#393)', () => {
  const running = getCurrentVersion();

  it('confirms only when the running version is the requested release', () => {
    writeAttempt({ targetVersion: running });

    emitUpdateCompletedFromBoot();

    expect(readUpdateResult()).toMatchObject({
      status: 'completed',
      attemptId: 'attempt-1',
      targetVersion: running,
      runningVersion: running,
    });
    expect(readUpdateAttempt()).toBeNull();
  });

  it('leaves a healthy OLD instance unconfirmed', () => {
    writeAttempt({ targetVersion: '999.0.0' });

    emitUpdateCompletedFromBoot();

    const result = readUpdateResult();
    expect(result?.status).toBe('unconfirmed');
    expect(result?.reason).toBe('version-mismatch');
    expect(result?.runningVersion).toBe(running);
    expect(result?.targetVersion).toBe('999.0.0');
  });

  it('confirms a version change when no target release was recorded', () => {
    writeAttempt({ targetVersion: null, fromVersion: '0.0.1' });

    emitUpdateCompletedFromBoot();

    expect(readUpdateResult()?.status).toBe('completed');
  });

  it('does not treat "same version" as an update when no target is known', () => {
    writeAttempt({ targetVersion: null, fromVersion: running });

    emitUpdateCompletedFromBoot();

    expect(readUpdateResult()).toMatchObject({
      status: 'unconfirmed',
      reason: 'target-unknown',
    });
  });

  it('does nothing without an attempt record', () => {
    emitUpdateCompletedFromBoot();
    expect(readUpdateResult()).toBeNull();
  });

  it('exposes the durable result through getUpdateState', () => {
    writeAttempt({ targetVersion: running });
    emitUpdateCompletedFromBoot();

    const state = getUpdateState();
    expect(state.result?.status).toBe('completed');
    expect(state.attempt).toBeNull();
  });

  it('accepts a newer running release as confirmation', () => {
    expect(
      updateConfirmsRelease({ targetVersion: '1.93.0', fromVersion: '1.92.0' }, '1.94.0'),
    ).toBe(true);
    expect(
      updateConfirmsRelease({ targetVersion: '1.93.0', fromVersion: '1.92.0' }, '1.92.0'),
    ).toBe(false);
    expect(
      updateConfirmsRelease({ targetVersion: null, fromVersion: '1.92.0' }, 'unknown'),
    ).toBe(false);
  });
});

describe('deployment wiring for the durable update state (#393)', () => {
  it('defaults the state dir to a directory the Compose stack mounts as a volume', () => {
    expect(SOURCE).toContain('"/var/lib/catalyst/panel"');
    expect(COMPOSE).toContain('CATALYST_STATE_DIR: /var/lib/catalyst/panel');
    expect(COMPOSE).toContain('catalyst-panel-data:/var/lib/catalyst/panel');
    expect(COMPOSE).toMatch(/catalyst-panel-data:\s*\n\s*driver: local/);
  });

  it('proxies /health instead of answering it with the SPA fallback', () => {
    const healthBlock = NGINX.match(/location = \/health \{[\s\S]*?\n {4}\}/)?.[0];
    expect(healthBlock).toBeDefined();
    expect(healthBlock).toContain('proxy_pass http://backend:${BACKEND_UPSTREAM_PORT}');
    expect(healthBlock).toContain('no-store');
    // The exact-match location must come before the catch-all fallback.
    expect(NGINX.indexOf('location = /health')).toBeLessThan(
      NGINX.indexOf('location / {'),
    );
  });

  it('reports the running version from /health so the dialog can verify it', () => {
    expect(HEALTH_SOURCE).toMatch(
      /status: "ok"[\s\S]{0,200}version: deps\.version\(\)/,
    );
    expect(SERVER_SOURCE).toContain('version: () => getCurrentVersion()');
    expect(SERVER_SOURCE).toContain('required: ["status", "redis", "version"]');
  });
});
