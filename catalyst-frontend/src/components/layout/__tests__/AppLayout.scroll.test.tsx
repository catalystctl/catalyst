/**
 * Issue #399: the shell's page scroller used to be width-capped inside an
 * overflow-hidden pane, so the blank gutters beside the 1600px column fell
 * outside the element that scrolls — a wheel there scrolled nothing.
 *
 * jsdom has no layout, so this pins the structure the fix relies on: the page
 * scroller is a direct child of the pane (it spans the whole pane, gutters
 * included) and the width cap lives *inside* it. Rendering the existing
 * max-width wrapper around the scroller again would fail these assertions,
 * which is exactly the regression.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';

const route = vi.hoisted(() => ({ pathname: '/dashboard' }));

vi.mock('react-router', () => ({
  Outlet: () => <div data-testid="page" />,
  useLocation: () => ({ pathname: route.pathname, search: '', hash: '', state: null, key: 'test' }),
}));

vi.mock('../Sidebar', () => ({ default: () => <aside data-testid="sidebar" /> }));
vi.mock('../Breadcrumbs', () => ({ default: () => <nav data-testid="breadcrumbs" /> }));
vi.mock('../FleetHeartbeat', () => ({ default: () => null }));
vi.mock('../DataFreshness', () => ({ default: () => null }));
vi.mock('../EnvRestartNotice', () => ({ default: () => null }));
vi.mock('../../shared/UpdateNotification', () => ({ default: () => null }));
vi.mock('../../servers/EulaPrompt', () => ({ default: () => null }));
vi.mock('../../files/UploadProgressIndicator', () => ({ default: () => <div data-testid="upload-progress" /> }));
vi.mock('../../files/DownloadProgressIndicator', () => ({ default: () => <div data-testid="download-progress" /> }));
vi.mock('../../../hooks/useServerStateUpdates', () => ({ useServerStateUpdates: () => {} }));
vi.mock('../../../hooks/useEffectiveAccess', () => ({ useEffectiveAccess: () => ({ check: () => false }) }));
vi.mock('../../../hooks/useSseAdminEvents', () => ({ useSseAdminEvents: () => {} }));
vi.mock('../../../hooks/useProfileSync', () => ({ useProfileSync: () => {} }));
vi.mock('../../../hooks/usePanelBranding', () => ({
  usePanelBranding: () => ({ panelName: 'Catalyst', logoUrl: null, faviconUrl: null }),
}));
vi.mock('../../../hooks/useKeyboardShortcut', () => ({ useCmdK: () => {} }));

import AppLayout from '../AppLayout';
import { useUploadStore, resetUploadStoreForTests } from '../../../stores/uploadStore';
import { useDownloadStore, resetDownloadStoreForTests } from '../../../stores/downloadStore';

// jsdom implements neither of these; the shell asks for both on mount.
beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

function renderShell(pathname: string) {
  route.pathname = pathname;
  const { container } = render(<AppLayout />);
  return container;
}

const CAP = '.max-w-\\[1600px\\]';

afterEach(() => {
  cleanup();
  resetUploadStoreForTests();
  resetDownloadStoreForTests();
  route.pathname = '/dashboard';
  window.localStorage.clear();
});

describe('AppLayout page scroll region', () => {
  it('spans the whole pane: the scroller is a direct child of #main-content', () => {
    const container = renderShell('/dashboard');
    const main = container.querySelector('#main-content');
    expect(main).not.toBeNull();
    const scroller = main!.querySelector('[data-page-scroll]');
    expect(scroller).not.toBeNull();
    // Nothing width-capped or padded may sit between the pane and the scroller:
    // that is the gutter the wheel used to die in.
    expect(scroller!.parentElement).toBe(main);
  });

  it('caps the reading width inside the scroller', () => {
    const container = renderShell('/dashboard');
    const scroller = container.querySelector('#main-content [data-page-scroll]')!;
    const column = scroller.querySelector(CAP);
    expect(column).not.toBeNull();
    expect(column!.contains(container.querySelector('[data-testid="page"]'))).toBe(true);
  });

  it('keeps the marquee fixed outside the scroller and aligned with the column', () => {
    const container = renderShell('/dashboard');
    const main = container.querySelector('#main-content')!;
    const scroller = main.querySelector('[data-page-scroll]')!;
    const marquee = main.querySelector('header')!;
    expect(scroller.contains(marquee)).toBe(false);
    // The fixed chrome is capped too, so it does not drift from the page column.
    expect(marquee.closest(CAP)).not.toBeNull();
  });

  it('never caps the pane itself', () => {
    const main = renderShell('/dashboard').querySelector<HTMLElement>('#main-content')!;
    expect(main.className).not.toMatch(/max-w-/);
    expect(main.className).toMatch(/overflow-hidden/);
  });

  it('keeps the same contract for the server workspace, which owns its scroller', () => {
    const container = renderShell('/servers/demo-server-1/admin');
    const main = container.querySelector('#main-content')!;
    const scroller = main.querySelector('[data-page-scroll]')!;
    expect(scroller.parentElement).toBe(main);
    expect(scroller.querySelector(CAP)).not.toBeNull();
  });
});

describe('AppLayout progress indicators', () => {
  it('mounts only while upload or download sessions exist', async () => {
    const container = renderShell('/dashboard');
    expect(container.querySelector('[data-testid="upload-progress"]')).toBeNull();
    expect(container.querySelector('[data-testid="download-progress"]')).toBeNull();

    let uploadId = '';
    let downloadId = '';
    act(() => {
      uploadId = useUploadStore.getState().beginSession([{ path: '/tmp/upload', name: 'upload' }]);
      downloadId = useDownloadStore.getState().beginSession([{ path: '/tmp/download', name: 'download' }]);
    });
    await waitFor(() => {
      expect(container.querySelector('[data-testid="upload-progress"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="download-progress"]')).not.toBeNull();
    });

    act(() => {
      useUploadStore.getState().dismissSession(uploadId);
      useDownloadStore.getState().dismissSession(downloadId);
    });
    await waitFor(() => {
      expect(container.querySelector('[data-testid="upload-progress"]')).toBeNull();
      expect(container.querySelector('[data-testid="download-progress"]')).toBeNull();
    });
  });
});