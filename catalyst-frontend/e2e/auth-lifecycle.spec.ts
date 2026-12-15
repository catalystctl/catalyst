import { expect, test } from '@playwright/test';
import {
  createAdminApiContext,
  createTestUser,
  deleteTestUser,
  loginUser,
  readLatestResetToken,
} from './test-helpers';

async function setRegistration(enabled: boolean): Promise<void> {
  const admin = await createAdminApiContext();
  try {
    const res = await admin.put('/api/admin/security-settings', {
      data: { registrationEnabled: enabled, requireEmailVerification: false },
    });
    expect(res.ok(), `updating security settings: ${res.status()} ${await res.text()}`).toBeTruthy();
  } finally {
    await admin.dispose();
  }
}

test.describe('auth lifecycle', () => {
  test.describe.configure({ timeout: 90_000 });
  test('login, session bootstrap and logout through the UI', async ({ page }) => {
    const user = await createTestUser();
    try {
      await loginUser(page, user);
      await expect(page).not.toHaveURL(/\/login/);
      await page.goto('/servers', { waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});

      const logout = page.getByRole('button', { name: 'Logout' }).first();
      await expect(logout).toBeVisible({ timeout: 15_000 });
      await logout.click();
      await page.waitForURL(/\/login/, { timeout: 15_000 });
    } finally {
      await deleteTestUser(user.email);
    }
  });

  test('register through the UI, then sign in with the new account', async ({ page }) => {
    const email = `e2e-register-${Date.now()}@test.local`;
    const username = `e2ereg${Date.now() % 1_000_000}`;
    const password = 'RegisterPass1!';
    await setRegistration(true);
    try {
      await page.goto('/register', { waitUntil: 'domcontentloaded' });
      await page.locator('#username').fill(username);
      await page.locator('#email').fill(email);
      await page.locator('#password').fill(password);
      await expect(page.locator('#username')).toHaveValue(username);
      await expect(page.locator('#email')).toHaveValue(email);
      await expect(page.locator('#password')).toHaveValue(password);
      await page.getByRole('button', { name: 'Create account' }).click();
      await page.waitForURL(/\/(servers|dashboard)/, { timeout: 20_000 });

      // Log out, then prove the new credentials work through the login form.
      const logout = page.getByRole('button', { name: 'Logout' }).first();
      await expect(logout).toBeVisible({ timeout: 15_000 });
      await logout.click();
      await page.waitForURL(/\/login/, { timeout: 15_000 });

      await loginUser(page, { email, password });
      await expect(page).not.toHaveURL(/\/login/);
    } finally {
      await setRegistration(false);
      await deleteTestUser(email);
    }
  });

  test('forgot-password issues a reset link and the reset page changes the password', async ({ page }) => {
    const user = await createTestUser();
    const newPassword = 'ResetPassw0rd!';
    try {
      await page.goto('/forgot-password', { waitUntil: 'domcontentloaded' });
      await page.locator('#email').fill(user.email);
      await page.getByRole('button', { name: 'Send reset link' }).click();
      await expect(
        page.getByText("If an account exists with that email address, we've sent a password reset link."),
      ).toBeVisible({ timeout: 15_000 });

      const token = await readLatestResetToken(user.email);
      await page.goto(`/reset-password?token=${encodeURIComponent(token)}`, {
        waitUntil: 'domcontentloaded',
      });
      await expect(page.locator('#password')).toBeVisible({ timeout: 15_000 });
      await page.locator('#password').fill(newPassword);
      await page.locator('#confirmPassword').fill(newPassword);
      await page.getByRole('button', { name: 'Reset password' }).click();
      await expect(page.getByText('Your password has been reset successfully.')).toBeVisible({
        timeout: 15_000,
      });

      await loginUser(page, { email: user.email, password: newPassword });
      await expect(page).not.toHaveURL(/\/login/);
    } finally {
      await deleteTestUser(user.email);
    }
  });
});
