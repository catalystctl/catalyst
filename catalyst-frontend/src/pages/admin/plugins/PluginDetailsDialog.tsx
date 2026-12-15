import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useMutation } from '@tanstack/react-query';
import { qk } from '@/lib/queryKeys';
import { queryClient } from '@/lib/queryClient';
import {
  AlertTriangle,
  Boxes,
  Cable,
  CalendarClock,
  Database,
  Globe,
  Loader2,
  MessageSquare,
  Puzzle,
  Server,
  Settings2,
  ShieldAlert,
  Users,
} from 'lucide-react';

import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { fetchPluginDetails, updatePluginPermissions } from '../../../plugins/api';
import { toast } from 'sonner';
import { notifyError } from '../../../utils/notify';
import { formatDateTime } from '../../../i18n/format';
import { permissionLabel } from './permissionMeta';
import { BracketLabel } from '@/components/deck/primitives';
import type { PluginDetails } from '../../../plugins/types';

function MetaRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1.5">
      <span className="type-overline shrink-0">{label}</span>
      <span className="text-right text-mini text-foreground">{value}</span>
    </div>
  );
}

function CapabilitySection({
  icon: Icon,
  title,
  count,
  children,
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  count: number;
  children: React.ReactNode;
}) {
  if (count === 0) return null;
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground">
          <Icon className="h-3.5 w-3.5" />
        </span>
        <BracketLabel tone="muted">{title}</BracketLabel>
        <Badge variant="secondary" className="font-mono text-micro tabular-nums">
          {count}
        </Badge>
      </div>
      {children}
    </div>
  );
}

/**
 * Full plugin detail view: identity overview, per-permission grant controls,
 * and the complete capability inventory (routes/tasks/events/WS/RPC).
 */
export function PluginDetailsDialog({
  pluginName,
  open,
  onOpenChange,
  onUninstallRequest,
}: {
  pluginName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onUninstallRequest?: (name: string) => void;
}) {
  const { t } = useTranslation('admin-system');
  const { data, isLoading } = useQuery({
    queryKey: qk.adminPlugin(pluginName),
    queryFn: () => fetchPluginDetails(pluginName),
    enabled: open,
    staleTime: 30_000,
  });

  const details = data as PluginDetails | undefined;
  const declared = details?.declaredPermissions ?? [];
  const effectiveGranted = details?.grantedPermissions ?? declared;

  // Draft of permission toggles — synced whenever fresh details arrive or the
  // dialog reopens so unsaved edits never leak across plugins.
  const [draftGrants, setDraftGrants] = useState<string[]>(effectiveGranted);
  const [draftKey, setDraftKey] = useState('');
  const syncKey = `${pluginName}:${open ? 'open' : 'closed'}:${declared.join(',')}:${effectiveGranted.join(',')}`;
  useEffect(() => {
    if (syncKey !== draftKey) {
      setDraftKey(syncKey);
      setDraftGrants(effectiveGranted);
    }
  }, [syncKey, draftKey, effectiveGranted]);

  const dirty =
    declared.length > 0 &&
    (draftGrants.length !== effectiveGranted.length ||
      draftGrants.some((g) => !effectiveGranted.includes(g)));

  const saveMutation = useMutation({
    mutationFn: (granted: string[]) => updatePluginPermissions(pluginName, granted),
    onSuccess: () => {
      toast.success(t('pluginsAdmin.toastPermissionsUpdated'));
      queryClient.invalidateQueries({ queryKey: qk.adminPlugins() });
      queryClient.invalidateQueries({ queryKey: qk.adminPlugin(pluginName) });
    },
    onError: (error: any) => notifyError(error),
  });

  const toggle = (perm: string, next: boolean) => {
    setDraftGrants((prev) =>
      next ? (prev.includes(perm) ? prev : [...prev, perm]) : prev.filter((p) => p !== perm),
    );
  };

  const capabilities = details?.capabilities;
  const summaryByToken = useMemo(
    () => new Map((details?.permissionSummaries ?? []).map((s) => [s.token, s])),
    [details?.permissionSummaries],
  );
  const hasAnyCapability =
    !!capabilities &&
    (capabilities.routes.length > 0 ||
      capabilities.tasks.length > 0 ||
      capabilities.wsHandlers.length > 0 ||
      Object.keys(capabilities.events ?? {}).length > 0 ||
      capabilities.exposedApis.length > 0);

  const statusText = useMemo(() => {
    switch (details?.status) {
      case 'enabled':
        return { text: t('pluginsAdmin.stateEnabled'), variant: 'outline' as const };
      case 'error':
        return { text: t('pluginsAdmin.stateError'), variant: 'destructive' as const };
      case 'disabled':
        return { text: t('pluginsAdmin.stateDisabled'), variant: 'secondary' as const };
      case 'loaded':
        return { text: t('pluginsAdmin.stateLoaded'), variant: 'secondary' as const };
      default:
        return { text: details?.status ?? '—', variant: 'secondary' as const };
    }
  }, [details?.status, t]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="lg" data-testid="plugin-details">
        <DialogHeader icon={<Puzzle className="h-4 w-4" />}>
          <DialogTitle>{details?.displayName ?? pluginName}</DialogTitle>
          <DialogDescription>
            {details?.author || t('pluginsAdmin.unknownAuthor')} · v{details?.version ?? '?'} ·{' '}
            {details?.name}
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          {isLoading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : (
            <Tabs defaultValue="overview">
              <TabsList>
                <TabsTrigger value="overview">{t('pluginsAdmin.detailsTabOverview')}</TabsTrigger>
                <TabsTrigger value="permissions">{t('pluginsAdmin.detailsTabPermissions')}</TabsTrigger>
                <TabsTrigger value="capabilities">{t('pluginsAdmin.detailsTabCapabilities')}</TabsTrigger>
              </TabsList>

              {/* ── Overview ── */}
              <TabsContent value="overview" className="space-y-4 pt-4">
                {details?.legacyAcceptance && (
                  <Alert>
                    <AlertTriangle className="h-4 w-4" />
                    <AlertDescription>
                      {t('pluginsAdmin.legacyNotice')}
                    </AlertDescription>
                  </Alert>
                )}
                {details?.error && (
                  <Alert variant="destructive">
                    <AlertTriangle className="h-4 w-4" />
                    <AlertDescription>{details.error}</AlertDescription>
                  </Alert>
                )}
                <p className="text-sm leading-relaxed text-muted-foreground">
                  {details?.description || t('pluginsAdmin.noDescription')}
                </p>
                <div className="divide-y divide-border/40">
                  <MetaRow label={t('pluginsAdmin.statusLabel')} value={<Badge variant={statusText.variant}>{statusText.text}</Badge>} />
                  <MetaRow label={t('pluginsAdmin.versionLabel')} value={details?.version} />
                  <MetaRow label={t('pluginsAdmin.requiresCatalyst')} value={details?.catalystVersion ?? '—'} />
                  {details?.licensing && (
                    <MetaRow
                      label={t('pluginsAdmin.consentLicensingTitle')}
                      value={
                        <span className="flex flex-col items-start gap-0.5">
                          <span className="font-mono text-micro">{details.licensing.licenseServer}</span>
                          {details.licensing.encrypted && (
                            <span className="text-micro text-muted-foreground">
                              {t('pluginsAdmin.consentLicensingEncrypted')}
                            </span>
                          )}
                          {details.licensing.buyUrl && (
                            <a
                              href={details.licensing.buyUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-micro font-medium text-primary hover:underline"
                            >
                              {t('pluginsAdmin.consentLicensingBuy')}
                            </a>
                          )}
                          <span className="text-micro text-muted-foreground">
                            {t('pluginsAdmin.licensingKeyHint')}
                          </span>
                        </span>
                      }
                    />
                  )}
                  <MetaRow
                    label={t('pluginsAdmin.frontendBackend')}
                    value={t('pluginsAdmin.frontendBackendValue', {
                      ui: details?.hasFrontend ? t('pluginsAdmin.uiYes') : t('pluginsAdmin.uiNo'),
                      api: details?.hasBackend ? t('pluginsAdmin.apiYes') : t('pluginsAdmin.apiNo'),
                    })}
                  />
                  {details?.execution && (
                    <MetaRow
                      label={t('pluginsAdmin.executionLabel')}
                      value={
                        <span
                          className="flex flex-col items-end gap-0.5"
                          data-testid="plugin-details-execution"
                          data-execution-model={details.execution.executionModel}
                        >
                          <Badge
                            variant="outline"
                            className={
                              details.execution.executionModel === 'in-process'
                                ? 'gap-1 border-danger/40 text-danger text-micro'
                                : details.execution.executionModel === 'worker'
                                  ? 'gap-1 border-warning/40 text-warning text-micro'
                                  : 'gap-1 text-micro'
                            }
                          >
                            {details.execution.executionModel === 'frontend-only' ? (
                              <Globe className="h-3 w-3" />
                            ) : (
                              <Server className="h-3 w-3" />
                            )}
                            {details.execution.executionModel === 'in-process'
                              ? t('pluginsAdmin.executionBackendBadge')
                              : details.execution.executionModel === 'worker'
                                ? t('pluginsAdmin.executionWorkerBadge')
                                : t('pluginsAdmin.executionFrontendBadge')}
                          </Badge>
                          <span className="text-micro leading-snug text-muted-foreground">
                            {details.execution.executionModel === 'in-process'
                              ? t('pluginsAdmin.executionBackendShort')
                              : details.execution.executionModel === 'worker'
                                ? t('pluginsAdmin.executionWorkerShort')
                                : t('pluginsAdmin.executionFrontendShort')}
                          </span>
                        </span>
                      }
                    />
                  )}
                  <MetaRow
                    label={t('pluginsAdmin.installedLabel')}
                    value={details?.loadedAt ? formatDateTime(details.loadedAt) : '—'}
                  />
                  <MetaRow
                    label={t('pluginsAdmin.safetyAccepted')}
                    value={
                      details?.safetyAcceptedAt
                        ? `${formatDateTime(details.safetyAcceptedAt)}${details.legacyAcceptance ? t('pluginsAdmin.safetyLegacySuffix') : ''}`
                        : t('pluginsAdmin.notYet')
                    }
                  />
                </div>
                {(details?.dependencies?.length ?? 0) > 0 && (
                  <div>
                    <div className="mb-1.5">
                      <BracketLabel tone="muted">{t('pluginsAdmin.dependsOn')}</BracketLabel>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {(details?.dependencies ?? []).map((dep) => (
                        <Badge key={dep as string} variant="outline" className="font-mono text-micro">
                          {String(dep)}
                        </Badge>
                      ))}
                    </div>
                  </div>
                )}
              </TabsContent>

              {/* ── Permissions ── */}
              <TabsContent value="permissions" className="space-y-4 pt-4">
                {details?.execution?.fullProcessTrust && (
                  <Alert variant="destructive">
                    <ShieldAlert className="h-4 w-4" />
                    <AlertDescription data-testid="plugin-permissions-not-sandbox">
                      {t('pluginsAdmin.permissionsNotSandbox')}
                    </AlertDescription>
                  </Alert>
                )}
                <Alert>
                  <Settings2 className="h-4 w-4" />
                  <AlertDescription>
                    {t('pluginsAdmin.revokeNotice')}
                  </AlertDescription>
                </Alert>

                {declared.length === 0 ? (
                  <div className="rounded-sm border border-dashed border-border/50 px-4 py-6 text-center">
                    <p className="text-mini text-muted-foreground">
                      {t('pluginsAdmin.noPermissionsDeclared')}{' '}
                      <code className="font-mono text-micro">/api/plugins/{pluginName}/</code>.
                    </p>
                  </div>
                ) : (
                  <div className="divide-y divide-border/40">
                    {declared.map((perm) => {
                      const isGranted = draftGrants.includes(perm);
                      const summary = summaryByToken.get(perm);
                      return (
                        <label
                          key={perm}
                          className="flex cursor-pointer items-start justify-between gap-4 py-1.5"
                        >
                          <span className="min-w-0">
                            <span className="flex flex-wrap items-center gap-2">
                              <span className="text-sm font-medium text-foreground">
                                {summary?.label ?? permissionLabel(perm)}
                              </span>
                              {!isGranted && (
                                <Badge variant="secondary" className="text-micro">
                                  {t('pluginsAdmin.revoked')}
                                </Badge>
                              )}
                            </span>
                            {summary && (
                              <span className="mt-0.5 block text-mini leading-snug text-muted-foreground">
                                {summary.description}
                              </span>
                            )}
                            <code className="mt-0.5 block font-mono text-micro text-muted-foreground/70">
                              {perm}
                            </code>
                          </span>
                          <Switch
                            checked={isGranted}
                            onCheckedChange={(v) => toggle(perm, v === true)}
                            aria-label={t('pluginsAdmin.grantToggleAria', { permission: perm })}
                          />
                        </label>
                      );
                    })}
                  </div>
                )}

                {declared.length > 0 && (
                  <div className="flex items-center justify-between">
                    <p className="font-mono text-mini tabular-nums text-muted-foreground">
                      {t('pluginsAdmin.permissionsGrantedCount', { granted: draftGrants.length, total: declared.length })}
                    </p>
                    <Button
                      size="sm"
                      className="h-8 px-3 text-mini"
                      disabled={!dirty || saveMutation.isPending}
                      onClick={() => saveMutation.mutate(draftGrants)}
                      data-testid="plugin-permissions-save"
                    >
                      {saveMutation.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      {t('pluginsAdmin.savePermissions')}
                    </Button>
                  </div>
                )}
              </TabsContent>

              {/* ── Capabilities ── */}
              <TabsContent value="capabilities" className="space-y-5 pt-4">
                {!hasAnyCapability ? (
                  <TabEmpty />
                ) : (
                  <>
                    <CapabilitySection icon={Globe} title={t('pluginsAdmin.capabilityApiRoutes')} count={capabilities!.routes.length}>
                      <ul className="space-y-1">
                        {capabilities!.routes.map((r) => (
                          <li key={`${r.method}:${r.url}`} className="flex items-center gap-2">
                            <Badge variant="secondary" className="w-16 justify-center font-mono text-micro">
                              {r.method}
                            </Badge>
                            <code className="truncate font-mono text-micro text-foreground">{r.url}</code>
                          </li>
                        ))}
                      </ul>
                    </CapabilitySection>

                    <CapabilitySection icon={CalendarClock} title={t('pluginsAdmin.capabilityScheduledTasks')} count={capabilities!.tasks.length}>
                      <ul className="space-y-1">
                        {capabilities!.tasks.map((t, i) => (
                          <li key={`${t.cron}-${i}`} className="flex items-center gap-2 text-sm text-foreground">
                            <Cable className="h-3 w-3 text-muted-foreground" aria-hidden />
                            <code className="font-mono text-micro tabular-nums">{t.cron}</code>
                          </li>
                        ))}
                      </ul>
                    </CapabilitySection>

                    <CapabilitySection icon={MessageSquare} title={t('pluginsAdmin.capabilityWsHandlers')} count={capabilities!.wsHandlers.length}>
                      <ul className="flex flex-wrap gap-1.5">
                        {capabilities!.wsHandlers.map((h) => (
                          <li key={h}>
                            <Badge variant="outline" className="font-mono text-micro">
                              plugin:{pluginName}:{h}
                            </Badge>
                          </li>
                        ))}
                      </ul>
                    </CapabilitySection>

                    <CapabilitySection
                      icon={Boxes}
                      title={t('pluginsAdmin.capabilityDeclaredEvents')}
                      count={Object.keys(capabilities!.events ?? {}).length}
                    >
                      <ul className="space-y-1">
                        {Object.entries(capabilities!.events ?? {}).map(([evt, schema]) => (
                          <li key={evt} className="text-sm">
                            <code className="font-mono text-micro text-foreground">{evt}</code>
                            {'description' in (schema as any) && (schema as any).description && (
                              <span className="ml-2 text-micro text-muted-foreground">
                                {(schema as any).description}
                              </span>
                            )}
                          </li>
                        ))}
                      </ul>
                    </CapabilitySection>

                    <CapabilitySection icon={Users} title={t('pluginsAdmin.capabilityExposedApis')} count={capabilities!.exposedApis.length}>
                      <ul className="flex flex-wrap gap-1.5">
                        {capabilities!.exposedApis.map((api) => (
                          <li key={api}>
                            <Badge variant="outline" className="font-mono text-micro">
                              {api}
                            </Badge>
                          </li>
                        ))}
                      </ul>
                    </CapabilitySection>
                  </>
                )}
              </TabsContent>
            </Tabs>
          )}
        </DialogBody>
        <DialogFooter className="sm:justify-between">
          {onUninstallRequest && details ? (
            <Button
              variant="ghost"
              size="sm"
              className="h-8 px-3 text-mini text-danger hover:text-danger"
              onClick={() => onUninstallRequest(pluginName)}
            >
            {t('pluginsAdmin.uninstallEllipsis')}
            </Button>
          ) : (
            <span />
          )}
          <Button variant="ghost" size="sm" className="h-8 px-3 text-mini" onClick={() => onOpenChange(false)}>
            {t('common:actions.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
function TabEmpty() {
  const { t } = useTranslation('admin-system');
  return (
    <div className="rounded-sm border border-dashed border-border/50 px-4 py-6 text-center">
      <Database className="mx-auto mb-2 h-4 w-4 text-muted-foreground/50" />
      <p className="text-mini text-muted-foreground">
        {t('pluginsAdmin.capabilityEmpty')}
      </p>
    </div>
  );
}
