/**
 * Regression (audit 01-backend-security #9): SMTP, OIDC, database-host and
 * plugin password secrets are encrypted at rest (legacy rows backfilled),
 * decrypted only at use, and API responses return a constant mask instead of
 * a partial plaintext prefix.
 */
import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify from 'fastify';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { adminRoutes } from '../routes/admin.js';
import { upsertSmtpSettings } from '../services/mailer.js';
import {
  SECRET_MASK,
  decryptAtRest,
  decryptPluginConfigSecrets,
  encryptAtRest,
  encryptPluginConfigSecrets,
  isEncryptedSecret,
  migratePlaintextSecretsAtRest,
  pluginConfigHasPlaintextSecret,
} from '../lib/secrets-at-rest.js';

let currentUser: { userId: string; permissions: string[] } = { userId: '', permissions: [] };

function buildAdminApp() {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: any) => {
    request.user = {
      userId: currentUser.userId,
      email: 'secrets-admin@example.com',
      username: 'secrets-admin',
      permissions: currentUser.permissions,
    };
  });
  app.decorate('wsGateway', {
    pushToAdminSubscribers: () => {},
    pushToGlobalSubscribers: () => {},
  } as any);
  app.register(adminRoutes, { prefix: '/api/admin' });
  return app;
}

let adminUserId = '';
let previousThemeRow: any = null;
const createdHostIds: string[] = [];

beforeAll(async () => {
  await prisma.user.deleteMany({ where: { email: { startsWith: 'secrets-admin-' } } });
  const admin = await prisma.user.create({
    data: {
      email: `secrets-admin-${nanoid(8)}@example.com`,
      username: `secadmin${nanoid(6)}`,
      name: 'secrets admin',
      emailVerified: true,
    },
  });
  adminUserId = admin.id;
  currentUser = { userId: adminUserId, permissions: ['admin.write'] };
  previousThemeRow = await prisma.themeSettings.findUnique({ where: { id: 'default' } });
});

afterAll(async () => {
  await prisma.systemSetting.deleteMany({ where: { id: 'smtp' } }).catch(() => {});
  if (createdHostIds.length) {
    await prisma.databaseHost.deleteMany({ where: { id: { in: createdHostIds } } }).catch(() => {});
  }
  if (previousThemeRow) {
    await prisma.themeSettings.update({
      where: { id: 'default' },
      data: { metadata: previousThemeRow.metadata as any },
    }).catch(() => {});
  } else {
    await prisma.themeSettings.deleteMany({ where: { id: 'default' } }).catch(() => {});
  }
  if (adminUserId) await prisma.user.delete({ where: { id: adminUserId } }).catch(() => {});
});

describe('at-rest secret helpers', () => {
  it('encrypts with the v1 envelope and decrypts plaintext/legacy values', () => {
    const enc = encryptAtRest('super-secret') as string;
    expect(isEncryptedSecret(enc)).toBe(true);
    expect(enc).not.toContain('super-secret');
    expect(decryptAtRest(enc)).toBe('super-secret');
    expect(decryptAtRest('legacy-plain')).toBe('legacy-plain');
    expect(encryptAtRest(null)).toBeNull();
    expect(encryptAtRest(enc)).toBe(enc);
  });

  it('encrypts password-typed plugin config fields only', () => {
    const schema = {
      token: { type: 'password', default: '' },
      region: { type: 'string', default: 'us' },
    };
    const stored = encryptPluginConfigSecrets(schema, {
      token: 'ghp_live',
      region: 'us',
    });
    expect(isEncryptedSecret(stored.token)).toBe(true);
    expect(stored.region).toBe('us');
    expect(pluginConfigHasPlaintextSecret(schema, stored)).toBe(false);
    expect(decryptPluginConfigSecrets(schema, stored)).toEqual({
      token: 'ghp_live',
      region: 'us',
    });
  });
});

describe('SMTP password at rest', () => {
  it('stores an encrypted password and never returns a plaintext prefix', async () => {
    await upsertSmtpSettings({
      host: 'smtp.example.com',
      port: 587,
      username: 'mailer',
      password: 'smtp-super-secret',
      from: 'noreply@example.com',
      replyTo: null,
      secure: false,
      requireTls: true,
      pool: false,
      maxConnections: null,
      maxMessages: null,
    } as any);
    const row = await prisma.systemSetting.findUnique({
      where: { id: 'smtp' },
      select: { smtpPassword: true },
    });
    expect(isEncryptedSecret(row?.smtpPassword)).toBe(true);
    expect(row?.smtpPassword).not.toContain('smtp-super-secret');
    expect(decryptAtRest(row?.smtpPassword)).toBe('smtp-super-secret');

    const app = buildAdminApp();
    const getRes = await app.inject({ method: 'GET', url: '/api/admin/smtp' });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().data.password).toBe(SECRET_MASK);
    expect(getRes.body).not.toContain('smtp-super-secret');

    // Resaving the mask preserves the stored (decrypted-then-encrypted) secret.
    const putRes = await app.inject({
      method: 'PUT',
      url: '/api/admin/smtp',
      payload: {
        host: 'smtp.example.com',
        port: 587,
        username: 'mailer',
        password: SECRET_MASK,
        from: 'noreply@example.com',
        requireTls: true,
      },
    });
    expect(putRes.statusCode).toBe(200);
    const after = await prisma.systemSetting.findUnique({
      where: { id: 'smtp' },
      select: { smtpPassword: true },
    });
    expect(isEncryptedSecret(after?.smtpPassword)).toBe(true);
    expect(decryptAtRest(after?.smtpPassword)).toBe('smtp-super-secret');
    await app.close();
    expect(getRes.body).not.toContain('smtp-');
  });
});

describe('OIDC client secret at rest and masking', () => {
  it('encrypts on write and returns the constant mask (never a 4-char prefix)', async () => {
    const app = buildAdminApp();
    const patchRes = await app.inject({
      method: 'PATCH',
      url: '/api/admin/oidc-config',
      payload: {
        whmcs: {
          clientId: 'test-client-id',
          clientSecret: 'oidc-super-secret-value',
          discoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
        },
      },
    });
    expect(patchRes.statusCode).toBe(200);

    const theme = await prisma.themeSettings.findUnique({ where: { id: 'default' } });
    const meta = theme?.metadata as any;
    const storedSecret = meta?.oidcProviders?.whmcs?.clientSecret;
    expect(isEncryptedSecret(storedSecret)).toBe(true);
    expect(storedSecret).not.toContain('oidc-super-secret-value');
    expect(decryptAtRest(storedSecret)).toBe('oidc-super-secret-value');

    const getOidc = await app.inject({ method: 'GET', url: '/api/admin/oidc-config' });
    expect(getOidc.statusCode).toBe(200);
    expect(getOidc.json().data.whmcs.clientSecret).toBe(SECRET_MASK);
    expect(getOidc.body).not.toContain('oidc');

    const getTheme = await app.inject({ method: 'GET', url: '/api/admin/theme-settings' });
    expect(getTheme.statusCode).toBe(200);
    expect(getTheme.json().data.metadata.oidcProviders.whmcs.clientSecret).toBe(SECRET_MASK);
    expect(getTheme.body).not.toContain('oidc-super-secret');

    // Resending the mask keeps the stored encrypted secret.
    const repatch = await app.inject({
      method: 'PATCH',
      url: '/api/admin/oidc-config',
      payload: { whmcs: { clientSecret: SECRET_MASK } },
    });
    expect(repatch.statusCode).toBe(200);
    const theme2 = await prisma.themeSettings.findUnique({ where: { id: 'default' } });
    const secret2 = (theme2?.metadata as any)?.oidcProviders?.whmcs?.clientSecret;
    expect(decryptAtRest(secret2)).toBe('oidc-super-secret-value');
    await app.close();
  });
});

describe('database host password at rest', () => {
  it('encrypts on create and preserves the secret when updated with a mask', async () => {
    const app = buildAdminApp();
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/admin/database-hosts',
      payload: {
        name: `test-sec-host-${nanoid(6)}`,
        host: 'db.example.com',
        port: 3306,
        username: 'dbadmin',
        password: 'db-super-secret',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const hostId = createRes.json().data.id;
    createdHostIds.push(hostId);
    const row = await prisma.databaseHost.findUnique({ where: { id: hostId }, omit: { password: false } });
    expect(isEncryptedSecret(row?.password)).toBe(true);
    expect(row?.password).not.toContain('db-super-secret');
    expect(decryptAtRest(row?.password)).toBe('db-super-secret');

    const updateRes = await app.inject({
      method: 'PUT',
      url: `/api/admin/database-hosts/${hostId}`,
      payload: { password: SECRET_MASK },
    });
    expect(updateRes.statusCode).toBe(200);
    const after = await prisma.databaseHost.findUnique({ where: { id: hostId }, omit: { password: false } });
    expect(isEncryptedSecret(after?.password)).toBe(true);
    expect(decryptAtRest(after?.password)).toBe('db-super-secret');
    await app.close();
  });
});

describe('legacy plaintext backfill migration', () => {
  it('encrypts existing plaintext rows and is idempotent', async () => {
    await prisma.systemSetting.upsert({
      where: { id: 'smtp' },
      create: { id: 'smtp', smtpPassword: 'legacy-smtp-plain' },
      update: { smtpPassword: 'legacy-smtp-plain' },
    });
    const host = await prisma.databaseHost.create({
      data: {
        name: `test-sec-legacy-host-${nanoid(6)}`,
        host: 'legacy-db.example.com',
        port: 3306,
        username: 'legacy',
        password: 'legacy-db-plain',
      },
    });
    createdHostIds.push(host.id);
    const existingTheme = await prisma.themeSettings.findUnique({ where: { id: 'default' } });
    const existingMeta = ((existingTheme?.metadata as any) ?? {}) as Record<string, any>;
    await prisma.themeSettings.upsert({
      where: { id: 'default' },
      create: {
        id: 'default',
        metadata: { oidcProviders: { whmcs: { clientSecret: 'legacy-oidc-plain' } } },
      },
      update: {
        metadata: {
          ...existingMeta,
          oidcProviders: {
            ...(existingMeta.oidcProviders ?? {}),
            whmcs: { clientSecret: 'legacy-oidc-plain' },
          },
        },
      },
    });

    const first = await migratePlaintextSecretsAtRest(prisma);
    expect(first.smtp).toBeGreaterThanOrEqual(1);
    expect(first.databaseHosts).toBeGreaterThanOrEqual(1);
    expect(first.oidc).toBeGreaterThanOrEqual(1);

    const smtpRow = await prisma.systemSetting.findUnique({ where: { id: 'smtp' }, omit: { smtpPassword: false } });
    expect(isEncryptedSecret(smtpRow?.smtpPassword)).toBe(true);
    expect(decryptAtRest(smtpRow?.smtpPassword)).toBe('legacy-smtp-plain');
    const hostRow = await prisma.databaseHost.findUnique({ where: { id: host.id }, omit: { password: false } });
    expect(isEncryptedSecret(hostRow?.password)).toBe(true);
    expect(decryptAtRest(hostRow?.password)).toBe('legacy-db-plain');
    const theme = await prisma.themeSettings.findUnique({ where: { id: 'default' } });
    const oidcSecret = (theme?.metadata as any)?.oidcProviders?.whmcs?.clientSecret;
    expect(isEncryptedSecret(oidcSecret)).toBe(true);
    expect(decryptAtRest(oidcSecret)).toBe('legacy-oidc-plain');

    const second = await migratePlaintextSecretsAtRest(prisma);
    expect(second).toEqual({ smtp: 0, oidc: 0, databaseHosts: 0 });
  });
});
