import { expect, test, type Page } from '@playwright/test';

/**
 * Browser coverage for the frontend audit fixes.
 *
 * Runs against a real panel (login page, admin pages, server Files tab with
 * the locally-bundled Monaco editor). Seeded admin credentials can be
 * overridden with E2E_ADMIN_EMAIL / E2E_ADMIN_PASSWORD.
 */
const ADMIN_EMAIL = process.env.E2E_ADMIN_EMAIL ?? 'admin@example.com';
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? 'admin123';
const FILES_SERVER_ID = process.env.E2E_FILES_SERVER_ID ?? 'e2efileserver000000001';

async function login(page: Page) {
  await page.goto('/login', { waitUntil: 'domcontentloaded' });
  const email = page.getByRole('textbox', { name: 'Email' });
  await email.waitFor({ state: 'visible', timeout: 20_000 });
  await email.fill(ADMIN_EMAIL);
  await page.getByRole('textbox', { name: 'Password' }).fill(ADMIN_PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL((url) => !url.pathname.includes('/login'), { timeout: 20_000 });
  await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
}

test.describe('frontend audit flows', () => {
  test('search palette is a Radix modal dialog with keyboard-indexed options (F19/F27/F34)', async ({ page }) => {
    await login(page);
    // Wait for the app shell (and its shortcut listener) to mount.
    await expect(page.getByRole('button', { name: /Search/i }).first()).toBeVisible();
    // Park the pointer so opening the palette does not hover an option and
    // move the keyboard selection away from the first row.
    await page.mouse.move(0, 0);

    await page.keyboard.press('Control+k');
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('aria-modal', 'true');

    const input = page.getByRole('combobox', { name: /Search/i });
    await expect(input).toBeFocused();
    await expect(input).toHaveAttribute('aria-expanded', 'true');

    // Option ids / data-index follow the flat keyboard order without
    // indexOf-based lookups in the render loop.
    const listId = await input.getAttribute('aria-controls');
    const options = page.getByRole('option');
    const count = await options.count();
    expect(count).toBeGreaterThan(2);
    for (let index = 0; index < Math.min(count, 8); index += 1) {
      const option = options.nth(index);
      await expect(option).toHaveAttribute('id', `${listId}-option-${index}`);
      await expect(option).toHaveAttribute('data-index', String(index));
    }

    await page.keyboard.press('ArrowDown');
    const selectedId = await input.getAttribute('aria-activedescendant');
    expect(selectedId).toBe(`${listId}-option-1`);

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  test('admin users rows expose a real button identity and labelled controls (F31/F32/F35)', async ({ page }) => {
    await login(page);
    await page.goto('/admin/users', { waitUntil: 'domcontentloaded' });

    // Filter selects carry accessible names (F33).
    await expect(page.getByRole('combobox', { name: 'Sort users by' })).toBeVisible();

    // Rows are listitems inside a role=list container (F31).
    const rows = page.getByRole('listitem');
    await expect(rows.first()).toBeVisible();
    await expect(page.locator('[role="list"]').first()).toBeVisible();

    // The username cell is a keyboard-focusable button (F32), and each row's
    // checkbox sits in a padded hit area (F35).
    const identity = rows.first().getByRole('button').first();
    await expect(identity).toBeVisible();
    await identity.focus();
    await expect(identity).toBeFocused();
    const checkbox = rows.first().getByRole('checkbox');
    await expect(checkbox).toBeVisible();
    const labelPadding = await checkbox.evaluate(
      (el) => getComputedStyle(el.closest('label') ?? el).padding,
    );
    expect(labelPadding).not.toBe('0px');
  });

  test('theme settings keeps unsaved edits across a settings refetch (F20)', async ({ page }) => {
    await login(page);
    await page.goto('/admin/theme-settings', { waitUntil: 'domcontentloaded' });

    await page.getByRole('button', { name: /Brand/i }).click();
    const panelName = page.locator('#panel-name');
    await expect(panelName).toBeVisible();
    const original = await panelName.inputValue();
    const edited = `${original} edited`;
    await panelName.fill(edited);

    // Simulate a background refetch of the settings query (SSE invalidation).
    // The app exposes its QueryClient on window for diagnostics; using it works
    // against the production preview build (no /src module URL).
    await page.evaluate(async () => {
      const holder = (window as unknown as {
        __QUERY_CLIENT__?: { client: { invalidateQueries: (opts: unknown) => Promise<void> } };
      }).__QUERY_CLIENT__;
      if (!holder) throw new Error('QueryClient not exposed');
      await holder.client.invalidateQueries({ queryKey: ['admin-theme-settings'] });
    });
    await page.waitForTimeout(800);

    await expect(panelName).toHaveValue(edited);
    // Restore the saved name so repeated runs stay clean.
    await panelName.fill(original);
  });

  test('profile page surfaces a failed passkey query as a retryable alert (F11)', async ({ page }) => {
    await login(page);

    await page.route('**/api/auth/passkey/**', (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'boom' }),
      }),
    );

    await page.goto('/profile', { waitUntil: 'domcontentloaded' });
    const alert = page.getByRole('alert').first();
    await expect(alert).toBeVisible({ timeout: 15_000 });
    await expect(alert.getByRole('button', { name: /Retry/i })).toBeVisible();
  });

  test('files editor loads the locally bundled Monaco with no external CDN request (F1)', async ({ page }) => {
    await login(page);

    const requests: string[] = [];
    page.on('request', (request) => requests.push(request.url()));

    const serverRecord = {
      id: FILES_SERVER_ID,
      name: 'E2E Files Server',
      status: 'stopped',
      nodeId: 'node-1',
      nodeName: 'development-1',
      templateId: 'tpl-1',
      ownerId: 'owner-1',
      primaryPort: 25565,
      allocatedMemoryMb: 2048,
      allocatedCpuCores: 2,
      allocatedDiskMb: 10240,
      // The server page gates tabs on this target-aware list only (no admin
      // fallback), so grant what the Files tab and editor need.
      effectivePermissions: ['server.read', 'file.read', 'file.write'],
      environment: {},
    };
    // Portable across databases: the server record itself is stubbed; only the
    // file listing/download are served so the editor can mount.
    await page.route(new RegExp(`/api/servers/${FILES_SERVER_ID}$`), (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, data: serverRecord }),
      }),
    );
    await page.route(`**/api/servers/${FILES_SERVER_ID}/files?**`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          data: {
            path: '/',
            files: [
              {
                name: 'server.properties',
                path: '/server.properties',
                isDirectory: false,
                size: 24,
                mode: 0o644,
                modified: '2026-01-01T00:00:00.000Z',
              },
            ],
          },
        }),
      }),
    );
    await page.route(`**/api/servers/${FILES_SERVER_ID}/files/download**`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/plain',
        body: 'motd=A workshop\n',
      }),
    );

    await page.goto(`/servers/${FILES_SERVER_ID}/files`, { waitUntil: 'domcontentloaded' });
    const fileButton = page.getByRole('button', { name: /server\.properties Properties/ });
    await expect(fileButton).toBeVisible({ timeout: 20_000 });
    await fileButton.click();

    // Monaco mounts inside the full-screen editor dialog, from the local bundle.
    await expect(page.locator('.monaco-editor').first()).toBeVisible({ timeout: 30_000 });

    const origin = new URL(page.url()).origin;
    const external = requests.filter((url) => {
      if (url.startsWith('data:') || url.startsWith('blob:')) return false;
      if (url.includes('jsdelivr') || url.includes('unpkg.com') || url.includes('cdnjs')) return true;
      try {
        return new URL(url).origin !== origin;
      } catch {
        return false;
      }
    });
    expect(external).toEqual([]);
  });
});
