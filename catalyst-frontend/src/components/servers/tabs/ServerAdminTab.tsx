import { useState, useCallback, useRef, useMemo, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router';
import { useQueryClient, useMutation, useQuery } from '@tanstack/react-query';
import { qk } from '../../../lib/queryKeys';
import {
 buildEnvironmentPayload,
 isPanelManagedEnvKey,
 panelManagedEnvironment,
 type EnvRow,
} from '../../../lib/panelEnvironment';
import {
  AlertTriangle,
  Archive as ArchiveIcon,
  BarChart3,
  Container,
  Network,
  RotateCcw,
  Server,
  Shield,
  Skull,
  Star,
  UserRoundCog,
  Zap,
  ChevronDown,
} from 'lucide-react';

import { serversApi } from '../../../services/api/servers';
import Combobox from '@/components/ui/combobox';
import { notifySuccess, notifyError } from '../../../utils/notify';
import { reportSystemError } from '../../../services/api/systemErrors';
import { describeError } from '../../../utils/errors';
import UpdateServerModal from '../UpdateServerModal';
import TransferServerModal from '../TransferServerModal';
import DeleteServerDialog from '../DeleteServerDialog';
import ConfirmDialog from '../../shared/ConfirmDialog';
import { Checkbox } from '@/components/ui/checkbox';
import ServerTabCard from './ServerTabCard';
import TabHeader from './TabHeader';
import TabEmptyState from './TabEmptyState';
import SectionHeader from './SectionHeader';
import DataField from './DataField';
import SettingsRow from './SettingsRow';
import { formatDateTime } from '@/i18n/format';
import { normalizeCpuAffinity } from '../../../lib/cpuAffinity';
import { useEffectiveAccess } from '../../../hooks/useEffectiveAccess';


// ── Types ──

interface Allocation {
 containerPort: number;
 hostPort: number;
 isPrimary: boolean;
 allocationId?: string | null;
 ip?: string | null;
 alias?: string | null;
}

interface TemplateImage {
 name: string;
 label?: string;
 image: string;
}

interface ServerInfo {
 id: string;
 name: string;
 ownerId?: string;
 owner?: {
 id: string;
 username?: string | null;
 email?: string | null;
 name?: string | null;
 } | null;
 status: string;
 nodeId: string;
 templateId?: string;
 nodeName?: string;
 primaryPort?: number;
 primaryIp?: string | null;
 allocatedMemoryMb?: number;
 allocatedCpuCores?: number;
 allocatedDiskMb?: number;
 allocatedSwapMb?: number;
 ioWeight?: number;
 /** Canonical cpuset mask the server is pinned to; null = all CPUs. */
 cpuAffinity?: string | null;
 environment?: Record<string, string>;
 restartPolicy?: 'always' | 'on-failure' | 'never';
 crashCount?: number;
 maxCrashCount?: number;
 lastCrashAt?: string | null;
 lastExitCode?: number | null;
 suspendedAt?: string | null;
 suspendedByUserId?: string | null;
 suspensionReason?: string | null;
 backupStorageMode?: string;
 backupRetentionCount?: number;
 backupRetentionDays?: number;
 backupAllocationMb?: number;
 databaseAllocation?: number;
 networkMode?: string;
 startupCommand?: string | null;
 template?: {
 name?: string;
 image?: string;
 startup?: string;
 images?: TemplateImage[];
 defaultImage?: string;
 };
 node?: {
 name?: string;
 hostname?: string;
 publicAddress?: string;
 };
 connection?: {
 assignedIp?: string | null;
 nodeIp?: string | null;
 host?: string | null;
 port?: number | null;
 };
}

interface Props {
 serverId: string;
 serverName: string;
 server: ServerInfo;
 isSuspended: boolean;
 /** Exact effective permissions on this server, not panel-wide permissions. */
 permissions: string[];

 // Suspension
 suspendReason: string;
 onSuspendReasonChange: (reason: string) => void;
 suspendPending: boolean;
 onSuspend: (reason?: string) => void;
 unsuspendPending: boolean;
 onUnsuspend: () => void;

 // Archival (server.archive)
 archivePending: boolean;
 onArchive: () => void;
 restorePending: boolean;
 onRestore: () => void;

 // Allocations
 allocations: Allocation[];
 allocationsError: string | null;
 availableNodeAllocations: Array<{
 id: string;
 ip: string;
 port: number;
 alias?: string | null;
 }>;
 availableNodeAllocationsError: string | null;
 selectedAllocationId: string;
 onSelectedAllocationIdChange: (id: string) => void;
 newContainerPort: string;
 onNewContainerPortChange: (port: string) => void;
 addAllocationPending: boolean;
 onAddAllocation: () => void;
 removeAllocationPending: boolean;
 onRemoveAllocation: (containerPort: number) => void;
 setPrimaryPending: boolean;
 onSetPrimary: (containerPort: number) => void;

 // Crash recovery
 restartPolicy: 'always' | 'on-failure' | 'never';
 onRestartPolicyChange: (policy: 'always' | 'on-failure' | 'never') => void;
 maxCrashCount: string;
 onMaxCrashCountChange: (count: string) => void;
 crashCount: number;
 maxCrashCountValue: number;
 lastCrashAt?: string | null;
 lastExitCode?: number | null;
 restartPolicyPending: boolean;
 onSaveRestartPolicy: () => void;
 resetCrashCountPending: boolean;
 onResetCrashCount: () => void;

}


// ── Main Component ──

export default function ServerAdminTab({
 serverId,
 serverName,
 server,
 isSuspended,
 permissions,
 suspendReason,
 onSuspendReasonChange,
 suspendPending,
 onSuspend,
 unsuspendPending,
 onUnsuspend,
 archivePending,
 onArchive,
 restorePending,
 onRestore,
 allocations,
 allocationsError,
 availableNodeAllocations,
 availableNodeAllocationsError,
 selectedAllocationId,
 onSelectedAllocationIdChange,
 newContainerPort,
 onNewContainerPortChange,
 addAllocationPending,
 onAddAllocation,
 removeAllocationPending,
 onRemoveAllocation,
 setPrimaryPending,
 onSetPrimary,
 restartPolicy,
 onRestartPolicyChange,
 maxCrashCount,
 onMaxCrashCountChange,
 crashCount,
 maxCrashCountValue,
 lastCrashAt,
 lastExitCode,
 restartPolicyPending,
 onSaveRestartPolicy,
 resetCrashCountPending,
 onResetCrashCount,
}: Props) {
 const { t } = useTranslation('server-tabs');
 // Defensive: parent may pass non-array from cache/API shape mismatches.
 const safeAllocations = Array.isArray(allocations) ? allocations : [];
 const safeAvailableNodeAllocations = Array.isArray(availableNodeAllocations)
 ? availableNodeAllocations
 : [];
 // ── State ──
 const [rebuildConfirm, setRebuildConfirm] = useState(false);
 const [killConfirm, setKillConfirm] = useState(false);
 const [reinstallConfirm, setReinstallConfirm] = useState(false);
 const [pullLatestOnRebuild, setPullLatestOnRebuild] = useState(false);
 const [pullLatestOnReinstall, setPullLatestOnReinstall] = useState(false);
 const [rebuildPending, setRebuildPending] = useState(false);
 const [killPending, setKillPending] = useState(false);
 const [reinstallPending, setReinstallPending] = useState(false);
 const [newOwnerId, setNewOwnerId] = useState('');
 const [newOwnerLabel, setNewOwnerLabel] = useState('');
 const [ownerSearch, setOwnerSearch] = useState('');
 const [debouncedOwnerSearch, setDebouncedOwnerSearch] = useState('');
 const [transferOwnerPending, setTransferOwnerPending] = useState(false);
 const [transferOwnerConfirm, setTransferOwnerConfirm] = useState(false);
 const [envExpanded, setEnvExpanded] = useState(false);
 const [removeAllocationConfirm, setRemoveAllocationConfirm] = useState<{ open: boolean; containerPort: number | null }>({ open: false, containerPort: null });
 const [removeAllocationHotPending, setRemoveAllocationHotPending] = useState(false);
 const [imageVariantPending, setImageVariantPending] = useState(false);
 const [imageVariantConfirm, setImageVariantConfirm] = useState<{ open: boolean; variantName: string; label: string; image: string } | null>(null);
 const queryClient = useQueryClient();
 const navigate = useNavigate();
 const { check: checkEffectiveAccess } = useEffectiveAccess();
 const canManageNodeAllocations = checkEffectiveAccess(['node.manage_allocation'], {
 target: { nodeId: server.nodeId },
 scope: 'node',
 });
 const permissionSet = useMemo(() => new Set(permissions), [permissions]);
 const hasPermission = useCallback((permission: string) => permissionSet.has(permission), [permissionSet]);
 const canEditEnvironment = hasPermission('server.startup');
 const canChangeImage = canEditEnvironment && hasPermission('server.rebuild');
 const canRebuild = hasPermission('server.rebuild');
 const canReinstall = hasPermission('server.reinstall');
 const canKill = hasPermission('server.kill');
 const canEditNetwork = hasPermission('server.network');
 const canEditRestartPolicy = hasPermission('server.update');
 const canTransferOwnership = hasPermission('server.transfer');
 const canMigrateNode = hasPermission('server.migrate');
 const canSuspend = hasPermission('server.suspend');
 const canArchive = hasPermission('server.archive');
 const canDelete = hasPermission('server.delete');
 const canUpdateDetails = [
 'server.update',
 'server.resources',
 'server.network',
 'server.storage',
 'backup.create',
 ].some(hasPermission);
 const hasAnyAdminPermission = canEditEnvironment || canUpdateDetails || canRebuild || canReinstall || canKill ||
 canTransferOwnership || canMigrateNode || canSuspend || canArchive || canDelete;

 // Transfer ownership candidates (server.transfer on this server)
 useEffect(() => {
 const t = window.setTimeout(() => setDebouncedOwnerSearch(ownerSearch.trim()), 250);
 return () => window.clearTimeout(t);
 }, [ownerSearch]);

 const transferCandidatesQuery = useQuery({
 queryKey: ['servers', serverId, 'transfer-candidates', debouncedOwnerSearch] as const,
 queryFn: () =>
 serversApi.transferCandidates(serverId, {
 search: debouncedOwnerSearch || undefined,
 limit: 50,
 }),
 enabled: Boolean(serverId) && canTransferOwnership && !isSuspended,
 staleTime: 30_000,
 });
 const transferCandidatesData = transferCandidatesQuery.data;
 const transferCandidates = useMemo(
 () => (Array.isArray(transferCandidatesData) ? transferCandidatesData : []),
 [transferCandidatesData],
 );

 const transferUserOptions = useMemo(() => {
 const toOption = (u: {
 id: string;
 username?: string | null;
 email?: string | null;
 name?: string | null;
 }) => ({
 value: u.id,
 label: (
 <div className="flex min-w-0 items-center gap-2">
 <span className="truncate font-medium">{u.username || u.email}</span>
 {u.username ? (
 <span className="truncate text-muted-foreground">({u.email})</span>
 ) : null}
 </div>
 ),
 keywords: [u.username || '', u.email || '', u.name || '', u.id],
 });

 const options = transferCandidates
 .filter((u) => u.id !== server.ownerId)
 .map(toOption);

 // Keep the currently selected owner visible even if a new search excludes them.
 if (
 newOwnerId &&
 !options.some((o) => o.value === newOwnerId) &&
 newOwnerLabel
 ) {
 options.unshift({
 value: newOwnerId,
 label: (
 <div className="flex min-w-0 items-center gap-2">
 <span className="truncate font-medium">{newOwnerLabel}</span>
 </div>
 ),
 keywords: [newOwnerLabel, newOwnerId],
 });
 }
 return options;
 }, [transferCandidates, server.ownerId, newOwnerId, newOwnerLabel]);

 const currentOwnerDisplay = useMemo(() => {
 const owner = server.owner;
 if (owner?.username || owner?.email) {
 const primary = owner.username || owner.email || owner.id;
 const secondary =
 owner.username && owner.email ? owner.email : owner.name || null;
 return { primary, secondary, id: owner.id || server.ownerId };
 }
 if (server.ownerId) {
 return { primary: server.ownerId, secondary: null as string | null, id: server.ownerId };
 }
 return null;
 }, [server.owner, server.ownerId]);

 // The stored mask is already canonical; normalising keeps a legacy or
 // hand-edited row from showing a spelling the API would never write.
 const affinityMask = useMemo(() => {
 const normalized = normalizeCpuAffinity(server.cpuAffinity ?? null);
 return normalized.ok ? normalized.mask : null;
 }, [server.cpuAffinity]);

 // Rows the raw editor may change: the panel derives
// IMAGE_VARIANT/TEMPLATE_IMAGE/CATALYST_NETWORK_IP, so they are shown
// read-only above the list instead of as editable peers.
const editableRows = (environment: Record<string, string> | null | undefined): EnvRow[] =>
 environment && typeof environment === 'object'
 ? Object.entries(environment)
 .filter(([key]) => !isPanelManagedEnvKey(key))
 .map(([key, value]) => ({ key, value: String(value ?? '') }))
 : [];

// ── Environment variables state ──
 // Seed from server.environment on first render — the prev-ref sync below only
 // runs on *changes*, so without this the editor stays empty while the count badge
 // still shows Object.keys(server.environment).length.
 const [envVars, setEnvVars] = useState<EnvRow[]>(() =>
 editableRows(server?.environment),
 );
 const [envDirty, setEnvDirty] = useState(false);

 const prevEnvRef = useRef(server?.environment);
 if (server?.environment !== prevEnvRef.current) {
 prevEnvRef.current = server?.environment;
 // Don't clobber in-progress edits if the user has dirty local state.
 if (envDirty) {
 // still advance the ref so we don't loop; next clean load will pick up server values
 } else if (!server?.environment || typeof server.environment !== 'object') {
 setEnvVars([]);
 setEnvDirty(false);
 } else {
 setEnvVars(editableRows(server.environment));
 setEnvDirty(false);
 }
 }

 const envMutation = useMutation({
 mutationFn: () => {
 // Managed keys (IMAGE_VARIANT/TEMPLATE_IMAGE/CATALYST_NETWORK_IP) come from
 // the stored server state — the panel derives them, so a row cannot shadow
 // them. Everything else follows the editor rows, so a removed row is dropped.
 const env = buildEnvironmentPayload(server?.environment, envVars);
 return serversApi.update(serverId, { environment: env });
 },
 onSuccess: () => {
 notifySuccess(t('tabs.admin.envUpdated'));
 setEnvDirty(false);
 },
 onSettled: () => {
 queryClient.invalidateQueries({ queryKey: qk.server(serverId) });
 queryClient.invalidateQueries({ queryKey: qk.servers() });
 },
 onError: (error: unknown) =>
 // Pass the error object so the backend code and field details survive.
 notifyError(error, t('tabs.admin.envUpdateFailed')),
 });

 // ── Derived ──
 const templateImages = server.template?.images ?? [];
 const currentImageVariant = server.environment?.IMAGE_VARIANT ?? '';
 const currentResolvedImage =
 server.environment?.TEMPLATE_IMAGE ??
 server.template?.defaultImage ??
 server.template?.image ??
 '';
 const currentImageLabel =
 templateImages.find((img) => img.name === currentImageVariant)?.label ??
 (currentImageVariant || t('tabs.admin.defaultVariant'));

 // When IMAGE_VARIANT is unset, treat the template default (or current image match) as active.
 const activeVariantName = (() => {
 if (currentImageVariant) return currentImageVariant;
 const byImage = templateImages.find((img) => img.image === currentResolvedImage);
 if (byImage) return byImage.name;
 const byDefault = templateImages.find(
 (img) => img.image === (server.template?.defaultImage ?? server.template?.image),
 );
 return byDefault?.name ?? '';
 })();

 const restartPolicyLabel =
 restartPolicy === 'always'
 ? t('tabs.admin.policyValues.always')
 : restartPolicy === 'on-failure'
 ? t('tabs.admin.policyValues.onFailure')
 : restartPolicy === 'never'
 ? t('tabs.admin.policyValues.never')
 : (restartPolicy as string).replace('-', ' ');

 const canEdit = !isSuspended && server.status !== 'archived';
 const canEditWhenStopped =
 canEdit && canReinstall && (server.status === 'stopped' || server.status === 'crashed' || server.status === 'unhealthy' || server.status === 'error');
 const canEditAllocations =
 canEdit && canEditNetwork && (server.status === 'stopped' || server.status === 'running' || server.status === 'crashed' || server.status === 'unhealthy' || server.status === 'error');
 const isRunning = server.status === 'running';

 // ── Handlers ──
 const handleRebuild = useCallback(async () => {
 try {
 setRebuildPending(true);
 await serversApi.rebuild(serverId, { pullLatestImage: pullLatestOnRebuild });
 notifySuccess(t('tabs.admin.rebuildInitiated'));
 setRebuildConfirm(false);
 } catch (err: unknown) {
 reportSystemError({
 level: 'error',
 component: 'ServerAdminTab',
 message: describeError(err),
 stack: err instanceof Error ? err.stack : undefined,
 metadata: { context: 'rebuild container' },
 });
 notifyError(err instanceof Error ? err.message : t('tabs.admin.rebuildFailed'));
 } finally {
 setRebuildPending(false);
 queryClient.invalidateQueries({ queryKey: qk.server(serverId) });
 queryClient.invalidateQueries({ queryKey: qk.servers() });
 queryClient.invalidateQueries({ queryKey: qk.tasks(serverId) });
 }
 }, [serverId, queryClient, t, pullLatestOnRebuild]);

 const handleChangeImageVariant = useCallback(async () => {
 if (!imageVariantConfirm) return;
 const variantName = imageVariantConfirm.variantName;
 try {
 setImageVariantPending(true);
 const nextEnv: Record<string, string> = { ...(server.environment ?? {}) };
 if (variantName) {
 nextEnv.IMAGE_VARIANT = variantName;
 } else {
 delete nextEnv.IMAGE_VARIANT;
 }
 // Drop stale resolved image so backend re-resolves from the new variant.
 delete nextEnv.TEMPLATE_IMAGE;
 await serversApi.update(serverId, { environment: nextEnv });
 await serversApi.rebuild(serverId);
 notifySuccess(
 variantName
 ? t('tabs.admin.switchedVariant', { label: imageVariantConfirm.label })
 : t('tabs.admin.resetDefaultImage'),
 );
 setImageVariantConfirm(null);
 } catch (err: unknown) {
 reportSystemError({
 level: 'error',
 component: 'ServerAdminTab',
 message: describeError(err),
 stack: err instanceof Error ? err.stack : undefined,
 metadata: { context: 'change image variant' },
 });
 notifyError(err instanceof Error ? err.message : t('tabs.admin.variantFailed'));
 } finally {
 setImageVariantPending(false);
 queryClient.invalidateQueries({ queryKey: qk.server(serverId) });
 queryClient.invalidateQueries({ queryKey: qk.servers() });
 queryClient.invalidateQueries({ queryKey: qk.tasks(serverId) });
 }
 }, [imageVariantConfirm, server.environment, serverId, queryClient, t]);

 const handleKill = useCallback(async () => {
 try {
 setKillPending(true);
 await serversApi.kill(serverId);
 notifySuccess(t('tabs.admin.killed'));
 setKillConfirm(false);
 } catch (err: unknown) {
 reportSystemError({
 level: 'error',
 component: 'ServerAdminTab',
 message: describeError(err),
 stack: err instanceof Error ? err.stack : undefined,
 metadata: { context: 'kill server' },
 });
 notifyError(err instanceof Error ? err.message : t('tabs.admin.killFailed'));
 } finally {
 setKillPending(false);
 queryClient.invalidateQueries({ queryKey: qk.server(serverId) });
 queryClient.invalidateQueries({ queryKey: qk.servers() });
 }
 }, [serverId, queryClient, t]);

 const handleReinstall = useCallback(async () => {
 try {
 setReinstallPending(true);
 await serversApi.reinstall(serverId, { pullLatestImage: pullLatestOnReinstall });
 notifySuccess(t('tabs.admin.reinstallInitiated'));
 setReinstallConfirm(false);
 } catch (err: unknown) {
 reportSystemError({
 level: 'error',
 component: 'ServerAdminTab',
 message: describeError(err),
 stack: err instanceof Error ? err.stack : undefined,
 metadata: { context: 'reinstall server' },
 });
 notifyError(err instanceof Error ? err.message : t('tabs.admin.reinstallFailed'));
 } finally {
 setReinstallPending(false);
 queryClient.invalidateQueries({ queryKey: qk.server(serverId) });
 queryClient.invalidateQueries({ queryKey: qk.servers() });
 }
 }, [serverId, queryClient, t, pullLatestOnReinstall]);

 const handleTransferOwnership = useCallback(async () => {
 // Capture before the state reset: the new owner's node reach changes too.
 const previousOwnerId = server?.ownerId;
 const nextOwnerId = newOwnerId.trim();
 try {
 setTransferOwnerPending(true);
 await serversApi.transferOwnership(serverId, { newOwnerId: nextOwnerId });
 notifySuccess(t('tabs.admin.transferred'));
 setNewOwnerId('');
 setNewOwnerLabel('');
 setOwnerSearch('');
 setTransferOwnerConfirm(false);
 } catch (err: unknown) {
 reportSystemError({
 level: 'error',
 component: 'ServerAdminTab',
 message: describeError(err),
 stack: err instanceof Error ? err.stack : undefined,
 metadata: { context: 'transfer ownership' },
 });
 notifyError(err instanceof Error ? err.message : t('tabs.admin.transferFailed'));
 } finally {
 setTransferOwnerPending(false);
 queryClient.invalidateQueries({ queryKey: qk.server(serverId) });
 queryClient.invalidateQueries({ queryKey: qk.servers() });
 queryClient.invalidateQueries({ queryKey: qk.serverPermissions(serverId) });
 // Ownership moves the invite list, the admin user list's server counts and
 // the reachable-node set of both parties; leaving those cached showed the
 // old owner's access until a manual reload.
 queryClient.invalidateQueries({ queryKey: qk.serverInvites(serverId) });
 queryClient.invalidateQueries({ queryKey: qk.adminUsers() });
 if (nextOwnerId) {
 queryClient.invalidateQueries({ queryKey: qk.userNodes(nextOwnerId) });
 }
 if (previousOwnerId && previousOwnerId !== nextOwnerId) {
 queryClient.invalidateQueries({ queryKey: qk.userNodes(previousOwnerId) });
 }
 }
 }, [server?.ownerId, serverId, newOwnerId, queryClient, t]);

 // ── Hot-remove allocation handler ──
 const handleRemoveAllocation = useCallback((containerPort: number) => {
 if (isRunning) {
 setRemoveAllocationConfirm({ open: true, containerPort });
 } else {
 onRemoveAllocation(containerPort);
 }
 }, [isRunning, onRemoveAllocation]);

 const confirmRemoveAllocation = useCallback(() => {
 if (removeAllocationConfirm.containerPort != null) {
 setRemoveAllocationHotPending(true);
 onRemoveAllocation(removeAllocationConfirm.containerPort);
 setRemoveAllocationConfirm({ open: false, containerPort: null });
 setRemoveAllocationHotPending(false);
 }
 }, [removeAllocationConfirm.containerPort, onRemoveAllocation]);

 // ── Guard ──
 if (!hasAnyAdminPermission) {
 return (
 <div className="rounded-sm border border-danger/30 bg-danger-muted px-4 py-6 text-center text-sm text-danger">
 <Shield className="mx-auto mb-2 h-8 w-8 opacity-50" />
 {t('tabs.admin.accessRequired')}
 </div>
 );
 }

 return (
 <div className="space-y-4">
 {/* ── Tab Header ── */}
 <TabHeader
 icon={Shield}
 title={t('tabs.admin.title')}
 description={t('tabs.admin.description')}
 />

      <ServerTabCard>
        <SectionHeader icon={Server} title={t('tabs.admin.identity')} />
        <DataField label={t('tabs.admin.fields.serverId')} value={server.id} copyable />
        <DataField label={t('tabs.admin.fields.node')} value={server.node?.name ?? server.nodeName ?? server.nodeId} copyable />
        <DataField label={t('tabs.admin.fields.template')} value={server.template?.name ?? server.templateId ?? '—'} copyable />
        <DataField label={t('tabs.admin.fields.primaryPort')} value={String(server.primaryPort ?? '—')} copyable />
        <DataField label={t('tabs.admin.fields.connection')} value={`${server.connection?.host ?? '—'}:${server.connection?.port ?? '—'}`} copyable />
        <DataField label={t('tabs.admin.fields.network')} value={server.networkMode ?? 'bridge'} copyable />


        <button
          type="button"
          className="mt-3 flex h-7 w-full items-center justify-between text-sm"
          onClick={() => setEnvExpanded(!envExpanded)}
        >
          <span className="text-sm font-medium text-foreground">
            {t('tabs.admin.environment')}
            <span className="ml-2 type-meta">({Object.keys(server.environment ?? {}).length})</span>
          </span>
          <ChevronDown className={`h-3.5 w-3.5 text-muted-foreground transition-transform ${envExpanded ? 'rotate-180' : ''}`} />
        </button>
        {envExpanded && (
          <div className="mt-2 space-y-2">
            <>
              {panelManagedEnvironment(server.environment).length > 0 && (
                <>
                  {panelManagedEnvironment(server.environment).map((row) => (
                    <div key={row.key} className="flex flex-wrap items-center gap-2">
                      <span
                        className="flex h-7 w-[150px] min-w-[130px] shrink-0 items-center rounded-sm border border-border/40 bg-surface-1 px-2 font-mono text-mini uppercase text-muted-foreground sm:w-[180px] sm:max-w-[240px]"
                        title={t('tabs.admin.managedKeyHint')}
                      >
                        {row.key}
                      </span>
                      <span className="text-micro text-muted-foreground">=</span>
                      <span className="flex h-7 min-w-[8rem] flex-1 items-center truncate rounded-sm border border-border/40 bg-surface-1 px-2 font-mono text-mini text-muted-foreground">
                        {row.value || '—'}
                      </span>
                      <span
                        className="shrink-0 rounded-sm border border-border/60 bg-surface-2 px-2 py-0.5 text-micro font-medium uppercase text-muted-foreground"
                        title={t('tabs.admin.managedKeyHint')}
                      >
                        {t('tabs.admin.managed')}
                      </span>
                    </div>
                  ))}
                  <p className="type-meta">{t('tabs.admin.managedKeysHint')}</p>
                </>
              )}
              {envVars.length === 0 && (
                <p className="type-meta py-2">{t('tabs.admin.noEnvironment')}</p>
              )}
                {envVars.map((row, idx) => (
                  <div key={idx} className="group flex flex-wrap items-center gap-2">
                    <input
                      className="h-7 w-[150px] min-w-[130px] shrink-0 rounded-sm border border-border/60 bg-background/40 px-2 font-mono text-mini uppercase text-foreground outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40 sm:w-[180px] sm:max-w-[240px]"
                      value={row.key}
                      title={row.key}
                      onChange={(e) => {
                        const next = [...envVars];
                        next[idx] = { ...next[idx], key: e.target.value };
                        setEnvVars(next);
                        setEnvDirty(true);
                      }}
                      placeholder="KEY"
                      disabled={isSuspended || !canEditEnvironment}
                    />
                    <span className="text-micro text-muted-foreground">=</span>
                    <input
                      className="h-7 min-w-[8rem] flex-1 rounded-sm border border-border/60 bg-background/40 px-2 font-mono tabular-nums text-mini text-foreground outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40"
                      value={row.value}
                      onChange={(e) => {
                        const next = [...envVars];
                        next[idx] = { ...next[idx], value: e.target.value };
                        setEnvVars(next);
                        setEnvDirty(true);
                      }}
                      placeholder="value"
                      disabled={isSuspended || !canEditEnvironment}
                    />
                    <button
                      type="button"
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:text-danger"
                      onClick={() => {
                        setEnvVars(envVars.filter((_, i) => i !== idx));
                        setEnvDirty(true);
                      }}
                      disabled={isSuspended || !canEditEnvironment}
                      aria-label={t('common:actions.remove')}
                    >
                      ×
                    </button>
                  </div>
                ))}
                <div className="flex items-center gap-2 pt-1">
                  <button
                    type="button"
                    className="h-7 rounded-sm border border-border/60 px-2 text-mini text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
                    onClick={() => {
                      setEnvVars([...envVars, { key: '', value: '' }]);
                      setEnvDirty(true);
                    }}
                    disabled={isSuspended || !canEditEnvironment}
                  >
                    {t('tabs.admin.add')}
                  </button>
                  {envDirty && (
                    <button
                      type="button"
                      className="h-7 rounded-sm bg-primary px-3 text-mini font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
                      onClick={() => envMutation.mutate()}
                      disabled={isSuspended || !canEditEnvironment || envMutation.isPending}
                    >
                      {envMutation.isPending ? t('tabs.admin.saving') : t('common:actions.save')}
                    </button>
                  )}
                </div>
              </>
          </div>
        )}
      </ServerTabCard>

      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
        <ServerTabCard>
          <SectionHeader icon={Container} title={t('tabs.admin.image')} />
          <DataField label={t('tabs.admin.fields.resolvedImage')} value={currentResolvedImage} copyable />
          <p className="type-meta mb-2">{t('tabs.admin.imageManagedHint')}</p>
          {(currentImageVariant || activeVariantName) && (
            <DataField
              label={t('tabs.admin.fields.variant')}
              value={
                currentImageLabel !== t('tabs.admin.defaultVariant')
                  ? currentImageLabel
                  : (templateImages.find((img) => img.name === activeVariantName)?.label ??
                    templateImages.find((img) => img.name === activeVariantName)?.name ??
                    t('tabs.admin.defaultVariant'))
              }
            />
          )}
          {templateImages.length > 0 && (
            <div className="mt-2">
              {templateImages.map((img) => {
                const isActive = img.name === activeVariantName;
                return (
                  <div
                    key={img.name}
                    className="flex flex-wrap items-center justify-between gap-3 border-b border-border/50 py-2 last:border-0"
                  >
                    <div className="min-w-0">
                      <div className="text-mini font-medium text-foreground">{img.label ?? img.name}</div>
                      <div className="truncate font-mono tabular-nums text-micro text-muted-foreground">{img.image}</div>
                    </div>
                    {isActive ? (
                      <span className="shrink-0 rounded-sm border border-border/60 bg-surface-2 px-2 py-0.5 text-micro font-medium uppercase text-muted-foreground">
                        {t('tabs.admin.active')}
                      </span>
                    ) : canEdit && canChangeImage ? (
                      <button
                        type="button"
                        disabled={imageVariantPending}
                        onClick={() =>
                          setImageVariantConfirm({
                            open: true,
                            variantName: img.name,
                            label: img.label ?? img.name,
                            image: img.image,
                          })
                        }
                        className="h-7 shrink-0 rounded-sm border border-border/60 px-2 text-mini font-medium text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground disabled:opacity-50"
                      >
                        {t('tabs.admin.use')}
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </ServerTabCard>


        <ServerTabCard>
          <SectionHeader icon={Zap} title={t('tabs.admin.container')} />
          <SettingsRow label={t('tabs.admin.rebuild')} description={t('tabs.admin.rebuildDescription')}>
            <button
              type="button"
              onClick={() => { setPullLatestOnRebuild(false); setRebuildConfirm(true); }}
              disabled={!canEdit || !canRebuild}
              className="h-7 rounded-sm bg-primary px-3 text-mini font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
            >
              {t('tabs.admin.rebuild')}
            </button>
          </SettingsRow>
          <SettingsRow label={t('tabs.admin.reinstall')} description={t('tabs.admin.reinstallDescription')}>
            <button
              type="button"
              onClick={() => { setPullLatestOnReinstall(false); setReinstallConfirm(true); }}
              disabled={!canEditWhenStopped}
              className="h-7 rounded-sm border border-warning/30 px-3 text-mini font-semibold text-warning transition-colors hover:bg-warning/10 disabled:opacity-50"
            >
              {t('tabs.admin.reinstall')}
            </button>
          </SettingsRow>
          <SettingsRow label={t('tabs.admin.forceKill')} description={t('tabs.admin.forceKillDescription')}>
            <button
              type="button"
              onClick={() => setKillConfirm(true)}
              disabled={!canKill || (server.status !== 'running' && server.status !== 'starting' && server.status !== 'stopping')}
              className="h-7 rounded-sm bg-danger px-3 text-mini font-semibold text-danger-foreground transition-colors hover:bg-danger/90 disabled:opacity-50"
            >
              {t('tabs.admin.kill')}
            </button>
          </SettingsRow>
        </ServerTabCard>
      </div>

      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
        <ServerTabCard>
          <SectionHeader icon={BarChart3} title={t('tabs.admin.resources')} />
          <DataField label={t('tabs.admin.fields.memory')} value={t('tabs.admin.values.mb', { value: server.allocatedMemoryMb ?? 0 })} />
          <DataField label={t('tabs.admin.fields.cpu')} value={t('tabs.admin.values.cores', { value: server.allocatedCpuCores ?? 0 })} />
          <DataField label={t('tabs.admin.fields.disk')} value={t('tabs.admin.values.mb', { value: server.allocatedDiskMb ?? 0 })} />
          <DataField label={t('tabs.admin.fields.swap')} value={t('tabs.admin.values.mb', { value: server.allocatedSwapMb ?? 0 })} />
          <DataField
            label={t('tabs.admin.fields.cpuAffinity')}
            value={affinityMask ?? t('tabs.admin.values.allCpus')}
          />
          <DataField
            label={t('tabs.admin.fields.backupAllocation')}
            value={
              (server.backupAllocationMb ?? 0) > 0
                ? t('tabs.admin.values.mb', { value: server.backupAllocationMb })
                : t('common:actions.disabled')
            }
          />
          <DataField
            label={t('tabs.admin.fields.databaseAllocation')}
            value={
              (server.databaseAllocation ?? 0) > 0
                ? t('tabs.admin.values.databases', { value: server.databaseAllocation })
                : t('common:actions.disabled')
            }
          />
          <div className="mt-3 flex flex-wrap gap-2">
            {canUpdateDetails && (
              <UpdateServerModal serverId={serverId} disabled={isSuspended} permissions={permissions} />
            )}
            {canMigrateNode && (
              <TransferServerModal serverId={serverId} disabled={isSuspended} />
            )}
          </div>
        </ServerTabCard>

        <ServerTabCard>
          <SectionHeader icon={Network} title={t('tabs.admin.ports')} />
          {allocationsError && (
            <div className="mb-3 rounded-sm border border-danger/20 bg-danger/5 px-3 py-2 text-mini text-danger">
              {allocationsError}
            </div>
          )}


 {/* Add form — node allocation dropdown (same pattern as create server) */}
 <div className="space-y-2">
 <div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[1fr_auto]">
 <select
 className="h-7 rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40 disabled:opacity-50"
 value={selectedAllocationId}
 onChange={(e) => {
 const nextId = e.target.value;
 onSelectedAllocationIdChange(nextId);
 const selected = safeAvailableNodeAllocations.find((a) => a.id === nextId);
 if (selected) {
 onNewContainerPortChange(String(selected.port));
 }
 }}
 disabled={!canEditAllocations}
 >
 <option value="">{t('tabs.admin.selectAllocation')}</option>
 {safeAvailableNodeAllocations
 .filter((a) => !safeAllocations.some((alloc) => alloc.hostPort === a.port && alloc.ip === a.ip))
 .map((allocation) => (
 <option key={allocation.id} value={allocation.id}>
 {allocation.ip}:{allocation.port}
 {allocation.alias ? ` (${allocation.alias})` : ''}
 </option>
 ))}
 </select>
 <input
 className="h-7 rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40 sm:w-28"
 value={newContainerPort}
 onChange={(e) => onNewContainerPortChange(e.target.value)}
 placeholder={t('tabs.admin.containerPortPlaceholder')}
 type="number"
 min={1}
 max={65535}
 disabled={!canEditAllocations}
 />
 </div>
 {availableNodeAllocationsError ? (
 <p className="text-micro text-warning">{availableNodeAllocationsError}</p>
 ) : null}
 {!availableNodeAllocationsError && safeAvailableNodeAllocations.length === 0 ? (
 <p className="text-micro text-muted-foreground">
 {t('tabs.admin.noFreeAllocations')}
 {server.nodeId && canManageNodeAllocations ? (
 <>
 {' '}
 {/* In-app navigation: a raw <a href> tore the SPA down and reloaded
 the whole panel just to add an allocation. */}
 <Link
 to={`/admin/nodes/${server.nodeId}/allocations`}
 className="font-medium text-primary hover:underline"
 >
 {t('tabs.admin.createOne')}
 </Link>
 </>
 ) : null}
 </p>
 ) : null}
 <button
 type="button"
 className="h-7 w-auto rounded-sm bg-primary px-3 text-mini font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
 onClick={onAddAllocation}
 disabled={!canEditAllocations || addAllocationPending || !selectedAllocationId}
 >
 {t('tabs.admin.addAllocation')}
 </button>
 </div>

 {/* List */}
 <div className="mt-3 space-y-1.5">
 {safeAllocations.length === 0 ? (
 <TabEmptyState
 title={t('tabs.admin.noAllocationsTitle')}
 description={t('tabs.admin.noAllocationsDescription')}
 />
 ) : (
 safeAllocations.map((alloc) => (
 <div
 key={`${alloc.containerPort}-${alloc.hostPort}-${alloc.allocationId ?? 'legacy'}`}
 className={`group relative flex items-center justify-between rounded-sm border px-3 py-2 transition-colors duration-150 hover:border-primary/20 hover:bg-primary/[0.02] ${
 alloc.isPrimary
 ? 'border-primary/30 bg-primary/5'
 : 'border-border/30 bg-surface-2/20'
 }`}
 >
  <div className="flex min-w-0 flex-wrap items-center gap-2">
 {alloc.isPrimary ? (
 <Star className="h-3 w-3 shrink-0 fill-primary text-primary" />
 ) : (
 <div className="h-3 w-3 shrink-0 rounded-full border border-muted-foreground/30" />
 )}
 <code className="font-mono tabular-nums text-mini text-foreground">
 {alloc.ip ? `${alloc.ip}:` : ''}
 {alloc.hostPort}
 </code>
 <span className="text-muted-foreground">→</span>
 <code className="font-mono tabular-nums text-mini text-foreground">{alloc.containerPort}</code>
 {alloc.alias ? (
 <span className="truncate text-micro text-muted-foreground">({alloc.alias})</span>
 ) : null}
 {alloc.isPrimary && (
 <span className="rounded-sm bg-primary/10 px-1.5 py-0.5 text-micro font-semibold uppercase text-primary">{t('tabs.admin.primary')}</span>
 )}
 {!alloc.isPrimary && (
 <span className="rounded-sm bg-surface-2 px-1.5 py-0.5 text-micro font-medium uppercase text-muted-foreground">{t('tabs.admin.secondary')}</span>
 )}
 </div>
 {!alloc.isPrimary && (
 <div className="flex shrink-0 items-center gap-1.5">
 <button
 type="button"
 onClick={() => onSetPrimary(alloc.containerPort)}
 disabled={!canEditAllocations || setPrimaryPending}
 className="h-7 rounded-sm border border-border/60 px-2 text-mini font-medium text-muted-foreground transition-colors hover:border-primary/30 hover:text-foreground disabled:opacity-50"
 >
 {t('tabs.admin.setPrimary')}
 </button>
 <button
 type="button"
 onClick={() => handleRemoveAllocation(alloc.containerPort)}
 disabled={!canEditAllocations || removeAllocationPending || removeAllocationHotPending}
 className="h-7 rounded-sm border border-danger/30 px-2 text-mini font-medium text-danger transition-colors hover:border-danger/50 hover:bg-danger/5 disabled:opacity-50"
 >
 {t('common:actions.remove')}
 </button>
 </div>
 )}
 </div>
 ))
 )}
 </div>
 </ServerTabCard>
 </div>

 {/* ── Crash Recovery ── */}
      <ServerTabCard>
        <SectionHeader icon={RotateCcw} title={t('tabs.admin.crashRecovery')} />
        <DataField label={t('tabs.admin.fields.crashes')} value={`${crashCount} / ${maxCrashCountValue}`} />
        <DataField label={t('tabs.admin.fields.policy')} value={restartPolicyLabel} />
        <DataField label={t('tabs.admin.fields.lastCrash')} value={lastCrashAt ? formatDateTime(lastCrashAt) : t('tabs.admin.never')} />
        <DataField label={t('tabs.admin.fields.exitCode')} value={lastExitCode !== null && lastExitCode !== undefined ? String(lastExitCode) : '—'} />
        <div className="mt-4 flex flex-wrap items-end gap-3">
          <div className="min-w-[160px] flex-1">
            <label htmlFor="restart-policy" className="type-overline">{t('tabs.admin.restartPolicyLabel')}</label>
            <select
              id="restart-policy"
              className="mt-1 h-7 w-full max-w-[16rem] rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40"
              value={restartPolicy}
              onChange={(e) => onRestartPolicyChange(e.target.value as 'always' | 'on-failure' | 'never')}
              disabled={isSuspended || !canEditRestartPolicy}
            >
              <option value="always">{t('tabs.admin.restartPolicy.always')}</option>
              <option value="on-failure">{t('tabs.admin.restartPolicy.onFailure')}</option>
              <option value="never">{t('tabs.admin.restartPolicy.never')}</option>
            </select>
          </div>
          <div className="min-w-[120px]">
            <label htmlFor="max-crashes" className="type-overline">{t('tabs.admin.maxCrashes')}</label>
            <input
              id="max-crashes"
              className="mt-1 h-7 w-full max-w-[16rem] rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40"
              type="number"
              min={0}
              max={100}
              value={maxCrashCount}
              onChange={(e) => onMaxCrashCountChange(e.target.value)}
              disabled={isSuspended || !canEditRestartPolicy}
            />
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              className="h-7 rounded-sm bg-primary px-3 text-mini font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
              onClick={onSaveRestartPolicy}
              disabled={isSuspended || !canEditRestartPolicy || restartPolicyPending}
            >
              {t('common:actions.save')}
            </button>
            <button
              type="button"
              className="h-7 rounded-sm border border-border/60 px-3 text-mini text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground disabled:opacity-50"
              onClick={onResetCrashCount}
              disabled={isSuspended || !canEditRestartPolicy || resetCrashCountPending}
            >
              {t('common:actions.reset')}
            </button>
          </div>
        </div>
      </ServerTabCard>


 {/* ── Ownership & Suspension — two-column ── */}
 <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
 {/* Transfer Ownership */}
 {canTransferOwnership && (
 <ServerTabCard>
 <SectionHeader icon={UserRoundCog} title={t('tabs.admin.transferOwnership')} description={t('tabs.admin.transferOwnershipDescription')} />

 <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
 <div className="min-w-0 flex-1">
 <label className="type-overline">{t('tabs.admin.newOwner')}</label>
 <div className="mt-1">
 <Combobox
 ariaLabel={t('tabs.admin.newOwner')}
 value={newOwnerId}
 onChange={(id) => {
 setNewOwnerId(id);
 const match = transferCandidates.find((u) => u.id === id);
 setNewOwnerLabel(
 match
 ? match.username
 ? `${match.username} (${match.email})`
 : match.email
 : id,
 );
 }}
 options={transferUserOptions}
 searchValue={ownerSearch}
 onSearchChange={setOwnerSearch}
 placeholder={
 transferCandidatesQuery.isLoading
 ? t('tabs.admin.loadingUsers')
 : t('tabs.admin.searchUsersPlaceholder')
 }
 searchPlaceholder={t('tabs.admin.searchUsersPlaceholder')}
 emptyMessage={
 transferCandidatesQuery.isLoading
 ? t('tabs.admin.searching')
 : t('tabs.admin.noUsersFound')
 }
 className="w-full"
 />
 </div>
 {transferCandidatesQuery.isError ? (
 <p className="mt-1 text-micro text-warning">
 {t('tabs.admin.usersLoadFailed')}
 </p>
 ) : null}
 </div>
 <button
 type="button"
 onClick={() => setTransferOwnerConfirm(true)}
 disabled={!newOwnerId.trim() || isSuspended || newOwnerId === server.ownerId}
 className="h-7 shrink-0 rounded-sm border border-warning/30 bg-warning px-3 text-mini font-semibold text-foreground transition-colors hover:bg-warning/90 disabled:opacity-50"
 >
 {t('tabs.admin.transfer')}
 </button>
 </div>

 {currentOwnerDisplay && (
 <div className="mt-3 rounded-sm border border-border/30 bg-surface-2/20 px-3 py-2">
 <div className="type-overline">{t('tabs.admin.currentOwner')}</div>
 <div className="mt-0.5 text-mini font-medium text-foreground">{currentOwnerDisplay.primary}</div>
 {currentOwnerDisplay.secondary ? (
 <div className="mt-0.5 text-micro text-muted-foreground">{currentOwnerDisplay.secondary}</div>
 ) : null}
 </div>
 )}
 </ServerTabCard>
 )}

 {/* Suspension */}
 {canSuspend && (
 <ServerTabCard>
 <SectionHeader icon={AlertTriangle} title={t('tabs.admin.suspension')} accent="warning" description={t('tabs.admin.suspensionDescription')} />

 {server.status === 'suspended' ? (
 <div className="flex items-center justify-between rounded-sm border border-warning/20 bg-warning/5 p-3">
 <div>
 <div className="text-mini font-medium text-foreground">{t('tabs.admin.suspended')}</div>
 {server.suspensionReason && (
 <div className="mt-0.5 text-micro text-muted-foreground">{t('tabs.admin.suspendReason', { reason: server.suspensionReason })}</div>
 )}
 </div>
 <button
 type="button"
 onClick={() => onUnsuspend()}
 disabled={unsuspendPending}
 className="shrink-0 rounded-sm border border-success/30 bg-success px-3 py-1.5 text-micro font-semibold text-foreground transition-colors hover:bg-success disabled:opacity-50"
 >
 {t('tabs.admin.unsuspend')}
 </button>
 </div>
 ) : (
 <div className="flex flex-wrap items-end gap-3">
 <div className="flex-1 min-w-[200px]">
 <label className="type-overline">{t('tabs.admin.suspensionReasonLabel')}</label>
 <input
 className="mt-1 h-7 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={suspendReason}
 onChange={(e) => onSuspendReasonChange(e.target.value)}
 placeholder={t('tabs.admin.suspensionReasonPlaceholder')}
 />
 </div>
 <button
 type="button"
 onClick={() => onSuspend(suspendReason.trim() || undefined)}
 disabled={suspendPending}
 className="h-7 shrink-0 rounded-sm bg-danger px-3 text-mini font-semibold text-danger-foreground transition-colors hover:bg-danger/90 disabled:opacity-50"
 >
 {t('tabs.admin.suspend')}
 </button>
 </div>
 )}
 </ServerTabCard>
 )}

 {/* Archival */}
 {canArchive && (
 <ServerTabCard>
 <SectionHeader icon={ArchiveIcon} title={t('tabs.admin.archival')} accent="warning" description={t('tabs.admin.archivalDescription')} />

 {server.status === 'archived' ? (
 <div className="flex items-center justify-between rounded-sm border border-warning/20 bg-warning/5 p-3">
 <div>
 <div className="text-mini font-medium text-foreground">{t('tabs.admin.archived')}</div>
 <div className="mt-0.5 text-micro text-muted-foreground">{t('tabs.admin.archivedHint')}</div>
 </div>
 <button
 type="button"
 onClick={() => onRestore()}
 disabled={restorePending}
 className="shrink-0 rounded-sm border border-success/30 bg-success px-3 py-1.5 text-micro font-semibold text-foreground transition-colors hover:bg-success disabled:opacity-50"
 >
 {t('tabs.admin.restore')}
 </button>
 </div>
 ) : (
 <div className="flex items-center justify-between gap-3">
 <div className="text-micro text-muted-foreground">{t('tabs.admin.archiveHint')}</div>
 <button
 type="button"
 onClick={() => onArchive()}
 disabled={archivePending || isSuspended}
 className="h-7 shrink-0 rounded-sm bg-warning px-3 text-mini font-semibold text-warning-foreground transition-colors hover:bg-warning/90 disabled:opacity-50"
 >
 {t('tabs.admin.archive')}
 </button>
 </div>
 )}
 </ServerTabCard>
 )}
 </div>

 {/* ── Danger Zone ── */}
 {canDelete && (
 <div className="rounded-sm border border-danger/30 bg-danger/5 px-3 py-2.5">
 <SectionHeader icon={Skull} title={t('tabs.admin.dangerZone')} accent="danger" description={t('tabs.admin.dangerZoneDescription')} />

 <DeleteServerDialog
 serverId={serverId}
 serverName={serverName}
 disabled={!canDelete}
 onDeleted={() => navigate('/servers')}
 />
 </div>
 )}

 {/* ── Confirm dialogs ── */}
 <ConfirmDialog
 open={rebuildConfirm}
 title={t('tabs.admin.rebuildConfirmTitle')}
 message={
   <div className="space-y-3">
     <p>{t('tabs.admin.rebuildConfirmMessage')}</p>
     <label className="flex cursor-pointer items-start gap-2 rounded-sm border border-border bg-card/50 p-2">
       <Checkbox
         checked={pullLatestOnRebuild}
         onCheckedChange={(v) => setPullLatestOnRebuild(v === true)}
         className="mt-0.5"
       />
       <span className="space-y-0.5">
         <span className="block font-medium text-foreground">{t('tabs.admin.pullLatestImage')}</span>
         <span className="block text-xs">{t('tabs.admin.pullLatestImageHint')}</span>
       </span>
     </label>
   </div>
 }
 confirmText={t('tabs.admin.rebuild')}
 variant="default"
 loading={rebuildPending}
 onConfirm={handleRebuild}
 onCancel={() => setRebuildConfirm(false)}
 />
 <ConfirmDialog
 open={Boolean(imageVariantConfirm?.open)}
 title={t('tabs.admin.changeImageTitle')}
 message={
 imageVariantConfirm
 ? t('tabs.admin.changeImageMessage', { label: imageVariantConfirm.label, image: imageVariantConfirm.image })
 : ''
 }
 confirmText={t('tabs.admin.changeAndRebuild')}
 variant="default"
 loading={imageVariantPending}
 onConfirm={handleChangeImageVariant}
 onCancel={() => setImageVariantConfirm(null)}
 />
 <ConfirmDialog
 open={killConfirm}
 title={t('tabs.admin.killConfirmTitle')}
 message={t('tabs.admin.killConfirmMessage')}
 confirmText={t('tabs.admin.killProcess')}
 variant="danger"
 loading={killPending}
 onConfirm={handleKill}
 onCancel={() => setKillConfirm(false)}
 />
 <ConfirmDialog
 open={reinstallConfirm}
 title={t('tabs.admin.reinstallConfirmTitle')}
 message={
   <div className="space-y-3">
     <p>{t('tabs.admin.reinstallConfirmMessage')}</p>
     <label className="flex cursor-pointer items-start gap-2 rounded-sm border border-border bg-card/50 p-2">
       <Checkbox
         checked={pullLatestOnReinstall}
         onCheckedChange={(v) => setPullLatestOnReinstall(v === true)}
         className="mt-0.5"
       />
       <span className="space-y-0.5">
         <span className="block font-medium text-foreground">{t('tabs.admin.pullLatestImage')}</span>
         <span className="block text-xs">{t('tabs.admin.pullLatestImageHint')}</span>
       </span>
     </label>
   </div>
 }
 confirmText={t('tabs.admin.reinstall')}
 variant="warning"
 loading={reinstallPending}
 onConfirm={handleReinstall}
 onCancel={() => setReinstallConfirm(false)}
 />
 <ConfirmDialog
 open={transferOwnerConfirm}
 title={t('tabs.admin.transferConfirmTitle')}
 message={t('tabs.admin.transferConfirmMessage', { server: serverName, owner: newOwnerLabel || newOwnerId.trim() })}
 confirmText={t('tabs.admin.transferConfirm')}
 variant="warning"
 loading={transferOwnerPending}
 onConfirm={handleTransferOwnership}
 onCancel={() => setTransferOwnerConfirm(false)}
 />
 <ConfirmDialog
 open={removeAllocationConfirm.open}
 title={t('tabs.admin.removeAllocationTitle')}
 message={t('tabs.admin.removeAllocationMessage')}
 confirmText={t('tabs.admin.removeAllocation')}
 variant="danger"
 loading={removeAllocationHotPending}
 onConfirm={confirmRemoveAllocation}
 onCancel={() => setRemoveAllocationConfirm({ open: false, containerPort: null })}
 />
 </div>
 );
}
