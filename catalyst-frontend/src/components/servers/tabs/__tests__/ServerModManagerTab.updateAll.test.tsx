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

const installedMods = [
  { name: 'alpha.jar', size: 1, modifiedAt: null, provider: 'modrinth', projectId: 'p1', versionId: '1.0', projectName: 'Alpha', hasUpdate: true, latestVersionId: '1.1', latestVersionName: '1.1', updateCheckedAt: null },
  { name: 'beta.jar', size: 1, modifiedAt: null, provider: 'modrinth', projectId: 'p2', versionId: '2.0', projectName: 'Beta', hasUpdate: true, latestVersionId: '2.1', latestVersionName: '2.1', updateCheckedAt: null },
  { name: 'gamma.jar', size: 1, modifiedAt: null, provider: 'modrinth', projectId: 'p3', versionId: '3.0', projectName: 'Gamma', hasUpdate: true, latestVersionId: '3.1', latestVersionName: '3.1', updateCheckedAt: null },
];

const job = (processed: number, status: string, results: { filename: string; success: boolean; error?: string }[] = []) => ({
  id: 'job-1', kind: 'mod', serverId: 'srv-1', status, total: 3, processed,
  succeeded: results.filter((r) => r.success).length, failed: results.filter((r) => !r.success).length,
  results, createdAt: new Date().toISOString(),
});

const startUpdate = vi.fn();
const getUpdate = vi.fn();
vi.mock('../../../../services/api/modManager', () => ({
  modManagerApi: {
    installed: vi.fn(async () => installedMods),
    gameVersions: vi.fn(async () => []),
    search: vi.fn(async () => ({ hits: [], total_hits: 0 })),
    categories: vi.fn(async () => []),
    versions: vi.fn(async () => []),
    checkUpdates: vi.fn(async () => ({ checked: 3, updatesAvailable: 3 })),
    install: vi.fn(),
    uninstall: vi.fn(),
    startUpdate: (...a: unknown[]) => startUpdate(...a),
    getUpdate: (...a: unknown[]) => getUpdate(...a),
  },
}));

// Fast polling so the real waitForPackageUpdateJob loop runs in milliseconds.
vi.mock('../../../../services/api/packageUpdates', async (orig) => {
  const real = await orig<typeof import('../../../../services/api/packageUpdates')>();
  return {
    ...real,
    waitForPackageUpdateJob: (f: never, id: string, cb: never) =>
      real.waitForPackageUpdateJob(f, id, cb, { intervalMs: 20 }),
  };
});

import ServerModManagerTab from '../ServerModManagerTab';

function renderTab() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ServerModManagerTab
        serverId="srv-1"
        serverGameVersion="1.21.4"
        modManagerConfig={{ providers: ['modrinth'], targets: ['mods'] }}
      />
    </QueryClientProvider>,
  );
}

async function openUpdateAll() {
  fireEvent.click(await screen.findByRole('button', { name: /tabs\.mods\.tabInstalled/ }));
  return screen.findByRole('button', { name: /tabs\.mods\.updateAllCount#3/ }, { timeout: 5000 });
}

describe('ServerModManagerTab update-all (mocked background job)', () => {
  beforeEach(() => {
    startUpdate.mockResolvedValue({ jobId: 'job-1', status: 'queued', total: 3 });
    let poll = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    (globalThis as { __releaseJob?: () => void }).__releaseJob = release;
    getUpdate.mockImplementation(async () => {
      poll += 1;
      if (poll === 1) return job(0, 'running');
      if (poll === 2) return job(1, 'running', [{ filename: 'alpha.jar', success: true }]);
      await gate;
      return job(3, 'completed', [
        { filename: 'alpha.jar', success: true },
        { filename: 'beta.jar', success: true },
        { filename: 'gamma.jar', success: false, error: 'checksum mismatch' },
      ]);
    });
  });
  afterEach(() => { cleanup(); vi.clearAllMocks(); });

  it('starts a job, shows live progress, and reports the final result', { timeout: 15000 }, async () => {
    renderTab();

    fireEvent.click(await openUpdateAll());

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /shared\.updateConfirm\.updateAll/ }));

    await waitFor(() => expect(startUpdate).toHaveBeenCalledWith('srv-1', ['alpha.jar', 'beta.jar', 'gamma.jar']));

    // Progress advances while the job is still running.
    const status = await screen.findByText(/shared\.updateConfirm\.progress:1\/3/);
    expect(status.getAttribute('role')).toBe('status');

    (globalThis as { __releaseJob?: () => void }).__releaseJob?.();

    await waitFor(() => expect(notifySuccess).toHaveBeenCalledWith('tabs.mods.updateSomeSucceeded#2'));
    expect(notifyError).toHaveBeenCalledWith('tabs.mods.updateSomeFailed#1');
    expect(getUpdate).toHaveBeenCalledWith('srv-1', 'job-1');
    await waitFor(() => expect(screen.queryByText(/shared\.updateConfirm\.progress/)).toBeNull());
  });

  it('shows a failure notice when the job cannot be started', { timeout: 15000 }, async () => {
    startUpdate.mockRejectedValueOnce(new Error('boom'));
    renderTab();
    fireEvent.click(await openUpdateAll());
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /shared\.updateConfirm\.updateAll/ }));
    await waitFor(() => expect(notifyError).toHaveBeenCalledWith('tabs.mods.updateFailed'));
    expect(getUpdate).not.toHaveBeenCalled();
  });
});
