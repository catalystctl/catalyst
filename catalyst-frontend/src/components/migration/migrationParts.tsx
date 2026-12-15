import { useState, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Pause, CheckCircle2, XCircle, Clock, Loader2, ChevronRight, ChevronDown, RefreshCw, AlertTriangle, Server, MapPin, Users, Database, HardDrive, Shield, ArrowRight, Wifi } from 'lucide-react';
import { Button } from '../ui/button';
import { Badge } from '../ui/badge';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Meter } from '../deck/primitives';
import type { MigrationStep, MigrationScope, CatalystNodeOption, PterodactylNodeInfo, PterodactylServerInfo } from '../../types/migration';
import { statusConfig, statusLabel, stepStatusConfig, stepLabel, skipReason, formatDuration } from './migrationHelpers.js';











// ── Status helpers ──


export function StatusBadge({ status }: { status: string }) {
  const { t } = useTranslation('admin-infra');
  const config = statusConfig[status] || statusConfig.pending;
  const Icon = config.icon;
  return (
    <Badge variant={config.variant} className="gap-1.5">
      {status === 'running' || status === 'validating' ? (
        <Icon className="h-3 w-3 animate-spin" />
      ) : (
        <Icon className="h-3 w-3" />
      )}
      {statusLabel(t, status)}
    </Badge>
  );
}







/** Localized label for a migration phase id (see MIGRATION_PHASES). */


// Human-readable step labels


// Derive a human-readable skip reason from step metadata


// ── Phase icon mapping ──
export function PhaseIcon({ phaseId }: { phaseId: string }) {
 const iconMap: Record<string, any> = {
 validate: CheckCircle2,
 locations: MapPin,
 nodes: Server,
 templates: Shield,
 users: Users,
 servers: Server,
 databases: Database,
 schedules: Clock,
 backups: HardDrive,
 files: HardDrive,
 };
 const Icon = iconMap[phaseId] || CheckCircle2;
 return <Icon className="h-4 w-4" />;
}

// ── Duration formatter ──


// ── Progress Bar ──
export function ProgressBar({ progress }: { progress: { total: number; completed: number; failed: number; skipped: number } }) {
 const { t } = useTranslation('admin-infra');
 const pct = progress.total > 0 ? Math.round(((progress.completed + progress.failed + progress.skipped) / progress.total) * 100) : 0;
 return (
 <div className="space-y-1">
 <div className="flex justify-between text-mini text-muted-foreground">
 <span>{t('migration.progress.completed', { value: progress.completed })}</span>
 <span>{t('migration.progress.failed', { value: progress.failed })}</span>
 <span>{pct}%</span>
 </div>
 <Meter value={pct} width="w-full" />
 </div>
 );
}

// ── Phase Step List ──
export function PhaseSteps({
  steps,
  onRetry,
  retryingStepId,
}: {
  steps: MigrationStep[];
  onRetry: (stepId: string) => void;
  /** Step whose retry is in flight — disables and spins only that button. */
  retryingStepId?: string | null;
}) {
  const { t } = useTranslation('admin-infra');
  const [expanded, setExpanded] = useState(false);
 const [errorStepId, setErrorStepId] = useState<string | null>(null);

 if (steps.length === 0) return null;

 const failedSteps = steps.filter(s => s.status === 'failed');
 // Auto-expand if there are failures
 const showExpanded = expanded || failedSteps.length > 0;

 return (
 <div className="mt-1.5 ml-6 space-y-0.5">
 {(showExpanded ? steps : steps.slice(0, 5)).map((step) => {
 const sc = stepStatusConfig[step.status] || stepStatusConfig.pending;
 const StepIcon = sc.icon;
 const showError = step.status === 'failed' && errorStepId === step.id;
 return (
 <div
 key={step.id}
 className={`${sc.bg} rounded-sm px-2 py-1 -mx-2`}
 >
 <div className="flex items-center gap-2">
 <StepIcon className={`h-3 w-3 flex-shrink-0 ${sc.color} ${step.status === 'running' ? 'animate-spin' : ''}`} />
 <span className="text-mini text-foreground flex-1 truncate">
 {stepLabel(t, step.action, step.metadata as Record<string, unknown>)}
 {step.sourceId && (
 <span className="text-muted-foreground"> #{step.sourceId}</span>
 )}
 {skipReason(t, step.status, step.metadata as Record<string, unknown>) && (
 <span className="text-muted-foreground ml-1.5">
 — {skipReason(t, step.status, step.metadata as Record<string, unknown>)}
 </span>
 )}
 </span>
 <span className="text-mini text-muted-foreground flex-shrink-0">{formatDuration(step.durationMs)}</span>
 {step.status === 'failed' && (
 <div className="flex items-center gap-1.5 flex-shrink-0">
 <Button
   type="button"
   variant="ghost"
   size="icon-sm"
   className="h-7 w-7"
   onClick={() => setErrorStepId(showError ? null : step.id)}
   title={t('migration.steps.toggleErrorDetails')}
   aria-label={t('migration.steps.toggleErrorDetails')}
 >
 {showError ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
 </Button>
 <Button
   type="button"
   variant="outline"
   size="icon-sm"
   className="h-7 w-7 text-primary"
   onClick={() => onRetry(step.id)}
   disabled={retryingStepId === step.id}
   title={t('common:actions.retry')}
   aria-label={t('common:actions.retry')}
 >
 {retryingStepId === step.id ? (
   <Loader2 className="h-3 w-3 animate-spin" />
 ) : (
   <RefreshCw className="h-3 w-3" />
 )}
 </Button>
 </div>
 )}
 {step.status === 'completed' && step.metadata && (
 <CheckCircle2 className="h-3 w-3 text-success/50 flex-shrink-0" />
 )}
 </div>
 {showError && step.error && (
 <div className="mt-1 pl-5">
 <p className="text-mini text-destructive bg-danger/5 border border-danger/20 rounded-sm px-2 py-1.5 break-all">
 {step.error}
 </p>
 </div>
 )}
 </div>
 );
 })}
 {steps.length > 5 && failedSteps.length === 0 && (
 <button
 onClick={() => setExpanded(!expanded)}
 className="flex items-center gap-1 text-mini text-muted-foreground hover:text-foreground mt-0.5"
 >
 {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
 {expanded ? t('migration.steps.showLess') : t('migration.steps.more', { value: steps.length - 5 })}
 </button>
 )}
 </div>
 );
}


// ── Server Import Summary ──
export function ServerImportSummary({ server }: { server: PterodactylServerInfo }) {
 const { t } = useTranslation('admin-infra');
 const items: Array<{ label: string; value: number | string | boolean; icon: any }> = [
 { label: t('migration.serverResources.memory'), value: `${server.memory} MB`, icon: HardDrive },
 { label: t('migration.serverResources.disk'), value: `${server.disk} MB`, icon: HardDrive },
 { label: t('migration.serverResources.cpu'), value: `${server.cpu}%`, icon: Server },
 ];

 const imports: Array<{ label: string; count: number; icon: any; zeroLabel?: string }> = [
 { label: t('migration.imports.schedules'), count: server.schedules, icon: Clock },
 { label: t('migration.imports.subusers'), count: server.subusers, icon: Users },
 { label: t('migration.imports.databases'), count: server.databases, icon: Database },
 { label: t('migration.imports.serverFiles'), count: server.backupSlots > 0 ? 1 : 0, icon: HardDrive, zeroLabel: t('migration.imports.noBackupSlots') },
 ];

 return (
 <div className="mt-2 ml-1 space-y-2">
 {/* Server resources */}
 <div className="flex flex-wrap gap-x-4 gap-y-1">
 {items.map(item => (
 <span key={item.label} className="flex items-center gap-1.5 text-mini text-muted-foreground">
 <item.icon className="h-3 w-3 text-muted-foreground" />
 <span className="text-muted-foreground">{item.label}:</span>
 <span className="text-foreground font-medium">{item.value}</span>
 </span>
 ))}
 {server.suspended && (
 <span className="flex items-center gap-1.5 text-mini text-warning">
 <Pause className="h-3 w-3" />
 {t('common:status.suspended')}
 </span>
 )}
 </div>

 {/* What gets imported */}
 <div className="type-overline">{t('migration.sections.allocations')}</div>
 {server.allocations && server.allocations.length > 0 ? (
 <div className="flex flex-wrap gap-1.5">
 {server.allocations.map(allocation => (
 <span
 key={allocation.id}
 className="inline-flex max-w-full items-center gap-1 rounded-sm border border-border/50 bg-surface-2 px-2 py-1 font-mono text-micro text-foreground"
 >
 <span className="truncate">{allocation.alias || allocation.ip}:{allocation.port}</span>
 {allocation.primary && (
 <span className="font-sans text-micro text-muted-foreground">{t('migration.primary')}</span>
 )}
 </span>
 ))}
 </div>
 ) : (
 <div className="flex items-center gap-1.5 text-mini text-warning">
 <AlertTriangle className="h-3 w-3" />
 {t('migration.noAllocations')}
 </div>
 )}

 <div className="type-overline">{t('migration.sections.imports')}</div>
 <div className="grid grid-cols-2 gap-x-4 gap-y-1">
 {/* Always imported */}
 <span className="flex items-center gap-1.5 text-mini text-muted-foreground">
 <CheckCircle2 className="h-3 w-3 text-success/60" />
 {t('migration.alwaysImported.serverConfig')}
 </span>
 <span className="flex items-center gap-1.5 text-mini text-muted-foreground">
 <CheckCircle2 className="h-3 w-3 text-success/60" />
 {t('migration.alwaysImported.portAllocations')}
 </span>
 <span className="flex items-center gap-1.5 text-mini text-muted-foreground">
 <CheckCircle2 className="h-3 w-3 text-success/60" />
 {t('migration.alwaysImported.startupCommand')}
 </span>
 <span className="flex items-center gap-1.5 text-mini text-muted-foreground">
 <CheckCircle2 className="h-3 w-3 text-success/60" />
 {t('migration.alwaysImported.dockerImageOverride')}
 </span>
 <span className="flex items-center gap-1.5 text-mini text-muted-foreground">
 <CheckCircle2 className="h-3 w-3 text-success/60" />
 {t('migration.alwaysImported.configFileEditor')}
 </span>
 <span className="flex items-center gap-1.5 text-mini text-muted-foreground">
 <CheckCircle2 className="h-3 w-3 text-success/60" />
 {t('migration.alwaysImported.swapIoWeight')}
 </span>
 {/* Conditional imports */}
 {imports.map(item => (
 <span
 key={item.label}
 className={`flex items-center gap-1.5 text-mini ${
 item.count > 0
 ? 'text-muted-foreground'
 : 'text-muted-foreground'
 }`}
 >
 {item.count > 0 ? (
 <CheckCircle2 className="h-3 w-3 text-success/60" />
 ) : (
 <XCircle className="h-3 w-3 text-muted-foreground" />
 )}
 {item.label}
 {item.count > 0 && (
 <span className="text-muted-foreground font-medium">({item.count})</span>
 )}
 {item.count === 0 && item.zeroLabel && (
 <span className="text-muted-foreground text-micro">
 — {item.zeroLabel}
 </span>
 )}
 </span>
 ))}
 </div>
 </div>
 );
}

// ── Node Mapping Section (full / node scope) ──
export function NodeMappingSection({
 nodes,
 servers,
 nodeMappings,
 setNodeMappings,
 onlineNodes,
 scope,
}: {
 nodes: PterodactylNodeInfo[];
 servers: PterodactylServerInfo[];
 nodeMappings: Record<string, string>;
 setNodeMappings: React.Dispatch<React.SetStateAction<Record<string, string>>>;
 onlineNodes: CatalystNodeOption[];
 scope: MigrationScope;
}) {
 const { t } = useTranslation('admin-infra');
 const [expandedNodeId, setExpandedNodeId] = useState<number | null>(null);

 const serversByNode = useMemo(() => {
 const map = new Map<number, PterodactylServerInfo[]>();
 for (const s of servers) {
 const list = map.get(s.nodeId) || [];
 list.push(s);
 map.set(s.nodeId, list);
 }
 return map;
 }, [servers]);

 return (
 <div className="space-y-2">
 <label className="type-overline">
 {t('migration.nodeMapping.title')}
 </label>
 <p className="text-mini text-muted-foreground">
 {scope === 'full'
 ? t('migration.nodeMapping.helpFull')
 : t('migration.nodeMapping.helpSelect')}
 </p>
 <div className="max-h-80 divide-y divide-border/40 overflow-y-auto rounded-sm border border-border/50">
 {nodes.map(node => {
 const expanded = expandedNodeId === node.id;
 const nodeServers = serversByNode.get(node.id) || [];
 return (
 <div key={node.id}>
 <div
 className="flex cursor-pointer items-center gap-3 px-3 py-2 transition-colors hover:bg-surface-1/40"
 onClick={() => setExpandedNodeId(expanded ? null : node.id)}
 >
 <div className="flex-1 min-w-0">
 <div className="text-sm text-foreground truncate flex items-center gap-2">
 {expanded ? <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" /> : <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />}
 {node.name}
 <span className="text-mini text-muted-foreground font-normal">{t('migration.nodeServerCount', { value: node.serverCount })}</span>
 </div>
 <div className="text-mini text-muted-foreground">{node.fqdn} · {node.memory} MB</div>
 </div>
 <ArrowRight className="h-4 w-4 text-muted-foreground flex-shrink-0" />
 <div onClick={e => e.stopPropagation()}>
 <Select
 value={nodeMappings[String(node.id)] || ''}
 onValueChange={(v) =>
 setNodeMappings(prev => ({ ...prev, [String(node.id)]: v }))
 }
 >
 <SelectTrigger aria-label={t('migration.selectTargetNode')} className="h-7 w-48 rounded-sm border-border/40 bg-background/40 text-mini">
 <SelectValue placeholder={t('migration.selectTargetNode')} />
 </SelectTrigger>
 <SelectContent>
 {onlineNodes.map(cn => (
 <SelectItem key={cn.id} value={cn.id}>
 <span className="flex items-center gap-1.5">
 <Wifi className="h-3 w-3 text-success" />
 {cn.name}
 <span className="text-muted-foreground">({cn.locationName})</span>
 </span>
 </SelectItem>
 ))}
 </SelectContent>
 </Select>
 </div>
 </div>
 {expanded && (
 <div className="border-t border-border/50 bg-surface-1/50">
 <div className="space-y-3 px-3 py-2">
 <div>
 <div className="type-overline mb-2">
 {t('migration.nodeMapping.configuration')}
 </div>
 <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-mini sm:grid-cols-2 lg:grid-cols-3">
 <div><dt className="inline text-muted-foreground">{t('migration.nodeConfig.endpoint')}{' '}</dt><dd className="inline text-foreground">{node.scheme || 'https'}://{node.fqdn}:{node.daemonListen ?? 'unknown'}</dd></div>
 <div><dt className="inline text-muted-foreground">{t('migration.nodeConfig.location')}{' '}</dt><dd className="inline text-foreground">{node.locationName || t('common:actions.unknown')}</dd></div>
 <div><dt className="inline text-muted-foreground">{t('migration.nodeConfig.sftpPort')}{' '}</dt><dd className="inline text-foreground">{node.daemonSftp ?? 'unknown'}</dd></div>
 <div><dt className="inline text-muted-foreground">{t('migration.nodeConfig.dataDirectory')}{' '}</dt><dd className="inline break-all text-foreground">{node.daemonBase || 'unknown'}</dd></div>
 <div><dt className="inline text-muted-foreground">{t('migration.nodeConfig.memory')}{' '}</dt><dd className="inline text-foreground">{t('migration.nodeConfig.memoryValue', { memory: node.memory, overallocation: node.memoryOverallocate ?? 0 })}</dd></div>
 <div><dt className="inline text-muted-foreground">{t('migration.nodeConfig.disk')}{' '}</dt><dd className="inline text-foreground">{t('migration.nodeConfig.diskValue', { disk: node.disk ?? 0, overallocation: node.diskOverallocate ?? 0 })}</dd></div>
 <div><dt className="inline text-muted-foreground">{t('migration.nodeConfig.uploadLimit')}{' '}</dt><dd className="inline text-foreground">{t('migration.nodeConfig.uploadLimitValue', { value: node.uploadSize ?? 0 })}</dd></div>
 <div><dt className="inline text-muted-foreground">{t('migration.nodeConfig.proxy')}{' '}</dt><dd className="inline text-foreground">{node.behindProxy ? t('migration.nodeConfig.behindProxy') : t('migration.nodeConfig.direct')}</dd></div>
 <div><dt className="inline text-muted-foreground">{t('migration.nodeConfig.maintenance')}{' '}</dt><dd className="inline text-foreground">{node.maintenanceMode ? t('common:actions.enabled') : t('common:actions.disabled')}</dd></div>
 </dl>
 {node.allocations && node.allocations.length > 0 && (
 <div className="mt-3">
 <div className="type-overline mb-2">
 {t('migration.nodeConfig.allocations', { value: node.allocations.length })}
 </div>
 <div className="flex flex-wrap gap-1.5">
 {node.allocations.map(allocation => (
 <span
 key={allocation.id}
 className="inline-flex max-w-full items-center gap-1 rounded-sm border border-border/50 bg-surface-2 px-2 py-1 font-mono text-micro text-foreground"
 >
 <span className="truncate">{allocation.alias || allocation.ip}:{allocation.port}</span>
 <span className="font-sans text-micro text-muted-foreground">{allocation.assigned ? t('migration.assigned') : t('migration.free')}</span>
 </span>
 ))}
 </div>
 </div>
 )}
 </div>
 <div>
 <div className="type-overline mb-2">
 {t('migration.nodeMapping.serversOnNode', { value: nodeServers.length })}
 </div>
 {nodeServers.length > 0 ? (
 <div className="space-y-3">
 {nodeServers.map(s => (
 <div key={s.id} className="border-t border-border/40 py-2 first:border-t-0">
 <div className="text-mini text-foreground font-medium">{s.name}</div>
 <div className="text-micro text-muted-foreground">
 {s.nestName}/{s.eggName}
 {s.suspended && (
 <span className="text-warning ml-2">{t('migration.suspendedParen')}</span>
 )}
 </div>
 <ServerImportSummary server={s} />
 </div>
 ))}
 </div>
 ) : (
 <p className="text-mini text-muted-foreground">{t('migration.nodeMapping.noServers')}</p>
 )}
 </div>
 </div>
 </div>
 )}
 </div>
 );
 })}
 </div>
 </div>
 );
}

// ── Server Mapping List (server scope) ──
export function ServerMappingList({
 servers,
 serverMappings,
 setServerMappings,
 onlineNodes,
}: {
 servers: PterodactylServerInfo[];
 serverMappings: Record<string, string>;
 setServerMappings: React.Dispatch<React.SetStateAction<Record<string, string>>>;
 onlineNodes: CatalystNodeOption[];
}) {
 const { t } = useTranslation('admin-infra');
 const [expandedId, setExpandedId] = useState<number | null>(null);

 return (
 <div className="space-y-2">
 <label className="type-overline">
 {t('migration.serverMapping.title')}
 </label>
 <p className="text-mini text-muted-foreground">
 {t('migration.serverMapping.help')}
 </p>
 <div className="max-h-96 divide-y divide-border/40 overflow-y-auto rounded-sm border border-border/50">
 {servers.map(server => {
 const expanded = expandedId === server.id;
 return (
 <div key={server.id}>
 <div
 className="flex cursor-pointer items-center gap-3 px-3 py-2 transition-colors hover:bg-surface-1/40"
 onClick={() => setExpandedId(expanded ? null : server.id)}
 >
 <div className="flex-1 min-w-0">
 <div className="text-sm text-foreground truncate flex items-center gap-2">
 {expanded ? <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" /> : <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />}
 {server.name}
 {server.backupSlots === 0 && (
 <span className="inline-flex items-center gap-1 text-micro text-foreground bg-warning/50 border border-warning/30 rounded-sm px-1.5 py-0">
 <AlertTriangle className="h-2.5 w-2.5" />
 {t('migration.noBackups')}
 </span>
 )}
 {server.backupSlots > 0 && server.currentBackups >= server.backupSlots && (
 <span className="inline-flex items-center gap-1 text-micro text-foreground bg-warning/30 border border-warning/20 rounded-sm px-1.5 py-0">
 <AlertTriangle className="h-2.5 w-2.5" />
 {t('migration.slotsFull')}
 </span>
 )}
 {server.suspended && (
 <span className="inline-flex items-center gap-1 text-micro text-foreground bg-warning/30 border border-warning/20 rounded-sm px-1.5 py-0">
 {t('common:status.suspended')}
 </span>
 )}
 </div>
 <div className="text-mini text-muted-foreground">
 {server.nestName}/{server.eggName} · {server.nodeName}
 <span className="text-muted-foreground ml-2">
 {server.memory} MB · {server.disk} MB · {server.cpu}% CPU
 </span>
 </div>
 </div>
 <ArrowRight className="h-4 w-4 text-muted-foreground flex-shrink-0" />
 <div onClick={e => e.stopPropagation()}>
 <Select
 value={serverMappings[String(server.id)] || ''}
 onValueChange={(v) =>
 setServerMappings(prev => ({ ...prev, [String(server.id)]: v }))
 }
 >
 <SelectTrigger aria-label={t('migration.selectTargetNode')} className="h-7 w-48 rounded-sm border-border/40 bg-background/40 text-mini">
 <SelectValue placeholder={t('migration.selectTargetNode')} />
 </SelectTrigger>
 <SelectContent>
 {onlineNodes.map(cn => (
 <SelectItem key={cn.id} value={cn.id}>
 <span className="flex items-center gap-1.5">
 <Wifi className="h-3 w-3 text-success" />
 {cn.name}
 <span className="text-muted-foreground">({cn.locationName})</span>
 </span>
 </SelectItem>
 ))}
 </SelectContent>
 </Select>
 </div>
 </div>
 {expanded && (
 <div className="border-t border-border/40 bg-surface-1/50 px-3 pb-2">
 <ServerImportSummary server={server} />
 </div>
 )}
 </div>
 );
 })}
 </div>
 </div>
 );
}

// ── Backup Slot Warnings ──
export function BackupSlotWarnings({ serversList }: { serversList?: Array<{ id: number; name: string; backupSlots: number; currentBackups: number }> }) {
 const { t } = useTranslation('admin-infra');
 if (!serversList) return null;
 const noSlotServers = serversList.filter(s => s.backupSlots === 0);
 const fullSlotServers = serversList.filter(s => s.backupSlots > 0 && s.currentBackups >= s.backupSlots);
 if (noSlotServers.length === 0 && fullSlotServers.length === 0) return null;

 return (
 <div className="space-y-2">
 {noSlotServers.length > 0 && (
 <div className="rounded-sm border border-warning/50 bg-warning/30 p-3">
 <div className="flex items-center gap-2 text-warning">
 <AlertTriangle className="h-4 w-4" />
 <span className="text-sm font-medium">{t('migration.backupWarnings.noSlots', { count: noSlotServers.length })}</span>
 </div>
 <p className="text-sm text-warning/80 mt-1">
 {t('migration.backupWarnings.noSlotsDescription')}
 </p>
 <ul className="text-mini text-warning/70 mt-1 space-y-0.5 ml-4 list-disc">
 {noSlotServers.slice(0, 5).map(s => (
 <li key={s.id}>{s.name}</li>
 ))}
 {noSlotServers.length > 5 && (
 <li className="text-muted-foreground">{t('migration.moreCount', { value: noSlotServers.length - 5 })}</li>
 )}
 </ul>
 </div>
 )}
 {fullSlotServers.length > 0 && (
 <div className="rounded-sm border border-warning/50 bg-warning/20 p-3">
 <div className="flex items-center gap-2 text-warning/80">
 <AlertTriangle className="h-4 w-4" />
 <span className="text-sm font-medium">{t('migration.backupWarnings.slotsFull', { count: fullSlotServers.length })}</span>
 </div>
 <p className="text-mini text-warning/60 mt-1">
 {t('migration.backupWarnings.slotsFullDescription')}
 </p>
 </div>
 )}
 </div>
 );
}

