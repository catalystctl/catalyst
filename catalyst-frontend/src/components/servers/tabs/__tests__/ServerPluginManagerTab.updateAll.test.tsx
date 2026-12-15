import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, args?: Record<string, unknown>) =>
      args && typeof args === 'object' && 'count' in args ? `${key}#${String(args.count)}` :
      args && typeof args === 'object' && 'processed' in args ? `${key}:${String(args.processed)}/${String(args.total)}` : key,
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
  initReactI18next: { type: '3rdParty', init: vi.fn() },
}));

const notifySuccess = vi.fn();
const notifyError = vi.fn();
vi.mock('../../../../utils/notify', () => ({
  notifySuccess: (...a: unknown[]) => notifySuccess(...a),
  notifyError: (...a: unknown[]) => notifyError(...a),
  notifyInfo: vi.fn(),
  notifyWarning: vi.fn(),
}));

const installedPlugins = ['alpha', 'beta', 'gamma'].map((n, i) => ({
  name: `${n}.jar`, size: 1, modifiedAt: null, provider: 'modrinth', projectId: `p${i}`, versionId: '1.0',
  projectName: n, hasUpdate: true, latestVersionId: '1.1', latestVersionName: '1.1', updateCheckedAt: null,
}));

const job = (processed: number, status: string, results: { filename: string; success: boolean; error?: string }[] = []) => ({
  id: 'job-1', kind: 'plugin', serverId: 'srv-1', status, total: 3, processed,
  succeeded: results.filter((r) => r.success).length, failed: results.filter((r) => !r.success).length,
  results, createdAt: new Date().toISOString(),
});

const startUpdate = vi.fn();
const getUpdate = vi.fn();
vi.mock('../../../../services/api/pluginManager', () => ({
  pluginManagerApi: {
    installed: vi.fn(async () => installedPlugins),
    gameVersions: vi.fn(async () => []),
    search: vi.fn(async () => ({ hits: [], total_hits: 0 })),
    versions: vi.fn(async () => []),
    checkUpdates: vi.fn(async () => ({ checked: 3, updatesAvailable: 3 })),
    install: vi.fn(),
    uninstall: vi.fn(),
    startUpdate: (...a: unknown[]) => startUpdate(...a),
    getUpdate: (...a: unknown[]) => getUpdate(...a),
  },
}));

vi.mock('../../../../services/api/packageUpdates', async (orig) => {
  const real = await orig<typeof import('../../../../services/api/packageUpdates')>();
  return {
    ...real,
    waitForPackageUpdateJob: (f: never, id: string, cb: never) =>
      real.waitForPackageUpdateJob(f, id, cb, { intervalMs: 20 }),
  };
});

import ServerPluginManagerTab from '../ServerPluginManagerTab';

function renderTab() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ServerPluginManagerTab
        serverId="srv-1"
        serverGameVersion="1.21.4"
        pluginManagerConfig={{ providers: ['modrinth'] }}
      />
    </QueryClientProvider>,
  );
}

async function openUpdateAll() {
  fireEvent.click(await screen.findByRole('button', { name: /tabs\.plugins\.tabInstalled/ }));
  return screen.findByRole('button', { name: /tabs\.plugins\.updateAllCount#3/ }, { timeout: 5000 });
}

async function confirm() {
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: /shared\.updateConfirm\.updateAll/ }));
}

describe('ServerPluginManagerTab update-all (mocked background job)', () => {
  let release: () => void = () => {};
  beforeEach(() => {
    startUpdate.mockResolvedValue({ jobId: 'job-1', status: 'queued', total: 3 });
    let poll = 0;
    const gate = new Promise<void>((r) => { release = r; });
    getUpdate.mockImplementation(async () => {
      poll += 1;
      if (poll === 1) return job(0, 'running');
      if (poll === 2) return job(2, 'running', [{ filename: 'alpha.jar', success: true }, { filename: 'beta.jar', success: true }]);
      await gate;
      return job(3, 'completed', [
        { filename: 'alpha.jar', success: true },
        { filename: 'beta.jar', success: true },
        { filename: 'gamma.jar', success: true },
      ]);
    });
  });
  afterEach(() => { cleanup(); vi.clearAllMocks(); });

  it('starts a job, shows live progress, and reports success', { timeout: 15000 }, async () => {
    renderTab();
    fireEvent.click(await openUpdateAll());
    await confirm();

    await waitFor(() => expect(startUpdate).toHaveBeenCalledWith('srv-1', ['alpha.jar', 'beta.jar', 'gamma.jar']));
    const status = await screen.findByText(/shared\.updateConfirm\.progress:2\/3/);
    expect(status.getAttribute('role')).toBe('status');

    release();

    await waitFor(() => expect(notifySuccess).toHaveBeenCalledWith('tabs.plugins.updateSomeSucceeded#3'));
    expect(notifyError).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText(/shared\.updateConfirm\.progress/)).toBeNull());
  });

  it('reports failure when polling keeps failing', { timeout: 15000 }, async () => {
    getUpdate.mockReset();
    getUpdate.mockRejectedValue(new Error('network down'));
    renderTab();
    fireEvent.click(await openUpdateAll());
    await confirm();
    await waitFor(() => expect(notifyError).toHaveBeenCalledWith('tabs.plugins.updateFailed'));
    // waitForPackageUpdateJob tolerates two dropped polls and gives up on the third.
    expect(getUpdate).toHaveBeenCalledTimes(3);
    expect(notifySuccess).not.toHaveBeenCalled();
  });
});
