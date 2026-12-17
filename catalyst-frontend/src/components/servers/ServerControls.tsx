import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { serversApi } from '../../services/api/servers';
import { qk } from '../../lib/queryKeys';

import { optimisticInvalidate, patchServerListStatus } from '../../lib/queryUtils';
import { notifyError, notifySuccess } from '../../utils/notify';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { agentApi } from '../../services/api/agent';
import { getApiErrorCode } from '../../i18n/api-errors';
import { serverStatusLabel } from '../../utils/constants';
import type { Server, ServerStatus } from '../../types/server';
import { Play, Square, RotateCw, OctagonX, Ban, ChevronDown } from 'lucide-react';
import { cn } from '@/lib/utils';

type Props = {
  serverId: string;
  status: ServerStatus;
  permissions?: string[];
  /** Dense surfaces (browser rows) render icon-only controls. */
  compact?: boolean;
};

type PowerAction = 'start' | 'stop' | 'restart' | 'kill' | 'cancel-install';

const OPTIMISTIC_STATUS: Record<PowerAction, ServerStatus> = {
  start: 'starting',
  stop: 'stopping',
  restart: 'starting',
  kill: 'stopping',
  'cancel-install': 'stopped',
};

// 'unhealthy' (failed agent TCP probe) takes the same power actions as crashed/error.
const STARTABLE: ServerStatus[] = ['stopped', 'crashed', 'unhealthy', 'error'];
const STOPPABLE: ServerStatus[] = ['running', 'starting', 'error', 'crashed', 'unhealthy'];
const RESTARTABLE: ServerStatus[] = ['running', 'stopped', 'error', 'crashed', 'unhealthy'];
const KILLABLE: ServerStatus[] = ['running', 'starting', 'stopping', 'error', 'crashed', 'unhealthy'];

/** One mutation per power action, sharing the optimistic snapshot/rollback. */
function usePowerAction(
  serverId: string,
  action: PowerAction,
  opts: { onDone?: () => void; successText?: string; onErrorCode?: (err: unknown) => boolean } = {},
) {
  const queryClient = useQueryClient();
  const call = {
    start: serversApi.start,
    stop: serversApi.stop,
    restart: serversApi.restart,
    kill: serversApi.kill,
    'cancel-install': serversApi.cancelInstall,
  }[action];

  return useMutation({
    mutationFn: () => call(serverId),
    onMutate: async () => {
      await queryClient.cancelQueries({ queryKey: qk.server(serverId) });
      await queryClient.cancelQueries({ queryKey: qk.servers() });
      const prev = queryClient.getQueryData<Server>(qk.server(serverId));
      // Exact detail write — never prefix-match. A `{ ...srv }` updater on
      // every `['servers', …]` query spreads Server[] into a non-array.
      queryClient.setQueryData(qk.server(serverId), (srv: Server | undefined) =>
        srv ? { ...srv, status: OPTIMISTIC_STATUS[action], lastExitCode: undefined } : srv,
      );
      patchServerListStatus(queryClient, serverId, OPTIMISTIC_STATUS[action]);
      return prev;
    },
    onError: (err, _vars, prev) => {
      if (prev) queryClient.setQueryData(qk.server(serverId), prev);
      optimisticInvalidate(queryClient, qk.servers());
      opts.onDone?.();
      if (opts.onErrorCode?.(err)) return;
      notifyError(err);
    },
    onSuccess: () => {
      if (opts.successText) notifySuccess(opts.successText);
      opts.onDone?.();
    },
    onSettled: () => {
      optimisticInvalidate(queryClient, qk.server(serverId));
      optimisticInvalidate(queryClient, qk.servers());
      optimisticInvalidate(queryClient, qk.adminServers());
    },
  });
}

/** The action the primary button offers for the current state. */
function primaryFor(status: ServerStatus, available: Set<PowerAction>): PowerAction | undefined {
  if (status === 'installing' && available.has('cancel-install')) return 'cancel-install';
  if (status === 'running' && available.has('stop')) return 'stop';
  if ((status === 'starting' || status === 'stopping') && available.has('kill')) return 'kill';
  if (STARTABLE.includes(status) && available.has('start')) return 'start';
  return (['start', 'stop', 'restart', 'kill'] as PowerAction[]).find((a) => available.has(a));
}

function ServerControls({ serverId, status, permissions, compact = false }: Props) {
  const { t } = useTranslation('servers');
  const queryClient = useQueryClient();
  const [confirm, setConfirm] = useState<'kill' | 'cancel-install' | null>(null);
  // Node whose host networking must be enabled before this server can start.
  const [hostNetworkNodeId, setHostNetworkNodeId] = useState<string | null>(null);

  // Fail CLOSED: missing/empty permissions hide all power controls.
  const p = new Set(permissions ?? []);
  const hasWildcard = p.has('*');
  const canStart = hasWildcard || p.has('server.start');
  const canStop = hasWildcard || p.has('server.stop');
  const canRestart = canStart && canStop;
  // server.kill is its own capability; legacy server.stop grants stay
  // valid during the backend alias window (removal: wave 2).
  const canKill = hasWildcard || p.has('server.kill') || p.has('server.stop');
  const canCancelInstall = hasWildcard || p.has('server.install') || p.has('server.reinstall');

  const start = usePowerAction(serverId, 'start', {
    // The node denies host networking: offer to enable it instead of a
    // dead-end error. Requires node.update; the API answers 403 otherwise.
    onErrorCode: (err) => {
      if (getApiErrorCode(err) !== 'HOST_NETWORK_DISABLED') return false;
      const srv = queryClient.getQueryData<Server>(qk.server(serverId));
      if (!srv?.nodeId) return false;
      setHostNetworkNodeId(srv.nodeId);
      return true;
    },
  });
  const stop = usePowerAction(serverId, 'stop');
  const restart = usePowerAction(serverId, 'restart');
  const kill = usePowerAction(serverId, 'kill', {
    successText: t('controls.serverKilled'),
    onDone: () => setConfirm(null),
  });
  const cancelInstall = usePowerAction(serverId, 'cancel-install', {
    successText: t('controls.installCancelled'),
    onDone: () => setConfirm(null),
  });

  const enableHostNetwork = useMutation({
    mutationFn: (nodeId: string) => agentApi.setHostNetwork(nodeId, true),
    onSuccess: (_result, nodeId) => {
      setHostNetworkNodeId(null);
      notifySuccess(t('hostNetwork.enabled'));
      optimisticInvalidate(queryClient, qk.node(nodeId));
      // Retry the start now that the node accepts host networking.
      start.mutate();
    },
    onError: (err) => {
      setHostNetworkNodeId(null);
      notifyError(err);
    },
  });

  if (!canStart && !canStop && !canKill && !canCancelInstall) {
    return null;
  }

  const busy =
    start.isPending ||
    stop.isPending ||
    restart.isPending ||
    kill.isPending ||
    cancelInstall.isPending ||
    enableHostNetwork.isPending;

  // Kill is the escape hatch for a stop that hangs: a pending stop/restart
  // (which waits up to 60s for graceful shutdown) must not disable it.
  const busyFor = (key: PowerAction): boolean =>
    key === 'kill' ? kill.isPending || cancelInstall.isPending : busy;

  // Every disabled reason is spelled out in the tooltip, including the busy
  // case. The status is named with its localized label, never the raw enum.
  const disabledReason = (applies: boolean, actionLabel: string, key?: PowerAction): string | undefined => {
    if (key ? busyFor(key) : busy) return t('controls.disabled.busy');
    if (!applies) return t('controls.disabled.status', { action: actionLabel, status: serverStatusLabel(t, status) });
    return undefined;
  };

  type ActionDef = {
    key: PowerAction;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    iconClass: string;
    destructive: boolean;
    applies: boolean;
    pending: boolean;
    onClick: () => void;
  };

  const defs: (ActionDef | false)[] = [
    canStart && {
      key: 'start',
      label: start.isPending ? t('controls.starting') : t('controls.start'),
      icon: Play,
      iconClass: 'text-muted-foreground hover:bg-success/10 hover:text-success',
      destructive: false,
      applies: STARTABLE.includes(status),
      pending: start.isPending,
      onClick: () => start.mutate(),
    },
    canStop && {
      key: 'stop',
      label: stop.isPending ? t('controls.stopping') : t('controls.stop'),
      icon: Square,
      iconClass: 'text-muted-foreground hover:bg-surface-2 hover:text-foreground',
      destructive: false,
      applies: STOPPABLE.includes(status),
      pending: stop.isPending,
      onClick: () => stop.mutate(),
    },
    canRestart && {
      key: 'restart',
      label: restart.isPending ? t('controls.restarting') : t('controls.restart'),
      icon: RotateCw,
      iconClass: 'text-muted-foreground hover:bg-surface-2 hover:text-foreground',
      destructive: false,
      applies: RESTARTABLE.includes(status),
      pending: restart.isPending,
      onClick: () => restart.mutate(),
    },
    canKill && {
      key: 'kill',
      label: t('controls.kill'),
      icon: OctagonX,
      iconClass: 'text-muted-foreground hover:bg-danger/10 hover:text-danger',
      destructive: true,
      applies: KILLABLE.includes(status),
      pending: kill.isPending,
      onClick: () => setConfirm('kill'),
    },
    canCancelInstall && status === 'installing' && {
      key: 'cancel-install',
      label: cancelInstall.isPending ? t('controls.cancelling') : t('controls.cancelInstall'),
      icon: Ban,
      iconClass: 'text-muted-foreground hover:bg-danger/10 hover:text-danger',
      destructive: true,
      applies: true,
      pending: cancelInstall.isPending,
      onClick: () => setConfirm('cancel-install'),
    },
  ];
  const actions = defs.filter(Boolean) as ActionDef[];

  const dialogs = (
    <>
      <ConfirmDialog
        open={confirm === 'kill'}
        title={t('controls.killConfirmTitle')}
        message={t('controls.killConfirmMessage')}
        confirmText={t('controls.kill')}
        cancelText={t('common:actions.cancel')}
        variant="danger"
        loading={kill.isPending}
        onConfirm={() => kill.mutate()}
        onCancel={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm === 'cancel-install'}
        title={t('controls.cancelInstallConfirmTitle')}
        message={t('controls.cancelInstallConfirmMessage')}
        confirmText={t('controls.cancelInstall')}
        cancelText={t('controls.keepInstalling')}
        variant="danger"
        loading={cancelInstall.isPending}
        onConfirm={() => cancelInstall.mutate()}
        onCancel={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={hostNetworkNodeId !== null}
        title={t('hostNetwork.title')}
        message={t('hostNetwork.message')}
        confirmText={t('hostNetwork.confirm')}
        cancelText={t('common:actions.cancel')}
        variant="warning"
        loading={enableHostNetwork.isPending}
        onConfirm={() => hostNetworkNodeId && enableHostNetwork.mutate(hostNetworkNodeId)}
        onCancel={() => setHostNetworkNodeId(null)}
      />
    </>
  );

  if (compact) {
    return (
      <>
        <div className="flex items-center gap-0.5">
          {actions.filter((a) => a.applies).map((action) => {
            const Icon = action.icon;
            const disabled = busyFor(action.key);
            return (
              <Button
                key={action.key}
                size="icon-sm"
                variant="ghost"
                className={`${action.iconClass} min-h-11 min-w-11 sm:h-6 sm:min-h-6 sm:w-6 sm:min-w-6 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11 disabled:opacity-40`}
                disabled={disabled}
                aria-busy={action.pending}
                aria-label={action.label}
                title={disabled ? disabledReason(true, action.label, action.key) : action.label}
                onClick={action.onClick}
              >
                <Icon className="h-3.5 w-3.5" />
              </Button>
            );
          })}
        </div>
        {dialogs}
      </>
    );
  }

  const primaryKey = primaryFor(status, new Set(actions.map((a) => a.key)));
  const primary = actions.find((a) => a.key === primaryKey) ?? actions[0];
  const secondary = actions.filter((a) => a.key !== primary.key);
  const PrimaryIcon = primary.icon;
  const primaryDisabled = busyFor(primary.key) || !primary.applies;

  return (
    <>
      <div className="inline-flex items-stretch text-mini" role="group" aria-label={t('controls.power')}>
        <Button
          size="sm"
          variant={primary.destructive ? 'destructive' : 'outline'}
          className={cn('gap-1.5', secondary.length > 0 && 'rounded-r-none')}
          disabled={primaryDisabled}
          aria-busy={primary.pending}
          title={primaryDisabled ? disabledReason(primary.applies, primary.label) : undefined}
          onClick={primary.onClick}
        >
          <PrimaryIcon className="h-3.5 w-3.5" aria-hidden />
          {primary.label}
        </Button>
        {secondary.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                size="sm"
                variant={primary.destructive ? 'destructive' : 'outline'}
                className="-ml-px rounded-l-none px-1.5"
                aria-label={t('controls.morePower')}
              >
                <ChevronDown className="h-3.5 w-3.5" aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {secondary.map((action) => {
                const Icon = action.icon;
                const disabled = busyFor(action.key) || !action.applies;
                return (
                  <DropdownMenuItem
                    key={action.key}
                    disabled={disabled}
                    title={disabled ? disabledReason(action.applies, action.label, action.key) : undefined}
                    className={action.destructive ? 'text-danger focus:text-danger' : undefined}
                    onSelect={action.onClick}
                  >
                    <Icon aria-hidden />
                    {action.label}
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {dialogs}
    </>
  );
}

export default ServerControls;
