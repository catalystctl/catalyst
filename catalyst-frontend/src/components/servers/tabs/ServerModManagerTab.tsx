import { useTranslation } from 'react-i18next';
import { useState, useMemo, useCallback } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
 ArrowLeftRight,
 ArrowUpCircle,
 ChevronLeft,
 ChevronRight,
 Download,
 ExternalLink,
 Loader2,
 Package,
 RefreshCw,
 Search,
 Trash2,
} from 'lucide-react';
import { motion, AnimatePresence, type Variants } from 'framer-motion';
import { formatBytes } from '../../../utils/formatters';
import { formatDate, formatNumber } from '@/i18n/format';
import { modManagerApi } from '../../../services/api/modManager';
import {
 providerKeysApi,
 providerKeyConfigured,
} from '../../../services/api/providerKeys';
import { qk } from '../../../lib/queryKeys';
import { useStreamAwareInterval } from '../../../hooks/useStreamAwareInterval';
import { useModUpdatesSummary } from '../../../hooks/useModUpdates';
import { useDebounce } from '../../../hooks/useDebounce';
import {
 notifyError,
 notifySuccess,
} from '../../../utils/notify';
import { reportSystemError } from '../../../services/api/systemErrors';
import {
 titleCase,
 displayProviderName,
 normalizeVersionId,
 normalizeVersionLabel,
 filterAndSortVersions,
 formatDownloadCount,
 isStableRelease,
} from '../../../utils/modManagerUtils';
import type {
 ModManagerProviderObject,
} from '../../../types/server';
import { Badge } from '../../../components/ui/badge';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { Skeleton } from '../../../components/ui/skeleton';
import EmptyState from '../../shared/EmptyState';
import ConfirmDialog from '../../shared/ConfirmDialog';
import UpdateConfirmModal, {
 type UpdateItem,
} from './UpdateConfirmModal';
import ServerTabCard from './ServerTabCard';
import ModpackInstallPanel from './ModpackInstallPanel';
import TabEmptyState from './TabEmptyState';
import TabHeader from './TabHeader';

// ── Animation Variants ──
const containerVariants = {
 hidden: { opacity: 0 },
 visible: {
 opacity: 1,
 transition: { staggerChildren: 0.04, delayChildren: 0.05 },
 },
};

const itemVariants: Variants = {
 hidden: { opacity: 0, y: 10 },
 visible: {
 opacity: 1,
 y: 0,
 transition: { type: 'spring', stiffness: 300, damping: 24 },
 },
};

/**
 * Provider logos are proxied through the node and 404 often; without a failure
 * state the browser paints a torn-page glyph. Fall back to the game tile.
 */
function ResultThumb({ src }: { src?: string }) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) {
    return (
      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-sm border border-border/50 bg-surface-2 text-muted-foreground">
        <Package className="h-4 w-4" />
      </div>
    );
  }
  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
      className="h-8 w-8 shrink-0 rounded-sm border border-border/50 object-cover"
    />
  );
}

const RESULTS_PER_PAGE = 12;

/**
 * Stable-first version pick — the single auto-pick rule.
 *
 * The detail picker pre-selects a version for the expanded project, and the
 * one-click Install on a result card must land on that same version without
 * the user opening the picker first (audit D5: installing a mod was 6 clicks).
 * Both paths call this, so "the version the picker would have chosen" and "the
 * version the quick install takes" cannot drift apart.
 *
 * Prefer a stable release, otherwise the first entry of the already
 * game-version-filtered, newest-first list.
 */
function pickPreferredVersionId(
  versionOptions: any[],
  fallbackOptions: any[] = [],
): string {
  const list = versionOptions.length ? versionOptions : fallbackOptions;
  if (!list.length) return '';
  const preferred =
    list.find((entry: any) => isStableRelease(entry)) ?? list[0];
  return normalizeVersionId(preferred) || '';
}

// ── Types ──
type ModManagerTarget = 'mods' | 'datapacks' | 'modpacks';
/** Empty string = provider default (relevance when searching, downloads when browsing). */
type ModManagerSort = '' | 'relevance' | 'downloads' | 'follows' | 'newest' | 'updated';
type ModManagerProviderOption = {
 key: string;
 providerId: string;
 game?: string;
 label: string;
 targets: ModManagerTarget[];
};

const defaultModManagerTargets: ModManagerTarget[] = [
 'mods',
 'datapacks',
 'modpacks',
];

const normalizeModManagerTarget = (
 value: unknown,
): ModManagerTarget | null => {
 if (typeof value !== 'string') return null;
 const normalized = value.trim().toLowerCase();
 if (
 normalized === 'mods' ||
 normalized === 'datapacks' ||
 normalized === 'modpacks'
 ) {
 return normalized;
 }
 return null;
};

const normalizeModManagerTargets = (value: unknown): ModManagerTarget[] => {
 if (!Array.isArray(value)) return [];
 const targets = value
 .map((entry) => normalizeModManagerTarget(entry))
 .filter((entry): entry is ModManagerTarget => Boolean(entry));
 return Array.from(new Set(targets));
};

interface Props {
 serverId: string | undefined;
 serverGameVersion?: string;
 modManagerConfig: any;
}

// ── Skeleton Loaders ──
function BrowseSkeleton() {
 return (
 <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
 {Array.from({ length: 6 }).map((_, i) => (
 <div
 key={i}
 className="rounded-sm border border-border/50 bg-card p-3"
 >
 <div className="flex gap-3">
 <Skeleton className="h-11 w-11 rounded-sm" />
 <div className="flex-1 space-y-2">
 <Skeleton className="h-4 w-3/5 rounded" />
 <Skeleton className="h-3 w-full rounded" />
 <Skeleton className="h-3 w-20 rounded" />
 </div>
 </div>
 </div>
 ))}
 </div>
 );
}

// ── Version Selector ──
function VersionSelector({
 versionOptions,
 selectedVersion,
 onVersionChange,
 isLoading,
 isError,
 onInstall,
 isInstalling,
}: {
 versionOptions: any[];
 selectedVersion: string;
 onVersionChange: (id: string) => void;
 isLoading: boolean;
 isError: boolean;
 onInstall: () => void;
 isInstalling: boolean;
}) {
 const { t } = useTranslation('server-tabs');
 return (
 <motion.div
 initial={{ height: 0, opacity: 0 }}
 animate={{ height: 'auto', opacity: 1 }}
 exit={{ height: 0, opacity: 0 }}
 transition={{ duration: 0.2, ease: 'easeInOut' }}
 className="overflow-hidden"
 >
 <div className="mt-3 space-y-2 border-t border-border/50 pt-3">
 <label className="type-overline">
 {t('tabs.mods.versionLabel')}
 </label>
 {isError && (
 <p className="text-mini text-danger">{t('tabs.mods.versionsFailed')}</p>
 )}
 {isError && versionOptions.length === 0 ? null : (
 <div className="flex items-end gap-2">
 <div className="relative flex-1">
 <select
 className="h-7 w-full appearance-none rounded-sm border border-border/60 bg-background/40 px-2 pr-8 text-mini text-foreground outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={selectedVersion}
 onChange={(event) => onVersionChange(event.target.value)}
 disabled={isLoading}
 >
 <option value="">
 {isLoading ? t('common:actions.loading') : t('tabs.mods.selectVersion')}
 </option>
 {versionOptions.map((version: any) => {
 const vid = normalizeVersionId(version);
 const vlabel = normalizeVersionLabel(version);
 if (!vid) return null;
 return (
 <option key={vid} value={String(vid)}>
 {vlabel}
 </option>
 );
 })}
 </select>
 <ChevronLeft className="pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -rotate-90 text-muted-foreground" />
 </div>
 <Button
 size="sm"
 disabled={!selectedVersion || isInstalling}
 onClick={onInstall}
 className="gap-1.5"
 >
 {isInstalling ? (
 <Loader2 className="h-3.5 w-3.5 animate-spin" />
 ) : (
 <Download className="h-3.5 w-3.5" />
 )}
 {isInstalling ? t('tabs.mods.installing') : t('tabs.mods.install')}
 </Button>
 </div>
 )}
 </div>
 </motion.div>
 );
}

// ── Main Component ──
export default function ServerModManagerTab({
 serverId,
 serverGameVersion,
 modManagerConfig,
}: Props) {
 const { t } = useTranslation('server-tabs');
 const queryClient = useQueryClient();
 // ── Provider options ──
 const modProviderOptions = useMemo<ModManagerProviderOption[]>(() => {
 const providers = Array.isArray(modManagerConfig?.providers)
 ? modManagerConfig.providers
 : [];
 const rootTargets = normalizeModManagerTargets(modManagerConfig?.targets);
 const fallbackTargets = rootTargets.length
 ? rootTargets
 : defaultModManagerTargets;
 return providers
 .map((entry: any, index: number) => {
 if (typeof entry === 'string') {
 const providerId = entry.trim().toLowerCase();
 if (!providerId) return null;
 const label = displayProviderName(providerId);
 return {
 key: `${providerId}::default::${index}`,
 providerId,
 label,
 targets: fallbackTargets,
 };
 }
 if (!entry || typeof entry !== 'object') return null;
 const provider = entry as ModManagerProviderObject;
 const providerIdRaw =
 typeof provider.id === 'string' ? provider.id : '';
 const providerId = providerIdRaw.trim().toLowerCase();
 if (!providerId) return null;
 const game =
 typeof provider.game === 'string' && provider.game.trim()
 ? provider.game.trim().toLowerCase()
 : undefined;
 const providerTargets = normalizeModManagerTargets(provider.targets);
 const label =
 typeof provider.label === 'string' && provider.label.trim()
 ? provider.label.trim()
 : `${displayProviderName(providerId)}${game ? ` (${titleCase(game)})` : ''}`;
 return {
 key: `${providerId}::${game || 'default'}::${index}`,
 providerId,
 game,
 label,
 targets: providerTargets.length
 ? providerTargets
 : fallbackTargets,
 };
 })
 .filter(
 (entry: ModManagerProviderOption | null): entry is ModManagerProviderOption => Boolean(entry),
 );
 }, [modManagerConfig]);

 const [modProviderKey, setModProviderKey] = useState('');
 // ── Provider key availability ──
 // Hide key-gated providers (Modrinth, CurseForge) whose key isn't configured —
 // selecting them would only produce 409 "API key not configured" errors.
 const {
 data: providerKeyStatus,
 isSuccess: keyStatusLoaded,
 isError: keyStatusUnavailable,
 } = useQuery({
 queryKey: qk.providerKeyStatus,
 queryFn: providerKeysApi.status,
 staleTime: 60_000,
 retry: 1,
 });
 const keyStatusSettled = keyStatusLoaded || keyStatusUnavailable;
 const availableModProviderOptions = useMemo(
 () =>
 modProviderOptions.filter((entry) =>
 providerKeyConfigured(entry.providerId, providerKeyStatus),
 ),
 [modProviderOptions, providerKeyStatus],
 );
 const selectedModProvider = useMemo(
 () =>
 availableModProviderOptions.find((entry) => entry.key === modProviderKey) ??
 availableModProviderOptions[0] ??
 null,
 [modProviderKey, availableModProviderOptions],
 );
 const modProvider = selectedModProvider?.providerId ?? '';
 const modProviderGame = selectedModProvider?.game;
 const modTargetOptions =
 selectedModProvider?.targets ?? defaultModManagerTargets;
 const supportsModLoaderFilter =
 !modProviderGame || modProviderGame === 'minecraft';

 // ── Browse state ──
 const [modQuery, setModQuery] = useState('');
 const [modTarget, setModTarget] = useState<ModManagerTarget>('mods');
 // Empty = any loader. Defaulting to Forge (as this used to) hid most
 // modpacks: of 843 Cobblemon packs, 674 are Fabric and only 45 Forge.
 const [modLoader, setModLoader] = useState('');
 const [modGameVersion, setModGameVersion] = useState('');
 const [modSort, setModSort] = useState<ModManagerSort>('');
 const [modCategories, setModCategories] = useState<string[]>([]);
 const [searchPage, setSearchPage] = useState(1);
 const [selectedProject, setSelectedProject] = useState<string | null>(null);
 const [selectedProjectName, setSelectedProjectName] = useState('');
 const [selectedVersion, setSelectedVersion] = useState('');
 const [modSubTab, setModSubTab] = useState<'browse' | 'installed' | 'modpack'>('browse');

 // ── Installed state ──
 const [selectedModFiles, setSelectedModFiles] = useState<Set<string>>(
 new Set(),
 );
 const [modInstalledSearch, setModInstalledSearch] = useState('');
 const [modInstalledSort, setModInstalledSort] = useState<
 'name' | 'size' | 'date'
 >('name');
 const [modInstalledFilter, setModInstalledFilter] = useState<
 'all' | 'updates' | 'tracked' | 'untracked'
 >('all');
 const [updateConfirmMods, setUpdateConfirmMods] = useState<UpdateItem[]>([]);
 const [pendingRemoveMods, setPendingRemoveMods] = useState<string[] | null>(null);
 const [isCheckingModUpdates, setIsCheckingModUpdates] = useState(false);
 const [isUpdatingMods, setIsUpdatingMods] = useState(false);

 // ── Sync ──
 // The following blocks use the React 19 "set state during render when an
 // input changes" pattern. The previous value is tracked via useState and
 // compared during render; when the tracked input differs, the dependent
 // state is updated and the tracker is moved forward. This replaces the
 // setState-in-useEffect anti-pattern flagged by react-hooks.
 const [prevProviderOptions, setPrevProviderOptions] = useState(availableModProviderOptions);
 if (availableModProviderOptions !== prevProviderOptions) {
 setPrevProviderOptions(availableModProviderOptions);
 if (availableModProviderOptions.length === 0) {
 if (modProviderKey) setModProviderKey('');
 } else {
 const hasSelected = availableModProviderOptions.some(
 (entry) => entry.key === modProviderKey,
 );
 if (!hasSelected) setModProviderKey(availableModProviderOptions[0].key);
 }
 }

 const [prevTargetOptions, setPrevTargetOptions] = useState(modTargetOptions);
 if (modTargetOptions !== prevTargetOptions) {
 setPrevTargetOptions(modTargetOptions);
 if (
 modTargetOptions.length > 0 &&
 !modTargetOptions.includes(modTarget)
 ) {
 setModTarget(modTargetOptions[0]);
 }
 }

 const [prevServerIdSync, setPrevServerIdSync] = useState(serverId);
 if (serverId !== prevServerIdSync) {
 setPrevServerIdSync(serverId);
 setModGameVersion('');
 }

 // The server's own version is offered as a placeholder, never applied
 // implicitly: filtering every search to it hid almost every modpack, which
 // track older Minecraft releases than the newest one.
 const detectedGameVersion = serverGameVersion?.trim() || '';

 // Typing must not fire one provider request per keystroke: Modrinth rate
 // limits, and a burst of 429s makes the whole search look broken.
 const debouncedModQuery = useDebounce(modQuery, 400);

 const filterKey = `${modProvider}|${modProviderGame ?? ''}|${debouncedModQuery}|${modTarget}|${modLoader}|${modGameVersion}|${modSort}|${modCategories.join(',')}`;
 const [prevFilterKey, setPrevFilterKey] = useState(filterKey);
 if (filterKey !== prevFilterKey) {
 setPrevFilterKey(filterKey);
 setSelectedProject(null);
 setSelectedVersion('');
 setSearchPage(1);
 }

 const [prevSelectedProject, setPrevSelectedProject] = useState<typeof selectedProject>(selectedProject);
 if (selectedProject !== prevSelectedProject) {
 setPrevSelectedProject(selectedProject);
 setSelectedVersion('');
 }

 // ── Queries ──
 const { data: modGameVersionTags } = useQuery({
 queryKey: qk.modManagerGameVersions(serverId ?? '', modProvider, modProviderGame ?? ''),
 queryFn: () => modManagerApi.gameVersions(serverId ?? '', modProvider, modProviderGame || undefined),
 enabled: Boolean(serverId && modProvider === 'modrinth'),
 staleTime: 10 * 60 * 1000,
 });

 const {
 data: modSearchResults,
 isLoading: modSearchLoading,
 isError: modSearchError,
 error: modSearchErrorDetail,
 } = useQuery({
 queryKey: qk.modManagerSearch(
 serverId ?? '',
 modProvider,
 debouncedModQuery.trim(),
 modGameVersion.trim(),
 searchPage,
 {
 target: modTarget,
 loader: supportsModLoaderFilter ? modLoader : undefined,
 sort: modSort || undefined,
 categories: modCategories.length ? modCategories : undefined,
 },
 ),
 queryFn: () =>
 modManagerApi.search(serverId ?? '', {
 provider: modProvider,
 game: modProviderGame,
 target: modTarget,
 query: debouncedModQuery.trim() || undefined,
 loader: supportsModLoaderFilter ? modLoader : undefined,
 gameVersion: modGameVersion.trim() || undefined,
 sort: modSort || undefined,
 categories: modCategories.length ? modCategories : undefined,
 page: searchPage,
 }),
 // Wait for key status to settle and for a provider to be available, so a
 // hidden default never fires a doomed 409 request.
 enabled:
 Boolean(serverId && modProvider) &&
 keyStatusSettled &&
 availableModProviderOptions.length > 0,
 });

 const { data: modCategoryOptions = [] } = useQuery({
 queryKey: qk.modManagerCategories(serverId ?? '', modProvider, modProviderGame ?? '', modTarget),
 queryFn: () =>
 modManagerApi.categories(serverId ?? '', {
 provider: modProvider,
 game: modProviderGame,
 target: modTarget,
 }),
 enabled: Boolean(serverId && modProvider === 'modrinth'),
 staleTime: 30 * 60 * 1000,
 });

 const {
 data: modVersions,
 isLoading: modVersionsLoading,
 isError: modVersionsError,
 } = useQuery({
 queryKey: qk.modManagerVersions(serverId ?? '', modProvider, modProviderGame ?? '', selectedProject ?? '', 1),
 queryFn: () =>
 modManagerApi.versions(serverId ?? '', {
 provider: modProvider,
 game: modProviderGame,
 projectId: selectedProject ?? '',
 }),
 enabled: Boolean(serverId && modProvider && selectedProject),
 });

 // P1-24: install/uninstall/update complete via SSE — poll only during outages.
 const installedOutagePoll = useStreamAwareInterval(60_000);
 const {
 data: installedMods = [],
 refetch: refetchInstalledMods,
 } = useQuery({
 queryKey: qk.modManagerInstalled(serverId ?? '', modTarget),
 queryFn: () => modManagerApi.installed(serverId ?? '', modTarget),
 enabled: Boolean(serverId && modManagerConfig),
 staleTime: 300_000,
 refetchInterval: installedOutagePoll, // install/uninstall/update complete via SSE
 refetchIntervalInBackground: false,
 });

 // Audit D13: the count used to be reachable only from Mods → Installed. One
 // shared query now feeds the header badge and the page tab bar, which reads
 // the same key with `enabled: false` (no request of its own).
 const modUpdatesSummary = useModUpdatesSummary(serverId, installedMods.length);

 // ── Mutations ──
 const uninstallModMutation = useMutation({
 mutationFn: (filename: string) =>
 modManagerApi.uninstall(serverId!, filename, modTarget),
 onSuccess: () => notifySuccess(t('tabs.mods.removed')),
 onSettled: () => {
 queryClient.invalidateQueries({ queryKey: qk.modManagerInstalled(serverId ?? '', modTarget) });
 },
 onError: (error: unknown) => {
 // Pass the error object: extracting .error dropped the backend code and
 // the field details, so a validation failure showed only a summary line.
 notifyError(error, t('tabs.mods.removeFailed'));
 },
 });

 const installModMutation = useMutation({
 mutationFn: (payload: {
 projectId: string;
 projectName?: string;
 versionId: string;
 }) => {
 if (!serverId || !payload.projectId || !payload.versionId) {
 reportSystemError({ level: 'error', component: 'ServerModManagerTab', message: 'Missing mod selection', metadata: { context: 'install mod mutation' } });
 throw new Error(t('tabs.mods.missingSelection'));
 }
 return modManagerApi.install(serverId, {
 provider: modProvider,
 game: modProviderGame,
 projectId: payload.projectId,
 versionId: payload.versionId,
 target: modTarget,
 projectName: payload.projectName || undefined,
 });
 },
 onSuccess: () => notifySuccess(t('tabs.mods.installedSuccess')),
 onSettled: () => {
 queryClient.invalidateQueries({ queryKey: qk.modManagerInstalled(serverId ?? '', modTarget) });
 },
 onError: (error: unknown) => {
 notifyError(error, t('tabs.mods.installFailed'));
 },
 });

 // ── One-click install (audit D5) ──
 // The result card installs the version the expanded picker would have
 // pre-selected, so a user who wants the stable release never has to open the
 // picker. `quickInstallProject` is the project id whose card is busy; it is
 // also what disables the other cards' buttons while the request is in flight.
 const [quickInstallProject, setQuickInstallProject] = useState<string | null>(null);

 const handleQuickInstall = useCallback(
 async (projectId: string, title: string) => {
 if (!serverId || !projectId || quickInstallProject) return;
 setQuickInstallProject(projectId);
 let versionId = '';
 try {
 // Same query the picker uses, so an already-expanded card costs no
 // extra provider call and a fresh card costs exactly one.
 const versionsPayload = await queryClient.fetchQuery({
 queryKey: qk.modManagerVersions(serverId, modProvider, modProviderGame ?? '', projectId, 1),
 queryFn: () =>
 modManagerApi.versions(serverId ?? '', {
 provider: modProvider,
 game: modProviderGame,
 projectId,
 }),
 });
 const raw = Array.isArray((versionsPayload as any)?.data)
 ? (versionsPayload as any).data
 : Array.isArray(versionsPayload)
 ? (versionsPayload as any)
 : [];
 const options = filterAndSortVersions(raw, modGameVersion);
 versionId = pickPreferredVersionId(options, raw);
 } catch {
 setQuickInstallProject(null);
 notifyError(t('tabs.mods.versionsFailed'));
 return;
 }
 if (!versionId) {
 setQuickInstallProject(null);
 notifyError(t('tabs.mods.noVersions'));
 return;
 }
 try {
 await installModMutation.mutateAsync({
 projectId,
 projectName: title,
 versionId,
 });
 } catch {
 // installModMutation.onError already surfaced the failure to the user.
 } finally {
 setQuickInstallProject(null);
 }
 },
 [
 serverId,
 quickInstallProject,
 queryClient,
 modProvider,
 modProviderGame,
 modGameVersion,
 installModMutation,
 t,
 ],
 );

 // ── Derived data ──
 const modResults = useMemo(() => {
 if (!modSearchResults) return [];
 if (Array.isArray(modSearchResults.hits)) return modSearchResults.hits;
 if (Array.isArray(modSearchResults.data)) return modSearchResults.data;
 return [];
 }, [modSearchResults]);

 const totalHits = (modSearchResults as any)?.total_hits ?? modResults.length;
 const totalPages = Math.max(1, Math.ceil(totalHits / RESULTS_PER_PAGE));

 const modVersionOptions = useMemo(() => {
 if (!modVersions) return [];
 const raw = Array.isArray(modVersions.data)
 ? modVersions.data
 : Array.isArray(modVersions)
 ? modVersions
 : [];
 return filterAndSortVersions(raw, modGameVersion);
 }, [modGameVersion, modVersions]);

 const filteredInstalledMods = useMemo(() => {
 let list = [...installedMods];
 if (modInstalledSearch) {
 const q = modInstalledSearch.toLowerCase();
 list = list.filter(
 (m: any) => (m.projectName || m.name).toLowerCase().includes(q),
 );
 }
 if (modInstalledFilter === 'updates')
 list = list.filter((m: any) => m.hasUpdate);
 else if (modInstalledFilter === 'tracked')
 list = list.filter((m: any) => m.provider);
 else if (modInstalledFilter === 'untracked')
 list = list.filter((m: any) => !m.provider);
 list.sort((a: any, b: any) => {
 if (modInstalledSort === 'size') return b.size - a.size;
 if (modInstalledSort === 'date')
 return (
 new Date(b.modifiedAt || 0).getTime() -
 new Date(a.modifiedAt || 0).getTime()
 );
 return (a.projectName || a.name).localeCompare(b.projectName || b.name);
 });
 return list;
 }, [installedMods, modInstalledSearch, modInstalledFilter, modInstalledSort]);

 const modsWithUpdates = installedMods.filter((m: any) => m.hasUpdate);
 const modsWithUpdatesSelected = modsWithUpdates.filter((m: any) =>
 selectedModFiles.has(m.name),
 );
 // The badge reads the shared summary (D13) but never shrinks while that check
 // is in flight: the installed list already knows which files have updates.
 const updatesBadgeCount = Math.max(
 modUpdatesSummary.updates,
 modsWithUpdates.length,
 );

 // Auto-select stable version
 const [prevAutoVersion, setPrevAutoVersion] = useState({
 options: modVersionOptions,
 project: selectedProject,
 version: selectedVersion,
 });
 if (
 modVersionOptions !== prevAutoVersion.options ||
 selectedProject !== prevAutoVersion.project ||
 selectedVersion !== prevAutoVersion.version
 ) {
 setPrevAutoVersion({
 options: modVersionOptions,
 project: selectedProject,
 version: selectedVersion,
 });
 if (selectedProject) {
 if (modVersionOptions.length === 0) {
 if (selectedVersion) setSelectedVersion('');
 } else if (
 !(
 selectedVersion &&
 modVersionOptions.some(
 (entry: any) => normalizeVersionId(entry) === selectedVersion,
 )
 )
 ) {
 const preferredId = pickPreferredVersionId(modVersionOptions);
 if (preferredId && preferredId !== selectedVersion) {
 setSelectedVersion(preferredId);
 }
 }
 }
 }

 // ── Handlers ──
 const handleSearch = useCallback(() => {
 setSearchPage(1);
 }, []);

 const handleUpdateMods = async () => {
 if (!serverId) return;
 setIsUpdatingMods(true);
 try {
 const filenames = updateConfirmMods.map((m) => m.name);
 const results = await modManagerApi.update(serverId, filenames);
 const succeeded = results.filter((r) => r.success).length;
 const failed = results.filter((r) => !r.success).length;
 if (failed > 0)
 notifyError(
 t('tabs.mods.updateSomeFailed', { count: failed }),
 );
 if (succeeded > 0)
 notifySuccess(
 t('tabs.mods.updateSomeSucceeded', { count: succeeded }),
 );
 refetchInstalledMods();
 setUpdateConfirmMods([]);
 } catch {
 notifyError(t('tabs.mods.updateFailed'));
 } finally {
 setIsUpdatingMods(false);
 }
 };

 const handleCheckUpdates = async () => {
 if (!serverId) return;
 setIsCheckingModUpdates(true);
 try {
 const result = await modManagerApi.checkUpdates(serverId);
 // Seed the shared summary so the tab-bar badge reflects this fresh check
 // without a second provider round-trip.
 queryClient.setQueryData(qk.modUpdatesSummary(serverId), {
 updates: result.updatesAvailable ?? 0,
 });
 refetchInstalledMods();
 if (result.updatesAvailable > 0) {
 notifySuccess(
 t('tabs.mods.updatesAvailable', { count: result.updatesAvailable }),
 );
 } else {
 notifySuccess(t('tabs.mods.allUpToDate'));
 }
 } catch {
 notifyError(t('tabs.mods.checkUpdatesFailed'));
 } finally {
 setIsCheckingModUpdates(false);
 }
 };

 // ── Guard ──
 if (!modManagerConfig) {
 return (
 <div className="space-y-4">
 <TabHeader
 icon={Package}
 title={t('tabs.mods.title')}
 description={t('tabs.mods.description')}
 />
 <ServerTabCard>
 <TabEmptyState
 title={t('tabs.mods.unavailableTitle')}
 description={t('tabs.mods.unavailableDescription')}
 />
 </ServerTabCard>
 </div>
 );
 }

 return (
 <motion.div
 variants={containerVariants}
 initial="hidden"
 animate="visible"
 className="space-y-5"
 >
 {/* ── Header ── */}
 <motion.div variants={itemVariants}>
 <TabHeader
 icon={Package}
 title={t('tabs.mods.title')}
 description={t('tabs.mods.description')}
 actions={(
 <div className="flex items-center gap-2">
 {installedMods.length > 0 && (
 <Badge variant="outline" className="h-7 gap-1.5 px-2.5 text-mini">
 <Package className="h-2.5 w-2.5" />
 {t('tabs.mods.installedCount', { count: installedMods.length })}
 </Badge>
 )}
 {updatesBadgeCount > 0 && (
 <Badge variant="warning" className="h-7 gap-1.5 px-2.5 text-mini">
 <ArrowUpCircle className="h-2.5 w-2.5" />
 {t('tabs.mods.updatesBadge', { count: updatesBadgeCount })}
 </Badge>
 )}
 </div>
 )}
 />
 </motion.div>

 {/* ── Sub-tab toggle ── */}
 <motion.div variants={itemVariants} className="flex items-center gap-1 rounded-sm border border-border bg-card p-1">
 {(modTargetOptions.includes('modpacks')
 ? (['browse', 'installed', 'modpack'] as const)
 : (['browse', 'installed'] as const)
 ).map((tab) => (
 <button
 key={tab}
 type="button"
 className={`relative flex h-7 items-center gap-2 rounded-sm px-3 text-mini font-semibold transition-colors ${
 modSubTab === tab
 ? 'bg-primary text-primary-foreground'
 : 'text-muted-foreground hover:text-foreground'
 }`}
 onClick={() => {
 setModSubTab(tab);
 if (tab === 'installed') refetchInstalledMods();
 }}
 >
 {tab === 'browse'
 ? t('tabs.mods.tabBrowse')
 : tab === 'installed'
 ? t('tabs.mods.tabInstalled')
 : t('tabs.mods.tabModpack')}
 {tab === 'installed' && installedMods.length > 0 && (
 <span className={`inline-flex h-4 min-w-4 items-center justify-center rounded-sm px-1 text-micro ${
 modSubTab === 'installed' ? 'bg-primary-foreground/20' : 'bg-surface-2'
 }`}>
 {installedMods.length}
 </span>
 )}
 </button>
 ))}
 </motion.div>

 {/* ═══════════════════════════════════════════════════════════════ */}
 {/* BROWSE TAB */}
 {/* ═══════════════════════════════════════════════════════════════ */}
 <div
 style={{ display: modSubTab === 'browse' ? 'contents' : 'none' }}
 className="space-y-4"
 >
 {/* ── Filters ── */}
 <motion.div
 variants={itemVariants}
 className="flex flex-wrap items-center gap-2.5 rounded-sm border border-border/50 bg-card p-3"
 >
 {/* Search */}
 <div className="relative min-w-[200px] flex-1 max-w-sm">
 <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
 <Input
 value={modQuery}
 onChange={(e) => setModQuery(e.target.value)}
 onKeyDown={(e) => {
 if (e.key === 'Enter') handleSearch();
 }}
 placeholder={t('tabs.mods.searchPlaceholder')}
 className="pl-9"
 />
 </div>

 {/* Provider */}
 {availableModProviderOptions.length > 0 && (
 <select
 aria-label={t('tabs.mods.providerLabel')}
 className="h-7 rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={selectedModProvider?.key ?? ''}
 onChange={(e) => setModProviderKey(e.target.value)}
 >
 {availableModProviderOptions.map((providerEntry) => (
 <option key={providerEntry.key} value={providerEntry.key}>
 {providerEntry.label}
 </option>
 ))}
 </select>
 )}

 {/* Loader */}
 {supportsModLoaderFilter ? (
 <select
 aria-label={t('tabs.mods.loaderLabel')}
 className="h-7 rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={modLoader}
 onChange={(e) => setModLoader(e.target.value)}
 >
 <option value="">{t('tabs.mods.loaderAny')}</option>
 <option value="forge">Forge</option>
 <option value="neoforge">NeoForge</option>
 <option value="fabric">Fabric</option>
 <option value="quilt">Quilt</option>
 </select>
 ) : null}

 {/* Target */}
 <select
 aria-label={t('tabs.mods.targetLabel')}
 className="h-7 rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={modTarget}
 onChange={(e) =>
 setModTarget(e.target.value as ModManagerTarget)
 }
 >
 {modTargetOptions.map((target) => (
 <option key={target} value={target}>
 {target === 'mods'
 ? t('tabs.mods.target.mods')
 : target === 'datapacks'
 ? t('tabs.mods.target.datapacks')
 : t('tabs.mods.target.modpacks')}
 </option>
 ))}
 </select>

 {/* Game version */}
 <div className="relative">
 <Input
 value={modGameVersion}
 onChange={(e) => setModGameVersion(e.target.value)}
 placeholder={
 detectedGameVersion
 ? t('tabs.mods.gameVersionDetected', { version: detectedGameVersion })
 : t('tabs.mods.gameVersionPlaceholder')
 }
 title={t('tabs.mods.gameVersionHint')}
 className="w-40"
 list="mod-game-version-tags"
 />
 {modProvider === 'modrinth' && modGameVersionTags && modGameVersionTags.length > 0 && (
 <datalist id="mod-game-version-tags">
 <option value="latest" />
 {modGameVersionTags.slice(0, 30).map((v) => (
 <option key={v} value={v} />
 ))}
 </datalist>
 )}
 </div>

 {/* Sort */}
 <select
 aria-label={t('tabs.mods.sortLabel')}
 className="h-7 rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={modSort}
 onChange={(e) => setModSort(e.target.value as ModManagerSort)}
 >
 <option value="">{t('tabs.mods.sortOption.default')}</option>
 <option value="downloads">{t('tabs.mods.sortOption.downloads')}</option>
 <option value="follows">{t('tabs.mods.sortOption.follows')}</option>
 <option value="newest">{t('tabs.mods.sortOption.newest')}</option>
 <option value="updated">{t('tabs.mods.sortOption.updated')}</option>
 <option value="relevance">{t('tabs.mods.sortOption.relevance')}</option>
 </select>

 {/* Categories (Modrinth publishes the taxonomy; other providers return none) */}
 {modCategoryOptions.length > 0 && (
 <select
 aria-label={t('tabs.mods.categoryLabel')}
 className="h-7 max-w-44 rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={modCategories[0] ?? ''}
 onChange={(e) => setModCategories(e.target.value ? [e.target.value] : [])}
 >
 <option value="">{t('tabs.mods.categoryAny')}</option>
 {modCategoryOptions.map((category) => (
 <option key={category.name} value={category.name}>
 {category.name}
 </option>
 ))}
 </select>
 )}

 {/* Search button */}
 <Button
 size="sm"
 onClick={handleSearch}
 disabled={modSearchLoading}
 className="gap-1.5"
 >
 {modSearchLoading ? (
 <Loader2 className="h-3.5 w-3.5 animate-spin" />
 ) : (
 <Search className="h-3.5 w-3.5" />
 )}
 {t('common:actions.search')}
 </Button>
 </motion.div>

 {/* ── Results area ── */}
 {availableModProviderOptions.length === 0 ? (
 <motion.div variants={itemVariants}>
 <EmptyState
 title={t('tabs.mods.noProvidersTitle')}
 description={t('tabs.mods.noProvidersDescription')}
 />
 </motion.div>
 ) : modSearchLoading ? (
 <BrowseSkeleton />
 ) : modSearchError ? (
 <motion.div
 variants={itemVariants}
 className="rounded-sm border border-danger/30 bg-danger-muted p-4 text-sm text-danger"
 >
 {(() => {
 const err: any = modSearchErrorDetail;
 const status = err?.response?.status ?? err?.status;
 const detail =
 err?.response?.data?.error ||
 err?.response?.data?.message ||
 err?.message;
 if (status === 409) {
 return (
 detail ||
 t('tabs.mods.providerKeyMissing')
 );
 }
 if (detail) {
 return t('tabs.mods.searchFailed', {
 status: status ? t('tabs.mods.searchFailedStatus', { status }) : '',
 detail: String(detail).slice(0, 200),
 });
 }
 return t('tabs.mods.searchResultsFailed');
 })()}
 </motion.div>
 ) : modResults.length === 0 ? (
 <motion.div variants={itemVariants}>
 <EmptyState
 title={t('tabs.mods.noResultsTitle')}
 description={
 modQuery.trim()
 ? t('tabs.mods.noResultsFiltered')
 : t('tabs.mods.noResultsEmpty')
 }
 />
 </motion.div>
 ) : (
 <>
 {/* Results count + pagination */}
 <motion.div
 variants={itemVariants}
 className="flex items-center justify-between"
 >
 <span className="type-meta">
 {t('tabs.mods.resultCount', { count: totalHits, formatted: formatNumber(totalHits) })}
 {totalHits > RESULTS_PER_PAGE && (
 <> · {t('tabs.mods.pageOf', { page: searchPage, total: totalPages })}</>
 )}
 </span>
 {totalHits > RESULTS_PER_PAGE && (
 <div className="flex items-center gap-1">
 <Button
 variant="ghost"
 size="icon"
 className="h-7 w-7"
 aria-label={t('common:actions.previous')}
 title={t('common:actions.previous')}
 disabled={searchPage <= 1}
 onClick={() => setSearchPage((p) => Math.max(1, p - 1))}
 >
 <ChevronLeft className="h-4 w-4" />
 </Button>
 <span className="min-w-[4rem] text-center type-numeric text-mini text-muted-foreground">
 {searchPage} / {totalPages}
 </span>
 <Button
 variant="ghost"
 size="icon"
 className="h-7 w-7"
 aria-label={t('common:actions.next')}
 title={t('common:actions.next')}
 disabled={searchPage >= totalPages}
 onClick={() => setSearchPage((p) => Math.min(totalPages, p + 1))}
 >
 <ChevronRight className="h-4 w-4" />
 </Button>
 </div>
 )}
 </motion.div>

 {/* Result cards */}
 <motion.div
 variants={containerVariants}
 initial="hidden"
 animate="visible"
 className="deck-rows"
 >
 {modResults.map((entry: any) => {
 const id =
 entry.project_id ||
 entry.id ||
 entry.modId ||
 entry.slug ||
 entry.name;
 const title =
 entry.title || entry.name || entry.slug || t('tabs.mods.untitled');
 const summary =
 entry.description || entry.summary || entry.excerpt || '';
 const isActive = selectedProject === String(id);
 const imageUrl =
 modProvider === 'modrinth'
 ? entry.icon_url
 : entry.logo?.thumbnailUrl || entry.logo?.url;
 const downloads =
 entry.downloads ?? entry.downloadCount ?? 0;
 const providerLabel =
 selectedModProvider?.label ||
 displayProviderName(modProvider || t('tabs.mods.providerFallback'));
 let externalUrl = '';
 if (modProvider === 'modrinth') {
 const slug =
 entry.slug || entry.project_id || entry.id;
 const projectType = entry.project_type || 'project';
 externalUrl = slug
 ? `https://modrinth.com/${projectType}/${slug}`
 : '';
 } else {
 externalUrl = entry.links?.websiteUrl || '';
 if (!externalUrl) {
 const slug = entry.slug || entry.id;
 const gamePath = modProviderGame || 'minecraft';
 const classPath =
 gamePath === 'hytale'
 ? 'mods'
 : modTarget === 'modpacks'
 ? 'modpacks'
 : modTarget === 'datapacks'
 ? 'data-packs'
 : 'mc-mods';
 externalUrl = slug
 ? `https://www.curseforge.com/${gamePath}/${classPath}/${slug}`
 : '';
 }
 }

 return (
 <div
 key={String(id)}
 className={`group relative cursor-pointer px-3 py-2.5 transition-colors ${
 isActive ? 'bg-primary-muted/40' : ''
 }`}
 onClick={() => {
 setSelectedProject(isActive ? null : String(id));
 setSelectedProjectName(title);
 }}
 >
 <div className="flex gap-3">
 <ResultThumb src={typeof imageUrl === 'string' ? imageUrl : undefined} />
 <div className="min-w-0 flex-1">
 <div className="flex items-start justify-between gap-2">
 <span className="truncate text-sm font-semibold text-foreground">
 {title}
 </span>
 {externalUrl && (
 <a
 href={externalUrl}
 target="_blank"
 rel="noreferrer"
 onClick={(e) => e.stopPropagation()}
 className="shrink-0 rounded-sm p-0.5 opacity-0 transition-colors hover:bg-surface-2 group-hover:opacity-100"
 title={`View on ${providerLabel}`}
 >
 <ExternalLink className="h-3.5 w-3.5 text-muted-foreground hover:text-primary" />
 </a>
 )}
 </div>
 {summary && (
 <p className="mt-0.5 line-clamp-2 type-meta leading-relaxed">
 {summary}
 </p>
 )}
 <div className="mt-1.5 flex items-center gap-2">
 {downloads > 0 && (
 <div className="flex items-center gap-1 type-numeric text-mini text-muted-foreground">
 <Download className="h-3 w-3" />
 {formatDownloadCount(downloads)}
 </div>
 )}
 {/* One-click install of the version the picker would pre-select
 (audit D5). The picker below stays for choosing another one. */}
 <Button
 variant="outline"
 size="sm"
 className="ml-auto h-6 shrink-0 gap-1 px-2 text-mini"
 title={t('tabs.mods.quickInstallLabel', { name: title })}
 aria-label={t('tabs.mods.quickInstallLabel', { name: title })}
 disabled={quickInstallProject !== null}
 onClick={(event) => {
 event.stopPropagation();
 void handleQuickInstall(String(id), title);
 }}
 >
 {quickInstallProject === String(id) ? (
 <Loader2 className="h-3 w-3 animate-spin" />
 ) : (
 <Download className="h-3 w-3" />
 )}
 {quickInstallProject === String(id)
 ? t('tabs.mods.installing')
 : t('tabs.mods.install')}
 </Button>
 </div>
 </div>
 </div>

 {/* Expanded version selector */}
 <AnimatePresence>
 {isActive && (
 <VersionSelector
 versionOptions={modVersionOptions}
 selectedVersion={selectedVersion}
 onVersionChange={setSelectedVersion}
 isLoading={modVersionsLoading}
 isError={modVersionsError}
 onInstall={() => {
 if (!selectedProject || !selectedVersion) return;
 installModMutation.mutate({
 projectId: selectedProject,
 projectName: selectedProjectName,
 versionId: selectedVersion,
 });
 }}
 isInstalling={installModMutation.isPending && quickInstallProject === null}
 />
 )}
 </AnimatePresence>
 </div>
 );
 })}
 </motion.div>

 {/* Bottom pagination */}
 {totalHits > RESULTS_PER_PAGE && (
 <motion.div
 variants={itemVariants}
 className="flex items-center justify-center gap-2 pt-2"
 >
 <Button
 variant="outline"
 size="sm"
 disabled={searchPage <= 1}
 onClick={() => setSearchPage((p) => Math.max(1, p - 1))}
 className="gap-1.5"
 >
 <ChevronLeft className="h-3.5 w-3.5" />
 {t('tabs.mods.previous')}
 </Button>
 <div className="flex items-center gap-1">
 {Array.from(
 { length: Math.min(totalPages, 5) },
 (_, i) => {
 let pageNum: number;
 if (totalPages <= 5) {
 pageNum = i + 1;
 } else if (searchPage <= 3) {
 pageNum = i + 1;
 } else if (searchPage >= totalPages - 2) {
 pageNum = totalPages - 4 + i;
 } else {
 pageNum = searchPage - 2 + i;
 }
 return (
 <button
 key={pageNum}
 type="button"
 className={`h-7 min-w-7 rounded-sm px-2 text-mini font-medium transition-colors ${
 searchPage === pageNum
 ? 'bg-primary text-primary-foreground'
 : 'text-muted-foreground hover:bg-surface-2 hover:text-foreground'
 }`}
 onClick={() => setSearchPage(pageNum)}
 >
 {pageNum}
 </button>
 );
 },
 )}
 </div>
 <Button
 variant="outline"
 size="sm"
 disabled={searchPage >= totalPages}
 onClick={() => setSearchPage((p) => Math.min(totalPages, p + 1))}
 className="gap-1.5"
 >
 {t('common:actions.next')}
 <ChevronRight className="h-3.5 w-3.5" />
 </Button>
 </motion.div>
 )}
 </>
 )}
 </div>

 {/* ═══════════════════════════════════════════════════════════════ */}
 {/* MODPACK TAB */}
 {/* ═══════════════════════════════════════════════════════════════ */}
 <div
 style={{ display: modSubTab === 'modpack' ? 'contents' : 'none' }}
 className="space-y-3"
 >
 <ServerTabCard>
 <ModpackInstallPanel
 serverId={serverId!}
 onInstalled={() => {
 queryClient.invalidateQueries({ queryKey: qk.modManagerInstalled(serverId ?? '', 'mods') });
 }}
 />
 </ServerTabCard>
 </div>

 {/* ═══════════════════════════════════════════════════════════════ */}
 {/* INSTALLED TAB */}
 {/* ═══════════════════════════════════════════════════════════════ */}
 <div
 style={{ display: modSubTab === 'installed' ? 'contents' : 'none' }}
 className="space-y-3"
 >
 {/* ── Toolbar ── */}
 <motion.div
 variants={itemVariants}
 className="flex flex-wrap items-center gap-2.5"
 >
 <div className="relative min-w-[200px] flex-1 max-w-sm">
 <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
 <Input
 value={modInstalledSearch}
 onChange={(e) => setModInstalledSearch(e.target.value)}
 placeholder={t('tabs.mods.searchInstalledPlaceholder')}
 className="pl-9"
 />
 </div>

 <select
 className="h-7 rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={modInstalledFilter}
 onChange={(e) =>
 setModInstalledFilter(
 e.target.value as typeof modInstalledFilter,
 )
 }
 >
 <option value="all">{t('tabs.mods.filter.all')}</option>
 <option value="updates">{t('tabs.mods.filter.updates')}</option>
 <option value="tracked">{t('tabs.mods.filter.tracked')}</option>
 <option value="untracked">{t('tabs.mods.filter.untracked')}</option>
 </select>

 <select
 className="h-7 rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={modInstalledSort}
 onChange={(e) =>
 setModInstalledSort(
 e.target.value as typeof modInstalledSort,
 )
 }
 >
 <option value="name">{t('tabs.mods.sort.name')}</option>
 <option value="size">{t('tabs.mods.sort.size')}</option>
 <option value="date">{t('tabs.mods.sort.date')}</option>
 </select>

 <div className="ml-auto flex items-center gap-1.5">
 {modsWithUpdates.length > 0 && (
 <Button
 variant="outline"
 size="sm"
 className="gap-1.5 border-warning/30 text-warning hover:bg-warning/10 hover:text-warning"
 disabled={isUpdatingMods}
 onClick={() => {
 const modsToUpdate =
 modsWithUpdatesSelected.length > 0
 ? modsWithUpdatesSelected
 : modsWithUpdates;
 if (!modsToUpdate.length) return;
 setUpdateConfirmMods(
 modsToUpdate.map((m: any) => ({
 name: m.name,
 currentVersion: m.versionId || 'unknown',
 latestVersion:
 m.latestVersionName ||
 m.latestVersionId ||
 'latest',
 })),
 );
 }}
 >
 <ArrowUpCircle className="h-3.5 w-3.5" />
 {t('tabs.mods.update')}
 {modsWithUpdatesSelected.length > 0
 ? t('tabs.mods.updateSelectedCount', { count: modsWithUpdatesSelected.length })
 : t('tabs.mods.updateAllCount', { count: modsWithUpdates.length })}
 </Button>
 )}

 {selectedModFiles.size > 0 && (
 <Button
 variant="outline"
 size="sm"
 className="gap-1.5 border-danger/30 text-danger hover:bg-danger/10 hover:text-danger"
 onClick={() => {
 setPendingRemoveMods(Array.from(selectedModFiles));
 }}
 >
 <Trash2 className="h-3.5 w-3.5" />
 {t('tabs.mods.removeSelected', { count: selectedModFiles.size })}
 </Button>
 )}

 <Button
 variant="ghost"
 size="sm"
 disabled={isCheckingModUpdates}
 onClick={handleCheckUpdates}
 className="gap-1.5"
 >
 {isCheckingModUpdates ? (
 <Loader2 className="h-3.5 w-3.5 animate-spin" />
 ) : (
 <RefreshCw className="h-3.5 w-3.5" />
 )}
 {t('tabs.mods.checkUpdates')}
 </Button>
 </div>
 </motion.div>

 {/* Count bar */}
 <motion.div
 variants={itemVariants}
 className="flex items-center justify-between px-1"
 >
 <div className="flex items-center gap-2">
 <select
 className="h-7 rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={modTarget}
 onChange={(e) =>
 setModTarget(e.target.value as ModManagerTarget)
 }
 >
 {modTargetOptions.map((target) => (
 <option key={target} value={target}>
 {target === 'mods'
 ? t('tabs.mods.target.mods')
 : target === 'datapacks'
 ? t('tabs.mods.target.datapacks')
 : t('tabs.mods.target.modpacks')}
 </option>
 ))}
 </select>
 <span className="type-meta">
 {filteredInstalledMods.length}
 {filteredInstalledMods.length !== installedMods.length
 ? t('tabs.mods.filteredOf', { total: installedMods.length })
 : ''}{' '}
 {t('tabs.mods.fileCount', { count: installedMods.length })}
 </span>
 </div>
 {filteredInstalledMods.length > 0 && (
 <button
 type="button"
 className="text-mini text-muted-foreground transition-colors hover:text-foreground"
 onClick={() => {
 if (
 selectedModFiles.size ===
 filteredInstalledMods.length
 ) {
 setSelectedModFiles(new Set());
 } else {
 setSelectedModFiles(
 new Set(filteredInstalledMods.map((m: any) => m.name)),
 );
 }
 }}
 >
 {selectedModFiles.size ===
 filteredInstalledMods.length &&
 selectedModFiles.size > 0
 ? t('tabs.mods.deselectAll')
 : t('tabs.mods.selectAll')}
 </button>
 )}
 </motion.div>

 {/* ── Mod list ── */}
 {filteredInstalledMods.length === 0 ? (
 <motion.div variants={itemVariants}>
 <EmptyState
 title={
 modInstalledSearch || modInstalledFilter !== 'all'
 ? t('tabs.mods.noMatching')
 : modTarget === 'mods'
 ? t('tabs.mods.noneInstalledMods')
 : modTarget === 'datapacks'
 ? t('tabs.mods.noneInstalledDatapacks')
 : t('tabs.mods.noneInstalledModpacks')
 }
 description={
 modInstalledSearch || modInstalledFilter !== 'all'
 ? t('tabs.mods.adjustFilters')
 : t('tabs.mods.installHint')
 }
 />
 </motion.div>
 ) : (
 <motion.div
 variants={containerVariants}
 initial="hidden"
 animate="visible"
 className="overflow-hidden rounded-sm border border-border/50 bg-card"
 >
 <AnimatePresence>
 {filteredInstalledMods.map((mod: any) => {
 const isSelected = selectedModFiles.has(mod.name);
 return (
 <motion.div
 key={mod.name}
 variants={itemVariants}
 layout
 className={`group flex items-center gap-3 border-b border-border/50 px-4 py-3 transition-colors last:border-0 ${
 isSelected
 ? 'bg-primary-500/5'
 : 'hover:bg-surface-2/60'
 }`}
 >
 {/* Checkbox */}
 <button
 type="button"
 className="shrink-0 rounded-sm transition-colors hover:bg-surface-2"
 onClick={() => {
 const next = new Set(selectedModFiles);
 if (isSelected) next.delete(mod.name);
 else next.add(mod.name);
 setSelectedModFiles(next);
 }}
 >
 <div
 className={`flex h-4 w-4 items-center justify-center rounded border transition-colors ${
 isSelected
 ? 'border-primary bg-primary text-primary-foreground'
 : 'border-border bg-background group-hover:border-primary/40'
 }`}
 >
 {isSelected && (
 <svg
 className="h-3 w-3"
 viewBox="0 0 12 12"
 fill="none"
 >
 <path
 d="M2.5 6L5 8.5L9.5 3.5"
 stroke="currentColor"
 strokeWidth="1.5"
 strokeLinecap="round"
 strokeLinejoin="round"
 />
 </svg>
 )}
 </div>
 </button>

 {/* Icon */}
 <Package
 className={`h-4 w-4 ${
 mod.hasUpdate
 ? 'text-warning'
 : 'text-muted-foreground'
 }`}
 />

 {/* Info */}
 <div className="min-w-0 flex-1">
 <div className="flex items-center gap-2">
 <span className="truncate text-sm font-medium text-foreground">
 {mod.projectName || mod.name}
 </span>
 {mod.hasUpdate && (
 <Badge
 variant="warning"
 className="gap-1 px-1.5 py-0 text-micro"
 >
 <ArrowUpCircle className="h-2.5 w-2.5" />
 {t('tabs.mods.update')}
 </Badge>
 )}
 {mod.provider && (
 <Badge
 variant="secondary"
 className="px-1.5 py-0 text-micro capitalize"
 >
 {mod.provider}
 </Badge>
 )}
 </div>
 <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-mini text-muted-foreground">
 <span className="font-mono tabular-nums">
 {formatBytes(mod.size)}
 </span>
 {mod.modifiedAt && (
 <span className="type-numeric">
 {formatDate(mod.modifiedAt)}
 </span>
 )}
 {!mod.provider && (
 <span className="italic text-foreground/60">
 {t('tabs.mods.untracked')}
 </span>
 )}
 </div>
 </div>

 {/* Update arrow */}
 {mod.hasUpdate && mod.latestVersionName && (
 <div className="hidden items-center gap-1.5 sm:flex">
 <span className="font-mono tabular-nums text-mini text-muted-foreground line-through">
 {mod.versionId?.length > 12
 ? mod.versionId.slice(0, 8) + '…'
 : mod.versionId}
 </span>
 <ArrowLeftRight className="h-3 w-3 text-muted-foreground" />
 <span className="font-mono tabular-nums text-mini font-medium text-warning">
 {mod.latestVersionName}
 </span>
 </div>
 )}

 {/* Actions */}
 <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100">
 {mod.hasUpdate && (
 <button
 type="button"
 className="rounded-sm p-1.5 text-warning transition-colors hover:bg-warning/10"
 title={t('tabs.mods.updateToLatest')}
 disabled={isUpdatingMods}
 onClick={() =>
 setUpdateConfirmMods([
 {
 name: mod.name,
 currentVersion: mod.versionId || 'unknown',
 latestVersion:
 mod.latestVersionName ||
 mod.latestVersionId ||
 'latest',
 },
 ])
 }
 >
 <ArrowUpCircle className="h-4 w-4" />
 </button>
 )}
 <button
 type="button"
 className="rounded-sm p-1.5 text-muted-foreground transition-colors hover:bg-danger/10 hover:text-danger"
 title={t('common:actions.remove')}
 onClick={() => {
 setPendingRemoveMods([mod.name]);
 }}
 >
 <Trash2 className="h-4 w-4" />
 </button>
 </div>
 </motion.div>
 );
 })}
 </AnimatePresence>
 </motion.div>
 )}
 </div>

 {/* Remove confirmation modal */}
 <ConfirmDialog
 open={pendingRemoveMods !== null && pendingRemoveMods.length > 0}
 title={pendingRemoveMods?.length === 1 ? t('tabs.mods.removeOne') : t('tabs.mods.removeMany')}
 message={
 pendingRemoveMods?.length === 1
 ? t('tabs.mods.removeConfirm', { name: pendingRemoveMods[0] })
 : t('tabs.mods.removeConfirmMany', { count: pendingRemoveMods?.length ?? 0 })
 }
 confirmText={t('common:actions.remove')}
 variant="danger"
 loading={uninstallModMutation.isPending}
 onConfirm={() => {
 if (!pendingRemoveMods) return;
 pendingRemoveMods.forEach((name) => uninstallModMutation.mutate(name));
 setSelectedModFiles(new Set());
 setPendingRemoveMods(null);
 }}
 onCancel={() => {
 if (!uninstallModMutation.isPending) setPendingRemoveMods(null);
 }}
 />

 {/* Update confirmation modal */}
 <UpdateConfirmModal
 itemKind="mod"
 items={updateConfirmMods}
 isUpdating={isUpdatingMods}
 warningMessage={t('tabs.mods.updateWarning')}
 onCancel={() => setUpdateConfirmMods([])}
 onConfirm={handleUpdateMods}
 />
 </motion.div>
 );
}
