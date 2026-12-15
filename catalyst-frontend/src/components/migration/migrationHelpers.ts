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
      return t('admin-infra:migration.status.pending');
    case 'validating':
      return t('admin-infra:migration.status.validating');
    case 'running':
      return t('admin-infra:migration.status.running');
    case 'paused':
      return t('admin-infra:migration.status.paused');
    case 'completed':
      return t('admin-infra:migration.status.completed');
    case 'failed':
      return t('admin-infra:migration.status.failed');
    case 'cancelled':
      return t('admin-infra:migration.status.cancelled');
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
      return t('admin-infra:migration.stepStatus.pending');
    case 'running':
      return t('admin-infra:migration.stepStatus.running');
    case 'completed':
      return t('admin-infra:migration.stepStatus.completed');
    case 'failed':
      return t('admin-infra:migration.stepStatus.failed');
    case 'skipped':
      return t('admin-infra:migration.stepStatus.skipped');
    default:
      return status;
  }
}

export function phaseLabel(t: TFunction, phaseId: string): string {
  switch (phaseId) {
    case 'validate':
      return t('admin-infra:migration.phases.validate');
    case 'locations':
      return t('admin-infra:migration.phases.locations');
    case 'templates':
      return t('admin-infra:migration.phases.templates');
    case 'users':
      return t('admin-infra:migration.phases.users');
    case 'servers':
      return t('admin-infra:migration.phases.servers');
    case 'databases':
      return t('admin-infra:migration.phases.databases');
    case 'schedules':
      return t('admin-infra:migration.phases.schedules');
    case 'backups':
      return t('admin-infra:migration.phases.backups');
    case 'files':
      return t('admin-infra:migration.phases.files');
    default:
      return phaseId;
  }
}

export function stepLabel(t: TFunction, action: string, metadata?: Record<string, unknown>): string {
  const base = (() => {
    switch (action) {
      case 'validate_connection':
        return t('admin-infra:migration.steps.validateConnection');
      case 'import_location':
        return t('admin-infra:migration.steps.importLocation');
      case 'import_nest':
        return t('admin-infra:migration.steps.importNest');
      case 'import_template':
        return t('admin-infra:migration.steps.importTemplate');
      case 'import_user':
        return t('admin-infra:migration.steps.importUser');
      case 'import_server':
        return t('admin-infra:migration.steps.importServer');
      case 'import_database_host':
        return t('admin-infra:migration.steps.importDatabaseHost');
      case 'import_database':
        return t('admin-infra:migration.steps.importDatabase');
      case 'import_schedule':
        return t('admin-infra:migration.steps.importSchedule');
      case 'import_backup':
        return t('admin-infra:migration.steps.importBackup');
      case 'download_files':
        return t('admin-infra:migration.steps.downloadFiles');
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
  if (reason.includes('already exists') || reason.includes('already done')) return t('admin-infra:migration.skipReasons.alreadyExists');
  if (reason.includes('not migrated') || reason.includes('User not migrated')) return t('admin-infra:migration.skipReasons.notApplicable');
  if (reason.includes('server owner') || reason.includes('is server owner')) return t('admin-infra:migration.skipReasons.notApplicable');
  if (reason.includes('No client API key')) return t('admin-infra:migration.skipReasons.noClientApiKey');
  if (reason.includes('backup limit') || reason.includes('backup slot')) return t('admin-infra:migration.skipReasons.noBackupSlots');
  if (reason.includes('No schedules') || reason.includes('no schedules')) return t('admin-infra:migration.skipReasons.noSchedules');
  if (reason.includes('not accessible') || reason.includes('404')) return t('admin-infra:migration.skipReasons.notAvailable');
  return reason || t('admin-infra:migration.skipReasons.skipped');
}

export function formatDuration(ms?: number | null) {
 if (!ms) return '—';
 if (ms < 1000) return `${ms}ms`;
 if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
 return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
}
