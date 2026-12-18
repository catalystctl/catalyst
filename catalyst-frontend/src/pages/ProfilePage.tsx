import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { QRCodeSVG } from 'qrcode.react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { qk } from '../lib/queryKeys';
import { Link } from 'react-router';
import {
 Shield, ShieldCheck, ShieldOff, Key, KeyRound, Fingerprint, Smartphone,
 Globe, Monitor, Trash2, AlertTriangle, Mail, Calendar,
 Copy, Loader2, ExternalLink, LogOut, LogIn, Play, Square, QrCode, RefreshCw,
 Eye, EyeOff, Plus, Camera, Pencil, X, Download,
 ChevronRight, History, Check, MailCheck,
} from 'lucide-react';

import { useProfile, useProfileSsoAccounts, useSessions, useAuditLog, useProfileApiKeys } from '../hooks/useProfile';
import { useAuthStore } from '../stores/authStore';
import { useThemeStore } from '../stores/themeStore';
import AppearanceSettings from '../components/profile/AppearanceSettings';
import { profileApi } from '../services/api/profile';
import type { Passkey, ProfileSummary, UserSession } from '../services/api/profile';
import { notifyError, notifySuccess } from '../utils/notify';
import i18n from '@/i18n';
import { formatDate, formatTimeSince } from '@/i18n/format';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import {
 Dialog,
 DialogBody,
 DialogContent,
 DialogDescription,
 DialogFooter,
 DialogHeader,
 DialogTitle,
} from '@/components/ui/dialog';
import { StatusLed, Segmented } from '../components/deck/primitives';
import ServerTabCard from '../components/servers/tabs/ServerTabCard';
import SectionHeader from '../components/servers/tabs/SectionHeader';
import TabLoadingState from '../components/servers/tabs/TabLoadingState';
import TabErrorState from '../components/servers/tabs/TabErrorState';
import TabEmptyState from '../components/servers/tabs/TabEmptyState';
import { PluginSlot } from '../plugins/PluginSlot';

// ── Helpers ──
// The passkeys list lives on its own key, shared by the query below and the
// optimistic passkey mutations.
const passkeysQueryKey = qk.profilePasskeys();

const fmtDate = (d: string | null | undefined) => !d ? i18n.t('notAvailable', { ns: 'profile' }) : formatDate(d);
const fmtRelative = (d: string | null | undefined) => !d ? '' : formatTimeSince(d);
const parseUA = (ua: string | null | undefined) => {
 const unknown = i18n.t('actions.unknown', { ns: 'common' });
 if (!ua) return { browser: unknown, os: unknown, mobile: false };
 let browser = unknown, os = unknown;
 if (ua.includes('Firefox/')) browser = 'Firefox';
 else if (ua.includes('Edg/')) browser = 'Edge';
 else if (ua.includes('Chrome/')) browser = 'Chrome';
 else if (ua.includes('Safari/') && !ua.includes('Chrome')) browser = 'Safari';
 if (ua.includes('Windows')) os = 'Windows';
 else if (ua.includes('Mac OS')) os = 'macOS';
 else if (ua.includes('Linux')) os = 'Linux';
 else if (ua.includes('Android')) os = 'Android';
 else if (ua.includes('iPhone') || ua.includes('iPad')) os = 'iOS';
 return { browser, os, mobile: ua.includes('Mobile') };
};

const actionIcons: Record<string, typeof Shield> = {
 'api_key.create': Key, 'api_key.delete': Trash2, 'api_key.update': Pencil,
 'user.login': LogIn, 'user.logout': LogOut,
 'password.change': KeyRound, 'password.reset': RefreshCw,
 '2fa.enable': ShieldCheck, '2fa.disable': ShieldOff, 'backup_codes.generate': Copy,
 'server.create': Plus, 'server.delete': Trash2, 'server.start': Play, 'server.stop': Square,
 'passkey.add': Fingerprint, 'passkey.delete': Trash2,
};

// ── Danger Zone ──
function DangerZone() {
 const { t } = useTranslation('profile');
 const [step, setStep] = useState(0);
 const [confirmText, setConfirmText] = useState('');
 const deleteMutation = useMutation({
 mutationFn: () => profileApi.deleteAccount(),
 onSuccess: () => { notifySuccess(t('dangerZone.deleted')); useAuthStore.getState().logout(); },
 onError: (e: unknown) => notifyError(e),
 });

 return (
 <ServerTabCard className="border-danger/30 bg-danger/5">
 <SectionHeader title={t('dangerZone.title')} description={t('dangerZone.description')} accent="danger" />
 <div className="flex flex-wrap items-center gap-2">
 <Button variant="outline" size="sm" onClick={() => { profileApi.exportData().then(() => notifySuccess(t('dangerZone.exported'))).catch(() => notifyError(t('dangerZone.exportFailed'))); }} className="h-8 gap-1.5 px-3 text-mini">
 <Download className="h-3.5 w-3.5" /> {t('dangerZone.export')}
 </Button>
 {step === 0 ? (
 <Button variant="destructive" size="sm" onClick={() => setStep(1)} className="h-8 gap-1.5 px-3 text-mini">
 <Trash2 className="h-3.5 w-3.5" /> {t('dangerZone.delete')}
 </Button>
 ) : (
 <div className="flex items-center gap-2">
 <Input value={confirmText} onChange={(e) => setConfirmText(e.target.value)} placeholder={t('dangerZone.confirmPlaceholder')} className="h-8 w-36 rounded-sm border-border/60 bg-background/40 px-2.5 text-mini" />
 <Button variant="destructive" size="sm" disabled={confirmText !== 'DELETE' || deleteMutation.isPending} onClick={() => deleteMutation.mutate()} className="h-8 px-3 text-mini">
 {deleteMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : t('common:actions.confirm')}
 </Button>
 <Button variant="ghost" size="sm" onClick={() => { setStep(0); setConfirmText(''); }} className="h-8 px-3 text-mini">{t('common:actions.cancel')}</Button>
 </div>
 )}
 </div>
 </ServerTabCard>
 );
}

// ── Recovery codes ──
/**
 * The one-time codes the user must save before dismissing the dialog. Shown
 * after a verified first enrollment and after regenerating the codes (#429).
 */
function RecoveryCodes({ codes }: { codes: string[] }) {
 const { t } = useTranslation('profile');
 const [copied, setCopied] = useState(false);

 const copyAll = async () => {
 try {
 await navigator.clipboard.writeText(codes.join('\n'));
 setCopied(true);
 window.setTimeout(() => setCopied(false), 1500);
 } catch {
 // clipboard unavailable
 }
 };
 const download = () => {
 const blob = new Blob([`${codes.join('\n')}\n`], { type: 'text/plain' });
 const url = URL.createObjectURL(blob);
 const a = document.createElement('a');
 a.href = url;
 a.download = 'catalyst-recovery-codes.txt';
 document.body.appendChild(a);
 a.click();
 a.remove();
 URL.revokeObjectURL(url);
 };

 return (
 <div className="rounded-sm border border-warning/30 bg-warning/5 px-3 py-2">
 <div className="mb-2 flex items-center gap-1.5 text-mini font-semibold text-warning"><AlertTriangle className="h-3.5 w-3.5" /> {t('twoFactor.backupCodesWarning')}</div>
 <div className="grid grid-cols-2 gap-1.5" data-testid="recovery-codes">
 {codes.map((code) => <code key={code} className="rounded-sm border border-border/50 bg-surface-0 px-2 py-1 text-center font-mono text-micro tabular-nums select-all">{code}</code>)}
 </div>
 <div className="mt-2 flex flex-wrap gap-2">
 <Button variant="outline" size="sm" onClick={copyAll} className="h-7 gap-1.5 px-2 text-micro">
 {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
 {copied ? t('common:actions.copied') : t('twoFactor.copyAll')}
 </Button>
 <Button variant="outline" size="sm" onClick={download} className="h-7 gap-1.5 px-2 text-micro">
 <Download className="h-3.5 w-3.5" />
 {t('common:actions.download')}
 </Button>
 </div>
 </div>
 );
}

// ── Main Page ──
export default function ProfilePage() {
 const { t } = useTranslation('profile');
 const queryClient = useQueryClient();
 // ── Optimistic cache helpers ──
 // Single-key snapshot/restore pair: onMutate cancels the in-flight refetch,
 // snapshots and patches; onError restores the snapshot; onSettled invalidates
 // so the server truth wins. Updaters return `prev` untouched when the cache
 // is empty (setQueryData bails on undefined either way).
 const snapshotQuery = <T,>(queryKey: readonly unknown[]) => ({
  queryKey,
  data: queryClient.getQueryData<T>(queryKey),
 });
 const restoreQuery = (snapshot: { queryKey: readonly unknown[]; data: unknown } | undefined) => {
  if (snapshot) queryClient.setQueryData(snapshot.queryKey, snapshot.data);
 };
 const { data: profile, isLoading, isError: profileError, refetch: refetchProfile } = useProfile();
 const { data: ssoAccounts, isError: ssoError, refetch: refetchSso } = useProfileSsoAccounts();
 const { data: sessions, isLoading: sessionsLoading, isError: sessionsError, refetch: refetchSessions } = useSessions();
 const { data: auditData, isError: auditError, refetch: refetchAudit } = useAuditLog(50, 1);
 const { data: apiKeys, isError: apiKeysError, refetch: refetchApiKeys } = useProfileApiKeys();
 const authUser = useAuthStore((s) => s.user);

 const authProviders = useThemeStore((s) => s.themeSettings?.authProviders);
 const availableProviders = useMemo(() => (['whmcs', 'paymenter'] as const).filter((p) => authProviders?.[p]), [authProviders]);

 const [editingProfile, setEditingProfile] = useState(false);
 const [editUsername, setEditUsername] = useState('');
 const [editFirstName, setEditFirstName] = useState('');
 const [editLastName, setEditLastName] = useState('');

 const [showCurPw, setShowCurPw] = useState(false);
 const [showNewPw, setShowNewPw] = useState(false);
 const [curPw, setCurPw] = useState('');
 const [newPw, setNewPw] = useState('');
 const [setPwVal, setSetPwVal] = useState('');
 const [revokeOthers, setRevokeOthers] = useState(false);

 const [tfaPw, setTfaPw] = useState('');
 const [tfaModalOpen, setTfaModalOpen] = useState(false);
 const [tfaSetup, setTfaSetup] = useState<{ qrCode?: string; secret?: string; otpAuthUrl?: string; backupCodes?: string[] } | null>(null);
 // Enrollment is pending until the server verifies a code from the
 // authenticator: `enable` only returns the QR material.
 const [tfaCode, setTfaCode] = useState('');
 const [tfaVerifyError, setTfaVerifyError] = useState<string | null>(null);
 // Set once the server confirms enrollment (first setup) or replaces the
 // codes (regeneration): the dialog switches to the recovery-code view and
 // keeps the codes on screen until the user acknowledges them.
 const [tfaRecoveryCodes, setTfaRecoveryCodes] = useState<{ codes: string[]; regenerated: boolean } | null>(null);

 const [pkName, setPkName] = useState('');
 // Passkey failures must surface as an error, not silently masquerade as
 // "no passkeys" (audit F11).
 const {
 data: passkeys = [],
 isLoading: passkeysLoading,
 isError: passkeysError,
 refetch: refetchPasskeys,
 } = useQuery({
 queryKey: passkeysQueryKey,
 queryFn: () => profileApi.listPasskeys(),
 enabled: Boolean(profile?.id),
 });
 const [editPkId, setEditPkId] = useState<string | null>(null);
 const [editPkName, setEditPkName] = useState('');

 const fileRef = useRef<HTMLInputElement>(null);
 const avatarMutation = useMutation({
 mutationFn: (file: File) => profileApi.uploadAvatar(file),
 onSuccess: () => { notifySuccess(t('toasts.avatarUpdated')); useAuthStore.getState().refresh().catch(() => {}); },
 onSettled: () => { queryClient.invalidateQueries({ queryKey: qk.profile() }); },
 onError: (e: unknown) => notifyError(e),
 });

 // The otpauth URI contains the reusable TOTP secret. Never send it to a
 // third-party QR service: render the QR locally unless the backend supplied
 // its own image (a data URL generated server-side).
 const backendQrCode = tfaSetup?.qrCode;

 const updateProfileMutation = useMutation({
 mutationFn: () => profileApi.updateProfile({ username: editUsername, firstName: editFirstName, lastName: editLastName }),
 onMutate: async () => {
  await queryClient.cancelQueries({ queryKey: qk.profile() });
  const snapshot = snapshotQuery<ProfileSummary>(qk.profile());
  queryClient.setQueryData(qk.profile(), (prev: ProfileSummary | undefined) =>
   prev
    ? { ...prev, username: editUsername, firstName: editFirstName, lastName: editLastName }
    : prev,
  );
  return { snapshot };
 },
 onSuccess: () => { notifySuccess(t('toasts.profileUpdated')); setEditingProfile(false); useAuthStore.getState().refresh().catch(() => {}); },
 onSettled: () => { queryClient.invalidateQueries({ queryKey: qk.profile() }); queryClient.invalidateQueries({ queryKey: qk.profileAuditLog() }); },
 onError: (e: unknown, _vars, context) => { restoreQuery(context?.snapshot); notifyError(e); },
 });
 const changePwMutation = useMutation({
 mutationFn: () => profileApi.changePassword({ currentPassword: curPw, newPassword: newPw, revokeOtherSessions: revokeOthers }),
 onSuccess: () => { notifySuccess(t('toasts.passwordUpdated')); setCurPw(''); setNewPw(''); setRevokeOthers(false); },
 onSettled: () => { queryClient.invalidateQueries({ queryKey: qk.profile() }); queryClient.invalidateQueries({ queryKey: qk.profileSessions() }); queryClient.invalidateQueries({ queryKey: qk.profileAuditLog() }); },
 onError: (e: unknown) => notifyError(e),
 });
 const setPwMutation = useMutation({
 mutationFn: () => profileApi.setPassword({ newPassword: setPwVal }),
 onSuccess: () => { notifySuccess(t('toasts.passwordSet')); setSetPwVal(''); useAuthStore.getState().refresh().catch(() => {}); },
 onSettled: () => { queryClient.invalidateQueries({ queryKey: qk.profile() }); },
 onError: (e: unknown) => notifyError(e),
 });
 const enableTfaMutation = useMutation({
 mutationFn: () => profileApi.enableTwoFactor({ password: tfaPw }),
 onSuccess: (data: any) => {
 const p = data?.data ?? data;
 // Do NOT report success here: better-auth has only staged the secret.
 // The account is still unenrolled until verifyTwoFactorSetup succeeds.
 setTfaSetup({ qrCode: p?.qrCode || p?.qr || p?.qrImage, secret: p?.secret, otpAuthUrl: p?.totpURI || p?.otpAuthUrl || p?.otpauthUrl, backupCodes: p?.backupCodes || [] });
 setTfaCode(''); setTfaVerifyError(null); setTfaRecoveryCodes(null);
 setTfaModalOpen(true); setTfaPw('');
 },
 onError: (e: unknown) => notifyError(e),
 });
 const verifyTfaMutation = useMutation({
 mutationFn: () => profileApi.verifyTwoFactorSetup({ code: tfaCode }),
 onSuccess: (data: any) => {
 // Enrollment is now server-confirmed: reveal the codes staged at setup
 // (or a fresh set returned with the verification) before reporting it.
 const p = data?.data ?? data;
 setTfaRecoveryCodes({ codes: p?.backupCodes || tfaSetup?.backupCodes || [], regenerated: false });
 setTfaCode(''); setTfaVerifyError(null);
 notifySuccess(t('toasts.twoFactorEnabled'));
 useAuthStore.getState().refresh().catch(() => {});
 queryClient.invalidateQueries({ queryKey: qk.profile() });
 queryClient.invalidateQueries({ queryKey: qk.profileAuditLog() });
 },
 // An invalid or expired code leaves the account unenrolled; keep the dialog
 // on the setup step so the user can retry or cancel.
 onError: () => { setTfaVerifyError(t('twoFactor.invalidCode')); },
 });
 const closeTfaModal = () => {
 setTfaModalOpen(false); setTfaSetup(null);
 setTfaCode(''); setTfaVerifyError(null); setTfaRecoveryCodes(null);
 };
 const disableTfaMutation = useMutation({
 mutationFn: () => profileApi.disableTwoFactor({ password: tfaPw }),
 onSuccess: () => { notifySuccess(t('toasts.twoFactorDisabled')); setTfaPw(''); },
 onSettled: () => { queryClient.invalidateQueries({ queryKey: qk.profile() }); queryClient.invalidateQueries({ queryKey: qk.profileAuditLog() }); },
 onError: (e: unknown) => notifyError(e),
 });
 const genCodesMutation = useMutation({
 mutationFn: () => profileApi.generateBackupCodes({ password: tfaPw }),
 // The old codes stop working the moment this returns. A toast alone left
 // the user without the new set (#429): open the recovery-code view.
 onSuccess: (data: any) => {
 const p = data?.data ?? data;
 setTfaSetup(null);
 setTfaRecoveryCodes({ codes: p?.backupCodes || [], regenerated: true });
 setTfaModalOpen(true);
 notifySuccess(t('toasts.codesGenerated'));
 setTfaPw('');
 },
 onSettled: () => { queryClient.invalidateQueries({ queryKey: qk.profileAuditLog() }); },
 onError: (e: unknown) => notifyError(e),
 });
 const addPkMutation = useMutation({
 mutationFn: () => profileApi.createPasskey({ name: pkName || undefined }),
 onSuccess: async () => { notifySuccess(t('toasts.passkeyAdded')); setPkName(''); await refetchPasskeys(); },
 onSettled: () => { queryClient.invalidateQueries({ queryKey: qk.profileAuditLog() }); },
 onError: (e: unknown) => notifyError(e),
 });
 const delPkMutation = useMutation({
 mutationFn: (id: string) => profileApi.deletePasskey(id),
 onMutate: async (id: string) => {
  await queryClient.cancelQueries({ queryKey: passkeysQueryKey });
  const snapshot = snapshotQuery<Passkey[]>(passkeysQueryKey);
  queryClient.setQueryData(passkeysQueryKey, (prev: Passkey[] | undefined) =>
   prev ? prev.filter((pk) => pk.id !== id) : prev,
  );
  return { snapshot };
 },
 onSuccess: async () => { notifySuccess(t('toasts.passkeyRemoved')); await refetchPasskeys(); },
 onSettled: () => { queryClient.invalidateQueries({ queryKey: qk.profileAuditLog() }); },
 onError: (e: unknown, _id, context) => { restoreQuery(context?.snapshot); void refetchPasskeys(); notifyError(e); },
 });
 const updPkMutation = useMutation({
 mutationFn: async () => { if (!editPkId) return; return profileApi.updatePasskey(editPkId, editPkName); },
 onMutate: async () => {
  const targetId = editPkId;
  const nextName = editPkName;
  if (!targetId) return { snapshot: undefined };
  await queryClient.cancelQueries({ queryKey: passkeysQueryKey });
  const snapshot = snapshotQuery<Passkey[]>(passkeysQueryKey);
  queryClient.setQueryData(passkeysQueryKey, (prev: Passkey[] | undefined) =>
   prev ? prev.map((pk) => (pk.id === targetId ? { ...pk, name: nextName } : pk)) : prev,
  );
  return { snapshot };
 },
 onSuccess: async () => { notifySuccess(t('toasts.passkeyUpdated')); setEditPkId(null); setEditPkName(''); await refetchPasskeys(); },
 onSettled: () => { queryClient.invalidateQueries({ queryKey: qk.profileAuditLog() }); },
 onError: (e: unknown, _vars, context) => { restoreQuery(context?.snapshot); void refetchPasskeys(); notifyError(e); },
 });
 const revokeSessionMutation = useMutation({
 mutationFn: (token: string) => profileApi.revokeSession(token),
 onMutate: async (token: string) => {
  await queryClient.cancelQueries({ queryKey: qk.profileSessions() });
  const snapshot = snapshotQuery<UserSession[]>(qk.profileSessions());
  queryClient.setQueryData(qk.profileSessions(), (prev: UserSession[] | undefined) =>
   prev ? prev.filter((session) => session.token !== token) : prev,
  );
  return { snapshot };
 },
 onSuccess: () => { notifySuccess(t('toasts.sessionRevoked')); },
 onSettled: () => { queryClient.invalidateQueries({ queryKey: qk.profileSessions() }); queryClient.invalidateQueries({ queryKey: qk.profileAuditLog() }); },
 onError: (e: unknown, _id, context) => { restoreQuery(context?.snapshot); notifyError(e); },
 });
 const revokeAllMutation = useMutation({
 mutationFn: () => profileApi.revokeAllSessions(),
 // No optimistic write: rows carry no current-session marker, and the current
 // session survives revokeOtherSessions. Count is captured before the request
 // because the success callback runs after a refetch may have changed the list.
 onMutate: () => ({
  count: Math.max((queryClient.getQueryData<UserSession[]>(qk.profileSessions())?.length ?? 1) - 1, 0),
 }),
 onSuccess: (_data, _vars, context) => { notifySuccess(t('sessions.revoked', { count: context?.count ?? 0 })); },
 onSettled: () => { queryClient.invalidateQueries({ queryKey: qk.profileSessions() }); queryClient.invalidateQueries({ queryKey: qk.profileAuditLog() }); },
 onError: (e: unknown) => { notifyError(e); },
 });
 const resendVerifyMutation = useMutation({
 mutationFn: () => profileApi.resendVerification(profile?.email ?? ''),
 onSuccess: () => { notifySuccess(t('toasts.verificationSent')); },
 onSettled: () => { queryClient.invalidateQueries({ queryKey: qk.profileAuditLog() }); },
 onError: (e: unknown) => notifyError(e),
 });
 const removeAvatarMutation = useMutation({
 mutationFn: () => profileApi.removeAvatar(),
 onMutate: async () => {
  await queryClient.cancelQueries({ queryKey: qk.profile() });
  const snapshot = snapshotQuery<ProfileSummary>(qk.profile());
  // The avatar URL lives on `image` in the profile summary.
  queryClient.setQueryData(qk.profile(), (prev: ProfileSummary | undefined) =>
   prev ? { ...prev, image: null } : prev,
  );
  return { snapshot };
 },
 onSuccess: () => { notifySuccess(t('toasts.avatarRemoved')); useAuthStore.getState().refresh().catch(() => {}); },
 onSettled: () => { queryClient.invalidateQueries({ queryKey: qk.profile() }); },
 onError: (_e: unknown, _vars, context) => { restoreQuery(context?.snapshot); notifyError(t('toasts.avatarRemoveFailed')); },
 });

 const startEditProfile = () => {
 setEditUsername(profile?.username || '');
 setEditFirstName(profile?.firstName || '');
 setEditLastName(profile?.lastName || '');
 setEditingProfile(true);
 };

 if (isLoading) {
 return (
 <div className="space-y-3">
 <header className="flex min-w-0 flex-col gap-1">
 <h1 className="font-display text-lg font-semibold leading-none tracking-tight text-foreground">{t('title')}</h1>
 <p className="type-meta">{t('description')}</p>
 </header>
 <TabLoadingState rows={6} />
 </div>
 );
 }

 // A failed profile fetch must render a retryable error rather than fabricate
 // defaults (twoFactorEnabled=false, hasPassword=false, …) — audit F11.
 if (profileError && !profile) {
 return (
 <div className="space-y-3">
 <header className="flex min-w-0 flex-col gap-1">
 <h1 className="font-display text-lg font-semibold leading-none tracking-tight text-foreground">{t('title')}</h1>
 <p className="type-meta">{t('description')}</p>
 </header>
 <TabErrorState onRetry={() => { void refetchProfile(); }} />
 </div>
 );
 }

 const t2fa = profile?.twoFactorEnabled ?? false;
 const hasPw = profile?.hasPassword ?? false;
 const initials = (profile?.username?.slice(0, 2) || profile?.email?.slice(0, 2) || 'U').toUpperCase();

 return (
 <div className="space-y-3">
 <header className="flex min-w-0 flex-col gap-1">
 <h1 className="font-display text-lg font-semibold leading-none tracking-tight text-foreground">{t('title')}</h1>
 <p className="type-meta">{t('description')}</p>
 </header>

 {/* Profile Card */}
 <ServerTabCard>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <div className="relative group">
            {profile?.image ? (
              <img src={profile.image} alt="" className="h-12 w-12 rounded-sm border border-border/60 object-cover sm:h-14 sm:w-14" />
            ) : (
              <div className="flex h-12 w-12 items-center justify-center rounded-sm border border-border/60 bg-surface-2 text-micro font-semibold text-foreground sm:h-14 sm:w-14">{initials}</div>
            )}
            <button onClick={() => fileRef.current?.click()} disabled={avatarMutation.isPending} aria-label={t('account.changeAvatar')} title={t('account.changeAvatar')} className="absolute inset-0 flex items-center justify-center rounded-sm bg-background/60 opacity-0 transition-opacity hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 group-hover:opacity-100 disabled:opacity-100">
              {avatarMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin text-foreground" /> : <Camera className="h-3.5 w-3.5 text-foreground" />}
            </button>
            <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/gif,image/webp" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) avatarMutation.mutate(f); e.target.value = ''; }} />
          </div>

          <div className="flex-1 min-w-0">
            {editingProfile ? (
              <div className="space-y-2">
                <div className="flex min-w-0 flex-1 flex-wrap gap-2">
                  <label className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="type-overline">{t('account.username')}</span>
                    <Input value={editUsername} onChange={(e) => setEditUsername(e.target.value)} aria-label={t('account.username')} className="h-8 min-w-0 rounded-sm border-border/60 bg-background/40 px-2.5 text-mini" />
                  </label>
                  <label className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="type-overline">{t('account.firstName')}</span>
                    <Input value={editFirstName} onChange={(e) => setEditFirstName(e.target.value)} aria-label={t('account.firstName')} className="h-8 min-w-0 rounded-sm border-border/60 bg-background/40 px-2.5 text-mini" />
                  </label>
                  <label className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="type-overline">{t('account.lastName')}</span>
                    <Input value={editLastName} onChange={(e) => setEditLastName(e.target.value)} aria-label={t('account.lastName')} className="h-8 min-w-0 rounded-sm border-border/60 bg-background/40 px-2.5 text-mini" />
                  </label>
                </div>
                <div className="flex gap-2">
                  <Button size="sm" onClick={() => updateProfileMutation.mutate()} disabled={updateProfileMutation.isPending} aria-label={t('common:actions.save')} className="h-8 px-3 text-mini">
                    {updateProfileMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setEditingProfile(false)} aria-label={t('common:actions.cancel')} className="h-8 px-3 text-mini"><X className="h-3.5 w-3.5" /></Button>
                </div>
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 truncate font-display text-data font-semibold tracking-tight text-foreground">{profile?.username || t('account.fallbackName')}</span>
 {authUser?.permissions?.includes('*') && <span className="inline-flex min-w-0 items-center gap-1.5"><StatusLed tone="hazard" /><Segmented className="truncate">{t('account.superAdmin')}</Segmented></span>}
 <button onClick={startEditProfile} aria-label={t('common:actions.edit')} className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-surface-2 hover:text-foreground"><Pencil className="h-3.5 w-3.5" /></button>
 </div>
 <div className="mt-1 flex flex-wrap items-center gap-3 text-micro text-muted-foreground">
 <span className="flex min-w-0 items-center gap-1"><Mail className="h-3.5 w-3.5 shrink-0" /><span className="truncate">{profile?.email}</span></span>
 {!profile?.emailVerified && (
 <button onClick={() => resendVerifyMutation.mutate()} disabled={resendVerifyMutation.isPending} className="flex h-6 items-center gap-1 rounded-sm border border-warning/30 px-1.5 text-micro font-medium text-warning hover:bg-warning/10">
 {resendVerifyMutation.isPending ? <Loader2 className="h-2.5 w-2.5 animate-spin" /> : <MailCheck className="h-2.5 w-2.5" />}
 {t('account.verifyEmail')}
 </button>
 )}
 {profile?.emailVerified && <span className="inline-flex items-center gap-1.5"><StatusLed tone="go" /><Segmented className="truncate">{t('account.verified')}</Segmented></span>}
 <span className="flex items-center gap-1"><Calendar className="h-3.5 w-3.5 shrink-0" />{t('account.joined', { date: fmtDate(profile?.createdAt) })}</span>
 </div>
 </>
 )}
 </div>

 <div className="flex flex-col gap-2 sm:items-end">
 <div className="flex min-w-0 flex-wrap gap-2">
 <span className="inline-flex min-w-0 items-center gap-1.5"><StatusLed tone={t2fa ? 'go' : 'idle'} /><Segmented className="truncate">{t('account.twoFactorBadge')}</Segmented></span>
 <span className="inline-flex min-w-0 items-center gap-1.5"><StatusLed tone={hasPw ? 'go' : 'idle'} /><Segmented className="truncate">{hasPw ? t('account.passwordSet') : t('account.passwordUnset')}</Segmented></span>
 </div>
 {profile?.image && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => removeAvatarMutation.mutate()}
                disabled={removeAvatarMutation.isPending}
                className="h-7 gap-1.5 px-2 text-micro text-danger hover:bg-danger/5 hover:text-danger"
              >
                {removeAvatarMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                {t('account.removeAvatar')}
              </Button>
            )}
 </div>
 </div>
 </ServerTabCard>


 {/* Two-column grid */}
 <div className="grid gap-5 lg:grid-cols-2">
 <div className="space-y-3">
 <AppearanceSettings />
 {/* Password */}
 <ServerTabCard>
 <SectionHeader icon={Key} title={t('password.title')} description={hasPw ? t('password.updateDescription') : t('password.setDescription')} />
 {hasPw ? (
 <div className="space-y-3">
 <div className="relative">
 <Input type={showCurPw ? 'text' : 'password'} autoComplete="current-password" value={curPw} onChange={(e) => setCurPw(e.target.value)} placeholder={t('password.currentPlaceholder')} className="h-8 rounded-sm border-border/60 bg-background/40 px-2.5 pr-10 text-mini" />
 <button onClick={() => setShowCurPw(!showCurPw)} aria-label={showCurPw ? t('server-tabs:files.sftp.hidePassword') : t('server-tabs:files.sftp.showPassword')} className="absolute right-1 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground">{showCurPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}</button>
 </div>
 <div className="relative">
 <Input type={showNewPw ? 'text' : 'password'} autoComplete="new-password" value={newPw} onChange={(e) => setNewPw(e.target.value)} placeholder={t('password.newPlaceholder')} className="h-8 rounded-sm border-border/60 bg-background/40 px-2.5 pr-10 text-mini" />
 <button onClick={() => setShowNewPw(!showNewPw)} aria-label={showNewPw ? t('server-tabs:files.sftp.hidePassword') : t('server-tabs:files.sftp.showPassword')} className="absolute right-1 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground">{showNewPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}</button>
 </div>
 <label className="flex min-h-7 cursor-pointer items-center gap-2 text-mini text-muted-foreground">
 <input type="checkbox" checked={revokeOthers} onChange={(e) => setRevokeOthers(e.target.checked)} className="h-4 w-4 shrink-0 rounded-sm border-border text-primary" />
 {t('password.signOutOthers')}
 </label>
 <Button size="sm" onClick={() => changePwMutation.mutate()} disabled={!curPw || !newPw || changePwMutation.isPending} className="h-8 w-full px-3 text-mini">
 {changePwMutation.isPending ? <><Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />{t('password.updating')}</> : t('password.update')}
 </Button>
 </div>
 ) : (
 <div className="space-y-3">
 <Input type="password" autoComplete="new-password" value={setPwVal} onChange={(e) => setSetPwVal(e.target.value)} placeholder={t('password.newPlaceholder')} />
 <Button size="sm" onClick={() => setPwMutation.mutate()} disabled={!setPwVal || setPwMutation.isPending} className="h-8 w-full px-3 text-mini">
 {setPwMutation.isPending ? <><Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />{t('password.setting')}</> : t('password.set')}
 </Button>
 </div>
 )}
 </ServerTabCard>

 {/* 2FA */}
 <ServerTabCard>
 <div className="mb-3 flex items-center justify-between">
 <SectionHeader icon={Shield} title={t('twoFactor.title')} description={t2fa ? t('twoFactor.enabledDescription') : t('twoFactor.disabledDescription')} />
 {t2fa && <Badge variant="outline" className="min-w-0 border-success/40 text-success text-micro">{t('common:actions.enabled')}</Badge>}
 </div>
 <div className="space-y-3">
 {/* autocomplete="current-password" so password managers offer the saved
     login instead of generating a new password for re-auth fields. */}
 <Input type="password" name="current-password" autoComplete="current-password" value={tfaPw} onChange={(e) => setTfaPw(e.target.value)} placeholder={t('twoFactor.confirmPlaceholder')} />
 <div className="flex flex-wrap gap-2">
 {!t2fa && <Button size="sm" onClick={() => enableTfaMutation.mutate()} disabled={!tfaPw || enableTfaMutation.isPending}>{enableTfaMutation.isPending ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <><QrCode className="mr-1.5 h-3.5 w-3.5" />{t('twoFactor.enable')}</>}</Button>}
 {t2fa && (<>
 <Button variant="outline" size="sm" onClick={() => genCodesMutation.mutate()} disabled={!tfaPw || genCodesMutation.isPending}><RefreshCw className="mr-1.5 h-3.5 w-3.5" />{t('twoFactor.newCodes')}</Button>
 <Button variant="outline" size="sm" onClick={() => disableTfaMutation.mutate()} disabled={!tfaPw || disableTfaMutation.isPending} className="text-danger hover:text-danger hover:bg-danger/5">{t('common:actions.disable')}</Button>
 </>)}
 </div>
 </div>
 </ServerTabCard>

 {/* Passkeys */}
 <ServerTabCard>
 <SectionHeader icon={Fingerprint} title={t('passkeys.title')} description={t('passkeys.description')} />
 <div className="space-y-3">
 <div className="flex gap-2">
 <Input value={pkName} onChange={(e) => setPkName(e.target.value)} placeholder={t('passkeys.namePlaceholder')} className="h-8 flex-1 rounded-sm border-border/60 bg-background/40 px-2.5 text-mini" />
 <Button size="sm" onClick={() => addPkMutation.mutate()} disabled={addPkMutation.isPending}>{addPkMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <><Plus className="mr-1 h-3.5 w-3.5" />{t('passkeys.add')}</>}</Button>
 </div>
 <div className="space-y-2">
 {passkeysLoading ? (
 <TabLoadingState rows={2} />
 ) : passkeysError ? (
 <TabErrorState onRetry={() => { void refetchPasskeys(); }} />
 ) : passkeys.length === 0 ? (
 <TabEmptyState title={t('passkeys.emptyTitle')} description={t('passkeys.emptyDescription')} />
 ) : (
 passkeys.map((pk) => (
 <div key={pk.id} className="flex items-center justify-between border-b border-border/50 py-2 last:border-b-0 hover:bg-surface-1/40">
 <div className="flex items-center gap-2.5 min-w-0">
 <Smartphone className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
 {editPkId === pk.id ? (
 <Input value={editPkName} onChange={(e) => setEditPkName(e.target.value)} className="h-7 w-40 rounded-sm border-border/60 bg-background/40 px-2 text-mini" autoFocus />
 ) : (
 <div className="min-w-0">
 <div className="text-mini font-medium text-foreground truncate">{pk.name || t('unnamed')}</div>
 <div className="text-micro text-muted-foreground">{pk.deviceType || t('passkeys.deviceFallback')} · {fmtDate(pk.createdAt)}</div>
 </div>
 )}
 </div>
 <div className="flex items-center gap-1 shrink-0">
 {editPkId === pk.id ? (
 <Button variant="ghost" size="sm" onClick={() => updPkMutation.mutate()} disabled={!editPkName || updPkMutation.isPending} aria-label={t('common:actions.save')} className="h-7 gap-1.5 px-2 text-mini">
 {updPkMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
 {t('common:actions.save')}
 </Button>
 ) : (
 <Button variant="ghost" size="sm" onClick={() => { setEditPkId(pk.id); setEditPkName(pk.name || ''); }} className="h-7 px-2 text-mini text-muted-foreground hover:text-foreground">{t('passkeys.rename')}</Button>
 )}
 <Button
 variant="ghost"
 size="sm"
 onClick={() => delPkMutation.mutate(pk.id)}
 disabled={delPkMutation.isPending && delPkMutation.variables === pk.id}
 aria-label={t('common:actions.delete')}
 title={t('common:actions.delete')}
 className="h-7 gap-1.5 px-2 text-muted-foreground hover:bg-danger/5 hover:text-danger"
 >
 {delPkMutation.isPending && delPkMutation.variables === pk.id
 ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
 : <Trash2 className="h-3.5 w-3.5" />}
 </Button>
 </div>
 </div>
 ))
 )}
 </div>
 </div>
 </ServerTabCard>

 {/* SSO */}
 {availableProviders.length > 0 && (
 <ServerTabCard>
 <SectionHeader icon={Globe} title={t('linkedAccounts.title')} description={t('linkedAccounts.description')} />
 <div className="space-y-3">
 <div className="flex flex-wrap gap-2">
 {availableProviders.map((p) => (
 <Button key={p} variant="outline" size="sm" onClick={() => profileApi.linkSso(p).then(() => { queryClient.invalidateQueries({ queryKey: qk.profileSsoAccounts() }); queryClient.invalidateQueries({ queryKey: qk.profile() }); })} className="h-8 px-3 text-mini"><ExternalLink className="mr-1.5 h-3.5 w-3.5" />{t('linkedAccounts.link', { provider: p.toUpperCase() })}</Button>
 ))}
 </div>
 {ssoError ? (
 <TabErrorState onRetry={() => { void refetchSso(); }} />
 ) : (ssoAccounts ?? []).filter((a) => a.providerId !== 'credential').length === 0 ? (
 <TabEmptyState title={t('linkedAccounts.emptyTitle')} description={t('linkedAccounts.emptyDescription')} />
 ) : (
 (ssoAccounts ?? []).filter((a) => a.providerId !== 'credential').map((a) => (
 <div key={a.id} className="flex items-center justify-between border-b border-border/50 py-2 last:border-b-0">
 <span className="text-mini font-medium text-foreground">{a.providerId.toUpperCase()}</span>
 <Button
 variant="ghost"
 size="sm"
 onClick={() => profileApi.unlinkSso(a.providerId, a.id).then(() => queryClient.invalidateQueries({ queryKey: qk.profileSsoAccounts() }))}
 aria-label={t('linkedAccounts.unlinkProvider', { provider: a.providerId.toUpperCase() })}
 className="h-7 gap-1.5 px-2 text-mini text-danger hover:bg-danger/5 hover:text-danger"
 >
 <X className="h-3.5 w-3.5" />
 {t('linkedAccounts.unlink')}
 </Button>
 </div>
 ))
 )}
 </div>
 </ServerTabCard>
 )}
 <PluginSlot name="profile-connections" />
 </div>

 <div className="space-y-3">
 {/* Sessions */}
 <ServerTabCard>
 <div className="mb-3 flex items-center justify-between">
 <SectionHeader icon={Monitor} title={t('sessions.title')} description={t('sessions.description')} />
 <Badge variant="outline" className="min-w-0 text-micro">{sessions?.length ?? 0}</Badge>
 </div>
 <div className="space-y-2 max-h-72 overflow-y-auto">
 {sessionsLoading ? (
 <TabLoadingState rows={3} />
 ) : sessionsError ? (
 <TabErrorState onRetry={() => { void refetchSessions(); }} />
 ) : !sessions?.length ? (
 <TabEmptyState title={t('sessions.emptyTitle')} description={t('sessions.emptyDescription')} />
 ) : (
 sessions.map((s) => {
 const { browser, os, mobile } = parseUA(s.userAgent);
 return (
 <div key={s.id} className="flex items-center justify-between border-b border-border/50 py-2 last:border-b-0 hover:bg-surface-1/40">
 <div className="flex items-center gap-2.5 min-w-0">
 <Monitor className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
 <div className="min-w-0">
 <div className="flex items-center gap-1.5 text-mini font-medium text-foreground truncate">{t('sessions.device', { browser, os })}{mobile && <Badge variant="secondary" className="min-w-0 shrink-0 px-1 py-0 text-micro">{t('sessions.mobile')}</Badge>}</div>
 <div className="text-micro text-muted-foreground">{s.ipAddress || t('sessions.unknownIp')} · {fmtRelative(s.updatedAt)}</div>
 </div>
 </div>
 <button onClick={() => revokeSessionMutation.mutate(s.token)} aria-label={t('sessions.revoke')} className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-danger/5 hover:text-danger" title={t('sessions.revoke')}><LogOut className="h-3.5 w-3.5" /></button>
 </div>
 );
 })
 )}
 </div>
 {(sessions?.length ?? 0) > 1 && (
 <Button variant="outline" size="sm" onClick={() => revokeAllMutation.mutate()} disabled={revokeAllMutation.isPending} className="mt-2 h-8 w-full gap-1.5 px-3 text-mini">
 {revokeAllMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <><LogOut className="h-3.5 w-3.5" />{t('sessions.signOutAll')}</>}
 </Button>
 )}
 </ServerTabCard>

 {/* API Keys */}
 <ServerTabCard>
 <div className="mb-3 flex items-center justify-between">
 <SectionHeader icon={KeyRound} title={t('apiKeysCard.title')} description={t('apiKeysCard.description')} />
 {apiKeys && apiKeys.length > 0 ? <Badge variant="outline" className="min-w-0 text-micro">{apiKeys.length}</Badge> : null}
 </div>
 {apiKeysError ? (
 <TabErrorState onRetry={() => { void refetchApiKeys(); }} />
 ) : apiKeys && apiKeys.length > 0 ? (
 <div className="space-y-2">
 {apiKeys.slice(0, 5).map((k) => (
 <Link to="/admin/api-keys" key={k.id} className="flex items-center justify-between border-b border-border/50 py-2 last:border-b-0 hover:bg-surface-1/40">
 <div className="min-w-0">
 <div className="flex items-center gap-2 text-mini font-medium text-foreground">
 {k.name || t('unnamed')}{!k.enabled && <Badge variant="secondary" className="min-w-0 shrink-0 px-1 py-0 text-micro">{t('common:actions.disabled')}</Badge>}
 </div>
 <div className="text-micro text-muted-foreground">
 {k.allPermissions ? t('allPermissions') : t('apiKeysCard.permissionCount', { count: k.permissions.length })} · {t('apiKeysCard.requests', { count: k.requestCount })}
 </div>
 </div>
 <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
 </Link>
 ))}
 {apiKeys.length > 5 && (
 <Link to="/admin/api-keys" className="block py-1 text-center text-mini text-muted-foreground hover:text-foreground">{t('apiKeysCard.viewAll', { count: apiKeys.length })}</Link>
 )}
 </div>
 ) : (
 <TabEmptyState title={t('apiKeysCard.emptyTitle')} description={t('apiKeysCard.emptyDescription')} />
 )}
 <Button asChild variant="outline" size="sm" className="mt-2 h-8 w-full gap-1.5 px-3 text-mini"><Link to="/admin/api-keys"><KeyRound className="h-3.5 w-3.5" />{t('apiKeysCard.manage')}</Link></Button>
 </ServerTabCard>

 {/* Activity Log */}
 <ServerTabCard>
 <SectionHeader icon={History} title={t('activity.title')} description={t('activity.description')} />
 <div className="space-y-1.5 max-h-64 overflow-y-auto">
 {auditError ? (
 <TabErrorState onRetry={() => { void refetchAudit(); }} />
 ) : (!auditData?.logs || auditData.logs.length === 0) ? (
 <TabEmptyState title={t('activity.emptyTitle')} description={t('activity.emptyDescription')} />
 ) : (
 auditData.logs.map((entry) => {
 const ActionIcon = actionIcons[entry.action] || History;
 return (
 <div key={entry.id} className="flex items-start gap-2.5 border-b border-border/50 px-2 py-2 last:border-b-0 hover:bg-surface-1/40">
 <ActionIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
 <div className="min-w-0 flex-1">
 <div className="flex min-w-0 items-center gap-2">
 <span className="min-w-0 truncate text-mini font-medium text-foreground">{entry.action}</span>
 {entry.resourceId && <code className="truncate max-w-[100px] font-mono text-micro tabular-nums text-muted-foreground">{entry.resourceId}</code>}
 </div>
 <div className="text-micro text-muted-foreground">{fmtRelative(entry.timestamp)}</div>
 </div>
 </div>
 );
 })
 )}
 </div>
 </ServerTabCard>
 </div>
 </div>

 {/* Danger Zone */}
 <DangerZone />

 {/* 2FA dialog — staged enrollment, then the recovery codes. The account is
     NOT enrolled until the authenticator code is verified server-side; only
     then do we show the recovery codes and report success (GitHub #398).
     Regenerated codes open the same view (#429). */}
 <Dialog
 open={tfaModalOpen}
 onOpenChange={(next) => {
 if (next) return;
 // Cancel is disabled while the first code is verified; the close button,
 // Esc and the overlay must agree. Closing here dropped the staged
 // recovery codes, and a successful verification then enrolled the
 // account without ever showing them (#430).
 if (verifyTfaMutation.isPending) return;
 closeTfaModal();
 }}
 >
 <DialogContent size="md">
 <DialogHeader>
 <DialogTitle>
 {tfaRecoveryCodes
 ? (tfaRecoveryCodes.regenerated ? t('twoFactor.recoveryCodesTitle') : t('twoFactor.enrolledTitle'))
 : t('twoFactor.setupTitle')}
 </DialogTitle>
 <DialogDescription>
 {tfaRecoveryCodes
 ? (tfaRecoveryCodes.regenerated ? t('twoFactor.recoveryCodesDescription') : t('twoFactor.enrolledDescription'))
 : t('twoFactor.setupDescription')}
 </DialogDescription>
 </DialogHeader>
 <DialogBody>
 {!tfaRecoveryCodes && (<>
 {backendQrCode ? (
 <div className="mb-4 flex justify-center"><img src={backendQrCode} alt={t('twoFactor.qrAlt')} className="rounded-sm border border-border/50 bg-surface-0 p-3" /></div>
 ) : tfaSetup?.otpAuthUrl ? (
 <div className="mb-4 flex justify-center"><QRCodeSVG value={tfaSetup.otpAuthUrl} size={240} title={t('twoFactor.qrAlt')} className="rounded-sm border border-border/50 bg-surface-0 p-3" /></div>
 ) : null}
 {tfaSetup?.otpAuthUrl && <a href={tfaSetup.otpAuthUrl} target="_blank" rel="noopener noreferrer" className="mb-3 flex items-center gap-1 text-mini font-medium text-primary hover:text-primary/80"><ExternalLink className="h-3.5 w-3.5" /> {t('twoFactor.openInApp')}</a>}
 {tfaSetup?.secret && (
 <div className="mb-3 rounded-sm border border-border/50 px-3 py-2 text-center">
 <div className="type-overline">{t('twoFactor.manualKey')}</div>
 <code className="mt-1 block font-mono text-data font-semibold tabular-nums text-foreground select-all">{tfaSetup.secret}</code>
 <button onClick={() => { navigator.clipboard.writeText(tfaSetup?.secret ?? ''); notifySuccess(t('common:actions.copied')); }} className="mx-auto mt-2 flex h-7 items-center gap-1 rounded-sm px-2 text-micro text-muted-foreground hover:text-foreground"><Copy className="h-3.5 w-3.5" /> {t('common:actions.copy')}</button>
 </div>
 )}
 <div className="space-y-1.5">
 <Label htmlFor="tfa-setup-code">{t('twoFactor.codeLabel')}</Label>
 <Input
 id="tfa-setup-code"
 name="one-time-code"
 type="text"
 inputMode="numeric"
 autoComplete="one-time-code"
 value={tfaCode}
 onChange={(e) => { setTfaCode(e.target.value); if (tfaVerifyError) setTfaVerifyError(null); }}
 placeholder="123456"
 className="h-8 rounded-sm text-mini"
 />
 {tfaVerifyError && <p role="alert" className="text-mini font-medium text-danger">{tfaVerifyError}</p>}
 </div>
 </>)}
 {tfaRecoveryCodes && <RecoveryCodes codes={tfaRecoveryCodes.codes} />}
 </DialogBody>
 <DialogFooter className="min-w-0 flex-wrap">
 {tfaRecoveryCodes ? (
 <Button size="sm" className="h-8 px-3 text-mini" onClick={closeTfaModal}>{t('done')}</Button>
 ) : (<>
 <Button variant="outline" size="sm" className="h-8 px-3 text-mini" onClick={closeTfaModal} disabled={verifyTfaMutation.isPending}>{t('common:actions.cancel')}</Button>
 <Button size="sm" className="h-8 px-3 text-mini" onClick={() => verifyTfaMutation.mutate()} disabled={!tfaCode.trim() || verifyTfaMutation.isPending}>
 {verifyTfaMutation.isPending ? <><Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />{t('twoFactor.verifying')}</> : t('twoFactor.verifyEnable')}
 </Button>
 </>)}
 </DialogFooter>
 </DialogContent>
 </Dialog>
 </div>
 );
}
