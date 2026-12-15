import { useTranslation } from 'react-i18next';
import { useState, useMemo, useCallback, useEffect } from 'react';
import type { TFunction } from 'i18next';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
 ArrowLeftRight,
 ArrowUpCircle,
 ChevronDown,
 ChevronLeft,
 ChevronRight,
 Download,
 ExternalLink,
 Flame,
 History,
 Loader2,
 Package,
 Puzzle,
 RefreshCw,
 Search,
 Sparkles,
 Star,
 Trash2,
 TrendingUp,
 type LucideIcon,
} from 'lucide-react';
import { motion, AnimatePresence, type Variants } from 'framer-motion';
import {
 formatBytes,
 formatRelativeTime,
} from '../../../utils/formatters';
import { formatDate, formatNumber } from '@/i18n/format';
import { pluginManagerApi } from '../../../services/api/pluginManager';
import {
 providerKeysApi,
 providerKeyConfigured,
} from '../../../services/api/providerKeys';
import { qk } from '../../../lib/queryKeys';
import { useStreamAwareInterval } from '../../../hooks/useStreamAwareInterval';
import {
 notifyError,
 notifySuccess,
} from '../../../utils/notify';
import { reportSystemError } from '../../../services/api/systemErrors';
import {
 titleCase,
 normalizeVersionId,
 normalizeVersionLabel,
 splitVersionsForGameVersion,
 formatDownloadCount,
 isStableRelease,
} from '../../../utils/modManagerUtils';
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
 * Provider icons are proxied through the node and 404 often; without a failure
 * state the browser paints a torn-page glyph. Fall back to the letter tile.
 */
function ResultThumb({ src, fallbackLabel }: { src?: string; fallbackLabel: string }) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) {
    return (
      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-sm border border-border/50 bg-surface-2 text-mini font-semibold text-muted-foreground">
        {fallbackLabel || 'PL'}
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
 * Shared by the expanded version picker's pre-selection and the one-click
 * Install on a result card (audit D5), so the quick install always takes the
 * exact version the picker would have chosen: a stable release if the list has
 * one, otherwise the first (newest) entry.
 */
function pickPreferredVersionId(versionOptions: any[]): string {
  if (!versionOptions.length) return '';
  const preferred =
    versionOptions.find((entry: any) => isStableRelease(entry)) ?? versionOptions[0];
  return normalizeVersionId(preferred) || '';
}

// ── Sort presets (mapped server-side to each provider's native params) ──
type PluginSortId = 'trending' | 'popular' | 'rating' | 'updated' | 'newest';

const pluginSortOptions = (
 t: TFunction,
): Array<{ id: PluginSortId; label: string; icon: LucideIcon }> => [
 { id: 'trending', label: t('tabs.plugins.sortOptions.trending', { ns: 'server-tabs' }), icon: Flame },
 { id: 'popular', label: t('tabs.plugins.sortOptions.popular', { ns: 'server-tabs' }), icon: TrendingUp },
 { id: 'rating', label: t('tabs.plugins.sortOptions.rating', { ns: 'server-tabs' }), icon: Star },
 { id: 'updated', label: t('tabs.plugins.sortOptions.updated', { ns: 'server-tabs' }), icon: History },
 { id: 'newest', label: t('tabs.plugins.sortOptions.newest', { ns: 'server-tabs' }), icon: Sparkles },
];

// ── Types ──
interface Props {
 serverId: string | undefined;
 serverGameVersion?: string;
 pluginManagerConfig: any;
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

// ── Version Selector Popover ──
function VersionSelector({
 versionOptions,
 selectedVersion,
 onVersionChange,
 isLoading,
 isError,
 onInstall,
 isInstalling,
 gameVersionLabel,
 exactMatch,
 rawCount,
}: {
 versionOptions: any[];
 selectedVersion: string;
 onVersionChange: (id: string) => void;
 isLoading: boolean;
 isError: boolean;
 onInstall: () => void;
 isInstalling: boolean;
 gameVersionLabel?: string;
 exactMatch: boolean;
 rawCount: number;
}) {
 const { t } = useTranslation('server-tabs');
 const filterNote = (() => {
  if (!gameVersionLabel) return '';
  if (exactMatch)
   return t('tabs.plugins.versionCountFor', {
    formatted: formatNumber(versionOptions.length),
    version: gameVersionLabel,
   });
  if (versionOptions.length > 0)
   return t('tabs.plugins.versionFilterNote', { version: gameVersionLabel });
  return '';
 })();

 return (
 // Clicks inside the selector (opening the <select> dropdown, pressing
 // Install) must not bubble to the card, whose onClick toggles selection
 // and would unmount this panel mid-interaction.
 <div onClick={(event) => event.stopPropagation()}>
   <motion.div
    initial={{ height: 0, opacity: 0 }}
    animate={{ height: 'auto', opacity: 1 }}
    exit={{ height: 0, opacity: 0 }}
    transition={{ duration: 0.2, ease: 'easeInOut' }}
    className="overflow-hidden"
   >
    <div className="mt-3 space-y-2 border-t border-border/50 pt-3">
     <div className="flex items-center justify-between gap-2">
      <label className="type-overline">
       {t('tabs.plugins.versionLabel')}
      </label>
      {filterNote && (
       <span className="truncate text-micro text-muted-foreground">
        {filterNote}
       </span>
      )}
     </div>
     {isError && (
      <p className="text-mini text-danger">{t('tabs.plugins.versionsFailed')}</p>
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
          {isLoading ? t('common:actions.loading') : t('tabs.plugins.selectVersion')}
         </option>
         {versionOptions.map((version: any) => {
          const vid = normalizeVersionId(version);
          const rawLabel = normalizeVersionLabel(version);
          const vlabel =
            typeof rawLabel === 'string' ? rawLabel : String(rawLabel ?? '');
          if (!vid) return null;
          const stabilitySuffix = isStableRelease(version)
           ? ''
           : t('tabs.plugins.preRelease');
          return (
           <option key={vid} value={String(vid)}>
            {vlabel}
            {stabilitySuffix}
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
        {isInstalling ? t('tabs.plugins.installing') : t('tabs.plugins.install')}
       </Button>
      </div>
     )}
     {!isError && !isLoading && versionOptions.length === 0 && rawCount === 0 && (
      <p className="type-meta">
       {t('tabs.plugins.noVersions')}
      </p>
     )}
    </div>
   </motion.div>
  </div>
 );
}

// Stable empty fallback — inline `?? []` recreates identity every render and
// infinite-loops the React 19 prev-state sync below when providers are missing.
const EMPTY_PLUGIN_PROVIDERS: string[] = [];

// ── Main Component ──
export default function ServerPluginManagerTab({
 serverId,
 serverGameVersion,
 pluginManagerConfig,
}: Props) {
 const { t } = useTranslation('server-tabs');
 const queryClient = useQueryClient();
 // ── Provider key availability ──
 // Providers whose required API key isn't configured (Modrinth) are hidden
 // from the dropdown — selecting them would only produce 409 errors.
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

 // ── Provider state ──
 const pluginManagerProviders = Array.isArray(pluginManagerConfig?.providers)
 ? pluginManagerConfig.providers
 : EMPTY_PLUGIN_PROVIDERS;
 const availablePluginProviders = useMemo(
 () =>
 pluginManagerProviders.filter((provider: string) =>
 providerKeyConfigured(provider, providerKeyStatus),
 ),
 [pluginManagerProviders, providerKeyStatus],
 );
 // Initialize from the already-filtered list: when the key status is cached
 // (returning to the tab), the list may exclude the 'modrinth' default on the
 // very first render — the render-sync block below can't fix that, because
 // its tracker is initialized to the same list and never sees a "change".
 const [pluginProvider, setPluginProvider] = useState(() =>
 availablePluginProviders.length > 0 &&
 !availablePluginProviders.includes('modrinth')
 ? availablePluginProviders[0]
 : 'modrinth',
 );

 // ── Sync (set state during render, React 19 pattern) ──
 // Track each input via useState; when an input changes between renders,
 // update the dependent state and advance the tracker during render. This
 // replaces the setState-in-useEffect anti-pattern flagged by react-hooks.
 const [prevPluginProviders, setPrevPluginProviders] = useState(availablePluginProviders);
 if (availablePluginProviders !== prevPluginProviders) {
 setPrevPluginProviders(availablePluginProviders);
 if (
 availablePluginProviders.length > 0 &&
 !availablePluginProviders.includes(pluginProvider)
 ) {
 setPluginProvider(availablePluginProviders[0]);
 }
 }

 // ── Browse state ──
 const [pluginQuery, setPluginQuery] = useState('');
 // Search fires against the debounced query so typing doesn't hammer the
 // provider APIs (and trip their rate limits) with a request per keystroke.
 const [debouncedPluginQuery, setDebouncedPluginQuery] = useState('');
 useEffect(() => {
  const timer = setTimeout(() => setDebouncedPluginQuery(pluginQuery.trim()), 350);
  return () => clearTimeout(timer);
 }, [pluginQuery]);
 // Default the game-version filter to the server's detected Minecraft
 // version; the render-sync block below keeps it in sync when the prop
 // arrives after mount.
 const [pluginGameVersion, setPluginGameVersion] = useState(
 () => serverGameVersion?.trim() || '',
 );
 const [pluginSort, setPluginSort] = useState<PluginSortId>('trending');
 const [searchPage, setSearchPage] = useState(1);
 const [selectedPlugin, setSelectedPlugin] = useState<string | null>(null);
 const [selectedPluginName, setSelectedPluginName] = useState('');
 const [selectedPluginVersion, setSelectedPluginVersion] = useState('');
 const [pluginSubTab, setPluginSubTab] = useState<'browse' | 'installed'>(
 'browse',
 );

 // ── Installed state ──
 const [selectedPluginFiles, setSelectedPluginFiles] = useState<Set<string>>(
 new Set(),
 );
 const [pluginInstalledSearch, setPluginInstalledSearch] = useState('');
 const [pluginInstalledSort, setPluginInstalledSort] = useState<
 'name' | 'size' | 'date'
 >('name');
 const [pluginInstalledFilter, setPluginInstalledFilter] = useState<
 'all' | 'updates' | 'tracked' | 'untracked'
 >('all');
 const [updateConfirmPlugins, setUpdateConfirmPlugins] = useState<
 UpdateItem[]
 >([]);
 const [pendingRemovePlugins, setPendingRemovePlugins] = useState<
 string[] | null
 >(null);
 const [isCheckingPluginUpdates, setIsCheckingPluginUpdates] =
 useState(false);
 const [isUpdatingPlugins, setIsUpdatingPlugins] = useState(false);

 // ── Sync game version ──
 const [prevPluginServerId, setPrevPluginServerId] = useState(serverId);
 if (serverId !== prevPluginServerId) {
 setPrevPluginServerId(serverId);
 setPluginGameVersion('');
 }

 const [prevPluginServerGameVersion, setPrevPluginServerGameVersion] = useState(serverGameVersion);
 if (serverGameVersion !== prevPluginServerGameVersion) {
 setPrevPluginServerGameVersion(serverGameVersion);
 const detectedVersion = serverGameVersion?.trim();
 if (detectedVersion) {
 setPluginGameVersion((current) => (current ? current : detectedVersion));
 }
 }

 // Reset page and selection on filter change
 const pluginFilterKey = `${pluginProvider}|${debouncedPluginQuery}|${pluginGameVersion}|${pluginSort}`;
 const [prevPluginFilterKey, setPrevPluginFilterKey] = useState(pluginFilterKey);
 if (pluginFilterKey !== prevPluginFilterKey) {
 setPrevPluginFilterKey(pluginFilterKey);
 setSelectedPlugin(null);
 setSelectedPluginVersion('');
 setSearchPage(1);
 }

 const [prevSelectedPlugin, setPrevSelectedPlugin] = useState<string | null>(selectedPlugin);
 if (selectedPlugin !== prevSelectedPlugin) {
 setPrevSelectedPlugin(selectedPlugin);
 setSelectedPluginVersion('');
 }

 // ── Queries ──
 // Minecraft game-version tags are provider-agnostic (the backend resolves
 // them from Modrinth regardless of provider), so fetch them once per server.
 const { data: pluginGameVersionTags } = useQuery({
 queryKey: qk.pluginManagerGameVersions(serverId ?? '', 'modrinth'),
 queryFn: () => pluginManagerApi.gameVersions(serverId ?? '', 'modrinth'),
 enabled: Boolean(serverId),
 staleTime: 10 * 60 * 1000,
 });

 const {
 data: pluginSearchResults,
 isLoading: pluginSearchLoading,
 isError: pluginSearchError,
 error: pluginSearchErrorDetail,
 } = useQuery({
 queryKey: qk.pluginManagerSearch(serverId ?? '', pluginProvider, debouncedPluginQuery, pluginGameVersion.trim(), searchPage, pluginSort),
 queryFn: () =>
 pluginManagerApi.search(serverId ?? '', {
 provider: pluginProvider,
 query: debouncedPluginQuery || undefined,
 gameVersion: pluginGameVersion.trim() || undefined,
 sort: pluginSort,
 page: searchPage,
 }),
 // Wait for key status to settle and for the selected provider to be one
 // that's actually available, so a hidden default never fires a doomed 409.
 enabled:
 Boolean(serverId && pluginProvider) &&
 keyStatusSettled &&
 availablePluginProviders.includes(pluginProvider),
 });

 // Detected Minecraft version from the server environment, plus whether the
 // provider tag list already contains it (avoids duplicate select options).
 const detectedVersion = serverGameVersion?.trim() || '';
 const gameVersionTagsIncludeDetected = Boolean(
 detectedVersion &&
 (pluginGameVersionTags ?? []).some(
 (tag: string) => tag.toLowerCase() === detectedVersion.toLowerCase(),
 ),
 );

 const {
 data: pluginVersions,
 isLoading: pluginVersionsLoading,
 isError: pluginVersionsError,
 } = useQuery({
 queryKey: qk.pluginManagerVersions(serverId ?? '', pluginProvider, selectedPlugin ?? ''),
 queryFn: () =>
 pluginManagerApi.versions(serverId ?? '', {
 provider: pluginProvider,
 projectId: selectedPlugin ?? '',
 }),
 enabled: Boolean(serverId && pluginProvider && selectedPlugin),
 });

 // P1-24: install/uninstall/update complete via SSE — poll only during outages.
 const installedOutagePoll = useStreamAwareInterval(60_000);
 const {
 data: installedPlugins = [],
 refetch: refetchInstalledPlugins,
 } = useQuery({
 queryKey: qk.pluginManagerInstalled(serverId ?? ''),
 queryFn: () => pluginManagerApi.installed(serverId ?? ''),
 enabled: Boolean(serverId && pluginManagerConfig),
 staleTime: 300_000,
 refetchInterval: installedOutagePoll, // install/uninstall/update complete via SSE
 refetchIntervalInBackground: false,
 });

 // ── Mutations ──
 const uninstallPluginMutation = useMutation({
 mutationFn: (filename: string) =>
 pluginManagerApi.uninstall(serverId!, filename),
 onSuccess: () => notifySuccess(t('tabs.plugins.removed')),
 onSettled: () => {
 queryClient.invalidateQueries({ queryKey: qk.pluginManagerInstalled(serverId ?? '') });
 },
 onError: (error: unknown) => {
 // Pass the error object so the backend code and field details survive.
 notifyError(error, t('tabs.plugins.removeFailed'));
 },
 });

 const installPluginMutation = useMutation({
 mutationFn: (payload: {
 projectId: string;
 projectName?: string;
 versionId: string;
 }) => {
 if (!serverId || !payload.projectId || !payload.versionId) {
 reportSystemError({ level: 'error', component: 'ServerPluginManagerTab', message: 'Missing plugin selection', metadata: { context: 'install plugin mutation' } });
 throw new Error(t('tabs.plugins.missingSelection'));
 }
 return pluginManagerApi.install(serverId, {
 provider: pluginProvider,
 projectId: payload.projectId,
 versionId: payload.versionId,
 projectName: payload.projectName || undefined,
 });
 },
 onSuccess: () => notifySuccess(t('tabs.plugins.installedSuccess')),
 onSettled: () => {
 queryClient.invalidateQueries({ queryKey: qk.pluginManagerInstalled(serverId ?? '') });
 },
 onError: (error: unknown) => {
 notifyError(error, t('tabs.plugins.installFailed'));
 },
 });

 // ── One-click install (audit D5) ──
 // Installs the version the expanded picker would pre-select, so the common
 // "give me the current stable release" path is one click from the result.
 const [quickInstallPlugin, setQuickInstallPlugin] = useState<string | null>(null);

 const handleQuickInstall = useCallback(
 async (projectId: string, title: string) => {
 if (!serverId || !projectId || quickInstallPlugin) return;
 setQuickInstallPlugin(projectId);
 let versionId = '';
 try {
 const versionsPayload = await queryClient.fetchQuery({
 queryKey: qk.pluginManagerVersions(serverId, pluginProvider, projectId),
 queryFn: () =>
 pluginManagerApi.versions(serverId ?? '', {
 provider: pluginProvider,
 projectId,
 }),
 });
 const raw = Array.isArray(versionsPayload)
 ? versionsPayload
 : Array.isArray((versionsPayload as any)?.data)
 ? (versionsPayload as any).data
 : Array.isArray((versionsPayload as any)?.result)
 ? (versionsPayload as any).result
 : [];
 const { list } = splitVersionsForGameVersion(raw, pluginGameVersion);
 versionId = pickPreferredVersionId(list.length ? list : raw);
 } catch {
 setQuickInstallPlugin(null);
 notifyError(t('tabs.plugins.versionsFailed'));
 return;
 }
 if (!versionId) {
 setQuickInstallPlugin(null);
 notifyError(t('tabs.plugins.noVersions'));
 return;
 }
 try {
 await installPluginMutation.mutateAsync({
 projectId,
 projectName: title,
 versionId,
 });
 } catch {
 // installPluginMutation.onError already surfaced the failure to the user.
 } finally {
 setQuickInstallPlugin(null);
 }
 },
 [
 serverId,
 quickInstallPlugin,
 queryClient,
 pluginProvider,
 pluginGameVersion,
 installPluginMutation,
 t,
 ],
 );

 // ── Derived data ──
 const pluginResults = useMemo(() => {
 if (!pluginSearchResults) return [];
 const response = pluginSearchResults as any;
 // Modrinth → { hits, total_hits }; Paper → { result, pagination: { count } };
 // Spigot → plain array.
 if (Array.isArray(response)) return response;
 if (Array.isArray(response.result)) return response.result;
 if (Array.isArray(response.hits)) return response.hits;
 if (Array.isArray(response.data)) return response.data;
 return [];
 }, [pluginSearchResults]);

 const totalHits = useMemo(() => {
 const response = pluginSearchResults as any;
 return (
 response?.total_hits ??
 response?.pagination?.count ??
 pluginResults.length
 );
 }, [pluginSearchResults, pluginResults]);

 const totalPages = Math.max(1, Math.ceil(totalHits / RESULTS_PER_PAGE));

 const rawPluginVersions = useMemo(() => {
 if (!pluginVersions) return [];
 const versionsResponse = pluginVersions as any;
 if (Array.isArray(versionsResponse)) return versionsResponse;
 if (Array.isArray(versionsResponse.data)) return versionsResponse.data;
 if (Array.isArray(versionsResponse.result)) return versionsResponse.result;
 return [];
 }, [pluginVersions]);

 const {
 list: pluginVersionOptions,
 exactMatch: pluginVersionsExactMatch,
 } = useMemo(
 () =>
 splitVersionsForGameVersion(rawPluginVersions, pluginGameVersion),
 [rawPluginVersions, pluginGameVersion],
 );

 const filteredInstalledPlugins = useMemo(() => {
 let list = [...installedPlugins];
 if (pluginInstalledSearch) {
 const q = pluginInstalledSearch.toLowerCase();
 list = list.filter(
 (p: any) => (p.projectName || p.name).toLowerCase().includes(q),
 );
 }
 if (pluginInstalledFilter === 'updates')
 list = list.filter((p: any) => p.hasUpdate);
 else if (pluginInstalledFilter === 'tracked')
 list = list.filter((p: any) => p.provider);
 else if (pluginInstalledFilter === 'untracked')
 list = list.filter((p: any) => !p.provider);
 list.sort((a: any, b: any) => {
 if (pluginInstalledSort === 'size') return b.size - a.size;
 if (pluginInstalledSort === 'date')
 return (
 new Date(b.modifiedAt || 0).getTime() -
 new Date(a.modifiedAt || 0).getTime()
 );
 return (a.projectName || a.name).localeCompare(
 b.projectName || b.name,
 );
 });
 return list;
 }, [
 installedPlugins,
 pluginInstalledSearch,
 pluginInstalledFilter,
 pluginInstalledSort,
 ]);

 const pluginsWithUpdates = installedPlugins.filter(
 (p: any) => p.hasUpdate,
 );
 const pluginsWithUpdatesSelected = pluginsWithUpdates.filter((p: any) =>
 selectedPluginFiles.has(p.name),
 );

 // Auto-select stable version
 const [prevPluginAuto, setPrevPluginAuto] = useState({
 options: pluginVersionOptions,
 project: selectedPlugin,
 version: selectedPluginVersion,
 });
 if (
 pluginVersionOptions !== prevPluginAuto.options ||
 selectedPlugin !== prevPluginAuto.project ||
 selectedPluginVersion !== prevPluginAuto.version
 ) {
 setPrevPluginAuto({
 options: pluginVersionOptions,
 project: selectedPlugin,
 version: selectedPluginVersion,
 });
 if (selectedPlugin) {
 if (pluginVersionOptions.length === 0) {
 if (selectedPluginVersion) setSelectedPluginVersion('');
 } else if (
 !(
 selectedPluginVersion &&
 pluginVersionOptions.some(
 (entry: any) => normalizeVersionId(entry) === selectedPluginVersion,
 )
 )
 ) {
 const preferred = pickPreferredVersionId(pluginVersionOptions);
 if (preferred && preferred !== selectedPluginVersion) {
 setSelectedPluginVersion(preferred);
 }
 }
 }
 }

 // ── Handlers ──
 const handleSearch = useCallback(() => {
 // Flush the debounce so Enter/Search applies immediately.
 setDebouncedPluginQuery(pluginQuery.trim());
 setSearchPage(1);
 }, [pluginQuery]);

 const handleUpdatePlugins = async () => {
 if (!serverId) return;
 setIsUpdatingPlugins(true);
 try {
 const filenames = updateConfirmPlugins.map((p) => p.name);
 const results = await pluginManagerApi.update(serverId, filenames);
 const succeeded = results.filter((r) => r.success).length;
 const failed = results.filter((r) => !r.success).length;
 if (failed > 0)
 notifyError(
 t('tabs.plugins.updateSomeFailed', { count: failed }),
 );
 if (succeeded > 0)
 notifySuccess(
 t('tabs.plugins.updateSomeSucceeded', { count: succeeded }),
 );
 refetchInstalledPlugins();
 setUpdateConfirmPlugins([]);
 } catch {
 notifyError(t('tabs.plugins.updateFailed'));
 } finally {
 setIsUpdatingPlugins(false);
 }
 };

 const handleCheckUpdates = async () => {
 if (!serverId) return;
 setIsCheckingPluginUpdates(true);
 try {
 const result = await pluginManagerApi.checkUpdates(serverId);
 refetchInstalledPlugins();
 if (result.updatesAvailable > 0) {
 notifySuccess(
 t('tabs.plugins.updatesAvailable', { count: result.updatesAvailable }),
 );
 } else {
 notifySuccess(t('tabs.plugins.allUpToDate'));
 }
 } catch {
 notifyError(t('tabs.plugins.checkUpdatesFailed'));
 } finally {
 setIsCheckingPluginUpdates(false);
 }
 };

 // ── Guard ──
 if (!pluginManagerConfig) {
 return (
 <div className="space-y-4">
 <TabHeader
 icon={Puzzle}
 title={t('tabs.plugins.title')}
 description={t('tabs.plugins.description')}
 />
 <ServerTabCard>
 <TabEmptyState
 title={t('tabs.plugins.unavailableTitle')}
 description={t('tabs.plugins.unavailableDescription')}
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
 icon={Puzzle}
 title={t('tabs.plugins.title')}
 description={t('tabs.plugins.description')}
 actions={(
 <div className="flex items-center gap-2">
 {installedPlugins.length > 0 && (
 <Badge variant="outline" className="h-7 gap-1.5 px-2.5 text-mini">
 <Package className="h-2.5 w-2.5" />
 {t('tabs.plugins.installedCount', { count: installedPlugins.length })}
 </Badge>
 )}
 {pluginsWithUpdates.length > 0 && (
 <Badge variant="warning" className="h-7 gap-1.5 px-2.5 text-mini">
 <ArrowUpCircle className="h-2.5 w-2.5" />
 {t('tabs.plugins.updatesBadge', { count: pluginsWithUpdates.length })}
 </Badge>
 )}
 </div>
 )}
 />
 </motion.div>

 {/* ── Sub-tab toggle ── */}
 <motion.div variants={itemVariants} className="flex items-center gap-1 rounded-sm border border-border/60 bg-card p-1">
 {(['browse', 'installed'] as const).map((tab) => (
 <button
 key={tab}
 type="button"
 className={`relative flex h-7 items-center gap-2 rounded-sm px-3 text-mini font-semibold transition-colors ${
 pluginSubTab === tab
 ? 'bg-primary text-primary-foreground'
 : 'text-muted-foreground hover:text-foreground'
 }`}
 onClick={() => {
 setPluginSubTab(tab);
 if (tab === 'installed') refetchInstalledPlugins();
 }}
 >
 {tab === 'browse' ? t('tabs.plugins.tabBrowse') : t('tabs.plugins.tabInstalled')}
 {tab === 'installed' && installedPlugins.length > 0 && (
 <span className={`inline-flex h-4 min-w-4 items-center justify-center rounded-sm px-1 type-numeric text-micro ${
 pluginSubTab === 'installed' ? 'bg-primary-foreground/20' : 'bg-surface-2'
 }`}>
 {installedPlugins.length}
 </span>
 )}
 </button>
 ))}
 </motion.div>

 {/* ═══════════════════════════════════════════════════════════════ */}
 {/* BROWSE TAB */}
 {/* ═══════════════════════════════════════════════════════════════ */}
 <div
 style={{ display: pluginSubTab === 'browse' ? 'contents' : 'none' }}
 className="space-y-4"
 >
 {/* ── Filters ── */}
 <motion.div
 variants={itemVariants}
 className="rounded-sm border border-border/50 bg-card p-3"
 >
 <div className="flex flex-wrap items-center gap-2.5">
 {/* Search */}
 <div className="relative min-w-[220px] flex-1">
 <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
 <Input
 value={pluginQuery}
 onChange={(e) => setPluginQuery(e.target.value)}
 onKeyDown={(e) => {
 if (e.key === 'Enter') handleSearch();
 }}
 placeholder={t('tabs.plugins.searchPlaceholder')}
 className="pl-9"
 />
 </div>

 {/* Game version — provider-agnostic Minecraft version filter */}
 <select
 className="h-7 rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={pluginGameVersion}
 onChange={(e) => setPluginGameVersion(e.target.value)}
 aria-label={t('tabs.plugins.filterByGameVersion')}
 >
 <option value="">{t('tabs.plugins.anyGameVersion')}</option>
 {detectedVersion && !gameVersionTagsIncludeDetected && (
 <option value={detectedVersion}>
 {t('tabs.plugins.serverVersion', { version: detectedVersion })}
 </option>
 )}
 {(pluginGameVersionTags ?? []).slice(0, 60).map((v) => (
 <option key={v} value={v}>
 {v}
 </option>
 ))}
 </select>

 {/* Provider */}
 <select
 className="h-7 rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={pluginProvider}
 onChange={(e) => setPluginProvider(e.target.value)}
 >
 {availablePluginProviders.map((provider: string) => (
 <option key={provider} value={provider}>
 {provider === 'spiget' ? 'Spigot' : titleCase(provider)}
 </option>
 ))}
 </select>

 {/* Search button */}
 <Button
 size="sm"
 onClick={handleSearch}
 disabled={pluginSearchLoading}
 className="gap-1.5"
 >
 {pluginSearchLoading ? (
 <Loader2 className="h-3.5 w-3.5 animate-spin" />
 ) : (
 <Search className="h-3.5 w-3.5" />
 )}
 {t('common:actions.search')}
 </Button>
 </div>
 </motion.div>

 {/* ── Sort presets + result meta ── */}
 <motion.div
 variants={itemVariants}
 className="flex flex-wrap items-center justify-between gap-2"
 >
 <div className="flex flex-wrap items-center gap-1 rounded-sm border border-border/50 bg-card p-3">
 {pluginSortOptions(t).map(({ id, label, icon: SortIcon }) => (
 <button
 key={id}
 type="button"
 className={`flex h-7 items-center gap-1.5 rounded-sm px-2.5 text-mini font-medium transition-colors ${
 pluginSort === id
 ? 'bg-primary text-primary-foreground'
 : 'text-muted-foreground hover:bg-surface-2 hover:text-foreground'
 }`}
 onClick={() => setPluginSort(id)}
 >
 <SortIcon className="h-3.5 w-3.5" />
 {label}
 </button>
 ))}
 </div>
 {availablePluginProviders.length > 0 && (
 <span className="type-meta tabular-nums">
 {t('tabs.plugins.resultCount', { count: totalHits, formatted: formatNumber(totalHits) })}
 {totalHits > RESULTS_PER_PAGE && (
 <> · {t('tabs.plugins.pageOf', { page: searchPage, total: totalPages })}</>
 )}
 </span>
 )}
 </motion.div>

 {/* ── Results area ── */}
 {availablePluginProviders.length === 0 ? (
 <motion.div variants={itemVariants}>
 <EmptyState
 title={t('tabs.plugins.noProvidersTitle')}
 description={t('tabs.plugins.noProvidersDescription')}
 />
 </motion.div>
 ) : !keyStatusSettled ? (
 /* Provider key status still resolving — search is gated on it, so show
    a loader rather than a misleading "No results" flash. */
 <BrowseSkeleton />
 ) : pluginSearchLoading ? (
 <BrowseSkeleton />
 ) : pluginSearchError ? (
 <motion.div
 variants={itemVariants}
 className="rounded-sm border border-danger/30 bg-danger-muted p-4 text-sm text-danger"
 >
 {(() => {
 const err: any = pluginSearchErrorDetail;
 const status = err?.response?.status ?? err?.status;
 const detail =
 err?.response?.data?.error ||
 err?.response?.data?.message ||
 err?.message;
 if (status === 409) {
 return (
 detail ||
 t('tabs.plugins.providerKeyMissing')
 );
 }
 if (detail) {
 return t('tabs.plugins.searchFailed', {
  status: status ? t('tabs.plugins.searchFailedStatus', { status }) : '',
  detail: String(detail).slice(0, 200),
 });
 }
 return t('tabs.plugins.searchResultsFailed');
 })()}
 </motion.div>
 ) : pluginResults.length === 0 ? (
 <motion.div variants={itemVariants}>
 <EmptyState
 title={t('tabs.plugins.noResultsTitle')}
 description={
 pluginQuery.trim()
 ? t('tabs.plugins.noResultsFiltered')
 : t('tabs.plugins.noResultsEmpty')
 }
 />
 </motion.div>
 ) : (
 <>
 {/* Browsing results are deck rows: one flat, striped panel with a single
     container-level entrance — no per-card animation, lift, blur or shadow. */}
 <motion.div variants={itemVariants} className="deck-rows">
 {pluginResults.map((entry: any) => {
 const id =
 pluginProvider === 'paper'
 ? encodeURIComponent(
 // Hangar identifies projects as {owner}/{slug} (namespace); fall
 // back to the bare slug, which the Hangar API also accepts.
 (entry.namespace?.owner && entry.namespace?.slug
 ? `${entry.namespace.owner}/${entry.namespace.slug}`
 : entry.owner?.name && entry.slug
 ? `${entry.owner.name}/${entry.slug}`
 : entry.slug || entry.id) ?? '',
 )
 : entry.project_id ||
 entry.id ||
 entry.resourceId ||
 entry.slug ||
 entry.name;
 const title =
 entry.name ||
 entry.title ||
 entry.tag ||
 entry.slug ||
 entry.id ||
 t('tabs.plugins.untitled');
 // Provider payloads vary — never render a non-string as a React child.
 const titleText = typeof title === 'string' ? title : String(title);
 const rawSummary =
 entry.description ||
 entry.summary ||
 entry.tag ||
 '';
 const summary = typeof rawSummary === 'string' ? rawSummary : '';
 const isActive =
 selectedPlugin === String(id);
 const imageUrl =
 pluginProvider === 'modrinth'
 ? entry.icon_url
 : pluginProvider === 'paper'
 ? entry.avatarUrl
 : entry.icon?.url || entry.icon?.data;
 const fallbackLabel = titleText
 .split(/\s+/)
 .filter(Boolean)
 .slice(0, 2)
 .map((s: string) => s[0]?.toUpperCase() ?? '')
 .join('');
 const downloads =
 entry.downloads ?? entry.stats?.downloads ?? 0;
 let externalUrl = '';
 if (pluginProvider === 'modrinth') {
 const slug =
 entry.slug || entry.project_id || entry.id;
 externalUrl = slug
 ? `https://modrinth.com/plugin/${slug}`
 : '';
 } else if (pluginProvider === 'paper') {
 const hangarOwner = entry.owner?.name || entry.namespace?.owner;
 const hangarSlug = entry.slug || entry.namespace?.slug;
 externalUrl =
 hangarOwner && hangarSlug
 ? `https://hangar.papermc.io/${hangarOwner}/${hangarSlug}`
 : '';
 } else {
 externalUrl = id
 ? `https://www.spigotmc.org/resources/${id}/`
 : '';
 }

 // Spiget search results carry `author` as `{id}` only (no name) — extract
 // strings strictly so nothing object-shaped reaches the JSX.
 const rawAuthor =
 pluginProvider === 'modrinth'
 ? entry.author
 : pluginProvider === 'paper'
 ? entry.namespace?.owner
 : entry.author?.name;
 const author = typeof rawAuthor === 'string' ? rawAuthor.trim() : '';
 const updatedValue =
 pluginProvider === 'modrinth'
 ? entry.date_modified
 : pluginProvider === 'paper'
 ? entry.lastUpdated
 : entry.updateDate;
 const updatedLabel = formatRelativeTime(updatedValue);

 return (
 <div
 key={String(id)}
 className={`group relative cursor-pointer px-3 py-2.5 transition-colors ${
 isActive ? 'bg-primary-muted/40' : ''
 }`}
 onClick={() => {
 setSelectedPlugin(
 isActive ? null : String(id),
 );
 setSelectedPluginName(titleText);
 }}
 >
 <div className="flex items-start gap-3">
 <ResultThumb src={typeof imageUrl === 'string' ? imageUrl : undefined} fallbackLabel={fallbackLabel} />
 <div className="min-w-0 flex-1">
 <div className="flex items-start justify-between gap-2">
 <span className="truncate text-sm font-semibold text-foreground">
 {titleText}
 </span>
 {externalUrl && (
 <a
 href={externalUrl}
 target="_blank"
 rel="noreferrer"
 onClick={(e) => e.stopPropagation()}
 className="shrink-0 rounded-sm p-0.5 opacity-0 transition-colors hover:bg-surface-2 group-hover:opacity-100"
 >
 <ExternalLink className="h-3.5 w-3.5 text-muted-foreground hover:text-primary" />
 </a>
 )}
 </div>
 {author && (
 <p className="type-meta truncate">
 {t('tabs.plugins.byAuthor', { author })}
 </p>
 )}
 </div>
 </div>
 {summary && (
 <p className="type-meta mt-2 line-clamp-2">
 {summary}
 </p>
 )}
 <div className="mt-3 flex items-center justify-between gap-2 border-t border-border/40 pt-2.5">
 <div className="flex min-w-0 items-center gap-3 text-mini text-muted-foreground">
 {downloads > 0 && (
 <span className="type-numeric flex items-center gap-1">
 <Download className="h-3 w-3" />
 {formatDownloadCount(downloads)}
 </span>
 )}
 {updatedLabel && (
 <span className="truncate">
 {t('tabs.plugins.updated', { time: updatedLabel })}
 </span>
 )}
 </div>
 {/* One-click install of the version the picker would pre-select
 (audit D5); the picker stays for choosing another version. */}
 <Button
 variant="outline"
 size="sm"
 className="ml-auto h-6 shrink-0 gap-1 px-2 text-mini"
 title={t('tabs.plugins.quickInstallLabel', { name: titleText })}
 aria-label={t('tabs.plugins.quickInstallLabel', { name: titleText })}
 disabled={quickInstallPlugin !== null}
 onClick={(event) => {
 event.stopPropagation();
 void handleQuickInstall(String(id), titleText);
 }}
 >
 {quickInstallPlugin === String(id) ? (
 <Loader2 className="h-3 w-3 animate-spin" />
 ) : (
 <Download className="h-3 w-3" />
 )}
 {quickInstallPlugin === String(id)
 ? t('tabs.plugins.installing')
 : t('tabs.plugins.install')}
 </Button>
 <ChevronDown
 className={`h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-200 ${
 isActive ? 'rotate-180 text-primary' : ''
 }`}
 />
 </div>

 {/* Expanded version selector */}
 <AnimatePresence>
 {isActive && (
 <VersionSelector
 versionOptions={pluginVersionOptions}
 selectedVersion={selectedPluginVersion}
 onVersionChange={setSelectedPluginVersion}
 isLoading={pluginVersionsLoading}
 isError={pluginVersionsError}
 onInstall={() => {
 if (!selectedPlugin || !selectedPluginVersion) return;
 installPluginMutation.mutate({
 projectId: selectedPlugin,
 projectName: selectedPluginName,
 versionId: selectedPluginVersion,
 });
 }}
 isInstalling={
 installPluginMutation.isPending && quickInstallPlugin === null
 }
 gameVersionLabel={
 pluginGameVersion.trim() || undefined
 }
 exactMatch={pluginVersionsExactMatch}
 rawCount={rawPluginVersions.length}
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
 onClick={() =>
 setSearchPage((p) => Math.max(1, p - 1))
 }
 className="gap-1.5"
 >
 <ChevronLeft className="h-3.5 w-3.5" />
 {t('tabs.plugins.previous')}
 </Button>
 <div className="flex items-center gap-1">
 {Array.from(
 {
 length: Math.min(totalPages, 5),
 },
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
 className={`h-7 min-w-7 rounded-sm px-2 text-mini font-medium type-numeric transition-colors ${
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
 onClick={() =>
 setSearchPage((p) =>
 Math.min(totalPages, p + 1),
 )
 }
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
 {/* INSTALLED TAB */}
 {/* ═══════════════════════════════════════════════════════════════ */}
 <div
 style={{ display: pluginSubTab === 'installed' ? 'contents' : 'none' }}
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
 value={pluginInstalledSearch}
 onChange={(e) =>
 setPluginInstalledSearch(e.target.value)
 }
 placeholder={t('tabs.plugins.searchInstalledPlaceholder')}
 className="pl-9"
 />
 </div>

 <select
 className="h-7 rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={pluginInstalledFilter}
 onChange={(e) =>
 setPluginInstalledFilter(
 e.target.value as typeof pluginInstalledFilter,
 )
 }
 >
 <option value="all">{t('tabs.plugins.filter.all')}</option>
 <option value="updates">{t('tabs.plugins.filter.updates')}</option>
 <option value="tracked">{t('tabs.plugins.filter.tracked')}</option>
 <option value="untracked">{t('tabs.plugins.filter.untracked')}</option>
 </select>

 <select
 className="h-7 rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={pluginInstalledSort}
 onChange={(e) =>
 setPluginInstalledSort(
 e.target.value as typeof pluginInstalledSort,
 )
 }
 >
 <option value="name">{t('tabs.plugins.sort.name')}</option>
 <option value="size">{t('tabs.plugins.sort.size')}</option>
 <option value="date">{t('tabs.plugins.sort.date')}</option>
 </select>

 <div className="ml-auto flex items-center gap-1.5">
 {pluginsWithUpdates.length > 0 && (
 <Button
 variant="outline"
 size="sm"
 className="gap-1.5 border-warning/30 text-warning hover:bg-warning/10 hover:text-warning"
 disabled={isUpdatingPlugins}
 onClick={() => {
 const modsToUpdate =
 pluginsWithUpdatesSelected.length > 0
 ? pluginsWithUpdatesSelected
 : pluginsWithUpdates;
 if (!modsToUpdate.length) return;
 setUpdateConfirmPlugins(
 modsToUpdate.map((p: any) => ({
 name: p.name,
 currentVersion:
 p.versionId || 'unknown',
 latestVersion:
 p.latestVersionName ||
 p.latestVersionId ||
 'latest',
 })),
 );
 }}
 >
 <ArrowUpCircle className="h-3.5 w-3.5" />
 {t('tabs.plugins.update')}
 {pluginsWithUpdatesSelected.length > 0
 ? t('tabs.plugins.updateSelectedCount', { count: pluginsWithUpdatesSelected.length })
 : t('tabs.plugins.updateAllCount', { count: pluginsWithUpdates.length })}
 </Button>
 )}

 {selectedPluginFiles.size > 0 && (
 <Button
 variant="outline"
 size="sm"
 className="gap-1.5 border-danger/30 text-danger hover:bg-danger/10 hover:text-danger"
 onClick={() => {
 setPendingRemovePlugins(Array.from(selectedPluginFiles));
 }}
 >
 <Trash2 className="h-3.5 w-3.5" />
 {t('tabs.plugins.removeSelected', { count: selectedPluginFiles.size })}
 </Button>
 )}

 <Button
 variant="ghost"
 size="sm"
 disabled={isCheckingPluginUpdates}
 onClick={handleCheckUpdates}
 className="gap-1.5"
 >
 {isCheckingPluginUpdates ? (
 <Loader2 className="h-3.5 w-3.5 animate-spin" />
 ) : (
 <RefreshCw className="h-3.5 w-3.5" />
 )}
 {t('tabs.plugins.checkUpdates')}
 </Button>
 </div>
 </motion.div>

 {/* Count bar */}
 <motion.div
 variants={itemVariants}
 className="flex items-center justify-between px-1"
 >
 <span className="type-meta tabular-nums">
 {filteredInstalledPlugins.length}
 {filteredInstalledPlugins.length !==
 installedPlugins.length
 ? t('tabs.plugins.filteredOf', { total: installedPlugins.length })
 : ''}{' '}
 {t('tabs.plugins.pluginCount', { count: installedPlugins.length })}
 </span>
 {filteredInstalledPlugins.length > 0 && (
 <button
 type="button"
 className="text-mini text-muted-foreground transition-colors hover:text-foreground"
 onClick={() => {
 if (
 selectedPluginFiles.size ===
 filteredInstalledPlugins.length
 ) {
 setSelectedPluginFiles(new Set());
 } else {
 setSelectedPluginFiles(
 new Set(
 filteredInstalledPlugins.map(
 (p: any) => p.name,
 ),
 ),
 );
 }
 }}
 >
 {selectedPluginFiles.size ===
 filteredInstalledPlugins.length &&
 selectedPluginFiles.size > 0
 ? t('tabs.plugins.deselectAll')
 : t('tabs.plugins.selectAll')}
 </button>
 )}
 </motion.div>

 {/* ── Plugin list ── */}
 {filteredInstalledPlugins.length === 0 ? (
 <motion.div variants={itemVariants}>
 <EmptyState
 title={
 pluginInstalledSearch ||
 pluginInstalledFilter !== 'all'
 ? t('tabs.plugins.noMatching')
 : t('tabs.plugins.noneInstalled')
 }
 description={
 pluginInstalledSearch ||
 pluginInstalledFilter !== 'all'
 ? t('tabs.plugins.adjustFilters')
 : t('tabs.plugins.installHint')
 }
 />
 </motion.div>
 ) : (
 <div className="overflow-hidden rounded-sm border border-border/60 bg-card">
 <AnimatePresence>
 {filteredInstalledPlugins.map((plugin: any) => {
 const isSelected = selectedPluginFiles.has(
 plugin.name,
 );
 return (
 <motion.div
 key={plugin.name}
 initial={{ opacity: 0, y: 6 }}
 animate={{ opacity: 1, y: 0, transition: { duration: 0.2, ease: 'easeOut' } }}
 exit={{ opacity: 0, transition: { duration: 0.1 } }}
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
 const next = new Set(selectedPluginFiles);
 if (isSelected)
 next.delete(plugin.name);
 else next.add(plugin.name);
 setSelectedPluginFiles(next);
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
 <Puzzle
 className={`h-4 w-4 shrink-0 ${
 plugin.hasUpdate
 ? 'text-warning'
 : 'text-muted-foreground'
 }`}
 />

 {/* Info */}
 <div className="min-w-0 flex-1">
 <div className="flex items-center gap-2">
 <span className="truncate text-sm font-medium text-foreground">
 {plugin.projectName || plugin.name}
 </span>
 {plugin.hasUpdate && (
 <Badge
 variant="warning"
 className="gap-1 px-1.5 py-0 text-micro"
 >
 <ArrowUpCircle className="h-2.5 w-2.5" />
 {t('tabs.plugins.update')}
 </Badge>
 )}
 {plugin.provider && (
 <Badge
 variant="secondary"
 className="px-1.5 py-0 text-micro capitalize"
 >
 {plugin.provider}
 </Badge>
 )}
 </div>
 <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-mini text-muted-foreground">
 <span className="font-mono tabular-nums">
 {formatBytes(plugin.size)}
 </span>
 {plugin.modifiedAt && (
 <span className="type-numeric">
 {formatDate(plugin.modifiedAt)}
 </span>
 )}
 {!plugin.provider && (
 <span className="italic text-foreground/60">
 {t('tabs.plugins.untracked')}
 </span>
 )}
 </div>
 </div>

 {/* Update arrow */}
 {plugin.hasUpdate && plugin.latestVersionName && (
 <div className="hidden items-center gap-1.5 sm:flex">
 <span className="type-numeric text-mini text-muted-foreground line-through">
 {plugin.versionId?.length > 12
 ? plugin.versionId.slice(0, 8) + '…'
 : plugin.versionId}
 </span>
 <ArrowLeftRight className="h-3 w-3 text-muted-foreground" />
 <span className="type-numeric text-mini font-medium text-warning">
 {plugin.latestVersionName}
 </span>
 </div>
 )}

 {/* Actions */}
 <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100">
 {plugin.hasUpdate && (
 <button
 type="button"
 className="rounded-sm p-1.5 text-warning transition-colors hover:bg-warning/10"
 title={t('tabs.plugins.updateToLatest')}
 disabled={isUpdatingPlugins}
 onClick={() =>
 setUpdateConfirmPlugins([
 {
 name: plugin.name,
 currentVersion:
 plugin.versionId || 'unknown',
 latestVersion:
 plugin.latestVersionName ||
 plugin.latestVersionId ||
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
 setPendingRemovePlugins([plugin.name]);
 }}
 >
 <Trash2 className="h-4 w-4" />
 </button>
 </div>
 </motion.div>
 );
 })}
 </AnimatePresence>
 </div>
 )}
 </div>

 {/* Remove confirmation modal */}
 <ConfirmDialog
 open={pendingRemovePlugins !== null && pendingRemovePlugins.length > 0}
 title={
 pendingRemovePlugins?.length === 1 ? t('tabs.plugins.removeOne') : t('tabs.plugins.removeMany')
 }
 message={
 pendingRemovePlugins?.length === 1
 ? t('tabs.plugins.removeConfirm', { name: pendingRemovePlugins[0] })
 : t('tabs.plugins.removeConfirmMany', { count: pendingRemovePlugins?.length ?? 0 })
 }
 confirmText={t('common:actions.remove')}
 variant="danger"
 loading={uninstallPluginMutation.isPending}
 onConfirm={() => {
 if (!pendingRemovePlugins) return;
 pendingRemovePlugins.forEach((name) =>
 uninstallPluginMutation.mutate(name),
 );
 setSelectedPluginFiles(new Set());
 setPendingRemovePlugins(null);
 }}
 onCancel={() => {
 if (!uninstallPluginMutation.isPending) setPendingRemovePlugins(null);
 }}
 />

 {/* Update confirmation modal */}
 <UpdateConfirmModal
 itemKind="plugin"
 items={updateConfirmPlugins}
 isUpdating={isUpdatingPlugins}
 warningMessage={t('tabs.plugins.updateWarning')}
 onCancel={() => setUpdateConfirmPlugins([])}
 onConfirm={handleUpdatePlugins}
 />
 </motion.div>
 );
}
