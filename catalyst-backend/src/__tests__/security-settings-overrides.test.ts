/**
 * Regression (#453): the rate-limit override flags
 * (`DISABLE_RATE_LIMIT`, `BENCHMARK_DISABLE_RATE_LIMIT`, `BENCHMARK_FAIR`)
 * used to early-return `{...DEFAULT_SECURITY_SETTINGS, <inflated limits>}`,
 * which silently reset every policy field the override does not touch.
 *
 * The two that matter: `auditRetentionDays` (the daily pruner in
 * services/audit-retention.ts deletes anything older than the value it reads,
 * so a configured 365-day window collapsed to the shipped 90 days) and
 * `registrationEnabled` (a deployment that disabled open self-registration
 * could be re-opened by a diagnostic flag).
 *
 * These tests pin the contract: an override inflates the throttle layer ONLY,
 * on top of the stored row, and the settings cache keeps the real policy.
 */
import 'dotenv/config';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import type pino from 'pino';

import { prisma } from '../db.js';
import { invalidateConfig } from '../lib/config-cache.js';
import {
  DEFAULT_SECURITY_SETTINGS,
  RATE_LIMIT_TIME_WINDOWS_MS,
  SECURITY_SETTING_ID,
  getSecuritySettings,
} from '../services/mailer.js';
import { startAuditRetention } from '../services/audit-retention.js';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/** Every flag/value pair that turns the override on. */
const OVERRIDE_CASES: Array<[string, string]> = [
  ['DISABLE_RATE_LIMIT', '1'],
  ['DISABLE_RATE_LIMIT', 'true'],
  ['BENCHMARK_DISABLE_RATE_LIMIT', '1'],
  ['BENCHMARK_DISABLE_RATE_LIMIT', 'true'],
  ['BENCHMARK_FAIR', '1'],
  ['BENCHMARK_FAIR', 'true'],
];

const OVERRIDE_FLAGS = ['DISABLE_RATE_LIMIT', 'BENCHMARK_DISABLE_RATE_LIMIT', 'BENCHMARK_FAIR'];

/** Exactly the fields the override is allowed to replace. */
const INFLATED = {
  authRateLimitMax: 1_000_000,
  authRateLimitWindowMs: RATE_LIMIT_TIME_WINDOWS_MS.minute,
  fileRateLimitMax: 1_000_000,
  fileRateLimitWindowMs: RATE_LIMIT_TIME_WINDOWS_MS.minute,
  consoleRateLimitMax: 1_000_000,
  consoleRateLimitWindowMs: RATE_LIMIT_TIME_WINDOWS_MS.minute,
  agentMessageMax: 1_000_000,
  agentMetricsMax: 1_000_000,
  serverMetricsMax: 1_000_000,
  fileTunnelRateLimitMax: 1_000_000,
  fileTunnelRateLimitWindowMs: RATE_LIMIT_TIME_WINDOWS_MS.minute,
  fileTunnelMaxPendingPerNode: 500,
  fileTunnelConcurrentMax: 100,
};

/**
 * A stored row whose every field differs from the shipped default, so a
 * fallback to `DEFAULT_SECURITY_SETTINGS` is always observable.
 */
const STORED_ROW = {
  auditRetentionDays: 365,
  registrationEnabled: true,
  requireEmailVerification: false,
  sftpPermanentTokensEnabled: true,
  lockoutMaxAttempts: 9,
  lockoutWindowMinutes: 45,
  lockoutDurationMinutes: 60,
  maxBufferMb: 77,
  consoleOutputLinesMax: 1234,
  consoleOutputByteLimitBytes: 128 * 1024,
  fileTunnelMaxUploadMb: 25,
  // Throttle layer: deliberately tiny so inflation is visible.
  authRateLimitMax: 7,
  authRateLimitWindowMs: RATE_LIMIT_TIME_WINDOWS_MS.second,
  fileRateLimitMax: 8,
  fileRateLimitWindowMs: RATE_LIMIT_TIME_WINDOWS_MS.second,
  consoleRateLimitMax: 9,
  consoleRateLimitWindowMs: RATE_LIMIT_TIME_WINDOWS_MS.second,
  agentMessageMax: 10,
  agentMetricsMax: 11,
  serverMetricsMax: 12,
  fileTunnelRateLimitMax: 13,
  fileTunnelRateLimitWindowMs: RATE_LIMIT_TIME_WINDOWS_MS.second,
  fileTunnelMaxPendingPerNode: 3,
  fileTunnelConcurrentMax: 2,
};

/** The policy fields (everything the override must NOT touch). */
const STORED_POLICY = {
  auditRetentionDays: 365,
  registrationEnabled: true,
  requireEmailVerification: false,
  sftpPermanentTokensEnabled: true,
  lockoutMaxAttempts: 9,
  lockoutWindowMinutes: 45,
  lockoutDurationMinutes: 60,
  maxBufferMb: 77,
  consoleOutputLinesMax: 1234,
  consoleOutputByteLimitBytes: 128 * 1024,
  fileTunnelMaxUploadMb: 25,
};

type SecurityRow = Record<string, unknown>;

/** The operator's row before this suite ran, restored in afterAll. */
let originalRow: SecurityRow | null = null;
const originalEnv = new Map<string, string | undefined>();

function clearOverrides(): void {
  for (const flag of OVERRIDE_FLAGS) delete process.env[flag];
  delete process.env.REGISTRATION_ENABLED;
}

async function dropSecurityRow(): Promise<void> {
  await prisma.systemSetting.deleteMany({ where: { id: SECURITY_SETTING_ID } });
  await invalidateConfig('security');
}

async function seedSecurityRow(data: SecurityRow): Promise<void> {
  await prisma.systemSetting.create({ data: { id: SECURITY_SETTING_ID, ...data } });
  await invalidateConfig('security');
}

beforeAll(async () => {
  originalRow = (await prisma.systemSetting.findUnique({
    where: { id: SECURITY_SETTING_ID },
  })) as SecurityRow | null;
  for (const flag of [...OVERRIDE_FLAGS, 'REGISTRATION_ENABLED']) {
    originalEnv.set(flag, process.env[flag]);
  }
});

beforeEach(async () => {
  clearOverrides();
  await dropSecurityRow();
});

afterEach(async () => {
  clearOverrides();
  await dropSecurityRow();
});

afterAll(async () => {
  clearOverrides();
  for (const [flag, value] of originalEnv) {
    if (value === undefined) delete process.env[flag];
    else process.env[flag] = value;
  }
  // Leave the panel exactly as we found it.
  await prisma.systemSetting.deleteMany({ where: { id: SECURITY_SETTING_ID } });
  if (originalRow) {
    const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...rest } = originalRow;
    await prisma.systemSetting.create({ data: { id: SECURITY_SETTING_ID, ...rest } });
  }
  await invalidateConfig('security');
  const restored = await prisma.systemSetting.findUnique({ where: { id: SECURITY_SETTING_ID } });
  if (originalRow === null ? restored !== null : restored === null) {
    throw new Error('security-settings suite did not restore the singleton security row');
  }
});

describe('getSecuritySettings rate-limit overrides', () => {
  it.each(OVERRIDE_CASES)(
    '%s=%s inflates throttles but keeps the stored policy',
    async (flag, value) => {
      await seedSecurityRow(STORED_ROW);
      process.env[flag] = value;

      const settings = await getSecuritySettings();

      // The override still does its job.
      expect(settings).toMatchObject(INFLATED);
      // ...and nothing else moved.
      expect(settings).toMatchObject(STORED_POLICY);
      expect(settings.auditRetentionDays).toBe(365);
      expect(settings.auditRetentionDays).not.toBe(DEFAULT_SECURITY_SETTINGS.auditRetentionDays);
      expect(settings.registrationEnabled).toBe(true);
      expect(settings.registrationEnabled).not.toBe(DEFAULT_SECURITY_SETTINGS.registrationEnabled);
      // No field is dropped by the merge.
      expect(Object.keys(settings).sort()).toEqual(Object.keys(DEFAULT_SECURITY_SETTINGS).sort());
    },
  );

  it.each(OVERRIDE_CASES)(
    '%s=%s keeps a stored registrationEnabled=false',
    async (flag, value) => {
      await seedSecurityRow({
        auditRetentionDays: 365,
        registrationEnabled: false,
        requireEmailVerification: true,
        authRateLimitMax: 7,
      });
      process.env[flag] = value;

      const settings = await getSecuritySettings();

      expect(settings.registrationEnabled).toBe(false);
      expect(settings.auditRetentionDays).toBe(365);
      expect(settings.authRateLimitMax).toBe(1_000_000);
    },
  );

  it.each(OVERRIDE_CASES)(
    '%s=%s falls back to the shipped defaults when no row exists',
    async (flag, value) => {
      process.env[flag] = value;

      const settings = await getSecuritySettings();

      expect(settings).toEqual({ ...DEFAULT_SECURITY_SETTINGS, ...INFLATED });
    },
  );

  it('returns the shipped defaults when no row and no override exist', async () => {
    const settings = await getSecuritySettings();

    expect(settings).toEqual(DEFAULT_SECURITY_SETTINGS);
  });

  it('returns the stored row untouched when no override is set', async () => {
    await seedSecurityRow(STORED_ROW);

    const settings = await getSecuritySettings();

    expect(settings).toEqual({ ...DEFAULT_SECURITY_SETTINGS, ...STORED_ROW });
  });

  it('ignores flag values that are not 1 or true', async () => {
    await seedSecurityRow(STORED_ROW);
    process.env.DISABLE_RATE_LIMIT = '0';
    process.env.BENCHMARK_DISABLE_RATE_LIMIT = 'TRUE';
    process.env.BENCHMARK_FAIR = 'yes';

    const settings = await getSecuritySettings();

    expect(settings.authRateLimitMax).toBe(7);
    expect(settings.auditRetentionDays).toBe(365);
  });

  it('never caches the inflated values', async () => {
    await seedSecurityRow(STORED_ROW);
    process.env.DISABLE_RATE_LIMIT = 'true';

    expect((await getSecuritySettings()).authRateLimitMax).toBe(1_000_000);

    // Flag off, cache still warm: the cached entry must hold the real policy.
    delete process.env.DISABLE_RATE_LIMIT;
    const settings = await getSecuritySettings();

    expect(settings.authRateLimitMax).toBe(7);
    expect(settings.auditRetentionDays).toBe(365);
    expect(settings.registrationEnabled).toBe(true);
  });

  it('still honours the REGISTRATION_ENABLED deployment switch under an override', async () => {
    await seedSecurityRow({ auditRetentionDays: 365, registrationEnabled: false });
    process.env.DISABLE_RATE_LIMIT = '1';
    process.env.REGISTRATION_ENABLED = 'true';

    const settings = await getSecuritySettings();

    expect(settings.registrationEnabled).toBe(true);
    expect(settings.auditRetentionDays).toBe(365);
  });
});

describe('audit retention under a rate-limit override', () => {
  it('prunes on the stored window, not the shipped default', async () => {
    await seedSecurityRow({ auditRetentionDays: 365 });
    process.env.DISABLE_RATE_LIMIT = 'true';

    // A stub client: the pruner only needs the cutoff it passes to findMany.
    let cutoff: Date | null = null;
    const stubPrisma = {
      auditLog: {
        findMany: async (args: { where?: { timestamp?: { lt?: Date } } }) => {
          cutoff = args?.where?.timestamp?.lt ?? null;
          return [];
        },
        deleteMany: async () => ({ count: 0 }),
      },
    } as unknown as PrismaClient;

    const stubLogger = {
      child: () => stubLogger,
      warn: () => {},
      info: () => {},
      error: () => {},
    } as unknown as pino.Logger;

    const timer = startAuditRetention(stubPrisma, stubLogger);
    try {
      const deadline = Date.now() + 10_000;
      while (cutoff === null && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(cutoff).not.toBeNull();

      const cutoffMs = (cutoff as unknown as Date).getTime();
      const storedWindow = Date.now() - 365 * ONE_DAY_MS;
      // Within a minute of the configured 365-day window...
      expect(cutoffMs).toBeGreaterThan(storedWindow - 60_000);
      expect(cutoffMs).toBeLessThanOrEqual(storedWindow + 60_000);
      // ...and nowhere near the shipped 90-day default the bug fell back to.
      expect(cutoffMs).toBeLessThan(Date.now() - 90 * ONE_DAY_MS);
    } finally {
      clearInterval(timer);
    }
  });
});
