import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/i18n/format';
import { Settings, Trash2, CheckCircle, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { AlertRule } from '../../types/alert';
import { Segmented, StatusLed } from '../deck/primitives';
import { cn } from '@/lib/utils';

type LedTone = 'go' | 'hazard' | 'alarm' | 'idle' | 'info';

/** Severity reads as state: LED plus a letter-spaced label, never a badge. */
function severityTone(severity: string): LedTone {
  if (severity === 'critical') return 'alarm';
  if (severity === 'warning') return 'hazard';
  return 'info';
}

// ── Alert Rule Row ──
export function RuleRow({
  rule,
  showAdminTargets,
  canToggle,
  canEdit,
  canDelete,
  onToggle,
  onEdit,
  onDelete,
  isPending,
}: {
  rule: AlertRule;
  showAdminTargets: boolean;
  canToggle: boolean;
  canEdit: boolean;
  canDelete: boolean;
  onToggle: () => void;
  onEdit: () => void;
  onDelete: () => void;
  isPending: boolean;
}) {
  const { t } = useTranslation('alerts');
  return (
    <div className="group flex flex-wrap items-center justify-between gap-2 px-3 py-2 transition-colors hover:bg-surface-1/40">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <StatusLed tone={rule.enabled ? 'go' : 'idle'} />
          <span className="truncate font-display text-data font-semibold text-foreground">
            {rule.name}
          </span>
          <span className="type-overline">
            {rule.enabled ? t('common:actions.enabled') : t('common:actions.disabled')}
          </span>
          {showAdminTargets && <span className="type-overline">{rule.target}</span>}
          {/* Saved before the scope matrix existed, or with a target that no
              longer exists: the evaluator cannot resolve it, so say so instead
              of leaving an enabled rule that never fires (issue #383). */}
          {rule.scopeSupported === false && (
            <span
              data-testid="rule-scope-warning"
              className="type-overline text-warning"
              title={rule.scopeIssue ?? undefined}
            >
              {t('ruleRow.scopeUnsupported')}
            </span>
          )}
        </div>
        <div className="mt-0.5 type-meta">{rule.description || rule.type.replace('_', ' ')}</div>
        {rule.scopeSupported === false && (
          // The reason itself is a backend diagnostic, so it rides in the
          // tooltip while the visible line stays translated.
          <div className="mt-0.5 text-micro text-warning" title={rule.scopeIssue ?? undefined}>
            {t('ruleRow.scopeUnsupportedHint')}
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-0.5 opacity-100 transition-opacity focus-within:opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
        {canToggle && (
          <button
            className="flex h-7 w-7 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-2 hover:text-primary disabled:pointer-events-none disabled:opacity-30"
            onClick={onToggle}
            disabled={isPending}
            title={rule.enabled ? t('common:actions.disable') : t('common:actions.enable')}
          >
            {rule.enabled ? (
              <X className="h-3.5 w-3.5" />
            ) : (
              <CheckCircle className="h-3.5 w-3.5" />
            )}
          </button>
        )}
        {canEdit && (
          <button
            className="flex h-7 w-7 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-2 hover:text-primary"
            onClick={onEdit}
            title={t('common:actions.edit')}
          >
            <Settings className="h-3.5 w-3.5" />
          </button>
        )}
        {canDelete && (
          <button
            className="flex h-7 w-7 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-danger/10 hover:text-danger disabled:pointer-events-none disabled:opacity-30"
            onClick={onDelete}
            disabled={isPending}
            title={t('common:actions.delete')}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        )}
        {!canToggle && !canEdit && !canDelete && (
          <span className="type-overline">{t('ruleRow.readOnly')}</span>
        )}
      </div>
    </div>
  );
}

// ── Alert Row ──
export function AlertRow({
  alert,
  showAdminTargets,
  canResolve,
  onResolve,
  isPending,
}: {
  alert: any;
  showAdminTargets: boolean;
  canResolve: boolean;
  onResolve: () => void;
  isPending: boolean;
}) {
  const { t } = useTranslation('alerts');

  return (
    <div className="group px-3 py-2 transition-colors hover:bg-surface-1/40">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <StatusLed tone={severityTone(alert.severity)} />
            <span className="type-overline">{alert.severity}</span>
            <span className="font-display text-data font-semibold text-foreground">
              {alert.title}
            </span>
            {alert.resolved && <span className="type-overline">{t('alertRow.resolved')}</span>}
          </div>
          <p className="mt-1 type-meta">{alert.message}</p>
          <div className="mt-1 flex flex-wrap items-center gap-2 type-meta">
            <Segmented muted className="text-micro">
              {formatDateTime(alert.createdAt)}
            </Segmented>
            {showAdminTargets && (
              <span className="type-overline">
                {alert.nodeId
                  ? t('target.node')
                  : alert.serverId
                    ? t('target.server')
                    : t('target.global')}
              </span>
            )}
            {showAdminTargets && alert.server?.name && (
              <span>{t('alertRow.server', { name: alert.server.name })}</span>
            )}
            {showAdminTargets && alert.node?.name && (
              <span>{t('alertRow.node', { name: alert.node.name })}</span>
            )}
            {alert.rule?.name && <span>{t('alertRow.rule', { name: alert.rule.name })}</span>}
          </div>
        </div>
        {!alert.resolved && canResolve && (
          <Button
            variant="outline"
            size="sm"
            className="h-7 shrink-0 rounded-sm px-2.5 text-mini opacity-100 focus-visible:opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100"
            onClick={onResolve}
            disabled={isPending}
          >
            {t('alertRow.resolve')}
          </Button>
        )}
      </div>

      {/* Delivery info */}
      {alert.deliveries?.length > 0 && (
        <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
          {alert.deliveries.map((delivery: any) => (
            <div
              key={delivery.id}
              className="rounded-sm border border-border/40 bg-surface-1/30 px-3 py-2"
            >
              <div className="flex items-center justify-between text-micro">
                <span className="font-mono text-muted-foreground">{delivery.channel}</span>
                <span
                  className={cn(
                    'font-mono',
                    delivery.status === 'failed'
                      ? 'text-danger'
                      : delivery.status === 'sent'
                        ? 'text-success'
                        : 'text-muted-foreground',
                  )}
                >
                  {delivery.status}
                </span>
              </div>
              <div className="mt-0.5 type-meta">{delivery.target}</div>
              {delivery.lastError && (
                <div className="mt-0.5 font-mono text-micro text-danger">{delivery.lastError}</div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
