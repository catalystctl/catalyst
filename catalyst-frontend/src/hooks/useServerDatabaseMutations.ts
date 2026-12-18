import { useMutation } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { queryClient } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';
import { optimisticListUpdate, restoreQuerySnapshot } from '@/lib/queryUtils';
import type { ServerDatabase } from '../types/database';
import { databasesApi } from '../services/api/databases';
import { reportSystemError } from '../services/api/systemErrors';
import { notifyError, notifySuccess } from '../utils/notify';

/** Create / rotate / delete for a server's databases, sharing guard and cache refresh. */
export function useServerDatabaseMutations(
  serverId: string | undefined,
  opts: {
    hostId: string;
    name: string;
    onCreated: () => void;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- API response shape
    onCredentials: (creds: any) => void;
  },
) {
  const { t } = useTranslation('servers');
  const requireServer = (context: string): string => {
    if (!serverId) {
      reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: 'Server not loaded', metadata: { context } });
      throw new Error('Server not loaded');
    }
    return serverId;
  };
  const shared = {
    onSettled: () => {
      if (serverId) queryClient.invalidateQueries({ queryKey: qk.serverDatabases(serverId) });
    },
    onError: (error: unknown) => notifyError(error),
  };

  const create = useMutation({
    mutationFn: () => {
      const id = requireServer('createDatabaseMutation');
      if (!opts.hostId) {
        reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: 'Database host required', metadata: { context: 'createDatabaseMutation' } });
        throw new Error('Database host required');
      }
      return databasesApi.create(id, { hostId: opts.hostId, name: opts.name.trim() || undefined });
    },
    onSuccess: (created) => {
      opts.onCreated();
      if (created?.password) opts.onCredentials(created);
      notifySuccess(t('details.databaseCreated'));
    },
    ...shared,
  });

  const rotate = useMutation({
    mutationFn: (databaseId: string) => databasesApi.rotatePassword(requireServer('rotateDatabaseMutation'), databaseId),
    onSuccess: (rotated) => {
      if (rotated?.password) opts.onCredentials(rotated);
      notifySuccess(t('details.databasePasswordRotated'));
    },
    ...shared,
  });

  const remove = useMutation({
    mutationFn: (databaseId: string) => databasesApi.remove(requireServer('deleteDatabaseMutation'), databaseId),
    onMutate: async (databaseId: string) => {
      if (!serverId) return undefined;
      return optimisticListUpdate<ServerDatabase>(queryClient, qk.serverDatabases(serverId), (list) =>
        list.filter((database) => database.id !== databaseId),
      );
    },
    onSuccess: () => notifySuccess(t('details.databaseDeleted')),
    onError: (error: unknown, _databaseId, snapshot) => {
      restoreQuerySnapshot(queryClient, snapshot);
      notifyError(error);
    },
    onSettled: () => {
      if (serverId) queryClient.invalidateQueries({ queryKey: qk.serverDatabases(serverId) });
    },
  });

  return { create, rotate, remove };
}

