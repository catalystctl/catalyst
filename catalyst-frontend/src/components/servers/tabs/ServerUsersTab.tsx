import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import ServerTabCard from './ServerTabCard';
import TabHeader from './TabHeader';
import SectionHeader from './SectionHeader';
import TabEmptyState from './TabEmptyState';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { formatDateTime } from '@/i18n/format';
import { Users, UserPlus, ShieldCheck, Mail, Link2, RefreshCw } from 'lucide-react';

interface UserEntry {
 id: string;
 userId: string;
 user: { username: string; email: string };
 permissions: string[];
}

interface Invite {
 id: string;
 email: string;
 token?: string;
 expiresAt: string;
}

interface Props {
 ownerId: string;
 canManage: boolean;
 grantablePermissions: string[];
 presets?: Record<string, string[]>;
 inviteEmail: string;
 onInviteEmailChange: (email: string) => void;
 invitePreset: 'readOnly' | 'power' | 'full' | 'custom';
 onInvitePresetChange: (preset: 'readOnly' | 'power' | 'full' | 'custom') => void;
 invitePermissions: string[];
 onInvitePermissionsChange: (permissions: string[]) => void;
 permissionOptions: string[];
 createInvitePending: boolean;
 onCreateInvite: () => void;
 permissionsData: UserEntry[] | undefined;
 accessPermissions: Record<string, string[]>;
 onAccessPermissionsChange: (permissions: Record<string, string[]>) => void;
 saveAccessPending: boolean;
 onSaveAccess: (entry: UserEntry) => void;
 removeAccessPending: boolean;
 onRemoveAccess: (targetUserId: string) => void;
 invites: Invite[];
 cancelInvitePending: boolean;
 onCancelInvite: (inviteId: string) => void;
 regenerateInvitePending: boolean;
 onRegenerateInvite: (inviteId: string) => void;
 onCopyInviteLink: (invite: Invite) => void;
}

export default function ServerUsersTab({
 ownerId,
 canManage,
 grantablePermissions,
 presets,
 inviteEmail,
 onInviteEmailChange,
 invitePreset,
 onInvitePresetChange,
 invitePermissions,
 onInvitePermissionsChange,
 permissionOptions,
 createInvitePending,
 onCreateInvite,
 permissionsData,
 accessPermissions,
 onAccessPermissionsChange,
 saveAccessPending,
 onSaveAccess,
 removeAccessPending,
 onRemoveAccess,
 invites,
 cancelInvitePending,
 onCancelInvite,
 regenerateInvitePending,
 onRegenerateInvite,
 onCopyInviteLink,
}: Props) {
 const { t } = useTranslation('server-tabs');
 // Revoking access and cancelling an invite are both irreversible for the
 // recipient, so both go through a confirm like every other destructive action.
 const [pendingRemoveUserId, setPendingRemoveUserId] = useState<string | null>(null);
 const [pendingCancelInviteId, setPendingCancelInviteId] = useState<string | null>(null);
 const pendingRemoveUser = permissionsData?.find((entry) => entry.userId === pendingRemoveUserId);
 const pendingCancelInvite = invites.find((invite) => invite.id === pendingCancelInviteId);
 const grantable = new Set(grantablePermissions);
 const availablePermissionOptions = permissionOptions.filter((permission) => grantable.has(permission));
 const selectedPermissions = invitePreset === 'custom'
 ? invitePermissions
 : (presets?.[invitePreset] ?? []);
 const canGrantSelected = selectedPermissions.length > 0 && selectedPermissions.every((permission) => grantable.has(permission));
 return (
 <div className="space-y-4">
 <TabHeader
 icon={Users}
 title={t('tabs.users.title')}
 description={t('tabs.users.description')}
 />

 {/* ── Invite ── */}
 {canManage && (
 <ServerTabCard>
 <SectionHeader icon={UserPlus} title={t('tabs.users.inviteSection')} />
 <div className="flex flex-wrap items-center gap-2">
 <input
 className="h-7 min-w-[14rem] flex-1 rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={inviteEmail}
 onChange={(e) => onInviteEmailChange(e.target.value)}
 placeholder="user@example.com"
 />
 <select
 className="h-7 shrink-0 rounded-sm border border-border/60 bg-background/40 pl-2 pr-7 text-mini text-foreground outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={invitePreset}
 onChange={(e) =>
 onInvitePresetChange(e.target.value as 'readOnly' | 'power' | 'full' | 'custom')
 }
 >
 <option value="readOnly" disabled={!(presets?.readOnly ?? []).every((permission) => grantable.has(permission))}>{t('tabs.users.preset.readOnly')}</option>
 <option value="power" disabled={!(presets?.power ?? []).every((permission) => grantable.has(permission))}>{t('tabs.users.preset.power')}</option>
 <option value="full" disabled={!(presets?.full ?? []).every((permission) => grantable.has(permission))}>{t('tabs.users.preset.full')}</option>
 <option value="custom">{t('tabs.users.preset.custom')}</option>
 </select>
 <button
 type="button"
 className="h-7 shrink-0 rounded-sm bg-primary px-3 text-mini font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
 onClick={onCreateInvite}
 disabled={!inviteEmail.trim() || createInvitePending || !canGrantSelected}
 >
 {t('tabs.users.sendInvite')}
 </button>
 </div>
 {invitePreset === 'custom' && (
 <div className="mt-3 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
 {availablePermissionOptions.map((perm) => (
 <label key={perm} className="flex items-center gap-2 text-mini text-muted-foreground">
 <input
 type="checkbox"
 className="h-3.5 w-3.5 rounded-sm border-border/40 bg-card text-primary-600"
 checked={invitePermissions.includes(perm)}
 onChange={(e) =>
 onInvitePermissionsChange(
 e.target.checked
 ? [...invitePermissions, perm]
 : invitePermissions.filter((p) => p !== perm),
 )
 }
 />
 <span className="font-mono tabular-nums text-micro">{perm}</span>
 </label>
 ))}
 </div>
 )}
 </ServerTabCard>
 )}

 {/* ── Active access ── */}
 <ServerTabCard>
 <SectionHeader icon={ShieldCheck} title={t('tabs.users.activeAccessSection')} />
 <div className="space-y-2">
 {permissionsData?.length ? (
 permissionsData.map((entry) => (
 <div
 key={entry.id}
 className="group relative border-b border-border/50 py-3 last:border-0"
 >
 
 <div className="flex flex-wrap items-center justify-between gap-3">
 <div>
 <div className="text-mini font-medium text-foreground">
 {entry.user.username}
 </div>
 <div className="font-mono tabular-nums text-micro text-muted-foreground">
 {entry.user.email}
 </div>
 </div>
 {entry.userId === ownerId ? (
 <span className="rounded-sm border border-primary/15 bg-primary/5 px-2 py-0.5 text-micro font-semibold uppercase text-primary">
 {t('tabs.users.owner')}
 </span>
 ) : canManage ? (
 <button
 type="button"
 className="rounded-sm border border-danger/20 h-7 px-2 text-micro font-medium text-danger transition-colors hover:border-danger/40 hover:bg-danger/5 disabled:opacity-50"
 onClick={() => setPendingRemoveUserId(entry.userId)}
 disabled={removeAccessPending}
 title={t('tabs.users.removeAccessTitle')}
 >
 {t('common:actions.remove')}
 </button>
 ) : null}
 </div>

                {entry.userId !== ownerId && (
                  <div className="mt-3 space-y-2">
                    {Array.from(
                      permissionOptions.reduce((groups, perm) => {
                        const group = perm.split('.')[0] ?? perm;
                        const list = groups.get(group) ?? [];
                        list.push(perm);
                        groups.set(group, list);
                        return groups;
                      }, new Map<string, string[]>()),
                    ).map(([group, perms]) => {
                      const selected = accessPermissions[entry.userId] ?? entry.permissions;
                      return (
                        <div key={group} className="flex flex-wrap items-center gap-1.5">
                          <span className="type-overline w-16">{group}</span>
                          {perms.map((perm) => {
                            const on = selected.includes(perm);
                            const short = perm.slice(group.length + 1) || perm;
                            return (
                              <button
                                key={`${entry.id}-${perm}`}
                                type="button"
                                className={`rounded-sm border px-1.5 py-0.5 font-mono tabular-nums text-micro ${
                                  on
                                    ? 'border-primary/30 bg-primary/10 text-foreground'
                                    : 'border-border text-muted-foreground'
                                }`}
                                disabled={!canManage || !grantable.has(perm)}
                                onClick={() => {
                                  const next = new Set(selected);
                                  if (on) next.delete(perm);
                                  else next.add(perm);
                                  onAccessPermissionsChange({
                                    ...accessPermissions,
                                    [entry.userId]: Array.from(next),
                                  });
                                }}
                              >
                                {short}
                              </button>
                            );
                          })}
                        </div>
                      );
                    })}
                  </div>
                )}


 {canManage && entry.userId !== ownerId && (
 <div className="mt-3">
 <button
 type="button"
 className="h-7 rounded-sm bg-primary px-3 text-mini font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
 onClick={() => onSaveAccess(entry)}
 disabled={saveAccessPending}
 >
 {t('tabs.users.savePermissions')}
 </button>
 </div>
 )}
 </div>
 ))
 ) : (
 <TabEmptyState
 title={t('tabs.users.noUsersTitle')}
 description={t('tabs.users.noUsersDescription')}
 />
 )}
 </div>
 </ServerTabCard>

 {/* ── Pending invites ── */}
 <ServerTabCard>
 <SectionHeader icon={Mail} title={t('tabs.users.pendingInvitesSection')} />
 <div className="space-y-1.5">
 {invites.length ? (
 invites.map((invite) => (
 <div
 key={invite.id}
 className="group relative flex flex-wrap items-center justify-between gap-3 border-b border-border/50 py-2.5 last:border-0"
 >
  <div className="min-w-0">
 <div className="truncate text-mini font-medium text-foreground" title={invite.email}>{invite.email}</div>
 <div className="font-mono text-micro tabular-nums text-muted-foreground">
 {t('tabs.users.expires', { date: formatDateTime(invite.expiresAt) })}
 </div>
 </div>
 {canManage && (
 <div className="flex items-center gap-1.5">
 {invite.token && (
 <button
 type="button"
 className="flex h-7 items-center gap-1 rounded-sm border border-border px-2 text-mini font-medium text-muted-foreground transition-colors hover:border-primary/30 hover:text-foreground disabled:opacity-50"
 onClick={() => onCopyInviteLink(invite)}
 title={t('tabs.users.copyInviteLinkTitle')}
 >
 <Link2 className="h-3 w-3" /> {t('tabs.users.copyLink')}
 </button>
 )}
 <button
 type="button"
 className="flex h-7 items-center gap-1 rounded-sm border border-border px-2 text-mini font-medium text-muted-foreground transition-colors hover:border-primary/30 hover:text-foreground disabled:opacity-50"
 onClick={() => onRegenerateInvite(invite.id)}
 disabled={regenerateInvitePending}
 title={t('tabs.users.regenerateTitle')}
 >
 <RefreshCw className={`h-3 w-3 ${regenerateInvitePending ? 'animate-spin' : ''}`} /> {t('tabs.users.regenerate')}
 </button>
 <button
 type="button"
 className="h-7 rounded-sm border border-danger/20 px-2 text-mini font-medium text-danger transition-colors hover:border-danger/40 hover:bg-danger/5 disabled:opacity-50"
 onClick={() => setPendingCancelInviteId(invite.id)}
 disabled={cancelInvitePending}
 title={t('tabs.users.cancelInviteTitle')}
 >
 {t('common:actions.cancel')}
 </button>
 </div>
 )}
 </div>
 ))
 ) : (
 <TabEmptyState
 title={t('tabs.users.noInvitesTitle')}
 description={t('tabs.users.noInvitesDescription')}
 />
 )}
 </div>
 </ServerTabCard>

 <ConfirmDialog
 open={Boolean(pendingRemoveUserId)}
 title={t('tabs.users.removeAccessTitle')}
 message={
 pendingRemoveUser
 ? t('tabs.users.removeAccessConfirm', { name: pendingRemoveUser.user.username })
 : t('tabs.users.removeAccessConfirmFallback')
 }
 confirmText={t('common:actions.remove')}
 cancelText={t('common:actions.cancel')}
 variant="danger"
 loading={removeAccessPending}
 onConfirm={() => {
 if (!pendingRemoveUserId) return;
 onRemoveAccess(pendingRemoveUserId);
 setPendingRemoveUserId(null);
 }}
 onCancel={() => setPendingRemoveUserId(null)}
 />

 <ConfirmDialog
 open={Boolean(pendingCancelInviteId)}
 title={t('tabs.users.cancelInviteTitle')}
 message={
 pendingCancelInvite
 ? t('tabs.users.cancelInviteConfirm', { email: pendingCancelInvite.email })
 : t('tabs.users.cancelInviteConfirmFallback')
 }
 confirmText={t('tabs.users.cancelInvite')}
 cancelText={t('common:actions.cancel')}
 variant="danger"
 loading={cancelInvitePending}
 onConfirm={() => {
 if (!pendingCancelInviteId) return;
 onCancelInvite(pendingCancelInviteId);
 setPendingCancelInviteId(null);
 }}
 onCancel={() => setPendingCancelInviteId(null)}
 />
 </div>
 );
}
