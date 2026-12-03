import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { motion, AnimatePresence } from 'framer-motion';
import { X } from 'lucide-react';
import { StatusLed } from '../deck/primitives';
import { useUploadStore, COMPLETED_SESSION_TTL_MS } from '../../stores/uploadStore';
import { formatBytes } from '../../utils/formatters';

/**
 * Global upload progress indicator.
 *
 * Renders one collapsible widget per tracked upload session in the
 * bottom-right corner. Sessions are visible across page navigation and
 * server switches — closing the upload modal no longer hides progress.
 * Supports canceling in-flight sessions via the store's abort registry.
 */
function UploadProgressIndicator() {
  const { t } = useTranslation('server-tabs');
  const sessions = useUploadStore((s) => s.sessions);
  const cancelSession = useUploadStore((s) => s.cancelSession);
  const dismissSession = useUploadStore((s) => s.dismissSession);

  // Auto-dismiss terminal sessions after a short delay so the widget
  // doesn't accumulate.
  useEffect(() => {
    const timers = sessions
      .filter((s) => s.status !== 'active')
      .map((s) => {
        const finishedAt = s.finishedAt ?? Date.now();
        const wait = Math.max(COMPLETED_SESSION_TTL_MS - (Date.now() - finishedAt), 0);
        return window.setTimeout(() => dismissSession(s.id), wait);
      });
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [sessions, dismissSession]);

  if (sessions.length === 0) return null;

  return (
    <div className="pointer-events-none flex flex-col gap-2">
      <AnimatePresence initial={false}>
        {sessions.map((session) => {
          const totals = session.files.reduce(
            (acc, f) => ({
              loaded: acc.loaded + (f.loaded || 0),
              total: acc.total + (f.total || 0),
            }),
            { loaded: 0, total: 0 },
          );
          const doneCount = session.files.filter((f) => f.status === 'done').length;
          const overall =
            totals.total > 0 ? Math.round((totals.loaded / totals.total) * 100) : 0;
          const isActive = session.status === 'active';
          const isCanceled = session.status === 'canceled';
          const hasError = session.status === 'error';
          const title = isCanceled
            ? t('files.upload.canceled')
            : hasError
              ? t('files.upload.failed')
              : isActive
                ? t('files.upload.uploading', {
                    // Each file is counted the moment its own request succeeds
                    // (#414); clamp so a session between the last file
                    // finishing and its status flip never reads "4/3".
                    current: Math.min(doneCount + 1, session.files.length),
                    total: session.files.length,
                  })
                : t('files.upload.complete');

          return (
            <motion.div
              key={session.id}
              layout
              initial={{ opacity: 0, y: 16, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 16, scale: 0.96 }}
              transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
              className="deck-panel pointer-events-auto w-[min(20rem,calc(100vw-2rem))] px-3 py-2"
              role="status"
              aria-live="polite"
              aria-label={`${title} — ${session.files.map((f) => f.name).join(', ')}`}
            >
              <div className="flex items-start gap-2">
                <StatusLed
                  tone={hasError ? 'alarm' : isCanceled ? 'idle' : isActive ? 'info' : 'go'}
                  pulse={isActive}
                  className="mt-0.5"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="truncate text-mini font-semibold text-foreground">
                      {title}
                    </span>
                    {isActive && totals.total > 0 && (
                      <span className="shrink-0 font-mono text-micro tabular-nums text-info">
                        {overall}%
                      </span>
                    )}
                  </div>
                  <div className="truncate text-micro text-muted-foreground">
                    {session.files.length === 1
                      ? session.files[0].name
                      : t('files.upload.fileCount', { count: session.files.length })}
                  </div>
                  {isActive && (
                    <div className="mt-1 h-1 overflow-hidden rounded-sm bg-surface-3">
                      <motion.div
                        className="h-full rounded-sm bg-info"
                        initial={false}
                        animate={{ width: `${overall}%` }}
                        transition={{ duration: 0.2 }}
                      />
                    </div>
                  )}
                  {isActive && totals.total > 0 && (
                    <div className="mt-1 font-mono text-micro tabular-nums text-muted-foreground">
                      {t('files.upload.of', {
                        loaded: formatBytes(totals.loaded),
                        total: formatBytes(totals.total),
                      })}
                    </div>
                  )}
                  {hasError && (
                    <div className="mt-0.5 truncate text-micro text-danger">
                      {session.files.find((f) => f.errorMessage)?.errorMessage ??
                        t('files.upload.filesFailed')}
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-1 hover:text-foreground"
                  aria-label={
                    isActive ? t('files.upload.cancel') : t('files.progress.dismiss')
                  }
                  onClick={() =>
                    isActive ? cancelSession(session.id) : dismissSession(session.id)
                  }
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </motion.div>
          );
        })}
      </AnimatePresence>
    </div>
  );
}

export default UploadProgressIndicator;
