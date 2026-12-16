import { useTranslation } from 'react-i18next';
import { Ban, CheckCircle, Eye, Fingerprint, Mail, MailCheck, MoreHorizontal, Pencil, Shield, ShieldCheck, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { StatusLed } from '../../deck/primitives';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../ui/dropdown-menu';
import { roleLabel } from '../../../utils/constants';
import { formatDate } from '../../../i18n/format';
import type { AdminUser } from '../../../types/admin';
import { GRID } from './userHelpers.js';

type Props = {
  user: AdminUser;
  selected: boolean;
  active: boolean;
  onToggleSelect: () => void;
  onView: () => void;
  onQuickRoles: () => void;
  onEdit: () => void;
  onBan: () => void;
  onUnban: () => void;
  onVerifyEmail: () => void;
  onDelete: () => void;
  busy: { ban: boolean; verify: boolean; roles: boolean; edit: boolean; delete: boolean };
};

/** One user row: click opens details, every action lives in the ⋯ menu. */
export default function UserRow({
  user, selected, active, onToggleSelect, onView, onQuickRoles, onEdit, onBan, onUnban, onVerifyEmail, onDelete, busy,
}: Props) {
  const { t } = useTranslation('admin-access');
  const roleNames = user.roles.length > 0 ? user.roles.map((role) => roleLabel(t, role.name)).join(', ') : '—';
  const statusLabel = user.banned
    ? t('users.statusBanned')
    : user.emailVerified ? t('users.statusActive') : t('users.statusUnverified');
  const statusClass = user.banned ? 'text-danger' : user.emailVerified ? 'text-success' : 'text-warning';

  return (
    <div
      onClick={onView}
      className={cn(
        GRID,
        'group cursor-pointer py-1.5 pl-3 pr-3 transition-colors hover:bg-surface-1/40',
        (selected || active) && 'bg-primary/5',
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <label className="-m-2 flex shrink-0 cursor-pointer items-center justify-center p-2" onClick={(e) => e.stopPropagation()}>
          <input
            type="checkbox"
            checked={selected}
            onChange={onToggleSelect}
            onClick={(e) => e.stopPropagation()}
            className="h-3.5 w-3.5 shrink-0 rounded-sm border-border bg-card text-primary"
          />
        </label>
        <StatusLed tone={user.banned ? 'alarm' : user.emailVerified ? 'go' : 'hazard'} pulse={!user.banned && user.emailVerified} />
        <div className="flex min-w-0 flex-col leading-tight">
          <button
            type="button"
            onClick={(event) => {
              // Row click opens the user too; stop the bubble so it fires once.
              event.stopPropagation();
              onView();
            }}
            className="truncate rounded-sm text-left font-display text-data font-semibold tracking-tight text-foreground hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            title={user.username}
          >
            {user.username}
          </button>
          <span className="flex min-w-0 items-center gap-2 text-micro text-muted-foreground">
            <Mail className="h-3 w-3 shrink-0" />
            <span className="truncate" title={user.email}>{user.email}</span>
            <span className="hidden truncate font-mono opacity-60 sm:inline" title={user.id}>{user.id}</span>
            <span className="hidden shrink-0 sm:inline">{t('users.createdOn', { date: formatDate(user.createdAt) })}</span>
            {user.twoFactorEnabled && (
              <span className="hidden shrink-0 items-center gap-1 lg:flex">
                <ShieldCheck className="h-3 w-3 text-success" />
                {t('users.twoFactorShort')}
              </span>
            )}
            {(user.passkeys?.length ?? 0) > 0 && (
              <span className="hidden shrink-0 items-center gap-1 lg:flex">
                <Fingerprint className="h-3 w-3 text-success" />
                {t('users.keyCount', { count: user.passkeys?.length ?? 0 })}
              </span>
            )}
            <span className={cn('shrink-0 uppercase @4xl:hidden', statusClass)}>{statusLabel}</span>
          </span>
        </div>
      </div>

      <span className="hidden min-w-0 justify-self-end @4xl:flex">
        {user.roles.length > 0 ? (
          <span className="flex min-w-0 items-center gap-1 text-micro text-muted-foreground" title={roleNames}>
            <Shield className="h-3 w-3 shrink-0" />
            <span className="truncate">{roleNames}</span>
          </span>
        ) : (
          <span className="text-micro text-muted-foreground/40">—</span>
        )}
      </span>

      <span className="hidden min-w-0 justify-self-end @4xl:flex">
        <span className={cn('truncate text-micro uppercase', statusClass)}>{statusLabel}</span>
      </span>

      <span className="col-span-full flex shrink-0 items-center justify-start @md:col-auto @md:justify-end">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              className="flex h-8 w-8 items-center justify-center rounded-sm border border-border/60 text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
              title={t('users.more')}
              aria-label={t('users.more')}
              onClick={(e) => e.stopPropagation()}
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
            <DropdownMenuItem onClick={onView} className="gap-2 text-mini">
              <Eye className="h-3.5 w-3.5" />
              {t('users.view')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={onQuickRoles} disabled={busy.roles} className="gap-2 text-mini">
              <Shield className="h-3.5 w-3.5" />
              {t('users.changeRoles')}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={onEdit} disabled={busy.edit} className="gap-2 text-mini">
              <Pencil className="h-3.5 w-3.5" />
              {t('common:actions.edit')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {user.banned ? (
              <DropdownMenuItem onClick={onUnban} disabled={busy.ban} className="gap-2 text-mini text-success">
                <CheckCircle className="h-3.5 w-3.5" />
                {t('users.unban')}
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem onClick={onBan} disabled={busy.ban} className="gap-2 text-mini text-destructive">
                <Ban className="h-3.5 w-3.5" />
                {t('users.ban')}
              </DropdownMenuItem>
            )}
            {!user.emailVerified && (
              <DropdownMenuItem onClick={onVerifyEmail} disabled={busy.verify} className="gap-2 text-mini text-success">
                <MailCheck className="h-3.5 w-3.5" />
                {t('users.verifyEmailMenuItem')}
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={onDelete} disabled={busy.delete} className="gap-2 text-mini text-destructive">
              <Trash2 className="h-3.5 w-3.5" />
              {t('common:actions.delete')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
    </div>
  );
}
