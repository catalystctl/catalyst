import { useQuery } from '@tanstack/react-query';
import { qk } from '../lib/queryKeys';
import { databasesApi } from '../services/api/databases';
import { reportSystemError } from '../services/api/systemErrors';

export function useServerDatabases(serverId?: string, enabled = true) {
  return useQuery({
    queryKey: qk.serverDatabases(serverId!),
    queryFn: () => {
      if (!serverId) {
        reportSystemError({ level: 'error', component: 'useServerDatabases', message: 'missing server id', metadata: { context: 'query' } });
        throw new Error('missing server id');
      }
      return databasesApi.list(serverId);
    },
    enabled: Boolean(serverId) && enabled,
    placeholderData: (prev) => prev,
    staleTime: 5 * 60 * 1000,
  });
}

export function useAvailableDatabaseHosts(enabled = true) {
  return useQuery({
    queryKey: qk.databaseHosts(),
    queryFn: databasesApi.listHosts,
    enabled,
    staleTime: 5 * 60 * 1000,
    placeholderData: (prev) => prev,
    // Host list can change under a non-admin; 60s safety poll (U3). The
    // global SSE stream deliberately does not carry database_host_* events
    // (host names/ids are admin-only), so this poll is the non-admin refresh.
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
}
