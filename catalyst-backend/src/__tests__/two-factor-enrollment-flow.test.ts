/**
 * Two-Factor Enrollment Flow — GitHub #398 regression.
 *
 * better-auth's `/two-factor/enable` only *stages* a TOTP secret: the user
 * stays `twoFactorEnabled: false` and the `twoFactor` row stays
 * `verified: false` until `/two-factor/verify-totp` verifies a code from the
 * authenticator. The panel used to report success right after `enable`, so
 * accounts were never actually enrolled and sign-ins never prompted.
 *
 * This suite pins the server contract the profile page now follows:
 *   1. after enable the account is still visibly unenrolled,
 *   2. a wrong code is rejected and does not enroll,
 *   3. a valid code activates the second factor, and
 *   4. a fresh, untrusted sign-in then requires the second factor and can be
 *      completed with a TOTP code.
 */
import 'dotenv/config';
import { createHmac } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '../generated/prisma/client.js';
import { PrismaPg } from '@prisma/adapter-pg';
import { auth, initAuth } from '../auth.js';
import { hashPassword } from 'better-auth/crypto';
import { nanoid } from 'nanoid';

// Prisma v7: pass config directly to avoid instanceof mismatch in hoisted pnpm layouts
const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });

const prisma = new PrismaClient({
  adapter,
  log: ['error'],
});

const password = `Xk9#mVq2!${nanoid(16)}Lp`;

// ── Minimal RFC 6238 TOTP (sha1 / 6 digits / 30 s) ──────────────────────
// Hand-rolled so the suite depends only on node:crypto — the secret below is
// the one better-auth generated and returned in the otpauth:// URI.
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = '';
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) continue;
    bits += index.toString(2).padStart(5, '0');
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  return Buffer.from(bytes);
}

function generateTotp(secret: string, at: number = Date.now()): string {
  const counter = Buffer.alloc(8);
  const steps = Math.floor(at / 1000 / 30);
  counter.writeUInt32BE(Math.floor(steps / 2 ** 32), 0);
  counter.writeUInt32BE(steps >>> 0, 4);
  const hmac = createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return (binary % 1_000_000).toString().padStart(6, '0');
}

/** Pull `secret=` out of the otpauth:// URI better-auth returns from enable. */
function secretFromTotpUri(totpUri: string): string {
  const secret = new URL(totpUri).searchParams.get('secret');
  expect(secret, 'otpauth URI must carry a secret').toBeTruthy();
  return secret as string;
}

const twoFactorApi = () => auth.api as unknown as Record<string, (args: any) => Promise<any>>;

/**
 * Build a request `cookie` header from a response's Set-Cookie list. Node's
 * `headers.get('set-cookie')` concatenates whole Set-Cookie values (with their
 * attributes) into one string, which a server cannot parse back into cookies.
 */
function cookieHeader(response: Response): string {
  const values = response.headers.getSetCookie?.() ?? [];
  return values.map((value) => value.split(';')[0]).join('; ');
}

describe('Two-Factor Enrollment Flow (GitHub #398)', () => {
  let userId: string;
  let accountId: string;
  let email: string;
  let sessionCookie: string;
  let secret: string;

  const signIn = () =>
    auth.api.signInEmail({
      body: { email, password },
      asResponse: true,
      returnHeaders: true,
    } as any) as unknown as Promise<Response>;

  /** The JSON body of a sign-in response (better-auth returns a union type). */
  const readSignInBody = async (response: Response) =>
    (await response.json()) as {
      user?: { id: string };
      twoFactorRedirect?: boolean;
    };

  beforeAll(async () => {
    // Several sign-ins per test file would otherwise trip the /sign-in/email
    // rate-limit rule (5 per minute) in shared CI databases.
    process.env.DISABLE_RATE_LIMIT = '1';
    initAuth();

    const hashed = await hashPassword(password);
    email = `test-2fa-flow-${nanoid(8).toLowerCase()}@example.com`;
    const user = await prisma.user.create({
      data: {
        id: `test-2fa-flow-user-${nanoid(8)}`,
        email,
        name: 'Two Factor Flow',
        username: `twofaflow${nanoid(6)}`,
        emailVerified: true,
      },
    });
    userId = user.id;
    const account = await prisma.account.create({
      data: {
        id: `test-2fa-flow-acct-${nanoid(8)}`,
        userId,
        accountId: userId,
        providerId: 'credential',
        password: hashed,
      },
    });
    accountId = account.id;
  });

  afterAll(async () => {
    await prisma.session.deleteMany({ where: { userId } }).catch(() => {});
    await prisma.account.delete({ where: { id: accountId } }).catch(() => {});
    await prisma.twoFactor.deleteMany({ where: { userId } }).catch(() => {});
    await prisma.user.delete({ where: { id: userId } }).catch(() => {});
  });

  it('stages enrollment without enabling the second factor', async () => {
    const signInResponse = await signIn();
    sessionCookie = cookieHeader(signInResponse);
    expect(sessionCookie).toBeTruthy();
    const signInBody = await readSignInBody(signInResponse);
    expect(signInBody.user).toBeTruthy();
    expect(signInBody.twoFactorRedirect).toBeFalsy();

    const enabled = await twoFactorApi().enableTwoFactor({
      body: { password },
      headers: new Headers({ cookie: sessionCookie }),
    });
    secret = secretFromTotpUri(enabled.totpURI);
    expect(enabled.backupCodes?.length).toBeGreaterThan(0);

    // The account must still be unenrolled — this is what the profile page
    // must show while setup is pending.
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { twoFactorEnabled: true } });
    expect(user?.twoFactorEnabled).toBe(false);
    const row = await prisma.twoFactor.findFirst({ where: { userId } });
    expect(row).toBeTruthy();
    expect(row?.verified).toBe(false);

    // …and a fresh sign-in must not challenge yet (no second factor exists).
    const freshSignIn = await signIn();
    const freshBody = await readSignInBody(freshSignIn);
    expect(freshBody.twoFactorRedirect).toBeFalsy();
    expect(freshBody.user).toBeTruthy();
  });

  it('rejects a wrong authenticator code and stays unenrolled', async () => {
    const validCode = generateTotp(secret);
    const wrongCode = validCode === '000000' ? '111111' : '000000';

    const failure = await twoFactorApi()
      .verifyTOTP({
        body: { code: wrongCode },
        headers: new Headers({ cookie: sessionCookie }),
      })
      .then(() => null)
      .catch((err: unknown) => err);
    expect(failure, 'a wrong authenticator code must be rejected').toBeTruthy();

    const user = await prisma.user.findUnique({ where: { id: userId }, select: { twoFactorEnabled: true } });
    expect(user?.twoFactorEnabled).toBe(false);
    const row = await prisma.twoFactor.findFirst({ where: { userId } });
    expect(row?.verified).toBe(false);
  });

  it('activates the second factor once a valid code is verified', async () => {
    await twoFactorApi().verifyTOTP({
      body: { code: generateTotp(secret) },
      headers: new Headers({ cookie: sessionCookie }),
    });

    const user = await prisma.user.findUnique({ where: { id: userId }, select: { twoFactorEnabled: true } });
    expect(user?.twoFactorEnabled).toBe(true);
    const row = await prisma.twoFactor.findFirst({ where: { userId } });
    expect(row?.verified).toBe(true);
  });

  it('requires the second factor on a fresh, untrusted sign-in and accepts a TOTP code', async () => {
    const challenge = await signIn();
    const challengeBody = await readSignInBody(challenge);
    expect(challengeBody.twoFactorRedirect).toBe(true);
    expect(challengeBody.user).toBeFalsy();

    const challengeCookie = cookieHeader(challenge);
    expect(challengeCookie).toBeTruthy();

    const verified = await twoFactorApi().verifyTOTP({
      body: { code: generateTotp(secret) },
      headers: new Headers({ cookie: challengeCookie }),
      asResponse: false,
    });
    expect(verified.token ?? verified.session?.token).toBeTruthy();
    expect(verified.user?.id).toBe(userId);
  });
});
