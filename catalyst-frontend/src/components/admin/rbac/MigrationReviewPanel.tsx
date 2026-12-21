import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { AlertTriangle, RefreshCw, RotateCcw, ShieldCheck, Trash2 } from 'lucide-react';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { useMyPermissions } from '@/hooks/useApiKeys';
import { getApiErrorCode } from '@/i18n/api-errors';
import {
  rbacApi,
  type RbacMigrationNote,
  type RbacQuarantinedShare,
} from '@/services/api/rbac';
import { notifyError, notifySuccess } from '@/utils/notify';

import { migrationNoteSentence } from './migrationNoteSentence';
import { rbacPermissionLabel } from './permissionLabels';
import { TechnicalDetails } from './TechnicalDetails';

const STATUS_KEY = ['rbac-migration-status'] as const;
const REVIEW_KEY = ['rbac-migration-review'] as const;
const PLAN_KEY = ['rbac-migration-plan'] as const;

type QuarantineAction = 'restore' | 'discard';

function actorName(actor?: { username: string; email: string } | null, fallback?: string | null): string {
  return actor?.username || actor?.email || fallback || '—';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * The backend never writes a `detail` payload on quarantined shares, so the
 * technical-details toggle composes one from the row's own fields and merges
 * any server-supplied detail record on top.
 */
function quarantineDetail(quarantine: RbacQuarantinedShare): Record<string, unknown> {
  const composed: Record<string, unknown> = {
    originalShareId: quarantine.originalShareId,
    userId: quarantine.userId,
    serverId: quarantine.serverId,
    permissions: quarantine.permissions,
    grantedById: quarantine.grantedById,
    systemOwnerGrant: quarantine.systemOwnerGrant,
    reason: quarantine.reason,
    originalCreatedAt: quarantine.originalCreatedAt ?? null,
    originalUpdatedAt: quarantine.originalUpdatedAt ?? null,
    createdAt: quarantine.createdAt,
  };
  const detail = asRecord(quarantine.detail);
  return detail ? { ...composed, ...detail } : composed;
}

/** Translated sentence for known quarantine reason codes; raw code otherwise. */
function quarantineReasonLabel(t: TFunction<'admin-access'>, reason: string): string {
  switch (reason) {
    case 'system-owner-row':
      return t('rbac.migrationReview.reasons.systemOwnerRow');
    default:
      return reason;
  }
}

/**
 * Shown while the database still runs legacy authorization (the entrypoint
 * deferred the data migration, or the panel runs without the entrypoint).
 * Grant editing returns RBAC_MIGRATION_REQUIRED until this is applied.
 */
function MigrationActivationCard() {
  const { t } = useTranslation('admin-access');
  const queryClient = useQueryClient();
  const [planRequested, setPlanRequested] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const planQuery = useQuery({
    queryKey: PLAN_KEY,
    queryFn: () => rbacApi.getMigrationPlan(),
    enabled: planRequested,
    retry: false,
    staleTime: 0,
  });

  const applyMutation = useMutation({
    mutationFn: async () => {
      const checksum = planQuery.data?.checksum;
      if (!checksum) throw new Error(t('rbac.migrationReview.checksumUnavailable'));
      await rbacApi.applyMigration(checksum);
    },
    onSuccess: () => {
      setConfirmOpen(false);
      notifySuccess(t('rbac.activation.success'));
      // Every grant-backed query was answering from legacy data.
      void queryClient.invalidateQueries();
    },
    onError: async (error: unknown) => {
      setConfirmOpen(false);
      if (getApiErrorCode(error) === 'RBAC_MIGRATION_CHECKSUM_MISMATCH') {
        await planQuery.refetch();
        notifyError(error, t('rbac.activation.changedWhileReviewing'));
        return;
      }
      notifyError(error, t('rbac.activation.error'));
    },
  });

  const stats = planQuery.data?.stats;
  const blocked = (stats?.unexplainedDifferences ?? 0) > 0;

  return (
    <section
      className="space-y-3 rounded-sm border border-warning/40 bg-warning/5 p-3"
      data-testid="rbac-migration-activation"
    >
      <div className="flex min-w-0 items-start gap-2">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
        <div className="min-w-0 space-y-1">
          <h2 className="text-mini font-semibold text-foreground">{t('rbac.activation.title')}</h2>
          <p className="text-micro text-muted-foreground">{t('rbac.activation.description')}</p>
        </div>
      </div>

      {planQuery.isError && (
        <p className="text-micro text-destructive">{t('rbac.activation.planError')}</p>
      )}

      {stats && (
        <ul className="space-y-1 text-micro text-foreground" data-testid="rbac-migration-activation-summary">
          <li>{t('rbac.activation.checked', { users: stats.users, roles: stats.roles })}</li>
          <li>{t('rbac.activation.grants', { count: stats.grantWrites })}</li>
          {stats.notes > 0 && <li>{t('rbac.activation.notes', { count: stats.notes })}</li>}
          {stats.shareQuarantines > 0 && (
            <li>{t('rbac.activation.quarantines', { count: stats.shareQuarantines })}</li>
          )}
          <li className={blocked ? 'font-medium text-destructive' : 'text-success'}>
            {blocked
              ? t('rbac.activation.blocked', { count: stats.unexplainedDifferences })
              : t('rbac.activation.noChange')}
          </li>
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 gap-1.5"
          disabled={planQuery.isFetching || applyMutation.isPending}
          onClick={() => {
            if (planRequested) void planQuery.refetch();
            else setPlanRequested(true);
          }}
          data-testid="rbac-migration-activation-check"
        >
          <RefreshCw
            className={planQuery.isFetching ? 'h-3.5 w-3.5 animate-spin' : 'h-3.5 w-3.5'}
            aria-hidden="true"
          />
          {stats ? t('rbac.activation.recheck') : t('rbac.activation.check')}
        </Button>
        {stats && (
          <Button
            type="button"
            size="sm"
            className="h-7 gap-1.5"
            disabled={blocked || planQuery.isFetching || applyMutation.isPending}
            onClick={() => setConfirmOpen(true)}
            data-testid="rbac-migration-activation-apply"
          >
            <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
            {t('rbac.activation.apply')}
          </Button>
        )}
      </div>

      <ConfirmDialog
        open={confirmOpen}
        title={t('rbac.activation.confirmTitle')}
        message={t('rbac.activation.confirmMessage')}
        confirmText={t('rbac.activation.apply')}
        cancelText={t('common:actions.cancel')}
        loading={applyMutation.isPending}
        onConfirm={() => applyMutation.mutate()}
        onCancel={() => setConfirmOpen(false)}
      />
    </section>
  );
}

export function MigrationReviewPanel() {
  const { t } = useTranslation('admin-access');
  const queryClient = useQueryClient();
  const { data: permissions = [] } = useMyPermissions();
  const isSuperuser = permissions.includes('*');
  const [showDismissed, setShowDismissed] = useState(false);
  const [discardTarget, setDiscardTarget] = useState<RbacQuarantinedShare | null>(null);

  const statusQuery = useQuery({
    queryKey: STATUS_KEY,
    queryFn: () => rbacApi.getMigrationStatus(),
    enabled: isSuperuser,
    retry: false,
  });
  const reviewQuery = useQuery({
    queryKey: REVIEW_KEY,
    queryFn: () => rbacApi.getMigrationReview(),
    enabled: isSuperuser,
    retry: false,
  });

  const invalidateReview = () => {
    void queryClient.invalidateQueries({ queryKey: STATUS_KEY });
    void queryClient.invalidateQueries({ queryKey: REVIEW_KEY });
    void queryClient.invalidateQueries({ queryKey: ['rbac-effective-access'] });
    void queryClient.invalidateQueries({ queryKey: ['rbac-direct-access'] });
  };

  const noteMutation = useMutation({
    mutationFn: ({ noteId, dismissed }: { noteId: string; dismissed: boolean }) =>
      rbacApi.dismissMigrationNote(noteId, dismissed),
    onSuccess: (_data, variables) => {
      notifySuccess(t(variables.dismissed
        ? 'rbac.migrationReview.noteDismissed'
        : 'rbac.migrationReview.noteRestored'));
      invalidateReview();
    },
    onError: (error: unknown) => notifyError(error, t('rbac.migrationReview.actionError')),
  });

  const quarantineMutation = useMutation({
    mutationFn: async ({ action, quarantineId }: { action: QuarantineAction; quarantineId: string }) => {
      // Read the current snapshot immediately before writing. A baseline or a
      // cached checksum can be stale after another admin changes the review.
      const freshStatus = await rbacApi.getMigrationStatus();
      const checksum = freshStatus?.currentChecksum;
      if (!checksum) throw new Error(t('rbac.migrationReview.checksumUnavailable'));
      if (action === 'restore') {
        return rbacApi.restoreQuarantinedShare(quarantineId, checksum);
      }
      return rbacApi.discardQuarantinedShare(quarantineId, checksum);
    },
    onSuccess: (_data, variables) => {
      setDiscardTarget(null);
      notifySuccess(t(variables.action === 'restore'
        ? 'rbac.migrationReview.restoreSuccess'
        : 'rbac.migrationReview.discardSuccess'));
      invalidateReview();
    },
    onError: async (error: unknown) => {
      if (getApiErrorCode(error) === 'RBAC_MIGRATION_CHECKSUM_MISMATCH') {
        await Promise.all([statusQuery.refetch(), reviewQuery.refetch()]);
        notifyError(error, t('rbac.migrationReview.checksumMismatch'));
        return;
      }
      notifyError(error, t('rbac.migrationReview.actionError'));
    },
  });

  const refresh = async () => {
    await Promise.all([statusQuery.refetch(), reviewQuery.refetch()]);
  };

  if (!isSuperuser) return null;

  if (statusQuery.isError || reviewQuery.isError) {
    return (
      <Alert variant="destructive" data-testid="rbac-migration-review-error">
        <AlertTriangle className="h-4 w-4" aria-hidden="true" />
        <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2">
          <div>
            <AlertTitle>{t('rbac.migrationReview.loadErrorTitle')}</AlertTitle>
            <AlertDescription>{t('rbac.migrationReview.loadErrorDescription')}</AlertDescription>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={() => void refresh()}>
            {t('rbac.migrationReview.retry')}
          </Button>
        </div>
      </Alert>
    );
  }

  if (statusQuery.isLoading || reviewQuery.isLoading) return null;

  const status = statusQuery.data;
  const review = reviewQuery.data ?? { notes: [], quarantines: [] };
  const hasReviewItems = review.notes.length > 0 || review.quarantines.length > 0;
  if (status && !status.active && !hasReviewItems) return <MigrationActivationCard />;
  if (!status?.active && !hasReviewItems) return null;

  const visibleNotes = review.notes.filter((note) => showDismissed || !note.dismissed);
  const dismissedCount = review.notes.filter((note) => note.dismissed).length;
  const busy = noteMutation.isPending || quarantineMutation.isPending;
  const checksum = status?.currentChecksum;

  return (
    <>
      <section
        className="space-y-3 rounded-sm border border-warning/40 bg-warning/5 p-3"
        data-testid="rbac-migration-review"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
            <div className="min-w-0">
              <h2 className="text-mini font-semibold text-foreground">
                {t('rbac.migrationReview.title')}
              </h2>
              <p className="text-micro text-muted-foreground">
                {t('rbac.migrationReview.description')}
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 gap-1.5"
            onClick={() => void refresh()}
            disabled={statusQuery.isFetching || reviewQuery.isFetching || busy}
            data-testid="rbac-migration-refresh"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            {t('rbac.migrationReview.refresh')}
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-micro text-muted-foreground">
          <Badge variant={status?.active ? 'warning' : 'outline'}>
            {status?.active
              ? t('rbac.migrationReview.active', { version: status.version })
              : t('rbac.migrationReview.inactive')}
          </Badge>
          <span>{t('rbac.migrationReview.noteCount', { count: review.notes.length })}</span>
          <span>{t('rbac.migrationReview.quarantineCount', { count: review.quarantines.length })}</span>
          {checksum && (
            <code className="rounded-sm bg-surface-1 px-1.5 py-0.5 text-micro" title={checksum}>
              {t('rbac.migrationReview.checksumShort', { checksum: checksum.slice(0, 12) })}
            </code>
          )}
        </div>

        {review.notes.length > 0 && (
          <div className="space-y-2" data-testid="rbac-migration-notes">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-micro font-semibold text-foreground">
                {t('rbac.migrationReview.notesTitle')}
              </h3>
              {dismissedCount > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-micro"
                  onClick={() => setShowDismissed((value) => !value)}
                >
                  {showDismissed
                    ? t('rbac.migrationReview.hideDismissed')
                    : t('rbac.migrationReview.showDismissed', { count: dismissedCount })}
                </Button>
              )}
            </div>
            {visibleNotes.length === 0 ? (
              <p className="text-micro text-muted-foreground">
                {t('rbac.migrationReview.allNotesDismissed')}
              </p>
            ) : (
              <ul className="space-y-2">
                {visibleNotes.map((note: RbacMigrationNote) => {
                  const sentence = migrationNoteSentence(t, note);
                  return (
                    <li
                      key={note.id}
                      className="rounded-sm border border-border/50 bg-background/40 p-2.5"
                      data-testid={`rbac-migration-note-${note.id}`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          {sentence ? (
                            <p className="text-micro leading-relaxed text-foreground">
                              {sentence}
                            </p>
                          ) : (
                            <span className="text-mini font-medium text-foreground">
                              {note.kind}
                            </span>
                          )}
                          {note.dismissed && (
                            <Badge variant="outline">{t('rbac.migrationReview.dismissed')}</Badge>
                          )}
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 shrink-0"
                          disabled={busy}
                          onClick={() => noteMutation.mutate({ noteId: note.id, dismissed: !note.dismissed })}
                          data-testid={`rbac-migration-note-toggle-${note.id}`}
                        >
                          {note.dismissed
                            ? t('rbac.migrationReview.undismiss')
                            : t('rbac.migrationReview.dismiss')}
                        </Button>
                      </div>
                      <TechnicalDetails
                        detail={note.detail}
                        testId={`rbac-migration-note-details-${note.id}`}
                      />
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {review.quarantines.length > 0 && (
          <div className="space-y-2" data-testid="rbac-migration-quarantines">
            <h3 className="text-micro font-semibold text-foreground">
              {t('rbac.migrationReview.quarantinesTitle')}
            </h3>
            <ul className="space-y-2">
              {review.quarantines.map((quarantine) => (
                <li
                  key={quarantine.id}
                  className="rounded-sm border border-border/50 bg-background/40 p-2.5"
                  data-testid={`rbac-migration-quarantine-${quarantine.id}`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-mini font-medium text-foreground">
                        {t('rbac.migrationReview.quarantineContext', {
                          user: actorName(quarantine.user, quarantine.userId),
                          server: quarantine.server?.name || quarantine.serverId,
                        })}
                      </p>
                      <p className="text-micro text-muted-foreground">
                        {t('rbac.migrationReview.reasonLabel')}{' '}
                        {quarantineReasonLabel(t, quarantine.reason)}
                      </p>
                      <div className="mt-1 flex flex-wrap gap-1">
                        {quarantine.permissions.map((permission) => (
                          <Badge key={permission} variant="outline">
                            {rbacPermissionLabel(t, permission, permission)}
                          </Badge>
                        ))}
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-wrap gap-1">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 gap-1"
                        disabled={busy || !checksum}
                        onClick={() => quarantineMutation.mutate({ action: 'restore', quarantineId: quarantine.id })}
                        data-testid={`rbac-migration-restore-${quarantine.id}`}
                      >
                        <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                        {t('rbac.migrationReview.restore')}
                      </Button>
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        className="h-7 gap-1"
                        disabled={busy || !checksum}
                        onClick={() => setDiscardTarget(quarantine)}
                        data-testid={`rbac-migration-discard-${quarantine.id}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        {t('rbac.migrationReview.discard')}
                      </Button>
                    </div>
                  </div>
                  <TechnicalDetails
                    detail={quarantineDetail(quarantine)}
                    testId={`rbac-migration-quarantine-details-${quarantine.id}`}
                  />
                </li>
              ))}
            </ul>
          </div>
        )}

        {!hasReviewItems && (
          <p className="text-micro text-muted-foreground">
            {t('rbac.migrationReview.empty')}
          </p>
        )}
      </section>

      <ConfirmDialog
        open={discardTarget !== null}
        title={t('rbac.migrationReview.discardTitle')}
        message={t('rbac.migrationReview.discardConfirm', {
          user: actorName(discardTarget?.user, discardTarget?.userId),
          server: discardTarget?.server?.name || discardTarget?.serverId || '—',
        })}
        confirmText={t('rbac.migrationReview.discard')}
        cancelText={t('common:actions.cancel')}
        variant="danger"
        loading={quarantineMutation.isPending}
        onConfirm={() => {
          if (discardTarget) {
            quarantineMutation.mutate({ action: 'discard', quarantineId: discardTarget.id });
          }
        }}
        onCancel={() => setDiscardTarget(null)}
      />
    </>
  );
}

export default MigrationReviewPanel;
