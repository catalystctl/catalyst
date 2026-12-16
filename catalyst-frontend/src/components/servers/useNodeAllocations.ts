import { useEffect, useState } from 'react';
import { nodesApi } from '../../services/api/nodes';
import { getLocalizedErrorMessage } from '../../i18n/api-errors';

export type FreeAllocation = { id: string; ip: string; port: number; alias?: string | null };
export type NodeAllocation = { id: string; ip: string; port: number; serverId?: string | null };

/**
 * Allocations on a node, shared by the create and clone dialogs. `all` feeds
 * the inline allocation creator; `free` is what a new server may bind.
 */
export function useNodeAllocations(nodeId: string, enabled: boolean, refreshKey = 0) {
  const [free, setFree] = useState<FreeAllocation[]>([]);
  const [all, setAll] = useState<NodeAllocation[]>([]);
  const [error, setError] = useState<string | null>(null);

  const [prev, setPrev] = useState({ nodeId, enabled, refreshKey });
  if (prev.nodeId !== nodeId || prev.enabled !== enabled || prev.refreshKey !== refreshKey) {
    setPrev({ nodeId, enabled, refreshKey });
    setError(null);
    if (!nodeId || !enabled) setFree([]);
  }

  useEffect(() => {
    if (!nodeId || !enabled) return;
    let active = true;
    nodesApi
      .allocations(nodeId)
      .then((allocations) => {
        if (!active) return;
        setAll(allocations.map((a) => ({ id: a.id, ip: a.ip, port: a.port, serverId: a.serverId ?? null })));
        setFree(
          allocations
            .filter((a) => !a.serverId)
            .map((a) => ({ id: a.id, ip: a.ip, port: a.port, alias: a.alias })),
        );
      })
      .catch((err: unknown) => {
        if (!active) return;
        setFree([]);
        setError(getLocalizedErrorMessage(err));
      });
    return () => {
      active = false;
    };
  }, [nodeId, enabled, refreshKey]);

  return { free, all, error };
}
