import 'dotenv/config';
import { describe, it, expect, afterAll } from 'vitest';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { AlertService } from '../services/alert-service.js';
import { WebhookService } from '../services/webhook-service.js';
import { config } from '../config.js';

/**
 * Regression for audit finding 20: the active-alert dedupe was a racy
 * findFirst→create with no DB guard, and duplicate alert creation must be
 * suppressed atomically under concurrent workers. Regression for finding 17:
 * SystemSetting only accepts known concern ids and the webhook HMAC secret has
 * its own column (migrated from the overloaded smtpPassword field).
 */
const loggerStub: any = {
  child: () => loggerStub,
  info: () => {},
  warn: () => {},
  debug: () => {},
  error: () => {},
};

let alertIds: string[] = [];
let previousWebhooks: any = null;
let hadWebhooks = false;

afterAll(async () => {
  if (alertIds.length) {
    await prisma.alert.deleteMany({ where: { id: { in: alertIds } } }).catch(() => {});
    alertIds = [];
  }
  await prisma.systemSetting.deleteMany({ where: { id: 'arbitrary-test' } }).catch(() => {});
  if (hadWebhooks && previousWebhooks) {
    await prisma.systemSetting
      .update({
        where: { id: 'webhooks' },
        data: {
          smtpPassword: previousWebhooks.smtpPassword,
          smtpHost: previousWebhooks.smtpHost,
          webhookSecret: previousWebhooks.webhookSecret,
        },
      })
      .catch(() => {});
  } else {
    await prisma.systemSetting.delete({ where: { id: 'webhooks' } }).catch(() => {});
  }
});

describe('active alert database dedupe guard', () => {
  it('rejects a second unresolved alert with the same rule/target/type/title', async () => {
    const rule = await prisma.alertRule.create({
      data: {
        name: `dedupe-rule-${nanoid(6)}`,
        type: 'server_crashed',
        target: 'global',
        conditions: {},
        actions: {},
      },
    });
    const key = {
      ruleId: rule.id,
      type: 'server_crashed',
      title: `Server Crash ${nanoid(6)}`,
    };
    try {
      const first = await prisma.alert.create({
        data: { ...key, severity: 'critical', message: 'crashed', resolved: false },
      });
      alertIds.push(first.id);
      await expect(
        prisma.alert.create({
          data: { ...key, severity: 'critical', message: 'crashed again', resolved: false },
        }),
      ).rejects.toMatchObject({ code: 'P2002' });

      // Once resolved, a new alert for the same key is allowed.
      await prisma.alert.update({
        where: { id: first.id },
        data: { resolved: true, resolvedAt: new Date() },
      });
      const second = await prisma.alert.create({
        data: { ...key, severity: 'critical', message: 'crashed again', resolved: false },
      });
      alertIds.push(second.id);
      expect(second.id).not.toBe(first.id);
    } finally {
      await prisma.alert.deleteMany({ where: { ruleId: rule.id } }).catch(() => {});
      await prisma.alertRule.delete({ where: { id: rule.id } }).catch(() => {});
      alertIds = [];
    }
  });

  it('createAlert suppresses a P2002 race instead of throwing', async () => {
    const service = new AlertService(prisma, loggerStub);
    const originalPrisma = (service as any).prisma;
    (service as any).prisma = {
      alert: {
        findFirst: async () => null,
        create: async () => {
          const err: any = new Error('unique');
          err.code = 'P2002';
          throw err;
        },
      },
    };
    try {
      const result = await service.createAlert({
        type: 'custom',
        severity: 'warning',
        title: 'race',
        message: 'race',
      });
      expect(result).toBeUndefined();
    } finally {
      (service as any).prisma = originalPrisma;
    }
  });
});

describe('SystemSetting row constraints and webhook secret column', () => {
  it('rejects an arbitrary SystemSetting id', async () => {
    await expect(
      prisma.systemSetting.create({ data: { id: 'arbitrary-test' } }),
    ).rejects.toThrow();
  });

  it('migrates a legacy webhook secret from smtpPassword into webhookSecret', async () => {
    const existing = await prisma.systemSetting.findUnique({ where: { id: 'webhooks' } });
    hadWebhooks = Boolean(existing);
    previousWebhooks = existing;
    const legacySecret = `legacy-${nanoid(16)}`;
    if (existing) {
      await prisma.systemSetting.update({
        where: { id: 'webhooks' },
        data: { webhookSecret: null, smtpPassword: legacySecret },
      });
    } else {
      await prisma.systemSetting.create({
        data: { id: 'webhooks', smtpPassword: legacySecret },
      });
    }

    const previousConfigSecret = config.webhook.secret;
    config.webhook.secret = '';
    try {
      const service = new WebhookService(prisma, loggerStub);
      const secret = await (service as any).ensureSecret();
      expect(secret).toBe(legacySecret);
      const row = await prisma.systemSetting.findUniqueOrThrow({
        where: { id: 'webhooks' },
        omit: { smtpPassword: false, webhookSecret: false },
      });
      expect(row.webhookSecret).toBe(legacySecret);
      expect(row.smtpPassword).toBeNull();
    } finally {
      config.webhook.secret = previousConfigSecret;
    }
  });
});
