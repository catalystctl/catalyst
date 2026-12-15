/**
 * Authenticator issuer regressions.
 *
 * New TOTP enrollments must use the configured panel name (Admin > Theme),
 * falling back to APP_NAME and then "Catalyst" exactly like account emails.
 * Per-request `issuer` overrides must keep winning, and existing two-factor
 * rows must never be rewritten by auth initialization.
 */
import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '../generated/prisma/client.js';
import { PrismaPg } from '@prisma/adapter-pg';
import { hashPassword } from 'better-auth/crypto';
import { nanoid } from 'nanoid';
import {
  auth,
  initAuth,
  refreshTotpIssuer,
  resolveTotpIssuer,
} from '../auth.js';

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter, log: ['error'] });

const password = `Xk9#mVq2!${nanoid(16)}Lp`;
const suffix = nanoid(8).toLowerCase();

let savedAppName: string | undefined;
let existingTheme: Awaited<ReturnType<typeof prisma.themeSettings.findUnique>> = null;
const createdUserIds: string[] = [];

async function createUser() {
  const idSuffix = nanoid(8).toLowerCase();
  const email = `test-2fa-issuer-${idSuffix}@example.com`;
  const user = await prisma.user.create({
    data: {
      id: `test-2fa-issuer-${idSuffix}`,
      email,
      username: `tfissuer${idSuffix}`,
      name: 'Issuer Test',
      emailVerified: true,
    },
  });
  createdUserIds.push(user.id);
  await prisma.account.create({
    data: {
      id: `test-2fa-issuer-acct-${idSuffix}`,
      userId: user.id,
      accountId: user.id,
      providerId: 'credential',
      password: await hashPassword(password),
    },
  });
  return { userId: user.id, email };
}

async function enableTwoFactor(email: string, issuer?: string) {
  const signIn = await auth.api.signInEmail({
    body: { email, password },
    asResponse: true,
    returnHeaders: true,
  });
  const setCookie = signIn.headers.get('set-cookie');
  expect(setCookie).toBeTruthy();

  const api = auth.api as unknown as Record<string, (args: any) => Promise<any>>;
  const result = await api.enableTwoFactor({
    body: { password, ...(issuer ? { issuer } : {}) },
    headers: new Headers({ cookie: setCookie as string }),
  });
  expect(result?.totpURI).toBeTruthy();
  return new URL(result.totpURI as string);
}

describe('two-factor authenticator issuer', () => {
  beforeAll(async () => {
    savedAppName = process.env.APP_NAME;
    existingTheme = await prisma.themeSettings.findUnique({ where: { id: 'default' } });
    initAuth();
  });

  afterAll(async () => {
    if (savedAppName === undefined) delete process.env.APP_NAME;
    else process.env.APP_NAME = savedAppName;

    if (existingTheme) {
      await prisma.themeSettings.upsert({
        where: { id: 'default' },
        update: { panelName: existingTheme.panelName },
        create: { id: 'default', panelName: existingTheme.panelName },
      });
    } else {
      await prisma.themeSettings.deleteMany({ where: { id: 'default' } });
    }

    for (const userId of createdUserIds) {
      await prisma.twoFactor.deleteMany({ where: { userId } }).catch(() => {});
      await prisma.account.deleteMany({ where: { userId } }).catch(() => {});
      await prisma.user.delete({ where: { id: userId } }).catch(() => {});
    }
  });

  it('resolves the issuer as theme panel name, then APP_NAME, then Catalyst', () => {
    process.env.APP_NAME = 'Env Panel';
    expect(resolveTotpIssuer('  Theme Panel  ')).toBe('Theme Panel');
    expect(resolveTotpIssuer(null)).toBe('Env Panel');
    expect(resolveTotpIssuer('')).toBe('Env Panel');

    delete process.env.APP_NAME;
    expect(resolveTotpIssuer(null)).toBe('Catalyst');
    expect(resolveTotpIssuer('Theme Panel')).toBe('Theme Panel');
  });

  it('uses the configured panel name for new enrollments', async () => {
    process.env.APP_NAME = 'Catalyst';
    await prisma.themeSettings.upsert({
      where: { id: 'default' },
      update: { panelName: `Acme Identity ${suffix}` },
      create: { id: 'default', panelName: `Acme Identity ${suffix}` },
    });

    const { email } = await createUser();
    const uri = await enableTwoFactor(email);

    expect(uri.searchParams.get('issuer')).toBe(`Acme Identity ${suffix}`);
    expect(decodeURIComponent(uri.pathname)).toContain(`Acme Identity ${suffix}`);
  });

  it('falls back to APP_NAME when no theme row exists', async () => {
    process.env.APP_NAME = 'Env Only Panel';
    await prisma.themeSettings.deleteMany({ where: { id: 'default' } });

    const { email } = await createUser();
    const uri = await enableTwoFactor(email);

    expect(uri.searchParams.get('issuer')).toBe('Env Only Panel');
  });

  it('falls back to Catalyst when neither theme nor APP_NAME is set', async () => {
    delete process.env.APP_NAME;
    await prisma.themeSettings.deleteMany({ where: { id: 'default' } });

    const { email } = await createUser();
    const uri = await enableTwoFactor(email);

    expect(uri.searchParams.get('issuer')).toBe('Catalyst');
  });

  it('preserves an explicit per-enrollment issuer override', async () => {
    process.env.APP_NAME = 'Catalyst';
    await prisma.themeSettings.upsert({
      where: { id: 'default' },
      update: { panelName: `Acme Identity ${suffix}` },
      create: { id: 'default', panelName: `Acme Identity ${suffix}` },
    });

    const { email } = await createUser();
    const uri = await enableTwoFactor(email, 'Intentional Override');

    expect(uri.searchParams.get('issuer')).toBe('Intentional Override');
  });

  it('does not modify existing authenticator enrollments', async () => {
    const { userId } = await createUser();
    const row = await prisma.twoFactor.create({
      data: {
        id: `test-2fa-existing-${suffix}`,
        userId,
        secret: 'existing-encrypted-secret',
        backupCodes: 'existing-encrypted-backup-codes',
        verified: true,
      },
    });
    const before = await prisma.twoFactor.findUnique({ where: { id: row.id } });

    await refreshTotpIssuer();
    initAuth();

    const after = await prisma.twoFactor.findUnique({ where: { id: row.id } });
    expect(after).toEqual(before);
  });
});