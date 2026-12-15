/**
 * F23 — extracted from UsersPage (was ~2,400 lines): the read-only security
 * panel shown in the edit-user dialog (2FA, passkeys, linked SSO accounts)
 * plus the SSO provider label helper that only it and UsersPage use.
 */
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Clock, Fingerprint, Globe, KeyRound, Link2, ShieldCheck, Trash2, Unlink } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { formatDate, formatDateTime } from '@/i18n/format';
import type { AdminUser } from '../../../types/admin';

// ── Security Section (read-only, for edit modal only) ──
function SecuritySection({ user, onWipePasskeys, onWipe2fa, onEnforce2fa, onUnlink, loading }: {
 user: AdminUser;
 onWipePasskeys: () => void;
 onWipe2fa: () => void;
 onEnforce2fa: (enforce: boolean) => void;
 onUnlink: (accountId: string, providerId: string) => void;
 loading: boolean;
}) {
 const { t } = useTranslation('admin-access');
 const passkeys = user.passkeys ?? [];
 const accounts = user.accounts ?? [];
 const has2fa = !!(user.twoFactor?.length);
 const twoFactorEnabled = user.twoFactorEnabled ?? false;
 const lastLogin = user.lastSuccessfulLogin;
 const lastIp = user.lastSignInIp;
 return (
 <div className="space-y-4">
 {/* Sign-in info */}
 {(lastLogin || lastIp) && (
 <div className="flex flex-wrap items-center gap-2">
 {lastIp && (
 <div className="flex items-center gap-1.5 rounded-sm border border-border/30 bg-surface-2 px-2.5 py-1.5 text-mini">
 <Globe className="h-3 w-3 text-muted-foreground" />
 <span className="text-muted-foreground">{t('users.lastIpLabel')}</span>
 <span className="font-mono text-foreground">{lastIp}</span>
 </div>
 )}
 {lastLogin && (
 <div className="flex items-center gap-1.5 rounded-sm border border-border/30 bg-surface-2 px-2.5 py-1.5 text-mini">
 <Clock className="h-3 w-3 text-muted-foreground" />
 <span className="text-muted-foreground">{t('users.lastSignIn')}</span>
 <span className="text-foreground">{formatDateTime(lastLogin)}</span>
 </div>
 )}
 </div>
 )}

 {/* 2FA status */}
 <div className="rounded-sm border border-border/30 bg-surface-1/40 p-3">
 <div className="flex items-center justify-between">
 <div className="flex items-center gap-3">
 <ShieldCheck className={`h-4 w-4 shrink-0 ${twoFactorEnabled ? 'text-success' : 'text-muted-foreground'}`} />
 <div>
 <div className="text-sm font-medium text-foreground">{t('users.twoFactorAuth')}</div>
 <div className="text-micro text-muted-foreground">
 {has2fa ? (twoFactorEnabled ? t('users.enabledAndEnforced') : t('users.setUpNotEnforced')) : t('users.notSetUp')}
 </div>
 </div>
 </div>
 <div className="flex items-center gap-1.5">
 {has2fa && !twoFactorEnabled && (
 <Button variant="outline" size="sm" className="gap-1 text-mini" disabled={loading} onClick={() => onEnforce2fa(true)}>
 <ShieldCheck className="h-3 w-3" /> {t('users.enforce')}
 </Button>
 )}
 {twoFactorEnabled && has2fa && (
 <Button variant="outline" size="sm" className="gap-1 text-mini" disabled={loading} onClick={() => onEnforce2fa(false)}>
 {t('users.unenforce')}
 </Button>
 )}
 {has2fa && (
 <Button variant="outline" size="sm" className="gap-1 text-mini text-destructive hover:bg-destructive/5 hover:text-destructive hover:border-destructive/20" disabled={loading} onClick={onWipe2fa}>
 <Trash2 className="h-3 w-3" /> {t('users.wipeTwoFactor')}
 </Button>
 )}
 </div>
 </div>
 </div>

 {/* Passkeys */}
 <div className="rounded-sm border border-border/30 bg-surface-1/40 p-3">
 <div className="flex items-center justify-between">
 <div className="flex items-center gap-3">
 <Fingerprint className={`h-4 w-4 shrink-0 ${passkeys.length > 0 ? 'text-primary' : 'text-muted-foreground'}`} />
 <div>
 <div className="text-sm font-medium text-foreground">{t('users.passkeys')}</div>
 <div className="text-micro text-muted-foreground">
 {passkeys.length ? t('users.passkeysRegistered', { count: passkeys.length }) : t('users.noPasskeys')}
 </div>
 </div>
 </div>
 {passkeys.length > 0 && (
 <Button variant="outline" size="sm" className="gap-1 text-mini text-destructive hover:bg-destructive/5 hover:text-destructive hover:border-destructive/20" disabled={loading} onClick={onWipePasskeys}>
 <Trash2 className="h-3 w-3" /> {t('users.wipeAll')}
 </Button>
 )}
 </div>
 {passkeys.length > 0 && (
 <div className="mt-3 space-y-1.5">
 {passkeys.map((pk) => (
 <div key={pk.id} className="flex items-center justify-between rounded-sm bg-surface-2/50 px-3 py-2 text-mini">
 <span className="text-muted-foreground">{pk.name || t('users.unnamedPasskey')}</span>
 <span className="text-micro text-muted-foreground/60">{formatDate(pk.createdAt)}</span>
 </div>
 ))}
 </div>
 )}
 </div>

 {/* Linked SSO accounts */}
 <div className="rounded-sm border border-border/30 bg-surface-1/40 p-3">
 <div className="flex items-center gap-2 mb-3">
 <Link2 className="h-4 w-4 text-muted-foreground" />
 <span className="text-sm font-medium text-foreground">{t('users.linkedAccounts')}</span>
 </div>
 {accounts.length === 0 ? (
 <p className="text-mini text-muted-foreground">{t('users.noLinkedAccounts')}</p>
 ) : (
 <div className="space-y-2">
 {accounts.map((account) => {
 const isSSO = account.providerId !== 'credential';
 return (
 <div key={account.id} className="flex items-center justify-between rounded-sm bg-surface-2/50 px-3 py-2 text-mini">
 <div className="flex items-center gap-2">
 <KeyRound className={`h-3.5 w-3.5 ${isSSO ? 'text-primary' : 'text-muted-foreground'}`} />
 <span className="text-foreground">{providerLabel(t, account.providerId)}</span>
 {isSSO && (
 <span className="text-micro font-mono text-muted-foreground/60">
 {account.accountId.slice(0, 12)}…
 </span>
 )}
 </div>
 {isSSO && (
 <Button variant="ghost" size="sm" className="h-6 gap-1 px-2 text-micro text-destructive hover:bg-destructive/5 hover:text-destructive" disabled={loading} onClick={() => onUnlink(account.id, account.providerId)}>
 <Unlink className="h-3 w-3" /> {t('users.unlink')}
 </Button>
 )}
 </div>
 );
 })}
 </div>
 )}
 </div>
 </div>
 );
}
/** SSO provider labels. Brand names are product names and stay untranslated. */
const SSO_PROVIDER_NAMES: Record<string, string> = {
 whmcs: 'WHMCS',
 paymenter: 'Paymenter',
 google: 'Google',
 github: 'GitHub',
 discord: 'Discord',
};


export function providerLabel(t: TFunction<'admin-access'>, providerId: string): string {
 if (providerId === 'credential') return t('users.providerCredential');
 return SSO_PROVIDER_NAMES[providerId] ?? providerId;
}

export default SecuritySection;
