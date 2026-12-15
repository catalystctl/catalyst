import { expect, test } from '@playwright/test';
import { createAdminApiContext, loginUser } from './test-helpers';

const stamp = Date.now();
const names = {
  location: `e2e-location-${stamp}`,
  node: `e2e-node-${stamp}`,
  template: `e2e-template-${stamp}`,
  server: `e2e-server-${stamp}`,
};

interface Seeded {
  locationId: string;
  nodeId: string;
  templateId: string;
  serverId?: string;
}

async function seedResources(): Promise<Seeded> {
  const admin = await createAdminApiContext();
  try {
    const locationRes = await admin.post('/api/locations', { data: { name: names.location } });
    expect(locationRes.status(), await locationRes.text()).toBe(201);
    const location = (await locationRes.json()) as { data: { id: string } };

    const nodeRes = await admin.post('/api/nodes', {
      data: {
        name: names.node,
        locationId: location.data.id,
        hostname: 'e2e-node.test',
        publicAddress: '127.0.0.1',
        maxMemoryMb: 8192,
        maxCpuCores: 4,
      },
    });
    expect(nodeRes.ok(), await nodeRes.text()).toBeTruthy();
    const node = (await nodeRes.json()) as { data: { id: string } };

    const allocRes = await admin.post(`/api/nodes/${node.data.id}/allocations`, {
      data: { ip: '127.0.0.1', ports: '25565' },
    });
    expect(allocRes.status(), await allocRes.text()).toBe(201);

    const templateRes = await admin.post('/api/templates', {
      data: {
        name: names.template,
        author: 'E2E',
        version: '1.0.0',
        image: 'alpine:latest',
        startup: 'sleep infinity',
        stopCommand: 'stop',
        sendSignalTo: 'SIGTERM',
        variables: [],
        supportedPorts: [25565],
        allocatedMemoryMb: 512,
        allocatedCpuCores: 1,
        allocatedDiskMb: 1024,
      },
    });
    expect(templateRes.status(), await templateRes.text()).toBe(201);
    const template = (await templateRes.json()) as { data: { id: string } };

    return {
      locationId: location.data.id,
      nodeId: node.data.id,
      templateId: template.data.id,
    };
  } finally {
    await admin.dispose();
  }
}

async function cleanupResources(seeded: Seeded): Promise<void> {
  const admin = await createAdminApiContext();
  try {
    if (seeded.serverId) {
      await admin.delete(`/api/servers/${seeded.serverId}`).catch(() => {});
    }
    await admin.delete(`/api/templates/${seeded.templateId}`).catch(() => {});
    await admin.delete(`/api/nodes/${seeded.nodeId}`).catch(() => {});
    await admin.delete(`/api/locations/${seeded.locationId}`).catch(() => {});
  } finally {
    await admin.dispose();
  }
}

test('create a server in the UI and drive start/stop and backup create/restore', async ({ page }) => {
  test.setTimeout(150_000);
  const adminEmail = process.env.E2E_ADMIN_EMAIL;
  const adminPassword = process.env.E2E_ADMIN_PASSWORD;
  if (!adminEmail || !adminPassword) {
    throw new Error('E2E_ADMIN_EMAIL and E2E_ADMIN_PASSWORD are required');
  }
  const seeded = await seedResources();
  try {
    await loginUser(page, { email: adminEmail, password: adminPassword });
    await page.goto('/servers', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('button', { name: 'New server' }).first()).toBeVisible({
      timeout: 20_000,
    });
    await page.getByRole('button', { name: 'New server' }).first().click();
    await page.locator('input[placeholder="my-awesome-server"]').fill(names.server);
    // Backups stay disabled until the server has a backup allocation.
    await page
      .locator('label', { hasText: 'Backup (MB)' })
      .locator('input')
      .fill('1024');

    await page.getByRole('combobox', { name: 'Select a template...' }).click();
    await page.getByRole('option', { name: names.template }).click();
    await page.getByRole('combobox', { name: 'Select a node...' }).click();
    await page.getByRole('option', { name: names.node }).click();

    const allocation = page.getByRole('combobox', { name: 'Select allocation...' });
    if (await allocation.isVisible().catch(() => false)) {
      await allocation.click();
      await page.getByRole('option', { name: '127.0.0.1:25565' }).click();
    }

    await page.getByRole('button', { name: 'Create server' }).click();
    // The browser CI environment has no running agent, so the follow-up
    // install request can fail; the server row itself is created either way.
    const openCreated = page.getByRole('button', { name: /Open created server/i });
    await expect(openCreated).toBeVisible({ timeout: 20_000 });
    await openCreated.click();
    await page.waitForURL(/\/servers\/[^/]+\/console/, { timeout: 20_000 });
    const serverId = /\/servers\/([^/]+)\//.exec(page.url())![1];
    seeded.serverId = serverId;

    // Agent-dependent power/backup calls are fulfilled at the network edge:
    // CI has no containerd agent, and these assertions cover the browser UI
    // flows plus the real server record created above.
    let serverStatus = 'stopped';
    let backups: Array<Record<string, unknown>> = [];
    const calls: string[] = [];

    await page.route(`**/api/servers/${serverId}`, async (route) => {
      if (route.request().method() !== 'GET') {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      const body = (await response.json()) as { data?: Record<string, unknown> };
      if (body.data) {
        body.data.status = serverStatus;
        body.data.installing = false;
      }
      await route.fulfill({ response, json: body });
    });
    await page.route(`**/api/servers/${serverId}/start`, async (route) => {
      calls.push('start');
      serverStatus = 'running';
      await route.fulfill({ status: 200, json: { success: true } });
    });
    await page.route(`**/api/servers/${serverId}/stop`, async (route) => {
      calls.push('stop');
      serverStatus = 'stopped';
      await route.fulfill({ status: 200, json: { success: true } });
    });
    await page.route(new RegExp(`/api/servers/${serverId}/backups(?:\\?.*)?$`), async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({
          status: 200,
          json: {
            backups,
            total: backups.length,
            page: 1,
            pageSize: 10,
            totalPages: 1,
          },
        });
        return;
      }
      calls.push('backup-create');
      backups = [
        {
          id: 'backup-e2e-1',
          serverId,
          name: 'e2e-backup',
          sizeMb: 1,
          status: 'completed',
          createdAt: new Date().toISOString(),
          metadata: {},
        },
      ];
      await route.fulfill({ status: 200, json: { success: true, backupName: 'e2e-backup' } });
    });
    await page.route(new RegExp(`/api/servers/${serverId}/backups/[^/]+/restore(?:\\?.*)?$`), async (route) => {
      calls.push('backup-restore');
      await route.fulfill({
        status: 200,
        json: { success: true, message: 'Backup restoration started' },
      });
    });

    await page.goto(`/servers/${serverId}`, { waitUntil: 'domcontentloaded' });
    const startButton = page.getByRole('button', { name: 'Start' }).first();
    await expect(startButton).toBeVisible({ timeout: 20_000 });
    await startButton.click();
    await expect.poll(() => calls.includes('start')).toBe(true);
    await expect(page.getByRole('button', { name: 'Stop' }).first()).toBeVisible({
      timeout: 10_000,
    });

    await page.getByRole('button', { name: 'Stop' }).first().click();
    await expect.poll(() => calls.includes('stop')).toBe(true);
    await expect(page.getByRole('button', { name: 'Start' }).first()).toBeVisible({
      timeout: 10_000,
    });

    await page.goto(`/servers/${serverId}/backups`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('button', { name: 'Backup now' }).first()).toBeVisible({
      timeout: 20_000,
    });
    await page.getByRole('button', { name: 'Backup now' }).first().click();
    await expect.poll(() => calls.includes('backup-create')).toBe(true);
    await expect(page.getByText('e2e-backup').first()).toBeVisible({ timeout: 10_000 });

    await page.getByRole('button', { name: 'Restore' }).first().click();
    const acknowledge = page.getByLabel(
      'I understand that restoring this backup will overwrite the current server files.',
    );
    await acknowledge.check();
    await page
      .getByRole('button', { name: /^(Restore|Stop server & restore)$/ })
      .last()
      .click();
    await expect.poll(() => calls.includes('backup-restore')).toBe(true);
  } finally {
    await cleanupResources(seeded);
  }
});
