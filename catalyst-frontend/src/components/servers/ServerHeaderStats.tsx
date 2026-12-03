import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Activity, Cpu, HardDrive, MemoryStick } from 'lucide-react';
import { formatBytes } from '../../utils/formatters';
import { cpuPercentOfAllocation, formatCpuCores, resolveCpuCores } from '../../utils/cpu';
import { useCpuFormat } from '../../hooks/useCpuFormat';
import { cn } from '@/lib/utils';
import { Meter } from '../deck/primitives';
import LastUpdated from '../shared/LastUpdated';
import { PluginSlot } from '../../plugins/PluginSlot';
import type { PluginSlotPermissionCheck } from '../../plugins/usePluginSlots';
import type { ServerMetrics } from '../../types/server';

function formatMem(mb: number) {
  if (!Number.isFinite(mb) || mb <= 0) return '0 MB';
  if (mb >= 1024) {
    const gb = mb / 1024;
    return `${gb >= 10 ? gb.toFixed(0) : gb.toFixed(1)} GB`;
  }
  return `${Math.round(mb)} MB`;
}

/** Severity belongs on the reading; the meter stays a neutral glance. */
const severityClass = (percent?: number) =>
  percent != null && percent >= 90
    ? 'text-danger'
    : percent != null && percent >= 75
      ? 'text-warning'
      : 'text-foreground';

function HeaderStat({
  icon: Icon,
  label,
  value,
  percent,
  title,
  loading = false,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  value: string;
  percent?: number;
  /** Full wording behind a compact reading (hover / screen reader). */
  title?: string;
  /** No sample yet: the value is a placeholder and the bar is empty. */
  loading?: boolean;
}) {
  return (
    <div className="min-w-[7rem]" aria-busy={loading || undefined}>
      <div className="flex items-center gap-1 text-muted-foreground">
        <Icon className="h-3 w-3" />
        <span className="type-overline">{label}</span>
      </div>
      <div
        className={cn(
          'type-numeric mt-1 whitespace-nowrap text-data',
          severityClass(percent),
          loading && 'animate-pulse',
        )}
        title={title}
      >
        {value}
      </div>
      <Meter value={loading ? null : (percent ?? null)} className="mt-1 w-full" />
    </div>
  );
}

/** Value shown while no metrics sample exists yet (same placeholder as a missing disk reading). */
const PENDING_VALUE = '—';

export default function ServerHeaderStats({
  metrics,
  allocatedMemoryMb,
  allocatedDiskMb,
  allocatedCpuCores,
  backupAllocationMb,
  serverId,
  serverStatus,
  hasPermission,
  live = true,
  metricsStatus,
}: {
  metrics: ServerMetrics | null;
  allocatedMemoryMb?: number | null;
  allocatedDiskMb?: number | null;
  /** Cores the server may use; CPU is reported per core, so this sets the bar. */
  allocatedCpuCores?: number | null;
  /** Server backup storage allocation (MB); 0 means unallocated. */
  backupAllocationMb?: number | null;
  /** Enables the `server-header-stats` plugin slot for this server. */
  serverId?: string;
  serverStatus?: string;
  /**
   * Permission check for slot components that declare `requiredPermissions`.
   * The server page supplies one that also honours server-scoped grants, so a
   * plugin can target e.g. `backup.read` on this server rather than panel-wide
   * admins only.
   */
  hasPermission?: PluginSlotPermissionCheck;
  /**
   * False while the metrics SSE stream is down and the readouts come from the
   * 30s REST fallback (P1-17): dims the numbers and shows how old they are.
   */
  live?: boolean;
  /**
   * Status of the metrics stream (useServerMetrics). While no sample exists
   * the labels stay with placeholder values; `error` additionally says that
   * telemetry is unavailable instead of leaving the header blank (#417).
   */
  metricsStatus?: 'connecting' | 'connected' | 'reconnecting' | 'closed' | 'error';
}) {
  const { t } = useTranslation('servers');
  const { read } = useCpuFormat();
  const prevNetRef = useRef<{ rx: number; tx: number; t: number } | null>(null);
  const [netRate, setNetRate] = useState({ rx: 0, tx: 0 });

  const isRunning = !serverStatus || serverStatus === 'running';

  useEffect(() => {
    if (!isRunning) {
      prevNetRef.current = null;
      setNetRate({ rx: 0, tx: 0 });
      return;
    }
    if (!metrics) return;
    const now = performance.now();
    const rx = Number(metrics.networkRxBytes ?? 0);
    const tx = Number(metrics.networkTxBytes ?? 0);
    const prev = prevNetRef.current;
    if (prev) {
      const dt = (now - prev.t) / 1000;
      if (dt >= 0.4) {
        setNetRate({
          rx: Math.max(0, (rx - prev.rx) / dt),
          tx: Math.max(0, (tx - prev.tx) / dt),
        });
        prevNetRef.current = { rx, tx, t: now };
      }
    } else {
      prevNetRef.current = { rx, tx, t: now };
    }
  }, [metrics, isRunning]);

  // Plugin extension point: extra header gauges (for example a backup-storage
  // readout) render inline with the built-in stats. Plugins register via
  // components: [{ slot: 'server-header-stats', … }]. The slot does not depend
  // on the metrics stream — and neither do the built-in labels anymore (#417).
  const pluginStats = serverId ? (
    <PluginSlot
      name="server-header-stats"
      componentProps={{ serverId, serverStatus, backupAllocationMb }}
      hasPermission={hasPermission}
    />
  ) : null;

  // #417: the static labels do not depend on a sample. Until the first one
  // arrives (SSE or the REST fallback) every reading is a placeholder with an
  // empty bar — the same `—` a missing disk reading already used — instead of
  // the whole resource area appearing empty. When the stream has failed, say
  // so rather than pulsing forever.
  const pending = !metrics;
  const telemetryUnavailable = pending && metricsStatus === 'error';

  // Offline servers must not render stale live usage. CPU/memory/network are
  // forced to zero; disk persists because files remain while stopped.
  const cpuPercent = isRunning && metrics ? metrics.cpuPercent : 0;
  // CPU is per core: the bar draws the share of the allocation whatever format
  // the reading is printed in, and the operator's preference decides the text.
  const cpuCores = resolveCpuCores(allocatedCpuCores);
  const cpuShare = cpuPercentOfAllocation(cpuPercent, cpuCores);
  const cpuReading = read(cpuPercent, cpuCores);
  const cpuTitle = t('metrics.cpuAllocationDetail', {
    used: formatCpuCores(cpuReading.cores),
    total: formatCpuCores(cpuReading.allocated),
    percent: Math.round(cpuShare),
  });
  const memoryPercent = isRunning && metrics ? metrics.memoryPercent : 0;
  const memoryLimit = allocatedMemoryMb && allocatedMemoryMb > 0 ? allocatedMemoryMb : null;
  const memoryUsed = isRunning ? (metrics?.memoryUsageMb ?? null) : 0;
  const memoryValue =
    !metrics
      ? PENDING_VALUE
      : memoryUsed != null && memoryLimit
        ? `${formatMem(memoryUsed)} / ${formatMem(memoryLimit)}`
        : `${metrics.memoryPercent.toFixed(0)}%`;

  const diskTotal = metrics?.diskTotalMb && metrics.diskTotalMb > 0 ? metrics.diskTotalMb : allocatedDiskMb;
  const diskUsed = metrics?.diskUsageMb;
  const diskValue =
    !metrics
      ? PENDING_VALUE
      : diskUsed != null && diskTotal
        ? `${formatMem(diskUsed)} / ${formatMem(diskTotal)}`
        : PENDING_VALUE;
  const diskPercent =
    diskUsed != null && diskTotal && diskTotal > 0 ? Math.min(100, (diskUsed / diskTotal) * 100) : 0;
  const networkValue = metrics
    ? isRunning
      ? `↓ ${formatBytes(netRate.rx)}/s  ↑ ${formatBytes(netRate.tx)}/s`
      : '↓ 0 B/s  ↑ 0 B/s'
    : PENDING_VALUE;

  // P1-17: on the REST fallback the sample can be up to 30s old — stamp it.
  const metricsTs = metrics?.timestamp ? Date.parse(metrics.timestamp) : NaN;

  const unavailableNote = telemetryUnavailable ? (
    <span className="type-meta self-center text-micro text-warning" role="status">
      {t('metrics.unavailable')}
    </span>
  ) : null;

  return (
    <>
    <div className={cn('hidden items-end gap-5 md:flex lg:hidden', !live && 'opacity-60')}>
      <HeaderStat icon={Cpu} label={t('metrics.labels.cpu')} value={metrics ? cpuReading.text : PENDING_VALUE} percent={cpuShare} title={cpuTitle} loading={pending} />
      <HeaderStat icon={MemoryStick} label={t('metrics.labels.memory')} value={memoryValue} percent={memoryPercent} loading={pending} />
      {unavailableNote}
    </div>
    <div className={cn('hidden items-end gap-5 lg:flex', !live && 'opacity-60')}>
      <HeaderStat icon={Cpu} label={t('metrics.labels.cpu')} value={metrics ? cpuReading.text : PENDING_VALUE} percent={cpuShare} title={cpuTitle} loading={pending} />
      <HeaderStat icon={MemoryStick} label={t('metrics.labels.memory')} value={memoryValue} percent={memoryPercent} loading={pending} />
      <HeaderStat icon={HardDrive} label={t('metrics.labels.disk')} value={diskValue} percent={diskPercent} loading={pending} />
      {pluginStats}
      <HeaderStat
        icon={Activity}
        label={t('metrics.labels.network')}
        value={networkValue}
        loading={pending}
      />
      {unavailableNote}
    </div>
    {!live && Number.isFinite(metricsTs) && (
      <LastUpdated updatedAt={metricsTs} className="mt-1 hidden md:block" />
    )}
    </>
  );
}
