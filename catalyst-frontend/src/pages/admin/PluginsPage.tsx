import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { useQuery, useMutation } from '@tanstack/react-query';
import { qk } from '@/lib/queryKeys';
import LastUpdated from '@/components/shared/LastUpdated';
import { queryClient } from '@/lib/queryClient';
import {
  ArrowUpCircle,
  ChevronRight,
  CircleAlert,
  CircleOff,
  Globe,
  Layers,
  RefreshCw,
  Search,
  Server,
  Settings,
  ShieldCheck,
  Store,
  Trash2,
  Loader2,
} from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { fetchPlugins, fetchMarketplace, installPlugin, togglePlugin, reloadPlugin, updatePluginConfig, fetchPluginDetails, uninstallPlugin, type MarketplaceEntry, type SafetyConsentRequiredError } from '../../plugins/api';
import { toast } from 'sonner';
import { notifyError } from '../../utils/notify';
import { usePluginContext } from '../../plugins/usePluginContext';
import type { CapabilitySummary, LicensingDisclosure, PluginExecutionTrust, PluginManifest } from '../../plugins/types';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { BracketLabel, StatusLed } from '../../components/deck/primitives';
import { cn } from '@/lib/utils';

import TabEmptyState from '../../components/servers/tabs/TabEmptyState';
import { PluginDetailsDialog } from './plugins/PluginDetailsDialog';
import { SafetyConsentDialog, PLUGIN_DISCLAIMER_VERSION } from './plugins/SafetyConsentDialog';
import { UninstallPluginDialog } from './plugins/UninstallPluginDialog';
import { permissionLabel } from './plugins/permissionMeta';
import { isNewerVersion } from './plugins/marketplace-utils';
import { formatDateTime, formatTimeSince } from '../../i18n/format';

// ── Helpers ──────────────────────────────────────────────────────────────────

type StatusFilter = 'all' | 'enabled' | 'disabled' | 'error';

interface PluginConfig {
  [key: string]: any;
}

function statusBadgeVariant(status: string, error?: string): 'destructive' | 'outline' | 'secondary' {
  if (error || status === 'error') return 'destructive';
  if (status === 'enabled') return 'outline';
  return 'secondary';
}

function statusText(t: TFunction<'admin-system'>, status: string) {
 switch (status) {
 case 'enabled': return t('pluginsAdmin.stateEnabled');
 case 'disabled': return t('pluginsAdmin.stateDisabled');
 case 'loaded': return t('pluginsAdmin.stateLoaded');
 case 'loading': return t('pluginsAdmin.stateLoading');
 case 'error': return t('pluginsAdmin.stateError');
 case 'unloaded': return t('pluginsAdmin.stateUnloaded');
 default: return status;
 }
}

// ── Plugin Row ───────────────────────────────────────────────────────────────

/**
 * One grid template shared by the column header and every row so the version
 * and actions columns line up. Fixed / minmax(0,1fr) tracks only — never `auto`.
 */
const GRID = 'grid grid-cols-1 items-center gap-x-3 gap-y-1.5 md:grid-cols-[minmax(0,1fr)_6.5rem_15rem]';

function PluginRow({
  plugin,
  isProcessing,
  isUpdating,
  marketplaceEntry,
  onToggle,
  onReload,
  onSettings,
  onDetails,
  onUninstall,
  onUpdate,
}: {
  plugin: PluginManifest;
  isProcessing: boolean;
  isUpdating: boolean;
  /** Newest marketplace listing for this plugin, when the index has one. */
  marketplaceEntry?: MarketplaceEntry;
  onToggle: () => void;
  onReload: () => void;
  onSettings: () => void;
  onDetails: () => void;
 onUninstall: () => void;
 onUpdate: () => void;
}) {
 const { t } = useTranslation('admin-system');
 const revoked = plugin.revokedPermissions?.length ?? 0;
  const declaredCount = plugin.declaredPermissions?.length ?? 0;
  const caps = plugin.capabilityCounts;
  const latestVersion = marketplaceEntry?.version;
  const updateAvailable = isNewerVersion(plugin.version, latestVersion);
  // A manifest with a blank version is possible (older/partial plugin.json) —
  // render a dash rather than a dangling "v".
  const installedVersion = plugin.version?.trim() || '—';
  const loadedAt = plugin.loadedAt ? formatTimeSince(new Date(plugin.loadedAt).getTime()) : null;

  return (
    <div
      className={cn(GRID, 'group cursor-pointer py-2 pl-3 pr-3 transition-colors hover:bg-surface-1/40')}
      onClick={onDetails}
      data-testid={`plugin-row-${plugin.name}`}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <StatusLed
          tone={plugin.enabled ? 'go' : plugin.error ? 'alarm' : 'idle'}
          pulse={plugin.enabled}
        />
        <div className="flex min-w-0 flex-col leading-tight">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="truncate font-display text-data font-semibold tracking-tight text-foreground">
              {plugin.displayName}
            </span>
            <Badge variant={statusBadgeVariant(plugin.status, plugin.error)} className="text-micro">
              {statusText(t, plugin.status)}
            </Badge>
            {plugin.execution && (
              <Badge
                variant="outline"
                className={cn(
                  'gap-1 text-micro',
                  plugin.execution.executionModel === 'in-process'
                    ? 'border-danger/40 text-danger'
                    : plugin.execution.executionModel === 'worker'
                      ? 'border-warning/40 text-warning'
                      : 'border-border/60 text-muted-foreground',
                )}
                title={
                  plugin.execution.executionModel === 'in-process'
                    ? t('pluginsAdmin.executionBackendTitle')
                    : plugin.execution.executionModel === 'worker'
                      ? t('pluginsAdmin.executionWorkerTitle')
                      : t('pluginsAdmin.executionFrontendTitle')
                }
                data-testid={`plugin-execution-${plugin.name}`}
              >
                {plugin.execution.executionModel === 'frontend-only' ? (
                  <Globe className="h-3 w-3" />
                ) : (
                  <Server className="h-3 w-3" />
                )}
                {plugin.execution.executionModel === 'in-process'
                  ? t('pluginsAdmin.executionBackendBadge')
                  : plugin.execution.executionModel === 'worker'
                    ? t('pluginsAdmin.executionWorkerBadge')
                    : t('pluginsAdmin.executionFrontendBadge')}
              </Badge>
            )}
            {updateAvailable && latestVersion && (
              <Badge variant="outline" className="gap-1 border-warning/40 text-warning text-micro">
                <ArrowUpCircle className="h-3 w-3" />
                {t('pluginsAdmin.updateAvailable', { from: plugin.version, to: latestVersion })}
              </Badge>
            )}
            {plugin.legacyAcceptance && (
              <Badge variant="outline" className="gap-1 border-warning/40 text-warning text-micro">
                <CircleAlert className="h-3 w-3" />
                {t('pluginsAdmin.reviewAccess')}
              </Badge>
            )}
            {!plugin.enabled && revoked > 0 && (
              <span className="flex items-center gap-1 text-micro text-muted-foreground" title={t('pluginsAdmin.permissionsGrantedTitle')}>
                <ShieldCheck className="h-3 w-3" />
                {t('pluginsAdmin.permissionsGranted', { granted: declaredCount - revoked, declared: declaredCount })}
              </span>
            )}
          </div>
          <p className="mt-0.5 truncate text-micro text-muted-foreground" title={plugin.description}>
            {plugin.description}
          </p>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-micro text-muted-foreground/70">
            <span className="font-mono">{plugin.name}</span>
            {plugin.author && (
              <>
                <span aria-hidden>·</span>
                <span className="truncate">{plugin.author}</span>
              </>
            )}
            {caps && (caps.routes > 0 || caps.tasks > 0) && (
              <>
                <span aria-hidden>·</span>
                <span>
                  {[
                    caps.routes > 0 && t('pluginsAdmin.routeCount', { count: caps.routes }),
                    caps.tasks > 0 && t('pluginsAdmin.taskCount', { count: caps.tasks }),
                  ].filter(Boolean).join(', ')}
                </span>
              </>
            )}
            {loadedAt && (
              <>
                <span aria-hidden>·</span>
                <span title={plugin.loadedAt ? formatDateTime(plugin.loadedAt, { dateStyle: 'medium', timeStyle: 'medium' }) : undefined}>
                  {t('pluginsAdmin.loadedAt', { when: loadedAt })}
                </span>
              </>
            )}
          </p>
          {plugin.error && (
            <p className="mt-0.5 truncate text-micro text-danger" title={plugin.error}>{plugin.error}</p>
          )}
        </div>
      </div>

      {/* Version — its own mono column so versions compare down the list. */}
      <div className="flex min-w-0 flex-col gap-0.5 pl-6 font-mono text-micro tabular-nums md:pl-0">
        <span className="text-foreground">v{installedVersion}</span>
        {updateAvailable && latestVersion ? (
          <span className="text-warning">{t('pluginsAdmin.updateArrow', { version: latestVersion })}</span>
        ) : (
          <span className="text-muted-foreground/50">
            {!marketplaceEntry
              ? t('pluginsAdmin.notInMarketplace')
              : plugin.version?.trim()
                ? t('pluginsAdmin.upToDate')
                : t('pluginsAdmin.unknownVersion')}
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center justify-start gap-1.5 md:justify-end">
        {updateAvailable && (
          <Button
            variant="default"
            size="sm"
            className="h-7 rounded-sm px-2.5 text-mini"
            onClick={(e) => { e.stopPropagation(); onUpdate(); }}
            disabled={isUpdating || isProcessing}
            title={t('pluginsAdmin.updateNowTitle', { name: plugin.name, version: latestVersion ?? '' })}
          >
            {isUpdating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ArrowUpCircle className="h-3.5 w-3.5" />}
            {t('pluginsAdmin.update')}
          </Button>
        )}
        <Button
          variant={plugin.enabled ? 'outline' : 'default'}
          size="sm"
          className="h-7 rounded-sm px-2.5 text-mini"
          onClick={(e) => { e.stopPropagation(); onToggle(); }}
          disabled={isProcessing || isUpdating || plugin.status === 'error'}
        >
          {isProcessing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : plugin.enabled ? t('common:actions.disable') : t('common:actions.enable')}
        </Button>
        <Button variant="ghost" size="icon-sm" className="h-7 w-7 shrink-0 rounded-sm border border-border/60 text-muted-foreground hover:border-primary/50 hover:text-foreground" onClick={(e) => { e.stopPropagation(); onReload(); }} disabled={isProcessing || isUpdating} aria-label={t('pluginsAdmin.reloadAria')}>
          <RefreshCw className="h-3.5 w-3.5" />
        </Button>
        <Button variant="ghost" size="icon-sm" className="h-7 w-7 shrink-0 rounded-sm border border-border/60 text-muted-foreground hover:border-primary/50 hover:text-foreground" onClick={(e) => { e.stopPropagation(); onSettings(); }} aria-label={t('pluginsAdmin.settingsAria')}>
          <Settings className="h-3.5 w-3.5" />
        </Button>
        <Button variant="ghost" size="icon-sm" className="h-7 w-7 shrink-0 rounded-sm border border-border/60 text-muted-foreground hover:border-primary/50 hover:text-foreground" onClick={(e) => { e.stopPropagation(); onUninstall(); }} disabled={isProcessing || isUpdating} aria-label={t('pluginsAdmin.uninstallAria', { name: plugin.name })}>
          <Trash2 className="h-3.5 w-3.5" />
        </Button>
        <Button variant="ghost" size="icon-sm" className="h-7 w-7 shrink-0 rounded-sm border border-border/60 text-muted-foreground hover:border-primary/50 hover:text-foreground" onClick={onDetails} aria-label={t('pluginsAdmin.detailsAria')}>
          <ChevronRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
        </Button>
      </div>
    </div>
  );
}

// ── Plugin Settings Modal ────────────────────────────────────────────────────

export function PluginSettingsModal({
  pluginName,
  open,
  onOpenChange,
}: {
  pluginName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
 const { t } = useTranslation('admin-system');
 // Holds only the fields the admin changed. Untouched fields stay out, so Save
 // never re-sends them and never overwrites a stored value with the default.
 const [localConfig, setLocalConfig] = useState<PluginConfig | null>(null);

  const { data: pluginDetails, isLoading } = useQuery({
    queryKey: qk.adminPlugin(pluginName),
    queryFn: () => fetchPluginDetails(pluginName),
    enabled: open,
    staleTime: 60_000,
    refetchInterval: 60_000,
  });

  const manifestSchema = pluginDetails?.configSchema ?? {};
  const runtimeValues = pluginDetails?.config ?? {};
  const config = {
    ...(Object.keys(manifestSchema).length > 0 ? manifestSchema : runtimeValues),
    ...(localConfig ?? {}),
  };

  const handleConfigChange = (key: string, value: any) => {
    setLocalConfig((prev) => ({ ...(prev ?? {}), [key]: value }));
  };

  const [prevOpen, setPrevOpen] = useState(open);
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) setLocalConfig(null);
  }

  const updateMutation = useMutation({
    mutationFn: (newConfig: PluginConfig) => updatePluginConfig(pluginName, newConfig),
    onSuccess: () => {
      toast.success(t('pluginsAdmin.toastConfigUpdated'));
      onOpenChange(false);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: qk.adminPlugins() });
      queryClient.invalidateQueries({ queryKey: qk.adminPlugin(pluginName) });
    },
    onError: (error: unknown) => notifyError(error),
  });

  type ConfigSchemaEntry = {
    type: string;
    default?: any;
    description?: string;
    label?: string;
    /** Plain strings ("medium") or objects ({ value, label }). */
    options?: Array<string | number | boolean | { value: any; label?: string }>;
  };
  function isConfigSchema(v: any): v is ConfigSchemaEntry {
    return v && typeof v === 'object' && typeof v.type === 'string';
  }

  /** Normalize plugin.json select options for <option> rendering. */
  function normalizeSelectOptions(
    options: ConfigSchemaEntry['options'] | undefined,
  ): Array<{ value: string; label: string; raw: any }> {
    if (!Array.isArray(options)) return [];
    return options.map((opt, index) => {
      if (opt !== null && typeof opt === 'object' && !Array.isArray(opt)) {
        const raw = (opt as any).value !== undefined ? (opt as any).value : (opt as any).id ?? index;
        const label =
          (opt as any).label ??
          (opt as any).name ??
          (opt as any).title ??
          String(raw);
        return { value: String(raw), label: String(label), raw };
      }
      // Plain string/number/boolean from plugin.json, e.g. "medium"
      return { value: String(opt), label: String(opt), raw: opt };
    });
  }

  const buildSaveConfig = (): PluginConfig => {
    const result: PluginConfig = {};
    // Send only the edited fields. Untouched keys keep their stored values, and
    // secrets are not re-sent on every Save.
    for (const [key, value] of Object.entries(localConfig ?? {})) {
      if (isConfigSchema(value)) {
        result[key] = value.default;
      } else {
        result[key] = value;
      }
    }
    return result;
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>{t('pluginsAdmin.settingsTitle')}</DialogTitle>
          <DialogDescription>
            {t('pluginsAdmin.configure', { name: pluginDetails?.displayName || pluginName })}
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          {isLoading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : Object.keys(config).length === 0 ? (
            <div className="rounded-sm border border-dashed border-border/50 bg-surface-1/30 px-3 py-6 text-center">
              <p className="text-mini text-muted-foreground">{t('pluginsAdmin.noConfigOptions')}</p>
            </div>
          ) : (
            <div className="space-y-4">
              {Object.entries(config).map(([key, value]) => {
                const schema = isConfigSchema(value) ? value : null;
                const fieldType = schema ? schema.type : typeof value;
                const currentValue = schema ? schema.default : value;
                const description = schema ? (schema.description || '') : '';
                const label = schema ? (schema.label || key.replace(/([A-Z])/g, ' $1').replace(/^./, (s) => s.toUpperCase())) : key;
                const selectOptions = normalizeSelectOptions(schema?.options);

                const isEdited = localConfig !== null && Object.prototype.hasOwnProperty.call(localConfig, key);
                const runtimeOverride = runtimeValues[key];
                const isRuntimeObject = runtimeOverride !== undefined && !isConfigSchema(runtimeOverride);
                // Show the stored value until the admin edits the field, then the edit.
                const effectiveValue = isRuntimeObject && !isEdited ? runtimeOverride : currentValue;

                return (
                  <div key={key} className="space-y-1.5">
                    <label className="type-overline">{label}</label>
                    {description && (
                      <p className="text-micro leading-relaxed text-muted-foreground">{description}</p>
                    )}
                    {fieldType === 'boolean' ? (
                      <label className="flex cursor-pointer items-center gap-2 pt-1">
                        <input
                          type="checkbox"
                          checked={!!effectiveValue}
                          onChange={(e) =>
                            handleConfigChange(key, schema
                              ? { ...(value as Record<string, any>), default: e.target.checked }
                              : e.target.checked)
                          }
                          className="h-4 w-4 rounded-sm border-border bg-card text-primary"
                        />
                        <span className="text-sm text-muted-foreground">
                          {effectiveValue ? t('common:actions.enabled') : t('common:actions.disabled')}
                        </span>
                      </label>
                    ) : fieldType === 'number' ? (
                      <Input
                        type="number"
                        value={effectiveValue ?? ''}
                        onChange={(e) =>
                          handleConfigChange(key, schema
                            ? { ...(value as Record<string, any>), default: parseFloat(e.target.value) || 0 }
                            : parseFloat(e.target.value) || 0)
                        }
                      />
                    ) : fieldType === 'select' && selectOptions.length > 0 ? (
                      <select
                        value={String(effectiveValue ?? '')}
                        onChange={(e) => {
                          const selected = selectOptions.find((o) => o.value === e.target.value);
                          // Prefer original raw value (keeps numbers/bools typed); fall back to string.
                          const newVal = selected ? selected.raw : e.target.value;
                          handleConfigChange(key, schema
                            ? { ...(value as Record<string, any>), default: newVal }
                            : newVal);
                        }}
                        className="flex h-8 w-full rounded-sm border border-border bg-background/40 px-3 py-1 text-sm text-foreground transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {/* Empty placeholder only if current value is not in the list */}
                        {!selectOptions.some((o) => o.value === String(effectiveValue ?? '')) && (
                          <option value={String(effectiveValue ?? '')} disabled>
                            {effectiveValue == null || effectiveValue === '' ? t('pluginsAdmin.selectPlaceholder') : String(effectiveValue)}
                          </option>
                        )}
                        {selectOptions.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    ) : fieldType === 'password' ? (
                      <Input
                        type="password"
                        value={String(effectiveValue ?? '')}
                        onChange={(e) =>
                          handleConfigChange(key, schema
                            ? { ...(value as Record<string, any>), default: e.target.value }
                            : e.target.value)
                        }
                        placeholder="••••••••"
                      />
                    ) : fieldType === 'text' ? (
                      <textarea
                        value={String(effectiveValue ?? '')}
                        rows={3}
                        onChange={(e) =>
                          handleConfigChange(key, schema
                            ? { ...(value as Record<string, any>), default: e.target.value }
                            : e.target.value)
                        }
                        className="flex min-h-[80px] w-full resize-none rounded-sm border border-border bg-background/40 px-3 py-2 text-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                      />
                    ) : (
                      <Input
                        value={String(effectiveValue ?? '')}
                        onChange={(e) =>
                          handleConfigChange(key, schema
                            ? { ...(value as Record<string, any>), default: e.target.value }
                            : e.target.value)
                        }
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>{t('common:actions.cancel')}</Button>
          <Button
            size="sm"
            onClick={() => updateMutation.mutate(buildSaveConfig())}
            disabled={updateMutation.isPending}
          >
            {updateMutation.isPending && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
            {t('pluginsAdmin.saveChanges')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Main Page ────────────────────────────────────────────────────────────────
export default function PluginsPage() {
  const { t } = useTranslation('admin-system');
  const { reloadPlugins } = usePluginContext();
  const [processingPlugin, setProcessingPlugin] = useState<string | null>(null);
  const [settingsPlugin, setSettingsPlugin] = useState<string | null>(null);
  const [detailsPlugin, setDetailsPlugin] = useState<string | null>(null);
  const [updatingPlugin, setUpdatingPlugin] = useState<string | null>(null);
  const [uninstallTarget, setUninstallTarget] = useState<PluginManifest | null>(null);
  const [uninstallBusy, setUninstallBusy] = useState(false);

  // Safety consent flow state
  const [consentRequest, setConsentRequest] = useState<{
    name: string;
    displayName: string;
    author?: string;
    version?: string;
    requestedCapabilities?: CapabilitySummary[];
    licensing?: LicensingDisclosure | null;
    execution?: PluginExecutionTrust | null;
  } | null>(null);
  const [consentBusy, setConsentBusy] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');

  const { data: plugins, isLoading } = useQuery({
    queryKey: qk.adminPlugins(),
    queryFn: fetchPlugins,
    staleTime: 60_000,
  });

  const { data: marketplace } = useQuery({
    queryKey: ['plugins', 'marketplace'],
    queryFn: () => fetchMarketplace(false),
    staleTime: 60_000,
  });
  // Newest listing per plugin name — several sources may carry the same
  // plugin, so keep the highest version rather than the last one merged.
  const marketplaceByName = useMemo(() => {
    const map = new Map<string, MarketplaceEntry>();
    for (const entry of marketplace?.entries ?? []) {
      const existing = map.get(entry.name);
      if (!existing || isNewerVersion(existing.version, entry.version)) map.set(entry.name, entry);
    }
    return map;
  }, [marketplace?.entries]);

  const updateCount = useMemo(
    () => (plugins ?? []).filter((p) => isNewerVersion(p.version, marketplaceByName.get(p.name)?.version)).length,
    [plugins, marketplaceByName],
  );

  /**
   * Install the marketplace listing over the running copy. The replacement
   * lands inert: the loader re-gates on the safety disclaimer when the version
   * changes, so an update never silently widens a plugin's access.
   */
  const updatePlugin = async (plugin: PluginManifest) => {
    const entry = marketplaceByName.get(plugin.name);
    if (!entry) return;
    setUpdatingPlugin(plugin.name);
    try {
      const result = await installPlugin(entry.downloadUrl, entry.sha256);
      toast.success(
        t('pluginsAdmin.toastPluginUpgraded', { name: result.name, version: result.version }),
        { duration: 6000 },
      );
      reloadPlugins();
      queryClient.invalidateQueries({ queryKey: qk.adminPlugins() });
      queryClient.invalidateQueries({ queryKey: ['plugins', 'marketplace'] });
      if (detailsPlugin === plugin.name) {
        queryClient.invalidateQueries({ queryKey: qk.adminPlugin(plugin.name) });
      }
    } catch (error: unknown) {
      notifyError(error);
    } finally {
      setUpdatingPlugin(null);
    }
  };

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: qk.adminPlugins() });
    if (detailsPlugin) queryClient.invalidateQueries({ queryKey: qk.adminPlugin(detailsPlugin) });
  };

  /** Enable/disable through the backend gate; surfaces the disclaimer when required. */
  const requestToggle = async (plugin: PluginManifest) => {
    setProcessingPlugin(plugin.name);
    try {
      const result = await togglePlugin(plugin.name, !plugin.enabled);
      reloadPlugins();
      if (!plugin.enabled && result.execution?.fullProcessTrust) {
        // No dialog on this path (consent already accepted): still state that
        // the code now running is fully trusted inside the panel process.
        toast.warning(
          t('pluginsAdmin.toastPluginEnabledFullTrust', { name: plugin.displayName }),
          { duration: 8000 },
        );
      } else if (!plugin.enabled && result.execution?.executionModel === 'worker') {
        toast.warning(
          t('pluginsAdmin.toastPluginEnabledWorker', { name: plugin.displayName }),
          { duration: 8000 },
        );
      } else {
        toast.success(plugin.enabled ? t('pluginsAdmin.toastPluginDisabled') : t('pluginsAdmin.toastPluginEnabled'));
      }
      invalidate();
    } catch (error: unknown) {
      if ((error as { code?: string } | null | undefined)?.code === 'SAFETY_CONSENT_REQUIRED') {
        const err = error as SafetyConsentRequiredError;
        setConsentRequest({
          name: plugin.name,
          displayName: plugin.displayName,
          author: err.payload?.author,
          version: err.payload?.version,
          // Server-resolved reviewer copy (builtin + plugin-provided descriptions)
          requestedCapabilities: err.payload?.requestedCapabilities,
          // Declared phone-home / licensing disclosure
          licensing: err.payload?.licensing ?? plugin.licensing ?? null,
          // Where the code will run: backend code is fully trusted, and the
          // grants above cannot sandbox it.
          execution: err.payload?.execution ?? plugin.execution ?? null,
        });
      } else {
        notifyError(error);
      }
    } finally {
      setProcessingPlugin(null);
    }
  };

  /** Acceptance path from the consent dialog. */
  const confirmEnableWithConsent = async () => {
    if (!consentRequest) return;
    setConsentBusy(true);
    try {
      const result = await togglePlugin(consentRequest.name, true, {
        acceptSafetyVersion: PLUGIN_DISCLAIMER_VERSION,
      });
      reloadPlugins();
      const execution = result.execution ?? consentRequest.execution ?? null;
      if (execution?.fullProcessTrust) {
        toast.warning(
          t('pluginsAdmin.toastPluginEnabledFullTrust', { name: consentRequest.displayName }),
          { duration: 8000 },
        );
      } else if (execution?.executionModel === 'worker') {
        toast.warning(
          t('pluginsAdmin.toastPluginEnabledWorker', { name: consentRequest.displayName }),
          { duration: 8000 },
        );
      } else {
        toast.success(t('pluginsAdmin.toastPluginEnabled'));
      }
      invalidate();
      setConsentRequest(null);
    } catch (error: unknown) {
      notifyError(error);
    } finally {
      setConsentBusy(false);
    }
  };

  const reloadMutation = useMutation({
    mutationFn: (name: string) => reloadPlugin(name),
    onMutate: (name) => setProcessingPlugin(name),
    onSuccess: () => {
      reloadPlugins();
      toast.success(t('pluginsAdmin.toastPluginReloaded'));
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: qk.adminPlugins() });
      setProcessingPlugin(null);
    },
    onError: (error: unknown) => notifyError(error),
  });

  const confirmUninstall = async (purgeData: boolean) => {
    if (!uninstallTarget) return;
    setUninstallBusy(true);
    setProcessingPlugin(uninstallTarget.name);
    try {
      await uninstallPlugin(uninstallTarget.name, purgeData);
      toast.success(
        purgeData
          ? t('pluginsAdmin.toastPluginUninstalledPurged', { name: uninstallTarget.name })
          : t('pluginsAdmin.toastPluginUninstalled', { name: uninstallTarget.name }),
      );
      if (detailsPlugin === uninstallTarget.name) setDetailsPlugin(null);
      setUninstallTarget(null);
      reloadPlugins();
      queryClient.invalidateQueries({ queryKey: qk.adminPlugins() });
      queryClient.invalidateQueries({ queryKey: ['plugins', 'marketplace'] });
    } catch (error: unknown) {
      notifyError(error);
    } finally {
      setUninstallBusy(false);
      setProcessingPlugin(null);
    }
  };

  const enabledCount = plugins?.filter((p) => p.enabled).length ?? 0;
  const totalCount = plugins?.length ?? 0;
  const errorCount = plugins?.filter((p) => p.error || p.status === 'error').length ?? 0;

  const filteredPlugins = useMemo(() => {
    if (!plugins) return [];
    const q = searchQuery.trim().toLowerCase();
    return plugins.filter((p) => {
      if (q && ![p.displayName, p.name, p.description ?? '', p.author].join(' ').toLowerCase().includes(q)) {
        return false;
      }
      switch (statusFilter) {
        case 'enabled': return p.enabled;
        case 'disabled': return !p.enabled;
        case 'error': return !!p.error || p.status === 'error';
        default: return true;
      }
    });
  }, [plugins, searchQuery, statusFilter]);

    const filterOptions: Array<{ key: StatusFilter; label: string; count: number; icon: ReactNode }> = [
    { key: 'all', label: t('pluginsAdmin.filterAll'), count: totalCount, icon: <Layers className="h-3 w-3" /> },
    { key: 'enabled', label: t('pluginsAdmin.filterEnabled'), count: enabledCount, icon: <ShieldCheck className="h-3 w-3" /> },
    { key: 'disabled', label: t('pluginsAdmin.filterDisabled'), count: totalCount - enabledCount, icon: <CircleOff className="h-3 w-3" /> },
    { key: 'error', label: t('pluginsAdmin.filterErrors'), count: errorCount, icon: <CircleAlert className="h-3 w-3" /> },
  ];

  // Consent-dialog inputs resolved from freshest list data
  const consentPlugin = plugins?.find((p) => p.name === consentRequest?.name);
  const consentCapabilities =
    consentRequest?.requestedCapabilities ?? consentPlugin?.permissionSummaries ?? undefined;
  const consentPermissionLabels = Object.fromEntries(
    (consentPlugin?.declaredPermissions ?? []).map((token) => [token, permissionLabel(token)]),
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {/* ── Deck header ── */}
      <header className="flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
        <div className="flex min-w-0 flex-col gap-1">
          <BracketLabel>{t('layout:sections.extensions')}</BracketLabel>
          <h1 className="font-display text-lg font-semibold leading-none tracking-tight text-foreground">
            {t('pluginsAdmin.pluginsTitle')}
          </h1>
          <p className="text-mini text-muted-foreground">{t('pluginsAdmin.pluginsDescription')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <LastUpdated queryKey={qk.adminPlugins()} />
          {updateCount > 0 && (
            <Button asChild size="sm" className="h-8 rounded-sm px-3 text-mini">
              <Link to="/admin/plugins/marketplace?status=updates">
                <ArrowUpCircle className="h-3.5 w-3.5" />
                {t('pluginsAdmin.updatesAvailable', { count: updateCount })}
              </Link>
            </Button>
          )}
          <Button asChild variant="outline" size="sm" className="h-8 rounded-sm px-3 text-mini">
            <Link to="/admin/plugins/marketplace">
              <Store className="h-3.5 w-3.5" />
              {t('pluginsAdmin.marketplace')}
            </Link>
          </Button>
          <Badge variant="outline" className="text-micro">
            {t('pluginsAdmin.installedCount', { count: totalCount })}
          </Badge>
          <Badge variant="secondary" className="text-micro">
            {t('pluginsAdmin.enabledCount', { count: enabledCount })}
          </Badge>
        </div>
      </header>

      {/* ── The deck: controls, column header and rows in one frame ── */}
      <div className="deck-panel flex min-h-0 flex-col overflow-hidden">
        {plugins && plugins.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-b border-border/50 bg-surface-1/40 px-3 py-1.5">
            <label className="relative flex min-w-[12rem] flex-1 items-center">
              <Search className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-muted-foreground" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t('pluginsAdmin.searchPluginsPlaceholder')}
                aria-label={t('pluginsAdmin.searchPluginsAria')}
                className="h-7 w-full rounded-sm border border-border/60 bg-background/40 pl-7 pr-2 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
              />
            </label>
            <div className="flex flex-wrap items-center gap-0.5" role="tablist" aria-label={t('pluginsAdmin.filterAria')}>
              {filterOptions.map(({ key, label, count, icon }) => (
                <button
                  key={key}
                  role="tab"
                  aria-selected={statusFilter === key}
                  onClick={() => setStatusFilter(key)}
                  className={cn(
                    'relative flex h-7 items-center gap-1.5 px-2.5 text-mini transition-colors',
                    statusFilter === key
                      ? 'text-foreground'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {statusFilter === key && (
                    <span className="absolute inset-x-1 bottom-0 h-[2px] bg-primary" aria-hidden />
                  )}
                  {icon}
                  {label}
                  <span className="font-mono text-micro tabular-nums text-muted-foreground/80">{count}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Column header — same grid as the rows, so columns line up */}
        <div
          className={cn(
            GRID,
            'sticky top-0 z-10 hidden border-b border-border/50 bg-surface-1 py-1.5 pl-3 pr-3 text-muted-foreground/70 md:grid',
          )}
        >
          <span className="type-overline">{t('pluginsAdmin.pluginsTitle')}</span>
          <span className="type-overline">{t('pluginsAdmin.versionColumn')}</span>
          <span className="type-overline justify-self-end">{t('common:actions.more')}</span>
        </div>

        <div className="max-h-[calc(100dvh-18rem)] min-w-0 overflow-y-auto bg-background/25">
          {isLoading ? (
            <div>
              {[1, 2, 3].map((i) => (
                <div key={i} className={cn(GRID, 'border-t border-border/40 py-2 pl-3 pr-3')}>
                  <div className="h-3.5 w-40 animate-pulse bg-surface-3" />
                </div>
              ))}
            </div>
          ) : !plugins || plugins.length === 0 ? (
            <div className="p-3">
              <TabEmptyState
                title={t('pluginsAdmin.noPluginsTitle')}
                description={t('pluginsAdmin.noPluginsDescription')}
              />
            </div>
          ) : filteredPlugins.length === 0 ? (
            <div className="p-3">
              <TabEmptyState
                title={t('pluginsAdmin.noMatchesTitle')}
                description={t('pluginsAdmin.noMatchesDescription', { query: searchQuery })}
              />
            </div>
          ) : (
            filteredPlugins.map((plugin) => (
              <PluginRow
                key={plugin.name}
                plugin={plugin}
                isProcessing={processingPlugin === plugin.name}
                isUpdating={updatingPlugin === plugin.name}
                marketplaceEntry={marketplaceByName.get(plugin.name)}
                onToggle={() => requestToggle(plugin)}
                onReload={() => reloadMutation.mutate(plugin.name)}
                onSettings={() => setSettingsPlugin(plugin.name)}
                onDetails={() => setDetailsPlugin(plugin.name)}
                onUninstall={() => setUninstallTarget(plugin)}
                onUpdate={() => updatePlugin(plugin)}
              />
            ))
          )}
        </div>
      </div>

      {/* ── Settings Modal ── */}
      <PluginSettingsModal
        pluginName={settingsPlugin ?? ''}
        open={!!settingsPlugin}
        onOpenChange={(open) => !open && setSettingsPlugin(null)}
      />

      {/* ── Details Dialog ── */}
      <PluginDetailsDialog
        pluginName={detailsPlugin ?? ''}
        open={!!detailsPlugin}
        onOpenChange={(open) => !open && setDetailsPlugin(null)}
        onUninstallRequest={(name) => {
          const target = plugins?.find((p) => p.name === name);
          if (target) {
            setDetailsPlugin(null);
            setUninstallTarget(target);
          }
        }}
      />

      {/* ── Safety Consent Dialog ── */}
      <SafetyConsentDialog
        open={!!consentRequest}
        busy={consentBusy}
        pluginName={consentRequest?.name ?? ''}
        displayName={consentRequest?.displayName ?? ''}
        author={consentRequest?.author}
        version={consentRequest?.version}
        requestedCapabilities={consentCapabilities}
        requestedPermissions={consentPlugin?.declaredPermissions ?? []}
        licensing={consentRequest?.licensing ?? consentPlugin?.licensing ?? null}
        execution={consentRequest?.execution ?? consentPlugin?.execution ?? null}
        permissionLabels={consentPermissionLabels}
        onAccept={confirmEnableWithConsent}
        onOpenChange={(open) => !open && setConsentRequest(null)}
      />

      {/* ── Uninstall Confirmation ── */}
      {uninstallTarget && (
        <UninstallPluginDialog
          pluginName={uninstallTarget.name}
          displayName={uninstallTarget.displayName}
          version={uninstallTarget.version}
          enabled={uninstallTarget.enabled}
          open={!!uninstallTarget}
          busy={uninstallBusy}
          onConfirm={confirmUninstall}
          onOpenChange={(open) => !open && !uninstallBusy && setUninstallTarget(null)}
        />
      )}
    </div>
  );
}
