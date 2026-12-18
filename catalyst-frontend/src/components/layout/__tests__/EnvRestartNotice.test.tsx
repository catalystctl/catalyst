/**
 * EnvRestartNotice — the global "Restart required" prompt.
 *
 * Regression: the prompt used to be a blocking modal that reappeared on every
 * page load, so an operator with a pending (or spurious) restart could not use
 * the panel. It now lists the pending variables and remembers "Later" for that
 * exact pending set.
 *
 * Round 2 (audit A-fix): it is a non-blocking banner, not an AlertDialog — a
 * pending environment change must never trap focus or cover the panel.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, cleanup, fireEvent } from '@testing-library/react';

const h = vi.hoisted(() => ({
  status: {
    restartRequired: true,
    changedKeys: ['PUBLIC_URL', 'CORS_ORIGIN'],
    strategy: 'supervised' as const,
  },
  mutate: vi.fn(),
  invalidate: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock('../../../hooks/useAuth', () => ({
  useAuth: () => ({ user: { permissions: ['admin.write'] }, refresh: h.refresh }),
}));

vi.mock('../../../hooks/useAdmin', () => ({
  useEnvRestartStatus: () => ({ data: h.status }),
  useRestartPanel: () => ({ mutate: h.mutate, isPending: false }),
}));

vi.mock('../../../lib/queryClient', () => ({
  queryClient: { invalidateQueries: h.invalidate },
}));

import EnvRestartNotice from '../EnvRestartNotice';

describe('EnvRestartNotice', () => {
  beforeEach(() => {
    window.localStorage.clear();
    h.mutate.mockReset();
    h.invalidate.mockReset();
    h.invalidate.mockResolvedValue(undefined);
    h.refresh.mockReset();
    h.refresh.mockResolvedValue(undefined);
    h.status = {
      restartRequired: true,
      changedKeys: ['PUBLIC_URL', 'CORS_ORIGIN'],
      strategy: 'supervised',
    };
  });

  afterEach(cleanup);

  it('lists the pending variables', () => {
    render(<EnvRestartNotice />);
    expect(screen.getByText('Restart required')).toBeInTheDocument();
    expect(screen.getByText('Waiting on: PUBLIC_URL, CORS_ORIGIN')).toBeInTheDocument();
  });

  it('remembers "Later" across reloads for the same pending set', () => {
    const first = render(<EnvRestartNotice />);
    fireEvent.click(screen.getAllByRole('button', { name: /Later|Close/ })[0]);
    expect(screen.queryByText('Restart required')).not.toBeInTheDocument();
    first.unmount();

    // A fresh mount (page reload) must not show the same prompt again.
    render(<EnvRestartNotice />);
    expect(screen.queryByText('Restart required')).not.toBeInTheDocument();
  });

  it('shows again when a different change is pending', () => {
    const first = render(<EnvRestartNotice />);
    fireEvent.click(screen.getAllByRole('button', { name: /Later|Close/ })[0]);
    first.unmount();

    h.status = { restartRequired: true, changedKeys: ['LOG_LEVEL'], strategy: 'supervised' };
    render(<EnvRestartNotice />);
    expect(screen.getByText('Waiting on: LOG_LEVEL')).toBeInTheDocument();
  });

  it('renders nothing when no restart is required', () => {
    h.status = { restartRequired: false, changedKeys: [], strategy: 'supervised' };
    render(<EnvRestartNotice />);
    expect(screen.queryByText('Restart required')).not.toBeInTheDocument();
  });

  // ── Non-blocking banner (was a focus-trapping AlertDialog) ──

  it('renders as a status banner, not a modal dialog', () => {
    render(<EnvRestartNotice />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(document.querySelector('[aria-modal="true"]')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Restart required');
  });

  it('does not lock the page behind it', () => {
    render(<EnvRestartNotice />);
    expect(document.body.style.overflow).not.toBe('hidden');
  });

  it('restarts the panel from the banner action', () => {
    render(<EnvRestartNotice />);
    fireEvent.click(screen.getByRole('button', { name: 'Restart panel' }));
    expect(h.mutate).toHaveBeenCalledOnce();
  });

  // ── In-place recovery instead of a page reload ──

  it('refreshes state in place once the panel answers /api/health', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({ ok: false })
        .mockResolvedValueOnce({ ok: true });
      vi.stubGlobal('fetch', fetchMock);
      h.mutate.mockImplementation((_vars: unknown, opts?: { onSuccess?: () => void }) => {
        opts?.onSuccess?.();
      });
      h.invalidate.mockImplementation(async () => {
        h.status = { restartRequired: false, changedKeys: [], strategy: 'supervised' };
      });

      render(<EnvRestartNotice />);
      fireEvent.click(screen.getByRole('button', { name: 'Restart panel' }));

      // First poll fires immediately and fails — the backend is still down.
      await act(async () => {
        await Promise.resolve();
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith('/api/health', { cache: 'no-store' });
      expect(screen.getByText(/The panel is restarting/)).toBeInTheDocument();
      expect(h.invalidate).not.toHaveBeenCalled();
      expect(h.refresh).not.toHaveBeenCalled();

      // The next interval tick sees the panel healthy: recover in place.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });

      expect(h.invalidate).toHaveBeenCalledTimes(1);
      expect(h.invalidate).toHaveBeenCalledWith({});
      expect(h.refresh).toHaveBeenCalledTimes(1);
      // The notice clears its pending state and closes.
      expect(screen.queryByRole('status')).not.toBeInTheDocument();

      // Polling stopped: no further /api/health requests.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('shows the prompt again for a new pending change after a recovery', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
      h.mutate.mockImplementation((_vars: unknown, opts?: { onSuccess?: () => void }) => {
        opts?.onSuccess?.();
      });
      h.invalidate.mockImplementation(async () => {
        h.status = { restartRequired: false, changedKeys: [], strategy: 'supervised' };
      });

      const view = render(<EnvRestartNotice />);
      fireEvent.click(screen.getByRole('button', { name: 'Restart panel' }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.queryByRole('status')).not.toBeInTheDocument();

      // The invalidated status query refetches fresh data for another change.
      h.status = {
        restartRequired: true,
        changedKeys: ['LOG_LEVEL'],
        strategy: 'supervised',
      };
      view.rerender(<EnvRestartNotice />);
      expect(screen.getByText('Waiting on: LOG_LEVEL')).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('keeps polling and recovers when the status refetch clears keys before health answers', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({ ok: false })
        .mockResolvedValueOnce({ ok: true });
      vi.stubGlobal('fetch', fetchMock);
      h.mutate.mockImplementation((_vars: unknown, opts?: { onSuccess?: () => void }) => {
        opts?.onSuccess?.();
      });

      const view = render(<EnvRestartNotice />);
      fireEvent.click(screen.getByRole('button', { name: 'Restart panel' }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // A status refetch lands first and reports nothing pending.
      h.status = { restartRequired: false, changedKeys: [], strategy: 'supervised' };
      view.rerender(<EnvRestartNotice />);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(h.invalidate).toHaveBeenCalledWith({});
      expect(h.refresh).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('shows the prompt again when the restart did not apply the change', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
      h.mutate.mockImplementation((_vars: unknown, opts?: { onSuccess?: () => void }) => {
        opts?.onSuccess?.();
      });
      // Refetch still reports the same pending keys.
      h.invalidate.mockResolvedValue(undefined);

      render(<EnvRestartNotice />);
      fireEvent.click(screen.getByRole('button', { name: 'Restart panel' }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(h.invalidate).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('button', { name: 'Restart panel' })).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
