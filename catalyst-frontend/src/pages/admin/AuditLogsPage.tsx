import { useState, useMemo, useEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import {
 Search,
 Download,
 RotateCcw,
 Eye,
 User,
 Zap,
 Globe,
 Clock,
 Hash,
 Activity,
 Server,
 Shield,
 Key,
 AlertTriangle,
 HardDrive,
 RefreshCw,
 ExternalLink,
 Copy,
 Check,
} from 'lucide-react';
import TabLoadingState from '../../components/servers/tabs/TabLoadingState';
import TabEmptyState from '../../components/servers/tabs/TabEmptyState';
import TabErrorState from '../../components/servers/tabs/TabErrorState';
import { BracketLabel, StatusLed } from '../../components/deck/primitives';
import { Input } from '../../components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
 Select,
 SelectContent,
 SelectItem,
 SelectTrigger,
 SelectValue,
} from '../../components/ui/select';
import { useQuery } from '@tanstack/react-query';
import { qk } from '../../lib/queryKeys';
import LastUpdated from '../../components/shared/LastUpdated';
import { createAdminEventsStream, type StreamStatus } from '../../services/api/admin-events';
import { adminApi } from '../../services/api/admin';
import type { AuditLogEntry } from '../../types/admin';
import Pagination from '../../components/shared/Pagination';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogBody,
  DialogFooter,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import { Link } from 'react-router-dom';
import { formatDateTime } from '../../i18n/format';
import { auditActionLabel, auditDetailLabel, auditResourceLabel } from '../../utils/logLabels';
import { useDebounce } from '../../hooks/useDebounce';

const pageSize = 50;

/** Clipboard helper: async API with a document.execCommand fallback. */
async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand('copy');
    textarea.remove();
  }
}

/**
 * Copy button for a raw id/IP in the detail dialog. Ids are the only way to
 * act on an event afterwards, so every one of them is one click from the
 * clipboard rather than a drag-select (audit D19).
 */
function CopyChip({
  value,
  label,
  icon,
}: {
  value: string;
  /** Already-translated label describing the value, used for the a11y name. */
  label: string;
  icon?: React.ReactNode;
}) {
  const { t } = useTranslation('admin-access');
  const [copied, setCopied] = useState(false);
  const onCopy = useCallback(async () => {
    await copyText(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }, [value]);

  return (
    <div className="flex items-center gap-1.5 rounded-sm border border-border/50 bg-surface-1/40 pl-2 pr-1 py-1 text-mini text-muted-foreground">
      {icon}
      <span className="font-mono">{value}</span>
      <button
        type="button"
        onClick={onCopy}
        className="flex h-6 w-6 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        title={copied ? t('audit.copiedValue') : t('audit.copyValue', { label })}
        aria-label={copied ? t('audit.copiedValue') : t('audit.copyValue', { label })}
      >
        {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
      </button>
    </div>
  );
}

const buildDefaultRange = () => {
 const now = new Date();
 const initialFrom = new Date(now);
 initialFrom.setHours(now.getHours() - 24);
 return {
 from: initialFrom.toISOString().slice(0, 16),
 to: now.toISOString().slice(0, 16),
 };
};

// ── Helpers ──

const RESOURCE_ICONS: Record<string, React.ElementType> = {
  server: Server,
  node: HardDrive,
  user: User,
  role: Shield,
  api_key: Key,
  auth: User,
  alert: AlertTriangle,
  backup: HardDrive,
  template: Server,
  smtp: Zap,
  security: Shield,
  database: HardDrive,
};

function ResourceIcon({ resource, className }: { resource: string; className?: string }) {
  const Icon = RESOURCE_ICONS[resource] ?? Activity;
  return <Icon className={className} />;
}

function getActionTone(action: string): 'success' | 'warning' | 'danger' | 'neutral' {
 if (action.includes('delete') || action.includes('ban') || action.includes('failed') || action.includes('disconnect')) return 'danger';
 if (action.includes('suspend')) return 'warning';
 if (action.includes('start') || action.includes('create') || action.includes('resolve') || action.includes('connect') || action.includes('unsuspend') || action.includes('unban') || action.includes('success')) return 'success';
 return 'neutral';
}

const TONE_LED: Record<'success' | 'warning' | 'danger' | 'neutral', 'go' | 'hazard' | 'alarm' | 'idle'> = {
 success: 'go',
 warning: 'hazard',
 danger: 'alarm',
 neutral: 'idle',
};
function formatTimeAgo(t: TFunction<'admin-access'>, date: string): string {
 const seconds = Math.floor((Date.now() - new Date(date).getTime()) / 1000);
 if (seconds < 60) return t('audit.timeAgoSeconds', { count: seconds });
 if (seconds < 3600) return t('audit.timeAgoMinutes', { count: Math.floor(seconds / 60) });
 if (seconds < 86400) return t('audit.timeAgoHours', { count: Math.floor(seconds / 3600) });
 return t('audit.timeAgoDays', { count: Math.floor(seconds / 86400) });
}

function isToday(date: string): boolean {
 const d = new Date(date);
 const now = new Date();
 return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
}

function isYesterday(date: string): boolean {
 const d = new Date(date);
 const yesterday = new Date();
 yesterday.setDate(yesterday.getDate() - 1);
 return d.getFullYear() === yesterday.getFullYear() && d.getMonth() === yesterday.getMonth() && d.getDate() === yesterday.getDate();
}
function getDateLabel(t: TFunction<'admin-access'>, date: string): string {
 if (isToday(date)) return t('audit.today');
 if (isYesterday(date)) return t('audit.yesterday');
 return formatDateTime(date, { weekday: 'long', month: 'short', day: 'numeric' });
}

// ── Log Detail Modal ──
function LogDetailModal({ log, onClose }: { log: AuditLogEntry; onClose: () => void }) {
 const { t } = useTranslation('admin-access');
 const rawDetails = (log.details ?? log.metadata ?? {}) as Record<string, any>;
 const details = rawDetails && typeof rawDetails === 'object' && !Array.isArray(rawDetails) ? rawDetails : { value: rawDetails };

 // Extract actor info auto-injected by the backend
 const actorUsername = details['_actor.username'] || log.user?.username;
 const actorEmail = details['_actor.email'] || log.user?.email;
 const requestMeta = (details._request && typeof details._request === 'object')
   ? details._request as Record<string, unknown>
   : null;
 const requestIp: string | null = (typeof details.ip === 'string' ? details.ip : null)
   || (typeof requestMeta?.ip === 'string' ? String(requestMeta.ip) : null)
   || log.ipAddress
   || null;
 const requestUa: string | null = (typeof details.userAgent === 'string' ? details.userAgent : null)
   || (typeof requestMeta?.userAgent === 'string' ? String(requestMeta.userAgent) : null);
 const requestMethod = typeof requestMeta?.method === 'string' ? requestMeta.method : null;
 const requestPath = typeof requestMeta?.path === 'string' ? requestMeta.path : null;

 // Filter out internal bookkeeping keys from the generic details display
 const publicEntries = Object.entries(details).filter(([key]) => {
   if (key.startsWith('_actor')) return false;
   if (key === '_meta' || key === '_request') return false;
   // ip/userAgent shown in chips
   if (key === 'ip' || key === 'userAgent') return false;
   return true;
 });
 const hasDetails = publicEntries.length > 0 || Boolean(requestIp) || Boolean(requestUa);
 const tone = getActionTone(log.action);

 const toneStyles: Record<string, { bg: string; border: string; text: string }> = {
 success: { bg: 'bg-success/5', border: 'border-success/20', text: 'text-success' },
 danger: { bg: 'bg-destructive/5', border: 'border-destructive/20', text: 'text-destructive' },
 warning: { bg: 'bg-warning/5', border: 'border-warning/20', text: 'text-warning' },
 neutral: { bg: 'bg-muted/30', border: 'border-border', text: 'text-muted-foreground' },
 };

 const ts = toneStyles[tone];

 const renderValue = (value: unknown, depth = 0): React.ReactNode => {
 if (value === null || value === undefined) return <span className="text-muted-foreground/50 italic">null</span>;
 if (typeof value === 'boolean') return <Badge variant={value ? 'success' : 'secondary'} className="text-micro">{String(value)}</Badge>;
 if (typeof value === 'number') return <span className="tabular-nums text-foreground">{value}</span>;
 if (typeof value === 'string') {
 // Truncate long strings
 if (value.length > 120) return (
 <details className="inline">
 <summary className="cursor-pointer text-muted-foreground hover:text-foreground">{value.slice(0, 120)}…</summary>
 <pre className="mt-1 whitespace-pre-wrap text-micro text-foreground">{value}</pre>
 </details>
 );
 // Detect if it looks like an ID (cuid)
 if (/^cmp[a-z0-9]{20,}$/.test(value)) return <code className="rounded-sm bg-muted/50 px-1 py-0.5 font-mono text-micro text-muted-foreground">{value.slice(0, 12)}…</code>;
 return <span className="text-foreground">{value}</span>;
 }
 if (Array.isArray(value)) {
 if (value.length === 0) return <span className="text-muted-foreground/50 italic">{t('audit.emptyValue')}</span>;
 return (
 <div className="space-y-1">
 {value.map((item, i) => (
 <div key={i} className="flex items-start gap-1.5 text-mini">
 <span className="text-muted-foreground/50">{i + 1}.</span>
 {renderValue(item, depth + 1)}
 </div>
 ))}
 </div>
 );
 }
 if (typeof value === 'object') {
 const entries = Object.entries(value as Record<string, unknown>);
 if (entries.length === 0) return <span className="text-muted-foreground/50 italic">{t('audit.emptyValue')}</span>;
 if (depth >= 2) return <code className="font-mono text-micro text-muted-foreground">{JSON.stringify(value)}</code>;
 return (
 <div className={`rounded-sm border border-border/50 bg-surface-1/40 p-2 space-y-1.5 ${depth > 0 ? 'ml-2' : ''}`}>
 {entries.map(([k, v]) => (
 <div key={k} className="flex items-start gap-2 text-mini">
 <span className="shrink-0 font-medium text-muted-foreground">{auditDetailLabel(t, k)}</span>
 <span className="flex-1">{renderValue(v, depth + 1)}</span>
 </div>
 ))}
 </div>
 );
 }
 return <span>{String(value)}</span>;
 };

 const resourceLink = log.resource === 'server' && log.resourceId ? `/servers/${log.resourceId}` :
 log.resource === 'node' && log.resourceId ? `/admin/nodes/${log.resourceId}` : null;

return (
 <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
 <DialogContent size="xl">
 <DialogHeader
 icon={<ResourceIcon resource={log.resource} className="h-4 w-4" />}
 iconClassName={`${ts.bg} ${ts.text} ${ts.border}`}
 >
 <DialogTitle>{auditActionLabel(t, log.action)}</DialogTitle>
 <DialogDescription>
 {auditResourceLabel(t, log.resource)}{log.resourceId ? ` · ${log.resourceId.slice(0, 12)}…` : ''}
 </DialogDescription>
 </DialogHeader>

 <DialogBody className="space-y-3">
 <div className="flex flex-wrap items-center gap-2">
 <StatusLed tone={TONE_LED[tone]} />
 <Badge variant="outline" className={`text-micro ${ts.border} ${ts.text}`}>
 {log.action}
 </Badge>
 <Badge variant="secondary" className="gap-1 text-micro">
 <ResourceIcon resource={log.resource} className="h-2.5 w-2.5" />
 {auditResourceLabel(t, log.resource)}
 </Badge>
 {log.resourceId && (
 resourceLink ? (
 <Link to={resourceLink} className="inline-flex items-center gap-1 font-mono text-primary transition-colors hover:underline">
 {log.resourceId.slice(0, 12)}…
 <ExternalLink className="h-2.5 w-2.5" />
 </Link>
 ) : (
 <code className="font-mono text-micro text-muted-foreground">{log.resourceId.slice(0, 12)}…</code>
 )
 )}
 </div>

 <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
 <div className="space-y-1.5">
 <span className="type-overline">{t('audit.detailActor')}</span>
 <div className="flex items-center gap-2.5">
 <User className="h-4 w-4 shrink-0 text-primary" />
 <div>
 <div className="text-sm font-medium text-foreground">{actorUsername ?? t('audit.detailSystem')}</div>
 <div className="font-mono text-micro text-muted-foreground">{actorEmail ?? log.userId ?? t('notAvailable')}</div>
 </div>
 </div>
 </div>
 <div className="space-y-1.5">
 <span className="type-overline">{t('audit.detailWhen')}</span>
 <div className="flex items-center gap-2">
 <Clock className="h-4 w-4 text-muted-foreground" />
 <div>
 <div className="type-numeric text-data text-foreground">
 {formatDateTime(log.timestamp)}
 </div>
 <div className="text-micro text-muted-foreground">
 {formatTimeAgo(t, log.timestamp)}
 </div>
 </div>
 </div>
 </div>
 </div>

 <div className="flex flex-wrap items-center gap-2">
 {log.resourceId && (
   <CopyChip
     value={log.resourceId}
     label={t('audit.detailLabels.targetId')}
     icon={<Hash className="h-3 w-3" />}
   />
 )}
 {requestIp && (
   <CopyChip
     value={requestIp}
     label={t('audit.detailLabels.ip')}
     icon={<Globe className="h-3 w-3" />}
   />
 )}
 {log.userId && (
   <CopyChip
     value={log.userId}
     label={t('audit.detailLabels.userId')}
     icon={<User className="h-3 w-3" />}
   />
 )}
 {requestUa && (
 <div className="flex max-w-full items-center gap-1.5 rounded-sm border border-border/50 bg-surface-1/40 px-2 py-1 text-mini text-muted-foreground">
 <span className="truncate" title={requestUa}>{requestUa}</span>
 </div>
 )}
 {requestMethod && requestPath && (
 <div className="flex items-center gap-1.5 rounded-sm border border-border/50 bg-surface-1/40 px-2 py-1 text-mini text-muted-foreground">
 <code className="font-mono">{requestMethod} {requestPath}</code>
 </div>
 )}
 </div>

 {hasDetails ? (
 <div className="space-y-2">
 <span className="type-overline">
 {t('audit.detailDetailsCount', { count: publicEntries.length })}
 </span>
 <div className="space-y-2">
 {publicEntries.map(([key, value]) => (
 <div key={key} className="rounded-sm border border-border/50 bg-surface-1/40 px-3 py-2">
 <div className="flex items-start gap-3">
 <span className="shrink-0 type-overline pt-0.5 min-w-[80px]">
 {auditDetailLabel(t, key)}
 </span>
 <div className="min-w-0 flex-1 text-mini">
 {renderValue(value)}
 </div>
 </div>
 </div>
 ))}
 </div>
 </div>
 ) : (
 <div className="rounded-sm border border-dashed border-border/50 px-3 py-3 text-center text-mini text-muted-foreground">
 {t('audit.detailNoDetails')}
 </div>
 )}
 </DialogBody>

 <DialogFooter>
 <Button variant="outline" size="sm" className="h-8 px-3 text-mini" onClick={onClose}>{t('common:actions.close')}</Button>
 </DialogFooter>
 </DialogContent>
 </Dialog>
);

}

// ── Main Page ──

/** Quick-range window lengths; '' (custom) pins the from/to inputs instead. */
const RANGE_MS: Record<string, number> = {
  '1h': 3_600_000,
  '6h': 6 * 3_600_000,
  '24h': 24 * 3_600_000,
  '7d': 7 * 24 * 3_600_000,
};

function AuditLogsPage() {
 const { t } = useTranslation('admin-access');
 const [page, setPage] = useState(1);
 const [action, setAction] = useState('');
 const [resource, setResource] = useState('');
 const [userId, setUserId] = useState('');
 const [searchInput, setSearchInput] = useState('');
 // D19: the search box filters server-side (debounced) instead of over the 50
 // rows already on screen, so a match on page 4 is found from page 1.
 const searchQuery = useDebounce(searchInput, 300);
 const [defaultRange] = useState(buildDefaultRange);
 const [from, setFrom] = useState(defaultRange.from);
 const [to, setTo] = useState(defaultRange.to);
 const [range, setRange] = useState('24h');
 const [selectedLog, setSelectedLog] = useState<AuditLogEntry | null>(null);
 const [livePoll, setLivePoll] = useState(true);

 // "Live" badge follows the real admin stream, not the poll toggle.
 // 'closed' (intentional teardown) simply reads as not-connected here.
 const [adminStream, setAdminStream] = useState<StreamStatus>('connecting');
 useEffect(() => createAdminEventsStream(() => {}, setAdminStream), []);
 const isLive = adminStream === 'connected';

 // P1-10: in quick-range mode the window end is computed at fetch time
 // (Date.now() inside queryFn), so rows created after mount show up on the
 // next refetch instead of being excluded by a `to` frozen at mount. The key
 // carries the window mode, not timestamps, so it stays stable across
 // refetches (no skeleton flashes; pagination/filters keep working).
 const autoEnd = range !== '';
 const windowMs = RANGE_MS[range] ?? 24 * 3_600_000;

 const { data, isLoading, isError, refetch, isFetching, dataUpdatedAt } = useQuery({
 queryKey: qk.adminAuditLogs({
 page,
 limit: pageSize,
 action: action || undefined,
 resource: resource || undefined,
 userId: userId || undefined,
 q: searchQuery.trim() || undefined,
 ...(autoEnd
 ? { window: range }
 : { from: from || undefined, to: to || undefined }),
 }),
 queryFn: () => {
 const end = autoEnd ? Date.now() : undefined;
 return adminApi.listAuditLogs({
 page,
 limit: pageSize,
 action: action || undefined,
 resource: resource || undefined,
 userId: userId || undefined,
 q: searchQuery.trim() || undefined,
 from: autoEnd
 ? new Date(end! - windowMs).toISOString()
 : from
 ? new Date(from).toISOString()
 : undefined,
 to: autoEnd
 ? new Date(end!).toISOString()
 : to
 ? new Date(to).toISOString()
 : undefined,
 });
 },
 staleTime: 60_000,
 // P1-15: audit_log_created SSE (AppLayout) is primary; "Auto" keeps the
 // slow safety poll for narrower admins who never receive the admin stream.
 refetchInterval: livePoll ? 60_000 : false,
 refetchIntervalInBackground: false,
 });

 // Auto mode shows the window of the most recent fetch in the inputs.
 const displayTo =
 autoEnd && dataUpdatedAt
 ? new Date(dataUpdatedAt).toISOString().slice(0, 16)
 : to;
 const displayFrom =
 autoEnd && dataUpdatedAt
 ? new Date(dataUpdatedAt - windowMs).toISOString().slice(0, 16)
 : from;

 const logs = useMemo(() => data?.logs ?? [], [data?.logs]);
 const pagination = data?.pagination;
 const hasFilters = Boolean(action || resource || userId || searchQuery.trim() || from || to);
 const searching = Boolean(searchQuery.trim());

 const grouped = useMemo(() => {
 const groups = new Map<string, AuditLogEntry[]>();
 for (const log of logs) {
 const label = getDateLabel(t, log.timestamp);
 if (!groups.has(label)) groups.set(label, []);
 groups.get(label)!.push(log);
 }
 return groups;
 }, [logs, t]);

 const clearFilters = () => {
 setAction('');
 setResource('');
 setUserId('');
 setSearchInput('');
 const fresh = buildDefaultRange();
 setFrom(fresh.from);
 setTo(fresh.to);
 setRange('24h');
 setPage(1);
 };

 const handleExport = async () => {
 // Export the same effective window the list query uses.
 const end = autoEnd ? Date.now() : undefined;
 const payload = await adminApi.exportAuditLogs({
 action: action || undefined,
 resource: resource || undefined,
 userId: userId || undefined,
 from: autoEnd
 ? new Date(end! - windowMs).toISOString()
 : from
 ? new Date(from).toISOString()
 : undefined,
 to: autoEnd
 ? new Date(end!).toISOString()
 : to
 ? new Date(to).toISOString()
 : undefined,
 format: 'csv',
 });
 const blob = new Blob([payload], { type: 'text/csv' });
 const url = URL.createObjectURL(blob);
 const link = document.createElement('a');
 link.href = url;
 link.download = `audit-logs-${Date.now()}.csv`;
 document.body.appendChild(link);
 link.click();
 link.remove();
 URL.revokeObjectURL(url);
 };

 return (
 <div className="space-y-5">
 {/* ── Deck header — same "Monitoring" category label as its sibling pages (#436) ── */}
 <header className="flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
 <div className="flex min-w-0 flex-col gap-1">
 <BracketLabel>{t('layout:sections.monitoring')}</BracketLabel>
 <h1 className="font-display text-lg font-semibold leading-none tracking-tight text-foreground">{t('audit.title')}</h1>
 <p className="text-mini text-muted-foreground">{t('audit.description')}</p>
 </div>
 <div className="grid w-full grid-cols-2 items-center gap-2 sm:flex sm:w-auto">
 <LastUpdated queryKey={qk.adminAuditLogs()} className="justify-self-end sm:justify-self-auto" />
 {isLive && (
 <Badge variant="outline" className="gap-1.5 border-success/30 text-success text-micro">
 <StatusLed tone="go" pulse />
 {t('audit.live')}
 </Badge>
 )}
 {!isError && !isLoading && <Badge variant="outline" className="font-mono text-micro tabular-nums">
 {t('audit.eventCount', { count: pagination?.total ?? 0 })}
 </Badge>}
 <Button variant="outline" size="sm" onClick={() => setLivePoll(!livePoll)} className="h-8 gap-1.5 px-3 text-mini">
 <RefreshCw className={`h-3.5 w-3.5 ${livePoll && isFetching ? 'animate-spin' : ''}`} />
 {livePoll ? t('audit.auto') : t('audit.poll')}
 </Button>
 <Button variant="outline" size="sm" onClick={clearFilters} className="h-8 gap-1.5 px-3 text-mini">
 <RotateCcw className="h-3.5 w-3.5" />
 {t('audit.clear')}
 </Button>
 <Button variant="outline" size="sm" onClick={handleExport} className="h-8 gap-1.5 px-3 text-mini">
 <Download className="h-3.5 w-3.5" />
 {t('audit.exportCsv')}
 </Button>
 </div>
 </header>

 {/* ── Filters ── */}
 <div className="deck-panel">
 <div className="flex items-center gap-2 border-b border-border/50 bg-surface-1/40 px-3 py-1.5">
 <Search className="h-3.5 w-3.5 text-muted-foreground" />
 <BracketLabel tone="muted">{t('filters')}</BracketLabel>
 </div>
 <div className="p-3">
 <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
 <div className="relative">
 <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
 <Input
 value={searchInput}
 onChange={(e) => { setSearchInput(e.target.value); setPage(1); }}
 placeholder={t('audit.searchPlaceholder')}
 aria-label={t('audit.searchPlaceholder')}
 className="h-7 rounded-sm border-border/40 bg-card pl-9 text-mini"
 />
 </div>
 <Input
 value={action}
 onChange={(e) => { setAction(e.target.value); setPage(1); }}
 placeholder={t('audit.actionContains')}
 className="h-7 rounded-sm border-border/40 bg-card font-mono text-mini"
 />
 <Input
 value={resource}
 onChange={(e) => { setResource(e.target.value); setPage(1); }}
 placeholder={t('audit.resourceType')}
 className="h-7 rounded-sm border-border/40 bg-card font-mono text-mini"
 />
 <Input
 value={userId}
 onChange={(e) => { setUserId(e.target.value); setPage(1); }}
 placeholder={t('audit.userIdPlaceholder')}
 className="h-7 rounded-sm border-border/40 bg-card font-mono text-mini"
 />
 </div>
 <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
 <Input
 type="datetime-local"
 value={displayFrom}
 onChange={(e) => { setFrom(e.target.value); setRange(''); setPage(1); }}
 className="h-7 rounded-sm border-border/40 bg-card font-mono text-mini"
 />
 <Input
 type="datetime-local"
 value={displayTo}
 onChange={(e) => { setTo(e.target.value); setRange(''); setPage(1); }}
 className="h-7 rounded-sm border-border/40 bg-card font-mono text-mini"
 />
 <Select
 value={range || 'custom'}
 onValueChange={(next) => {
 const value = next === 'custom' ? '' : next;
 if (!value) {
 // Pin the currently displayed auto window into the manual inputs.
 setFrom(displayFrom);
 setTo(displayTo);
 }
 setRange(value);
 setPage(1);
 }}
 >
 <SelectTrigger aria-label={t('audit.quickRange')} className="h-7 rounded-sm border-border/40 bg-card text-mini">
 <SelectValue placeholder={t('audit.quickRange')} />
 </SelectTrigger>
 <SelectContent>
 <SelectItem value="custom">{t('audit.custom')}</SelectItem>
 <SelectItem value="1h">{t('audit.range1h')}</SelectItem>
 <SelectItem value="6h">{t('audit.range6h')}</SelectItem>
 <SelectItem value="24h">{t('audit.range24h')}</SelectItem>
 <SelectItem value="7d">{t('audit.range7d')}</SelectItem>
 </SelectContent>
 </Select>
 </div>

 {hasFilters && (
 <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border/40 pt-2">
 <span className="type-overline">{t('activeLabel')}</span>
 {action && <Badge variant="outline" className="text-micro">{t('audit.chipAction', { value: action })}</Badge>}
 {resource && <Badge variant="outline" className="text-micro">{t('audit.chipResource', { value: resource })}</Badge>}
 {userId && <Badge variant="outline" className="text-micro">{t('audit.chipUser', { value: userId })}</Badge>}
 {searchQuery.trim() && <Badge variant="outline" className="text-micro">{t('audit.chipSearch', { value: searchQuery.trim() })}</Badge>}
 {range && <Badge variant="outline" className="text-micro">{t('audit.chipRange', { value: range })}</Badge>}
 </div>
 )}
 </div>
 </div>

 {/* ── Log Feed ── */}
 {isLoading ? (
 <TabLoadingState rows={6} rowHeight="h-16" />
 ) : isError && !data ? (
 <TabErrorState message={t('audit.loadFailed')} onRetry={() => refetch()} />
 ) : logs.length > 0 ? (
 <div className="deck-panel max-h-[min(32rem,45dvh)] overflow-y-auto">
 {/* Sticky header strip */}
 <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-border/50 bg-surface-1 px-3 py-1.5">
 <BracketLabel>{t('audit.title')}</BracketLabel>
 <span className="font-mono text-micro tabular-nums text-muted-foreground">
 {t('audit.pageEventCount', { count: logs.length, page })}
 </span>
 </div>
 {Array.from(grouped.entries()).map(([dateLabel, entries]) => (
 <div key={dateLabel}>
 <div className="flex items-center gap-3 border-b border-border/40 bg-surface-1/40 px-3 py-1">
 <span className="type-overline">{dateLabel}</span>
 <span className="ml-auto font-mono text-micro tabular-nums text-muted-foreground">{entries.length}</span>
 </div>

 <div className="divide-y divide-border/40">
 {entries.map((log) => {
 const tone = getActionTone(log.action);
 const resourceLink = log.resource === 'server' && log.resourceId ? `/servers/${log.resourceId}` :
 log.resource === 'node' && log.resourceId ? `/admin/nodes/${log.resourceId}` : null;

 return (
 <div
 key={log.id}
 className="group relative flex items-start gap-3 px-3 py-1.5 transition-colors hover:bg-surface-1/40 focus-within:bg-surface-1/40"
 >
 <StatusLed tone={TONE_LED[tone]} className="mt-1.5" />
 <div className="min-w-0 flex-1">
 <div className="flex flex-wrap items-center gap-2">
 <span className="text-data font-medium text-foreground">
 {auditActionLabel(t, log.action)}
 </span>
 <Badge variant="secondary" className="text-micro">{auditResourceLabel(t, log.resource)}</Badge>
 </div>

 <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-micro text-muted-foreground">
 {log.user?.username && (
 <span className="font-medium text-foreground/70">{log.user.username}</span>
 )}
 {resourceLink ? (
 <Link to={resourceLink} className="-my-1 inline-flex min-h-7 items-center gap-1 font-mono text-primary transition-colors hover:underline">
 {auditResourceLabel(t, log.resource)}:{log.resourceId?.slice(0, 8)}
 <ExternalLink className="h-2.5 w-2.5" />
 </Link>
 ) : log.resourceId ? (
 <span className="font-mono">{auditResourceLabel(t, log.resource)}:{log.resourceId.slice(0, 8)}</span>
 ) : null}
 {log.ipAddress && <span className="font-mono opacity-60">{log.ipAddress}</span>}
 </div>
 </div>

 <div className="flex shrink-0 items-center gap-1">
 <button
 className="flex h-7 w-7 items-center justify-center rounded-sm text-muted-foreground opacity-100 transition-colors hover:bg-surface-2 hover:text-primary focus-visible:opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100"
 onClick={() => setSelectedLog(log)}
 title={t('audit.viewDetails')}
 >
 <Eye className="h-3.5 w-3.5" />
 </button>
 <span className="font-mono text-micro tabular-nums text-muted-foreground" title={formatDateTime(log.timestamp)}>
 {formatTimeAgo(t, log.timestamp)}
 </span>
 </div>
 </div>
 );
 })}
 </div>
 </div>
 ))}
 </div>
 ) : (
 <TabEmptyState
 title={t('audit.emptyTitle')}
 description={searching ? t('audit.emptySearchDescription') : hasFilters ? t('audit.emptyFilteredDescription') : t('audit.emptyDescription')}
 />
 )}

 {/* ── Pagination ── */}
 {!isError && pagination && pagination.totalPages > 1 && (
 <div className="flex justify-center">
 <Pagination page={page} totalPages={pagination.totalPages} onPageChange={setPage} />
 </div>
 )}

 {/* ── Log Detail Modal ── */}
 {selectedLog && (
 <LogDetailModal log={selectedLog} onClose={() => setSelectedLog(null)} />
 )}
 </div>
 );
}

export default AuditLogsPage;
