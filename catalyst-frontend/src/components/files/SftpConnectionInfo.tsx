import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Copy, Check, Eye, EyeOff, RefreshCw, AlertTriangle, Info, Trash2, Shield, Users } from 'lucide-react';
import { useQuery, useMutation } from '@tanstack/react-query';
import { qk } from '@/lib/queryKeys';
import { queryClient } from '@/lib/queryClient';
import { serversApi } from '../../services/api/servers';
import { notifySuccess, notifyError } from '../../utils/notify';
import i18n from '@/i18n';

interface SftpConnectionInfoProps {
 serverId: string;
 isOwner: boolean;
}

/**
 * One fixed grid template shared by the session table header and its rows —
 * `auto` tracks would let the two drift apart.
 */
const SESSION_GRID = 'grid grid-cols-[minmax(0,1fr)_7rem_6rem_4rem] gap-x-2';

/** Time until we consider the token "expiring soon" and show a warning (1 minute) */
const EXPIRY_WARNING_MS = 60 * 1000;

function formatExpiry(expiresAt: number): string {
 const remaining = expiresAt - Date.now();
 if (remaining <= 0) return i18n.t('files.sftp.expired', { ns: 'server-tabs' });

 const totalSeconds = Math.floor(remaining / 1000);
 if (totalSeconds < 60) {
 return i18n.t('files.sftp.remainingSeconds', { ns: 'server-tabs', seconds: totalSeconds });
 }

 const minutes = Math.floor(totalSeconds / 60);
 const seconds = totalSeconds % 60;
 if (minutes < 60) {
 return i18n.t('files.sftp.remainingMinutes', {
 ns: 'server-tabs',
 minutes,
 seconds,
 });
 }

 const hours = Math.floor(minutes / 60);
 const mins = minutes % 60;
 if (hours < 24) {
 return i18n.t('files.sftp.remainingHours', { ns: 'server-tabs', hours, minutes: mins });
 }

 const days = Math.floor(hours / 24);
 const hrs = hours % 24;
 if (days < 365) {
 return i18n.t('files.sftp.remainingDays', { ns: 'server-tabs', days, hours: hrs });
 }

 const years = Math.floor(days / 365);
 const remDays = days % 365;
 return i18n.t('files.sftp.remainingYears', { ns: 'server-tabs', years, days: remDays });
}

function formatTimeAgo(timestamp: number): string {
 const diff = Date.now() - timestamp;
 if (diff < 60 * 1000) return i18n.t('files.sftp.justNow', { ns: 'server-tabs' });
 if (diff < 60 * 60 * 1000) {
 return i18n.t('files.sftp.minutesAgo', {
 ns: 'server-tabs',
 minutes: Math.floor(diff / 60000),
 });
 }
 if (diff < 24 * 60 * 60 * 1000) {
 return i18n.t('files.sftp.hoursAgo', {
 ns: 'server-tabs',
 hours: Math.floor(diff / 3600000),
 });
 }
 return i18n.t('files.sftp.daysAgo', {
 ns: 'server-tabs',
 days: Math.floor(diff / 86400000),
 });
}

export default function SftpConnectionInfo({ serverId, isOwner }: SftpConnectionInfoProps) {
 const { t } = useTranslation('server-tabs');
 const [showPassword, setShowPassword] = useState(false);
 const [copiedField, setCopiedField] = useState<string | null>(null);
 const [selectedTtl, setSelectedTtl] = useState<number | undefined>(undefined);
 const [now, setNow] = useState(() => Date.now());
 const [tokenMode, setTokenMode] = useState<'temporary' | 'permanent'>('temporary');
 const [permanentValue, setPermanentValue] = useState<string | null>(null);
 const [prevServerPermanentToken, setPrevServerPermanentToken] = useState<string | null | undefined>(undefined);
 const [modeInitialized, setModeInitialized] = useState(false);

 const { data: sftpInfo, isLoading } = useQuery({
 queryKey: qk.sftpConnectionInfo(serverId, selectedTtl),
 queryFn: () => serversApi.getSftpConnectionInfo(serverId, selectedTtl),
 staleTime: 30_000,
 });

 const { data: tokens = [], isLoading: tokensLoading } = useQuery({
 queryKey: qk.sftpTokens(serverId),
 queryFn: () => serversApi.listSftpTokens(serverId),
 staleTime: 30_000,
 });

 const rotateMutation = useMutation({
 mutationFn: (ttlMs?: number) => serversApi.rotateSftpToken(serverId, ttlMs),
 onSuccess: () => {
 notifySuccess(t('files.sftp.rotated'));
 setShowPassword(false);
 },
 onSettled: () => {
 queryClient.invalidateQueries({ queryKey: qk.sftpConnectionInfo(serverId) });
 queryClient.invalidateQueries({ queryKey: qk.sftpTokens(serverId) });
 },
 onError: (error: unknown) => {
 notifyError(error);
 },
 });

 const revokeMutation = useMutation({
 mutationFn: (targetUserId: string) => serversApi.revokeSftpToken(serverId, targetUserId),
 onSuccess: (_data, targetUserId) => {
 notifySuccess(t('files.sftp.sessionRevoked'));
 if (tokens.some(t => t.userId === targetUserId && t.isSelf)) {
 setShowPassword(false);
 }
 setPermanentValue(null);
 },
 onSettled: () => {
 queryClient.invalidateQueries({ queryKey: qk.sftpTokens(serverId) });
 queryClient.invalidateQueries({ queryKey: qk.sftpConnectionInfo(serverId) });
 },
 onError: (error: unknown) => {
 notifyError(error);
 },
 });

 const permanentMutation = useMutation({
 mutationFn: () => serversApi.createPermanentSftpToken(serverId),
 onSuccess: (data) => {
 setPermanentValue(data?.token ?? null);
 setShowPassword(false);
 notifySuccess(t('files.sftp.permanentCreated'));
 },
 onSettled: () => {
 queryClient.invalidateQueries({ queryKey: qk.sftpTokens(serverId) });
 queryClient.invalidateQueries({ queryKey: qk.sftpConnectionInfo(serverId) });
 },
 onError: (error: unknown) => {
 notifyError(error);
 },
 });

 const revokeAllMutation = useMutation({
 mutationFn: () => serversApi.revokeAllSftpTokens(serverId),
 onSuccess: (data) => {
 const count = data?.revoked ?? 0;
 notifySuccess(t('files.sftp.revokedCount', { count }));
 setShowPassword(false);
 setPermanentValue(null);
 },
 onSettled: () => {
 queryClient.invalidateQueries({ queryKey: qk.sftpTokens(serverId) });
 queryClient.invalidateQueries({ queryKey: qk.sftpConnectionInfo(serverId) });
 },
 onError: (error: unknown) => {
 notifyError(error);
 },
 });

 // Tick every second for live countdown
 useEffect(() => {
 const interval = setInterval(() => setNow(Date.now()), 1000);
 return () => clearInterval(interval);
 }, []);

 // One-shot refetch shortly after the displayed token expires so the panel
 // flips to the expired state (and offers rotation) without interval polling.
 // Cleared on expiry change or unmount; no refetch when already expired.
 useEffect(() => {
 const expiresAt = sftpInfo?.expiresAt;
 if (!expiresAt || expiresAt <= Date.now()) return;
 const timer = setTimeout(
 () => {
 void queryClient.invalidateQueries({ queryKey: qk.sftpConnectionInfo(serverId) });
 void queryClient.invalidateQueries({ queryKey: qk.sftpTokens(serverId) });
 },
 Math.max(0, expiresAt - Date.now()) + 1_000,
 );
 return () => clearTimeout(timer);
 }, [sftpInfo?.expiresAt, serverId]);

 // Sync selected TTL from server response
 useEffect(() => {
 if (sftpInfo?.ttlMs && !selectedTtl) {
 setSelectedTtl(sftpInfo.ttlMs);
 }
 }, [sftpInfo?.ttlMs, selectedTtl]);

 const isExpired = sftpInfo?.expiresAt ? sftpInfo.expiresAt <= now : false;
 const isExpiringSoon = sftpInfo?.expiresAt
 ? sftpInfo.expiresAt - now > 0 && sftpInfo.expiresAt - now <= EXPIRY_WARNING_MS
 : false;
 const ttlOptions = sftpInfo?.ttlOptions ?? [];
 const password = sftpInfo?.sftpPassword || '';

 // Default to the permanent token once one exists; otherwise keep the
 // short-lived flow. Runs once so the user's explicit choice is not overridden
 // by the 15s refetch.
 if (sftpInfo && !modeInitialized) {
 setModeInitialized(true);
 if (sftpInfo.permanentToken) setTokenMode('permanent');
 }
 // An admin can turn the setting off while the tab is open: fall back to the
 // temporary flow instead of leaving an unusable permanent panel.
 if (sftpInfo && !sftpInfo.permanentTokensEnabled && tokenMode === 'permanent') {
 setTokenMode('temporary');
 }
 const permanentInfo = sftpInfo?.permanentToken ?? null;
 // When the server's stored token changes (another tab rotated it, or a
 // refetch landed after our own creation), drop the local copy so the display
 // follows the source of truth instead of a stale value.
 const serverPermanentToken = permanentInfo?.token ?? null;
 if (serverPermanentToken !== prevServerPermanentToken) {
 setPrevServerPermanentToken(serverPermanentToken);
 if (permanentValue !== null) setPermanentValue(null);
 }
 const permanentToken = permanentValue ?? permanentInfo?.token ?? '';
 const permanentRevokeTargetId = permanentInfo?.userId ?? tokens.find((token) => token.isSelf)?.userId;
 const activePassword = tokenMode === 'permanent' ? permanentToken : password;
 const activeExpired = tokenMode === 'temporary' && isExpired;
 const permanentValueHidden = tokenMode === 'permanent' && Boolean(permanentInfo) && !permanentToken;

 const copyToClipboard = (value: string, field: string, label: string) => {
 navigator.clipboard.writeText(value).then(() => {
 setCopiedField(field);
 notifySuccess(t('files.sftp.copied', { field: label }));
 setTimeout(() => setCopiedField(null), 2000);
 });
 };

 if (isLoading) {
 return (
 <div className="deck-panel px-3 py-2 text-mini text-muted-foreground">{t('files.sftp.loading')}</div>
 );
 }

 if (!sftpInfo) {
 return (
 <div className="deck-panel px-3 py-2 text-mini text-muted-foreground">
 {t('files.sftp.loadFailed')}
 </div>
 );
 }

 if (!sftpInfo.enabled) {
 return (
 <div className="space-y-3">
 <div className="flex items-center gap-2 rounded-sm border border-warning/30 bg-warning/10 px-3 py-1.5 text-mini text-warning">
 <AlertTriangle className="h-4 w-4 flex-shrink-0" />
 {t('files.sftp.disabled')}
 </div>
 </div>
 );
 }

 const fields = [
 { label: t('files.sftp.host'), value: sftpInfo.host, key: 'Host' },
 { label: t('files.sftp.port'), value: String(sftpInfo.port), key: 'Port' },
 {
 label: t('files.sftp.username'),
 value: (sftpInfo.username && String(sftpInfo.username).trim()) || serverId,
 key: 'Username',
 },
 ];

 return (
 <div className="space-y-5">
 <p className="text-mini text-muted-foreground">
 {t('files.sftp.description')}
 </p>

 {/* Token type — only when the administrator enabled permanent tokens */}
 {sftpInfo.permanentTokensEnabled && (
 <div className="flex flex-wrap items-center gap-2">
 <span className="type-overline">{t('files.sftp.tokenType')}</span>
 <div className="inline-flex rounded-sm border border-border/60 bg-background/40 p-0.5">
 <button
 type="button"
 onClick={() => setTokenMode('temporary')}
 className={`h-6 rounded-sm px-2.5 text-micro font-medium transition-colors ${
 tokenMode === 'temporary'
 ? 'bg-primary text-primary-foreground'
 : 'text-muted-foreground hover:text-foreground'
 }`}
 >
 {t('files.sftp.tokenTypeTemporary')}
 </button>
 <button
 type="button"
 onClick={() => setTokenMode('permanent')}
 className={`h-6 rounded-sm px-2.5 text-micro font-medium transition-colors ${
 tokenMode === 'permanent'
 ? 'bg-primary text-primary-foreground'
 : 'text-muted-foreground hover:text-foreground'
 }`}
 >
 {t('files.sftp.tokenTypePermanent')}
 </button>
 </div>
 </div>
 )}

 {/* Expiry status banner */}
 {tokenMode === 'temporary' && (isExpired ? (
 <div className="flex items-center gap-2 rounded-sm border border-danger/30 bg-danger/10 px-3 py-1.5 text-mini text-danger">
 <AlertTriangle className="h-4 w-4 flex-shrink-0" />
 <span className="font-medium">{t('files.sftp.expiredBanner')}</span>
 <button
 type="button"
 onClick={() => rotateMutation.mutate(selectedTtl)}
 disabled={rotateMutation.isPending}
 className="ml-auto inline-flex h-7 items-center gap-1.5 rounded-sm border border-danger/30 px-2 text-mini font-medium text-danger transition-colors hover:bg-danger/10 disabled:opacity-50"
 >
 <RefreshCw className={`h-3 w-3 ${rotateMutation.isPending ? 'animate-spin' : ''}`} />
 {t('files.sftp.rotateNow')}
 </button>
 </div>
 ) : isExpiringSoon ? (
 <div className="flex items-center gap-2 rounded-sm border border-warning/30 bg-warning/10 px-3 py-1.5 text-mini text-warning">
 <AlertTriangle className="h-4 w-4 flex-shrink-0" />
 <span className="font-medium">{t('files.sftp.expiresSoon', { time: formatExpiry(sftpInfo.expiresAt) })}</span>
 <button
 type="button"
 onClick={() => rotateMutation.mutate(selectedTtl)}
 disabled={rotateMutation.isPending}
 className="ml-auto inline-flex h-7 items-center gap-1.5 rounded-sm border border-warning/30 px-2 text-mini font-medium text-warning transition-colors hover:bg-warning/10 disabled:opacity-50"
 >
 <RefreshCw className={`h-3 w-3 ${rotateMutation.isPending ? 'animate-spin' : ''}`} />
 {t('files.sftp.rotate')}
 </button>
 </div>
 ) : sftpInfo.expiresAt ? (
 <div className="flex items-center gap-2 rounded-sm border border-success/25 bg-success/10 px-3 py-1.5 text-mini text-success">
 <div className="h-1.5 w-1.5 flex-shrink-0 rounded-sm bg-success" />
 {t('files.sftp.activeWithTime', { time: formatExpiry(sftpInfo.expiresAt) })}
 </div>
 ) : null)}

 {/* Permanent token controls (admin-enabled) */}
 {tokenMode === 'permanent' && (
 <div className="space-y-3">
 {permanentInfo ? (
 <div className="flex flex-wrap items-center gap-2 rounded-sm border border-success/25 bg-success/10 px-3 py-1.5 text-mini text-success">
 <Shield className="h-4 w-4 flex-shrink-0" />
 <span className="font-medium">
 {t('files.sftp.permanentActive', { time: formatTimeAgo(permanentInfo.createdAt) })}
 </span>
 {permanentInfo.lastUsedAt ? (
 <span className="text-success/80">
 {t('files.sftp.permanentLastUsed', { time: formatTimeAgo(permanentInfo.lastUsedAt) })}
 </span>
 ) : null}
 </div>
 ) : (
 <div className="flex items-center gap-2 rounded-sm border border-info/30 bg-info/10 px-3 py-1.5 text-mini text-info">
 <Info className="h-4 w-4 flex-shrink-0" />
 <span className="font-medium">{t('files.sftp.permanentNone')}</span>
 </div>
 )}

 {permanentValueHidden && (
 <div className="flex items-center gap-2 rounded-sm border border-warning/30 bg-warning/10 px-3 py-1.5 text-mini text-warning">
 <AlertTriangle className="h-4 w-4 flex-shrink-0" />
 <span>{t('files.sftp.permanentUnavailable')}</span>
 </div>
 )}

 <div className="flex flex-wrap items-center gap-2">
 <button
 type="button"
 onClick={() => permanentMutation.mutate()}
 disabled={permanentMutation.isPending}
 className="inline-flex h-8 items-center gap-1.5 rounded-sm bg-primary px-3 text-mini font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
 >
 <Shield className={`h-3.5 w-3.5 ${permanentMutation.isPending ? 'animate-pulse' : ''}`} />
 {permanentInfo ? t('files.sftp.permanentRotate') : t('files.sftp.permanentCreate')}
 </button>
 {permanentInfo && permanentRevokeTargetId ? (
 <button
 type="button"
 onClick={() => revokeMutation.mutate(permanentRevokeTargetId)}
 disabled={revokeMutation.isPending}
 className="inline-flex h-8 items-center gap-1.5 rounded-sm border border-danger/30 px-3 text-mini font-medium text-danger transition-colors hover:bg-danger/10 disabled:opacity-50"
 >
 <Trash2 className="h-3.5 w-3.5" />
 {t('files.sftp.permanentRevoke')}
 </button>
 ) : null}
 </div>
 <p className="text-micro leading-relaxed text-muted-foreground">
 {t('files.sftp.permanentHelp')}
 </p>
 </div>
 )}

 {/* TTL selector + Rotate */}
 {tokenMode === 'temporary' && (
 <div className="flex flex-wrap items-end gap-3">
 <label className="block text-mini text-muted-foreground">
 <span className="flex items-center gap-1">
 {t('files.sftp.tokenLifetime')}
 <span className="group relative">
 <Info className="h-3.5 w-3.5 cursor-help text-muted-foreground" />
 <span className="pointer-events-none absolute bottom-full left-1/2 z-50 mb-1.5 w-56 -translate-x-1/2 rounded-sm border border-border/60 bg-surface-1 px-2 py-1.5 text-micro leading-relaxed text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100">
 {t('files.sftp.tokenLifetimeHelp')}
 </span>
 </span>
 </span>
 <select
 value={selectedTtl ?? ''}
 onChange={(e) => setSelectedTtl(Number(e.target.value) || undefined)}
 className="mt-1 h-7 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors hover:border-primary/50 focus:border-primary"
 >
 {ttlOptions.map((opt) => (
 <option key={opt.value} value={opt.value}>
 {opt.label}
 </option>
 ))}
 </select>
 </label>
 <button
 type="button"
 onClick={() => rotateMutation.mutate(selectedTtl)}
 disabled={rotateMutation.isPending}
 className="inline-flex h-8 items-center gap-1.5 rounded-sm bg-primary px-3 text-mini font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
 >
 <RefreshCw className={`h-3.5 w-3.5 ${rotateMutation.isPending ? 'animate-spin' : ''}`} />
 {isExpired ? t('files.sftp.generateNew') : t('files.sftp.rotatePassword')}
 </button>
 </div>
 )}

 {/* Connection fields */}
 <div className="deck-panel divide-y divide-border/40">
 {fields.map(({ label, value, key }) => (
 <div
 key={key}
 className="flex items-center gap-3 px-3 py-1.5"
 >
 <span className="type-overline w-24 shrink-0">
 {label}
 </span>
 <span className="min-w-0 flex-1 truncate font-mono text-data tabular-nums text-foreground" title={value}>
 {value}
 </span>
 <button
 type="button"
 onClick={() => copyToClipboard(value, key, label)}
 className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-1/40 hover:text-foreground"
 title={t('files.sftp.copyLabel', { label })}
 >
 {copiedField === key ? (
 <Check className="h-3.5 w-3.5 text-success" />
 ) : (
 <Copy className="h-3.5 w-3.5" />
 )}
 </button>
 </div>
 ))}

 {/* Password field */}
 <div className="flex items-center gap-3 px-3 py-1.5">
 <span className="type-overline w-24 shrink-0">
 {t('files.sftp.password')}
 </span>
 <span className="min-w-0 flex-1 truncate font-mono text-data tabular-nums text-foreground">
 {activePassword && !activeExpired
 ? (showPassword ? activePassword : '••••••••••••••••')
 : activeExpired
 ? t('files.sftp.expiredRotate')
 : tokenMode === 'permanent'
 ? (permanentInfo ? t('files.sftp.permanentHidden') : t('files.sftp.permanentNoToken'))
 : t('files.sftp.noToken')}
 </span>
 <div className="flex flex-shrink-0 items-center gap-1">
 {activePassword && !activeExpired && (
 <>
 <button
 type="button"
 onClick={() => setShowPassword(!showPassword)}
 className="flex h-7 w-7 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-1/40 hover:text-foreground"
 title={showPassword ? t('files.sftp.hidePassword') : t('files.sftp.showPassword')}
 >
 {showPassword ? (
 <EyeOff className="h-3.5 w-3.5" />
 ) : (
 <Eye className="h-3.5 w-3.5" />
 )}
 </button>
 <button
 type="button"
 onClick={() => copyToClipboard(activePassword, 'Password', t('files.sftp.password'))}
 className="flex h-7 w-7 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-1/40 hover:text-foreground"
 title={t('files.sftp.copyPassword')}
 >
 {copiedField === 'Password' ? (
 <Check className="h-3.5 w-3.5 text-success" />
 ) : (
 <Copy className="h-3.5 w-3.5" />
 )}
 </button>
 </>
 )}
 </div>
 </div>
 </div>

 {/* Quick connect URI */}
 {activePassword && !activeExpired && (
 <div className="deck-panel flex items-center gap-3 px-3 py-1.5">
 <span className="type-overline w-24 shrink-0">
 {t('files.sftp.quickConnectUri')}
 </span>
 <div className="flex min-w-0 flex-1 items-center gap-2">
 <code
 className="min-w-0 flex-1 truncate font-mono text-data tabular-nums text-foreground"
 title={`sftp://${serverId}@${sftpInfo.host}:${sftpInfo.port}`}
 >
 sftp://{serverId}@{sftpInfo.host}:{sftpInfo.port}
 </code>
 <button
 type="button"
 onClick={() =>
 copyToClipboard(
 `sftp://${serverId}@${sftpInfo.host}:${sftpInfo.port}`,
 'URI',
 t('files.sftp.uri'),
 )
 }
 className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-1/40 hover:text-foreground"
 title={t('files.sftp.copyUri')}
 >
 {copiedField === 'URI' ? (
 <Check className="h-3.5 w-3.5 text-success" />
 ) : (
 <Copy className="h-3.5 w-3.5" />
 )}
 </button>
 </div>
 </div>
 )}

 {/* Active SFTP connections (owner can see all, non-owners see only their own) */}
 {isOwner ? (
 <div className="space-y-3 pt-2">
 <div className="flex flex-wrap items-center justify-between gap-3">
 <div className="flex items-center gap-2">
 <h3 className="font-display text-data font-semibold text-foreground">
 {t('files.sftp.activeSessions')}
 </h3>
 <span className="font-mono text-micro tabular-nums text-muted-foreground">
 {tokens.length}
 </span>
 </div>
 {tokens.length > 0 && (
 <button
 type="button"
 onClick={() => revokeAllMutation.mutate()}
 disabled={revokeAllMutation.isPending}
 className="inline-flex h-7 items-center gap-1.5 rounded-sm border border-danger/30 px-2 text-mini font-medium text-danger transition-colors hover:bg-danger/10 disabled:opacity-50"
 >
 <Trash2 className={`h-3 w-3 ${revokeAllMutation.isPending ? 'animate-pulse' : ''}`} />
 {t('files.sftp.revokeAll')}
 </button>
 )}
 </div>

 {tokensLoading ? (
 <div className="text-micro text-muted-foreground">{t('files.sftp.loadingSessions')}</div>
 ) : tokens.length === 0 ? (
 <div className="deck-panel px-3 py-6 text-center text-micro text-muted-foreground">
 {t('files.sftp.noSessions')}
 </div>
 ) : (
 <div className="deck-panel overflow-hidden">
 {/* Table header — same fixed template as the rows */}
 <div className={`${SESSION_GRID} items-center border-b border-border/50 bg-surface-1 px-3 py-1.5 type-overline text-muted-foreground/70`}>
 <span>{t('files.sftp.user')}</span>
 <span className="text-right">{t('files.sftp.expires')}</span>
 <span className="text-right">{t('files.sftp.created')}</span>
 <span className="text-right">{t('files.sftp.actions')}</span>
 </div>
 {tokens.map((token, index) => {
 const expired = token.expiresAt != null && token.expiresAt <= now;
 return (
 <div
 key={`${token.userId}:${token.permanent ? 'permanent' : 'temporary'}`}
 className={`${SESSION_GRID} items-center px-3 py-1.5 transition-colors hover:bg-surface-1/40 ${
 index > 0 ? 'border-t border-border/40' : ''
 } ${expired ? 'opacity-50' : ''}`}
 >
 {/* User */}
 <div className="min-w-0">
 <div className="flex items-center gap-1.5">
 <span className="truncate font-medium text-foreground">
 {token.username || token.email}
 </span>
 {token.isSelf && (
 <span className="rounded-sm bg-surface-2 px-1.5 py-0.5 text-micro font-medium text-muted-foreground">
 {t('files.sftp.you')}
 </span>
 )}
 {token.permanent && (
 <span className="rounded-sm bg-primary/15 px-1.5 py-0.5 text-micro font-medium text-primary">
 {t('files.sftp.permanentBadge')}
 </span>
 )}
 </div>
 <span className="truncate font-mono text-micro text-muted-foreground">{token.email}</span>
 </div>

 {/* Expires */}
 <span
 className={`text-right font-mono text-micro tabular-nums ${expired ? 'text-danger' : 'text-muted-foreground'}`}
 title={token.permanent && token.lastUsedAt ? t('files.sftp.permanentLastUsed', { time: formatTimeAgo(token.lastUsedAt) }) : undefined}
 >
 {token.permanent || token.expiresAt == null
 ? t('files.sftp.never')
 : expired
 ? t('files.sftp.expired')
 : formatExpiry(token.expiresAt)}
 </span>

 {/* Created */}
 <span className="text-right font-mono text-micro tabular-nums text-muted-foreground">
 {formatTimeAgo(token.createdAt)}
 </span>

 {/* Actions */}
 <div className="flex justify-end gap-1">
 <button
 type="button"
 onClick={() => revokeMutation.mutate(token.userId)}
 disabled={revokeMutation.isPending}
 className="flex h-7 w-7 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-danger/10 hover:text-danger disabled:opacity-50"
 title={token.isSelf ? t('files.sftp.revokeOwn') : t('files.sftp.revokeFor', { email: token.email })}
 >
 <Trash2 className="h-3.5 w-3.5" />
 </button>
 </div>
 </div>
 );
 })}
 </div>
 )}

 <p className="text-micro text-muted-foreground">
 <Shield className="mr-1 inline h-3 w-3" />
 {t('files.sftp.footerNote')}
 </p>
 </div>
 ) : tokens.length > 0 ? (
 /* Non-owner: show only their own session in a compact row */
 <div className="space-y-3 pt-2">
 <div className="flex items-center gap-2 text-mini text-muted-foreground">
 <Users className="h-3.5 w-3.5" />
 <span>
 {t('files.sftp.activeSessionCount', { count: tokens.length })}
 </span>
 </div>
 </div>
 ) : null}
 </div>
 );
}
