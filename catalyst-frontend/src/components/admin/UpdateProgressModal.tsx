import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { motion } from 'motion/react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Loader2,
  RefreshCw,
  Terminal,
  XCircle,
} from 'lucide-react';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { BracketLabel, StatusLed } from '@/components/deck/primitives';
import { qk } from '@/lib/queryKeys';
import { formatTimeSince } from '@/i18n/format';
import { adminApi } from '../../services/api/admin';
import { UPDATE_RELOADED_STORAGE_KEY } from '../../lib/updateReloadToast';
import { PANEL_VERSION } from '../../utils/version';

const normalizeVersion = (v: string | null | undefined) => String(v ?? '').trim().replace(/^v/i, '');

export { consumePostUpdateReloadToast } from '../../lib/updateReloadToast';

/** How long to wait in `restarting` before probing the panel again. */
const RESTART_GRACE_MS = 15_000;
/** Probe interval while waiting for the panel to come back. */
const RESTART_PROBE_MS = 3_000;
/** How long the success state stays before the page reloads. */
const SUCCESS_LINGER_MS = 2_500;
/** A durable result older than this cannot describe the update in view. */
const RESULT_MAX_AGE_MS = 2 * 60_000;

/** Strip a leading `v`; reject anything that is not 2/3-part numeric semver. */
function normalizePanelVersion(version: unknown): string | null {
  if (typeof version !== 'string') return null;
  const normalized = version.trim().replace(/^v/i, '');
  return /^\d+\.\d+(\.\d+)?$/.test(normalized) ? normalized : null;
}

/** True when `running` is the requested release or newer. */
function releaseAtLeast(running: string, target: string): boolean {
  const runningParts = running.split('.').map(Number);
  const targetParts = target.split('.').map(Number);
  const length = Math.max(runningParts.length, targetParts.length);
  for (let i = 0; i < length; i += 1) {
    const r = runningParts[i] ?? 0;
    const t = targetParts[i] ?? 0;
    if (r > t) return true;
    if (r < t) return false;
  }
  return true;
}

interface RestartWatch {
  /** The backend confirmed the requested release is running. */
  confirmed: boolean;
  /** A healthy panel answered, but reports this older version. */
  reportedVersion: string | null;
}

/**
 * After the backend swaps containers the old process (and this page's
 * queries) are gone — the state endpoint can no longer report completion.
 * Instead, once `restarting` has held for RESTART_GRACE_MS, probe the public
 * /health endpoint until it answers with a version at least the one the
 * update requested.
 *
 * A 200 from `/health` is NOT enough (#393): the old container can still be
 * healthy, and nginx's SPA fallback used to answer an unproxied /health with
 * index.html + 200. 'completed' now requires JSON from the panel whose
 * version confirms the requested release — or the durable result the
 * restarted backend writes (handled by the caller).
 *
 * The watch is STICKY: the new backend boots with in-memory state `idle`, so
 * the modal's 2s poll can flip `restarting → idle` before the grace period
 * ends. Deactivating on that flip used to cancel the probe entirely and the
 * page never reloaded (the popup stayed until a manual refresh). Once
 * `restarting` is seen, watching continues regardless of later phase flips —
 * but only until the dialog is dismissed (#427).
 */
function usePanelRestartWatch(
  open: boolean,
  active: boolean,
  targetVersion: string | null,
): RestartWatch {
  const [confirmed, setConfirmed] = useState(false);
  const [reportedVersion, setReportedVersion] = useState<string | null>(null);
  const everActiveRef = useRef(false);
  if (open && active) everActiveRef.current = true;
  // Sticky across phase flips while OPEN; a dismissal ends the watch for good.
  // Without a target (the modal clears it on close) no probe can ever
  // confirm, so a sticky watch after dismissal polled /health forever (#427).
  const watching = open && (active || everActiveRef.current);
  useEffect(() => {
    if (open) return;
    everActiveRef.current = false;
    // A dismissed modal must not reopen with the previous attempt's verdict.
    setConfirmed(false);
    setReportedVersion(null);
  }, [open]);
  useEffect(() => {
    if (!watching) return;
    let probeTimer: number | undefined;
    let cancelled = false;

    const probe = async () => {
      try {
        const res = await fetch('/health', {
          credentials: 'include',
          cache: 'no-store',
          headers: { Accept: 'application/json' },
        });
        if (cancelled) return;
        // An HTML document is the SPA fallback, not a live backend.
        const contentType = res.headers.get('content-type') ?? '';
        const isJson = contentType.toLowerCase().includes('application/json');
        const body = res.ok && isJson
          ? ((await res.json()) as { status?: unknown; version?: unknown })
          : null;
        const version = normalizePanelVersion(body?.version);
        if (body?.status === 'ok' && version && targetVersion) {
          if (cancelled) return;
          // A healthy OLD instance is not a completed update: only the
          // requested release (or newer) confirms it. Without a known target
          // nothing can be confirmed here — the durable result decides.
          if (releaseAtLeast(version, targetVersion)) {
            setConfirmed(true);
            return;
          }
          setReportedVersion(version);
        }
      } catch {
        /* panel still down */
      }
      if (!cancelled) probeTimer = window.setTimeout(probe, RESTART_PROBE_MS);
    };

    const graceTimeout = window.setTimeout(probe, RESTART_GRACE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(graceTimeout);
      if (probeTimer) window.clearTimeout(probeTimer);
    };
    // `watching` (not `active`) is intentional: see the stickiness note above.
  }, [watching, targetVersion]);
  return { confirmed, reportedVersion };
}

function PhaseStep({
  label,
  description,
  status,
}: {
  label: string;
  description: string;
  status: 'done' | 'active' | 'pending' | 'failed';
}) {
  const { t } = useTranslation('admin');
  const icon =
    status === 'done' ? (
      <CheckCircle2 className="h-4 w-4 text-success" />
    ) : status === 'active' ? (
      <Loader2 className="h-4 w-4 animate-spin text-primary" />
    ) : status === 'failed' ? (
      <XCircle className="h-4 w-4 text-danger" />
    ) : (
      <span className="h-2 w-2 shrink-0 rounded-sm bg-surface-3" />
    );

  return (
    <div className="flex items-start gap-3">
      <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center">{icon}</div>
      <div className="min-w-0">
        <div
          className={`text-sm font-medium ${
            status === 'pending' ? 'text-muted-foreground' : status === 'failed' ? 'text-danger' : 'text-foreground'
          }`}
        >
          {label}
          {status === 'done' && <span className="ml-2 text-mini font-normal text-success">{t('update.progress.done')}</span>}
        </div>
        <div className="mt-0.5 text-mini text-muted-foreground">{description}</div>
      </div>
    </div>
  );
}

/**
 * Modal shown while a panel update runs. Polls GET /api/admin/update/state
 * (admin.write only) and renders a step list plus the live backend logs:
 * pulling images → restarting containers. Survives the flyout disappearing;
 * also mounted on the admin System page.
 */
function UpdateLogViewer({ logs, live }: { logs: string[]; live: boolean }) {
  const { t } = useTranslation('admin');
  const scrollRef = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [logs.length]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(logs.join('\n'));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard unavailable
    }
  };

  return (
    <div className="deck-panel overflow-hidden">
      <div className="flex items-center justify-between border-b border-border/50 bg-surface-1/40 px-3 py-1.5">
        <div className="flex items-center gap-2 text-micro text-muted-foreground">
          <Terminal className="h-3.5 w-3.5" />
          <BracketLabel tone="muted">{t('update.logs.title')}</BracketLabel>
          {live && (
            <span className="ml-1 inline-flex items-center gap-1.5 text-micro text-muted-foreground">
              <StatusLed tone="go" pulse />
              {t('update.logs.live')}
            </span>
          )}
        </div>
        {logs.length > 0 && (
          <button
            type="button"
            onClick={handleCopy}
            className="flex h-7 items-center gap-1 rounded-sm px-1.5 text-micro text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground"
          >
            {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
            {copied ? t('common:actions.copied') : t('common:actions.copy')}
          </button>
        )}
      </div>
      <div
        ref={scrollRef}
        className="h-64 overflow-y-auto px-3 py-2 font-mono text-micro leading-relaxed tabular-nums"
      >
        {logs.length === 0 ? (
          <div className="flex items-center gap-2 text-muted-foreground/70">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {t('update.logs.waiting')}
          </div>
        ) : (
          logs.map((line, i) => (
            <div key={i} className="whitespace-pre-wrap break-words text-foreground/80">
              {line}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

export default function UpdateProgressModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation('admin');
  const queryClient = useQueryClient();

  const { data: state } = useQuery({
    queryKey: qk.adminUpdateState(),
    queryFn: adminApi.updateState,
    enabled: open,
    refetchInterval: open ? 2_000 : false,
  });

  const phase = state?.state ?? 'idle';
  const restarting = phase === 'restarting';

  // The backend's attempt record is durable, but the restarted process
  // consumes it at boot. Remember the FIRST one seen: the modal needs its id
  // and target release to verify what the new backend reports (#393).
  const [attempt, setAttempt] = useState<{ id: string; targetVersion: string | null } | null>(null);
  const openedAtRef = useRef(Date.now());
  const reloadScheduledRef = useRef(false);
  const prevPhaseRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!open) return;
    if (!state?.attempt) return;
    setAttempt((prev) =>
      prev ?? {
        id: state.attempt!.attemptId,
        targetVersion: state.attempt!.targetVersion ?? null,
      },
    );
  }, [open, state?.attempt]);

  // A durable `completed` result is the restarted backend's own verdict. It
  // must belong to THIS attempt (or, after a page reload, be the result of an
  // update that finished during this session) — a stale result from an
  // earlier update can never confirm a new one.
  const attemptId = attempt?.id ?? null;
  const result = state?.result ?? null;
  const resultAt = result ? Date.parse(result.at) : Number.NaN;
  const resultIsRecent = Number.isNaN(resultAt)
    ? false
    : resultAt >= openedAtRef.current - RESULT_MAX_AGE_MS;
  const resultIsForThisAttempt =
    resultIsRecent &&
    !state?.attempt &&
    (attemptId ? result?.attemptId === attemptId : true);
  const resultConfirms = result?.status === 'completed' && resultIsForThisAttempt;
  const resultUnconfirmed = result?.status === 'unconfirmed' && resultIsForThisAttempt;
  const targetVersion =
    attempt?.targetVersion ?? (resultConfirms ? (result?.targetVersion ?? null) : null);
  const { confirmed: healthConfirms, reportedVersion } = usePanelRestartWatch(
    open,
    open && restarting,
    targetVersion,
  );
  // Three backend-confirmed signals: the /health probe reporting the requested
  // release, the durable result for this attempt, or the boot SSE `completed`
  // event (which the backend only emits after the same version check).
  const panelBack = healthConfirms || resultConfirms || phase === 'completed';

  // The panel is answering but did not confirm the release — show which
  // version it reports instead of pretending the update finished.
  const unconfirmedVersion = panelBack
    ? null
    : resultUnconfirmed
      ? result?.runningVersion ?? null
      : reportedVersion;

  // Keep the last known logs so the terminal does not go blank when the
  // backend goes down for the restart (polls fail) or resets after reboot.
  const [stickyLogs, setStickyLogs] = useState<string[]>([]);
  useEffect(() => {
    if (state?.logs?.length) setStickyLogs(state.logs);
  }, [state?.logs]);
  useEffect(() => {
    if (!open) {
      setStickyLogs([]);
      reloadScheduledRef.current = false;
      prevPhaseRef.current = undefined;
      setAttempt(null);
      openedAtRef.current = Date.now();
    }
  }, [open]);

  const logs = state?.logs?.length ? state.logs : stickyLogs;
  const live = (phase === 'pulling' || phase === 'restarting') && !panelBack;

  // When the panel answers again after a restart: persist the completion
  // toast flag, show "Update complete", then reload into the new version.
  useEffect(() => {
    if (!panelBack || reloadScheduledRef.current) return;
    reloadScheduledRef.current = true;
    try {
      localStorage.setItem(UPDATE_RELOADED_STORAGE_KEY, '1');
    } catch {
      // ignore
    }
    // Only a new release ships a new bundle; if the running bundle already
    // matches the target, refresh data in place instead of reloading.
    const bundleChanged =
      !targetVersion || normalizeVersion(targetVersion) !== normalizeVersion(PANEL_VERSION);
    const timer = window.setTimeout(() => {
      if (bundleChanged) window.location.reload();
      else void queryClient.invalidateQueries();
    }, SUCCESS_LINGER_MS);
    return () => window.clearTimeout(timer);
  }, [panelBack, targetVersion, queryClient]);

  useEffect(() => {
    const current = state?.state;
    if (prevPhaseRef.current && prevPhaseRef.current !== current) {
      // Invalidate the update-check cache so "update available" badges clear
      // as soon as the new version is live (or after a failed attempt).
      queryClient.invalidateQueries({ queryKey: qk.updateCheck() });
      queryClient.invalidateQueries({ queryKey: qk.adminUpdateStatus() });
    }
    prevPhaseRef.current = current;
  }, [state?.state, queryClient]);

  const pullingStatus =
    phase === 'pulling'
      ? 'active'
      : phase === 'restarting'
        ? 'done'
        : phase === 'failed'
          ? 'failed'
          : 'pending';
  const restartingStatus =
    phase === 'restarting' ? 'active' : phase === 'failed' ? 'pending' : 'pending';

  // `completed` means the new backend is up — the update is no longer running.
  // An unconfirmed durable verdict ends the wait too: the update is not going
  // to finish, so the admin must be able to dismiss the dialog.
  // Once the update has been seen running, a later `idle` is the restarted
  // backend's fresh state, not "not started yet" — it must not block closing.
  const [sawRunning, setSawRunning] = useState(false);
  const isRunningPhase = open && (phase === 'pulling' || phase === 'restarting');
  if (isRunningPhase && !sawRunning) setSawRunning(true);
  if (!open && sawRunning) setSawRunning(false);
  const starting = phase === 'idle' && !panelBack && !resultUnconfirmed && !sawRunning;
  const running = phase === 'pulling' || phase === 'restarting' || starting;
  // Once the panel is verifiably answering with the WRONG release the wait is
  // over (nothing more will happen), so the admin can dismiss the dialog.
  const closeBlocked = running && !panelBack && !unconfirmedVersion;

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && closeBlocked) return; onClose(); }}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>{t('update.progress.title')}</DialogTitle>
          <DialogDescription>
            {t('update.progress.description')}
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="space-y-4">
          {panelBack && (
            <div className="flex items-center gap-3 rounded-sm border border-success/20 bg-success-muted/30 px-3 py-2.5">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-success" />
              <div>
                <div className="text-sm font-medium text-foreground">
                  {t('update.progress.complete')}
                </div>
                <div className="mt-0.5 text-mini text-muted-foreground">
                  {t('update.progress.completeDescription')}
                </div>
              </div>
            </div>
          )}
          {!panelBack && (
            <motion.div layout className="space-y-4">
              {starting ? (
                <div className="flex items-center gap-2 rounded-sm border border-border/50 bg-surface-1 px-3 py-1.5 text-mini text-muted-foreground">
                  <RefreshCw className="h-3.5 w-3.5 shrink-0 animate-spin" />
                  {t('update.progress.starting')}
                </div>
              ) : (
                <div className="space-y-4">
                  <PhaseStep
                    label={t('update.progress.pulling.label')}
                    description={t('update.progress.pulling.description')}
                    status={pullingStatus}
                  />
                  {phase !== 'failed' && (
                    <PhaseStep
                      label={t('update.progress.restarting.label')}
                      description={t('update.progress.restarting.description')}
                      status={restartingStatus}
                    />
                  )}
                </div>
              )}

              {phase === 'failed' && (
                <div className="flex items-start gap-2 rounded-sm border border-danger/20 bg-danger-muted/40 px-3 py-1.5 text-mini text-danger">
                  <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <div>
                    <div className="font-medium">{t('update.progress.failed')}</div>
                    <div className="mt-0.5 break-words">
                      {state?.message || t('update.progress.failedDescription')}
                    </div>
                  </div>
                </div>
              )}

              {unconfirmedVersion && (
                <div className="flex items-start gap-2 rounded-sm border border-warning/20 bg-warning/5 px-3 py-1.5 text-mini text-warning">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <div>
                    <div className="font-medium">{t('update.progress.unconfirmed.title')}</div>
                    <div className="mt-0.5 break-words">
                      {t('update.progress.unconfirmed.description', { version: unconfirmedVersion })}
                    </div>
                  </div>
                </div>
              )}

              {restarting && (
                <div className="flex items-start gap-2 rounded-sm border border-warning/20 bg-warning/5 px-3 py-1.5 text-mini text-warning">
                  <Clock className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    {t('update.progress.restartingNotice')}
                  </span>
                </div>
              )}

              {state?.startedAt && (
                <div className="font-mono text-micro tabular-nums text-muted-foreground">
                  {t('update.progress.started', { time: formatTimeSince(state.startedAt) })}
                  {state.message && phase === 'pulling' ? ` — ${state.message}` : ''}
                </div>
              )}
            </motion.div>
          )}
          <UpdateLogViewer logs={logs} live={live} />
        </DialogBody>

        <DialogFooter>
          <Button
            size="sm"
            variant="outline"
            className="h-8 px-3 text-mini"
            disabled={closeBlocked}
            onClick={onClose}
          >
            {closeBlocked ? t('update.progress.inProgress') : t('common:actions.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
