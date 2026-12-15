/**
 * UpdateProgressModal — completion detection after a panel update.
 *
 * Regressions pinned here:
 *  1. Customer report, 1.85.0 → 1.85.1: the restart watch deactivated as soon
 *     as the polled state flipped `restarting → idle`. The NEW backend boots
 *     with in-memory state `idle`, so the 2s poll could flip the phase before
 *     the 15s grace ended, cancelling the /health probe — the page never
 *     auto-reloaded and the "update available" flyout stayed until a manual
 *     refresh. The watch must be STICKY.
 *  2. Issue #393: any successful /health used to mean "panel back". A healthy
 *     OLD instance, or nginx's index.html SPA fallback answering /health with
 *     HTTP 200, made the dialog announce completion while the requested
 *     release was not running. Completion now requires the restarted backend
 *     to confirm the requested release (version in /health) or a durable
 *     update result written for THIS attempt — including after the container
 *     was recreated and the in-memory state reset.
 *  3. The boot `completed` state (durable result → SSE) also counts as
 *     confirmed, and close is not blocked once the update is confirmed.
 *  4. Issue #427: the sticky watch used to outlive a dismissal. Close clears
 *     the attempt (and so the target version) but kept polling /health, which
 *     nothing could confirm any more. Dismissal now ends the watch; the
 *     stickiness only spans phase flips of the same open attempt.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';

const { queryState, healthMock } = vi.hoisted(() => ({
  queryState: { current: undefined as any },
  healthMock: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    // Interpolate `{{time}}` so assertions can see the rendered value, which
    // is what pins the "Started …" label's tense.
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && 'time' in opts
        ? `${key} ${String(opts.time)}`
        : opts && 'version' in opts
          ? `${key} ${String(opts.version)}`
          : key,
  }),
}));

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQuery: ({ queryKey }: any) => {
      void queryKey;
      return { data: queryState.current };
    },
    useQueryClient: () => ({
      invalidateQueries: vi.fn(),
      setQueryData: vi.fn(),
    }),
  };
});

vi.mock('@/components/ui/dialog', () => {
  const h = () => (props: any) => {
    const { children } = props;
    void props;
    return <div>{children}</div>;
  };
  return {
    Dialog: ({ children, open }: any) => (open ? <div>{children}</div> : null),
    DialogContent: h(),
    DialogHeader: h(),
    DialogTitle: h(),
    DialogDescription: h(),
    DialogBody: h(),
    DialogFooter: h(),
  };
});

vi.mock('@/components/ui/button', () => ({
  Button: ({ children, onClick, disabled }: any) => (
    <button onClick={onClick} disabled={disabled}>{children}</button>
  ),
}));

vi.mock('@/components/deck/primitives', () => ({
  BracketLabel: ({ children }: any) => <span>{children}</span>,
  StatusLed: () => <span />,
}));

// The real `@/i18n/format` is used on purpose: the "Started …" label's tense
// is exactly what regressed, so mocking the formatter would hide it.

vi.mock('../../services/api/admin', () => ({
  adminApi: { updateState: vi.fn(async () => queryState.current) },
}));

vi.mock('framer-motion', () => ({
  motion: { div: ({ children }: any) => <div>{children}</div> },
  AnimatePresence: ({ children }: any) => <>{children}</>,
}));

import UpdateProgressModal from '../UpdateProgressModal';

const ATTEMPT = {
  attemptId: 'attempt-1',
  fromVersion: '1.92.0',
  targetVersion: '1.93.0',
  startedAt: new Date().toISOString(),
  phase: 'restarting' as const,
};

function mockHealthDown() {
  healthMock.mockImplementation(() => Promise.reject(new Error('down')));
}

/** A live backend: JSON from the panel, with its running version. */
function mockHealthVersion(version: string) {
  healthMock.mockImplementation(() =>
    Promise.resolve({
      ok: true,
      headers: { get: () => 'application/json; charset=utf-8' },
      json: async () => ({ status: 'ok', redis: 'disabled', version }),
    }),
  );
}

/** The nginx SPA fallback: HTTP 200 but an HTML document, not the backend. */
function mockHealthHtmlFallback() {
  healthMock.mockImplementation(() =>
    Promise.resolve({
      ok: true,
      headers: { get: () => 'text/html' },
      json: async () => {
        throw new SyntaxError('Unexpected token <');
      },
    }),
  );
}

describe('UpdateProgressModal post-update confirmation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    queryState.current = undefined;
    mockHealthDown();
    // The restart watch probes /health with bare fetch (not apiClient).
    global.fetch = healthMock as unknown as typeof fetch;
    // jsdom's location.reload is a non-configurable no-op — replace the whole
    // location object so reload calls are observable.
    vi.stubGlobal('location', { ...window.location, reload: vi.fn() });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const reloadSpy = () => (location.reload as unknown as ReturnType<typeof vi.fn>);

  const renderModal = () => render(<UpdateProgressModal open onClose={() => {}} />);

  it('reloads after restarting → idle flip once /health confirms the requested release (sticky watch)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    queryState.current = { state: 'restarting', message: null, logs: [], attempt: ATTEMPT };
    renderModal();
    // flush mount effects (fetch/health rejections land as microtasks)
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    // Grace period (15s) + first probe: backend still down.
    await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
    expect(reloadSpy()).not.toHaveBeenCalled();

    // The poll hits the NEW backend, which reports `idle` (its in-memory
    // state boots at idle, and the attempt was consumed at boot).
    await act(async () => {
      queryState.current = { state: 'idle', message: null, logs: [] };
      await vi.advanceTimersByTimeAsync(3_000);
    });

    // The watch must still be alive: next probe confirms 1.93.0 → reload.
    mockHealthVersion('1.93.0');
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(reloadSpy()).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('catalyst-update-completed-toast')).toBe('1');
  });

  it('does NOT confirm while the old version still answers /health (#393)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    queryState.current = { state: 'restarting', message: null, logs: [], attempt: ATTEMPT };
    renderModal();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    // A healthy OLD instance: same panel, previous release.
    mockHealthVersion('1.92.0');
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });

    expect(reloadSpy()).not.toHaveBeenCalled();
    expect(screen.queryByText('update.progress.complete')).not.toBeInTheDocument();
    // The dialog says which version answered instead of claiming success.
    expect(screen.getByText('update.progress.unconfirmed.title')).toBeInTheDocument();
    expect(
      screen.getByText('update.progress.unconfirmed.description 1.92.0'),
    ).toBeInTheDocument();
  });

  it('treats an HTML 200 from the SPA fallback as "still down" (#393)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    queryState.current = { state: 'restarting', message: null, logs: [], attempt: ATTEMPT };
    renderModal();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    mockHealthHtmlFallback();
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });

    expect(reloadSpy()).not.toHaveBeenCalled();
    expect(screen.queryByText('update.progress.complete')).not.toBeInTheDocument();
    // An HTML body carries no version, so no "unconfirmed" claim either.
    expect(screen.queryByText('update.progress.unconfirmed.title')).not.toBeInTheDocument();
  });

  it('confirms from the durable result after the container was recreated (#393)', async () => {
    queryState.current = { state: 'restarting', message: null, logs: [], attempt: ATTEMPT };
    const { rerender } = renderModal();
    await act(async () => { /* flush mount effects */ });

    // The helper recreated the container: the new backend boots with no
    // in-memory phase and no attempt file, only the durable verdict.
    queryState.current = {
      state: 'idle',
      message: null,
      logs: [],
      attempt: null,
      result: {
        status: 'completed',
        attemptId: ATTEMPT.attemptId,
        targetVersion: '1.93.0',
        runningVersion: '1.93.0',
        at: new Date().toISOString(),
      },
    };
    rerender(<UpdateProgressModal open onClose={() => {}} />);

    expect(screen.getByText('update.progress.complete')).toBeInTheDocument();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 2_800));
    });
    expect(reloadSpy()).toHaveBeenCalledTimes(1);
  });

  it('ignores a durable result from a different attempt', async () => {
    queryState.current = { state: 'restarting', message: null, logs: [], attempt: ATTEMPT };
    const { rerender } = renderModal();
    await act(async () => { /* flush mount effects */ });

    queryState.current = {
      state: 'idle',
      message: null,
      logs: [],
      result: {
        status: 'completed',
        attemptId: 'some-earlier-update',
        targetVersion: '1.93.0',
        runningVersion: '1.93.0',
        at: new Date().toISOString(),
      },
    };
    rerender(<UpdateProgressModal open onClose={() => {}} />);

    expect(screen.queryByText('update.progress.complete')).not.toBeInTheDocument();
    expect(reloadSpy()).not.toHaveBeenCalled();
  });

  it('reports an unconfirmed durable result instead of success (#393)', async () => {
    queryState.current = { state: 'restarting', message: null, logs: [], attempt: ATTEMPT };
    const { rerender } = renderModal();
    await act(async () => { /* flush mount effects */ });

    queryState.current = {
      state: 'idle',
      message: null,
      logs: [],
      result: {
        status: 'unconfirmed',
        attemptId: ATTEMPT.attemptId,
        targetVersion: '1.93.0',
        runningVersion: '1.92.0',
        at: new Date().toISOString(),
        reason: 'version-mismatch',
      },
    };
    rerender(<UpdateProgressModal open onClose={() => {}} />);

    expect(screen.queryByText('update.progress.complete')).not.toBeInTheDocument();
    expect(
      screen.getByText('update.progress.unconfirmed.description 1.92.0'),
    ).toBeInTheDocument();
    expect(reloadSpy()).not.toHaveBeenCalled();
  });

  it('close is enabled once an unconfirmed result ends the wait', async () => {
    queryState.current = {
      state: 'idle',
      message: null,
      logs: [],
      result: {
        status: 'unconfirmed',
        attemptId: 'attempt-1',
        targetVersion: '1.93.0',
        runningVersion: '1.92.0',
        at: new Date().toISOString(),
        reason: 'version-mismatch',
      },
    };
    renderModal();

    const close = await screen.findByRole('button');
    expect(close).not.toBeDisabled();
  });

  it('treats the boot-announced completed state as confirmed and reloads', async () => {
    queryState.current = { state: 'completed', message: 'Panel update complete.', logs: [] };
    renderModal();

    await waitFor(() => {
      expect(screen.getByText('update.progress.complete')).toBeInTheDocument();
    });

    // Success lingers 2.5s, then reloads — no health probing needed.
    expect(reloadSpy()).not.toHaveBeenCalled();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 2_800));
    });
    expect(reloadSpy()).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('catalyst-update-completed-toast')).toBe('1');
  });

  it('close is enabled once the panel is back (not blocked on idle)', async () => {
    queryState.current = { state: 'completed', message: null, logs: [] };
    renderModal();

    const close = await screen.findByRole('button');
    expect(close).not.toBeDisabled();
  });

  it('close stays blocked while the update is running and panel is down', async () => {
    queryState.current = { state: 'pulling', message: null, logs: [] };
    renderModal();

    const close = await screen.findByRole('button');
    expect(close).toBeDisabled();
  });

  it('stops probing /health once the dialog is dismissed (#427)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    queryState.current = { state: 'restarting', message: null, logs: [], attempt: ATTEMPT };
    const { rerender } = render(<UpdateProgressModal open onClose={() => {}} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    // Grace period elapses; the OLD panel answers healthy with its old release.
    mockHealthVersion('1.92.0');
    await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
    expect(healthMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText('update.progress.unconfirmed.title')).toBeInTheDocument();

    // The admin dismisses the dialog (allowed: the old release is verifiably
    // answering). The parent keeps the modal mounted.
    await act(async () => {
      rerender(<UpdateProgressModal open={false} onClose={() => {}} />);
    });
    const requestsAtDismissal = healthMock.mock.calls.length;
    expect(requestsAtDismissal).toBeGreaterThan(0);

    // Several probe intervals later: no further request was scheduled.
    // Grace period (15s) + several probe intervals (3s) later: nothing more.
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000 + 5 * 3_000); });
    expect(healthMock.mock.calls.length).toBe(requestsAtDismissal);
    expect(reloadSpy()).not.toHaveBeenCalled();

    // Reopened during the same restart: the watch starts over for the new
    // open attempt and still confirms the requested release.
    queryState.current = { state: 'restarting', message: null, logs: [], attempt: ATTEMPT };
    await act(async () => {
      rerender(<UpdateProgressModal open onClose={() => {}} />);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000 + 1_000); });
    expect(healthMock.mock.calls.length).toBeGreaterThan(requestsAtDismissal);
  });

  describe('"Started …" label (server clock skew)', () => {
    afterEach(async () => {
      const { default: i18n } = await import('@/i18n');
      await i18n.changeLanguage('en');
    });

    /** The rendered "Started …" line, once the poll resolves. */
    const startedLabel = () =>
      screen.findByText(/^update\.progress\.started /, undefined, { timeout: 2_000 });

    // Regression (customer report): the modal formatted `startedAt` with
    // `Intl.RelativeTimeFormat`, which is direction-agnostic. The panel writes
    // `startedAt` with the SERVER clock; when that clock runs ahead of the
    // browser's, a pull that had already begun rendered as the countdown
    // "Started in 24 seconds".
    it('never renders a countdown when the server clock is ahead', async () => {
      queryState.current = {
        state: 'pulling',
        message: 'Downloading the latest Catalyst images (this can take a few minutes)…',
        // 24s in the browser's future — the exact skew from the report.
        startedAt: new Date(Date.now() + 24_000).toISOString(),
        logs: [],
      };
      renderModal();

      const label = await startedLabel();
      expect(label.textContent).toContain('update.progress.started now');
      expect(label.textContent).not.toMatch(/\bin \d+ (second|minute|hour|day)/i);
    });

    it('renders elapsed time for a start that is already in the past', async () => {
      queryState.current = {
        state: 'pulling',
        message: null,
        startedAt: new Date(Date.now() - 3 * 60_000).toISOString(),
        logs: [],
      };
      renderModal();

      const label = await startedLabel();
      expect(label.textContent).toContain('3 minutes ago');
    });

    it('describes a just-started update as "now", not "0 seconds ago"', async () => {
      queryState.current = {
        state: 'pulling',
        message: null,
        startedAt: new Date(Date.now()).toISOString(),
        logs: [],
      };
      renderModal();

      const label = await startedLabel();
      expect(label.textContent).toContain('update.progress.started now');
      expect(label.textContent).not.toContain('0 seconds');
    });
  });
});