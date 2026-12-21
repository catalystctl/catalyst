import { useEffect, useState } from 'react';
import { nodesApi } from '../../services/api/nodes';
import { getLocalizedErrorMessage } from '../../i18n/api-errors';

export type FreeAllocation = { id: string; ip: string; port: number; alias?: string | null };
export type NodeAllocation = { id: string; ip: string; port: number; serverId?: string | null };

/**
 * Allocations on a node, shared by the create and clone dialogs. `all` feeds
 * the inline allocation creator; `free` is what a new server may bind.
 */
export function useNodeAllocations(
  nodeId: string,
  enabled: boolean,
  refreshKey = 0,
  creationScoped = false,
) {
  const [free, setFree] = useState<FreeAllocation[]>([]);
  const [all, setAll] = useState<NodeAllocation[]>([]);
  const [error, setError] = useState<string | null>(null);

  const [prev, setPrev] = useState({ nodeId, enabled, refreshKey, creationScoped });
  if (prev.nodeId !== nodeId || prev.enabled !== enabled || prev.refreshKey !== refreshKey || prev.creationScoped !== creationScoped) {
    setPrev({ nodeId, enabled, refreshKey, creationScoped });
    setError(null);
    if (!nodeId || !enabled) setFree([]);
  }

  useEffect(() => {
    if (!nodeId || !enabled) return;
    let active = true;
    const request = creationScoped
      ? nodesApi.creationInventory(nodeId).then((inventory) => inventory.allocations)
      : nodesApi.allocations(nodeId);
    request
      .then((allocations) => {
        if (!active) return;
        const rows: Array<{
          id: string;
          ip: string;
          port: number;
          alias?: string | null;
          serverId?: string | null;
        }> = allocations;
        setAll(rows.map((a) => ({ id: a.id, ip: a.ip, port: a.port, serverId: a.serverId ?? null })));
        setFree(
          rows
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
  }, [nodeId, enabled, refreshKey, creationScoped]);

  return { free, all, error };
}
