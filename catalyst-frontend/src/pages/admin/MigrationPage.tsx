import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useMutation } from '@tanstack/react-query';
import { qk } from '@/lib/queryKeys';
import LastUpdated from '@/components/shared/LastUpdated';
import { queryClient } from '@/lib/queryClient';
import { cn } from '@/lib/utils';
import {
 ArrowRightLeft,
 Play,
 Pause,
 X,
 CheckCircle2,
 XCircle,
 Loader2,
 ChevronRight,
 RefreshCw,
 Eye,
 AlertTriangle,
 ExternalLink,
 } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Badge } from '../../components/ui/badge';
import TabHeader from '../../components/servers/tabs/TabHeader';
import { BracketLabel } from '../../components/deck/primitives';
import StatGrid from '../../components/servers/tabs/StatGrid';
import TabLoadingState from '../../components/servers/tabs/TabLoadingState';
import TabEmptyState from '../../components/servers/tabs/TabEmptyState';
import TabErrorState from '../../components/servers/tabs/TabErrorState';
import ConfirmDialog from '../../components/shared/ConfirmDialog';
import { migrationApi } from '../../services/api/migration';
import { notifySuccess, notifyError, notifyInfo } from '../../utils/notify';
import { formatDate, formatDateTime } from '@/i18n/format';
import type {
 MigrationJob,
 MigrationStep,
 PterodactylTestResult,
 MigrationScope,
 CatalystNodeOption,
 } from '../../types/migration';
import { MIGRATION_PHASES } from '../../types/migration';
import { getLocalizedErrorMessage } from '../../i18n/api-errors';
import { StatusBadge, PhaseIcon, ProgressBar, PhaseSteps, NodeMappingSection, ServerMappingList, BackupSlotWarnings } from '../../components/migration/migrationParts.js';
import { stepStatusConfig, stepStatusLabel, phaseLabel, stepLabel, skipReason, formatDuration } from '../../components/migration/migrationHelpers.js';





























// Stable empty default — inline `[]` creates a new array every render and
// trips the React 19 prev-state sync into an infinite loop while jobs load.
const EMPTY_MIGRATION_JOBS: MigrationJob[] = [];
// ── Main Component ──
export default function MigrationPage() {
 const { t } = useTranslation(['admin-infra', 'server-tabs']);

 // State
 const [activeTab, setActiveTab] = useState<'new' | 'progress' | 'history'>('new');
 const [panelUrl, setPanelUrl] = useState('');
 const [apiKey, setApiKey] = useState('');
 const [showKey, setShowKey] = useState(false);
 const [clientApiKey, setClientApiKey] = useState('');
 const [showClientKey, setShowClientKey] = useState(false);
 const [migrationScope, setMigrationScope] = useState<MigrationScope>('full');
 const [nodeMappings, setNodeMappings] = useState<Record<string, string>>({});
 const [serverMappings, setServerMappings] = useState<Record<string, string>>({});
 const [testResult, setTestResult] = useState<PterodactylTestResult | null>(null);
 const [testing, setTesting] = useState(false);
 const [activeJobId, setActiveJobId] = useState<string | null>(null);
 // Cancelling a job cannot be undone, so it asks first.
 const [confirmCancel, setConfirmCancel] = useState(false);

 // Fetch Catalyst nodes (migration targets)
 const { data: catalystNodes = [] } = useQuery<CatalystNodeOption[]>({
 queryKey: qk.catalystNodes(),
 queryFn: migrationApi.getCatalystNodes,
 staleTime: 5 * 60 * 1000,
 });

 const onlineNodes = catalystNodes.filter(n => n.isOnline);

 // Fetch migration jobs
 const { data: jobs, isLoading: loadingJobs } = useQuery<MigrationJob[]>({
 queryKey: qk.migrationJobs(),
 queryFn: migrationApi.listJobs,
 staleTime: 30_000,
 // Primary: migration_job_updated admin SSE. Safety poll while any job is active.
 refetchInterval: (query) => {
 const data = query.state.data;
 if (!Array.isArray(data)) return false;
 const hasActive = data.some(j => ['running', 'validating', 'paused'].includes(j.status));
 return hasActive ? 10_000 : false;
 },
 });

 // Ensure jobs is always an array for safe usage.
 const safeJobs = Array.isArray(jobs) ? jobs : EMPTY_MIGRATION_JOBS;

 // Fetch active job
 const { data: activeJob } = useQuery({
 queryKey: qk.migrationJob(activeJobId!),
 queryFn: () => migrationApi.getStatus(activeJobId!),
 enabled: !!activeJobId,
 staleTime: 5_000,
 // Primary: migration_job_updated SSE patches/invalidates this key.
 refetchInterval: (query) => {
 const job = query.state.data;
 if (!job) return false;
 return ['running', 'validating', 'paused'].includes(job.status) ? 10_000 : false;
 },
 });

 // Fetch steps for active job
 const { data: activeSteps } = useQuery({
 queryKey: qk.migrationSteps(activeJobId!),
 queryFn: () => migrationApi.getSteps(activeJobId!),
 enabled: !!activeJobId,
 staleTime: 5_000,
 // Primary: migration_step_updated SSE. Safety poll while job active.
 refetchInterval: (_query) => {
 const job = activeJob;
 if (!job) return false;
 return ['running', 'validating', 'paused'].includes(job.status) ? 10_000 : false;
 },
 });

 // Notify on job completion/failure
 const prevJobStatusRef = useRef<string | null>(null);
 const jobStatus = activeJob?.status;
 const jobError = activeJob?.error;
 useEffect(() => {
 if (!jobStatus) return;
 const prev = prevJobStatusRef.current;
 if (prev && prev === 'running' && jobStatus === 'completed') {
 notifySuccess(t('migration.toast.completed'));
 }
 if (prev && prev === 'running' && jobStatus === 'failed') {
 notifyError(t('migration.toast.failed', { error: jobError || t('migration.unknownError') }));
 }
 prevJobStatusRef.current = jobStatus;
 }, [jobStatus, jobError, t]);

 // Auto-detect active job via state sync during render
 const [prevSafeJobs, setPrevSafeJobs] = useState(safeJobs);
 if (safeJobs !== prevSafeJobs) {
 setPrevSafeJobs(safeJobs);
 if (safeJobs) {
 const active = safeJobs.find(j => j.status === 'running' || j.status === 'validating' || j.status === 'paused');
 if (active && active.id !== activeJobId) {
 setActiveJobId(active.id);
 setActiveTab('progress');
 }
 }
 }

 // Mutations
 const testMutation = useMutation({
 mutationFn: () => migrationApi.testConnection(panelUrl, apiKey, clientApiKey || undefined),
 onMutate: () => { setTesting(true); setTestResult(null); },
 onSettled: () => { setTesting(false); },
 onSuccess: (data) => {
 setTestResult(data);
 if (data.success) {
 notifySuccess(t('migration.toast.connected'));
 } else {
 notifyError(data.error || t('migration.toast.connectionFailed'));
 }
 },
 onError: (err: unknown) => {
 setTestResult({ success: false, error: getLocalizedErrorMessage(err) });
 notifyError(t('migration.toast.connectionTestFailed'));
 },
 });

 const startMutation = useMutation({
 mutationFn: () => migrationApi.start({
 url: panelUrl,
 key: apiKey,
 clientApiKey: clientApiKey || undefined,
 scope: migrationScope,
 nodeMappings,
 serverMappings,
 }),
 onSuccess: (data) => {
 setActiveJobId(data.jobId);
 setActiveTab('progress');
 notifySuccess(t('migration.toast.started'));
 },
 onSettled: () => {
 queryClient.invalidateQueries({ queryKey: qk.migrationJobs() });
 },
 onError: (err: unknown) => {
 notifyError(err);
 },
 });

 const pauseMutation = useMutation({
 mutationFn: () => migrationApi.pause(activeJobId!),
 onSuccess: () => {
 notifyInfo(t('migration.toast.paused'));
 },
 onSettled: () => {
 queryClient.invalidateQueries({ queryKey: qk.migrationJob(activeJobId!) });
 queryClient.invalidateQueries({ queryKey: qk.migrationJobs() });
 },
 onError: (err: unknown) => notifyError(err),
 });

 const resumeMutation = useMutation({
 mutationFn: () => migrationApi.resume(activeJobId!),
 onSuccess: () => {
 notifySuccess(t('migration.toast.resumed'));
 },
 onSettled: () => {
 queryClient.invalidateQueries({ queryKey: qk.migrationJob(activeJobId!) });
 queryClient.invalidateQueries({ queryKey: qk.migrationJobs() });
 },
 onError: (err: unknown) => notifyError(err),
 });

 const cancelMutation = useMutation({
 mutationFn: () => migrationApi.cancel(activeJobId!),
 onSuccess: () => {
 notifyInfo(t('migration.toast.cancelled'));
 },
 onSettled: () => {
 queryClient.invalidateQueries({ queryKey: qk.migrationJob(activeJobId!) });
 queryClient.invalidateQueries({ queryKey: qk.migrationJobs() });
 },
 onError: (err: unknown) => notifyError(err),
 });

 const retryMutation = useMutation({
 mutationFn: (stepId: string) => migrationApi.retryStep(activeJobId!, stepId),
 onSuccess: () => {
 notifySuccess(t('migration.toast.stepQueued'));
 },
 onSettled: () => {
 queryClient.invalidateQueries({ queryKey: qk.migrationJob(activeJobId!) });
 queryClient.invalidateQueries({ queryKey: qk.migrationSteps(activeJobId!) });
 },
 onError: (err: unknown) => notifyError(err),
 });

 const handleRetryStep = useCallback((stepId: string) => {
 retryMutation.mutate(stepId);
 }, [retryMutation]);

 // Group steps by phase
 const stepsByPhase = useMemo(() => {
 if (!activeSteps?.steps) return {};
 const grouped: Record<string, MigrationStep[]> = {};
 for (const step of activeSteps.steps) {
 if (!grouped[step.phase]) grouped[step.phase] = [];
 grouped[step.phase].push(step);
 }
 return grouped;
 }, [activeSteps]);

 // Calculate phase statuses from steps
 const phaseStatuses = useMemo(() => {
 const statuses: Record<string, 'pending' | 'running' | 'completed' | 'failed' | 'skipped'> = {};
 for (const phase of MIGRATION_PHASES) {
 const steps = stepsByPhase[phase.id] || [];
 if (steps.length === 0) {
 statuses[phase.id] = 'pending';
 } else if (steps.some(s => s.status === 'running')) {
 statuses[phase.id] = 'running';
 } else if (steps.every(s => s.status === 'completed' || s.status === 'skipped')) {
 statuses[phase.id] = 'completed';
 } else if (steps.some(s => s.status === 'failed')) {
 statuses[phase.id] = 'failed';
 } else if (steps.every(s => s.status === 'skipped')) {
 statuses[phase.id] = 'skipped';
 } else {
 statuses[phase.id] = 'pending';
 }
 }
 return statuses;
 }, [stepsByPhase]);

 // Ref to scroll active phase into view
 const activePhaseRef = useRef<HTMLDivElement>(null);
 useEffect(() => {
 if (activePhaseRef.current) {
 activePhaseRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
 }
 }, [activeJob?.currentPhase]);

 // Elapsed time counter for running jobs
 const startedAt = activeJob?.startedAt;
 const status = activeJob?.status;
 const shouldRun = Boolean(startedAt) && status !== undefined && ['running', 'validating'].includes(status);
 const [elapsed, setElapsed] = useState(() => {
 if (!shouldRun || !startedAt) return 0;
 return Date.now() - new Date(startedAt).getTime();
 });
 const [prevShouldRun, setPrevShouldRun] = useState(shouldRun);
 if (shouldRun !== prevShouldRun) {
 setPrevShouldRun(shouldRun);
 if (!shouldRun) setElapsed(0);
 }
 useEffect(() => {
 if (!shouldRun || !startedAt) return;
 const startTime = new Date(startedAt).getTime();
 const timer = setInterval(() => setElapsed(Date.now() - startTime), 1000);
 return () => clearInterval(timer);
 }, [shouldRun, startedAt]);

 const tabs = [
 { id: 'new' as const, label: t('migration.tabs.new') },
 { id: 'progress' as const, label: t('migration.tabs.active'), show: !!activeJobId },
 { id: 'history' as const, label: t('migration.tabs.history') },
 ].filter((tab) => tab.show !== false);

 return (
 <div className="space-y-5">
 {/* Page Header */}
 <TabHeader
 icon={ArrowRightLeft}
 title={t('migration.title')}
 description={t('migration.description')}
 actions={<LastUpdated queryKey={qk.migrationJobs()} />}
 />

 {/* Tab Bar */}
 <div className="inline-flex gap-0.5 rounded-sm border border-border/50 bg-surface-1/40 p-0.5">
 {tabs.map(tab => (
 <button
 key={tab.id}
 onClick={() => setActiveTab(tab.id)}
 className={cn(
 'h-7 rounded-sm px-3 text-mini font-medium transition-colors',
 activeTab === tab.id
 ? 'bg-card text-foreground ring-1 ring-border'
 : 'text-muted-foreground hover:text-foreground'
 )}
 >
 {tab.label}
 </button>
 ))}
 </div>

 {/* TAB: New Migration */}
 {activeTab === 'new' && (
      <div>
      <div className="deck-panel">
        <div className="border-b border-border/50 bg-surface-1/40 px-3 py-1.5">
          <BracketLabel>{t('migration.connect.title')}</BracketLabel>
          <p className="mt-0.5 text-micro text-muted-foreground">{t('migration.connect.description')}</p>
        </div>
        <div className="p-3">


 <div className="space-y-4">
 {/* Panel URL */}
 <div className="space-y-1.5">
 <label className="type-overline">{t('migration.connect.panelUrl')}</label>
 <Input
 value={panelUrl}
 onChange={(e) => setPanelUrl(e.target.value)}
 placeholder="http://panel.example.com"
 className="h-8 rounded-sm border-border/40 bg-card text-mini"
 />
 </div>

 {/* API Key */}
 <div className="space-y-1.5">
 <label className="type-overline">{t('migration.connect.apiKey')}</label>
 <div className="relative">
 <Input
 value={apiKey}
 onChange={(e) => setApiKey(e.target.value)}
 type={showKey ? 'text' : 'password'}
 placeholder="ptla_..."
 className="h-8 rounded-sm border-border/40 bg-card pr-10 font-mono text-mini"
 />
 <button
 type="button"
 onClick={() => setShowKey(!showKey)}
 className="absolute right-1.5 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground"
 title={showKey ? t('server-tabs:files.sftp.hidePassword') : t('server-tabs:files.sftp.showPassword')}
 aria-label={showKey ? t('server-tabs:files.sftp.hidePassword') : t('server-tabs:files.sftp.showPassword')}
 >
 <Eye className="h-4 w-4" />
 </button>
 </div>
 </div>

 {/* Client API Key */}
 <div className="space-y-1.5">
 <label className="type-overline">
 {t('migration.connect.clientApiKey')}{" "}
 <span className="text-muted-foreground font-normal">{t('migration.connect.clientApiKeyHint')}</span>
 </label>
 <div className="relative">
 <Input
 value={clientApiKey}
 onChange={(e) => setClientApiKey(e.target.value)}
 type={showClientKey ? 'text' : 'password'}
 placeholder="ptlc_..."
 className="h-8 rounded-sm border-border/40 bg-card pr-10 font-mono text-mini"
 />
 <button
 type="button"
 onClick={() => setShowClientKey(!showClientKey)}
 className="absolute right-1.5 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground"
 title={showClientKey ? t('server-tabs:files.sftp.hidePassword') : t('server-tabs:files.sftp.showPassword')}
 aria-label={showClientKey ? t('server-tabs:files.sftp.hidePassword') : t('server-tabs:files.sftp.showPassword')}
 >
 <Eye className="h-4 w-4" />
 </button>
 </div>
 <p className="text-mini text-muted-foreground">
 {t('migration.connect.clientApiKeyNote')}
 </p>
 </div>

 {/* Test Result */}
 {testResult && (
 <div className={`rounded-sm border p-3 ${
 testResult.success
 ? 'border-success/30 bg-success/5'
 : 'border-danger/30 bg-danger/5'
 }`}>
 <div className="flex items-center gap-2 mb-2">
 {testResult.success ? (
 <CheckCircle2 className="h-4 w-4 text-success" />
 ) : (
 <XCircle className="h-4 w-4 text-destructive" />
 )}
 <span className={`text-sm font-medium ${testResult.success ? 'text-success' : 'text-destructive'}`}>
 {testResult.success ? t('migration.test.connected', { version: testResult.version || '1.x' }) : t('migration.test.failed')}
 </span>
 </div>
 {!testResult.success ? (
 <p className="text-sm text-destructive">{testResult.error}</p>
 ) : testResult.stats ? (
 <StatGrid
 items={[
 { label: t('migration.test.locations'), value: testResult.stats.locations },
 { label: t('migration.test.nodes'), value: testResult.stats.nodes },
 { label: t('migration.test.nests'), value: testResult.stats.nests },
 { label: t('migration.test.users'), value: testResult.stats.users },
 { label: t('migration.test.servers'), value: testResult.stats.servers },
 ]}
 columns={3}
 className="mt-2"
 />
 ) : null}
 </div>
 )}

 {/* Backup slot warnings */}
 <BackupSlotWarnings serversList={testResult?.serversList} />

 {/* Migration Scope (only shown after successful test) */}
 {testResult?.success && (
 <div className="space-y-3">
 <label className="type-overline">{t('migration.scope.title')}</label>
 <div className="grid grid-cols-3 gap-2">
 {([
 { value: 'full' as const, label: t('migration.scope.full'), desc: t('migration.scope.fullDescription') },
 { value: 'node' as const, label: t('migration.scope.node'), desc: t('migration.scope.nodeDescription') },
 { value: 'server' as const, label: t('migration.scope.server'), desc: t('migration.scope.serverDescription') },
 ]).map(opt => (
 <button
 key={opt.value}
 onClick={() => {
 setMigrationScope(opt.value);
 setNodeMappings({});
 setServerMappings({});
 }}
 className={`rounded-sm border p-2.5 text-left transition-colors ${
 migrationScope === opt.value
 ? 'border-primary bg-primary/10'
 : 'border-border bg-surface-1 hover:border-border'
 }`}
 >
 <div className="text-data font-medium text-foreground">
 {opt.label}
 </div>
 <div className="text-mini text-muted-foreground mt-0.5">{opt.desc}</div>
 </button>
 ))}
 </div>
 </div>
 )}

 {/* Online nodes warning */}
 {testResult?.success && onlineNodes.length === 0 && (
 <TabErrorState
 message={t('migration.noOnlineNodes')}
 />
 )}

 {/* Node Mapping (full / node scope) */}
 {testResult?.success && (migrationScope === 'full' || migrationScope === 'node')
 && testResult.nodesList && testResult.nodesList.length > 0 && onlineNodes.length > 0 && (
 <NodeMappingSection
 nodes={testResult.nodesList}
 servers={testResult.serversList || []}
 nodeMappings={nodeMappings}
 setNodeMappings={setNodeMappings}
 onlineNodes={onlineNodes}
 scope={migrationScope}
 />
 )}

 {/* Server Mapping (server scope) */}
 {testResult?.success && migrationScope === 'server'
 && testResult.serversList && testResult.serversList.length > 0 && onlineNodes.length > 0 && (
 <ServerMappingList
 servers={testResult.serversList}
 serverMappings={serverMappings}
 setServerMappings={setServerMappings}
 onlineNodes={onlineNodes}
 />
 )}

 {/* Mapping summary */}
 {testResult?.success && onlineNodes.length > 0 && (
 <div className="text-mini text-muted-foreground space-y-1">
 {migrationScope === 'server' && (
 <p>{t('migration.summary.serversMapped', { mapped: Object.keys(serverMappings).length, total: testResult.serversList?.length || 0 })}</p>
 )}
 {(migrationScope === 'full' || migrationScope === 'node') && (
 <p>{t('migration.summary.nodesMapped', {
 mapped: Object.keys(nodeMappings).length,
 total: migrationScope === 'full' ? testResult.nodesList?.length || 0 : t('migration.summary.selected'),
 })}</p>
 )}
 </div>
 )}

 {/* Actions */}
 </div>
 </div>
 <div className="flex items-center justify-end gap-3 border-t border-border/50 bg-surface-1/40 px-3 py-1.5">
 <Button
 onClick={() => testMutation.mutate()}
 disabled={!panelUrl || !apiKey || testing}
 variant="outline"
 className="h-8 gap-2 px-3 text-mini"
 >
 {testing ? (
 <Loader2 className="h-4 w-4 animate-spin" />
 ) : (
 <ExternalLink className="h-4 w-4" />
 )}
 {t('migration.testConnection')}
 </Button>
 <Button
 onClick={() => startMutation.mutate()}
 disabled={
 !testResult?.success ||
 startMutation.isPending ||
 onlineNodes.length === 0 ||
 (migrationScope === 'server' && Object.keys(serverMappings).length === 0) ||
 ((migrationScope === 'full') && Object.keys(nodeMappings).length !== (testResult.nodesList?.length || 0)) ||
 (migrationScope === 'node' && Object.keys(nodeMappings).length === 0)
 }
 className="h-8 gap-2 px-3 text-mini"
 >
 {startMutation.isPending ? (
 <Loader2 className="h-4 w-4 animate-spin" />
 ) : (
 <Play className="h-4 w-4" />
 )}
 {t('migration.startMigration')}
 </Button>
 </div>
 </div>
 </div>
 )}

 {/* TAB: Active Migration Progress */}
 {activeTab === 'progress' && activeJob && (
 <div className="space-y-5">
 {/* Status Header */}
 <div className="deck-panel">
 <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/50 bg-surface-1/40 px-3 py-1.5">
 <div className="flex items-center gap-3">
 <StatusBadge status={activeJob.status} />
 <div>
 <h2 className="text-lg font-semibold text-foreground">{t('migration.progress.title')}</h2>
 <p className="text-sm text-muted-foreground">
 {activeJob.sourceUrl}
 {activeJob.currentPhase && (
 <span className="text-muted-foreground">
 {' '}— {t('migration.progress.phase')} <span className="text-foreground">{phaseLabel(t, activeJob.currentPhase)}</span>
 </span>
 )}
 </p>
 </div>
 </div>
 <div className="flex gap-2">
 {activeJob.status === 'running' && (
 <Button
 onClick={() => pauseMutation.mutate()}
 disabled={pauseMutation.isPending}
 variant="outline"
 size="sm"
 className="h-8 gap-1.5 px-3 text-mini"
 >
 <Pause className="h-3.5 w-3.5" />
 {t('migration.actions.pause')}
 </Button>
 )}
 {activeJob.status === 'paused' && (
 <Button
 onClick={() => resumeMutation.mutate()}
 disabled={resumeMutation.isPending}
 size="sm"
 className="h-8 gap-1.5 px-3 text-mini"
 >
 <Play className="h-3.5 w-3.5" />
 {t('migration.actions.resume')}
 </Button>
 )}
 {(activeJob.status === 'running' || activeJob.status === 'paused') && (
 <Button
 onClick={() => setConfirmCancel(true)}
 disabled={cancelMutation.isPending}
 variant="destructive"
 size="sm"
 className="h-8 gap-1.5 px-3 text-mini"
 >
 {cancelMutation.isPending ? (
   <Loader2 className="h-3.5 w-3.5 animate-spin" />
 ) : (
   <X className="h-3.5 w-3.5" />
 )}
 {t('common:actions.cancel')}
 </Button>
 )}
 </div>
 </div>

 <div className="p-3">
 {/* Progress Bar */}
 <ProgressBar progress={activeJob.progress} />

 {/* Current step detail */}
 {['running', 'validating'].includes(activeJob.status) && activeJob.currentPhase && (() => {
 const phaseSteps = stepsByPhase[activeJob.currentPhase] || [];
 const runningStep = phaseSteps.find(s => s.status === 'running');
 if (!runningStep) return null;
 return (
 <div className="mt-3 flex items-center gap-2 text-mini text-primary">
 <Loader2 className="h-3 w-3 animate-spin" />
 <span>
 {stepLabel(t, runningStep.action, runningStep.metadata as Record<string, unknown>)}
 {runningStep.sourceId && <span className="text-primary/60"> #{runningStep.sourceId}</span>}
 </span>
 </div>
 );
 })()}
 {activeJob.error && (
 <div className="mt-4 rounded-sm border border-danger/25 bg-danger/5 p-3">
 <div className="flex items-center gap-2 text-destructive">
 <AlertTriangle className="h-4 w-4" />
 <span className="text-sm font-medium">{t('common:status.error')}</span>
 </div>
 <p className="text-sm text-destructive/80 mt-1">{activeJob.error}</p>
 </div>
 )}

 {/* Timing & Stats */}
 <div className="flex gap-6 mt-4 text-mini text-muted-foreground">
 <span>{t('migration.progress.started', { date: activeJob.startedAt ? formatDateTime(activeJob.startedAt) : '—' })}</span>
 {['running', 'validating'].includes(activeJob.status) && elapsed > 0 && (
 <span className="text-muted-foreground font-medium">{t('migration.progress.elapsed', { duration: formatDuration(elapsed) })}</span>
 )}
 {activeJob.completedAt && activeJob.startedAt && (
 <span className="text-muted-foreground">
 {t('migration.progress.duration', { duration: formatDuration(new Date(activeJob.completedAt).getTime() - new Date(activeJob.startedAt).getTime()) })}
 </span>
 )}
 </div>
 </div>
 </div>

 {/* Phase List */}
 <div className="deck-panel overflow-hidden">
 <div className="flex items-center border-b border-border/50 bg-surface-1/40 px-3 py-1.5">
 <BracketLabel>{t('migration.phases.title')}</BracketLabel>
 </div>
 <div>
 {MIGRATION_PHASES.map((phase) => {
 const status = phaseStatuses[phase.id] || 'pending';
 const steps = stepsByPhase[phase.id] || [];
 const sc = stepStatusConfig[status];
 const PhaseIconComp = PhaseIcon;
 const isCurrentPhase = activeJob.currentPhase === phase.id;

 const failedInPhase = steps.filter(s => s.status === 'failed').length;

 return (
 <div
 key={phase.id}
 ref={isCurrentPhase ? activePhaseRef : undefined}
 className={`border-b border-border/50 last:border-0 ${
 isCurrentPhase ? 'bg-primary/5' : ''
 }`}
 >
 <div className="flex items-center gap-3 px-3 py-2">
 <div className={`flex-shrink-0 ${sc.color}`}>
 {status === 'running' ? (
 <Loader2 className="h-4 w-4 animate-spin" />
 ) : (
 <PhaseIconComp phaseId={phase.id} />
 )}
 </div>
 <div className="flex-1 min-w-0">
 <div className="flex items-center gap-2">
 <span className="text-data font-medium text-foreground">{phaseLabel(t, phase.id)}</span>
 {isCurrentPhase && (
 <Badge variant="default" className="text-micro px-1.5 py-0">{t('migration.phases.current')}</Badge>
 )}
 </div>
 <div className="text-mini text-muted-foreground mt-0.5">
 {(() => {
 if (steps.length === 0) {
 return t('migration.phases.waiting');
 }
 const skippedInPhase = steps.filter(s => s.status === 'skipped' || (s.status === 'completed' && skipReason(t, s.status, s.metadata as Record<string, unknown>)));
 const realCompleted = steps.filter(s => s.status === 'completed' && !skipReason(t, s.status, s.metadata as Record<string, unknown>));
 const parts: string[] = [];
 if (realCompleted.length > 0) parts.push(t('migration.progress.completed', { value: realCompleted.length }));
 if (skippedInPhase.length > 0) parts.push(t('migration.progress.skipped', { value: skippedInPhase.length }));
 if (failedInPhase > 0) parts.push(t('migration.progress.failed', { value: failedInPhase }));
 return parts.join(' · ') || t('migration.phases.steps', { value: steps.length });
 })()}
 </div>
 {/* Inline error preview for phase with failures */}
 {failedInPhase > 0 && status !== 'running' && (
 <div className="mt-1.5">
 {steps.filter(s => s.status === 'failed').slice(0, 2).map(s => (
 <div key={s.id} className="text-micro text-destructive/80 truncate max-w-md">
 {stepLabel(t, s.action, s.metadata as Record<string, unknown>)}: {s.error}
 </div>
 ))}
 {failedInPhase > 2 && (
 <div className="text-micro text-muted-foreground">
 {t('migration.phases.moreErrors', { value: failedInPhase - 2 })}
 </div>
 )}
 </div>
 )}
 </div>
 <span className={`text-mini font-medium ${sc.color}`}>
 {stepStatusLabel(t, status)}
 </span>
 </div>
 {steps.length > 0 && (
 <PhaseSteps
 steps={steps}
 onRetry={handleRetryStep}
 retryingStepId={retryMutation.isPending ? (retryMutation.variables as string | undefined) ?? null : null}
 />
 )}
 </div>
 );
 })}
 </div>
 </div>
 </div>
 )}

 {/* TAB: Active Migration - No Job */}
 {activeTab === 'progress' && !activeJob && (
 <TabEmptyState
 title={t('migration.empty.noActive')}
 description={t('migration.empty.noActiveDescription')}
 />
 )}

 {/* TAB: History */}
 {activeTab === 'history' && (
 <div className="deck-panel overflow-hidden">
 <div className="flex items-center justify-between border-b border-border/50 bg-surface-1/40 px-3 py-1.5">
 <BracketLabel>{t('migration.history.title')}</BracketLabel>
 <button
 onClick={() => queryClient.invalidateQueries({ queryKey: qk.migrationJobs() })}
 className="flex h-7 w-7 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground"
 >
 <RefreshCw className="h-3.5 w-3.5" />
 </button>
 </div>
 {loadingJobs ? (
 <TabLoadingState rows={4} />
 ) : safeJobs.length === 0 ? (
 <TabEmptyState
 title={t('migration.empty.noJobs')}
 description={t('migration.empty.noJobsDescription')}
 />
 ) : (
 <div className="divide-y divide-border/40">
 {safeJobs.map(job => (
 <button
 key={job.id}
 onClick={() => {
 setActiveJobId(job.id);
 setActiveTab('progress');
 }}
 className="flex w-full items-center gap-4 px-3 py-1.5 text-left transition-colors hover:bg-surface-1/40"
 >
 <StatusBadge status={job.status} />
 <div className="flex-1 min-w-0">
 <div className="text-sm text-foreground truncate">{job.sourceUrl}</div>
 <div className="text-mini text-muted-foreground">
 {t('migration.history.jobSteps', { completed: job.progress?.completed || 0, total: job.progress?.total || 0 })}
 {' · '}
 {formatDate(job.createdAt)}
 </div>
 </div>
 {job.error && (
 <AlertTriangle className="h-4 w-4 text-destructive flex-shrink-0" />
 )}
 <ChevronRight className="h-4 w-4 text-muted-foreground flex-shrink-0" />
 </button>
 ))}
 </div>
 )}
 </div>
 )}

 {/* Cancel running/paused job — irreversible, so it is confirmed. */}
 <ConfirmDialog
 open={confirmCancel}
 title={t('migration.cancelTitle')}
 message={t('migration.cancelConfirm')}
 confirmText={t('migration.actions.cancelJob')}
 cancelText={t('common:actions.cancel')}
 variant="danger"
 loading={cancelMutation.isPending}
 onConfirm={() =>
 cancelMutation.mutate(undefined, { onSuccess: () => setConfirmCancel(false) })
 }
 onCancel={() => {
 if (!cancelMutation.isPending) setConfirmCancel(false);
 }}
 />
 </div>
 );
}
