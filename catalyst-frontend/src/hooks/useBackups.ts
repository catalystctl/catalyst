/**
 * SSE-based backup hook.
 *
 * Loads backups via REST API (Catalyst Sync).
 * Listens for backup_complete / backup_restore_complete / backup_delete_complete
 * via SSE to trigger query invalidation without polling.
 */
import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { qk } from '../lib/queryKeys';
import { invalidateOnce } from '../lib/invalidateOnce';
import { backupsApi } from '../services/api/backups';
import { createServerEventsStream, type ServerEventType } from '../services/api/server-events';

export function useBackups(serverId?: string, options?: { page?: number; limit?: number; enabled?: boolean }) {
  const queryClient = useQueryClient();
  const { page = 1, limit = 10, enabled = true } = options ?? {};

  // SSE listener — started + complete events (global AppLayout stream also covers this;
  // per-server stream keeps BackupSection live even if global filter misses).
  useEffect(() => {
    if (!serverId || !enabled) return;

    const backupEvents = new Set<ServerEventType>([
      'backup_started',
      'backup_restore_started',
      'backup_delete_started',
      'backup_complete',
      'backup_restore_complete',
      'backup_delete_complete',
    ]);

    const disconnect = createServerEventsStream(
      serverId,
      (type: ServerEventType, data: Record<string, unknown>) => {
        if (String(data.serverId ?? serverId) !== serverId) return;
        if (!backupEvents.has(type)) return;

        // The global server-events listener may receive the same event. Share
        // the per-tick dedupe with it instead of restarting an active fetch.
        void invalidateOnce(queryClient, { queryKey: qk.backups(serverId) });

        // Follow-up fetch to pick up updated size/metadata after remote upload
        if (type === 'backup_complete') {
          setTimeout(() => {
            void queryClient.invalidateQueries({ queryKey: qk.backups(serverId) });
          }, 1500);
        }
      },
      () => {},
    );

    return disconnect;
  }, [serverId, queryClient, enabled]);

  return useQuery({
    queryKey: qk.backups(serverId!, { page, limit }),
    queryFn: () => backupsApi.list(serverId!, { page, limit }),
    enabled: Boolean(serverId) && enabled,
    placeholderData: (prev) => prev,
    // Only safety-poll while a backup is actively processing; idle lists are SSE-driven.
    refetchInterval: (query) => {
      const data = query.state.data as any;
      if (!data) return false;
      const backups = data.backups ?? data;
      if (
        Array.isArray(backups) &&
        backups.some((b: any) => b.status === 'in_progress' || b.status === 'processing')
      ) {
        return 5000;
      }
      return false;
    },
    staleTime: 30_000,
  });
}
