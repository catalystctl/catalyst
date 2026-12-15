/**
 * E2E Test Helpers
 *
 * Test users are seeded and cleaned up through the admin HTTP API (using the
 * install admin account created by the setup wizard), never by writing user
 * rows straight into the database. Endpoints come from BACKEND_URL and the
 * database is whatever the backend is pointed at; nothing here hardcodes
 * localhost-only credentials.
 */

import { request as playwrightRequest, type APIRequestContext, type Page } from '@playwright/test';
import { randomUUID } from 'crypto';

export const BACKEND_URL = process.env.BACKEND_URL || 'http://localhost:3000';
export const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';

export interface TestUser {
  email: string;
  password: string;
  username: string;
  name: string;
  id?: string;
}

function adminCredentials(): { email: string; password: string } {
  const email = process.env.E2E_ADMIN_EMAIL;
  const password = process.env.E2E_ADMIN_PASSWORD;
  if (!email || !password) {
    throw new Error(
      'E2E_ADMIN_EMAIL and E2E_ADMIN_PASSWORD must identify the installed panel admin (created by e2e/setup.spec.ts)',
    );
  }
  return { email, password };
}

/**
 * Cached admin storage state. The admin login route is rate-limited to 30
 * attempts per 15 minutes per IP; the suite creates/disposes many API
 * contexts, so log in once per worker and reuse the cookies instead of
 * burning the auth rate limit on every helper call.
 */
let cachedAdminState: Awaited<ReturnType<APIRequestContext['storageState']>> | null = null;

/** Create an API context authenticated as the installed panel admin. */
export async function createAdminApiContext(): Promise<APIRequestContext> {
  const { email, password } = adminCredentials();
  const context = await playwrightRequest.newContext({
    baseURL: BACKEND_URL,
    extraHTTPHeaders: { 'content-type': 'application/json' },
    ...(cachedAdminState ? { storageState: cachedAdminState } : {}),
  });
  if (cachedAdminState) return context;
  const login = await context.post('/api/auth/login', { data: { email, password } });
  if (!login.ok()) {
    const failure = `Admin API login failed: ${login.status()} ${await login.text()}`;
    await context.dispose();
    throw new Error(failure);
  }
  cachedAdminState = await context.storageState();
  return context;
}

/**
 * Create a unique test user with admin privileges through the admin API.
 */
export async function createTestUser(_page?: Page): Promise<TestUser> {
  const timestamp = Date.now();
  const randomId = randomUUID().slice(0, 8);

  const credentials: TestUser = {
    email: `e2e-test-${timestamp}-${randomId}@test.local`,
    password: 'TestPassword123!',
    username: `e2etest${timestamp}${randomId}`,
    name: `E2E Test User ${timestamp}`,
  };

  const admin = await createAdminApiContext();
  try {
    const rolesRes = await admin.get('/api/admin/roles');
    if (!rolesRes.ok()) {
      throw new Error(`Listing roles failed: ${rolesRes.status()} ${await rolesRes.text()}`);
    }
    const rolesBody = (await rolesRes.json()) as { roles?: Array<{ id: string; name: string }> };
    const adminRole = rolesBody.roles?.find((role) => role.name === 'Administrator');
    if (!adminRole) {
      throw new Error('Administrator role not found (has setup completed?)');
    }

    const createRes = await admin.post('/api/admin/users', {
      data: {
        email: credentials.email,
        username: credentials.username,
        password: credentials.password,
        roleIds: [adminRole.id],
      },
    });
    if (!createRes.ok()) {
      throw new Error(`Failed to create test user: ${createRes.status()} ${await createRes.text()}`);
    }
    const created = (await createRes.json()) as { id: string };
    credentials.id = created.id;

    const verifyRes = await admin.put(`/api/admin/users/${created.id}/verify-email`, { data: {} });
    if (!verifyRes.ok()) {
      throw new Error(`Failed to verify test user: ${verifyRes.status()} ${await verifyRes.text()}`);
    }
    return credentials;
  } finally {
    await admin.dispose();
  }
}

/**
 * Delete a test user through the admin API.
 */
export async function deleteTestUser(email: string): Promise<void> {
  try {
    const admin = await createAdminApiContext();
    try {
      const listRes = await admin.get(
        `/api/admin/users?search=${encodeURIComponent(email)}&limit=100`,
      );
      if (!listRes.ok()) return;
      const body = (await listRes.json()) as {
        users?: Array<{ id: string; email: string }>;
      };
      const user = body.users?.find((entry) => entry.email === email);
      if (!user) return;
      await admin.post(`/api/admin/users/${user.id}/delete`, { data: {} });
    } finally {
      await admin.dispose();
    }
  } catch (error) {
    console.warn(`Failed to delete test user ${email}:`, error);
  }
}

/**
 * Log in a user via the UI.
 */
export async function loginUser(page: Page, credentials: { email: string; password: string }) {
  await page.goto('/login', { waitUntil: 'domcontentloaded' });
  await page.locator('input[id="email"]').waitFor({ state: 'visible', timeout: 30_000 });
  await page.locator('input[id="email"]').fill(credentials.email);
  await page.locator('input[id="password"]').fill(credentials.password);
  await page.locator('input[id="email"]').waitFor({ state: 'visible', timeout: 5_000 });
  const emailValue = await page.locator('input[id="email"]').inputValue();
  if (emailValue !== credentials.email) {
    await page.locator('input[id="email"]').fill(credentials.email);
  }
  await page.locator('button:has-text("Sign in")').first().click();
  await page
    .waitForURL((url: URL) => !url.pathname.includes('/login'), { timeout: 15_000 })
    .catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
}

/**
 * Log in through the API on an existing request context.
 */
export async function loginAdminApi(context: APIRequestContext): Promise<void> {
  const { email, password } = adminCredentials();
  const res = await context.post('/api/auth/login', { data: { email, password } });
  if (!res.ok()) {
    throw new Error(`Admin login failed: ${res.status()} ${await res.text()}`);
  }
}

/**
 * Navigate and settle — returns false if navigation fails.
 */
export async function navAndWait(page: Page, path: string): Promise<boolean> {
  try {
    const resp = await page.goto(path, { waitUntil: 'domcontentloaded', timeout: 15_000 });
    if (!resp) return false;
    await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {});
    await page.waitForTimeout(600);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read the latest password-reset token for an account. The backend only
 * delivers it by email, and CI has no SMTP server, so the test plays the
 * inbox role by reading the verification row after the forgot-password flow.
 */
export async function readLatestResetToken(email: string): Promise<string> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required to read the reset token issued by the forgot-password flow');
  }
  // Prisma 7's prisma-client generator no longer types @prisma/client's
  // PrismaClient, so describe the two delegates this helper uses.
  type ResetTokenClient = {
    user: { findUnique(args: unknown): Promise<{ id: string } | null> };
    verification: { findMany(args: unknown): Promise<Array<{ identifier: string }>> };
    $disconnect(): Promise<void>;
  };
  const { PrismaClient } = (await import('../../catalyst-backend/src/generated/prisma/client.ts')) as unknown as {
    PrismaClient: new (options: unknown) => ResetTokenClient;
  };
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }), log: [] });
  try {
    const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (!user) throw new Error(`User not found for reset token: ${email}`);
    const rows = await prisma.verification.findMany({
      where: { identifier: { startsWith: 'reset-password:' }, value: user.id },
      orderBy: { expiresAt: 'desc' },
    });
    const match = rows[0]?.identifier.match(/^reset-password:(.+)$/);
    if (!match) throw new Error(`No reset-password verification row for ${email}`);
    return match[1];
  } finally {
    await prisma.$disconnect();
  }
}
