import { useQuery } from '@tanstack/react-query';
import { qk } from '../lib/queryKeys';
import { serversApi } from '../services/api/servers';
import { reportSystemError } from '../services/api/systemErrors';
import i18n from '@/i18n';

export interface MetricsTimeRange {
  hours: number;
  limit: number;
  label: string;
}

export function useServerMetricsHistory(serverId?: string, timeRange?: MetricsTimeRange) {
  const range = timeRange || {
    hours: 1,
    limit: 60,
    label: i18n.t('metricsHistory.oneHour', { ns: 'common' }),
  };

  return useQuery({
    queryKey: qk.serverMetrics(serverId!, { hours: range.hours, limit: range.limit }),
    queryFn: () => {
      if (serverId) return serversApi.metrics(serverId, { hours: range.hours, limit: range.limit });
      reportSystemError({ level: 'error', component: 'useServerMetricsHistory', message: 'missing server id', metadata: { context: 'query' } });
      return Promise.reject(new Error('missing server id'));
    },
    enabled: Boolean(serverId),
    staleTime: 5 * 1000, // 5 seconds - data is considered fresh for 5 seconds
    refetchInterval: 30_000, // Live gauges use SSE (useServerMetrics); history is secondary
    refetchIntervalInBackground: false, // Don't refetch when tab is not focused
  });
}
