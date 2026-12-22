import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { useQueryClient } from '@tanstack/react-query';
import { qk } from '../../lib/queryKeys';
import { useBackups } from '../../hooks/useBackups';
import { notifyError, notifyInfo } from '../../utils/notify';
import { getErrorMessage } from '../../utils/errors';
import { describeError } from '../../utils/errors';
import TabHeader from '../servers/tabs/TabHeader';
import SectionHeader from '../servers/tabs/SectionHeader';
import ServerTabCard from '../servers/tabs/ServerTabCard';
import TabLoadingState from '../servers/tabs/TabLoadingState';
import TabErrorState from '../servers/tabs/TabErrorState';
import TabEmptyState from '../servers/tabs/TabEmptyState';
import LastUpdated from '../shared/LastUpdated';
import BackupList from './BackupList';
import CreateBackupModal from './CreateBackupModal';
import { backupsApi } from '../../services/api/backups';
import { serversApi } from '../../services/api/servers';
import type { BackupStorageMode } from '../../types/server';
import { useServer } from '../../hooks/useServer';
import { useSeedOnIdentity } from '../../hooks/useSeedOnIdentity';
import { notifySuccess } from '../../utils/notify';
import { formatBytes, formatPercent } from '../../utils/formatters';
import {
  backupLocalDirReasonText,
  validateBackupLocalDir,
} from '../../lib/backupLocalDir';
import { useBackupDownloadStore } from '../../stores/backupDownloadStore';
import { useEffectiveAccess } from '../../hooks/useEffectiveAccess';
import { useAuthStore } from '../../stores/authStore';
import { Shield } from 'lucide-react';
import { reportSystemError } from '../../services/api/systemErrors';

const formatProgress = (
  progress: { loaded: number; total?: number } | undefined,
  t: TFunction,
) => {
 if (!progress) return undefined;
 if (progress.total) {
 const percent = (progress.loaded / progress.total) * 100;
 return t('backups.download.progress', {
 ns: 'server-tabs',
 percent: formatPercent(Math.min(100, percent)),
 loaded: formatBytes(progress.loaded),
 total: formatBytes(progress.total),
 });
 }
 return t('backups.download.downloading', { ns: 'server-tabs', loaded: formatBytes(progress.loaded) });
};

function BackupSection({
 serverId,
 serverStatus,
 isSuspended = false,
}: {
 serverId: string;
 serverStatus: string;
 isSuspended?: boolean;
}) {
  const [page, setPage] = useState(1);
  const { t } = useTranslation('server-tabs');
  const { data: server } = useServer(serverId);
  const [storageMode, setStorageMode] = useState<BackupStorageMode>('local');
  const [backupLocalDir, setBackupLocalDir] = useState('');
  // Value the input was seeded from; a refetch must not make an untouched
  // field look changed (and 403 or revert another admin's override).
  const backupLocalDirSeed = useRef('');
  const [retentionCount, setRetentionCount] = useState('');
  const [retentionDays, setRetentionDays] = useState('');
  const [s3Bucket, setS3Bucket] = useState('');
  const [s3Region, setS3Region] = useState('');
  const [s3Endpoint, setS3Endpoint] = useState('');
  const [s3AccessKeyId, setS3AccessKeyId] = useState('');
  const [s3SecretAccessKey, setS3SecretAccessKey] = useState('');
  const [s3PathStyle, setS3PathStyle] = useState(false);
  const [sftpHost, setSftpHost] = useState('');
  const [sftpPort, setSftpPort] = useState('22');
  const [sftpUsername, setSftpUsername] = useState('');
  const [sftpPassword, setSftpPassword] = useState('');
  const [sftpPrivateKey, setSftpPrivateKey] = useState('');
  const [sftpPrivateKeyPassphrase, setSftpPrivateKeyPassphrase] = useState('');
  const [sftpBasePath, setSftpBasePath] = useState('');
  const [sftpHostKeyFingerprint, setSftpHostKeyFingerprint] = useState('');
  // Seed once per server, not on every metrics-driven object churn (#320).
  useSeedOnIdentity(server?.id, () => {
    if (!server) return;
    setStorageMode(server.backupStorageMode ?? 'local');
    setBackupLocalDir(server.backupLocalDir ?? '');
    backupLocalDirSeed.current = server.backupLocalDir ?? '';
    setRetentionCount(
      server.backupRetentionCount !== undefined && server.backupRetentionCount !== null
        ? String(server.backupRetentionCount)
        : '',
    );
    setRetentionDays(
      server.backupRetentionDays !== undefined && server.backupRetentionDays !== null
        ? String(server.backupRetentionDays)
        : '',
    );
    setS3Bucket(server.backupS3Config?.bucket ?? '');
    setS3Region(server.backupS3Config?.region ?? '');
    setS3Endpoint(server.backupS3Config?.endpoint ?? '');
    setS3AccessKeyId(server.backupS3Config?.accessKeyId ?? '');
    setS3SecretAccessKey(server.backupS3Config?.secretAccessKey ?? '');
    setS3PathStyle(Boolean(server.backupS3Config?.pathStyle));
    setSftpHost(server.backupSftpConfig?.host ?? '');
    setSftpPort(server.backupSftpConfig?.port ? String(server.backupSftpConfig.port) : '22');
    setSftpUsername(server.backupSftpConfig?.username ?? '');
    setSftpPassword(server.backupSftpConfig?.password ?? '');
    setSftpPrivateKey(server.backupSftpConfig?.privateKey ?? '');
    setSftpPrivateKeyPassphrase(server.backupSftpConfig?.privateKeyPassphrase ?? '');
    setSftpBasePath(server.backupSftpConfig?.basePath ?? '');
    setSftpHostKeyFingerprint(server.backupSftpConfig?.hostKeyFingerprint ?? '');
  });
  const queryClient = useQueryClient();
  const progressByBackup = useBackupDownloadStore((s) => s.progressByBackup);
 const setProgress = useBackupDownloadStore((s) => s.setProgress);
 const clearProgress = useBackupDownloadStore((s) => s.clearProgress);
 const { data, isLoading, isError, refetch } = useBackups(serverId, {
  page,
  limit: 10,
  enabled: Boolean(server?.effectivePermissions?.includes('backup.read')),
 });
 const progressKeyPrefix = useMemo(() => `server:${serverId}:backup:`, [serverId]);
 const backupAllocationMb = server?.backupAllocationMb ?? 0;
 const backupBlocked = backupAllocationMb <= 0 && (storageMode === 'local' || storageMode === 'stream');
 const localDisabled = backupAllocationMb <= 0;
 const serverPerms = server?.effectivePermissions ?? [];
 const hasPerm = (perm: string) => serverPerms.includes(perm);

 // Backup ACL — evaluated only on this server. Ownership and panel-wide admin
 // flags are already reflected by the backend's effective permission set.
 const canCreate = hasPerm('backup.create');
 const canRestore = hasPerm('backup.restore');
 const canDelete = hasPerm('backup.delete');
 const canPin = hasPerm('backup.pin');
 const canRead = hasPerm('backup.read');
 // Settings / create use create; list actions split restore vs delete
 const canWrite = canCreate;

 // Changing the backup directory override is a narrower privilege than the
 // other backup settings: the backend allows it only for the server owner,
 // legacy admin write, or node.update + backup.create on the server's node.
 const userId = useAuthStore((s) => s.user?.id);
 const { check: hasAccess } = useEffectiveAccess();
 const isOwner = server?.ownerId != null && server.ownerId === userId;
 const canEditBackupDir =
   canWrite &&
   (isOwner ||
     hasAccess(['node.update', 'admin.write'], { target: { nodeId: server?.nodeId } }));

 // Literal keys, not a `t(`...${source}`)` template: the i18n extractor only
 // sees literal keys and prunes everything else from the catalogs.
 const effectiveLocationSourceLabel = (source: 'server' | 'node' | 'default'): string => {
  switch (source) {
    case 'server':
      return t('backups.settings.effectiveLocationSource.server');
    case 'node':
      return t('backups.settings.effectiveLocationSource.node');
    case 'default':
      return t('backups.settings.effectiveLocationSource.default');
  }
 };

  const downloadControllers = useRef(new Map<string, AbortController>());

  const handleDownload = async (backupId: string, name: string, compressed?: boolean) => {
    if (downloadControllers.current.has(backupId)) return;
    const controller = new AbortController();
    downloadControllers.current.set(backupId, controller);
    const progressKey = `${progressKeyPrefix}${backupId}`;
    try {
      setProgress(progressKey, { loaded: 0 });
      const blob = await backupsApi.downloadWithSignal(
        serverId,
        backupId,
        controller.signal,
        (progress) => {
          setProgress(progressKey, progress);
        },
      );
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${name}.${compressed === false ? 'tar' : 'tar.gz'}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      clearProgress(progressKey);
      notifyInfo(t('backups.download.started'));
    } catch (error: unknown) {
      clearProgress(progressKey);
      // A user abort is not a failure: no system error, no error toast.
      if (controller.signal.aborted) {
        notifyInfo(t('backups.download.cancelled'));
        return;
      }
      reportSystemError({
        level: 'error',
        component: 'BackupSection',
        message: describeError(error),
        stack: error instanceof Error ? error.stack : undefined,
        metadata: { context: 'download backup' },
      });
      notifyError(getErrorMessage(error, t('backups.download.failed')));
    } finally {
      downloadControllers.current.delete(backupId);
    }
  };

  const handleCancelDownload = (backupId: string) => {
    downloadControllers.current.get(backupId)?.abort();
  };

 const backups = data?.backups ?? [];
 const totalPages = data?.pagination?.totalPages ?? 1;

 return (
 <div className="space-y-4">
 <TabHeader
 icon={Shield}
 title={t('backups.title')}
 description={t('backups.description', {
 allocation: backupAllocationMb > 0 ? `${backupAllocationMb} MB` : t('common:actions.disabled'),
 })}
 actions={
 <div className="flex flex-wrap items-center justify-end gap-2">
 <LastUpdated queryKey={qk.backups(serverId)} />
 <CreateBackupModal serverId={serverId} disabled={isSuspended || backupBlocked || !canWrite} canPin={canPin} variant="split" />
 </div>
 }
 />
 {backupAllocationMb <= 0 ? (
 <div className="flex items-center gap-2 rounded-sm border border-warning/25 bg-warning/10 px-3 py-1.5 text-mini text-warning">
 {t('backups.allocationWarning')}
 </div>
 ) : null}

 <ServerTabCard>
 <SectionHeader title={t('backups.settings.title')} description={t('backups.settings.description')} />
 {/* One 12px rhythm for every block in this card: the retention grid, the
     per-mode config grid, and the save row all separate by the same gap the
     section header uses. Without it the mode grid and the save button sat
     flush against the block above them. */}
 <div className="space-y-3">
 <div className="grid grid-cols-1 gap-3 text-mini text-muted-foreground sm:grid-cols-3">
 <div>
 <label className="type-overline">
 {t('backups.settings.storageMode')}
 </label>
 <select
 className="mt-1 h-8 min-h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary"
 value={storageMode}
 onChange={(event) => setStorageMode(event.target.value as BackupStorageMode)}
 disabled={isSuspended || !canWrite}
 >
 {!localDisabled ? <option value="local">{t('backups.settings.mode.local')}</option> : null}
 <option value="s3">{t('backups.settings.mode.s3')}</option>
 <option value="sftp">{t('backups.settings.mode.sftp')}</option>
 {!localDisabled ? <option value="stream">{t('backups.settings.mode.stream')}</option> : null}
 </select>
 </div>
 <div>
 <label className="type-overline">
 {t('backups.settings.keepLastN')}
 </label>
 <input
 className="mt-1 h-8 min-h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary"
 type="number"
 min={0}
 max={1000}
 value={retentionCount}
 onChange={(event) => setRetentionCount(event.target.value)}
 disabled={isSuspended || !canWrite}
 />
 </div>
 <div>
 <label className="type-overline">
 {t('backups.settings.maxAgeDays')}
 </label>
 <input
 className="mt-1 h-8 min-h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary"
 type="number"
 min={0}
 max={3650}
 value={retentionDays}
 onChange={(event) => setRetentionDays(event.target.value)}
 disabled={isSuspended || !canWrite}
 />
 </div>
 </div>
 {storageMode === 'local' ? (
 <div className="space-y-2 text-mini text-muted-foreground">
 {server?.effectiveBackupLocation ? (
 <p className="flex flex-wrap items-baseline gap-x-2">
 <span className="type-overline">{t('backups.settings.effectiveLocation')}</span>
 <code className="break-all font-mono text-mini text-foreground">
 {server.effectiveBackupLocation.path}
 </code>
 <span className="text-micro">
 ({effectiveLocationSourceLabel(server.effectiveBackupLocation.source)})
 </span>
 </p>
 ) : null}
      {canEditBackupDir ? (
        <label className="block">
          <span className="type-overline">{t('backups.settings.backupDirOverride')}</span>
          <input
            className="mt-1 h-8 min-h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2 font-mono text-mini text-foreground outline-none transition-colors focus:border-primary"
            value={backupLocalDir}
            onChange={(event) => setBackupLocalDir(event.target.value)}
            placeholder="/mnt/backup/catalyst"
            disabled={isSuspended}
          />
          <span className="mt-1 block text-micro text-muted-foreground">
            {t('backups.settings.backupDirOverrideHint')}
          </span>
        </label>
      ) : null}
 </div>
 ) : null}
 {storageMode === 's3' ? (
 <div className="grid grid-cols-1 gap-3 text-mini text-muted-foreground sm:grid-cols-2">
 <label className="block">
 <span className="type-overline">
 {t('backups.settings.bucket')}
 </span>
 <input
 className="mt-1 h-8 min-h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary"
 value={s3Bucket}
 onChange={(event) => setS3Bucket(event.target.value)}
 placeholder="catalyst-backups"
 disabled={isSuspended || !canWrite}
 />
 </label>
 <label className="block">
 <span className="type-overline">
 {t('backups.settings.region')}
 </span>
 <input
 className="mt-1 h-8 min-h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary"
 value={s3Region}
 onChange={(event) => setS3Region(event.target.value)}
 placeholder="us-east-1"
 disabled={isSuspended || !canWrite}
 />
 </label>
 <label className="block sm:col-span-2">
 <span className="type-overline">
 {t('backups.settings.endpoint')}
 </span>
 <input
 className="mt-1 h-8 min-h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary"
 value={s3Endpoint}
 onChange={(event) => setS3Endpoint(event.target.value)}
 placeholder="https://s3.amazonaws.com"
 disabled={isSuspended || !canWrite}
 />
 </label>
 <label className="block">
 <span className="type-overline">
 {t('backups.settings.accessKeyId')}
 </span>
 <input
 className="mt-1 h-8 min-h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary"
 value={s3AccessKeyId}
 onChange={(event) => setS3AccessKeyId(event.target.value)}
 placeholder="AKIA..."
 disabled={isSuspended || !canWrite}
 />
 </label>
 <label className="block">
 <span className="type-overline">
 {t('backups.settings.secretAccessKey')}
 </span>
 <input
 type="password"
 autoComplete="off"
 className="mt-1 h-8 min-h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary"
 value={s3SecretAccessKey}
 onChange={(event) => setS3SecretAccessKey(event.target.value)}
 placeholder="••••••••"
 disabled={isSuspended || !canWrite}
 />
 </label>
 <label className="flex items-center gap-2 text-mini text-muted-foreground">
 <input
 type="checkbox"
 className="h-4 w-4 rounded-sm border-border/60 accent-[hsl(var(--signal))]"
 checked={s3PathStyle}
 onChange={(event) => setS3PathStyle(event.target.checked)}
 disabled={isSuspended || !canWrite}
 />
 {t('backups.settings.forcePathStyle')}
 </label>
 </div>
 ) : null}
 {storageMode === 'sftp' ? (
 <div className="grid grid-cols-1 gap-3 text-mini text-muted-foreground sm:grid-cols-2">
 <label className="block">
 <span className="type-overline">
 {t('backups.settings.host')}
 </span>
 <input
 className="mt-1 h-8 min-h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary"
 value={sftpHost}
 onChange={(event) => setSftpHost(event.target.value)}
 placeholder="sftp.example.com"
 disabled={isSuspended || !canWrite}
 />
 </label>
 <label className="block">
 <span className="type-overline">
 {t('backups.settings.port')}
 </span>
 <input
 className="mt-1 h-8 min-h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary"
 value={sftpPort}
 onChange={(event) => setSftpPort(event.target.value)}
 type="number"
 min={1}
 max={65535}
 disabled={isSuspended || !canWrite}
 />
 </label>
 <label className="block">
 <span className="type-overline">
 {t('backups.settings.username')}
 </span>
 <input
 className="mt-1 h-8 min-h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary"
 value={sftpUsername}
 onChange={(event) => setSftpUsername(event.target.value)}
 placeholder="backup-user"
 disabled={isSuspended || !canWrite}
 />
 </label>
 <label className="block sm:col-span-2">
 <span className="type-overline">
 {t('backups.settings.hostKeyFingerprint')}
 </span>
 <input
 className="mt-1 h-8 min-h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2 font-mono text-mini text-foreground outline-none transition-colors focus:border-primary"
 value={sftpHostKeyFingerprint}
 onChange={(event) => setSftpHostKeyFingerprint(event.target.value)}
 placeholder="SHA256:..."
 autoComplete="off"
 spellCheck={false}
 disabled={isSuspended || !canWrite}
 />
 <span className="mt-1 block text-micro text-muted-foreground">
 {t('backups.settings.hostKeyFingerprintHint')}
 </span>
 </label>
 <label className="block">
 <span className="type-overline">
 {t('backups.settings.password')}
 </span>
 <input
 type="password"
 autoComplete="off"
 className="mt-1 h-8 min-h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary"
 value={sftpPassword}
 onChange={(event) => setSftpPassword(event.target.value)}
 placeholder="••••••••"
 disabled={isSuspended || !canWrite}
 />
 </label>
 <label className="block sm:col-span-2">
 <span className="type-overline">
 {t('backups.settings.privateKey')}
 </span>
  {/* sphinx:ignore secret:private-key - UI placeholder, not a credential */}
  <textarea
  className="mt-1 min-h-[88px] w-full rounded-sm border border-border/60 bg-background/40 px-2 py-1.5 font-mono text-micro text-foreground outline-none transition-colors focus:border-primary"
  value={sftpPrivateKey}
  onChange={(event) => setSftpPrivateKey(event.target.value)}
  placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
  disabled={isSuspended || !canWrite}
  />
  </label>
  <label className="block sm:col-span-2">
  <span className="type-overline">
  {t('backups.settings.privateKeyPassphrase')}
 </span>
 <input
 type="password"
 autoComplete="off"
 className="mt-1 h-8 min-h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary"
 value={sftpPrivateKeyPassphrase}
 onChange={(event) => setSftpPrivateKeyPassphrase(event.target.value)}
 placeholder="••••••••"
 disabled={isSuspended || !canWrite}
 />
 </label>
 <label className="block sm:col-span-2">
 <span className="type-overline">
 {t('backups.settings.basePath')}
 </span>
 <input
 className="mt-1 h-8 min-h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary"
 value={sftpBasePath}
 onChange={(event) => setSftpBasePath(event.target.value)}
 placeholder="/backups"
 disabled={isSuspended || !canWrite}
 />
 </label>
 </div>
 ) : null}
 <div className="flex flex-wrap items-center gap-2 text-mini">
 <button
 type="button"
 className="inline-flex h-8 items-center rounded-sm bg-primary px-3 text-mini font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:bg-surface-3 disabled:text-muted-foreground disabled:hover:bg-surface-3"
 onClick={async () => {
 try {
 const parsedCount = retentionCount.trim() === '' ? undefined : Number(retentionCount);
 const parsedDays = retentionDays.trim() === '' ? undefined : Number(retentionDays);
 if (parsedCount !== undefined && (!Number.isFinite(parsedCount) || parsedCount < 0)) {
 reportSystemError({ level: 'error', component: 'BackupSection', message: 'Retention count must be 0 or more', metadata: { context: 'save settings' } });
 throw new Error(t('backups.settings.errors.retentionCount'));
 }
 if (parsedDays !== undefined && (!Number.isFinite(parsedDays) || parsedDays < 0)) {
 reportSystemError({ level: 'error', component: 'BackupSection', message: 'Retention days must be 0 or more', metadata: { context: 'save settings' } });
 throw new Error(t('backups.settings.errors.retentionDays'));
 }
 if (storageMode === 's3') {
 if (!s3Bucket.trim()) {
 reportSystemError({ level: 'error', component: 'BackupSection', message: 'S3 bucket is required', metadata: { context: 'save settings' } });
 throw new Error(t('backups.settings.errors.s3Bucket'));
 }
 if (!s3Region.trim()) {
 reportSystemError({ level: 'error', component: 'BackupSection', message: 'S3 region is required', metadata: { context: 'save settings' } });
 throw new Error(t('backups.settings.errors.s3Region'));
 }
 if (!s3AccessKeyId.trim()) {
 reportSystemError({ level: 'error', component: 'BackupSection', message: 'S3 access key ID is required', metadata: { context: 'save settings' } });
 throw new Error(t('backups.settings.errors.s3AccessKeyId'));
 }
 if (!s3SecretAccessKey.trim()) {
 reportSystemError({ level: 'error', component: 'BackupSection', message: 'S3 secret access key is required', metadata: { context: 'save settings' } });
 throw new Error(t('backups.settings.errors.s3SecretAccessKey'));
 }
 }
 const s3Config =
 storageMode === 's3'
 ? {
 bucket: s3Bucket.trim() || null,
 region: s3Region.trim() || null,
 endpoint: s3Endpoint.trim() || null,
 accessKeyId: s3AccessKeyId.trim() || null,
 secretAccessKey: s3SecretAccessKey || null,
 pathStyle: s3PathStyle,
 }
 : undefined;
 const sftpPortValue =
 sftpPort.trim() === '' ? undefined : Number(sftpPort);
 if (
 storageMode === 'sftp' &&
 sftpPortValue !== undefined &&
 (!Number.isFinite(sftpPortValue) || sftpPortValue <= 0 || sftpPortValue > 65535)
 ) {
 reportSystemError({ level: 'error', component: 'BackupSection', message: 'SFTP port must be between 1 and 65535', metadata: { context: 'save settings' } });
 throw new Error(t('backups.settings.errors.sftpPort'));
 }
 const sftpConfig =
 storageMode === 'sftp'
 ? {
 host: sftpHost.trim() || null,
 port: sftpPortValue ?? null,
 username: sftpUsername.trim() || null,
 password: sftpPassword || null,
 privateKey: sftpPrivateKey.trim() || null,
 privateKeyPassphrase: sftpPrivateKeyPassphrase || null,
 basePath: sftpBasePath.trim() || null,
 hostKeyFingerprint: sftpHostKeyFingerprint.trim() || null,
 }
 : undefined;
 if (storageMode === 'sftp') {
 if (!sftpHost.trim()) {
 reportSystemError({ level: 'error', component: 'BackupSection', message: 'SFTP host is required', metadata: { context: 'save settings' } });
 throw new Error(t('backups.settings.errors.sftpHost'));
 }
 if (!sftpUsername.trim()) {
 reportSystemError({ level: 'error', component: 'BackupSection', message: 'SFTP username is required', metadata: { context: 'save settings' } });
 throw new Error(t('backups.settings.errors.sftpUsername'));
 }
 if (!sftpPassword.trim() && !sftpPrivateKey.trim()) {
 reportSystemError({ level: 'error', component: 'BackupSection', message: 'SFTP password or private key is required', metadata: { context: 'save settings' } });
 throw new Error(t('backups.settings.errors.sftpCredentials'));
 }
 const fingerprint = sftpHostKeyFingerprint.trim();
 if (!fingerprint) {
 reportSystemError({ level: 'error', component: 'BackupSection', message: 'SFTP host key fingerprint is required', metadata: { context: 'save settings' } });
 throw new Error(t('backups.settings.errors.sftpHostKeyFingerprint'));
 }
 // OpenSSH prints SHA256:<base64> with the `=` padding omitted; accept the
 // padded form too. The backend performs the authoritative parse.
 if (!/^SHA256:[A-Za-z0-9+/]{43}=?$/.test(fingerprint)) {
 reportSystemError({ level: 'error', component: 'BackupSection', message: 'SFTP host key fingerprint must use SHA256:<base64> format', metadata: { context: 'save settings' } });
 throw new Error(t('backups.settings.errors.sftpHostKeyFingerprintFormat'));
 }
 }
      // Optional per-server backup directory override, sent only when it changed
      // and only in local mode. The server payload does not expose the node's
      // data dir, so the inside_server_data rule is skipped client-side and left
      // to the backend; every other rule is mirrored here before saving.
      let backupLocalDirPayload: string | null | undefined;
      if (
        storageMode === 'local' &&
        canEditBackupDir &&
        backupLocalDir !== backupLocalDirSeed.current
      ) {
        const check = validateBackupLocalDir(backupLocalDir, undefined);
        if (!check.ok) {
          reportSystemError({ level: 'error', component: 'BackupSection', message: 'Invalid backup directory', metadata: { context: 'save settings' } });
          throw new Error(backupLocalDirReasonText(t, check.reason));
        }
        backupLocalDirPayload = check.value === '' ? null : check.value;
      }
      await serversApi.updateBackupSettings(serverId, {
        storageMode,
        retentionCount: parsedCount,
        retentionDays: parsedDays,
        s3Config,
        sftpConfig,
        ...(backupLocalDirPayload !== undefined ? { backupLocalDir: backupLocalDirPayload } : {}),
      });
      // Reseed the input from the normalized value the backend stored.
      if (backupLocalDirPayload !== undefined) {
        setBackupLocalDir(backupLocalDirPayload ?? '');
        backupLocalDirSeed.current = backupLocalDirPayload ?? '';
      }
      notifySuccess(t('backups.settings.updateSuccess'));
 queryClient.invalidateQueries({ queryKey: qk.server(serverId) });
 } catch (error: unknown) {
 reportSystemError({
 level: 'error',
 component: 'BackupSection',
 message: describeError(error),
 stack: error instanceof Error ? error.stack : undefined,
 metadata: { context: 'update backup settings' },
 });
 notifyError(error, t('backups.settings.updateFailed'));
 }
 }}
 disabled={isSuspended || !canWrite}
 >
 {t('backups.settings.save')}
 </button>
 </div>
 </div>
 </ServerTabCard>

 {/* A refetch failure keeps the cached rows visible and surfaces a retry strip. */}
 {isError && data && (
 <TabErrorState message={t('backups.loadFailed')} onRetry={() => refetch()} />
 )}

 {isLoading ? (
 <TabLoadingState rows={5} />
 ) : isError && !data ? (
 <TabErrorState message={t('backups.loadFailed')} onRetry={() => refetch()} />
 ) : backups.length ? (
 <div className="space-y-3">
 <div className="flex flex-wrap items-center justify-between gap-2 text-micro text-muted-foreground">
 <span className="font-mono tabular-nums">{t('backups.pagination.count', { count: data?.pagination?.total ?? backups.length })}</span>
 <div className="flex items-center gap-1">
 <button
 className="inline-flex h-8 min-h-8 items-center rounded-sm border border-border/60 px-2 text-mini text-muted-foreground transition-colors hover:bg-surface-1/40 hover:text-foreground disabled:opacity-60"
 onClick={() => setPage((prev) => Math.max(1, prev - 1))}
 disabled={page === 1}
 >
 {t('backups.pagination.previous')}
 </button>
 <span className="px-1 font-mono tabular-nums">
 {t('backups.pagination.pageOf', { page, totalPages })}
 </span>
 <button
 className="inline-flex h-8 min-h-8 items-center rounded-sm border border-border/60 px-2 text-mini text-muted-foreground transition-colors hover:bg-surface-1/40 hover:text-foreground disabled:opacity-60"
 onClick={() => setPage((prev) => Math.min(totalPages, prev + 1))}
 disabled={page >= totalPages}
 >
 {t('common:actions.next')}
 </button>
 </div>
 </div>
 <BackupList
 serverId={serverId}
 backups={backups.map((backup) => ({
 ...backup,
 download: isSuspended || !canRead ? undefined : () => handleDownload(backup.id, backup.name, backup.compressed),
 downloadProgress: formatProgress(progressByBackup[`${progressKeyPrefix}${backup.id}`], t),
 }))}
 serverStatus={serverStatus}
 isSuspended={isSuspended}
 canWrite={canWrite}
 canRestore={canRestore}
 canDelete={canDelete}
 canPin={canPin}
 onCancelDownload={handleCancelDownload}
 />
 </div>
 ) : (
 <TabEmptyState
 title={t('backups.emptyTitle')}
 description={t('backups.emptyDescription')}
 action={<CreateBackupModal serverId={serverId} disabled={isSuspended || backupBlocked || !canWrite} canPin={canPin} />}
 />
 )}
 </div>
 );
}

export default BackupSection;
