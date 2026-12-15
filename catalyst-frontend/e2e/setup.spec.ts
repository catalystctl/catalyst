import { expect, test } from '@playwright/test';
import { BACKEND_URL } from './test-helpers';

/**
 * First-run setup wizard. Runs once against a fresh database as the `setup`
 * project; every other Playwright project depends on it.
 */
test('completes first-run setup through the wizard', async ({ page, request }) => {
  const statusRes = await request.get(`${BACKEND_URL}/api/setup/status`);
  expect(statusRes.ok()).toBeTruthy();
  const status = (await statusRes.json()) as { setupRequired: boolean; setupTokenRequired?: boolean };
  test.skip(!status.setupRequired, 'panel is already installed; setup wizard not required');

  const adminEmail = process.env.E2E_ADMIN_EMAIL;
  const adminPassword = process.env.E2E_ADMIN_PASSWORD;
  const adminUsername = process.env.E2E_ADMIN_USERNAME || 'admin';
  if (!adminEmail || !adminPassword) {
    throw new Error('E2E_ADMIN_EMAIL and E2E_ADMIN_PASSWORD are required for the setup wizard spec');
  }

  await page.goto('/setup', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#panelName')).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Next' }).click();

  await expect(page.locator('#adminEmail')).toBeVisible({ timeout: 20_000 });
  if (status.setupTokenRequired || (await page.locator('#setupToken').isVisible())) {
    const setupToken = process.env.SETUP_TOKEN;
    if (!setupToken) throw new Error('SETUP_TOKEN is required by the backend for first-run setup');
    await page.locator('#setupToken').fill(setupToken);
  }
  await page.locator('#adminEmail').fill(adminEmail);
  await page.locator('#adminUsername').fill(adminUsername);
  await page.locator('#adminPassword').fill(adminPassword);
  await page.locator('#adminConfirmPassword').fill(adminPassword);
  await page.getByRole('button', { name: 'Next' }).click();

  const complete = page.getByRole('button', { name: 'Complete Setup' });
  await expect(complete).toBeVisible({ timeout: 20_000 });
  await complete.click();
  await page.waitForURL(/\/dashboard/, { timeout: 30_000 });

  const after = await request.get(`${BACKEND_URL}/api/setup/status`);
  expect(await after.json()).toEqual({ setupRequired: false });
});
