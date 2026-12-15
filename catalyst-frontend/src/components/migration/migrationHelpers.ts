import type { TFunction } from 'i18next';
import { Pause, X, CheckCircle2, XCircle, Clock, Loader2 } from 'lucide-react';

export const statusConfig: Record<string, { variant: 'default' | 'success' | 'destructive' | 'secondary' | 'outline'; icon: any }> = {
  pending: { variant: 'secondary', icon: Clock },
  validating: { variant: 'outline', icon: Loader2 },
  running: { variant: 'default', icon: Loader2 },
  paused: { variant: 'outline', icon: Pause },
  completed: { variant: 'success', icon: CheckCircle2 },
  failed: { variant: 'destructive', icon: XCircle },
  cancelled: { variant: 'secondary', icon: X },
};

export function statusLabel(t: TFunction, status: string): string {
  switch (status) {
    case 'pending':
      return t('migration.status.pending');
    case 'validating':
      return t('migration.status.validating');
    case 'running':
      return t('migration.status.running');
    case 'paused':
      return t('migration.status.paused');
    case 'completed':
      return t('migration.status.completed');
    case 'failed':
      return t('migration.status.failed');
    case 'cancelled':
      return t('migration.status.cancelled');
    default:
      return status;
  }
}

export const stepStatusConfig: Record<string, { color: string; icon: any; bg: string }> = {
  pending: { color: 'text-muted-foreground', icon: Clock, bg: '' },
  running: { color: 'text-primary', icon: Loader2, bg: 'bg-primary/10' },
  completed: { color: 'text-success', icon: CheckCircle2, bg: '' },
  failed: { color: 'text-destructive', icon: XCircle, bg: 'bg-destructive/10' },
  skipped: { color: 'text-muted-foreground', icon: Clock, bg: '' },
};

export function stepStatusLabel(t: TFunction, status: string): string {
  switch (status) {
    case 'pending':
      return t('migration.stepStatus.pending');
    case 'running':
      return t('migration.stepStatus.running');
    case 'completed':
      return t('migration.stepStatus.completed');
    case 'failed':
      return t('migration.stepStatus.failed');
    case 'skipped':
      return t('migration.stepStatus.skipped');
    default:
      return status;
  }
}

export function phaseLabel(t: TFunction, phaseId: string): string {
  switch (phaseId) {
    case 'validate':
      return t('migration.phases.validate');
    case 'locations':
      return t('migration.phases.locations');
    case 'templates':
      return t('migration.phases.templates');
    case 'users':
      return t('migration.phases.users');
    case 'servers':
      return t('migration.phases.servers');
    case 'databases':
      return t('migration.phases.databases');
    case 'schedules':
      return t('migration.phases.schedules');
    case 'backups':
      return t('migration.phases.backups');
    case 'files':
      return t('migration.phases.files');
    default:
      return phaseId;
  }
}

export function stepLabel(t: TFunction, action: string, metadata?: Record<string, unknown>): string {
  const base = (() => {
    switch (action) {
      case 'validate_connection':
        return t('migration.steps.validateConnection');
      case 'import_location':
        return t('migration.steps.importLocation');
      case 'import_nest':
        return t('migration.steps.importNest');
      case 'import_template':
        return t('migration.steps.importTemplate');
      case 'import_user':
        return t('migration.steps.importUser');
      case 'import_server':
        return t('migration.steps.importServer');
      case 'import_database_host':
        return t('migration.steps.importDatabaseHost');
      case 'import_database':
        return t('migration.steps.importDatabase');
      case 'import_schedule':
        return t('migration.steps.importSchedule');
      case 'import_backup':
        return t('migration.steps.importBackup');
      case 'download_files':
        return t('migration.steps.downloadFiles');
      default:
        return action.replace(/_/g, ' ');
    }
  })();
  if (metadata?.name) return `${base}: ${metadata.name as string}`;
  return base;
}

export function skipReason(t: TFunction, status: string, metadata?: Record<string, unknown> | null): string | null {
  if (status !== 'skipped' && status !== 'completed') return null;
  if (!metadata?.skipped && !metadata?.reason) return null;
  const reason = (metadata.reason as string) || '';
  if (reason.includes('already exists') || reason.includes('already done')) return t('migration.skipReasons.alreadyExists');
  if (reason.includes('not migrated') || reason.includes('User not migrated')) return t('migration.skipReasons.notApplicable');
  if (reason.includes('server owner') || reason.includes('is server owner')) return t('migration.skipReasons.notApplicable');
  if (reason.includes('No client API key')) return t('migration.skipReasons.noClientApiKey');
  if (reason.includes('backup limit') || reason.includes('backup slot')) return t('migration.skipReasons.noBackupSlots');
  if (reason.includes('No schedules') || reason.includes('no schedules')) return t('migration.skipReasons.noSchedules');
  if (reason.includes('not accessible') || reason.includes('404')) return t('migration.skipReasons.notAvailable');
  return reason || t('migration.skipReasons.skipped');
}

export function formatDuration(ms?: number | null) {
 if (!ms) return '—';
 if (ms < 1000) return `${ms}ms`;
 if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
 return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
}
